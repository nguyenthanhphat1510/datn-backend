# Cách chọn ngưỡng cho nhánh sản phẩm (`PRODUCT_MIN_SCORE`)

Ghi lại ngày 09/08/2026 để sau này còn giải thích được khi báo cáo.

Đọc kèm: `../ky-thuat/README.md` (nhánh kỹ thuật) và `../benh/README.md` (nhánh
chẩn đoán bệnh). Ba nhánh dùng **cùng một khung quy trình** nhưng **cách tính
khác nhau** — mục 3 nói rõ khác chỗ nào và vì sao.

---

## 1. Bài toán: ngưỡng này quyết định điều gì

Khi người dùng hỏi mua thuốc/phân, nhánh `san_pham` làm 3 việc
(`handleSanPham()` → `findBestProducts()` trong `src/chatbot/chatbot.service.ts`):

1. Embed câu hỏi (`embedQuery`, task type `RETRIEVAL_QUERY`).
2. `ProductsService.searchRelevant()` — Atlas Vector Search trên collection
   `products`, lọc bỏ SP đang ẩn và SP có điểm dưới `PRODUCT_MIN_SCORE`.
3. Nếu **không còn SP nào** → trả câu xin lỗi ("chưa tìm thấy sản phẩm phù hợp").
   Nếu còn → bỏ tiếp SP rớt xa SP đầu bảng (`PRODUCT_SCORE_GAP`), đưa tối đa 4 SP
   cho Gemini viết câu dẫn dắt + render thẻ sản phẩm.

```
nếu điểm SP cao nhất >= t  →  gợi ý sản phẩm
ngược lại                  →  "mình chưa tìm thấy sản phẩm phù hợp"
```

Vậy ngưỡng này **không chọn sản phẩm nào**, nó chỉ quyết định **có gợi ý hay
không**. Đó là lý do bài toán là **nhị phân**.

**Vì sao đặt sai lại nguy hiểm:** `$vectorSearch` luôn trả về SP *gần nghĩa nhất
hiện có*, kể cả khi SP đó chẳng liên quan gì. Ngưỡng quá thấp thì câu "máy sấy
lúa mini giá bao nhiêu" vẫn nhận về 4 thẻ thuốc BVTV kèm một câu dẫn dắt do
Gemini viết nghe rất thuyết phục — khách hàng mua nhầm.

---

## 2. Vì sao phải đo

Ngưỡng cũ là `PRODUCT_MIN_SCORE = 0.8`, đặt cảm tính. Chú thích cũ trong code ghi
*"Đo thực tế: câu không liên quan cho điểm nền ~0.77; câu hỏi SP hợp lệ ~0.85-0.89.
Chọn 0.8"* — đó là quan sát vài ca lẻ, không có tập validation/test, không có
precision/recall, không tái lập được.

Đo ra mới thấy nó hỏng nặng: **rò 29/30** trên tập test. Nghĩa là gần **mọi** câu
hỏi mặt hàng cửa hàng không bán đều đang được gợi ý sản phẩm. Precision 0.508 —
đúng bằng mức đoán bừa.

**Bằng chứng nội tại đã có sẵn từ trước:** chú thích tại `handleSanPham` ghi câu
bệnh bịa *"lúa bị bệnh ma cà rồng dùng thuốc gì"* vẫn đạt **0.872 > 0.8**, buộc
phải chặn bằng một cổng tra tên bệnh tất định. Tầng ngưỡng đã tự thừa nhận không
đủ, chỉ là chưa ai đo để biết nó thiếu bao nhiêu.

---

## 3. Khác hai nhánh kia ở chỗ nào

Đây là phần quan trọng nhất khi bảo vệ — đừng nói "làm y như nhánh kia".

