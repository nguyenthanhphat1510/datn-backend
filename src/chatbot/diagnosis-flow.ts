import {
  DiseaseDim,
  DISEASE_DIMS,
  DIM_LABEL,
} from '../diseases/entities/disease-dim-chunk.entity';
import {
  DiseaseScore,
  SlotConflict,
  SymptomSlots,
} from '../diseases/dim-scoring.service';

/* ─────────────────────────────────────────
   Ngưỡng quyết định — CHỌN BẰNG THRESHOLD SWEEPING, không đặt cảm tính

   Nguồn: scripts/sweep-threshold.ts (2026-08-07). Quy trình chuẩn:
   quét mọi cặp (t, m) trên tập VALIDATION → chọn cặp cho macro-F1 cao nhất →
   KHÓA ngưỡng → đo một lần trên tập TEST độc lập.

   Dữ liệu: data/threshold/benh/validation.csv (62 dòng) và benh/test.csv (61 dòng), 6 lớp
   (5 bệnh + `unknown`), tỷ lệ lớp cân nhau giữa hai tập, mọi dòng đủ 4 chiều.
   Quét 3477 cặp: t ∈ [0.70, 0.98] bước 0.005; m ∈ [0, 0.15] bước 0.0025.

   Kết quả:
                       macro-F1   P        R        accuracy
     validation        0.7339     0.7591   0.7389   0.7419
     test (đã khóa)    0.7377     0.7624   0.7456   0.7541
     ngưỡng CŨ         0.3960     0.5333   0.4455   0.4194   (0.86 / 0.025, val)

   Test ≈ validation (chênh 0.004) → ngưỡng tổng quát hóa được, không overfit.

   ⚠️ THANG ĐIỂM LÀ THANG ATLAS. DimScoringService chấm bằng $vectorSearch
   (similarity `cosine`), toán tử này trả về (1+cos)/2 ∈ [0,1] chứ không phải
   cosine thô. Mọi script `_measure-*` cũ in cosine thô — đừng so trực tiếp với
   hai ngưỡng dưới đây; quy (1+x)/2 trước, hoặc đo lại bằng sweep-threshold.ts.
───────────────────────────────────────── */

/**
 * Điểm SÀN để dám chốt bệnh.
 *
 * Đo trên 62 dòng validation (thang Atlas): mọi điểm top-1 nằm gọn trong
 * [0.831, 0.896] — dải chỉ rộng 0.065, và vùng `unknown` (0.855–0.872) CHỒNG LẤN
 * hoàn toàn lên vùng bệnh đúng. Không tồn tại ngưỡng nào tách được hai vùng này;
 * 0.85 là chỗ quét cho macro-F1 cao nhất, không phải chỗ hai vùng chia đôi.
 *
 * ⚠️ Hệ quả đã đo, không phải suy đoán: lớp `unknown` chỉ đạt F1 0.33 trong khi
 * 5 lớp bệnh đạt 0.71–0.91; 7/10 ca `unknown` của tập test bị chốt bừa (4 ca rò
 * sang Bạc lá — lớp này Recall 1.000 nhưng Precision 0.714 nên nó HÚT mọi thứ).
 * Đây là thiếu TÍN HIỆU open-set chứ không phải thiếu tinh chỉnh ngưỡng: nhánh
 * ảnh chặn được bệnh lạ nhờ energy score + feature distance (ml-service/app/ood.py),
 * nhánh text chưa có gì tương đương. Hạ/nâng t chỉ đánh đổi rò lấy sót.
 */
const MIN_SCORE_TO_CONCLUDE = 0.85;

/**
 * Cách biệt tối thiểu giữa bệnh nhất và nhì.
 *
 * Quét chọn 0.0025 — gần như TẮT hẳn điều kiện gap, và đó là kết luận từ dữ liệu
 * chứ không phải mặc định: gap đo được ở hầu hết các ca chỉ 0.0004–0.026, kể cả
 * ca tả đủ 4 chiều và đúng bệnh. Đặt m cao hơn thì chặn oan ca đúng nhiều hơn số
 * ca rò chặn được, nên macro-F1 tụt.
 *
 * Vì sao gap co lại so với số đo cũ (0.045–0.072 hồi 2026-08-03): tập đo hiện tại
 * viết theo văn phong TÀI LIỆU (câu dài, nhiều mệnh đề, có cả diễn tiến và hậu
 * quả) giống hệt văn phong chunk trong DB, nên mọi cặp query–chunk đều đạt ~0.85
 * và thứ hạng sát nhau. Muốn gap trở lại có ích thì phải viết dữ liệu theo LỜI
 * NÔNG DÂN (ngắn, một ý mỗi chiều) — đó là thứ khâu trích slot LLM thật sự sinh ra.
 *
 * Lưu ý khi đổi thang: sàn và gap KHÔNG quy đổi giống nhau — sàn cộng 1 rồi chia
 * đôi, gap thì chỉ chia đôi ((1+a)/2 − (1+b)/2 = (a−b)/2).
 */
const MIN_GAP_TO_CONCLUDE = 0.0025;

/**
 * Ngưỡng DƯỚI chia vùng "chưa chốt được" làm hai (tài liệu Bước 4, mô hình 4
 * trạng thái). Dưới mức này = LOW_CONFIDENCE: chưa hiểu người dùng đang tả gì,
 * xin tả thêm hoặc gửi ảnh. Từ mức này đến `MIN_SCORE_TO_CONCLUDE` = UNCERTAIN:
 * đã nhận ra vùng bệnh nhưng chưa đủ chắc, hỏi triệu chứng phân biệt.
 *
 * Đặt = t_high − 0,015, tức sát ngay dưới điểm sàn.
 *
 * ⚠️ ĐÃ ĐO, KHÔNG TÁCH ĐƯỢC GÌ TRÊN DỮ LIỆU HIỆN TẠI.
 * scripts/sweep-four-states.ts quét 100 833 bộ (t_low, t_high, m) trên tập
 * validation: macro-F1 tốt nhất của mô hình 4 trạng thái đúng BẰNG mô hình 2
 * ngưỡng (0,7339), chênh +0,0000. Bộ tối ưu tự chọn t_low = 0,700 — thấp hơn cả
 * điểm thấp nhất trong dữ liệu (0,831) — nên vùng LOW_CONFIDENCE RỖNG.
 *
 * Nguyên nhân: toàn bộ điểm dồn trong dải [0,831; 0,896] rộng 0,065, độ lệch
 * chuẩn 0,0143. Chia dải đó làm 3 vùng thì mỗi vùng ~0,02 — xấp xỉ đúng độ lệch
 * chuẩn, tức là cắt trên nhiễu chứ không phải trên tín hiệu. Điểm dồn cục vì mọi
 * bệnh lúa đều tả bằng cùng một bộ từ vựng hẹp (lá/bẹ × đốm/vệt × vàng/nâu/xám),
 * nên cả bệnh ngoài danh mục cũng đạt điểm gần bằng bệnh trong danh mục
 * (trung bình 0,860 so với 0,871 — chênh 0,011).
 *
 * VẪN GIỮ vì hai lý do: (1) đúng mô hình tài liệu mô tả, để đối chiếu khi báo
 * cáo; (2) khi mô tả bệnh trong DB được viết dày dặn hơn và dữ liệu đo viết theo
 * lời nông dân thật, dải điểm sẽ giãn ra và ngưỡng này bắt đầu có tác dụng —
 * lúc đó chỉ cần đo lại, không phải viết thêm code.
 */
