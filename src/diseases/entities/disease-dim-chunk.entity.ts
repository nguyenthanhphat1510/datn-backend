import {
  Entity,
  ObjectIdColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ObjectId } from 'mongodb';

/**
 * 4 CHIỀU mô tả một bệnh lúa — trục để so mô tả của người dùng với từng bệnh.
 *
 * Vì sao chia chiều thay vì embed cả đoạn mô tả: nông dân tả rời rạc từng lượt
 * ("lá có đốm" → "màu nâu" → "rải rác"), nên phải so ĐÚNG CHIỀU với ĐÚNG CHIỀU.
 * Nếu embed cả đoạn thì câu 2 chữ "màu nâu" bị vector của cả đoạn nhấn chìm.
 *
 * ĐÃ BỎ chiều `giaiDoan` (giai đoạn lúa lúc phát bệnh). Lý thuyết nó tách được
 * cặp khó Đạo ôn lá / Đốm nâu theo hướng khác hẳn 4 chiều còn lại (lúa non thừa
 * đạm ↔ lúa già đất nghèo), nhưng thực tế tra cứu cho ra NHẦM BỆNH: giai đoạn
 * lúa là thông tin về CÂY, không phải về VẾT BỆNH — nhiều bệnh cùng phát ở một
 * giai đoạn nên chiều này kéo điểm về phía bệnh sai. Bốn chiều còn lại đều tả
 * hình thái vết bệnh, đồng nhất về bản chất.
 *
 * `Disease.keyFeatures.giaiDoan` vẫn GIỮ — nó chỉ hiển thị trên thẻ bệnh cho
 * người dùng đọc, không tham gia chấm điểm (xem create-disease.dto.ts).
 */
export const DISEASE_DIMS = [
  'viTri', // vết bệnh nằm ở đâu: giữa phiến lá / mép lá / cổ bông / vỏ hạt
  'hinhDang', // hình dạng vết: hình thoi / tròn / sọc dài / vành thắt
  'mauSac', // màu vết: xám tro / nâu có quầng vàng / bạc trắng / thâm đen
  'phanBo', // cách phân bố: liên kết thành mảng / rải rác riêng lẻ / vệt liền
] as const;

export type DiseaseDim = (typeof DISEASE_DIMS)[number];

/** Nhãn tiếng Việt của từng chiều — dùng khi đặt câu hỏi cho người dùng. */
export const DIM_LABEL: Record<DiseaseDim, string> = {
  viTri: 'vị trí vết bệnh',
  hinhDang: 'hình dạng vết bệnh',
  mauSac: 'màu sắc vết bệnh',
  phanBo: 'cách phân bố vết bệnh',
};

/**
 * Một chunk = mô tả của MỘT bệnh theo MỘT chiều, kèm embedding riêng.
 *
 * Mỗi bệnh có tối đa 4 doc (một doc/chiều). Chunk phải viết sao cho ĐỦ PHÂN BIỆT
 * với bệnh khác ở cùng chiều — vì đây là thứ thay cho bảng trọng số triệu chứng
 * gán tay. Ví dụ chiều hinhDang: Đạo ôn lá "hai đầu nhọn thuôn" ↔ Đốm nâu "hai
 * đầu tròn tù". Nếu 2 chunk cùng chiều viết na ná nhau thì chiều đó vô dụng.
 */
@Entity('disease_dim_chunks')
export class DiseaseDimChunk {
  @ObjectIdColumn()
  _id: ObjectId;

  // Ref sang Disease.slug (không phải _id) để chunk đọc được bằng mắt khi debug
  // trên Atlas UI và không vỡ khi re-seed bệnh.
  @Column()
  diseaseSlug: string;

  // Lưu kèm tên để trả kết quả không phải join lại sang collection diseases.
  @Column()
  diseaseName: string;

  @Column()
  chieu: DiseaseDim;

  @Column()
  content: string;

  // Vector của `content` (gemini-embedding-001, 768 chiều, RETRIEVAL_DOCUMENT).
  // Sinh lại mỗi khi content đổi — lệch content/embedding là lỗi ngầm khó thấy.
  @Column({ type: 'array', default: [] })
  embedding: number[];

  @Column({ default: true })
  isActive: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
