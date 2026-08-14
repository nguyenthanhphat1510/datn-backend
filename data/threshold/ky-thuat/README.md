# Cách chọn ngưỡng cho nhánh kỹ thuật canh tác (`TECHNIQUE_MIN_SCORE`)

Ghi lại ngày 08/08/2026 để sau này còn giải thích được khi báo cáo.

Đọc kèm: `../benh/README.md` (ngưỡng nhánh chẩn đoán bệnh). Hai nhánh dùng
**cùng một khung quy trình** nhưng **cách tính khác nhau** — mục 3 nói rõ khác
chỗ nào và vì sao.

---

## 1. Bài toán: ngưỡng này quyết định điều gì

Khi người dùng hỏi một câu kỹ thuật canh tác, nhánh `ky_thuat` làm 3 việc
(`handleKyThuat()` trong `src/chatbot/chatbot.service.ts`):

1. Embed câu hỏi (`embedQuery`, task type `RETRIEVAL_QUERY`).
2. Atlas Vector Search tìm các đoạn tài liệu gần nghĩa nhất trong
   collection `technique_chunks`, lọc bỏ đoạn có điểm dưới `TECHNIQUE_MIN_SCORE`.
3. Nếu **không còn đoạn nào** → trả câu từ chối (`kyThuatFallbackReply`).
   Nếu còn → đưa 3 đoạn cao điểm nhất cho Gemini soạn câu trả lời.

```
nếu điểm đoạn cao nhất >= t  →  trả lời từ tài liệu
ngược lại                     →  "mình chưa có tài liệu phù hợp"
```

Vậy ngưỡng này **không chọn câu trả lời nào**, nó chỉ quyết định
**có trả lời hay không**. Đó là lý do bài toán là **nhị phân**.

**Vì sao đặt sai lại nguy hiểm:** `searchRelevant` luôn trả về đoạn *gần nghĩa
nhất hiện có*, kể cả khi đoạn đó chẳng liên quan gì. Ngưỡng quá thấp thì một câu
hỏi ngoài phạm vi tài liệu vẫn nhận được 3 đoạn lạc đề, Gemini cầm 3 đoạn đó
soạn ra một câu trả lời nghe rất thuyết phục — và nông dân làm theo.

---

## 2. Vì sao phải đo

Ngưỡng cũ là `TECHNIQUE_MIN_SCORE = 0.7`, đặt cảm tính. Chú thích trong code tự
ghi *"Tinh chỉnh sau khi đo score thực tế"* — tức là chưa từng đo.

Đo ra mới thấy nó hỏng nặng: **rò 30/30** trên tập test. Nghĩa là **mọi** câu
hỏi ngoài phạm vi tài liệu đều đang được trả lời. Precision 0.500 — đúng bằng
mức đoán bừa.

Nguyên nhân là một nhầm lẫn về **thang điểm**: chú thích cũ gọi 0.7 là "ngưỡng
cosine", nhưng `$vectorSearch` của Atlas trả `$meta: 'vectorSearchScore'` =
`(1+cos)/2`, không phải cosine thô. Nên 0.7 trên thang đó tương đương
**cosine ≈ 0.4** — thấp đến mức nhận tất.

> Đây cũng là cái bẫy đã gặp ở nhánh bệnh. Quét trên thang nào thì phải khóa
> ngưỡng và chạy runtime **đúng thang đó**.

---

## 3. Khác nhánh chẩn đoán bệnh ở chỗ nào

Đây là phần quan trọng nhất khi bảo vệ — đừng nói "làm y như nhánh kia".

| | Nhánh bệnh (`../benh/`) | Nhánh kỹ thuật (thư mục này) |
|---|---|---|
| Ứng viên so điểm | 5 bệnh, mỗi bệnh có nhãn đúng | **chunk tài liệu**, không có "chunk đúng" |
| Bài toán | phân 6 lớp (5 bệnh + `unknown`) | **nhị phân** `in_scope` / `out_of_scope` |
| Số tham số | **hai**: `t` và `m` (cách biệt) | **một**: chỉ `t` |
| Chỉ số tối ưu | argmax macro-F1 | **precision-first** |

