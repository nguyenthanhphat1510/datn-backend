import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): tái hiện ca người dùng báo — tả "vết bệnh màu trắng",
 * chọn "Hình thoi, hai đầu nhọn" rồi "Dính liền nhau thành mảng lớn" (đều là lựa
 * chọn của Đạo ôn lá) mà bot VẪN không chốt được bệnh.
 *
 * In điểm TỪNG CHIỀU của từng bệnh để biết chiều nào kéo tụt Đạo ôn lá, và đối
 * chiếu với ngưỡng thật trong diagnosis-flow.ts (điểm ≥ 0.72, gap ≥ 0.05).
 *
 * ⚠️ THANG: cosine THÔ, cùng thang với dim-scoring.service.ts.
 */

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MIN_SCORE = 0.72;
const MIN_GAP = 0.05;

type Chieu = 'viTri' | 'hinhDang' | 'mauSac' | 'phanBo' | 'giaiDoan';
const CHIEU: Chieu[] = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'giaiDoan'];

/**
 * Slot đúng như hội thoại trong ảnh.
 *
 * `viTri`/`mauSac` là chữ NGƯỜI DÙNG TỰ GÕ ("trên lúa có các vết bệnh màu trắng")
 * → Gemini trích ra cụm ngắn. Hai chiều sau là `value` của nút đã bấm, lấy nguyên
 * văn từ DIM_OPTIONS trong diagnosis-flow.ts.
 */
