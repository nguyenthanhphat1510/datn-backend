import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import {
  DimScoringService,
  SymptomSlots,
} from '../src/diseases/dim-scoring.service';
import { decideNext, THRESHOLDS } from '../src/chatbot/diagnosis-flow';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Kiểm chứng luật quyết định SAU KHI bỏ điều kiện "đủ 4 chiều" (08/08/2026).
 *
 * Luật hiện tại = đúng Threshold.pdf Bước 4: chốt khi `s₁ >= t` VÀ `gap >= m`,
 * không quan tâm người dùng đã tả mấy chiều.
 *
 * Hai tập validation/test đều có MỌI dòng đủ 4 chiều, nên macro-F1 đo được không
 * đổi. Thay đổi chỉ lộ ra ở ca ÍT CHIỀU — đó là thứ script này đo.
 *
 * Chạy: npx ts-node scripts/_verify-doc-rule.ts
 */

const CASES: { ten: string; slots: SymptomSlots }[] = [
  {
    ten: 'MỘT chiều, mơ hồ — "lúa bị đốm nâu" (chỉ gọi tên bệnh)',
    slots: { hinhDang: ['đốm nâu'] },
  },
  {
    ten: 'MỘT chiều, rất đặc trưng — hình thoi mắt én',
    slots: { hinhDang: ['hình thoi hai đầu nhọn thuôn như con mắt'] },
  },
  {
    ten: 'HAI chiều, đặc trưng — mép lá + sọc dài giọt dầu',
    slots: {
      viTri: ['mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá'],
      hinhDang: ['sọc dài chạy dọc như vết giọt dầu loang theo mép lá'],
    },
  },
  {
    ten: 'HAI chiều, mơ hồ — "trên lá" + "có đốm"',
    slots: { viTri: ['trên lá'], hinhDang: ['có đốm'] },
  },
  {
    ten: 'BA chiều, bệnh NGOÀI DB (vàng lùn)',
    slots: {
      viTri: ['toàn bộ lá và cả bụi lúa'],
      hinhDang: ['lá xòe ngang 45 độ, bụi lúa thấp lùn hẳn'],
      mauSac: ['lá vàng cam từ chóp lá xuống'],
    },
  },
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const svc = app.get(DimScoringService);

  console.log(
    `\nLUẬT: chốt khi điểm >= ${THRESHOLDS.MIN_SCORE_TO_CONCLUDE} ` +
      `VÀ gap >= ${THRESHOLDS.MIN_GAP_TO_CONCLUDE} (không đòi đủ chiều)\n`,
  );

  for (const kase of CASES) {
    const soChieu = DISEASE_DIMS.filter((d) => kase.slots[d]?.length).length;
    console.log('='.repeat(76));
    console.log(`${kase.ten}   [${soChieu} chiều]`);

    const scores = await svc.scoreDiseases(kase.slots);
    if (!scores.length) {
      console.log('   (không chấm được điểm)');
      continue;
    }

    const gap = scores.length > 1 ? scores[0].score - scores[1].score : 1;
    console.log(
      `   top1 ${scores[0].name} ${scores[0].score.toFixed(3)} | ` +
        `top2 ${scores[1]?.name ?? '—'} ${scores[1]?.score.toFixed(3) ?? '—'} | ` +
        `gap ${gap.toFixed(4)}`,
    );

    // Trạng thái ĐẦU PHIÊN: chưa hỏi gì, chưa có lượt nào.
    const nextDims = await svc.rankDiscriminativeDims(
      scores.slice(0, 3).map((s) => s.slug),
      DISEASE_DIMS.filter((d) => kase.slots[d]?.length),
    );
    const outcome = decideNext(
      { slots: kase.slots, askedDims: [], turnCount: 0 },
      scores,
      nextDims,
      null,
    );

    const mo =
      outcome.kind === 'completed'
        ? `CHỐT → ${outcome.disease.name}`
        : outcome.kind === 'need_more'
          ? `HỎI THÊM (${outcome.dim})`
          : `${outcome.kind} (${(outcome as any).reason ?? ''})`;
    console.log(`   → ${mo}`);
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
