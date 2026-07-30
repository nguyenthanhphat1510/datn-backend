/**
 * TEST Ý TƯỞNG: LLM trích chiều → vét toàn bộ chunk theo chiều → xếp hạng bệnh.
 *
 * Khác mọi script trước (đều so NGUYÊN câu với 1 vector/bệnh):
 *   1. Gemini đọc mô tả, tách thành 4 chiều (viTri/mauSac/hinhDang/dienTien) —
 *      GIỮ TEXT TỰ DO, không map về enum như tài liệu RAG (đỡ phải soạn từ điển,
 *      và "như hạt gạo" vs "bầu dục" vẫn khớp được qua embedding).
 *   2. Mỗi chiều trích được → embed → VÉT toàn bộ chunk của mọi bệnh (không ép
 *      chỉ so cùng tên chiều). Chiều nào khớp là kết quả, không phải đầu vào.
 *   3. Gộp về bệnh, đếm chiều khớp + phát hiện mâu thuẫn (2 chiều cùng loại bầu
 *      cho 2 bệnh khác nhau).
 *
 * HAI CÂU HỎI script này trả lời, theo thứ tự:
 *
 *   A. LLM trích có ỔN ĐỊNH không?  (PHẦN 1)
 *      Mọi thứ phía sau đứng trên khâu này. Chạy CÙNG một câu 3 lần xem có ra cùng
 *      slot; và cho các cách diễn đạt LỆCH của cùng một triệu chứng ("giống con
 *      mắt" / "như mắt én" / "thuôn hai đầu") xem có cùng vào hinhDang.
 *      Nếu không ổn định → ngưỡng hiệu chỉnh phía sau mất ý nghĩa (đúng lý do
 *      noiMoTaTrieuChung hiện tại tránh dùng LLM — xem comment ở service).
 *
 *   B. Xếp hạng bệnh có TỐT HƠN cách hiện tại không?  (PHẦN 2, 3)
 *      So trực tiếp với $vectorSearch one-vector trên cùng bộ ca.
 *
 * Chạy: npx ts-node scripts/_measure-llm-slots.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI, Type } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';
const MODEL = 'gemini-3.1-flash-lite'; // cùng model với chatbot.service.ts

const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

// Chiều trích được phải khớp chunk ở mức này mới tính là "khớp". Chưa hiệu chỉnh —
// phần 3 quét dải.
const NGUONG_KHOP = 0.85;

/** Hướng dẫn Gemini TÁCH mô tả thành 4 chiều. Chỉ tách, KHÔNG chẩn đoán. */
const TRICH_INSTRUCTION = `Bạn là bộ tách mô tả triệu chứng bệnh lúa thành dữ liệu có cấu trúc.
Nhiệm vụ: đọc mô tả của người dùng, tách các thông tin vào ĐÚNG 4 chiều dưới đây.

- viTri: vết bệnh nằm ở bộ phận nào (phiến lá, mép lá, chóp lá, bẹ lá, cổ bông, cổ gié, thân, vỏ hạt, rễ...).
- mauSac: màu sắc của vết bệnh, kể cả màu viền và màu tâm (nâu, xám, vàng, trắng bạc, xanh xám, nâu sẫm...).
- hinhDang: hình dạng/kiểu vết bệnh (hình thoi, mắt én, bầu dục, tròn, sọc, giọt dầu, mảng loang, vằn vện, chấm nhỏ...).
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

const CHIEU = ['viTri', 'mauSac', 'hinhDang', 'dienTien'] as const;
type Chieu = (typeof CHIEU)[number];
type Slots = Record<Chieu, string>;

/**
 * Bảng chiều của 5 bệnh trong DB — nguồn sinh chunk (doc side).
 * Lấy từ _measure-chunk-dims.ts. Chú ý: DB KHÔNG có bệnh "Khô vằn" (đã đổi tên
 * sang "Lem lép hạt" — xem scripts/rename-kho-van-to-lem-lep-hat.ts), nên mô tả
 * khô vằn là ca NGOÀI DB.
 */
const BENH_DIMS: (Slots & { name: string })[] = [
  {
    name: 'Bạc lá (cháy bìa lá)',
    viTri: 'Vết bệnh ở mép lá, gần đỉnh lá',
    mauSac: 'Ban đầu màu vàng xám nhạt',
    hinhDang:
      'Vết bệnh dạng sọc như giọt dầu, sau lan thành vết cháy ở mép lá và đỉnh lá',
    dienTien:
      'Vết lan dần từ mép lá theo chiều dài và chiều rộng, cuối cùng cả lá khô bạc trắng',
  },
  {
    name: 'Lem lép hạt',
    viTri: 'Vết bệnh trên vỏ hạt lúa',
    mauSac: 'Màu nâu thâm khi nhẹ, chuyển nâu đen khi nặng',
    hinhDang: 'Vết nhỏ hoặc lấm màng trên vỏ hạt, mức độ tùy tác nhân gây hại',
    dienTien:
      'Nhẹ thì vết nhỏ rải rác trên vỏ hạt, nặng thì toàn bộ vỏ hạt biến màu',
  },
  {
    name: 'Đạo ôn cổ bông',
    viTri: 'Vết bệnh ở cổ bông, cổ gié, hạt lúa',
    mauSac: 'Màu xám đen',
    hinhDang: 'Ban đầu là chấm nhỏ, sau lan rộng quanh cổ bông',
    dienTien:
      'Xuất hiện ở giai đoạn lúa trổ đến chắc xanh, gây bông bạc và hạt lép lửng',
  },
  {
    name: 'Đạo ôn lá',
    viTri: 'Vết bệnh trên lá lúa',
    mauSac: 'Màu xám đo nhạt',
    hinhDang:
      'Ban đầu là chấm nhỏ, sau lan thành hình bầu dục, rồi thành hình thoi điển hình',
    dienTien:
      'Dạng cấp tính vết liên kết với nhau và vô định hình; dạng mãn tính vết hình thoi rõ, viền nâu, giữa xám tro',
  },
  {
    name: 'Đốm nâu',
    viTri: 'Vết bệnh trên lá lúa',
    mauSac: 'Màu vàng',
    hinhDang:
      'Ban đầu là chấm nhỏ màu vàng, sau chuyển nâu nhạt, rồi thành hình bầu dục giống hạt vừng',
    dienTien:
      'Vết bệnh không liên kết với nhau, số lượng có thể rất nhiều trên một lá',
  },
];

// ── PHẦN 1: kiểm ổn định của khâu trích ──
// Câu chạy LẶP 3 lần để xem LLM có ra cùng slot.
const CA_LAP = 'lá có vết hình thoi viền nâu, giữa xám trắng';
// Các cách diễn đạt LỆCH của CÙNG một triệu chứng — phải cùng vào hinhDang.
const CA_DIEN_DAT_LECH = [
  'lá có vết hình thoi',
  'lá có vết giống con mắt',
  'lá có vết như mắt én',
  'lá có vết thuôn hai đầu',
  'lá có đốm dạng hạt vừng',
  'lá có đốm bầu dục nhỏ',
];

// ── PHẦN 2: bộ ca chính ──
interface Ca {
  nhan: string;
  q: string;
  dung?: string; // undefined = KHÔNG được chốt
}

// Hai đoạn người dùng đưa — nguồn gốc khác nhau nên vai trò khác nhau.
const DOAN_DAO_ON_LA =
  'Vết bệnh ban đầu là những chấm nhỏ màu xanh xám hoặc vết dầu, sau đó phát triển ' +
  'thành hình thoi hoặc bầu dục, viền màu nâu, tâm màu xám trắng. Nếu nặng, các vết ' +
  'bệnh liên kết với nhau làm lá bị cháy khô';

// KHÔ VẰN — KHÔNG có trong 5 bệnh của DB → ca ngoài DB, mô tả rất đặc trưng.
// Đây là phép thử khắt khe nhất: mô tả tốt nhưng bệnh sai.
const DOAN_KHO_VAN =
  'biểu hiện đặc trưng qua các vết bệnh loang lổ trên bẹ và lá. Vết bệnh ban đầu có ' +
  'hình bầu dục, sũng nước, màu lục tối. Sau đó, vết bệnh lớn dần thành hình bầu dục ' +
  'hoặc đám vằn vện giống da hổ, viền màu nâu, tâm chuyển sang màu xám nhạt hoặc trắng xám';

const CAC_CA: Ca[] = [
  // Hai đoạn người dùng đưa.
  { nhan: 'đoạn-ĐạoÔnLá  ', q: DOAN_DAO_ON_LA, dung: 'Đạo ôn lá' },
  { nhan: 'đoạn-KhôVằn⚠  ', q: DOAN_KHO_VAN }, // NGOÀI DB → không được chốt
  // Rút gọn hai đoạn về cỡ nông dân thật gõ.
  {
    nhan: 'ĐạoÔnLá-gọn  ',
    q: 'lá có chấm nhỏ xanh xám, sau thành hình thoi viền nâu tâm xám trắng',
    dung: 'Đạo ôn lá',
  },
  {
    nhan: 'KhôVằn-gọn⚠  ',
    q: 'bẹ lá có đám vằn vện như da hổ, viền nâu, tâm xám trắng',
  },
  // Đối chứng: các bệnh CÓ trong DB, mô tả đặc trưng.
  {
    nhan: 'ĐốmNâu       ',
    q: 'lá có nhiều đốm bầu dục nhỏ như hạt vừng, xung quanh có quầng vàng',
    dung: 'Đốm nâu',
  },
  {
    nhan: 'BạcLá        ',
    q: 'mép lá khô cháy từ chóp vào, có sọc như giọt dầu, chuyển trắng bạc',
    dung: 'Bạc lá (cháy bìa lá)',
  },
  {
    nhan: 'ĐạoÔnCổBông  ',
    q: 'cổ bông bị thâm đen, bông gãy gục ở cổ, hạt lép lửng',
    dung: 'Đạo ôn cổ bông',
  },
  {
    nhan: 'LemLépHạt    ',
    q: 'vỏ hạt lúa có mảng nâu đen, hạt gạo bên trong bị lép và biến màu',
    dung: 'Lem lép hạt',
  },
  // Nghèo → không được chốt.
  { nhan: 'nghèo-1      ', q: 'lá lúa bị đốm nâu' },
  { nhan: 'nghèo-2      ', q: 'lúa bị vàng' },
  // Ngoài DB khác.
  {
    nhan: 'vàngLùn⚠     ',
    q: 'bụi lúa thấp lùn, lá chuyển từ xanh nhạt sang vàng cam, lá xòe ngang 45 độ',
  },
];

interface Chunk {
  benh: string;
  chieu: Chieu;
  vec: number[];
}

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

// Vector đã chuẩn hóa → quy về THANG ATLAS để so cùng ngưỡng production:
//   score_atlas = (1 + cosine) / 2
// (Bài học từ _measure-coverage.ts: so cosine thô với ngưỡng 0.82 là lệch thang.)
function scoreAtlas(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return (1 + s) / 2;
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
      (await diseases
        .find({})
        .project({ name: 1, isActive: 1 })
        .toArray()) as { name: string; isActive?: boolean }[]
    )
      .filter((d) => d.isActive !== false)
      .map((d) => d.name),
  );
  console.log(`\nBệnh trong DB: ${[...tenDb].join(' | ')}`);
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

  // Free tier gemini-3.1-flash-lite giới hạn 15 generate/phút → giãn 4.5s mỗi lần
  // gọi để không bị 429 giữa lúc đo (script chạy lâu hơn nhưng không mất kết quả).
  const nghi = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Gemini tách mô tả thành 4 chiều, dùng responseSchema để buộc đúng shape. */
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
    const raw = (res.text ?? '{}').trim();
    try {
      const p = JSON.parse(raw) as Partial<Slots>;
      return {
        viTri: (p.viTri ?? '').trim(),
        mauSac: (p.mauSac ?? '').trim(),
        hinhDang: (p.hinhDang ?? '').trim(),
        dienTien: (p.dienTien ?? '').trim(),
      };
    } catch {
      console.warn(`  ⚠ Parse JSON thất bại: ${raw.slice(0, 120)}`);
      return { viTri: '', mauSac: '', hinhDang: '', dienTien: '' };
    }
  };

  /** $vectorSearch one-vector — cách HIỆN TẠI, để so sánh. */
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
        {
          $project: {
            name: 1,
            isActive: 1,
            score: { $meta: 'vectorSearchScore' },
          },
        },
      ])
      .toArray()) as { name: string; isActive?: boolean; score: number }[];
    return rows.filter((r) => r.isActive !== false);
  };

  // ── Sinh chunk (doc side): 5 bệnh × 4 chiều ──
  const chunks: Chunk[] = [];
  for (const b of BENH_DIMS) {
    for (const ch of CHIEU) {
      const t = b[ch].trim();
      if (t) chunks.push({ benh: b.name, chieu: ch, vec: await embed(t, false) });
    }
  }
  console.log(`Chunk: ${chunks.length} (${BENH_DIMS.length} bệnh × ${CHIEU.length} chiều)\n`);

  // ══════════ PHẦN 1: LLM trích có ổn định không ══════════
  console.log('═══ PHẦN 1 — ĐỘ ỔN ĐỊNH CỦA KHÂU TRÍCH ═══');
  console.log('Mọi thứ phía sau đứng trên khâu này. Không ổn định → ngưỡng vô nghĩa.\n');

  console.log(`1a. CÙNG một câu, chạy 3 lần: "${CA_LAP}"`);
  const lap: Slots[] = [];
  for (let i = 0; i < 3; i++) lap.push(await trichSlot(CA_LAP));
  for (let i = 0; i < 3; i++) {
    console.log(
      `   lần ${i + 1}: ${CHIEU.map((c) => `${c}="${lap[i][c]}"`).join('  ')}`,
    );
  }
  const giongNhau = CHIEU.every((c) => lap[0][c] === lap[1][c] && lap[1][c] === lap[2][c]);
  console.log(
    `   → ${giongNhau ? '✓ 3 lần GIỐNG HỆT (tất định trên thực tế)' : '✗ CÓ KHÁC BIỆT giữa các lần'}\n`,
  );

  // 1b (diễn đạt lệch) đã chạy ở lần đo trước: 6/6 câu đều trích đúng vào hinhDang
  // ("hình thoi" / "vết giống con mắt" / "mắt én" / "thuôn hai đầu" / "đốm dạng hạt
  // vừng" / "đốm bầu dục nhỏ"). Bỏ khỏi script để tiết kiệm quota free tier —
  // CA_DIEN_DAT_LECH giữ lại để chạy tay khi cần kiểm lại.
  console.log(`1b. Diễn đạt lệch: đã kiểm ${CA_DIEN_DAT_LECH.length}/6 câu ĐẠT ở lần đo trước (bỏ để tiết kiệm quota)\n`);

  // ══════════ PHẦN 2: xếp hạng bệnh ══════════
  console.log('\n\n═══ PHẦN 2 — XẾP HẠNG BỆNH: slot+chunk vs HIỆN TẠI ═══');
  console.log('⚠ = ca NGOÀI DB (Khô vằn không còn trong DB, đã đổi sang Lem lép hạt)');
  console.log(`Ngưỡng: score >= ${VECTOR_MIN_SCORE} | gap >= ${DISEASE_AMBIGUOUS_GAP} | chiều khớp >= ${NGUONG_KHOP}\n`);

  // Lưu lại để phần 3 quét ngưỡng không phải gọi API lại.
  const luuSlot: Slots[] = [];
  const luuDiemChieu: Map<Chieu, { benh: string; s: number }[]>[] = [];

  let dungMoi = 0;
  let dungNay = 0;

  for (const c of CAC_CA) {
    const slot = await trichSlot(c.q);
    luuSlot.push(slot);

    // Mỗi chiều TRÍCH ĐƯỢC → embed → VÉT toàn bộ chunk (không ép cùng tên chiều).
    const diemTheoChieu = new Map<Chieu, { benh: string; s: number }[]>();
    for (const ch of CHIEU) {
      const t = slot[ch];
      if (!t) continue;
      const qv = await embed(t, true);
      const xh = chunks
        .map((k) => ({ benh: k.benh, chieu: k.chieu, s: scoreAtlas(qv, k.vec) }))
        .sort((a, b) => b.s - a.s);
      // Gộp về bệnh bằng MAX (một bệnh có 4 chunk, lấy chunk khớp nhất).
      const theoBenh = new Map<string, number>();
      for (const r of xh) {
        theoBenh.set(r.benh, Math.max(theoBenh.get(r.benh) ?? -1, r.s));
      }
      diemTheoChieu.set(
        ch,
        [...theoBenh.entries()]
          .map(([benh, s]) => ({ benh, s }))
          .sort((a, b) => b.s - a.s),
      );
    }
    luuDiemChieu.push(diemTheoChieu);

    // Gộp các chiều: mỗi chiều bầu cho bệnh top-1 của nó (nếu vượt NGUONG_KHOP).
    const phieu = new Map<string, number>();
    const scoreMax = new Map<string, number>();
    const ct: string[] = [];
    for (const [ch, xh] of diemTheoChieu) {
      const t1 = xh[0];
      for (const r of xh) {
        scoreMax.set(r.benh, Math.max(scoreMax.get(r.benh) ?? -1, r.s));
      }
      if (t1 && t1.s >= NGUONG_KHOP) {
        phieu.set(t1.benh, (phieu.get(t1.benh) ?? 0) + 1);
        ct.push(`${ch}→${t1.benh.slice(0, 10)}(${t1.s.toFixed(3)})`);
      } else {
        ct.push(`${ch}→— (${t1 ? t1.s.toFixed(3) : '-'})`);
      }
    }
    const soChieuTrich = [...diemTheoChieu.keys()].length;
    const soPhieu = [...phieu.values()].reduce((s, x) => s + x, 0);
    const xepPhieu = [...phieu.entries()].sort((a, b) => b[1] - a[1]);
    const topMoi = xepPhieu[0];
    const covMoi = soPhieu > 0 && topMoi ? topMoi[1] / soPhieu : 0;
    const scoreMoi = topMoi ? (scoreMax.get(topMoi[0]) ?? NaN) : NaN;
    // Ràng buộc: >=2 chiều bầu, nhất quán, và điểm đủ cao.
    const chotMoi = soPhieu >= 2 && covMoi >= 0.8 && scoreMoi >= VECTOR_MIN_SCORE;

    // Cách HIỆN TẠI để so.
    const rowsNay = await timBenhHienTai(c.q);
    const t1 = rowsNay[0];
    const t2 = rowsNay[1];
    const gapNay = t1 && t2 ? t1.score - t2.score : NaN;
    const chotNay =
      (t1?.score ?? 0) >= VECTOR_MIN_SCORE &&
      !Number.isNaN(gapNay) &&
      gapNay >= DISEASE_AMBIGUOUS_GAP;

    const nen = c.dung !== undefined;
    const okMoi = nen ? chotMoi && topMoi?.[0] === c.dung : !chotMoi;
    const okNay = nen ? chotNay && t1?.name === c.dung : !chotNay;
    if (okMoi) dungMoi++;
    if (okNay) dungNay++;

    console.log(`[${c.nhan}] ${c.q.slice(0, 82)}${c.q.length > 82 ? '…' : ''}`);
    console.log(`   ${nen ? `nên chốt: ${c.dung}` : 'KHÔNG được chốt'}`);
    console.log(
      `   slot: ${CHIEU.filter((x) => slot[x]).map((x) => `${x}="${slot[x].slice(0, 34)}"`).join(' | ') || '(rỗng)'}`,
    );
    console.log(`   ${ct.join('  ')}`);
    console.log(
      `   MỚI ${okMoi ? '✓' : '✗'} ${chotMoi ? 'CHỐT ' : 'không '} score=${
        Number.isNaN(scoreMoi) ? '  -  ' : scoreMoi.toFixed(3)
      } chiều=${soPhieu}/${soChieuTrich} cov=${covMoi.toFixed(2)}  ${topMoi?.[0] ?? '-'}`,
    );
    console.log(
      `   NAY ${okNay ? '✓' : '✗'} ${chotNay ? 'CHỐT ' : 'không '} score=${
        t1?.score.toFixed(3) ?? '  -  '
      } gap=${Number.isNaN(gapNay) ? '  -  ' : gapNay.toFixed(3)}        ${t1?.name ?? '-'}`,
    );
    console.log('');
  }

  console.log(`TỔNG: MỚI (slot+chunk) ${dungMoi}/${CAC_CA.length}  |  NAY (one-vector) ${dungNay}/${CAC_CA.length}`);

  // ══════════ PHẦN 3: quét ngưỡng khớp chiều ══════════
  console.log('\n\n═══ PHẦN 3 — QUÉT NGƯỠNG KHỚP CHIỀU (thang Atlas) ═══');
  console.log('Dùng lại slot + điểm đã tính ở phần 2, không gọi API lại.\n');
  const H = 'ngưỡng || đúng/tổng | chi tiết ca sai';
  console.log(H);
  console.log('-'.repeat(70));
  for (const ng of [0.8, 0.82, 0.84, 0.85, 0.86, 0.88, 0.9]) {
    let d = 0;
    const sai: string[] = [];
    for (let i = 0; i < CAC_CA.length; i++) {
      const c = CAC_CA[i];
      const phieu = new Map<string, number>();
      const scoreMax = new Map<string, number>();
      for (const [, xh] of luuDiemChieu[i]) {
        const t1 = xh[0];
        for (const r of xh) {
          scoreMax.set(r.benh, Math.max(scoreMax.get(r.benh) ?? -1, r.s));
        }
        if (t1 && t1.s >= ng) phieu.set(t1.benh, (phieu.get(t1.benh) ?? 0) + 1);
      }
      const sp = [...phieu.values()].reduce((s, x) => s + x, 0);
      const xep = [...phieu.entries()].sort((a, b) => b[1] - a[1]);
      const top = xep[0];
      const cov = sp > 0 && top ? top[1] / sp : 0;
      const sc = top ? (scoreMax.get(top[0]) ?? NaN) : NaN;
      const chot = sp >= 2 && cov >= 0.8 && sc >= VECTOR_MIN_SCORE;
      const ok = c.dung !== undefined ? chot && top?.[0] === c.dung : !chot;
      if (ok) d++;
      else sai.push(c.nhan.trim());
    }
    console.log(`  ${ng.toFixed(2)} || ${d}/${CAC_CA.length}       | ${sai.join(', ')}`);
  }

  console.log('\nĐỌC KẾT QUẢ:');
  console.log('  PHẦN 1 là điều kiện tiên quyết: trích không ổn định thì bỏ hướng này.');
  console.log('  PHẦN 2: MỚI > NAY thì hướng slot+chunk đáng làm.');
  console.log('  Ca ⚠ Khô vằn: mô tả RẤT đặc trưng nhưng bệnh NGOÀI DB — cấu hình nào chặn được?');
  console.log(`\nCHI PHÍ ĐÃ DÙNG: ~${3 + CA_DIEN_DAT_LECH.length + CAC_CA.length} lượt generate + ~${chunks.length + CAC_CA.length * 5} lần embed`);

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
