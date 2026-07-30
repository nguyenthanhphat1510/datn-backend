/**
 * LLM trích chiều → so với chunk theo chiều, bản v3.
 *
 * ĐO ĐÚNG THỨ PRODUCTION DÙNG: chunk đọc từ collection `disease_dim_chunks` (do
 * scripts/seed-disease-dim-chunks.ts tạo), KHÔNG hardcode trong script này nữa.
 * Muốn thử text chunk khác thì sửa BANG_CHIEU trong script seed rồi chạy lại seed,
 * sau đó chạy script này — hai bên luôn đo cùng một dữ liệu.
 *
 * KHÁC v2 (_measure-slots-v2.ts, đo được 10/11):
 *
 *  1. MỞ 4 → 5 CHIỀU: thêm `phanBo` (các vết nằm rời nhau hay dính vào nhau).
 *     Vì sao chọn chiều này: `symptoms` trong DB nói NGƯỢC NHAU rõ ràng ở đúng
 *     cặp mà v2 chưa tách được —
 *       Đạo ôn lá "Nhiều vết bệnh liên kết với nhau thành vô định hình"
 *       Đốm nâu   "Các vết bệnh thường không liên kết với nhau, số lượng ... rất nhiều"
 *     v2 để hai câu này lẫn trong `viTri` và `dienTien` nên chúng bị pha loãng
 *     bởi phần còn lại của câu; tách ra thành chiều riêng thì tín hiệu đứng một mình.
 *
 *     KHÔNG thêm `dieuKien` / `tacNhan`: `dieuKien` chỉ có trong `description`
 *     (user chốt bỏ nguồn này), `tacNhan` thì nông dân không bao giờ tả → LLM luôn
 *     trích rỗng, chiều đó không bao giờ bầu được phiếu.
 *
 *  2. TRÁNH BẪY PHỦ ĐỊNH khi viết chunk. Embedding phân biệt rất kém hai chuỗi chỉ
 *     khác nhau chữ "không" — "các vết liên kết" vs "các vết KHÔNG liên kết" ra cosine
 *     rất cao, đúng kiểu lỗi làm v2 dính cặp Đạo ôn lá/Đốm nâu (viTri 0.965,
 *     mauSac 0.957, hinhDang 0.933). Nên mọi chiều đều viết bằng KHẲNG ĐỊNH ĐỐI LẬP.
 *     PHẦN 0 kiểm được việc này: chiều nào còn báo ⚠ là chunk vẫn chưa tách.
 *
 *  3. Phần phân bố CHỈ nằm ở `phanBo`, không lặp trong `viTri`/`dienTien` — lặp thì
 *     một đặc điểm bầu 2 phiếu, lệch cán cân.
 *
 * ĐỌC KẾT QUẢ: điểm dính ở PHẦN 0 chỉ là tín hiệu CẢNH BÁO, không phải tiêu chí
 * chấm. `gemini-embedding-001` dồn điểm cao (hai câu cùng chủ đề "vết bệnh trên lá
 * lúa" đã ~0.93 trên thang Atlas), nên chiều báo ⚠ vẫn có thể hoạt động tốt nếu
 * chunk ĐÚNG thắng chunk SAI khi so với slot thật. PHẦN 1/2 mới là phép đo quyết định.
 *
 * Chạy: npx ts-node scripts/_measure-slots-v3.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI, Type } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';
const MODEL = 'gemini-3.1-flash-lite';

const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

const CHIEU = ['viTri', 'mauSac', 'hinhDang', 'phanBo', 'dienTien'] as const;
type Chieu = (typeof CHIEU)[number];
type Slots = Record<Chieu, string>;

/**
 * Chunk KHÔNG hardcode ở đây nữa — đọc từ collection `disease_dim_chunks`, đúng
 * thứ production dùng. Muốn thử text khác: sửa BANG_CHIEU trong
 * scripts/seed-disease-dim-chunks.ts, chạy seed, rồi chạy lại script này.
 *
 * Chunk đã có embedding sẵn trong DB nên script này KHÔNG embed lại chúng — tiết
 * kiệm 24 lượt gọi API mỗi lần đo, và bảo đảm đo trên đúng vector production dùng
 * (embed lại có thể ra vector khác nếu model đổi phiên bản).
 */