const MIN_SCORE_UNCERTAIN = 0.835;

/**
 * Các chiều bot SẼ LẦN LƯỢT HỎI khi chưa chốt được bệnh.
 *
 * ⚠️ ĐỔI NGHĨA 08/08/2026 — đây KHÔNG còn là điều kiện bắt buộc để chốt.
 *
 * Trước đây `decideNext` đòi hỏi cho đủ cả 4 chiều rồi mới được chốt, kể cả khi
 * điểm và cách biệt đã vượt ngưỡng. Đó là luật TỰ THÊM, không có trong tài liệu
 * Threshold.pdf (Bước 4) — tài liệu quyết định thuần bằng hai ngưỡng `t` và `m`.
 * Nay đã bỏ: đủ điểm và đủ cách biệt là chốt, bất kể mới tả mấy chiều.
 *
 * Danh sách này giờ chỉ còn dùng để chọn HỎI CHIỀU NÀO TIẾP khi chưa chốt được,
 * và để `MAX_ASK_TURNS` biết trần là bao nhiêu.
 *
 * Lưu ý phép đo vẫn khớp: scripts/sweep-threshold.ts luôn dự đoán bằng đúng luật
 * `top1Score >= t && margin >= m` (không có điều kiện đủ chiều), nên cặp
 * (0.85 / 0.0025) vốn ĐÃ được chọn cho luật thuần-điểm. Bỏ điều kiện đủ chiều là
 * làm code khớp lại với chính phép đo, không phải phá vỡ nó.
 *
 * ĐÃ BỎ chiều thứ 5 `giaiDoan` (giai đoạn lúa lúc phát bệnh). Lập luận cũ giữ nó
 * là: nông dân LUÔN biết chắc ruộng nhà mình đang đẻ nhánh hay sắp gặt, và nó tách
 * được cặp khó Đạo ôn lá / Đốm nâu theo hướng khác hẳn các chiều còn lại (lúa NON
 * thừa đạm ↔ lúa GIÀ đất nghèo). Thực tế tra cứu bác bỏ: giai đoạn lúa là thông
 * tin về CÂY chứ không phải về VẾT BỆNH, nhiều bệnh cùng phát ở một giai đoạn nên
 * chiều này kéo điểm sang bệnh sai. Bốn chiều còn lại đều tả hình thái vết bệnh.
 *
 * ⚠️ Hệ quả phải theo dõi: cặp Đạo ôn lá / Đốm nâu nay chỉ còn tách được bằng
 * hình thái. Nếu đo thấy cặp này lẫn nhiều, cách sửa là viết lại chunk
 * `hinhDang`/`phanBo` cho tách bạch hơn — KHÔNG phải thêm `giaiDoan` trở lại.
 *
 * Cả 5 bệnh đều có đủ chunk ở cả 4 chiều (20 chunk) nên không chiều nào bị bỏ
 * trống — trước đây Lem lép hạt thiếu `phanBo` và bị mất điểm oan ở chiều đó,
 * đã bù bằng scripts/add-dim-phanbo-lem-lep-hat.ts.
 */
const ASKABLE_DIMS: DiseaseDim[] = ['viTri', 'hinhDang', 'mauSac', 'phanBo'];

/**
 * Trần số lượt hỏi.
 *
 * Vòng lặp tự dừng khi đã hỏi hết các chiều hỏi được, nên trần này chủ yếu chặn ca
 * state bị hỏng (marker ẩn bị người dùng/FE cắt mất) khiến `askedDims` không tích
 * lũy được và bot hỏi vòng vo. Giữ để không bao giờ có hội thoại vô hạn.
 */
const MAX_ASK_TURNS = ASKABLE_DIMS.length;

/** Số bệnh ứng viên tối đa xét khi chọn câu hỏi phân biệt. */
const TOP_CANDIDATES = 3;

/**
 * Số bệnh được giữ lựa chọn khi lọc nút bấm.
 *
 * Bằng `TOP_CANDIDATES` (3): hỏi để phân biệt các bệnh ĐANG cạnh tranh, nên chỉ
 * cần lựa chọn của đúng những bệnh đó. Nút của bệnh đã bị bỏ xa chỉ làm người dùng
 * đọc thêm trên điện thoại.
 *
 * ⚠️ Đánh đổi: cắt nút là cắt luôn đường chọn — bệnh đúng mà rớt khỏi top-3 thì
 * người dùng không còn cách chỉ ra nó. Đường thoát duy nhất còn lại là nút "Không
 * rõ" (luôn được giữ), bấm vào thì vòng lặp chuyển sang chiều khác thay vì ép chọn bừa.
 */
const TOP_CANDIDATES_FOR_OPTIONS = TOP_CANDIDATES;

/* ─────────────────────────────────────────
   Trạng thái phiên — mang trong hội thoại, KHÔNG lưu DB
───────────────────────────────────────── */

/**
 * Trạng thái chẩn đoán. Tương ứng `DiagnosisState` của tài liệu (mục 22) nhưng
 * KHÔNG có bảng diagnosis_sessions: state được suy lại từ `messages` mà FE gửi
 * kèm mỗi lượt (kiến trúc stateless hiện có của chatbot này).
 */
export interface DiagnosisState {
  /** Slot đã thu được, gộp qua các lượt. */
  slots: SymptomSlots;
  /** Các chiều bot ĐÃ hỏi — để không hỏi lại câu y hệt. */
  askedDims: DiseaseDim[];
  /** Số lượt bot đã hỏi thêm. */
  turnCount: number;
}

/**
 * Một lựa chọn trả lời cho câu hỏi — FE render thành nút bấm.
 *
 * Tương ứng `options` của bảng diagnostic_questions trong tài liệu (mục 7.4, 31):
 * nhãn hiển thị và giá trị gửi lên tách riêng.
 *
 * Vì sao cần nút thay vì để gõ tự do (đã đo): người dùng gõ cụm mờ nghĩa như
 * "trên lá" thì chiều đó khớp gần bằng nhau ở mọi bệnh, kéo tụt điểm bệnh đúng.
 * Bấm nút thì giá trị luôn là cụm đặc trưng lấy từ chunk nên chấm điểm ổn định.
 */
