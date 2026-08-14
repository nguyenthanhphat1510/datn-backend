import 'dotenv/config';
import { MongoClient } from 'mongodb';

/**
 * Tạo Atlas Vector Search Index cho collection `disease_dim_chunks`.
 *
 * PHẢI chạy một lần trước khi `DimScoringService` chấm điểm được — không có index
 * thì `$vectorSearch` ném lỗi và mọi lượt chẩn bệnh trả về rỗng.
 *
 * Index có `filter` trên `chieu` và `isActive`: chấm điểm luôn hỏi trong PHẠM VI
 * một chiều (so chiều với đúng chiều), nên phải lọc được `chieu` ngay trong
 * $vectorSearch. Lọc sau bằng $match thì top-k đã bị các chiều khác chiếm mất chỗ.
 *
 * Chạy:  npx ts-node scripts/create-dim-chunk-index.ts
 */
const INDEX_NAME = 'dim_chunk_vector_index';
const EMBEDDING_DIM = 768;

async function main() {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('disease_dim_chunks');

  const existing = (await col.listSearchIndexes().toArray()) as any[];
  if (existing.some((i) => i.name === INDEX_NAME)) {
    console.log(`Index "${INDEX_NAME}" đã có sẵn → không tạo lại.`);
    for (const i of existing) {
      console.log(`  name=${i.name} status=${i.status}`);
    }
    await client.close();
    return;
  }

  await col.createSearchIndex({
    name: INDEX_NAME,
    type: 'vectorSearch',
    definition: {
      fields: [
        {
          type: 'vector',
          path: 'embedding',
          numDimensions: EMBEDDING_DIM,
          // cosine chứ không phải dotProduct: chunk đã normalize nên hai cái cho
          // kết quả như nhau, nhưng cosine không vỡ nếu sau này có chunk quên
          // normalize.
          similarity: 'cosine',
        },
        { type: 'filter', path: 'chieu' },
        { type: 'filter', path: 'isActive' },
      ],
    },
  } as any);

  console.log(`Đã gửi yêu cầu tạo index "${INDEX_NAME}".`);
  console.log('Atlas build index mất ~1-2 phút. Kiểm tra lại bằng:');
  console.log('  npx ts-node scripts/_inspect-dim-chunks.ts');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
