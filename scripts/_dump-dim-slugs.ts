import 'dotenv/config';
import { MongoClient } from 'mongodb';

/**
 * Script ĐỌC (không sửa gì): in ra slug + tên bệnh + các chiều đang có chunk.
 *
 * Dùng khi cần gán `slug` cho từng lựa chọn trong DIM_OPTIONS (diagnosis-flow.ts):
 * slug gõ sai thì lọc lựa chọn im lặng bỏ sót nút, không có lỗi nào báo lên.
 */
async function main() {
  const uri =
    process.env.MONGODB_URI ??
    process.env.DATABASE_URL ??
    process.env.MONGO_URI ??
    '';
  if (!uri) throw new Error('Thiếu biến môi trường MongoDB trong .env');

  const client = new MongoClient(uri);
  await client.connect();

  const chunks = (await client
    .db()
    .collection('disease_dim_chunks')
    .find({}, { projection: { diseaseSlug: 1, diseaseName: 1, chieu: 1 } })
    .toArray()) as any[];

  const bySlug = new Map<string, { name: string; dims: string[] }>();
  for (const c of chunks) {
    if (!bySlug.has(c.diseaseSlug)) {
      bySlug.set(c.diseaseSlug, { name: c.diseaseName, dims: [] });
    }
    bySlug.get(c.diseaseSlug)!.dims.push(c.chieu);
  }

  console.log(`\n${bySlug.size} bệnh có chunk (${chunks.length} chunk):\n`);
  for (const [slug, v] of bySlug) {
    console.log(`  ${slug.padEnd(22)} ${v.name.padEnd(20)} ${v.dims.sort().join(', ')}`);
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
