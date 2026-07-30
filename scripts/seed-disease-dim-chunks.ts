/**
 * Tạo collection `disease_dim_chunks`: tách triệu chứng mỗi bệnh thành 5 CHIỀU,
 * mỗi chiều một chunk có embedding riêng.
 *
 * Vì sao cần (xem thêm comment ở disease-dim-chunk.entity.ts): điểm cosine của cả
 * câu mô tả không phản ánh mô tả kỹ hay sơ — "lúa bị đốm nâu" (0 triệu chứng) đạt
 * 0.9103 còn "vết hình thoi tâm xám viền nâu" (chi tiết) chỉ 0.8899. Chấm theo
 * từng chiều thì ĐẾM được bao nhiêu chiều khớp, tức đo được độ đầy đủ của mô tả.
 *
 * Nội dung BANG_CHIEU dưới đây do người soạn cắt tay, KHÔNG sinh bằng LLM. Sửa text
 * thì chạy lại script này (idempotent — xóa hết rồi tạo lại, không nhân bản).
 *
 * Chạy (từ backend/):  npx ts-node scripts/seed-disease-dim-chunks.ts
 * Đọc MONGODB_URI + GEMINI_API_KEY từ .env.
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

const CHIEU = ['viTri', 'mauSac', 'hinhDang', 'phanBo', 'dienTien'] as const;
type Chieu = (typeof CHIEU)[number];

/** Điểm mà hai chunk cùng chiều bị coi là QUÁ GIỐNG (thang Atlas). */
const NGUONG_DINH = 0.93;

interface BenhChieu {
  name: string; // phải khớp CHÍNH XÁC Disease.name trong DB
  dims: Record<Chieu, string>; // '' = bệnh này không có đặc trưng ở chiều đó
}

/**
 * 5 chiều × 5 bệnh. Đọc DỌC từng chiều qua 5 bệnh khi sửa: hai bệnh có nội dung
 * gần giống nhau thì chiều đó vô dụng (bảng kiểm cuối script sẽ báo ⚠).
 *
 * ⚠️ ĐỘ DÀI QUAN TRỌNG — đã đo. Bản đầu viết dạng gạch đầu dòng cực ngắn
 * ("Vỏ hạt", "Nâu thẫm / mảng nâu") chỉ đạt 8/13, KÉM HƠN cả one-vector (11/13).
 * Lý do: slot người dùng cũng ngắn ("lá", "nâu"), mà hai chuỗi ngắn thì embedding
 * gần như chỉ so độ dài và kiểu chữ chứ không so nghĩa — chunk ngắn nhất thắng mọi
 * slot ngắn. Đo được "Vỏ hạt" của Lem lép hạt thắng slot mauSac="nâu", và
 * "Mép lá / đỉnh lá" của Bạc lá thắng slot viTri="lá" ở MỌI ca.
 * → Mỗi ô phải có ĐỦ TỪ ĐỒNG NGHĨA và chi tiết để bắt được nhiều cách diễn đạt.
 * Giãn thêm từ, KHÔNG đổi ý.
 *
 * Ba chỗ đã hiệu chỉnh so với bản soạn đầu:
 *  - `viTri` Đạo ôn lá: bỏ "giai đoạn mạ-đẻ nhánh" (đó là GIAI ĐOẠN, không phải vị
 *    trí). Lý do: prompt trích slot dạy LLM đưa giai đoạn vào `dienTien`, nên chữ
 *    "đẻ nhánh" nằm ở chunk `viTri` sẽ không bao giờ được so tới. Giai đoạn chuyển
 *    xuống `dienTien`.
 *  - `phanBo` Lem lép hạt: để RỖNG. Đặc trưng của bệnh này là mức nhiễm (nặng thì
 *    phủ kín vỏ hạt), không phải phân bố không gian của các vết.
 *  - Mọi ô giãn ra ~2-3 lần độ dài, thêm từ đồng nghĩa của nông dân.
 */
