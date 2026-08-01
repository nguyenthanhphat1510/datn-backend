import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): vì sao chiều `mauSac` của ca bạc lá chỉ được 0.663 dù
 * người dùng tả đúng màu bạc lá.
 *
 * Giả thuyết: scoreDiseases lấy MAX cosine trên TỪNG CỤM RỜI. Prompt trích slot
 * cố tình xé câu thành cụm ngắn ("màu vàng", "xanh xám", "khô trắng"), mỗi cụm
 * 2 chữ thì không cụm nào một mình đủ giống chunk màu của bạc lá — trong khi
 * chunk đó viết cả câu dài. So thêm phương án GỘP cụm để thấy chênh lệch.
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Đúng slot mauSac Gemini trích ra ở ca thật (xem _debug-slot-extract.ts).
const CUM_ROI = ['màu vàng', 'xanh xám', 'khô trắng'];
const GOP = 'màu vàng, xanh xám, khô trắng';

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
    .find({ chieu: 'mauSac' }, { projection: { diseaseName: 1, content: 1, embedding: 1 } })
    .toArray()) as any[];

  async function embed(text: string): Promise<number[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const raw = res.embeddings?.[0]?.values ?? [];
    const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    await sleep(SLEEP_MS);
    return raw.map((x) => x / n);
  }

  console.log('=== Chunk mauSac của Bạc lá ===');
  const bacLa = chunks.find((c) => String(c.diseaseName).startsWith('Bạc lá'));
  console.log(bacLa.content + '\n');

  console.log('=== TỪNG CỤM RỜI so với chunk mauSac từng bệnh ===');
  const perCum = new Map<string, number[]>();
  for (const cum of CUM_ROI) perCum.set(cum, await embed(cum));

  const header = 'cụm'.padEnd(14) + chunks.map((c) => String(c.diseaseName).slice(0, 12).padEnd(14)).join('');
  console.log(header);
  for (const cum of CUM_ROI) {
    const v = perCum.get(cum)!;
    const cells = chunks.map((c) => dot(v, c.embedding).toFixed(4).padEnd(14));
    console.log(cum.padEnd(14) + cells.join(''));
  }

  console.log('\n=== MAX theo cụm rời (= cách code đang chấm) ===');
  for (const c of chunks) {
    const best = Math.max(...CUM_ROI.map((cum) => dot(perCum.get(cum)!, c.embedding)));
    console.log(`  ${String(c.diseaseName).padEnd(24)} ${best.toFixed(4)}`);
  }

  console.log('\n=== GỘP 3 cụm thành một câu ===');
  const vGop = await embed(GOP);
  const gopRows = chunks
    .map((c) => ({ name: c.diseaseName, s: dot(vGop, c.embedding) }))
    .sort((a, b) => b.s - a.s);
  for (const r of gopRows) console.log(`  ${String(r.name).padEnd(24)} ${r.s.toFixed(4)}`);

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
