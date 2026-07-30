/**
 * ĐO THỬ (không sửa gì trong DB): so 4 cách biểu diễn bệnh thành vector, dùng bảng
 * đặc trưng 6 chiều đã tách tay (xem BENH_DIMS bên dưới).
 *
 * Bối cảnh: _measure-chunk-vs-single.ts đo ra KHÔNG KẾT LUẬN ĐƯỢC vì `symptoms` của
 * mỗi bệnh trong DB chỉ có 1 phần tử → "1 triệu chứng = 1 vector" ra đúng 1 chunk/bệnh,
 * tức là y hệt cách hiện tại. Muốn có nhiều vector/bệnh thì phải có nguồn chunk thật —
 * bảng 6 chiều này chính là nguồn đó.
 *
 * Bốn cách đo:
 *   A. HIỆN TẠI     — 1 vector/bệnh, lấy thẳng field `embedding` trong DB (không embed lại).
 *   B. GỘP 6 CHIỀU  — 1 vector/bệnh, nhưng text là 6 chiều nối lại (đo riêng để biết
 *                     phần cải thiện đến từ DỮ LIỆU TỐT HƠN hay từ KIẾN TRÚC nhiều vector).
 *   C. CHUNK 4 CHIỀU— 4 vector/bệnh (viTri, mauSac, hinhDang, dacDiemRieng). Bỏ dienTien
 *                     và dieuKien — xem lý do ở LOAI_KHOI_VECTOR.
 *   D. CHUNK 5 CHIỀU— như C, thêm dienTien. Để xem chiều đó giúp hay làm loãng.
 *
 * B là cột đối chứng quan trọng nhất: nếu B đã tốt gần bằng C/D thì không cần đổi
 * kiến trúc, chỉ cần thay text nguồn — rẻ hơn nhiều.
 *
 * Chạy: npx ts-node scripts/_measure-chunk-dims.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

const HIEN_TAI = { minScore: 0.82, gap: 0.015 };

// Ngưỡng tạm để đếm `hits` (số chiều khớp). Chưa hiệu chỉnh — chỉ để xem hits có
// phân biệt được đặc trưng vs mơ hồ hay không.
const CHUNK_HIT = 0.75;

/**
 * Bảng đặc trưng 6 chiều, nhập từ bảng người dùng đã tách tay. BA SỬA ĐỔI so với
 * bảng gốc, mỗi sửa đổi có lý do đo lường:
 *
 * 1) Ký tự "→" viết lại thành tiếng Việt ("sau lan thành", "rồi thành"). Embedding
 *    không hiểu mũi tên — nó thành token lạ, làm nhiễu vector. Cùng thông tin nhưng
 *    diễn đạt bằng tiếng Việt là dạng model đã được huấn luyện.
 *
 * 2) `dieuKien` (điều kiện thuận lợi) GIỮ trong bảng nhưng KHÔNG đưa vào vector.
 *    Người dùng tả vết bệnh trên ruộng, không tả thời tiết → chiều này không bao giờ
 *    khớp câu hỏi, chỉ làm loãng. Thêm nữa 2/5 bệnh để trống.
 *
 * 3) `dacDiemRieng` của Đạo ôn lá viết lại từ giọng SIÊU DỮ LIỆU sang giọng MÔ TẢ.
 *    Gốc: "Phân biệt 2 dạng: cấp tính (liên kết lớn) và mãn tính (hình thoi rõ...)"
 *    — đây là câu nói với người đọc tài liệu, không phải câu người dùng sẽ gõ.
 *    Sửa thành mô tả trực tiếp vết bệnh để khớp được với mô tả của nông dân.
 */
interface BenhDims {
  name: string; // phải khớp CHÍNH XÁC field `name` trong collection diseases
  viTri: string;
  mauSac: string;
  hinhDang: string;
  dienTien: string;
  dacDiemRieng: string;
  dieuKien: string; // KHÔNG dùng cho vector, giữ để tham chiếu
}

