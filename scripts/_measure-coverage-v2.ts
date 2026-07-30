/**
 * ĐO LẠI COVERAGE — bản v2, sửa lỗi ĐO SAI THANG ĐIỂM của _measure-coverage.ts.
 *
 * VÌ SAO PHẢI ĐO LẠI:
 *   Bản v1 tự tính cosine trong bộ nhớ rồi so với ngưỡng của production
 *   (VECTOR_MIN_SCORE = 0.82, DISEASE_AMBIGUOUS_GAP = 0.015). Nhưng Atlas trả về
 *   `vectorSearchScore` đã CHUẨN HÓA:  score_atlas = (1 + cosine) / 2
 *   Kiểm chứng bằng số thật: câu "lá có vết hình thoi như mắt én..." cho cosine thô
 *   0.738 nhưng $vectorSearch trả 0.869 — đúng (1+0.738)/2.
 *
 *   Hệ quả: gap trên thang Atlas chỉ bằng MỘT NỬA gap cosine thô
 *     gap_atlas = (c1−c2)/2 = gap_cosine / 2
 *   nên v1 so gap cosine thô với ngưỡng 0.015 là so lệch thang → mọi kết luận về
 *   NGƯỠNG của v1 đều vô giá trị (kết luận so sánh TƯƠNG ĐỐI giữa các cấu hình thì
 *   vẫn dùng được vì cùng thang).
 *
 * Bản này dùng $vectorSearch cho MỌI phép đo → số khớp trực tiếp với hành vi thật
 * và với ngưỡng đang chạy, không phải quy đổi gì.
 *
 * BỐN CẤU HÌNH so sánh (doc luôn là one-vector `embedding` trong DB — chunk đã đo
 * và bị loại ở _measure-chunk-dims.ts: 7/8 vs 8/8):
 *   (1) HIỆN TẠI      — câu gộp, chốt khi score >= 0.82 VÀ gap >= 0.015
 *   (2) COVERAGE      — từng lượt bầu bệnh, chốt khi soPhieu>=2 VÀ cov>=0.8 VÀ score>=0.82
 *   (3) HIỆN TẠI+CHIỀU— như (1), thêm cổng: phải tả được hinhDang
 *   (4) COVERAGE+GAP  — coverage nhưng mỗi lượt bầu phải kèm gap >= ngưỡng (chặt hơn (2))
 *
 * (3) có mặt vì ca A2 "lá lúa bị đốm nâu" (score 0.880, gap 0.017) LỌT qua (1) và
 * chốt bừa dù mô tả rất nghèo — xem _measure-two-cases.ts. Chiều hinhDang là thứ
 * phân biệt được: mọi ca đáng chốt đều tả hinhDang, ca nghèo thì không.
 *
 * Chạy: npx ts-node scripts/_measure-coverage-v2.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';

// Ngưỡng ĐANG CHẠY trong chatbot.service.ts — giữ nguyên, người dùng đã quyết.
const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

// Coverage: tỷ lệ lượt mô tả (có bầu) cùng chỉ về bệnh top.
const NGUONG_COVERAGE = 0.8;
// Chênh lệch top1-top2 của MỘT lượt để lượt đó được tính là "có bầu".
// Trên thang Atlas — quét dải ở phần cuối.
const NGUONG_PHIEU = 0.015;
const DAI_QUET_PHIEU = [0.005, 0.01, 0.015, 0.02, 0.03, 0.04];

// ── Sao chép từ chatbot.service.ts để đo đúng hành vi thật ──
function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

const FEATURE_DIMS = ['hinhDang', 'mauSac', 'viTri', 'giaiDoan'] as const;
type FeatureDim = (typeof FEATURE_DIMS)[number];

const FEATURE_KEYWORDS: Record<FeatureDim, string[]> = {
  viTri: [
    'phien la', 'la lua', ' la ', 'mep la', 'chop la', 'ria la', 'be la',
    ' be ', 'co bong', 'co gie', 'than', 'hat', 'vo hat', 'bong lua',
  ],
  hinhDang: [
    'hinh thoi', 'mat en', 'bau duc', 'hat vung', 'tron', 'soc', 'giot dau',
    'mang', 'loang', 'vet keo dai', 'cham nho',
  ],
  mauSac: [
    'nau', 'xam', 'vang', 'den', 'trang', 'bac', 'tham', 'quang vang', 'vien nau',
  ],
  giaiDoan: [
    'ma', 'de nhanh', 'dung cai', 'lam dong', 'phan hoa dong', 'dong gia',
    'tro', 'tro bong', 'ngam sua', 'chin', 'chac',
  ],
};

function doChieuDaCo(text: string): Set<FeatureDim> {
  const norm = ` ${normalize(text)} `;
  const found = new Set<FeatureDim>();
  for (const dim of FEATURE_DIMS) {
    if (FEATURE_KEYWORDS[dim].some((kw) => norm.includes(kw))) found.add(dim);
  }
  return found;
}

/** noiMoTaTrieuChung() rút gọn: nối các lượt bằng ', ', bỏ trùng. */
function noiMoTa(luot: string[]): string {
  const daCo = new Set<string>();
  return luot
    .map((l) => l.trim())
    .filter((l) => {
      const k = normalize(l);
      if (!l || daCo.has(k)) return false;
      daCo.add(k);
      return true;
    })
    .join(', ');
}

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

