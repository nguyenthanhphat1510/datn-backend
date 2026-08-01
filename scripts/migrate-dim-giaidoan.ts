import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * MIGRATION (GHI vào DB): thay chiều `dienTien` bằng `giaiDoan` trong
 * collection `disease_dim_chunks`.
 *
 * Vì sao đổi:
 * - `dienTien` ("lan nhanh / nặng dần / theo mưa gió") LẪN nhất giữa các bệnh
 *   (Đạo ôn lá vs Đạo ôn cổ bông đo được 0.873) và nông dân khó tả nếu mới ra
 *   thăm ruộng một lần → gần như không gỡ được bệnh nào.
 * - `giaiDoan` thì nông dân LUÔN biết chắc (ruộng nhà mình đang đẻ nhánh hay sắp
 *   gặt), và tách được cặp khó Đạo ôn lá / Đốm nâu: đạo ôn là bệnh của lúa NON
 *   thừa đạm, đốm nâu là bệnh của lúa GIÀ trên đất nghèo dinh dưỡng.
 *
 * ⚠️ `keyFeatures.giaiDoan` trong collection `diseases` KHÔNG dùng trực tiếp:
 * bản trong DB viết mờ ("Đốm nâu: tập trung đứng cái đến làm đòng, rải rác suốt
 * vụ") nên hai bệnh trông như trùng giai đoạn. Nội dung dưới đây viết lại cho nêu
 * rõ ĐIỀU KIỆN đi kèm (thừa đạm ↔ đất xấu thiếu kali) để hai vector tách xa nhau.
 *
 * Chạy:  npx ts-node scripts/migrate-dim-giaidoan.ts          (xem trước, KHÔNG ghi)
 *        npx ts-node scripts/migrate-dim-giaidoan.ts --apply  (ghi thật)
 */

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Nội dung chunk `giaiDoan` cho từng bệnh.
 *
 * Nguyên tắc viết (rút từ bài học chunk cũ): nêu TRẠNG THÁI ĐIỂN HÌNH kèm điều
 * kiện phát sinh, KHÔNG kể diễn biến "lúc đầu → về sau" — kể diễn biến thì nhiều
 * bệnh chia nhau các giai đoạn đầu, vector bị kéo về giữa và mất đặc trưng.
 *
 * Cặp khó nhất được viết NGƯỢC NHAU hẳn:
 *   Đạo ôn lá  → lúa non, thừa đạm, lá xanh mướt
 *   Đốm nâu    → lúa già sắp gặt, đất xấu, thiếu kali, cây còi cọc
 */
const NOI_DUNG: Record<string, string> = {
  'dao-on-la':
    'Bệnh của lúa còn NON: nặng nhất giai đoạn đẻ nhánh rộ đến làm đòng, ' +
    'khi ruộng bón thừa đạm, lá xanh mướt tốt lốp, trời âm u ẩm độ cao có sương mù. ' +
    'Lúa đã trỗ chín thì ít gặp trên lá.',

  'dom-nau':
    'Bệnh của lúa GIÀ về cuối vụ: nặng nhất từ làm đòng, trỗ cho đến chín sắp thu hoạch, ' +
    'trên ruộng đất xấu bạc màu, đất phèn mặn, thiếu kali thiếu dinh dưỡng, ' +
    'cây lúa còi cọc kém phát triển. Lúa non tốt tươi thì ít bị.',

  'bac-la-chay-bia-la':
    'Phát sinh từ sau đẻ nhánh đến trỗ và chín sữa, bùng mạnh ngay sau ' +
    'mưa bão gió lớn làm lá rách xây xát, ruộng ngập nước, trời nóng ẩm.',

  'dao-on-co-bong':
    'Chỉ xuất hiện khi lúa ĐÃ CÓ BÔNG: đúng lúc trỗ bông đến ngậm sữa vào chắc, ' +
    'nặng nhất nếu gặp mưa ẩm đúng ngày lúa trỗ. Lúa chưa trỗ thì không có bệnh này.',

  'lem-lep-hat':
    'Chỉ từ khi lúa trỗ bông trở đi cho đến vào chắc và chín, ' +
    'mẫn cảm nhất lúc trỗ gặp mưa ẩm kéo dài. Giai đoạn đẻ nhánh làm đòng chưa có hạt nên không bị.',
};

async function main() {
  const apply = process.argv.includes('--apply');

  const uri =
    process.env.MONGODB_URI ?? process.env.DATABASE_URL ?? process.env.MONGO_URI ?? '';
  const keys = [process.env.GEMINI_API_KEY, process.env['GEMINI_API_KEY-V1']].filter(
    Boolean,
  ) as string[];
  if (!uri) throw new Error('Thiếu biến môi trường MongoDB');
  if (keys.length === 0) throw new Error('Thiếu GEMINI_API_KEY');

  const client = new MongoClient(uri);
  await client.connect();
  const col = client.db().collection('disease_dim_chunks');

  const hienCo = (await col.find({}).toArray()) as any[];
  const tenTheoSlug = new Map<string, string>(
    hienCo.map((c) => [c.diseaseSlug, c.diseaseName]),
  );

  console.log(`\n=== ${apply ? 'GHI THẬT' : 'XEM TRƯỚC (chưa ghi gì)'} ===\n`);
  console.log(`Chunk hiện có: ${hienCo.length}`);
  console.log(`  dienTien : ${hienCo.filter((c) => c.chieu === 'dienTien').length} (sẽ XÓA)`);
  console.log(`  giaiDoan : ${hienCo.filter((c) => c.chieu === 'giaiDoan').length} (sẽ THÊM ${Object.keys(NOI_DUNG).length})\n`);

  // Slug trong bảng nội dung phải khớp slug thật trong DB — gõ sai thì chunk mồ côi.
  for (const slug of Object.keys(NOI_DUNG)) {
    if (!tenTheoSlug.has(slug)) {
      throw new Error(`Slug "${slug}" không có trong disease_dim_chunks — kiểm tra lại`);
    }
  }

  for (const [slug, content] of Object.entries(NOI_DUNG)) {
    console.log(`── ${tenTheoSlug.get(slug)} (${slug})`);
    console.log(`   ${content}\n`);
  }

  if (!apply) {
    console.log('Chạy lại với --apply để ghi vào DB.\n');
    await client.close();
    return;
  }

  // ── Sinh embedding (dùng cả key dự phòng vì key chính hay hết quota ngày)
  const clients = keys.map((k) => new GoogleGenAI({ apiKey: k }));
  let idx = 0;
  async function embed(text: string): Promise<number[]> {
    let res: any;
    for (let i = 0; i < clients.length; i++) {
      try {
        res = await clients[(idx + i) % clients.length].models.embedContent({
          model: EMBEDDING_MODEL,
          contents: text,
          // RETRIEVAL_DOCUMENT: đây là chunk TÀI LIỆU, không phải câu truy vấn.
          config: { taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: EMBEDDING_DIM },
        });
        idx = (idx + i) % clients.length;
        break;
      } catch (e) {
        if (i === clients.length - 1) throw e;
        console.log(`   (key ${idx + i + 1} hết quota → thử key sau)`);
      }
    }
    const raw: number[] = res.embeddings?.[0]?.values ?? [];
    if (raw.length !== EMBEDDING_DIM) throw new Error('Embedding sai số chiều');
    const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    await sleep(SLEEP_MS);
    return n === 0 ? raw : raw.map((x) => x / n);
  }

  console.log('Đang sinh embedding...\n');
  const canGhi: any[] = [];
  for (const [slug, content] of Object.entries(NOI_DUNG)) {
    const embedding = await embed(content);
    canGhi.push({
      diseaseSlug: slug,
      diseaseName: tenTheoSlug.get(slug),
      chieu: 'giaiDoan',
      content,
      embedding,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    console.log(`   ✓ ${tenTheoSlug.get(slug)}`);
  }

  // Ghi SAU KHI embed xong hết: embed lỗi giữa chừng mà đã xóa dienTien thì DB
  // thiếu chiều, bot rơi vào fallback mà không ai biết.
  const xoa = await col.deleteMany({ chieu: 'dienTien' });
  const them = await col.insertMany(canGhi);

  console.log(`\n✅ Đã xóa ${xoa.deletedCount} chunk dienTien`);
  console.log(`✅ Đã thêm ${them.insertedCount} chunk giaiDoan`);

  const sau = await col.countDocuments({ isActive: { $ne: false } });
  console.log(`\nTổng chunk đang dùng: ${sau}`);

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
