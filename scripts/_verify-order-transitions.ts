import 'dotenv/config';
import { OrdersService } from '../src/orders/orders.service';
import { OrderStatus } from '../src/orders/entities/order.entity';

/**
 * Script KIỂM (không đụng DB, không gọi API): xác nhận luật chuyển trạng thái đơn
 * hàng CHỈ CHO TIẾN, không cho lùi — và in ra câu lỗi mà admin sẽ thấy.
 *
 * Vì sao cần: dropdown bên admin (admin/src/lib/order-status.ts ALLOWED_NEXT_STATUS)
 * là BẢN SAO của luật này. Hai bên lệch nhau thì admin bấm được một lựa chọn mà
 * server từ chối → nhìn như app hỏng. Script in ma trận đầy đủ để đối chiếu tay.
 *
 * Chạy (từ backend/):  npx ts-node scripts/_verify-order-transitions.ts
 */

const HET = '\x1b[0m';
const XANH = '\x1b[32m';
const DO = '\x1b[31m';

const TAT_CA: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.SHIPPING,
  OrderStatus.DELIVERED,
  OrderStatus.CANCELLED,
];

/** Luật MONG ĐỢI — phải khớp ALLOWED_NEXT_STATUS bên admin. */
const MONG_DOI: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PENDING]: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  [OrderStatus.CONFIRMED]: [OrderStatus.SHIPPING, OrderStatus.CANCELLED],
  [OrderStatus.SHIPPING]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.CANCELLED]: [],
};

let dung = 0;
let tong = 0;

function kiem(ten: string, dieuKien: boolean, thucTe = '') {
  tong++;
  if (dieuKien) {
    dung++;
  } else {
    console.log(`  ${DO}✗${HET} ${ten}${thucTe ? `\n      ${thucTe}` : ''}`);
  }
}

// Chỉ gọi assertValidTransition (hàm thuần, không chạm DB) nên dựng service với
// dependency rỗng là đủ.
const svc = new (OrdersService as any)(
  {}, {}, {}, {}, {}, {}, {}, {},
) as any;

/** Thử 1 lần chuyển; trả câu lỗi nếu bị chặn, null nếu cho qua. */
function thu(from: OrderStatus, to: OrderStatus): string | null {
  try {
    svc.assertValidTransition(from, to);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

console.log('\n=== Ma trận chuyển trạng thái (hàng = từ, cột = sang) ===\n');
console.log(
  ''.padEnd(16) + TAT_CA.map((s) => s.padEnd(11)).join(''),
);

for (const from of TAT_CA) {
  const o: string[] = [];
  for (const to of TAT_CA) {
    const loi = thu(from, to);
    const choPhep = loi === null;
    const nenChoPhep = MONG_DOI[from].includes(to);

    kiem(
      `${from} → ${to} ${nenChoPhep ? 'phải CHO' : 'phải CHẶN'}`,
      choPhep === nenChoPhep,
      `thực tế: ${choPhep ? 'cho qua' : 'chặn'}`,
    );

    o.push(
      (choPhep ? `${XANH}cho${HET}` : `${DO}chặn${HET}`).padEnd(
        choPhep ? 20 : 21,
      ),
    );
  }
  console.log(from.padEnd(16) + o.join(''));
}

console.log('\n=== Câu lỗi admin sẽ thấy trên toast ===\n');
const VI_DU: [OrderStatus, OrderStatus][] = [
  [OrderStatus.SHIPPING, OrderStatus.PENDING], // đi lùi
  [OrderStatus.PENDING, OrderStatus.DELIVERED], // nhảy cóc
  [OrderStatus.DELIVERED, OrderStatus.SHIPPING], // đơn đã kết thúc
  [OrderStatus.CANCELLED, OrderStatus.PENDING], // đơn đã hủy
  [OrderStatus.PENDING, OrderStatus.PENDING], // giữ nguyên
];
for (const [from, to] of VI_DU) {
  console.log(`  ${from} → ${to}`);
  console.log(`    ${thu(from, to) ?? '(cho qua)'}\n`);
}

console.log(
  `${dung === tong ? XANH : DO}${dung}/${tong} phép chuyển đúng như mong đợi${HET}\n`,
);
process.exit(dung === tong ? 0 : 1);