export interface DimOption {
  /** Chữ hiện trên nút, vd "Hình thoi, hai đầu nhọn". */
  label: string;
  /** Cụm gửi lên để chấm điểm, vd "vết hình thoi hai đầu nhọn thuôn". */
  value: string;
  /**
   * Bệnh mà lựa chọn này đặc trưng cho — để chỉ hiện nút của các bệnh đang dẫn
   * đầu (xem `optionsForCandidates`). Bỏ trống ở các nút KHÔNG thuộc bệnh nào
   * ("Không rõ", "Không giống mấy cái trên") để chúng luôn được giữ.
   */
  slug?: string;
}

/**
 * Tiền tố đánh dấu "đây là giá trị của một NÚT BẤM, đừng đưa qua Gemini".
 *
 * Vì sao MỌI nút đều cần: nút đã mang sẵn cụm chuẩn viết bám chunk và biết chắc
 * thuộc chiều nào, trong khi Gemini trích lại thì có thể diễn đạt khác đi hoặc
 * gán nhầm chiều. Hai lỗi thật đã gặp vì bỏ sót chỗ này (hồi prompt còn cho tách
 * một câu thành nhiều cụm ngắn):
 *  - Nút "Rải rác riêng lẻ, rất nhiều vết" → tách thành ["tách rời độc lập",
 *    "mật số rất nhiều"] → soát mâu thuẫn báo oan → hỏi lại vô hạn.
 *  - Nút "Sắp thu hoạch — lúa già, ruộng đất xấu" → tách thành ["sắp chín",
 *    "đất xấu"] rồi nhét sang lượt khác → lại báo mâu thuẫn giai đoạn.
 *
 * Có tiền tố này thì chatbot.service lấy NGUYÊN VĂN phần sau nó, gán đúng chiều
 * ghi trong tiền tố, bỏ qua Gemini hoàn toàn.
 *
 * Dạng: `__chon__<chiều>__<cụm nguyên văn>` (nút gỡ mâu thuẫn) hoặc
 *       `__them__<chiều>__<cụm nguyên văn>` (nút trả lời thường).
 *
 * Cả hai đều ghi đè chiều đó; khác nhau ở chỗ nút gỡ mâu thuẫn là CÂU TRẢ LỜI
 * cho câu hỏi mâu thuẫn nên lượt đó không được soát mâu thuẫn lần nữa.
 */
export const OPTION_RESOLVE_PREFIX = '__chon__';

/** Nút trả lời câu hỏi thường (không phải câu hỏi gỡ mâu thuẫn). */
export const OPTION_ANSWER_PREFIX = '__them__';

/**
 * Tiền tố cho câu gửi lên khi người dùng CHỌN MỘT THẺ BỆNH.
 *
 * Phần sau tiền tố là SLUG của bệnh, không phải mô tả triệu chứng.
 *
 * Vì sao mang slug chứ không mang mô tả (đây là chỗ đã đổi): bấm thẻ nghĩa là
 * người dùng đã ĐỐI CHIẾU ruộng nhà mình với đặc trưng in trên thẻ và khẳng định
 * "đúng bệnh này". Đó là câu trả lời cuối cùng, không phải một mô tả mới cần
 * chẩn lại. Bản cũ gửi lên `viTri, hinhDang, mauSac` của thẻ rồi cho chạy lại cả
 * vòng trích slot → chấm điểm → `decideNext`, dẫn tới hai kiểu hỏng thật:
 *  - Mô tả của thẻ chỉ có 3 chiều nên `phanBo` vẫn trống → còn chiều bắt buộc
 *    chưa hỏi → bot HỎI TIẾP dù người dùng đã chọn xong bệnh.
 *  - Chấm lại điểm có thể ra bệnh KHÁC cái vừa bấm (mô tả 3 chiều của hai bệnh
 *    gần nhau vốn là lý do phải bung thẻ), hoặc gap không đủ → bung thẻ lần nữa.
 *
 * Có slug thì service nạp thẳng bệnh đó ra trả lời, bỏ qua toàn bộ khâu tính toán.
 */
export const CHOICE_PREFIX = '__benh__';

/** Slug bệnh người dùng vừa bấm thẻ; null nếu câu này không phải bấm thẻ. */
export function parseChoiceQuery(text: string): string | null {
  if (!text.startsWith(CHOICE_PREFIX)) return null;
  const value = text.slice(CHOICE_PREFIX.length).trim();
  return value || null;
}

/**
 * Ghép giá trị nút.
 *
 * Cả hai loại nút đều GHI ĐÈ chiều đó (`mergeSlots` giữ mỗi chiều một giá trị).
 * Hai tiền tố khác nhau chỉ để nhận ra ĐANG GỠ MÂU THUẪN hay không — xem
 * `goMauThuan`.
 *
 * @param goMauThuan true = nút của câu hỏi "hai ý nào đúng hơn"
 */
export function encodeOptionValue(
  dim: DiseaseDim,
  value: string,
  goMauThuan: boolean,
): string {
  const prefix = goMauThuan ? OPTION_RESOLVE_PREFIX : OPTION_ANSWER_PREFIX;
  return `${prefix}${dim}__${value}`;
}

/** Nút gỡ mâu thuẫn — câu trả lời cho câu hỏi "ý nào đúng hơn". */
export function encodeResolveValue(dim: DiseaseDim, value: string): string {
  return encodeOptionValue(dim, value, true);
}

/**
 * Đọc lại {chiều, cụm, goMauThuan} từ giá trị nút. Null nếu không phải nút nào.
 *
 * Tách ở dấu `__` ĐẦU TIÊN sau tên chiều nên cụm chứa `__` vẫn nguyên vẹn.
 */
export function parseResolveValue(
  text: string,
): { dim: DiseaseDim; value: string; goMauThuan: boolean } | null {
  const goMauThuan = text.startsWith(OPTION_RESOLVE_PREFIX);
  const laNut = goMauThuan || text.startsWith(OPTION_ANSWER_PREFIX);
  if (!laNut) return null;

  const rest = text.slice(
    (goMauThuan ? OPTION_RESOLVE_PREFIX : OPTION_ANSWER_PREFIX).length,
  );
  const at = rest.indexOf('__');
  if (at === -1) return null;

  const dim = rest.slice(0, at) as DiseaseDim;
  const value = rest.slice(at + 2).trim();
  if (!DISEASE_DIMS.includes(dim) || !value) return null;

  return { dim, value, goMauThuan };
}

