# Cách chọn ngưỡng chẩn đoán bệnh lúa (t, m)

Ghi lại ngày 07/08/2026 để sau này còn giải thích được khi báo cáo.

Trang biểu đồ: https://claude.ai/code/artifact/932df5d2-d297-4345-a05c-c9544103fdc7

---

## 1. Bài toán: ngưỡng là gì, dùng ở đâu

Khi người dùng tả triệu chứng, hệ thống làm 3 việc:

1. LLM tách lời người dùng thành **4 chiều**: `viTri` (vị trí vết bệnh), `hinhDang`,
   `mauSac`, `phanBo` (cách phân bố).
2. Mỗi chiều được embed rồi so với mô tả bệnh cùng chiều trong DB
   (collection `disease_dim_chunks`, mỗi bệnh 4 chunk). Điểm của một bệnh =
   **trung bình** điểm các chiều người dùng có nói.
3. Sắp bệnh theo điểm giảm dần rồi hỏi 2 câu:
   - Điểm bệnh đứng đầu (`s₁`) có đủ cao không? → so với ngưỡng **`t`**
   - Bệnh nhất có cách bệnh nhì đủ xa không? → `s₁ − s₂` so với ngưỡng **`m`**

```
nếu s₁ >= t  VÀ  (s₁ − s₂) >= m  →  chốt bệnh đứng đầu
ngược lại                        →  hỏi thêm / báo không xác định
```

Code thật: `decideNext()` trong `src/chatbot/diagnosis-flow.ts`.

**Vì sao cần `m` chứ không chỉ cần `t`:** nếu hai bệnh cùng đạt điểm cao gần bằng
nhau thì hệ thống đang phân vân, chốt đại một cái là liều. `m` bắt nó phải hỏi thêm.

---

## 2. Vì sao phải đo, không đặt đại

Trước đây hai ngưỡng là `t = 0.86`, `m = 0.025`, chọn bằng cách nhìn vài ca mẫu
rồi ước lượng. Ba vấn đề:

- Không tối ưu theo chỉ số nào — chỉ là con số thấy "hợp lý".
- Cỡ mẫu ~7 ca, và chính 7 ca đó vừa dùng để chọn vừa dùng để đánh giá → không
  có số đo độc lập nào để báo cáo.
- Không có Precision / Recall / F1, không có bảng quét, không có biểu đồ.

Ngưỡng đúng phụ thuộc **mô hình embedding nào** và **dữ liệu nào** — không có con
số cố định đúng cho mọi hệ thống. Nên phải đo trên chính hệ thống của mình.

---

## 3. Các chỉ số dùng để đo

Với mỗi lớp (5 bệnh + lớp `unknown`), đếm 4 loại kết quả:

| | Thực tế ĐÚNG lớp này | Thực tế KHÔNG phải |
|---|---|---|
| **Máy đoán** là lớp này | TP (đúng) | FP (bắt nhầm) |
| **Máy đoán** lớp khác | FN (bỏ sót) | TN |

Từ đó:

```
Precision = TP / (TP + FP)     máy báo lớp này thì bao nhiêu phần thực sự đúng
Recall    = TP / (TP + FN)     lớp này có bao nhiêu ca, máy tìm ra được bao nhiêu
F1        = 2 · P · R / (P + R)   trung bình điều hòa, cân bằng hai cái trên
```

**macro-F1** = tính F1 riêng từng lớp rồi lấy trung bình cộng.

Vì sao chọn macro chứ không phải accuracy hay micro: macro cho **mỗi lớp trọng số
bằng nhau bất kể lớp đó có bao nhiêu dòng**. Nhờ vậy lớp ít dòng không bị lớp
nhiều dòng nuốt mất, và tôi không cần ép số dòng các lớp bằng nhau chằn chặn.

---

## 4. Dữ liệu

Hai file trong thư mục này, mỗi dòng là một ca đã biết trước đáp án:

```csv
label,viTri,hinhDang,mauSac,phanBo
dao-on-la,Lá,hình thoi hai đầu nhọn,tâm xám trắng viền nâu,nhiều vết liên kết
unknown,...,...,...,...
```

