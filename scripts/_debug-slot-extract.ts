import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { DimScoringService } from '../src/diseases/dim-scoring.service';

/**
 * Script ĐO: in SLOT THẬT mà Gemini trích ra cho từng câu, rồi chấm điểm trên slot
 * đó. Dùng để tách lỗi khâu TRÍCH (Gemini gán chiều sai/thiếu) khỏi lỗi khâu CHẤM
 * ĐIỂM (chunk không phân biệt được bệnh).
 */
const CAU = [
  // Nguyên văn mô tả triệu chứng bạc lá trong tài liệu — câu DÀI, nhiều màu và
  // nhiều vị trí. Đây là dạng câu làm lộ rõ nhất chuyện xé cụm rồi so MAX.
  'Vết bệnh tạo thành các sọc như giọt dầu từ mép lá gần đỉnh, vết bệnh phát triển dần theo cả chiều dài và chiều rộng tạo thành một vết cháy ở mép và đỉnh lá, màu vàng xám nhạt, giữa vết cháy và phần xanh còn lại của lá có ranh giới rõ ràng bởi một đường nâu sẫm. Vết bệnh có thể lan rộng làm cả phiến lá khô bạc trắng, vào sáng sớm khi còn ướt sương hoặc ngày mưa dầm ẩm ướt trên vết bệnh sinh những giọt keo màu vàng hoặc khô lại thành hạt nhỏ như trứng cá.',
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const chatbot = app.get(ChatbotService) as any;
  const scoring = app.get(DimScoringService);

  for (const cau of CAU) {
    console.log('='.repeat(72));
    console.log(`CÂU: ${cau}`);

    // classifyIntent là private → gọi qua any (script đo, không phải code chạy thật).
    const res = await chatbot.classifyIntent([{ role: 'user', content: cau }]);
    console.log(`intent=${res.intent} mentionedDisease="${res.mentionedDisease}"`);
    console.log('SLOT THẬT: ' + JSON.stringify(res.slots));

    const scores = await scoring.scoreDiseases(res.slots);
    for (const s of scores.slice(0, 3)) {
      const dims = Object.entries(s.perDim)
        .map(([d, v]) => `${d}=${(v as number).toFixed(3)}`)
        .join(' ');
      console.log(`  ${s.score.toFixed(3)}  ${s.name.padEnd(22)} ${dims}`);
    }
    if (scores.length > 1) {
      console.log(`  gap=${(scores[0].score - scores[1].score).toFixed(3)}`);
    }
    console.log();
    await new Promise((r) => setTimeout(r, 4500));
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