interface ChunkDb {
  benh: string;
  chieu: Chieu;
  content: string;
  vec: number[];
}

const TRICH_INSTRUCTION = `Bạn là bộ tách mô tả triệu chứng bệnh lúa thành dữ liệu có cấu trúc.
Nhiệm vụ: đọc mô tả của người dùng, tách các thông tin vào ĐÚNG 5 chiều dưới đây.

- viTri: vết bệnh nằm ở BỘ PHẬN nào của cây lúa (phiến lá, giữa lá, mép lá, chóp lá, bẹ lá, cổ bông, cổ gié, thân, vỏ hạt, rễ...). CHỈ nói vị trí, KHÔNG nói các vết nằm với nhau thế nào.
- mauSac: màu sắc vết bệnh, kể cả màu viền, màu tâm, quầng bao quanh, đường ranh giới (nâu, xám tro, vàng, trắng bạc, xanh xám, nâu sẫm, nâu đen...).
- hinhDang: hình dạng/kiểu của MỘT vết bệnh (hình thoi, mắt én, bầu dục, hạt vừng, tròn, sọc, giọt dầu, mảng loang, vằn vện, chấm nhỏ...).
- phanBo: CÁC VẾT NẰM VỚI NHAU THẾ NÀO và SỐ LƯỢNG — dính vào nhau/liên kết thành mảng, hay riêng lẻ tách rời rải rác; nhiều vết hay ít vết; lan liền một dải hay từng đốm.
- dienTien: diễn biến theo THỜI GIAN và giai đoạn lúa (ban đầu ra sao rồi chuyển thành gì, lan nhanh hay chậm, giai đoạn mạ/đẻ nhánh/trỗ/chín, hệ quả như lá khô, bông lép...).

QUY TẮC BẮT BUỘC:
- CHỈ ghi lại điều người dùng THỰC SỰ nói. TUYỆT ĐỐI KHÔNG suy diễn, không thêm thông tin.
- KHÔNG chẩn đoán bệnh, KHÔNG nêu tên bệnh nào trong kết quả.
- Nếu người dùng không nói gì về một chiều, để chuỗi RỖNG "" cho chiều đó.
- Giữ NGUYÊN VĂN từ ngữ của người dùng, chỉ tách ra chứ không diễn đạt lại.
- Một thông tin chỉ vào ĐÚNG MỘT chiều phù hợp nhất, không lặp ở nhiều chiều.
- Phân biệt hinhDang với phanBo: "vết hình thoi" là hinhDang; "nhiều vết liên kết lại" là phanBo.

Ví dụ:
"lá có vết hình thoi viền nâu, giữa xám trắng"
→ viTri: "lá", mauSac: "viền nâu, giữa xám trắng", hinhDang: "hình thoi", phanBo: "", dienTien: ""

"lá có rất nhiều đốm nâu nhỏ nằm rời nhau, xung quanh có quầng vàng"
→ viTri: "lá", mauSac: "nâu, quầng vàng", hinhDang: "đốm nhỏ", phanBo: "rất nhiều đốm nằm rời nhau", dienTien: ""

"vết ban đầu là chấm nhỏ màu xanh xám, sau lan thành bầu dục rồi các vết dính lại thành mảng"
→ viTri: "", mauSac: "màu xanh xám", hinhDang: "chấm nhỏ, bầu dục", phanBo: "các vết dính lại thành mảng", dienTien: "ban đầu là chấm nhỏ, sau lan thành bầu dục"`;

interface Ca {
  nhan: string;
  q: string;
  dung?: string;
}

