import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { ObjectId } from 'mongodb';
import * as bcrypt from 'bcryptjs';
import { User, UserRole } from './entities/user.entity';
import { UpdateUserDto } from './dto/update-user.dto';
import { CreateUserDto } from './dto/create-user.dto';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private usersRepository: MongoRepository<User>,
  ) {}

  async create(createUserData: Partial<User>): Promise<User> {
    const user = this.usersRepository.create(createUserData);
    return this.usersRepository.save(user);
  }

  /**
   * [Admin] Tạo user mới với email/mật khẩu/vai trò.
   * Khác register: cho phép set role (user hoặc admin).
   */
  async createByAdmin(
    dto: CreateUserDto,
  ): Promise<{ message: string; user: Omit<User, 'password'> }> {
    const email = dto.email.toLowerCase();

    const existing = await this.findByEmail(email);
    if (existing) {
      throw new ConflictException('Email đã được sử dụng');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const user = await this.create({
      email,
      password: hashedPassword,
      fullName: dto.fullName,
      role: dto.role ?? UserRole.USER,
      isActive: true,
    });

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password: _pwd, ...rest } = user as any;
    return { message: 'Tạo người dùng thành công', user: rest };
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { email: email.toLowerCase() },
    });
  }

  async findById(id: string): Promise<User | null> {
    try {
      return this.usersRepository.findOne({
        where: { _id: new ObjectId(id) },
      });
    } catch {
      return null;
    }
  }

  async findAll(): Promise<Omit<User, 'password'>[]> {
    const users = await this.usersRepository.find();
    // Loại bỏ trường password trước khi trả về
    return users.map(({ password: _pwd, ...rest }) => rest as Omit<User, 'password'>);
  }

  async update(id: string, updateUserDto: UpdateUserDto): Promise<{ message: string; user: Omit<User, 'password'> }> {
    let objectId: ObjectId;
    try {
      objectId = new ObjectId(id);
    } catch {
      throw new NotFoundException('ID không hợp lệ');
    }

    const user = await this.usersRepository.findOne({ where: { _id: objectId } });
    if (!user) throw new NotFoundException('Không tìm thấy người dùng');

    Object.assign(user, updateUserDto);
    const saved = await this.usersRepository.save(user);

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password: _pwd, ...rest } = saved as any;
    return { message: 'Cập nhật thành công', user: rest };
  }

  async remove(id: string): Promise<void> {
    let objectId: ObjectId;
    try {
      objectId = new ObjectId(id);
    } catch {
      throw new NotFoundException('ID không hợp lệ');
    }

    const user = await this.usersRepository.findOne({ where: { _id: objectId } });
    if (!user) throw new NotFoundException('Không tìm thấy người dùng');

    await this.usersRepository.remove(user);
  }

  async findByGoogleId(googleId: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { googleId } });
  }

  /**
   * Tìm user theo HASH sha256 của token reset (xem AuthService.resetPassword).
   * Token thô không bao giờ được lưu nên phải hash trước khi gọi hàm này.
   */
  async findByResetToken(hashedToken: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { resetPasswordToken: hashedToken },
    });
  }

  /**
   * Lưu trực tiếp entity đã sửa. Dùng cho các field nội bộ (token reset,
   * password đã hash) — không đi qua update() vì hàm đó nhận UpdateUserDto.
   */
  async save(user: User): Promise<User> {
    return this.usersRepository.save(user);
  }

  async findOrCreateGoogleUser(data: {
    googleId: string;
    email: string;
    fullName: string;
    avatar: string;
  }): Promise<User> {
    // Bước 1: Tìm theo googleId
    let user = await this.findByGoogleId(data.googleId);
    if (user) return user;

    // Bước 2: Email đã tồn tại (user đăng ký bằng password trước) → liên kết
    user = await this.findByEmail(data.email);
    if (user) {
      user.googleId = data.googleId;
      user.avatar = data.avatar;
      return this.usersRepository.save(user);
    }

    // Bước 3: Tạo user mới hoàn toàn từ Google
    const newUser = this.usersRepository.create({
      googleId: data.googleId,
      email: data.email.toLowerCase(),
      fullName: data.fullName,
      avatar: data.avatar,
      isActive: true,
    } as Partial<User>);
    return this.usersRepository.save(newUser);
  }
}
