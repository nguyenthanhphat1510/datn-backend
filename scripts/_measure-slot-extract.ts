import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Script ĐO (không đụng DB): Gemini trích slot ra ĐÚNG chiều không.
 *
 * Vì sao cần: hai ca thật vừa hỏng (bạc lá, đạo ôn lá) đều ra `insufficient` dù
 * người dùng tả đúng đặc trưng. `_debug-case-bac-la.ts` cho thấy với slot ĐÚNG thì
 * chấm điểm chốt được (0.786 / gap 0.056) — nên lỗi phải nằm ở khâu TRÍCH.
 *
 * Script này gọi ĐÚNG prompt trong chatbot.service.ts (đọc thẳng từ file, không
 * chép tay — chép tay thì sửa một bên quên bên kia là số đo thành vô nghĩa) rồi in
 * ra Gemini nhét gì vào từng chiều.
 *
 * Chạy: npx ts-node scripts/_measure-slot-extract.ts
 */

const MODEL = 'gemini-3.1-flash-lite';
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DIMS = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'giaiDoan'] as const;
type Dim = (typeof DIMS)[number];

/**
 * Lấy CLASSIFY_INSTRUCTION từ chính source, không chép lại.
 *
 * Cắt giữa hai mốc `const CLASSIFY_INSTRUCTION = \`` và dấu backtick đóng cuối.
 */
function docPrompt(): string {
  const src = readFileSync(
    join(__dirname, '..', 'src', 'chatbot', 'chatbot.service.ts'),
    'utf8',
  );
  const moc = 'const CLASSIFY_INSTRUCTION = `';
  const dau = src.indexOf(moc);
  if (dau === -1) throw new Error('Không tìm thấy CLASSIFY_INSTRUCTION');
  const batDau = dau + moc.length;
  const cuoi = src.indexOf('`;', batDau);
  if (cuoi === -1) throw new Error('Không tìm thấy dấu đóng của CLASSIFY_INSTRUCTION');
  return src.slice(batDau, cuoi);
}

interface Ca {
  ten: string;
  cau: string;
  /** Chiều nào PHẢI có giá trị. Chiều không liệt kê thì phải TRỐNG. */
  mongDoi: Partial<Record<Dim, string>>;
}

/** Hai ca THẬT vừa hỏng, cộng vài ca kinh điển để có mốc so. */
const CAC_CA: Ca[] = [
  {
    ten: 'BẠC LÁ (ca thật hỏng) — có dịch khuẩn giọt sữa',
    cau: 'các vết sọc nước trong suốt dọc theo mép lá, chuyển thành vệt màu vàng nâu rồi khô trắng, và xuất hiện dịch vi khuẩn dạng giọt sữa trên bề mặt vết bệnh vào sáng sớm',
    mongDoi: {
      viTri: 'mép lá',
      hinhDang: 'sọc / vệt dài',
      mauSac: 'vàng nâu rồi khô trắng',
    },
  },
  {
    ten: 'ĐẠO ÔN LÁ (ca thật hỏng) — có "làm lá khô cháy khi bệnh nặng"',
    cau: 'vết chấm nhỏ màu xanh xám, lớn lên thành hình thoi có tâm xám tro, và làm lá khô cháy khi bệnh nặng',
    mongDoi: {
      // "làm lá khô cháy" có nhắc lá nên viTri="trên lá" chấp nhận được.
      viTri: 'trên lá (hoặc trống)',
      hinhDang: 'chấm nhỏ → hình thoi',
      mauSac: 'xanh xám, tâm xám tro',
    },
  },
  {
    ten: 'ĐẠO ÔN LÁ — bản gọn, không có đuôi "bệnh nặng"',
    cau: 'lá có vết hình thoi, giữa xám tro viền nâu',
    mongDoi: {
      viTri: 'trên lá',
      hinhDang: 'hình thoi',
      mauSac: 'xám tro viền nâu',
    },
  },
  {
    ten: 'BẠC LÁ — bản gọn, không có dịch khuẩn',
    cau: 'vết cháy bắt đầu từ mép lá, màu vàng xám rồi khô bạc trắng',
    mongDoi: {
      viTri: 'mép lá',
      // "vết cháy" là cách người dùng gọi hình dạng vết → nhận, không phải thừa.
      hinhDang: 'vết cháy (hoặc trống)',
      mauSac: 'vàng xám → khô bạc trắng',
    },
  },
  {
    ten: 'ĐỐM NÂU — có nhắc giai đoạn thật',
    cau: 'ruộng sắp gặt, lá già có nhiều đốm tròn nhỏ như hạt vừng màu nâu có quầng vàng',
    mongDoi: {
      viTri: 'lá già',
      hinhDang: 'đốm tròn như hạt vừng',
      mauSac: 'nâu có quầng vàng',
      // "nhiều đốm" là mật số → thuộc phanBo, nhận.
      phanBo: 'nhiều vết (hoặc trống)',
      giaiDoan: 'sắp gặt',
    },
  },
  {
    // Câu người dùng lấy từ tài liệu trên mạng — văn phong sách vở, có "sau đó
    // lan rộng" dễ bị hiểu nhầm thành giai đoạn.
    ten: 'ĐỐM NÂU — văn phong tài liệu, không nhắc giai đoạn',
    cau: 'sự xuất hiện của các chấm nhỏ màu nâu nhạt, sau đó lan rộng thành vết hình tròn hoặc bầu dục, trung tâm có màu nâu sậm và thường có quầng vàng bao quanh',
    mongDoi: {
      hinhDang: 'chấm nhỏ → tròn hoặc bầu dục',
      mauSac: 'nâu nhạt, tâm nâu sậm, quầng vàng',
    },
  },
];

