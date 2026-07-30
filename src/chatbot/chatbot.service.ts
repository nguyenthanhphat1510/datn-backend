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
import { ChatMessageDto } from './dto/chat.dto';
import { Disease } from '../diseases/entities/disease.entity';
import {
  DiseaseDimChunk,
  DIM_NAMES,
  DIM_LABELS,
  DimName,
} from '../diseases/entities/disease-dim-chunk.entity';
import { Product } from '../products/entities/product.entity';
import {
  EmbeddingService,
  EMBEDDING_DIM,
} from '../common/embedding/embedding.service';
import { TechniquesService } from '../techniques/techniques.service';
import {
  DiseasePredictionService,
  EnrichedPrediction,
} from '../diseases/disease-prediction.service';

// Tên Vector Search Index tạo trên Atlas cho collection diseases (xem hướng dẫn).
const DISEASE_VECTOR_INDEX = 'disease_vector_index';

// Tên Vector Search Index trên Atlas cho collection products (nhánh san_pham).
const PRODUCT_VECTOR_INDEX = 'product_vector_index';

// Ngưỡng cosine SÀN để loại câu lạc đề. Đo thực tế: câu không liên quan ("có bán
// máy bay không") cho điểm nền ~0.77; câu hỏi SP hợp lệ cho SP đúng ~0.85-0.89.
// Chọn 0.8 để cắt vùng lạc đề.
const PRODUCT_MIN_SCORE = 0.8;

// Khoảng cách điểm tối đa so với SP khớp nhất (top). gemini-embedding dồn điểm
// trong dải hẹp nên SP nhiễu (vd phân bón lọt vào câu hỏi trị bệnh) thường thấp
// hơn top một chút — chỉ giữ SP có điểm >= topScore - GAP để loại nhiễu này.
const PRODUCT_SCORE_GAP = 0.04;

// Số sản phẩm tối đa gợi ý cho một câu hỏi (khớp lưới 2 cột ở frontend).
const PRODUCT_LIMIT = 4;

// Ngưỡng cosine tối thiểu để coi là "có khả năng đúng bệnh". Dưới ngưỡng → coi
// như không tìm thấy (tránh vector search luôn trả top-1 kể cả câu lạc đề).
// gemini-embedding-001 cho điểm nền cao (~0.77 cả với câu lạc đề), trong khi câu
// mô tả triệu chứng đúng đạt ~0.88+. Chọn 0.82 để tách hai vùng này.
const VECTOR_MIN_SCORE = 0.82;

// Khoảng cách cosine tối thiểu giữa bệnh top-1 và top-2. Gap NHỎ nghĩa là nhiều
// bệnh khớp SÁT nhau → mô tả chưa đủ đặc trưng để chốt 1 bệnh (vd "lá lúa bị đốm
// nâu" dính cả Đốm nâu lẫn Đạo ôn) → hỏi lại thay vì chẩn đoán bừa top-1. Đo thực
// tế trên Atlas (chỉ symptoms): câu mô tả nghèo/mơ hồ và phần lớn bệnh NGOÀI DB có
// gap <= ~0.011, câu đặc trưng đúng bệnh có gap >= ~0.020 → chọn 0.015 nằm giữa.
// Đây là tín hiệu open-set CHÍNH ở nhánh này (lạc đề đã lọc ở tầng phân loại intent;
// cosine chỉ còn làm lưới an toàn). Chỉ 5 bệnh nên ngưỡng hẹp — đo lại khi thêm bệnh.
// Xem scripts/_measure-cosine-and-gap.ts.
const DISEASE_AMBIGUOUS_GAP = 0.015;

// Số bệnh tối đa hiện thành thẻ cho người dùng chọn khi chưa chốt được bệnh.
// 3 là đủ để bao các ứng viên hợp lý mà không biến câu trả lời thành một danh
// sách dài khiến người dùng ngại đọc.
const DISEASE_CHOICE_LIMIT = 3;

// ─── Chấm điểm theo CHIỀU triệu chứng (slot-filling) ───
//
// Bổ sung cho cách one-vector ở trên, KHÔNG thay thế. Lý do cần thêm: điểm cosine
// của cả câu không phản ánh mô tả kỹ hay sơ — đo được "lúa bị đốm nâu" (0 triệu
// chứng) đạt 0.9103, CAO HƠN "vết hình thoi tâm xám viền nâu" (chi tiết) 0.8899.
// Đếm số CHIỀU người dùng đã tả thì đo được độ đầy đủ, độc lập với độ giống.
//
// Lý do KHÔNG thay thế one-vector: đo trên 13 ca, chấm theo chiều chỉ đạt 9/13 còn
// one-vector 11/13. Chấm theo chiều thắng ở chỗ biết mô tả THIẾU gì để hỏi tiếp,
// nhưng yếu ở chỗ chốt bệnh (slot ngắn kiểu "lá"/"nâu" bầu bừa). Nên chốt chỉ khi
// CẢ HAI đồng ý — xem handleTrieuChung. Chi tiết: scripts/_measure-slots-v3.ts.

// Ngưỡng để một chiều được tính là KHỚP với chunk của bệnh nào đó (thang Atlas).
// Quét 0.78..0.90 trên 13 ca: 0.86 cho kết quả tốt nhất. Dưới mức này mảnh ngắn
// khớp bừa vào mọi bệnh; trên mức này mảnh đúng nhưng ngắn ("lá") bị loại oan.
const DIM_MATCH_MIN_SCORE = 0.86;

// Số chiều tối thiểu phải cùng bầu một bệnh để coi là có căn cứ. 1 chiều là quá
// mỏng: "lúa bị vàng" chỉ có mauSac mà vẫn ra một bệnh nào đó.
const DIM_MIN_VOTES = 2;

// Tỷ lệ phiếu tối thiểu của bệnh dẫn đầu (phiếu top / tổng phiếu). Dưới mức này là
// các chiều bầu LỆCH NHAU — mỗi chiều một bệnh, tức mô tả đang mâu thuẫn hoặc
// khớp lửng lơ giữa nhiều bệnh → phải hỏi lại, không chốt.
const DIM_MIN_COVERAGE = 0.8;

// Mảnh slot ngắn hơn mức này (tính theo số ký tự) KHÔNG được bỏ phiếu. Đo được
// nguyên nhân chính làm chấm theo chiều sai: slot "lá" (2 ký tự) và "nâu" (3 ký tự)
// bầu bừa — hai chuỗi ngắn thì embedding gần như chỉ so độ dài, không so nghĩa, nên
// chunk ngắn nhất thắng mọi slot ngắn bất kể nội dung. Mảnh vẫn được LƯU (nó là
// thông tin người dùng đã tả, dùng để biết chiều đó không cần hỏi lại nữa), chỉ
// không tham gia bỏ phiếu.
const DIM_MIN_SLOT_LEN = 5;

// Số lượt hỏi thêm tối đa trong một ca chẩn đoán. Hết lượt mà vẫn chưa chốt được
// thì bung thẻ bệnh cho người dùng tự đối chiếu — KHÔNG chốt bừa top-1.
const MAX_DIAGNOSIS_TURNS = 3;

// Ngưỡng cosine SÀN cho nhánh ky_thuat (tìm đoạn tài liệu kỹ thuật). Chunk tài
// liệu dài thường khớp thấp hơn câu triệu chứng ngắn → đặt thấp hơn (0.7) để
// không bỏ sót. Tinh chỉnh sau khi đo score thực tế (xem log vector search).
const TECHNIQUE_MIN_SCORE = 0.7;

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

// Map mỗi intent → câu thông báo debug, chỉ dùng khi nhánh KHÔNG trả reply. Mọi
// intent hiện đã có nhánh xử lý nên các chuỗi này gần như không còn xuất hiện —
// giữ làm lưới an toàn để lỗi nhánh lộ ra rõ ràng thay vì trả reply rỗng.
const INTENT_LABEL: Record<Intent, string> = {
  ky_thuat: '[intent=ky_thuat] Nhánh: Kỹ thuật canh tác lúa',
  trieu_chung: '[intent=trieu_chung] Nhánh: Chẩn đoán bệnh qua triệu chứng',
  san_pham: '[intent=san_pham] Nhánh: Tìm sản phẩm',
  so_sanh: '[intent=so_sanh] Nhánh: So sánh / tư vấn chọn sản phẩm',
  don_hang: '[intent=don_hang] Nhánh: Đơn hàng / giỏ hàng',
  khac: '[intent=khac] Nhánh: Chào hỏi / ngoài phạm vi',
};

/**
 * Phần prompt dạy Gemini tách mô tả triệu chứng thành 5 CHIỀU. Ghép vào cả
 * CLASSIFY_INSTRUCTION (đi cùng phân loại intent — 1 lần gọi, không tốn thêm) và
 * prompt trích riêng TRICH_SLOT_INSTRUCTION (dùng khi câu vào nhánh qua LUẬT TỪ
 * KHÓA nên không đi qua bước phân loại của Gemini).
 *
 * Đã đo: khâu trích này ỔN ĐỊNH. 3 lần chạy cùng câu ra slot giống hệt; 6/6 cách
 * diễn đạt lệch ("mắt én" / "giống con mắt" / "thuôn hai đầu" / "hạt vừng") đều vào
 * đúng hinhDang. Nên lo ngại "LLM không tất định" ở noiMoTaTrieuChung KHÔNG áp dụng
 * cho việc trích slot — ở đó vấn đề là LLM VIẾT LẠI câu (làm lệch vector), còn ở
 * đây nó chỉ TÁCH câu ra, giữ nguyên văn từ ngữ.
 */
