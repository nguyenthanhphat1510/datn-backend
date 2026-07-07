// src/payments/transactions.service.ts

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import {
  Transaction,
  TransactionProvider,
  TransactionStatus,
} from './entities/transaction.entity';

export interface CreateTransactionParams {
  orderId: string;
  userId: string;
  provider: TransactionProvider;
  amount: number;
  txnRef: string; // mã hệ thống sinh, gửi sang cổng
}

/**
 * Quản lý collection `transactions` — mọi thao tác với dòng tiền tập trung ở
 * đây, tách khỏi OrdersService. Là nguồn sự thật về thanh toán.
 */
@Injectable()
export class TransactionsService {
  constructor(
    @InjectRepository(Transaction)
    private readonly txRepo: MongoRepository<Transaction>,
  ) {}

  /** Tạo 1 transaction PENDING khi khách bấm thanh toán (sinh link). */
  async create(params: CreateTransactionParams): Promise<Transaction> {
    const tx = this.txRepo.create({
      orderId: params.orderId,
      userId: params.userId,
      provider: params.provider,
      amount: params.amount,
      txnRef: params.txnRef,
      status: TransactionStatus.PENDING,
    });
    return this.txRepo.save(tx);
  }

  /** Tìm transaction theo mã tham chiếu đã gửi cổng (để map khi return). */
  findByTxnRef(txnRef: string): Promise<Transaction | null> {
    return this.txRepo.findOne({ where: { txnRef } });
  }

  /** Lịch sử các lần thanh toán của 1 đơn (mới nhất lên đầu). */
  findByOrder(orderId: string): Promise<Transaction[]> {
    return this.txRepo.find({
      where: { orderId },
      order: { createdAt: 'DESC' } as any,
    });
  }

  /** Đánh dấu transaction thành công + lưu dữ liệu cổng trả về. */
  async markSuccess(
    tx: Transaction,
    data: { providerTxnNo: string; responseCode: string; raw: Record<string, any> },
  ): Promise<Transaction> {
    tx.status = TransactionStatus.SUCCESS;
    tx.providerTxnNo = data.providerTxnNo;
    tx.responseCode = data.responseCode;
    tx.rawReturn = data.raw;
    tx.paidAt = new Date();
    return this.txRepo.save(tx);
  }

  /** Đánh dấu transaction thất bại / bị hủy. */
  async markFailed(
    tx: Transaction,
    data: { responseCode: string; raw: Record<string, any> },
  ): Promise<Transaction> {
    tx.status = TransactionStatus.FAILED;
    tx.responseCode = data.responseCode;
    tx.rawReturn = data.raw;
    return this.txRepo.save(tx);
  }
}
