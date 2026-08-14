import 'dotenv/config';
import { MongoClient } from 'mongodb';

/** Script ĐỌC: dump nguyên văn chunk của một bệnh để lưu lại trước khi sửa. */
async function main() {
  const slug = process.argv[2] ?? 'dao-on-la';
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const rows = (await client
    .db()
    .collection('disease_dim_chunks')
    .find({ diseaseSlug: slug })
    .toArray()) as any[];

  console.log(`\n=== ${slug}: ${rows.length} chunk ===\n`);
  for (const r of rows.sort((a, b) => a.chieu.localeCompare(b.chieu))) {
    console.log(`[${r.chieu}]`);
    console.log(r.content);
    console.log();
  }
  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