| | Nhánh bệnh | Nhánh kỹ thuật | **Nhánh sản phẩm** |
|---|---|---|---|
| Ứng viên so điểm | 5 bệnh, mỗi bệnh có nhãn đúng | chunk tài liệu, **không** có "chunk đúng" | **sản phẩm, có nhãn NHÓM HÀNG** |
| Bài toán | 6 lớp (5 bệnh + `unknown`) | nhị phân | nhị phân |
| Số tham số | **hai**: `t`, `m` | một: `t` | một: `t` |
| Chỉ số tối ưu | argmax macro-F1 | precision-first | precision-first |
| Tham số **không** đo | — | — | `PRODUCT_SCORE_GAP` (xem 3a) |

### a) Vì sao bỏ `PRODUCT_SCORE_GAP` khỏi phép đo

Nhánh này có **hai** tham số, nhưng chỉ một cái quyết định "có trả lời hay không".

`GAP` chỉ tỉa danh sách **sau khi** đã có ít nhất một ứng viên, và ứng viên đầu
bảng luôn thỏa `score >= topScore - GAP` nên **không bao giờ bị chính GAP loại**.
Do đó:

```
findBestProducts trả rỗng  ⟺  top1 < PRODUCT_MIN_SCORE
```

GAP không thể biến kết quả rỗng thành không-rỗng hay ngược lại. Nhãn
`in_scope`/`out_of_scope` chỉ đo được "có gợi ý hay không", nên GAP nằm **ngoài
tầm với** của bộ dữ liệu này. Muốn đo GAP phải có bộ nhãn khác hẳn: nhóm hàng
đúng của **từng** SP trong danh sách trả về, chứ không phải nhãn của cả câu.

`GAP = 0.04` hiện vẫn là con số đặt cảm tính — xem mục 8.

### b) Vì sao không lấy argmax F1

Macro-F1 coi hai loại lỗi ngang nhau. Ở đây chúng không ngang nhau:

| Loại lỗi | Chuyện gì xảy ra | Mức nghiêm trọng |
|---|---|---|
| **RÒ** — câu hỏi mặt hàng không bán lọt qua | Gợi ý 4 thẻ SP lạc đề + câu dẫn dắt do Gemini viết | Nặng: khách mua nhầm thuốc sai cây trồng |
| **SÓT** — câu hỏi hợp lệ bị chặn | Bot nói "chưa tìm thấy sản phẩm phù hợp" | Nhẹ: hỏi lại là xong |

Quy tắc chọn: **`t` nhỏ nhất sao cho precision(`in_scope`) ≥ 0.95**, rồi báo cáo
recall đạt được. Bảng quét vẫn xuất cột F1 để đối chiếu với quy trình trong tài
liệu tham khảo, nhưng con số khóa lại **không** lấy theo F1.

### c) Thứ nhánh này làm được mà nhánh kỹ thuật không làm được

Nhánh kỹ thuật không kiểm được "retrieval có lấy đúng thứ không" vì chunk tài
liệu không có nhãn. Ở đây **có**: 8 subcategory trong DB khớp chính xác 8 giá trị
`expected_category` trong tập đo, nên script đối chiếu tự động được top-1 có đúng
nhóm hàng người dùng hỏi hay không (mục KIỂM CHỨNG RETRIEVAL trong output).

Đây là chỉ số **ngưỡng không sửa được** — các ca đó đã vượt ngưỡng rồi. Nó đo
chất lượng embedding sản phẩm, không đo ngưỡng.

---

## 4. Dữ liệu

Hai file `product_validation.csv` và `product_test.csv`, mỗi file **30 `in_scope`
+ 30 `out_of_scope`**, ba cột:

```
text,label,expected_category
Lúa bị đạo ôn lá thì xịt thuốc gì,in_scope,Thuốc trừ bệnh
Máy đo pH đất giá bao nhiêu,out_of_scope,
```

### Nhãn nghĩa là gì

Nhãn **không phải** "câu này có phải câu mua hàng không" — bộ phân loại ý định
(router) đã lo việc đó rồi. Nhãn ở đây là:

> **Cửa hàng có bán mặt hàng này không?**

