import 'dotenv/config';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { CHOICE_PREFIX } from '../src/chatbot/diagnosis-flow';

/**
 * Script KIỂM (không đụng DB thật, không gọi Gemini): xác nhận BẤM THẺ BỆNH trả
 * THẲNG bệnh đó, không chẩn đoán lại.
 *
 * Vì sao cần: trước đây thẻ gửi lên mô tả 3 chiều rồi hệ thống chạy lại cả vòng
 * trích slot → chấm điểm → decideNext. Vòng đó có thể HỎI TIẾP (mô tả 3 chiều thì
 * giaiDoan/phanBo vẫn trống) hoặc chốt ra BỆNH KHÁC cái người dùng vừa bấm.
 *
 * Chốt chặn ở đây là ĐẾM SỐ LẦN GỌI: Gemini và chấm điểm theo chiều phải bằng 0.
 * Nếu ai đó lỡ nối lại nhánh chẩn đoán cho ca bấm thẻ thì bộ đếm lộ ra ngay.
 *
 * Chạy (từ backend/):  npx ts-node scripts/_verify-choice-direct.ts
 */

const HET = '\x1b[0m';
const XANH = '\x1b[32m';
const DO = '\x1b[31m';

let dung = 0;
let tong = 0;

function kiem(ten: string, dieuKien: boolean, thucTe = '') {
  tong++;
  if (dieuKien) {
    dung++;
    console.log(`  ${XANH}✓${HET} ${ten}`);
  } else {
    console.log(`  ${DO}✗${HET} ${ten}${thucTe ? `\n      thực tế: ${thucTe}` : ''}`);
  }
}

/** Bệnh giả lập trong DB — chỉ cần các trường replyChosenDisease đọc tới. */
const BENH = {
  slug: 'dao-on-la',
  name: 'Đạo ôn lá',
  description: 'Bệnh do nấm Pyricularia oryzae gây ra trên lá lúa.',
  images: [{ url: 'https://example.test/dao-on-la.jpg' }],
  recommendedProductIds: [],
  isActive: true,
};

// Bộ đếm — bất kỳ lần gọi nào cũng là dấu hiệu còn chẩn đoán lại.
let soLanGemini = 0;
let soLanChamDiem = 0;

// Thứ tự tham số phải khớp constructor của ChatbotService.
const svc = new (ChatbotService as any)(
  // geminiKeys: `enabled` phải true, nếu không `chat()` ném ServiceUnavailable trước.
  { enabled: true, run: async () => { soLanGemini++; return {}; } },
  // configService
  { get: () => undefined },
  // embeddingService
  { enabled: false },
  // techniquesService
  {},
  // diseasePredictionService
  { enabled: false },
  // dimScoringService — gọi tới đây là SAI.
  {
    scoreDiseases: async () => { soLanChamDiem++; return []; },
    rankDiscriminativeDims: async () => { soLanChamDiem++; return []; },
    findConflict: () => { soLanChamDiem++; return null; },
  },
  // diseasesRepository — chỉ trả bệnh khi hỏi đúng slug.
  {
    find: async ({ where }: any) =>
      where?.slug?.$in?.includes(BENH.slug) ? [BENH] : [],
  },
  // productsRepository
  { find: async () => [] },
) as any;

async function main() {
  console.log('\n=== 1. Bấm thẻ giữa phiên đang dở → trả thẳng bệnh đã chọn ===');
  {
    // Cảnh thật: bot bung thẻ (câu này MANG state để người dùng còn tả thêm được),
    // người dùng bấm một thẻ. State cũ phải bị bỏ qua hoàn toàn.
    const stateDangDo = {
      slots: { viTri: ['trên lá'], hinhDang: ['hình thoi'] },
      askedDims: ['hinhDang'],
      turnCount: 3,
    };

    const messages = [
      { role: 'user', content: 'lá có đốm' },
      {
        role: 'assistant',
        content:
          'Khớp với nhiều bệnh gần giống nhau...' + svc.encodeState(stateDangDo),
      },
      { role: 'user', content: CHOICE_PREFIX + BENH.slug },
    ];

    const res = await svc.chat(messages);

    kiem('chốt đúng bệnh vừa bấm', res.diagnosis?.disease === BENH.name, JSON.stringify(res.diagnosis));
    kiem('KHÔNG hỏi thêm chiều nào nữa', !res.symptomOptions?.length, JSON.stringify(res.symptomOptions));
    kiem('KHÔNG bung lại thẻ bệnh', !res.diseaseChoices?.length, JSON.stringify(res.diseaseChoices));
    kiem('không gọi Gemini lần nào', soLanGemini === 0, `${soLanGemini} lần`);
    kiem('không chấm điểm theo chiều lần nào', soLanChamDiem === 0, `${soLanChamDiem} lần`);
    kiem('tên bệnh có trong câu trả lời', res.reply.includes(BENH.name), res.reply);
    kiem('không lọt tiền tố __benh__ vào câu trả lời', !res.reply.includes(CHOICE_PREFIX), res.reply);
    kiem(
      'đánh dấu KẾT THÚC PHIÊN → lượt sau bắt đầu sạch',
      svc.phienDangDo([...messages, { role: 'assistant', content: res.reply }]) === null,
    );
  }

  console.log('\n=== 2. Thẻ trỏ tới slug không còn trong DB → không bịa bệnh ===');
  {
    const res = await svc.chat([
      { role: 'user', content: CHOICE_PREFIX + 'benh-da-bi-xoa' },
    ]);

    kiem('không trả thẻ chẩn đoán nào', !res.diagnosis, JSON.stringify(res.diagnosis));
    kiem('quay về mời tả lại triệu chứng', res.reply.includes('tả rõ thêm'), res.reply);
  }

  console.log(`\n${dung === tong ? XANH : DO}${dung}/${tong} kiểm tra đạt${HET}\n`);
  process.exit(dung === tong ? 0 : 1);
}

void main();