/** Bốn trạng thái ra: ba của tài liệu mục 23, cộng `conflict` của mục 33. */
export type DiagnosisOutcome =
  /** Đủ căn cứ → chốt bệnh. */
  | { kind: 'completed'; disease: DiseaseScore; score: number; gap: number }
  /** Chưa đủ → hỏi thêm một chiều. */
  | {
      kind: 'need_more';
      dim: DiseaseDim;
      question: string;
      options: DimOption[];
      candidates: DiseaseScore[];
    }
  /**
   * Người dùng đã tả hai thứ loại trừ nhau ở cùng một chiều → hỏi lại cái nào
   * đúng trước khi chấm điểm tiếp (tài liệu mục 33).
   */
  | {
      kind: 'conflict';
      dim: DiseaseDim;
      question: string;
      options: DimOption[];
      conflict: SlotConflict;
    }
  /** Hết lượt / hết chiều / không bệnh nào đủ giống → bung thẻ cho người dùng chọn. */
  | { kind: 'insufficient'; reason: InsufficientReason; candidates: DiseaseScore[] };

/**
 * Lý do không chốt được. Bốn giá trị đầu ánh xạ đúng bảng 4 TRẠNG THÁI của tài
 * liệu (Bước 4) — xem `classifyState`:
 *
 *   s₁ < t_low                    → 'low_confidence'  (LOW CONFIDENCE)
 *   t_low ≤ s₁ < t_high           → 'uncertain'       (UNCERTAIN)
 *   s₁ ≥ t_high, gap ≥ m          → CHỐT, không phải insufficient (ACCEPT)
 *   s₁ ≥ t_high, gap < m          → 'ambiguous'       (AMBIGUOUS)
 *
 * Ba giá trị còn lại là tình huống vận hành tài liệu không nêu (hết lượt, chưa
 * tả gì, lỗi embedding).
 */
export type InsufficientReason =
  | 'no_candidates' // không chấm được điểm (chưa tả gì / lỗi embedding)
  | 'low_confidence' // s₁ < t_low: chưa hiểu đang tả gì → xin tả thêm / gửi ảnh
  | 'uncertain' // t_low ≤ s₁ < t_high: nhận ra vùng bệnh nhưng chưa đủ chắc
  | 'ambiguous' // điểm đủ nhưng gap < m: phân vân giữa top-1 và top-2
  | 'max_turns' // hết lượt hỏi
  | 'no_more_dims'; // hết chiều để hỏi

/** Bốn trạng thái của tài liệu (Bước 4) — tên giữ nguyên để đối chiếu khi báo cáo. */
export type DiagnosisStateLabel =
  | 'LOW_CONFIDENCE'
  | 'UNCERTAIN'
  | 'ACCEPT'
  | 'AMBIGUOUS';

/**
 * Phân loại một kết quả chấm điểm vào 4 trạng thái của tài liệu.
 *
 * Tách riêng khỏi `decideNext` để script đo (sweep-four-states.ts) dùng lại được
 * ĐÚNG luật đang chạy, không phải chép lại điều kiện.
 */
export function classifyState(
  top1Score: number,
  gap: number,
): DiagnosisStateLabel {
  if (top1Score < MIN_SCORE_UNCERTAIN) return 'LOW_CONFIDENCE';
  if (top1Score < MIN_SCORE_TO_CONCLUDE) return 'UNCERTAIN';
  return gap >= MIN_GAP_TO_CONCLUDE ? 'ACCEPT' : 'AMBIGUOUS';
}

/**
 * Gộp slot mới vào slot cũ — MỖI CHIỀU GIỮ ĐÚNG MỘT GIÁ TRỊ.
 *
 * Hai quy tắc lấy từ tài liệu (mục 14):
 * - Giá trị RỖNG KHÔNG ghi đè giá trị đã có — lượt sau LLM chỉ trích chiều mới,
 *   các chiều cũ nó trả rỗng; nếu để rỗng ghi đè thì mất hết thông tin lượt trước.
 * - Chiều đã có giá trị mà lượt này nói lại thì GHI ĐÈ, không nối thêm. Tài liệu
 *   khai báo các slot tả vết bệnh là enum một giá trị (mục 8) và merge bằng
 *   `result[key] = value` (mục 14) — chỉ slot đa trị thật (thời tiết, côn trùng)
 *   mới nối mảng, mà 4 chiều ở đây không có chiều nào như vậy.
 *
 * Vì sao ghi đè chứ không nối (đây là chỗ đã đổi):
 * - Nối làm một chiều có nhiều cụm rời, mà chấm điểm thì ghép lại thành khối —
 *   "mép lá, cổ bông" là câu lai không giống chunk bệnh nào.
 * - Lời sau của người dùng luôn đầy đủ hơn lời trước ở chiều đó: hoặc họ tả rõ
 *   thêm (giữ lời sau là đủ), hoặc họ sửa lại (giữ lời sau mới đúng ý).
 * - Trường hợp lời sau MÂU THUẪN với lời trước không đi qua đây: `findConflict`
 *   chặn trước, bot hỏi lại, người dùng bấm nút chọn rồi mới ghi đè.
 *
 * Prompt trích slot đã trả về mỗi chiều một chuỗi, nên `fresh[dim]` bình thường
 * chỉ có một phần tử; nhiều phần tử thì nối bằng ", " để không mất ý nào.
 */
export function mergeSlots(
  old: SymptomSlots,
  fresh: SymptomSlots,
): SymptomSlots {
  const merged: SymptomSlots = {};

  for (const dim of DISEASE_DIMS) {
    const moi = gopThanhMotChuoi(fresh[dim]);
    const cu = gopThanhMotChuoi(old[dim]);

    // Lượt này có nói về chiều đó thì lấy lời mới, không thì giữ lời cũ.
    const giuLai = moi || cu;
    if (giuLai) merged[dim] = [giuLai];
  }

  return merged;
}

/**
 * Gộp các cụm của một chiều thành MỘT chuỗi.
 *
 * Nối bằng ", " chứ không phải khoảng trắng: hai cụm là hai ý rời, dính liền
 * không dấu sẽ thành câu sai ngữ pháp và embedding đọc ra nghĩa khác.
 *
 * Trả chuỗi rỗng khi chiều đó không có gì — chỗ gọi coi đó là "lượt này không
 * đụng tới chiều này".
 */
function gopThanhMotChuoi(values: string[] | undefined): string {
  return (values ?? [])
    .map((v) => v.trim())
    .filter(Boolean)
    .join(', ');
}

/** Các chiều người dùng đã tả (có ít nhất một giá trị). */
export function filledDims(slots: SymptomSlots): DiseaseDim[] {
  return DISEASE_DIMS.filter((d) => slots[d]?.length);
}