async function main() {
  const tenBien = [
    'GEMINI_API_KEY',
    ...Array.from({ length: 5 }, (_, i) => `GEMINI_API_KEY-V${i + 1}`),
  ];
  const keys = tenBien
    .map((ten) => ({ ten, key: process.env[ten]?.trim() }))
    .filter((k): k is { ten: string; key: string } => !!k.key);
  if (keys.length === 0) throw new Error('Thiếu GEMINI_API_KEY trong .env');

  let idx = 0;
  const run = async (fn: (ai: GoogleGenAI) => Promise<any>) => {
    for (let thu = 0; thu < keys.length; thu++) {
      try {
        return await fn(new GoogleGenAI({ apiKey: keys[idx].key }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const st = (err as { status?: number })?.status;
        if (st !== 429 && st !== 503 && !msg.includes('429')) throw err;
        console.log(`   (${keys[idx].ten} hết quota → đổi key)`);
        idx = (idx + 1) % keys.length;
      }
    }
    throw new Error('Mọi key đều hết quota');
  };

  const instruction = docPrompt();
  console.log(`Prompt lấy từ source: ${instruction.length} ký tự`);
  console.log(`Đo khâu TRÍCH SLOT — ${CAC_CA.length} ca\n`);

  for (const ca of CAC_CA) {
    const res = await run((ai) =>
      ai.models.generateContent({
        model: MODEL,
        contents: [{ role: 'user', parts: [{ text: ca.cau }] }],
        config: {
          systemInstruction: instruction,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              intent: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              reason: { type: Type.STRING },
              mentionedDisease: { type: Type.STRING },
              ...Object.fromEntries(
                DIMS.map((d) => [
                  d,
                  { type: Type.ARRAY, items: { type: Type.STRING } },
                ]),
              ),
              mauThuanChieu: { type: Type.STRING },
              mauThuanCumCu: { type: Type.STRING },
              mauThuanCumMoi: { type: Type.STRING },
            },
            required: [
              'intent',
              'confidence',
              'reason',
              'mentionedDisease',
              ...DIMS,
              'mauThuanChieu',
              'mauThuanCumCu',
              'mauThuanCumMoi',
            ],
          },
        },
      }),
    );

    const p = JSON.parse((res.text ?? '{}').trim()) as {
      intent?: string;
    } & Partial<Record<Dim, string[]>>;

    console.log(`── ${ca.ten}`);
    console.log(`   câu: "${ca.cau}"`);
    console.log(`   intent: ${p.intent}`);

    for (const dim of DIMS) {
      const co = (p[dim] ?? []).filter((v) => v?.trim());
      const mong = ca.mongDoi[dim];
      const thuc = co.length ? co.join(' | ') : '(trống)';

      let dau: string;
      if (mong && co.length) dau = '✓';
      else if (mong && !co.length) dau = '✗ THIẾU';
      else if (!mong && co.length) dau = '⚠ THỪA';
      else dau = ' ';

      console.log(`   ${dau.padEnd(8)} ${dim.padEnd(9)} ${thuc}`);
      if (mong) console.log(`            ${' '.repeat(9)} (mong: ${mong})`);
    }
    console.log();

    await sleep(SLEEP_MS);
  }

  console.log('─'.repeat(70));
  console.log('THIẾU = chiều đáng ra phải có mà Gemini bỏ trống → bot hỏi lại điều đã nói');
  console.log('THỪA  = Gemini nhét chữ vào chiều người dùng KHÔNG nói → chiều mờ nghĩa');
  console.log('        dìm điểm bệnh đúng (xem hạn chế đã ghi ở DimScoringService)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
