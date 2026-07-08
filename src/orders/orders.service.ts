// src/orders/orders.service.ts

import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { ObjectId } from 'mongodb';
import {
  Order,
  OrderStatus,
  OrderItem,
  ShippingAddress,
  PaymentMethod,
  PaymentStatus,
} from './entities/order.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { CartService } from '../cart/cart.service';
import { ProductsService } from '../products/products.service';
import { AddressesService } from '../addresses/addresses.service';
import { calcShippingFee } from '../common/shipping';
import { VnpayService } from '../payments/vnpay.service';
import { MomoService } from '../payments/momo.service';
import { TransactionsService } from '../payments/transactions.service';
import {
  TransactionProvider,
  TransactionStatus,
} from '../payments/entities/transaction.entity';

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private ordersRepository: MongoRepository<Order>,
    private cartService: CartService,
    private productsService: ProductsService,
    private addressesService: AddressesService,
    private vnpayService: VnpayService,
    private momoService: MomoService,
    private transactionsService: TransactionsService,
  ) {}

  /**
   * Resolve địa chỉ giao hàng cho đơn:
   * - Ưu tiên addressId (lấy từ sổ địa chỉ, có check quyền sở hữu)
   * - Nếu không có thì dùng shippingAddress nhập tay
   * - Không có cả hai → lỗi
   */
  private async resolveShippingAddress(
    userId: string,
    dto: CreateOrderDto,
  ): Promise<ShippingAddress> {
    if (dto.addressId) {
      const addr = await this.addressesService.findOneOwned(
        userId,
        dto.addressId,
      );
      return {
        fullName: addr.fullName,
        phone: addr.phone,
        address: addr.address,
        lat: addr.lat,
        lon: addr.lon,
      };
    }

    if (dto.shippingAddress) {
      return dto.shippingAddress;
    }

    throw new BadRequestException('Thiếu địa chỉ giao hàng');
  }

  /**
   * POST /orders — Checkout: chuyển Cart → Order
   *
   * Luồng:
   * 1. Lấy cart hiện tại của user
   * 2. Validate cart không rỗng
   * 3. Với từng item: verify product, check stock, snapshot giá
   * 4. Trừ stock của từng product (chỉ sau khi validate HẾT)
   * 5. Tạo Order document
   * 6. Clear cart
   */
  async createOrder(userId: string, dto: CreateOrderDto): Promise<Order> {
    // ── BƯỚC 0: Resolve địa chỉ giao hàng (fail sớm nếu thiếu/không hợp lệ) ─
    const shippingAddress = await this.resolveShippingAddress(userId, dto);

    // ── BƯỚC 1: Lấy cart của user ──────────────────────────────────────────
    const cart = await this.cartService.getCart(userId);

    // ── BƯỚC 2: Kiểm tra giỏ không rỗng ───────────────────────────────────
    if (cart.items.length === 0) {
      throw new BadRequestException('Giỏ hàng đang trống, không thể đặt hàng');
    }

    // ── BƯỚC 2b: Chọn lọc — chỉ đặt các sản phẩm được chỉ định ─────────────
    // productIds rỗng/không gửi = đặt toàn bộ giỏ (tương thích ngược).
    const selectedIds = dto.productIds;
    const itemsToOrder =
      selectedIds && selectedIds.length > 0
        ? cart.items.filter((it) => selectedIds.includes(it.productId))
        : cart.items;

    if (itemsToOrder.length === 0) {
      throw new BadRequestException(
        'Không có sản phẩm hợp lệ nào được chọn để đặt hàng',
      );
    }

    // ── BƯỚC 3: Validate stock và build OrderItems ─────────────────────────
    const orderItems: OrderItem[] = [];

    for (const cartItem of itemsToOrder) {
      // Lấy thông tin product mới nhất (để check stock và lấy giá chính xác)
      const product = await this.productsService.findOne(cartItem.productId);

      if (!product.isActive) {
        throw new BadRequestException(
          `Sản phẩm "${product.name}" hiện không còn bán`,
        );
      }

      if (cartItem.quantity > product.stock) {
        throw new BadRequestException(
          `Sản phẩm "${product.name}" chỉ còn ${product.stock} trong kho`,
        );
      }

      // Giá bán thực tế = giá khuyến mãi nếu có, ngược lại là giá gốc
      const unitPrice = product.salePrice ?? product.price;

      // Snapshot thông tin sản phẩm tại thời điểm mua — đóng băng dữ liệu
      orderItems.push({
        productId: cartItem.productId,
        name: product.name, // Snapshot tên
        imageUrl: product.images?.[0]?.url ?? '', // Snapshot ảnh
        price: unitPrice, // ⭐ Snapshot giá đã áp khuyến mãi
        quantity: cartItem.quantity,
        subtotal: unitPrice * cartItem.quantity, // Tính sẵn
      });
    }

    // ── BƯỚC 4: Trừ stock ─────────────────────────────────────────────────
    // Làm sau khi đã validate HẾT → tránh trừ 1 nửa rồi mới phát hiện lỗi
    for (const item of orderItems) {
      // updateStock nhận delta âm để trừ kho
      await this.productsService.updateStock(item.productId, -item.quantity);
    }

    // ── BƯỚC 5: Tính tổng (hàng + ship) và tạo Order ──────────────────────
    const subtotal = orderItems.reduce((sum, item) => sum + item.subtotal, 0);
    // Chốt phí ship server-side theo toạ độ — không tin số từ client.
    const { fee: shippingFee } = calcShippingFee(
      shippingAddress.lat,
      shippingAddress.lon,
    );
    const total = subtotal + shippingFee;

    // Phương thức thanh toán — mặc định COD nếu client không gửi
    const paymentMethod = dto.paymentMethod ?? PaymentMethod.COD;

    const order = this.ordersRepository.create({
      userId,
      items: orderItems,
      shippingFee,
      total,
      status: OrderStatus.PENDING,
      shippingAddress, // đã resolve ở BƯỚC 0 (từ sổ hoặc nhập tay)
      note: dto.note,
      paymentMethod,
      paymentStatus: PaymentStatus.UNPAID,
    });

    const savedOrder = await this.ordersRepository.save(order);

    // Lưu ý: KHÔNG tạo transaction ở đây. Với VNPay/MoMo, transaction (kèm mã
    // tham chiếu) chỉ sinh khi khách thực sự bấm "thanh toán" (getVnpayUrl /
    // getMomoUrl) — mỗi lần bấm là 1 transaction mới → giữ đủ lịch sử.

    // ── BƯỚC 6: Dọn giỏ sau khi đặt thành công ───────────────────────────
    // Đặt chọn lọc → chỉ xóa các item đã đặt, giữ lại phần chưa chọn.
    // Đặt cả giỏ → clear toàn bộ.
    if (selectedIds && selectedIds.length > 0) {
      for (const item of orderItems) {
        await this.cartService.removeItem(userId, item.productId);
      }
    } else {
      await this.cartService.clearCart(userId);
    }

    return savedOrder;
  }

  /** GET /orders — danh sách đơn của user, mới nhất lên đầu. */
  async findAllByUser(userId: string): Promise<Order[]> {
    return this.ordersRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' } as any,
    });
  }

  /** [Admin] Tất cả đơn hàng (phân trang), mới nhất lên đầu. */
  async findAllAdmin(
    status?: OrderStatus,
    pagination: { page?: number; limit?: number } = {},
  ): Promise<{ data: Order[]; total: number; page: number; limit: number }> {
    const where = status ? { status } : {};
    const page = Math.max(1, pagination.page ?? 1);
    const limit = Math.min(100, Math.max(1, pagination.limit ?? 10));
    const skip = (page - 1) * limit;

    const [data, total] = await this.ordersRepository.findAndCount({
      where,
      skip,
      take: limit,
      order: { createdAt: 'DESC' } as any,
    });

    return { data, total, page, limit };
  }

  /** [Admin] Cập nhật trạng thái 1 đơn hàng.
   *
   * Chỉ cho phép CHUYỂN TỚI theo luồng, không được lùi:
   *   pending → confirmed → shipping → delivered   (tiến đúng 1 bước liền kề)
   *   pending / confirmed / shipping → cancelled    (hủy khi chưa giao xong)
   * delivered và cancelled là trạng thái kết thúc — không đổi được nữa.
   */
  async updateStatus(orderId: string, status: OrderStatus): Promise<Order> {
    if (!ObjectId.isValid(orderId)) {
      throw new BadRequestException('ID đơn hàng không hợp lệ');
    }
    const order = await this.ordersRepository.findOne({
      where: { _id: new ObjectId(orderId) },
    });
    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng với ID: ${orderId}`);
    }

    this.assertValidTransition(order.status, status);

    // Admin hủy đơn → hoàn kho (kho đã trừ lúc đặt hàng). cancelAndRestock tự
    // idempotent: đơn đã CANCELLED sẽ không hoàn kho lần nữa, và đơn đã PAID giữ
    // nguyên paymentStatus=paid.
    if (status === OrderStatus.CANCELLED) {
      await this.cancelAndRestock(order);
      return order;
    }

    order.status = status;
    return this.ordersRepository.save(order);
  }

  /**
   * Kiểm tra 1 lần chuyển trạng thái có hợp lệ không (chỉ tiến, không lùi).
   * Ném BadRequestException nếu không hợp lệ.
   */
  private assertValidTransition(from: OrderStatus, to: OrderStatus): void {
    // Với mỗi trạng thái hiện tại → danh sách trạng thái được phép chuyển tới.
    // delivered & cancelled không có trong map → là điểm cuối, không đổi được.
    const allowed: Record<OrderStatus, OrderStatus[]> = {
      [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
      [OrderStatus.CONFIRMED]: [OrderStatus.SHIPPING, OrderStatus.CANCELLED],
      [OrderStatus.SHIPPING]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
      [OrderStatus.DELIVERED]: [],
      [OrderStatus.CANCELLED]: [],
    };

    if (from === to) {
      throw new BadRequestException(`Đơn hàng đã ở trạng thái "${to}"`);
    }
    if (!allowed[from].includes(to)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái đơn từ "${from}" sang "${to}"`,
      );
    }
  }

  /**
   * Hủy đơn + HOÀN KHO — dùng chung cho cả thanh toán online thất bại lẫn admin
   * hủy đơn (COD/online). Vì kho đã bị trừ lúc đặt hàng, phải cộng trả lại để
   * không giữ chỗ ảo, rồi đánh dấu đơn CANCELLED.
   *
   * Idempotent: đơn đã CANCELLED thì thoát ngay, KHÔNG hoàn kho lần nữa (tránh
   * cộng kho 2 lần khi cổng gọi lặp hoặc admin hủy lại đơn online đã fail).
   *
   * paymentStatus:
   * - Đơn ĐÃ PAID (thanh toán online thành công): GIỮ NGUYÊN paid — khách đã trả
   *   tiền thật, không được đè thành failed. Chỉ đổi status.
   * - Đơn CHƯA paid (COD unpaid / online fail): đánh dấu FAILED.
   */
  private async cancelAndRestock(order: Order): Promise<void> {
    // Đơn đã hủy rồi → không hoàn kho lần nữa (chống double-restock)
    if (order.status === OrderStatus.CANCELLED) return;

    for (const item of order.items) {
      // delta dương = cộng trả lại kho
      await this.productsService.updateStock(item.productId, item.quantity);
    }

    order.status = OrderStatus.CANCELLED;
    // Đơn đã trả tiền thật → giữ paid; ngược lại đánh dấu failed.
    if (order.paymentStatus !== PaymentStatus.PAID) {
      order.paymentStatus = PaymentStatus.FAILED;
    }
    await this.ordersRepository.save(order);
  }

  /**
   * Sinh URL thanh toán VNPay cho 1 đơn hàng.
   * Kiểm tra: đơn tồn tại, thuộc về user, là VNPAY và chưa thanh toán.
   */
  async getVnpayUrlForOrder(
    userId: string,
    orderId: string,
    ipAddr: string,
  ): Promise<{ paymentUrl: string }> {
    if (!ObjectId.isValid(orderId)) {
      throw new BadRequestException('ID đơn hàng không hợp lệ');
    }
    const order = await this.ordersRepository.findOne({
      where: { _id: new ObjectId(orderId) },
    });
    if (!order) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }
    if (order.userId !== userId) {
      throw new BadRequestException('Đơn hàng không thuộc về bạn');
    }
    if (order.paymentMethod !== PaymentMethod.VNPAY) {
      throw new BadRequestException('Đơn hàng này không thanh toán qua VNPay');
    }
    if (order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('Đơn hàng đã được thanh toán');
    }
    // Đơn đã bị hủy (do lần thanh toán trước thất bại/hết hạn → đã hoàn kho).
    // Không cho trả tiền tiếp vì hàng đã trả về kho; khách phải đặt đơn mới.
    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Đơn hàng đã bị hủy do thanh toán trước đó thất bại, vui lòng đặt lại',
      );
    }

    // Mỗi lần bấm thanh toán = 1 transaction mới (giữ lịch sử các lần thử).
    // txnRef dùng timestamp (ms): toàn số, duy nhất theo thời gian; hợp lệ cho
    // cả vnp_TxnRef lẫn MoMo orderId.
    const tx = await this.transactionsService.create({
      orderId: order._id.toString(),
      userId: order.userId,
      provider: TransactionProvider.VNPAY,
      amount: order.total,
      txnRef: String(Date.now()),
    });

    const paymentUrl = this.vnpayService.buildPaymentUrl({
      txnRef: tx.txnRef,
      amount: order.total,
      orderInfo: `Thanh toan don hang ${order._id.toString()}`,
      ipAddr,
    });

    return { paymentUrl };
  }

  /**
   * Xử lý kết quả VNPay redirect về (Return URL).
   * Verify chữ ký, rồi cập nhật trạng thái thanh toán của đơn.
   * Idempotent: đơn đã PAID thì trả thành công luôn, không xử lý lại.
   */
  async handleVnpayReturn(
    query: Record<string, any>,
  ): Promise<{ success: boolean; orderId: string | null; message: string }> {
    const result = this.vnpayService.verifyReturn(query);

    if (!result.valid) {
      return {
        success: false,
        orderId: null,
        message: 'Chữ ký không hợp lệ',
      };
    }

    // Tìm transaction theo txnRef (nguồn sự thật), rồi lần ra đơn tương ứng.
    const tx = await this.transactionsService.findByTxnRef(result.txnRef);
    if (!tx) {
      return {
        success: false,
        orderId: null,
        message: 'Không tìm thấy giao dịch tương ứng',
      };
    }

    const order = await this.ordersRepository.findOne({
      where: { _id: new ObjectId(tx.orderId) },
    });
    if (!order) {
      return {
        success: false,
        orderId: null,
        message: 'Không tìm thấy đơn hàng tương ứng',
      };
    }

    const orderId = order._id.toString();

    // Đã xử lý rồi → idempotent, không ghi đè
    if (tx.status === TransactionStatus.SUCCESS) {
      return { success: true, orderId, message: 'Đơn hàng đã được thanh toán' };
    }

    if (result.responseCode === '00') {
      await this.transactionsService.markSuccess(tx, {
        providerTxnNo: result.transactionNo,
        responseCode: result.responseCode,
        raw: query,
      });
      // Đồng bộ bản tóm tắt trên order
      order.paymentStatus = PaymentStatus.PAID;
      order.paidAt = new Date();
      await this.ordersRepository.save(order);
      return { success: true, orderId, message: 'Thanh toán thành công' };
    }

    // Thất bại / hết hạn 15p / khách hủy — đánh dấu transaction failed, rồi
    // hủy đơn + hoàn kho lại (kho đã bị trừ lúc đặt hàng).
    await this.transactionsService.markFailed(tx, {
      responseCode: result.responseCode,
      raw: query,
    });
    await this.cancelAndRestock(order);
    return {
      success: false,
      orderId,
      message: 'Thanh toán không thành công hoặc đã bị hủy',
    };
  }

  /**
   * Sinh URL thanh toán MoMo cho 1 đơn hàng.
   * Kiểm tra giống VNPay: đơn tồn tại, thuộc về user, là MOMO, chưa thanh toán.
   * Khác VNPay: phải gọi MoMo API (server→server) để lấy payUrl.
   */
  async getMomoUrlForOrder(
    userId: string,
    orderId: string,
  ): Promise<{ paymentUrl: string }> {
    if (!ObjectId.isValid(orderId)) {
      throw new BadRequestException('ID đơn hàng không hợp lệ');
    }
    const order = await this.ordersRepository.findOne({
      where: { _id: new ObjectId(orderId) },
    });
    if (!order) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }
    if (order.userId !== userId) {
      throw new BadRequestException('Đơn hàng không thuộc về bạn');
    }
    if (order.paymentMethod !== PaymentMethod.MOMO) {
      throw new BadRequestException('Đơn hàng này không thanh toán qua MoMo');
    }
    if (order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('Đơn hàng đã được thanh toán');
    }
    // Đơn đã bị hủy (do lần thanh toán trước thất bại/hết hạn → đã hoàn kho).
    // Không cho trả tiền tiếp vì hàng đã trả về kho; khách phải đặt đơn mới.
    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Đơn hàng đã bị hủy do thanh toán trước đó thất bại, vui lòng đặt lại',
      );
    }

    // Mỗi lần bấm thanh toán = 1 transaction mới (giữ lịch sử các lần thử).
    const tx = await this.transactionsService.create({
      orderId: order._id.toString(),
      userId: order.userId,
      provider: TransactionProvider.MOMO,
      amount: order.total,
      txnRef: String(Date.now()),
    });

    const paymentUrl = await this.momoService.createPayment({
      orderId: tx.txnRef, // MoMo dùng làm orderId, ta map ngược qua txnRef
      amount: order.total,
      orderInfo: `Thanh toan don hang ${order._id.toString()}`,
    });

    return { paymentUrl };
  }

  /**
   * Xử lý kết quả MoMo redirect về (Return URL).
   * Đối xứng handleVnpayReturn. Idempotent: đơn đã PAID không xử lý lại.
   */
  async handleMomoReturn(
    query: Record<string, any>,
  ): Promise<{ success: boolean; orderId: string | null; message: string }> {
    const result = this.momoService.verifyReturn(query);

    if (!result.valid) {
      return { success: false, orderId: null, message: 'Chữ ký không hợp lệ' };
    }

    // MoMo orderId chính là txnRef của transaction ta đã tạo khi bấm thanh toán
    const tx = await this.transactionsService.findByTxnRef(result.orderId);
    if (!tx) {
      return {
        success: false,
        orderId: null,
        message: 'Không tìm thấy giao dịch tương ứng',
      };
    }

    const order = await this.ordersRepository.findOne({
      where: { _id: new ObjectId(tx.orderId) },
    });
    if (!order) {
      return {
        success: false,
        orderId: null,
        message: 'Không tìm thấy đơn hàng tương ứng',
      };
    }

    const orderId = order._id.toString();

    if (tx.status === TransactionStatus.SUCCESS) {
      return { success: true, orderId, message: 'Đơn hàng đã được thanh toán' };
    }

    // MoMo: resultCode '0' = thành công (query trả về dạng chuỗi)
    if (result.resultCode === '0') {
      await this.transactionsService.markSuccess(tx, {
        providerTxnNo: result.transId,
        responseCode: result.resultCode,
        raw: query,
      });
      order.paymentStatus = PaymentStatus.PAID;
      order.paidAt = new Date();
      await this.ordersRepository.save(order);
      return { success: true, orderId, message: 'Thanh toán thành công' };
    }

    // Thất bại / hết hạn / khách hủy — đánh dấu transaction failed, rồi hủy
    // đơn + hoàn kho lại (kho đã bị trừ lúc đặt hàng).
    await this.transactionsService.markFailed(tx, {
      responseCode: result.resultCode,
      raw: query,
    });
    await this.cancelAndRestock(order);
    return {
      success: false,
      orderId,
      message: 'Thanh toán không thành công hoặc đã bị hủy',
    };
  }
}
