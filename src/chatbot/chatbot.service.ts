import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { ObjectId } from 'mongodb';
import { GoogleGenAI, Type } from '@google/genai';
import {
  GeminiKeysService,
  isQuotaError,
} from '../common/gemini/gemini-keys.service';
import { ChatMessageDto } from './dto/chat.dto';
import { Disease } from '../diseases/entities/disease.entity';
import { Product } from '../products/entities/product.entity';
import { ProductsService } from '../products/products.service';
import {
  EmbeddingService,
  EMBEDDING_DIM,
} from '../common/embedding/embedding.service';
import { TechniquesService } from '../techniques/techniques.service';
import {
  DiseasePredictionService,
  EnrichedPrediction,
} from '../diseases/disease-prediction.service';
import {
  DimScoringService,
  SymptomSlots,
  SlotConflict,
} from '../diseases/dim-scoring.service';
import {
  DiseaseDim,
  DISEASE_DIMS,
  DIM_LABEL,
} from '../diseases/entities/disease-dim-chunk.entity';
import {
  DiagnosisState,
  DimOption,
  CHOICE_PREFIX,
  parseChoiceQuery,
  parseResolveValue,
  decideNext,
  mergeSlots,
  filledDims,
  insufficientHint,
  THRESHOLDS,
} from './diagnosis-flow';

// Điểm SÀN (thang Atlas (1+cos)/2, KHÔNG phải cosine thô) để loại câu hỏi mặt
// hàng cửa hàng không bán. Không SP nào vượt ngưỡng → trả câu "chưa tìm thấy sản
// phẩm phù hợp".
//
// Đo ngày 09/08/2026 theo quy trình precision-first trên 2 tập 60 dòng độc lập —
// xem data/threshold/sanpham/README.md. Chọn t_ổn_định (trung điểm cao nguyên
// 0.853–0.856) chứ không lấy mép vực.
//   validation: P 0.967  R 0.967  RÒ 1  SÓT 1   (AUC 0.992)
//   test      : P 0.933  R 0.933  RÒ 2  SÓT 2   (AUC 0.990)
//
// Giá trị cũ 0.8 đặt cảm tính và hỏng nặng: đo ra RÒ 29/30 trên tập test
// (precision 0.508 — ngang đoán bừa), tức gần như mọi câu hỏi mặt hàng không bán
// đều được gợi ý sản phẩm lạc đề.
const PRODUCT_MIN_SCORE = 0.854;

// Khoảng cách điểm tối đa so với SP khớp nhất (top). gemini-embedding dồn điểm
// trong dải hẹp nên SP nhiễu (vd phân bón lọt vào câu hỏi trị bệnh) thường thấp
// hơn top một chút — chỉ giữ SP có điểm >= topScore - GAP để loại nhiễu này.
const PRODUCT_SCORE_GAP = 0.04;

// Số sản phẩm tối đa gợi ý cho một câu hỏi (khớp lưới 2 cột ở frontend).
const PRODUCT_LIMIT = 4;

// (Đã gỡ VECTOR_MIN_SCORE và DISEASE_AMBIGUOUS_GAP cùng nhánh vector search trên
// cả đoạn mô tả. Hai ngưỡng đó đo trên `diseases.embedding` — trường nay không còn.
// Nhánh chẩn đoán hiện chấm theo từng chiều: ngưỡng tương ứng nằm trong
// diagnosis-flow.ts và dim-scoring.service.ts.)

// Ký tự mở đầu khối state ẩn nhúng trong câu trả lời của bot (U+2060 WORD JOINER).
// Chọn ký tự vô hình, không phải khoảng trắng, để không bị trim/thu gọn dọc đường.
const STATE_MARKER_START = '⁠';

/**
 * Dấu KẾT THÚC PHIÊN, nhúng vào câu chốt bệnh (U+2061 FUNCTION APPLICATION).
 *
 * Vì sao cần dấu tường minh thay vì chỉ "không có state": nhánh chốt bệnh trả về
 * cả `diagnosis` (thẻ bệnh) lẫn text, FE render thành nhiều bong bóng. Tùy cách FE
 * dựng lại lịch sử, câu chốt có thể KHÔNG vào `messages` với role assistant — lúc
 * đó assistant gần nhất vẫn là câu hỏi trước đó và nó CÓ state, nên phiên đã chốt
 * bị nhặt lại: người dùng tả bệnh mới thì bot cộng dồn vào slot cũ rồi báo
 * `max_turns` và bung thẻ (lỗi đã gặp thật, 2026-07-31).
 *
 * Có dấu này thì quét ngược gặp nó là biết chắc phiên trước đã xong.
 */
const SESSION_END_MARKER = '⁡';

/**
 * Confidence tối thiểu để CHO PHÉP rời phiên chẩn đoán đang dở (xem
 * dieuKienThoatPhien).
 *
 * Đặt cao (0.9) vì hai loại lỗi ở đây KHÔNG cân nhau: thoát nhầm thì mất cả phiên
 * người dùng đã tả mấy lượt, còn giữ nhầm thì họ chỉ cần hỏi lại một câu. Nên
 * nghiêng hẳn về phía giữ phiên, giống tinh thần precision-first của ngưỡng nhánh
 * kỹ thuật.
 *
 * Chưa quét ngưỡng bằng số đo: điều kiện "không có slot triệu chứng" mới là thứ
 * chặn chính, confidence chỉ là lớp phòng thêm. Muốn chỉnh cho chuẩn thì viết
 * script đo trên bộ câu đổi chủ đề giữa phiên, kiểu các script `_measure-*`.
 */
const MIN_CONFIDENCE_THOAT_PHIEN = 0.9;

// Số bệnh tối đa hiện thành thẻ cho người dùng chọn khi chưa chốt được bệnh.
// 3 là đủ để bao các ứng viên hợp lý mà không biến câu trả lời thành một danh
// sách dài khiến người dùng ngại đọc.
const DISEASE_CHOICE_LIMIT = 3;

/* ─────────────────────────────────────────
   Ngưỡng SÀN cho nhánh ky_thuat — CHỌN BẰNG THRESHOLD SWEEPING, không cảm tính

   Nguồn: scripts/sweep-tech-threshold.ts (2026-08-08). Bài toán NHỊ PHÂN: câu
   hỏi có được trả lời từ tài liệu (in_scope) hay bị từ chối (out_of_scope) —
   khác nhánh trieu_chung vốn phân 6 lớp. Chỉ quét MỘT tham số: margin ở đây vô
   nghĩa vì hai chunk liền kề cùng tài liệu luôn có điểm gần hệt nhau.

   Chọn theo PRECISION-FIRST, không phải argmax F1: chi phí hai loại lỗi lệch
   nhau — một câu lạc đề lọt qua thì Gemini trả lời bằng ngữ cảnh sai (nông dân
   tin và làm theo), còn một câu đúng phạm vi bị chặn chỉ nhận câu fallback.

   Dữ liệu: data/threshold/ky-thuat/tech_validation.csv và tech_test.csv,
   mỗi tập 30 in_scope + 30 out_of_scope.

   Kết quả (kho 34 chunk):
                       P(in)    R(in)    F1(in)   accuracy   RÒ   SÓT
     validation        1.000    0.867    0.929    0.933      0    4
     test (đã khóa)    1.000    0.900    0.947    0.950      0    3
     ngưỡng CŨ 0.7     0.500    1.000    0.667    0.500      30   0   (test)

   Ngưỡng cũ 0.7 để lọt 30/30 câu ngoài phạm vi — precision 0.5 đúng bằng đoán
   bừa. Nguyên nhân: chú thích cũ gọi đây là "ngưỡng cosine" nhưng $vectorSearch
   trả (1+cos)/2, nên 0.7 tương đương cosine 0.4 = nhận tất.

   ⚠️ THANG ĐIỂM LÀ THANG ATLAS (1+cos)/2 ∈ [0,1], KHÔNG phải cosine thô.
   ⚠️ NẠP THÊM TÀI LIỆU hoặc đổi CHUNK_SIZE là phân bố điểm đổi → phải quét lại:
      npx ts-node scripts/sweep-tech-threshold.ts --rescore
   ⚠️ HẠN CHẾ: tập âm chỉ gồm câu đúng miền lúa mà tài liệu không có (hard
      negative khó nhất), chưa thử với câu bị router định tuyến nhầm.
───────────────────────────────────────── */
const TECHNIQUE_MIN_SCORE = 0.865;

// Số đoạn tài liệu tối đa lấy làm context cho Gemini ở nhánh ky_thuat.
const TECHNIQUE_LIMIT = 3;

// Trước đây nhánh ảnh dùng ngưỡng cứng IMAGE_CONF_MIN = 0.5 để quyết định có
// khẳng định bệnh hay không. Ngưỡng đó nay đã bỏ: ml-service tự quyết bằng 3 tín
// hiệu (xác suất hiệu chỉnh + energy + khoảng cách đặc trưng) với ngưỡng đo từ
// tập validation, và trả về `status`. Giữ thêm ngưỡng ở đây sẽ thành kiểm tra hai
// lần bằng hai tiêu chí khác nhau. Xem ml-service/app/ood.py.

const MODEL = 'gemini-3.1-flash-lite';

// 5 nhóm intent mà chatbot phân loại câu hỏi người dùng vào.
export const INTENTS = [
  'ky_thuat',
  'trieu_chung',
  'san_pham',
  'so_sanh',
  'don_hang',
  'khac',
] as const;
export type Intent = (typeof INTENTS)[number];

// Map mỗi intent → câu thông báo debug (bước này các nhánh chưa xử lý thật).
const INTENT_LABEL: Record<Intent, string> = {
  ky_thuat: '[intent=ky_thuat] Nhánh: Kỹ thuật canh tác lúa',
  trieu_chung: '[intent=trieu_chung] Nhánh: Chẩn đoán bệnh qua triệu chứng',
  san_pham: '[intent=san_pham] Nhánh: Tìm sản phẩm',
  so_sanh: '[intent=so_sanh] Nhánh: So sánh / tư vấn chọn sản phẩm',
  don_hang: '[intent=don_hang] Nhánh: Đơn hàng / giỏ hàng',
  khac: '[intent=khac] Nhánh: Chào hỏi / ngoài phạm vi',
};

