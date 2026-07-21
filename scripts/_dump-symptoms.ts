import 'dotenv/config';
import { MongoClient } from 'mongodb';
async function main() {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const docs = await client.db().collection('diseases')
    .find({}).project({ name: 1, symptoms: 1 }).toArray();
  for (const d of docs) {
    console.log(`\n### ${d.name}`);
    for (const s of (d.symptoms ?? [])) console.log(`  - ${s}`);
  }
  await client.close();
}
main();