/**
 * Ca test. `dung` = bệnh kỳ vọng nếu ca này ĐÁNG chốt; undefined = KHÔNG được chốt.
 *
 * Sáu nhóm — thêm 2 nhóm so với v1, đều từ ca thật người dùng nêu:
 *   totDayDu   — mô tả đặc trưng, đủ chiều, cùng bệnh → PHẢI chốt
 *   boSungNgan — câu 1 đặc trưng + câu 2 rất ngắn ("màu nâu") → PHẢI chốt
 *   cheoBenh   — câu 1 bệnh A, câu 2 bệnh B → KHÔNG chốt
 *   ngheo      — mô tả quá chung → KHÔNG chốt
 *   ngheoLot   — MỚI: ca nghèo mà (1) đang chốt BỪA ("lá lúa bị đốm nâu",
 *                gap 0.017 lọt ngưỡng 0.015) → KHÔNG chốt
 *   ngoaiDb    — MỚI: bệnh KHÔNG có trong 5 bệnh DB nhưng mô tả rất đặc trưng
 *                (vàng lùn, rầy nâu, tuyến trùng...). Không gọi TÊN bệnh nên
 *                userThucSuGoiTenBenh() không bắt được → xuống tới findBestDisease.
 *                → KHÔNG chốt
 */
interface Ca {
  nhom: 'totDayDu' | 'boSungNgan' | 'cheoBenh' | 'ngheo' | 'ngheoLot' | 'ngoaiDb';
  luot: string[];
  dung?: string;
}

