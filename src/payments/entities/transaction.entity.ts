// src/payments/entities/transaction.entity.ts

import {
  Entity,
  ObjectIdColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ObjectId } from 'mongodb';

/**
 * Cổng thanh toán online của giao dịch.
 * (COD không sinh transaction — tiền thu khi giao hàng.)
 */
export enum TransactionProvider {
  VNPAY = 'vnpay',
  MOMO = 'momo',
}

/**
 * Trạng thái vòng đời của 1 lần thử thanh toán.
 *  - PENDING: đã tạo link/giao dịch, chờ khách trả tiền
 *  - SUCCESS: cổng báo trả thành công
 *  - FAILED : cổng báo thất bại / khách hủy
 */
export enum TransactionStatus {
  PENDING = 'pending',
  SUCCESS = 'success',
  FAILED = 'failed',
}

/**
 * Một lần thử thanh toán cho 1 đơn hàng. Quan hệ 1 order — N transaction:
 * mỗi lần khách bấm "thanh toán" sinh 1 transaction mới, nên giữ đủ lịch sử
 * (VNPay lỗi → thử lại → đổi MoMo → thành công = 3-4 transaction / 1 order).
 *
 * Đây là NGUỒN SỰ THẬT về dòng tiền. Field `order.paymentStatus` chỉ là bản
 * tóm tắt (denormalize) để list đơn hàng khỏi phải join.
 */
@Entity('transactions')
export class Transaction {
  @ObjectIdColumn()
  _id: ObjectId;

  // Đơn hàng mà giao dịch này thanh toán cho (dạng chuỗi của Order._id)
  @Column()
  orderId: string;

  // Chủ đơn — tiện query/đối soát theo user
  @Column()
  userId: string;

  @Column({ type: 'enum', enum: TransactionProvider })
  provider: TransactionProvider;

  @Column({ type: 'double' })
  amount: number;

  // Mã tham chiếu do HỆ THỐNG sinh (Date.now()) — gửi sang cổng làm
  // vnp_TxnRef (VNPay) / orderId (MoMo). Dùng để map khi cổng redirect về.
  @Column()
  txnRef: string;

  @Column({
    type: 'enum',
    enum: TransactionStatus,
    default: TransactionStatus.PENDING,
  })
  status: TransactionStatus;

  // Mã giao dịch do CỔNG trả về (vnp_TransactionNo / MoMo transId). Gộp
  // chung 1 field vì đã có `provider` phân biệt.
  @Column({ nullable: true })
  providerTxnNo?: string;

  // Mã kết quả thô của cổng ('00' VNPay / '0' MoMo) — tiện debug/đối soát.
  @Column({ nullable: true })
  responseCode?: string;

  // Lưu nguyên query cổng gửi về khi return — phục vụ đối soát/tra cứu sau.
  @Column({ type: 'json', nullable: true })
  rawReturn?: Record<string, any>;

  // Thời điểm cổng xác nhận thành công
  @Column({ nullable: true })
  paidAt?: Date;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
