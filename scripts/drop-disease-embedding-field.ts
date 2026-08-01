/**
 * Dọn field `embedding` khỏi collection `diseases` (chạy MỘT LẦN).
 *
 * Vì sao cần: trường này đã bị gỡ khỏi `Disease` entity cùng nhánh vector search
 * trên cả đoạn mô tả, nhưng document CŨ trong Mongo vẫn còn dữ liệu (768 số/bệnh).
 * Code không đọc tới nữa nên không sai gì, chỉ là rác — xóa cho document gọn và
 * khỏi gây hiểu nhầm khi mở Atlas UI xem.
 *
 * Chẩn đoán giờ chấm theo chiều trên `disease_dim_chunks`; script này KHÔNG đụng
 * tới collection đó.
 *
 * Chạy (từ backend/):  npx ts-node scripts/drop-disease-embedding-field.ts
 * Chỉ cần MONGODB_URI trong .env. Idempotent: chạy lại lần nữa báo 0 document.
 *
 * Nhớ vào Atlas xóa luôn Vector Search Index `disease_vector_index` nếu còn —
 * index trỏ vào field vừa xóa thì không còn tác dụng gì.
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('Thiếu MONGODB_URI trong .env');
    process.exit(1);
  }

  const client = new MongoClient(uri);
  await client.connect();
  console.log('✅ Kết nối MongoDB thành công');

  try {
    const diseases = client.db().collection('diseases');

    const truoc = await diseases.countDocuments({ embedding: { $exists: true } });
    console.log(`Có ${truoc} bệnh còn field "embedding".`);

    if (truoc === 0) {
      console.log('Không có gì để dọn.');
      return;
    }

    const res = await diseases.updateMany(
      { embedding: { $exists: true } },
      { $unset: { embedding: '' } },
    );
    console.log(`🧹 Đã xóa field "embedding" khỏi ${res.modifiedCount} bệnh.`);

    const con = await diseases.countDocuments({ embedding: { $exists: true } });
    console.log(con === 0 ? '✅ Sạch.' : `⚠️ Còn sót ${con} document.`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('Lỗi:', err);
  process.exit(1);
});
