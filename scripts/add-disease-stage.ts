/**
 * Bổ sung `keyFeatures.giaiDoan` — giai đoạn lúa hay phát sinh/gây hại từng bệnh.
 *
 * Số liệu lấy từ tài liệu Chi cục Trồng trọt & BVTV các tỉnh (Ninh Bình, Hà Tĩnh,
 * Bình Thuận, TP.HCM).
 *
 * KHÔNG đụng `symptoms` và `embedding` — keyFeatures chỉ để hiển thị, không tham
 * gia vector search nên hành vi chẩn đoán giữ nguyên.
 *
 * Chạy thử (in ra, không ghi DB):
 *     npx ts-node scripts/add-disease-stage.ts
 * Ghi vào DB:
 *     npx ts-node scripts/add-disease-stage.ts --write
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const STAGES: Record<string, string> = {
  'Đạo ôn lá': 'nặng nhất giai đoạn đẻ nhánh rộ đến phân hóa đòng',
  'Đạo ôn cổ bông': 'trỗ bông đến ngậm sữa (trỗ - chắc)',
  'Bạc lá (cháy bìa lá)': 'sau đẻ nhánh đến trỗ, chín sữa; nặng ở đòng già đến chín',
  'Lem lép hạt': 'từ trỗ bông, mẫn cảm nhất lúc trỗ đến ngậm sữa',
  'Đốm nâu': 'tập trung đứng cái đến làm đòng, rải rác suốt vụ',
};

async function main() {
  const write = process.argv.includes('--write');

  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('diseases');

  const docs = await col.find({}).project({ name: 1, keyFeatures: 1 }).toArray();

  console.log(write ? '→ Chế độ GHI DB\n' : '→ Chế độ THỬ (không ghi DB). Thêm --write để ghi.\n');

  for (const d of docs) {
    const giaiDoan = STAGES[d.name];
    if (!giaiDoan) {
      console.warn(`⚠️  "${d.name}" chưa khai báo giai đoạn → bỏ qua.`);
      continue;
    }
    if (!d.keyFeatures) {
      console.warn(`⚠️  "${d.name}" chưa có keyFeatures → chạy extract-disease-key-features.ts trước.`);
      continue;
    }

    console.log(`${d.name}: ${giaiDoan}`);

    if (write) {
      await col.updateOne(
        { _id: d._id },
        { $set: { 'keyFeatures.giaiDoan': giaiDoan, updatedAt: new Date() } },
      );
    }
  }

  console.log(
    write
      ? '\n→ Đã ghi vào DB (chỉ keyFeatures.giaiDoan).'
      : '\nXem ổn thì chạy lại với --write để ghi vào DB.',
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