| Lớp | validation | test |
|---|---|---|
| `dao-on-la` | 13 | 10 |
| `dao-on-co-bong` | 11 | 11 |
| `bac-la-chay-bia-la` | 10 | 10 |
| `lem-lep-hat` | 10 | 11 |
| `dom-nau` | 9 | 9 |
| `unknown` | 9 | 10 |
| **Tổng** | **62** | **61** |

**Vì sao 4 cột slot chứ không phải 1 cột `text`:** hàm chấm điểm thật
(`DimScoringService.scoreDiseases`) **không** embed cả câu — nó nhận slot đã tách
sẵn theo chiều. Nếu file chỉ có `text` thì phải gọi LLM tách slot trước, tức là
trộn sai số của khâu trích slot vào phép đo ngưỡng. Muốn đo ngưỡng thì phải cô
lập đúng khâu chấm điểm.

**Vì sao `unknown` chỉ ~10 dòng, không nhiều hơn:** đây là lớp **mặc định** — mọi
ca không vượt ngưỡng đều rơi vào đó. Nếu `unknown` chiếm quá nhiều thì nâng ngưỡng
lúc nào cũng có lợi → quét sẽ chọn `t` rất cao → bot không bao giờ dám chốt. Ngược
lại quá ít thì hạ ngưỡng không bị phạt → `t` thấp → bot chốt bừa. Để nó xấp xỉ
bằng **một** lớp bệnh là cân.

**Vì sao tỷ lệ hai tập phải giống nhau:** nếu validation 15 % `unknown` mà test
45 % thì F1 test tụt, và không biết tụt do ngưỡng tệ hay do test khó hơn.

---

## 5. Quy trình 4 bước

### Bước 1 — Chấm điểm tập validation

Chạy 62 dòng qua **đúng hàm production** `scoreDiseases()`, ghi lại với mỗi dòng:
`top1_label`, `top1_score`, `top2_label`, `top2_score`, `margin = s₁ − s₂`.

Điểm được cache vào `scored_validation.json` vì điểm **không phụ thuộc (t, m)** —
chấm một lần rồi quét ngưỡng trên số đã có, không gọi lại API.

### Bước 2 — Quét mọi cặp ngưỡng

```
t từ 0.70 đến 0.98, bước 0.005     (57 giá trị)
m từ 0.00 đến 0.15, bước 0.0025    (61 giá trị)
→ 3 477 cặp
```

Với mỗi cặp: dự đoán lại toàn bộ 62 dòng, tính macro-F1, ghi một dòng vào
`threshold_results_validation.csv`.

> ⚠️ **Dải quét khác tài liệu tham khảo.** Tài liệu quét `t ∈ [0.30, 0.91]` vì nó
> dùng `sentence-transformers` trả **cosine thô ∈ [−1, 1]**. Hệ thống này chấm bằng
> `$vectorSearch` của MongoDB Atlas, toán tử đó trả về **`(1+cos)/2 ∈ [0, 1]`** —
> mọi điểm dồn về nửa trên, nên `t = 0.30` là ngưỡng nhận-tất, vô nghĩa.
>
> Lưu ý quy đổi **khác nhau** giữa hai ngưỡng:
> - Điểm sàn: `0.72 → (1+0.72)/2 = 0.86`
> - Cách biệt: `(1+a)/2 − (1+b)/2 = (a−b)/2`, nên `0.05 → 0.025` (chỉ chia đôi)

### Bước 3 — Chọn cặp tốt nhất

Script in ra **hai** con số:

- `best_raw` — cặp có F1 cao nhất (đúng như `idxmax()` của tài liệu).
- `best_stable` — trong các cặp cách cực đại ≤ 0.01, chọn cặp có **F1 trung bình
  8 ô lân cận** cao nhất.

Vì sao cần `best_stable`: với 62 dòng, một đỉnh nhọn có thể do đúng **một** ca may
mắn; đổi ngưỡng 0.005 là tụt. `best_stable` chọn điểm nằm giữa vùng cao nguyên
nên ổn định hơn. Chính tài liệu cũng khuyên *"ưu tiên ngưỡng ổn định thay vì chênh
lệch rất nhỏ ở chữ số thứ ba"*.

Lần này **hai con số trùng nhau** tại `t = 0.850, m = 0.0025` → xác nhận đỉnh không
phải nhiễu.