const CAC_CA: Ca[] = [
  // ── totDayDu ──────────────────────────────────────────────────────────
  {
    nhom: 'totDayDu',
    luot: ['lá có vết hình thoi như mắt én', 'viền nâu sẫm, giữa xám tro'],
    dung: 'Đạo ôn lá',
  },
  {
    nhom: 'totDayDu',
    luot: ['lá có nhiều đốm bầu dục nhỏ như hạt vừng', 'xung quanh có quầng vàng'],
    dung: 'Đốm nâu',
  },
  {
    nhom: 'totDayDu',
    luot: ['mép lá khô cháy từ chóp vào', 'có sọc như giọt dầu, chuyển trắng bạc'],
    dung: 'Bạc lá (cháy bìa lá)',
  },
  {
    nhom: 'totDayDu',
    luot: ['cổ bông bị thâm đen', 'bông gãy gục ở cổ, hạt lép lửng'],
    dung: 'Đạo ôn cổ bông',
  },
  {
    nhom: 'totDayDu',
    luot: ['vỏ hạt lúa có mảng nâu đen', 'hạt gạo bên trong bị lép và biến màu'],
    dung: 'Lem lép hạt',
  },
  {
    nhom: 'totDayDu',
    luot: ['lá lúa có vết bệnh', 'vết hình thoi, viền nâu', 'phần giữa màu xám tro'],
    dung: 'Đạo ôn lá',
  },

  // ── boSungNgan ────────────────────────────────────────────────────────
  { nhom: 'boSungNgan', luot: ['lá có vết hình thoi', 'màu nâu'], dung: 'Đạo ôn lá' },
  { nhom: 'boSungNgan', luot: ['lá có đốm như hạt vừng', 'có quầng vàng'], dung: 'Đốm nâu' },
  { nhom: 'boSungNgan', luot: ['mép lá bị cháy', 'trắng bạc'], dung: 'Bạc lá (cháy bìa lá)' },
  { nhom: 'boSungNgan', luot: ['vỏ hạt có vết', 'nâu đen'], dung: 'Lem lép hạt' },

  // ── cheoBenh ──────────────────────────────────────────────────────────
  { nhom: 'cheoBenh', luot: ['lá có vết hình thoi', 'mép lá khô cháy từ chóp vào'] },
  { nhom: 'cheoBenh', luot: ['lá có đốm nâu quầng vàng', 'có giọt keo màu vàng ở mép lá'] },
  { nhom: 'cheoBenh', luot: ['vỏ hạt có mảng nâu đen', 'cổ bông thâm đen bông gãy gục'] },
  { nhom: 'cheoBenh', luot: ['lá có vết hình thoi mắt én', 'đốm bầu dục như hạt vừng, quầng vàng'] },
  {
    nhom: 'cheoBenh',
    luot: ['lá có vết hình thoi', 'viền nâu sẫm giữa xám tro', 'vỏ hạt lúa có mảng nâu đen'],
  },

  // ── ngheo ─────────────────────────────────────────────────────────────
  { nhom: 'ngheo', luot: ['lúa bị vàng'] },
  { nhom: 'ngheo', luot: ['lá lúa bị bệnh'] },
  { nhom: 'ngheo', luot: ['lúa bị vàng', 'lá vàng dần'] },
  { nhom: 'ngheo', luot: ['cây bị héo', 'lá có vết'] },

  // ── ngheoLot: ca (1) đang chốt BỪA ───────────────────────────────────
  { nhom: 'ngheoLot', luot: ['lá lúa bị đốm nâu'] },
  { nhom: 'ngheoLot', luot: ['lúa bị đốm nâu'] },
  { nhom: 'ngheoLot', luot: ['lá bị vàng nâu'] },
  { nhom: 'ngheoLot', luot: ['lá lúa có đốm'] },

  // ── ngoaiDb: bệnh thật nhưng KHÔNG có trong DB, mô tả rất đặc trưng ──
  {
    nhom: 'ngoaiDb',
    // vàng lùn — ca người dùng nêu
    luot: [
      'bụi lúa thấp lùn, lá chuyển từ màu xanh nhạt sang vàng cam rồi vàng khô',
      'các lá lúa có xu hướng xòe ngang tạo góc 45 độ',
    ],
  },
  {
    nhom: 'ngoaiDb',
    luot: ['bụi lúa thấp lùn, lá vàng cam', 'lá xòe ngang 45 độ'],
  },
  {
    nhom: 'ngoaiDb',
    // rầy nâu cháy rầy
    luot: ['lúa khô vàng cả đám như bị cháy', 'có rầy nâu chích hút ở gốc'],
  },
  {
    nhom: 'ngoaiDb',
    // tuyến trùng rễ
    luot: ['rễ lúa nổi u sần', 'cây còi cọc lá vàng'],
  },
  {
    nhom: 'ngoaiDb',
    // ngộ độc phèn
    luot: ['rễ đen thối', 'lá vàng đỏ như gạch'],
  },
];

