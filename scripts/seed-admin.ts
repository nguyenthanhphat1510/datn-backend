/**
 * Tạo (hoặc nâng cấp) một tài khoản admin trong collection `users`.
 *
 * Cách chạy (từ thư mục backend/):
 *   npx ts-node scripts/seed-admin.ts
 *   # hoặc: npm run seed:admin
 *
 * Cấu hình qua biến môi trường (có mặc định để chạy nhanh khi dev):
 *   ADMIN_EMAIL     (mặc định: admin@datn.local)
 *   ADMIN_PASSWORD  (mặc định: admin123)
 *   ADMIN_NAME      (mặc định: Quản trị viên)
 *
 * Idempotent theo email:
 * - Email chưa tồn tại  → tạo user mới role='admin', isActive=true.
 * - Email đã tồn tại     → cập nhật role='admin' (và đổi mật khẩu nếu truyền vào),
 *                          để "nâng cấp" một tài khoản thường thành admin.
 *
 * Lưu ý: dùng MongoClient trực tiếp (giống seed-diseases.ts), KHÔNG qua TypeORM,
 * nên phải tự hash mật khẩu bằng bcryptjs giống AuthService.
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import * as bcrypt from 'bcryptjs';

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('Thiếu MONGODB_URI trong .env');
    process.exit(1);
  }

  const email = (process.env.ADMIN_EMAIL ?? 'admin@datn.local').toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? 'admin123';
  const fullName = process.env.ADMIN_NAME ?? 'Quản trị viên';

  // Hash mật khẩu giống AuthService.register (salt rounds = 10).
  const hashedPassword = await bcrypt.hash(password, 10);

  const client = new MongoClient(uri);
  await client.connect();
  console.log('✅ Kết nối MongoDB thành công');

  try {
    const users = client.db().collection('users');
    const existing = await users.findOne({ email });

    if (existing) {
      await users.updateOne(
        { email },
        {
          $set: {
            role: 'admin',
            password: hashedPassword,
            isActive: true,
            updatedAt: new Date(),
          },
        },
      );
      console.log(`✅ Đã nâng cấp tài khoản "${email}" thành ADMIN (và đặt lại mật khẩu).`);
    } else {
      await users.insertOne({
        email,
        password: hashedPassword,
        fullName,
        role: 'admin',
        isActive: true,
        googleId: null,
        avatar: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      console.log(`✅ Đã tạo tài khoản ADMIN mới: "${email}".`);
    }

    console.log('──────────────────────────────────────');
    console.log(`  Email:    ${email}`);
    console.log(`  Mật khẩu: ${password}`);
    console.log('  Đăng nhập tại trang admin: /login');
    console.log('──────────────────────────────────────');
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('❌ Seed admin thất bại:', err);
  process.exit(1);
});