### Bước 4 — Kiểm chứng trên tập test

Khóa ngưỡng, chạy **đúng một lần** trên 61 dòng test chưa từng dùng để chọn ngưỡng.

> ⚠️ **Không được nhìn số test rồi quay lại chỉnh `t`, `m`.** Làm vậy là tập test
> đã tham gia vào việc chọn ngưỡng → mất tính độc lập → con số báo cáo không còn
> giá trị. Muốn cải thiện thì sửa dữ liệu hoặc sửa chunk, rồi chọn lại **từ
> validation**.

---

## 6. Kết quả

### Ngưỡng đã khóa

```
MIN_SCORE_TO_CONCLUDE = 0.85     (t)
MIN_GAP_TO_CONCLUDE   = 0.0025   (m)
```

Nằm ở `src/chatbot/diagnosis-flow.ts`.

### So sánh

| Cấu hình | t | m | macro-F1 | P | R | Accuracy |
|---|---|---|---|---|---|---|
| Ngưỡng cũ (ước lượng), trên validation | 0.860 | 0.0250 | 0.3960 | 0.5333 | 0.4455 | 0.4194 |
| **Đã chọn**, trên validation | 0.850 | 0.0025 | **0.7618** | 0.7932 | 0.7726 | 0.7742 |
| **Đã chọn**, trên **test** (độc lập) | 0.850 | 0.0025 | **0.7150** | 0.7243 | 0.7138 | 0.7213 |

Số đo ngày 07/08/2026, sau lần sửa mô tả bệnh cuối cùng (xem mục 6.1).

**Điểm đáng nhấn khi báo cáo:** validation 0.7618 vs test 0.7150 — chênh 0.047.
Test thấp hơn validation một chút là **bình thường và đúng kỳ vọng**: ngưỡng được
chọn trên validation nên nó hợp với tập đó hơn. Mức chênh này nhỏ so với khoảng
cách tới ngưỡng ước lượng cũ (0.396), nên kết luận vẫn vững: ngưỡng chọn bằng
quét có căn cứ tổng quát hóa được sang dữ liệu chưa từng thấy.

### F1 từng lớp (tập test)

| Lớp | n | P | R | F1 |
|---|---|---|---|---|
| `dao-on-co-bong` | 11 | 0.909 | 0.909 | 0.909 |
| `dao-on-la` | 10 | 0.889 | 0.800 | 0.842 |
| `lem-lep-hat` | 11 | 0.818 | 0.818 | 0.818 |
| `bac-la-chay-bia-la` | 10 | 0.615 | 0.800 | 0.696 |
| `dom-nau` | 9 | 0.714 | 0.556 | 0.625 |
| `unknown` | 10 | 0.400 | 0.400 | **0.400** |

## 6.1. Ghi lại: một lần sửa mô tả bệnh làm kết quả TỆ ĐI

Bài học đáng nhớ nhất của quá trình này, nên ghi lại để không lặp.

Sau khi có kết quả lần đầu, mô tả bệnh trong DB được viết lại cho gọn gàng, sạch
sẽ hơn. Đo lại thì **kém hẳn**:

| | Bản đầu | Sau khi viết gọn | Sau khôi phục Đạo ôn lá |
|---|---|---|---|
| Top-1 đúng bệnh (val) | 83.0 % | 77.4 % | **88.7 %** |
| macro-F1 (val) | 0.7339 | 0.6516 | **0.7618** |
| F1 lớp `dao-on-la` | 0.727 | **0.267** | 0.818 |

Sụt gần như toàn bộ nằm ở một bệnh: Đạo ôn lá tụt xuống Precision 1.000 nhưng
Recall chỉ 0.154 — bot **chỉ nhận ra 2 trên 13 ca**.

Nguyên nhân không phải viết sai, mà là **rút mất đúng những cụm phân biệt**:

| Chiều | Bản cũ (giữ lại) | Bản viết gọn (đã bỏ) |
|---|---|---|
| `viTri` | "…phần thịt lá, **cách xa mép lá**, trên lá non" | "Chủ yếu trên phiến lá, đôi khi lan tới cổ lá" |
| `hinhDang` | "…hai đầu nhọn thuôn lại **như con mắt hay mắt én**" | "…hình thoi, rộng ở giữa, nhọn ở 2 đầu" |
| `mauSac` | "…xám nhạt hoặc xanh xám **như vết dầu**…" | "Ở giữa màu xám tro, xung quanh nâu đậm" |