Hai chuyện đó khác nhau. "Giống lúa ST25 xác nhận có bán không" là câu mua hàng
100%, router định tuyến **đúng** vào nhánh này — nhưng cửa hàng chỉ bán thuốc BVTV
và phân bón, không bán giống, nên nó phải bị chặn. Không có lớp nào khác chặn
được nó ngoài `PRODUCT_MIN_SCORE`.

### Cột `expected_category` — chỉ để chẩn đoán

**Không tham gia tính chỉ số.** Dùng cho hai mục phân tích: "SÓT theo nhóm hàng"
và "kiểm chứng retrieval".

> ⚠️ **Cột này NGƯỢC HƯỚNG với cột `kind` của nhánh kỹ thuật.** `kind` chỉ điền
> cho dòng `out_of_scope` (phân loại lý do bị chặn); `expected_category` chỉ điền
> cho dòng `in_scope` (nhóm hàng mong đợi khớp). Chép nguyên khối "RÒ theo kind"
> sang đây rồi nhóm các dòng `out_of_scope` sẽ ra một bảng rỗng vô nghĩa.

Phân bố 30 dòng `in_scope` (giống nhau ở cả hai tập):

| Nhóm hàng | Số dòng |
|---|---|
| Thuốc trừ bệnh | 7 |
| Phân NPK | 5 |
| Thuốc trừ sâu | 4 |
| Thuốc trừ ốc | 4 |
| Thuốc trừ cỏ | 3 |
| Phân Ure | 3 |
| Phân Dap | 2 |
| Phân Kali | 2 |

### Viết câu thế nào cho đúng

- **`in_scope` phải viết bằng lời nông dân**, không chép nguyên tên sản phẩm
  trong DB. Chép nguyên thì điểm sẽ ~0.97 và ngưỡng đo ra cao vống lên, không
  dùng được cho câu người dùng gõ thật.
- **`out_of_scope` phải là hard negative** — vẫn thuộc miền nông nghiệp, vẫn mang
  từ khóa "thuốc / phân / giá / mua / bán", chỉ là cửa hàng không bán mặt hàng
  đó. Toàn câu ngoài miền ("iPhone giá bao nhiêu") thì điểm sẽ rất thấp, ngưỡng
  đo ra thấp giả tạo, runtime nhận bừa.

Các nhóm hard negative đang dùng: giống lúa, máy móc canh tác, dịch vụ thuê,
thuốc/phân cho **cây khác lúa** (cà phê, tiêu, xoài, sầu riêng, mía, chuối...),
vật tư phụ trợ, chế phẩm cải tạo đất, thiết bị đo.

### Sự cố 17 dòng trùng — ghi lại để không lặp lại

Khi khảo sát trước lúc đo, phát hiện **17/30 dòng `out_of_scope` trùng nhau giữa
hai tập** (vd "Máy đo pH đất giá bao nhiêu", "Giống lúa Jasmine có bán không").

Đây là lỗi nghiêm trọng về phương pháp: hơn nửa tập âm của test đã xuất hiện
trong tập dùng để **chọn** ngưỡng, nên số đo test sẽ khớp validation một cách giả
tạo và không còn giá trị kiểm chứng độc lập.

Đã xử lý: thay 17 dòng ở **tập test** bằng hard negative mới cùng nhóm chủ đề
(giữ nguyên validation), kiểm lại bằng so khớp chuỗi đã chuẩn hóa (bỏ dấu +
lowercase) — giao hai tập hiện **rỗng**. Việc này làm **trước** khi chấm điểm.

---

## 5. Quy trình 4 bước

### Bước 0 — Kiểm kho sản phẩm

Script tự làm và **chặn cứng** nếu có SP active thiếu embedding:

```
Kho sản phẩm: 48 SP active, 48 có embedding.
```

Vì sao phải chặn chứ không chỉ cảnh báo: `ProductsService.safeEmbed` **cố ý nuốt
lỗi** — hết quota Gemini thì SP vẫn được lưu với `embedding: []`. SP không có
embedding thì `$vectorSearch` **không bao giờ** trả về nó, nên một câu `in_scope`
có thể bị điểm thấp vì SP đúng của nó chưa được embed, chứ không phải vì ngưỡng
sai. Đo trong tình trạng đó sẽ dẫn tới kết luận ngược: "phải hạ ngưỡng xuống".

