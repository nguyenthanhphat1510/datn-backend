import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Script KIỂM (không đụng DB): slot có RÒ từ lượt cũ sang phiên mới không.
 *
 * Bug thật gặp 09/08/2026 (log 10:24:01): người dùng gõ đúng một câu tả MÀU
 * ("trên lúa có vết bệnh màu trắng viền vàng") sau khi đã chốt xong một bệnh,
 * `slot cũ: (rỗng)` — tức backend ĐÃ reset phiên đúng — nhưng Gemini vẫn trả về
 * đủ 4 chiều, ba chiều lấy nguyên từ lần chẩn đoán TRƯỚC đó:
 *
 *   {"viTri":["cổ bông"],"hinhDang":["khoanh vòng"],
 *    "mauSac":["màu trắng viền vàng"],"phanBo":["mỗi bông một vết"]}
 *
 * Hậu quả: chốt luôn "Đạo ôn cổ bông" ở lượt 0 thay vì hỏi thêm — cùng câu đó
 * lúc 10:19:05 (hội thoại còn sạch) chỉ ra viTri,mauSac → need_more.
 *
 * Gốc lỗi ở PROMPT chứ không ở code phiên: `classifyIntent` gửi CẢ hội thoại cho
 * Gemini, mà CLASSIFY_INSTRUCTION lại dặn "dùng tin nhắn trước đó làm ngữ cảnh"
 * và không hề cấm lấy triệu chứng cũ. Đã thêm mục "PHẠM VI TRÍCH".
 *
 * Chạy: npx ts-node scripts/_verify-slot-leak.ts
 */

const MODEL = 'gemini-3.1-flash-lite';
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DIMS = ['viTri', 'hinhDang', 'mauSac', 'phanBo'] as const;
type Dim = (typeof DIMS)[number];

const HET = '\x1b[0m';
const XANH = '\x1b[32m';
const DO = '\x1b[31m';

/** Lấy prompt THẬT từ source — chép tay thì sửa một bên là số đo vô nghĩa. */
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
  return src.slice(batDau, cuoi);
}

type Msg = { role: 'user' | 'assistant'; content: string };

interface Ca {
  ten: string;
  /** Hội thoại gửi lên, y như chatbot.service.ts dựng. */
  messages: Msg[];
  /** Tóm tắt slot cũ nhét đầu hội thoại — '' nghĩa là phiên MỚI (đã reset). */
  tomTat?: string;
  /** Chiều BẮT BUỘC có giá trị. */
  phaiCo: Dim[];
  /** Chiều BẮT BUỘC rỗng — rò từ lượt cũ sang là hỏng. */
  phaiRong: Dim[];
}

/** Đúng hội thoại đã gây bug, dựng lại từ log 10:18–10:24. */
const HOI_THOAI_CU: Msg[] = [
  { role: 'user', content: 'trên lúa có vết bệnh màu trắng viền vàng' },
  {
    role: 'assistant',
    content:
      'Bạn vui lòng cho mình biết thêm vết bệnh xuất hiện ở vị trí nào (lá, thân hay bông)?',
  },
  {
    role: 'user',
    content:
      '__them__phanBo__khoanh vòng quanh một điểm ở cổ bông, mỗi bông một vết thắt',
  },
  {
    role: 'assistant',
    content:
      'Chào bạn, dựa trên mô tả của bạn thì khả năng cao lúa đang bị bệnh Đạo ôn cổ bông...',
  },
];

