/**
 * Tính phí vận chuyển theo khoảng cách từ kho shop tới địa chỉ nhận.
 *
 * Khoảng cách LẤY TỪ gogoduk /v1/directions (đường đi thật) — xem
 * DirectionsService. Haversine (đường chim bay) ở file này chỉ còn là phương án
 * DỰ PHÒNG khi gọi API không được: thiếu config, upstream lỗi/timeout. Không xóa
 * hẳn vì phí ship phải luôn chốt được, không thể để lỗi mạng chặn cả đơn hàng.
 *
 * Đường chim bay luôn NGẮN HƠN đường xe chạy nên phí dự phòng có xu hướng thấp
 * hơn phí thật — chấp nhận lệch về phía có lợi cho khách, hơn là thu vống lên.
 *
 * LƯU Ý: SHOP_LOCATION lat/lon ở đây phải ĐỒNG BỘ với frontend
 * (frontend/src/lib/shop-location.ts). Hai package không chia sẻ code nên
 * giữ tay; nếu đổi vị trí shop nhớ sửa cả hai nơi.
 */

// Toạ độ kho — Trường ĐH Kỹ thuật - Công nghệ Cần Thơ.
export const SHOP_LOCATION = { lat: 10.0467807, lon: 105.7680453 } as const;

/**
 * BẢNG GIÁ BẬC THANG — phí cố định theo mức quãng đường.
 *
 * Vì sao bậc thang thay vì cộng từng km (đây là chỗ đã đổi): giá cũ
 * `15.000 + (km-5) × 3.000, trần 60.000` có hai chỗ dở —
 *  - Khách khó đoán trước phải trả bao nhiêu, mỗi km lệch một chút là giá đổi.
 *  - Trần 60.000 bị chạm ngay từ km thứ 20, nên đơn 20km và đơn 150km tính phí
 *    y như nhau — phần đi xa shop chịu lỗ hết.
 *
 * Bậc thang thì khách nhìn là biết mình ở mức nào, và mức xa nhất tách hẳn ra.
 *
 * `maxKm: Infinity` ở bậc cuối = trên 50km vẫn GIAO, phụ thu 100.000đ (dù 60km
 * hay 200km) — không chặn đặt hàng.
 *
 * ⚠️ Phải xếp theo maxKm TĂNG DẦN: `feeForDistance` lấy bậc ĐẦU TIÊN khớp.
 */
export const SHIPPING_TIERS: { maxKm: number; fee: number; label: string }[] = [
  { maxKm: 5, fee: 15_000, label: 'Trong 5km' },
  { maxKm: 20, fee: 40_000, label: 'Trên 5km đến 20km' },
  { maxKm: 50, fee: 70_000, label: 'Trên 20km đến 50km' },
  { maxKm: Infinity, fee: 100_000, label: 'Trên 50km' },
];

/** Mốc coi là "đơn ở xa" — vượt mốc này thì frontend cảnh báo phí cao. */
export const FAR_DISTANCE_KM = 50;

/** Phí khi KHÔNG đo được quãng đường (địa chỉ chưa có toạ độ) — lấy bậc gần nhất. */
const BASE_FEE = SHIPPING_TIERS[0].fee;

interface LatLon {
  lat: number;
  lon: number;
}

/** Khoảng cách giữa 2 điểm theo công thức Haversine (km). */
export function haversineKm(a: LatLon, b: LatLon): number {
  const R = 6371; // bán kính trái đất (km)
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Quy KHOẢNG CÁCH (km) ra phí ship theo SHIPPING_TIERS. Bảng giá nằm gọn ở đây,
 * không phụ thuộc khoảng cách đo bằng cách nào — nhờ vậy đổi nguồn đo
 * (gogoduk / Haversine) không đụng tới bảng giá, và ngược lại.
 *
 * So SÁT quãng đường thật, KHÔNG làm tròn lên như bản cũ: bậc thang đã nhảy
 * từng nấc rồi, làm tròn thêm chỉ khiến 5.02km bị đẩy sang bậc 20km — chênh
 * 25.000đ chỉ vì 20 mét.
 */
export function feeForDistance(distanceKm: number): number {
  return tierForDistance(distanceKm).fee;
}

/** Bậc giá áp dụng cho một quãng đường. */
function tierForDistance(distanceKm: number): (typeof SHIPPING_TIERS)[number] {
  // Bậc cuối có maxKm = Infinity nên luôn khớp; `??` chỉ để TypeScript yên tâm.
  return (
    SHIPPING_TIERS.find((t) => distanceKm <= t.maxKm) ??
    SHIPPING_TIERS[SHIPPING_TIERS.length - 1]
  );
}

/**
 * Tính phí ship từ kho tới (lat, lon) bằng ĐƯỜNG CHIM BAY.
 *
 * ⚠️ Đây là phương án DỰ PHÒNG. Đường đi chính thức là
 * OrdersService.resolveShippingFee() → gogoduk /v1/directions; hàm này chỉ chạy
 * khi gọi API không được.
 *
 * - thiếu lat/lon (địa chỉ cũ chưa resolve) → phí base (như trong 5km).
 */
export function calcShippingFee(
  lat?: number,
  lon?: number,
): { fee: number; distanceKm: number | null } {
  if (lat == null || lon == null) {
    return { fee: BASE_FEE, distanceKm: null };
  }

  const distanceKm = haversineKm(SHOP_LOCATION, { lat, lon });
  return { fee: feeForDistance(distanceKm), distanceKm };
}