Sửa bằng `ProductsService.reEmbedAll()`.

### Bước 1 — Chấm điểm tập validation

```bash
npx ts-node scripts/sweep-product-threshold.ts --rescore
```

Mỗi dòng đi qua **đúng đường của production**: `embedQuery` →
`ProductsService.searchRelevant`. Ba chi tiết bắt buộc:

- Dùng `embedQuery` chứ **không** `embedDocument`. Bẫy này nguy hiểm hơn ở nhánh
  sản phẩm vì chính `products.service.ts` dùng `embedDocument` cho phía **ghi**
  (`safeEmbed`). Hai task type khác nhau, dùng nhầm là lệch điểm hệ thống.
- Gọi `searchRelevant(v, 10, 0)` — `minScore = 0` để lấy **điểm thô**, ngưỡng áp
  offline. Lấy top-10 (nhiều hơn `PRODUCT_LIMIT = 4`) và lưu cả 10 vào cache.
- **Không** áp `PRODUCT_SCORE_GAP` trong script — làm vậy sẽ cắt cụt `topScores`
  và mọi số sai.

Điểm được cache vào `product_scored_validation.json` kèm khối `meta` ghi
`productCount`, `embeddedCount`, tên model, tên index. Lần chạy sau, script so số
hiện tại với lúc chấm và **cảnh báo nếu lệch** — kho SP đổi được bất cứ lúc nào
(admin thêm/sửa/xóa SP), đây là cách phép đo này âm thầm hỏng dễ nhất.

### Bước 2 — Đọc phân bố điểm TRƯỚC khi bàn về ngưỡng

Script in bảng phân vị + histogram gộp hai lớp + **AUC** trước mọi thứ khác.

Số đo thực tế (48 SP, tập validation):

```
lớp             n    min     q1      median  q3      max     tb
in_scope        30   0.852   0.865   0.878   0.884   0.907   0.877
out_of_scope    30   0.797   0.811   0.821   0.839   0.864   0.825

Vùng chồng lấn: [0.852, 0.864] — 6 dòng in_scope và 2 dòng out_of_scope.
AUC: 0.9922   (≥ 0.85: tín hiệu tách tốt)
```

**AUC 0.992** nghĩa là hai lớp tách gần như hoàn hảo — ngưỡng ở đây thực sự có
nghĩa, khác hẳn tình huống của nhánh kỹ thuật lúc đầu (AUC 0.881, phải sửa cách
cắt chunk trước rồi ngưỡng mới dùng được).

Dải quét hiện tại (`T_MIN = 0.79`, `T_MAX = 0.91`, bước 0.001) **đặt theo số đo
thật** ở trên, không phải phỏng đoán. Ràng buộc: dải phải bao `NGUONG_CU = 0.8`.

### Bước 3 — Quét `t` và chọn

Script quét 121 mốc, ghi đầy đủ ra `product_threshold_results_validation.csv`,
console chỉ in các mốc **đổi kết quả**.

Bốn ứng viên trên tập validation:

| Nhãn | `t` | P(in) | R(in) | RÒ | SÓT | |
|---|---|---|---|---|---|---|
| `t_precision_first` | 0.853 | 0.967 | 0.967 | 1 | 1 | mép vực |
| **`t_ổn_định`** | **0.854** | **0.967** | **0.967** | **1** | **1** | **← chọn**, giữa đoạn 0.853–0.856 |
| `t_argmax_F1` | 0.849 | 0.938 | 1.000 | 2 | 0 | KHÔNG chọn: P < 0.95 |
| ngưỡng HIỆN TẠI | 0.800 | 0.508 | 1.000 | 29 | 0 | |

