import 'dotenv/config';
import { MongoClient } from 'mongodb';

async function main() {
  const uri = process.env.MONGODB_URI ?? process.env.DATABASE_URL ?? process.env.MONGO_URI ?? '';
  const client = new MongoClient(uri);
  await client.connect();
  const chunks = (await client.db().collection('disease_dim_chunks')
    .find({ isActive: { $ne: false } }).toArray()) as any[];

  const chieu = process.argv[2] ?? 'phanBo';
  console.log(`\n=== chunk chiều "${chieu}" ===\n`);
  for (const c of chunks.filter((x) => x.chieu === chieu)) {
    console.log(`── ${c.diseaseName} (${c.diseaseSlug})`);
    console.log(`   ${c.content}\n`);
  }
  await client.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
