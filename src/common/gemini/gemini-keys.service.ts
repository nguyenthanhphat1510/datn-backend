import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenAI } from '@google/genai';

/**
 * Quản lý NHIỀU API key Gemini: key chính hết quota thì tự chuyển sang key dự phòng.
 *
 * Vì sao cần: free tier giới hạn theo NGÀY (1000 request/ngày cho embedding), nên
 * hết quota giữa buổi demo là chuyện có thật — đã dính khi chạy script đo. Có key
 * dự phòng thì chatbot chạy tiếp thay vì chết cả nhánh chẩn đoán.
 *
 * Đọc theo thứ tự trong .env: `GEMINI_API_KEY` (chính) → `GEMINI_API_KEY-V1`,
 * `GEMINI_API_KEY-V2`, ... (dự phòng). Thiếu key nào thì bỏ qua key đó.
 */
@Injectable()
export class GeminiKeysService {
  private readonly logger = new Logger(GeminiKeysService.name);

  /** Mỗi key một client, giữ đúng thứ tự ưu tiên. */
  private readonly clients: GoogleGenAI[] = [];

  /**
   * Key đang dùng. Chuyển sang key sau khi key hiện tại hết quota, và GIỮ NGUYÊN
   * ở đó — quota tính theo ngày nên quay lại key cũ ngay chỉ tốn thêm một request
   * lỗi cho mỗi lần gọi.
   */
  private current = 0;

  /** Tên biến môi trường của từng key, chỉ để ghi log cho dễ lần. */
  private readonly names: string[] = [];

  constructor(private readonly configService: ConfigService) {
    const doc = (ten: string) => {
      const key = this.configService.get<string>(ten)?.trim();
      if (key) {
        this.clients.push(new GoogleGenAI({ apiKey: key }));
        this.names.push(ten);
      }
    };

    doc('GEMINI_API_KEY');
    // Quét tới V5 rồi dừng: đủ chỗ để thêm key mà không phải sửa code, và không
    // quét vô hạn khi người dùng đánh số cách quãng.
    for (let i = 1; i <= 5; i++) doc(`GEMINI_API_KEY-V${i}`);

    if (this.clients.length === 0) {
      this.logger.warn('Không có GEMINI_API_KEY nào trong .env — chatbot sẽ không chạy');
    } else {
      this.logger.log(
        `Đã nạp ${this.clients.length} key Gemini: ${this.names.join(', ')}`,
      );
    }
  }

  /** Có ít nhất một key hay không. */
  get enabled(): boolean {
    return this.clients.length > 0;
  }

  /**
   * Chạy `goi` với key hiện tại; nếu lỗi vì HẾT QUOTA thì thử lần lượt các key còn lại.
   *
   * Chỉ đổi key khi lỗi đúng là hết quota/quá tải (429, 503, RESOURCE_EXHAUSTED).
   * Lỗi khác — key sai, mạng hỏng, prompt không hợp lệ — ném ra ngay: đổi key
   * không cứu được mà chỉ nhân đôi thời gian chờ và đốt quota của key dự phòng.
   *
   * @throws lỗi gốc của key CUỐI CÙNG nếu mọi key đều hết quota.
   */
  async run<T>(goi: (ai: GoogleGenAI) => Promise<T>): Promise<T> {
    if (this.clients.length === 0) {
      throw new Error('Chưa cấu hình GEMINI_API_KEY');
    }

    let loiCuoi: unknown;

    // Bắt đầu từ key đang dùng, đi vòng hết các key rồi thôi.
    for (let i = 0; i < this.clients.length; i++) {
      const idx = (this.current + i) % this.clients.length;

      try {
        const ketQua = await goi(this.clients[idx]);
        // Thành công bằng key khác → ghi nhận để các lần sau khỏi thử lại key hỏng.
        if (idx !== this.current) {
          this.logger.warn(
            `${this.names[this.current]} hết quota → chuyển sang ${this.names[idx]}`,
          );
          this.current = idx;
        }
        return ketQua;
      } catch (err) {
        loiCuoi = err;
        if (!isQuotaError(err)) throw err;
        this.logger.warn(`${this.names[idx]} hết quota`);
      }
    }

    this.logger.error('MỌI key Gemini đều hết quota');
    throw loiCuoi;
  }
}

/**
 * Lỗi này có phải do HẾT QUOTA / quá tải không (tức là thử key khác sẽ cứu được).
 *
 * Bắt cả `status` số lẫn chuỗi trong message vì SDK @google/genai không đảm bảo
 * hình dạng lỗi: có chỗ ném ApiError có `.status`, có chỗ chỉ là Error với JSON
 * nhét trong message.
 */
export function isQuotaError(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status === 429 || status === 503) return true;

  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('exceeded your current quota') ||
    msg.includes('429') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('overloaded')
  );
}
