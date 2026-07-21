/**
 * Chỉnh tay 2 mục keyFeatures mà Gemini sinh chưa đạt (chạy sau
 * extract-disease-key-features.ts --write):
 *   - Đạo ôn lá: "trên lá" -> "trên phiến lá" cho rõ, phân biệt với bệnh ở mép lá.
 *   - Lem lép hạt: bỏ chữ "hoặc" (prompt đã cấm liệt kê nhiều khả năng).
 *
 * Chạy (từ backend/):  npx ts-node scripts/_fix-key-features.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';

const FIX: Record<string, Partial<{ viTri: string; hinhDang: string; mauSac: string }>> = {
  'Đạo ôn lá': { viTri: 'trên phiến lá' },
  'Lem lép hạt': { hinhDang: 'mảng nâu bao phủ cả vỏ hạt' },
};

async function main() {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('diseases');

  for (const [name, patch] of Object.entries(FIX)) {
    const set: Record<string, string> = {};
    for (const [k, v] of Object.entries(patch)) set[`keyFeatures.${k}`] = v!;
    const res = await col.updateOne({ name }, { $set: { ...set, updatedAt: new Date() } });
    console.log(`${name}: ${res.modifiedCount ? 'đã sửa' : 'không đổi'} — ${JSON.stringify(patch)}`);
  }

  console.log('\n=== keyFeatures sau khi sửa ===');
  const docs = await col.find({}).project({ name: 1, keyFeatures: 1 }).toArray();
  for (const d of docs) {
    console.log(`\n### ${d.name}`);
    console.log(`  Vị trí   : ${d.keyFeatures?.viTri}`);
    console.log(`  Hình dạng: ${d.keyFeatures?.hinhDang}`);
    console.log(`  Màu sắc  : ${d.keyFeatures?.mauSac}`);
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