const SLOTS: Partial<Record<Chieu, string[]>> = {
  viTri: ['trên lúa'],
  mauSac: ['màu trắng'],
  hinhDang: ['hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt'],
  phanBo: ['các vết liên kết dày đặc chập vào nhau thành mảng lớn'],
  // Chiều MỚI thay cho dienTien — nút "Đẻ nhánh, lúa còn non" của Đạo ôn lá.
  giaiDoan: [
    'lúa còn non giai đoạn đẻ nhánh rộ, bón thừa đạm lá xanh mướt tốt lốp, chưa làm đòng',
  ],
};

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function main() {
  const uri =
    process.env.MONGODB_URI ?? process.env.DATABASE_URL ?? process.env.MONGO_URI ?? '';
  const apiKey = process.env.GEMINI_API_KEY;
  if (!uri || !apiKey) throw new Error('Thiếu MONGODB_URI hoặc GEMINI_API_KEY');

  const client = new MongoClient(uri);
  await client.connect();
  const chunks = (await client
    .db()
    .collection('disease_dim_chunks')
    .find({ isActive: { $ne: false } })
    .toArray()) as any[];

  const byDisease = new Map<string, Map<Chieu, number[]>>();
  for (const c of chunks) {
    if (!Array.isArray(c.embedding) || c.embedding.length !== EMBEDDING_DIM) continue;
    if (!byDisease.has(c.diseaseName)) byDisease.set(c.diseaseName, new Map());
    byDisease.get(c.diseaseName)!.set(c.chieu as Chieu, c.embedding);
  }

  // Dùng CẢ key chính lẫn key dự phòng — key chính thường đã hết quota ngày.
  const keys = [apiKey, process.env['GEMINI_API_KEY-V1']].filter(Boolean) as string[];
  const clients = keys.map((k) => new GoogleGenAI({ apiKey: k }));
  let idx = 0;

  const cache = new Map<string, number[]>();
  async function embed(text: string): Promise<number[]> {
    const hit = cache.get(text);
    if (hit) return hit;

    let res: any;
    for (let i = 0; i < clients.length; i++) {
      try {
        res = await clients[(idx + i) % clients.length].models.embedContent({
          model: EMBEDDING_MODEL,
          contents: text,
          config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
        });
        idx = (idx + i) % clients.length;
        break;
      } catch (e: any) {
        if (i === clients.length - 1) throw e;
        console.log(`  (key ${idx + i + 1} hết quota → thử key sau)`);
      }
    }
    const raw = res.embeddings?.[0]?.values ?? [];
    const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    const vec = n === 0 ? raw : raw.map((x) => x / n);
    cache.set(text, vec);
    await sleep(SLEEP_MS);
    return vec;
  }

  const dimsSaid = CHIEU.filter((d) => SLOTS[d]?.length);
  for (const d of dimsSaid) for (const v of SLOTS[d]!) await embed(v);

  console.log('\n=== ĐIỂM TỪNG CHIỀU (cosine thô) ===\n');
  const ten = [...byDisease.keys()];
  console.log(
    'chiều'.padEnd(10) + ten.map((n) => n.slice(0, 14).padEnd(16)).join(''),
  );
  console.log('─'.repeat(10 + ten.length * 16));

  const perDisease = new Map<string, number[]>(ten.map((n) => [n, []]));

  for (const d of dimsSaid) {
    let dong = d.padEnd(10);
    const diem: { ten: string; v: number }[] = [];

    for (const n of ten) {
      const chunkVec = byDisease.get(n)!.get(d);
      if (!chunkVec) {
        dong += '—'.padEnd(16);
        continue;
      }
      let best = -1;
      for (const v of SLOTS[d]!) best = Math.max(best, dot(cache.get(v)!, chunkVec));
      perDisease.get(n)!.push(best);
      diem.push({ ten: n, v: best });
      dong += best.toFixed(3).padEnd(16);
    }

    // Đánh dấu bệnh thắng ở chiều này + độ chênh giữa nhất và nhì.
    diem.sort((a, b) => b.v - a.v);
    const chenh = diem.length > 1 ? diem[0].v - diem[1].v : 0;
    const co = chenh < 0.02 ? ' ⚠ chiều này KHÔNG tách được bệnh' : '';
    console.log(`${dong}  ← ${diem[0].ten} (+${chenh.toFixed(3)})${co}`);
  }

  console.log('\n=== ĐIỂM TỔNG (trung bình đều tay) ===\n');
  const tong = ten
    .map((n) => ({ ten: n, v: perDisease.get(n)!.reduce((a, b) => a + b, 0) / perDisease.get(n)!.length }))
    .sort((a, b) => b.v - a.v);

  for (const [i, t] of tong.entries()) {
    console.log(`  ${i + 1}. ${t.ten.padEnd(22)} ${t.v.toFixed(4)}`);
  }

  const gap = tong[0].v - tong[1].v;
  console.log(`\n  top1 = ${tong[0].v.toFixed(4)}  (cần ≥ ${MIN_SCORE})  ${tong[0].v >= MIN_SCORE ? '✅' : '❌ DƯỚI SÀN'}`);
  console.log(`  gap  = ${gap.toFixed(4)}  (cần ≥ ${MIN_GAP})  ${gap >= MIN_GAP ? '✅' : '❌ QUÁ SÁT'}`);
  console.log(
    `\n  → ${tong[0].v >= MIN_SCORE && gap >= MIN_GAP ? `CHỐT ${tong[0].ten}` : 'KHÔNG chốt được, bung thẻ'}`,
  );

  // Đo thử: bỏ các chiều người dùng GÕ TAY (mơ hồ), chỉ giữ chiều bấm nút.
  console.log('\n\n=== ĐỐI CHỨNG: chỉ tính chiều BẤM NÚT (bỏ viTri/mauSac gõ tay) ===\n');
  const chiNut: Chieu[] = ['hinhDang', 'phanBo', 'giaiDoan'];
  const tong2 = ten
    .map((n) => {
      const ds = chiNut
        .map((d) => {
          const cv = byDisease.get(n)!.get(d);
          if (!cv) return null;
          let best = -1;
          for (const v of SLOTS[d]!) best = Math.max(best, dot(cache.get(v)!, cv));
          return best;
        })
        .filter((x): x is number => x !== null);
      return { ten: n, v: ds.reduce((a, b) => a + b, 0) / ds.length };
    })
    .sort((a, b) => b.v - a.v);

  for (const [i, t] of tong2.entries()) {
    console.log(`  ${i + 1}. ${t.ten.padEnd(22)} ${t.v.toFixed(4)}`);
  }
  const gap2 = tong2[0].v - tong2[1].v;
  console.log(`\n  top1 = ${tong2[0].v.toFixed(4)}, gap = ${gap2.toFixed(4)}`);
  console.log(
    `  → ${tong2[0].v >= MIN_SCORE && gap2 >= MIN_GAP ? `CHỐT ${tong2[0].ten}` : 'vẫn không chốt'}`,
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
