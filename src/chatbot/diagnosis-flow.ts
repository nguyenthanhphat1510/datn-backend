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
   Ngưỡng quyết định — ĐO ĐƯỢC, không đặt cảm tính
   Nguồn: scripts/_measure-dim-scoring.ts (2026-07-30), thang cosine THÔ.
   ⚠️ Nếu đổi sang $vectorSearch thì phải quy (1+cos)/2 rồi đặt lại ngưỡng.
───────────────────────────────────────── */

/**
 * Điểm SÀN để dám chốt bệnh. Đo: 5 ca tả đủ 3 chiều đúng bệnh đạt 0.752–0.811;
 * 2 ca bệnh NGOÀI DB (vàng lùn, rầy nâu) dù cũng tả đủ 3 chiều chỉ đạt 0.659–0.663.
 * Chọn 0.72 nằm giữa hai vùng — đây là tín hiệu chặn bệnh ngoài DB đáng tin nhất
 * (gap ở các ca đó nhỏ chỉ là tình cờ, không phải cơ chế).
 */
const MIN_SCORE_TO_CONCLUDE = 0.72;

/**
 * Cách biệt tối thiểu giữa bệnh nhất và nhì. Gap nhỏ = nhiều bệnh cùng khớp, mô
 * tả chưa đủ đặc trưng. Đo: ca nghèo ("có đốm") gap 0.007–0.049 dù điểm tới 0.73;
 * ca tả đủ và đúng gap 0.067–0.115. Chọn 0.05 — thấp hơn mọi ca đúng-đủ-chiều,
 * cao hơn phần lớn ca nghèo.
 */
const MIN_GAP_TO_CONCLUDE = 0.05;

/**
 * Các chiều BẮT BUỘC phải có đáp án trước khi được chốt bệnh.
 *
 * Tương ứng `minimum_slots` của tài liệu (mục 21) nhưng đòi CẢ 5 chiều thay vì 2
 * ({affected_part, field_distribution}): cô yêu cầu không chốt bệnh khi mô tả sơ
 * sài, nên hỏi cho đủ mặt rồi chốt an toàn hơn là chốt sớm nhờ gap.
 *
 * `giaiDoan` đáng hỏi nhất trong 5 chiều dù nó không tả vết bệnh: nông dân LUÔN
 * biết chắc ruộng nhà mình đang đẻ nhánh hay sắp gặt, trong khi tả màu/hình vết
 * thì dễ nói mơ hồ. Nó cũng tách được cặp khó Đạo ôn lá / Đốm nâu theo hướng khác
 * hẳn các chiều còn lại — đạo ôn là bệnh của lúa NON thừa đạm, đốm nâu là bệnh của
 * lúa GIÀ trên đất nghèo dinh dưỡng (xem scripts/migrate-dim-giaidoan.ts).
 *
 * Cả 5 bệnh đều có đủ chunk ở cả 5 chiều (25 chunk) nên không chiều nào bị bỏ
 * trống — trước đây Lem lép hạt thiếu `phanBo` và bị mất điểm oan ở chiều đó,
 * đã bù bằng scripts/add-dim-phanbo-lem-lep-hat.ts.
 */
const REQUIRED_DIMS: DiseaseDim[] = [
  'viTri',
  'hinhDang',
  'mauSac',
  'phanBo',
  'giaiDoan',
];

/**
 * Trần số lượt hỏi — CHỐT AN TOÀN, bình thường không chạm tới.
 *
 * Vòng lặp tự dừng khi đã hỏi hết các chiều bắt buộc, nên trần này chỉ có tác dụng
 * nếu state bị hỏng (marker ẩn bị người dùng/FE cắt mất) khiến `askedDims` không
 * tích lũy được và bot hỏi vòng vo. Giữ để không bao giờ có hội thoại vô hạn.
 *
 * PHẢI ≥ số chiều bắt buộc, nếu không trần chặn trước khi hỏi xong và bot không
 * bao giờ chốt được bệnh — chạm trần luôn ra `insufficient`.
 */
