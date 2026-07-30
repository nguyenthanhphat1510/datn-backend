import {
  Entity,
  ObjectIdColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ObjectId } from 'mongodb';

/** 5 chiều mô tả một vết bệnh. Thứ tự KHÔNG mang ý nghĩa ưu tiên. */
export const DIM_NAMES = [
  'viTri',
  'mauSac',
  'hinhDang',
  'phanBo',
  'dienTien',
] as const;

export type DimName = (typeof DIM_NAMES)[number];

/** Tên tiếng Việt từng chiều — dùng trong câu hỏi và log. */
export const DIM_LABELS: Record<DimName, string> = {
  viTri: 'vị trí',
  mauSac: 'màu sắc',
  hinhDang: 'hình dạng',
  phanBo: 'phân bố các vết',
  dienTien: 'diễn tiến',
};

/**
 * Một CHIỀU triệu chứng của một bệnh, tách riêng thành chunk có embedding riêng.
 *
 * Vì sao tách theo chiều thay vì embed cả đoạn `symptoms` thành 1 vector (cách
 * Disease.embedding đang làm): điểm cosine của cả câu KHÔNG phản ánh mô tả kỹ hay
 * sơ. Đo thực tế: "lúa bị đốm nâu" (0 triệu chứng) đạt 0.9103, CAO HƠN "vết hình
 * thoi tâm xám viền nâu" (chi tiết) 0.8899 — nên không tách được mô tả nghèo khỏi
 * mô tả đủ bằng ngưỡng. Chấm theo từng chiều thì đếm được BAO NHIÊU chiều khớp,
 * tức là đo được độ đầy đủ của mô tả, độc lập với điểm giống.
 *
 * Mỗi bệnh có tối đa 5 chunk (một số bệnh thiếu chiều → ít hơn; vd Lem lép hạt
 * không có `phanBo` vì đặc trưng của nó là mức nhiễm, không phải phân bố không gian).
 *
 * Nội dung `content` do người soạn cắt tay từ tài liệu bệnh, KHÔNG sinh bằng LLM.
 * Quy tắc soạn (đã đo, vi phạm là chiều đó mất tác dụng):
 *  1. Hai bệnh KHÔNG được có nội dung gần giống nhau trong cùng một chiều. Bản đầu
 *     tiên chết vì `viTri` của Đạo ôn lá và Đốm nâu đều là "Vết bệnh trên lá lúa"
 *     — trùng hoàn toàn nên chiều đó bầu bừa. Ba bệnh cùng ở lá thì phải nói rõ
 *     PHẦN NÀO của lá.
 *  2. TRÁNH chữ "không". Embedding gần như không phân biệt "các vết liên kết" với
 *     "các vết KHÔNG liên kết" (đo được 0.949 — vẫn dính). Viết bằng khẳng định
 *     đối lập: "rải rác riêng lẻ" thay cho "không liên kết".
 *  3. Chiều nào bệnh đó không có đặc trưng thì để RỖNG, không bịa.
 *
 * Kiểm tra sau khi sửa: chạy scripts/seed-disease-dim-chunks.ts và đọc bảng cuối
 * — chiều nào báo ⚠ là hai bệnh còn dính, phải viết lại.
 */
@Entity('disease_dim_chunks')
export class DiseaseDimChunk {
  @ObjectIdColumn()
  _id: ObjectId;

  // Khóa nối về Disease.slug.
  @Column()
  diseaseSlug: string;

  // Denormalize tên bệnh: khâu chấm điểm chỉ cần tên để gộp phiếu, không phải
  // $lookup sang diseases cho từng chunk.
  @Column()
  diseaseName: string;

  // Một trong DIM_NAMES.
  @Column()
  chieu: string;

  // Nội dung chiều — NGUYÊN VĂN người soạn cắt, không sinh tự động.
  @Column()
  content: string;

  // Vector embedding (gemini-embedding-001, 768 chiều) sinh từ content.
  @Column({ type: 'array', default: [] })
  embedding: number[];

  @Column({ default: true })
  isActive: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
