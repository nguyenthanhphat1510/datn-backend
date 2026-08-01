import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): dựng lại ĐÚNG ca hội thoại bạc lá bị ra `insufficient`
 * dù người dùng tả đúng và chọn nút đúng ở mọi lượt.
 *
 * Mô phỏng lại cách DimScoringService.scoreDiseases chấm: mỗi chiều lấy MAX cosine
 * giữa các cụm trong slot với chunk cùng chiều, điểm tổng = TRUNG BÌNH các chiều
 * người dùng CÓ nói. In điểm từng chiều để thấy chiều nào kéo tụt điểm.
 *
 * ⚠️ Cosine THÔ (-1..1), không phải thang $vectorSearch.
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MIN_SCORE_TO_CONCLUDE = 0.72;
const MIN_GAP_TO_CONCLUDE = 0.05;

type Dim = 'viTri' | 'hinhDang' | 'mauSac' | 'phanBo' | 'giaiDoan';

/**
 * Slot sau 3 lượt của ca thật:
 *  1. người dùng gõ mô tả bạc lá kinh điển
 *  2. bấm nút phanBo của bạc lá (value trong DIM_OPTIONS)
 *  3. bấm nút giaiDoan "Làm đòng — sắp trỗ" (value trong DIM_OPTIONS)
 *
 * Chiều viTri/hinhDang/mauSac là do Gemini trích từ câu 1 — ở đây điền TAY theo
 * đúng nghĩa câu đó để đo riêng khâu CHẤM ĐIỂM, không lẫn lỗi khâu trích slot.
 */
const SLOTS: Partial<Record<Dim, string[]>> = {
  viTri: ['bắt đầu từ mép lá hoặc chóp lá'],
  hinhDang: ['vệt sọc'],
  mauSac: ['màu vàng hoặc xanh xám', 'sau đó khô trắng'],
  phanBo: [
    'liền thành một vệt dài liên tục từ mép lá ăn vào, không tách thành đốm rời',
  ],
  giaiDoan: ['lúa đã qua đẻ nhánh đang làm đòng, sắp trỗ'],
};

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();

  const chunks = (await client
    .db()
    .collection('disease_dim_chunks')
    .find({}, { projection: { diseaseSlug: 1, diseaseName: 1, chieu: 1, embedding: 1 } })
    .toArray()) as any[];

  const byDisease = new Map<string, { name: string; dims: Map<string, number[]> }>();
  for (const c of chunks) {
    if (!byDisease.has(c.diseaseSlug)) {
      byDisease.set(c.diseaseSlug, { name: c.diseaseName, dims: new Map() });
    }
    byDisease.get(c.diseaseSlug)!.dims.set(c.chieu, c.embedding);
  }

  const dimsSaid = (Object.keys(SLOTS) as Dim[]).filter((d) => SLOTS[d]?.length);

  // Embed từng cụm trong slot (RETRIEVAL_QUERY + normalize, như service thật).
  const vecs = new Map<string, number[]>();
  for (const dim of dimsSaid) {
    for (const val of SLOTS[dim]!) {
      const res = await ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: val,
        config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
      });
      const raw = res.embeddings?.[0]?.values ?? [];
      const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
      vecs.set(`${dim}::${val}`, raw.map((x) => x / n));
      await sleep(SLEEP_MS);
    }
  }

  type Row = { name: string; score: number; perDim: Record<string, number> };
  const rows: Row[] = [];

  for (const [, { name, dims }] of byDisease) {
    const perDim: Record<string, number> = {};
    for (const dim of dimsSaid) {
      const chunkVec = dims.get(dim);
      if (!chunkVec) continue;
      let best = -1;
      for (const val of SLOTS[dim]!) {
        const qv = vecs.get(`${dim}::${val}`);
        if (qv) best = Math.max(best, dot(qv, chunkVec));
      }
      if (best > -1) perDim[dim] = best;
    }
    const vals = Object.values(perDim);
    if (!vals.length) continue;
    rows.push({ name, score: vals.reduce((a, b) => a + b, 0) / vals.length, perDim });
  }

  rows.sort((a, b) => b.score - a.score);

  console.log('Chiều người dùng đã nói: ' + dimsSaid.join(', ') + '\n');
  const header = 'bệnh'.padEnd(24) + 'TỔNG'.padEnd(9) + dimsSaid.map((d) => d.padEnd(10)).join('');
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const r of rows) {
    const cells = dimsSaid.map((d) =>
      (r.perDim[d] !== undefined ? r.perDim[d].toFixed(4) : '  -   ').padEnd(10),
    );
    console.log(r.name.padEnd(24) + r.score.toFixed(4).padEnd(9) + cells.join(''));
  }

  const top = rows[0];
  const gap = top.score - rows[1].score;
  console.log(`\ntop1 = ${top.name}  score=${top.score.toFixed(4)}  gap=${gap.toFixed(4)}`);
  console.log(`  đủ điểm (>= ${MIN_SCORE_TO_CONCLUDE})?      ${top.score >= MIN_SCORE_TO_CONCLUDE ? 'CÓ' : 'KHÔNG'}`);
  console.log(`  đủ cách biệt (>= ${MIN_GAP_TO_CONCLUDE})?  ${gap >= MIN_GAP_TO_CONCLUDE ? 'CÓ' : 'KHÔNG'}`);

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
