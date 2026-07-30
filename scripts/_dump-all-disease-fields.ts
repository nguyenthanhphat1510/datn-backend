/**
 * Dump TOÀN BỘ field của 5 bệnh (trừ embedding) để xem còn chiều nào khai thác được
 * cho việc phân biệt bệnh — hiện chỉ dùng 4 chiều keyFeatures.
 *
 * Chạy: npx ts-node scripts/_dump-all-disease-fields.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';

async function main() {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const docs = await client
    .db()
    .collection('diseases')
    .find({})
    .project({ embedding: 0 })
    .toArray();

  // Liệt kê tên field có mặt ở ít nhất 1 bệnh + số bệnh có field đó (không rỗng).
  const dem = new Map<string, number>();
  for (const d of docs) {
    for (const [k, v] of Object.entries(d)) {
      const rong =
        v === null ||
        v === undefined ||
        v === '' ||
        (Array.isArray(v) && v.length === 0) ||
        (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
      if (!rong) dem.set(k, (dem.get(k) ?? 0) + 1);
    }
  }
  console.log(`\n═══ CÁC FIELD CÓ DỮ LIỆU (${docs.length} bệnh) ═══`);
  for (const [k, n] of [...dem.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(2)}/${docs.length}  ${k}`);
  }

  console.log('\n\n═══ CHI TIẾT TỪNG BỆNH ═══');
  for (const d of docs) {
    console.log(`\n┌─ ${d.name}  (slug: ${d.slug})`);
    for (const [k, v] of Object.entries(d)) {
      if (k === '_id' || k === 'name' || k === 'slug') continue;
      let s: string;
      if (Array.isArray(v)) {
        s = v.length === 0 ? '[]' : JSON.stringify(v, null, 1).replace(/\n\s*/g, ' ');
      } else if (v && typeof v === 'object') {
        s = JSON.stringify(v, null, 1).replace(/\n\s*/g, ' ');
      } else {
        s = String(v);
      }
      const cat = s.length > 400 ? s.slice(0, 400) + ' …' : s;
      console.log(`│  ${k}: ${cat}`);
    }
  }

  await client.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
