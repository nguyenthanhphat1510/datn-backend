/**
 * TEST LẠI ý tưởng "LLM trích chiều → so với chunk theo chiều", bản v2.
 *
 * VÌ SAO v1 (_measure-llm-slots.ts) ĐO RA 5/11 — hai lỗi của SCRIPT, không phải
 * của ý tưởng:
 *
 *  LỖI 1 — chunk viết KHÔNG PHÂN BIỆT ĐƯỢC BỆNH.
 *    v1 dùng bảng chiều rút gọn, trong đó:
 *      viTri  Đạo ôn lá = "Vết bệnh trên lá lúa"
 *      viTri  Đốm nâu   = "Vết bệnh trên lá lúa"    ← TRÙNG HOÀN TOÀN
 *    Hai chunk giống y hệt thì chiều đó không thể phân biệt hai bệnh, nên nó bầu
 *    bừa. Đo được viTri luôn ra ~0.831 với mọi ca — vô dụng.
 *    mauSac cũng vậy: Đạo ôn lá chỉ ghi "Màu xám đo nhạt", BỎ MẤT đặc điểm định
 *    danh "viền nâu, giữa xám tro" — mà đó mới là thứ phân biệt nó với Đốm nâu.
 *
 *  LỖI 2 — VÉT toàn bộ 20 chunk cho mỗi chiều.
 *    mauSac của người dùng có thể khớp với dienTien của bệnh khác → bầu sai. Bản
 *    này đo CẢ HAI cách để biết cách nào đúng:
 *      (b) SO CÙNG CHIỀU  — mauSac chỉ so với 5 chunk mauSac
 *      (a) VÉT HẾT        — như v1, để so sánh
 *
 *  Cộng thêm: v1 cố định ngưỡng khớp 0.85. Mảnh ngắn như "lá" chỉ đạt 0.831 dù
 *  đúng nghĩa hoàn toàn → bị loại oan. Bản này QUÉT ngưỡng từ 0.78.
 *
 * Chunk v2 viết theo nguyên tắc: MỖI CHIỀU PHẢI NÊU ĐƯỢC CÁI MÀ BỆNH KHÁC KHÔNG CÓ.
 * Từ ngữ lấy từ `symptoms` thật trong DB (xem scripts/_dump-symptoms.ts) để khớp
 * cách nông dân tả, không tự nghĩ ra.
 *
 * Chạy: npx ts-node scripts/_measure-slots-v2.ts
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

const CHIEU = ['viTri', 'mauSac', 'hinhDang', 'dienTien'] as const;
type Chieu = (typeof CHIEU)[number];
type Slots = Record<Chieu, string>;

/**
 * CHUNK v2 — viết lại để mỗi chiều PHÂN BIỆT ĐƯỢC các bệnh.
 *
 * Kiểm tra khi sửa bảng này: đọc dọc từng chiều qua 5 bệnh, nếu hai bệnh có nội
 * dung gần giống nhau thì chiều đó vô dụng — phải thêm đặc điểm riêng vào.
 *
 * viTri    — không chỉ nói "ở lá" (3 bệnh đều ở lá) mà nói ở PHẦN NÀO của lá và
 *            phân bố ra sao: Đạo ôn = khắp phiến lá; Đốm nâu = rải rác nhiều vết
 *            không liên kết; Bạc lá = từ mép/đỉnh lan theo bìa lá.
 * mauSac   — nêu ĐỦ cấu trúc màu (viền + tâm + quầng), vì đó là chỗ định danh:
 *            Đạo ôn = viền nâu + tâm xám tro; Đốm nâu = nâu + quầng vàng;
 *            Bạc lá = vàng xám → trắng bạc + đường ranh nâu sẫm.
 * hinhDang — hình đặc trưng, giữ nguyên thuật ngữ trong DB (hình thoi, hạt vừng,
 *            sọc như giọt dầu) vì đây là từ khóa định danh mạnh nhất.
 * dienTien — diễn biến + giai đoạn, nêu cái riêng (liên kết vô định hình vs không
 *            liên kết; bông bạc lép lửng ở giai đoạn trỗ; khô bạc trắng cả lá).
 */
