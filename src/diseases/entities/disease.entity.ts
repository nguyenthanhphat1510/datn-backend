import {
  Entity,
  ObjectIdColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ObjectId } from 'mongodb';

@Entity('diseases')
export class Disease {
  @ObjectIdColumn()
  _id: ObjectId;

  @Column()
  name: string; // VD "Đạo ôn lá"

  @Column()
  slug: string; // unique, lowercase, kebab-case

  // Danh sách triệu chứng — dùng để khớp với mô tả của người dùng ở nhánh trieu_chung
  @Column({ type: 'array', default: [] })
  symptoms: string[];

  @Column({ nullable: true })
  description: string; // Mô tả / nguyên nhân

  // Đặc trưng nhận dạng rút gọn từ `symptoms` (3 chiều, mỗi chiều <= 12 từ) để
  // chatbot hiển thị thành thẻ cho người dùng tự đối chiếu khi mô tả chưa đủ chốt
  // bệnh. Sinh 1 lần bằng scripts/extract-disease-key-features.ts rồi kiểm tra tay
  // — là dữ liệu HIỂN THỊ CỐ ĐỊNH, không sinh lại mỗi lần chạy.
  @Column({ type: 'json', nullable: true })
  keyFeatures?: {
    viTri: string; // vd "trên phiến lá"
    hinhDang: string; // vd "hình thoi"
    mauSac: string; // vd "viền nâu giữa màu xám tro"
    // Giai đoạn lúa hay phát sinh bệnh (theo tài liệu Chi cục BVTV các tỉnh).
    // Thêm sau bằng scripts/add-disease-stage.ts nên có thể chưa có.
    giaiDoan?: string; // vd "trỗ bông đến ngậm sữa (trỗ - chắc)"
  };

  // Ref đến danh sách Product._id (thuốc gợi ý). Lưu dạng string như product.categoryId.
  @Column({ type: 'array', default: [] })
  recommendedProductIds: string[];

  // Ảnh minh họa lưu trên Cloudinary (cùng cấu trúc với Product.images)
  @Column({ type: 'array', default: [] })
  images: { url: string; publicId: string }[];

  // KHÔNG có trường `embedding` ở đây (đã gỡ).
  //
  // Trước kia bệnh có một vector sinh từ `symptoms` để chatbot vector-search trên
  // CẢ ĐOẠN mô tả. Cách đó đã được thay bằng chấm điểm THEO TỪNG CHIỀU trên
  // collection `disease_dim_chunks` — xem DimScoringService. Giữ lại vector cũ chỉ
  // tổ tốn một lần gọi API mỗi lần sửa bệnh mà không ai đọc.
  //
  // `symptoms` thì VẪN GIỮ: nó là văn mô tả cho người đọc (trang bệnh lúa, prompt
  // trả lời "bệnh X có triệu chứng gì", kết quả nhận diện ảnh), khác hẳn chunk
  // theo chiều vốn viết cụt để phân biệt bệnh.

  @Column({ default: true })
  isActive: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