/**
 * Quyết định: chốt bệnh / hỏi thêm / bung thẻ chọn.
 *
 * Cài đúng bảng 4 TRẠNG THÁI của Threshold.pdf (Bước 4). Điều kiện chốt thỏa HAI
 * điều kiện tài liệu nêu: điểm trên sàn (`s₁ ≥ t`) và cách biệt rõ (`gap ≥ m`).
 *
 * Vòng đời một phiên: chưa đủ điểm/cách biệt thì hỏi lần lượt các chiều trong
 * `ASKABLE_DIMS`; hễ đạt cả hai ngưỡng là chốt NGAY, không hỏi nốt cho đủ chiều.
 * Hỏi hết chiều mà vẫn chưa đạt → bung thẻ bệnh cho người dùng chọn.
 *
 * Vì sao cần cả điểm VÀ gap (đã đo, không thừa):
 * - "có đốm": điểm 0.734 không thấp, nhưng gap 0.007 → Đốm nâu và Lem lép hạt
 *   ngang nhau. Chỉ xét điểm thì chốt bừa. → gap chặn.
 * - "vàng lùn" (ngoài DB, tả đủ 3 chiều): điểm 0.659 thấp hẳn mọi ca đúng. Nếu
 *   chỉ xét gap thì có ca ngoài DB lọt qua. → điểm chặn.
 *
 * @param nextDims các chiều còn hỏi được, đã xếp theo khả năng phân biệt giảm dần
 *                 (từ DimScoringService.rankDiscriminativeDims) — dùng để chọn hỏi
 *                 chiều nào TRƯỚC trong số các chiều chưa hỏi.
 * @param conflict mâu thuẫn trong slot nếu có (từ DimScoringService.findConflict)
 */
export function decideNext(
  state: DiagnosisState,
  scores: DiseaseScore[],
  nextDims: DiseaseDim[],
  conflict?: SlotConflict | null,
): DiagnosisOutcome {
  const candidates = scores.slice(0, TOP_CANDIDATES);

  // Mâu thuẫn được xử TRƯỚC MỌI THỨ, kể cả trước khi xét điểm: điểm chấm từ slot
  // mâu thuẫn không có ý nghĩa (mỗi bệnh tự nhặt cụm có lợi cho nó), nên chốt hay
  // bung thẻ dựa trên điểm đó đều sai.
  //
  // Chỗ gọi (ChatbotService.handleTrieuChungBySlots) tận dụng điều này: có mâu
  // thuẫn thì gọi decideNext với scores rỗng, KHÔNG chấm điểm — tiết kiệm hẳn một
  // lượt gọi embedding cho lượt sẽ bị vứt điểm.
  //
  // Vẫn tôn trọng trần lượt hỏi để không có hội thoại vô hạn: người dùng cứ tả
  // thêm cụm lệch nhau thì cuối cùng phải dừng lại chứ không hỏi mãi.
  if (conflict && state.turnCount < MAX_ASK_TURNS) {
    return {
      kind: 'conflict',
      dim: conflict.dim,
      question: buildConflictQuestion(conflict),
      // Chỉ đưa đúng hai cụm người dùng đã nói, KHÔNG bung cả bảng lựa chọn của
      // chiều đó: câu hỏi ở đây là "cái nào trong hai cái bạn vừa nói", thêm lựa
      // chọn thứ ba là đổi câu hỏi thành chuyện khác.
      //
      // `value` mang tiền tố để lượt sau lấy NGUYÊN VĂN, không cho Gemini xé nhỏ
      // lại thành nhiều cụm (xem OPTION_RESOLVE_PREFIX).
      options: [
        {
          label: capitalize(conflict.newer),
          value: encodeResolveValue(conflict.dim, conflict.newer),
        },
        {
          label: capitalize(conflict.older),
          value: encodeResolveValue(conflict.dim, conflict.older),
        },
      ],
      conflict,
    };
  }

  if (scores.length === 0) {
    return { kind: 'insufficient', reason: 'no_candidates', candidates: [] };
  }

  const top = scores[0];
  const gap = scores.length > 1 ? top.score - scores[1].score : 1;
  const filled = filledDims(state.slots);

  const duDiem = top.score >= MIN_SCORE_TO_CONCLUDE;
  const duCachBiet = gap >= MIN_GAP_TO_CONCLUDE;

  // CHỐT — trạng thái ACCEPT của tài liệu (Bước 4): điểm trên sàn VÀ cách biệt rõ.
  //
  // Đúng hai điều kiện tài liệu nêu, không thêm gì. Trước đây ở đây còn đòi phải
  // hỏi cho đủ 4 chiều mới được chốt; điều kiện đó đã BỎ (08/08/2026) vì nó không
  // có trong tài liệu và làm bot hỏi thêm cả khi đã đủ căn cứ.
  //
  // Điều này có nghĩa: người dùng tả một câu mà đạt điểm và cách biệt là chốt
  // ngay, không hỏi câu nào. Đó là hành vi tài liệu mô tả.
  if (duDiem && duCachBiet) {
    return { kind: 'completed', disease: top, score: top.score, gap };
  }

  if (state.turnCount >= MAX_ASK_TURNS) {
    return { kind: 'insufficient', reason: 'max_turns', candidates };
  }

  // Chưa chốt được mà còn chiều chưa hỏi → HỎI THÊM.
  //
  // Đây là cột "Hành động" của tài liệu cho hai trạng thái LOW_CONFIDENCE
  // ("yêu cầu mô tả thêm") và UNCERTAIN/AMBIGUOUS ("hỏi triệu chứng phân biệt"):
  // cả ba đều dẫn tới hỏi thêm chứ không phải bỏ cuộc, chừng nào còn chiều để hỏi.
  //
  // Chiều còn hỏi được = chưa có đáp án VÀ chưa hỏi. Đã hỏi mà người dùng không
  // trả lời được (bấm "Không rõ", hoặc tả sang chiều khác) thì không hỏi lại —
  // nếu không sẽ lặp mãi một câu họ không biết trả lời (tài liệu RAG mục 33).
  const conHoiDuoc = ASKABLE_DIMS.filter(
    (d) => !filled.includes(d) && !state.askedDims.includes(d),
  );

  if (conHoiDuoc.length > 0) {
    // Ưu tiên chiều phân biệt được các ứng viên đang dẫn đầu tốt nhất (nextDims đã
    // xếp theo thứ tự đó) — đúng tinh thần "hỏi triệu chứng phân biệt Top-1/Top-2".
    const dim = nextDims.find((d) => conHoiDuoc.includes(d)) ?? conHoiDuoc[0];
    return {
      kind: 'need_more',
      dim,
      question: buildQuestion(dim, state.turnCount),
      // Chỉ hiện lựa chọn của các bệnh đang dẫn — người dùng đã tả đủ để loại bớt
      // bệnh thì không bắt họ đọc lại cả 5 nút nữa. Dùng danh sách RỘNG hơn
      // `candidates` (xem TOP_CANDIDATES_FOR_OPTIONS) vì cắt nút là không quay lại được.
      options: optionsForCandidates(
        DIM_OPTIONS[dim],
        scores.slice(0, TOP_CANDIDATES_FOR_OPTIONS).map((c) => c.slug),
        dim,
      ),
      candidates,
    };
  }

  // Đã hỏi đủ MỌI chiều bắt buộc mà vẫn chưa chốt được → DỪNG, bung thẻ cho người
  // dùng chọn. Hết chiều để hỏi rồi thì để họ nhìn thẻ tự đối chiếu nhanh hơn là
  // bắt tả thêm.
  //
  // Lý do lấy từ BẢNG 4 TRẠNG THÁI của tài liệu (Bước 4) — ba trạng thái không
  // phải ACCEPT dẫn tới ba câu trả lời khác nhau, vì người dùng xử lý chúng khác
  // nhau: "chưa hiểu bạn tả gì" ≠ "nhận ra nhưng chưa chắc" ≠ "phân vân giữa hai
  // bệnh cụ thể". Trạng thái ACCEPT đã được xử ở nhánh `completed` phía trên.
  const state4 = classifyState(top.score, gap);
  return {
    kind: 'insufficient',
    reason:
      state4 === 'LOW_CONFIDENCE'
        ? 'low_confidence'
        : state4 === 'UNCERTAIN'
          ? 'uncertain'
          : 'ambiguous',
    candidates,
  };
}

