/**
 * So sánh 3 cấu hình gate cho nhánh trieu_chung:
 *   HIỆN TẠI  : cosine >= 0.82 AND gap >= 0.015          (đúng code trong src)
 *   +2 CHIỀU  : thêm điều kiện đếm chiều >= 2
 *   +3 CHIỀU  : thêm điều kiện đếm chiều >= 3
 *
 * Mục tiêu: xem thêm tầng đếm chiều có bịt được ca ngoài DB mà không giết
 * ca hợp lệ không.
 *
 * KẾT QUẢ ĐO (5 bệnh trong DB, 32 câu test):
 *   HIỆN TẠI : 1 chặn nhầm + 7 lọt = 8 lỗi
 *   +2 CHIỀU : 1 chặn nhầm + 7 lọt = 8 lỗi  (y hệt — mọi câu thật đều >= 2 chiều)
 *   +3 CHIỀU : 4 chặn nhầm + 3 lọt = 7 lỗi
 *
 * KẾT LUẬN: KHÔNG thêm tầng đếm chiều. Ngưỡng 2 vô dụng; ngưỡng 3 tuy giảm 1 lỗi
 * tổng nhưng chặn nhầm 3 câu tả đúng kiểu nông dân ("lá có vết hình thoi", "bông
 * lúa bị gãy cổ") — là cách gõ phổ biến nhất của người dùng thật. Ngoài ra 3 ca
 * nguy hiểm nhất (bệnh ngoài DB tả tự nhiên: Tungro, "lá bị vàng lùn") lọt ở CẢ
 * BA cấu hình → thiếu TÍN HIỆU, không phải thiếu tinh chỉnh ngưỡng. Nhánh ảnh bắt
 * được nhờ energy score + feature distance; nhánh text chưa có gì tương đương.
 *
 * Chạy: npx ts-node scripts/measure-gate-configs.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';
const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

function normalize(text: string): string {
  return text.toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd')
    .replace(/\s+/g, ' ').trim();
}

const SYMPTOM_DIMENSIONS: string[][] = [
  ['nau', 'vang', 'trang', 'xam', 'den', 'tham', 'bac', 'cam'],
  ['la', 'than', 'be', 'goc', 'co bong', 'co gie', 'hat', 'bong', 'mep', 'bia', 'chop', 're'],
  ['dom', 'vet', 'hinh thoi', 'mat en', 'soc', 'van', 'tron', 'xoan', 'chay',
   'thoi', 'heo', 'gay', 'lun', 'lep', 'kho', 'guc', 'loang'],
];

function hitsKeyword(norm: string, kw: string): boolean {
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}(\\s|$)`).test(norm);
}

function countDims(text: string): number {
  const norm = normalize(text);
  return SYMPTOM_DIMENSIONS.filter((kws) => kws.some((k) => hitsKeyword(norm, k))).length;
}

// want: true  = PHẢI chốt được (bệnh có trong DB)
// want: false = PHẢI chặn (bệnh ngoài DB / mô tả nghèo / mơ hồ)
const CASES: { q: string; want: boolean; note: string }[] = [
  // ── TRONG DB, tả đầy đủ → phải CHỐT ───────────────────────────────
  { q: 'lá có vết hình thoi màu nâu, tâm xám', want: true, note: 'Đạo ôn lá' },
  { q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám', want: true, note: 'Bạc lá' },
  { q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng', want: true, note: 'Đốm nâu' },
  { q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép', want: true, note: 'Đạo ôn cổ bông' },
  { q: 'vỏ hạt có mảng nâu đen, hạt lép biến màu', want: true, note: 'Lem lép hạt' },

  // ── TRONG DB, tả kiểu nông dân (ngắn, đời thường) → nên CHỐT ───────
  { q: 'lá có vết hình thoi', want: true, note: 'Đạo ôn lá - gọn' },
  { q: 'mép lá cháy trắng', want: true, note: 'Bạc lá - gọn' },
  { q: 'đốm nâu trên lá', want: true, note: 'Đốm nâu - gọn' },
  { q: 'lá lúa cháy khô từ đầu lá vào', want: true, note: 'Bạc lá - dân dã' },
  { q: 'hạt lúa bị lép đen', want: true, note: 'Lem lép hạt - dân dã' },
  { q: 'bông lúa bị gãy cổ', want: true, note: 'Đạo ôn cổ bông - dân dã' },

  // ── NGOÀI DB, tả đầy đủ → phải CHẶN ───────────────────────────────
  { q: 'thường xuất hiện ở bẹ lá sát mặt nước, vết đốm bầu dục màu lục tối hoặc xám nhạt, lan rộng thành vệt loang lổ, có hạch nấm màu nâu', want: false, note: 'Khô vằn (ngoài DB)' },
  { q: 'cây lúa bị lùn hơn bình thường, lá chuyển vàng cam từ lá già, góc lá xòe ngang, bông nhỏ ít hạt lép nhiều', want: false, note: 'Vàng lùn (ngoài DB)' },
  { q: 'lá lúa có sọc trong mờ chạy dọc gân, sau chuyển vàng', want: false, note: 'Tungro (ngoài DB)' },
  { q: 'rầy nâu chích hút làm lúa cháy khô vàng cả đám', want: false, note: 'Rầy nâu (ngoài DB)' },
  { q: 'lá lúa thiếu đạm vàng nhạt đều từ lá già lên lá non', want: false, note: 'Thiếu đạm (ngoài DB)' },
  { q: 'lúa ngộ độc phèn, rễ đen thối, lá vàng đỏ gạch', want: false, note: 'Ngộ độc phèn (ngoài DB)' },

  // ── NGOÀI DB, gõ tên bệnh → phải CHẶN ─────────────────────────────
  { q: 'vàng lùn', want: false, note: 'tên bệnh ngoài DB' },
  { q: 'lúa bị vàng lùn', want: false, note: 'tên bệnh ngoài DB' },
  { q: 'lá bị vàng lùn', want: false, note: 'tên bệnh ngoài DB' },
  { q: 'đốm vằn', want: false, note: 'tên bệnh ngoài DB' },
  { q: 'lá tui bị khô vằn', want: false, note: 'tên bệnh ngoài DB' },
  { q: 'lá bị đốm vằn màu xám', want: false, note: 'tên bệnh ngoài DB' },
  { q: 'thối thân lúa', want: false, note: 'ngoài DB' },
  { q: 'lùn xoắn lá', want: false, note: 'ngoài DB' },

  // ── MÔ TẢ NGHÈO → phải CHẶN ───────────────────────────────────────
  { q: 'lúa bị vàng', want: false, note: 'nghèo' },
  { q: 'lá lúa bị bệnh', want: false, note: 'nghèo' },
  { q: 'cây bị héo', want: false, note: 'nghèo' },
  { q: 'ruộng lúa nhìn xấu quá', want: false, note: 'nghèo' },

  // ── MƠ HỒ → phải CHẶN ─────────────────────────────────────────────
  { q: 'lá lúa bị đốm nâu', want: false, note: 'mơ hồ' },
  { q: 'lá bị cháy', want: false, note: 'mơ hồ' },
  { q: 'thân lúa bị thối', want: false, note: 'mơ hồ' },
];

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

interface Row {
  q: string; want: boolean; note: string;
  dims: number; top1: number; gap: number; name1: string;
  passBase: boolean; pass2: boolean; pass3: boolean;
}

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const diseases = client.db().collection('diseases');

  const rows: Row[] = [];

  for (const c of CASES) {
    const dims = countDims(c.q);
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL, contents: c.q,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const queryVector = normVec(res.embeddings?.[0]?.values ?? []);
    const found = (await diseases.aggregate([
      { $vectorSearch: { index: DISEASE_VECTOR_INDEX, path: 'embedding', queryVector, numCandidates: 100, limit: 3 } },
      { $project: { name: 1, isActive: 1, score: { $meta: 'vectorSearchScore' } } },
    ]).toArray()) as Array<{ name: string; isActive?: boolean; score: number }>;

    const active = found.filter((r) => r.isActive !== false);
    const t1 = active[0], t2 = active[1];
    const gap = t1 && t2 ? t1.score - t2.score : NaN;

    // Gate hiện tại trong src: cosine + gap (KHÔNG có đếm chiều)
    const passBase = !!t1 && t1.score >= VECTOR_MIN_SCORE
      && !(!Number.isNaN(gap) && gap < DISEASE_AMBIGUOUS_GAP);

    rows.push({
      q: c.q, want: c.want, note: c.note, dims,
      top1: t1?.score ?? NaN, gap, name1: t1?.name ?? '-',
      passBase,
      pass2: passBase && dims >= 2,
      pass3: passBase && dims >= 3,
    });
  }
  await client.close();

  const mark = (pass: boolean, want: boolean) => (pass === want ? ' ok ' : pass ? 'LỌT' : 'CHẶN');

  console.log('\n=== CHI TIẾT ===\n');
  console.log('muốn | chiều | top1  | gap   | base | +2chiều | +3chiều | bệnh chốt        | câu');
  console.log('-'.repeat(125));
  for (const r of rows) {
    const short = r.q.length > 42 ? r.q.slice(0, 42) + '…' : r.q;
    console.log(
      `${(r.want ? 'CHỐT' : 'CHẶN').padEnd(4)} |   ${r.dims}   | ${r.top1.toFixed(3)} | ${r.gap.toFixed(3)} | ` +
      `${mark(r.passBase, r.want)} |  ${mark(r.pass2, r.want)}   |  ${mark(r.pass3, r.want)}   | ` +
      `${r.name1.padEnd(17)}| ${short}`,
    );
  }

  console.log('\n=== TỔNG KẾT (số câu SAI) ===\n');
  const shouldPass = rows.filter((r) => r.want);
  const shouldBlock = rows.filter((r) => !r.want);

  const stat = (key: 'passBase' | 'pass2' | 'pass3', label: string) => {
    const missed = shouldPass.filter((r) => !r[key]);      // đáng chốt mà bị chặn
    const leaked = shouldBlock.filter((r) => r[key]);      // đáng chặn mà lọt
    console.log(`${label}`);
    console.log(`  Chặn nhầm câu hợp lệ : ${missed.length}/${shouldPass.length}`);
    missed.forEach((r) => console.log(`      - "${r.q}" (${r.note}, ${r.dims} chiều)`));
    console.log(`  Để lọt câu phải chặn : ${leaked.length}/${shouldBlock.length}`);
    leaked.forEach((r) => console.log(`      - "${r.q}" (${r.note}, ${r.dims} chiều) -> ${r.name1}`));
    console.log(`  TỔNG LỖI: ${missed.length + leaked.length}\n`);
  };

  stat('passBase', 'HIỆN TẠI (cosine + gap, đúng code src):');
  stat('pass2', '+ ĐẾM CHIỀU >= 2:');
  stat('pass3', '+ ĐẾM CHIỀU >= 3:');
}

main().catch((e) => { console.error(e); process.exit(1); });