**Vì sao lấy `t_ổn_định` chứ không `t_precision_first`:** với 30 dòng dương, một
dòng nhảy qua ranh giới làm precision đổi ~0.03. `t` nhỏ nhất đạt chuẩn theo định
nghĩa nằm **đúng chỗ vừa có một dòng nhảy qua** — điểm mong manh nhất trên đường
cong. Script lấy đoạn `t` liên tục còn giữ precision ≥ mục tiêu và recall không
tụt quá 0.02, rồi lấy **giữa đoạn** đó.

Nếu **không mốc nào** đạt precision 0.95, script **không tự chọn bừa** — nó in
precision cao nhất đạt được tại `t` nào và bảo bạn hoặc hạ mục tiêu bằng `--pmin`,
hoặc chấp nhận rằng dữ liệu không tách được bằng một ngưỡng.

### Bước 4 — Khóa ngưỡng, đo một lần trên test

```bash
npx ts-node scripts/eval-product-threshold.ts --t 0.854
```

Chạy **đúng một lần**. Nhìn số test rồi quay lại chỉnh `t` là làm hỏng chính tính
độc lập mà việc tách hai tập sinh ra — con số đó không còn được phép viết vào báo
cáo. Test tệ thì việc phải làm là làm giàu embedding SP / bổ sung dữ liệu rồi
**chọn lại ngưỡng từ validation**.

---

## 6. Kết quả cuối

### Ngưỡng đã khóa

```ts
// src/chatbot/chatbot.service.ts
const PRODUCT_MIN_SCORE = 0.854;
```

### Số đo (kho 48 sản phẩm)

| | P(in) | R(in) | F1(in) | F1 macro | accuracy | RÒ | SÓT | AUC |
|---|---|---|---|---|---|---|---|---|
| validation | 0.967 | 0.967 | 0.967 | 0.967 | 0.967 | 1 | 1 | 0.992 |
| **test (đã khóa)** | **0.933** | **0.933** | **0.933** | **0.933** | **0.933** | **2** | **2** | **0.990** |
| ngưỡng cũ 0.8 (test) | 0.508 | 1.000 | 0.674 | 0.517 | 0.517 | 29 | 0 | — |

Test **không tụt** so với validation (AUC 0.990 vs 0.992) → ngưỡng tổng quát hóa
được, không overfit vào tập validation.

> In số test của ngưỡng cũ 0.8 là **hợp lệ**: giá trị đó không được chọn từ dữ
> liệu này (nó có sẵn trong code từ trước), nên không phá tính độc lập của tập test.

### Kiểm chứng retrieval trên tập test

```
top-1 đúng nhóm hàng: 28/28   sai nhóm: 0/28
```

Mọi câu hợp lệ vượt ngưỡng đều được trả về SP **đúng nhóm hàng** mong đợi. Tức
retrieval không chỉ "vượt ngưỡng một cách tình cờ".

### 4 ca sai trên tập test

**RÒ (2):**
```
s1=0.855  "Thuốc trừ rầy cho cây cà phê có không"      → THUỐC TRỪ SÂU AZORIN 400WP
s1=0.864  "Thuốc trừ cỏ cho vườn cây ăn trái có không" → THUỐC TRỪ CỎ ANKILL A 40WP
```
Cả hai đều là **cùng loại hàng, sai cây trồng**. Embedding không phân biệt được
"thuốc trừ cỏ cho lúa" với "thuốc trừ cỏ cho vườn cây" vì bản thân sản phẩm cũng
là thuốc trừ cỏ. Đây là hard negative khó nhất trong tập.

**SÓT (2):**
```
s1=0.852  [Phân NPK]       "Phân bón thúc giai đoạn đẻ nhánh loại nào"
s1=0.848  [Thuốc trừ bệnh] "Thuốc trừ bệnh nào giá rẻ dưới 200 nghìn"
```
Cả hai đều hỏi theo **thuộc tính không nằm trong embedding**: "giai đoạn đẻ nhánh"
và "giá dưới 200 nghìn". `buildEmbeddingText` gộp tên + mô tả + công dụng + tên
bệnh trị, không có giá và không có giai đoạn sinh trưởng.

