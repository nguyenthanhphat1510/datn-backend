import 'dotenv/config';
import { MongoClient } from 'mongodb';

/**
 * Script ĐỌC: đo độ dài (L2 norm) của embedding các chunk đang có trong
 * disease_dim_chunks. Cần biết trước khi thêm chunk mới — nếu chunk cũ lưu vector
 * THÔ (norm != 1) mà chunk mới lưu vector đã chuẩn hóa (norm == 1) thì điểm cosine
 * của chunk mới lệch thang so với các chunk kia, gây sai ngầm rất khó thấy.
 */
async function main() {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('disease_dim_chunks');

  const rows = (await col
    .find({}, { projection: { diseaseName: 1, chieu: 1, embedding: 1 } })
    .toArray()) as any[];

  for (const r of rows) {
    const v: number[] = r.embedding ?? [];
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    console.log(
      `${String(r.diseaseName).padEnd(22)} ${String(r.chieu).padEnd(10)} len=${v.length} norm=${norm.toFixed(6)}`,
    );
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
