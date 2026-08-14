// src/orders/orders.service.ts

import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
// Giữ import dù @Cron đang bị comment (xem huyDonVnpayQuaHan) — bật lại chỉ cần
// bỏ comment một dòng, khỏi phải nhớ thêm import.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { Cron, CronExpression } from '@nestjs/schedule';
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
import {
  calcShippingFee,
  feeForDistance,
  FAR_DISTANCE_KM,
} from '../common/shipping';
import { DirectionsService } from '../common/directions.service';

/**
 * Nhãn tiếng Việt của từng trạng thái — CHỈ dùng để soạn thông báo lỗi cho người
 * đọc (admin đọc toast). Không dùng enum thô trong câu chữ: `"pending"` /
 * `"shipping"` là chi tiết kỹ thuật, người quản lý đơn không cần biết.
 */
const STATUS_LABEL: Record<OrderStatus, string> = {
  [OrderStatus.PENDING]: 'Chờ xác nhận',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận',
  [OrderStatus.SHIPPING]: 'Đang giao',
  [OrderStatus.DELIVERED]: 'Đã giao',
  [OrderStatus.CANCELLED]: 'Đã hủy',
};

/**
 * Đơn VNPay chưa trả tiền quá bao lâu thì coi như khách đã bỏ (phút).
 *
 * 15 phút là HẠN HIỆU LỰC của link thanh toán VNPay: quá mốc này link tự chết,
 * khách có quay lại cũng không trả được nữa, nên hủy là an toàn. Đặt ngắn hơn thì
 * cắt ngang lúc khách đang thao tác trên app ngân hàng.
 */
const VNPAY_TIMEOUT_MINUTES = 15;

