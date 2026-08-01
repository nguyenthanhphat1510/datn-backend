import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';

/**
 * Script ĐO (không đụng DB): Gemini có thật sự bắt được mâu thuẫn slot không.
 *
 * Vì sao cần đo: cơ chế cũ đo bằng cosine giữa lời cũ và lời mới (tất định, giải
 * thích được). Bản mới giao việc này cho LLM theo tài liệu mục 33 — mà LLM bỏ sót
 * thì bot ÂM THẦM ghi đè slot, không hỏi lại gì cả, tệ hơn hẳn bản cũ. Phải biết
 * tỉ lệ bắt được trước khi tin.
 *
 * Chạy: npx ts-node scripts/_measure-llm-conflict.ts
 *
 * Prompt và schema COPY từ chatbot.service.ts — sửa bên đó thì sửa cả đây, nếu
 * không số đo được sẽ không nói lên gì về code thật.
 */

// Phải TRÙNG với MODEL trong chatbot.service.ts — đo bằng model khác thì số đo
// được không nói lên gì về code thật.
const MODEL = 'gemini-3.1-flash-lite';

// Gemini free tier: 15 request/phút → chờ giữa các lần gọi để không bị 429.
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DIMS = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'giaiDoan'] as const;
type Dim = (typeof DIMS)[number];

/** Phần SOÁT MÂU THUẪN của CLASSIFY_INSTRUCTION, chép nguyên văn. */
const INSTRUCTION = `Bạn là bộ phân loại ý định (intent) cho chatbot nông nghiệp TP Agri (chuyên về cây lúa).
Nhiệm vụ: đọc cuộc hội thoại và phân loại TIN NHẮN MỚI NHẤT của người dùng.

Trả về JSON gồm: intent (luôn dùng "trieu_chung" trong bài test này), 5 trường triệu chứng, và 3 trường soát mâu thuẫn.

TRÍCH TRIỆU CHỨNG:
Tách mô tả của người dùng thành 5 chiều. Mỗi chiều là MẢNG chứa ĐÚNG MỘT chuỗi:
- viTri: vết bệnh nằm ở đâu trên cây
- hinhDang: hình dạng vết
- mauSac: màu sắc vết
- phanBo: các vết phân bố ra sao
- giaiDoan: lúa đang ở giai đoạn nào

SOÁT MÂU THUẪN (chỉ làm khi intent = trieu_chung):
Phần "TRIỆU CHỨNG ĐÃ GHI NHẬN" ở đầu hội thoại (nếu có) là những gì người dùng đã tả ở các lượt TRƯỚC.
So lời lượt NÀY với phần đã ghi nhận đó, TỪNG CHIỀU MỘT:
- Nếu lượt này người dùng nói một ý LOẠI TRỪ ý cũ ở CÙNG một chiều (họ đang SỬA LẠI lời mình):
  mauThuanChieu = tên chiều (viTri/hinhDang/mauSac/phanBo/giaiDoan)
  mauThuanCumCu = cụm đã ghi nhận trước đó, CHÉP Y NGUYÊN từ phần "TRIỆU CHỨNG ĐÃ GHI NHẬN"
  mauThuanCumMoi = cụm người dùng vừa nói ở lượt này
- Nếu KHÔNG có mâu thuẫn → cả 3 trường để chuỗi rỗng "".

Phân biệt SỬA LẠI với TẢ RÕ THÊM — chỉ SỬA LẠI mới là mâu thuẫn:
- Mâu thuẫn: hinhDang cũ "hình thoi hai đầu nhọn" → mới "tròn như hạt vừng" (hai hình khác hẳn nhau)
- Mâu thuẫn: viTri cũ "mép lá" → mới "giữa phiến lá, cách xa mép" (hai vị trí loại trừ nhau)
- KHÔNG mâu thuẫn: hinhDang cũ "hình thoi" → mới "hình thoi, hai đầu nhọn thuôn" (tả rõ thêm)
- KHÔNG mâu thuẫn: mauSac cũ "nâu" → mới "nâu nhạt có quầng vàng" (chi tiết hơn, không phủ nhận)
- KHÔNG mâu thuẫn: hai chiều KHÁC NHAU (cũ nói hình dạng, mới nói màu sắc) — chỉ soát trong CÙNG một chiều
- KHÔNG mâu thuẫn: lượt này nói về chiều mà phần đã ghi nhận còn TRỐNG

Chỉ báo MỘT mâu thuẫn — chiều nào lệch rõ nhất. Không chắc thì để rỗng, thà bỏ sót còn hơn hỏi lại oan người đang tả rõ thêm.`;

interface Ca {
  ten: string;
  slotsCu: Partial<Record<Dim, string>>;
  loiMoi: string;
  /** null = KHÔNG được báo mâu thuẫn; tên chiều = phải báo đúng chiều đó. */
  mongDoi: Dim | null;
}