- Mất **"cách xa mép lá"** là mất cụm *duy nhất* tách Đạo ôn lá khỏi Bạc lá —
  bệnh của **mép lá**. Còn mỗi "chủ yếu trên phiến lá" thì gần đồng nghĩa với
  chunk Bạc lá ("sau lan vào phiến lá") → chiều `viTri` mất tác dụng phân biệt.
  Khớp đúng với việc Precision của Bạc lá tụt 0.714 → 0.588 vì nó hút thêm ca.
- Mất từ dân gian **"mắt én"**, **"vết dầu"** là mất đúng cách **nông dân** tả,
  tức cách người dùng thật sẽ gõ vào chatbot.

**Kết luận:** mô tả bệnh trong DB không cần viết đẹp, nó cần **tách bạch với các
bệnh khác ở cùng một chiều**. Rút gọn cho gọn gàng mà mất cụm phân biệt là làm
hỏng chính việc mô tả đó sinh ra để làm.

Cách xử lý: khôi phục 4 chunk của riêng Đạo ôn lá (script
`scripts/restore-dao-on-la-chunks.ts`), **giữ nguyên** bản mới của 4 bệnh còn lại
vì chúng đo ra tốt lên (`dao-on-co-bong` 0.818 → 0.909, `dom-nau` 0.800 → 0.875).
Kết hợp hai bên cho kết quả tốt hơn cả hai bản trước đó.

---

## 6.2. Mô hình 4 trạng thái (Bước 4 của tài liệu)

Tài liệu còn đề xuất một mức nữa: thay vì chỉ CHỐT / KHÔNG CHỐT, dùng **hai**
ngưỡng điểm `t_low`, `t_high` chia thành 4 trạng thái, mỗi trạng thái một hành
động khác nhau. Đã cài đủ, hàm `classifyState()` trong `diagnosis-flow.ts`:

| Điều kiện | Trạng thái | Hành động |
|---|---|---|
| `s₁ < 0.835` | LOW CONFIDENCE | Chưa đủ thông tin → xin tả thêm hoặc gửi ảnh |
| `0.835 ≤ s₁ < 0.85` | UNCERTAIN | Nhận ra vùng bệnh nhưng chưa chắc |
| `s₁ ≥ 0.85` và gap ≥ 0.0025 | ACCEPT | Chốt bệnh Top-1 |
| `s₁ ≥ 0.85` nhưng gap < 0.0025 | AMBIGUOUS | Phân vân giữa Top-1 và Top-2 |

Ba trạng thái không phải ACCEPT dẫn tới **ba câu trả lời khác nhau** trong
`insufficientHint()` — vì người dùng xử lý chúng khác nhau: "chưa hiểu bạn tả gì"
≠ "nhận ra nhưng chưa chắc" ≠ "phân vân giữa hai bệnh cụ thể".

### Phân bố thực tế

| Trạng thái | Validation | Test |
|---|---|---|
| LOW_CONFIDENCE | 2 | 0 |
| UNCERTAIN | 3 | 6 |
| ACCEPT | 55 | 51 |
| AMBIGUOUS | 2 | 4 |

### Đo được: `t_low` không tách được gì trên dữ liệu hiện tại

`scripts/sweep-four-states.ts` quét **100 833** bộ `(t_low, t_high, m)`:

- macro-F1 tốt nhất của mô hình 4 trạng thái = **0.7618**, đúng **bằng** mô hình
  2 ngưỡng. Chênh lệch **+0.0000**.
- Bộ tối ưu tự chọn `t_low = 0.700` — thấp hơn cả điểm thấp nhất trong dữ liệu
  (0.831) → **vùng LOW_CONFIDENCE rỗng**, tức bộ quét tự vô hiệu hóa `t_low`.
- Ép `t_low = 0.835` (cao hơn điểm thấp nhất) thì F1 vẫn y nguyên.

