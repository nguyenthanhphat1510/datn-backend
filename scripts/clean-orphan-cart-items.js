/**
 * Dọn item mồ côi (trỏ tới sản phẩm đã xóa) khỏi mọi giỏ hàng.
 * Chạy: node scripts/clean-orphan-cart-items.js   (thêm --dry để xem trước)
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');
const DRY = process.argv.includes('--dry');

(async () => {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db();
  const products = db.collection('products');
  const carts = db.collection('carts');

  const validIds = new Set(
    (await products.find({}, { projection: { _id: 1 } }).toArray()).map((p) =>
      p._id.toString(),
    ),
  );

  const all = await carts.find({ 'items.0': { $exists: true } }).toArray();
  let changed = 0, removed = 0;
  for (const c of all) {
    const kept = (c.items || []).filter((it) => validIds.has(String(it.productId)));
    const gone = (c.items || []).length - kept.length;
    if (gone > 0) {
      changed++; removed += gone;
      console.log(`- cart ${c._id} (user ${c.userId}): bỏ ${gone} item mồ côi`);
      if (!DRY) await carts.updateOne({ _id: c._id }, { $set: { items: kept } });
    }
  }
  console.log(`\n${DRY ? '[DRY] ' : ''}Xong: ${removed} item mồ côi trên ${changed} giỏ.`);
  await client.close();
})();
