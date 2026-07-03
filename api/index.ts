/**
 * Entry point cho Vercel Serverless Functions.
 * Vercel build file này rồi gọi handler cho MỌI request (xem vercel.json).
 *
 * App Nest được khởi tạo 1 lần rồi cache lại (biến `cachedServer`) để các
 * request nóng (warm) tái dùng — tránh reconnect MongoDB mỗi request.
 */
import serverlessExpress from '@codegenie/serverless-express';
import { createApp } from '../src/main';

let cachedServer: any;

async function bootstrapServer() {
  const app = await createApp();
  await app.init(); // KHÔNG listen; serverless-express tự xử lý request
  const expressApp = app.getHttpAdapter().getInstance();
  return serverlessExpress({ app: expressApp });
}

export default async function handler(req: any, res: any) {
  if (!cachedServer) {
    cachedServer = await bootstrapServer();
  }
  return cachedServer(req, res);
}