const BENH_DIMS: (Slots & { name: string })[] = [
  {
    name: 'Đạo ôn lá',
    viTri: 'trên phiến lá lúa, vết nằm giữa phiến lá, nhiều vết có thể liên kết lại',
    mauSac:
      'xung quanh vết có viền nâu, phần giữa vết màu xám tro hoặc xám nhạt, không có quầng vàng bao quanh',
    hinhDang:
      'vết hình thoi điển hình, hai đầu nhọn như mắt én, ban đầu là chấm nhỏ rồi lan thành hình bầu dục',
    dienTien:
      'vết cấp tính trên lá non lan nhanh, nhiều vết liên kết với nhau thành mảng vô định hình; vết mãn tính hình thoi rõ viền nâu giữa xám tro',
  },
  {
    name: 'Đốm nâu',
    viTri:
      'rải rác khắp phiến lá lúa, số lượng vết rất nhiều trên một lá, các vết nằm riêng lẻ không liên kết',
    mauSac:
      'vết màu nâu, xung quanh vết có quầng vàng rõ bao quanh, ban đầu chấm nhỏ màu vàng rồi chuyển nâu nhạt',
    hinhDang:
      'vết hình bầu dục nhỏ giống hạt vừng, đốm tròn hoặc bầu dục, không có hai đầu nhọn',
    dienTien:
      'các vết bệnh thường không liên kết với nhau, số lượng rất nhiều, bệnh nặng làm lá vàng và khô dần',
  },
  {
    name: 'Bạc lá (cháy bìa lá)',
    viTri:
      'bắt đầu từ mép lá gần đỉnh lá, lan dọc theo bìa lá vào trong, cuối cùng cả phiến lá',
    mauSac:
      'vết cháy màu vàng xám nhạt rồi khô bạc trắng, giữa vết cháy và phần lá còn xanh có ranh giới rõ bởi một đường nâu sẫm',
    hinhDang:
      'các sọc dài như giọt dầu chạy từ mép lá, sau tạo thành vết cháy lan theo chiều dài và chiều rộng lá',
    dienTien:
      'vết lan rộng làm cả phiến lá khô bạc trắng; sáng sớm còn ướt sương trên vết bệnh sinh giọt keo màu vàng hoặc khô thành hạt nhỏ như trứng cá',
  },
  {
    name: 'Đạo ôn cổ bông',
    viTri: 'ở cổ bông, cổ gié và trên hạt lúa, không phải trên phiến lá',
    mauSac: 'chấm và vết màu xám đen, thâm đen quanh cổ bông',
    hinhDang: 'lúc đầu một chấm nhỏ, sau lan dần thành vành quanh cổ bông',
    dienTien:
      'gây ở giai đoạn lúa trỗ đến chắc xanh, làm bông lúa lép lửng và gây hiện tượng bông bạc, bông gãy gục ở cổ',
  },
  {
    name: 'Lem lép hạt',
    viTri: 'trên vỏ hạt lúa, không ở lá hay bẹ, ăn vào cả hạt gạo bên trong',
    mauSac:
      'vết nhỏ màu nâu thẫm hoặc mảng nâu bao phủ vỏ hạt, bệnh nặng toàn bộ vỏ hạt màu nâu đen',
    hinhDang:
      'những vết nhỏ hoặc mảng nâu lấm bao phủ vỏ hạt, không có hình dạng đặc trưng',
    dienTien:
      'bệnh nặng làm toàn thể vỏ hạt nâu đen, hạt gạo bên trong bị lép hoặc biến màu, đôi khi có mùi mốc',
  },
];

const TRICH_INSTRUCTION = `Bạn là bộ tách mô tả triệu chứng bệnh lúa thành dữ liệu có cấu trúc.
Nhiệm vụ: đọc mô tả của người dùng, tách các thông tin vào ĐÚNG 4 chiều dưới đây.

- viTri: vết bệnh nằm ở bộ phận nào (phiến lá, mép lá, chóp lá, bẹ lá, cổ bông, cổ gié, thân, vỏ hạt, rễ...) và phân bố ra sao (rải rác, nhiều vết, liên kết lại...).
- mauSac: màu sắc vết bệnh, kể cả màu viền, màu tâm, quầng bao quanh (nâu, xám tro, vàng, trắng bạc, xanh xám, nâu sẫm...).
- hinhDang: hình dạng/kiểu vết bệnh (hình thoi, mắt én, bầu dục, hạt vừng, tròn, sọc, giọt dầu, mảng loang, vằn vện, chấm nhỏ...).
- dienTien: diễn biến hoặc giai đoạn (ban đầu ra sao rồi chuyển thành gì, lan rộng, liên kết lại, giai đoạn lúa mạ/đẻ nhánh/trổ/chín...).

QUY TẮC BẮT BUỘC:
- CHỈ ghi lại điều người dùng THỰC SỰ nói. TUYỆT ĐỐI KHÔNG suy diễn, không thêm thông tin.
- KHÔNG chẩn đoán bệnh, KHÔNG nêu tên bệnh nào trong kết quả.
- Nếu người dùng không nói gì về một chiều, để chuỗi RỖNG "" cho chiều đó.
- Giữ NGUYÊN VĂN từ ngữ của người dùng, chỉ tách ra chứ không diễn đạt lại.
- Một thông tin chỉ vào ĐÚNG MỘT chiều phù hợp nhất, không lặp ở nhiều chiều.

Ví dụ:
"lá có vết hình thoi viền nâu, giữa xám trắng"
→ viTri: "lá", mauSac: "viền nâu, giữa xám trắng", hinhDang: "hình thoi", dienTien: ""

"vết ban đầu là chấm nhỏ màu xanh xám, sau lan thành bầu dục"
→ viTri: "", mauSac: "màu xanh xám", hinhDang: "chấm nhỏ, bầu dục", dienTien: "ban đầu là chấm nhỏ, sau lan thành bầu dục"`;

