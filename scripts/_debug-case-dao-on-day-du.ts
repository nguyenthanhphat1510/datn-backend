import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): ca đạo ôn lá tả ĐỦ 5 CHIỀU mà vẫn ra `insufficient`.
 *
 * Hội thoại thật:
 *  1. gõ "chấm nhỏ màu xanh xám, vết bệnh hình thoi và hiện tượng cháy lá"
 *  2. bấm nút phanBo của Đạo ôn lá ("Các vết dính liền, chập vào nhau thành mảng lớn")
 *  3. bấm nút giaiDoan của Đạo ôn lá ("Đẻ nhánh — lúa còn non, chưa có đòng")
 *
 * Hai lượt sau là NÚT BẤM nên value lấy NGUYÊN VĂN từ DIM_OPTIONS — chép đúng vào
 * đây. Ba chiều đầu do Gemini trích; script _measure-slot-extract.ts đã cho thấy
 * prompt mới trích ra gì với câu tương tự.
 *
 * In thêm điểm khi BỎ từng chiều để thấy chiều nào đang kéo tụt.
 *
 * ⚠️ Cosine THÔ (-1..1), không phải thang $vectorSearch.
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MIN_SCORE = 0.72;
const MIN_GAP = 0.05;

type Dim = 'viTri' | 'hinhDang' | 'mauSac' | 'phanBo' | 'giaiDoan';
const DIMS: Dim[] = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'giaiDoan'];

/**
 * Slot sau 3 lượt.
 *
 * viTri: câu người dùng KHÔNG nói vị trí (chỉ "cháy lá") — để trống hay "trên lá"
 * là điểm cần kiểm chứng, thử cả hai bên dưới.
 */
const SLOT: Partial<Record<Dim, string>> = {
  viTri: 'trên lá',
  hinhDang: 'chấm nhỏ, vết bệnh hình thoi',
  mauSac: 'màu xanh xám',
  // NGUYÊN VĂN value nút phanBo của dao-on-la trong DIM_OPTIONS
  phanBo: 'các vết liên kết dày đặc chập vào nhau thành mảng lớn',
  // NGUYÊN VĂN value nút giaiDoan của dao-on-la trong DIM_OPTIONS
  giaiDoan: 'lúa còn non đang đẻ nhánh rộ, chưa làm đòng',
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

  // Embed từng chiều một lần, dùng lại cho mọi tổ hợp bên dưới.
  const vec = new Map<Dim, number[]>();
  for (const d of DIMS) {
    if (!SLOT[d]) continue;
    const res = await run((ai) =>
      ai.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: SLOT[d]!,
        config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
      }),
    );
    const v = res.embeddings?.[0]?.values ?? [];
    const norm = Math.sqrt(v.reduce((s: number, x: number) => s + x * x, 0));
    vec.set(d, v.map((x: number) => x / norm));
    await sleep(SLEEP_MS);
  }

  /** Chấm điểm trên một tập chiều cho trước. */
  const cham = (dims: Dim[]) => {
    const rows: { name: string; total: number; per: Partial<Record<Dim, number>> }[] = [];
    for (const [, { name, dims: chunkDims }] of byDisease) {
      const per: Partial<Record<Dim, number>> = {};
      for (const d of dims) {
        const cv = chunkDims.get(d);
        const qv = vec.get(d);
        if (cv && qv) per[d] = dot(qv, cv);
      }
      const vals = Object.values(per);
      if (vals.length === 0) continue;
      rows.push({ name, total: vals.reduce((a, b) => a + b, 0) / vals.length, per });
    }
    return rows.sort((a, b) => b.total - a.total);
  };

  const dimsSaid = DIMS.filter((d) => SLOT[d]);

  console.log('Ca đạo ôn lá tả ĐỦ 5 CHIỀU (2 lượt sau là bấm nút của chính Đạo ôn lá)\n');
  for (const d of dimsSaid) console.log(`   ${d.padEnd(9)} "${SLOT[d]}"`);

  const rows = cham(dimsSaid);
  console.log();
  const head = ['bệnh'.padEnd(22), 'TỔNG'.padEnd(9)];
  for (const d of dimsSaid) head.push(d.padEnd(10));
  console.log(head.join(''));
  console.log('-'.repeat(head.join('').length));
  for (const r of rows) {
    const line = [r.name.padEnd(22), r.total.toFixed(4).padEnd(9)];
    for (const d of dimsSaid) line.push((r.per[d]?.toFixed(4) ?? '-').padEnd(10));
    console.log(line.join(''));
  }

  const gap = rows[0].total - rows[1].total;
  console.log();
  console.log(`top1 = ${rows[0].name}  score=${rows[0].total.toFixed(4)}  gap=${gap.toFixed(4)}`);
  console.log(`  đủ điểm (>= ${MIN_SCORE})?    ${rows[0].total >= MIN_SCORE ? 'CÓ' : 'KHÔNG'}`);
  console.log(`  đủ cách biệt (>= ${MIN_GAP})? ${gap >= MIN_GAP ? 'CÓ' : 'KHÔNG'}`);

  // Bỏ từng chiều để thấy chiều nào đang kéo tụt gap.
  console.log(`\n${'═'.repeat(70)}`);
  console.log('BỎ TỪNG CHIỀU — gap thay đổi ra sao (chiều nào bỏ đi mà gap TĂNG là');
  console.log('chiều đó đang dìm bệnh đúng):\n');
  console.log('bỏ chiều      top1                    score     gap       chốt?');
  console.log('-'.repeat(70));
  for (const bo of dimsSaid) {
    const con = dimsSaid.filter((d) => d !== bo);
    const r = cham(con);
    const g = r[0].total - r[1].total;
    const ok = r[0].total >= MIN_SCORE && g >= MIN_GAP;
    console.log(
      `${bo.padEnd(14)}${r[0].name.padEnd(24)}${r[0].total.toFixed(4).padEnd(10)}${g.toFixed(4).padEnd(10)}${ok ? 'CHỐT' : '-'}`,
    );
  }

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
