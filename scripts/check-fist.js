require('dotenv').config();
const { MongoClient, ObjectId } = require('mongodb');
(async () => {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const products = client.db().collection('products');
  for (const id of ['6a463a31548ea8a3fc162ac8', '6a0eb6751076803d03986287']) {
    let doc = null;
    try { doc = await products.findOne({ _id: new ObjectId(id) }); } catch (e) {}
    console.log(`${id} -> ${doc ? `CÓ: "${doc.name}" (active=${doc.isActive})` : 'KHÔNG TỒN TẠI'}`);
  }
  // Tìm tất cả sản phẩm tên FIST
  const fists = await products.find({ name: /FIST/i }).toArray();
  console.log('\nSản phẩm FIST:');
  fists.forEach((f) => console.log(`  ${f._id}  "${f.name}"  active=${f.isActive}`));
  await client.close();
})();
