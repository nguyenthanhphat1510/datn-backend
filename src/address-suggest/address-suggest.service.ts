import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { AxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';

// Một gợi ý địa chỉ trả về cho client (khớp shape gogoduk /v1/suggest).
export interface AddressPrediction {
  placeId: string;
  text: string;
  mainText: string;
  secondaryText: string;
}

export interface SuggestResult {
  predictions: AddressPrediction[];
}

// Địa chỉ chi tiết trả về từ gogoduk /v1/place/resolve.
export interface PlaceDetail {
  placeId: string;
  name: string;
  address: string;
  lat: number;
  lon: number;
  district: string;
  city: string;
  country: string;
}

@Injectable()
export class AddressSuggestService {
  private readonly logger = new Logger(AddressSuggestService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Mô tả một biến env đủ để soi cấu hình sai mà không in nguyên giá trị secret
   * ra log (log Vercel ai đọc được là lấy được key).
   * Bắt được: thiếu biến, rỗng, paste dư khoảng trắng/xuống dòng, nhầm key khác.
   */
  private describeEnv(name: string, value: string | undefined): string {
    if (value === undefined) return `${name}=<undefined>`;
    if (value === '') return `${name}=<rỗng>`;

    const trimmed = value.trim();
    const flags: string[] = [`len=${value.length}`];
    if (trimmed.length !== value.length) {
      flags.push(`CÓ khoảng trắng thừa (len sau trim=${trimmed.length})`);
    }
    if (/[\r\n]/.test(value)) flags.push('CÓ xuống dòng');

    // Chỉ lộ 4 ký tự đầu/cuối, đủ để đối chiếu với key ở local.
    const masked =
      trimmed.length <= 8
        ? '****'
        : `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
    return `${name}=${masked} (${flags.join(', ')})`;
  }

  /**
   * Gộp status + body upstream vào log. gogoduk thường nói rõ lý do 403 trong
   * body (sai key / thiếu scope / hết quota) — thiếu cái này thì không phân biệt
   * được các trường hợp đó.
   */
  private describeError(err: unknown): string {
    const axiosErr = err as AxiosError;
    if (axiosErr?.isAxiosError) {
      const status = axiosErr.response?.status ?? '<không có response>';
      const body = axiosErr.response?.data;
      const bodyText =
        body === undefined
          ? '<rỗng>'
          : typeof body === 'string'
            ? body.slice(0, 500)
            : JSON.stringify(body).slice(0, 500);
      const url = axiosErr.config?.url ?? '<không rõ url>';
      return `status=${status} url=${url} code=${axiosErr.code ?? '-'} body=${bodyText}`;
    }
    return err instanceof Error ? err.message : String(err);
  }

  /**
   * Proxy gọi gogoduk /v1/suggest — giữ API key ở server, không lộ ra client.
   * Lỗi/giới hạn upstream → trả mảng rỗng để không làm vỡ form phía frontend.
   */
  async suggest(input: string): Promise<SuggestResult> {
    const query = (input ?? '').trim();
    if (query.length < 2) {
      return { predictions: [] };
    }

    const baseUrl = this.configService.get<string>('GOGODUK_API_URL');
    const apiKey = this.configService.get<string>('GOGODUK_API_KEY');

    if (!baseUrl || !apiKey) {
      this.logger.warn(
        `Thiếu GOGODUK_API_URL hoặc GOGODUK_API_KEY trong .env — ` +
          `${this.describeEnv('GOGODUK_API_URL', baseUrl)} | ` +
          `${this.describeEnv('GOGODUK_API_KEY', apiKey)}`,
      );
      return { predictions: [] };
    }

    try {
      const res = await firstValueFrom(
        this.httpService.get<SuggestResult>(`${baseUrl}/v1/suggest`, {
          params: { input: query, lang: 'vi' },
          headers: { 'X-API-Key': apiKey },
        }),
      );
      // Đảm bảo luôn trả về shape { predictions: [] }
      return { predictions: res.data?.predictions ?? [] };
    } catch (err) {
      this.logger.error(
        `Gọi gogoduk suggest thất bại: ${this.describeError(err)} | ` +
          `${this.describeEnv('GOGODUK_API_URL', baseUrl)} | ` +
          `${this.describeEnv('GOGODUK_API_KEY', apiKey)}`,
      );
      return { predictions: [] };
    }
  }

  /**
   * Proxy gọi gogoduk /v1/place/resolve — lấy địa chỉ chi tiết (lat/lon/quận/thành phố)
   * từ placeId của một gợi ý. Giữ API key ở server.
   * Trả về null nếu thiếu config / placeId rỗng / upstream lỗi.
   */
  async resolve(placeId: string): Promise<PlaceDetail | null> {
    const id = (placeId ?? '').trim();
    if (!id) {
      return null;
    }

    const baseUrl = this.configService.get<string>('GOGODUK_API_URL');
    const apiKey = this.configService.get<string>('GOGODUK_API_KEY');

    if (!baseUrl || !apiKey) {
      this.logger.warn(
        `Thiếu GOGODUK_API_URL hoặc GOGODUK_API_KEY trong .env — ` +
          `${this.describeEnv('GOGODUK_API_URL', baseUrl)} | ` +
          `${this.describeEnv('GOGODUK_API_KEY', apiKey)}`,
      );
      return null;
    }

    try {
      const res = await firstValueFrom(
        this.httpService.get<{ result: PlaceDetail }>(
          `${baseUrl}/v1/place/resolve`,
          {
            params: { id, lang: 'vi' },
            headers: { 'X-API-Key': apiKey },
          },
        ),
      );
      return res.data?.result ?? null;
    } catch (err) {
      this.logger.error(
        `Gọi gogoduk resolve thất bại: ${this.describeError(err)} | ` +
          `${this.describeEnv('GOGODUK_API_URL', baseUrl)} | ` +
          `${this.describeEnv('GOGODUK_API_KEY', apiKey)}`,
      );
      return null;
    }
  }
}
