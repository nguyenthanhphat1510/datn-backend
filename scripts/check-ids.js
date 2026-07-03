require('dotenv').config();
const { MongoClient, ObjectId } = require('mongodb');
(async () => {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db();
  const products = db.collection('products');

  const ids = ['6a4639d0548ea8a3fc162ac7', '6a0eb6751076803d03986287'];
  for (const id of ids) {
    let doc = null, err = null;
    try { doc = await products.findOne({ _id: new ObjectId(id) }); }
    catch (e) { err = e.message; }
    console.log(`${id} -> ${err ? 'ID KHÔNG HỢP LỆ: ' + err : doc ? `CÓ: "${doc.name}"` : 'KHÔNG TỒN TẠI'}`);
  }

  // Truy nguồn 6a0eb...: nó nằm ở đâu? review / cart / order / disease?
  const orphan = '6a0eb6751076803d03986287';
  console.log(`\n=== Truy nguồn ${orphan} ===`);
  for (const coll of ['reviews', 'carts', 'orders', 'diseases']) {
    const c = db.collection(coll);
    try {
      const hit = await c.findOne({
        $or: [
          { productId: orphan },
          { 'items.productId': orphan },
          { recommendedProductIds: orphan },
        ],
      });
      console.log(`  ${coll}: ${hit ? 'CÓ tham chiếu (id=' + hit._id + ')' : 'không'}`);
    } catch (e) { console.log(`  ${coll}: lỗi ${e.message}`); }
  }
  await client.close();
})();