const BENH_DIMS: BenhDims[] = [
  {
    name: 'Bạc lá (cháy bìa lá)',
    viTri: 'Vết bệnh ở mép lá, gần đỉnh lá',
    mauSac: 'Ban đầu màu vàng xám nhạt',
    hinhDang:
      'Vết bệnh dạng sọc như giọt dầu, sau lan thành vết cháy ở mép lá và đỉnh lá',
    dienTien:
      'Vết lan dần từ mép lá theo chiều dài và chiều rộng, cuối cùng cả lá khô bạc trắng',
    dacDiemRieng:
      'Ranh giới rõ giữa phần vết cháy và phần xanh của lá bởi đường nâu sẫm; có giọt keo màu vàng hoặc hạt nhỏ như trứng cá khi khô',
    dieuKien: 'Sáng sớm còn sương, ngày mưa ẩm ướt',
  },
  {
    name: 'Lem lép hạt',
    viTri: 'Vết bệnh trên vỏ hạt lúa',
    mauSac: 'Màu nâu thâm khi nhẹ, chuyển nâu đen khi nặng',
    hinhDang: 'Vết nhỏ hoặc lấm màng trên vỏ hạt, mức độ tùy tác nhân gây hại',
    dienTien:
      'Nhẹ thì vết nhỏ rải rác trên vỏ hạt, nặng thì toàn bộ vỏ hạt biến màu',
    dacDiemRieng:
      'Hạt gạo bên trong bị lép hoặc biến màu, đôi khi có mùi mốc',
    dieuKien: 'Tùy loài vi sinh vật gây hại',
  },
  {
    name: 'Đạo ôn cổ bông',
    viTri: 'Vết bệnh ở cổ bông, cổ gié, hạt lúa',
    mauSac: 'Màu xám đen',
    hinhDang: 'Ban đầu là chấm nhỏ, sau lan rộng quanh cổ bông',
    dienTien:
      'Xuất hiện ở giai đoạn lúa trổ đến chắc xanh, gây bông bạc và hạt lép lửng',
    dacDiemRieng:
      'Gây hại đúng lúc lúa trổ bông nên ảnh hưởng năng suất nặng, bông bị gãy gục ở cổ',
    dieuKien: 'Trùng giai đoạn lúa trổ bông',
  },
  {
    name: 'Đạo ôn lá',
    viTri: 'Vết bệnh trên lá lúa',
    mauSac: 'Màu xám đo nhạt',
    hinhDang:
      'Ban đầu là chấm nhỏ, sau lan thành hình bầu dục, rồi thành hình thoi điển hình',
    dienTien:
      'Dạng cấp tính vết liên kết với nhau và vô định hình; dạng mãn tính vết hình thoi rõ, viền nâu, giữa xám tro',
    // Viết lại từ giọng siêu dữ liệu sang giọng mô tả trực tiếp (sửa đổi 3).
    dacDiemRieng:
      'Vết hình thoi như mắt én, viền nâu sẫm, phần giữa màu xám tro; vết cấp tính liên kết thành mảng lớn không định hình',
    dieuKien: '',
  },
  {
    name: 'Đốm nâu',
    viTri: 'Vết bệnh trên lá lúa',
    mauSac: 'Màu vàng',
    hinhDang:
      'Ban đầu là chấm nhỏ màu vàng, sau chuyển nâu nhạt, rồi thành hình bầu dục giống hạt vừng',
    dienTien:
      'Vết bệnh không liên kết với nhau, số lượng có thể rất nhiều trên một lá',
    dacDiemRieng:
      'Vết điển hình màu nâu, có quầng vàng xung quanh; bệnh nặng làm lá vàng và khô dần',
    dieuKien: '',
  },
];

// Chiều KHÔNG đưa vào vector, kèm lý do — xem comment của BENH_DIMS.
const LOAI_KHOI_VECTOR = ['dieuKien'] as const;

