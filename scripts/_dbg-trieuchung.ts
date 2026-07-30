import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error','warn','debug','log'] });
  const svc = app.get(ChatbotService);
  try {
    const r = await svc.chat([{ role: 'user', content: 'lá có vết hình thoi viền nâu giữa xám trắng' } as any]);
    console.log('OK:', JSON.stringify(r).slice(0, 600));
  } catch (e) {
    console.error('THROWN:', e);
  }
  await app.close();
}
main();
