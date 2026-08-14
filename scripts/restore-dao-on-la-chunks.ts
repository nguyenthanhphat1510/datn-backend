import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { DimChunksService } from '../src/diseases/dim-chunks.service';
import { DiseaseDim } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Khôi phục 4 chunk của Đạo ôn lá về bản CŨ (trước lần sửa 07/08/2026).
 *
 * Vì sao: bản sửa mới viết gọn gàng hơn nhưng ĐO RA KÉM HƠN hẳn —
 *   Top-1 đúng bệnh   83.0% → 77.4%
 *   macro-F1 (val)    0.7339 → 0.6516
 *   F1 lớp dao-on-la  0.727 → 0.267  (Precision 1.000 nhưng Recall chỉ 0.154:
 *                                     bot chỉ nhận ra 2/13 ca)
 *
 * Nguyên nhân: bản mới rút mất đúng những cụm PHÂN BIỆT bệnh, chứ không phải
 * viết sai:
 *  - `viTri` mất "cách xa mép lá" — cụm DUY NHẤT tách Đạo ôn lá khỏi Bạc lá
 *    (bệnh của mép lá). Còn mỗi "chủ yếu trên phiến lá" thì gần đồng nghĩa với
 *    chunk Bạc lá ("sau lan vào phiến lá") → chiều đó mất tác dụng. Khớp đúng
 *    với việc Precision của Bạc lá tụt 0.714 → 0.588 vì nó hút thêm ca.
 *  - `hinhDang`/`mauSac` mất từ dân gian "như con mắt hay mắt én", "như vết dầu"
 *    — đây là cách NÔNG DÂN tả, tức là cách người dùng thật sẽ gõ vào chatbot.
 *
 * Bài học ghi lại để không lặp: chunk KHÔNG cần viết đẹp, nó cần TÁCH BẠCH với
 * các bệnh khác ở CÙNG MỘT CHIỀU. Rút gọn cho gọn gàng mà mất cụm phân biệt là
 * làm hỏng chính việc chunk sinh ra để làm.
 *
 * 4 bệnh còn lại GIỮ NGUYÊN bản mới — chúng đo ra tốt lên
 * (dao-on-co-bong +0.052, dom-nau +0.024).
 *
 * Chạy:  npx ts-node scripts/restore-dao-on-la-chunks.ts
 * Sau đó BẮT BUỘC đo lại: npx ts-node scripts/sweep-threshold.ts --split validation --rescore
 */

const SLUG = 'dao-on-la';

/** Nội dung bản CŨ, chép nguyên văn từ bản dump ngày 07/08/2026. */
const CHUNKS: { chieu: DiseaseDim; content: string }[] = [
  {
    chieu: 'viTri',
    content:
      'Giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non',
  },
  {
    chieu: 'hinhDang',
    content:
      'Chấm nhỏ rồi lan thành bầu dục rồi thành hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt hay mắt én, vết mãn tính có viền',
  },
  {
    chieu: 'mauSac',
    content:
      'Lúc đầu chấm màu xám nhạt hoặc xanh xám như vết dầu, về sau viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng',
  },
  {
    chieu: 'phanBo',
    content:
      'Lúc đầu vết rải từng cái riêng lẻ, khi nặng các vết liên kết dày đặc chập vào nhau thành mảng lớn',
  },
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const svc = app.get(DimChunksService);

  console.log(`\nKhôi phục ${CHUNKS.length} chunk của "${SLUG}"...\n`);
  for (const c of CHUNKS) {
    // upsert tự sinh lại embedding (bắt buộc — lệch content/embedding là lỗi ngầm)
    await svc.upsert(SLUG, { chieu: c.chieu, content: c.content });
    console.log(`  ✓ ${c.chieu.padEnd(10)} ${c.content.slice(0, 60)}...`);
  }

  console.log(
    '\nXong. Cache điểm cũ KHÔNG còn đúng — chạy lại với --rescore:\n' +
      '  npx ts-node scripts/sweep-threshold.ts --split validation --rescore\n',
  );
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
