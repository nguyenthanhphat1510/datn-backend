/**
 * So sánh 2 cách embed DOCUMENT cho nhánh trieu_chung, để xem việc chỉ dùng
 * trường `symptoms` (bỏ name + description) có tách top-1 rõ hơn không.
 *
 *   [HIỆN TẠI] embed(name + symptoms + description)  — giống seed-diseases.ts
 *   [CHỈ TC ] embed(symptoms)                        — phương án đang thử
 *
 * KHÔNG ghi đè embedding trong DB. Script tự re-embed cả 2 cách TẠI CHỖ (in-memory)
 * rồi tính cosine thủ công với từng câu test → in top1 / top2 / gap song song.
 *
 * Chạy (từ backend/):  npx ts-node scripts/measure-symptom-only-embedding.ts
 * Đọc MONGODB_URI + GEMINI_API_KEY từ .env.
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

const QUERIES: { q: string; kind: 'nghèo' | 'mơ hồ' | 'đặc trưng' }[] = [
  { q: 'lúa bị vàng', kind: 'nghèo' },
  { q: 'lá lúa bị bệnh', kind: 'nghèo' },
  { q: 'cây bị héo', kind: 'nghèo' },
  { q: 'lá lúa bị đốm nâu', kind: 'mơ hồ' },
  { q: 'lá lúa bị vàng', kind: 'mơ hồ' },
  { q: 'lá bị cháy', kind: 'mơ hồ' },
  { q: 'lá có vết hình thoi màu nâu', kind: 'đặc trưng' },
  { q: 'cây lúa lùn, lá vàng xoắn vặn', kind: 'đặc trưng' },
  { q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám', kind: 'đặc trưng' },
  { q: 'bẹ lá có vết vằn da hổ loang lổ', kind: 'đặc trưng' },
  { q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép', kind: 'đặc trưng' },
  { q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng', kind: 'đặc trưng' },
];

function normVec(vec: number[]): number[] {
  const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
  return n === 0 ? vec : vec.map((x) => x / n);
}

// Cả 2 vector đều đã L2-normalize → cosine = dot product.
function cosine(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

type DiseaseDoc = { name: string; symptoms?: string[]; description?: string };

async function main() {
  const uri = process.env.MONGODB_URI;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!uri) return console.error('Thiếu MONGODB_URI trong .env');
  if (!apiKey) return console.error('Thiếu GEMINI_API_KEY trong .env');

  const ai = new GoogleGenAI({ apiKey });

  async function embed(
    text: string,
    taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY',
  ): Promise<number[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.trim(),
      config: { taskType, outputDimensionality: EMBEDDING_DIM },
    });
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length === 0) throw new Error('Embedding rỗng');
    return normVec(values);
  }

  const client = new MongoClient(uri);
  await client.connect();
  console.log('✅ Kết nối MongoDB\n');

  const docs = (await client
    .db()
    .collection('diseases')
    .find({ isActive: { $ne: false } })
    .project({ name: 1, symptoms: 1, description: 1 })
    .toArray()) as unknown as DiseaseDoc[];
  console.log(`Đọc ${docs.length} bệnh. Đang re-embed 2 cách...\n`);

  // Build 2 bộ vector DOCUMENT tại chỗ.
  const full: { name: string; vec: number[] }[] = [];
  const sympOnly: { name: string; vec: number[] }[] = [];
  for (const d of docs) {
    const symptomsText = (d.symptoms ?? []).join('. ');
    const fullText = [d.name, symptomsText, d.description ?? ''].join('. ');
    full.push({ name: d.name, vec: await embed(fullText, 'RETRIEVAL_DOCUMENT') });
    sympOnly.push({
      name: d.name,
      vec: await embed(symptomsText || d.name, 'RETRIEVAL_DOCUMENT'),
    });
  }

  // Xếp hạng 1 câu query trên 1 bộ document vector → top1/top2/gap.
  function rank(qVec: number[], set: { name: string; vec: number[] }[]) {
    const scored = set
      .map((s) => ({ name: s.name, score: cosine(qVec, s.vec) }))
      .sort((a, b) => b.score - a.score);
    const t1 = scored[0];
    const t2 = scored[1];
    return { t1, t2, gap: t1.score - t2.score };
  }

  const H =
    'loại      | cách       | top1  | top2  | gap   | top1 / top2                        | câu';
  console.log(H);
  console.log('-'.repeat(H.length + 10));

  for (const { q, kind } of QUERIES) {
    const qVec = await embed(q, 'RETRIEVAL_QUERY');
    for (const [label, set] of [
      ['HIỆN TẠI', full],
      ['CHỈ TC ', sympOnly],
    ] as const) {
      const { t1, t2, gap } = rank(qVec, set);
      const names = `${t1.name} / ${t2.name}`.padEnd(35);
      console.log(
        `${kind.padEnd(9)} | ${label} | ${t1.score.toFixed(3)} | ${t2.score.toFixed(3)} | ${gap.toFixed(3)} | ${names}| ${label === 'CHỈ TC ' ? q : ''}`,
      );
    }
  }

  console.log(
    '\nĐọc: so gap của cùng 1 câu giữa 2 cách. Nếu "CHỈ TC" cho gap của nhóm\n' +
      '"đặc trưng" LỚN hơn hẳn nhóm "mơ hồ" thì embed chỉ symptoms đáng để đổi.',
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