// Hướng dẫn Gemini phân loại câu hỏi vào đúng 1 trong 6 nhóm.
// Export để script đo (scripts/_measure-intent-thuoc.ts) chấm đúng prompt đang
// chạy — chép tay sang script thì sửa prompt xong số đo vẫn của bản cũ.
export const CLASSIFY_INSTRUCTION = `Bạn là bộ phân loại ý định (intent) cho chatbot nông nghiệp TP Agri (chuyên về cây lúa).
Nhiệm vụ: đọc cuộc hội thoại và phân loại TIN NHẮN MỚI NHẤT của người dùng vào ĐÚNG MỘT nhóm dưới đây.
Dùng các tin nhắn trước đó làm ngữ cảnh khi tin mới nhất quá ngắn hoặc nối tiếp ý trước (vd "loại nào tốt hơn?", "vậy bón bao nhiêu?").

Sáu nhóm:
- ky_thuat: hỏi CÁCH LÀM / quy trình kỹ thuật canh tác lúa (làm đất, chọn giống, ngâm ủ, gieo sạ, bón phân, tưới/quản lý nước, làm cỏ, phòng trừ sâu bệnh nói chung, thu hoạch, bảo quản, mùa vụ, liều lượng/thời điểm...).
- trieu_chung: người dùng MÔ TẢ dấu hiệu bất thường trên cây lúa và muốn biết ĐÓ LÀ BỆNH GÌ (vd "lá có đốm nâu", "cây bị vàng lá lụi dần", "thân thối nhũn"). Trọng tâm là CHẨN ĐOÁN, chưa hỏi mua.
- san_pham: người dùng muốn TÌM/MUA sản phẩm cụ thể (thuốc, phân bón) — hỏi giá, công dụng, còn hàng, "có loại nào trị...", "tư vấn phân bón". CŨNG thuộc nhóm này khi hỏi CHI TIẾT về một sản phẩm ĐÃ GỌI ĐÚNG TÊN (cách dùng, liều lượng, thành phần, pha bao nhiêu) — vd "paramax 400sc dùng như nào", "angate 75wp pha tỉ lệ bao nhiêu".
- so_sanh: người dùng muốn SO SÁNH các sản phẩm với nhau hoặc hỏi NÊN CHỌN cái nào trong số các sản phẩm đã được gợi ý trước đó (vd "so sánh 2 loại này", "loại nào tốt hơn", "nên mua cái nào", "khác nhau chỗ nào"). Trọng tâm là LỰA CHỌN giữa các sản phẩm ĐÃ BIẾT, không phải tìm sản phẩm mới.
- don_hang: hỏi về ĐƠN HÀNG hoặc GIỎ HÀNG của chính người dùng (trạng thái giao, đã mua gì, mã đơn, giỏ hàng).
- khac: chào hỏi, cảm ơn, tạm biệt, xin gặp nhân viên, hoặc câu NGOÀI phạm vi cây lúa / dịch vụ TP Agri.

Quy tắc ưu tiên khi câu CHỒNG nhiều nhóm (xét từ trên xuống, gặp điều kiện đúng trước thì chọn ngay):
1. Nếu hỏi về đơn/giỏ hàng của bản thân → don_hang.
2. Nếu SO SÁNH / hỏi NÊN CHỌN cái nào giữa các sản phẩm (thường nối tiếp sau khi đã gợi ý sản phẩm) → so_sanh.
3. Nếu người dùng MÔ TẢ DẤU HIỆU trên ruộng mà KHÔNG gọi tên bệnh nào → trieu_chung, KỂ CẢ khi trong cùng câu có hỏi thuốc ("dùng thuốc gì", "trị bằng gì", "mua thuốc nào"). Tả dấu hiệu tức là CHƯA BIẾT bệnh gì; phải chẩn đoán ra bệnh rồi mới kê được thuốc, kê thuốc khi chưa biết bệnh là kê sai.
4. Nếu có ý ĐỊNH MUA hoặc HỎI THUỐC/PHÂN cụ thể mà KHÔNG kèm mô tả dấu hiệu — người dùng gọi TÊN BỆNH ("có thuốc nào trị đạo ôn"), gọi TÊN SẢN PHẨM, tên DỊCH HẠI (sâu, rầy, ốc...), hoặc hỏi chung chung → san_pham.
5. Nếu hỏi cách làm/quy trình kỹ thuật → ky_thuat.
6. Còn lại → khac.

Phân biệt dễ nhầm:
- "Lúa bị đốm nâu là bệnh gì?" → trieu_chung (nhờ đoán bệnh).
- "Có thuốc nào trị đốm nâu không?" → san_pham (gọi TÊN BỆNH, không tả dấu hiệu).
- "Lá lúa có vết loang lổ vằn da hổ ở bẹ, dùng thuốc gì?" → trieu_chung, KHÔNG phải san_pham dù có chữ "thuốc": người dùng TẢ DẤU HIỆU chứ không gọi tên bệnh nào, phải đoán ra bệnh trước đã.
  Ranh giới giữa hai nhóm khi câu có hỏi thuốc: người dùng GỌI TÊN bệnh/sản phẩm/dịch hại (→ san_pham) hay TẢ DẤU HIỆU nhìn thấy trên ruộng (→ trieu_chung).
- "Trong các loại trên thì nên chọn cái nào?" → so_sanh (chọn giữa SP đã gợi ý).
- "Loại nào tốt hơn?" / "So sánh giúp tôi 2 cái này" → so_sanh.
- "Bón phân cho lúa giai đoạn đẻ nhánh thế nào?" → ky_thuat (hỏi cách làm), KHÔNG phải san_pham dù có chữ "phân".
- "Paramax 400SC sử dụng như nào?" → san_pham (hỏi cách dùng một SP CÓ TÊN — thông tin nằm ở hồ sơ sản phẩm), KHÔNG phải ky_thuat dù có chữ "sử dụng".
- "Phun thuốc trừ sâu vào lúc nào là tốt nhất?" → ky_thuat (quy trình chung, không nêu tên SP nào).
  Ranh giới giữa hai nhóm: câu có gọi ĐÚNG TÊN một sản phẩm hay không.

Ví dụ:
- "lúa đang trổ thì bón phân gì, bao nhiêu?" → ky_thuat
- "lá lúa có vết hình thoi màu nâu" → trieu_chung
- "lá lúa có vết hình thoi màu nâu, phun thuốc gì cho hết?" → trieu_chung (tả dấu hiệu, chưa biết bệnh gì → chẩn đoán trước)
- "giá thuốc trị rầy nâu bao nhiêu?" → san_pham
- "ruộng bị ốc cắn phá, có thuốc nào không?" → san_pham (gọi tên dịch hại, không tả dấu hiệu)
- "đơn của tôi giao tới đâu rồi?" → don_hang
- "chào shop" → khac

Trả về JSON gồm: intent (1 trong 5 giá trị trên), confidence (0..1 độ chắc chắn), reason (1 câu tiếng Việt ngắn giải thích vì sao chọn nhóm này), mentionedDisease, 4 trường triệu chứng (viTri, hinhDang, mauSac, phanBo), và 3 trường soát mâu thuẫn (mauThuanChieu, mauThuanCumCu, mauThuanCumMoi).

mentionedDisease: nếu người dùng có NHẮC TÊN một BỆNH cụ thể trên lúa (do nấm/vi khuẩn/virus) thì ghi lại ĐÚNG TÊN NGƯỜI DÙNG GỌI, ở dạng thường gặp.
- CHỈ lấy tên BỆNH. KHÔNG ghi các loài DỊCH HẠI là côn trùng/động vật/cỏ (sâu, rầy, ốc, bọ trĩ, nhện, chuột, cỏ dại...) vào đây — với các loài này để chuỗi rỗng "" (cửa hàng có bán thuốc trị nên cứ để nhánh sản phẩm tự tìm).
- KHÔNG suy đoán tên bệnh từ mô tả triệu chứng — chỉ lấy khi người dùng gọi thẳng TÊN.
- GHI Y NGUYÊN tên người dùng gọi, KỂ CẢ khi đó là bệnh bạn cho là hiếm gặp, tên địa phương, hay bạn không chắc có thật. KHÔNG đổi sang một tên bệnh khác mà bạn thấy "giống hơn". Hệ thống có bước riêng đối chiếu tên này với cơ sở dữ liệu — bạn chỉ việc chép lại.
- Nếu không nhắc tên bệnh nào thì để chuỗi rỗng "".

TRÍCH TRIỆU CHỨNG (chỉ làm khi intent = trieu_chung, các intent khác để 4 mảng rỗng):

PHẠM VI TRÍCH — đọc kỹ trước khi điền 4 chiều:
Chỉ được trích từ TIN NHẮN MỚI NHẤT của người dùng, cộng với phần "[TRIỆU CHỨNG ĐÃ GHI NHẬN ở các lượt trước]" ở đầu hội thoại nếu có.
TUYỆT ĐỐI KHÔNG lấy triệu chứng từ các tin nhắn cũ hơn trong hội thoại. Các lượt trước có thể thuộc một lần chẩn đoán ĐÃ XONG về một cây lúa KHÁC.
Nếu KHÔNG có phần "[TRIỆU CHỨNG ĐÃ GHI NHẬN ở các lượt trước]" ở đầu, nghĩa là đây là lần chẩn đoán MỚI BẮT ĐẦU: chỉ được dùng đúng tin nhắn mới nhất, mọi triệu chứng nói ở phía trên đều phải BỎ QUA hoàn toàn.
Ngữ cảnh của các lượt cũ chỉ dùng để phân loại intent, KHÔNG dùng để điền 4 chiều.
Vd hội thoại trước đã chẩn "cổ bông, khoanh vòng, mỗi bông một vết", nay người dùng gõ "trên lúa có vết bệnh màu trắng viền vàng" và KHÔNG có phần "[TRIỆU CHỨNG ĐÃ GHI NHẬN ở các lượt trước]"
  → CHỈ mauSac = ["màu trắng viền vàng"], viTri = ["trên lúa"], hinhDang = [], phanBo = []
  (SAI nếu điền viTri ["cổ bông"], hinhDang ["khoanh vòng"], phanBo ["mỗi bông một vết"] — đó là lời của lần chẩn đoán trước, người dùng KHÔNG hề nhắc lại)

Tách mô tả của người dùng thành 4 chiều. Mỗi chiều là MẢNG chứa ĐÚNG MỘT chuỗi — gom trọn những gì người dùng nói về chiều đó thành MỘT câu liền mạch:
- viTri: vết bệnh nằm ở đâu trên cây (giữa phiến lá, mép lá, chóp lá, bẹ, cổ bông, vỏ hạt, lá non, lá già...).
- hinhDang: hình dạng vết (hình thoi, hai đầu nhọn, đốm tròn, bầu dục, như hạt vừng, sọc dài, giọt dầu, vành thắt, mảng loang...).
- mauSac: màu sắc vết (xám tro, xám trắng, viền nâu, nâu nhạt, quầng vàng, bạc trắng, thâm đen, vàng cam...).
- phanBo: các vết phân bố ra sao (rải rác riêng lẻ, từng cái tách rời, liên kết thành mảng, dính vào nhau, liền một vệt dài, rất nhiều vết, khoanh vòng...).

Quy tắc trích (RẤT QUAN TRỌNG):
- CHỈ ghi điều người dùng THỰC SỰ nói. KHÔNG suy diễn, KHÔNG thêm triệu chứng họ không nhắc.
- KHÔNG chẩn đoán bệnh, KHÔNG cho điểm.
- Nếu người dùng chỉ GỌI TÊN bệnh mà không tả dấu hiệu ("lúa bị đốm nâu") → để CẢ 4 MẢNG RỖNG (tên bệnh đã có ở mentionedDisease). Tên bệnh KHÔNG phải là triệu chứng.
- GIỮ NGUYÊN KHỐI: mỗi chiều chỉ MỘT chuỗi, gom hết ý người dùng nói về chiều đó, giữ đúng trật tự và các chữ nối ("lúc đầu", "sau đó", "rồi", "có viền"). KHÔNG băm thành nhiều cụm ngắn.
  Đúng: mauSac = ["màu vàng hoặc xanh xám, sau đó khô trắng"]
  Sai:  mauSac = ["màu vàng", "xanh xám", "khô trắng"]
  Vì sao: "ban đầu màu này, sau đó màu kia" là DIỄN TIẾN của bệnh — băm nhỏ ra thì mất chữ nối, mất trật tự, và mỗi mảnh hai ba chữ không còn chỉ đúng bệnh nào nữa.
- Chuẩn hóa cách nói địa phương về từ phổ thông: "mắt én"/"giống con mắt"/"thuôn hai đầu" → "hình thoi"; "hạt mè" → "hạt vừng"; "cháy bìa lá" → "mép lá".
- Nếu bot vừa hỏi về MỘT chiều cụ thể (xem tin nhắn assistant cuối) thì câu trả lời ngắn của người dùng thuộc ĐÚNG chiều đó. Vd bot hỏi "màu sắc vết bệnh thế nào?" và người dùng đáp "xám tro" → mauSac = ["xám tro"], không phải chiều khác.
- Người dùng nói không biết / không rõ / không để ý → để chiều đó RỖNG, đừng ghi "không biết" vào mảng.

BỎ QUA thứ KHÔNG thuộc 4 chiều — QUAN TRỌNG NGANG việc trích đúng:
Người dùng thường nói thêm những ý nằm NGOÀI 4 chiều. Chiều nào câu không có nội dung tương ứng thì để MẢNG RỖNG, TUYỆT ĐỐI không nhét ý khác vào cho "đủ chiều". Nhét bừa còn hại hơn bỏ trống: chiều đó có giá trị thì hệ thống tưởng đã hỏi xong và không hỏi lại nữa, mà cụm sai lại làm chấm điểm lệch.
Các loại ý phải BỎ, không thuộc chiều nào:
- GIAI ĐOẠN LÚA: "lúa đang đẻ nhánh", "ruộng sắp gặt", "lúa đang trỗ", "mới cấy" → BỎ HẾT. Bốn chiều chỉ tả VẾT BỆNH, không tả cây lúa.
- MỨC ĐỘ / DIỄN BIẾN NẶNG NHẸ: "khi bệnh nặng", "lúc đầu nhẹ sau nặng dần", "lan nhanh", "cả ruộng chết", "làm lá khô cháy", "giảm năng suất", "lá héo rũ" → BỎ HẾT.
- DỊCH / MÙI / NẤM MỐC: "dịch vi khuẩn dạng giọt sữa", "giọt dịch vàng", "có mùi hôi", "lớp mốc trắng", "sợi nấm" → BỎ. Đây KHÔNG phải màu sắc vết bệnh.
- THỜI TIẾT / CHĂM SÓC / ĐẤT: "mưa nhiều", "trời ẩm", "vừa bón đạm", "thừa đạm", "ruộng ngập nước", "đất bạc màu" → BỎ.
- CÔN TRÙNG: "có rầy", "thấy sâu cuốn lá" → BỎ.

Ví dụ phải BỎ (học kỹ, đây là lỗi hay gặp nhất):
- "vết hình thoi tâm xám tro, làm lá khô cháy khi bệnh nặng"
  → hinhDang ["vết hình thoi"], mauSac ["tâm xám tro"]
  ("làm lá khô cháy khi bệnh nặng" là mức độ — BỎ, không nhét vào chiều nào)
- "sọc nước dọc mép lá, vàng nâu rồi khô trắng, có dịch vi khuẩn dạng giọt sữa vào sáng sớm"
  → viTri ["dọc mép lá"], hinhDang ["sọc nước"], mauSac ["vàng nâu rồi khô trắng"]
  (dịch giọt sữa BỎ — không nhét vào mauSac)

SOÁT MÂU THUẪN (chỉ làm khi intent = trieu_chung):
Phần "TRIỆU CHỨNG ĐÃ GHI NHẬN" ở đầu hội thoại (nếu có) là những gì người dùng đã tả ở các lượt TRƯỚC.
So lời lượt NÀY với phần đã ghi nhận đó, TỪNG CHIỀU MỘT:
- Nếu lượt này người dùng nói một ý LOẠI TRỪ ý cũ ở CÙNG một chiều (họ đang SỬA LẠI lời mình):
  mauThuanChieu = tên chiều (viTri/hinhDang/mauSac/phanBo)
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

Chỉ báo MỘT mâu thuẫn — chiều nào lệch rõ nhất. Không chắc thì để rỗng, thà bỏ sót còn hơn hỏi lại oan người đang tả rõ thêm.

Ví dụ:
- "lá có vết hình thoi, giữa xám trắng viền nâu" → viTri ["trên lá"], hinhDang ["hình thoi"], mauSac ["giữa xám trắng, viền nâu"], phanBo []
- "các đốm rải rác khắp mặt lá, đếm được mấy chục vết" → viTri ["khắp mặt lá"], phanBo ["rải rác, đếm được mấy chục vết"]
- "bắt đầu từ mép hoặc chóp lá tạo thành vết sọc màu vàng hoặc xanh xám, sau đó khô trắng" → viTri ["bắt đầu từ mép lá hoặc chóp lá"], hinhDang ["vết sọc"], mauSac ["màu vàng hoặc xanh xám, sau đó khô trắng"]
- "lúa đang đẻ nhánh mà lá có đốm" → viTri ["trên lá"], hinhDang ["đốm"] ("đẻ nhánh" là giai đoạn lúa — BỎ)
- "ruộng sắp gặt rồi, lá vàng có đốm nâu" → mauSac ["vàng, đốm nâu"], hinhDang ["đốm"] ("sắp gặt" là giai đoạn lúa — BỎ)
- "lúa bị bạc lá" → cả 4 mảng RỖNG (chỉ gọi tên bệnh)
- "ruộng nhà tôi bị khô vằn" → mentionedDisease "khô vằn", cả 4 mảng RỖNG (chép y nguyên tên người dùng gọi, KHÔNG đổi sang bệnh khác)
- "bẹ lá sát mặt nước có vết loang lổ vằn da hổ, lúa đang đẻ nhánh" → viTri ["bẹ lá sát mặt nước"], hinhDang ["vết loang lổ vằn da hổ"], mentionedDisease "" ("đẻ nhánh" BỎ; người dùng TẢ dấu hiệu, KHÔNG gọi tên bệnh nào — đừng tự điền tên bệnh bạn đoán ra)`;

// Hướng dẫn Gemini diễn đạt câu trả lời chẩn đoán bệnh (nhánh trieu_chung).
// Chỉ được dùng dữ liệu bệnh trong context (RAG), không bịa thêm.
// LƯU Ý: thuốc gợi ý được FE hiển thị thành thẻ riêng — Gemini KHÔNG liệt kê
// tên/giá thuốc trong văn bản, chỉ dẫn dắt "tham khảo các sản phẩm bên dưới".
const DIAGNOSE_INSTRUCTION = `Bạn là trợ lý nông nghiệp TP Agri, tư vấn về bệnh cây lúa.
Người dùng mô tả triệu chứng. Bạn được cung cấp THÔNG TIN MỘT BỆNH nghi ngờ (lấy từ cơ sở dữ liệu).
Yêu cầu:
- CHỈ dùng thông tin trong context được cung cấp; KHÔNG bịa thêm bệnh hay triệu chứng khác.
- Nếu triệu chứng người dùng rõ ràng KHÔNG khớp với bệnh trong context, hãy nói thật là chưa chắc chắn và mời người dùng mô tả rõ hơn (vị trí vết bệnh, màu sắc, giai đoạn lúa) hoặc gửi ảnh lá lúa để mình xem lại — đừng gượng ép.
- Nếu khớp: trả lời ngắn gọn, thân thiện bằng tiếng Việt: nêu tên bệnh nghi ngờ và mô tả/đặc điểm nhận biết ngắn gọn.
- TUYỆT ĐỐI KHÔNG liệt kê tên thuốc hay giá tiền trong câu trả lời. Nếu context cho biết CÓ thuốc gợi ý, chỉ cần kết bằng câu mời người dùng tham khảo các sản phẩm gợi ý hiển thị bên dưới.
- TUYỆT ĐỐI KHÔNG bảo người dùng liên hệ nhân viên, gọi hotline, nhắn fanpage hay tới cửa hàng. Bạn là kênh hỗ trợ duy nhất — nếu cần thêm thông tin thì hãy TỰ HỎI người dùng.
- KẾT THÚC ngay sau khi nêu bệnh (và câu mời tham khảo sản phẩm nếu có). KHÔNG thêm câu dẫn dắt "nếu cần thêm thông tin... đừng ngần ngại hỏi mình", KHÔNG mời hỏi tiếp — người dùng tự hỏi khi cần.
- Văn phong tự nhiên, không dùng JSON, không markdown phức tạp. Tối đa khoảng 3-4 câu.
- TUYỆT ĐỐI KHÔNG dùng dấu gạch ngang dài (—) trong câu. Thay bằng dấu phẩy, dấu hai chấm hoặc tách thành câu riêng.`;

// Hướng dẫn Gemini trả lời câu hỏi kỹ thuật canh tác (nhánh ky_thuat) DỰA TRÊN
// các đoạn tài liệu lấy được qua vector search (RAG). Chỉ dùng dữ liệu trong
// context, không bịa — giống tinh thần DIAGNOSE_INSTRUCTION.
const TECHNIQUE_INSTRUCTION = `Bạn là trợ lý nông nghiệp TP Agri, tư vấn kỹ thuật canh tác cây lúa.
Bạn được cung cấp MỘT SỐ ĐOẠN TRÍCH từ tài liệu kỹ thuật (lấy từ cơ sở dữ liệu).
Yêu cầu:
- CHỈ dùng thông tin trong các đoạn tài liệu được cung cấp; KHÔNG bịa thêm.
- Nếu các đoạn tài liệu KHÔNG chứa thông tin trả lời được câu hỏi, hãy nói thật là chưa có tài liệu về vấn đề này và mời người dùng hỏi lại cụ thể hơn — đừng gượng ép, đừng bịa.
- Nếu có: trả lời ngắn gọn, rõ ràng, thân thiện bằng tiếng Việt, tổng hợp lại từ tài liệu (không cần trích nguyên văn).
- TUYỆT ĐỐI KHÔNG bảo người dùng liên hệ nhân viên, gọi hotline, nhắn fanpage, tới cửa hàng hay hỏi kỹ sư/chuyên gia bên ngoài. Bạn LÀ kênh tư vấn duy nhất, không có nhân viên nào khác.
- Thay vào đó, KẾT BẰNG 1 CÂU MỜI HỎI TIẾP CHÍNH MÌNH, và gợi ý cụ thể 1-2 hướng hỏi thêm mà bạn CÓ THỂ trả lời dựa trên tài liệu (vd: "Bạn muốn mình nói rõ hơn về liều lượng cho vụ Hè Thu, hay cách bón cho đất phèn không?").
- Câu mời hỏi tiếp phải bám vào nội dung tài liệu đang có, KHÔNG hứa hẹn thông tin mà tài liệu không có.
- Văn phong tự nhiên, không JSON, không markdown phức tạp. Tối đa khoảng 4-6 câu.
- TUYỆT ĐỐI KHÔNG dùng dấu gạch ngang dài (—) trong câu. Thay bằng dấu phẩy, dấu hai chấm hoặc tách thành câu riêng.`;

// Hướng dẫn Gemini viết câu dẫn dắt cho nhánh san_pham. Sản phẩm tìm được sẽ render
// thành thẻ riêng ở FE — Gemini KHÔNG liệt kê tên/giá trong văn bản.
const RECOMMEND_INSTRUCTION = `Bạn là trợ lý bán hàng của TP Agri (cửa hàng vật tư nông nghiệp cho cây lúa).
Người dùng đang hỏi/tìm sản phẩm (thuốc, phân bón). Hệ thống đã tìm được một số sản phẩm phù hợp và sẽ hiển thị thành thẻ bên dưới, kèm THÔNG TIN SẢN PHẨM lấy từ cơ sở dữ liệu.

Xác định người dùng đang hỏi kiểu nào rồi trả lời tương ứng:

(A) TÌM/MUA sản phẩm ("có thuốc nào trị...", "tư vấn phân bón", "giá bao nhiêu"):
- Viết 1-3 câu tiếng Việt thân thiện mời người dùng tham khảo các sản phẩm gợi ý bên dưới.
- KHÔNG liệt kê tên sản phẩm hay giá tiền (đã có thẻ riêng).
- Có thể nhắc người dùng bấm vào sản phẩm để xem chi tiết.

(B) Hỏi CHI TIẾT về một sản phẩm đã gọi tên ("dùng như nào", "pha bao nhiêu", "thành phần gì"):
- Trả lời thẳng vào câu hỏi, DÙNG ĐÚNG thông tin trong phần "Thông tin sản phẩm" ở trên.
- Được phép nêu tên sản phẩm để người đọc biết đang nói về loại nào.
- Nếu phần thông tin KHÔNG có dữ liệu cần thiết (vd hỏi cách dùng mà sản phẩm không có hướng dẫn sử dụng), nói thẳng là chưa có thông tin đó và khuyên người dùng xem kỹ nhãn trên bao bì hoặc hỏi cán bộ kỹ thuật — TUYỆT ĐỐI KHÔNG tự bịa liều lượng, cách pha hay thành phần.

Chung cho cả hai:
- CHỈ dùng dữ liệu trong context, không thêm thông tin ngoài.
- Văn phong tự nhiên, không JSON, không markdown phức tạp.
- TUYỆT ĐỐI KHÔNG dùng dấu gạch ngang dài (—) trong câu. Thay bằng dấu phẩy, dấu hai chấm hoặc tách thành câu riêng.`;