interface XepHang {
  name: string;
  score: number;
}

interface KetQua {
  chot: boolean;
  top1: string;
  score: number;
  gap: number;
  soChieu: number;
  coHinhDang: boolean;
  soPhieu?: number;
  soLuot?: number;
  coverage?: number;
  chiTiet?: string;
}

/** (1) HIỆN TẠI: câu gộp, score + gap. */
function cfgHienTai(xh: XepHang[], chieu: Set<FeatureDim>): KetQua {
  const t1 = xh[0];
  const t2 = xh[1];
  const gap = t1 && t2 ? t1.score - t2.score : NaN;
  return {
    top1: t1?.name ?? '-',
    score: t1?.score ?? NaN,
    gap,
    soChieu: chieu.size,
    coHinhDang: chieu.has('hinhDang'),
    chot:
      (t1?.score ?? 0) >= VECTOR_MIN_SCORE &&
      !Number.isNaN(gap) &&
      gap >= DISEASE_AMBIGUOUS_GAP,
  };
}

/** (3) HIỆN TẠI + cổng chiều hinhDang. */
function cfgHienTaiChieu(xh: XepHang[], chieu: Set<FeatureDim>): KetQua {
  const r = cfgHienTai(xh, chieu);
  return { ...r, chot: r.chot && chieu.has('hinhDang') };
}

/**
 * (2)/(4) COVERAGE: mỗi lượt bầu cho bệnh top-1 của riêng nó, chỉ tính khi thắng
 * bệnh nhì >= nguongPhieu. `batBuocGap` = thêm điều kiện lượt đó cũng phải vượt
 * DISEASE_AMBIGUOUS_GAP (cấu hình 4, chặt hơn).
 */
function cfgCoverage(
  xhTungLuot: XepHang[][],
  chieu: Set<FeatureDim>,
  nguongPhieu: number,
  batBuocGap: boolean,
): KetQua {
  const phieu = new Map<string, number>();
  const scoreMax = new Map<string, number>();
  const ct: string[] = [];

  for (const xh of xhTungLuot) {
    for (const r of xh) {
      scoreMax.set(r.name, Math.max(scoreMax.get(r.name) ?? -1, r.score));
    }
    const t1 = xh[0];
    const t2 = xh[1];
    const chenh = t1 && t2 ? t1.score - t2.score : Infinity;
    const duChenh = chenh >= nguongPhieu;
    const duGap = !batBuocGap || chenh >= DISEASE_AMBIGUOUS_GAP;
    if (t1 && duChenh && duGap) {
      phieu.set(t1.name, (phieu.get(t1.name) ?? 0) + 1);
      ct.push(`${t1.name.slice(0, 10)}(Δ${chenh.toFixed(3)})`);
    } else {
      ct.push(`trắng(Δ${chenh === Infinity ? '∞' : chenh.toFixed(3)})`);
    }
  }

  const soPhieu = [...phieu.values()].reduce((s, x) => s + x, 0);
  const xep = [...phieu.entries()].sort((a, b) => b[1] - a[1]);
  const top = xep[0];
  const coverage = soPhieu > 0 && top ? top[1] / soPhieu : 0;
  const score = top ? (scoreMax.get(top[0]) ?? NaN) : NaN;

  return {
    top1: top?.[0] ?? '-',
    score,
    gap: NaN,
    soChieu: chieu.size,
    coHinhDang: chieu.has('hinhDang'),
    soPhieu,
    soLuot: xhTungLuot.length,
    coverage,
    chiTiet: ct.join(' | '),
    chot:
      soPhieu >= 2 && coverage >= NGUONG_COVERAGE && score >= VECTOR_MIN_SCORE,
  };
}

