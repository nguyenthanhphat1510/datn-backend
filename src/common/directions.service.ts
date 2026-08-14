import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { SHOP_LOCATION } from './shipping';

/**
 * Khoảng cách đường đi thật từ kho tới địa chỉ nhận, lấy từ gogoduk
 * /v1/directions.
 *
 * Vì sao gọi API thay vì tự tính Haversine: Haversine là khoảng cách CHIM BAY,
 * luôn ngắn hơn quãng đường xe thật sự chạy. Ở miền Tây chênh lệch này lớn —
 * hai điểm cách nhau 3km đường chim bay có thể phải đi vòng 8km vì kẹt sông,
 * phải qua cầu. Tính phí theo đường chim bay là shop chịu lỗ phần đi vòng đó.
 *
 * API key giữ ở server (giống AddressSuggestService) — frontend không gọi thẳng
 * gogoduk mà đi qua endpoint của mình.
 */

/** Kết quả đo quãng đường. */
export interface RouteDistance {
  /** Quãng đường (km). */
  distanceKm: number;
  /** Thời gian đi dự kiến (giây). Null nếu upstream không trả. */
  durationSec: number | null;
  /**
   * `true` khi gogoduk trả `status: "OK"` (tuyến đường thật).
   * `false` khi gogoduk trả `"ESTIMATED"` — nó không nối được 2 điểm nên ước
   * lượng theo đường thẳng, tức là chất lượng ngang Haversine chứ không hơn.
   * Chỗ gọi dùng cờ này để biết con số có đáng tin không.
   */
  isRealRoute: boolean;
}

@Injectable()
export class DirectionsService {
  private readonly logger = new Logger(DirectionsService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Đo quãng đường xe máy từ kho tới (lat, lon).
   *
   * Trả `null` khi KHÔNG đo được (thiếu config, upstream lỗi/timeout, response
   * dị dạng) — chỗ gọi phải tự quay về Haversine. Không ném lỗi: phí ship không
   * đáng để làm hỏng cả lượt đặt hàng.
   */
  async distanceFromShop(lat: number, lon: number): Promise<RouteDistance | null> {
    const baseUrl = this.configService.get<string>('GOGODUK_API_URL');
    const apiKey = this.configService.get<string>('GOGODUK_API_KEY');

    if (!baseUrl || !apiKey) {
      this.logger.warn('Thiếu GOGODUK_API_URL hoặc GOGODUK_API_KEY trong .env');
      return null;
    }

    try {
      const res = await firstValueFrom(
        this.httpService.get<GogodukDirectionsResponse>(
          `${baseUrl}/v1/directions`,
          {
            params: {
              // Thứ tự bắt buộc là "lat,lng" theo tài liệu gogoduk.
              origin: `${SHOP_LOCATION.lat},${SHOP_LOCATION.lon}`,
              destination: `${lat},${lon}`,
              // Giao hàng nông sản/vật tư ở Cần Thơ chủ yếu bằng xe máy, và
              // motobike đi được nhiều đường nhỏ hơn nên quãng đường sát thực tế
              // hơn profile car.
              vehicle: 'motobike',
            },
            headers: { 'X-API-Key': apiKey },
            // Chặn treo: khách đang đứng chờ ở trang thanh toán, thà rơi về
            // Haversine còn hơn để nút "Đặt hàng" đơ vô thời hạn.
            timeout: 5000,
          },
        ),
      );

      const leg = res.data?.routes?.[0]?.legs?.[0];
      const meters = leg?.distance?.value;

      // value tính bằng MÉT (theo tài liệu) → đổi sang km.
      if (typeof meters !== 'number' || !Number.isFinite(meters) || meters < 0) {
        this.logger.warn('gogoduk /v1/directions trả về dữ liệu không hợp lệ');
        return null;
      }

      const seconds = leg?.duration?.value;

      return {
        distanceKm: meters / 1000,
        durationSec:
          typeof seconds === 'number' && Number.isFinite(seconds)
            ? seconds
            : null,
        isRealRoute: res.data?.status === 'OK',
      };
    } catch (err) {
      // 403 INSUFFICIENT_SCOPE là ca RẤT dễ gặp và khó đoán nếu chỉ thấy "403":
      // key gogoduk hiện tại có scope places/geocoding (đủ cho suggest + resolve)
      // nhưng /v1/directions đòi thêm `routing:read`. Nói thẳng ra để người đọc
      // log biết phải đi xin scope, không phải đi sửa code.
      const status = (err as { response?: { status?: number } })?.response
        ?.status;
      if (status === 403) {
        this.logger.error(
          'gogoduk /v1/directions trả 403 — API key thiếu scope "routing:read" ' +
            '(key hiện chỉ có places/geocoding). Phí ship đang tạm tính bằng ' +
            'đường chim bay; xin bổ sung scope để tính theo quãng đường thật.',
        );
      } else {
        this.logger.error(
          `Gọi gogoduk directions thất bại: ${err instanceof Error ? err.message : err}`,
        );
      }
      return null;
    }
  }
}

/* Shape phản hồi của gogoduk /v1/directions — chỉ khai báo phần mình đọc tới. */
interface GogodukDirectionsResponse {
  status?: string; // "OK" | "ESTIMATED"
  routes?: {
    legs?: {
      distance?: { text?: string; value?: number }; // value: mét
      duration?: { text?: string; value?: number }; // value: giây
    }[];
  }[];
}
