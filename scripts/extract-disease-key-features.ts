/**
 * Tách đặc trưng nhận dạng của từng bệnh từ `symptoms` (đoạn văn chuyên môn dài)
 * thành 3 chiều NGẮN GỌN để hiển thị: vị trí / hình dạng / màu sắc.
 *
 * Dùng cho bước "hỏi lại" của chatbot: khi mô tả người dùng chưa đủ chốt bệnh,
 * FE hiện mỗi bệnh một thẻ với 3 dòng đặc trưng này để người dùng tự đối chiếu
 * với ruộng nhà mình rồi bấm chọn.
 *
 * CHẠY 1 LẦN. Kết quả ghi vào trường mới `keyFeatures` của collection diseases —
 * KHÔNG đụng vào `symptoms` nên embedding và nhánh chẩn đoán bằng mô tả tự do
 * giữ nguyên hành vi.
 *
 * QUAN TRỌNG: `keyFeatures` là dữ liệu HIỂN THỊ CỐ ĐỊNH. Gemini sinh chữ khác nhau
 * giữa các lần chạy (đã gặp: "trên phiến lá" -> "trên lá", và lần khác thêm chữ
 * "hoặc" dù prompt đã cấm), nên bệnh nào đã có keyFeatures thì script BỎ QUA.
 * Muốn sinh lại phải nói rõ bằng --overwrite, và nhớ kiểm tra lại kết quả —
 * xem scripts/_fix-key-features.ts để biết các mục đã phải chỉnh tay.
 *
 * Chạy thử (in ra, không ghi DB):
 *     npx ts-node scripts/extract-disease-key-features.ts
 * Ghi cho các bệnh CHƯA có keyFeatures (vd admin vừa thêm bệnh mới):
 *     npx ts-node scripts/extract-disease-key-features.ts --write
 * Sinh lại TẤT CẢ, ghi đè dữ liệu đã chốt (cân nhắc kỹ):
 *     npx ts-node scripts/extract-disease-key-features.ts --write --overwrite
 */
import 'dotenv/config';
import { MongoClient, ObjectId } from 'mongodb';
import { GoogleGenAI, Type } from '@google/genai';

const MODEL = 'gemini-3.1-flash-lite';

const PROMPT = `Bạn là chuyên gia bệnh học cây lúa, đang giúp rút gọn mô tả triệu chứng để hiển thị trên giao diện chatbot cho nông dân.

Dưới đây là mô tả triệu chứng chuyên môn của một bệnh lúa. Hãy tách thành 3 đặc trưng nhận dạng ngắn gọn, để nông dân đọc lướt là đối chiếu được ngay với ruộng nhà mình:

1. viTri — vết bệnh xuất hiện ở BỘ PHẬN nào của cây lúa (phiến lá / mép lá, chóp lá / bẹ lá / cổ bông / vỏ hạt...).
2. hinhDang — HÌNH DẠNG đặc trưng của vết bệnh (hình thoi, bầu dục như hạt vừng, sọc dài như giọt dầu, mảng loang...).
3. mauSac — MÀU SẮC đặc trưng, kể cả viền/quầng nếu có.

YÊU CẦU BẮT BUỘC:
- Mỗi mục tối đa 12 từ, viết thường, không chấm câu cuối.
- CHỈ dùng thông tin có trong mô tả được cung cấp. TUYỆT ĐỐI không thêm triệu chứng không được nhắc tới.
- Giữ nguyên các từ ngữ đặc trưng có trong mô tả gốc (ví dụ "hình thoi", "giọt dầu", "hạt vừng", "quầng vàng", "xám tro") — đây là từ khóa nông dân nhận ra bệnh.
- Dùng từ ngữ dân dã, dễ hiểu; tránh thuật ngữ hàn lâm.
- Nếu mô tả không nói rõ một chiều nào đó, ghi đặc điểm gần nhất có trong mô tả, không được bịa.

QUAN TRỌNG — chỉ lấy đặc điểm ĐIỂN HÌNH khi bệnh đã rõ:
- Mô tả gốc thường kể diễn biến theo thời gian ("ban đầu... sau đó... cuối cùng"). CHỈ lấy đặc điểm ở giai đoạn ĐIỂN HÌNH/cuối, BỎ các giai đoạn chuyển tiếp ban đầu.
- Ví dụ: nếu mô tả nói vết bệnh ban đầu là chấm nhỏ, sau lan thành bầu dục, cuối cùng thành hình thoi điển hình → chỉ ghi "hình thoi", KHÔNG ghi "chấm nhỏ" hay "bầu dục".
- Lý do: đây là đặc điểm để PHÂN BIỆT bệnh này với bệnh khác. Nêu đặc điểm của giai đoạn chuyển tiếp sẽ trùng với bệnh khác và làm nông dân chọn nhầm.
- Mỗi chiều nêu MỘT đặc điểm rõ ràng, không liệt kê nhiều khả năng bằng "hoặc".
- ƯU TIÊN giữ các hình ảnh so sánh dân dã có trong mô tả gốc ("như giọt dầu", "giống hạt vừng", "như trứng cá") — nông dân nhận ra bệnh qua đúng những hình ảnh này, đừng thay bằng cách diễn đạt trung tính.

Tên bệnh: {NAME}

Mô tả triệu chứng:
{SYMPTOMS}`;