const BANG_CHIEU: BenhChieu[] = [
  {
    name: 'Đạo ôn lá',
    dims: {
      viTri:
        'Giữa phiến lá, phần thịt lá, nằm trong lòng phiến lá cách xa mép lá, thường trên lá non còn xanh',
      mauSac:
        'Lúc đầu chấm màu xám nhạt hoặc xanh xám như vết dầu, về sau viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng',
      hinhDang:
        'Chấm nhỏ rồi lan thành bầu dục rồi thành hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt hay mắt én, vết mãn tính có viền rõ',
      phanBo:
        'Vết cấp tính liên kết dày đặc chập vào nhau thành mảng lớn trên lá non làm lá cháy khô từng đám; vết mãn tính rải từng cái',
      dienTien:
        'Gây hại giai đoạn lúa mạ đến đẻ nhánh, vết cấp tính lan rất nhanh trong vài ngày khi lá còn non rồi chững lại thành vết mãn tính',
    },
  },
  {
    name: 'Đốm nâu',
    dims: {
      viTri:
        'Phiến lá, khắp bề mặt lá, rải đều cả mặt trên và mặt dưới lá, trên lá già và lá bánh tẻ, có cả trên vỏ hạt',
      mauSac:
        'Lúc đầu chấm nhỏ màu vàng, sau chuyển màu nâu nâu nhạt, xung quanh mỗi vết có một quầng vàng bao quanh rõ',
      hinhDang:
        'Chấm nhỏ tròn rồi thành bầu dục nhỏ giống hạt vừng hạt mè, đốm tròn đều đặn hai đầu tròn tù',
      phanBo:
        'Rải rác riêng lẻ, mỗi vết tách rời độc lập từng cái một, mật số rất nhiều trên một lá đếm được hàng chục vết',
      dienTien:
        'Bệnh nặng dần làm cả lá vàng đi rồi khô, thường nặng khi lúa thiếu dinh dưỡng',
    },
  },
  {
    name: 'Bạc lá (cháy bìa lá)',
    dims: {
      viTri:
        'Mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá rồi ăn dần vào trong, cuối cùng lan ra cả phiến lá',
      mauSac:
        'Vết cháy màu vàng xám nhạt rồi khô bạc trắng, giữa phần cháy và phần lá còn xanh có ranh giới rõ bởi một đường màu nâu sẫm',
      hinhDang:
        'Sọc dài chạy dọc như vết giọt dầu loang kéo theo mép lá, sau thành vệt cháy lan cả chiều dài và chiều rộng lá',
      phanBo:
        'Liền thành một vệt dài liên tục từ mép lá hoặc đỉnh lá ăn vào, không tách thành từng đốm rời',
      dienTien:
        'Lan mạnh theo ẩm độ và mưa gió, sáng sớm còn ướt sương thì tiết giọt dịch keo màu vàng, cuối cùng khô bạc trắng cả lá',
    },
  },
  {
    name: 'Đạo ôn cổ bông',
    dims: {
      viTri:
        'Cổ bông, cổ gié và trên hạt lúa, ngay chỗ bông nối vào thân, không ở phiến lá',
      mauSac:
        'Lúc đầu chấm màu xám đen thâm đen sạm quanh cổ bông, lan ra làm cổ bông và bông lúa bạc trắng',
      hinhDang:
        'Lúc đầu một chấm nhỏ quanh cổ bông, sau lan dần thành vành thắt theo chu vi cổ bông',
      phanBo:
        'Khoanh vòng quanh một điểm ở cổ bông hoặc cổ gié, mỗi bông một vết thắt ở cổ',
      dienTien:
        'Hại đúng giai đoạn lúa trỗ đến chắc xanh, làm bông lúa lép lửng bông bạc gãy gục ngay cổ, ảnh hưởng năng suất trực tiếp',
    },
  },
  {
    name: 'Lem lép hạt',
    dims: {
      viTri:
        'Vỏ hạt lúa, trên vỏ trấu và ăn vào cả hạt gạo bên trong, ở bông lúa đã hình thành hạt',
      mauSac:
        'Vết nhỏ màu nâu thẫm hoặc mảng nâu lấm trên vỏ hạt, bệnh nặng thì toàn bộ vỏ hạt màu nâu đen',
      hinhDang:
        'Mảng nâu loang lổ bao phủ vỏ hạt, những vết nhỏ lấm tấm, không có hình dạng cố định đặc trưng',
      // Bệnh này đặc trưng theo MỨC NHIỄM, không phải phân bố không gian → rỗng.
      phanBo: '',
      dienTien:
        'Nặng dần từ vài vết nhỏ đến phủ kín toàn vỏ hạt, hạt gạo bên trong bị lép hoặc biến màu, đôi khi có mùi mốc',
    },
  },
];