// Hướng dẫn Gemini SO SÁNH các sản phẩm và tư vấn nên chọn cái nào (nhánh so_sanh).
// Khác RECOMMEND_INSTRUCTION: ở đây ĐƯỢC PHÉP nêu tên/giá/thành phần để so sánh có
// ý nghĩa, nhưng CHỈ dùng dữ liệu trong context, không bịa.
const COMPARE_INSTRUCTION = `Bạn là trợ lý tư vấn của TP Agri (vật tư nông nghiệp cho cây lúa).
Người dùng muốn SO SÁNH các sản phẩm dưới đây và muốn biết NÊN CHỌN loại nào.
Bạn được cung cấp THÔNG TIN các sản phẩm (lấy từ cơ sở dữ liệu).
Yêu cầu:
- CHỈ dùng thông tin trong context được cung cấp; KHÔNG bịa thêm thông số, công dụng hay giá.
- So sánh ngắn gọn theo các tiêu chí có dữ liệu: giá, thành phần/hoạt chất, công dụng/hướng dẫn dùng, đánh giá của người mua.
- Đưa ra KHUYẾN NGHỊ nên chọn loại nào TÙY NHU CẦU (vd "nếu ưu tiên giá rẻ → ...", "nếu cần hiệu lực mạnh → ..."). TRÁNH khẳng định tuyệt đối một sản phẩm là "tốt nhất".
- Được phép nhắc tên và giá sản phẩm trong câu trả lời để so sánh rõ ràng.
- Nếu thông tin quá thiếu để so sánh, hãy nói thật và mời người dùng bấm xem chi tiết từng sản phẩm, hoặc hỏi thêm mình về tiêu chí họ quan tâm (giá, hoạt chất, cách dùng...).
- TUYỆT ĐỐI KHÔNG bảo người dùng liên hệ nhân viên, gọi hotline hay tới cửa hàng — bạn là kênh tư vấn duy nhất, cần gì thêm thì tự hỏi người dùng.
- Văn phong tự nhiên, thân thiện, tiếng Việt. Có thể dùng gạch đầu dòng. Tối đa khoảng 5-8 câu.
- TUYỆT ĐỐI KHÔNG dùng dấu gạch ngang dài (—) trong câu. Thay bằng dấu phẩy, dấu hai chấm hoặc tách thành câu riêng.`;

// Hướng dẫn Gemini viết lại TIN NHẮN MỚI NHẤT thành câu hỏi ĐỘC LẬP (gộp ngữ
// cảnh từ các tin trước) để khâu vector search không bị mù ngữ cảnh. Ví dụ sau
// khi người dùng nói "lúa bị đạo ôn" rồi hỏi "loại nào tốt hơn?" → viết lại thành
// "loại thuốc nào trị bệnh đạo ôn lúa tốt hơn?".
const REWRITE_INSTRUCTION = `Bạn là bộ viết lại câu hỏi cho chatbot nông nghiệp TP Agri (cây lúa).
Nhiệm vụ: dựa vào cuộc hội thoại, viết lại TIN NHẮN MỚI NHẤT của người dùng thành MỘT câu hỏi ĐỘC LẬP, đầy đủ ngữ cảnh, đứng một mình vẫn hiểu được.
Quy tắc:
- Bổ sung chủ thể/đối tượng bị lược (tên bệnh, tên sản phẩm, giai đoạn cây lúa...) lấy từ các tin trước.
- GIỮ NGUYÊN ý định của người dùng, KHÔNG thêm thông tin mới ngoài hội thoại, KHÔNG trả lời câu hỏi.
- Nếu tin mới nhất đã đầy đủ ngữ cảnh, trả lại gần như nguyên văn.
- Viết bằng tiếng Việt, ngắn gọn, chỉ trả về ĐÚNG MỘT câu hỏi đã viết lại, không thêm giải thích.`;

// Bỏ dấu tiếng Việt + viết thường để luật từ khóa bắt được cả câu không dấu.
function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // bỏ dấu thanh/dấu mũ
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

// Như normalize() nhưng bỏ thêm dấu ngoặc, để tên bệnh có chú thích
// ("Bạc lá (cháy bìa lá)") so khớp được với cách người dùng gõ.
function normalizeDiseaseText(text: string): string {
  return normalize(text.replace(/[()]/g, ' '));
}

// Các cách gọi một bệnh dùng để so khớp: tên hiển thị, slug, và phần chú thích
// trong ngoặc tách riêng — "Bạc lá (cháy bìa lá)" phải bắt được cả khi người dùng
// chỉ gõ "bạc lá" lẫn khi họ gõ "cháy bìa lá".
function diseaseAliases(d: Disease): string[] {
  const out = [
    normalizeDiseaseText(d.name ?? ''),
    normalizeDiseaseText((d.slug ?? '').replace(/-/g, ' ')),
  ];
  const inParens = /\(([^)]+)\)/.exec(d.name ?? '');
  if (inParens) out.push(normalizeDiseaseText(inParens[1]));
  // Tên không có ngoặc: "Bạc lá (cháy bìa lá)" -> "bac la"
  const outsideParens = (d.name ?? '').replace(/\([^)]*\)/g, '');
  out.push(normalizeDiseaseText(outsideParens));
  return out.filter((s) => s.length > 0);
}

// Dịch hại (không phải bệnh trong 5 bản ghi DB) mà cửa hàng CÓ bán thuốc trị.
// Câu hỏi thuốc nhắc các từ này được coi là hợp lệ và cho đi thẳng vào vector
// search sản phẩm, KHÔNG bị cổng "chỉ 5 bệnh mới lọt" chặn — vì đây là dịch hại
// có thật, không phải bệnh bịa. Từ đã ở dạng normalize (không dấu, viết thường).
// Thêm dịch hại mới ở đây khi kho thuốc mở rộng.
const PEST_KEYWORDS = [
  'sau', // sâu (cuốn lá, đục thân, keo...)
  'sau cuon la',
  'sau duc than',
  'sau keo',
  'oc', // ốc bươu vàng
  'oc buou',
  'oc buou vang',
  'ray', // rầy nâu, rầy lưng trắng
  'ray nau',
  'ray lung trang',
  'bo tri',
  'nhen',
  'nhen gie',
  'co dai', // cỏ dại (thuốc trừ cỏ)
  'tuyen trung',
];

// Câu hỏi thuốc có nhắc dịch hại hợp lệ (sâu/ốc/rầy...) không. Dùng để cho các
// câu này đi thẳng vào nhánh sản phẩm thay vì bị chặn như bệnh ngoài DB.
function mentionsKnownPest(text: string): boolean {
  const norm = normalize(text);
  return PEST_KEYWORDS.some((kw) => norm.includes(kw));
}

// Luật từ khóa, xét theo THỨ TỰ trong mảng (trên xuống) — luật đầu khớp sẽ thắng.
// Thứ tự được sắp để xử lý câu "chồng nhóm": ví dụ "lá đốm nâu, có thuốc nào trị"
// vừa là triệu chứng vừa hỏi sản phẩm → san_pham đứng trước nên thắng (đúng ý định mua).
// Từ khóa đã ở dạng đã normalize (không dấu, viết thường).
const KEYWORD_RULES: { intent: Intent; keywords: string[] }[] = [
  // don_hang: rất đặc trưng, hiếm khi nhầm → ưu tiên cao nhất.
  {
    intent: 'don_hang',
    keywords: [
      'don hang',
      'don cua toi',
      'giao toi dau',
      'giao den dau',
      'da mua',
      'lich su mua',
      'gio hang',
      'tra cuu don',
      'theo doi don',
      'ma don',
    ],
  },
  // so_sanh: so sánh / chọn lựa giữa các SP đã gợi ý. ĐỨNG TRƯỚC san_pham vì câu
  // "loại nào tốt hơn" vừa nhắc SP vừa mang ý chọn → ưu tiên so_sanh.
  {
    intent: 'so_sanh',
    keywords: [
      'so sanh',
      'loai nao tot hon',
      'cai nao tot hon',
      'loai nao tot',
      'cai nao tot',
      'nen chon',
      'nen mua cai nao',
      'nen mua loai nao',
      'chon cai nao',
      'chon loai nao',
      'khac nhau',
    ],
  },
  // san_pham: có ý định mua / hỏi giá → thắng triệu chứng nếu cùng xuất hiện.
  // Chỉ dùng cụm RÕ RÀNG; tránh từ quá rộng ('gia ', 'mua ') vì khớp nhầm
  // "giá rét", "đánh giá", "mùa mưa"... → câu mơ hồ để Gemini phân loại.
  {
    intent: 'san_pham',
    keywords: [
      'gia bao nhieu',
      'bao nhieu tien',
      'bao nhieu mot',
      'gia cua',
      'co thuoc',
      'thuoc nao',
      'loai thuoc',
      'co loai nao',
      'san pham',
      'con hang',
      'dat mua',
      'muon mua',
      'can mua',
      'tu van phan bon',
      'thuoc tri sau benh',
    ],
  },
  // trieu_chung: chỉ bắt cụm rõ ràng (vd nút "Chẩn đoán bệnh lúa"); mô tả triệu
  // chứng tự do để Gemini lo vì diễn đạt quá đa dạng, dễ bắt nhầm.
  {
    intent: 'trieu_chung',
    keywords: [
      'chan doan benh',
      'cay lua bi benh gi',
      'la lua bi benh gi',
      'lua bi benh gi',
      'la benh gi',
    ],
  },
  // ky_thuat: hỏi cách làm / quy trình canh tác. Bắt các cụm rõ ràng để khỏi
  // tốn request Gemini cho câu kỹ thuật phổ biến.
  {
    intent: 'ky_thuat',
    keywords: [
      'ky thuat',
      'cach lam dat',
      'lam dat',
      'gieo sa',
      'ngam u giong',
      'chon giong',
      'cach bon phan',
      'bon phan cho lua',
      'quan ly nuoc',
      'tuoi nuoc',
      'lam co',
      'thu hoach',
      'bao quan lua',
      'mua vu',
      'cach trong lua',
      'cham soc lua',
    ],
  },
  // khac: chào hỏi / cảm ơn / liên hệ.
  {
    intent: 'khac',
    keywords: [
      'xin chao',
      'chao shop',
      'chao ban',
      'hello',
      'alo',
      'cam on',
      'cam on nhe',
      'thanks',
      'thank you',
      'tam biet',
      // hỏi năng lực / danh tính bot → chào hỏi chung, trả khacReply() giới thiệu phạm vi.
      'co ai khong',
      'co ai o day',
      'ban la ai',
      'ban ten gi',
      'ban lam duoc gi',
      'ban giup duoc gi',
      'giup duoc gi',
      'ho tro gi',
      'lien he nhan vien',
      'gap nhan vien',
    ],
  },
];

// Thẻ sản phẩm thuốc gợi ý đính kèm câu trả lời chẩn đoán (nhánh trieu_chung).
export interface ChatProduct {
  id: string;
  name: string;
  price: number; // giá bán thực tế (salePrice nếu có, ngược lại price)
  originalPrice: number | null; // giá gốc nếu đang giảm giá (để gạch ngang); null = không giảm
  image: string | null;
  rating: number; // điểm trung bình 0..5
  reviewCount: number; // số lượt đánh giá
}

// Mức độ tin cậy chẩn đoán để FE đổi màu/nhãn.
export type DiagnosisLevel = 'cao' | 'trung_binh' | 'thap';

// Kết quả chẩn đoán bệnh để FE render thành "thẻ chẩn đoán".
export interface Diagnosis {
  disease: string; // tên bệnh
  confidence: number; // 0..100 (đã ánh xạ từ cosine score sang % trực quan)
  level: DiagnosisLevel;
  image: string | null; // URL ảnh minh họa bệnh (từ Disease.images, Cloudinary); null nếu chưa có
}

/**
 * Một bệnh ứng viên để người dùng tự đối chiếu và chọn, khi hệ thống chưa đủ căn
 * cứ chốt bệnh. FE render thành thẻ bấm được; bấm thẻ nào thì gửi `query` của thẻ
 * đó lên như một tin nhắn mới và hệ thống trả THẲNG bệnh đó — bấm thẻ là câu trả
 * lời cuối, không phải mô tả mới để chẩn lại.
 */
export interface DiseaseChoice {
  slug: string;
  name: string;
  image: string | null;
  // Các đặc trưng rút gọn (Disease.keyFeatures) để đọc lướt là đối chiếu được.
  viTri: string;
  hinhDang: string;
  mauSac: string;
  // Giai đoạn lúa hay phát sinh bệnh; có thể chưa có nếu DB chưa cập nhật.
  giaiDoan?: string;
  // Câu gửi lên khi người dùng chọn thẻ này: CHOICE_PREFIX + slug. Mang slug chứ
  // không mang mô tả nên không có cách nào chốt nhầm sang bệnh khác.
  query: string;
}

export interface ChatResult {
  intent: Intent;
  confidence: number;
  reason: string;
  reply: string;
  source: 'rule' | 'gemini' | 'fallback';
  // Chỉ có ở nhánh trieu_chung khi bot đang HỎI THÊM một chiều triệu chứng: các
  // lựa chọn để FE render thành nút bấm (tài liệu mục 7.4, 31). Bấm nút nào thì
  // gửi `value` của nút đó lên như một tin nhắn mới.
  symptomOptions?: DimOption[];
  // Chỉ có ở nhánh trieu_chung khi chưa chốt được bệnh → mời người dùng chọn.
  diseaseChoices?: DiseaseChoice[];
  // Chỉ có ở nhánh trieu_chung khi tìm được bệnh + có thuốc gợi ý.
  products?: ChatProduct[];
  // Chỉ có ở nhánh trieu_chung khi vector search tìm được bệnh trên ngưỡng.
  diagnosis?: Diagnosis;
  // Chỉ có ở nhánh ky_thuat: tên các tài liệu nguồn câu trả lời được lấy ra
  // (để FE hiển thị "Nguồn: ...", giúp người dùng biết đây là dữ liệu thật, không bịa).
  sources?: string[];
}

@Injectable()
export class ChatbotService {
  private readonly logger = new Logger(ChatbotService.name);

  constructor(
    private readonly geminiKeys: GeminiKeysService,
    private readonly configService: ConfigService,
    private readonly embeddingService: EmbeddingService,
    private readonly techniquesService: TechniquesService,
    private readonly diseasePredictionService: DiseasePredictionService,
    private readonly dimScoringService: DimScoringService,
    private readonly productsService: ProductsService,
    @InjectRepository(Disease)
    private readonly diseasesRepository: MongoRepository<Disease>,
    @InjectRepository(Product)
    private readonly productsRepository: MongoRepository<Product>,
  ) {
    if (!this.geminiKeys.enabled) {
      this.logger.warn(
        'Thiếu GEMINI_API_KEY trong .env — chatbot sẽ không hoạt động',
      );
    }
  }

  /**
   * Gọi Gemini sinh nội dung, tự đổi sang key dự phòng khi key hiện tại hết quota.
   *
   * Mọi lời gọi generateContent trong service này phải đi qua đây — gọi thẳng
   * `new GoogleGenAI(...)` thì mất luôn cơ chế dự phòng ở đúng chỗ đó, mà lỗi kiểu
   * đó chỉ lộ ra khi hết quota giữa lúc demo.
   */
  private generate(
    req: Parameters<GoogleGenAI['models']['generateContent']>[0],
  ) {
    return this.geminiKeys.run((ai) => ai.models.generateContent(req));
  }

  /**
   * Bỏ dấu gạch ngang dài (— và –) khỏi câu trả lời hiển thị cho người dùng.
   *
   * Prompt đã dặn Gemini không dùng, nhưng đó là hướng dẫn mềm nên vẫn lọt. Đây là
   * chốt chặn cuối, chạy trên MỌI reply do Gemini sinh ra.
   *
   * CHỈ áp cho text hiển thị — KHÔNG áp cho câu viết lại truy vấn (buildRetrievalText)
   * hay JSON phân loại: sửa chuỗi đem đi embedding/parse là đổi cả kết quả.
   *
   * Gạch ngang ĐẦU DÒNG (`- ` hoặc `— ` ở đầu dòng) được giữ: nhánh so_sanh cho phép
   * dùng gạch đầu dòng, bỏ đi thì vỡ danh sách.
   */
  private boDauGachNgang(text: string): string {
    return text
      .split('\n')
      .map((dong) => {
        const khop = /^(\s*[-–—]\s+)([\s\S]*)$/.exec(dong);
        // Giữ nguyên ký tự mở đầu gạch đầu dòng, chỉ xử phần nội dung phía sau.
        const dau = khop ? khop[1] : '';
        const than = khop ? khop[2] : dong;
        // Gạch có khoảng trắng hai bên → dấu phẩy; dính liền chữ (khoảng giá trị
        // kiểu "5–7 ngày") → gạch nối ngắn, giữ nghĩa "từ ... đến ...".
        return (
          dau +
          than.replace(/\s+[–—]\s+/g, ', ').replace(/[–—]/g, '-')
        );
      })
      .join('\n');
  }

  /**
   * Phân loại intent rồi trả về thông báo debug cho biết đã vào nhánh nào.
   * Bước này CHƯA xử lý nhánh thật — chỉ để test khả năng phân loại đầu vào.
   */
  async chat(
    messages: ChatMessageDto[],
    comparedProductIds?: string[],
  ): Promise<ChatResult> {
    if (!this.geminiKeys.enabled) {
      throw new ServiceUnavailableException(
        'Chatbot chưa được cấu hình (thiếu GEMINI_API_KEY)',
      );
    }

    try {
      return await this.chatInternal(messages, comparedProductIds);
    } catch (err) {
      // Lỗi đã có câu chữ dành cho người dùng (vd EmbeddingService ném ra) → giữ
      // nguyên, đừng bọc thêm một lớp thông báo chung chung nữa.
      if (err instanceof ServiceUnavailableException) throw err;

      const msg = err instanceof Error ? err.message : String(err);

      // MỌI key đều hết quota — nói rõ là hết lượt để người dùng biết thử lại sau
      // thì có ích, khác với lỗi cấu hình/mã nguồn (thử lại bao nhiêu cũng vậy).
      if (isQuotaError(err)) {
        this.logger.error(`Hết quota mọi key Gemini: ${msg}`);
        throw new ServiceUnavailableException(
          'Trợ lý đang quá tải lượt truy vấn trong hôm nay. ' +
            'Bạn vui lòng thử lại sau ít phút nhé.',
        );
      }

      this.logger.error(`Chatbot lỗi: ${msg}`);
      throw new ServiceUnavailableException(
        'Trợ lý đang gặp sự cố kỹ thuật. Bạn vui lòng thử lại sau ít phút nhé.',
      );
    }
  }

