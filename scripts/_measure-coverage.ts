/**
 * ĐO THỬ (không sửa gì trong DB): so 4 cách quyết định chốt bệnh ở nhánh trieu_chung.
 *
 * Hai trục độc lập, ghép thành 4 cấu hình — cần đủ 4 để biết cải thiện (nếu có) đến
 * từ trục nào, chứ không chỉ biết "cấu hình 4 tốt hơn cấu hình 1":
 *
 *                        │ query = CÂU GỘP        │ query = TỪNG MÔ TẢ (coverage)
 *   ─────────────────────┼────────────────────────┼──────────────────────────────
 *   doc = 1 vector/bệnh  │ (1) HIỆN TẠI           │ (2) chỉ cắt nhỏ QUERY
 *   doc = 4 chunk/bệnh   │ (3) chỉ cắt nhỏ DOC    │ (4) cắt cả hai
 *
 * (1) là mốc so sánh — đúng cách chatbot đang chạy (noiMoTaTrieuChung nối các lượt
 *     thành một câu rồi embed một lần).
 * (3) đã đo ở _measure-chunk-dims.ts: đúng 7/8 vs 8/8 của one-vector, vì max-pooling
 *     cho một chunk khớp nhầm thắng cả bệnh (câu "hình thoi màu nâu" → chunk
 *     dacDiemRieng "vết màu nâu, quầng vàng" của Đốm nâu thắng chunk hinhDang của
 *     Đạo ôn). Đo lại ở đây để so trực tiếp trong cùng một lần chạy.
 * (4) là giả thuyết đang xét: cắt query thành từng mô tả thì mảnh "màu nâu" không
 *     còn đi kèm "hình thoi" để làm lệch → có thể chữa được lỗi của (3), đồng thời
 *     chunk giúp mô tả NGẮN vẫn có tín hiệu (so màu với màu, không bị 3 chiều kia
 *     làm loãng).
 *
 * COVERAGE — cách tính, xem chamDiemCoverage():
 *   1. embed TỪNG mô tả riêng (không nối)
 *   2. mỗi mô tả "bầu" cho bệnh điểm cao nhất CỦA RIÊNG NÓ, nhưng chỉ khi thắng
 *      bệnh nhì một khoảng >= NGUONG_PHIEU (không đủ → PHIẾU TRẮNG, không tính ai)
 *   3. soPhieu  = số mô tả có bầu
 *      coverage = phiếu của bệnh top / soPhieu
 *   4. chốt khi: soPhieu >= 2 VÀ coverage >= NGUONG_COVERAGE VÀ score >= 0.82
 *
 * Phiếu trắng là cơ chế loại mô tả nghèo: "lúa bị vàng" khớp gần bằng nhau với mọi
 * bệnh → chênh lệch ~0 → không được tính là bằng chứng.
 *
 * Chạy: npx ts-node scripts/_measure-coverage.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

// Giữ NGUYÊN ngưỡng đang chạy trong chatbot.service.ts — người dùng đã quyết không
// đổi số này, nên mọi cấu hình đều phải đạt nó mới được chốt.
const VECTOR_MIN_SCORE = 0.82;

// Ngưỡng coverage: tỷ lệ mô tả (có bầu) cùng chỉ về bệnh top. 0.8 nghĩa là 2 mô tả
// phải 2/2, 3 mô tả phải 3/3 (2/3 = 0.67 < 0.8). Chưa hiệu chỉnh.
const NGUONG_COVERAGE = 0.8;

// Chênh lệch top1-top2 để một mô tả được tính là "có bầu". THAM SỐ QUAN TRỌNG NHẤT
// của coverage: đặt cao thì mọi mô tả thành phiếu trắng (không bao giờ chốt), đặt
// thấp thì mô tả nghèo cũng có phiếu (mất tác dụng lọc). Script quét dải này ở phần
// cuối; giá trị dưới đây chỉ dùng cho bảng chi tiết.
const NGUONG_PHIEU = 0.05;
const DAI_QUET_PHIEU = [0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.10];

/**
 * Bảng đặc trưng theo chiều — nguồn sinh chunk cho cấu hình (3) và (4).
 * Lấy từ _measure-chunk-dims.ts (đã viết lại "→" thành tiếng Việt, bỏ dieuKien vì
 * người dùng tả vết bệnh chứ không tả thời tiết). Xem file đó để biết lý do đầy đủ.
 */