function normVec(vec: number[]): number[] {
  const n = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
  return n === 0 ? vec : vec.map((x) => x / n);
}

/**
 * Quy về THANG ATLAS để so cùng ngưỡng với production: Atlas trả
 * `vectorSearchScore` = (1 + cosine) / 2, KHÔNG phải cosine thô. Kiểm chứng: câu
 * cho cosine thô 0.738 thì $vectorSearch trả 0.869 = (1+0.738)/2. Tự tính cosine
 * rồi so với ngưỡng của Atlas là so lệch thang.
 */
function scoreAtlas(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return (1 + s) / 2;
}

async function main() {
  const uri = process.env.MONGODB_URI;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!uri) {
    console.error('Thiếu MONGODB_URI trong .env');
    process.exit(1);
  }
  if (!apiKey) {
    console.error('Thiếu GEMINI_API_KEY trong .env');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey });

  // Sinh embedding y hệt EmbeddingService.embedDocument: RETRIEVAL_DOCUMENT +
  // L2-normalize (gemini-embedding-001 chỉ normalize sẵn ở 3072 chiều).
  async function embedDocument(text: string): Promise<number[]> {
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text.trim(),
      config: {
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: EMBEDDING_DIM,
      },
    });
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length === 0) throw new Error('Embedding rỗng');
    return normVec(values);
  }

  const client = new MongoClient(uri);
  await client.connect();
  console.log('✅ Kết nối MongoDB\n');

  try {
    const diseases = client.db().collection('diseases');
    const chunks = client.db().collection('disease_dim_chunks');

    // ── Đối chiếu tên bệnh với DB ──
    // Lệch tên là chunk mồ côi: chấm điểm gộp phiếu theo tên nên bệnh sai tên sẽ
    // không bao giờ được bầu, mà lỗi lại im lặng. Chặn ngay, không seed nửa vời.
    const trongDb = (await diseases
      .find({})
      .project({ name: 1, slug: 1, isActive: 1 })
      .toArray()) as unknown as {
      name: string;
      slug: string;
      isActive?: boolean;
    }[];
    const active = trongDb.filter((d) => d.isActive !== false);
    const slugTheoTen = new Map(active.map((d) => [d.name, d.slug]));

    const thieu = BANG_CHIEU.filter((b) => !slugTheoTen.has(b.name)).map(
      (b) => b.name,
    );
    const chuaCoBang = active
      .filter((d) => !BANG_CHIEU.some((b) => b.name === d.name))
      .map((d) => d.name);

    if (thieu.length > 0) {
      console.error(
        `❌ BANG_CHIEU có bệnh KHÔNG tồn tại (hoặc đã tắt) trong DB: ${thieu.join(', ')}`,
      );
      console.error(`   Tên bệnh đang active trong DB: ${active.map((d) => d.name).join(', ')}`);
      process.exit(1);
    }
    if (chuaCoBang.length > 0) {
      // Bệnh không có chunk thì không bao giờ được bầu phiếu → chẩn đoán bỏ sót
      // hẳn bệnh đó. Cũng chặn, không seed thiếu.
      console.error(
        `❌ DB có bệnh đang active mà BANG_CHIEU CHƯA soạn: ${chuaCoBang.join(', ')}`,
      );
      console.error('   Bổ sung 5 chiều cho bệnh này rồi chạy lại.');
      process.exit(1);
    }

    // ── Sinh chunk ──
    console.log(`Soạn chunk cho ${BANG_CHIEU.length} bệnh × ${CHIEU.length} chiều...\n`);

    const docs: {
      diseaseSlug: string;
      diseaseName: string;
      chieu: Chieu;
      content: string;
      embedding: number[];
      isActive: boolean;
      createdAt: Date;
      updatedAt: Date;
    }[] = [];
    const now = new Date();

    for (const benh of BANG_CHIEU) {
      const slug = slugTheoTen.get(benh.name)!;
      for (const ch of CHIEU) {
        const content = benh.dims[ch].trim();
        if (!content) {
          console.log(`   ${benh.name.padEnd(22)} ${ch.padEnd(9)} (rỗng — bỏ qua)`);
          continue;
        }
        process.stdout.write(`⏳ ${benh.name.padEnd(22)} ${ch.padEnd(9)} `);
        const embedding = await embedDocument(content);
        docs.push({
          diseaseSlug: slug,
          diseaseName: benh.name,
          chieu: ch,
          content,
          embedding,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        });
        console.log(`✓ ${embedding.length} chiều`);
      }
    }

    // ── Ghi DB: xóa hết rồi insert (idempotent) ──
    const cu = await chunks.countDocuments({});
    await chunks.deleteMany({});
    await chunks.insertMany(docs);
    console.log(
      `\n✅ Ghi ${docs.length} chunk vào disease_dim_chunks (xóa ${cu} chunk cũ)`,
    );

    // ── BẢNG KIỂM: chiều nào chưa phân biệt được bệnh ──
    // Đo điểm GIỮA CÁC BỆNH trong cùng một chiều. Cao = hai chunk giống nhau =
    // chiều đó bầu bừa, không tách được bệnh nào với bệnh nào.
    console.log('\n═══ KIỂM: chunk có phân biệt được bệnh không ═══');
    console.log(`Cặp giống nhất trong từng chiều (> ${NGUONG_DINH} là phải viết lại):\n`);

    let coCanhBao = false;
    for (const ch of CHIEU) {
      const cs = docs.filter((d) => d.chieu === ch);
      if (cs.length < 2) {
        console.log(`  ${ch.padEnd(9)} chỉ ${cs.length} bệnh có chiều này → bỏ qua`);
        continue;
      }
      let maxS = -1;
      let cap = '';
      for (let i = 0; i < cs.length; i++) {
        for (let j = i + 1; j < cs.length; j++) {
          const s = scoreAtlas(cs[i].embedding, cs[j].embedding);
          if (s > maxS) {
            maxS = s;
            cap = `${cs[i].diseaseName} ↔ ${cs[j].diseaseName}`;
          }
        }
      }
      const dinh = maxS > NGUONG_DINH;
      if (dinh) coCanhBao = true;
      console.log(
        `  ${ch.padEnd(9)} ${maxS.toFixed(3)}  ${dinh ? '⚠ QUÁ GIỐNG' : '✓ tách được'}  (${cap})`,
      );
    }

    // Cặp Đạo ôn lá ↔ Đốm nâu là cặp khó nhất (cả hai đều là đốm nâu trên phiến
    // lá) — theo riêng để biết chunk mới có cải thiện so với bản trước không.
    console.log('\n─── Riêng cặp khó: Đạo ôn lá ↔ Đốm nâu ───');
    for (const ch of CHIEU) {
      const a = docs.find((d) => d.chieu === ch && d.diseaseName === 'Đạo ôn lá');
      const b = docs.find((d) => d.chieu === ch && d.diseaseName === 'Đốm nâu');
      if (!a || !b) continue;
      const s = scoreAtlas(a.embedding, b.embedding);
      console.log(
        `  ${ch.padEnd(9)} ${s.toFixed(3)}  ${s > NGUONG_DINH ? '⚠ còn dính' : '✓ tách được'}`,
      );
    }

    if (coCanhBao) {
      console.log(
        '\n⚠️  Có chiều chưa tách được bệnh — chunk đã ghi vào DB nhưng chiều đó sẽ\n' +
          '   bầu bừa. Sửa BANG_CHIEU cho hai bệnh trong cặp đó khác biệt rõ hơn\n' +
          '   (nêu cái mà bệnh kia KHÔNG có, nhưng diễn đạt bằng khẳng định — tránh\n' +
          '   chữ "không" vì embedding không phân biệt được phủ định).',
      );
    } else {
      console.log('\n✅ Mọi chiều đều tách được bệnh.');
    }

    console.log(
      '\nTiếp theo: chạy scripts/_measure-slots-v3.ts để đo end-to-end (LLM trích\n' +
        'slot → chấm điểm theo chiều) trên chunk vừa seed.',
    );
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('❌ Seed chunk theo chiều thất bại:', err);
  process.exit(1);
});