type KeyFeatures = { viTri: string; hinhDang: string; mauSac: string };

async function main() {
  const write = process.argv.includes('--write');
  const overwrite = process.argv.includes('--overwrite');

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Thiếu GEMINI_API_KEY trong .env');

  const ai = new GoogleGenAI({ apiKey });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const col = client.db().collection('diseases');

  const docs = (await col
    .find({})
    .project({ name: 1, symptoms: 1, keyFeatures: 1 })
    .toArray()) as {
    _id: ObjectId;
    name: string;
    symptoms?: string[];
    keyFeatures?: KeyFeatures;
  }[];

  console.log(`Tìm thấy ${docs.length} bệnh.`);
  console.log(write ? '→ Chế độ GHI DB' : '→ Chế độ THỬ (không ghi DB). Thêm --write để ghi.');
  console.log(
    overwrite
      ? '→ --overwrite: SINH LẠI cả những bệnh đã có keyFeatures (ghi đè dữ liệu đã chốt)\n'
      : '→ Bỏ qua bệnh đã có keyFeatures (dùng --overwrite để sinh lại)\n',
  );

  let skipped = 0;
  for (const d of docs) {
    // keyFeatures là dữ liệu hiển thị cố định, đã kiểm tra tay. Gemini sinh chữ
    // khác nhau mỗi lần chạy nên không tự động ghi đè.
    if (d.keyFeatures && !overwrite) {
      console.log(`⏭  "${d.name}" đã có keyFeatures → bỏ qua.`);
      skipped++;
      continue;
    }

    const symptoms = (d.symptoms ?? []).join(' ').trim();
    if (!symptoms) {
      console.warn(`⚠️  "${d.name}" không có symptoms → bỏ qua.\n`);
      continue;
    }

    const prompt = PROMPT.replace('{NAME}', d.name).replace('{SYMPTOMS}', symptoms);

    const res = await ai.models.generateContent({
      model: MODEL,
      contents: prompt,
      config: {
        // Structured output: ép Gemini trả đúng khuôn JSON, khỏi phải parse text.
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            viTri: { type: Type.STRING },
            hinhDang: { type: Type.STRING },
            mauSac: { type: Type.STRING },
          },
          required: ['viTri', 'hinhDang', 'mauSac'],
        },
        thinkingConfig: { thinkingBudget: 0 },
      },
    });

    const raw = (res.text ?? '').trim();
    let kf: KeyFeatures;
    try {
      kf = JSON.parse(raw) as KeyFeatures;
    } catch {
      console.error(`❌ "${d.name}": Gemini trả về không phải JSON hợp lệ:\n${raw}\n`);
      continue;
    }

    console.log(`### ${d.name}`);
    console.log(`  Vị trí   : ${kf.viTri}`);
    console.log(`  Hình dạng: ${kf.hinhDang}`);
    console.log(`  Màu sắc  : ${kf.mauSac}`);

    if (write) {
      await col.updateOne(
        { _id: d._id },
        { $set: { keyFeatures: kf, updatedAt: new Date() } },
      );
      console.log('  → đã ghi vào DB');
    }
    console.log();
  }

  await client.close();

  if (skipped === docs.length) {
    console.log(
      `\nTất cả ${docs.length} bệnh đều đã có keyFeatures — không sinh gì thêm.\n` +
        'Muốn sinh lại (ghi đè dữ liệu đã kiểm tra tay) thì thêm --overwrite.',
    );
    return;
  }

  if (write && overwrite) {
    console.log(
      '\n⚠️  Đã ghi đè keyFeatures. Kiểm tra lại kết quả ở trên — Gemini có thể sinh chữ\n' +
        '   khác lần trước (mất chữ "phiến", thêm chữ "hoặc"...). Xem scripts/_fix-key-features.ts.',
    );
  }
  if (!write) {
    console.log('Xem kết quả ổn thì chạy lại với --write để ghi vào DB.');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