interface BenhDims {
  name: string; // phải khớp CHÍNH XÁC field `name` trong collection diseases
  viTri: string;
  mauSac: string;
  hinhDang: string;
  dacDiemRieng: string;
}

const BENH_DIMS: BenhDims[] = [
  {
    name: 'Bạc lá (cháy bìa lá)',
    viTri: 'Vết bệnh ở mép lá, gần đỉnh lá',
    mauSac: 'Ban đầu màu vàng xám nhạt',
    hinhDang:
      'Vết bệnh dạng sọc như giọt dầu, sau lan thành vết cháy ở mép lá và đỉnh lá',
    dacDiemRieng:
      'Ranh giới rõ giữa phần vết cháy và phần xanh của lá bởi đường nâu sẫm; có giọt keo màu vàng hoặc hạt nhỏ như trứng cá khi khô',
  },
  {
    name: 'Lem lép hạt',
    viTri: 'Vết bệnh trên vỏ hạt lúa',
    mauSac: 'Màu nâu thâm khi nhẹ, chuyển nâu đen khi nặng',
    hinhDang: 'Vết nhỏ hoặc lấm màng trên vỏ hạt, mức độ tùy tác nhân gây hại',
    dacDiemRieng: 'Hạt gạo bên trong bị lép hoặc biến màu, đôi khi có mùi mốc',
  },
  {
    name: 'Đạo ôn cổ bông',
    viTri: 'Vết bệnh ở cổ bông, cổ gié, hạt lúa',
    mauSac: 'Màu xám đen',
    hinhDang: 'Ban đầu là chấm nhỏ, sau lan rộng quanh cổ bông',
    dacDiemRieng:
      'Gây hại đúng lúc lúa trổ bông nên ảnh hưởng năng suất nặng, bông bị gãy gục ở cổ',
  },
  {
    name: 'Đạo ôn lá',
    viTri: 'Vết bệnh trên lá lúa',
    mauSac: 'Màu xám đo nhạt',
    hinhDang:
      'Ban đầu là chấm nhỏ, sau lan thành hình bầu dục, rồi thành hình thoi điển hình',
    dacDiemRieng:
      'Vết hình thoi như mắt én, viền nâu sẫm, phần giữa màu xám tro; vết cấp tính liên kết thành mảng lớn không định hình',
  },
  {
    name: 'Đốm nâu',
    viTri: 'Vết bệnh trên lá lúa',
    mauSac: 'Màu vàng',
    hinhDang:
      'Ban đầu là chấm nhỏ màu vàng, sau chuyển nâu nhạt, rồi thành hình bầu dục giống hạt vừng',
    dacDiemRieng:
      'Vết điển hình màu nâu, có quầng vàng xung quanh; bệnh nặng làm lá vàng và khô dần',
  },
];

const CHIEU = ['viTri', 'mauSac', 'hinhDang', 'dacDiemRieng'] as const;