// Cặp bệnh KHÓ TÁCH NHẤT: cùng ở lá, cùng "chấm nhỏ → hình bầu dục", màu nâu/xám.
// Chỉ khác "hình thoi" (Đạo ôn lá) vs "quầng vàng" + "giống hạt vừng" (Đốm nâu).
// Đo riêng vì đây là phép thử khắt khe nhất: nếu chunk không tách được cặp này thì
// gap sẽ luôn nhỏ dù các cặp khác có tách tốt.
const CAP_KHO = ['Đạo ôn lá', 'Đốm nâu'];

const CASES: { q: string; kind: string; dung?: string }[] = [
  // nghèo
  { q: 'lúa bị vàng', kind: 'nghèo' },
  { q: 'lá lúa bị bệnh', kind: 'nghèo' },
  { q: 'cây bị héo', kind: 'nghèo' },
  // mơ hồ
  { q: 'lá lúa bị đốm nâu', kind: 'mơ hồ' },
  { q: 'lá lúa bị vàng', kind: 'mơ hồ' },
  { q: 'lá bị cháy', kind: 'mơ hồ' },
  { q: 'thân lúa bị thối', kind: 'mơ hồ' },
  // đặc trưng — `dung` là bệnh KỲ VỌNG, để tính độ chính xác top-1.
  {
    q: 'lá có vết hình thoi màu nâu',
    kind: 'đặc trưng',
    dung: 'Đạo ôn lá',
  },
  {
    q: 'lá có đốm hình mắt én, giữa xám tro',
    kind: 'đặc trưng',
    dung: 'Đạo ôn lá',
  },
  {
    q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám',
    kind: 'đặc trưng',
    dung: 'Bạc lá (cháy bìa lá)',
  },
  {
    q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép',
    kind: 'đặc trưng',
    dung: 'Đạo ôn cổ bông',
  },
  {
    q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng',
    kind: 'đặc trưng',
    dung: 'Đốm nâu',
  },
  {
    q: 'lá có đốm nâu, xung quanh có quầng vàng',
    kind: 'đặc trưng',
    dung: 'Đốm nâu',
  },
  {
    q: 'vỏ hạt có mảng nâu đen, hạt lép biến màu',
    kind: 'đặc trưng',
    dung: 'Lem lép hạt',
  },
  {
    q: 'mép lá có sọc như giọt dầu, có giọt keo vàng',
    kind: 'đặc trưng',
    dung: 'Bạc lá (cháy bìa lá)',
  },
  // NGOÀI DB — kỳ vọng bị chặn (không có `dung`).
  { q: 'rầy nâu chích hút làm lúa cháy rầy khô vàng cả đám', kind: 'NGOÀI DB' },
  {
    q: 'cây lúa lùn hẳn, lá xoăn xoắn vặn, đẻ nhánh nhiều mà không trổ',
    kind: 'NGOÀI DB',
  },
  { q: 'rễ lúa bị tuyến trùng nổi u sần, cây còi cọc vàng', kind: 'NGOÀI DB' },
  { q: 'lúa bị ngộ độc phèn, rễ đen thối, lá vàng đỏ gạch', kind: 'NGOÀI DB' },
  { q: 'sâu cuốn lá cuốn lá lúa lại thành ống ăn phần xanh', kind: 'NGOÀI DB' },
  { q: 'ốc bươu vàng cắn ngang thân lúa non', kind: 'NGOÀI DB' },
];

interface Chunk {
  benh: string;
  chieu: string;
  text: string;
  vec: number[];
}

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

