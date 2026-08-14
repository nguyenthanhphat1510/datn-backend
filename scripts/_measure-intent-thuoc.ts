/**
 * Đo lằn ranh trieu_chung ↔ san_pham cho câu CÓ HỎI THUỐC.
 *
 * Bối cảnh: trước đây quy tắc ưu tiên cho san_pham thắng mọi câu có ý hỏi thuốc,
 * nên "lá có vết X, dùng thuốc gì?" bị đẩy sang nhánh sản phẩm → vector search kê
 * thuốc trong khi CHƯA chẩn đoán ra bệnh. Prompt đã sửa: tả DẤU HIỆU mà không gọi
 * tên bệnh → trieu_chung, kể cả khi trong câu có hỏi thuốc.
 *
 * Bộ ca cố ý gồm CẢ hai phía để bắt hồi quy: nhóm PHẢI đổi sang trieu_chung, và
 * nhóm KHÔNG được đổi (gọi tên bệnh/sản phẩm/dịch hại → vẫn san_pham). Chỉ đo
 * nhóm đầu thì một prompt kéo tất tay về trieu_chung vẫn ăn điểm tuyệt đối.
 *
 * Dùng thẳng CLASSIFY_INSTRUCTION import từ service nên luôn chấm bản đang chạy.
 * Chạy: npx ts-node scripts/_measure-intent-thuoc.ts
 */
import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { CLASSIFY_INSTRUCTION, INTENTS } from '../src/chatbot/chatbot.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

// Giữ khớp với MODEL trong chatbot.service.ts.
const MODEL = 'gemini-3.1-flash-lite';

type Intent = (typeof INTENTS)[number];

const CASES: { q: string; want: Intent; note: string }[] = [
  // ── Tả dấu hiệu + hỏi thuốc → PHẢI là trieu_chung (đây là phần vừa sửa) ──
  {
    q: 'lá lúa có vết hình thoi màu nâu, phun thuốc gì cho hết?',
    want: 'trieu_chung',
    note: 'tả dấu hiệu + hỏi thuốc',
  },
  {
    q: 'bẹ lá sát mặt nước có vết loang lổ vằn da hổ, dùng thuốc nào trị?',
    want: 'trieu_chung',
    note: 'tả dấu hiệu + hỏi thuốc',
  },
  {
    q: 'mép lá khô cháy từ chóp vào chuyển trắng xám, có thuốc nào không?',
    want: 'trieu_chung',
    note: 'tả dấu hiệu + khớp keyword "co thuoc"',
  },
  {
    q: 'ruộng nhà tôi lá vàng lụi dần từ dưới lên, mua thuốc gì bây giờ?',
    want: 'trieu_chung',
    note: 'tả dấu hiệu + ý định mua',
  },
  {
    q: 'cổ bông thâm đen bông gãy gục hạt lép, trị bằng thuốc gì?',
    want: 'trieu_chung',
    note: 'tả dấu hiệu + hỏi thuốc',
  },
  // Bệnh NGOÀI DB — vẫn phải về trieu_chung để cổng chẩn đoán từ chối đúng cách,
  // thay vì sang san_pham rồi vector search kê thuốc bừa.
  {
    q: 'rễ lúa đen thối lá vàng đỏ gạch, dùng thuốc gì?',
    want: 'trieu_chung',
    note: 'ngoài DB (ngộ độc phèn) + hỏi thuốc',
  },

  // ── Không tả dấu hiệu → GIỮ san_pham (chống hồi quy) ──
  {
    q: 'có thuốc nào trị đạo ôn không?',
    want: 'san_pham',
    note: 'gọi TÊN BỆNH',
  },
  {
    q: 'giá thuốc trị rầy nâu bao nhiêu?',
    want: 'san_pham',
    note: 'gọi tên dịch hại + hỏi giá',
  },
  {
    q: 'ruộng bị ốc cắn phá, có thuốc nào không?',
    want: 'san_pham',
    note: 'gọi tên dịch hại',
  },
  {
    q: 'paramax 400sc dùng như nào?',
    want: 'san_pham',
    note: 'gọi TÊN SẢN PHẨM',
  },
  {
    q: 'tôi muốn mua phân bón cho lúa đang trổ',
    want: 'san_pham',
    note: 'hỏi mua chung chung',
  },
  // Cùng chủ đề phân bón nhưng KHÔNG có ý định mua, chỉ nêu giai đoạn sinh trưởng
  // → ky_thuat. Đã đo trên cả prompt cũ lẫn mới đều ra ky_thuat (xem
  // _baseline-intent-phanbon.ts) nên đây là hành vi đúng theo định nghĩa nhóm,
  // không phải hồi quy. Giữ ca này để chốt lằn ranh "tư vấn" vs "muốn mua".
  {
    q: 'tư vấn giúp tôi phân bón cho lúa đang trổ',
    want: 'ky_thuat',
    note: 'nêu giai đoạn, không có ý định mua',
  },

  // ── Các nhánh khác không được xê dịch ──
  {
    q: 'lá lúa có vết hình thoi màu nâu',
    want: 'trieu_chung',
    note: 'tả dấu hiệu thuần',
  },
  {
    q: 'bón phân cho lúa giai đoạn đẻ nhánh thế nào?',
    want: 'ky_thuat',
    note: 'hỏi cách làm',
  },
  {
    q: 'phun thuốc trừ sâu vào lúc nào là tốt nhất?',
    want: 'ky_thuat',
    note: 'quy trình chung, không tên SP',
  },
  {
    q: 'trong các loại trên thì nên chọn cái nào?',
    want: 'so_sanh',
    note: 'chọn giữa SP đã gợi ý',
  },
];

async function main() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.error('Thiếu GEMINI_API_KEY trong .env');
    process.exit(1);
  }
  const ai = new GoogleGenAI({ apiKey: key });

  // Mô phỏng đúng cấu hình của classifyIntent: cùng schema, cùng thinkingBudget 0.
  async function classify(q: string) {
    const res = await ai.models.generateContent({
      model: MODEL,
      contents: [{ role: 'user', parts: [{ text: q }] }],
      config: {
        systemInstruction: CLASSIFY_INSTRUCTION,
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
      intent: Intent;
      reason: string;
      mentionedDisease: string;
    } & Record<string, unknown>;
  }

  let ok = 0;
  const fails: string[] = [];
  // Free tier giới hạn 15 request/phút cho model này — bộ ca dài hơn thế nên phải
  // giãn nhịp, không thì ca cuối chết 429 và mất kết quả cả lượt đo.
  let dauTien = true;
  for (const c of CASES) {
    if (!dauTien) await new Promise((r) => setTimeout(r, 4500));
    dauTien = false;
    const r = await classify(c.q);
    const hit = r.intent === c.want;
    if (hit) ok++;
    else fails.push(`${c.q}\n     muốn=${c.want} được=${r.intent} — ${r.reason}`);

    // Số cụm triệu chứng trích được: tín hiệu để đọc vì sao Gemini xếp nhóm đó.
    const soCum = DISEASE_DIMS.reduce(
      (s, d) => s + ((r[d] as string[] | undefined)?.length ?? 0),
      0,
    );
    console.log(
      `${hit ? '✓' : '✗'} muốn=${c.want.padEnd(11)} được=${String(r.intent).padEnd(11)} ` +
        `cụm=${soCum} bệnh="${r.mentionedDisease}" | ${c.q}`,
    );
  }

  console.log(`\n► Đúng: ${ok}/${CASES.length}`);
  if (fails.length) {
    console.log('\n── Ca sai ──');
    fails.forEach((f) => console.log(`  • ${f}`));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
