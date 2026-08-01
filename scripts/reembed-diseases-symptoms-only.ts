/**
 * ⚠️ ĐÃ LỖI THỜI — ĐỪNG CHẠY. Giữ lại chỉ để tra lịch sử.
 *
 * Trường `diseases.embedding` đã bị GỠ cùng nhánh vector search trên cả đoạn mô
 * tả. Chạy script này sẽ ghi trở lại một field mà không code nào đọc, chỉ tổ phí
 * quota Gemini. Chẩn đoán giờ chấm theo chiều trên `disease_dim_chunks` — muốn
 * sinh lại vector thì vào admin → "Chiều nhận dạng" → "Sinh lại vector thiếu",
 * hoặc gọi `POST /disease-dims/re-embed-missing`.
 *
 * --- Mô tả gốc ---
 * Re-embed TOÀN BỘ bệnh trong DB bằng công thức MỚI: chỉ dùng trường `symptoms`
 * (bỏ name + description), khớp DiseasesService.buildEmbeddingText sau khi đổi.
 *
 * Chỉ ghi đè trường `embedding` (+ updatedAt), KHÔNG đụng dữ liệu khác. Idempotent:
 * chạy lại nhiều lần cho cùng kết quả. Dùng khi đã đổi công thức embedding và muốn
 * cập nhật các bệnh CŨ (đang mang vector name+symptoms+description) mà không phải
 * vào admin sửa tay từng bệnh.
 *
 * Chạy (từ backend/):  npx ts-node scripts/reembed-diseases-symptoms-only.ts
 * Đọc MONGODB_URI + GEMINI_API_KEY từ .env.
 */
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

function normVec(vec: number[]): number[] {
  const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
  return n === 0 ? vec : vec.map((x) => x / n);
}

type DiseaseDoc = { _id: ObjectId; name: string; symptoms?: string[] };

async function main() {
  const uri = process.env.MONGODB_URI;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!uri) return console.error('Thiếu MONGODB_URI trong .env');
  if (!apiKey) return console.error('Thiếu GEMINI_API_KEY trong .env');

  const ai = new GoogleGenAI({ apiKey });

  // Sinh embedding y hệt EmbeddingService.embedDocument: RETRIEVAL_DOCUMENT + L2-normalize.
  async function embedDocument(text: string): Promise<number[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.trim(),
      config: { taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: EMBEDDING_DIM },
    });
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length === 0) throw new Error('Embedding rỗng');
    return normVec(values);
  }

  const client = new MongoClient(uri);
  await client.connect();
  console.log('✅ Kết nối MongoDB\n');

  try {
    const diseases = client.db().collection('diseases');
    const docs = (await diseases.find({}).toArray()) as unknown as DiseaseDoc[];
    console.log(`Tìm thấy ${docs.length} bệnh. Bắt đầu re-embed (chỉ symptoms)...\n`);

    let updated = 0;
    let skipped = 0;
    for (const d of docs) {
      // Công thức MỚI: chỉ symptoms (khớp buildEmbeddingText đã đổi).
      const text = (d.symptoms ?? []).join('. ').trim();
      if (!text) {
        console.warn(`⚠️  "${d.name}" không có symptoms → bỏ qua (giữ vector cũ).`);
        skipped++;
        continue;
      }

      process.stdout.write(`⏳ "${d.name}"... `);
      const embedding = await embedDocument(text);
      await diseases.updateOne(
        { _id: d._id },
        { $set: { embedding, updatedAt: new Date() } },
      );
      console.log(`xong (${embedding.length} chiều)`);
      updated++;
    }

    console.log(
      `\n✅ Re-embed hoàn tất — Cập nhật: ${updated}, Bỏ qua (thiếu symptoms): ${skipped}`,
    );
    console.log(
      'Atlas Vector Search sẽ tự index lại các vector mới sau ít giây. Sau đó chạy\n' +
        'scripts/measure-symptom-ambiguity.ts để đo gap trên Atlas thật.',
    );
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('❌ Re-embed thất bại:', err);
  process.exit(1);
});