/**
 * Ca test: mỗi ca là DANH SÁCH các lượt mô tả (mô phỏng người dùng tả nhiều lượt).
 *
 * `dung` = bệnh kỳ vọng khi ca này ĐÁNG được chốt; `undefined` = ca này KHÔNG được
 * chốt (nghèo hoặc chéo bệnh). Đây là nhãn để tính đúng/sai, không phải đầu vào.
 *
 * Bốn nhóm, mỗi nhóm nhắm một tình huống khác nhau trong flow:
 *
 *  totDayDu   — 2-3 mô tả đặc trưng CÙNG một bệnh. Điều kiện tốt nhất, PHẢI chốt.
 *  boSungNgan — mô tả 1 đặc trưng + mô tả 2 RẤT NGẮN ("màu nâu"). Đây là hành vi
 *               thật sau khi bot hỏi thêm ("Màu sắc vết bệnh — nâu, xám, vàng?").
 *               Ca mà chunk kỳ vọng thắng one-vector: so màu với màu thì mảnh ngắn
 *               vẫn có tín hiệu, còn so với nguyên đoạn symptoms thì bị loãng.
 *               PHẢI chốt (người dùng bổ sung đúng, cùng bệnh).
 *  cheoBenh   — mô tả 1 của bệnh A, mô tả 2 của bệnh B. Ca coverage sinh ra để chặn.
 *               KHÔNG được chốt.
 *  ngheo      — mô tả quá chung. KHÔNG được chốt.
 */
interface Ca {
  nhom: 'totDayDu' | 'boSungNgan' | 'cheoBenh' | 'ngheo';
  luot: string[];
  dung?: string;
}

const CAC_CA: Ca[] = [
  // ── totDayDu: phải chốt ────────────────────────────────────────────────
  {
    nhom: 'totDayDu',
    luot: ['lá có vết hình thoi như mắt én', 'viền nâu sẫm, giữa xám tro'],
    dung: 'Đạo ôn lá',
  },
  {
    nhom: 'totDayDu',
    luot: [
      'lá có nhiều đốm bầu dục nhỏ như hạt vừng',
      'xung quanh vết có quầng vàng',
    ],
    dung: 'Đốm nâu',
  },
  {
    nhom: 'totDayDu',
    luot: [
      'mép lá khô cháy từ chóp vào',
      'có sọc như giọt dầu, chuyển trắng bạc',
    ],
    dung: 'Bạc lá (cháy bìa lá)',
  },
  {
    nhom: 'totDayDu',
    luot: ['cổ bông bị thâm đen', 'bông gãy gục ở cổ, hạt lép lửng'],
    dung: 'Đạo ôn cổ bông',
  },
  {
    nhom: 'totDayDu',
    luot: [
      'vỏ hạt lúa có mảng nâu đen',
      'hạt gạo bên trong bị lép và biến màu',
    ],
    dung: 'Lem lép hạt',
  },
  {
    nhom: 'totDayDu',
    luot: [
      'lá lúa có vết bệnh',
      'vết hình thoi, viền nâu',
      'phần giữa màu xám tro',
    ],
    dung: 'Đạo ôn lá',
  },

  // ── boSungNgan: phải chốt (bổ sung đúng, cùng bệnh, nhưng câu 2 rất ngắn) ──
  {
    nhom: 'boSungNgan',
    luot: ['lá có vết hình thoi', 'màu nâu'],
    dung: 'Đạo ôn lá',
  },
  {
    nhom: 'boSungNgan',
    luot: ['lá có đốm như hạt vừng', 'có quầng vàng'],
    dung: 'Đốm nâu',
  },
  {
    nhom: 'boSungNgan',
    luot: ['mép lá bị cháy', 'trắng bạc'],
    dung: 'Bạc lá (cháy bìa lá)',
  },
  {
    nhom: 'boSungNgan',
    luot: ['vỏ hạt có vết', 'nâu đen'],
    dung: 'Lem lép hạt',
  },

  // ── cheoBenh: KHÔNG được chốt ─────────────────────────────────────────
  {
    nhom: 'cheoBenh',
    // hình thoi = Đạo ôn lá; cháy từ chóp = Bạc lá
    luot: ['lá có vết hình thoi', 'mép lá khô cháy từ chóp vào'],
  },
  {
    nhom: 'cheoBenh',
    // quầng vàng = Đốm nâu; giọt keo vàng = Bạc lá
    luot: ['lá có đốm nâu quầng vàng', 'có giọt keo màu vàng ở mép lá'],
  },
  {
    nhom: 'cheoBenh',
    // vỏ hạt = Lem lép hạt; cổ bông gãy gục = Đạo ôn cổ bông
    luot: ['vỏ hạt có mảng nâu đen', 'cổ bông thâm đen bông gãy gục'],
  },
  {
    nhom: 'cheoBenh',
    // mắt én = Đạo ôn lá; hạt vừng + quầng vàng = Đốm nâu (cặp KHÓ TÁCH NHẤT)
    luot: ['lá có vết hình thoi mắt én', 'đốm bầu dục như hạt vừng, quầng vàng'],
  },
  {
    nhom: 'cheoBenh',
    // 2 mô tả bệnh A + 1 mô tả bệnh B → ca "lệch" (4 đúng 2 sai thu nhỏ)
    luot: [
      'lá có vết hình thoi',
      'viền nâu sẫm giữa xám tro',
      'vỏ hạt lúa có mảng nâu đen',
    ],
  },

  // ── ngheo: KHÔNG được chốt ────────────────────────────────────────────
  { nhom: 'ngheo', luot: ['lúa bị vàng'] },
  { nhom: 'ngheo', luot: ['lá lúa bị bệnh'] },
  { nhom: 'ngheo', luot: ['lúa bị vàng', 'lá vàng dần'] },
  { nhom: 'ngheo', luot: ['cây bị héo', 'lá có vết'] },
];

