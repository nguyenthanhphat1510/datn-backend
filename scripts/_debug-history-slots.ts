import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { ChatMessageDto } from '../src/chatbot/dto/chat.dto';

/**
 * Script ĐO: tái hiện ĐÚNG mảng messages mà chat() nhận ở lượt 2 (có tin assistant
 * kèm marker ẩn) rồi soi slotsFromHistory trả về gì.
 *
 * Mục đích: tìm vì sao decideNext gọi trực tiếp thì ra "completed" mà chat() lại
 * đi hỏi thêm — tức state trong chat() thiếu slot cũ.
 */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const bot = app.get(ChatbotService) as any;

  // Lượt 1: user hỏi, bot hỏi lại phanBo (marker ẩn ở cuối).
  const m1: ChatMessageDto[] = [{ role: 'user', content: 'lúa có các đốm nâu' }];
  const r1 = await bot.chat(m1);
  const st1 = bot.decodeState(r1.reply);
  console.log('LƯỢT 1 — state nhúng trong reply:');
  console.log('   ' + JSON.stringify(st1));
  console.log(
    `   độ dài reply: ${r1.reply.length} ký tự ` +
      `(phần nhìn thấy: ${r1.reply.replace(/[⁠​‌]/g, '').length})`,
  );

  await new Promise((r) => setTimeout(r, 4500));

  // Lượt 2: mảng messages ĐÚNG như FE gửi — user, assistant(có state ẩn), user.
  const m2: ChatMessageDto[] = [
    { role: 'user', content: 'lúa có các đốm nâu' },
    { role: 'assistant', content: r1.reply },
    { role: 'user', content: 'đốm tròn nhỏ như hạt vừng, rải rác riêng lẻ nhiều vết' },
  ];

  console.log('\n=== state đọc lại ở lượt 2 ===');
  console.log('   ' + JSON.stringify(bot.lastDiagnosisState(m2)));

  console.log('\n=== chat() lượt 2 ===');
  const r2 = await bot.chat(m2);
  console.log('   diagnosis:', r2.diagnosis ? r2.diagnosis.disease : 'KHÔNG CHỐT');
  const st2 = bot.decodeState(r2.reply);
  console.log('   state sau lượt 2:', st2 ? JSON.stringify(st2) : '(không có — đã chốt)');
  console.log('   reply:', r2.reply.replace(/[⁠​‌]/g, '').slice(0, 140));

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
