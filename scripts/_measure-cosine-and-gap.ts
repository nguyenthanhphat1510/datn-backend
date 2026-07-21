import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const DISEASE_VECTOR_INDEX = 'disease_vector_index';

// Lạc đề đã bị chặn ở tầng phân loại intent TRƯỚC khi vào nhánh triệu chứng, nên
// KHÔNG đo nữa. Chỉ đo các câu ĐÃ CHẮC là mô tả triệu chứng: nghèo / mơ hồ / đặc
// trưng — để thấy trong nhánh này cosine tách được gì và gap tách được gì.
const CASES: { q: string; kind: string }[] = [
  // nghèo
  { q: 'lúa bị vàng', kind: 'nghèo' },
  { q: 'lá lúa bị bệnh', kind: 'nghèo' },
  { q: 'cây bị héo', kind: 'nghèo' },
  // mơ hồ — đủ chữ nhưng dính nhiều bệnh
  { q: 'lá lúa bị đốm nâu', kind: 'mơ hồ' },
  { q: 'lá lúa bị vàng', kind: 'mơ hồ' },
  { q: 'lá bị cháy', kind: 'mơ hồ' },
  { q: 'thân lúa bị thối', kind: 'mơ hồ' },
  { q: 'lá có đốm hình mắt én', kind: 'mơ hồ' },
  // đặc trưng — mô tả rõ 1 bệnh CÓ trong DB
  { q: 'lá có vết hình thoi màu nâu', kind: 'đặc trưng' },
  { q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám', kind: 'đặc trưng' },
  { q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép', kind: 'đặc trưng' },
  { q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng', kind: 'đặc trưng' },
  { q: 'vỏ hạt có mảng nâu đen, hạt lép biến màu', kind: 'đặc trưng' },
  // NGOÀI DB — bệnh/rối loạn lúa CÓ THẬT nhưng KHÔNG nằm trong 5 bệnh của DB.
  // Kỳ vọng: nên bị chặn (hỏi lại / không chẩn đoán) vì DB không có bệnh đúng.
  { q: 'rầy nâu chích hút làm lúa cháy rầy khô vàng cả đám', kind: 'NGOÀI DB' },
  { q: 'cây lúa lùn hẳn, lá xoăn xoắn vặn, đẻ nhánh nhiều mà không trổ', kind: 'NGOÀI DB' },
  { q: 'rễ lúa bị tuyến trùng nổi u sần, cây còi cọc vàng', kind: 'NGOÀI DB' },
  { q: 'lúa bị ngộ độc phèn, rễ đen thối, lá vàng đỏ gạch', kind: 'NGOÀI DB' },
  { q: 'sâu cuốn lá cuốn lá lúa lại thành ống ăn phần xanh', kind: 'NGOÀI DB' },
  { q: 'ốc bươu vàng cắn ngang thân lúa non', kind: 'NGOÀI DB' },
];

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const diseases = client.db().collection('diseases');

  async function search(q: string) {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: q,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const queryVector = normVec(res.embeddings?.[0]?.values ?? []);
    const rows = (await diseases
      .aggregate([
        { $vectorSearch: { index: DISEASE_VECTOR_INDEX, path: 'embedding', queryVector, numCandidates: 100, limit: 3 } },
        { $project: { name: 1, isActive: 1, score: { $meta: 'vectorSearchScore' } } },
      ])
      .toArray()) as Array<{ name: string; isActive?: boolean; score: number }>;
    return rows.filter((r) => r.isActive !== false);
  }

  const H = 'nhóm      | top1  | top2  | gap   | top1-bệnh / top2-bệnh                 | câu';
  console.log(H);
  console.log('-'.repeat(H.length + 15));
  for (const c of CASES) {
    const rows = await search(c.q);
    const t1 = rows[0];
    const t2 = rows[1];
    const gap = t1 && t2 ? t1.score - t2.score : NaN;
    const names = `${t1?.name ?? '-'} / ${t2?.name ?? '-'}`.padEnd(38);
    console.log(
      `${c.kind.padEnd(9)} | ${t1?.score.toFixed(3)} | ${t2?.score.toFixed(3)} | ${Number.isNaN(gap) ? '  -  ' : gap.toFixed(3)} | ${names}| ${c.q}`,
    );
  }
  await client.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
