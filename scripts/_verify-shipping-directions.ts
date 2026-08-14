import 'dotenv/config';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { DirectionsService } from '../src/common/directions.service';
import {
  SHOP_LOCATION,
  calcShippingFee,
  feeForDistance,
  SHIPPING_TIERS,
} from '../src/common/shipping';

/**
 * Script ĐO (chỉ đọc, gọi gogoduk thật): đối chiếu quãng đường ĐƯỜNG ĐI THẬT
 * (gogoduk /v1/directions) với ĐƯỜNG CHIM BAY (Haversine) trên vài địa chỉ quanh
 * Cần Thơ, và xem phí ship chênh nhau bao nhiêu.
 *
 * Mục đích: xác nhận việc đổi sang gogoduk có thật sự thay đổi con số (nếu hai
 * cột luôn bằng nhau thì hoặc API không được gọi, hoặc đang rơi về fallback).
 *
 * Chạy (từ backend/):  npx ts-node scripts/_verify-shipping-directions.ts
 */

const HET = '\x1b[0m';
const XANH = '\x1b[32m';
const DO = '\x1b[31m';
const VANG = '\x1b[33m';

/** Vài điểm quanh Cần Thơ — gần, trung bình, xa, và một điểm khác tỉnh. */
const DIEM_THU: { ten: string; lat: number; lon: number }[] = [
  { ten: 'Bến Ninh Kiều (rất gần kho)', lat: 10.0339, lon: 105.7882 },
  { ten: 'Sân bay Cần Thơ', lat: 10.0851, lon: 105.7118 },
  { ten: 'Chợ nổi Cái Răng', lat: 10.0059, lon: 105.7757 },
  { ten: 'TP Vĩnh Long (khác tỉnh)', lat: 10.2537, lon: 105.9722 },
  { ten: 'TP Sóc Trăng (khác tỉnh, xa)', lat: 9.6025, lon: 105.9739 },
];

async function main() {
  const svc = new DirectionsService(
    new HttpService(),
    new ConfigService() as any,
  );

  console.log(
    `\nKho: ${SHOP_LOCATION.lat}, ${SHOP_LOCATION.lon}\n` +
      `${'Điểm giao'.padEnd(34)}${'Chim bay'.padStart(10)}${'Đường thật'.padStart(12)}` +
      `${'Phí bay'.padStart(11)}${'Phí thật'.padStart(11)}${'  Nguồn'}`,
  );
  console.log('─'.repeat(96));

  let soLanGoiDuoc = 0;
  let soLanKhacNhau = 0;

  for (const d of DIEM_THU) {
    const bay = calcShippingFee(d.lat, d.lon);
    const that = await svc.distanceFromShop(d.lat, d.lon);

    const kmBay = bay.distanceKm ?? 0;
    const phiBay = bay.fee;

    if (!that) {
      console.log(
        `${d.ten.padEnd(34)}${kmBay.toFixed(1).padStart(8)}km` +
          `${DO}${'GỌI HỎNG'.padStart(12)}${HET}` +
          `${phiBay.toLocaleString('vi-VN').padStart(11)}${'—'.padStart(11)}  ${DO}fallback${HET}`,
      );
      continue;
    }

    soLanGoiDuoc++;
    const phiThat = feeForDistance(that.distanceKm);
    if (Math.abs(that.distanceKm - kmBay) > 0.1) soLanKhacNhau++;

    const nguon = that.isRealRoute
      ? `${XANH}OK${HET}`
      : `${VANG}ESTIMATED${HET}`;

    console.log(
      `${d.ten.padEnd(34)}${kmBay.toFixed(1).padStart(8)}km` +
        `${that.distanceKm.toFixed(1).padStart(10)}km` +
        `${phiBay.toLocaleString('vi-VN').padStart(11)}` +
        `${phiThat.toLocaleString('vi-VN').padStart(11)}  ${nguon}`,
    );
  }

  console.log('─'.repeat(96));
  console.log(
    `Gọi được ${soLanGoiDuoc}/${DIEM_THU.length} điểm; ` +
      `${soLanKhacNhau} điểm có quãng đường KHÁC đường chim bay.`,
  );

  // In bảng giá + vài mốc km để đối chiếu nhanh khi chỉnh SHIPPING_TIERS.
  console.log('\nBảng giá bậc thang đang áp dụng:');
  for (const t of SHIPPING_TIERS) {
    const nguong = t.maxKm === Infinity ? 'không giới hạn' : `≤ ${t.maxKm}km`;
    console.log(
      `  ${t.label.padEnd(22)}${nguong.padStart(16)}  →  ` +
        `${t.fee.toLocaleString('vi-VN').padStart(8)}đ`,
    );
  }

  console.log('\nThử vài mốc km (chú ý điểm nhảy bậc):');
  for (const km of [3, 5, 5.1, 20, 20.4, 35, 50, 50.2, 80, 150]) {
    console.log(
      `  ${String(km).padStart(6)}km → ` +
        `${feeForDistance(km).toLocaleString('vi-VN').padStart(8)}đ`,
    );
  }
  console.log();

  // Không gọi được điểm nào = cấu hình/API hỏng → coi như thất bại.
  process.exit(soLanGoiDuoc > 0 ? 0 : 1);
}

void main();