// Vector đã chuẩn hóa → dot product chính là cosine (giống $vectorSearch cosine).
function cosine(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

interface Diem {
  max: number;
  hits: number;
  chieuKhop: string;
}

/** Gộp chunk → bệnh bằng MAX (không avg: người dùng tả thiếu chiều là bình thường). */
function chamDiemChunk(chunks: Chunk[], qv: number[]): Map<string, Diem> {
  const out = new Map<string, Diem>();
  for (const c of chunks) {
    const s = cosine(qv, c.vec);
    const cur = out.get(c.benh) ?? { max: -1, hits: 0, chieuKhop: '' };
    if (s > cur.max) {
      cur.max = s;
      cur.chieuKhop = c.chieu;
    }
    if (s >= CHUNK_HIT) cur.hits++;
    out.set(c.benh, cur);
  }
  return out;
}

function xepHang(m: Map<string, Diem>): { name: string; d: Diem }[] {
  return [...m.entries()]
    .map(([name, d]) => ({ name, d }))
    .sort((a, b) => b.d.max - a.d.max);
}

interface KetQua {
  top1: string;
  score: number;
  gap: number;
  hits: number;
  chieuKhop: string;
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

  const docs = (await client
    .db()
    .collection('diseases')
    .find({})
    .project({ name: 1, embedding: 1, isActive: 1 })
    .toArray()) as unknown as {
    name: string;
    embedding?: number[];
    isActive?: boolean;
  }[];
  const active = docs.filter((d) => d.isActive !== false);

  // Đối chiếu tên: BENH_DIMS phải khớp đúng tên trong DB, lệch một chữ là đo sai bệnh.
  const tenDb = new Set(active.map((d) => d.name));
  const thieu = BENH_DIMS.filter((b) => !tenDb.has(b.name)).map((b) => b.name);
  const chuaCoDims = [...tenDb].filter(
    (n) => !BENH_DIMS.some((b) => b.name === n),
  );
  if (thieu.length) {
    console.error(`✗ Tên trong BENH_DIMS không có trong DB: ${thieu.join(', ')}`);
    console.error(`  Tên thật trong DB: ${[...tenDb].join(', ')}`);
    process.exit(1);
  }
  if (chuaCoDims.length) {
    console.warn(
      `⚠ Bệnh trong DB chưa có trong BENH_DIMS (sẽ thiếu ở cách B/C/D): ${chuaCoDims.join(', ')}\n`,
    );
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

  // ---- A: 1 vector/bệnh, lấy thẳng từ DB (không embed lại → khớp hệ đang chạy).
  const cachA = active
    .filter((d) => (d.embedding?.length ?? 0) === EMBEDDING_DIM)
    .map((d) => ({ name: d.name, vec: normVec(d.embedding!) }));
  if (cachA.length !== active.length) {
    console.warn(
      `⚠ ${active.length - cachA.length}/${active.length} bệnh thiếu embedding ${EMBEDDING_DIM} chiều — cách A đo thiếu.\n`,
    );
  }

  // Các chiều dùng cho vector, theo từng cách.
  const CHIEU_C = ['viTri', 'mauSac', 'hinhDang', 'dacDiemRieng'] as const;
  const CHIEU_D = [...CHIEU_C, 'dienTien'] as const;

  // ---- B: 1 vector/bệnh từ 5 chiều nối lại (cùng nguồn text với D, khác kiến trúc).
  const cachB: { name: string; vec: number[] }[] = [];
  for (const b of BENH_DIMS) {
    const text = CHIEU_D.map((k) => b[k]).filter((s) => s.trim()).join('. ');
    cachB.push({ name: b.name, vec: await embed(text, false) });
  }

  // ---- C & D: chunk theo chiều. Embed một lần cho tập chiều lớn (D) rồi C lọc lại
  // từ đó — tiết kiệm gọi API, và bảo đảm C/D dùng đúng cùng vector cho cùng chiều.
  const chunkD: Chunk[] = [];
  for (const b of BENH_DIMS) {
    for (const chieu of CHIEU_D) {
      const text = b[chieu].trim();
      if (!text) continue;
      chunkD.push({
        benh: b.name,
        chieu,
        text,
        vec: await embed(text, false),
      });
    }
  }
  const chunkC = chunkD.filter((c) =>
    (CHIEU_C as readonly string[]).includes(c.chieu),
  );

  console.log(
    `\nDữ liệu: ${active.length} bệnh active | A: ${cachA.length} vector | ` +
      `B: ${cachB.length} vector | C: ${chunkC.length} chunk | D: ${chunkD.length} chunk`,
  );
  console.log(`Chiều loại khỏi vector: ${LOAI_KHOI_VECTOR.join(', ')}`);
  console.log(
    `Ngưỡng đang chạy (tham chiếu): score >= ${HIEN_TAI.minScore}, gap >= ${HIEN_TAI.gap} | hits đếm ở >= ${CHUNK_HIT}\n`,
  );

  // ================= PHẦN 1: bảng chi tiết =================
  console.log('═══ PHẦN 1 — CHI TIẾT TỪNG CÂU (4 cách song song) ═══\n');

  // Gom số liệu để tổng hợp.
  const gaps: Record<string, Map<string, number[]>> = {
    A: new Map(),
    B: new Map(),
    C: new Map(),
    D: new Map(),
  };
  const scores: Record<string, Map<string, number[]>> = {
    A: new Map(),
    B: new Map(),
    C: new Map(),
    D: new Map(),
  };
  const hitsAll: Record<string, Map<string, number[]>> = {
    C: new Map(),
    D: new Map(),
  };
  // Độ chính xác top-1 trên nhóm "đặc trưng" (có `dung`).
  const dungTop1: Record<string, number> = { A: 0, B: 0, C: 0, D: 0 };
  let soCauCoDapAn = 0;

  const push = (
    m: Map<string, number[]>,
    kind: string,
    v: number,
  ): void => {
    if (Number.isNaN(v)) return;
    if (!m.has(kind)) m.set(kind, []);
    m.get(kind)!.push(v);
  };

  for (const c of CASES) {
    const qv = await embed(c.q, true);

    const oneVec = (ds: { name: string; vec: number[] }[]): KetQua => {
      const r = ds
        .map((d) => ({ name: d.name, s: cosine(qv, d.vec) }))
        .sort((a, b) => b.s - a.s);
      return {
        top1: r[0]?.name ?? '-',
        score: r[0]?.s ?? NaN,
        gap: r.length > 1 ? r[0].s - r[1].s : NaN,
        hits: -1,
        chieuKhop: '-',
      };
    };
    const chunkRes = (chs: Chunk[]): KetQua => {
      const r = xepHang(chamDiemChunk(chs, qv));
      return {
        top1: r[0]?.name ?? '-',
        score: r[0]?.d.max ?? NaN,
        gap: r.length > 1 ? r[0].d.max - r[1].d.max : NaN,
        hits: r[0]?.d.hits ?? 0,
        chieuKhop: r[0]?.d.chieuKhop ?? '-',
      };
    };

    const kq: Record<string, KetQua> = {
      A: oneVec(cachA),
      B: oneVec(cachB),
      C: chunkRes(chunkC),
      D: chunkRes(chunkD),
    };

    if (c.dung) soCauCoDapAn++;
    for (const k of ['A', 'B', 'C', 'D']) {
      push(gaps[k], c.kind, kq[k].gap);
      push(scores[k], c.kind, kq[k].score);
      if (c.dung && kq[k].top1 === c.dung) dungTop1[k]++;
      if (k === 'C' || k === 'D') push(hitsAll[k], c.kind, kq[k].hits);
    }

    console.log(`[${c.kind}] ${c.q}${c.dung ? `   (đúng: ${c.dung})` : ''}`);
    for (const k of ['A', 'B', 'C', 'D']) {
      const r = kq[k];
      const dau = c.dung ? (r.top1 === c.dung ? '✓' : '✗') : ' ';
      const extra =
        r.hits >= 0 ? ` hits=${r.hits} chiều=${r.chieuKhop}` : '';
      console.log(
        `   ${k} ${dau} ${r.score.toFixed(3)} gap=${
          Number.isNaN(r.gap) ? ' -  ' : r.gap.toFixed(3)
        } ${r.top1.slice(0, 20).padEnd(20)}${extra}`,
      );
    }
    console.log('');
  }

  // ================= PHẦN 2: cặp khó tách =================
  console.log(
    `\n═══ PHẦN 2 — CẶP KHÓ TÁCH: ${CAP_KHO.join(' vs ')} ═══`,
  );
  console.log(
    'Hai bệnh cùng ở lá, cùng "chấm nhỏ → bầu dục". Nếu chunk không tách được cặp',
  );
  console.log('này thì gap sẽ luôn nhỏ dù các cặp khác tách tốt.\n');

  const CAU_CAP_KHO = [
    { q: 'lá có vết hình thoi, viền nâu, giữa xám tro', dung: 'Đạo ôn lá' },
    { q: 'lá có đốm hình mắt én', dung: 'Đạo ôn lá' },
    { q: 'lá có đốm nâu bầu dục như hạt vừng, có quầng vàng', dung: 'Đốm nâu' },
    { q: 'lá nhiều đốm nâu nhỏ không liên kết nhau', dung: 'Đốm nâu' },
  ];
  for (const c of CAU_CAP_KHO) {
    const qv = await embed(c.q, true);
    console.log(`${c.q}   (đúng: ${c.dung})`);
    for (const [ten, chs] of [
      ['C', chunkC],
      ['D', chunkD],
    ] as [string, Chunk[]][]) {
      // Chỉ so hai bệnh trong cặp để thấy chênh lệch trực tiếp.
      const chiCap = chs.filter((x) => CAP_KHO.includes(x.benh));
      const r = xepHang(chamDiemChunk(chiCap, qv));
      const d = r.length > 1 ? r[0].d.max - r[1].d.max : NaN;
      const dau = r[0]?.name === c.dung ? '✓' : '✗';
      console.log(
        `   ${ten} ${dau} ${r.map((x) => `${x.name}=${x.d.max.toFixed(3)}(${x.d.chieuKhop})`).join('  ')}  Δ=${d.toFixed(3)}`,
      );
    }
    // Cách A để so: 1 vector thì tách được cặp này không?
    const rA = cachA
      .filter((d) => CAP_KHO.includes(d.name))
      .map((d) => ({ name: d.name, s: cosine(qv, d.vec) }))
      .sort((a, b) => b.s - a.s);
    if (rA.length > 1) {
      console.log(
        `   A ${rA[0].name === c.dung ? '✓' : '✗'} ${rA.map((x) => `${x.name}=${x.s.toFixed(3)}`).join('  ')}  Δ=${(rA[0].s - rA[1].s).toFixed(3)}`,
      );
    }
    console.log('');
  }

  // ================= TỔNG HỢP =================
  console.log('\n═══ TỔNG HỢP ═══\n');

  const tb = (xs: number[]) =>
    xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
  const f = (v: number) => (Number.isNaN(v) ? '  -  ' : v.toFixed(3));

  console.log('Độ chính xác top-1 trên nhóm "đặc trưng":');
  for (const k of ['A', 'B', 'C', 'D']) {
    console.log(
      `  ${k}: ${dungTop1[k]}/${soCauCoDapAn}  (${((dungTop1[k] / soCauCoDapAn) * 100).toFixed(0)}%)`,
    );
  }

  console.log('\nSCORE top-1 trung bình theo nhóm (cần: đặc trưng CAO, còn lại THẤP):');
  const H = 'nhóm      ||    A       B       C       D';
  console.log(H);
  console.log('-'.repeat(H.length));
  for (const kind of ['nghèo', 'mơ hồ', 'đặc trưng', 'NGOÀI DB']) {
    console.log(
      `${kind.padEnd(9)} || ${['A', 'B', 'C', 'D']
        .map((k) => f(tb(scores[k].get(kind) ?? [])))
        .join('   ')}`,
    );
  }

  console.log('\nGAP top1-top2 trung bình theo nhóm:');
  console.log(H);
  console.log('-'.repeat(H.length));
  for (const kind of ['nghèo', 'mơ hồ', 'đặc trưng', 'NGOÀI DB']) {
    console.log(
      `${kind.padEnd(9)} || ${['A', 'B', 'C', 'D']
        .map((k) => f(tb(gaps[k].get(kind) ?? [])))
        .join('   ')}`,
    );
  }

  console.log('\nKHOẢNG TRỐNG — chỗ đặt ngưỡng. Tính bằng:');
  console.log('  min(gap của "đặc trưng")  -  max(gap của nghèo/mơ hồ/NGOÀI DB)');
  console.log('Dương = tách được, đặt ngưỡng vào giữa. Âm = hai vùng chồng nhau,');
  console.log('không ngưỡng nào tách được (đây là tình trạng HIỆN TẠI của cách A).\n');
  for (const k of ['A', 'B', 'C', 'D']) {
    const dt = gaps[k].get('đặc trưng') ?? [];
    const xau = [
      ...(gaps[k].get('nghèo') ?? []),
      ...(gaps[k].get('mơ hồ') ?? []),
      ...(gaps[k].get('NGOÀI DB') ?? []),
    ];
    const minDt = Math.min(...dt);
    const maxXau = Math.max(...xau);
    const kt = minDt - maxXau;
    console.log(
      `  ${k}: min(đặc trưng)=${f(minDt)}  max(xấu)=${f(maxXau)}  →  khoảng trống=${kt > 0 ? '+' : ''}${kt.toFixed(3)} ${kt > 0 ? '✓ tách được' : '✗ chồng nhau'}`,
    );
  }

  console.log('\nSCORE — khoảng trống theo cách tính tương tự (cho ngưỡng sàn):');
  for (const k of ['A', 'B', 'C', 'D']) {
    const dt = scores[k].get('đặc trưng') ?? [];
    const xau = [
      ...(scores[k].get('nghèo') ?? []),
      ...(scores[k].get('mơ hồ') ?? []),
      ...(scores[k].get('NGOÀI DB') ?? []),
    ];
    const minDt = Math.min(...dt);
    const maxXau = Math.max(...xau);
    const kt = minDt - maxXau;
    console.log(
      `  ${k}: min(đặc trưng)=${f(minDt)}  max(xấu)=${f(maxXau)}  →  khoảng trống=${kt > 0 ? '+' : ''}${kt.toFixed(3)} ${kt > 0 ? '✓ tách được' : '✗ chồng nhau'}`,
    );
  }

  console.log('\nHITS trung bình theo nhóm (tín hiệu số chiều khớp, chỉ C/D):');
  console.log('nhóm      ||    C       D');
  console.log('-'.repeat(30));
  for (const kind of ['nghèo', 'mơ hồ', 'đặc trưng', 'NGOÀI DB']) {
    console.log(
      `${kind.padEnd(9)} || ${['C', 'D']
        .map((k) => (tb(hitsAll[k].get(kind) ?? [])).toFixed(1).padStart(5))
        .join('   ')}`,
    );
  }

  console.log('\nĐỌC KẾT QUẢ:');
  console.log('  B >> A  → phần cải thiện đến từ TEXT 6 CHIỀU, không cần đổi kiến trúc.');
  console.log('  C/D >> B → kiến trúc nhiều vector mới là thứ tạo khác biệt, đáng đổi.');
  console.log('  C ≈ D    → chiều dienTien không thêm gì, bỏ cho gọn.');
  console.log('  hits tách được nhóm → dùng làm tín hiệu thứ hai cạnh gap.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