interface Ca {
  nhan: string;
  q: string;
  dung?: string;
}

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

interface Chunk {
  benh: string;
  chieu: Chieu;
  vec: number[];
}

/** Kết quả gộp chiều → bệnh, cho một cấu hình. */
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
 * Gộp các chiều đã trích → bệnh.
 * `cungChieu` = true: mỗi chiều chỉ so với chunk CÙNG TÊN chiều (cách b).
 *               false: vét toàn bộ chunk (cách a, như v1).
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
    // Ràng buộc: >=2 chiều bầu, nhất quán, điểm đủ cao.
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
    const res = await ai.models.generateContent({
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
            dienTien: { type: Type.STRING },
          },
          required: ['viTri', 'mauSac', 'hinhDang', 'dienTien'],
        },
      },
    });
    try {
      const p = JSON.parse((res.text ?? '{}').trim()) as Partial<Slots>;
      return {
        viTri: (p.viTri ?? '').trim(),
        mauSac: (p.mauSac ?? '').trim(),
        hinhDang: (p.hinhDang ?? '').trim(),
        dienTien: (p.dienTien ?? '').trim(),
      };
    } catch {
      return { viTri: '', mauSac: '', hinhDang: '', dienTien: '' };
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

  // ── Sinh chunk v2 ──
  const chunks: Chunk[] = [];
  for (const b of BENH_DIMS) {
    for (const ch of CHIEU) {
      const t = b[ch].trim();
      if (t) chunks.push({ benh: b.name, chieu: ch, vec: await embed(t, false) });
    }
  }

  // ── KIỂM CHẤT LƯỢNG CHUNK: chiều nào phân biệt được bệnh? ──
  console.log('\n═══ PHẦN 0 — CHUNK v2 CÓ PHÂN BIỆT ĐƯỢC BỆNH KHÔNG ═══');
  console.log('Với mỗi chiều, đo điểm GIỮA CÁC BỆNH với nhau. Điểm cao = 2 chunk giống');
  console.log('nhau = chiều đó KHÔNG phân biệt được (lỗi của chunk v1).\n');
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

  // ── Trích slot + tính điểm cho mọi ca (một lần, dùng lại cho mọi ngưỡng) ──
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

      // (a) VÉT HẾT: toàn bộ 20 chunk, gộp về bệnh bằng max.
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
    const ok = (chot: boolean, top: string) =>
      nen ? chot && top === c.dung : !chot;

    console.log(`[${c.nhan}] ${c.q.slice(0, 78)}${c.q.length > 78 ? '…' : ''}`);
    console.log(`   ${nen ? `nên chốt: ${c.dung}` : 'KHÔNG được chốt'}`);
    console.log(
      `   slot: ${CHIEU.filter((x) => L.slot[x]).map((x) => `${x}="${L.slot[x].slice(0, 30)}"`).join(' | ') || '(rỗng)'}`,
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

  // ── PHẦN 2: quét ngưỡng cho cả hai cách ──
  console.log('\n═══ PHẦN 2 — QUÉT NGƯỠNG KHỚP CHIỀU ═══');
  console.log('v1 cố định 0.85 làm mảnh ngắn ("lá" = 0.831) bị loại oan → quét từ 0.78.\n');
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
  console.log('  PHẦN 0: chiều nào "QUÁ GIỐNG" thì chunk chiều đó cần viết lại,');
  console.log('          kết quả của nó không đáng tin.');
  console.log('  (b) > (a): so cùng chiều đúng hơn vét hết → ràng buộc theo chiều.');
  console.log('  So cột tốt nhất với NAY để quyết có đáng đổi kiến trúc không.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
