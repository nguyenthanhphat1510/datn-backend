// src/orders/orders.module.ts

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HttpModule } from '@nestjs/axios';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { Order } from './entities/order.entity';
import { CartModule } from '../cart/cart.module';
import { ProductsModule } from '../products/products.module';
import { AddressesModule } from '../addresses/addresses.module';
import { VnpayService } from '../payments/vnpay.service';
import { VnpayConfig } from '../payments/vnpay.config';
import { TransactionsService } from '../payments/transactions.service';
import { Transaction } from '../payments/entities/transaction.entity';
import { DirectionsService } from '../common/directions.service';

@Module({
  imports: [
    // Đăng ký Order + Transaction entity → tạo repository tương ứng
    TypeOrmModule.forFeature([Order, Transaction]),
    CartModule, // Để dùng CartService.getCart() và CartService.clearCart()
    ProductsModule, // Để dùng ProductsService.findOne() và updateStock()
    AddressesModule, // Để dùng AddressesService.findOneOwned() khi checkout từ sổ
    HttpModule, // DirectionsService gọi gogoduk
  ],
  controllers: [OrdersController],
  providers: [
    OrdersService,
    VnpayService,
    VnpayConfig,
    TransactionsService,
    DirectionsService, // Đo quãng đường thật từ kho → địa chỉ nhận (gogoduk)
  ],
  exports: [OrdersService], // Export để module khác dùng nếu cần
})
export class OrdersModule {}