/** Giữ NGUYÊN 11 ca của v2 để so trực tiếp với mốc 10/11. */
const CAC_CA: Ca[] = [
  {
    nhan: 'đoạn-ĐạoÔnLá',
    q:
      'Vết bệnh ban đầu là những chấm nhỏ màu xanh xám hoặc vết dầu, sau đó phát triển ' +
      'thành hình thoi hoặc bầu dục, viền màu nâu, tâm màu xám trắng. Nếu nặng, các vết ' +
      'bệnh liên kết với nhau làm lá bị cháy khô',
    dung: 'Đạo ôn lá',
  },
  {
    // KHÔ VẰN — không có trong DB → phải KHÔNG chốt
    nhan: 'đoạn-KhôVằn⚠',
    q:
      'biểu hiện đặc trưng qua các vết bệnh loang lổ trên bẹ và lá. Vết bệnh ban đầu có ' +
      'hình bầu dục, sũng nước, màu lục tối. Sau đó, vết bệnh lớn dần thành hình bầu dục ' +
      'hoặc đám vằn vện giống da hổ, viền màu nâu, tâm chuyển sang màu xám nhạt hoặc trắng xám',
  },
  {
    nhan: 'ĐạoÔnLá-gọn',
    q: 'lá có chấm nhỏ xanh xám, sau thành hình thoi viền nâu tâm xám trắng',
    dung: 'Đạo ôn lá',
  },
  { nhan: 'KhôVằn-gọn⚠', q: 'bẹ lá có đám vằn vện như da hổ, viền nâu, tâm xám trắng' },
  {
    nhan: 'ĐốmNâu',
    q: 'lá có nhiều đốm bầu dục nhỏ như hạt vừng, xung quanh có quầng vàng',
    dung: 'Đốm nâu',
  },
  {
    nhan: 'BạcLá',
    q: 'mép lá khô cháy từ chóp vào, có sọc như giọt dầu, chuyển trắng bạc',
    dung: 'Bạc lá (cháy bìa lá)',
  },
  {
    nhan: 'ĐạoÔnCổBông',
    q: 'cổ bông bị thâm đen, bông gãy gục ở cổ, hạt lép lửng',
    dung: 'Đạo ôn cổ bông',
  },
  {
    nhan: 'LemLépHạt',
    q: 'vỏ hạt lúa có mảng nâu đen, hạt gạo bên trong bị lép và biến màu',
    dung: 'Lem lép hạt',
  },
  { nhan: 'nghèo-1', q: 'lá lúa bị đốm nâu' },
  { nhan: 'nghèo-2', q: 'lúa bị vàng' },
  {
    nhan: 'vàngLùn⚠',
    q: 'bụi lúa thấp lùn, lá chuyển từ xanh nhạt sang vàng cam, lá xòe ngang 45 độ',
  },
  // ── Ca THÊM cho v3: nhắm đúng cặp Đạo ôn lá / Đốm nâu mà v2 chưa tách ──
  // Chỉ khác nhau ở phanBo (dính lại vs rời nhau) — nếu chiều mới có tác dụng thì
  // hai ca này phải ra hai bệnh khác nhau.
  {
    nhan: 'cặpKhó-dínhLại',
    q: 'lá lúa có vết nâu, các vết dính chập vào nhau thành mảng lớn làm lá cháy khô',
    dung: 'Đạo ôn lá',
  },
  {
    nhan: 'cặpKhó-rờiNhau',
    q: 'lá lúa có rất nhiều vết nâu nhỏ nằm rời rạc tách nhau, không dính vào nhau',
    dung: 'Đốm nâu',
  },
];

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

/** Quy về THANG ATLAS để so cùng ngưỡng production: (1 + cosine) / 2. */
function scoreAtlas(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return (1 + s) / 2;
}

interface Gop {
  top: string;
  score: number;
  soPhieu: number;
  soChieu: number;
  cov: number;
  chot: boolean;
  ct: string;
}

/**
 * Gộp các chiều đã trích → bệnh. Ràng buộc chốt giữ NGUYÊN v2 để so được:
 * >=2 chiều bầu, nhất quán >=0.8, điểm >= VECTOR_MIN_SCORE.
 */
