/**
 * Xác minh hành vi CỔNG mới của handleTrieuChung (cosine 0.82 + gap 0.015) trên
 * dữ liệu Atlas thật, mô phỏng đúng findBestDisease: lấy top-5, loại inactive,
 * top1 < VECTOR_MIN_SCORE → hỏi lại; gap < DISEASE_AMBIGUOUS_GAP → hỏi lại; còn lại
 * → chẩn đoán. Chạy: npx ts-node scripts/_verify-gate-behavior.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';
const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

const CASES: { q: string; want: 'HỎI LẠI' | 'CHẨN ĐOÁN' }[] = [
  { q: 'lúa bị vàng', want: 'HỎI LẠI' },
  { q: 'lá lúa bị bệnh', want: 'HỎI LẠI' },
  { q: 'cây bị héo', want: 'HỎI LẠI' },
  { q: 'lá lúa bị đốm nâu', want: 'HỎI LẠI' },
  { q: 'thân lúa bị thối', want: 'HỎI LẠI' },
  { q: 'lá lúa bị vàng', want: 'HỎI LẠI' },
  { q: 'lá bị cháy', want: 'HỎI LẠI' },
  { q: 'lá có vết hình thoi màu nâu', want: 'CHẨN ĐOÁN' },
  { q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám', want: 'CHẨN ĐOÁN' },
  { q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép', want: 'CHẨN ĐOÁN' },
  { q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng', want: 'CHẨN ĐOÁN' },
  { q: 'vỏ hạt có mảng nâu đen, hạt lép biến màu', want: 'CHẨN ĐOÁN' },
  // ngoài DB — phần lớn kỳ vọng hỏi lại (đã biết rầy nâu sẽ lọt)
  { q: 'lúa bị ngộ độc phèn, rễ đen thối, lá vàng đỏ gạch', want: 'HỎI LẠI' },
  { q: 'rễ lúa bị tuyến trùng nổi u sần, cây còi cọc vàng', want: 'HỎI LẠI' },
];

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const diseases = client.db().collection('diseases');

  async function gate(q: string) {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: q,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const queryVector = normVec(res.embeddings?.[0]?.values ?? []);
    const rows = (await diseases
      .aggregate([
        { $vectorSearch: { index: DISEASE_VECTOR_INDEX, path: 'embedding', queryVector, numCandidates: 100, limit: 5 } },
        { $project: { name: 1, isActive: 1, score: { $meta: 'vectorSearchScore' } } },
      ])
      .toArray()) as Array<{ name: string; isActive?: boolean; score: number }>;
    const active = rows.filter((r) => r.isActive !== false);
    const t1 = active[0];
    const t2 = active[1];
    if (!t1 || t1.score < VECTOR_MIN_SCORE) return { decision: 'HỎI LẠI', why: 'cosine', t1, t2 };
    if (t2 && t1.score - t2.score < DISEASE_AMBIGUOUS_GAP)
      return { decision: 'HỎI LẠI', why: 'gap', t1, t2 };
    return { decision: 'CHẨN ĐOÁN', why: '-', t1, t2 };
  }

  let ok = 0;
  for (const c of CASES) {
    const r = await gate(c.q);
    const hit = r.decision === c.want;
    if (hit) ok++;
    const gap = r.t1 && r.t2 ? (r.t1.score - r.t2.score).toFixed(3) : '-';
    console.log(
      `${hit ? '✓' : '✗'} muốn=${c.want.padEnd(9)} được=${r.decision.padEnd(9)} (${r.why.padEnd(6)}) ` +
        `top1=${r.t1?.score.toFixed(3)} ${r.t1?.name} gap=${gap} | ${c.q}`,
    );
  }
  console.log(`\n► Khớp mong muốn: ${ok}/${CASES.length}`);
  await client.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