/** Phí ship kèm thông tin để frontend hiển thị (bậc giá, cờ đơn ở xa). */
export interface ShippingFeeResult {
  fee: number;
  /** Quãng đường km; null khi địa chỉ chưa có toạ độ. */
  distanceKm: number | null;
  /** 'route' = đường đi thật (gogoduk); 'haversine' = dự phòng đường chim bay. */
  source: 'route' | 'haversine';
  /** Vượt FAR_DISTANCE_KM → frontend cảnh báo phí ship cao. */
  isFar: boolean;
}
import { VnpayService } from '../payments/vnpay.service';
import { TransactionsService } from '../payments/transactions.service';
import {
  TransactionProvider,
  TransactionStatus,
} from '../payments/entities/transaction.entity';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectRepository(Order)
    private ordersRepository: MongoRepository<Order>,
    private cartService: CartService,
    private productsService: ProductsService,
    private addressesService: AddressesService,
    private vnpayService: VnpayService,
    private transactionsService: TransactionsService,
    private directionsService: DirectionsService,
  ) {}

  /**
   * Chốt phí ship cho một toạ độ — ĐƯỜNG ĐI THẬT qua gogoduk, dự phòng Haversine.
   *
   * Dùng chung cho cả lúc tạo đơn và lúc frontend hỏi trước để hiển thị, nên hai
   * nơi không thể lệch nhau: khách xem thấy bao nhiêu thì trả đúng bấy nhiêu.
   *
   * `isRealRoute === false` nghĩa là gogoduk cũng chỉ ước lượng theo đường thẳng
   * (status ESTIMATED) — vẫn nhận vì con số đó đã nhân hệ số đi vòng, tức là vẫn
   * sát thực tế hơn Haversine thuần.
   */
  async resolveShippingFee(
    lat?: number,
    lon?: number,
  ): Promise<ShippingFeeResult> {
    // Địa chỉ cũ chưa có toạ độ → không đo được bằng cách nào cả, về phí base.
    if (lat == null || lon == null) {
      const { fee, distanceKm } = calcShippingFee(lat, lon);
      return this.moTaPhi(fee, distanceKm, 'haversine');
    }

    const route = await this.directionsService.distanceFromShop(lat, lon);
    if (route) {
      return this.moTaPhi(
        feeForDistance(route.distanceKm),
        route.distanceKm,
        'route',
      );
    }

    // Gọi API hỏng → vẫn phải ra được một con số, không chặn đơn hàng.
    const { fee, distanceKm } = calcShippingFee(lat, lon);
    return this.moTaPhi(fee, distanceKm, 'haversine');
  }

  /**
   * Đóng gói kết quả phí kèm cờ "đơn ở xa" để frontend cảnh báo.
   *
   * Cờ này tính ở backend chứ không để frontend tự so mốc: bảng giá chỉ nên có
   * một nguồn sự thật, đổi mốc thì frontend theo được ngay mà không phải sửa kèm.
   */
  private moTaPhi(
    fee: number,
    distanceKm: number | null,
    source: 'route' | 'haversine',
  ): ShippingFeeResult {
    return {
      fee,
      distanceKm,
      source,
      isFar: distanceKm != null && distanceKm > FAR_DISTANCE_KM,
    };
  }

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
    // Đo bằng quãng đường thật (gogoduk), tự rơi về Haversine nếu API hỏng.
    const { fee: shippingFee } = await this.resolveShippingFee(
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

    // Lưu ý: KHÔNG tạo transaction ở đây. Với VNPay, transaction (kèm mã tham
    // chiếu) chỉ sinh khi khách thực sự bấm "thanh toán" (getVnpayUrl) — mỗi
    // lần bấm là 1 transaction mới → giữ đủ lịch sử.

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

  /**
   * [Admin] Tất cả đơn hàng (phân trang), mới nhất lên đầu.
   *
   * Trả kèm `stats` tính TRÊN TOÀN HỆ THỐNG (không phụ thuộc trang đang xem hay
   * bộ lọc đang chọn). Trước đây admin tự cộng trên mảng `data` của trang hiện
   * tại nên "Chờ xác nhận" chỉ đếm được trong 10 đơn đang hiển thị — sang trang 2
   * là ra số khác, và số đó vô nghĩa với người cần biết còn bao nhiêu đơn phải xử.
   */
  async findAllAdmin(
    status?: OrderStatus,
    pagination: { page?: number; limit?: number } = {},
  ): Promise<{
    data: Order[];
    total: number;
    page: number;
    limit: number;
    stats: { pending: number; revenue: number };
  }> {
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

    return { data, total, page, limit, stats: await this.adminStats() };
  }

  /**
   * Số liệu tổng cho trang quản lý đơn: số đơn chờ xác nhận và doanh thu từ đơn
   * đã giao — tính trên TOÀN BỘ collection.
   *
   * Doanh thu cộng bằng aggregate ngay trong Mongo thay vì nạp hết đơn về rồi
   * `reduce`: shop chạy lâu thì số đơn đã giao chỉ có tăng, kéo hết về Node vừa
   * tốn băng thông vừa phình bộ nhớ cho một con số duy nhất.
   */
  private async adminStats(): Promise<{ pending: number; revenue: number }> {
    const [pending, doanhThu] = await Promise.all([
      this.ordersRepository.count({ status: OrderStatus.PENDING }),
      this.ordersRepository
        .aggregate([
          { $match: { status: OrderStatus.DELIVERED } },
          { $group: { _id: null, total: { $sum: '$total' } } },
        ])
        .toArray() as Promise<{ total?: number }[]>,
    ]);

    return { pending, revenue: doanhThu[0]?.total ?? 0 };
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
      throw new BadRequestException(
        `Đơn hàng đã ở trạng thái "${STATUS_LABEL[to]}"`,
      );
    }
    if (!allowed[from].includes(to)) {
      // Đơn đã kết thúc thì lý do khác hẳn "đi lùi" — nói rõ để admin biết là
      // không có cách nào mở lại, chứ không phải chọn nhầm bước.
      if (allowed[from].length === 0) {
        throw new BadRequestException(
          `Đơn hàng đã "${STATUS_LABEL[from]}" nên không đổi trạng thái được nữa`,
        );
      }
      const choPhep = allowed[from]
        .map((s) => `"${STATUS_LABEL[s]}"`)
        .join(' hoặc ');
      throw new BadRequestException(
        `Không thể chuyển đơn từ "${STATUS_LABEL[from]}" sang ` +
          `"${STATUS_LABEL[to]}". Từ trạng thái này chỉ chuyển sang ${choPhep}.`,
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
    // txnRef dùng timestamp (ms): toàn số, duy nhất theo thời gian; hợp lệ làm
    // vnp_TxnRef.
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
      // Trả tiền xong = đơn tự XÁC NHẬN, admin không phải bấm lại: tiền đã vào
      // nên không còn gì để admin quyết ở bước này (khác COD — phải xác nhận
      // tay vì chưa thu được đồng nào).
      // Chỉ nâng từ PENDING; đơn đã đi xa hơn (shipping/delivered) hay đã hủy
      // thì giữ nguyên, không kéo lùi.
      if (order.status === OrderStatus.PENDING) {
        order.status = OrderStatus.CONFIRMED;
      }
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
   * Dọn đơn VNPay khách bỏ ngang: hủy đơn + HOÀN KHO + đóng transaction treo.
   *
   * VÌ SAO CẦN: kho bị trừ ngay lúc đặt hàng, nhưng chỉ được hoàn lại trong
   * `handleVnpayReturn` — mà hàm đó chỉ chạy khi VNPay redirect khách về. Khách
   * đóng tab giữa chừng thì KHÔNG AI gọi nó: đơn treo PENDING vĩnh viễn và số hàng
   * đã trừ biến mất khỏi kho dù chẳng ai mua. Không có ai báo cho ta biết khách đã
   * bỏ, nên phải tự đi tìm theo định kỳ.
   *
   * ⚠️ GIỚI HẠN ĐÃ BIẾT — ca "trả tiền xong mới đóng tab":
   * Khách bấm xác nhận trên app ngân hàng (TIỀN ĐÃ TRỪ) rồi đóng tab trước khi
   * trình duyệt kịp quay về. Return URL không chạy nên DB vẫn ghi UNPAID, nhìn từ
   * đây GIỐNG HỆT ca khách bỏ ngang → cron sẽ hủy nhầm đơn của người đã trả tiền.
   * Chưa bịt được vì chưa có IPN (VNPay gọi thẳng server, không qua trình duyệt).
   * Xác suất thấp nhưng hậu quả nặng, nên log ở mức warn để còn tra khi khiếu nại.
   *
   * Chạy mỗi 5 phút: đơn quá hạn không gấp, quét thưa đỡ tải DB; trễ tối đa 5 phút.
   *
   * 🔴 ĐANG TẮT (13/08/2026): bỏ comment dòng @Cron dưới đây để bật lại.
   * Trước khi bật, xử `cancelAndRestock` ném NotFoundException khi sản phẩm trong
   * đơn đã bị xóa — gặp thật với đơn 6a33aaf49ff85f180e221f0e, item
   * 6a0eb5890aebe4f180c8b201 không còn trong DB nên cả đơn không hủy được.
   */
  // @Cron(CronExpression.EVERY_5_MINUTES)
  async huyDonVnpayQuaHan(): Promise<void> {
    const hanChot = new Date(Date.now() - VNPAY_TIMEOUT_MINUTES * 60 * 1000);

    // Bốn điều kiện, thiếu một cái là hủy nhầm đơn tốt:
    //  - VNPAY   : đơn COD chưa trả tiền là chuyện bình thường, không đụng
    //  - PENDING : đơn đã CONFIRMED/SHIPPING là đang xử lý thật
    //  - UNPAID  : đã PAID nghĩa là tiền vào rồi
    //  - quá hạn : chưa quá 15 phút thì khách còn đang trả dở
    // Dùng cú pháp Mongo thuần ($lt) chứ KHÔNG dùng LessThan của TypeORM: với
    // driver mongodb, LessThan không được dịch sang toán tử so sánh mà bị đem đi
    // so khớp bằng — query luôn trả 0 kết quả, KHÔNG ném lỗi. Cron sẽ chạy mãi mà
    // chẳng dọn gì và không có dấu hiệu nào báo hỏng (đã đo bằng
    // scripts/_check-lessthan.ts: 11 đơn quá hạn, LessThan trả về 0).
    const donQuaHan = await this.ordersRepository.find({
      where: {
        paymentMethod: PaymentMethod.VNPAY,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.UNPAID,
        createdAt: { $lt: hanChot },
      },
    });

    if (donQuaHan.length === 0) return;

    this.logger.warn(
      `[cron] Tìm thấy ${donQuaHan.length} đơn VNPay quá ${VNPAY_TIMEOUT_MINUTES} phút chưa thanh toán → hủy + hoàn kho`,
    );

    for (const order of donQuaHan) {
      const orderId = order._id.toString();
      try {
        // Đóng các transaction còn treo TRƯỚC, để nếu cancelAndRestock có ném thì
        // không để lại tình trạng đơn đã hủy mà transaction vẫn ghi "đang chờ trả".
        const txs = await this.transactionsService.findByOrder(orderId);
        for (const tx of txs) {
          if (tx.status !== TransactionStatus.PENDING) continue;
          await this.transactionsService.markFailed(tx, {
            // Không phải mã của VNPay trả về — đây là kết luận của hệ thống, đặt
            // tên riêng để đối soát sau khỏi nhầm với mã cổng.
            responseCode: 'TIMEOUT',
            raw: { reason: 'cron_timeout', minutes: VNPAY_TIMEOUT_MINUTES },
          });
        }

        // Tự chống double-restock (thoát sớm nếu đơn đã CANCELLED) nên cron chạy
        // trùng lặp cũng không cộng khống kho.
        await this.cancelAndRestock(order);

        this.logger.warn(
          `[cron] Đã hủy đơn ${orderId} (tạo lúc ${order.createdAt.toISOString()}) và hoàn kho ${order.items.length} mặt hàng`,
        );
      } catch (err) {
        // Một đơn hỏng KHÔNG được làm dừng cả mẻ — các đơn còn lại vẫn phải dọn.
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`[cron] Hủy đơn ${orderId} thất bại: ${msg}`);
      }
    }
  }
}