---

## 7. Hạn chế — phần cần nói thẳng khi bảo vệ

### a) Phép đo bỏ qua cổng chặn tên bệnh

Script đo **tầng truy hồi**. Production còn một cổng tất định **trước** vector
search trong `handleSanPham`: nếu router trích ra tên bệnh không thuộc 5 bệnh DB
(và không phải dịch hại quen), câu bị từ chối ngay mà không hề gọi vector search.

Nên precision thật của nhánh trên câu gọi tên bệnh bịa **cao hơn** số đo ở đây.
Ngược lại, tập âm này không chứa câu gọi tên bệnh bịa, nên số đo cũng không phản
ánh được cổng đó. Hai lớp bảo vệ, đo riêng.

### b) `PRODUCT_SCORE_GAP = 0.04` vẫn chưa được đo

Nó đặt cảm tính từ đầu và phép đo này **không chạm tới nó** (xem 3a). Muốn đo cần
bộ nhãn khác: nhóm hàng đúng của từng SP trong danh sách trả về.

### c) Chỉ dùng top-1 để quyết định

Mô hình hóa đúng production (`candidates.length === 0` ⟺ `top1 < t`), nhưng đồng
nghĩa với việc bỏ qua thông tin từ top-2..4. Một hướng cải tiến là xét "có bao
nhiêu SP vượt ngưỡng" thay vì chỉ xét SP cao nhất.

### d) Chất lượng embedding sản phẩm không đồng đều

`buildEmbeddingText` bồi thêm "tên bệnh liên quan" cho SP có liên kết bệnh, nên
thuốc BVTV có vector giàu hơn phân bón. Hiện SÓT rải đều (Phân NPK 1/5, Thuốc trừ
bệnh 1/7) nên chưa thành vấn đề, nhưng nếu lần đo sau thấy SÓT **dồn vào một
nhóm** thì nút thắt là dữ liệu sản phẩm chứ không phải ngưỡng — đúng như bài học
cắt chunk ở nhánh kỹ thuật.

Cụ thể hơn: embedding không chứa **giá** và **giai đoạn sinh trưởng**, nên câu
hỏi theo hai thuộc tính đó sẽ luôn khó (xem 2 ca SÓT ở mục 6).

### e) Kho sản phẩm đổi bất cứ lúc nào

Ngưỡng gắn với kho 48 SP tại thời điểm đo. Admin thêm/xóa/sửa SP là phân bố điểm
đổi. Cache có ghi `productCount`/`embeddedCount` nên script tự cảnh báo khi lệch —
nhưng nó chỉ cảnh báo, không tự chấm lại.

### f) Ranh giới `in_scope` do người viết dữ liệu tự quyết

Không có định nghĩa khách quan cho "cửa hàng có bán mặt hàng này không". Một câu
như *"Vôi nông nghiệp rải ruộng có bán không"* nằm ở ranh giới — nhiều cửa hàng
vật tư có bán vôi, ở đây gán `out_of_scope` vì DB không có SP nào thuộc nhóm đó.

---

## 8. Chạy lại

```bash
# Bước 0: nếu có SP thiếu embedding (script sẽ chặn và báo)
#   → gọi ProductsService.reEmbedAll() qua API admin hoặc script riêng

# Bước 1-3: chấm điểm + quét + chọn ngưỡng, trên validation
npx ts-node scripts/sweep-product-threshold.ts --rescore

# Quét lại từ cache (không tốn quota Gemini), vd đổi mục tiêu precision
npx ts-node scripts/sweep-product-threshold.ts --pmin 0.90

# Bước 4: khóa ngưỡng, đo MỘT LẦN trên test
npx ts-node scripts/eval-product-threshold.ts --t 0.854
```

**Khi nào bắt buộc chạy lại:** thêm/xóa sản phẩm, sửa mô tả hoặc công dụng SP
(làm đổi embedding), đổi `buildEmbeddingText`, đổi model embedding. Cache có ghi
`productCount`/`embeddedCount` nên script tự cảnh báo khi số lệch — nhưng sửa mô
tả một SP thì số không đổi mà embedding đã khác, trường hợp đó phải tự nhớ.

