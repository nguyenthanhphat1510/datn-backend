import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';

/**
 * Gửi email giao dịch qua Brevo HTTP API (không dùng SMTP/SDK — chỉ axios).
 * Chọn Brevo vì chỉ cần verify SENDER EMAIL, không cần sở hữu domain để verify
 * DNS — hợp với việc deploy trên onrender.com / vercel.app.
 *
 * Mọi lỗi gửi mail đều được nuốt và chỉ ghi log: phía trên (forgot-password)
 * luôn trả về một message chung, nếu ném lỗi ra sẽ vô tình tiết lộ email nào
 * có tồn tại trong hệ thống.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  /** Gửi mail chứa link đặt lại mật khẩu. Trả về true nếu Brevo nhận request. */
  async sendResetPasswordEmail(
    to: string,
    fullName: string | null,
    resetLink: string,
  ): Promise<boolean> {
    const apiKey = this.configService.get<string>('BREVO_API_KEY');
    const fromEmail = this.configService.get<string>('MAIL_FROM_EMAIL');
    const fromName = this.configService.get<string>('MAIL_FROM_NAME', 'TP Agri');

    if (!apiKey || !fromEmail) {
      // Chưa cấu hình → log link ra console để vẫn test được luồng ở local.
      this.logger.warn(
        `Thiếu BREVO_API_KEY hoặc MAIL_FROM_EMAIL trong .env — không gửi được mail. Link reset cho ${to}: ${resetLink}`,
      );
      return false;
    }

    try {
      await firstValueFrom(
        this.httpService.post(
          BREVO_SEND_URL,
          {
            sender: { email: fromEmail, name: fromName },
            to: [{ email: to, name: fullName || to }],
            subject: 'Đặt lại mật khẩu tài khoản TP Agri',
            htmlContent: this.buildResetPasswordHtml(fullName, resetLink),
          },
          {
            headers: {
              'api-key': apiKey,
              'Content-Type': 'application/json',
              accept: 'application/json',
            },
            timeout: 10000,
          },
        ),
      );
      this.logger.log(`Đã gửi mail đặt lại mật khẩu tới ${to}`);
      return true;
    } catch (error) {
      const detail =
        (error as any)?.response?.data ?? (error as Error)?.message ?? error;
      this.logger.error(
        `Gửi mail đặt lại mật khẩu tới ${to} thất bại: ${JSON.stringify(detail)}`,
      );
      return false;
    }
  }

  /** Template HTML inline-style (client email không hỗ trợ <style> ổn định). */
  private buildResetPasswordHtml(
    fullName: string | null,
    resetLink: string,
  ): string {
    const greeting = fullName ? `Xin chào ${fullName},` : 'Xin chào,';
    return `
<div style="margin:0;padding:24px;background-color:#e5e7eb;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #d1d5db;">
    <div style="background:#007e42;padding:20px 28px;">
      <h1 style="margin:0;color:#ffffff;font-size:20px;">TP Agri</h1>
    </div>
    <div style="padding:28px;color:#1f2937;font-size:14px;line-height:1.6;">
      <p style="margin:0 0 12px;">${greeting}</p>
      <p style="margin:0 0 20px;">
        Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn.
        Nhấn nút bên dưới để tạo mật khẩu mới.
      </p>
      <p style="margin:0 0 24px;text-align:center;">
        <a href="${resetLink}"
           style="display:inline-block;background:#007e42;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:9999px;font-weight:bold;font-size:14px;">
          Đặt lại mật khẩu
        </a>
      </p>
      <p style="margin:0 0 12px;color:#6b7280;font-size:13px;">
        Liên kết này chỉ dùng được <strong>một lần</strong> và sẽ hết hạn sau <strong>30 phút</strong>.
      </p>
      <p style="margin:0 0 12px;color:#6b7280;font-size:13px;">
        Nếu bạn không yêu cầu đổi mật khẩu, hãy bỏ qua email này — mật khẩu hiện tại của bạn vẫn an toàn.
      </p>
      <p style="margin:20px 0 0;color:#9ca3af;font-size:12px;word-break:break-all;">
        Nút không bấm được? Sao chép liên kết sau vào trình duyệt:<br />${resetLink}
      </p>
    </div>
  </div>
</div>`.trim();
  }
}