### a) Vì sao bỏ cách biệt `m`

Ở nhánh bệnh, `m` bắt hệ thống hỏi thêm khi hai bệnh điểm sát nhau — vì đó là
dấu hiệu đang phân vân giữa hai chẩn đoán.

Ở đây thì không. Các chunk được cắt từ **cùng một tài liệu** và còn chồng lấn
60 ký tự với nhau, nên hai chunk liền kề gần như luôn có điểm sát nhau. Cách
biệt `top1 − top2` ở đây phản ánh **cách cắt chunk**, chứ không phản ánh
**câu hỏi có nằm trong phạm vi tài liệu hay không**. Dùng nó làm tín hiệu là
đo nhầm thứ.

### b) Vì sao không lấy argmax F1

Macro-F1 coi hai loại lỗi ngang nhau. Ở đây chúng không ngang nhau:

| Loại lỗi | Chuyện gì xảy ra | Mức nghiêm trọng |
|---|---|---|
| **RÒ** — câu ngoài phạm vi lọt qua | Gemini nhận 3 đoạn lạc đề rồi **bịa** ra câu trả lời kỹ thuật | Nặng: nông dân tin và làm theo |
| **SÓT** — câu đúng phạm vi bị chặn | Bot nói "mình chưa có tài liệu phù hợp" | Nhẹ: hỏi lại là xong |

Nên quy tắc chọn là: **`t` nhỏ nhất sao cho precision(`in_scope`) ≥ 0.95**, rồi
báo cáo recall đạt được ở mức đó. Bảng quét vẫn xuất cột F1 để đối chiếu với
quy trình trong tài liệu tham khảo, nhưng con số khóa lại **không** lấy theo F1.

---

## 4. Dữ liệu

Hai file `tech_validation.csv` và `tech_test.csv`, mỗi file **30 `in_scope` +
30 `out_of_scope`**, ba cột:

```
text,label,kind
Bón thúc lần 2 gồm phân gì,in_scope,
Diệt ốc bươu vàng bằng cách nào,out_of_scope,khong_co_trong_tai_lieu
```

### Nhãn nghĩa là gì

Nhãn **không phải** "câu này có phải câu kỹ thuật canh tác không" — bộ phân loại
ý định (router) đã lo việc đó rồi. Nhãn ở đây là:

> **Câu này có trả lời được từ tài liệu đã nạp hay không?**

Hai chuyện đó khác nhau. "Giống lúa nào chịu mặn tốt" là câu kỹ thuật canh tác
100%, router định tuyến **đúng** vào nhánh này — nhưng tài liệu đã nạp không có
mục nào về đất mặn, nên nó phải bị chặn. Không có lớp nào khác chặn được nó
ngoài `TECHNIQUE_MIN_SCORE`.

### Cột `kind` — chỉ để chẩn đoán

`kind` phân loại lý do một câu là `out_of_scope`. **Không tham gia tính chỉ số**,
chỉ dùng để đọc phần phân tích lỗi (rò thuộc loại nào).

| `kind` | Nghĩa | Có trong tập hiện tại |
|---|---|---|
| `khong_co_trong_tai_lieu` | Đúng miền lúa, nhưng tài liệu không đề cập | 30/30 |
| `router_nham` | Câu triệu chứng/sản phẩm bị định tuyến nhầm sang đây | 0 |
| `ngoai_mien` | Ngoài hẳn nông nghiệp (thời tiết, giờ mở cửa) | 0 |

Không tách `router_nham` thành lớp riêng vì xét từ góc nhìn của `searchRelevant`,
nó cần **cùng một hành động** với `khong_co_trong_tai_lieu`: chặn lại.

### Viết câu thế nào cho đúng

