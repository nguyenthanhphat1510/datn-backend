import 'dotenv/config';
import { MongoClient } from 'mongodb';

/**
 * Script ĐỌC (không sửa gì): kiểm tra collection disease_dim_chunks đã có sẵn
 * trong Atlas — bao nhiêu bệnh, những chiều nào, chunk nào thiếu embedding, và
 * có search index vector chưa. Cần biết trước khi viết flow chấm điểm theo chiều.
 */
async function main() {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('disease_dim_chunks');

  const total = await col.countDocuments();
  console.log(`Tổng chunk: ${total}\n`);

  const rows = (await col
    .find({}, { projection: { diseaseSlug: 1, diseaseName: 1, chieu: 1, content: 1, isActive: 1, embedding: 1 } })
    .toArray()) as any[];

  // Ma trận bệnh × chiều
  const byDisease = new Map<string, Map<string, any>>();
  const dims = new Set<string>();
  for (const r of rows) {
    dims.add(r.chieu);
    if (!byDisease.has(r.diseaseName)) byDisease.set(r.diseaseName, new Map());
    byDisease.get(r.diseaseName)!.set(r.chieu, r);
  }

  const dimList = [...dims].sort();
  console.log(`Các chiều (${dimList.length}): ${dimList.join(', ')}\n`);
  console.log(`Số bệnh: ${byDisease.size}\n`);

  console.log('=== MA TRẬN bệnh × chiều (E=có embedding đúng 768, x=thiếu, .=không có chunk) ===');
  const header = dimList.map((d) => d.padEnd(10)).join('');
  console.log('bệnh'.padEnd(20) + header);
  for (const [name, m] of byDisease) {
    const cells = dimList.map((d) => {
      const r = m.get(d);
      if (!r) return '.'.padEnd(10);
      const len = Array.isArray(r.embedding) ? r.embedding.length : 0;
      return (len === 768 ? 'E' : `x(${len})`).padEnd(10);
    });
    console.log(name.padEnd(20) + cells.join(''));
  }

  console.log('\n=== NỘI DUNG chunk theo chiều (để xem có phân biệt được bệnh không) ===');
  for (const d of dimList) {
    console.log(`\n--- chiều: ${d} ---`);
    for (const [name, m] of byDisease) {
      const r = m.get(d);
      if (r) console.log(`  ${name}: ${String(r.content).slice(0, 130)}`);
    }
  }

  // Search index của collection này
  console.log('\n=== SEARCH INDEX trên disease_dim_chunks ===');
  try {
    const idx = (await col.listSearchIndexes().toArray()) as any[];
    if (!idx.length) console.log('  (CHƯA có search index nào → phải tạo trước khi $vectorSearch chạy được)');
    for (const i of idx) {
      console.log(`  name=${i.name} status=${i.status} type=${i.type ?? '?'}`);
      console.log('  definition=' + JSON.stringify(i.latestDefinition));
    }
  } catch (err) {
    console.log('  Không đọc được listSearchIndexes: ' + (err as Error).message);
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