const MAX_ASK_TURNS = REQUIRED_DIMS.length;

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
 * Chọn thẻ nghĩa là "đúng bệnh này rồi", KHÁC hẳn tả thêm triệu chứng. Thẻ bệnh
 * được bung ra kèm state (để người dùng còn tả thêm được), nên nếu không đánh dấu
 * thì mô tả của thẻ bị `mergeSlots` cộng dồn vào slot cũ — thành ra trộn đặc trưng
 * của bệnh vừa chọn với triệu chứng người dùng đã tả, chấm điểm ra kết quả khác.
 *
 * Có tiền tố này thì service BỎ state cũ, coi mô tả của thẻ là toàn bộ đầu vào.
 */
export const CHOICE_PREFIX = '__benh__';

/** Câu này có phải do người dùng bấm thẻ bệnh không. */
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

export type InsufficientReason =
  | 'no_candidates' // không chấm được điểm (chưa tả gì / lỗi embedding)
  | 'low_score' // tả đủ chiều rồi mà không bệnh nào đủ giống → nghi ngoài DB
  | 'max_turns' // hết lượt hỏi
  | 'no_more_dims'; // hết chiều để hỏi

/**
 * Gộp slot mới vào slot cũ — MỖI CHIỀU GIỮ ĐÚNG MỘT GIÁ TRỊ.
 *
 * Hai quy tắc lấy từ tài liệu (mục 14):
 * - Giá trị RỖNG KHÔNG ghi đè giá trị đã có — lượt sau LLM chỉ trích chiều mới,
 *   các chiều cũ nó trả rỗng; nếu để rỗng ghi đè thì mất hết thông tin lượt trước.
 * - Chiều đã có giá trị mà lượt này nói lại thì GHI ĐÈ, không nối thêm. Tài liệu
 *   khai báo các slot tả vết bệnh là enum một giá trị (mục 8) và merge bằng
 *   `result[key] = value` (mục 14) — chỉ slot đa trị thật (thời tiết, côn trùng)
 *   mới nối mảng, mà 5 chiều ở đây không có chiều nào như vậy.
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
 * Tương ứng `should_finish` của tài liệu (mục 21). Điều kiện chốt phải thỏa CẢ BA:
 * đã hỏi đủ các chiều bắt buộc, điểm trên sàn, và cách biệt rõ.
 *
 * Vòng đời một phiên: hỏi lần lượt cho đủ REQUIRED_DIMS → đủ rồi thì hoặc chốt,
 * hoặc bung thẻ.
 *
 * Vì sao cần cả điểm VÀ gap (đã đo, không thừa):
 * - "có đốm": điểm 0.734 không thấp, nhưng gap 0.007 → Đốm nâu và Lem lép hạt
 *   ngang nhau. Chỉ xét điểm thì chốt bừa. → gap chặn.
 * - "vàng lùn" (ngoài DB, tả đủ 3 chiều): điểm 0.659 thấp hẳn mọi ca đúng. Nếu
 *   chỉ xét gap thì có ca ngoài DB lọt qua. → điểm chặn.
 *
 * @param nextDims các chiều còn hỏi được, đã xếp theo khả năng phân biệt giảm dần
 *                 (từ DimScoringService.rankDiscriminativeDims) — chỉ dùng để chọn
 *                 hỏi chiều bắt buộc nào TRƯỚC khi các chiều bắt buộc còn thiếu.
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

  // Chiều bắt buộc còn THIẾU = chưa có đáp án VÀ chưa hỏi.
  //
  // Đã hỏi mà người dùng không trả lời được (nói "không biết", hoặc tả sang chiều
  // khác) thì coi như xong phần bắt buộc — nếu không sẽ hỏi lại mãi một câu họ
  // không biết trả lời, đúng cảnh báo của tài liệu mục 33.
  const thieuBatBuoc = REQUIRED_DIMS.filter(
    (d) => !filled.includes(d) && !state.askedDims.includes(d),
  );

  const duChieu = thieuBatBuoc.length === 0;
  const duDiem = top.score >= MIN_SCORE_TO_CONCLUDE;
  const duCachBiet = gap >= MIN_GAP_TO_CONCLUDE;

  // CHỐT: đã hỏi đủ mặt các chiều bắt buộc, điểm trên sàn, và cách biệt rõ.
  if (duChieu && duDiem && duCachBiet) {
    return { kind: 'completed', disease: top, score: top.score, gap };
  }

  if (state.turnCount >= MAX_ASK_TURNS) {
    return { kind: 'insufficient', reason: 'max_turns', candidates };
  }

  // Còn chiều BẮT BUỘC chưa hỏi → hỏi tiếp, chưa xét điểm/gap.
  //
  // Đây là chỗ khác tài liệu (mục 20 cho phép dừng sớm khi gap đã lớn): ở đây cứ
  // còn chiều bắt buộc là còn hỏi, kể cả khi điểm/gap đã đủ. Đánh đổi: hội thoại
  // dài hơn 1-2 câu, nhưng không chốt bệnh khi mới biết 2-3/4 chiều.
  if (!duChieu) {
    // Trong các chiều bắt buộc còn thiếu, ưu tiên chiều phân biệt được ứng viên
    // tốt nhất (nextDims đã xếp theo thứ tự đó).
    const dim =
      nextDims.find((d) => thieuBatBuoc.includes(d)) ?? thieuBatBuoc[0];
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
  // Phân biệt hai lý do để câu trả lời nói đúng tình trạng:
  //  - điểm thấp  → nghi bệnh NGOÀI DB (mô tả không giống bệnh nào)
  //  - điểm đủ mà gap nhỏ → nhiều bệnh cùng khớp, cần người dùng phân định
  return {
    kind: 'insufficient',
    reason: duDiem ? 'no_more_dims' : 'low_score',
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
  giaiDoan: 'Ruộng lúa nhà mình đang ở giai đoạn nào?',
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
    { slug: 'dao-on-la', label: 'Giữa phiến lá, cách xa mép lá — trên lá non', value: 'giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non' },
    { slug: 'dom-nau', label: 'Khắp mặt lá, cả mặt trên lẫn mặt dưới — trên lá già', value: 'khắp bề mặt lá, rải đều cả mặt trên và mặt dưới, trên lá già' },
    { slug: 'bac-la-chay-bia-la', label: 'Mép lá, bắt đầu từ bìa lá gần chóp', value: 'mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá' },
    { slug: 'dao-on-co-bong', label: 'Cổ bông, cổ gié — chỗ bông nối vào thân', value: 'cổ bông, cổ gié, ngay chỗ bông nối vào thân' },
    { slug: 'lem-lep-hat', label: 'Trên vỏ trấu, vỏ hạt lúa', value: 'vỏ hạt lúa, trên vỏ trấu và hạt gạo bên trong' },
    { label: 'Không rõ', value: '' },
  ],
  hinhDang: [
    { slug: 'dao-on-la', label: 'Hình thoi, hai đầu nhọn thuôn như con mắt', value: 'hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt' },
    { slug: 'dom-nau', label: 'Chấm tròn nhỏ như hạt vừng, hai đầu tròn tù', value: 'chấm tròn nhỏ, bầu dục giống hạt vừng, hai đầu tròn tù' },
    { slug: 'bac-la-chay-bia-la', label: 'Sọc dài chạy dọc như giọt dầu loang', value: 'sọc dài chạy dọc như vết giọt dầu loang theo mép lá' },
    { slug: 'dao-on-co-bong', label: 'Vành thắt quanh cổ bông', value: 'vành thắt theo chu vi cổ bông' },
    { slug: 'lem-lep-hat', label: 'Mảng loang lổ, lấm tấm, không có hình cố định', value: 'mảng loang lổ bao phủ, lấm tấm, không có hình dạng cố định' },
    { label: 'Không rõ', value: '' },
  ],
  mauSac: [
    { slug: 'dao-on-la', label: 'Giữa vết xám tro, xám trắng — viền ngoài nâu', value: 'viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng' },
    { slug: 'dom-nau', label: 'Nâu nhạt, có quầng vàng bao quanh vết', value: 'màu nâu nhạt, xung quanh mỗi vết có một quầng vàng bao quanh' },
    { slug: 'bac-la-chay-bia-la', label: 'Vàng xám nhạt rồi khô bạc trắng', value: 'vết cháy màu vàng xám nhạt rồi khô bạc trắng' },
    { slug: 'dao-on-co-bong', label: 'Xám đen, thâm đen sạm', value: 'chấm màu xám đen thâm đen sạm' },
    { slug: 'lem-lep-hat', label: 'Nâu thẫm, nâu đen trên vỏ hạt', value: 'màu nâu thẫm hoặc mảng nâu đen trên vỏ hạt' },
    { label: 'Không rõ', value: '' },
  ],
  phanBo: [
    { slug: 'dao-on-la', label: 'Các vết dính liền, chập vào nhau thành mảng lớn', value: 'các vết liên kết dày đặc chập vào nhau thành mảng lớn' },
    { slug: 'dom-nau', label: 'Mỗi vết tách rời độc lập, rất nhiều vết', value: 'rải rác riêng lẻ, mỗi vết tách rời độc lập, mật số rất nhiều' },
    { slug: 'bac-la-chay-bia-la', label: 'Liền một vệt dài từ mép lá ăn vào', value: 'liền thành một vệt dài liên tục từ mép lá ăn vào, không tách thành đốm rời' },
    { slug: 'dao-on-co-bong', label: 'Khoanh vòng quanh cổ bông, mỗi bông một vết', value: 'khoanh vòng quanh một điểm ở cổ bông, mỗi bông một vết thắt' },
    // Value bám sát nội dung chunk phanBo của lem-lep-hat để chọn nút này thì
    // khớp đúng nó, không lệch sang đạo ôn cổ bông (bệnh cùng giai đoạn sau trỗ).
    { slug: 'lem-lep-hat', label: 'Lấm tấm trên vỏ hạt, loang dần phủ kín hạt', value: 'vết nằm rải trên vỏ hạt, lấm tấm rồi loang rộng phủ kín cả hạt, hạt bệnh xen hạt lành' },
    { label: 'Không rõ', value: '' },
  ],
  // Giai đoạn lúa — chiều nông dân LUÔN trả lời được chắc chắn (ruộng nhà mình
  // đang đẻ nhánh hay sắp gặt thì ai cũng biết), khác hẳn các chiều tả vết bệnh.
  //
  // Nhãn ghép giai đoạn + dấu hiệu nhận biết ngoài ruộng ("lúa còn thấp, chưa có
  // đòng") để người không thuộc thuật ngữ vẫn chọn đúng.
  giaiDoan: [
    { slug: 'dao-on-la', label: 'Đẻ nhánh — lúa còn non, chưa có đòng', value: 'lúa còn non đang đẻ nhánh rộ, chưa làm đòng' },
    { slug: 'bac-la-chay-bia-la', label: 'Làm đòng — sắp trỗ', value: 'lúa đã qua đẻ nhánh đang làm đòng, sắp trỗ' },
    { slug: 'dao-on-co-bong', label: 'Đang trỗ bông', value: 'lúa đang trỗ bông, bông vừa nhú ra khỏi bẹ' },
    { slug: 'lem-lep-hat', label: 'Ngậm sữa, vào chắc — đã có hạt', value: 'lúa trỗ xong đang ngậm sữa vào chắc, trên bông đã có hạt' },
    { slug: 'dom-nau', label: 'Sắp thu hoạch — lúa đã già', value: 'lúa già cuối vụ đã chín sắp thu hoạch sắp gặt' },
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

/** Nhãn tiếng Việt cho lý do không chốt được — dùng khi soạn câu trả lời. */
export function insufficientHint(reason: InsufficientReason): string {
  switch (reason) {
    case 'low_score':
      // Đây là ca đáng nói rõ nhất: có thể là bệnh chưa có trong dữ liệu.
      return (
        'Mô tả của bạn không khớp rõ với bệnh nào trong dữ liệu của mình, ' +
        'có thể đây là bệnh hoặc rối loạn khác mình chưa có.'
      );
    case 'no_more_dims':
      // Điểm đủ nhưng nhiều bệnh khớp sát nhau — nói rõ là "khó phân biệt" chứ
      // không phải "không nhận ra", vì hai tình trạng này người dùng xử lý khác nhau.
      return (
        'Các dấu hiệu bạn tả khớp với nhiều bệnh gần giống nhau nên mình chưa ' +
        'dám chốt hẳn một bệnh.'
      );
    case 'max_turns':
      return 'Mình đã hỏi mấy ý chính nhưng vẫn chưa đủ căn cứ để chốt một bệnh.';
    case 'no_candidates':
    default:
      return 'Mình chưa nắm được dấu hiệu nào cụ thể trên ruộng nhà mình.';
  }
}

/** Xuất hằng số để script đo dùng cùng một ngưỡng với code thật. */
export const THRESHOLDS = {
  MIN_SCORE_TO_CONCLUDE,
  MIN_GAP_TO_CONCLUDE,
  REQUIRED_DIMS,
  MAX_ASK_TURNS,
};
