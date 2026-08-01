import 'dotenv/config';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import {
  CHOICE_PREFIX,
  parseChoiceQuery,
} from '../src/chatbot/diagnosis-flow';

/**
 * Script KIỂM (không gọi API, không đụng DB): xác nhận phiên chẩn đoán RESET sau
 * khi bot đã chốt bệnh.
 *
 * Vì sao cần: state (slot + chiều đã hỏi + số lượt) nằm trong ký tự ẩn ở cuối câu
 * bot. Nếu tìm state bằng cách quét ngược CẢ hội thoại thì người dùng hỏi bệnh MỚI
 * sau khi đã chốt vẫn bị nhặt lại slot của phiên cũ → gộp triệu chứng hai cây lúa
 * khác nhau vào một lần chẩn đoán.
 *
 * Chốt chặn: chỉ câu hỏi thêm / gỡ mâu thuẫn mới mang state; câu chốt bệnh và câu
 * bung thẻ thì KHÔNG. Nên "câu bot cuối không có state" = phiên trước đã xong.
 *
 * Gọi hàm private qua `any` — đây là script đo, không phải mã chạy thật.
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

// Chỉ dùng encodeState/decodeState/phienDangDo — không chạm DB hay Gemini nên
// dựng service với dependency rỗng là đủ.
const svc = new (ChatbotService as any)(
  { enabled: true, run: async () => ({}) },
  { get: () => undefined },
  { enabled: false },
  {},
  {},
  {},
  {},
  {},
) as any;

/** Dấu KẾT THÚC PHIÊN nhúng trong câu chốt bệnh — phải khớp SESSION_END_MARKER. */
const END = '⁡';

const STATE_DANG_DO = {
  slots: { viTri: ['trên lá'], hinhDang: ['hình thoi'] },
  askedDims: ['hinhDang'],
  turnCount: 1,
};

