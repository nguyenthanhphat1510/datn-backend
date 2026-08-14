# Dữ liệu đo ngưỡng (threshold sweeping)

Ba nhánh của chatbot có ngưỡng quyết định riêng, đo bằng **cùng một khung quy
trình** nhưng **cách tính khác nhau**. Mỗi thư mục con có README riêng giải thích
đầy đủ.

| Thư mục | Nhánh | Ngưỡng | Bài toán | Đã khóa |
|---|---|---|---|---|
| [`benh/`](benh/README.md) | `trieu_chung` — chẩn đoán bệnh qua triệu chứng | `t`, `m` | 6 lớp (5 bệnh + `unknown`) | t = 0.850, m = 0.0025 |
| [`ky-thuat/`](ky-thuat/README.md) | `ky_thuat` — hỏi đáp kỹ thuật canh tác (RAG) | `TECHNIQUE_MIN_SCORE` | nhị phân (`in_scope` / `out_of_scope`) | t = 0.865 |
| [`sanpham/`](sanpham/README.md) | `san_pham` — gợi ý sản phẩm theo ngữ nghĩa | `PRODUCT_MIN_SCORE` | nhị phân (`in_scope` / `out_of_scope`) | t = 0.854 |

## Khác nhau ở đâu, và vì sao

| | `benh/` | `ky-thuat/` | `sanpham/` |
|---|---|---|---|
| Ứng viên so điểm | 5 bệnh, mỗi bệnh có nhãn đúng | chunk tài liệu, **không** có "chunk đúng" | sản phẩm, có nhãn **nhóm hàng** |
| Số tham số | **hai**: `t` (điểm sàn) và `m` (cách biệt top1−top2) | **một**: chỉ `t` | **một**: chỉ `t` |
| Chỉ số tối ưu | argmax macro-F1 | **precision-first** (P ≥ 0.95) | **precision-first** (P ≥ 0.95) |
| Tham số **không** đo | — | — | `PRODUCT_SCORE_GAP` |
| Nhãn phụ để chẩn đoán | — | `kind` (chỉ điền cho `out_of_scope`) | `expected_category` (chỉ điền cho `in_scope`) |

**Vì sao nhánh kỹ thuật bỏ cách biệt `m`:** các chunk cắt từ cùng một tài liệu và
còn chồng lấn nhau, nên hai chunk liền kề luôn điểm sát nhau. Cách biệt ở đó phản
ánh *cách cắt chunk*, không phản ánh *câu hỏi có trong phạm vi hay không*.

**Vì sao hai nhánh nhị phân không lấy argmax F1:** chi phí hai loại lỗi lệch nhau.
Ở nhánh kỹ thuật, một câu lạc đề lọt qua thì Gemini bịa ra câu trả lời (nông dân
tin và làm theo); ở nhánh sản phẩm, một câu hỏi mặt hàng không bán lọt qua thì
khách nhận 4 thẻ SP lạc đề và có thể mua nhầm. Còn câu hợp lệ bị chặn chỉ nhận
một câu từ chối lịch sự.

**Vì sao nhánh sản phẩm không đo `PRODUCT_SCORE_GAP`:** GAP chỉ tỉa danh sách sau
khi đã có ứng viên, và ứng viên đầu bảng không bao giờ bị chính GAP loại — nên
`findBestProducts` trả rỗng ⟺ `top1 < PRODUCT_MIN_SCORE`. Nhãn `in_scope` /
`out_of_scope` chỉ đo được "có gợi ý hay không", GAP nằm ngoài tầm với của bộ dữ
liệu này.

## Điểm chung — áp dụng cho cả ba

- **Thang điểm là thang Atlas.** `$vectorSearch` trả `(1+cos)/2 ∈ [0,1]`, không
  phải cosine thô. Dải quét trong tài liệu tham khảo (`0.30–0.91`) là thang
  cosine của sentence-transformers, bê thẳng sang là sai.
- **Validation dùng để chọn, test dùng để kiểm chứng.** Chạy test đúng một lần.
  Nhìn số test rồi quay lại chỉnh ngưỡng là mất tính độc lập, số đo không còn
  giá trị báo cáo.
- **Hai tập phải RỜI NHAU.** Nhánh sản phẩm đã dính một lần: 17/30 dòng
  `out_of_scope` trùng giữa validation và test, phát hiện lúc khảo sát trước khi
  đo. Hơn nửa tập âm của test nằm trong tập dùng để chọn ngưỡng thì số test khớp
  validation một cách giả tạo. Trước khi chấm điểm, kiểm giao hai tập bằng so
  khớp chuỗi đã bỏ dấu + lowercase.
- **Chọn giữa cao nguyên, không lấy đỉnh nhọn.** Với cỡ mẫu ~60 dòng, argmax thô
  rất dễ trúng một đỉnh do đúng một ca may mắn.
- **Đọc AUC trước khi bàn về ngưỡng.** AUC là số duy nhất không phụ thuộc ngưỡng.
  AUC thấp nghĩa là không ngưỡng nào cứu được, và việc phải làm là sửa chất lượng
  truy hồi chứ không phải dò số — nhánh kỹ thuật đã phải cắt lại chunk vì lý do
  này (AUC 0.881 → 0.963).
- **Đổi dữ liệu trong DB (chunk bệnh / tài liệu kỹ thuật / sản phẩm) là phải chấm
  lại điểm** rồi chọn lại ngưỡng. Cả ba script đều có cờ `--rescore`.