/**
 * Câu hỏi khi hai cụm cùng chiều loại trừ nhau (tài liệu mục 33 nêu nguyên mẫu:
 * "Bạn vừa mô tả vết bệnh là hình thoi, khác với câu trả lời trước là đốm tròn.
 * Kết quả nào gần đúng hơn?").
 *
 * Nhắc lại CẢ HAI cụm bằng đúng lời người dùng để họ nhận ra mình đã nói gì —
 * nếu chỉ hỏi trống "hình dạng vết bệnh thế nào?" thì họ tưởng bot không nghe
 * thấy và sẽ tả lại y hệt.
 */
function buildConflictQuestion(conflict: SlotConflict): string {
  return (
    `Mình thấy có hai ý hơi khác nhau về ${DIM_LABEL[conflict.dim]}.\n\n` +
    `**Ý nào đúng với ruộng nhà mình hơn?**`
  );
}

/** Viết hoa chữ đầu — cụm trong slot là lời giữa câu nên thường viết thường. */
function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Câu hỏi cho một chiều.
 *
 * KHÔNG nêu tên các bệnh đang phân vân: người dùng không cần biết bên trong bot
 * đang cân giữa bệnh nào, mà nói ra còn hại — thấy tên bệnh là họ dễ tin bot đã
 * chẩn ra rồi, hoặc tả xuôi theo cái tên vừa đọc được thay vì tả đúng ruộng nhà
 * mình, làm lệch chính câu trả lời dùng để phân biệt hai bệnh đó.
 *
 * Câu dẫn KHÔNG hứa số lượng câu hỏi còn lại. Bản cũ nói "tả thêm MỘT ý nữa" ở
 * mọi lượt — hỏi tới câu thứ hai, thứ ba là lộ ra nói dối, người dùng mất tin và
 * dễ bỏ giữa chừng vì tưởng bot hỏi vô tận. Không biết trước còn mấy câu thật:
 * còn bao nhiêu chiều bắt buộc chưa có đáp án thì còn bấy nhiêu câu.
 *
 * @param luotThu số lượt bot ĐÃ hỏi trước câu này (0 = đây là câu hỏi đầu tiên)
 */
function buildQuestion(dim: DiseaseDim, luotThu: number): string {
  // Lượt đầu mở lời cho tự nhiên; các lượt sau đổi cách nói để không lặp y hệt
  // một dòng (lặp thì nhìn như bot bị kẹt). Cả hai đều KHÔNG hứa số lượng.
  const dan =
    luotThu === 0
      ? 'Mình cần bạn tả rõ thêm vài ý để chẩn cho chắc.'
      : 'Mình hỏi thêm vài ý nữa cho chắc nhé.';

  // In đậm CÂU HỎI để nó tách khỏi câu dẫn — trên điện thoại người dùng lướt
  // nhanh, cả khối chữ đều nhau thì không biết phải trả lời cái gì.
  return `${dan}\n\n**${DIM_QUESTION[dim]}**`;
}

/** Câu hỏi cố định cho từng chiều — ngắn, dễ đọc trên điện thoại (tài liệu mục 19). */
const DIM_QUESTION: Record<DiseaseDim, string> = {
  viTri: 'Vết bệnh xuất hiện ở đâu trên cây lúa?',
  hinhDang: 'Vết bệnh có hình dạng gần giống lựa chọn nào?',
  mauSac: 'Vết bệnh có màu như thế nào?',
  phanBo: 'Các vết bệnh phân bố ra sao?',
};

/**
 * Lựa chọn trả lời cho từng chiều — FE render thành nút bấm.
 *
 * Tương ứng cột `options` của bảng diagnostic_questions trong tài liệu (mục 7.4).
 *
 * `value` là cụm dùng để CHẤM ĐIỂM nên viết bám sát từ ngữ trong chunk của bệnh
 * tương ứng — xem scripts/_dump-chunk-content.ts để đối chiếu.
 *
 * ⚠️ `label` PHẢI CÙNG NGHĨA với `value`, chỉ được viết gọn lại cho dễ đọc. Người
 * dùng bấm theo `label` nhưng hệ thống chấm điểm theo `value`, nên label nói thiếu
 * hoặc nói thêm là họ chọn một đằng máy hiểu một nẻo. Hai kiểu sai đã gặp:
 *  - Label NÓI THÊM: "Sắp thu hoạch — lúa già, ruộng đất xấu" bắt người dùng đồng ý
 *    cả điều kiện đất đai, ruộng đất tốt thì họ không dám bấm.
 *  - Label NÓI THIẾU: "Khô bạc trắng" trong khi value còn có "vàng xám nhạt" — người
 *    thấy vết vàng xám bỏ qua nút đúng của mình.
 *
 * Mỗi lựa chọn ứng với một bệnh khác nhau (cột `slug`) để bấm nút nào là tách hẳn
 * về bệnh đó, không có lựa chọn nào chung chung kiểu "trên lá" — chính cụm mờ nghĩa
 * đó làm chấm điểm sai khi người dùng gõ tay.
 *
 * Luôn có lựa chọn "Không rõ": tài liệu mục 33 yêu cầu ghi nhận "không biết" như
 * một đáp án thay vì để trống, nếu không sẽ hỏi lại mãi một câu.
 */