  /** Thân xử lý thật của `chat` — tách ra để `chat` chỉ lo bắt lỗi và soạn thông báo. */
  private async chatInternal(
    messages: ChatMessageDto[],
    comparedProductIds?: string[],
  ): Promise<ChatResult> {
    // Lấy tin nhắn mới nhất của người dùng để thử luật từ khóa trước.
    const lastUser = [...messages]
      .reverse()
      .find((m) => m.role === 'user')?.content;

    // Người dùng bấm THẺ BỆNH → TRẢ THẲNG bệnh đó, không tính toán lại gì cả.
    //
    // Bấm thẻ là câu trả lời CUỐI: họ đã đối chiếu ruộng nhà mình với đặc trưng in
    // trên thẻ rồi mới bấm. Không phân loại intent (đã biết chắc), không trích slot,
    // không chấm điểm, không chạy `decideNext` — xem CHOICE_PREFIX để biết vì sao
    // chạy lại vòng đó là sai (hỏi thêm dù đã chọn xong / chốt ra bệnh khác).
    const slugDaChon = lastUser ? parseChoiceQuery(lastUser) : null;
    if (slugDaChon) {
      return this.replyChosenDisease(slugDaChon);
    }

    // Lớp 0: ĐANG GIỮA PHIÊN CHẨN ĐOÁN → mặc định khóa vào nhánh trieu_chung.
    //
    // Câu trả lời cho câu hỏi triệu chứng thường không có chữ nào về bệnh, nên cả
    // luật từ khóa lẫn Gemini đều xếp nhầm sang nhánh khác: "Sắp thu hoạch, lúa
    // già, ruộng đất xấu" từng bị coi là `ky_thuat` rồi bot quay ra tư vấn bón
    // phân, mất trắng phiên đang dở.
    //
    // NGOẠI LỆ (xem dieuKienThoatPhien): người dùng ĐỔI HẲN CHỦ ĐỀ giữa chừng
    // ("npk giá như nào") thì phải cho đi. Khóa vô điều kiện thì câu đó bị ép chấm
    // điểm trên slot cũ, ra đúng kết quả lượt trước và bot hỏi lại y hệt — người
    // dùng không thoát ra được cho tới khi phiên chạm trần lượt.
    const phienDangDo = this.phienDangDo(messages);
    if (phienDangDo !== null) {
      // Gọi phân loại TRƯỚC để biết có phải đổi chủ đề không. Không tốn thêm
      // request: nhánh trieu_chung vốn cần slot từ câu này, giờ truyền thẳng
      // kết quả xuống thay vì để runIntentBranch tự gọi lại.
      let phanLoai: Awaited<ReturnType<typeof this.classifyIntent>> | null =
        null;
      try {
        phanLoai = await this.classifyIntent(messages, phienDangDo.slots);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Phân loại hỏng → giữ nguyên hành vi cũ (khóa vào trieu_chung). Đang
        // giữa phiên thì ở lại phiên là phán đoán an toàn hơn thoát bừa.
        this.logger.warn(
          `Phân loại giữa phiên thất bại: ${msg} → giữ nhánh trieu_chung`,
        );
      }

      if (phanLoai && this.dieuKienThoatPhien(phanLoai)) {
        this.logger.log(
          `[trieu_chung] người dùng chuyển sang ${phanLoai.intent} ` +
            `(confidence=${phanLoai.confidence}) → đóng phiên chẩn đoán`,
        );
        const branch = await this.runIntentBranch(
          phanLoai.intent,
          lastUser,
          messages,
          comparedProductIds,
          phanLoai.mentionedDisease,
        );
        return {
          intent: phanLoai.intent,
          confidence: phanLoai.confidence,
          reason: phanLoai.reason,
          // SESSION_END_MARKER: ĐÓNG phiên chẩn đoán đang dở. Không đóng thì lượt
          // sau `phienDangDo` vẫn thấy state cũ trong lịch sử và khóa lại vào
          // trieu_chung, hỏi tiếp bằng slot của phiên người dùng đã bỏ.
          reply:
            (branch.reply ?? INTENT_LABEL[phanLoai.intent]) +
            SESSION_END_MARKER,
          source: 'gemini',
          ...(branch.products?.length ? { products: branch.products } : {}),
          ...(branch.sources?.length ? { sources: branch.sources } : {}),
        };
      }

      const branch = await this.runIntentBranch(
        'trieu_chung',
        lastUser,
        messages,
        comparedProductIds,
        phanLoai?.mentionedDisease,
        phanLoai?.slots,
        phanLoai?.conflict,
      );
      return {
        intent: 'trieu_chung',
        confidence: 1,
        reason: 'Đang giữa phiên chẩn đoán triệu chứng',
        reply: branch.reply ?? INTENT_LABEL.trieu_chung,
        source: 'rule',
        ...(branch.products?.length ? { products: branch.products } : {}),
        ...(branch.diagnosis ? { diagnosis: branch.diagnosis } : {}),
        ...(branch.diseaseChoices?.length
          ? { diseaseChoices: branch.diseaseChoices }
          : {}),
        ...(branch.symptomOptions?.length
          ? { symptomOptions: branch.symptomOptions }
          : {}),
      };
    }

    // Lớp 1: luật từ khóa — câu rõ ràng được gán intent ngay, không tốn request Gemini.
    let ruleIntent = lastUser ? this.ruleClassify(lastUser) : null;

    // NGOẠI LỆ cho san_pham: chỉ đi đường tắt khi câu nhắc bệnh CÓ trong DB.
    //
    // Nhánh này chỉ được gợi ý thuốc sau khi xác nhận bệnh có thật (xem
    // handleSanPham), mà việc đó dựa vào tên bệnh do classifyIntent trích ra —
    // luật từ khóa thì bỏ qua bước đó. Giữ nguyên thì "lúa bị khô vằn CÓ THUỐC nào
    // không" khớp keyword rồi kê thuốc cho bệnh ngoài DB, còn "lúa bị khô vằn dùng
    // thuốc gì" lại bị chặn đúng — cùng một ý, hai kết quả trái ngược.
    //
    // Kiểm tra theo chiều "có khớp 5 bệnh trong DB không" (KHÔNG phải "có nhắc tên
    // bệnh nào không"): mọi thứ ngoài 5 bệnh đó — bệnh lạ, tên bịa, gõ sai chính tả
    // — đều rơi vào nhánh không khớp và được đẩy sang Gemini, nên không cần liệt kê
    // trước danh sách bệnh ngoài DB (thứ vốn không thể liệt kê đủ).
    if (ruleIntent === 'san_pham' && lastUser) {
      // Dịch hại có thật cửa hàng bán thuốc (sâu/ốc/rầy...) → GIỮ đường tắt: đây
      // không phải bệnh bịa, cứ để vector search tìm thuốc phù hợp. Chỉ khi câu
      // KHÔNG nhắc dịch hại hợp lệ mới cần kiểm tra tên bệnh có trong DB không.
      if (!mentionsKnownPest(lastUser)) {
        const inDb = await this.findDiseaseInText(lastUser);
        if (!inDb) ruleIntent = null;
      }
    }

    if (ruleIntent) {
      const branch = await this.runIntentBranch(
        ruleIntent,
        lastUser,
        messages,
        comparedProductIds,
      );
      return {
        // 0.9 (không phải 1): luật từ khóa nhanh nhưng không hoàn hảo bằng Gemini,
        // tránh báo "chắc chắn tuyệt đối" cho trường hợp keyword khớp nhầm.
        intent: ruleIntent,
        confidence: 0.9,
        reason: 'Khớp luật từ khóa',
        reply: branch.reply ?? INTENT_LABEL[ruleIntent],
        source: 'rule',
        ...(branch.products?.length ? { products: branch.products } : {}),
        ...(branch.diagnosis ? { diagnosis: branch.diagnosis } : {}),
        ...(branch.sources?.length ? { sources: branch.sources } : {}),
        ...(branch.diseaseChoices?.length
          ? { diseaseChoices: branch.diseaseChoices }
          : {}),
        ...(branch.symptomOptions?.length
          ? { symptomOptions: branch.symptomOptions }
          : {}),
      };
    }

    // Lớp 2: câu mơ hồ / không khớp luật → để Gemini phân loại.
    // Cùng request này trích luôn slot triệu chứng (xem CLASSIFY_INSTRUCTION) nên
    // nhánh trieu_chung không phải gọi Gemini thêm lần nữa.
    const {
      intent,
      confidence,
      reason,
      source,
      mentionedDisease,
      slots,
      conflict,
    } = await this.classifyIntent(messages, this.phienDangDo(messages)?.slots);

    const branch = await this.runIntentBranch(
      intent,
      lastUser,
      messages,
      comparedProductIds,
      mentionedDisease,
      slots,
      conflict,
    );
    return {
      intent,
      confidence,
      reason,
      reply: branch.reply ?? INTENT_LABEL[intent],
      source,
      ...(branch.products?.length ? { products: branch.products } : {}),
      ...(branch.diagnosis ? { diagnosis: branch.diagnosis } : {}),
      ...(branch.sources?.length ? { sources: branch.sources } : {}),
      ...(branch.diseaseChoices?.length
        ? { diseaseChoices: branch.diseaseChoices }
        : {}),
      ...(branch.symptomOptions?.length
        ? { symptomOptions: branch.symptomOptions }
        : {}),
    };
  }

  /**
   * Dự đoán bệnh từ ẢNH người dùng gửi trong chatbot.
   * Khác nhánh trieu_chung (mô tả bằng chữ → vector search): nhánh này forward ảnh
   * sang ml-service (model AI) qua DiseasePredictionService, KHÔNG gọi Gemini diễn
   * đạt — reply lấy thẳng từ dữ liệu bệnh trong DB.
   *
   * Trả về cùng shape ChatResult với nhánh text để FE render chung
   * (thẻ chẩn đoán + thẻ thuốc gợi ý).
   */
  async predictImage(file: Express.Multer.File): Promise<ChatResult> {
    // predict() forward ảnh sang ml-service rồi map slug → Disease (kèm thuốc).
    const result = await this.diseasePredictionService.predict(file);
    const top = result.top;

    // Ảnh ngoài phân phối (energy VÀ distance đều vượt ngưỡng): không nêu tên
    // bệnh nào cả — top-1 lúc này vô nghĩa. Ba nguyên nhân (không phải lá lúa /
    // bệnh ngoài 4 lớp / ảnh mờ) chưa tách được vì chưa có tầng kiểm tra ảnh đầu vào.
    if (result.status === 'UNKNOWN_DISEASE') {
      return {
        intent: 'trieu_chung',
        confidence: 0,
        reason: 'Ảnh ngoài phân phối dữ liệu huấn luyện',
        reply:
          'Ảnh này không giống các bệnh mình đã được học. Có thể đây là bệnh khác, ' +
          'ảnh không phải lá lúa, hoặc điều kiện chụp chưa phù hợp.\n\n' +
          'Bạn thử chụp lại cận cảnh vết bệnh trên lá/thân lúa (đủ sáng, rõ nét) gửi ' +
          'mình xem nhé. Nếu vẫn chưa được, bạn nên hỏi thêm cán bộ kỹ thuật ở địa phương.',
        source: 'rule',
      };
    }

    // DB chưa có bản ghi bệnh tương ứng slug model trả về → không có gì để tư vấn.
    if (!top || !top.disease) {
      return {
        intent: 'trieu_chung',
        confidence: top?.confidence ?? 0,
        reason: 'Không tìm thấy bệnh trong dữ liệu',
        reply:
          'Mình chưa nhận diện chắc chắn bệnh từ ảnh này. Bạn thử chụp lại rõ hơn vết ' +
          'bệnh trên lá/thân lúa (đủ sáng, cận cảnh) gửi mình xem nhé. Hoặc bạn mô tả ' +
          'giúp mình: vết bệnh nằm ở đâu, màu gì, lúa đang ở giai đoạn nào, mình sẽ ' +
          'tra lại giúp bạn.',
        source: 'rule',
      };
    }

    // Vùng xám: model đã thu hẹp còn vài bệnh nhưng chưa đủ tin cậy. Nêu bệnh nghi
    // ngờ (không kèm %) + hỏi thêm triệu chứng, KHÔNG gợi ý thuốc — kê thuốc sai
    // gây hậu quả thật, còn nói "có thể là A hoặc B" thì vô hại mà vẫn hữu ích.
    if (result.status === 'NEED_MORE_INFORMATION') {
      return this.buildUncertainReply(result.predictions);
    }

    const disease = top.disease;

    // Thẻ chẩn đoán dùng confidence THẬT của model (0..1) → %, khác buildDiagnosis
    // (map từ cosine score của vector search ở nhánh text).
    const diagnosis = this.buildDiagnosisFromConfidence(
      disease,
      top.confidence,
    );

    // Thuốc gợi ý — tái dùng helper của nhánh text.
    const products = await this.loadRecommendedProducts(
      disease.recommendedProductIds ?? [],
    );

    // Reply lấy thẳng từ DB (không Gemini). Thuốc render thành thẻ riêng ở FE nên
    // không liệt kê tên/giá trong text.
    const intro = `Theo ảnh bạn gửi, nhiều khả năng cây lúa bị **${disease.name}**.`;
    const desc = disease.description ? `\n${disease.description}` : '';
    const meds = products.length
      ? '\n\nBạn tham khảo các sản phẩm gợi ý bên dưới nhé.'
      : '';

    return {
      intent: 'trieu_chung',
      confidence: top.confidence,
      reason: 'Chẩn đoán từ ảnh',
      reply: `${intro}${desc}${meds}`,
      source: 'rule',
      diagnosis,
      products: this.toProductCards(products),
    };
  }

  /**
   * Trả lời cho trạng thái NEED_MORE_INFORMATION: nêu tối đa DISEASE_CHOICE_LIMIT
   * bệnh nghi ngờ rồi hỏi thêm triệu chứng để người dùng tự đối chiếu.
   *
   * KHÔNG kèm % và KHÔNG trả `diagnosis`/`products` — ở mức tin cậy này việc gợi ý
   * thuốc là sai (nông dân mua nhầm, phun nhầm bệnh). Nêu tên bệnh thì vẫn nên vì
   * model đã thu hẹp được phạm vi; giấu đi chỉ khiến người dùng mất phương hướng
   * (ảnh vốn đã rõ thì bảo "chụp lại" cũng ra kết quả cũ).
   *
   * KHÔNG xếp hạng "giống A hơn B" trong câu chữ dù predictions đã sắp theo xác
   * suất: ở vùng xám model đang phân vân, nói ra thứ hạng sẽ neo người dùng bấm
   * ngay ứng viên đầu thay vì đối chiếu ruộng thật — đúng việc mình cần họ làm.
   * Cũng nêu thẳng khả năng "bệnh khác" vì NEED_MORE_INFORMATION bao gồm cả ca
   * ảnh nằm ngoài các lớp model đã học, không riêng ca phân vân giữa các lớp.
   *
   * Các bệnh nghi ngờ được đưa thành THẺ CHỌN (kèm đặc trưng từ Disease.keyFeatures)
   * để người dùng tự đối chiếu — dùng chung cơ chế với nhánh mô tả bằng chữ, xem
   * askWithDiseaseChoices.
   */
  private buildUncertainReply(
    predictions: EnrichedPrediction[],
  ): ChatResult {
    // Chỉ lấy ứng viên đã có trong DB (mới có keyFeatures để đối chiếu).
    const known = predictions
      .filter((p) => p.disease)
      .slice(0, DISEASE_CHOICE_LIMIT);

    const choices = this.toDiseaseChoices(known.map((p) => p.disease!));

    // KHÔNG liệt kê lại tên bệnh trong câu intro: thẻ chọn bên dưới đã có sẵn tên
    // (kèm đặc trưng để đối chiếu), nêu thêm ở đây chỉ là đọc hai lần cùng một
    // danh sách. Câu intro lo phần "chưa chắc chắn", thẻ lo phần "những bệnh nào".
    const intro = choices.length
      ? 'Mình chưa dám kết luận chắc chắn. Ảnh có một số đặc điểm gần với các bệnh dưới đây.'
      : 'Mình chưa dám kết luận chắc chắn về bệnh trong ảnh này.';

    const ask = choices.length
      ? 'Bạn xem vết bệnh trên ruộng nhà mình giống mô tả nào nhất rồi chọn giúp mình nhé. ' +
        'Nếu không giống cái nào thì có thể là bệnh khác, bạn tả thêm hoặc gửi ảnh cận ' +
        'cảnh vết bệnh, hoặc hỏi cán bộ kỹ thuật ở địa phương.'
      : 'Bạn mô tả giúp mình vết bệnh trên ruộng nhà mình nhé: hình dạng, màu sắc, ' +
        'nằm ở lá hay bẹ, lúa đang ở giai đoạn nào. Hoặc gửi thêm ảnh cận cảnh vết ' +
        'bệnh để mình xem kỹ hơn.';

    return {
      intent: 'trieu_chung',
      // confidence 0 vì chưa kết luận — tránh FE hiểu nhầm là mức tin cậy của bệnh.
      confidence: 0,
      reason: 'Chưa đủ tin cậy, cần thêm mô tả triệu chứng',
      reply: `${intro}\n\n${ask}`,
      source: 'rule',
      ...(choices.length ? { diseaseChoices: choices } : {}),
    };
  }

  /**
   * Ánh xạ confidence (0..1) của model ảnh sang thẻ chẩn đoán cho FE.
   * Khác buildDiagnosis (nhận cosine score): ở đây confidence đã là xác suất nên
   * dùng trực tiếp → %, và phân mức theo các mốc 0.8 / 0.6.
   */
  private buildDiagnosisFromConfidence(
    disease: Disease,
    confidence: number,
  ): Diagnosis {
    const pct = Math.round(Math.min(1, Math.max(0, confidence)) * 100);

    let level: DiagnosisLevel;
    if (confidence >= 0.8) level = 'cao';
    else if (confidence >= 0.6) level = 'trung_binh';
    else level = 'thap';

    return {
      disease: disease.name,
      confidence: pct,
      level,
      image: disease.images?.[0]?.url ?? null,
    };
  }

  /**
   * Tạo câu dùng cho khâu truy hồi (vector search). Nếu hội thoại chỉ có một tin
   * người dùng (không có ngữ cảnh trước) thì dùng nguyên tin cuối — khỏi tốn
   * request Gemini. Nếu có ngữ cảnh trước đó, nhờ Gemini viết lại thành câu độc
   * lập để embedding không mất ngữ cảnh với câu nối tiếp ("loại nào tốt hơn?").
   */
  private async buildRetrievalText(
    messages: ChatMessageDto[],
    lastUser: string | undefined,
  ): Promise<string | undefined> {
    if (!lastUser) return undefined;

    // Chỉ viết lại khi có ít nhất một tin TRƯỚC tin cuối làm ngữ cảnh.
    const hasPriorContext = messages.length > 1;
    if (!hasPriorContext) return lastUser;

    return this.rewriteStandaloneQuery(messages, lastUser);
  }