**Vì sao:** dải điểm chỉ rộng 0.065, độ lệch chuẩn 0.0143. Chia dải đó làm 3 vùng
thì mỗi vùng ~0.02 — xấp xỉ đúng độ lệch chuẩn, tức là **cắt trên nhiễu chứ không
phải trên tín hiệu**.

Điều này **không** có nghĩa Bước 4 sai. Giá trị của nó nằm ở chỗ chia nhỏ nhóm
"không chốt" thành các **hành động** khác nhau, không phải ở chỗ chốt đúng nhiều
hơn — macro-F1 không đo được phần cải thiện đó vì cả 3 trạng thái đều quy về
"không chốt". Ngưỡng `t_low` vẫn giữ trong code: khi mô tả bệnh trong DB dày dặn
hơn và dữ liệu đo viết theo lời nông dân thật, dải điểm sẽ giãn ra và nó bắt đầu
có tác dụng — lúc đó chỉ cần đo lại, không phải viết thêm code.

---

## 7. Phân tích hạn chế — phần này quan trọng khi bảo vệ

Nếu cô hỏi *"sao chỉ 0.72, không cao hơn được à?"* thì đây là câu trả lời có số:

### a) Hai vùng điểm chồng lấn nhau

Đây là hạn chế **gốc**, và nó đến từ đặc thù lĩnh vực chứ không phải lỗi triển khai.

| | Dải điểm `s₁` | Trung bình |
|---|---|---|
| Bệnh có trong DB (validation) | 0.831 – 0.894 | **0.870** |
| Lớp `unknown` (validation) | 0.844 – 0.877 | **0.861** |
| Bệnh có trong DB (test) | 0.845 – 0.900 | **0.874** |
| Lớp `unknown` (test) | 0.843 – 0.877 | **0.858** |

Chênh lệch trung bình chỉ **0.010 – 0.015**, trên một dải rộng vỏn vẹn 0.06 (độ
lệch chuẩn 0.012 – 0.015). Và **62 % ca đúng bệnh nằm lọt trong dải điểm của lớp
`unknown`** (validation; test là 55 %) — hai phân bố chồng lên nhau hơn một nửa.

**Vì sao:** bệnh lúa được mô tả bằng một tập từ vựng **hữu hạn và hẹp** — vị trí
(lá / bẹ / cổ bông) × hình dạng (đốm / vệt / sọc) × màu (vàng / nâu / xám) × phân
bố (rải rác / liên kết). Mọi mô tả bệnh lúa, **kể cả bệnh ngoài danh mục**, đều
rơi vào cùng một vùng hẹp trong không gian embedding. Các ca `unknown` trong tập
đo cũng chính là bệnh lúa thật (khô vằn, vàng lùn, thối gốc…) — chúng *đúng là*
giống bệnh lúa, nên đạt điểm cao là hợp lý.

**Kết luận:** không tồn tại giá trị `t` nào tách được hai lớp. Đây là **giới hạn
của phương pháp một ngưỡng trên độ tương đồng cosine trong bài toán open-set**,
không phải vấn đề tinh chỉnh tham số. Mọi lựa chọn `t` chỉ là đánh đổi giữa "chốt
bừa" và "bỏ sót".

### b) Trần của mọi ngưỡng là 86.3 %

Trên tập test, bệnh đúng chỉ nằm ở **vị trí số một** trong 44/51 ca. Ngưỡng chỉ
quyết định *có chốt hay không*, nó **không sắp xếp lại thứ hạng**. 7 ca còn lại
không ngưỡng nào cứu được — muốn sửa phải sửa khâu chấm điểm hoặc mô tả bệnh
(xem mục 6.1: sửa mô tả Đạo ôn lá đã kéo con số này từ 77.4 % lên 88.7 % trên
validation).

### c) Cách biệt gần như bằng 0

Quét chọn `m = 0.0025`, tức gần như **tắt hẳn** điều kiện cách biệt. Đó là kết luận
từ dữ liệu chứ không phải giá trị mặc định: gap đo được ở hầu hết các ca chỉ
**0.0004–0.026**, kể cả ca tả đủ 4 chiều và đúng bệnh. Đặt `m` cao hơn thì số ca
đúng bị chặn oan **nhiều hơn** số ca sai chặn được → macro-F1 tụt.