const DIM_OPTIONS: Record<DiseaseDim, DimOption[]> = {
  viTri: [
    { slug: 'dao-on-la', label: 'Giữa phiến lá, cách xa mép lá, trên lá non', value: 'giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non' },
    { slug: 'dom-nau', label: 'Khắp mặt lá, cả mặt trên lẫn mặt dưới, trên lá già', value: 'khắp bề mặt lá, rải đều cả mặt trên và mặt dưới, trên lá già' },
    { slug: 'bac-la-chay-bia-la', label: 'Mép lá, bắt đầu từ bìa lá gần chóp', value: 'mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá' },
    { slug: 'dao-on-co-bong', label: 'Cổ bông, cổ gié, chỗ bông nối vào thân', value: 'cổ bông, cổ gié, ngay chỗ bông nối vào thân' },
    { slug: 'lem-lep-hat', label: 'Trên vỏ trấu, vỏ hạt lúa', value: 'vỏ hạt lúa, trên vỏ trấu và hạt gạo bên trong' },
    { label: 'Không rõ', value: '' },
  ],
  hinhDang: [
    { slug: 'dao-on-la', label: 'Hình thoi, hai đầu nhọn thuôn như con mắt', value: 'hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt' },
    // Chunk `hinhDang` của Đốm nâu đã đổi (không còn "hạt vừng"/"hai đầu tròn tù");
    // đặc điểm định danh hiện tại là ĐƯỜNG VIỀN ĐẬM + HÌNH TRÒN ĐỒNG TÂM. Value cũ
    // bám cụm đã bị xóa nên chấm ra Đạo ôn lá — xem scripts/_verify-dim-options.ts.
    { slug: 'dom-nau', label: 'Tròn hoặc bầu dục, viền ngoài đậm màu hơn', value: 'vết bệnh hình tròn hoặc hình bầu dục, phía ngoài có đường viền đậm màu hơn so với các hình tròn đồng tâm' },
    { slug: 'bac-la-chay-bia-la', label: 'Sọc dài chạy dọc như giọt dầu loang', value: 'sọc dài chạy dọc như vết giọt dầu loang theo mép lá' },
    { slug: 'dao-on-co-bong', label: 'Vành thắt quanh cổ bông', value: 'vành thắt theo chu vi cổ bông' },
    { slug: 'lem-lep-hat', label: 'Mảng loang lổ, lấm tấm, không có hình cố định', value: 'mảng loang lổ bao phủ, lấm tấm, không có hình dạng cố định' },
    { label: 'Không rõ', value: '' },
  ],
  mauSac: [
    { slug: 'dao-on-la', label: 'Giữa vết xám tro, xám trắng, viền ngoài nâu', value: 'viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng' },
    // Chunk `mauSac` của Đốm nâu không còn "quầng vàng" — chỉ còn diễn tiến nâu
    // nhạt → nâu đậm. Value cũ vẫn qua được nhưng gap chỉ 0.0003 (sát ngưỡng m).
    { slug: 'dom-nau', label: 'Nâu nhạt lúc đầu, sau đậm dần lên', value: 'màu nâu nhạt ban đầu, sau đó phát triển thành màu nâu đậm hơn' },
    { slug: 'bac-la-chay-bia-la', label: 'Vàng xám nhạt rồi khô bạc trắng', value: 'vết cháy màu vàng xám nhạt rồi khô bạc trắng' },
    { slug: 'dao-on-co-bong', label: 'Xám đen, thâm đen sạm', value: 'chấm màu xám đen thâm đen sạm' },
    { slug: 'lem-lep-hat', label: 'Nâu thẫm, nâu đen trên vỏ hạt', value: 'màu nâu thẫm hoặc mảng nâu đen trên vỏ hạt' },
    { label: 'Không rõ', value: '' },
  ],
  phanBo: [
    // Đạo ôn lá có HAI pha phân bố, chunk phanBo trong DB tả cả hai ("vết cấp tính
    // liên kết dày đặc chập vào nhau thành mảng lớn; vết mãn tính rải từng cái").
    // Nút cũ chỉ nói pha nặng nên người đang ở giai đoạn đầu — lúc vết còn rời rạc,
    // cũng là lúc cần phát hiện sớm nhất — không thấy lựa chọn nào giống ruộng mình.
    //
    // Nói "rời rạc" TRƠN thì đụng nút đốm nâu ngay dưới ("mỗi vết tách rời độc lập"),
    // hai nút thành gần đồng nghĩa. Nên giữ dấu hiệu tách hai bệnh: đạo ôn lá là vết
    // rời CÓ XU HƯỚNG CHẬP LẠI khi nặng, đốm nâu thì luôn rời và ĐẾM ĐƯỢC HÀNG CHỤC.
    { slug: 'dao-on-la', label: 'Ban đầu vài vết rời, nặng thì chập vào nhau thành mảng', value: 'lúc đầu vết rải từng cái riêng lẻ, khi nặng các vết liên kết dày đặc chập vào nhau thành mảng lớn' },
    // ⚠️ Value cũ ("mỗi vết tách rời độc lập") NGƯỢC NGHĨA chunk hiện tại — chunk
    // nói các vết đi "theo từng đám". Bấm nút này chấm ra Đạo ôn lá (0.896) vì bệnh
    // đó mới là bệnh có vết "rải từng cái riêng lẻ".
    //
    // Dấu hiệu tách Đốm nâu khỏi Đạo ôn lá ở chiều này nay là: chấm TO NHỎ KHÔNG
    // ĐỀU + nằm ở NỬA CUỐI lá + đi thành ĐÁM KHẮP RUỘNG (Đạo ôn lá thì vết rời rồi
    // chập lại thành mảng lớn trên cùng một lá).
    { slug: 'dom-nau', label: 'Chấm to nhỏ không đều, thành từng đám khắp ruộng', value: 'những chấm to nhỏ không đều nhau, xuất hiện nhiều ở cả 2 mặt lá phần nửa cuối, theo từng đám khắp cả ruộng' },
    { slug: 'bac-la-chay-bia-la', label: 'Liền một vệt dài từ mép lá ăn vào', value: 'liền thành một vệt dài liên tục từ mép lá ăn vào, không tách thành đốm rời' },
    { slug: 'dao-on-co-bong', label: 'Khoanh vòng quanh cổ bông, mỗi bông một vết', value: 'khoanh vòng quanh một điểm ở cổ bông, mỗi bông một vết thắt' },
    // Value bám sát nội dung chunk phanBo của lem-lep-hat để chọn nút này thì
    // khớp đúng nó, không lệch sang đạo ôn cổ bông (bệnh cùng giai đoạn sau trỗ).
    { slug: 'lem-lep-hat', label: 'Lấm tấm trên vỏ hạt, loang dần phủ kín hạt', value: 'vết nằm rải trên vỏ hạt, lấm tấm rồi loang rộng phủ kín cả hạt, hạt bệnh xen hạt lành' },
    { label: 'Không rõ', value: '' },
  ],
};

