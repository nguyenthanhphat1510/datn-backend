import {
  Injectable,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { UsersService } from '../users/users.service';
import { MailService } from '../common/mail/mail.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { User } from '../users/entities/user.entity';

/** Thời gian sống của link đặt lại mật khẩu. */
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 phút

/**
 * Trả về CÙNG MỘT câu cho mọi trường hợp (email tồn tại hay không, gửi mail
 * thành công hay không) để không lộ email nào đã đăng ký — user enumeration.
 */
const FORGOT_PASSWORD_MESSAGE =
  'Nếu email tồn tại trong hệ thống, chúng tôi đã gửi link đặt lại mật khẩu. Vui lòng kiểm tra hộp thư.';

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private mailService: MailService,
    private configService: ConfigService,
  ) {}

  async register(registerDto: RegisterDto) {
    const { email, password, fullName } = registerDto;

    // Kiểm tra email đã tồn tại chưa
    const existingUser = await this.usersService.findByEmail(email);
    if (existingUser) {
      throw new ConflictException('Email đã được sử dụng');
    }

    // Hash password với bcrypt (salt rounds = 10)
    const hashedPassword = await bcrypt.hash(password, 10);

    // Tạo user mới. Set isActive=true rõ ràng vì MongoDB không áp default của
    // TypeORM khi insert → nếu thiếu, JwtStrategy.validate sẽ coi như bị khóa.
    const user = await this.usersService.create({
      email: email.toLowerCase(),
      password: hashedPassword,
      fullName,
      isActive: true,
    });

    return {
      message: 'Đăng ký thành công',
      user: this.sanitizeUser(user),
      access_token: this.generateToken(user),
    };
  }

  async login(loginDto: LoginDto) {
    const { email, password } = loginDto;

    // Tìm user theo email
    const user = await this.usersService.findByEmail(email);
    if (!user) {
      throw new UnauthorizedException('Email hoặc mật khẩu không đúng');
    }

    // Kiểm tra tài khoản có bị khóa không
    if (!user.isActive) {
      throw new UnauthorizedException('Tài khoản đã bị vô hiệu hóa');
    }

    // So sánh password
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Email hoặc mật khẩu không đúng');
    }

    return {
      message: 'Đăng nhập thành công',
      user: this.sanitizeUser(user),
      access_token: this.generateToken(user),
    };
  }

  async getProfile(userId: string) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new UnauthorizedException('Người dùng không tồn tại');
    }
    return {
      ...this.sanitizeUser(user),
      avatar: user.avatar,
      createdAt: user.createdAt,
    };
  }

  /**
   * Được gọi sau khi Google OAuth xác thực thành công.
   * req.user đã chứa User entity từ GoogleStrategy.validate()
   */
  async googleLogin(user: User) {
    return {
      message: 'Đăng nhập Google thành công',
      user: this.sanitizeUser(user),
      access_token: this.generateToken(user),
    };
  }

  // ────────────────────────────────────────────────────────────
  //  QUÊN / ĐẶT LẠI MẬT KHẨU
  // ────────────────────────────────────────────────────────────

  /**
   * Bước 1: sinh token ngẫu nhiên, lưu HASH của nó vào DB và gửi token THÔ
   * qua email. Ai đọc được hộp thư mới có token thô → đó là bằng chứng người
   * yêu cầu đúng là chủ tài khoản.
   *
   * Luôn trả về FORGOT_PASSWORD_MESSAGE dù email có tồn tại hay không.
   */
  async forgotPassword(email: string) {
    const user = await this.usersService.findByEmail(email);

    // Không tồn tại hoặc bị khoá → im lặng, vẫn trả message chung.
    if (!user || !user.isActive) {
      return { message: FORGOT_PASSWORD_MESSAGE };
    }

    // Token thô gửi qua mail; DB chỉ giữ hash sha256 của nó.
    const rawToken = crypto.randomBytes(32).toString('hex');
    user.resetPasswordToken = this.hashToken(rawToken);
    user.resetPasswordExpires = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    await this.usersService.save(user);

    const frontendUrl =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001';
    await this.mailService.sendResetPasswordEmail(
      user.email,
      user.fullName,
      `${frontendUrl}/dat-lai-mat-khau?token=${rawToken}`,
    );

    return { message: FORGOT_PASSWORD_MESSAGE };
  }

  /**
   * Bước 2: đổi mật khẩu bằng token nhận được từ link trong email.
   *
   * User đăng nhập bằng Google (password = null) cũng đi qua đúng nhánh này:
   * password được gán lần đầu, googleId giữ nguyên → sau đó đăng nhập được cả
   * hai cách. Đây là con đường duy nhất để họ có mật khẩu local vì register
   * chặn email trùng.
   */
  async resetPassword(token: string, newPassword: string) {
    const user = await this.usersService.findByResetToken(this.hashToken(token));

    // Sai token và hết hạn dùng chung một thông báo — không nói rõ cái nào.
    if (
      !user ||
      !user.resetPasswordExpires ||
      user.resetPasswordExpires.getTime() < Date.now()
    ) {
      throw new BadRequestException(
        'Link đặt lại mật khẩu không hợp lệ hoặc đã hết hạn. Vui lòng yêu cầu lại.',
      );
    }

    if (!user.isActive) {
      throw new UnauthorizedException('Tài khoản đã bị vô hiệu hóa');
    }

    user.password = await bcrypt.hash(newPassword, 10);
    // Xoá token để link chỉ dùng được MỘT LẦN (mail cũ nằm lại trong hộp thư).
    user.resetPasswordToken = null as any;
    user.resetPasswordExpires = null as any;
    await this.usersService.save(user);

    return {
      message: 'Đặt lại mật khẩu thành công',
      user: this.sanitizeUser(user),
      access_token: this.generateToken(user),
    };
  }

  /** sha256 — dùng chung cho lúc tạo và lúc tra token, phải khớp nhau. */
  private hashToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
  }

  /** Loại bỏ password trước khi trả về client */
  private sanitizeUser(user: User) {
    return {
      id: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      avatar: user.avatar ?? null,
      role: user.role,
      isActive: user.isActive,
    };
  }

  private generateToken(user: User): string {
    const payload: JwtPayload = {
      sub: user._id.toString(),
      email: user.email,
      role: user.role,
    };
    return this.jwtService.sign(payload);
  }
}

