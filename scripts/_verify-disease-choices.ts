/**
 * ⚠️ MỤC 1 ĐÃ LỖI THỜI — thẻ bệnh không còn gửi mô tả lên để chấm điểm lại nữa.
 * Thẻ giờ gửi thẳng SLUG và service trả đúng bệnh đó (xem CHOICE_PREFIX trong
 * diagnosis-flow.ts), nên vòng "query của thẻ có chốt lại đúng bệnh không" không
 * còn là điều kiện đúng-sai của hệ thống. Giữ script để tham khảo mức độ đặc trưng
 * của keyFeatures; mục 2 thì vẫn còn ý nghĩa.
 *
 * Kiểm chứng cơ chế THẺ CHỌN BỆNH:
 *
 *  1. (lỗi thời) Mỗi thẻ có `query` ghép từ keyFeatures của chính bệnh đó. Gửi
 *     query này lên phải chốt ĐÚNG bệnh của thẻ.
 *  2. Với vài mô tả mơ hồ thường gặp, xem hệ thống có rơi vào nhánh hỏi lại (để
 *     hiện thẻ) thay vì chốt bừa hay không.
 *
 * Chạy (từ backend/):  npx ts-node scripts/_verify-disease-choices.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
// Phải khớp hằng số trong chatbot.service.ts
const VECTOR_MIN_SCORE = 0.82;
const AMBIGUOUS_GAP = 0.015;

type KeyFeatures = { viTri: string; hinhDang: string; mauSac: string };
type Doc = { name: string; slug: string; keyFeatures?: KeyFeatures };

// Mô tả mơ hồ: người dùng tả chung chung, chưa đủ đặc trưng để chốt 1 bệnh.
const MO_HO = [
  'lá lúa bị vàng',
  'lúa có đốm trên lá',
  'cây lúa bị bệnh',
  'lá có vết màu nâu',
];

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('diseases');

  const docs = (await col
    .find({})
    .project({ name: 1, slug: 1, keyFeatures: 1 })
    .toArray()) as unknown as Doc[];

  async function search(text: string) {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.trim(),
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: 768 },
    });
    const v = res.embeddings![0].values!;
    const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    const rows = await col
      .aggregate([
        {
          $vectorSearch: {
            index: 'disease_vector_index',
            path: 'embedding',
            queryVector: v.map((x) => x / n),
            numCandidates: 100,
            limit: 5,
          },
        },
        { $project: { name: 1, score: { $meta: 'vectorSearchScore' } } },
      ])
      .toArray();
    return rows as { name: string; score: number }[];
  }

  console.log('='.repeat(74));
  console.log('1) BAM THE NAO -> RA DUNG BENH DO?');
  console.log('='.repeat(74));

  let pass = 0;
  let coKeyFeatures = 0;
  for (const d of docs) {
    const kf = d.keyFeatures;
    if (!kf?.viTri || !kf?.hinhDang || !kf?.mauSac) {
      console.log(`\n⚠️  ${d.name}: THIEU keyFeatures -> khong hien duoc the`);
      continue;
    }
    coKeyFeatures++;

    const query = `${kf.viTri}, ${kf.hinhDang}, ${kf.mauSac}`;
    const rows = await search(query);
    const top = rows[0];
    const gap = rows[1] ? top.score - rows[1].score : 1;
    const chot = top.score >= VECTOR_MIN_SCORE && gap >= AMBIGUOUS_GAP;
    const dung = top.name === d.name;
    const ok = chot && dung;
    if (ok) pass++;

    console.log(`\n${ok ? 'OK ' : 'LOI'} ${d.name}`);
    console.log(`    query gui di: "${query}"`);
    console.log(
      `    -> ${top.name}  score=${top.score.toFixed(4)} gap=${gap.toFixed(4)} ${chot ? 'CHOT' : 'HOI LAI'}`,
    );
    if (!dung) console.log(`    ⚠️  RA SAI BENH (bam "${d.name}" nhung ra "${top.name}")`);
    if (dung && !chot) console.log(`    ⚠️  Dung benh nhung khong qua nguong -> se bi hoi lai vong nua`);
  }

  console.log(`\n=> ${pass}/${coKeyFeatures} the bam ra dung benh cua no\n`);

  console.log('='.repeat(74));
  console.log('2) MO TA MO HO -> CO ROI VAO NHANH HIEN THE KHONG?');
  console.log('='.repeat(74));

  for (const text of MO_HO) {
    const rows = await search(text);
    const top = rows[0];
    const gap = rows[1] ? top.score - rows[1].score : 1;
    const duoiNguong = top.score < VECTOR_MIN_SCORE;
    const moHo = gap < AMBIGUOUS_GAP;
    const hienThe = duoiNguong || moHo;

    console.log(`\n"${text}"`);
    console.log(
      `  top=${top.name} score=${top.score.toFixed(4)} gap=${gap.toFixed(4)}` +
        `  -> ${hienThe ? 'HIEN THE CHON' : 'CHOT LUON: ' + top.name}`,
    );
    if (hienThe) {
      const ly = duoiNguong ? 'khong benh nao du giong' : 'nhieu benh khop sat nhau';
      console.log(`     (ly do: ${ly}; the se hien: ${rows.slice(0, 3).map((r) => r.name).join(', ')})`);
    }
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
