/**
 * KIỂM CHỨNG embedding đang lưu trong DB được sinh từ công thức nào.
 * Với mỗi bệnh: lấy vector ĐANG LƯU, rồi tự embed lại theo 2 công thức và so cosine.
 *   - "chỉ symptoms"           → công thức MỚI
 *   - "name+symptoms+desc"     → công thức CŨ
 * Công thức nào cho cosine ≈ 1.000 chính là công thức DB đang dùng.
 * Cũng in số chiều vector + số phần tử symptoms để xác nhận cấu trúc.
 *
 * Chạy (từ backend/):  npx ts-node scripts/_verify-embedding-source.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

function normVec(vec: number[]): number[] {
  const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
  return n === 0 ? vec : vec.map((x) => x / n);
}
function cosine(a: number[], b: number[]): number {
  let s = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) s += a[i] * b[i];
  return s;
}

type Doc = {
  name: string;
  symptoms?: string[];
  description?: string;
  embedding?: number[];
};

async function main() {
  const uri = process.env.MONGODB_URI;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!uri || !apiKey) return console.error('Thiếu MONGODB_URI / GEMINI_API_KEY');

  const ai = new GoogleGenAI({ apiKey });
  async function embedDoc(text: string): Promise<number[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.trim(),
      config: { taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: EMBEDDING_DIM },
    });
    return normVec(res.embeddings?.[0]?.values ?? []);
  }

  const client = new MongoClient(uri);
  await client.connect();
  const docs = (await client
    .db()
    .collection('diseases')
    .find({})
    .toArray()) as unknown as Doc[];

  console.log(`Kiểm tra ${docs.length} bệnh trong DB.\n`);

  for (const d of docs) {
    const stored = d.embedding ?? [];
    const nSymptoms = (d.symptoms ?? []).length;
    console.log(`### ${d.name}`);
    console.log(`   symptoms: ${nSymptoms} phần tử | vector lưu: ${stored.length} chiều`);

    if (stored.length !== EMBEDDING_DIM) {
      console.log(`   ⚠️  vector không phải ${EMBEDDING_DIM} chiều — bất thường.\n`);
      continue;
    }

    const symptomsText = (d.symptoms ?? []).join('. ').trim();
    const fullText = [d.name, symptomsText, d.description ?? '']
      .filter(Boolean)
      .join('. ')
      .trim();

    const vSymp = await embedDoc(symptomsText);
    const vFull = await embedDoc(fullText);

    const cSymp = cosine(stored, vSymp);
    const cFull = cosine(stored, vFull);

    const verdict =
      cSymp > cFull && cSymp > 0.98
        ? '✅ CHỈ SYMPTOMS (công thức mới)'
        : cFull > cSymp && cFull > 0.98
          ? '❌ name+symptoms+desc (công thức CŨ — chưa re-embed!)'
          : '❓ không khớp rõ (nội dung có thể đã đổi)';

    console.log(`   cosine với "chỉ symptoms"      : ${cSymp.toFixed(4)}`);
    console.log(`   cosine với "name+symptoms+desc": ${cFull.toFixed(4)}`);
    console.log(`   → ${verdict}\n`);
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
