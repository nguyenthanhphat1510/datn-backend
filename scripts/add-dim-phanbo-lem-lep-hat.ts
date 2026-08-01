import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Bổ sung chunk chiều `phanBo` cho bệnh Lem lép hạt — chiều DUY NHẤT còn thiếu
 * trong disease_dim_chunks (24/25 chunk, xem scripts/_inspect-dim-chunks.ts).
 *
 * Vì sao phải bù: chấm điểm so mô tả người dùng với chunk THEO TỪNG CHIỀU. Bệnh
 * không có chunk ở một chiều thì luôn mất điểm chiều đó, kể cả khi người dùng tả
 * đúng nó — lem lép hạt bị phạt oan mỗi khi người dùng nói tới cách phân bố.
 *
 * Chạy: npx ts-node scripts/add-dim-phanbo-lem-lep-hat.ts
 * Chạy lại nhiều lần an toàn: upsert theo (diseaseSlug, chieu).
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

const DISEASE_SLUG = 'lem-lep-hat';
const DISEASE_NAME = 'Lem lép hạt';

/**
 * Nội dung chunk. Viết theo đúng lối 4 chunk phanBo đang có: tả CÁCH VẾT NẰM
 * TRÊN CÂY, không nhắc lại màu/hình dạng (đã có chiều riêng).
 */
const CONTENT =
  'Vết nằm rải trên vỏ hạt, lúc đầu lấm tấm vài chỗ rồi loang rộng dần ' +
  'phủ kín cả hạt; trên cùng một bông hạt bệnh xen lẫn hạt còn lành.';

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('Thiếu MONGODB_URI trong .env');

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Thiếu GEMINI_API_KEY trong .env');

  const ai = new GoogleGenAI({ apiKey });
  const client = new MongoClient(uri);
  await client.connect();
  const col = client.db().collection('disease_dim_chunks');

  // Chặn ghi nhầm khi slug đổi (đã từng rename kho-van → lem-lep-hat).
  const daCo = await col.countDocuments({ diseaseSlug: DISEASE_SLUG });
  if (daCo === 0) {
    throw new Error(
      `Không có chunk nào của slug "${DISEASE_SLUG}" — kiểm tra lại slug trước khi ghi.`,
    );
  }

  const res = await ai.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: CONTENT,
    // RETRIEVAL_DOCUMENT: chunk là phía TÀI LIỆU. Dùng nhầm RETRIEVAL_QUERY sẽ
    // lệch không gian vector so với 24 chunk kia.
    config: { taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: EMBEDDING_DIM },
  });

  const values = res.embeddings?.[0]?.values;
  if (!values?.length) throw new Error('Embedding trả về rỗng');
  if (values.length !== EMBEDDING_DIM) {
    throw new Error(`Embedding ${values.length} chiều, cần ${EMBEDDING_DIM}`);
  }

  // 24 chunk đang có đều lưu vector ĐÃ CHUẨN HÓA (norm = 1, đã đo bằng
  // scripts/_check-chunk-norm.ts). Không chuẩn hóa thì điểm cosine của riêng
  // chunk này lệch thang so với các chunk kia.
  const norm = Math.sqrt(values.reduce((s, x) => s + x * x, 0));
  const embedding = values.map((x) => x / norm);

  const now = new Date();
  const kq = await col.updateOne(
    { diseaseSlug: DISEASE_SLUG, chieu: 'phanBo' },
    {
      $set: {
        diseaseName: DISEASE_NAME,
        content: CONTENT,
        embedding,
        isActive: true,
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );

  console.log(
    kq.upsertedCount ? '✅ Đã THÊM chunk phanBo' : '✅ Đã CẬP NHẬT chunk phanBo',
  );
  console.log(`   ${DISEASE_NAME} / phanBo`);
  console.log(`   content: ${CONTENT}`);
  console.log(`   embedding: ${embedding.length} chiều, norm=1`);
  console.log(`\n   Tổng chunk hiện có: ${await col.countDocuments()}`);

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