/**
 * Chỉ giữ lựa chọn của các bệnh ĐANG DẪN ĐẦU.
 *
 * Tương ứng tài liệu mục 20 điều kiện 3 ("liên quan đến ít nhất hai bệnh ứng
 * viên"), nhưng lọc ở mức LỰA CHỌN chứ không phải mức câu hỏi: chiều để hỏi đã
 * được `rankDiscriminativeDims` chọn đúng rồi, chỉ còn các nút là thừa. Bung đủ 5
 * nút trong khi các bệnh cuối đã bị bỏ xa chỉ làm người dùng đọc nhiều trên điện thoại.
 *
 * XẾP THEO THỨ HẠNG BỆNH, không theo thứ tự bảng: nút của bệnh đang dẫn đầu phải
 * nằm trên cùng. Người dùng đọc từ trên xuống và hay dừng ở lựa chọn đầu tiên thấy
 * hợp lý, nên để nút của bệnh ít khả năng lên trước là đẩy họ chọn sai.
 *
 * ⚠️ ĐÁNH ĐỔI ĐÃ BIẾT — cắt nút là cắt luôn đường chọn. Một cụm mờ nghĩa đủ sức
 * đảo thứ hạng: `viTri="trên lá"` từng làm Đốm nâu (0.767) vượt Đạo ôn lá (0.713)
 * dù hai chiều còn lại Đạo ôn lá đều thắng. Bệnh đúng rớt khỏi top thì nút của nó
 * biến mất. Đường thoát duy nhất còn lại là nút "Không rõ" — LUÔN được giữ: bấm
 * vào thì chiều đó coi như đã hỏi và vòng lặp chuyển sang chiều khác, không ép chọn bừa.
 *
 * Không lọc khi số lựa chọn còn lại quá ít: cắt xuống 1 nút thì câu hỏi thành câu
 * hỏi dẫn dắt ("có phải hình thoi không?"), người dùng dễ bấm bừa cho xong.
 *
 * @param full  bảng lựa chọn đầy đủ của chiều đang hỏi
 * @param slugs slug các bệnh đang dẫn đầu, ĐÃ XẾP theo điểm giảm dần
 * @param dim   chiều đang hỏi — để đánh dấu giá trị nút (xem OPTION_ANSWER_PREFIX)
 */
export function optionsForCandidates(
  full: DimOption[],
  slugs: string[],
  dim: DiseaseDim,
): DimOption[] {
  // Xếp nút theo đúng thứ tự bệnh trong `slugs` (top-1 trước, top-2 sau...).
  const cuaBenhDangDan = slugs
    .map((s) => full.find((o) => o.slug === s))
    .filter((o): o is DimOption => o !== undefined);

  // Nút không thuộc bệnh nào ("Không rõ") luôn được giữ — đó là đường thoát duy
  // nhất còn lại cho người dùng không thấy lựa chọn nào giống ruộng nhà mình.
  const khongThuocBenhNao = full.filter((o) => !o.slug);

  // Dưới 2 lựa chọn thì lọc phản tác dụng → giữ nguyên bảng.
  const giuLai =
    cuaBenhDangDan.length < 2 ? full : [...cuaBenhDangDan, ...khongThuocBenhNao];

  // Đánh dấu giá trị để lượt sau lấy NGUYÊN VĂN, không cho Gemini xé nhỏ rồi gán
  // nhầm chiều. Nút "Không rõ" (value rỗng) để nguyên — nó không mang triệu chứng.
  return giuLai.map((o) =>
    o.value ? { ...o, value: encodeOptionValue(dim, o.value, false) } : o,
  );
}

/**
 * Nhãn tiếng Việt cho lý do không chốt được — dùng khi soạn câu trả lời.
 *
 * Ba câu đầu là cột "Hành động" của bảng 4 trạng thái trong tài liệu (Bước 4).
 * Chúng phải nói ĐÚNG tình trạng vì người dùng xử lý ba tình trạng này khác nhau:
 * điểm quá thấp thì họ cần tả thêm, điểm lưng chừng thì họ cần tả kỹ hơn chỗ đang
 * mơ hồ, còn phân vân giữa hai bệnh thì họ cần so hai bệnh cụ thể trên thẻ.
 */
export function insufficientHint(reason: InsufficientReason): string {
  switch (reason) {
    case 'low_confidence':
      // LOW CONFIDENCE — tài liệu: "Chưa đủ thông tin; yêu cầu mô tả thêm hoặc ảnh."
      // Đây là ca đáng nói rõ nhất: có thể là bệnh chưa có trong dữ liệu.
      return (
        'Mô tả của bạn không khớp rõ với bệnh nào trong dữ liệu của mình, ' +
        'có thể đây là bệnh hoặc rối loạn khác mình chưa có. Bạn tả thêm giúp ' +
        'mình vài dấu hiệu nữa, hoặc gửi ảnh vết bệnh nhé.'
      );
    case 'uncertain':
      // UNCERTAIN — tài liệu: "Hỏi triệu chứng phân biệt giữa Top-1 và Top-2."
      // Đã hỏi hết chiều bắt buộc rồi nên không hỏi thêm được nữa, chuyển sang
      // bung thẻ để người dùng tự đối chiếu.
      return (
        'Mình nhận ra ruộng nhà mình có dấu hiệu bệnh nhưng chưa đủ chắc để ' +
        'chốt hẳn một bệnh.'
      );
    case 'ambiguous':
      // AMBIGUOUS — tài liệu: "Nêu Top-2 và hỏi câu phân biệt."
      // Nói rõ là "khó phân biệt" chứ không phải "không nhận ra": điểm đã đủ cao,
      // chỉ là nhiều bệnh cùng khớp sát nhau.
      return (
        'Các dấu hiệu bạn tả khớp với nhiều bệnh gần giống nhau nên mình chưa ' +
        'dám chốt hẳn một bệnh.'
      );
    case 'max_turns':
      return 'Mình đã hỏi mấy ý chính nhưng vẫn chưa đủ căn cứ để chốt một bệnh.';
    case 'no_more_dims':
      return (
        'Mình đã hỏi hết các ý chính nhưng vẫn chưa đủ căn cứ để chốt một bệnh.'
      );
    case 'no_candidates':
    default:
      return 'Mình chưa nắm được dấu hiệu nào cụ thể trên ruộng nhà mình.';
  }
}

/** Xuất hằng số để script đo dùng cùng một ngưỡng với code thật. */
export const THRESHOLDS = {
  /** t_high của tài liệu — điểm sàn để được ACCEPT. */
  MIN_SCORE_TO_CONCLUDE,
  /** t_low của tài liệu — dưới mức này là LOW_CONFIDENCE. */
  MIN_SCORE_UNCERTAIN,
  /** m của tài liệu — cách biệt tối thiểu giữa top-1 và top-2. */
  MIN_GAP_TO_CONCLUDE,
  /** Các chiều bot có thể hỏi khi chưa chốt được — KHÔNG phải điều kiện để chốt. */
  ASKABLE_DIMS,
  MAX_ASK_TURNS,
};
