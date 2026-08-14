// Kiểm tra LessThan có dịch đúng sang query Mongo không (TypeORM MongoDB driver
// đôi khi im lặng bỏ qua operator thay vì báo lỗi) — dùng để xác nhận cron
// huyDonVnpayQuaHan lọc đúng theo thời gian. Chạy xong xóa được.
import 'dotenv/config';
import { DataSource, LessThan } from 'typeorm';
import {
  Order,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
} from '../src/orders/entities/order.entity';

async function main() {
  const ds = new DataSource({
    type: 'mongodb',
    url: process.env.MONGODB_URI,
    entities: [Order],
    synchronize: false,
    useUnifiedTopology: true,
  } as any);

  await ds.initialize();
  const repo = ds.getMongoRepository(Order);

  const moc = new Date(Date.now() - 15 * 60 * 1000);
  console.log('Mốc 15 phút trước:', moc.toISOString());

  const tatCa = await repo.find({
    where: {
      paymentMethod: PaymentMethod.VNPAY,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
    },
  });
  console.log('Đơn VNPay PENDING+UNPAID (mọi thời điểm):', tatCa.length);
  for (const o of tatCa) {
    const phut = Math.round(
      (Date.now() - new Date(o.createdAt).getTime()) / 60000,
    );
    console.log(`  - ${o._id.toString()} tạo cách đây ${phut} phút`);
  }

  // LessThan của TypeORM — KHÔNG hoạt động với driver mongodb (trả 0, không lỗi).
  const bangLessThan = await repo.find({
    where: {
      paymentMethod: PaymentMethod.VNPAY,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      createdAt: LessThan(moc),
    },
  });
  console.log('[TypeORM LessThan] trả về:', bangLessThan.length);

  // Cú pháp Mongo thuần — đây là thứ cron thật sự dùng.
  const quaHan = await repo.find({
    where: {
      paymentMethod: PaymentMethod.VNPAY,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      createdAt: { $lt: moc },
    },
  });
  console.log('[Mongo $lt] trả về:', quaHan.length);

  const duKien = tatCa.filter(
    (o) => new Date(o.createdAt).getTime() < moc.getTime(),
  ).length;
  console.log('Dự kiến đúng phải là:', duKien);
  console.log(
    quaHan.length === duKien
      ? '✅ Mongo $lt hoạt động đúng — cron sẽ lọc chuẩn'
      : '❌ Mongo $lt SAI — trả về số khác dự kiến',
  );

  await ds.destroy();
}

main().catch((e) => {
  console.error('LỖI:', e.message);
  process.exit(1);
});