- **`in_scope` phải viết bằng lời nông dân**, không chép câu trong tài liệu.
  Tài liệu viết *"Bón thúc lần 2 (18-22 ngày sau sạ): 40% N + 40% K2O"*; nếu ghi
  y nguyên câu đó làm dữ liệu thì điểm sẽ ~0.97 và ngưỡng đo ra cao vống lên,
  không dùng được cho câu người dùng gõ thật.
- **`out_of_scope` phải là hard negative** — câu *gần giống mà sai*. Toàn câu
  chào hỏi thì điểm sẽ rất thấp, ngưỡng đo ra thấp giả tạo, runtime nhận bừa.
  Cách viết: mở tài liệu ra, liệt kê những mục **không có** trong đó, rồi hỏi về
  đúng những mục ấy.

---

## 5. Quy trình 4 bước

### Bước 1 — Chấm điểm tập validation

```bash
npx ts-node scripts/sweep-tech-threshold.ts --rescore
```

Mỗi dòng đi qua **đúng đường của production**: `embedQuery` → `searchRelevant`.
Hai chi tiết bắt buộc:

- Dùng `embedQuery` chứ **không** `embedDocument`. Gemini phân biệt task type;
  dùng nhầm loại sẽ làm điểm lệch một cách hệ thống.
- Gọi `searchRelevant(v, 10, 0)` — `minScore = 0` để lấy **điểm thô**, ngưỡng áp
  offline. Lấy top-10 (nhiều hơn `TECHNIQUE_LIMIT = 3`) và lưu cả 10 vào cache,
  để quét lại hoặc đổi `TECHNIQUE_LIMIT` mà không phải gọi Gemini lần nữa.

Điểm được cache vào `tech_scored_validation.json` kèm khối `meta` ghi
`chunkCount`, tên model, tên index. Lần chạy sau, script so số chunk hiện tại
với lúc chấm và **cảnh báo nếu lệch** — vì kho chunk đổi được bất cứ lúc nào
(admin nạp tài liệu mới), đây là cách phép đo này âm thầm hỏng dễ nhất.

### Bước 2 — Đọc phân bố điểm TRƯỚC khi bàn về ngưỡng

Script in bảng phân vị + histogram gộp hai lớp + **AUC** trước mọi thứ khác.
Đây không phải phần trang trí:

- **Histogram** cho thấy ngay hai lớp có tách được không.
- **AUC** = xác suất một câu `in_scope` được điểm cao hơn một câu `out_of_scope`.
  Là số duy nhất **không phụ thuộc ngưỡng**. AUC ≈ 0.5 nghĩa là không ngưỡng nào
  cứu được, và kết luận đúng lúc đó là phải sửa dữ liệu chứ không phải dò số.
- Nhìn phân bố mới đặt được dải quét. Dải hiện tại (0.79–0.93 bước 0.001) là
  **đặt theo số đo thật**, không phải phỏng đoán.

### Bước 3 — Quét `t` và chọn

Script quét 141 mốc, ghi đầy đủ ra `tech_threshold_results_validation.csv`,
console chỉ in các mốc **đổi kết quả** (gộp dải `t` cho cùng confusion) — in hết
141 dòng sẽ chôn mất câu trả lời.

Rồi in 4 ứng viên để so:

| Nhãn | Nghĩa |
|---|---|
| `t_precision_first` | `t` nhỏ nhất đạt precision ≥ 0.95 |
| `t_ổn_định` | **← chọn cái này**, trung điểm cao nguyên |
| `t_argmax_F1` | Chỉ để đối chiếu với tài liệu tham khảo |
| `ngưỡng HIỆN TẠI` | Để làm bảng "trước/sau" |

**Vì sao lấy `t_ổn_định` chứ không `t_precision_first`:** với 30 dòng dương, một
dòng nhảy qua ranh giới làm precision đổi ~0.03. `t` nhỏ nhất đạt chuẩn theo
định nghĩa nằm **đúng chỗ vừa có một dòng nhảy qua** — điểm mong manh nhất trên
đường cong. Script lấy đoạn `t` liên tục còn giữ precision ≥ mục tiêu và recall
không tụt quá 0.02, rồi lấy **giữa đoạn** đó. (Chính tài liệu tham khảo cũng
khuyến nghị "ưu tiên ngưỡng ổn định" thay vì chênh lệch ở chữ số thứ ba.)

