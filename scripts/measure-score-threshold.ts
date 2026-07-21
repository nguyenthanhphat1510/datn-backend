/**
 * Đo top-1 cosine score của nhánh trieu_chung để CHỐT NGƯỠNG SÀN (VECTOR_MIN_SCORE)
 * — phương án chỉ dùng NGƯỠNG, không dùng gap top1-top2.
 *
 * In top-1 score cho 3 nhóm câu:
 *   - LẠC ĐỀ    : không liên quan cây lúa → score nền, PHẢI dưới ngưỡng.
 *   - NGHÈO     : có nhắc lúa nhưng mô tả quá ít → vùng ranh giới.
 *   - HỢP LỆ    : mô tả triệu chứng đủ đặc trưng → PHẢI trên ngưỡng.
 *
 * Chọn VECTOR_MIN_SCORE nằm GIỮA nhóm lạc đề (cao nhất) và nhóm hợp lệ (thấp nhất).
 *
 * Chạy (từ backend/):  npx ts-node scripts/measure-score-threshold.ts
 * Đọc MONGODB_URI + GEMINI_API_KEY từ .env. Chạy SAU khi đã re-embed (chỉ symptoms).
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';

const QUERIES: { q: string; kind: 'LẠC ĐỀ' | 'NGHÈO' | 'HỢP LỆ' }[] = [
  // Lạc đề — không liên quan cây lúa. Score đây là "sàn nhiễu".
  { q: 'có bán máy bay không', kind: 'LẠC ĐỀ' },
  { q: 'hôm nay trời đẹp quá', kind: 'LẠC ĐỀ' },
  { q: 'giá vàng hôm nay bao nhiêu', kind: 'LẠC ĐỀ' },
  { q: 'cách nấu phở ngon', kind: 'LẠC ĐỀ' },
  // Nghèo — có nhắc lúa nhưng mô tả quá ít để chẩn đoán.
  { q: 'lúa bị vàng', kind: 'NGHÈO' },
  { q: 'lá lúa bị bệnh', kind: 'NGHÈO' },
  { q: 'cây bị héo', kind: 'NGHÈO' },
  { q: 'ruộng lúa nhìn xấu quá', kind: 'NGHÈO' },
  // Hợp lệ — mô tả triệu chứng đủ đặc trưng, phải chẩn đoán được.
  { q: 'lá có vết hình thoi màu nâu', kind: 'HỢP LỆ' },
  { q: 'cây lúa lùn, lá vàng xoắn vặn', kind: 'HỢP LỆ' },
  { q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám', kind: 'HỢP LỆ' },
  { q: 'bẹ lá có vết vằn da hổ loang lổ', kind: 'HỢP LỆ' },
  { q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép', kind: 'HỢP LỆ' },
  { q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng', kind: 'HỢP LỆ' },
  { q: 'lá lúa bị đốm nâu', kind: 'HỢP LỆ' },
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

  async function topScore(
    q: string,
  ): Promise<{ name: string; score: number } | null> {
    const queryVector = await embedQuery(q);
    const results = (await diseases
      .aggregate([
        {
          $vectorSearch: {
            index: DISEASE_VECTOR_INDEX,
            path: 'embedding',
            queryVector,
            numCandidates: 100,
            limit: 1,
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
    const t = results.find((r) => r.isActive !== false);
    return t ? { name: t.name, score: t.score } : null;
  }

  const H = 'nhóm     | top1  | bệnh khớp nhất              | câu';
  console.log(H);
  console.log('-'.repeat(H.length + 15));

  // Gom score theo nhóm để in min/max cuối bảng.
  const byKind: Record<string, number[]> = { 'LẠC ĐỀ': [], NGHÈO: [], 'HỢP LỆ': [] };

  for (const { q, kind } of QUERIES) {
    const t = await topScore(q);
    if (t) byKind[kind].push(t.score);
    const s = t ? t.score.toFixed(3) : '  -  ';
    const name = (t?.name ?? '-').padEnd(28);
    console.log(`${kind.padEnd(8)} | ${s} | ${name}| ${q}`);
  }

  const range = (arr: number[]) =>
    arr.length
      ? `min ${Math.min(...arr).toFixed(3)} … max ${Math.max(...arr).toFixed(3)}`
      : '(không có)';

  console.log('\n── Dải score từng nhóm ──');
  console.log(`LẠC ĐỀ : ${range(byKind['LẠC ĐỀ'])}`);
  console.log(`NGHÈO  : ${range(byKind['NGHÈO'])}`);
  console.log(`HỢP LỆ : ${range(byKind['HỢP LỆ'])}`);
  console.log(
    '\nChọn VECTOR_MIN_SCORE > max(LẠC ĐỀ) và <= min(HỢP LỆ). Nếu NGHÈO chồng lấn\n' +
      'HỢP LỆ (ngưỡng không tách được) thì để Cách 1 (đếm chiều) lo nhóm NGHÈO.',
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
