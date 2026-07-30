/**
 * ĐO THỬ hai ca cụ thể người dùng nêu, chạy đúng đường đi của chatbot hiện tại
 * (one-vector + $vectorSearch trên Atlas, KHÔNG tự tính cosine trong bộ nhớ) để
 * số đo khớp với hành vi thật:
 *
 *   Ca A — "lúa bị đốm nâu"
 *     Mô tả NGHÈO (chỉ 1-2 chiều). Kỳ vọng: KHÔNG chốt, phải hỏi thêm.
 *
 *   Ca B — "bụi lúa thấp lùn, lá chuyển từ màu xanh nhạt sang vàng cam rồi vàng
 *           khô, và các lá lúa có xu hướng xòe ngang tạo góc 45 độ"
 *     Mô tả ĐẦY ĐỦ và ĐẶC TRƯNG, nhưng là bệnh VÀNG LÙN — KHÔNG có trong 5 bệnh
 *     của DB. Kỳ vọng: KHÔNG chốt.
 *     Ca này KHÔNG bị chặn ở tầng nào trước đó: câu không GỌI TÊN bệnh nào nên
 *     userThucSuGoiTenBenh() không bắt được, và tầng phân loại intent sẽ xếp nó
 *     vào trieu_chung (nó đúng là mô tả triệu chứng lúa) → xuống thẳng
 *     findBestDisease. Đây là ca khó nhất: mô tả TỐT nhưng bệnh SAI.
 *
 * In ra cả 3 tín hiệu để thấy cái nào chặn được, cái nào không:
 *   score  — cosine top-1, so với VECTOR_MIN_SCORE = 0.82
 *   gap    — top1 − top2, so với DISEASE_AMBIGUOUS_GAP = 0.015
 *   chiều  — doChieuDaCo(): số chiều triệu chứng người dùng đã tả (tất định, 0 token)
 *
 * Chạy: npx ts-node scripts/_measure-two-cases.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';

// Ngưỡng ĐANG CHẠY trong chatbot.service.ts.
const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

const CA_A = 'lúa bị đốm nâu';
const CA_B =
  'bụi lúa thấp lùn, lá chuyển từ màu xanh nhạt sang vàng cam rồi vàng khô, ' +
  'và các lá lúa có xu hướng xòe ngang tạo góc 45 độ';

// Thêm vài biến thể để biết ca A/B là điểm riêng lẻ hay cả một vùng.
const CAC_CA: { nhan: string; q: string; nenChot: boolean }[] = [
  { nhan: 'A  nghèo', q: CA_A, nenChot: false },
  { nhan: 'A2 nghèo', q: 'lá lúa bị đốm nâu', nenChot: false },
  { nhan: 'A3 nghèo', q: 'lúa bị đốm', nenChot: false },
  { nhan: 'B  ngoàiDB', q: CA_B, nenChot: false },
  // Rút gọn ca B: xem độ dài mô tả ảnh hưởng score thế nào.
  {
    nhan: 'B2 ngoàiDB',
    q: 'bụi lúa thấp lùn, lá vàng cam, lá xòe ngang 45 độ',
    nenChot: false,
  },
  { nhan: 'B3 ngoàiDB', q: 'lúa lùn lá vàng cam xòe ngang', nenChot: false },
  // Đối chứng: mô tả ĐẦY ĐỦ của bệnh CÓ trong DB — phải chốt được.
  {
    nhan: 'C  đúngDB',
    q: 'lá có vết hình thoi như mắt én, viền nâu sẫm, giữa xám tro',
    nenChot: true,
  },
  {
    nhan: 'C2 đúngDB',
    q: 'lá có nhiều đốm bầu dục nhỏ như hạt vừng, xung quanh có quầng vàng',
    nenChot: true,
  },
];

// ── Sao chép NGUYÊN VĂN từ chatbot.service.ts để đo đúng hành vi thật ──
// (không import được: service là Nest provider, cần cả DI container)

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

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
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

  // Đúng như findBestDisease(): embed query rồi $vectorSearch, lọc isActive sau.
  async function timBenh(q: string) {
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
    return rows.filter((r) => r.isActive !== false);
  }

  console.log(
    `\nNgưỡng đang chạy: score >= ${VECTOR_MIN_SCORE} | gap >= ${DISEASE_AMBIGUOUS_GAP}`,
  );
  console.log('Quyết định HIỆN TẠI: chốt khi (score >= 0.82) VÀ (gap >= 0.015)\n');

  for (const c of CAC_CA) {
    const rows = await timBenh(c.q);
    const t1 = rows[0];
    const t2 = rows[1];
    const gap = t1 && t2 ? t1.score - t2.score : NaN;
    const chieu = doChieuDaCo(c.q);

    const quaScore = (t1?.score ?? 0) >= VECTOR_MIN_SCORE;
    const quaGap = !Number.isNaN(gap) && gap >= DISEASE_AMBIGUOUS_GAP;
    const chotHienTai = quaScore && quaGap;
    const dung = chotHienTai === c.nenChot;

    console.log(`[${c.nhan}] ${c.q}`);
    console.log(
      `   top1 = ${t1?.name ?? '-'}  score=${t1?.score.toFixed(3) ?? '  -  '} ${quaScore ? '≥0.82 QUA' : '<0.82 chặn'}`,
    );
    console.log(
      `   top2 = ${t2?.name ?? '-'}  gap  =${Number.isNaN(gap) ? '  -  ' : gap.toFixed(3)} ${quaGap ? '≥0.015 QUA' : '<0.015 chặn'}`,
    );
    console.log(
      `   chiều đã tả = ${chieu.size}/4  [${[...chieu].join(', ') || 'không có'}]`,
    );
    console.log(
      `   → HIỆN TẠI: ${chotHienTai ? 'CHỐT BỆNH' : 'hỏi lại'}   (nên: ${c.nenChot ? 'chốt' : 'KHÔNG chốt'})  ${dung ? '✓' : '✗ SAI'}`,
    );
    // 5 bệnh với điểm, để thấy ca ngoài DB khớp lửng lơ giữa các bệnh thế nào.
    console.log(
      `   xếp hạng: ${rows.map((r) => `${r.name.slice(0, 14)}=${r.score.toFixed(3)}`).join('  ')}`,
    );
    console.log('');
  }

  console.log('═══ ĐỌC KẾT QUẢ ═══');
  console.log('Ca A (nghèo)    : cái nào chặn được — score, gap, hay số chiều?');
  console.log('Ca B (ngoài DB) : mô tả TỐT nhưng bệnh SAI. Nếu score cao VÀ gap rộng');
  console.log('                  thì hai tín hiệu cosine đều thất bại, và số chiều');
  console.log('                  cũng không cứu được (mô tả này tả đủ nhiều chiều).');
  console.log('Ca C (đối chứng): phải chốt được, nếu không thì ngưỡng đang chặn oan.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