**Nguyên nhân gốc:** tập dữ liệu hiện tại viết theo **văn phong tài liệu chuyên
môn** — câu dài, nhiều mệnh đề, kèm cả diễn tiến và hậu quả ("nếu nặng lá cháy khô
cây lúa lụi xuống") — giống hệt văn phong của chunk trong DB. Khi cả hai vế đều là
văn bản dài cùng một giọng, phép so vector đo được chủ yếu là *"cùng là mô tả bệnh
lúa"*, nên mọi cặp đều ~0.85 và thứ hạng sát nhau. Muốn gap có ích trở lại thì dữ
liệu đo phải viết theo **lời nông dân thật**: ngắn, mỗi chiều một ý — đó cũng chính
là thứ khâu trích slot LLM thật sự sinh ra khi chạy production.

### d) Thiếu tín hiệu nhận biết bệnh ngoài danh mục

Nhánh chẩn đoán **bằng ảnh** chặn được bệnh lạ nhờ hai tín hiệu riêng: *energy
score* và *khoảng cách đặc trưng* (`ml-service/app/ood.py`). Nhánh **văn bản** hiện
chỉ dựa vào mỗi điểm sàn, và số đo trên chứng minh điểm sàn không đủ: 6/10 ca
`unknown` của tập test bị chốt bừa, riêng 4 ca rơi vào Bạc lá (lớp này Precision
chỉ 0.615 — nó **hút** cả những ca không thuộc về nó).

Đây là hướng cải tiến tiếp theo, **không phải** việc tinh chỉnh ngưỡng.

---

## 8. Chạy lại

```bash
# Bước 1-3: chấm điểm + quét + chọn ngưỡng, trên validation
npx ts-node scripts/sweep-threshold.ts --split validation

# Bước 4: khóa ngưỡng, đo một lần trên test
npx ts-node scripts/eval-threshold.ts --t 0.85 --m 0.0025

# Sau khi sửa chunk trong DB thì phải chấm lại điểm (bỏ cache)
npx ts-node scripts/sweep-threshold.ts --split validation --rescore
```

### File trong thư mục này

| File | Là gì |
|---|---|
| `validation.csv` / `test.csv` | dữ liệu gán nhãn tay |
| `scored_*.json` | cache điểm đã chấm (xóa hoặc `--rescore` để chấm lại) |
| `threshold_results_validation.csv` | bảng 3 477 cặp (t, m) kèm P/R/F1 |
| `chart_data.json` | dữ liệu rút gọn cho biểu đồ |

---

## 9. Những chỗ dễ sai — đọc trước khi sửa

1. **Thang điểm.** `$vectorSearch` trả `(1+cos)/2`, không phải cosine thô. Mọi
   script `_measure-*` cũ trong `scripts/` in cosine thô — **đừng so trực tiếp**
   với `t = 0.85`. Kiểm tra nhanh: điểm in ra phải nằm quanh **[0.75, 0.95]**; thấy
   số quanh 0.5–0.8 là đang lẫn thang.

2. **Nhãn phải khớp `slug` trong DB.** Ban đầu file dùng `bac-la` nhưng DB là
   `bac-la-chay-bia-la` → cả lớp đó luôn sai, F1 = 0. Kiểm bằng
   `npx ts-node scripts/_dump-dim-slugs.ts`.

3. **Chiều để trống là hợp lệ.** `scoreDiseases` **bỏ qua** chiều trống chứ không
   tính 0 — "không nói" không có nghĩa là "không có", tính 0 sẽ phạt oan bệnh đúng.

4. **Số chiều nay là 4, không phải 5.** Chiều `giaiDoan` đã bỏ (07/08/2026) vì giai
   đoạn lúa là thông tin về **cây**, không phải về **vết bệnh**, nhiều bệnh cùng
   phát ở một giai đoạn nên nó kéo điểm sang bệnh sai. Mọi ngưỡng đo trước ngày đó
   tính trên trung bình 5 chiều → **không dùng lại được**.

5. **Đổi chunk trong DB là phải đo lại ngưỡng.** Điểm phụ thuộc nội dung chunk;
   sửa chunk xong mà giữ ngưỡng cũ là giữ một con số không còn căn cứ.
