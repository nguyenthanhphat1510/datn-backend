/**
 * Entry point cho Vercel Serverless Functions.
 * Vercel gọi handler này cho MỌI request (xem vercel.json).
 *
 * NestJS bên trong dùng Express, mà Vercel hỗ trợ thẳng handler (req, res) kiểu
 * Express — nên KHÔNG cần serverless-express adapter (adapter đó cố đoán "event
 * source" kiểu AWS Lambda và crash trên Vercel). Ta chỉ lấy Express instance của
 * Nest rồi trả thẳng cho Vercel.
 *
 * App Nest được khởi tạo 1 lần rồi cache (biến `cachedApp`) để request nóng tái
 * dùng — tránh reconnect MongoDB mỗi request.
 */
import { createApp } from '../src/main';

let cachedHandler: any;

async function bootstrap() {
  const app = await createApp();
  await app.init(); // KHÔNG listen; Vercel tự nhận request
  return app.getHttpAdapter().getInstance(); // Express instance (req, res) => void
}

export default async function handler(req: any, res: any) {
  if (!cachedHandler) {
    cachedHandler = await bootstrap();
  }
  return cachedHandler(req, res);
}
