/**
 * ĐO THỬ (không sửa gì trong DB): so kiến trúc "1 bệnh = 1 vector" đang chạy với
 * "1 triệu chứng = 1 vector" (multi-vector / chunk theo symptom).
 *
 * Vì sao script này tự tính cosine thay vì gọi $vectorSearch:
 *   Chunk chưa tồn tại trong DB (chưa có collection, chưa có index). Muốn đo trước
 *   khi quyết định có đổi kiến trúc hay không thì phải embed chunk trong bộ nhớ rồi
 *   tự tính. Chỉ 5 bệnh × ~4-6 symptom nên chi phí không đáng kể, và kết quả TƯƠNG
 *   ĐƯƠNG $vectorSearch cosine (cả hai đều là dot product trên vector đã chuẩn hóa).
 *
 * CÂU HỎI script này trả lời — chỉ một:
 *   Cách chunk có làm GAP top1-top2 của mô tả ĐẶC TRƯNG tách xa khỏi mô tả MƠ HỒ
 *   /NGOÀI DB rõ hơn cách hiện tại không?
 * Nếu KHÔNG → đừng đổi kiến trúc, ngưỡng mới cũng sẽ chẳng tách được gì hơn.
 *
 * Chạy: npx ts-node scripts/_measure-chunk-vs-single.ts
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

// Ngưỡng ĐANG CHẠY trong chatbot.service.ts — in ra để so trực quan, script này
// KHÔNG dùng chúng để quyết định gì (chunk có phân phối điểm khác, ngưỡng cũ vô nghĩa).
const HIEN_TAI = { minScore: 0.82, gap: 0.015 };

// Chunk phải dài hơn mức này mới được tính. Chuỗi cực ngắn cho cosine rất nhiễu
// (điểm nền cao, không phân biệt được gì) nên loại ngay từ khâu sinh chunk.
const CHUNK_MIN_CHARS = 15;

// Ngưỡng tạm để ĐẾM số chunk khớp (tín hiệu `hits`). Chưa hiệu chỉnh — mục đích chỉ
// để xem hits có phân biệt được đặc trưng vs mơ hồ hay không. Nếu có thì bước sau
// mới đi tìm giá trị tối ưu.
const CHUNK_HIT = 0.85;

// Bộ câu test lấy nguyên từ _measure-cosine-and-gap.ts để so sánh được với số đo cũ.
// Giữ nguyên cả nhóm NGOÀI DB: đó là phép thử quan trọng nhất — chunk ngắn có thể
// đẩy điểm nền lên khiến bệnh ngoài DB lọt qua dễ hơn, phải thấy được điều đó.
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
  { q: 'rầy nâu chích hút làm lúa cháy rầy khô vàng cả đám', kind: 'NGOÀI DB' },
  { q: 'cây lúa lùn hẳn, lá xoăn xoắn vặn, đẻ nhánh nhiều mà không trổ', kind: 'NGOÀI DB' },
  { q: 'rễ lúa bị tuyến trùng nổi u sần, cây còi cọc vàng', kind: 'NGOÀI DB' },
  { q: 'lúa bị ngộ độc phèn, rễ đen thối, lá vàng đỏ gạch', kind: 'NGOÀI DB' },
  { q: 'sâu cuốn lá cuốn lá lúa lại thành ống ăn phần xanh', kind: 'NGOÀI DB' },
  { q: 'ốc bươu vàng cắn ngang thân lúa non', kind: 'NGOÀI DB' },
];

// Mô tả GỘP NHIỀU LƯỢT — mô phỏng noiMoTaTrieuChung() nối các lượt bằng dấu phẩy.
// Đo riêng vì đây là chỗ NGHI NGỜ của kiến trúc chunk: câu gộp DÀI đối chiếu với
// chunk NGẮN thì cosine có thể TỤT thay vì tăng. Mỗi ca so hai cách gộp:
//   (a) embed cả câu gộp một lần  → 1 vector query
//   (b) embed TỪNG lượt riêng rồi lấy max/union → N vector query
// Nếu (b) hơn (a) rõ thì khâu gộp mô tả cũng phải đổi theo, không chỉ khâu index.
const CASES_NHIEU_LUOT: { luot: string[]; kind: string }[] = [
  {
    luot: ['lá lúa bị đốm nâu', 'vết hình thoi, giữa xám trắng'],
    kind: 'gộp→đặc trưng',
  },
  {
    luot: ['lá lúa bị bệnh', 'màu nâu', 'ở mép lá, khô từ chóp vào'],
    kind: 'gộp→đặc trưng',
  },
  {
    luot: ['bẹ lá có vết', 'mảng loang lổ như da hổ, viền nâu'],
    kind: 'gộp→đặc trưng',
  },
  {
    luot: ['lúa bị vàng', 'lá vàng dần'],
    kind: 'gộp→vẫn nghèo',
  },
];

interface Chunk {
  diseaseName: string;
  text: string;
  vec: number[];
}

interface DiseaseDoc {
  name: string;
  symptoms?: string[];
  embedding?: number[];
  isActive?: boolean;
}

function normVec(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

// Cả hai vector đã chuẩn hóa → dot product CHÍNH LÀ cosine. Đây cũng là phép
// $vectorSearch dùng khi similarity: 'cosine', nên số đo so sánh được với log thật.
function cosine(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Điểm của một bệnh theo cách CHUNK: max qua các chunk + đếm chunk vượt CHUNK_HIT. */
function scoreTheoChunk(
  chunks: Chunk[],
  queryVecs: number[][],
): Map<string, { max: number; hits: number; chunkKhop: string }> {
  const out = new Map<
    string,
    { max: number; hits: number; chunkKhop: string }
  >();
  for (const c of chunks) {
    // Nhiều vector query (mô tả nhiều lượt) → chunk lấy điểm CAO NHẤT trong các lượt.
    // Nghĩa là: chunk này khớp được với ÍT NHẤT một lượt mô tả của người dùng.
    const s = Math.max(...queryVecs.map((qv) => cosine(qv, c.vec)));
    const cur = out.get(c.diseaseName) ?? { max: -1, hits: 0, chunkKhop: '' };
    if (s > cur.max) {
      cur.max = s;
      // Giữ chunk khớp nhất để đọc log biết vì sao bệnh này thắng.
      cur.chunkKhop = c.text.slice(0, 42);
    }
    if (s >= CHUNK_HIT) cur.hits++;
    out.set(c.diseaseName, cur);
  }
  return out;
}

