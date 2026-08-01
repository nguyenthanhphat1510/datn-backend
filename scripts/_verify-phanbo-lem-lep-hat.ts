import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): kiểm chunk `phanBo` mới thêm cho Lem lép hạt có ăn đúng
 * bệnh không, và có kéo nhầm điểm của các bệnh khác không.
 *
 * Đo 2 thứ:
 *  1. Value của nút phanBo mới (DIM_OPTIONS) → phải cho Lem lép hạt điểm cao nhất.
 *  2. Value của 4 nút phanBo cũ → thứ hạng phải KHÔNG đổi (chunk mới không cướp
 *     điểm của bệnh khác, nhất là đạo ôn cổ bông — cùng giai đoạn sau trỗ).
 *
 * ⚠️ Điểm ở đây là cosine THÔ (-1..1), không phải thang $vectorSearch của Atlas.
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

// Free tier giới hạn theo phút → nghỉ giữa các lần gọi cho khỏi 429.
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Đúng các value trong DIM_OPTIONS.phanBo của diagnosis-flow.ts. */
const CASES: { ten: string; value: string; expect: string }[] = [
  {
    ten: 'NÚT MỚI — lem lép hạt',
    value:
      'vết nằm rải trên vỏ hạt, lấm tấm rồi loang rộng phủ kín cả hạt, hạt bệnh xen hạt lành',
    expect: 'Lem lép hạt',
  },
  {
    ten: 'nút cũ — đạo ôn lá',
    value: 'các vết liên kết dày đặc chập vào nhau thành mảng lớn',
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'nút cũ — đốm nâu',
    value: 'rải rác riêng lẻ, mỗi vết tách rời độc lập, mật số rất nhiều',
    expect: 'Đốm nâu',
  },
  {
    ten: 'nút cũ — bạc lá',
    value:
      'liền thành một vệt dài liên tục từ mép lá ăn vào, không tách thành đốm rời',
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    ten: 'nút cũ — đạo ôn cổ bông',
    value: 'khoanh vòng quanh một điểm ở cổ bông, mỗi bông một vết thắt',
    expect: 'Đạo ôn cổ bông',
  },
];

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
    .find({ chieu: 'phanBo' }, { projection: { diseaseName: 1, embedding: 1 } })
    .toArray()) as any[];

  console.log(`Chunk phanBo trong DB: ${chunks.length}\n`);

  let sai = 0;
  for (const c of CASES) {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: c.value,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const raw = res.embeddings?.[0]?.values ?? [];
    const norm = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    const q = raw.map((x) => x / norm);

    const xep = chunks
      .map((ch) => ({ name: ch.diseaseName, score: dot(q, ch.embedding) }))
      .sort((a, b) => b.score - a.score);

    const top = xep[0];
    const ok = top.name === c.expect;
    if (!ok) sai++;

    console.log(`${ok ? '✅' : '❌'} ${c.ten}`);
    console.log(`   kỳ vọng: ${c.expect}`);
    for (const r of xep) {
      const dau = r.name === top.name ? '→' : ' ';
      console.log(`   ${dau} ${r.name.padEnd(22)} ${r.score.toFixed(4)}`);
    }
    console.log(`   gap top1-top2: ${(top.score - xep[1].score).toFixed(4)}\n`);

    await sleep(SLEEP_MS);
  }

  console.log(sai === 0 ? '✅ TẤT CẢ ĐÚNG' : `❌ ${sai}/${CASES.length} ca sai`);
  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