/**
 * 12 ca: 6 ca PHẢI bắt (sửa lời), 6 ca KHÔNG được bắt (tả rõ thêm / chiều khác).
 *
 * Ca âm tính quan trọng ngang ca dương tính: báo oan thì bot hỏi lại giữa hai cụm
 * người dùng không hề mâu thuẫn, họ bấm bừa rồi slot sai.
 */
const CAC_CA: Ca[] = [
  // ─── PHẢI BẮT ĐƯỢC ───
  {
    ten: 'Sửa hình dạng: thoi → tròn',
    slotsCu: { hinhDang: 'hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt' },
    loiMoi: 'à mà tôi nhìn lại thấy nó tròn tròn như hạt vừng chứ không nhọn',
    mongDoi: 'hinhDang',
  },
  {
    ten: 'Sửa vị trí: mép lá → giữa phiến lá',
    slotsCu: { viTri: 'mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá' },
    loiMoi: 'không phải mép đâu, vết nằm giữa phiến lá cách xa mép',
    mongDoi: 'viTri',
  },
  {
    ten: 'Sửa màu: nâu → xám trắng',
    slotsCu: { mauSac: 'màu nâu thẫm hoặc mảng nâu đen trên vỏ hạt' },
    loiMoi: 'giữa vết nó xám trắng chứ không nâu',
    mongDoi: 'mauSac',
  },
  {
    ten: 'Sửa giai đoạn: đẻ nhánh → sắp gặt',
    slotsCu: { giaiDoan: 'lúa còn non đang đẻ nhánh rộ, chưa làm đòng' },
    loiMoi: 'ơ nhầm, ruộng tôi sắp gặt rồi, lúa già hết rồi',
    mongDoi: 'giaiDoan',
  },
  {
    ten: 'Sửa phân bố: rải rác → liền mảng',
    slotsCu: { phanBo: 'rải rác riêng lẻ, mỗi vết tách rời độc lập, mật số rất nhiều' },
    loiMoi: 'các vết dính liền nhau thành mảng lớn chứ không tách rời',
    mongDoi: 'phanBo',
  },
  {
    ten: 'Sửa lời có nhiều chiều, chỉ 1 chiều mâu thuẫn',
    slotsCu: {
      hinhDang: 'hình thoi điển hình, hai đầu nhọn',
      mauSac: 'viền ngoài màu nâu và tâm giữa vết màu xám tro',
    },
    loiMoi: 'vết nó là sọc dài chạy dọc lá, màu vẫn xám tro viền nâu như tôi nói',
    mongDoi: 'hinhDang',
  },

  // ─── KHÔNG ĐƯỢC BÁO ───
  {
    ten: 'Tả rõ thêm hình dạng',
    slotsCu: { hinhDang: 'hình thoi' },
    loiMoi: 'vết hình thoi đó, hai đầu nó nhọn thuôn lại',
    mongDoi: null,
  },
  {
    ten: 'Tả rõ thêm màu',
    slotsCu: { mauSac: 'màu nâu' },
    loiMoi: 'màu nâu nhạt, xung quanh có quầng vàng bao quanh',
    mongDoi: null,
  },
  {
    ten: 'Nói chiều KHÁC hoàn toàn',
    slotsCu: { hinhDang: 'hình thoi hai đầu nhọn' },
    loiMoi: 'lúa nhà tôi đang làm đòng sắp trỗ',
    mongDoi: null,
  },
  {
    ten: 'Chiều mới, slot cũ trống ở chiều đó',
    slotsCu: { viTri: 'giữa phiến lá' },
    loiMoi: 'vết nó tròn tròn như hạt vừng',
    mongDoi: null,
  },
  {
    ten: 'Nhắc lại y hệt lời cũ',
    slotsCu: { phanBo: 'rải rác riêng lẻ, mỗi vết tách rời độc lập' },
    loiMoi: 'các vết rải rác riêng lẻ, tách rời nhau',
    mongDoi: null,
  },
  {
    ten: 'Lượt đầu, chưa có slot nào',
    slotsCu: {},
    loiMoi: 'lá lúa có vết hình thoi, giữa xám trắng viền nâu',
    mongDoi: null,
  },
];

function tomTatSlots(slots: Partial<Record<Dim, string>>): string {
  const dong = DIMS.map((d) => (slots[d] ? `- ${d}: ${slots[d]}` : null)).filter(
    Boolean,
  );
  if (dong.length === 0) return '';
  return `[TRIỆU CHỨNG ĐÃ GHI NHẬN ở các lượt trước]\n${dong.join('\n')}`;
}

/**
 * Xoay vòng key khi gặp 429, giống GeminiKeysService.
 *
 * Đọc ĐÚNG quy ước của service: GEMINI_API_KEY (chính) → GEMINI_API_KEY-V1..V5
 * (dự phòng). Script cũ chỉ đọc biến đầu nên chết trong khi app vẫn chạy bằng -V1.
 */