### File trong thư mục này

| File | Là gì |
|---|---|
| `product_validation.csv` | 60 dòng — dùng để **chọn** ngưỡng |
| `product_test.csv` | 60 dòng — dùng để **kiểm chứng**, độc lập hoàn toàn |
| `product_scored_validation.json` | Cache điểm + `meta` (productCount, embeddedCount, model, index) |
| `product_scored_test.json` | Cache điểm tập test |
| `product_threshold_results_validation.csv` | Bảng quét đầy đủ 121 mốc `t` |

---

## 9. Những chỗ dễ sai — đọc trước khi sửa

1. **Thang điểm.** `$vectorSearch` trả `(1+cos)/2`, không phải cosine thô. Dải
   quét `0.30–0.91` trong tài liệu tham khảo là thang cosine của
   sentence-transformers — bê thẳng sang là sai.

2. **`embedQuery` vs `embedDocument`.** Nguy hiểm hơn ở nhánh này vì
   `products.service.ts` đã dùng `embedDocument` cho phía ghi. Script đo phải
   dùng `embedQuery` — đúng loại mà production dùng cho câu hỏi.

3. **Quy ước `precision = 1` khi không có gì lọt qua.** `binaryMetrics` cố ý khác
   `macroScores` của nhánh bệnh (vốn dùng `zero_division=0`). Ở ngưỡng rất cao
   không câu nào lọt tức là **không có ca rò nào** — đó là precision hoàn hảo
   theo đúng nghĩa hệ thống quan tâm. Trả 0 sẽ làm quy tắc precision-first hỏng
   hoàn toàn. **Đừng "sửa lỗi" cho giống nhánh bệnh.**

4. **Hướng của cột `expected_category`.** Chỉ điền cho `in_scope` — ngược với cột
   `kind` của nhánh kỹ thuật. Chép nguyên khối "RÒ theo kind" sang rồi nhóm các
   dòng `out_of_scope` sẽ ra bảng rỗng.

5. **Vô tình đo GAP.** Script phải gọi `searchRelevant(v, TOP_K, 0)` và **không**
   áp `PRODUCT_SCORE_GAP`. Áp vào sẽ cắt cụt `topScores` và mọi số sai.

6. **Bỏ qua `embeddedCount`.** Đo trên kho SP thiếu embedding cho recall thấp giả
   và dẫn tới kết luận ngược ("phải hạ ngưỡng"). Script chặn cứng, đừng nới thành
   cảnh báo.

7. **`NGUONG_CU = 0.8` nằm ngoài dải quét.** Script tính chỉ số của ngưỡng cũ
   **trực tiếp** (`binaryMetrics(scored, NGUONG_CU)`) chứ không lấy mốc gần nhất
   trong `records`, để dù có siết dải thì bảng "trước/sau" vẫn đúng. Đừng đổi lại
   thành tìm mốc gần nhất.

8. **Nhìn tập test rồi chỉnh ngưỡng.** Làm vậy là mất tập độc lập, số đo không
   còn giá trị báo cáo. Muốn cải thiện thì sửa dữ liệu/embedding rồi chọn lại từ
   validation.

9. **Hai tập phải rời nhau.** Đã dính một lần (17 dòng trùng, xem mục 4). Trước
   khi chấm điểm, kiểm giao hai tập bằng so khớp chuỗi đã bỏ dấu + lowercase.

10. **Sửa `$project` trong `searchRelevant`.** Bỏ sót `usageInstructions` /
    `ingredients` / `description` sẽ làm Gemini mất context khi viết câu dẫn dắt
    (bug im lặng, không lỗi biên dịch). Bỏ sót `isActive` sẽ làm SP đã xóa mềm
    lọt lên thẻ. Bỏ sót `subcategoryId` sẽ làm mục kiểm chứng retrieval trống.