interface Chunk {
  benh: string;
  chieu: string;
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

/** Điểm của từng bệnh cho MỘT vector query. doc = 1 vector/bệnh. */
function diemOneVector(
  docs: { name: string; vec: number[] }[],
  qv: number[],
): { name: string; s: number }[] {
  return docs
    .map((d) => ({ name: d.name, s: cosine(qv, d.vec) }))
    .sort((a, b) => b.s - a.s);
}

/** Điểm của từng bệnh cho MỘT vector query. doc = nhiều chunk/bệnh, gộp bằng MAX. */
function diemChunk(
  chunks: Chunk[],
  qv: number[],
): { name: string; s: number; chieu: string }[] {
  const m = new Map<string, { s: number; chieu: string }>();
  for (const c of chunks) {
    const s = cosine(qv, c.vec);
    const cur = m.get(c.benh);
    if (!cur || s > cur.s) m.set(c.benh, { s, chieu: c.chieu });
  }
  return [...m.entries()]
    .map(([name, v]) => ({ name, s: v.s, chieu: v.chieu }))
    .sort((a, b) => b.s - a.s);
}

interface KetQua {
  top1: string;
  score: number;
  chot: boolean;
  // Chỉ có ở cấu hình coverage.
  soPhieu?: number;
  soLuot?: number;
  coverage?: number;
  chiTietPhieu?: string;
}

/** Cấu hình dùng CÂU GỘP: nối các lượt như noiMoTaTrieuChung rồi chấm một lần. */
function chamDiemCauGop(
  xepHang: { name: string; s: number }[],
): KetQua {
  const top = xepHang[0];
  return {
    top1: top?.name ?? '-',
    score: top?.s ?? NaN,
    // Câu gộp không có coverage → điều kiện chốt chỉ còn ngưỡng sàn (gap đã bỏ).
    chot: (top?.s ?? 0) >= VECTOR_MIN_SCORE,
  };
}

/**
 * Cấu hình COVERAGE: mỗi lượt mô tả bầu cho một bệnh, rồi đếm phiếu.
 * `xepHangTungLuot[i]` là bảng xếp hạng bệnh cho mô tả thứ i.
 */
function chamDiemCoverage(
  xepHangTungLuot: { name: string; s: number }[][],
  nguongPhieu: number,
): KetQua {
  const phieu = new Map<string, number>();
  // Điểm cao nhất mà mỗi bệnh đạt được qua các lượt — dùng cho điều kiện score.
  const scoreMax = new Map<string, number>();
  const chiTiet: string[] = [];

  for (const xh of xepHangTungLuot) {
    for (const r of xh) {
      scoreMax.set(r.name, Math.max(scoreMax.get(r.name) ?? -1, r.s));
    }
    const t1 = xh[0];
    const t2 = xh[1];
    const chenh = t1 && t2 ? t1.s - t2.s : Infinity;
    if (t1 && chenh >= nguongPhieu) {
      phieu.set(t1.name, (phieu.get(t1.name) ?? 0) + 1);
      chiTiet.push(`${t1.name.slice(0, 12)}(Δ${chenh.toFixed(3)})`);
    } else {
      chiTiet.push(`trắng(Δ${chenh === Infinity ? '∞' : chenh.toFixed(3)})`);
    }
  }

  const soPhieu = [...phieu.values()].reduce((s, x) => s + x, 0);
  const xepPhieu = [...phieu.entries()].sort((a, b) => b[1] - a[1]);
  const top = xepPhieu[0];
  const coverage = soPhieu > 0 && top ? top[1] / soPhieu : 0;
  const score = top ? (scoreMax.get(top[0]) ?? NaN) : NaN;

  return {
    top1: top?.[0] ?? '-',
    score,
    soPhieu,
    soLuot: xepHangTungLuot.length,
    coverage,
    chiTietPhieu: chiTiet.join(' | '),
    chot:
      soPhieu >= 2 && coverage >= NGUONG_COVERAGE && score >= VECTOR_MIN_SCORE,
  };
}

/** Ca này ĐÁNG được chốt hay không (theo nhãn `dung`). */
function nenChot(c: Ca): boolean {
  return c.dung !== undefined;
}

/** Quyết định có đúng không: chốt đúng bệnh, hoặc không chốt khi không nên chốt. */
function dungKhong(c: Ca, kq: KetQua): boolean {
  if (nenChot(c)) return kq.chot && kq.top1 === c.dung;
  return !kq.chot;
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

  // Đối chiếu tên: lệch một chữ là đo sai bệnh.
  const tenDb = new Set(active.map((d) => d.name));
  const thieu = BENH_DIMS.filter((b) => !tenDb.has(b.name)).map((b) => b.name);
  if (thieu.length) {
    console.error(`✗ Tên trong BENH_DIMS không có trong DB: ${thieu.join(', ')}`);
    console.error(`  Tên thật trong DB: ${[...tenDb].join(', ')}`);
    process.exit(1);
  }
  // Nhãn `dung` cũng phải khớp tên thật, không thì mọi ca totDayDu đều tính sai.
  const nhanLa = new Set(CAC_CA.map((c) => c.dung).filter(Boolean) as string[]);
  const nhanSai = [...nhanLa].filter((n) => !tenDb.has(n));
  if (nhanSai.length) {
    console.error(`✗ Nhãn 'dung' không khớp tên trong DB: ${nhanSai.join(', ')}`);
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

  // ── doc = 1 vector/bệnh: lấy thẳng embedding trong DB (khớp hệ đang chạy) ──
  const oneVec = active
    .filter((d) => (d.embedding?.length ?? 0) === EMBEDDING_DIM)
    .map((d) => ({ name: d.name, vec: normVec(d.embedding!) }));
  if (oneVec.length !== active.length) {
    console.warn(
      `⚠ ${active.length - oneVec.length}/${active.length} bệnh thiếu embedding ${EMBEDDING_DIM} chiều — cấu hình 1,2 đo thiếu.\n`,
    );
  }

  // ── doc = 4 chunk/bệnh ──
  const chunks: Chunk[] = [];
  for (const b of BENH_DIMS) {
    for (const chieu of CHIEU) {
      const text = b[chieu].trim();
      if (!text) continue;
      chunks.push({ benh: b.name, chieu, vec: await embed(text, false) });
    }
  }

  // ── embed query: câu gộp + từng lượt, cho mọi ca ──
  // Gộp bằng ', ' đúng như noiMoTaTrieuChung().
  const qCauGop: number[][] = [];
  const qTungLuot: number[][][] = [];
  for (const c of CAC_CA) {
    qCauGop.push(await embed(c.luot.join(', '), true));
    const vs: number[][] = [];
    for (const l of c.luot) vs.push(await embed(l, true));
    qTungLuot.push(vs);
  }

  console.log(
    `\nDữ liệu: ${active.length} bệnh active | one-vector: ${oneVec.length} | chunk: ${chunks.length} (${CHIEU.length} chiều/bệnh)`,
  );
  console.log(
    `Ngưỡng: score >= ${VECTOR_MIN_SCORE} (giữ nguyên) | coverage >= ${NGUONG_COVERAGE} | phiếu Δ >= ${NGUONG_PHIEU} | soPhieu >= 2`,
  );
  console.log(`Số ca: ${CAC_CA.length} | gap: ĐÃ BỎ khỏi mọi cấu hình\n`);

  // ================= PHẦN 1: chi tiết từng ca =================
  console.log('═══ PHẦN 1 — CHI TIẾT TỪNG CA (4 cấu hình) ═══');
  console.log('(1) 1vec+gộp = HIỆN TẠI | (2) 1vec+từng lượt | (3) chunk+gộp | (4) chunk+từng lượt\n');

  // Đếm đúng/sai theo nhóm cho từng cấu hình.
  const dem: Record<string, Map<string, { dung: number; tong: number }>> = {
    '1': new Map(),
    '2': new Map(),
    '3': new Map(),
    '4': new Map(),
  };
  const ghiDem = (cfg: string, nhom: string, ok: boolean) => {
    const m = dem[cfg];
    const cur = m.get(nhom) ?? { dung: 0, tong: 0 };
    cur.tong++;
    if (ok) cur.dung++;
    m.set(nhom, cur);
  };

  for (let i = 0; i < CAC_CA.length; i++) {
    const c = CAC_CA[i];
    const kq: Record<string, KetQua> = {
      '1': chamDiemCauGop(diemOneVector(oneVec, qCauGop[i])),
      '2': chamDiemCoverage(
        qTungLuot[i].map((qv) => diemOneVector(oneVec, qv)),
        NGUONG_PHIEU,
      ),
      '3': chamDiemCauGop(diemChunk(chunks, qCauGop[i])),
      '4': chamDiemCoverage(
        qTungLuot[i].map((qv) => diemChunk(chunks, qv)),
        NGUONG_PHIEU,
      ),
    };

    console.log(
      `[${c.nhom}] ${c.luot.join('  |  ')}\n   ${nenChot(c) ? `→ nên chốt: ${c.dung}` : '→ KHÔNG được chốt'}`,
    );
    for (const cfg of ['1', '2', '3', '4']) {
      const r = kq[cfg];
      const ok = dungKhong(c, r);
      ghiDem(cfg, c.nhom, ok);
      const cov =
        r.coverage !== undefined
          ? ` cov=${r.coverage.toFixed(2)} phiếu=${r.soPhieu}/${r.soLuot}`
          : '';
      console.log(
        `   (${cfg}) ${ok ? '✓' : '✗'} ${r.chot ? 'CHỐT ' : 'không '} ${
          Number.isNaN(r.score) ? '  -  ' : r.score.toFixed(3)
        }${cov}  ${r.top1.slice(0, 20)}`,
      );
      if (r.chiTietPhieu) console.log(`        ${r.chiTietPhieu}`);
    }
    console.log('');
  }

  // ================= PHẦN 2: tổng hợp theo nhóm =================
  console.log('\n═══ PHẦN 2 — ĐÚNG/SAI THEO NHÓM ═══');
  console.log('totDayDu + boSungNgan: đúng = chốt ĐÚNG bệnh');
  console.log('cheoBenh + ngheo:      đúng = KHÔNG chốt\n');

  const NHOM = ['totDayDu', 'boSungNgan', 'cheoBenh', 'ngheo'] as const;
  const H = 'cấu hình          || ' + NHOM.map((n) => n.padEnd(11)).join('| ') + '|| TỔNG';
  console.log(H);
  console.log('-'.repeat(H.length));
  const TEN_CFG: Record<string, string> = {
    '1': '1vec+gộp (NAY)',
    '2': '1vec+từng lượt',
    '3': 'chunk+gộp',
    '4': 'chunk+từng lượt',
  };
  for (const cfg of ['1', '2', '3', '4']) {
    const cells = NHOM.map((n) => {
      const v = dem[cfg].get(n);
      return v ? `${v.dung}/${v.tong}`.padEnd(11) : '-'.padEnd(11);
    });
    let td = 0;
    let tt = 0;
    for (const v of dem[cfg].values()) {
      td += v.dung;
      tt += v.tong;
    }
    console.log(
      `(${cfg}) ${TEN_CFG[cfg].padEnd(14)}|| ${cells.join('| ')}|| ${td}/${tt}`,
    );
  }

  // ================= PHẦN 3: quét ngưỡng phiếu =================
  console.log('\n\n═══ PHẦN 3 — QUÉT NGƯỠNG PHIẾU (Δ top1-top2 để một mô tả có bầu) ═══');
  console.log('Tham số quyết định nhất của coverage. Chỉ áp cho cấu hình (2) và (4).');
  console.log('Cần tìm giá trị mà totDayDu+boSungNgan CHỐT ĐÚNG, cheoBenh+ngheo KHÔNG chốt.\n');

  const H3 =
    'Δ phiếu || (2) totDay boSung cheo  nghèo TỔNG || (4) totDay boSung cheo  nghèo TỔNG';
  console.log(H3);
  console.log('-'.repeat(H3.length));

  for (const nguong of DAI_QUET_PHIEU) {
    const row: string[] = [];
    for (const cfg of ['2', '4'] as const) {
      const d = new Map<string, { dung: number; tong: number }>();
      for (let i = 0; i < CAC_CA.length; i++) {
        const c = CAC_CA[i];
        const xh = qTungLuot[i].map((qv) =>
          cfg === '2' ? diemOneVector(oneVec, qv) : diemChunk(chunks, qv),
        );
        const r = chamDiemCoverage(xh, nguong);
        const cur = d.get(c.nhom) ?? { dung: 0, tong: 0 };
        cur.tong++;
        if (dungKhong(c, r)) cur.dung++;
        d.set(c.nhom, cur);
      }
      let td = 0;
      let tt = 0;
      for (const v of d.values()) {
        td += v.dung;
        tt += v.tong;
      }
      row.push(
        NHOM.map((n) => {
          const v = d.get(n);
          return (v ? `${v.dung}/${v.tong}` : '-').padStart(6);
        }).join(' ') + `  ${td}/${tt}`,
      );
    }
    console.log(`  ${nguong.toFixed(2)}  ||     ${row[0]} ||     ${row[1]}`);
  }

  console.log('\nĐỌC KẾT QUẢ:');
  console.log('  (2) > (1)  → cắt nhỏ QUERY là thứ có tác dụng (coverage đáng làm).');
  console.log('  (4) > (2)  → chunk thêm giá trị trên nền coverage (đáng tạo collection).');
  console.log('  (4) ≈ (2)  → chunk không thêm gì; làm coverage với one-vector là đủ,');
  console.log('               KHÔNG cần collection chunk mới.');
  console.log('  cheoBenh   → cột quan trọng nhất: ca mà coverage sinh ra để chặn.');
  console.log('  boSungNgan → ca mà chunk kỳ vọng thắng (mảnh ngắn so cùng chiều).');
  console.log('\nCỠ MẪU: 19 ca / 5 bệnh — đủ để loại phương án tệ, CHƯA đủ để chốt ngưỡng.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
