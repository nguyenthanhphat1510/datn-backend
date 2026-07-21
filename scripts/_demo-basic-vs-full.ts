/**
 * DEMO cho báo cáo: mỗi bệnh trong DB test 2 mức mô tả —
 *   [ÍT]     câu cơ bản, ngắn như người dùng gõ vội
 *   [ĐỦ]     câu mô tả đầy đủ, đúng đặc trưng
 * In quyết định của CỔNG thật (cosine 0.82 + gap 0.015): HỎI LẠI hay CHẨN ĐOÁN,
 * kèm bệnh nhận được + có đúng không.
 * Chạy: npx ts-node scripts/_demo-basic-vs-full.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';
const VECTOR_MIN_SCORE = 0.82;
const DISEASE_AMBIGUOUS_GAP = 0.015;

const DISEASES: { name: string; basic: string; full: string }[] = [
  {
    name: 'Đạo ôn lá',
    basic: 'lá lúa có đốm hình thoi',
    full: 'lá lúa có vết bệnh hình thoi hai đầu nhọn, viền nâu đỏ, tâm xám trắng, trông giống hình mắt én, lúc đầu là chấm xanh lục',
  },
  {
    name: 'Đạo ôn cổ bông',
    basic: 'cổ bông lúa bị đen',
    full: 'cổ bông lúa có vết xám đen lan quanh cổ bông làm bông lúa lép lửng, bông bạc trắng, xuất hiện giai đoạn lúa trổ',
  },
  {
    name: 'Bạc lá (cháy bìa lá)',
    basic: 'lá lúa cháy khô từ mép',
    full: 'lá lúa có sọc như giọt dầu từ mép và chóp lá, lan thành vết cháy màu vàng xám, ranh giới rõ bởi đường nâu sẫm, lá khô bạc trắng',
  },
  {
    name: 'Lem lép hạt',
    basic: 'hạt lúa bị lép và nâu',
    full: 'vỏ hạt lúa có vết nâu thẫm và mảng nâu bao phủ, hạt gạo bên trong lép hoặc biến màu, đôi khi có mùi mốc',
  },
  {
    name: 'Đốm nâu',
    basic: 'lá lúa có đốm nâu',
    full: 'lá lúa có nhiều đốm hình bầu dục giống hạt vừng màu nâu, xung quanh có quầng vàng, các đốm rời rạc không liên kết',
  },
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
    let decision = 'CHẨN ĐOÁN';
    if (!t1 || t1.score < VECTOR_MIN_SCORE) decision = 'HỎI LẠI';
    else if (t2 && t1.score - t2.score < DISEASE_AMBIGUOUS_GAP) decision = 'HỎI LẠI';
    const gap = t1 && t2 ? t1.score - t2.score : NaN;
    return { decision, t1, gap };
  }

  for (const d of DISEASES) {
    console.log(`\n══════ ${d.name} ══════`);
    for (const [label, q] of [['ÍT', d.basic], ['ĐỦ', d.full]] as const) {
      const r = await gate(q);
      const correct =
        r.decision === 'CHẨN ĐOÁN'
          ? r.t1?.name === d.name
            ? ' → đúng bệnh ✅'
            : ` → SAI (ra ${r.t1?.name}) ❌`
          : '';
      const gapStr = Number.isNaN(r.gap) ? '-' : r.gap.toFixed(3);
      console.log(
        `[${label}] "${q}"\n` +
          `     top1=${r.t1?.score.toFixed(3)} (${r.t1?.name}) gap=${gapStr} → ${r.decision}${correct}`,
      );
    }
  }
  await client.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
