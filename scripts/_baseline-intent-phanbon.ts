/**
 * Ca "tư vấn giúp tôi phân bón cho lúa đang trổ" ra ky_thuat thay vì san_pham —
 * kiểm tra xem đó có phải HỒI QUY do sửa prompt lằn ranh triệu chứng/sản phẩm hay
 * vốn đã sai từ trước. Dựng lại prompt CŨ bằng cách hoàn nguyên đúng 3 đoạn đã
 * sửa trên bản đang chạy, rồi chấm cùng một câu trên cả hai bản.
 *
 * Chạy: npx ts-node scripts/_baseline-intent-phanbon.ts
 */
import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { CLASSIFY_INSTRUCTION, INTENTS } from '../src/chatbot/chatbot.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

const MODEL = 'gemini-3.1-flash-lite';

// Hoàn nguyên 3 đoạn về nguyên trạng trước khi sửa.
const OLD_RULES = `3. Nếu có ý ĐỊNH MUA hoặc HỎI THUỐC/PHÂN cụ thể (kể cả khi có nhắc tên bệnh, vd "có thuốc nào trị đạo ôn") → san_pham.
4. Nếu chỉ MÔ TẢ triệu chứng để nhờ đoán bệnh, CHƯA hỏi mua → trieu_chung.`;

const OLD_BOUNDARY = `- "Lúa bị đốm nâu là bệnh gì?" → trieu_chung (nhờ đoán bệnh).
- "Có thuốc nào trị đốm nâu không?" → san_pham (muốn mua thuốc).`;

const OLD_EXAMPLES = `- "lá lúa có vết hình thoi màu nâu" → trieu_chung
- "giá thuốc trị rầy nâu bao nhiêu?" → san_pham`;

function buildOldPrompt(): string {
  let p = CLASSIFY_INSTRUCTION;

  const newRules =
    p.match(/3\. Nếu người dùng MÔ TẢ DẤU HIỆU[\s\S]*?→ san_pham\./)?.[0] ?? '';
  const newBoundary =
    p.match(
      /- "Lúa bị đốm nâu là bệnh gì\?"[\s\S]*?→ trieu_chung\)\.\n/,
    )?.[0] ?? '';
  const newExamples =
    p.match(
      /- "lá lúa có vết hình thoi màu nâu" → trieu_chung[\s\S]*?không tả dấu hiệu\)\n/,
    )?.[0] ?? '';

  if (!newRules || !newBoundary || !newExamples) {
    throw new Error(
      `Không khớp được đoạn cần hoàn nguyên (rules=${!!newRules} boundary=${!!newBoundary} examples=${!!newExamples}) — prompt đã đổi, sửa lại script.`,
    );
  }

  p = p.replace(newRules, OLD_RULES);
  p = p.replace(newBoundary, OLD_BOUNDARY + '\n');
  p = p.replace(newExamples, OLD_EXAMPLES + '\n');
  return p;
}

const CASES = [
  'tư vấn giúp tôi phân bón cho lúa đang trổ',
  'tư vấn phân bón',
  'tôi muốn mua phân bón cho lúa đang trổ',
];

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const oldPrompt = buildOldPrompt();

  async function classify(q: string, systemInstruction: string) {
    const res = await ai.models.generateContent({
      model: MODEL,
      contents: [{ role: 'user', parts: [{ text: q }] }],
      config: {
        systemInstruction,
        thinkingConfig: { thinkingBudget: 0 },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            intent: { type: Type.STRING, enum: [...INTENTS] },
            confidence: { type: Type.NUMBER },
            reason: { type: Type.STRING },
            mentionedDisease: { type: Type.STRING },
            ...Object.fromEntries(
              DISEASE_DIMS.map((d) => [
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
            ...DISEASE_DIMS,
            'mauThuanChieu',
            'mauThuanCumCu',
            'mauThuanCumMoi',
          ],
        },
      },
    });
    return JSON.parse((res.text ?? '{}').trim()) as {
      intent: string;
      reason: string;
    };
  }

  for (const q of CASES) {
    const cu = await classify(q, oldPrompt);
    const moi = await classify(q, CLASSIFY_INSTRUCTION);
    const doi = cu.intent !== moi.intent;
    console.log(
      `${doi ? '⚠ ĐỔI' : '= giữ'}  cũ=${cu.intent.padEnd(11)} mới=${moi.intent.padEnd(11)} | ${q}`,
    );
    if (doi) console.log(`        lý do mới: ${moi.reason}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
