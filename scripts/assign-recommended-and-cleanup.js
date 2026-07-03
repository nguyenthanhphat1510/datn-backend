/**
 * Gán sản phẩm thuốc trừ bệnh vào recommendedProductIds của từng bệnh,
 * và xóa bệnh "Vàng lùn - lùn xoắn lá".
 *
 * Chạy: node scripts/assign-recommended-and-cleanup.js
 * Thêm --dry để chỉ xem, không ghi.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const DRY = process.argv.includes('--dry');

// Bệnh (theo name) -> danh sách sản phẩm (theo name) nên gán.
const MAP = {
  'Đạo ôn lá': [
    'THUỐC TRỪ BỆNH ĐẠO ÔN ANGATE 75WP',
    'TT KEEP 300SC',
    'TT GOLDLEAF 20SC',
    'UNITIL 32 WP',
    'KATAMIN 3SL',
    'THUỐC TRỪ BỆNH PARAMAX 400SC',
  ],
  'Đạo ôn cổ bông': [
    'THUỐC TRỪ BỆNH ĐẠO ÔN ANGATE 75WP',
    'THUỐC TRỪ BỆNH PARAMAX 400SC',
    'TT KEEP 300SC',
    'TT GOLDLEAF 20SC',
  ],
  'Bạc lá (cháy bìa lá)': [
    'UNITIL 32 WP',
    'TT BIOMYCIN 40.5WP',
    'KATAMIN 3SL',
  ],
  'Lem lép hạt': [
    'TT OVER 325SC',
    'THUỐC TRỪ BỆNH PARAMAX 400SC',
    'TT BIOMYCIN 40.5WP',
  ],
  'Đốm nâu': [
    'THUỐC TRỪ BỆNH PARAMAX 400SC',
    'TT OVER 325SC',
  ],
};

const DELETE_DISEASE = 'Vàng lùn - lùn xoắn lá';

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('Thiếu MONGODB_URI');
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db();
  const products = db.collection('products');
  const diseases = db.collection('diseases');

  // name -> _id (string) cho sản phẩm
  const prodByName = new Map();
  for (const p of await products.find({}, { projection: { name: 1 } }).toArray()) {
    prodByName.set(p.name, p._id.toString());
  }

  // 1) Gán
  for (const [diseaseName, prodNames] of Object.entries(MAP)) {
    const ids = [];
    const missing = [];
    for (const n of prodNames) {
      const id = prodByName.get(n);
      if (id) ids.push(id);
      else missing.push(n);
    }
    if (missing.length) {
      console.log(`  ⚠ "${diseaseName}": không tìm thấy SP: ${missing.join(' | ')}`);
    }
    console.log(`- "${diseaseName}" <= ${ids.length} thuốc`);
    if (!DRY) {
      const res = await diseases.updateOne(
        { name: diseaseName },
        { $set: { recommendedProductIds: ids } },
      );
      if (res.matchedCount === 0) console.log(`  ⚠ Không thấy bệnh "${diseaseName}"`);
    }
  }

  // 2) Xóa bệnh
  console.log(`\nXóa bệnh: "${DELETE_DISEASE}"`);
  if (!DRY) {
    const res = await diseases.deleteOne({ name: DELETE_DISEASE });
    console.log(`  => Đã xóa ${res.deletedCount} bệnh`);
  }

  console.log(`\n${DRY ? '[DRY-RUN] ' : ''}Hoàn tất.`);
  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
