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
import { MomoService } from '../payments/momo.service';
import { MomoConfig } from '../payments/momo.config';
import { TransactionsService } from '../payments/transactions.service';
import { Transaction } from '../payments/entities/transaction.entity';

@Module({
  imports: [
    // Đăng ký Order + Transaction entity → tạo repository tương ứng
    TypeOrmModule.forFeature([Order, Transaction]),
    CartModule, // Để dùng CartService.getCart() và CartService.clearCart()
    ProductsModule, // Để dùng ProductsService.findOne() và updateStock()
    AddressesModule, // Để dùng AddressesService.findOneOwned() khi checkout từ sổ
    HttpModule, // Để MomoService gọi MoMo API (server→server)
  ],
  controllers: [OrdersController],
  providers: [
    OrdersService,
    VnpayService,
    VnpayConfig,
    MomoService,
    MomoConfig,
    TransactionsService,
  ],
  exports: [OrdersService], // Export để module khác dùng nếu cần
})
export class OrdersModule {}