Nếu **không mốc nào** đạt precision 0.95, script **không tự chọn bừa** — nó in
precision cao nhất đạt được tại `t` nào và bảo bạn hoặc hạ mục tiêu bằng
`--pmin`, hoặc chấp nhận rằng dữ liệu không tách được bằng một ngưỡng.

### Bước 4 — Khóa ngưỡng, đo một lần trên test

```bash
npx ts-node scripts/eval-tech-threshold.ts --t 0.865
```

Chạy **đúng một lần**. Nhìn số test rồi quay lại chỉnh `t` là làm hỏng chính tính
độc lập mà việc tách hai tập sinh ra — con số đó không còn được phép viết vào
báo cáo. Test tệ thì việc phải làm là sửa dữ liệu/chunk rồi **chọn lại ngưỡng
từ validation**.

---

## 6. Chuyện quan trọng nhất: nút thắt không phải ngưỡng

Lần quét đầu tiên (kho **15 chunk × 800 ký tự**) cho kết quả bế tắc:

| `t` | Precision | Recall | Ghi chú |
|---|---|---|---|
| 0.871 | 1.000 | **0.433** | Sạch rò nhưng chặn 17/30 câu hợp lệ |
| 0.847 | 0.744 | 0.967 | Giữ recall nhưng rò 10/30 |

Không có điểm cắt nào vừa sạch vừa dùng được. AUC 0.881 — tách được, nhưng chồng
lấn ngay tại vùng đông đúc nhất.

**Nhìn vào ca sai mới thấy nguyên nhân.** Câu *"Bón thúc lần 2 gồm phân gì"* —
rõ ràng `in_scope`, tài liệu chắc chắn có — chỉ được **0.861**, thấp hơn nhiều
câu `out_of_scope`. Soi kho chunk thì ra ba lỗi trong cách cắt:

1. **Chunk chặt ngang giữa từ.** Cách cũ dùng `para.slice(i, i + 800)` nên sinh
   ra chunk mở đầu bằng mảnh cụt: `"p canh tác và sinh học..."`,
   `"kg N, 50-60 kg P2O5..."`. Embedding của đoạn mở đầu bằng từ cụt bị nhiễu nặng.
2. **Chunk rác 64–100 ký tự.** 3/15 chunk chỉ chứa *phần chồng lấp* của chunk
   trước, không có nội dung mới — nhưng vẫn được embed và vẫn cạnh tranh trong
   vector search.
3. **Mỗi chunk 800 ký tự gộp 4–5 chủ đề.** Một chunk chứa cả nguyên tắc bón phân,
   phân hữu cơ, *và* vôi. Câu hỏi cụ thể về vôi phải cạnh tranh với 3 chủ đề khác
   trong cùng một vector → bị pha loãng.

### Sửa cách cắt chunk

Trong `src/techniques/techniques.service.ts`:

- `CHUNK_SIZE` 800 → **350** (~ một mục con, gói **một** ý)
- `CHUNK_OVERLAP` 100 → **60**
- Thêm `MIN_CHUNK_SIZE = 80` — bỏ chunk chỉ chứa phần chồng lấp
- Viết lại `chunk()`: cắt theo **ranh giới ngữ nghĩa** (mục đánh số `1.4.`, gạch
  đầu dòng `-` / `•`, rồi mới đến câu) thay vì cắt cứng theo số ký tự; các chỗ
  buộc phải cắt thì cắt ở **ranh giới từ**

Kết quả: 15 → **34 chunk**, trung bình 288 ký tự, không còn chunk rác, không còn
chunk mở đầu bằng từ cụt.

### Trước / sau (cùng quy tắc precision-first)

