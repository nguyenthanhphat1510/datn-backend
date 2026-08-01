import 'dotenv/config';
import { MongoClient } from 'mongodb';

async function main() {
  const uri = process.env.MONGODB_URI ?? process.env.DATABASE_URL ?? process.env.MONGO_URI ?? '';
  const client = new MongoClient(uri);
  await client.connect();
  const ds = (await client.db().collection('diseases')
    .find({ isActive: { $ne: false } }).toArray()) as any[];

  for (const d of ds) {
    console.log(`\n── ${d.name}  (${d.slug})`);
    console.log(`   keyFeatures = ${JSON.stringify(d.keyFeatures, null, 2)}`);
  }
  await client.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
