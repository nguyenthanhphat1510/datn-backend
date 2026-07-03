/**
 * Dọn recommendedProductIds mồ côi: gỡ khỏi các bệnh những product ID
 * không còn tồn tại trong collection products.
 *
 * Chạy: node scripts/cleanup-orphan-recommended-products.js
 * Thêm --dry để chỉ xem, không ghi.
 */
require('dotenv').config();
const { MongoClient, ObjectId } = require('mongodb');

const DRY = process.argv.includes('--dry');

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('Thiếu MONGODB_URI trong .env');

  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db(); // DB đã nằm trong URI (/DATN)

  const products = db.collection('products');
  const diseases = db.collection('diseases');

  // Tập ID sản phẩm còn tồn tại (dạng string để so khớp với recommendedProductIds)
  const existingIds = new Set(
    (await products.find({}, { projection: { _id: 1 } }).toArray()).map((p) =>
      p._id.toString(),
    ),
  );
  console.log(`Sản phẩm hiện có: ${existingIds.size}`);

  const all = await diseases
    .find({ recommendedProductIds: { $exists: true, $ne: [] } })
    .toArray();

  let totalRemoved = 0;
  let changedDiseases = 0;

  for (const d of all) {
    const ids = d.recommendedProductIds || [];
    const kept = ids.filter((id) => existingIds.has(String(id)));
    const removed = ids.length - kept.length;
    if (removed > 0) {
      changedDiseases++;
      totalRemoved += removed;
      console.log(
        `- "${d.name}": gỡ ${removed} ID mồ côi (còn lại ${kept.length}/${ids.length})`,
      );
      if (!DRY) {
        await diseases.updateOne(
          { _id: d._id },
          { $set: { recommendedProductIds: kept } },
        );
      }
    }
  }

  console.log(
    `\n${DRY ? '[DRY-RUN] ' : ''}Xong: ${totalRemoved} ID mồ côi trên ${changedDiseases} bệnh.`,
  );
  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