/** Sắp bệnh theo điểm giảm dần → trả top1/top2/gap. */
function xepHang<T extends { max: number }>(
  m: Map<string, T>,
): { name: string; v: T }[] {
  return [...m.entries()]
    .map(([name, v]) => ({ name, v }))
    .sort((a, b) => b.v.max - a.v.max);
}

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  const uri = process.env.MONGODB_URI;
  if (!apiKey || !uri) {
    console.error('Thiếu GEMINI_API_KEY hoặc MONGODB_URI trong .env');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey });
  const client = new MongoClient(uri);
  await client.connect();

  const docs = (await client
    .db()
    .collection('diseases')
    .find({})
    .project({ name: 1, symptoms: 1, embedding: 1, isActive: 1 })
    .toArray()) as unknown as DiseaseDoc[];
  const active = docs.filter((d) => d.isActive !== false);

  // ---- Chuẩn bị CÁCH A (hiện tại): dùng luôn embedding 1-vector đã có trong DB.
  // Không embed lại để số đo khớp đúng với hệ đang chạy.
  const oneVector = active
    .filter((d) => (d.embedding?.length ?? 0) === EMBEDDING_DIM)
    .map((d) => ({ name: d.name, vec: normVec(d.embedding!) }));

  if (oneVector.length !== active.length) {
    console.warn(
      `⚠ ${active.length - oneVector.length}/${active.length} bệnh thiếu embedding ${EMBEDDING_DIM} chiều ` +
        '— cách A sẽ đo thiếu bệnh. Chạy reembed trước nếu muốn so công bằng.\n',
    );
  }

  // ---- Chuẩn bị CÁCH B (chunk): embed từng phần tử symptoms.
  const embedDoc = async (text: string) => {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: {
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: EMBEDDING_DIM,
      },
    });
    return normVec(res.embeddings?.[0]?.values ?? []);
  };
  const embedQuery = async (text: string) => {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: {
        taskType: 'RETRIEVAL_QUERY',
        outputDimensionality: EMBEDDING_DIM,
      },
    });
    return normVec(res.embeddings?.[0]?.values ?? []);
  };

  const chunks: Chunk[] = [];
  for (const d of active) {
    for (const s of d.symptoms ?? []) {
      const text = s.trim();
      if (text.length < CHUNK_MIN_CHARS) continue;
      chunks.push({ diseaseName: d.name, text, vec: await embedDoc(text) });
    }
  }

  console.log(
    `\nDữ liệu: ${active.length} bệnh active | cách A: ${oneVector.length} vector | ` +
      `cách B: ${chunks.length} chunk (bỏ chunk < ${CHUNK_MIN_CHARS} ký tự)`,
  );
  console.log(
    `Ngưỡng ĐANG CHẠY (chỉ để tham chiếu): score >= ${HIEN_TAI.minScore}, gap >= ${HIEN_TAI.gap}`,
  );
  console.log(`Ngưỡng đếm hits (tạm, chưa hiệu chỉnh): chunk >= ${CHUNK_HIT}\n`);

  // Số chunk mỗi bệnh — để biết `hits` tối đa có thể là bao nhiêu.
  const soChunk = new Map<string, number>();
  for (const c of chunks)
    soChunk.set(c.diseaseName, (soChunk.get(c.diseaseName) ?? 0) + 1);
  console.log('Số chunk mỗi bệnh:');
  for (const [name, n] of soChunk) console.log(`  ${n}  ${name}`);

  // ================= PHẦN 1: một lượt mô tả =================
  console.log(
    '\n\n═══ PHẦN 1 — MỘT LƯỢT MÔ TẢ: cách A (1 vector) vs cách B (chunk) ═══\n',
  );
  const H1 =
    'nhóm      || A:top1 A:gap  A-bệnh          || B:top1 B:gap  B:hits B-bệnh          | chunk khớp nhất';
  console.log(H1);
  console.log('-'.repeat(H1.length + 10));

  // Gom gap theo nhóm để cuối cùng kết luận được cách nào tách tốt hơn.
  const gapA = new Map<string, number[]>();
  const gapB = new Map<string, number[]>();
  const hitsB = new Map<string, number[]>();

  for (const c of CASES) {
    const qv = await embedQuery(c.q);

    // Cách A
    const rankA = oneVector
      .map((d) => ({ name: d.name, s: cosine(qv, d.vec) }))
      .sort((a, b) => b.s - a.s);
    const aGap = rankA.length > 1 ? rankA[0].s - rankA[1].s : NaN;

    // Cách B
    const rankB = xepHang(scoreTheoChunk(chunks, [qv]));
    const bGap = rankB.length > 1 ? rankB[0].v.max - rankB[1].v.max : NaN;

    if (!Number.isNaN(aGap)) {
      if (!gapA.has(c.kind)) gapA.set(c.kind, []);
      gapA.get(c.kind)!.push(aGap);
    }
    if (!Number.isNaN(bGap)) {
      if (!gapB.has(c.kind)) gapB.set(c.kind, []);
      gapB.get(c.kind)!.push(bGap);
    }
    if (!hitsB.has(c.kind)) hitsB.set(c.kind, []);
    hitsB.get(c.kind)!.push(rankB[0]?.v.hits ?? 0);

    console.log(
      `${c.kind.padEnd(9)} || ${rankA[0]?.s.toFixed(3) ?? '  -  '} ${
        Number.isNaN(aGap) ? '  -  ' : aGap.toFixed(3)
      } ${(rankA[0]?.name ?? '-').slice(0, 15).padEnd(15)} || ` +
        `${rankB[0]?.v.max.toFixed(3) ?? '  -  '} ${
          Number.isNaN(bGap) ? '  -  ' : bGap.toFixed(3)
        } ${String(rankB[0]?.v.hits ?? 0).padEnd(6)} ${(rankB[0]?.name ?? '-')
          .slice(0, 15)
          .padEnd(15)} | ${rankB[0]?.v.chunkKhop ?? ''}`,
    );
    console.log(`${' '.repeat(9)} || câu: ${c.q}`);
  }

  // ================= PHẦN 2: mô tả nhiều lượt =================
  console.log(
    '\n\n═══ PHẦN 2 — MÔ TẢ NHIỀU LƯỢT: embed câu GỘP vs embed TỪNG LƯỢT ═══',
  );
  console.log(
    'Kiểm tra nghi ngờ: câu gộp DÀI đối chiếu chunk NGẮN có làm cosine TỤT không.\n',
  );
  const H2 =
    'nhóm            || gộp:top1 gap   hits || từng:top1 gap   hits || bệnh (gộp / từng lượt)';
  console.log(H2);
  console.log('-'.repeat(H2.length + 10));

  for (const c of CASES_NHIEU_LUOT) {
    const cauGop = c.luot.join(', ');
    const vGop = await embedQuery(cauGop);
    const vTung = await Promise.all(c.luot.map((l) => embedQuery(l)));

    const rGop = xepHang(scoreTheoChunk(chunks, [vGop]));
    const rTung = xepHang(scoreTheoChunk(chunks, vTung));
    const gGop = rGop.length > 1 ? rGop[0].v.max - rGop[1].v.max : NaN;
    const gTung = rTung.length > 1 ? rTung[0].v.max - rTung[1].v.max : NaN;

    console.log(
      `${c.kind.padEnd(15)} || ${rGop[0]?.v.max.toFixed(3)}   ${
        Number.isNaN(gGop) ? '  -  ' : gGop.toFixed(3)
      } ${String(rGop[0]?.v.hits ?? 0).padEnd(4)} || ` +
        `${rTung[0]?.v.max.toFixed(3)}    ${
          Number.isNaN(gTung) ? '  -  ' : gTung.toFixed(3)
        } ${String(rTung[0]?.v.hits ?? 0).padEnd(4)} || ` +
        `${rGop[0]?.name ?? '-'} / ${rTung[0]?.name ?? '-'}`,
    );
    console.log(`${' '.repeat(15)} || lượt: ${c.luot.join('  |  ')}`);
  }

  // ================= TỔNG HỢP =================
  console.log('\n\n═══ TỔNG HỢP — gap trung bình / nhỏ nhất theo nhóm ═══');
  console.log(
    'Kiến trúc chunk ĐÁNG ĐỔI khi: gap nhóm "đặc trưng" tách RỘNG hơn khỏi gap',
  );
  console.log(
    'nhóm "mơ hồ"/"nghèo"/"NGOÀI DB" so với cách A. Nếu hai vùng vẫn chồng nhau',
  );
  console.log('thì đổi kiến trúc cũng không tìm được ngưỡng nào tách được.\n');

  const tb = (xs: number[]) =>
    xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
  const H3 = 'nhóm      || A:gap tb  A:gap min || B:gap tb  B:gap min || B:hits tb';
  console.log(H3);
  console.log('-'.repeat(H3.length));
  for (const kind of ['nghèo', 'mơ hồ', 'đặc trưng', 'NGOÀI DB']) {
    const a = gapA.get(kind) ?? [];
    const b = gapB.get(kind) ?? [];
    const h = hitsB.get(kind) ?? [];
    console.log(
      `${kind.padEnd(9)} || ${tb(a).toFixed(3)}     ${Math.min(...a).toFixed(3)}     || ` +
        `${tb(b).toFixed(3)}     ${Math.min(...b).toFixed(3)}     || ${tb(h).toFixed(1)}`,
    );
  }

  console.log(
    '\nĐọc bảng: cần gap min của "đặc trưng" > gap tb của "mơ hồ"/"NGOÀI DB" —',
  );
  console.log(
    'khoảng trống giữa hai số đó chính là chỗ đặt ngưỡng. Khoảng càng rộng càng bền',
  );
  console.log('khi thêm bệnh mới. So khoảng đó của B với của A để ra quyết định.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
