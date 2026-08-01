import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): ca đạo ôn lá bị `insufficient` — so điểm TRƯỚC và SAU
 * khi sửa prompt bỏ `giaiDoan = "khi bệnh nặng"`.
 *
 * Câu người dùng thật:
 *   "vết chấm nhỏ màu xanh xám, lớn lên thành hình thoi có tâm xám tro,
 *    và làm lá khô cháy khi bệnh nặng"
 *
 * Slot dùng ở đây là slot Gemini THẬT SỰ trích (đo bằng _measure-slot-extract.ts),
 * không phải điền tay theo ý mình — nên số ra đây đúng bằng số chatbot sẽ tính.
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
const DIMS: Dim[] = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'giaiDoan'];

/** Slot Gemini trích TRƯỚC khi sửa prompt — có giaiDoan rác. */
const SLOT_TRUOC: Partial<Record<Dim, string>> = {
  viTri: 'trên lá',
  hinhDang: 'vết chấm nhỏ, lớn lên thành hình thoi',
  mauSac: 'màu xanh xám, có tâm xám tro',
  giaiDoan: 'khi bệnh nặng',
};

/** Slot Gemini trích SAU khi sửa prompt — giaiDoan trống đúng. */
const SLOT_SAU: Partial<Record<Dim, string>> = {
  viTri: 'trên lá',
  hinhDang: 'vết chấm nhỏ, lớn lên thành hình thoi',
  mauSac: 'màu xanh xám, tâm xám tro',
};

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function taoRunner() {
  const tenBien = [
    'GEMINI_API_KEY',
    ...Array.from({ length: 5 }, (_, i) => `GEMINI_API_KEY-V${i + 1}`),
  ];
  const keys = tenBien
    .map((ten) => ({ ten, key: process.env[ten]?.trim() }))
    .filter((k): k is { ten: string; key: string } => !!k.key);
  if (keys.length === 0) throw new Error('Thiếu GEMINI_API_KEY trong .env');

  let idx = 0;
  return async <T>(fn: (ai: GoogleGenAI) => Promise<T>): Promise<T> => {
    for (let thu = 0; thu < keys.length; thu++) {
      try {
        return await fn(new GoogleGenAI({ apiKey: keys[idx].key }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const st = (err as { status?: number })?.status;
        if (st !== 429 && st !== 503 && !msg.includes('429')) throw err;
        console.log(`   (${keys[idx].ten} hết quota → đổi key)`);
        idx = (idx + 1) % keys.length;
      }
    }
    throw new Error('Mọi key đều hết quota');
  };
}

async function main() {
  const run = taoRunner();
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();

  const chunks = (await client
    .db()
    .collection('disease_dim_chunks')
    .find(
      { isActive: { $ne: false } },
      { projection: { diseaseSlug: 1, diseaseName: 1, chieu: 1, embedding: 1 } },
    )
    .toArray()) as any[];

  const byDisease = new Map<string, { name: string; dims: Map<Dim, number[]> }>();
  for (const c of chunks) {
    if (!Array.isArray(c.embedding) || c.embedding.length !== EMBEDDING_DIM) continue;
    if (!byDisease.has(c.diseaseSlug)) {
      byDisease.set(c.diseaseSlug, { name: c.diseaseName, dims: new Map() });
    }
    byDisease.get(c.diseaseSlug)!.dims.set(c.chieu as Dim, c.embedding);
  }

  const embed = async (text: string): Promise<number[]> => {
    const res = await run((ai) =>
      ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: text,
        config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
      }),
    );
    const v = res.embeddings?.[0]?.values ?? [];
    const norm = Math.sqrt(v.reduce((s: number, x: number) => s + x * x, 0));
    return v.map((x: number) => x / norm);
  };

  const chamDiem = async (
    ten: string,
    slot: Partial<Record<Dim, string>>,
  ): Promise<void> => {
    const dimsSaid = DIMS.filter((d) => slot[d]);
    console.log(`\n${'═'.repeat(80)}`);
    console.log(`${ten}`);
    console.log(`chiều đã tả: ${dimsSaid.join(', ')}`);
    for (const d of dimsSaid) console.log(`   ${d.padEnd(9)} "${slot[d]}"`);
    console.log();

    const vec = new Map<Dim, number[]>();
    for (const d of dimsSaid) {
      vec.set(d, await embed(slot[d]!));
      await sleep(SLEEP_MS);
    }

    const rows: { name: string; total: number; per: Partial<Record<Dim, number>> }[] = [];
    for (const [, { name, dims }] of byDisease) {
      const per: Partial<Record<Dim, number>> = {};
      for (const d of dimsSaid) {
        const cv = dims.get(d);
        const qv = vec.get(d);
        if (cv && qv) per[d] = dot(qv, cv);
      }
      const vals = Object.values(per);
      if (vals.length === 0) continue;
      rows.push({ name, total: vals.reduce((a, b) => a + b, 0) / vals.length, per });
    }
    rows.sort((a, b) => b.total - a.total);

    const head = ['bệnh'.padEnd(22), 'TỔNG'.padEnd(9)];
    for (const d of dimsSaid) head.push(d.padEnd(10));
    console.log(head.join(''));
    console.log('-'.repeat(head.join('').length));
    for (const r of rows) {
      const line = [r.name.padEnd(22), r.total.toFixed(4).padEnd(9)];
      for (const d of dimsSaid) line.push((r.per[d]?.toFixed(4) ?? '-').padEnd(10));
      console.log(line.join(''));
    }

    const gap = rows.length > 1 ? rows[0].total - rows[1].total : 1;
    const duDiem = rows[0].total >= MIN_SCORE_TO_CONCLUDE;
    const duGap = gap >= MIN_GAP_TO_CONCLUDE;
    console.log();
    console.log(`top1 = ${rows[0].name}  score=${rows[0].total.toFixed(4)}  gap=${gap.toFixed(4)}`);
    console.log(`  đủ điểm (>= ${MIN_SCORE_TO_CONCLUDE})?     ${duDiem ? 'CÓ' : 'KHÔNG'}`);
    console.log(`  đủ cách biệt (>= ${MIN_GAP_TO_CONCLUDE})?  ${duGap ? 'CÓ' : 'KHÔNG'}`);
    console.log(`  → ${duDiem && duGap ? 'CHỐT ĐƯỢC BỆNH' : 'insufficient (bung thẻ)'}`);
  };

  console.log('Ca đạo ôn lá: "vết chấm nhỏ màu xanh xám, lớn lên thành hình thoi');
  console.log('               có tâm xám tro, và làm lá khô cháy khi bệnh nặng"');

  await chamDiem('TRƯỚC khi sửa prompt (giaiDoan = "khi bệnh nặng")', SLOT_TRUOC);
  await chamDiem('SAU khi sửa prompt (giaiDoan trống)', SLOT_SAU);

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