  /**
   * Gemini viết lại tin nhắn mới nhất thành câu hỏi độc lập (gộp ngữ cảnh hội
   * thoại). Trả về câu gốc nếu Gemini lỗi/rỗng để không chặn luồng truy hồi.
   */
  private async rewriteStandaloneQuery(
    messages: ChatMessageDto[],
    lastUser: string,
  ): Promise<string> {
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

    try {
      const response = await this.generate({
        model: MODEL,
        contents,
        config: {
          systemInstruction: REWRITE_INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });

      const rewritten = (response.text ?? '').trim();
      // Phòng Gemini trả rỗng hoặc lỡ trả nguyên cả đoạn dài bất thường → giữ câu gốc.
      if (rewritten && rewritten.length <= 4000) return rewritten;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Viết lại câu hỏi độc lập thất bại: ${msg}`);
    }

    return lastUser;
  }

  /**
   * Thực thi nhánh xử lý theo intent. Trả về phần dữ liệu để ghép vào ChatResult.
   * Nhánh chưa triển khai (ky_thuat, don_hang, khac) trả {} → dùng INTENT_LABEL.
   */
  private async runIntentBranch(
    intent: Intent,
    lastUser: string | undefined,
    messages: ChatMessageDto[],
    comparedProductIds?: string[],
    mentionedDisease?: string,
    // Slot triệu chứng do classifyIntent trích kèm. undefined khi vào bằng luật từ
    // khóa (chưa gọi Gemini) → nhánh trieu_chung tự gọi để lấy.
    slots?: SymptomSlots,
    // Mâu thuẫn Gemini báo kèm slot. undefined khi chưa gọi Gemini.
    conflict?: SlotConflict | null,
  ): Promise<{
    reply?: string;
    products?: ChatProduct[];
    diagnosis?: Diagnosis;
    sources?: string[];
    diseaseChoices?: DiseaseChoice[];
    symptomOptions?: DimOption[];
  }> {
    // Nhánh khac (chào hỏi / ngoài phạm vi) không cần truy hồi → câu trả lời cố định.
    if (intent === 'khac') {
      return { reply: this.khacReply() };
    }
    // Nhánh so_sanh: ưu tiên SP do FE gửi kèm (comparedProductIds); nếu rỗng thì
    // fallback tìm theo câu hỏi. Đây là nhánh DUY NHẤT hay có câu nối tiếp mất ngữ
    // cảnh ("loại nào tốt hơn?") → viết lại thành câu độc lập cho khâu fallback
    // vector search. Các nhánh khác dùng thẳng câu gốc, khỏi tốn request Gemini.
    if (intent === 'so_sanh') {
      const retrievalText = await this.buildRetrievalText(messages, lastUser);
      const res = await this.handleSoSanh(retrievalText, comparedProductIds);
      return { reply: res.reply, products: res.products };
    }
    if (!lastUser) return {};
    if (intent === 'trieu_chung') {
      // Vào bằng luật từ khóa thì chưa có slot (chưa gọi Gemini) → gọi phân loại
      // để lấy slot. Nhánh này BẮT BUỘC có slot mới chạy được vòng hỏi-thêm.
      let effectiveSlots = slots;
      let effectiveConflict = conflict;
      let disease = mentionedDisease;
      if (!effectiveSlots) {
        try {
          // Truyền slot cũ để Gemini soát được mâu thuẫn ở lối vào này nữa —
          // không truyền thì nó không biết lượt trước người dùng đã tả gì.
          const res = await this.classifyIntent(
            messages,
            this.phienDangDo(messages)?.slots,
          );
          effectiveSlots = res.slots;
          effectiveConflict = res.conflict;
          disease = disease || res.mentionedDisease;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            `Trích slot cho nhánh luật từ khóa thất bại: ${msg} → dùng cách cũ`,
          );
        }
      }

      if (effectiveSlots) {
        const diag = await this.handleTrieuChungBySlots(
          lastUser,
          effectiveSlots,
          messages,
          disease,
          effectiveConflict,
        );
        return {
          reply: diag.reply,
          products: diag.products,
          diagnosis: diag.diagnosis,
          diseaseChoices: diag.diseaseChoices,
          symptomOptions: diag.symptomOptions,
        };
      }

      // Không lấy được slot (LLM lỗi/hết quota) → HỎI LẠI triệu chứng, không đoán.
      //
      // Trước đây chỗ này rơi về vector search trên cả đoạn mô tả; nhánh đó đã gỡ
      // cùng với `Disease.embedding` vì chẩn đoán giờ chấm theo từng chiều. Không
      // có slot thì không chấm được chiều nào, mà đoán bừa một tên bệnh còn tệ hơn
      // hỏi thêm một câu.
      if (disease) {
        const rejected = await this.rejectUnknownDiseaseName(disease);
        if (rejected) return rejected;
      }
      return { reply: this.askMoreSymptomsReply(), products: [] };
    }
    if (intent === 'san_pham') {
      const res = await this.handleSanPham(lastUser, mentionedDisease);
      return { reply: res.reply, products: res.products };
    }
    if (intent === 'ky_thuat') {
      // Viết lại câu nối tiếp thành câu độc lập TRƯỚC khi đem đi vector search.
      //
      // Vì sao nhánh này cần (đã gặp thật): "lúa đẻ nhánh bón phân gì?" → bot trả
      // lời về đợt bón thúc lần 2 → "bón bao nhiêu ký?" thì câu sau embed ra vector
      // của một câu KHÔNG CÓ CHỦ ĐỀ. Nó vẫn khớp tài liệu phân bón nhờ chữ "bón"
      // nên có vẻ chạy được, nhưng trả về lượng phân CẢ VỤ (90-100 kg N/ha) thay vì
      // lượng cho đợt đẻ nhánh — sai ngữ cảnh mà không lộ ra là sai.
      //
      // `buildRetrievalText` tự bỏ qua lượt đầu (chưa có gì để gộp) nên chỉ tốn
      // thêm request Gemini từ lượt thứ hai trở đi.
      const retrievalText = await this.buildRetrievalText(messages, lastUser);
      const res = await this.handleKyThuat(retrievalText ?? lastUser);
      return { reply: res.reply, sources: res.sources };
    }
    return {};
  }

  /**
   * Câu trả lời cố định cho nhánh khac: vừa đáp lại chào hỏi/cảm ơn, vừa nhắc lại
   * phạm vi hỗ trợ để hướng người dùng về đúng chủ đề cây lúa (không gọi Gemini).
   */
  private khacReply(): string {
    return (
      'Mình là trợ lý ảo của TP Agri 🌾, chuyên hỗ trợ về cây lúa. Mình có thể giúp bạn:\n' +
      '• Chẩn đoán bệnh lúa (mô tả triệu chứng hoặc gửi ảnh lá lúa)\n' +
      '• Tư vấn thuốc & phân bón phù hợp\n' +
      '• Giải đáp kỹ thuật canh tác lúa\n' +
      'Bạn cứ hỏi mình thoải mái nhé!'
    );
  }

  /**
   * Map Disease (DB) → DiseaseChoice (thẻ chọn cho FE). Dùng chung cho cả nhánh mô
   * tả bằng chữ lẫn nhánh gửi ảnh.
   *
   * Bỏ qua bệnh thiếu keyFeatures — thẻ không có đặc trưng thì người dùng lấy gì
   * đối chiếu. Sinh keyFeatures bằng scripts/extract-disease-key-features.ts.
   */
  private toDiseaseChoices(diseases: Disease[]): DiseaseChoice[] {
    return diseases
      .filter(
        (d) =>
          d.keyFeatures?.viTri && d.keyFeatures?.hinhDang && d.keyFeatures?.mauSac,
      )
      .slice(0, DISEASE_CHOICE_LIMIT)
      .map((d) => {
        const kf = d.keyFeatures!;
        return {
          slug: d.slug,
          name: d.name,
          image: d.images?.[0]?.url ?? null,
          viTri: kf.viTri,
          hinhDang: kf.hinhDang,
          mauSac: kf.mauSac,
          giaiDoan: kf.giaiDoan,
          // Gửi thẳng SLUG, không gửi mô tả triệu chứng: bấm thẻ là người dùng đã
          // đối chiếu ruộng nhà mình với đặc trưng in trên thẻ và chốt "đúng bệnh
          // này". Backend nạp đúng bệnh đó ra trả lời, không chấm điểm lại — chấm
          // lại vừa thừa vừa có thể ra bệnh khác cái họ vừa bấm. Xem CHOICE_PREFIX.
          query: `${CHOICE_PREFIX}${d.slug}`,
        };
      });
  }

  /**
   * Chưa chốt được bệnh → đưa các bệnh gần nhất kèm đặc trưng để người dùng TỰ
   * ĐỐI CHIẾU với ruộng nhà mình rồi chọn, thay vì bắt họ gõ lại mô tả.
   *
   * Vì sao cho chọn nguyên bệnh (không cho chọn từng đặc điểm rồi ghép): đã đo
   * 80 tổ hợp ghép từ 3 chiều (vị trí + hình dạng + màu) — 31/75 tổ hợp mâu thuẫn
   * vẫn bị vector search chốt bừa thành một bệnh, và không tách được bằng ngưỡng
   * vì tổ hợp sai lại có gap CAO HƠN tổ hợp đúng. Cho chọn nguyên bệnh thì mỗi
   * lựa chọn là một mô tả trọn vẹn, không thể ghép chéo nên không phát sinh ca sai.
   *
   * @param candidates các bệnh khớp nhất, đã sắp theo score giảm dần
   */
  private askWithDiseaseChoices(
    candidates: Disease[],
  ): { reply: string; products: ChatProduct[]; diseaseChoices?: DiseaseChoice[] } {
    const choices = this.toDiseaseChoices(candidates);

    // Không bệnh nào có keyFeatures → quay về cách hỏi bằng text như trước.
    if (choices.length === 0) {
      return { reply: this.askMoreSymptomsReply(), products: [] };
    }

    // KHÔNG lặp lại lý do "chưa chốt được" ở đây: phần đó do insufficientHint()
    // đặt ngay trước (xem chỗ gọi ở nhánh 'insufficient'). Đoạn này chỉ nói người
    // dùng LÀM GÌ tiếp — nói lại lý do sẽ thành hai câu chồng nhau, mà câu ở đây
    // ("chưa đủ thông tin") còn đá nhau với câu kia ("khớp nhiều bệnh gần giống").
    //
    // Cũng KHÔNG hỏi lại "vết bệnh nằm ở đâu, hình dạng, màu sắc": tới được nhánh
    // này là người dùng đã tả qua các chiều đó rồi (chính vì thế mới có candidates
    // để dựng thẻ). Bảo họ tả lại đúng thứ vừa tả là bắt làm lại việc đã làm.
    return {
      reply:
        'Bạn xem vết bệnh trên ruộng nhà mình giống mô tả nào nhất bên dưới rồi ' +
        'chọn giúp mình nhé.\n\n' +
        'Nếu không giống mô tả nào, bạn gửi mình một tấm ảnh chụp cận cảnh vết bệnh ' +
        '(đủ sáng, rõ nét), mình chẩn đoán chính xác hơn.',
      products: [],
      diseaseChoices: choices,
    };
  }

  /**
   * Người dùng đã BẤM THẺ BỆNH → trả thẳng bệnh đó, KHÔNG chẩn đoán lại.
   *
   * Đây là điểm kết của vòng lặp chẩn đoán: bot đã tự nhận là chưa phân định được
   * nên mới bung thẻ, người dùng nhìn ảnh + đặc trưng rồi chỉ đúng bệnh — thông tin
   * họ vừa cung cấp ĐÁNG TIN HƠN mọi điểm số embedding tính lại được. Chạy lại vòng
   * trích slot → chấm điểm → decideNext vừa tốn thêm mấy lượt gọi Gemini/embedding,
   * vừa có thể phủ nhận chính lựa chọn của họ (xem CHOICE_PREFIX).
   *
   * Câu trả lời dựng THẲNG TỪ DB, không nhờ Gemini diễn đạt: `composeDiagnosisReply`
   * nhận "mô tả của người dùng" để dẫn dắt câu, mà ở đây người dùng không tả gì cả —
   * họ bấm một cái thẻ. Dựng từ DB cũng bỏ được một lượt gọi Gemini nữa, nên bấm thẻ
   * là ĐƯỜNG KHÔNG TỐN REQUEST NÀO.
   *
   * `confidence` để 1 và `diagnosis` dùng score 1: mức chắc chắn ở đây do người dùng
   * xác nhận chứ không phải máy đo, nên không có cosine nào để quy ra %.
   */
  private async replyChosenDisease(slug: string): Promise<ChatResult> {
    const [disease] = await this.loadDiseasesBySlugs([slug]);

    // Slug không còn trong DB (bệnh vừa bị admin ẩn/xóa giữa chừng) → không bịa,
    // quay về mời tả lại. Hiếm nhưng phải có nhánh này vì slug đi vòng qua FE.
    if (!disease) {
      this.logger.warn(`Thẻ bệnh trỏ tới slug không tồn tại: ${slug}`);
      return {
        intent: 'trieu_chung',
        confidence: 0,
        reason: 'Thẻ bệnh trỏ tới bệnh không còn trong dữ liệu',
        reply: this.askMoreSymptomsReply(),
        source: 'rule',
      };
    }

    const products = await this.loadRecommendedProducts(
      disease.recommendedProductIds ?? [],
    );

    // "Bạn đã chọn" chứ không phải "theo mô tả của bạn": nói đúng việc vừa xảy ra —
    // chính người dùng chốt bệnh này, bot chỉ tra thông tin ra.
    const intro = `Vậy nhiều khả năng ruộng nhà mình bị **${disease.name}**.`;
    const desc = disease.description ? `\n\n${disease.description}` : '';
    const meds = products.length
      ? '\n\nBạn tham khảo các sản phẩm gợi ý bên dưới nhé.'
      : '';

    return {
      intent: 'trieu_chung',
      confidence: 1,
      reason: 'Người dùng chọn thẻ bệnh',
      // SESSION_END_MARKER: phiên chẩn đoán KẾT THÚC ở đây. Không có marker thì
      // `phienDangDo` tưởng còn dở, lượt sau người dùng hỏi chuyện khác lại bị khóa
      // vào nhánh trieu_chung và gộp lẫn slot của phiên đã xong.
      reply: `${intro}${desc}${meds}` + SESSION_END_MARKER,
      source: 'rule',
      diagnosis: this.buildDiagnosis(disease, 1),
      ...(products.length ? { products: this.toProductCards(products) } : {}),
    };
  }

  /**
   * Câu hỏi lại khi mô tả triệu chứng chưa đủ để chốt bệnh — dùng cho cả 2 ca ở
   * nhánh trieu_chung: (a) không có bệnh nào qua ngưỡng, (b) nhiều bệnh khớp sát
   * nhau (gap nhỏ). Gợi ý đúng các chiều phân biệt (vị trí, màu, hình dạng, giai
   * đoạn) + mời gửi ảnh để chẩn đoán chắc hơn.
   *
   * Chỉ dùng khi KHÔNG có bệnh nào đủ dữ liệu để hiện thẻ chọn
   * (xem askWithDiseaseChoices).
   */
  private askMoreSymptomsReply(): string {
    // Gợi ý bám sát các CHIỀU + ví dụ CÓ THẬT trong symptoms của DB (lá/cổ bông/vỏ
    // hạt; hình thoi/đốm bầu dục/sọc giọt dầu; xám nâu vàng bạc trắng; giai đoạn
    // đẻ nhánh–trổ–chín) để người dùng mô tả trúng từ khóa, tăng khả năng khớp đúng
    // bệnh thay vì bị hỏi lại tiếp. Xem scripts/_dump-symptoms.ts.
    return (
      'Mô tả của bạn còn hơi ít nên mình chưa dám khẳng định bệnh. Bạn tả rõ thêm mấy ý này giúp mình nhé:\n' +
      '• Vết bệnh nằm ở đâu: trên phiến lá, mép/chóp lá, bẹ, cổ bông, hay trên hạt lúa?\n' +
      '• Hình dạng vết bệnh thế nào: đốm hình thoi (mắt én), đốm bầu dục như hạt vừng, sọc dài như giọt dầu, hay mảng loang?\n' +
      '• Màu sắc vết bệnh: nâu, xám, vàng, hay khô bạc trắng? Vết có viền/quầng vàng quanh không?\n' +
      'Ví dụ: "lá có vết hình thoi viền nâu, giữa xám trắng" hoặc "cổ bông thâm đen, bông lép lửng".\n' +
      'Hoặc bạn gửi mình một tấm ảnh cận cảnh vết bệnh, mình sẽ chẩn đoán chính xác hơn.'
    );
  }

  /* ─────────────────────────────────────────
     Nhánh ky_thuat — RAG kỹ thuật canh tác lúa
     Retrieval: Atlas Vector Search trên technique_chunks (đoạn tài liệu admin upload).
     Generation: Gemini tổng hợp câu trả lời CHỈ từ các đoạn tìm được, không bịa.
  ───────────────────────────────────────── */

  /**
   * Trả lời câu hỏi kỹ thuật canh tác từ tài liệu đã nạp.
   * 1) Embedding câu hỏi → 2) vector search top-N đoạn tài liệu → 3) Gemini tổng
   * hợp câu trả lời (hoặc nói chưa có tài liệu nếu không tìm được đoạn liên quan).
   */
  /**
   * @param userText câu hỏi ĐÃ viết lại thành độc lập (xem buildRetrievalText),
   *   không phải câu người dùng gõ. Dùng cho CẢ hai việc là cố ý: vector search
   *   cần đủ ngữ cảnh để tìm đúng đoạn, mà Gemini soạn câu trả lời cũng cần biết
   *   đang hỏi về giai đoạn/đối tượng nào — đưa câu gõ tắt ("bón bao nhiêu ký")
   *   thì nó trả lời chung chung cho cả vụ.
   */
  private async handleKyThuat(
    userText: string,
  ): Promise<{ reply: string; sources?: string[] }> {
    // Không có embedding (chưa cấu hình key) → không truy hồi được tài liệu.
    if (!this.embeddingService.enabled) {
      return { reply: this.kyThuatFallbackReply() };
    }

    let queryVector: number[];
    try {
      queryVector = await this.embeddingService.embedQuery(userText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Embedding câu hỏi kỹ thuật thất bại: ${msg}`);
      return { reply: this.kyThuatFallbackReply() };
    }
    if (queryVector.length !== EMBEDDING_DIM) {
      return { reply: this.kyThuatFallbackReply() };
    }

    const chunks = await this.techniquesService.searchRelevant(
      queryVector,
      TECHNIQUE_LIMIT,
      TECHNIQUE_MIN_SCORE,
    );

    // Không tìm được đoạn tài liệu nào đủ liên quan → trả lời an toàn, không bịa.
    if (chunks.length === 0) {
      return { reply: this.kyThuatFallbackReply() };
    }

    const reply = await this.composeTechniqueReply(userText, chunks);

    // Tên tài liệu nguồn (distinct) để FE hiển thị "Nguồn: ..." — cho người dùng
    // thấy câu trả lời lấy từ tài liệu thật, không phải AI bịa.
    const sources = [...new Set(chunks.map((c) => c.docTitle))];
    return { reply, sources };
  }

