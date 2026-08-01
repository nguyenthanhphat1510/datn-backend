import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { DimScoringService } from '../src/diseases/dim-scoring.service';
import { THRESHOLDS } from '../src/chatbot/diagnosis-flow';

/**
 * Script ĐO: in điểm chi tiết cho 2 ca _measure-diagnosis-flow.ts không chốt được
 * (Đạo ôn lá tả 3 lượt, Bạc lá tả đủ 1 lượt) để biết vướng ngưỡng nào — điểm sàn,
 * gap, hay số chiều.
 */
const CASES: { ten: string; slots: any }[] = [
  {
    ten: 'Đạo ôn lá — slot sau 3 lượt (mong đợi chốt Đạo ôn lá)',
    slots: {
      viTri: ['trên lá'],
      hinhDang: ['hình thoi', 'hai đầu nhọn'],
      mauSac: ['giữa xám tro', 'viền nâu'],
    },
  },
  {
    ten: 'Bạc lá — slot 1 lượt tả đủ (mong đợi chốt Bạc lá)',
    slots: {
      viTri: ['mép lá', 'chóp lá'],
      mauSac: ['khô bạc trắng'],
      phanBo: ['cháy liền một vệt dài'],
    },
  },
  // Đối chứng: 2 ca CHỐT ĐƯỢC, để so xem điểm khác nhau chỗ nào.
  {
    ten: 'ĐỐI CHỨNG Đốm nâu (đã chốt 77%)',
    slots: {
      viTri: ['trên lá'],
      hinhDang: ['đốm tròn nhỏ', 'như hạt vừng'],
      mauSac: ['nâu', 'quầng vàng'],
    },
  },
  {
    ten: 'ĐỐI CHỨNG Lem lép hạt (đã chốt 77%)',
    slots: {
      viTri: ['vỏ hạt lúa'],
      hinhDang: ['mảng loang lổ'],
      mauSac: ['nâu đen'],
    },
  },
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const svc = app.get(DimScoringService);

  console.log(
    `NGƯỠNG: điểm >= ${THRESHOLDS.MIN_SCORE_TO_CONCLUDE}, ` +
      `gap >= ${THRESHOLDS.MIN_GAP_TO_CONCLUDE}, ` +
      `chiều bắt buộc = ${THRESHOLDS.REQUIRED_DIMS.join('+')}\n`,
  );

  for (const kase of CASES) {
    console.log('='.repeat(72));
    console.log(kase.ten);
    console.log('slot: ' + JSON.stringify(kase.slots, null, 0));
    const scores = await svc.scoreDiseases(kase.slots);

    for (const s of scores) {
      const dims = Object.entries(s.perDim)
        .map(([d, v]) => `${d}=${(v as number).toFixed(3)}`)
        .join(' ');
      console.log(`  ${s.score.toFixed(3)}  ${s.name.padEnd(22)} ${dims}`);
    }

    const gap = scores.length > 1 ? scores[0].score - scores[1].score : 1;
    const okDiem = scores[0].score >= THRESHOLDS.MIN_SCORE_TO_CONCLUDE;
    const okGap = gap >= THRESHOLDS.MIN_GAP_TO_CONCLUDE;
    console.log(
      `  → điểm ${scores[0].score.toFixed(3)} ${okDiem ? 'ĐẠT' : 'THIẾU'} | ` +
        `gap ${gap.toFixed(3)} ${okGap ? 'ĐẠT' : 'THIẾU'}`,
    );
    console.log();
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