| | 15 chunk (800 ký tự) | 34 chunk (350 ký tự) |
|---|---|---|
| AUC | 0.881 | **0.963** |
| `t` chọn được | 0.871 | 0.865 |
| Precision | 1.000 | 1.000 |
| **Recall** | **0.433** | **0.867** |
| F1(`in_scope`) | 0.605 | **0.929** |
| Số câu hợp lệ bị chặn | 17/30 | **4/30** |

**Bài học để nói khi bảo vệ:** khi hai lớp không tách được, dò ngưỡng chỉ là chọn
cái ít tệ nhất. Phải sửa chất lượng truy hồi trước, rồi ngưỡng mới có nghĩa. Dấu
hiệu nhận biết là `t_argmax_F1` **trùng** `t_ổn_định` sau khi sửa — precision-first
và argmax-F1 đồng thuận, tức không còn phải đánh đổi.

---

## 7. Kết quả cuối

### Ngưỡng đã khóa

```ts
// src/chatbot/chatbot.service.ts
const TECHNIQUE_MIN_SCORE = 0.865;
```

### Số đo (kho 34 chunk)

| | P(in) | R(in) | F1(in) | F1 macro | accuracy | RÒ | SÓT |
|---|---|---|---|---|---|---|---|
| validation | 1.000 | 0.867 | 0.929 | 0.933 | 0.933 | 0 | 4 |
| **test (đã khóa)** | **1.000** | **0.900** | **0.947** | **0.950** | **0.950** | **0** | **3** |
| ngưỡng cũ 0.7 (test) | 0.500 | 1.000 | 0.667 | 0.333 | 0.500 | 30 | 0 |

Test **không tụt** so với validation (AUC test 0.983 vs validation 0.963) →
ngưỡng tổng quát hóa được, không overfit vào tập validation.

> In số test của ngưỡng cũ 0.7 là **hợp lệ**: giá trị đó không được chọn từ dữ
> liệu này (nó có sẵn trong code từ trước), nên không phá tính độc lập của tập test.

### 3 ca sót trên tập test

```
s1=0.853  "Làm đất bằng máy có tỷ lệ áp dụng bao nhiêu"
s1=0.845  "Mực nước ngập tối đa khi đưa nước vào là bao nhiêu"
s1=0.863  "Máy gặt đập liên hợp áp dụng tỷ lệ bao nhiêu"
```