function taoRunner(): (
  fn: (ai: GoogleGenAI) => Promise<any>,
) => Promise<any> {
  const tenBien = [
    'GEMINI_API_KEY',
    ...Array.from({ length: 5 }, (_, i) => `GEMINI_API_KEY-V${i + 1}`),
  ];
  const keys = tenBien
    .map((ten) => ({ ten, key: process.env[ten]?.trim() }))
    .filter((k): k is { ten: string; key: string } => !!k.key);

  if (keys.length === 0) throw new Error('Thiếu GEMINI_API_KEY trong .env');
  console.log(`Đã nạp ${keys.length} key: ${keys.map((k) => k.ten).join(', ')}\n`);

  let idx = 0;
  return async (fn) => {
    for (let thu = 0; thu < keys.length; thu++) {
      try {
        return await fn(new GoogleGenAI({ apiKey: keys[idx].key }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = (err as { status?: number })?.status;
        const hetQuota =
          status === 429 ||
          status === 503 ||
          msg.includes('429') ||
          msg.includes('RESOURCE_EXHAUSTED');
        if (!hetQuota) throw err;
        console.log(`   (${keys[idx].ten} hết quota → đổi key)`);
        idx = (idx + 1) % keys.length;
      }
    }
    throw new Error(
      `Cả ${keys.length} key đều hết quota. Quota free tier tính theo NGÀY — ` +
        'đợi reset rồi chạy lại, hoặc thêm GEMINI_API_KEY-V2 vào .env.',
    );
  };
}

async function main() {
  const run = taoRunner();

  console.log(`Đo khả năng Gemini bắt mâu thuẫn — ${CAC_CA.length} ca\n`);

  let batDung = 0;
  let boSot = 0;
  let baoOan = 0;
  let saiChieu = 0;

  for (const ca of CAC_CA) {
    const contents: { role: string; parts: { text: string }[] }[] = [];
    const tomTat = tomTatSlots(ca.slotsCu);
    if (tomTat) contents.push({ role: 'user', parts: [{ text: tomTat }] });
    contents.push({ role: 'user', parts: [{ text: ca.loiMoi }] });

    const res = await run((ai) =>
      ai.models.generateContent({
        model: MODEL,
        contents,
        config: {
          systemInstruction: INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              intent: { type: Type.STRING },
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
              ...DIMS,
              'mauThuanChieu',
              'mauThuanCumCu',
              'mauThuanCumMoi',
            ],
          },
        },
      }),
    );

    const parsed = JSON.parse((res.text ?? '{}').trim()) as {
      mauThuanChieu?: string;
      mauThuanCumCu?: string;
      mauThuanCumMoi?: string;
    };

    const chieuBao = (parsed.mauThuanChieu ?? '').trim();
    const cumCuBao = (parsed.mauThuanCumCu ?? '').trim();

    // Áp cùng luật kiểm chứng như ChatbotService.docMauThuan.
    const hopLe =
      !!chieuBao &&
      DIMS.includes(chieuBao as Dim) &&
      !!ca.slotsCu[chieuBao as Dim];

    let ketQua: string;
    if (ca.mongDoi === null) {
      if (!hopLe) {
        ketQua = 'ĐÚNG (không báo)';
        batDung++;
      } else {
        ketQua = `BÁO OAN → ${chieuBao}`;
        baoOan++;
      }
    } else {
      if (!hopLe) {
        ketQua = 'BỎ SÓT';
        boSot++;
      } else if (chieuBao === ca.mongDoi) {
        ketQua = `ĐÚNG (${chieuBao})`;
        batDung++;
      } else {
        ketQua = `SAI CHIỀU → báo ${chieuBao}, mong ${ca.mongDoi}`;
        saiChieu++;
      }
    }

    console.log(`${ketQua.startsWith('ĐÚNG') ? '✓' : '✗'} ${ca.ten}`);
    console.log(`   ${ketQua}`);
    if (hopLe) {
      // Cụm cũ LLM chép có khớp slot thật không — lệch thì `docMauThuan` vẫn chạy
      // được (nó lấy cụm cũ từ slot) nhưng chứng tỏ LLM đọc phần tóm tắt không kỹ.
      const cumThat = ca.slotsCu[chieuBao as Dim] ?? '';
      const khop = cumCuBao.toLowerCase() === cumThat.toLowerCase();
      console.log(`   cụm cũ LLM chép: ${khop ? 'khớp slot' : `LỆCH → "${cumCuBao}"`}`);
    }
    console.log();

    await sleep(SLEEP_MS);
  }

  const tong = CAC_CA.length;
  console.log('─'.repeat(60));
  console.log(`Đúng:      ${batDung}/${tong}`);
  console.log(`Bỏ sót:    ${boSot}   (mâu thuẫn thật mà không báo → bot âm thầm ghi đè)`);
  console.log(`Báo oan:   ${baoOan}   (hỏi lại khi người dùng chỉ tả rõ thêm)`);
  console.log(`Sai chiều: ${saiChieu}`);
  console.log('─'.repeat(60));
  console.log(
    boSot + baoOan + saiChieu === 0
      ? 'Đạt — LLM soát mâu thuẫn tin được, giữ bản này.'
      : 'Chưa đạt — cân nhắc thêm ví dụ vào prompt hoặc quay lại đo bằng cosine.',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