const TRICH_SLOT_RULES = `slots: nếu người dùng MÔ TẢ dấu hiệu bệnh trên lúa, tách mô tả đó vào ĐÚNG 5 chiều dưới đây (không mô tả gì thì để cả 5 chuỗi rỗng ""):
- viTri: vết bệnh nằm ở BỘ PHẬN nào (phiến lá, giữa lá, mép lá, chóp lá, bẹ lá, cổ bông, cổ gié, thân, vỏ hạt, rễ...). CHỈ vị trí, KHÔNG nói các vết nằm với nhau thế nào.
- mauSac: màu vết bệnh, kể cả màu viền, màu tâm, quầng bao quanh, đường ranh giới.
- hinhDang: hình dạng của MỘT vết (hình thoi, mắt én, bầu dục, hạt vừng, tròn, sọc, giọt dầu, mảng loang, vằn vện, chấm nhỏ...).
- phanBo: CÁC VẾT NẰM VỚI NHAU THẾ NÀO và SỐ LƯỢNG — dính vào nhau/liên kết thành mảng, hay riêng lẻ tách rời rải rác; nhiều vết hay ít vết; lan liền một dải hay từng đốm.
- dienTien: diễn biến theo THỜI GIAN và GIAI ĐOẠN LÚA (ban đầu ra sao rồi chuyển thành gì, lan nhanh hay chậm, giai đoạn mạ/đẻ nhánh/làm đòng/trỗ/chín, hệ quả như lá khô, bông lép).

Quy tắc trích slots:
- CHỈ ghi điều người dùng THỰC SỰ nói. TUYỆT ĐỐI KHÔNG suy diễn, không thêm thông tin.
- KHÔNG nêu tên bệnh nào trong slots (tên bệnh đã có ở mentionedDisease).
- Giữ NGUYÊN VĂN từ ngữ người dùng, chỉ tách ra chứ không diễn đạt lại.
- Một thông tin chỉ vào ĐÚNG MỘT chiều phù hợp nhất, không lặp ở nhiều chiều.
- Phân biệt hinhDang với phanBo: "vết hình thoi" là hinhDang; "nhiều vết liên kết lại" là phanBo.
- Giai đoạn lúa ("lúa đang đẻ nhánh", "lúa mới trỗ") vào dienTien, KHÔNG vào viTri.
- Người dùng nói không biết / không rõ về chiều đang được hỏi thì ghi đúng chữ "unknown" cho chiều đó.

Ví dụ trích slots:
"lá có vết hình thoi viền nâu, giữa xám trắng" → viTri "lá", mauSac "viền nâu, giữa xám trắng", hinhDang "hình thoi", phanBo "", dienTien ""
"lá có rất nhiều đốm nâu nhỏ nằm rời nhau, xung quanh có quầng vàng" → viTri "lá", mauSac "nâu, quầng vàng", hinhDang "đốm nhỏ", phanBo "rất nhiều đốm nằm rời nhau", dienTien ""
"mép lá cháy khô từ chóp vào, lúa đang trỗ" → viTri "mép lá, chóp lá", mauSac "", hinhDang "", phanBo "", dienTien "cháy khô từ chóp vào, lúa đang trỗ"`;

/**
 * Prompt trích slot ĐỘC LẬP — dùng khi câu vào nhánh trieu_chung qua LUẬT TỪ KHÓA
 * (ruleClassify), tức không đi qua classifyIntent nên chưa có slot. Tốn thêm 1 lần
 * generate, chỉ ở đúng các ca đó.
 */
const TRICH_SLOT_INSTRUCTION = `Bạn là bộ tách mô tả triệu chứng bệnh lúa thành dữ liệu có cấu trúc.
Đọc mô tả của người dùng và tách thông tin vào đúng 5 chiều.

${TRICH_SLOT_RULES}`;

// Hướng dẫn Gemini phân loại câu hỏi vào đúng 1 trong 6 nhóm.
const CLASSIFY_INSTRUCTION = `Bạn là bộ phân loại ý định (intent) cho chatbot nông nghiệp TP Agri (chuyên về cây lúa).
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
3. Nếu có ý ĐỊNH MUA hoặc HỎI THUỐC/PHÂN cụ thể (kể cả khi có nhắc tên bệnh, vd "có thuốc nào trị đạo ôn") → san_pham.
4. Nếu chỉ MÔ TẢ triệu chứng để nhờ đoán bệnh, CHƯA hỏi mua → trieu_chung.
5. Nếu hỏi cách làm/quy trình kỹ thuật → ky_thuat.
6. Còn lại → khac.

Phân biệt dễ nhầm:
- "Lúa bị đốm nâu là bệnh gì?" → trieu_chung (nhờ đoán bệnh).
- "Có thuốc nào trị đốm nâu không?" → san_pham (muốn mua thuốc).
- "Trong các loại trên thì nên chọn cái nào?" → so_sanh (chọn giữa SP đã gợi ý).
- "Loại nào tốt hơn?" / "So sánh giúp tôi 2 cái này" → so_sanh.
- "Bón phân cho lúa giai đoạn đẻ nhánh thế nào?" → ky_thuat (hỏi cách làm), KHÔNG phải san_pham dù có chữ "phân".
- "Paramax 400SC sử dụng như nào?" → san_pham (hỏi cách dùng một SP CÓ TÊN — thông tin nằm ở hồ sơ sản phẩm), KHÔNG phải ky_thuat dù có chữ "sử dụng".
- "Phun thuốc trừ sâu vào lúc nào là tốt nhất?" → ky_thuat (quy trình chung, không nêu tên SP nào).
  Ranh giới giữa hai nhóm: câu có gọi ĐÚNG TÊN một sản phẩm hay không.

Ví dụ:
- "lúa đang trổ thì bón phân gì, bao nhiêu?" → ky_thuat
- "lá lúa có vết hình thoi màu nâu" → trieu_chung
- "giá thuốc trị rầy nâu bao nhiêu?" → san_pham
- "đơn của tôi giao tới đâu rồi?" → don_hang
- "chào shop" → khac

Trả về JSON gồm: intent (1 trong 5 giá trị trên), confidence (0..1 độ chắc chắn), reason (1 câu tiếng Việt ngắn giải thích vì sao chọn nhóm này), mentionedDisease.

mentionedDisease: nếu người dùng có NHẮC TÊN một BỆNH cụ thể trên lúa (do nấm/vi khuẩn/virus, vd "khô vằn", "đạo ôn", "vàng lùn", "bạc lá", "lem lép hạt", "đốm nâu") thì ghi lại đúng tên đó ở dạng thường gặp.
- CHỈ lấy tên BỆNH. KHÔNG ghi các loài DỊCH HẠI là côn trùng/động vật/cỏ (sâu, rầy, ốc, bọ trĩ, nhện, chuột, cỏ dại...) vào đây — với các loài này để chuỗi rỗng "" (cửa hàng có bán thuốc trị nên cứ để nhánh sản phẩm tự tìm).
- KHÔNG suy đoán tên bệnh từ mô tả triệu chứng — chỉ lấy khi người dùng gọi thẳng TÊN.
- Nếu không nhắc tên bệnh nào thì để chuỗi rỗng "".

${TRICH_SLOT_RULES}`;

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
- Văn phong tự nhiên, không dùng JSON, không markdown phức tạp. Tối đa khoảng 3-4 câu.`;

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
- Văn phong tự nhiên, không JSON, không markdown phức tạp. Tối đa khoảng 4-6 câu.`;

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
- Văn phong tự nhiên, không JSON, không markdown phức tạp.`;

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
- Văn phong tự nhiên, thân thiện, tiếng Việt. Có thể dùng gạch đầu dòng. Tối đa khoảng 5-8 câu.`;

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

// Nhánh don_hang gộp cả GIỎ HÀNG lẫn ĐƠN HÀNG, nhưng thao tác hướng dẫn khác hẳn
// nhau (thêm giỏ / mua hàng vs tra trạng thái đơn đã đặt). Các từ này để tách ra.
// Đã ở dạng normalize (không dấu, viết thường).
const CART_KEYWORDS = [
  'gio hang',
  'them vao gio',
  'bo vao gio',
  'cho vao gio',
  'them gio',
  'dat mua',
  'mua cai nay',
  'mua san pham',
  'chot don', // "chốt đơn giúp mình" — ý định mua, chưa phải đơn đã đặt
  'thanh toan',
];

// Câu hỏi thuốc có nhắc dịch hại hợp lệ (sâu/ốc/rầy...) không. Dùng để cho các
// câu này đi thẳng vào nhánh sản phẩm thay vì bị chặn như bệnh ngoài DB.
function mentionsKnownPest(text: string): boolean {
  const norm = normalize(text);
  return PEST_KEYWORDS.some((kw) => norm.includes(kw));
}

// Người dùng có THẬT SỰ gõ tên bệnh này trong câu không?
//
// Prompt phân loại đã cấm Gemini suy tên bệnh từ mô tả triệu chứng, nhưng nó VẪN
// suy khi mô tả đủ đặc trưng: câu "các đốm vằn loang lổ như da hổ trên bẹ lá,
// chuyển dần từ xám xanh sang xám trắng, có viền nâu" — không có chữ nào là tên
// bệnh — vẫn cho mentionedDisease = "khô vằn". Người dùng đang TẢ TRIỆU CHỨNG,
// đáng lẽ đi vector search, nhưng lại kích hoạt cổng chặn "bệnh chưa có trong DB"
// và bị từ chối thẳng.
//
// Dặn trong prompt là không đủ — phải đối chiếu bằng code. So khớp chuỗi đã
// normalize (bỏ dấu) nên bắt được cả khi người dùng gõ không dấu.
function userThucSuGoiTenBenh(userText: string, tenBenh: string): boolean {
  const ten = normalizeDiseaseText(tenBenh);
  if (!ten) return false;
  return normalizeDiseaseText(userText).includes(ten);
}

// 4 CHIỀU của Disease.keyFeatures — dữ liệu HIỂN THỊ trên thẻ bệnh
// (toDiseaseChoices) và tham số của chonChieuHoi (code giữ để tham khảo, không gọi).
//
// ⚠️ ĐỪNG nhầm với DIM_NAMES (5 chiều: viTri/mauSac/hinhDang/phanBo/dienTien) —
// đó là các chiều dùng để CHẤM ĐIỂM slot-filling, sinh từ disease_dim_chunks. Việc
// dò chiều bằng từ khóa trên câu mô tả đã BỎ: slot do LLM trích chính xác hơn nhiều
// (từ khóa "tron" bắt nhầm "vết tròn" trong "không tròn", "ma" bắt nhầm "màu"...).
export const FEATURE_DIMS = [
  'hinhDang',
  'mauSac',
  'viTri',
  'giaiDoan',
] as const;
export type FeatureDim = (typeof FEATURE_DIMS)[number];