const CAC_CA: Ca[] = [
  {
    ten: 'BUG THẬT — phiên mới sau khi đã chốt, chỉ tả MÀU',
    messages: [
      ...HOI_THOAI_CU,
      { role: 'user', content: 'trên lúa có vết bệnh màu trắng viền vàng' },
    ],
    // Phiên đã reset → KHÔNG có tóm tắt slot cũ.
    tomTat: '',
    phaiCo: ['mauSac'],
    // Ba chiều này chỉ có trong lần chẩn TRƯỚC, câu mới không hề nhắc.
    phaiRong: ['hinhDang', 'phanBo'],
  },
  {
    ten: 'ĐỐI CHỨNG — hội thoại SẠCH, cùng câu đó',
    messages: [
      { role: 'user', content: 'trên lúa có vết bệnh màu trắng viền vàng' },
    ],
    tomTat: '',
    phaiCo: ['mauSac'],
    phaiRong: ['hinhDang', 'phanBo'],
  },
  {
    ten: 'KHÔNG ĐƯỢC HỎNG — phiên ĐANG DỞ thì vẫn phải gộp slot cũ',
    messages: [
      { role: 'user', content: 'lá lúa có vết hình thoi' },
      { role: 'assistant', content: 'Vết bệnh có màu như thế nào?' },
      { role: 'user', content: 'giữa xám tro viền nâu' },
    ],
    // Phiên đang dở → CÓ tóm tắt, hinhDang phải được giữ lại.
    tomTat:
      '[TRIỆU CHỨNG ĐÃ GHI NHẬN ở các lượt trước]\n- viTri: trên lá\n- hinhDang: hình thoi',
    phaiCo: ['viTri', 'hinhDang', 'mauSac'],
    phaiRong: [],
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
  if (!keys.length) throw new Error('Thiếu GEMINI_API_KEY');
  let idx = 0;
  const run = async (fn: (ai: GoogleGenAI) => Promise<any>) => {
    for (let i = 0; i < keys.length; i++) {
      try {
        return await fn(new GoogleGenAI({ apiKey: keys[idx].key }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const st = (err as { status?: number })?.status;
        if (st !== 429 && st !== 503 && !msg.includes('429')) throw err;
        console.log(`   (${keys[idx].ten} lỗi → đổi key)`);
        idx = (idx + 1) % keys.length;
      }
    }
    throw new Error('Mọi key đều hỏng');
  };

  const instruction = docPrompt();
  const coPhamVi = instruction.includes('PHẠM VI TRÍCH');
  console.log(
    `\nPrompt: ${instruction.length} ký tự — mục "PHẠM VI TRÍCH": ${coPhamVi ? 'CÓ' : 'KHÔNG'}\n`,
  );

  let dung = 0;
  let tong = 0;

  for (const ca of CAC_CA) {
    // Dựng contents ĐÚNG như classifyIntent: map role rồi unshift tóm tắt.
    const contents = ca.messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    if (ca.tomTat) {
      contents.unshift({ role: 'user', parts: [{ text: ca.tomTat }] });
    }

    const res = await run((ai) =>
      ai.models.generateContent({
        model: MODEL,
        contents,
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

    const p = JSON.parse((res.text ?? '{}').trim()) as Partial<
      Record<Dim, string[]>
    >;
    const lay = (d: Dim) => (p[d] ?? []).filter((v) => v?.trim());

    console.log(`── ${ca.ten}`);
    console.log(`   câu cuối: "${ca.messages[ca.messages.length - 1].content}"`);
    console.log(
      `   slot trả về: ${JSON.stringify(
        Object.fromEntries(DIMS.map((d) => [d, lay(d)]).filter((e) => (e[1] as string[]).length)),
      )}`,
    );

    for (const d of ca.phaiCo) {
      tong++;
      const ok = lay(d).length > 0;
      if (ok) dung++;
      console.log(`   ${ok ? XANH + '✓' : DO + '✗'}${HET} ${d} phải CÓ giá trị`);
    }
    for (const d of ca.phaiRong) {
      tong++;
      const ok = lay(d).length === 0;
      if (ok) dung++;
      console.log(
        `   ${ok ? XANH + '✓' : DO + '✗'}${HET} ${d} phải RỖNG (rò từ lượt cũ)` +
          (ok ? '' : ` → thực tế: ${JSON.stringify(lay(d))}`),
      );
    }
    console.log();
    await sleep(SLEEP_MS);
  }

  const mau = dung === tong ? XANH : DO;
  console.log(`${mau}${dung}/${tong} kiểm tra đạt${HET}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