function main() {
  console.log('\n=== 1. Đang hỏi dở → GIỮ state ===');
  {
    const messages = [
      { role: 'user', content: 'lá lúa có đốm' },
      {
        role: 'assistant',
        content: 'Vết bệnh có màu như thế nào?' + svc.encodeState(STATE_DANG_DO),
      },
      { role: 'user', content: 'giữa xám tro viền nâu' },
    ];

    const st = svc.phienDangDo(messages);
    kiem('nhận ra phiên đang dở', st !== null, String(st));
    kiem(
      'giữ nguyên slot đã tích lũy',
      st?.slots?.hinhDang?.[0] === 'hình thoi',
      JSON.stringify(st?.slots),
    );
    kiem('giữ nguyên số lượt', st?.turnCount === 1, `${st?.turnCount}`);
  }

  console.log('\n=== 2. Đã CHỐT BỆNH → reset, hỏi bệnh mới bắt đầu sạch ===');
  {
    // Đúng cảnh người dùng nêu: chốt xong rồi hỏi tiếp về cây lúa khác.
    const messages = [
      { role: 'user', content: 'lá lúa có đốm' },
      {
        role: 'assistant',
        content: 'Vết bệnh có màu như thế nào?' + svc.encodeState(STATE_DANG_DO),
      },
      { role: 'user', content: 'giữa xám tro viền nâu' },
      // Câu chốt bệnh mang DẤU KẾT THÚC PHIÊN.
      { role: 'assistant', content: 'Đây là bệnh Đạo ôn lá. Bạn nên phun...' + END },
      { role: 'user', content: 'còn ruộng bên kia hạt bị lép thì sao' },
    ];

    const st = svc.phienDangDo(messages);
    kiem(
      'phiên cũ KHÔNG còn được nhặt lại',
      st === null,
      JSON.stringify(st),
    );
  }

  console.log('\n=== 2b. Câu chốt KHÔNG quay lại messages → vẫn phải reset ===');
  {
    // LỖI ĐÃ GẶP THẬT (ảnh 2026-07-31): nhánh chốt bệnh trả cả thẻ chẩn đoán lẫn
    // text nên FE render nhiều bong bóng; câu chốt có thể không vào lại `messages`.
    // Khi đó assistant gần nhất là CÂU HỎI trước đó — vẫn còn state.
    //
    // Trước khi sửa: nhặt lại state cũ (5 chiều, turnCount 5) → max_turns → bung thẻ.
    const stateGanChot = {
      slots: {
        viTri: ['trên phiến lá'],
        hinhDang: ['hình thoi'],
        mauSac: ['xám tro'],
        phanBo: ['rải rác'],
      },
      askedDims: ['viTri', 'hinhDang', 'mauSac', 'phanBo'],
      turnCount: 4,
    };

    const messages = [
      { role: 'user', content: 'lá lúa có vết hình thoi' },
      {
        role: 'assistant',
        content:
          'Ruộng lúa nhà mình đang ở giai đoạn nào?' + svc.encodeState(stateGanChot),
      },
      { role: 'user', content: 'Đẻ nhánh — lúa còn non, chưa có đòng' },
      // Bot ĐÃ chốt bệnh, nhưng bong bóng chốt không quay lại messages.
      { role: 'user', content: 'Ban đầu vết bệnh chỉ là chấm nhỏ màu xanh nhạt' },
    ];

    // Câu hỏi cũ vẫn còn state nên phiên coi như đang dở — đúng, vì bot KHÔNG hề
    // gửi dấu kết thúc trong hội thoại này. Ca này ghi lại để thấy giới hạn: dấu
    // kết thúc chỉ cứu được khi câu chốt CÓ quay lại messages.
    const st = svc.phienDangDo(messages);
    kiem(
      'ĐÃ BIẾT: mất hẳn bong bóng chốt thì vẫn nhặt state cũ (FE phải gửi lại nó)',
      st !== null,
      JSON.stringify(st),
    );
  }

  console.log('\n=== 2c. Bong bóng PHỤ (thẻ bệnh/thuốc) đứng sau câu chốt ===');
  {
    // Lượt chốt bệnh trả cả thẻ chẩn đoán lẫn text, FE có thể gửi lại thành nhiều
    // assistant message — trong đó bong bóng thẻ KHÔNG có chữ. Quét ngược phải bỏ
    // qua chúng để tới câu text mang dấu kết thúc.
    const messages = [
      { role: 'user', content: 'lá lúa có đốm' },
      {
        role: 'assistant',
        content: 'Vết bệnh có màu như thế nào?' + svc.encodeState(STATE_DANG_DO),
      },
      { role: 'user', content: 'giữa xám tro viền nâu' },
      { role: 'assistant', content: 'Đây là bệnh Đạo ôn lá...' + END },
      { role: 'assistant', content: '' }, // bong bóng thẻ bệnh
      { role: 'assistant', content: '   ' }, // bong bóng thẻ thuốc
      { role: 'user', content: 'ruộng bên kia hạt bị lép' },
    ];

    kiem(
      'bỏ qua bong bóng rỗng, vẫn thấy dấu kết thúc',
      svc.phienDangDo(messages) === null,
      JSON.stringify(svc.phienDangDo(messages)),
    );
  }

  console.log('\n=== 3. Thẻ bệnh do NHÁNH ẢNH bung ra → không có state, là phiên mới ===');
  {
    // Nhánh chẩn đoán qua ẢNH cũng bung thẻ bệnh nhưng KHÔNG kèm state (nó không
    // chạy vòng hỏi-thêm theo chiều). Câu đó phải được coi là hết phiên.
    // Thẻ do nhánh TRIỆU CHỨNG bung ra thì CÓ state — xem ca 7.
    const messages = [
      { role: 'user', content: '[ảnh lá lúa]' },
      {
        role: 'assistant',
        content: 'Mình chưa dám kết luận chắc chắn. Ảnh có đặc điểm gần với...',
      },
      { role: 'user', content: 'lúa nhà tui bông bị đen' },
    ];

    kiem(
      'thẻ không mang state → coi là hết phiên',
      svc.phienDangDo(messages) === null,
    );
  }

  console.log('\n=== 4. Xen câu KHÁC NHÁNH giữa chừng → không nhặt lại state cũ ===');
  {
    // Người dùng bỏ dở phiên chẩn đoán, quay sang hỏi kỹ thuật, rồi mới tả bệnh.
    // Slot của phiên bỏ dở KHÔNG được dùng cho phiên mới.
    const messages = [
      { role: 'user', content: 'lá có đốm' },
      {
        role: 'assistant',
        content: 'Vết bệnh có màu gì?' + svc.encodeState(STATE_DANG_DO),
      },
      { role: 'user', content: 'bón phân gì cho lúa đẻ nhánh?' },
      { role: 'assistant', content: 'Giai đoạn đẻ nhánh bạn nên bón...' },
      { role: 'user', content: 'bông lúa nhà tui bị lép' },
    ];

    kiem(
      'câu bot cuối là nhánh kỹ thuật → phiên chẩn đoán cũ bị bỏ',
      svc.phienDangDo(messages) === null,
    );
  }

  console.log('\n=== 4b. Bung thẻ → CHỌN thẻ → chốt bệnh → hỏi bệnh mới ===');
  {
    // Cảnh dài nhất mà state vẫn phải sạch: bot bung thẻ (câu này CÓ state), người
    // dùng bấm thẻ, bot chốt bệnh (câu này KHÔNG state), rồi họ hỏi bệnh khác.
    //
    // Chốt chặn là câu bot GẦN NHẤT — câu chốt bệnh — không mang state. Câu bung
    // thẻ có state nằm trước đó KHÔNG được quét ngược tới.
    const stateDayDu = {
      slots: { viTri: ['trên lá'], hinhDang: ['hình thoi'] },
      askedDims: ['hinhDang'],
      turnCount: 4,
    };

    const messages = [
      { role: 'user', content: 'lá có đốm' },
      {
        role: 'assistant',
        content: 'Khớp với nhiều bệnh gần giống nhau...' + svc.encodeState(stateDayDu),
      },
      { role: 'user', content: CHOICE_PREFIX + 'Đạo ôn lá' },
      { role: 'assistant', content: 'Đây là bệnh Đạo ôn lá. Bạn nên phun...' + END },
      { role: 'user', content: 'còn ruộng bên kia hạt bị lép thì sao' },
    ];

    kiem(
      'chốt bệnh sau khi chọn thẻ → phiên vẫn reset sạch',
      svc.phienDangDo(messages) === null,
      JSON.stringify(svc.phienDangDo(messages)),
    );
  }

  console.log('\n=== 5. Lượt đầu tiên → không có phiên nào ===');
  {
    kiem(
      'chưa có câu bot nào → null',
      svc.phienDangDo([{ role: 'user', content: 'lúa bị gì vậy' }]) === null,
    );
  }

  console.log('\n=== 6. Marker hỏng (FE cắt ký tự ẩn) → coi như phiên mới ===');
  {
    const messages = [
      { role: 'user', content: 'lá có đốm' },
      // Mất ký tự zero-width (copy-paste, FE strip...) → không vỡ lượt.
      { role: 'assistant', content: 'Vết bệnh có màu như thế nào?' },
      { role: 'user', content: 'xám tro' },
    ];
    kiem('mất marker thì quay về phiên mới, không vỡ', svc.phienDangDo(messages) === null);
  }

  console.log('\n=== 7. Bung thẻ nhưng người dùng TẢ THÊM → giữ được thông tin cũ ===');
  {
    // Hỏi hết chiều rồi mà vẫn chưa chốt → bung thẻ. Người dùng không chọn thẻ nào
    // mà tả thêm ("à quên, còn có quầng vàng nữa"). Thẻ bệnh giờ MANG state nên lời
    // tả đó được cộng vào slot cũ, bot chấm lại trên thông tin đầy đủ hơn — thay vì
    // coi là phiên mới và hỏi lại từ đầu.
    const stateDayDu = {
      slots: {
        viTri: ['trên lá'],
        hinhDang: ['hình thoi'],
        mauSac: ['xám tro'],
        phanBo: ['rải rác'],
        giaiDoan: ['đẻ nhánh'],
      },
      askedDims: ['hinhDang', 'mauSac', 'phanBo', 'giaiDoan'],
      turnCount: 4,
    };

    const messages = [
      { role: 'user', content: 'lá có đốm' },
      {
        role: 'assistant',
        content:
          'Các dấu hiệu bạn tả khớp với nhiều bệnh gần giống nhau...' +
          svc.encodeState(stateDayDu),
      },
      { role: 'user', content: 'à quên, xung quanh vết còn có quầng vàng nữa' },
    ];

    const st = svc.phienDangDo(messages);
    kiem('thẻ bệnh vẫn mang state → phiên chưa kết thúc', st !== null, String(st));
    kiem(
      'giữ đủ 5 chiều đã tả, không bắt tả lại từ đầu',
      Object.keys(st?.slots ?? {}).length === 5,
      JSON.stringify(Object.keys(st?.slots ?? {})),
    );
    kiem(
      'giữ askedDims để không hỏi lại chiều đã hỏi',
      st?.askedDims?.length === 4,
      JSON.stringify(st?.askedDims),
    );
    kiem(
      'turnCount tiếp tục tăng → trần lượt vẫn chặn được',
      st?.turnCount === 4,
      `${st?.turnCount}`,
    );
  }

  console.log('\n=== 8. Chọn THẺ BỆNH → reset, không trộn với slot cũ ===');
  {
    // Chọn thẻ nghĩa là "đúng bệnh này", KHÁC hẳn tả thêm. Nếu để mô tả của thẻ
    // cộng dồn vào slot cũ thì thành trộn đặc trưng bệnh vừa chọn với triệu chứng
    // đã tả → chấm điểm ra kết quả khác.
    const cauThe = `${CHOICE_PREFIX}trên phiến lá, hình thoi, viền nâu giữa màu xám tro`;

    kiem('nhận ra câu do bấm thẻ bệnh', parseChoiceQuery(cauThe) !== null, cauThe);
    kiem(
      'cắt tiền tố ra được mô tả sạch',
      parseChoiceQuery(cauThe) ===
        'trên phiến lá, hình thoi, viền nâu giữa màu xám tro',
      `${parseChoiceQuery(cauThe)}`,
    );
    kiem(
      'câu người dùng gõ thường KHÔNG bị nhận nhầm',
      parseChoiceQuery('lá lúa có đốm nâu') === null,
    );
  }

  console.log(`\n${dung === tong ? XANH : DO}${dung}/${tong} kiểm tra đạt${HET}\n`);
  process.exit(dung === tong ? 0 : 1);
}

main();