// Dấu nhận biết một reply là lượt HỎI THÊM TRIỆU CHỨNG. Nhúng vào chính câu hỏi
// (người dùng đọc thấy tự nhiên, không phải token lạ) để lượt sau quét messages[]
// là biết ĐÃ hỏi thêm một lần rồi — không cần lưu state, giữ nguyên stateless.
const DAU_DA_HOI_THEM = 'Bạn tả thêm giúp mình';

// ĐẾM số lượt đã hỏi thêm triệu chứng trong ca hiện tại. Quyết định còn được hỏi
// tiếp hay phải bung thẻ bệnh (hết MAX_DIAGNOSIS_TURNS lượt mà chưa chốt được).
//
// Đếm thay vì chỉ trả true/false như trước: slot-filling hỏi nhiều lượt, mỗi lượt
// nhắm một chiều khác nhau, nên cần biết đã hỏi BAO NHIÊU lần chứ không chỉ "đã
// hỏi chưa".
function demLuotHoiThem(messages: ChatMessageDto[]): number {
  return messagesTrongCaHienTai(messages).filter(
    (m) => m.role === 'assistant' && m.content.includes(DAU_DA_HOI_THEM),
  ).length;
}

// Gợi ý hỏi cho từng chiều của slot-filling (5 chiều). Nêu ví dụ CÓ THẬT trong
// symptoms của DB để người dùng tả trúng từ khóa, tăng khả năng khớp đúng bệnh ở
// lượt sau. Xem scripts/_dump-symptoms.ts.
const GOI_Y_SLOT: Record<DimName, string> = {
  viTri:
    '• Vết bệnh nằm ở đâu — giữa phiến lá, mép/chóp lá, bẹ lá, cổ bông, hay trên vỏ hạt?',
  mauSac:
    '• Màu sắc vết bệnh — nâu, xám tro, vàng, hay khô bạc trắng? Vết có viền hoặc ' +
    'quầng vàng bao quanh không?',
  hinhDang:
    '• Hình dạng một vết — đốm hình thoi (mắt én), đốm bầu dục như hạt vừng, ' +
    'sọc dài như giọt dầu, hay mảng loang?',
  phanBo:
    '• Các vết nằm thế nào — dính liền nhau thành mảng lớn, hay rời rạc tách nhau? ' +
    'Trên một lá có nhiều vết hay chỉ vài vết?',
  dienTien:
    '• Bệnh diễn biến ra sao — lúc đầu thế nào rồi chuyển thành gì, lan nhanh hay ' +
    'chậm? Lúa đang ở giai đoạn nào (mạ, đẻ nhánh, làm đòng, trỗ, chín)?',
};

// Cắt lịch sử hội thoại về CA CHẨN ĐOÁN HIỆN TẠI: chỉ giữ các tin SAU lần bot
// chốt được bệnh gần nhất (tin assistant có daChotBenh do FE gửi kèm).
//
// Vì sao cần: chốt được bệnh là ca đó kết thúc. Nếu vẫn gộp mô tả cũ vào lượt sau
// thì (a) người dùng gõ lại đúng câu mô tả nghèo ban đầu vẫn ra bệnh cũ — trong
// khi câu đó một mình không đủ căn cứ chốt; (b) nặng hơn, họ tả một bệnh KHÁC trên
// ruộng khác nhưng bị mô tả cũ kéo về bệnh đã chốt → chẩn đoán sai.
//
// Không có tin nào đã chốt bệnh → trả nguyên mảng (cả hội thoại là một ca).
function messagesTrongCaHienTai(messages: ChatMessageDto[]): ChatMessageDto[] {
  let cat = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && messages[i].daChotBenh) {
      cat = i;
      break;
    }
  }
  return cat === -1 ? messages : messages.slice(cat + 1);
}

/**
 * Độ giống giữa hai vector, quy về ĐÚNG THANG mà Atlas Vector Search trả về.
 *
 * ⚠️ Atlas trả `vectorSearchScore` = (1 + cosine) / 2, KHÔNG phải cosine thô. Kiểm
 * chứng: câu cho cosine thô 0.738 thì $vectorSearch trả 0.869 = (1+0.738)/2. Hàm này
 * quy đổi để mọi ngưỡng trong file (VECTOR_MIN_SCORE, DIM_MATCH_MIN_SCORE) dùng CÙNG
 * MỘT thang — trước đây từng đo lệch thang và rút ra kết luận sai về ngưỡng.
 *
 * Cả hai vector đều đã L2-normalize (EmbeddingService.normalize) nên dot product
 * chính là cosine.
 */
function cosineToAtlasScore(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return (1 + dot) / 2;
}

/**
 * Đọc slot từ JSON do LLM trả về: chỉ nhận đúng 5 khóa của DIM_NAMES, ép về string,
 * bỏ chiều rỗng. LLM có thể trả thiếu khóa, thêm khóa lạ, hoặc trả số/null — lọc ở
 * đây để phần còn lại của luồng không phải phòng ngừa nữa.
 */
function docSlot(raw: unknown): SymptomSlots {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const ra: SymptomSlots = {};
  for (const dim of DIM_NAMES) {
    const v = src[dim];
    if (typeof v !== 'string') continue;
    const clean = v.trim().slice(0, 200); // khớp @MaxLength(200) của SymptomSlotsDto
    if (clean) ra[dim] = clean;
  }
  return ra;
}

/**
 * Slot của lượt gần nhất trong CA CHẨN ĐOÁN HIỆN TẠI.
 *
 * Stateless: backend không lưu phiên chẩn đoán. Mỗi lượt trả `slots` về cho FE, FE
 * gửi lại nguyên vẹn trong messages[] — cùng cơ chế với `daChotBenh` và `intent`.
 * Nhờ vậy lượt sau LLM chỉ cần trích chiều MỚI từ câu trả lời ngắn ("trắng bạc")
 * mà không mất các chiều đã tả ở lượt trước.
 */
function slotDaThu(messages: ChatMessageDto[]): SymptomSlots {
  const trongCa = messagesTrongCaHienTai(messages);
  for (let i = trongCa.length - 1; i >= 0; i--) {
    const m = trongCa[i];
    if (m.role === 'assistant' && m.slots) return { ...m.slots };
  }
  return {};
}

/**
 * Trộn slot mới vào slot đã có.
 *
 * Quy tắc: giá trị RỖNG không ghi đè chiều đã có. Mỗi lượt LLM chỉ thấy câu trả
 * lời mới ("trắng bạc") nên các chiều khác sẽ về rỗng — ghi đè thì mất hết thông
 * tin đã thu, vòng hỏi lặp vô tận.
 *
 * Giá trị MỚI KHÁC rỗng thì ghi đè giá trị cũ: người dùng có quyền sửa lại mô tả
 * ("không phải vết tròn, tôi nhìn lại thấy hình thoi") và lần nói sau đáng tin hơn.
 */
function gopSlot(cu: SymptomSlots, moi: SymptomSlots): SymptomSlots {
  const ra: SymptomSlots = { ...cu };
  for (const dim of DIM_NAMES) {
    const v = moi[dim]?.trim();
    if (v) ra[dim] = v;
  }
  return ra;
}

/** Các chiều đã có nội dung (kể cả 'unknown' — người dùng đã trả lời là không rõ). */
function chieuDaCoSlot(slots: SymptomSlots): DimName[] {
  return DIM_NAMES.filter((d) => (slots[d] ?? '').trim().length > 0);
}

/** Gộp slot thành một câu để đưa vào vector search one-vector (lưới an toàn). */
function slotThanhCau(slots: SymptomSlots): string {
  return DIM_NAMES.map((d) => (slots[d] ?? '').trim())
    // 'unknown' là đánh dấu nội bộ ("người dùng không rõ chiều này"), không phải
    // mô tả — đưa vào câu tìm bệnh sẽ làm lệch vector.
    .filter((v) => v.length > 0 && v !== 'unknown')
    .join(', ');
}

// Gộp mô tả triệu chứng qua các lượt bằng cách NỐI THUẦN các tin của người dùng
// trong ca hiện tại — không nhờ LLM viết lại.
//
// Vì sao không dùng Gemini (rewriteStandaloneQuery) cho nhánh này:
//  - Embedding rất nhạy với TỪ NGỮ. Thẻ bệnh gửi lên câu ghép từ chính keyFeatures
//    ("phiến lá, hình thoi / mắt én, nâu, giữa xám trắng" — xem toDiseaseChoices);
//    Gemini viết lại thành "vết nâu xám ở lá" là vector đã lệch khỏi bệnh đó.
//  - LLM không tất định: cùng mô tả, hai lần chạy ra hai câu khác nhau → không đo
//    đạc được, và ngưỡng đã hiệu chỉnh (VECTOR_MIN_SCORE, DISEASE_AMBIGUOUS_GAP)
//    mất ý nghĩa.
//  - Nối thuần thì 0 token, 0 độ trễ.
//
// Nhánh so_sanh vẫn dùng Gemini: ở đó câu nối tiếp thật sự mất chủ thể ("loại nào
// tốt hơn?") nên cần suy ra từ ngữ cảnh, không nối chuỗi mà thành câu được.
//
// CHỈ nối các tin thuộc nhánh trieu_chung (theo cờ intent FE gửi kèm). Người dùng
// hay hỏi xen giữa: "lá lúa có đốm" → "thuốc này giá bao nhiêu" → "màu nâu ở mép
// lá". Nối cả câu hỏi giá thuốc vào thì nó lọt vào vector tìm bệnh và làm lệch kết
// quả. Tin CUỐI luôn được giữ vì chính nó là mô tả đang cần chẩn đoán.
function noiMoTaTrieuChung(
  messages: ChatMessageDto[],
  lastUser: string,
): string {
  const trongCa = messagesTrongCaHienTai(messages);
  // Tin cuối chưa có cờ intent (lượt này đang phân loại) → luôn nhận; các tin
  // TRƯỚC phải đúng nhánh trieu_chung mới được gộp. Tin cũ thiếu cờ (client bản
  // cũ) cũng nhận, để không mất ngữ cảnh so với hành vi trước đây.
  const cuoiCung = trongCa.length - 1;
  const cuaNguoiDung = trongCa
    .filter(
      (m, i) =>
        m.role === 'user' &&
        (i === cuoiCung || !m.intent || m.intent === 'trieu_chung'),
    )
    .map((m) => m.content.trim())
    .filter((c) => c.length > 0);

  // Tin cuối có thể chưa nằm trong messages (tùy nơi gọi) → bảo đảm luôn có mặt.
  const last = lastUser.trim();
  if (cuaNguoiDung[cuaNguoiDung.length - 1] !== last) cuaNguoiDung.push(last);

  // Bỏ trùng lặp: người dùng gõ lại y hệt mô tả cũ thì không nhân đôi trong câu gộp
  // (nhân đôi làm lệch vector so với lúc mô tả đó xuất hiện một lần).
  const daCo = new Set<string>();
  const gon = cuaNguoiDung.filter((c) => {
    const key = normalize(c);
    if (daCo.has(key)) return false;
    daCo.add(key);
    return true;
  });

  // Nối bằng dấu phẩy — giữ NGUYÊN VĂN từng mô tả, không thêm/sửa/xóa chữ nào.
  return gon.join(', ');
}