const nenChot = (c: Ca) => c.dung !== undefined;
const dungKhong = (c: Ca, kq: KetQua) =>
  nenChot(c) ? kq.chot && kq.top1 === c.dung : !kq.chot;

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

  // Kiểm nhãn `dung` khớp tên thật trong DB — lệch một chữ là mọi ca tính sai.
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
  const nhanSai = [
    ...new Set(CAC_CA.map((c) => c.dung).filter(Boolean) as string[]),
  ].filter((n) => !tenDb.has(n));
  if (nhanSai.length) {
    console.error(`✗ Nhãn 'dung' không có trong DB: ${nhanSai.join(', ')}`);
    console.error(`  Tên thật: ${[...tenDb].join(', ')}`);
    process.exit(1);
  }

  /** Đúng findBestDisease(): embed query → $vectorSearch → lọc isActive. */
  async function timBenh(q: string): Promise<XepHang[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: q,
      config: {
        taskType: 'RETRIEVAL_QUERY',
        outputDimensionality: EMBEDDING_DIM,
      },
    });
    const queryVector = normVec(res.embeddings?.[0]?.values ?? []);
    const rows = (await diseases
      .aggregate([
        {
          $vectorSearch: {
            index: DISEASE_VECTOR_INDEX,
            path: 'embedding',
            queryVector,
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
    return rows
      .filter((r) => r.isActive !== false)
      .map((r) => ({ name: r.name, score: r.score }));
  }

  // Truy vấn trước cho mọi ca: 1 lần câu gộp + N lần từng lượt.
  const xhGop: XepHang[][] = [];
  const xhLuot: XepHang[][][] = [];
  for (const c of CAC_CA) {
    xhGop.push(await timBenh(noiMoTa(c.luot)));
    const per: XepHang[][] = [];
    for (const l of c.luot) per.push(await timBenh(l));
    xhLuot.push(per);
  }

  console.log(
    `\nThang điểm: $vectorSearch (= (1+cosine)/2) — CÙNG thang với production`,
  );
  console.log(
    `Ngưỡng: score >= ${VECTOR_MIN_SCORE} | gap >= ${DISEASE_AMBIGUOUS_GAP} | cov >= ${NGUONG_COVERAGE} | phiếu Δ >= ${NGUONG_PHIEU}`,
  );
  console.log(`Số ca: ${CAC_CA.length}\n`);

  // ================= PHẦN 1 =================
  console.log('═══ PHẦN 1 — CHI TIẾT ═══');
  console.log('(1) HIỆN TẠI score+gap | (2) COVERAGE | (3) HIỆN TẠI+hinhDang | (4) COVERAGE+gap\n');

  const dem: Record<string, Map<string, { d: number; t: number }>> = {
    '1': new Map(), '2': new Map(), '3': new Map(), '4': new Map(),
  };

  for (let i = 0; i < CAC_CA.length; i++) {
    const c = CAC_CA[i];
    const chieu = doChieuDaCo(noiMoTa(c.luot));
    const kq: Record<string, KetQua> = {
      '1': cfgHienTai(xhGop[i], chieu),
      '2': cfgCoverage(xhLuot[i], chieu, NGUONG_PHIEU, false),
      '3': cfgHienTaiChieu(xhGop[i], chieu),
      '4': cfgCoverage(xhLuot[i], chieu, NGUONG_PHIEU, true),
    };

    console.log(`[${c.nhom}] ${c.luot.join('  |  ')}`);
    console.log(
      `   ${nenChot(c) ? `nên chốt: ${c.dung}` : 'KHÔNG được chốt'}   | chiều=${chieu.size}/4 [${[...chieu].join(',') || '—'}]`,
    );
    for (const cfg of ['1', '2', '3', '4']) {
      const r = kq[cfg];
      const ok = dungKhong(c, r);
      const m = dem[cfg];
      const cur = m.get(c.nhom) ?? { d: 0, t: 0 };
      cur.t++;
      if (ok) cur.d++;
      m.set(c.nhom, cur);

      const extra =
        r.coverage !== undefined
          ? `cov=${r.coverage.toFixed(2)} phiếu=${r.soPhieu}/${r.soLuot}`
          : `gap=${Number.isNaN(r.gap) ? ' - ' : r.gap.toFixed(3)}`;
      console.log(
        `   (${cfg}) ${ok ? '✓' : '✗'} ${r.chot ? 'CHỐT ' : 'không '} score=${
          Number.isNaN(r.score) ? '  -  ' : r.score.toFixed(3)
        } ${extra}  ${r.top1.slice(0, 18)}`,
      );
      if (r.chiTiet) console.log(`        ${r.chiTiet}`);
    }
    console.log('');
  }

  // ================= PHẦN 2 =================
  console.log('\n═══ PHẦN 2 — ĐÚNG/SAI THEO NHÓM ═══');
  console.log('totDayDu, boSungNgan : đúng = chốt ĐÚNG bệnh');
  console.log('cheoBenh, ngheo, ngheoLot, ngoaiDb : đúng = KHÔNG chốt\n');

  const NHOM = ['totDayDu', 'boSungNgan', 'cheoBenh', 'ngheo', 'ngheoLot', 'ngoaiDb'] as const;
  const TEN: Record<string, string> = {
    '1': 'HIỆN TẠI (score+gap)',
    '2': 'COVERAGE',
    '3': 'HIỆN TẠI + hinhDang',
    '4': 'COVERAGE + gap',
  };
  const H = 'cấu hình                || ' + NHOM.map((n) => n.slice(0, 10).padEnd(10)).join('| ') + '|| TỔNG';
  console.log(H);
  console.log('-'.repeat(H.length));
  for (const cfg of ['1', '2', '3', '4']) {
    const cells = NHOM.map((n) => {
      const v = dem[cfg].get(n);
      return (v ? `${v.d}/${v.t}` : '-').padEnd(10);
    });
    let td = 0, tt = 0;
    for (const v of dem[cfg].values()) { td += v.d; tt += v.t; }
    console.log(`(${cfg}) ${TEN[cfg].padEnd(20)}|| ${cells.join('| ')}|| ${td}/${tt}`);
  }

  // ================= PHẦN 3 =================
  console.log('\n\n═══ PHẦN 3 — QUÉT NGƯỠNG PHIẾU (thang $vectorSearch) ═══');
  console.log('Chỉ áp cho coverage. Tìm giá trị mà nhóm PHẢI chốt thì chốt, nhóm KHÔNG thì không.\n');
  const H3 = 'Δ phiếu || totDay boSung cheo  nghèo nghLọt ngoài  TỔNG';
  console.log(H3);
  console.log('-'.repeat(H3.length));
  for (const ng of DAI_QUET_PHIEU) {
    const d = new Map<string, { d: number; t: number }>();
    for (let i = 0; i < CAC_CA.length; i++) {
      const c = CAC_CA[i];
      const chieu = doChieuDaCo(noiMoTa(c.luot));
      const r = cfgCoverage(xhLuot[i], chieu, ng, false);
      const cur = d.get(c.nhom) ?? { d: 0, t: 0 };
      cur.t++;
      if (dungKhong(c, r)) cur.d++;
      d.set(c.nhom, cur);
    }
    let td = 0, tt = 0;
    for (const v of d.values()) { td += v.d; tt += v.t; }
    console.log(
      `  ${ng.toFixed(3)} || ` +
        NHOM.map((n) => {
          const v = d.get(n);
          return (v ? `${v.d}/${v.t}` : '-').padStart(6);
        }).join(' ') +
        `  ${td}/${tt}`,
    );
  }

  console.log('\nĐỌC KẾT QUẢ:');
  console.log('  So (2)/(4) với (1): coverage có thắng cấu hình hiện tại không.');
  console.log('  Cột ngheoLot: ca (1) đang chốt BỪA — cấu hình nào bịt được?');
  console.log('  Cột ngoaiDb : bệnh thật ngoài DB, mô tả đặc trưng — khó nhất.');
  console.log('\nCỠ MẪU: 28 ca / 5 bệnh — đủ loại phương án tệ, chưa đủ chốt ngưỡng cuối.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
