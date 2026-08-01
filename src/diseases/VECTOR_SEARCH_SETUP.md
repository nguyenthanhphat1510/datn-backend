# Chẩn đoán bệnh: KHÔNG dùng Atlas Vector Search nữa

> **Đã gỡ.** Trước đây collection `diseases` có trường `embedding` (sinh từ
> `symptoms`) và một index `disease_vector_index` trên Atlas để tìm bệnh gần
> nghĩa với **cả đoạn** mô tả của người dùng. Cả trường lẫn nhánh code đó đã bị
> xóa. **Nếu index `disease_vector_index` còn trên Atlas thì xóa đi cho sạch** —
> không còn code nào gọi tới, và collection cũng không còn field `embedding`.

## Giờ chẩn đoán bằng gì

Chấm điểm **theo từng chiều** trên collection `disease_dim_chunks`:

- Mỗi bệnh có tối đa 5 chunk, mỗi chunk là mô tả bệnh đó theo MỘT chiều
  (`viTri`, `hinhDang`, `mauSac`, `phanBo`, `giaiDoan` — xem `DISEASE_DIMS`).
- Mỗi chunk có `embedding` riêng của `content`.
- `DimScoringService` **nạp hết chunk vào RAM rồi tự tính dot product**, nên
  **không cần Vector Search Index nào cả**: chỉ có ~25 chunk, nạp hết còn nhanh
  hơn round-trip sang Atlas cho từng chiều.

Lý do đổi: nông dân tả rời rạc từng lượt ("lá có đốm" → "màu nâu" → "rải rác"),
nên phải so ĐÚNG CHIỀU với ĐÚNG CHIỀU. Embed cả đoạn thì câu hai chữ "màu nâu"
bị vector của cả đoạn nhấn chìm.

## Quản lý chunk

Trang admin **"Chiều nhận dạng"** (`/disease-dims`) — mỗi bệnh một thẻ, 5 ô theo
5 chiều, ô nào thiếu thì báo đỏ. Lưu ô nào là **sinh lại vector ô đó ngay**; embed
lỗi thì **báo lỗi và không lưu**, chứ không lưu vector rỗng (chunk có `content`
mà thiếu `embedding` sẽ bị bỏ qua khi chấm điểm → bệnh bị chấm thiếu chiều mà
không có dấu hiệu gì).

Nút **"Sinh lại vector thiếu"** quét toàn bộ chunk hỏng/thiếu vector và embed lại
— dùng khi lần trước hết quota Gemini giữa chừng (free tier tính theo NGÀY).

`symptoms` trong collection `diseases` **vẫn giữ**, nhưng chỉ để HIỂN THỊ (trang
bệnh lúa, prompt trả lời "bệnh X có triệu chứng gì", kết quả nhận diện ảnh) —
không tham gia chấm điểm nữa.

---

# Thiết lập Atlas Vector Search cho collection `products`

Nhánh `san_pham` của chatbot dùng Vector Search trên **collection `products`** để tìm
sản phẩm gần nghĩa với câu hỏi mua hàng ("có thuốc nào trị đạo ôn", "phân bón NPK").
Embedding của sản phẩm được sinh từ `name + description + usageInstructions + tên các
bệnh mà SP trị` — nhờ ghép tên bệnh nên câu hỏi theo tên bệnh vẫn match được dù tên
sản phẩm không chứa tên bệnh.

## Thông số (phải khớp với code)

| Thông số | Giá trị | Khai báo ở đâu trong code |
|---|---|---|
| Model embedding | `gemini-embedding-001` | `EMBEDDING_MODEL` — embedding.service.ts |
| Số chiều | **768** | `EMBEDDING_DIM` — embedding.service.ts |
| Hàm khoảng cách | `cosine` | (vector đã được L2-normalize) |
| Tên index | `product_vector_index` | `PRODUCT_VECTOR_INDEX` — chatbot.service.ts |
| Field chứa vector | `embedding` | product.entity.ts |

## Các bước tạo index

Giống hệt phần `diseases` ở trên, nhưng:
- Collection: `products`
- Index Name: `product_vector_index`
- JSON định nghĩa **giống y hệt** (path `embedding`, 768 chiều, cosine):

```json
{
  "fields": [
    {
      "type": "vector",
      "path": "embedding",
      "numDimensions": 768,
      "similarity": "cosine"
    }
  ]
}
```

## Sau khi tạo

- Sản phẩm **tạo/sửa qua admin** sẽ tự sinh `embedding`.
- Sản phẩm **đã tạo trước khi có tính năng** sẽ có `embedding: []` → **chạy backfill
  một lần**: gọi `POST /products/reembed-all` (sinh lại embedding cho toàn bộ SP). Trả
  về `{ total, embedded }`.
- Khi admin sửa liên kết bệnh–thuốc (`recommendedProductIds` của một bệnh), các SP
  được thêm/bỏ sẽ **tự re-embed** để cập nhật tên bệnh trong vector.
- Thử: vào chatbot, hỏi "có thuốc nào trị đạo ôn không" → bot trả các sản phẩm gợi ý.