// Câu hỏi cố định cho mỗi chiều — HARDCODE, không gọi LLM sinh nên 0 token.
// Nút chọn (options) được sinh động từ giá trị keyFeatures của các bệnh ứng
// viên, không cố định ở đây.
const CHIEU_HOI: Record<FeatureDim, string> = {
  hinhDang: 'Vết bệnh có hình dạng gần giống mô tả nào nhất?',
  mauSac: 'Vết bệnh có màu sắc như thế nào?',
  viTri: 'Vết bệnh xuất hiện chủ yếu ở đâu?',
  giaiDoan: 'Lúa đang ở giai đoạn sinh trưởng nào?',
};

// Rút gọn giá trị keyFeatures dài thành nhãn nút ngắn gọn (giữ vế đầu trước dấu
// phẩy/gạch chéo). Vd "nâu, giữa xám trắng" → "nâu"; "hình thoi / mắt én" →
// "hình thoi". Giữ value ĐẦY ĐỦ để khi gộp vào câu vẫn đủ đặc trưng cho search.
function shortLabel(value: string): string {
  const head = value.split(/[,/(]/)[0].trim();
  return head.length > 0 ? head : value.trim();
}

// Chọn CHIỀU tốt nhất để hỏi lại trong số các chiều còn thiếu.
//
// Nguyên tắc (mục 20 tài liệu, cài bằng keyFeatures thay vì bảng câu hỏi): hỏi
// chiều mà các bệnh ứng viên ĐANG KHÁC nhau nhiều nhất — trả lời chiều đó sẽ
// loại được nhiều ứng viên nhất. Chiều mà mọi ứng viên giống hệt thì hỏi vô ích.
//
// Cách đo: với mỗi chiều thiếu, đếm số giá trị DISTINCT của chiều đó trong
// candidates. distinct >= 2 → phân biệt được → ứng viên; distinct <= 1 → bỏ.
// Hòa nhau thì theo THỨ TỰ trong FEATURE_DIMS (hình dạng ưu tiên nhất).
//
// Trả null khi KHÔNG còn chiều nào phân biệt được (mọi chiều thiếu đều đồng nhất
// giữa các ứng viên) — nơi gọi sẽ chuyển sang bung thẻ bệnh (phương án cuối).
//
// ⚠️ HIỆN KHÔNG CÒN ĐƯỢC GỌI — giữ lại để tham khảo, đừng bật lại nếu chưa đọc
// hết đoạn này. Nút chọn chiều sinh ra lỗi GHÉP CHÉO: mỗi lượt nút đưa sẵn giá trị
// keyFeatures nguyên văn của các bệnh ứng viên, nên người dùng có thể bấm "hình
// thoi" (của Đạo ôn) ở lượt này rồi "vàng rồi trắng xám" (của Bạc lá) ở lượt sau.
// Câu gộp thành một tổ hợp KHÔNG bệnh nào có, nhưng vector search vẫn chốt bừa vì
// cosine luôn trả top-1 — đã đo 31/75 tổ hợp mâu thuẫn bị chốt sai và không tách
// được bằng ngưỡng (xem askWithDiseaseChoices). Nay thay bằng hỏi thêm bằng CHỮ
// (hoiThemTheoChieuThieu): người dùng tả bằng lời của mình thì không có giá trị
// dựng sẵn của bệnh nào để mà ghép chéo.
// export (dù không nơi nào import) để TS/ESLint không báo "declared but never
// read" — đây là code giữ lại có chủ đích, không phải sót.
export function chonChieuHoi(
  chieuThieu: FeatureDim[],
  candidates: Disease[],
): {
  chieu: FeatureDim;
  question: string;
  options: { label: string; value: string }[];
} | null {
  // Chỉ xét TOP các bệnh gần nhất (candidates đã sắp theo score giảm dần) để nút
  // chọn không quá dài khi mô tả nghèo trả về nhiều ứng viên. Dùng chung mốc với
  // thẻ bệnh (DISEASE_CHOICE_LIMIT = 3).
  const topCandidates = candidates.slice(0, DISEASE_CHOICE_LIMIT);

  let best: { chieu: FeatureDim; distinct: number; values: string[] } | null =
    null;

  for (const chieu of chieuThieu) {
    // Gom giá trị chiều này của từng ứng viên (bỏ bệnh thiếu keyFeatures).
    const raw = topCandidates
      .map((d) => (d.keyFeatures?.[chieu] ?? '').trim())
      .filter((v) => v.length > 0);

    // Distinct theo dạng đã normalize để "hình thoi" và "Hình thoi" tính là một.
    const seen = new Map<string, string>(); // normalize -> giá trị gốc đầu tiên
    for (const v of raw) {
      const key = normalize(v);
      if (!seen.has(key)) seen.set(key, v);
    }
    const distinct = seen.size;
    if (distinct < 2) continue; // chiều này mọi ứng viên giống nhau → bỏ

    // FEATURE_DIMS đã sắp theo ưu tiên; vòng lặp gặp chiều ưu tiên cao trước nên
    // chỉ nhận best mới khi distinct LỚN HƠN (không thay khi bằng → giữ ưu tiên).
    if (!best || distinct > best.distinct) {
      best = { chieu, distinct, values: [...seen.values()] };
    }
  }

  if (!best) return null;

  const options = best.values.map((v) => ({
    label: shortLabel(v),
    value: v,
  }));
  // Luôn có lối thoát khi người dùng không xác định được chiều này.
  options.push({ label: 'Không rõ / bỏ qua', value: 'khong_ro' });

  return { chieu: best.chieu, question: CHIEU_HOI[best.chieu], options };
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

/**
 * Các CHIỀU triệu chứng đã thu được trong ca chẩn đoán. Khóa là tên chiều
 * (DIM_NAMES), giá trị là nguyên văn mô tả của người dùng cho chiều đó.
 *
 * Giá trị đặc biệt 'unknown': người dùng đã được hỏi chiều này nhưng trả lời không
 * biết. Phải LƯU thay vì để rỗng — để rỗng thì select_next_question lại chọn đúng
 * chiều đó và hỏi lặp mãi.
 */
export type SymptomSlots = Partial<Record<DimName, string>>;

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
 * đó lên như một tin nhắn mới để chẩn đoán lại.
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
  // Câu gửi lên khi người dùng chọn thẻ này — ghép từ chính 3 đặc trưng trên nên
  // chắc chắn khớp đúng bệnh, không bị lệch như khi người dùng tự gõ.
  query: string;
}

/**
 * Câu hỏi một CHIỀU triệu chứng còn thiếu, kèm các nút chọn — để chatbot hỏi nối
 * tiếp khi mô tả chưa đủ đặc trưng để chốt bệnh. FE render options thành nút bấm;
 * bấm nút nào thì gửi `value` của nút đó lên như một tin nhắn mới (được gộp với
 * mô tả cũ ở khâu buildRetrievalText) để chẩn đoán lại.
 */
export interface FeatureQuestion {
  chieu: string; // tên chiều (hinhDang/mauSac/viTri/giaiDoan) — để FE/log biết đang hỏi gì
  question: string; // câu hỏi hiển thị
  options: { label: string; value: string }[]; // nhãn hiển thị + giá trị gửi lên
}

export interface ChatResult {
  intent: Intent;
  confidence: number;
  reason: string;
  reply: string;
  source: 'rule' | 'gemini' | 'fallback';
  // Chỉ có ở nhánh trieu_chung khi chưa chốt được bệnh → mời người dùng chọn.
  diseaseChoices?: DiseaseChoice[];
  // Chỉ có ở nhánh trieu_chung khi chưa chốt được nhưng CÒN chiều phân biệt để
  // hỏi → hỏi nối tiếp một chiều thay vì bung thẻ bệnh ngay.
  featureQuestion?: FeatureQuestion;
  // Chỉ có ở nhánh trieu_chung: các chiều triệu chứng đã thu tới lượt này. FE phải
  // gửi lại nguyên vẹn ở lượt sau (xem ChatMessageDto.slots) — đây là cách giữ
  // trạng thái slot-filling mà backend không phải lưu phiên chẩn đoán.
  slots?: SymptomSlots;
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
  private readonly ai: GoogleGenAI | null;

  constructor(
    private readonly configService: ConfigService,
    private readonly embeddingService: EmbeddingService,
    private readonly techniquesService: TechniquesService,
    private readonly diseasePredictionService: DiseasePredictionService,
    @InjectRepository(Disease)
    private readonly diseasesRepository: MongoRepository<Disease>,
    @InjectRepository(DiseaseDimChunk)
    private readonly dimChunksRepository: MongoRepository<DiseaseDimChunk>,
    @InjectRepository(Product)
    private readonly productsRepository: MongoRepository<Product>,
  ) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    this.ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
    if (!this.ai) {
      this.logger.warn(
        'Thiếu GEMINI_API_KEY trong .env — chatbot sẽ không hoạt động',
      );
    }
  }

  /**
   * Phân loại intent rồi trả về thông báo debug cho biết đã vào nhánh nào.
   * Bước này CHƯA xử lý nhánh thật — chỉ để test khả năng phân loại đầu vào.
   */
  async chat(
    messages: ChatMessageDto[],
    comparedProductIds?: string[],
  ): Promise<ChatResult> {
    if (!this.ai) {
      throw new ServiceUnavailableException(
        'Chatbot chưa được cấu hình (thiếu GEMINI_API_KEY)',
      );
    }

    // Lấy tin nhắn mới nhất của người dùng để thử luật từ khóa trước.
    const lastUser = [...messages]
      .reverse()
      .find((m) => m.role === 'user')?.content;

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
        ...(branch.featureQuestion
          ? { featureQuestion: branch.featureQuestion }
          : {}),
        ...(branch.slots ? { slots: branch.slots } : {}),
      };
    }

    // Lớp 2: câu mơ hồ / không khớp luật → để Gemini phân loại.
    const { intent, confidence, reason, source, mentionedDisease, slots } =
      await this.classifyIntent(messages);

    const branch = await this.runIntentBranch(
      intent,
      lastUser,
      messages,
      comparedProductIds,
      mentionedDisease,
      // Slot trích cùng lượt phân loại — nhánh trieu_chung dùng, nhánh khác bỏ qua.
      slots,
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
      ...(branch.featureQuestion
        ? { featureQuestion: branch.featureQuestion }
        : {}),
      ...(branch.slots ? { slots: branch.slots } : {}),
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
          'giúp mình: vết bệnh nằm ở đâu, màu gì, lúa đang ở giai đoạn nào — mình sẽ ' +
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

    // KHÔNG liệt kê tên bệnh trong câu intro: các bệnh nghi ngờ đã hiện thành thẻ
    // chọn (kèm đặc trưng để đối chiếu) ngay bên dưới. Nêu tên ở đây vừa thừa vừa
    // dễ khiến người dùng bấm ngay bệnh đầu thay vì đối chiếu ruộng thật.
    const intro = choices.length
      ? 'Mình chưa dám kết luận chắc chắn. Ảnh có một số đặc điểm gần với các bệnh dưới đây.'
      : 'Mình chưa dám kết luận chắc chắn về bệnh trong ảnh này.';

    const ask = choices.length
      ? 'Bạn xem vết bệnh trên ruộng nhà mình giống mô tả nào nhất rồi chọn giúp mình nhé. ' +
        'Nếu không giống cái nào thì có thể là bệnh khác — bạn tả thêm hoặc gửi ảnh cận ' +
        'cảnh vết bệnh, hoặc hỏi cán bộ kỹ thuật ở địa phương.'
      : 'Bạn mô tả giúp mình vết bệnh trên ruộng nhà mình nhé — hình dạng, màu sắc, ' +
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
   *
   * CHỈ dùng cho nhánh so_sanh. Nhánh trieu_chung nối thuần bằng
   * noiMoTaTrieuChung — LLM viết lại làm lệch từ ngữ, mà embedding bệnh rất nhạy
   * với đúng từ ngữ trong keyFeatures.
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
      const response = await this.ai!.models.generateContent({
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
    // Slot trích cùng lượt phân loại intent. Chỉ có khi đi qua classifyIntent; đường
    // luật từ khóa không có, handleTrieuChung sẽ tự trích riêng.
    slots?: SymptomSlots,
  ): Promise<{
    reply?: string;
    products?: ChatProduct[];
    diagnosis?: Diagnosis;
    sources?: string[];
    diseaseChoices?: DiseaseChoice[];
    featureQuestion?: FeatureQuestion;
    slots?: SymptomSlots;
  }> {
    // Nhánh khac (chào hỏi / ngoài phạm vi) không cần truy hồi → câu trả lời cố định.
    if (intent === 'khac') {
      return { reply: this.khacReply() };
    }
    // don_hang cũng không truy hồi — chỉ HƯỚNG DẪN thao tác (xem donHangReply).
    // Đặt TRƯỚC guard `!lastUser` để không lọt xuống nhãn debug INTENT_LABEL khi
    // hội thoại chưa có tin người dùng nào.
    if (intent === 'don_hang') {
      return { reply: this.donHangReply(lastUser ?? '') };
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
      // Gộp câu trước + câu sau: người dùng tả "lá đốm nâu" rồi bổ sung "hình
      // thoi" thì vector search phải thấy cả hai. Nối THUẦN các mô tả trong ca
      // hiện tại (giữ nguyên văn, không nhờ LLM viết lại) — xem noiMoTaTrieuChung
      // để biết vì sao nhánh này không dùng Gemini như nhánh so_sanh.
      const retrievalText = noiMoTaTrieuChung(messages, lastUser);
      // messages: để handleTrieuChung đọc slot đã thu ở các lượt trước (FE gửi lại)
      // và đếm số lượt đã hỏi thêm — quyết định hỏi tiếp hay bung thẻ bệnh.
      const diag = await this.handleTrieuChung(
        retrievalText,
        messages,
        mentionedDisease,
        slots,
      );
      return {
        reply: diag.reply,
        products: diag.products,
        diagnosis: diag.diagnosis,
        diseaseChoices: diag.diseaseChoices,
        featureQuestion: diag.featureQuestion,
        slots: diag.slots,
      };
    }
    if (intent === 'san_pham') {
      const res = await this.handleSanPham(lastUser, mentionedDisease);
      return { reply: res.reply, products: res.products };
    }
    if (intent === 'ky_thuat') {
      const res = await this.handleKyThuat(lastUser);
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
   * Nhánh don_hang: HƯỚNG DẪN người dùng tự thao tác, KHÔNG tự thêm giỏ / tra đơn.
   *
   * Vì sao không code xử lý thật:
   * - Thêm giỏ / đặt hàng là hành động ĐỔI DỮ LIỆU và tốn tiền của người dùng.
   *   Chatbot hiểu sai ý (nhầm sản phẩm, nhầm số lượng) là phát sinh đơn sai —
   *   để họ tự bấm thì luôn thấy rõ mình đang mua gì, giá bao nhiêu.
   * - Tra đơn hàng cần danh tính người đăng nhập, mà /chatbot/message là endpoint
   *   @Public (không có user) — trả dữ liệu đơn ở đây là rò rỉ thông tin.
   *
   * Tách 2 ý vì thao tác khác hẳn nhau: GIỎ HÀNG (đang định mua) và ĐƠN HÀNG (đã
   * đặt, muốn theo dõi). Nhận diện bằng từ khóa, 0 token.
   */
  private donHangReply(userText: string): string {
    const norm = normalize(userText);
    const veGioHang = CART_KEYWORDS.some((kw) => norm.includes(kw));

    if (veGioHang) {
      return (
        'Mình chưa thêm sản phẩm vào giỏ giúp bạn được, nhưng chỉ vài bước thôi nhé:\n' +
        '1. Bấm vào thẻ sản phẩm mình gợi ý ở trên (hoặc vào mục Thuốc BVTV / Phân bón) để mở trang sản phẩm.\n' +
        '2. Chọn số lượng rồi bấm nút "Thêm vào giỏ hàng".\n' +
        '3. Mở giỏ hàng ở biểu tượng 🛒 góc trên bên phải để xem lại và thanh toán.\n\n' +
        'Bạn cứ nói mình cần thuốc trị bệnh gì, mình tìm sản phẩm phù hợp cho bạn chọn nhé.'
      );
    }

    return (
      'Thông tin đơn hàng là dữ liệu riêng của tài khoản nên mình không tra giúp ở đây được. ' +
      'Bạn xem trực tiếp nhé:\n' +
      '1. Đăng nhập tài khoản đã đặt hàng.\n' +
      '2. Vào mục "Đơn hàng của tôi" (biểu tượng tài khoản ở góc trên bên phải).\n' +
      '3. Ở đó có các tab Chờ xác nhận / Đang xử lý / Đang giao / Hoàn thành / Đã hủy — bấm vào đơn để xem chi tiết và trạng thái giao.\n\n' +
      'Nếu đơn có gì bất thường, bạn liên hệ hotline cửa hàng để được hỗ trợ nhanh hơn nhé.'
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
          // Ghép từ chính 3 đặc trưng của bệnh này nên khi gửi lại sẽ khớp đúng nó,
          // không lệch sang bệnh khác như khi người dùng tự gõ mô tả.
          // KHÔNG thêm giaiDoan vào đây: query này đã đo đạt 5/5 bệnh chốt đúng,
          // thêm chiều mới sẽ đổi vector và phải đo lại. Giai đoạn chỉ để hiển thị.
          query: `${kf.viTri}, ${kf.hinhDang}, ${kf.mauSac}`,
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

    // Cả 2 ca (không bệnh nào đủ giống / nhiều bệnh khớp sát nhau) với người dùng
    // đều là "tả chưa đủ" — không cần phân biệt bằng chữ, chỉ khác nhau ở bên trong.
    //
    // KHÔNG hỏi lại triệu chứng ở đây nữa: tới bước này là đã hỏi thêm một lượt mà
    // vẫn chưa chốt được, bảo họ tả tiếp cũng khó ra kết quả khác — chỉ trỏ vào các
    // gợi ý bên dưới để đối chiếu. Câu chữ cũng phải TRÁNH cụm DAU_DA_HOI_THEM, nếu
    // không reply này sẽ tự đánh dấu là "đã hỏi thêm" và làm sai cách đếm lượt.
    return {
      reply:
        'Mình chưa đủ căn cứ để chốt bệnh. Bạn xem vết bệnh trên ruộng mình giống ' +
        'mô tả gợi ý nào bên dưới nhất thì chọn giúp mình nhé.\n\n' +
        'Nếu không giống gợi ý nào, bạn gửi mình một tấm ảnh chụp cận cảnh vết bệnh ' +
        '(đủ sáng, rõ nét) — mình xem ảnh sẽ chẩn đoán chính xác hơn.',
      products: [],
      diseaseChoices: choices,
    };
  }

  /**
   * Hỏi thêm triệu chứng, nhắm đúng các CHIỀU người dùng CHƯA tả.
   *
   * Biết chiều nào còn thiếu nhờ SLOT do LLM trích (chính xác), không phải dò từ
   * khóa trên câu gộp như bản trước — dò từ khóa hay nhận nhầm ("tron" khớp cả "vết
   * tròn" trong câu "không tròn"). Đây là lợi ích chính của slot-filling ở nhánh này.
   *
   * Hỏi bằng CHỮ chứ không bằng nút chọn: nút đưa sẵn giá trị keyFeatures của
   * từng bệnh nên bấm lệch giữa các lượt là ra tổ hợp không bệnh nào có (xem
   * chonChieuHoi). Để người dùng tả bằng lời của mình thì không phát sinh ca đó.
   *
   * Câu trả về LUÔN chứa DAU_DA_HOI_THEM để lượt sau đếm được đã hỏi mấy lần.
   */
  private hoiThemTheoSlot(slots: SymptomSlots, conThieu: DimName[]): string {
    // Đã tả đủ 5 chiều mà vẫn chưa chốt được → không còn chiều nào để hỏi cho
    // trúng, quay về câu hỏi chung. Vẫn phải kèm DAU_DA_HOI_THEM, nếu không lượt
    // sau tưởng chưa hỏi lần nào → hỏi lại mãi, không tới bước bung thẻ bệnh.
    if (conThieu.length === 0) {
      return `${DAU_DA_HOI_THEM} rõ hơn nhé.\n` + this.askMoreSymptomsReply();
    }

    // Nhắc lại các chiều ĐÃ tả để người dùng thấy bot có đọc mô tả của mình. Bỏ
    // chiều 'unknown' (họ đã nói không biết) — nhắc lại là vô nghĩa.
    const daNeu = DIM_NAMES.filter((d) => {
      const v = (slots[d] ?? '').trim();
      return v.length > 0 && v !== 'unknown';
    })
      .map((d) => DIM_LABELS[d])
      .join(', ');
    const mo = daNeu
      ? `Mình ghi nhận mô tả của bạn về ${daNeu}, nhưng chừng đó chưa đủ để mình chốt bệnh. `
      : 'Mô tả của bạn còn hơi ít nên mình chưa dám khẳng định bệnh. ';

    // Hỏi tối đa 2 chiều mỗi lượt: hỏi cả 4-5 chiều một lúc thì thành bài kiểm tra,
    // người dùng bỏ dở. Thứ tự DIM_NAMES đặt chiều dễ quan sát lên trước.
    const hoi = conThieu.slice(0, 2);

    return (
      `${mo}${DAU_DA_HOI_THEM} mấy ý này nhé:\n` +
      hoi.map((d) => GOI_Y_SLOT[d]).join('\n') +
      '\nVí dụ: "lá có vết hình thoi viền nâu, giữa xám trắng" hoặc "cổ bông thâm đen, bông lép lửng".\n' +
      'Nếu không rõ ý nào thì bạn cứ nói "không biết" nhé. Hoặc gửi mình một tấm ảnh ' +
      'cận cảnh vết bệnh — mình sẽ chẩn đoán chính xác hơn.'
    );
  }

  /**
   * Trích slot bằng một lần gọi LLM RIÊNG. Chỉ dùng khi câu vào nhánh trieu_chung
   * qua LUẬT TỪ KHÓA (ruleClassify) — đường đó không đi qua classifyIntent nên chưa
   * có slot. Tốn thêm 1 lần generate, chỉ ở các ca đó.
   *
   * Lỗi API → trả rỗng thay vì throw: mất slot thì chấm điểm theo chiều bị bỏ qua,
   * one-vector vẫn chạy, người dùng vẫn nhận được câu trả lời.
   */
  private async trichSlotRieng(userText: string): Promise<SymptomSlots> {
    if (!this.ai) return {};

    try {
      const response = await this.ai.models.generateContent({
        model: MODEL,
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        config: {
          systemInstruction: TRICH_SLOT_INSTRUCTION,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: Object.fromEntries(
              DIM_NAMES.map((d) => [d, { type: Type.STRING }]),
            ),
            required: [...DIM_NAMES],
          },
        },
      });
      const raw = (response.text ?? '').trim();
      return raw ? docSlot(JSON.parse(raw)) : {};
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Trích slot triệu chứng thất bại: ${msg}`);
      return {};
    }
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
      '• Vết bệnh nằm ở đâu — trên phiến lá, mép/chóp lá, bẹ, cổ bông, hay trên hạt lúa?\n' +
      '• Hình dạng vết bệnh thế nào — đốm hình thoi (mắt én), đốm bầu dục như hạt vừng, sọc dài như giọt dầu, hay mảng loang?\n' +
      '• Màu sắc vết bệnh — nâu, xám, vàng, hay khô bạc trắng? Vết có viền/quầng vàng quanh không?\n' +
      'Ví dụ: "lá có vết hình thoi viền nâu, giữa xám trắng" hoặc "cổ bông thâm đen, bông lép lửng".\n' +
      'Hoặc bạn gửi mình một tấm ảnh cận cảnh vết bệnh — mình sẽ chẩn đoán chính xác hơn.'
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
      'Bạn thử hỏi lại cụ thể hơn giúp mình nhé — ví dụ nói rõ giai đoạn sinh trưởng ' +
      'của lúa, loại đất hoặc mùa vụ (Đông Xuân / Hè Thu) — mình sẽ tra lại tài liệu ' +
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
      const response = await this.ai!.models.generateContent({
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

      const reply = (response.text ?? '').trim();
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
   * Chẩn đoán bệnh từ mô tả triệu chứng của người dùng.
   *
   * Hai tín hiệu TÁCH RỜI, mỗi tín hiệu trả lời một câu hỏi khác nhau:
   *
   *  1. ĐỦ THÔNG TIN CHƯA? → đếm số CHIỀU người dùng đã tả (slot-filling).
   *     KHÔNG dùng điểm cosine cho việc này: đo được "lúa bị đốm nâu" (0 triệu
   *     chứng) đạt 0.9103 còn "vết hình thoi tâm xám viền nâu" (chi tiết) chỉ
   *     0.8899 — điểm cao không có nghĩa là mô tả đủ.
   *
   *  2. GIỐNG BỆNH NÀO? → hai cách chấm, phải ĐỒNG Ý với nhau mới chốt:
   *     (a) one-vector: embed cả câu, $vectorSearch, gate score + gap top1/top2.
   *     (b) theo chiều: embed từng chiều, so với chunk cùng chiều, đếm phiếu.
   *
   * Vì sao cần cả (a) và (b) chứ không chỉ (b): đo trên 13 ca thì (b) chỉ đạt 9/13
   * còn (a) đạt 11/13. Điểm mạnh của (b) là biết mô tả THIẾU chiều nào để hỏi tiếp,
   * nhưng nó yếu ở việc chốt bệnh (slot ngắn bầu bừa). Điểm mạnh của (a) là gap
   * top1-top2 chặn được bệnh NGOÀI DB — đo "vàng lùn" cho gap 0.000. Bắt cả hai
   * đồng ý thì giữ nguyên độ chính xác của (a) và thêm được khả năng hỏi tiếp
   * đúng chiều của (b). Chi tiết đo: scripts/_measure-slots-v3.ts.
   */
  private async handleTrieuChung(
    userText: string,
    messages: ChatMessageDto[],
    mentionedDisease?: string,
    // Slot LLM trích được từ lượt này (rỗng nếu câu vào nhánh qua luật từ khóa —
    // khi đó hàm tự gọi LLM trích riêng).
    slotsMoi?: SymptomSlots,
  ): Promise<{
    reply: string;
    products: ChatProduct[];
    diagnosis?: Diagnosis;
    // Có khi chưa chốt được bệnh → mời người dùng chọn trong vài ứng viên.
    diseaseChoices?: DiseaseChoice[];
    // Hoặc chưa chốt nhưng còn chiều phân biệt → hỏi nối tiếp một chiều.
    featureQuestion?: FeatureQuestion;
    // Slot đã thu tới lượt này, để FE gửi lại lượt sau (giữ stateless).
    slots?: SymptomSlots;
  }> {
    // B0: người dùng gọi thẳng TÊN một bệnh không có trong DB → dừng luôn.
    //
    // Vector search không tự phát hiện được điều này: đo thực tế "vàng lùn" cho
    // cosine 0.836 và gap 0.020 — cả hai đều qua ngưỡng nên bị chốt bừa thành Đốm
    // nâu, trong khi "lúa bị vàng lùn" lại chặn được nhờ gap 0.001. Cùng một bệnh,
    // chặn hay lọt chỉ do cách gõ. Đối chiếu tên với DB là tất định nên không phụ
    // thuộc điểm số.
    //
    // Chỉ áp dụng khi người dùng GỌI TÊN bệnh — câu tả triệu chứng thuần vẫn đi
    // vector search như cũ.
    //
    // Không tin mentionedDisease của Gemini một mình: prompt đã cấm suy tên từ mô
    // tả nhưng nó vẫn suy khi triệu chứng đủ đặc trưng, khiến câu TẢ BỆNH bị chặn
    // oan như thể người dùng gọi tên (xem userThucSuGoiTenBenh). Đối chiếu lại với
    // câu gốc bằng code là tất định, không phụ thuộc LLM có tuân thủ hay không.
    if (mentionedDisease && userThucSuGoiTenBenh(userText, mentionedDisease)) {
      // Lỗi DB → bỏ qua bước kiểm tra, để luồng cũ chạy tiếp thay vì chặn oan.
      let known: Disease | null = null;
      let checked = true;
      try {
        known = await this.findDiseaseByName(mentionedDisease);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Tra bệnh theo tên (trieu_chung) thất bại: ${msg}`);
        checked = false;
      }

      if (checked && !known) {
        return {
          reply:
            `Bệnh ${mentionedDisease} hiện chưa có trong dữ liệu chẩn đoán của mình ` +
            'nên mình chưa dám kết luận.\n\n' +
            'Bạn mô tả giúp mình vết bệnh trên ruộng nhà mình nhé — nằm ở lá hay bẹ, ' +
            'hình dạng và màu sắc thế nào, lúa đang ở giai đoạn nào. Hoặc gửi ảnh cận ' +
            'cảnh vết bệnh để mình xem kỹ hơn. Nếu đúng là bệnh này thì bạn nên hỏi ' +
            'thêm cán bộ kỹ thuật ở địa phương để được hướng dẫn cụ thể.',
          products: [],
        };
      }
    }

    // B1: thu SLOT — các chiều triệu chứng người dùng đã tả tới lượt này.
    //
    // Slot cũ lấy từ tin assistant gần nhất (FE gửi lại), slot mới từ LLM. Gộp lại
    // theo quy tắc "rỗng không ghi đè" để câu trả lời ngắn ở lượt sau ("trắng bạc")
    // không xóa mất các chiều đã tả ở lượt trước.
    const slots = gopSlot(
      slotDaThu(messages),
      slotsMoi ?? (await this.trichSlotRieng(userText)),
    );

    // B2: tìm bệnh gần nghĩa nhất qua Atlas Vector Search (tín hiệu (a)).
    //
    // Dùng userText (câu người dùng gõ, đã gộp các lượt) chứ KHÔNG dùng câu ghép từ
    // slot: ngưỡng VECTOR_MIN_SCORE và DISEASE_AMBIGUOUS_GAP được hiệu chỉnh trên
    // câu tự nhiên, đổi nguồn text sang câu ghép máy móc là làm ngưỡng mất ý nghĩa.
    const match = await this.findBestDisease(userText);

    // Embedding chưa sẵn sàng / không tìm được bệnh nào → trả lời an toàn, chưa có
    // ứng viên nào để hiện thẻ.
    if (!match) {
      return { reply: this.askMoreSymptomsReply(), products: [], slots };
    }

    // B3: chấm điểm theo CHIỀU (tín hiệu (b)). null = chưa seed chunk → chỉ dùng (a).
    const dims = await this.scoreByDims(slots);
    if (dims) {
      this.logger.debug(
        `[trieu_chung] slot=${JSON.stringify(slots)} ` +
          `dims: ${dims.perDim.map((p) => `${p.chieu}→${p.benh}(${p.score.toFixed(3)})${p.voted ? '' : '[bỏ]'}`).join(' ')} ` +
          `| top=${dims.top} votes=${dims.votes}/${dims.totalVotes} cov=${dims.coverage.toFixed(2)}`,
      );
    }

    // ─── Quyết định: chốt bệnh hay hỏi tiếp ───
    //
    // (a) one-vector đồng ý khi: đủ giống VÀ cách biệt rõ với bệnh top-2. Gap nhỏ
    //     nghĩa là nhiều bệnh khớp sát nhau, hoặc bệnh NGOÀI DB khớp lửng lơ giữa
    //     các bệnh có sẵn (đo "vàng lùn": gap 0.000).
    const oneVectorDongY =
      match.score >= VECTOR_MIN_SCORE &&
      (match.runnerUpScore == null ||
        match.score - match.runnerUpScore >= DISEASE_AMBIGUOUS_GAP);

    // (b) chấm theo chiều đồng ý khi: đủ số chiều bầu, các chiều bầu NHẤT QUÁN cho
    //     cùng một bệnh, và bệnh đó khớp đủ cao. Không có chunk (dims == null) thì
    //     coi như đồng ý — để tính năng này không chặn luồng cũ khi chưa seed.
    const dimsDongY =
      dims == null ||
      (dims.votes >= DIM_MIN_VOTES &&
        dims.coverage >= DIM_MIN_COVERAGE &&
        dims.bestScore >= VECTOR_MIN_SCORE);

    // Hai cách chấm phải chỉ vào CÙNG MỘT bệnh. Chỉ vào hai bệnh khác nhau nghĩa là
    // mô tả chưa đủ đặc trưng để phân biệt → hỏi tiếp, không chọn bừa một bên.
    const cungMotBenh =
      dims == null || dims.top === '' || dims.top === match.disease.name;

    if (!oneVectorDongY || !dimsDongY || !cungMotBenh) {
      // Chưa chốt được bệnh → hỏi thêm, tối đa MAX_DIAGNOSIS_TURNS lượt.
      //
      // Hỏi bằng CHỮ, nhắm đúng chiều người dùng CHƯA tả. Nông dân bổ sung "vết màu
      // nâu, ở mép lá" là đủ để lượt sau khớp trúng, không phải bắt họ tự đối chiếu
      // giữa mấy bệnh trông giống nhau ngay từ đầu.
      //
      // KHÔNG hỏi bằng nút chọn chiều (chonChieuHoi) — nút cho phép bấm lệch giữa
      // các bệnh qua từng lượt, tạo tổ hợp không bệnh nào có mà vector search vẫn
      // chốt bừa (đo 31/75 tổ hợp mâu thuẫn bị chốt sai). Xem comment chonChieuHoi.
      //
      // Biết chiều nào còn thiếu nhờ SLOT (chính xác), không phải dò từ khóa trên
      // câu gộp như trước — đó là lợi ích chính của slot-filling ở nhánh này.
      const conThieu = DIM_NAMES.filter((d) => !(slots[d] ?? '').trim());
      const soLuotDaHoi = demLuotHoiThem(messages);

      if (conThieu.length > 0 && soLuotDaHoi < MAX_DIAGNOSIS_TURNS) {
        return {
          reply: this.hoiThemTheoSlot(slots, conThieu),
          products: [],
          slots,
        };
      }

      // Hết chiều để hỏi, hoặc đã hỏi đủ số lượt mà vẫn chưa chốt → bung thẻ bệnh
      // cho người dùng tự đối chiếu. KHÔNG chốt bừa top-1.
      return { ...this.askWithDiseaseChoices(match.candidates), slots };
    }

    // Ánh xạ điểm cosine sang thẻ chẩn đoán (tên bệnh + % + mức độ + ảnh) cho FE.
    const diagnosis = this.buildDiagnosis(match.disease, match.score);

    // B2: lấy danh sách thuốc gợi ý (đang còn active) theo recommendedProductIds.
    const products = await this.loadRecommendedProducts(
      match.disease.recommendedProductIds ?? [],
    );

    // B3: Gemini diễn đạt phần chẩn đoán (thuốc tách ra thẻ riêng, không nhét vào text).
    const reply = await this.composeDiagnosisReply(
      userText,
      match.disease,
      products,
    );

    return { reply, products: this.toProductCards(products), diagnosis };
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
   * Ánh xạ điểm cosine của vector search sang thẻ chẩn đoán cho FE:
   * - confidence: dùng thẳng điểm cosine → % (không co giãn).
   * - level: luôn 'cao'. Ngưỡng VECTOR_MIN_SCORE đã lọc bỏ các ca không khớp
   *   (câu lạc đề chỉ đạt cosine nền ~0.77), nên mọi bệnh lọt qua đều coi là
   *   khớp — không chia nhỏ mức độ trong dải hẹp 0.82..0.95 nữa.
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

  /**
   * Nạp toàn bộ chunk theo chiều vào bộ nhớ (cache suốt đời process).
   *
   * Vì sao KHÔNG dùng $vectorSearch như findBestDisease: chỉ có ~24 chunk (5 bệnh ×
   * 5 chiều). Tự tính cosine 24 lần trong bộ nhớ mất dưới 1ms, còn $vectorSearch
   * phải đi mạng tới Atlas cho TỪNG chiều (5 lượt/câu) và cần thêm một Atlas Vector
   * Index tạo tay. Đổi lại: sửa text chunk phải restart backend — chấp nhận được vì
   * chunk là dữ liệu tham chiếu, chỉ đổi khi thêm bệnh.
   */
  private dimChunksCache: DiseaseDimChunk[] | null = null;

  private async loadDimChunks(): Promise<DiseaseDimChunk[]> {
    if (this.dimChunksCache) return this.dimChunksCache;

    const rows = await this.dimChunksRepository.find({});
    const ok = rows.filter(
      (c) => c.isActive !== false && c.embedding?.length === EMBEDDING_DIM,
    );

    if (ok.length === 0) {
      // Không chặn luồng: nhánh chấm điểm theo chiều sẽ bị bỏ qua, one-vector vẫn
      // chạy như trước khi có tính năng này.
      this.logger.warn(
        'Chưa có chunk theo chiều (disease_dim_chunks) — bỏ qua chấm điểm theo ' +
          'chiều, chỉ dùng one-vector. Chạy scripts/seed-disease-dim-chunks.ts.',
      );
    }

    this.dimChunksCache = ok;
    return ok;
  }

  /**
   * Chấm điểm bệnh theo TỪNG CHIỀU triệu chứng: embed nội dung mỗi chiều người dùng
   * đã tả, so với các chunk CÙNG CHIỀU, chiều nào khớp đủ cao thì bỏ 1 phiếu cho
   * bệnh đó.
   *
   * Vì sao so CÙNG CHIỀU thay vì vét hết mọi chunk: mô tả màu của người dùng có thể
   * tình cờ giống chunk diễn tiến của bệnh khác → bầu sai. Đo trên 13 ca cho thấy so
   * cùng chiều và vét hết gần bằng nhau, nhưng cùng chiều dễ giải thích hơn (biết
   * chiều nào bầu cho bệnh nào) nên chọn cách này.
   *
   * ⚠️ Mảnh ngắn (< DIM_MIN_SLOT_LEN ký tự) KHÔNG được bỏ phiếu. Đây là nguyên nhân
   * chính làm cách này sai khi đo: slot "lá" và "nâu" bầu bừa vì hai chuỗi ngắn thì
   * embedding gần như chỉ so độ dài chứ không so nghĩa — chunk ngắn nhất thắng mọi
   * slot ngắn bất kể nội dung.
   */
  private async scoreByDims(slots: SymptomSlots): Promise<{
    // Bệnh được nhiều chiều bầu nhất ('' nếu không chiều nào bỏ được phiếu).
    top: string;
    // Số phiếu của bệnh dẫn đầu.
    votes: number;
    // Tổng số phiếu đã bỏ (mọi bệnh).
    totalVotes: number;
    // votes / totalVotes — thấp nghĩa là các chiều bầu lệch nhau (mô tả mâu thuẫn).
    coverage: number;
    // Điểm khớp cao nhất mà bệnh dẫn đầu đạt được ở bất kỳ chiều nào.
    bestScore: number;
    // Chiều nào bầu cho bệnh nào — để log và để biết chiều nào đang gây mâu thuẫn.
    perDim: { chieu: DimName; benh: string; score: number; voted: boolean }[];
  } | null> {
    const chunks = await this.loadDimChunks();
    if (chunks.length === 0) return null;
    if (!this.embeddingService.enabled) return null;

    const perDim: {
      chieu: DimName;
      benh: string;
      score: number;
      voted: boolean;
    }[] = [];
    const votesByDisease = new Map<string, number>();
    const bestScoreByDisease = new Map<string, number>();

    for (const dim of DIM_NAMES) {
      const text = (slots[dim] ?? '').trim();
      // 'unknown' = người dùng đã trả lời "không biết" chiều này. Lưu để không hỏi
      // lại, nhưng không có nội dung nên không chấm được.
      if (!text || text === 'unknown') continue;

      const cungChieu = chunks.filter((c) => c.chieu === dim);
      if (cungChieu.length === 0) continue;

      let qv: number[];
      try {
        qv = await this.embeddingService.embedQuery(text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Embedding chiều ${dim} thất bại: ${msg}`);
        continue;
      }
      if (qv.length !== EMBEDDING_DIM) continue;

      let best: { benh: string; score: number } | null = null;
      for (const c of cungChieu) {
        const s = cosineToAtlasScore(qv, c.embedding);
        if (!best || s > best.score) best = { benh: c.diseaseName, score: s };
      }
      if (!best) continue;

      bestScoreByDisease.set(
        best.benh,
        Math.max(bestScoreByDisease.get(best.benh) ?? -1, best.score),
      );

      // Mảnh quá ngắn thì ghi nhận điểm nhưng KHÔNG cho bỏ phiếu (xem doc ở trên).
      const duDai = text.length >= DIM_MIN_SLOT_LEN;
      const voted = duDai && best.score >= DIM_MATCH_MIN_SCORE;
      if (voted) {
        votesByDisease.set(best.benh, (votesByDisease.get(best.benh) ?? 0) + 1);
      }
      perDim.push({ chieu: dim, benh: best.benh, score: best.score, voted });
    }

    const totalVotes = [...votesByDisease.values()].reduce((a, b) => a + b, 0);
    const xep = [...votesByDisease.entries()].sort((a, b) => b[1] - a[1]);
    const top = xep[0];

    return {
      top: top?.[0] ?? '',
      votes: top?.[1] ?? 0,
      totalVotes,
      coverage: totalVotes > 0 && top ? top[1] / totalVotes : 0,
      bestScore: top ? (bestScoreByDisease.get(top[0]) ?? 0) : 0,
      perDim,
    };
  }

  /**
   * Atlas Vector Search: embed câu hỏi rồi tìm bệnh có embedding gần nhất.
   * Lấy TOP-2 (không phải top-1) để nhánh gọi tính được GAP top1-top2 — dùng phát
   * hiện mô tả MƠ HỒ (nhiều bệnh khớp sát nhau). Trả về null nếu: chưa cấu hình
   * embedding, lỗi truy vấn, hoặc score top-1 < ngưỡng sàn.
   */
  private async findBestDisease(userText: string): Promise<{
    disease: Disease;
    score: number;
    runnerUpScore?: number;
    // Các bệnh khớp nhất (đã lọc inactive, sắp theo score giảm dần) — dùng để
    // hiện thẻ cho người dùng chọn khi không chốt được bệnh nào.
    candidates: Disease[];
  } | null> {
    if (!this.embeddingService.enabled) return null;

    let queryVector: number[];
    try {
      queryVector = await this.embeddingService.embedQuery(userText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Embedding câu hỏi thất bại: ${msg}`);
      return null;
    }
    if (queryVector.length !== EMBEDDING_DIM) return null;

    try {
      const results = (await this.diseasesRepository
        .aggregate([
          {
            $vectorSearch: {
              index: DISEASE_VECTOR_INDEX,
              path: 'embedding',
              queryVector,
              numCandidates: 100,
              // Lấy dư (5) để sau khi loại bệnh inactive vẫn còn top-1 và top-2
              // hợp lệ mà tính gap.
              limit: 5,
            },
          },
          {
            $project: {
              name: 1,
              slug: 1,
              symptoms: 1,
              // 3 đặc trưng rút gọn để hiện thẻ cho người dùng đối chiếu khi
              // mô tả chưa đủ chốt bệnh.
              keyFeatures: 1,
              description: 1,
              recommendedProductIds: 1,
              images: 1,
              isActive: 1,
              score: { $meta: 'vectorSearchScore' },
            },
          },
        ])
        .toArray()) as Array<Disease & { score: number }>;

      // Loại bệnh inactive TRƯỚC khi lấy top-1/top-2 để gap không bị lệch bởi bệnh
      // đã ẩn (results đã sắp theo score giảm dần).
      const active = results.filter((d) => d.isActive !== false);
      const top = active[0];
      if (!top) return null;

      // Dưới ngưỡng thì KHÔNG chốt bệnh, nhưng vẫn trả candidates để hiện thẻ cho
      // người dùng tự đối chiếu — đây là các bệnh gần mô tả của họ nhất.
      return {
        disease: top,
        score: top.score,
        runnerUpScore: active[1]?.score,
        candidates: active,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Lỗi thường gặp: chưa tạo Vector Search Index trên Atlas → báo log rõ.
      this.logger.error(
        `Vector search thất bại (đã tạo index "${DISEASE_VECTOR_INDEX}" trên Atlas chưa?): ${msg}`,
      );
      return null;
    }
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
      const response = await this.ai!.models.generateContent({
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

      const reply = (response.text ?? '').trim();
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
    // Cũng đòi người dùng THẬT SỰ gõ tên bệnh (không chỉ tin mentionedDisease của
    // Gemini): câu tả triệu chứng rồi hỏi "dùng thuốc gì" bị Gemini suy ra tên bệnh
    // sẽ chặn oan y như nhánh triệu chứng — xem userThucSuGoiTenBenh.
    if (
      mentionedDisease &&
      !mentionsKnownPest(mentionedDisease) &&
      userThucSuGoiTenBenh(userText, mentionedDisease)
    ) {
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
            'nên mình chưa dám gợi ý thuốc — kê sai thuốc thì vừa tốn tiền vừa không ' +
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
          'mình tên loại thuốc/phân bón, hoặc bệnh và giai đoạn lúa cần xử lý — mình ' +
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
   * Trả null khi không bệnh nào khớp → nơi gọi hiểu là bệnh NGOÀI phạm vi tư vấn.
   * Riêng khi lỗi DB thì ném ra để nơi gọi phân biệt được "không có bệnh" với
   * "chưa tra được" — chặn oan vì lỗi hạ tầng còn tệ hơn là để lọt.
   */
  private async findDiseaseByName(name: string): Promise<Disease | null> {
    const target = normalizeDiseaseText(name);
    if (!target) return null;

    const all = await this.loadActiveDiseases();
    return (
      all.find((d) =>
        diseaseAliases(d).some(
          (alias) => alias.includes(target) || target.includes(alias),
        ),
      ) ?? null
    );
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
   * Atlas Vector Search trên products: embed câu hỏi rồi tìm các SP gần nghĩa nhất
   * (đang active, trên ngưỡng). Trả [] nếu chưa cấu hình embedding hoặc lỗi.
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

    try {
      const results = (await this.productsRepository
        .aggregate([
          {
            $vectorSearch: {
              index: PRODUCT_VECTOR_INDEX,
              path: 'embedding',
              queryVector,
              numCandidates: 100,
              limit,
            },
          },
          {
            $project: {
              name: 1,
              price: 1,
              salePrice: 1,
              images: 1,
              averageRating: 1,
              reviewCount: 1,
              isActive: 1,
              // Lấy để trả lời được câu hỏi "SP này dùng như nào / thành phần gì"
              // — không hiện lên thẻ SP, chỉ làm context cho Gemini.
              usageInstructions: 1,
              ingredients: 1,
              description: 1,
              score: { $meta: 'vectorSearchScore' },
            },
          },
        ])
        .toArray()) as Array<Product & { score: number }>;

      // Lọc 1: chỉ SP đang active và trên ngưỡng sàn (loại câu lạc đề).
      const candidates = results.filter(
        (p) => p.isActive !== false && p.score >= PRODUCT_MIN_SCORE,
      );
      if (candidates.length === 0) return [];

      // Lọc 2: loại SP nhiễu rớt xa SP khớp nhất (results đã sắp theo score giảm dần).
      const topScore = candidates[0].score;
      return candidates.filter((p) => p.score >= topScore - PRODUCT_SCORE_GAP);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Vector search SP thất bại (đã tạo index "${PRODUCT_VECTOR_INDEX}" trên Atlas chưa?): ${msg}`,
      );
      return [];
    }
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
      const response = await this.ai!.models.generateContent({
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

      const reply = (response.text ?? '').trim();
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
      const response = await this.ai!.models.generateContent({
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

      const reply = (response.text ?? '').trim();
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

  /** Gọi Gemini phân loại tin nhắn mới nhất vào 1 trong 5 nhóm intent (JSON ép kiểu). */
  private async classifyIntent(messages: ChatMessageDto[]): Promise<{
    intent: Intent;
    confidence: number;
    reason: string;
    source: 'gemini' | 'fallback';
    // Tên bệnh người dùng gọi thẳng trong câu ('' nếu không nhắc tên nào). Nhánh
    // san_pham dùng để kiểm tra bệnh có trong DB trước khi dám gợi ý thuốc.
    mentionedDisease: string;
    // Các chiều triệu chứng trích từ câu (rỗng nếu câu không mô tả triệu chứng).
    // Gộp vào ĐÂY thay vì gọi riêng để giữ 1 lần generate mỗi lượt — thêm 5 field
    // vào responseSchema không tốn thêm request nào.
    slots: SymptomSlots;
  }> {
    const fallback = {
      intent: 'khac' as Intent,
      confidence: 0,
      reason: 'không phân loại được',
      source: 'fallback' as const,
      mentionedDisease: '',
      slots: {} as SymptomSlots,
    };

    // Map messages của frontend → contents của Gemini ("assistant" → "model").
    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

    try {
      const response = await this.ai!.models.generateContent({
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
              slots: {
                type: Type.OBJECT,
                properties: Object.fromEntries(
                  DIM_NAMES.map((d) => [d, { type: Type.STRING }]),
                ),
                required: [...DIM_NAMES],
              },
            },
            required: [
              'intent',
              'confidence',
              'reason',
              'mentionedDisease',
              'slots',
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
        slots?: Record<string, unknown>;
      };

      // Phòng trường hợp Gemini trả intent ngoài danh sách.
      if (!parsed.intent || !INTENTS.includes(parsed.intent as Intent)) {
        return fallback;
      }

      return {
        intent: parsed.intent as Intent,
        confidence:
          typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        reason: parsed.reason ?? '',
        source: 'gemini',
        mentionedDisease: (parsed.mentionedDisease ?? '').trim(),
        slots: docSlot(parsed.slots),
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