Cả ba đều là câu hỏi **một con số nằm lẫn trong một đoạn dài** ("Tỷ lệ áp dụng
cơ giới hóa 100%"). Chunk chứa nó nói về nhiều thứ khác nữa nên điểm không đủ
cao. Đây là dạng lỗi còn lại sau khi đã cắt nhỏ chunk — muốn sửa tiếp thì phải
cắt theo từng gạch đầu dòng, nhưng khi đó chunk quá ngắn lại mất ngữ cảnh.

---

## 8. Hạn chế — phần cần nói thẳng khi bảo vệ

### a) Tập âm chỉ có một loại hard negative

Cả 60 dòng `out_of_scope` đều là `khong_co_trong_tai_lieu`. Chưa có dòng nào
thuộc `router_nham` hay `ngoai_mien`.

Điều này **không làm số đo bị thổi phồng** — ngược lại,
`khong_co_trong_tai_lieu` là loại **khó nhất** (câu vẫn về lúa, chỉ là tài liệu
không có), nên ngưỡng đo ra thiên về an toàn. Nhưng nó cũng có nghĩa là ngưỡng
**chưa từng được thử** với câu bị router định tuyến nhầm.

### b) Kho tài liệu chỉ có một file

34 chunk từ một tài liệu quy trình canh tác. Khi nạp thêm tài liệu khác chủ đề,
phân bố điểm sẽ đổi và **phải quét lại** — xem mục 9.

### c) Ranh giới `in_scope` do người viết dữ liệu tự quyết

Không có định nghĩa khách quan cho "tài liệu có trả lời được câu này không".
Một câu như *"Ngâm ủ giống theo hướng dẫn nào"* — tài liệu chỉ nói "theo khuyến
cáo của nhà sản xuất" — nằm ở ranh giới. Nó được gán `in_scope` và trở thành một
trong các ca sót.

### d) Chỉ dùng top-1 để quyết định

Mô hình hóa đúng production (`chunks.length === 0` ⟺ `top1 < t`), nhưng đồng
nghĩa với việc bỏ qua thông tin từ top-2, top-3. Một hướng cải tiến là xét
"có bao nhiêu chunk vượt ngưỡng" thay vì chỉ xét chunk cao nhất.

---

## 9. Chạy lại

```bash
# Sau khi ĐỔI CHUNK_SIZE / cách cắt chunk: cắt lại và embed lại toàn bộ tài liệu
npx ts-node scripts/rechunk-tech-docs.ts --dry-run   # xem trước, không ghi DB
npx ts-node scripts/rechunk-tech-docs.ts

# Bước 1-3: chấm điểm + quét + chọn ngưỡng, trên validation
npx ts-node scripts/sweep-tech-threshold.ts --rescore

# Bước 4: khóa ngưỡng, đo MỘT LẦN trên test
npx ts-node scripts/eval-tech-threshold.ts --t 0.865

# Soi kho chunk hiện có (độ dài, nội dung, có embedding chưa)
npx ts-node scripts/_inspect-tech-chunks.ts
```

**Khi nào bắt buộc chạy lại:** nạp thêm tài liệu, xóa tài liệu, đổi `CHUNK_SIZE`
/ `CHUNK_OVERLAP`, đổi model embedding. Cache có ghi `chunkCount` nên script tự
cảnh báo khi số chunk lệch — nhưng nó chỉ cảnh báo, không tự chấm lại.

### File trong thư mục này

| File | Là gì |
|---|---|
| `tech_validation.csv` | 60 dòng — dùng để **chọn** ngưỡng |
| `tech_test.csv` | 60 dòng — dùng để **kiểm chứng**, độc lập hoàn toàn |
| `tech_scored_validation.json` | Cache điểm + `meta` (chunkCount, model, index) |
| `tech_scored_test.json` | Cache điểm tập test |
| `tech_threshold_results_validation.csv` | Bảng quét đầy đủ 141 mốc `t` |

---

## 10. Những chỗ dễ sai — đọc trước khi sửa

1. **Thang điểm.** `$vectorSearch` trả `(1+cos)/2`, không phải cosine. Dải quét
   `0.30–0.91` trong tài liệu tham khảo là thang cosine thô của
   sentence-transformers — bê thẳng sang là sai.

2. **`embedQuery` vs `embedDocument`.** Script đo phải dùng đúng loại mà
   production dùng cho câu hỏi (`embedQuery`). Dùng nhầm thì mọi điểm lệch đi
   một lượng không đo được.

3. **Quy ước `precision = 1` khi không có gì lọt qua.** `binaryMetrics` cố ý
   khác `macroScores` của nhánh bệnh (vốn dùng `zero_division=0`). Ở ngưỡng rất
   cao không câu nào lọt tức là **không có ca rò nào** — đó là precision hoàn hảo
   theo đúng nghĩa hệ thống quan tâm. Trả 0 sẽ làm quy tắc precision-first hỏng
   hoàn toàn. Đã ghi chú tại chỗ định nghĩa; **đừng "sửa lỗi" cho giống nhánh bệnh**.

4. **Đổi cách cắt chunk mà quên chạy `rechunk-tech-docs.ts`.** Khi đó chunk trong
   DB cắt theo tham số cũ còn code đọc tham số mới — `getDocContent` ghép lại
   trang đọc tài liệu sẽ sai (nó dò chồng lấp tối đa `CHUNK_OVERLAP` ký tự).

5. **Nhìn tập test rồi chỉnh ngưỡng.** Làm vậy là mất tập độc lập, số đo không
   còn giá trị báo cáo. Muốn cải thiện thì sửa dữ liệu/chunk rồi chọn lại từ
   validation.

6. **Chép nguyên văn tài liệu làm câu `in_scope`.** Điểm sẽ cao giả và ngưỡng
   đo ra quá cao so với câu người dùng gõ thật.