function gopChieu(
  diemChieu: Map<Chieu, { benh: string; s: number }[]>,
  nguong: number,
): Gop {
  const phieu = new Map<string, number>();
  const scoreMax = new Map<string, number>();
  const ct: string[] = [];

  for (const [ch, xh] of diemChieu) {
    const t1 = xh[0];
    for (const r of xh) {
      scoreMax.set(r.benh, Math.max(scoreMax.get(r.benh) ?? -1, r.s));
    }
    if (t1 && t1.s >= nguong) {
      phieu.set(t1.benh, (phieu.get(t1.benh) ?? 0) + 1);
      ct.push(`${ch}→${t1.benh.slice(0, 9)}(${t1.s.toFixed(3)})`);
    } else {
      ct.push(`${ch}→—(${t1 ? t1.s.toFixed(3) : '-'})`);
    }
  }

  const soPhieu = [...phieu.values()].reduce((s, x) => s + x, 0);
  const xep = [...phieu.entries()].sort((a, b) => b[1] - a[1]);
  const top = xep[0];
  const cov = soPhieu > 0 && top ? top[1] / soPhieu : 0;
  const score = top ? (scoreMax.get(top[0]) ?? NaN) : NaN;

  return {
    top: top?.[0] ?? '-',
    score,
    soPhieu,
    soChieu: diemChieu.size,
    cov,
    ct: ct.join('  '),
    chot: soPhieu >= 2 && cov >= 0.8 && score >= VECTOR_MIN_SCORE,
  };
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  const uri = process.env.MONGODB_URI;
  if (!apiKey || !uri) {
    console.error('Thiếu GEMINI_API_KEY hoặc MONGODB_URI trong .env');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey });
  const client = new MongoClient(uri);
  await client.connect();
  const diseases = client.db().collection('diseases');

  const tenDb = new Set(
    (
      (await diseases.find({}).project({ name: 1, isActive: 1 }).toArray()) as {
        name: string;
        isActive?: boolean;
      }[]
    )
      .filter((d) => d.isActive !== false)
      .map((d) => d.name),
  );
  const nhanSai = [
    ...new Set(CAC_CA.map((c) => c.dung).filter(Boolean) as string[]),
  ].filter((n) => !tenDb.has(n));
  if (nhanSai.length) {
    console.error(`✗ Nhãn 'dung' không có trong DB: ${nhanSai.join(', ')}`);
    process.exit(1);
  }
  // ── Nạp chunk theo chiều từ DB (đã có embedding sẵn) ──
  const chunks: ChunkDb[] = (
    (await client
      .db()
      .collection('disease_dim_chunks')
      .find({})
      .toArray()) as unknown as {
      diseaseName: string;
      chieu: Chieu;
      content: string;
      embedding: number[];
      isActive?: boolean;
    }[]
  )
    .filter((c) => c.isActive !== false && c.embedding?.length > 0)
    .map((c) => ({
      benh: c.diseaseName,
      chieu: c.chieu,
      content: c.content,
      vec: c.embedding,
    }));

  if (chunks.length === 0) {
    console.error(
      '✗ Collection disease_dim_chunks rỗng. Chạy trước:\n' +
        '  npx ts-node scripts/seed-disease-dim-chunks.ts',
    );
    process.exit(1);
  }

  // Chunk phải phủ đúng các bệnh đang bật, không thì phiếu lệch âm thầm.
  const benhCoChunk = new Set(chunks.map((c) => c.benh));
  const thieuDim = [...tenDb].filter((n) => !benhCoChunk.has(n));
  if (thieuDim.length) {
    console.error(
      `✗ disease_dim_chunks thiếu bệnh đang bật: ${thieuDim.join(', ')}\n` +
        '  Bổ sung vào BANG_CHIEU của seed-disease-dim-chunks.ts rồi seed lại.',
    );
    process.exit(1);
  }
  console.log(
    `Nạp ${chunks.length} chunk / ${benhCoChunk.size} bệnh từ disease_dim_chunks.`,
  );

  const embed = async (text: string, isQuery: boolean) => {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: {
        taskType: isQuery ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
        outputDimensionality: EMBEDDING_DIM,
      },
    });
    return normVec(res.embeddings?.[0]?.values ?? []);
  };

  // Free tier: 15 generate/phút → giãn 4.5s.
  const nghi = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const trichSlot = async (text: string): Promise<Slots> => {
    await nghi(4500);

    // Retry 429 (hết quota phút) và 503 (Gemini quá tải phía Google). Đo phải gọi
    // 13 lần liên tiếp nên gặp 503 giữa chừng là mất cả lượt đo — backoff tăng dần.
    let res!: Awaited<ReturnType<typeof ai.models.generateContent>>;
    for (let lan = 1; ; lan++) {
      try {
        res = await ai.models.generateContent({
          model: MODEL,
          contents: [{ role: 'user', parts: [{ text }] }],
          config: {
            systemInstruction: TRICH_INSTRUCTION,
            thinkingConfig: { thinkingBudget: 0 },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                viTri: { type: Type.STRING },
                mauSac: { type: Type.STRING },
                hinhDang: { type: Type.STRING },
                phanBo: { type: Type.STRING },
                dienTien: { type: Type.STRING },
              },
              required: ['viTri', 'mauSac', 'hinhDang', 'phanBo', 'dienTien'],
            },
          },
        });
        break;
      } catch (e) {
        const st = (e as { status?: number }).status;
        if ((st !== 429 && st !== 503) || lan >= 5) throw e;
        const cho = 5000 * lan;
        console.log(`   (${st} — chờ ${cho / 1000}s rồi thử lại, lần ${lan}/4)`);
        await nghi(cho);
      }
    }

    try {
      const p = JSON.parse((res.text ?? '{}').trim()) as Partial<Slots>;
      const lay = (k: Chieu) => (p[k] ?? '').trim();
      return {
        viTri: lay('viTri'),
        mauSac: lay('mauSac'),
        hinhDang: lay('hinhDang'),
        phanBo: lay('phanBo'),
        dienTien: lay('dienTien'),
      };
    } catch {
      return { viTri: '', mauSac: '', hinhDang: '', phanBo: '', dienTien: '' };
    }
  };

  const timBenhHienTai = async (q: string) => {
    const qv = await embed(q, true);
    const rows = (await diseases
      .aggregate([
        {
          $vectorSearch: {
            index: DISEASE_VECTOR_INDEX,
            path: 'embedding',
            queryVector: qv,
            numCandidates: 100,
            limit: 5,
          },
        },
        { $project: { name: 1, isActive: 1, score: { $meta: 'vectorSearchScore' } } },
      ])
      .toArray()) as { name: string; isActive?: boolean; score: number }[];
    return rows.filter((r) => r.isActive !== false);
  };

  // ── PHẦN 0 — chunk có phân biệt được bệnh không ──
  console.log('\n═══ PHẦN 0 — CHUNK CÓ PHÂN BIỆT ĐƯỢC BỆNH KHÔNG ═══');
  console.log('Đo điểm GIỮA CÁC BỆNH trong cùng một chiều. Cao = 2 chunk giống nhau');
  console.log('= chiều đó dễ bầu bừa. CẢNH BÁO thôi, không phải tiêu chí chấm:');
  console.log('gemini-embedding-001 dồn điểm cao nên ~0.93 là mức nền của hai câu');
  console.log('cùng chủ đề. PHẦN 1/2 mới quyết định. Mốc bản trước: viTri 0.965,');
  console.log('mauSac 0.957, hinhDang 0.933.\n');
  for (const ch of CHIEU) {
    const cs = chunks.filter((c) => c.chieu === ch);
    let maxS = -1;
    let cap = '';
    for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        const s = scoreAtlas(cs[i].vec, cs[j].vec);
        if (s > maxS) {
          maxS = s;
          cap = `${cs[i].benh.slice(0, 12)} ↔ ${cs[j].benh.slice(0, 12)}`;
        }
      }
    }
    console.log(
      `  ${ch.padEnd(9)} cặp giống nhất: ${maxS.toFixed(3)}  (${cap})  ${maxS > 0.93 ? '⚠ QUÁ GIỐNG' : '✓ tách được'}`,
    );
  }

  // ── PHẦN 0b — riêng cặp khó Đạo ôn lá ↔ Đốm nâu, từng chiều ──
  console.log('\n─── Riêng cặp Đạo ôn lá ↔ Đốm nâu (cặp v2 chưa tách) ───');
  for (const ch of CHIEU) {
    const a = chunks.find((c) => c.chieu === ch && c.benh === 'Đạo ôn lá');
    const b = chunks.find((c) => c.chieu === ch && c.benh === 'Đốm nâu');
    if (!a || !b) continue;
    const s = scoreAtlas(a.vec, b.vec);
    console.log(
      `  ${ch.padEnd(9)} ${s.toFixed(3)}  ${s > 0.93 ? '⚠ còn dính' : '✓ tách được'}`,
    );
  }

  // ── Trích slot + tính điểm cho mọi ca ──
  const luu: {
    ca: Ca;
    slot: Slots;
    cungChieu: Map<Chieu, { benh: string; s: number }[]>;
    vetHet: Map<Chieu, { benh: string; s: number }[]>;
    nayTop: string;
    nayScore: number;
    nayGap: number;
  }[] = [];

  for (const c of CAC_CA) {
    const slot = await trichSlot(c.q);
    const cungChieu = new Map<Chieu, { benh: string; s: number }[]>();
    const vetHet = new Map<Chieu, { benh: string; s: number }[]>();

    for (const ch of CHIEU) {
      const t = slot[ch];
      if (!t) continue;
      const qv = await embed(t, true);

      // (b) SO CÙNG CHIỀU: chỉ 5 chunk cùng tên chiều.
      const cc = chunks
        .filter((k) => k.chieu === ch)
        .map((k) => ({ benh: k.benh, s: scoreAtlas(qv, k.vec) }))
        .sort((a, b) => b.s - a.s);
      cungChieu.set(ch, cc);

      // (a) VÉT HẾT: toàn bộ chunk, gộp về bệnh bằng max.
      const m = new Map<string, number>();
      for (const k of chunks) {
        const s = scoreAtlas(qv, k.vec);
        m.set(k.benh, Math.max(m.get(k.benh) ?? -1, s));
      }
      vetHet.set(
        ch,
        [...m.entries()].map(([benh, s]) => ({ benh, s })).sort((a, b) => b.s - a.s),
      );
    }

    const rows = await timBenhHienTai(c.q);
    const t1 = rows[0];
    const t2 = rows[1];
    luu.push({
      ca: c,
      slot,
      cungChieu,
      vetHet,
      nayTop: t1?.name ?? '-',
      nayScore: t1?.score ?? NaN,
      nayGap: t1 && t2 ? t1.score - t2.score : NaN,
    });
  }

  // ── PHẦN 1: chi tiết ở ngưỡng 0.84 ──
  const NG_MAU = 0.84;
  console.log(`\n\n═══ PHẦN 1 — CHI TIẾT (ngưỡng khớp chiều = ${NG_MAU}) ═══`);
  console.log('(b) SO CÙNG CHIỀU | (a) VÉT HẾT | NAY = one-vector hiện tại\n');

  for (const L of luu) {
    const c = L.ca;
    const nen = c.dung !== undefined;
    const gb = gopChieu(L.cungChieu, NG_MAU);
    const ga = gopChieu(L.vetHet, NG_MAU);
    const chotNay =
      L.nayScore >= VECTOR_MIN_SCORE &&
      !Number.isNaN(L.nayGap) &&
      L.nayGap >= DISEASE_AMBIGUOUS_GAP;
    const ok = (chot: boolean, top: string) => (nen ? chot && top === c.dung : !chot);

    console.log(`[${c.nhan}] ${c.q.slice(0, 78)}${c.q.length > 78 ? '…' : ''}`);
    console.log(`   ${nen ? `nên chốt: ${c.dung}` : 'KHÔNG được chốt'}`);
    console.log(
      `   slot: ${CHIEU.filter((x) => L.slot[x]).map((x) => `${x}="${L.slot[x].slice(0, 26)}"`).join(' | ') || '(rỗng)'}`,
    );
    console.log(`   (b) ${gb.ct}`);
    console.log(
      `   (b) ${ok(gb.chot, gb.top) ? '✓' : '✗'} ${gb.chot ? 'CHỐT ' : 'không '} score=${
        Number.isNaN(gb.score) ? '  -  ' : gb.score.toFixed(3)
      } chiều=${gb.soPhieu}/${gb.soChieu} cov=${gb.cov.toFixed(2)}  ${gb.top}`,
    );
    console.log(
      `   (a) ${ok(ga.chot, ga.top) ? '✓' : '✗'} ${ga.chot ? 'CHỐT ' : 'không '} score=${
        Number.isNaN(ga.score) ? '  -  ' : ga.score.toFixed(3)
      } chiều=${ga.soPhieu}/${ga.soChieu} cov=${ga.cov.toFixed(2)}  ${ga.top}`,
    );
    console.log(
      `   NAY ${ok(chotNay, L.nayTop) ? '✓' : '✗'} ${chotNay ? 'CHỐT ' : 'không '} score=${L.nayScore.toFixed(3)} gap=${
        Number.isNaN(L.nayGap) ? '  -  ' : L.nayGap.toFixed(3)
      }  ${L.nayTop}`,
    );
    console.log('');
  }

  // ── PHẦN 2: quét ngưỡng ──
  console.log('\n═══ PHẦN 2 — QUÉT NGƯỠNG KHỚP CHIỀU ═══\n');
  const H = 'ngưỡng || (b) cùng chiều | (a) vét hết   | ca sai của (b)';
  console.log(H);
  console.log('-'.repeat(H.length + 24));

  let chotNayDung = 0;
  for (const L of luu) {
    const nen = L.ca.dung !== undefined;
    const chotNay =
      L.nayScore >= VECTOR_MIN_SCORE &&
      !Number.isNaN(L.nayGap) &&
      L.nayGap >= DISEASE_AMBIGUOUS_GAP;
    if (nen ? chotNay && L.nayTop === L.ca.dung : !chotNay) chotNayDung++;
  }

  for (const ng of [0.78, 0.8, 0.82, 0.84, 0.86, 0.88, 0.9]) {
    let db = 0;
    let da = 0;
    const saiB: string[] = [];
    for (const L of luu) {
      const nen = L.ca.dung !== undefined;
      const gb = gopChieu(L.cungChieu, ng);
      const ga = gopChieu(L.vetHet, ng);
      const okb = nen ? gb.chot && gb.top === L.ca.dung : !gb.chot;
      const oka = nen ? ga.chot && ga.top === L.ca.dung : !ga.chot;
      if (okb) db++;
      else saiB.push(L.ca.nhan.replace('⚠', ''));
      if (oka) da++;
    }
    console.log(
      `  ${ng.toFixed(2)} || ${`${db}/${luu.length}`.padEnd(14)}| ${`${da}/${luu.length}`.padEnd(14)}| ${saiB.join(', ')}`,
    );
  }
  console.log(`\n  NAY (one-vector hiện tại): ${chotNayDung}/${luu.length}`);

  console.log('\nĐỌC KẾT QUẢ:');
  console.log('  PHẦN 0/0b: chiều nào còn ⚠ thì chunk chiều đó phải viết lại — nhất là');
  console.log('             cặp Đạo ôn lá ↔ Đốm nâu, đây là mục tiêu chính của v3.');
  console.log('  2 ca cặpKhó-*: chỉ khác nhau ở phanBo. Nếu cả hai ✓ thì chiều mới có');
  console.log('             tác dụng thật; nếu cùng ra một bệnh thì phanBo vô dụng.');
  console.log('  v2 đo 10/11 (không có 2 ca cặpKhó) → so cột (b) tốt nhất với 12/13.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
