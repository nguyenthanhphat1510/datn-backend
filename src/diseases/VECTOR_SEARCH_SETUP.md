# Chẩn đoán bệnh: Vector Search **theo từng chiều**

> **Đã gỡ nhánh cũ.** Trước đây collection `diseases` có trường `embedding` (sinh
> từ `symptoms`) và index `disease_vector_index` để tìm bệnh gần nghĩa với **cả
> đoạn** mô tả. Cả trường, nhánh code lẫn index đó đều đã bị xóa (index xóa khỏi
> Atlas ngày 2026-08-03).

## Chẩn đoán bằng gì

Chấm điểm **theo từng chiều** trên collection `disease_dim_chunks`:

- Mỗi bệnh có tối đa 4 chunk, mỗi chunk là mô tả bệnh đó theo MỘT chiều
  (`viTri`, `hinhDang`, `mauSac`, `phanBo` — xem `DISEASE_DIMS`).
- Mỗi chunk có `embedding` riêng của `content`.
- `DimScoringService` chạy **một `$vectorSearch` cho mỗi chiều** người dùng nói,
  lọc `chieu` ngay trong toán tử để chỉ so chiều với đúng chiều. Điểm bệnh =
  trung bình điểm các chiều đó.

Lý do chia chiều: nông dân tả rời rạc từng lượt ("lá có đốm" → "màu nâu" → "rải
rác"), nên phải so ĐÚNG CHIỀU với ĐÚNG CHIỀU. Embed cả đoạn thì câu hai chữ "màu
nâu" bị vector của cả đoạn nhấn chìm.

## Index cho `disease_dim_chunks` — PHẢI tạo trước khi chạy

Không có index thì `$vectorSearch` ném lỗi, mọi lượt chấm điểm trả rỗng và bot
không chẩn được bệnh nào.

```
npx ts-node scripts/create-dim-chunk-index.ts
```

| Thông số | Giá trị | Khai báo ở đâu |
|---|---|---|
| Tên index | `dim_chunk_vector_index` | `DIM_CHUNK_VECTOR_INDEX` — dim-scoring.service.ts |
| Số chiều | 768 | `EMBEDDING_DIM` — embedding.service.ts |
| Hàm khoảng cách | `cosine` | script tạo index |
| Filter | `chieu`, `isActive` | bắt buộc — lọc sau bằng `$match` thì top-k đã bị chiều khác chiếm chỗ |

⚠️ **Thang điểm.** `$vectorSearch` với `cosine` trả về `(1+cos)/2 ∈ [0,1]`, KHÔNG
phải cosine thô. Hai ngưỡng trong `diagnosis-flow.ts` đã quy đổi theo thang này
(`MIN_SCORE_TO_CONCLUDE = 0.86`, `MIN_GAP_TO_CONCLUDE = 0.025`). Lưu ý sàn và gap
quy đổi KHÁC nhau: sàn là `(1+x)/2`, còn gap là hiệu hai điểm nên chỉ `x/2`. Các
script đo cũ trong `scripts/` in **cosine thô** — đừng so trực tiếp.

Đối chiếu lại sau khi đổi chunk hoặc ngưỡng:
```
npx ts-node scripts/_verify-vectorsearch-scoring.ts
```

⚠️ Cluster M0 (free) chỉ cho **3 search index**. Hiện đang dùng đủ 3:
`dim_chunk_vector_index`, `product_vector_index`, `technique_vector_index`.
Muốn thêm index mới thì phải xóa bớt hoặc nâng cluster.

## Quản lý chunk

Trang admin **"Chiều nhận dạng"** (`/disease-dims`) — mỗi bệnh một thẻ, 4 ô theo
4 chiều, ô nào thiếu thì báo đỏ. Lưu ô nào là **sinh lại vector ô đó ngay**; embed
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

Tạo tay trên Atlas UI (Atlas Search → Create Search Index → JSON Editor):
- Collection: `products`
- Index Name: `product_vector_index`
- Không cần field `filter` như `disease_dim_chunks` (nhánh sản phẩm không lọc theo
  chiều), nên JSON chỉ có phần vector:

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