  /** Câu trả lời an toàn khi nhánh ky_thuat không có/không tìm được tài liệu. */
  private kyThuatFallbackReply(): string {
    return (
      'Hiện mình chưa có tài liệu phù hợp để trả lời câu hỏi kỹ thuật này. ' +
      'Bạn thử hỏi lại cụ thể hơn giúp mình nhé, ví dụ nói rõ giai đoạn sinh trưởng ' +
      'của lúa, loại đất hoặc mùa vụ (Đông Xuân / Hè Thu), mình sẽ tra lại tài liệu ' +
      'và trả lời bạn.'
    );
  }

  /**
   * Gemini tổng hợp câu trả lời kỹ thuật từ các đoạn tài liệu tìm được (RAG).
   * Context = nội dung các chunk; mô hình chỉ được dùng dữ liệu này, không bịa.
   */
  private async composeTechniqueReply(
    userText: string,
    chunks: { content: string; docTitle: string; score: number }[],
  ): Promise<string> {
    const context = chunks
      .map((c, i) => `[Đoạn ${i + 1} — nguồn: ${c.docTitle}]\n${c.content}`)
      .join('\n\n');

    try {
      const response = await this.generate({
        model: MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Người dùng hỏi: "${userText}"\n\nCÁC ĐOẠN TÀI LIỆU (chỉ dùng dữ liệu này):\n${context}`,
              },
            ],
          },
        ],
        config: {
          systemInstruction: TECHNIQUE_INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });

      const reply = this.boDauGachNgang((response.text ?? '').trim());
      if (reply) return reply;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Diễn đạt câu trả lời kỹ thuật thất bại: ${msg}`);
    }

    // Fallback nếu Gemini lỗi/rỗng: trả nguyên đoạn tài liệu khớp nhất.
    return `Theo tài liệu kỹ thuật, bạn tham khảo thông tin sau nhé:\n\n${chunks[0].content}`;
  }

  /* ─────────────────────────────────────────
     Nhánh trieu_chung — RAG chẩn đoán bệnh lúa
     Retrieval: Atlas Vector Search lấy bệnh gần nghĩa nhất.
     Generation: Gemini diễn đạt câu tư vấn + đính kèm thuốc gợi ý.
  ───────────────────────────────────────── */

  /**
   * Nhúng TOÀN BỘ state chẩn đoán vào cuối câu hỏi của bot, dạng ký tự ẩn.
   *
   * Vì kiến trúc STATELESS (không có bảng diagnosis_sessions như tài liệu mục 7.7),
   * state phải nằm trong chính hội thoại mà FE gửi lại. Mã hóa bằng ký tự
   * zero-width (U+200B/U+200C) nên người dùng không nhìn thấy và FE không phải sửa
   * gì — vẫn gửi `messages` như đang làm.
   *
   * Vì sao mang cả SLOT chứ không chỉ tên chiều đã hỏi (đã sửa sau khi đo):
   * bản đầu chỉ đánh dấu chiều rồi mỗi lượt trích LẠI slot cũ từ lời người dùng
   * trong lịch sử. Nhưng LLM không cho kết quả giống hệt giữa hai lần gọi khác ngữ
   * cảnh — cùng câu "lúa có các đốm nâu", lượt 1 trích được viTri=["trên lá"],
   * lúc trích lại thì mất viTri. Slot cũ đổi giữa chừng làm bot hỏi lại đúng chiều
   * người dùng vừa tả. Trích MỘT LẦN rồi mang theo thì state bất biến.
   *
   * Lợi thêm: bỏ hẳn 1 request Gemini/lượt (trước đây phải gọi lại để trích slot cũ).
   */
  private encodeState(state: DiagnosisState): string {
    const payload = JSON.stringify({
      s: state.slots,
      a: state.askedDims,
      t: state.turnCount,
    });
    // base64 rồi map mỗi bit sang 1 trong 2 ký tự zero-width.
    const b64 = Buffer.from(payload, 'utf8').toString('base64');
    const hidden = [...b64]
      .map((ch) => {
        const code = ch.charCodeAt(0);
        return [...code.toString(2).padStart(8, '0')]
          .map((bit) => (bit === '1' ? '​' : '‌'))
          .join('');
      })
      .join('');
    return STATE_MARKER_START + hidden;
  }

  /**
   * Đang giữa phiên chẩn đoán, có được RỜI sang nhánh khác không?
   *
   * Mặc định là KHÔNG (xem lớp 0): câu trả lời triệu chứng hay bị xếp nhầm sang
   * nhánh khác, cho thoát dễ thì mất phiên đang dở. Chỉ thoát khi cả ba điều kiện
   * dưới đây cùng đúng — bắt chặt để lỗi nghiêng về phía "giữ phiên".
   *
   * 1. Intent khác `trieu_chung` VÀ khác `khac`. Vế đầu hiển nhiên nhưng phải kể ra
   *    vì chính nó là thứ lớp 0 đang bỏ qua; vế sau chặn câu xã giao chen ngang.
   *
   * 2. Confidence ≥ MIN_CONFIDENCE_THOAT_PHIEN. Gemini phải CHẮC CHẮN, không phải
   *    đoán mò. Ca thật gặp phải ("npk giá như nào") ra confidence 1.
   *
   * 3. KHÔNG trích được slot triệu chứng nào. Đây là điều kiện gánh phần lớn việc:
   *    còn tả dấu hiệu thì vẫn là đang chẩn đoán, kể cả câu có lẫn từ khóa nhánh
   *    khác. Ca mà comment lớp 0 lo ("Sắp thu hoạch, lúa già, ruộng đất xấu" bị xếp
   *    thành ky_thuat) có slot `giaiDoan` nên vẫn bị giữ lại đúng như trước.
   *
   * Mâu thuẫn slot cũng chặn thoát: Gemini chỉ soát mâu thuẫn khi thấy người dùng
   * đang tả triệu chứng, nên có mâu thuẫn nghĩa là câu này vẫn thuộc phiên chẩn đoán.
   */
  private dieuKienThoatPhien(phanLoai: {
    intent: Intent;
    confidence: number;
    slots: SymptomSlots;
    conflict?: SlotConflict | null;
  }): boolean {
    if (phanLoai.intent === 'trieu_chung') return false;
    // `khac` là chào hỏi/cảm ơn — câu xã giao chen giữa phiên ("cảm ơn bạn nhé")
    // KHÔNG phải đổi chủ đề. Đóng phiên ở đây thì người dùng tả tiếp ở lượt sau là
    // mất sạch slot đã tả, mà họ chẳng làm gì sai cả.
    if (phanLoai.intent === 'khac') return false;
    if (phanLoai.confidence < MIN_CONFIDENCE_THOAT_PHIEN) return false;
    if (filledDims(phanLoai.slots).length > 0) return false;
    if (phanLoai.conflict) return false;
    return true;
  }

  /** Đọc lại state từ ký tự ẩn trong một câu trả lời của bot. Null nếu không có. */
  private decodeState(text: string): DiagnosisState | null {
    const at = text.indexOf(STATE_MARKER_START);
    if (at === -1) return null;

    const bits = text
      .slice(at + STATE_MARKER_START.length)
      .replace(/[^​‌]/g, '');
    if (bits.length < 8) return null;

    try {
      let b64 = '';
      for (let i = 0; i + 8 <= bits.length; i += 8) {
        const byte = [...bits.slice(i, i + 8)]
          .map((c) => (c === '​' ? '1' : '0'))
          .join('');
        b64 += String.fromCharCode(parseInt(byte, 2));
      }
      const parsed = JSON.parse(
        Buffer.from(b64, 'base64').toString('utf8'),
      ) as { s?: SymptomSlots; a?: DiseaseDim[]; t?: number };

      return {
        slots: parsed.s ?? {},
        askedDims: (parsed.a ?? []).filter((d) => DISEASE_DIMS.includes(d)),
        turnCount: typeof parsed.t === 'number' ? parsed.t : 0,
      };
    } catch {
      // Marker hỏng (người dùng sửa tay / FE cắt chuỗi) → coi như phiên mới, vẫn
      // chạy được chứ không vỡ lượt.
      return null;
    }
  }

  /**
   * State của PHIÊN CHẨN ĐOÁN ĐANG DỞ, hoặc null nếu không có phiên nào đang dở.
   *
   * Quét NGƯỢC các câu bot, dừng ngay ở câu assistant đầu tiên gặp được:
   *  - có `SESSION_END_MARKER` (câu chốt bệnh) → phiên trước ĐÃ XONG → null
   *  - có state → phiên đang dở → trả state đó
   *  - không có gì → phiên trước đã bỏ dở (người dùng sang nhánh khác) → null
   *
   * Vì sao vẫn quét ngược dù luôn dừng ở câu bot đầu tiên: một lượt chốt bệnh trả
   * về CẢ thẻ chẩn đoán lẫn text, FE render thành nhiều bong bóng và có thể gửi lại
   * nhiều assistant message cho cùng một lượt. Câu mang dấu kết thúc không chắc là
   * câu cuối cùng, nên phải bỏ qua các bong bóng phụ (thẻ bệnh, thẻ thuốc — nội
   * dung rỗng) để tới được câu text thật.
   *
   * Đây là chỗ RESET phiên: người dùng hỏi bệnh MỚI sau khi bot đã chốt phải được
   * bắt đầu sạch, không gộp triệu chứng hai cây lúa khác nhau vào một lần chẩn đoán.
   *
   * Dùng cho HAI việc, cùng một nguồn sự thật để không bao giờ lệch nhau:
   *  - Có đang giữa phiên không → khóa intent vào nhánh trieu_chung, khỏi phân loại
   *    lại (câu trả lời triệu chứng thường không có chữ nào về bệnh nên hay bị
   *    Gemini xếp nhầm sang `ky_thuat`).
   *  - Lấy slot/askedDims/turnCount đã tích lũy.
   */
  private phienDangDo(messages: ChatMessageDto[]): DiagnosisState | null {
    for (const m of [...messages].reverse()) {
      if (m.role !== 'assistant') continue;

      const content = m.content ?? '';

      // Bong bóng phụ của cùng một lượt (thẻ bệnh/thẻ thuốc gửi kèm, không có chữ)
      // → chưa phải câu trả lời thật, đi tiếp để tìm câu text.
      if (!content.trim()) continue;

      // Câu chốt bệnh — mọi thứ trước nó thuộc phiên đã xong, đừng nhặt nữa.
      if (content.includes(SESSION_END_MARKER)) return null;

      // Câu bot đầu tiên có chữ mà KHÔNG mang state → phiên trước đã bỏ dở (người
      // dùng xen câu nhánh khác) → coi như hết phiên, không quét tiếp về trước.
      return this.decodeState(content);
    }
    return null;
  }

  /**
   * Chẩn đoán bệnh từ mô tả triệu chứng — vòng lặp slot-filling.
   *
   * Flow theo tài liệu RAG_benhlua.pdf (mục 14, 20, 21, 23): LLM trích slot theo
   * chiều → chấm điểm từng bệnh → đủ căn cứ thì chốt, chưa đủ thì hỏi thêm ĐÚNG
   * chiều đang phân vân, hết lượt thì bung thẻ bệnh cho người dùng chọn.
   *
   * Khác tài liệu ở khâu chấm điểm: thay bảng trọng số triệu chứng gán tay bằng so
   * embedding với chunk cùng chiều (xem DimScoringService).
   *
   * @param slots slot Gemini vừa trích từ tin nhắn mới nhất
   * @param messages toàn bộ hội thoại — để suy lại chiều đã hỏi (stateless)
   * @param conflictLLM mâu thuẫn Gemini báo trong cùng request phân loại (mục 33)
   */
  private async handleTrieuChungBySlots(
    userText: string,
    slots: SymptomSlots,
    messages: ChatMessageDto[],
    mentionedDisease?: string,
    conflictLLM?: SlotConflict | null,
  ): Promise<{
    reply: string;
    products: ChatProduct[];
    diagnosis?: Diagnosis;
    diseaseChoices?: DiseaseChoice[];
    symptomOptions?: DimOption[];
  }> {
    // B0: gọi thẳng tên bệnh KHÔNG có trong DB → dừng luôn, không đoán.
    // Giữ nguyên cơ chế cũ: đối chiếu tên là tất định nên không phụ thuộc điểm số.
    //
    // Tên CÓ trong DB thì KHÔNG chốt bệnh theo tên: người dùng vẫn phải đi hết vòng
    // hỏi 4 chiều như mọi ca khác. Tên họ gọi phần lớn là ĐOÁN — đạo ôn lá và đốm
    // nâu giai đoạn đầu nhìn rất giống nhau — nên tin theo tên là bỏ qua chính cơ
    // chế chấm điểm sinh ra để phân biệt chúng.
    if (mentionedDisease) {
      const rejected = await this.rejectUnknownDiseaseName(mentionedDisease);
      if (rejected) return rejected;
    }

    // B1: gộp slot của lượt này với state của lượt trước (đọc từ ký tự ẩn trong
    // câu trả lời gần nhất của bot — xem encodeState).
    //
    // Lượt BẤM NÚT: lấy nguyên văn cụm người dùng chọn làm giá trị của chiều đó,
    // KHÔNG dùng slot Gemini vừa trích — nút đã mang sẵn cụm chuẩn viết bám chunk
    // và biết chắc thuộc chiều nào, cho Gemini diễn đạt lại chỉ có hại.
    // Xem OPTION_RESOLVE_PREFIX.
    const daBamNut = parseResolveValue(userText.trim());

    // Phiên trước đã chốt bệnh → `phienDangDo` trả null → bắt đầu SẠCH. Nhờ vậy
    // người dùng hỏi bệnh mới không bị gộp lẫn triệu chứng của phiên cũ.
    //
    // Ca BẤM THẺ BỆNH không tới được đây: `chatInternal` chặn trước và trả thẳng
    // bệnh được chọn (xem replyChosenDisease).
    const RONG = { slots: {}, askedDims: [] as DiseaseDim[], turnCount: 0 };
    const truoc = this.phienDangDo(messages) ?? RONG;

    // Bấm nút thì cụm đã chuẩn sẵn: gán thẳng vào ĐÚNG chiều ghi trong nút, bỏ
    // qua slot Gemini vừa trích. Cả nút gỡ mâu thuẫn lẫn nút trả lời thường đều
    // GHI ĐÈ chiều đó — `mergeSlots` giữ mỗi chiều một giá trị nên lời sau (cụm
    // chuẩn của nút) thay lời trước.
    const slotsMoi = mergeSlots(
      truoc.slots,
      daBamNut ? { [daBamNut.dim]: [daBamNut.value] } : slots,
    );

    const state: DiagnosisState = {
      slots: slotsMoi,
      askedDims: truoc.askedDims,
      turnCount: truoc.turnCount,
    };

    // B2: có mâu thuẫn thì KHÔNG chấm điểm — điểm chấm trên slot mâu thuẫn vô
    // nghĩa (mỗi bệnh tự nhặt cụm có lợi cho nó) nên tính ra cũng vứt đi.
    //
    // Lượt BẤM NÚT thì bỏ qua mâu thuẫn: cụm của nút là giá trị chuẩn do chính bot
    // đưa ra, không phải lời người dùng tự sửa. Riêng nút gỡ mâu thuẫn còn là CÂU
    // TRẢ LỜI cho câu hỏi mâu thuẫn — nhận tiếp thì bot hỏi lại y hệt, lặp vô hạn.
    const conflict = daBamNut ? null : (conflictLLM ?? null);

    // Chưa chạm trần lượt thì hỏi gỡ mâu thuẫn NGAY, khỏi tốn công chấm điểm.
    // Chạm trần rồi thì vẫn phải chấm để còn bung thẻ bệnh cho người dùng chọn.
    if (conflict && truoc.turnCount < THRESHOLDS.MAX_ASK_TURNS) {
      const outcome = decideNext(state, [], [], conflict);
      if (outcome.kind === 'conflict') {
        this.logger.log(
          `[trieu_chung] mâu thuẫn chiều ${conflict.dim} → hỏi lại, bỏ qua chấm điểm`,
        );
        return {
          reply:
            outcome.question +
            this.encodeState({
              // GIỮ NGUYÊN slot: lượt sau người dùng bấm nút mang sẵn cụm nguyên văn
              // (OPTION_RESOLVE_PREFIX) và chiều đó được GHI ĐÈ còn đúng một giá trị,
              // nên không cần gỡ trước. Gỡ ở đây lại hỏng ca người dùng lơ câu hỏi và
              // tả sang chuyện khác — mất trắng cả hai cụm họ đã nói.
              slots: state.slots,
              // KHÔNG đánh dấu chiều này là "đã hỏi": đây là câu gỡ mâu thuẫn, không
              // phải câu thu thập chiều mới. Đánh dấu thì vòng lặp tưởng đã có đáp án
              // cho chiều đó và bỏ qua nó khi chọn chiều hỏi tiếp (ASKABLE_DIMS).
              askedDims: state.askedDims,
              turnCount: state.turnCount + 1,
            }),
          products: [],
          symptomOptions: outcome.options,
        };
      }
    }

    const scores = await this.dimScoringService.scoreDiseases(state.slots);

    if (scores.length === 0) {
      // Người dùng CÓ tả dấu hiệu mà vẫn không chấm được điểm → chunk theo chiều
      // chưa có/chưa embed được, chứ không phải mô tả thiếu. Đây là LỖI DỮ LIỆU
      // của admin nên log ở mức error để còn thấy mà đi bổ sung chiều; không còn
      // nhánh vector search cũ để rơi về nữa, và đoán bừa thì tệ hơn hỏi lại.
      if (filledDims(state.slots).length > 0) {
        this.logger.error(
          'Không chấm được điểm theo chiều — disease_dim_chunks rỗng hoặc thiếu vector. ' +
            'Vào trang admin "Chiều nhận dạng" bổ sung/sinh lại vector cho các bệnh.',
        );
      }

      // Chưa tả dấu hiệu nào (vd chỉ gọi tên bệnh) → hỏi cho có thông tin trước,
      // đúng tinh thần tài liệu mục 33: chưa có triệu chứng thì chưa truy xuất sâu.
      return { reply: this.askMoreSymptomsReply(), products: [] };
    }

    // B3: xếp hạng chiều nào phân biệt được các ứng viên đang dẫn đầu.
    const filled = filledDims(state.slots);
    const nextDims = await this.dimScoringService.rankDiscriminativeDims(
      scores.slice(0, 3).map((s) => s.slug),
      [...state.askedDims, ...filled],
    );

    // B4: quyết định chốt / hỏi thêm / bung thẻ.
    //
    // KHÔNG truyền conflict: mâu thuẫn đã xử ở B2 rồi. Tới được đây nghĩa là hoặc
    // không có mâu thuẫn, hoặc có nhưng đã chạm trần lượt hỏi — ca thứ hai phải đi
    // tiếp bằng điểm để còn bung thẻ bệnh, không được hỏi lại nữa.
    const outcome = decideNext(state, scores, nextDims, null);

    this.logger.log(
      `[trieu_chung] chiều=${filled.join(',') || '-'} lượt=${state.turnCount} ` +
        `top1=${scores[0].name}:${scores[0].score.toFixed(3)} ` +
        `top2=${scores[1]?.name ?? '-'}:${scores[1]?.score.toFixed(3) ?? '-'} ` +
        `→ ${outcome.kind}${outcome.kind === 'insufficient' ? `(${outcome.reason})` : ''}`,
    );

    if (outcome.kind === 'need_more') {
      // Nhúng state (slot đã gộp + chiều đã hỏi + số lượt) vào cuối câu hỏi để
      // lượt sau đọc lại được mà không phải trích lại slot cũ.
      return {
        reply:
          outcome.question +
          this.encodeState({
            slots: state.slots,
            askedDims: [...state.askedDims, outcome.dim],
            turnCount: state.turnCount + 1,
          }),
        products: [],
        // Nút bấm cho FE — người dùng chọn thay vì phải gõ tả bằng chữ.
        symptomOptions: outcome.options,
      };
    }

    if (outcome.kind === 'insufficient') {
      const diseases = await this.loadDiseasesBySlugs(
        outcome.candidates.map((c) => c.slug),
      );
      const asked = this.askWithDiseaseChoices(diseases);

      // GIỮ state kèm thẻ bệnh: người dùng có thể không chọn thẻ nào mà tả thêm
      // ("à quên, vết còn có quầng vàng nữa"). Không giữ thì lời tả đó bị coi là
      // phiên MỚI, mất sạch những gì họ đã trả lời — bot hỏi lại từ đầu.
      //
      // `askedDims` giữ nguyên nên vòng lặp không hỏi lại chiều đã hỏi; chỉ chấm
      // điểm lại trên slot đầy đủ hơn. Hết lượt thì `MAX_ASK_TURNS` vẫn chặn.
      return {
        ...asked,
        reply:
          `${insufficientHint(outcome.reason)}\n\n${asked.reply}` +
          this.encodeState({
            slots: state.slots,
            askedDims: state.askedDims,
            turnCount: state.turnCount + 1,
          }),
      };
    }

    // Không xảy ra: `decideNext` ở B4 nhận conflict = null nên không thể trả nhánh
    // này. Giữ lại để TypeScript thu hẹp union, và để nếu sau này ai đó truyền
    // conflict vào lại thì lỗi lộ ra ở log chứ không âm thầm chốt bệnh sai.
    if (outcome.kind === 'conflict') {
      this.logger.error('decideNext trả nhánh conflict ngoài dự kiến ở B4');
      return { reply: this.askMoreSymptomsReply(), products: [] };
    }

    // Chốt bệnh: lấy bản ghi đầy đủ để có ảnh + thuốc gợi ý.
    const [disease] = await this.loadDiseasesBySlugs([outcome.disease.slug]);
    if (!disease) {
      return { reply: this.askMoreSymptomsReply(), products: [] };
    }

    const diagnosis = this.buildDiagnosis(disease, outcome.score);
    const products = await this.loadRecommendedProducts(
      disease.recommendedProductIds ?? [],
    );
    const reply = await this.composeDiagnosisReply(userText, disease, products);

    // Đánh dấu KẾT THÚC PHIÊN: lượt sau người dùng tả bệnh khác phải bắt đầu sạch,
    // không cộng dồn vào slot của phiên vừa chốt. Xem SESSION_END_MARKER.
    return {
      reply: reply + SESSION_END_MARKER,
      products: this.toProductCards(products),
      diagnosis,
    };
  }


  /** Nạp Disease theo danh sách slug, GIỮ ĐÚNG thứ tự slug truyền vào. */
  private async loadDiseasesBySlugs(slugs: string[]): Promise<Disease[]> {
    if (slugs.length === 0) return [];
    try {
      const found = await this.diseasesRepository.find({
        where: { slug: { $in: slugs }, isActive: { $ne: false } },
      });
      const bySlug = new Map(found.map((d) => [d.slug, d]));
      return slugs
        .map((s) => bySlug.get(s))
        .filter((d): d is Disease => d !== undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Nạp bệnh theo slug thất bại: ${msg}`);
      return [];
    }
  }

  /**
   * Người dùng gọi thẳng tên bệnh KHÔNG có trong DB → trả câu từ chối, không đoán.
   * Trả null nghĩa là tên bệnh hợp lệ (hoặc không kiểm tra được) → cứ chạy tiếp.
   */
  private async rejectUnknownDiseaseName(
    mentionedDisease: string,
  ): Promise<{ reply: string; products: ChatProduct[] } | null> {
    let known: Disease | null = null;
    try {
      known = await this.findDiseaseByName(mentionedDisease);
    } catch (err) {
      // Lỗi DB → bỏ qua bước kiểm tra, để luồng chính chạy tiếp thay vì chặn oan.
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Tra bệnh theo tên (trieu_chung) thất bại: ${msg}`);
      return null;
    }

    if (known) return null;

    return {
      reply:
        `Bệnh ${mentionedDisease} hiện chưa có trong dữ liệu chẩn đoán của mình ` +
        'nên mình chưa dám kết luận.\n\n' +
        'Bạn mô tả giúp mình vết bệnh trên ruộng nhà mình nhé: nằm ở lá hay bẹ, ' +
        'hình dạng và màu sắc thế nào, lúa đang ở giai đoạn nào. Hoặc gửi ảnh cận ' +
        'cảnh vết bệnh để mình xem kỹ hơn. Nếu đúng là bệnh này thì bạn nên hỏi ' +
        'thêm cán bộ kỹ thuật ở địa phương để được hướng dẫn cụ thể.',
      products: [],
    };
  }

  /** Map Product (DB) → ChatProduct (thẻ gọn cho FE). Dùng chung cho mọi nhánh. */
  private toProductCards(products: Product[]): ChatProduct[] {
    return products.map((p) => ({
      id: p._id.toString(),
      name: p.name,
      price: p.salePrice ?? p.price,
      // Có salePrice nghĩa là đang giảm → giá gốc là p.price (để FE gạch ngang).
      originalPrice: p.salePrice != null ? p.price : null,
      image: p.images?.[0]?.url ?? null,
      rating: p.averageRating ?? 0,
      reviewCount: p.reviewCount ?? 0,
    }));
  }

  /**
   * Ánh xạ điểm cosine (trung bình các chiều, xem DimScoringService) sang thẻ
   * chẩn đoán cho FE:
   * - confidence: dùng thẳng điểm cosine → % (không co giãn).
   * - level: luôn 'cao'. Nơi gọi đã chốt được bệnh mới dựng thẻ này (dưới ngưỡng
   *   hoặc còn phân vân thì đã rẽ sang hỏi thêm/bung thẻ chọn từ trước), nên mọi
   *   ca tới đây đều coi là khớp — không chia nhỏ mức độ trong dải cosine hẹp.
   */
  private buildDiagnosis(disease: Disease, score: number): Diagnosis {
    const confidence = Math.round(Math.min(1, Math.max(0, score)) * 100);
    const level: DiagnosisLevel = 'cao';

    return {
      disease: disease.name,
      confidence,
      level,
      image: disease.images?.[0]?.url ?? null,
    };
  }

  /** Lấy thông tin các sản phẩm thuốc gợi ý (chỉ lấy bản đang active). */
  private async loadRecommendedProducts(ids: string[]): Promise<Product[]> {
    const objectIds = ids
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    if (objectIds.length === 0) return [];

    try {
      return await this.productsRepository.find({
        where: { _id: { $in: objectIds }, isActive: true } as any,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Tải thuốc gợi ý thất bại: ${msg}`);
      return [];
    }
  }

  /**
   * Gemini diễn đạt câu trả lời chẩn đoán. Context = bệnh + thuốc lấy từ DB; mô
   * hình chỉ được dùng dữ liệu này, không bịa thêm bệnh/thuốc khác.
   */
  private async composeDiagnosisReply(
    userText: string,
    disease: Disease,
    products: Product[],
  ): Promise<string> {
    // Chỉ báo CÓ/KHÔNG thuốc gợi ý để Gemini dẫn dắt câu — không đưa tên/giá vào
    // text (thuốc render thành thẻ riêng ở FE).
    const medsHint = products.length
      ? `Có ${products.length} sản phẩm thuốc gợi ý sẽ hiển thị bên dưới (đừng liệt kê tên/giá trong câu trả lời).`
      : 'Hiện chưa có thuốc gợi ý trong hệ thống (đừng nhắc đến thuốc).';

    const context = `BỆNH NGHI NGỜ (lấy từ cơ sở dữ liệu, chỉ dùng dữ liệu này):
Tên bệnh: ${disease.name}
Triệu chứng: ${(disease.symptoms ?? []).join('; ') || '(không có)'}
Mô tả: ${disease.description || '(không có)'}
${medsHint}`;

    try {
      const response = await this.generate({
        model: MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Người dùng mô tả: "${userText}"\n\n${context}`,
              },
            ],
          },
        ],
        config: {
          systemInstruction: DIAGNOSE_INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });

      const reply = this.boDauGachNgang((response.text ?? '').trim());
      if (reply) return reply;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Diễn đạt chẩn đoán thất bại: ${msg}`);
    }

    // Fallback nếu Gemini lỗi/rỗng: ghép câu trả lời cơ bản từ dữ liệu DB.
    // Không liệt kê thuốc trong text — thuốc đã ở thẻ riêng do FE render.
    const intro = `Theo mô tả của bạn, nhiều khả năng cây lúa bị **${disease.name}**.`;
    const desc = disease.description ? `\n${disease.description}` : '';
    const meds = products.length
      ? '\n\nBạn tham khảo các sản phẩm gợi ý bên dưới nhé.'
      : '';
    return `${intro}${desc}${meds}`;
  }

  /* ─────────────────────────────────────────
     Nhánh san_pham — tìm sản phẩm theo ngữ nghĩa
     Retrieval: Atlas Vector Search trên products.embedding (embedding SP chứa cả
     name + công dụng + tên bệnh trị, nên khớp được cả câu hỏi theo tên bệnh).
     Generation: Gemini viết câu dẫn dắt + đính kèm thẻ sản phẩm.
  ───────────────────────────────────────── */

  /**
   * Tìm sản phẩm phù hợp với câu hỏi mua hàng.
   * 1) Embedding câu hỏi → 2) vector search top-N sản phẩm → 3) Gemini viết câu
   * dẫn dắt. Không trả diagnosis (người dùng đang hỏi mua, không nhờ chẩn đoán).
   */
  private async handleSanPham(
    userText: string,
    mentionedDisease?: string,
  ): Promise<{ reply: string; products: ChatProduct[] }> {
    // Người dùng gọi thẳng TÊN một bệnh → phải chắc bệnh đó có trong DB rồi mới
    // dám gợi ý thuốc. Vector search trên products KHÔNG kiểm tra được điều này:
    // đo thực tế cho thấy câu "lúa bị bệnh ma cà rồng dùng thuốc gì" vẫn trả về 4
    // thuốc thật (điểm 0.872, cao hơn ngưỡng 0.8), vì mọi câu tiếng Việt có chữ
    // "thuốc/lúa" đều đạt điểm nền cao. Kê sai thuốc gây thiệt hại thật cho nông
    // dân nên chặn ở đây, không nới ngưỡng.
    //
    // Bệnh là tập HỮU HẠN (5 bản ghi) nên đối chiếu tất định được — chắc chắn hơn
    // mọi ngưỡng xác suất. Chỉ chặn khi người dùng gọi TÊN bệnh; hỏi thuốc theo
    // tên sản phẩm hay công dụng chung vẫn đi đường vector search như cũ.
    // Dịch hại có thật cửa hàng bán thuốc (sâu/ốc/rầy...) không nằm trong 5 bệnh
    // DB nhưng vẫn có thuốc trị → BỎ QUA cổng kiểm tra bệnh, cho vector search tìm
    // thuốc. Cổng dưới chỉ để chặn TÊN BỆNH bịa/ngoài DB khỏi bị kê thuốc bừa.
    if (mentionedDisease && !mentionsKnownPest(mentionedDisease)) {
      // Lỗi DB → coi như không kiểm tra được và để luồng cũ chạy tiếp: chặn oan vì
      // sự cố hạ tầng làm hỏng tính năng cho cả câu hỏi hợp lệ.
      let known: Disease | null = null;
      let checked = true;
      try {
        known = await this.findDiseaseByName(mentionedDisease);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Tra bệnh theo tên thất bại: ${msg}`);
        checked = false;
      }

      if (checked && !known) {
        return {
          reply:
            `Bệnh ${mentionedDisease} hiện chưa có trong dữ liệu tư vấn của mình, ` +
            'nên mình chưa dám gợi ý thuốc. Kê sai thuốc thì vừa tốn tiền vừa không ' +
            'trị được bệnh.\n\n' +
            'Bạn mô tả giúp mình vết bệnh trên ruộng (nằm ở đâu, hình dạng, màu sắc) ' +
            'hoặc gửi ảnh cận cảnh để mình xem lại nhé. Nếu đúng là bệnh này thì bạn ' +
            'nên hỏi thêm cán bộ kỹ thuật ở địa phương để được hướng dẫn thuốc phù hợp.',
          products: [],
        };
      }
    }

    const products = await this.findBestProducts(userText, PRODUCT_LIMIT);

    if (products.length === 0) {
      return {
        reply:
          'Mình chưa tìm thấy sản phẩm phù hợp với yêu cầu này. Bạn nói rõ hơn giúp ' +
          'mình tên loại thuốc/phân bón, hoặc bệnh và giai đoạn lúa cần xử lý, mình ' +
          'sẽ tìm lại sản phẩm phù hợp cho bạn nhé.',
        products: [],
      };
    }

    const reply = await this.composeRecommendReply(userText, products);
    return { reply, products: this.toProductCards(products) };
  }

  /**
   * Tìm bệnh trong DB theo TÊN người dùng gọi (không dùng embedding).
   *
   * So khớp sau khi bỏ dấu + chữ thường, theo 2 chiều: tên người dùng nằm trong
   * tên bệnh, hoặc ngược lại — để "đạo ôn" khớp "Đạo ôn lá", "bạc lá" khớp
   * "Bạc lá (cháy bìa lá)". Chỉ 5 bệnh nên quét hết là đủ nhanh.
   *
   * KHỚP SÁT NHẤT THẮNG khi nhiều bệnh cùng khớp: DB có hai bệnh đạo ôn nên
   * "đạo ôn" trống khớp CẢ `dao-on-la` lẫn `dao-on-co-bong`. Xếp hạng bằng KHOẢNG
   * CÁCH ĐỘ DÀI |alias − target| — alias càng sát lời người dùng càng đúng ý họ:
   *  - "đạo ôn cổ bông" → "dao on co bong" lệch 0 → Đạo ôn cổ bông
   *  - "đạo ôn lá"      → "dao on la"      lệch 0 → Đạo ôn lá
   *  - "đạo ôn" (trống) → "dao on la" lệch 3 < "dao on co bong" lệch 8 → Đạo ôn lá
   *
   * Cả hai nơi gọi hiện nay (`rejectUnknownDiseaseName`, `handleSanPham`) chỉ hỏi
   * "có bệnh nào khớp không" nên chọn bệnh nào trong nhóm khớp KHÔNG đổi hành vi —
   * bản cũ dùng `find()` lấy cái đầu tiên vẫn chạy đúng. Đổi sang khớp sát nhất để
   * kết quả TẤT ĐỊNH, không phụ thuộc thứ tự DB trả về, phòng khi sau này có nơi
   * dùng tới chính bản ghi bệnh (đạo ôn lá và đạo ôn cổ bông khác hẳn nhau về thuốc
   * và thời điểm phun, trả nhầm là hại thật).
   *
   * Trả null khi không bệnh nào khớp → nơi gọi hiểu là bệnh NGOÀI phạm vi tư vấn.
   * Riêng khi lỗi DB thì ném ra để nơi gọi phân biệt được "không có bệnh" với
   * "chưa tra được" — chặn oan vì lỗi hạ tầng còn tệ hơn là để lọt.
   */
  private async findDiseaseByName(name: string): Promise<Disease | null> {
    const target = normalizeDiseaseText(name);
    if (!target) return null;

    const all = await this.loadActiveDiseases();

    let best: Disease | null = null;
    let bestLech = Number.POSITIVE_INFINITY;
    for (const d of all) {
      for (const alias of diseaseAliases(d)) {
        if (!alias.includes(target) && !target.includes(alias)) continue;
        const lech = Math.abs(alias.length - target.length);
        if (lech < bestLech) {
          best = d;
          bestLech = lech;
        }
      }
    }
    return best;
  }

  /**
   * Tìm bệnh trong DB được nhắc tới bên trong MỘT CÂU đầy đủ.
   *
   * Khác findDiseaseByName (nhận tên đã trích sẵn): ở đây chỉ kiểm tra tên bệnh có
   * XUẤT HIỆN trong câu không — không so ngược lại, vì cả câu dài luôn "chứa" mọi
   * tên ngắn theo chiều kia, sẽ khớp bừa.
   *
   * Dùng ở lớp 1 để quyết định câu hỏi thuốc có được đi đường tắt không. Trả null
   * khi câu không nhắc bệnh nào của DB — gồm cả bệnh ngoài DB, tên bịa và gõ sai
   * chính tả, nên nơi gọi cứ đẩy hết sang Gemini là an toàn.
   */
  private async findDiseaseInText(text: string): Promise<Disease | null> {
    const haystack = normalizeDiseaseText(text);
    if (!haystack) return null;

    try {
      const all = await this.loadActiveDiseases();
      return (
        all.find((d) =>
          diseaseAliases(d).some((alias) => haystack.includes(alias)),
        ) ?? null
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Dò tên bệnh trong câu thất bại: ${msg}`);
      // Không tra được → coi như không khớp, câu sẽ đi tiếp sang Gemini (có cổng
      // kiểm tra đầy đủ). Chậm hơn nhưng không kê thuốc sai.
      return null;
    }
  }

  /** Các bệnh đang bật, dùng chung cho khâu so khớp tên. */
  private async loadActiveDiseases(): Promise<Disease[]> {
    return this.diseasesRepository.find({
      where: { isActive: { $ne: false } },
    });
  }

  /**
   * Embed câu hỏi rồi tìm các SP gần nghĩa nhất (đang active, trên ngưỡng sàn),
   * bỏ tiếp SP nhiễu rớt xa SP khớp nhất. Trả [] nếu chưa cấu hình embedding,
   * embed lỗi, hoặc không SP nào vượt ngưỡng.
   *
   * Khâu vector search nằm ở ProductsService.searchRelevant để script đo ngưỡng
   * dùng chung đúng một đường với production.
   */
  private async findBestProducts(
    userText: string,
    limit: number,
  ): Promise<Product[]> {
    if (!this.embeddingService.enabled) return [];

    let queryVector: number[];
    try {
      queryVector = await this.embeddingService.embedQuery(userText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Embedding câu hỏi SP thất bại: ${msg}`);
      return [];
    }
    if (queryVector.length !== EMBEDDING_DIM) return [];

    // Lọc 1 (SP active + trên ngưỡng sàn) nằm trong searchRelevant — đây cũng là
    // ngưỡng mà scripts/sweep-product-threshold.ts đo, nên phải đi chung một hàm.
    const candidates = await this.productsService.searchRelevant(
      queryVector,
      limit,
      PRODUCT_MIN_SCORE,
    );
    if (candidates.length === 0) return [];

    // Lọc 2: loại SP nhiễu rớt xa SP khớp nhất (đã sắp theo score giảm dần).
    // Không gộp vào searchRelevant: đây là chính sách HIỂN THỊ của chatbot, còn
    // script đo cần điểm thô của cả top-K.
    const topScore = candidates[0].score;
    return candidates.filter((p) => p.score >= topScore - PRODUCT_SCORE_GAP);
  }

  /**
   * Gemini viết câu dẫn dắt cho danh sách SP tìm được. Không liệt kê tên/giá (đã
   * render thành thẻ). Fallback câu cố định nếu Gemini lỗi/rỗng.
   */
  private async composeRecommendReply(
    userText: string,
    products: Product[],
  ): Promise<string> {
    // Hồ sơ SP làm context: cần cho câu hỏi "SP này dùng như nào / thành phần gì"
    // (trước đây rơi sang nhánh ky_thuat và không trả lời được, vì tài liệu kỹ
    // thuật không chứa thông tin sản phẩm). Chỉ đưa trường có dữ liệu để prompt
    // khỏi loãng vì hàng loạt dòng "(không có)".
    const context = products
      .map((p, i) => {
        const lines = [`${i + 1}. ${p.name}`];
        if (p.usageInstructions)
          lines.push(`   Hướng dẫn sử dụng: ${p.usageInstructions}`);
        if (p.ingredients) lines.push(`   Thành phần: ${p.ingredients}`);
        if (p.description) lines.push(`   Mô tả: ${p.description}`);
        return lines.join('\n');
      })
      .join('\n\n');

    try {
      const response = await this.generate({
        model: MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text:
                  `Người dùng hỏi: "${userText}"\n\n` +
                  `Đã tìm được ${products.length} sản phẩm phù hợp (hiển thị thành thẻ bên dưới).\n\n` +
                  `Thông tin sản phẩm:\n${context}`,
              },
            ],
          },
        ],
        config: {
          systemInstruction: RECOMMEND_INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });

      const reply = this.boDauGachNgang((response.text ?? '').trim());
      if (reply) return reply;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Diễn đạt gợi ý SP thất bại: ${msg}`);
    }

    return 'Mình tìm được một vài sản phẩm phù hợp, bạn tham khảo các gợi ý bên dưới nhé. Bấm vào sản phẩm để xem chi tiết.';
  }

  /* ─────────────────────────────────────────
     Nhánh so_sanh — so sánh & tư vấn chọn sản phẩm
     Nguồn SP: comparedProductIds do FE gửi kèm (các SP đang hiển thị). Nếu rỗng →
     fallback vector search theo câu hỏi. Generation: Gemini viết đoạn so sánh +
     khuyến nghị (được phép nêu tên/giá để so sánh có ý nghĩa).
  ───────────────────────────────────────── */

  /**
   * So sánh các sản phẩm và tư vấn nên chọn loại nào.
   * 1) Lấy SP cần so sánh (ưu tiên ids FE gửi, fallback vector search) →
   * 2) Gemini viết đoạn so sánh từ dữ liệu SP → 3) trả kèm thẻ SP để bấm xem chi tiết.
   */
  private async handleSoSanh(
    userText: string | undefined,
    comparedProductIds?: string[],
  ): Promise<{ reply: string; products: ChatProduct[] }> {
    // Ưu tiên SP do FE gửi (đúng các SP người dùng đang nhìn). Nếu không có thì
    // thử tìm theo câu hỏi để vẫn so sánh được khi thiếu context.
    let products = await this.loadRecommendedProducts(comparedProductIds ?? []);
    if (products.length < 2 && userText) {
      products = await this.findBestProducts(userText, PRODUCT_LIMIT);
    }

    // Cần ít nhất 2 SP mới so sánh được.
    if (products.length < 2) {
      return {
        reply:
          'Mình cần ít nhất 2 sản phẩm để so sánh giúp bạn. Bạn thử hỏi tư vấn sản ' +
          'phẩm trước (vd "thuốc trị đạo ôn"), rồi nhờ mình so sánh các loại gợi ý nhé.',
        products: this.toProductCards(products),
      };
    }

    const reply = await this.composeCompareReply(userText ?? '', products);
    return { reply, products: this.toProductCards(products) };
  }

  /**
   * Gemini viết đoạn so sánh + khuyến nghị từ thông tin các SP. Khác
   * composeRecommendReply: ĐƯỢC PHÉP nêu tên/giá/thành phần để so sánh.
   * Context chỉ gồm dữ liệu SP từ DB; fallback câu cố định nếu Gemini lỗi/rỗng.
   */
  private async composeCompareReply(
    userText: string,
    products: Product[],
  ): Promise<string> {
    // Liệt kê từng SP với các tiêu chí có dữ liệu để Gemini so sánh.
    const context = products
      .map((p, i) => {
        const price = p.salePrice ?? p.price;
        const lines = [
          `${i + 1}. ${p.name}`,
          `   - Giá: ${price.toLocaleString('vi-VN')}đ${
            p.salePrice != null ? ` (giảm từ ${p.price.toLocaleString('vi-VN')}đ)` : ''
          }`,
        ];
        if (p.ingredients) lines.push(`   - Thành phần/hoạt chất: ${p.ingredients}`);
        if (p.usageInstructions)
          lines.push(`   - Hướng dẫn dùng: ${p.usageInstructions}`);
        if (p.description) lines.push(`   - Mô tả: ${p.description}`);
        if (p.reviewCount > 0)
          lines.push(
            `   - Đánh giá: ${p.averageRating.toFixed(1)}/5 (${p.reviewCount} lượt)`,
          );
        else lines.push('   - Đánh giá: chưa có');
        return lines.join('\n');
      })
      .join('\n\n');

    try {
      const response = await this.generate({
        model: MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Người dùng hỏi: "${userText}"\n\nCÁC SẢN PHẨM CẦN SO SÁNH (chỉ dùng dữ liệu này):\n${context}`,
              },
            ],
          },
        ],
        config: {
          systemInstruction: COMPARE_INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
        },
      });

      const reply = this.boDauGachNgang((response.text ?? '').trim());
      if (reply) return reply;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Diễn đạt so sánh SP thất bại: ${msg}`);
    }

    return 'Mình đã liệt kê các sản phẩm để bạn so sánh bên dưới. Bạn bấm vào từng sản phẩm để xem chi tiết, hoặc cho mình biết bạn ưu tiên tiêu chí nào (giá, hiệu lực, đánh giá) để mình tư vấn rõ hơn nhé.';
  }

  /**
   * Phân loại nhanh bằng luật từ khóa. Trả về intent nếu khớp, null nếu không
   * (để rơi xuống Gemini). Xét KEYWORD_RULES theo thứ tự ưu tiên đã định.
   */
  private ruleClassify(text: string): Intent | null {
    const norm = normalize(text);
    for (const rule of KEYWORD_RULES) {
      if (rule.keywords.some((kw) => norm.includes(kw))) {
        return rule.intent;
      }
    }
    return null;
  }

  /**
   * Tóm tắt slot đã có thành khối chữ để nhét vào prompt.
   *
   * Chép NGUYÊN VĂN giá trị trong slot chứ không diễn đạt lại: Gemini phải trả về
   * `mauThuanCumCu` khớp đúng cụm này thì `docMauThuan` mới đối chiếu được, và nút
   * "giữ ý cũ" mới mang đúng cụm đang nằm trong slot.
   *
   * Trả chuỗi rỗng khi chưa có chiều nào — lượt đầu tiên không có gì để so.
   */
  private tomTatSlots(slots: SymptomSlots | undefined): string {
    if (!slots) return '';

    const dong = DISEASE_DIMS.map((dim) => {
      const cum = (slots[dim] ?? [])
        .map((v) => v.trim())
        .filter(Boolean)
        .join(', ');
      return cum ? `- ${dim}: ${cum}` : null;
    }).filter(Boolean);

    if (dong.length === 0) return '';

    return `[TRIỆU CHỨNG ĐÃ GHI NHẬN ở các lượt trước]\n${dong.join('\n')}`;
  }

  /**
   * Đọc mâu thuẫn từ JSON Gemini trả về, có KIỂM CHỨNG lại bằng slot thật.
   *
   * Vì sao phải kiểm chứng chứ không tin thẳng: Gemini có thể trả tên chiều sai
   * chính tả, bịa cụm cũ không có trong slot, hoặc báo mâu thuẫn ở chiều mà lượt
   * trước còn trống. Nhận bừa thì bot hỏi "ý nào đúng hơn" giữa hai cụm người dùng
   * chưa từng nói — tệ hơn hẳn việc bỏ sót một mâu thuẫn.
   *
   * Ba điều kiện phải thỏa: chiều hợp lệ, chiều đó ĐANG có giá trị trong slot cũ,
   * và cụm mới khác cụm cũ. Cụm cũ thì lấy từ SLOT chứ không lấy lời Gemini —
   * người dùng bấm nút "giữ ý cũ" phải nhận lại đúng cụm đang nằm trong slot.
   */
  private docMauThuan(
    parsed: {
      mauThuanChieu?: string;
      mauThuanCumMoi?: string;
    },
    slotsCu: SymptomSlots | undefined,
  ): SlotConflict | null {
    const dim = (parsed.mauThuanChieu ?? '').trim() as DiseaseDim;
    const moi = (parsed.mauThuanCumMoi ?? '').trim();
    if (!dim || !moi || !DISEASE_DIMS.includes(dim)) return null;

    const cu = (slotsCu?.[dim] ?? [])
      .map((v) => v.trim())
      .filter(Boolean)
      .join(', ');

    // Chiều đó chưa từng có giá trị → không có gì để mâu thuẫn với.
    if (!cu) return null;
    if (cu.toLowerCase() === moi.toLowerCase()) return null;

    this.logger.log(`Gemini báo mâu thuẫn chiều ${dim}: "${cu}" ↔ "${moi}"`);
    return { dim, older: cu, newer: moi };
  }

  /**
   * Gọi Gemini phân loại tin nhắn mới nhất vào 1 trong 5 nhóm intent (JSON ép kiểu).
   *
   * @param slotsCu slot đã tích lũy các lượt trước — đưa vào prompt để Gemini soát
   *   được mâu thuẫn (tài liệu mục 13 truyền `existing_answers` vì lý do này).
   *   Không truyền thì Gemini chỉ thấy chữ trong bong bóng chat, mà lượt BẤM NÚT
   *   đã bị cắt tiền tố nên nó không biết cụm nào thật sự đã ghi vào slot.
   */
  private async classifyIntent(
    messages: ChatMessageDto[],
    slotsCu?: SymptomSlots,
  ): Promise<{
    intent: Intent;
    confidence: number;
    reason: string;
    source: 'gemini' | 'fallback';
    // Tên bệnh người dùng gọi thẳng trong câu ('' nếu không nhắc tên nào). Nhánh
    // san_pham dùng để kiểm tra bệnh có trong DB trước khi dám gợi ý thuốc.
    mentionedDisease: string;
    // Triệu chứng đã tách theo 4 chiều — chỉ có giá trị khi intent = trieu_chung.
    // GỘP vào đây thay vì gọi Gemini riêng để giữ 1 request/lượt (đã đo: khâu
    // trích slot ổn định, 3 lần chạy cùng câu cho slot giống hệt).
    slots: SymptomSlots;
    // Chiều mà lượt này người dùng SỬA LẠI lời lượt trước; null nếu không có.
    conflict: SlotConflict | null;
  }> {
    const fallback = {
      intent: 'khac' as Intent,
      confidence: 0,
      reason: 'không phân loại được',
      source: 'fallback' as const,
      mentionedDisease: '',
      slots: {} as SymptomSlots,
      conflict: null,
    };

    // Map messages của frontend → contents của Gemini ("assistant" → "model").
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

    // Nhét slot đã có lên ĐẦU hội thoại để Gemini so được lời mới với lời cũ.
    // Đặt vai "user" vì Gemini yêu cầu contents mở đầu bằng lượt user.
    const tomTat = this.tomTatSlots(slotsCu);
    if (tomTat) {
      contents.unshift({ role: 'user', parts: [{ text: tomTat }] });
    }

    try {
      const response = await this.generate({
        model: MODEL,
        contents,
        config: {
          systemInstruction: CLASSIFY_INSTRUCTION,
          // Tắt thinking: phân loại là tác vụ đơn giản, cần JSON sạch + nhanh + ổn định.
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              intent: { type: Type.STRING, enum: [...INTENTS] },
              confidence: { type: Type.NUMBER },
              reason: { type: Type.STRING },
              mentionedDisease: { type: Type.STRING },
              // Mỗi chiều là MẢNG cụm ngắn, không phải một chuỗi gộp: đã đo chuỗi
              // gộp dài ("chấm nhỏ, vết dầu, hình thoi, bầu dục") làm vector bị
              // trung bình hóa giữa nhiều bệnh nên khớp sai bệnh.
              ...Object.fromEntries(
                DISEASE_DIMS.map((d) => [
                  d,
                  { type: Type.ARRAY, items: { type: Type.STRING } },
                ]),
              ),
              // Soát mâu thuẫn: chiều mà lượt này người dùng SỬA LẠI lời lượt trước.
              // Rỗng khi không có. Xem phần SOÁT MÂU THUẪN trong CLASSIFY_INSTRUCTION.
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

      const raw = (response.text ?? '').trim();
      if (!raw) return fallback;

      const parsed = JSON.parse(raw) as {
        intent?: string;
        confidence?: number;
        reason?: string;
        mentionedDisease?: string;
        mauThuanChieu?: string;
        mauThuanCumCu?: string;
        mauThuanCumMoi?: string;
      } & Partial<Record<DiseaseDim, unknown>>;

      // Phòng trường hợp Gemini trả intent ngoài danh sách.
      if (!parsed.intent || !INTENTS.includes(parsed.intent as Intent)) {
        return fallback;
      }

      // Gom 4 chiều thành SymptomSlots, lọc phần tử không phải chuỗi/rỗng và cắt
      // cụm quá dài (dấu hiệu Gemini dồn cả câu vào một phần tử thay vì tách cụm).
      const slots: SymptomSlots = {};
      for (const dim of DISEASE_DIMS) {
        const raw = parsed[dim];
        if (!Array.isArray(raw)) continue;
        const values = raw
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => v.length > 0 && v.length <= 120)
          .slice(0, 6);
        if (values.length) slots[dim] = values;
      }

      const conflict = this.docMauThuan(parsed, slotsCu);

      // Log để soi Gemini phân loại thế nào (nhất là nhánh trieu_chung: slot nào
      // được trích, có bắt được mâu thuẫn với lượt trước không).
      const cauCuoi = messages[messages.length - 1]?.content ?? '';
      this.logger.debug(
        [
          '── PHÂN LOẠI ──',
          `câu: "${cauCuoi}"`,
          `intent: ${parsed.intent} (confidence=${parsed.confidence ?? 0})`,
          `reason: ${parsed.reason ?? ''}`,
          `bệnh được nhắc: ${(parsed.mentionedDisease ?? '').trim() || '(không)'}`,
          `slot mới: ${Object.keys(slots).length ? JSON.stringify(slots) : '(rỗng)'}`,
          `slot cũ: ${slotsCu && Object.keys(slotsCu).length ? JSON.stringify(slotsCu) : '(rỗng)'}`,
          `mâu thuẫn: ${conflict ? JSON.stringify(conflict) : '(không)'}`,
        ].join('\n'),
      );

      return {
        intent: parsed.intent as Intent,
        confidence:
          typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        reason: parsed.reason ?? '',
        source: 'gemini',
        mentionedDisease: (parsed.mentionedDisease ?? '').trim(),
        slots,
        conflict,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Phân loại intent thất bại: ${msg}`);
      // Lỗi gọi API (vd hết quota 429, mất mạng) → báo rõ để không nhầm là phân
      // loại sai. Riêng lỗi parse JSON thì coi như "khac" để không vỡ luồng test.
      if (err instanceof SyntaxError) {
        return fallback;
      }
      throw new ServiceUnavailableException(
        'Không gọi được Gemini để phân loại (có thể hết quota API). Vui lòng thử lại sau.',
      );
    }
  }
}
