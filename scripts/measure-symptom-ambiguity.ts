/**
 * Đo score vector search cho nhánh trieu_chung để CHỐT NGƯỠNG cho "Cách B"
 * (chống mô tả ít quá / mơ hồ). Với mỗi câu test, script:
 *   1) đếm số CHIỀU triệu chứng câu chạm tới (Cách 1 — logic y hệt chatbot.service),
 *   2) embed câu (RETRIEVAL_QUERY, 768 chiều, L2-normalize — giống EmbeddingService),
 *   3) $vectorSearch top-3 bệnh, in ra top1 / top2 / gap (Cách 2).
 *
 * Đọc gap của các câu MƠ HỒ (vd "lá lúa bị đốm nâu") vs câu ĐẶC TRƯNG
 * (vd "lá có vết hình thoi nâu") để chọn DISEASE_AMBIGUOUS_GAP: đủ lớn để chặn
 * câu mơ hồ, đủ nhỏ để không chặn nhầm câu đặc trưng.
 *
 * Cách chạy (từ thư mục backend/):
 *   npx ts-node scripts/measure-symptom-ambiguity.ts
 *
 * Đọc MONGODB_URI + GEMINI_API_KEY từ .env. Tên index phải khớp chatbot.service.
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';

// ── Logic Cách 1 (giữ ĐỒNG BỘ với chatbot.service.ts) ─────────────────────────
function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

const SYMPTOM_DIMENSIONS: string[][] = [
  ['nau', 'vang', 'trang', 'xam', 'den', 'tham', 'bac', 'cam'],
  ['la', 'than', 'be', 'goc', 'co bong', 'co gie', 'hat', 'bong', 'mep', 'bia', 'chop', 're'],
  ['dom', 'vet', 'hinh thoi', 'mat en', 'soc', 'van', 'tron', 'xoan', 'chay',
   'thoi', 'heo', 'gay', 'lun', 'lep', 'kho', 'guc', 'loang'],
];

// Khớp theo ranh giới từ để từ ngắn ('la','be','re') không lọt vào từ khác.
function hitsKeyword(norm: string, kw: string): boolean {
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}(\\s|$)`).test(norm);
}

function countSymptomDimensions(text: string): number {
  const norm = normalize(text);
  return SYMPTOM_DIMENSIONS.filter((kws) => kws.some((k) => hitsKeyword(norm, k)))
    .length;
}

// ── Câu test: trộn ca NGHÈO, ca MƠ HỒ, ca ĐẶC TRƯNG ──────────────────────────
const QUERIES: string[] = [
  // nghèo (kỳ vọng Cách 1 chặn: < 2 chiều)
  'lúa bị vàng',
  'lá lúa bị bệnh',
  'cây bị héo',
  'ruộng lúa nhìn xấu quá',
  // mơ hồ (đủ chiều nhưng nhiều bệnh cùng khớp → Cách 2 nên chặn)
  'lá lúa bị đốm nâu',
  'lá lúa bị vàng',
  'lá bị cháy',
  'thân lúa bị thối',
  // đặc trưng (nên CHẨN ĐOÁN, gap lớn)
  'lá có vết hình thoi màu nâu',
  'cây lúa lùn, lá vàng xoắn vặn',
  'mép lá khô cháy từ chóp vào, chuyển trắng xám',
  'bẹ lá có vết vằn da hổ loang lổ',
  'cổ bông bị thâm đen, bông gãy gục, hạt lép',
  'lá có nhiều đốm nâu tròn nhỏ như hạt vừng',
];

function normVec(vec: number[]): number[] {
  const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
  return n === 0 ? vec : vec.map((x) => x / n);
}

async function main() {
  const uri = process.env.MONGODB_URI;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!uri) return console.error('Thiếu MONGODB_URI trong .env');
  if (!apiKey) return console.error('Thiếu GEMINI_API_KEY trong .env');

  const ai = new GoogleGenAI({ apiKey });
  const client = new MongoClient(uri);
  await client.connect();
  console.log('✅ Kết nối MongoDB\n');

  const diseases = client.db().collection('diseases');

  async function embedQuery(text: string): Promise<number[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.trim(),
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length === 0) throw new Error('Embedding rỗng');
    return normVec(values);
  }

  const header =
    'chiều | top1  | top2  | gap   | top1-bệnh / top2-bệnh                 | câu';
  console.log(header);
  console.log('-'.repeat(header.length + 20));

  for (const q of QUERIES) {
    const dims = countSymptomDimensions(q);
    let line: string;
    try {
      const queryVector = await embedQuery(q);
      const results = (await diseases
        .aggregate([
          {
            $vectorSearch: {
              index: DISEASE_VECTOR_INDEX,
              path: 'embedding',
              queryVector,
              numCandidates: 100,
              limit: 3,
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
        .toArray()) as Array<{ name: string; isActive?: boolean; score: number }>;

      const active = results.filter((r) => r.isActive !== false);
      const t1 = active[0];
      const t2 = active[1];
      const gap = t1 && t2 ? t1.score - t2.score : NaN;

      const s1 = t1 ? t1.score.toFixed(3) : '  -  ';
      const s2 = t2 ? t2.score.toFixed(3) : '  -  ';
      const g = Number.isNaN(gap) ? '  -  ' : gap.toFixed(3);
      const names = `${t1?.name ?? '-'} / ${t2?.name ?? '-'}`.padEnd(38);
      line = `  ${dims}   | ${s1} | ${s2} | ${g} | ${names}| ${q}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      line = `  ${dims}   | LỖI: ${msg} | ${q}`;
    }
    console.log(line);
  }

  console.log(
    '\nĐọc kết quả:\n' +
      '- chiều < 2  → Cách 1 chặn (hỏi lại) TRƯỚC khi tới đây.\n' +
      '- Chọn DISEASE_AMBIGUOUS_GAP nằm GIỮA gap của nhóm "mơ hồ" (nhỏ) và nhóm\n' +
      '  "đặc trưng" (lớn): gap < ngưỡng → hỏi lại; gap >= ngưỡng → chẩn đoán.',
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
