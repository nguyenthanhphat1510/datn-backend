import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { DimScoringService, SymptomSlots } from '../src/diseases/dim-scoring.service';
import { THRESHOLDS } from '../src/chatbot/diagnosis-flow';

/**
 * Đối chiếu cách chấm điểm MỚI ($vectorSearch, thang (1+cos)/2) với ngưỡng đã quy
 * đổi trong diagnosis-flow.
 *
 * Mục đích: xác nhận việc đổi từ dot-product trong RAM sang $vectorSearch KHÔNG
 * đổi kết quả chẩn đoán — thứ hạng bệnh phải giữ nguyên, và các ca đúng vẫn vượt
 * ngưỡng còn ca ngoài DB vẫn bị chặn.
 *
 * Cột `cosThô` quy ngược về thang cũ (2*score − 1) để so mắt với số đo trong
 * scripts/_measure-dim-scoring.ts.
 *
 * Chạy:  npx ts-node scripts/_verify-vectorsearch-scoring.ts
 */
const CASES: { ten: string; dung: string | null; slots: SymptomSlots }[] = [
  {
    ten: 'Đạo ôn lá (đủ chiều)',
    dung: 'dao-on-la',
    slots: {
      viTri: ['giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non'],
      hinhDang: ['hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt'],
      mauSac: ['viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng'],
    },
  },
  {
    ten: 'Đốm nâu (đủ chiều)',
    dung: 'dom-nau',
    slots: {
      viTri: ['khắp bề mặt lá, rải đều cả mặt trên và mặt dưới, trên lá già'],
      hinhDang: ['chấm tròn nhỏ, bầu dục giống hạt vừng, hai đầu tròn tù'],
      mauSac: ['màu nâu nhạt, xung quanh mỗi vết có một quầng vàng bao quanh'],
    },
  },
  {
    ten: 'Bạc lá (đủ chiều)',
    dung: 'bac-la-chay-bia-la',
    slots: {
      viTri: ['mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá'],
      hinhDang: ['sọc dài chạy dọc như vết giọt dầu loang theo mép lá'],
      mauSac: ['vết cháy màu vàng xám nhạt rồi khô bạc trắng'],
    },
  },
  {
    ten: 'Đạo ôn cổ bông (đủ chiều)',
    dung: 'dao-on-co-bong',
    slots: {
      viTri: ['cổ bông, cổ gié, ngay chỗ bông nối vào thân'],
      hinhDang: ['vành thắt theo chu vi cổ bông'],
      mauSac: ['chấm màu xám đen thâm đen sạm'],
    },
  },
  {
    ten: 'Lem lép hạt (đủ chiều)',
    dung: 'lem-lep-hat',
    slots: {
      viTri: ['vỏ hạt lúa, trên vỏ trấu và hạt gạo bên trong'],
      hinhDang: ['mảng loang lổ bao phủ, lấm tấm, không có hình dạng cố định'],
      mauSac: ['màu nâu thẫm hoặc mảng nâu đen trên vỏ hạt'],
    },
  },
  {
    ten: 'NGOÀI DB: vàng lùn',
    dung: null,
    slots: {
      viTri: ['toàn bộ cây lúa bị lùn thấp hẳn so với cây xung quanh'],
      hinhDang: ['cây lùn, lá xoè ngang, không có vết đốm'],
      mauSac: ['lá vàng cam từ chóp lá vàng dần xuống'],
    },
  },
  {
    ten: 'NGOÀI DB: rầy nâu cháy',
    dung: null,
    slots: {
      viTri: ['gốc lúa sát mặt nước, thân bẹ dưới'],
      hinhDang: ['cả khóm lúa héo rũ khô cháy thành chòm'],
      mauSac: ['vàng nâu rồi khô cháy như bị lửa táp'],
    },
  },
  {
    ten: 'NGHÈO: chỉ nói "có đốm"',
    dung: null,
    slots: { hinhDang: ['có đốm'] },
  },
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const scoring = app.get(DimScoringService);

  console.log(
    `Ngưỡng (thang Atlas): điểm ≥ ${THRESHOLDS.MIN_SCORE_TO_CONCLUDE}, ` +
      `gap ≥ ${THRESHOLDS.MIN_GAP_TO_CONCLUDE}\n`,
  );
  console.log(
    'ca'.padEnd(30) +
      'top1'.padEnd(22) +
      'điểm'.padEnd(9) +
      'cosThô'.padEnd(9) +
      'gap'.padEnd(9) +
      'đủ điểm+gap',
  );
  console.log('-'.repeat(90));

  let dungThuHang = 0;
  let tongCoDapAn = 0;

  for (const kase of CASES) {
    const scores = await scoring.scoreDiseases(kase.slots);
    if (scores.length === 0) {
      console.log(kase.ten.padEnd(30) + '(không chấm được điểm)');
      continue;
    }

    const top = scores[0];
    const gap = scores.length > 1 ? top.score - scores[1].score : 1;
    const dat =
      top.score >= THRESHOLDS.MIN_SCORE_TO_CONCLUDE &&
      gap >= THRESHOLDS.MIN_GAP_TO_CONCLUDE;

    console.log(
      kase.ten.padEnd(30) +
        top.slug.padEnd(22) +
        top.score.toFixed(4).padEnd(9) +
        (2 * top.score - 1).toFixed(4).padEnd(9) +
        gap.toFixed(4).padEnd(9) +
        (dat ? 'CHỐT' : 'hỏi thêm'),
    );

    if (kase.dung) {
      tongCoDapAn++;
      if (top.slug === kase.dung) dungThuHang++;
    }
  }

  console.log(
    `\nThứ hạng đúng: ${dungThuHang}/${tongCoDapAn} ca có đáp án.`,
  );
  console.log(
    'Mong đợi: 5 ca đủ chiều → CHỐT đúng bệnh; 2 ca ngoài DB + ca nghèo → hỏi thêm.',
  );

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
