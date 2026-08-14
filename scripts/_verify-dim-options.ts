import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { DimScoringService } from '../src/diseases/dim-scoring.service';
import {
  DISEASE_DIMS,
  DiseaseDim,
} from '../src/diseases/entities/disease-dim-chunk.entity';
import { MongoClient } from 'mongodb';

/**
 * Kiểm tra các NÚT GỢI Ý (DIM_OPTIONS) còn khớp với chunk trong DB không.
 *
 * Vì sao cần: `value` của mỗi nút được viết BÁM SÁT nội dung chunk của bệnh nó đại
 * diện. Sửa chunk trong DB mà không sửa nút thì người dùng bấm nút của bệnh A
 * nhưng hệ thống chấm ra bệnh B — sai âm thầm, không có lỗi nào báo.
 *
 * Cách kiểm: chấm điểm CHÍNH `value` của từng nút như thể người dùng vừa bấm nó,
 * rồi xem top-1 có đúng bệnh ghi ở `slug` không.
 *
 * Chạy: npx ts-node scripts/_verify-dim-options.ts
 */

// Chép từ DIM_OPTIONS trong src/chatbot/diagnosis-flow.ts (không export nên chép).
const DIM_OPTIONS: Record<DiseaseDim, { slug?: string; label: string; value: string }[]> = {
  viTri: [
    { slug: 'dao-on-la', label: 'Giữa phiến lá, cách xa mép lá — trên lá non', value: 'giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non' },
    { slug: 'dom-nau', label: 'Khắp mặt lá, cả mặt trên lẫn mặt dưới — trên lá già', value: 'khắp bề mặt lá, rải đều cả mặt trên và mặt dưới, trên lá già' },
    { slug: 'bac-la-chay-bia-la', label: 'Mép lá, bắt đầu từ bìa lá gần chóp', value: 'mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá' },
    { slug: 'dao-on-co-bong', label: 'Cổ bông, cổ gié — chỗ bông nối vào thân', value: 'cổ bông, cổ gié, ngay chỗ bông nối vào thân' },
    { slug: 'lem-lep-hat', label: 'Trên vỏ trấu, vỏ hạt lúa', value: 'vỏ hạt lúa, trên vỏ trấu và hạt gạo bên trong' },
  ],
  hinhDang: [
    { slug: 'dao-on-la', label: 'Hình thoi, hai đầu nhọn thuôn như con mắt', value: 'hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt' },
    { slug: 'dom-nau', label: 'Tròn hoặc bầu dục, viền ngoài đậm màu hơn', value: 'vết bệnh hình tròn hoặc hình bầu dục, phía ngoài có đường viền đậm màu hơn so với các hình tròn đồng tâm' },
    { slug: 'bac-la-chay-bia-la', label: 'Sọc dài chạy dọc như giọt dầu loang', value: 'sọc dài chạy dọc như vết giọt dầu loang theo mép lá' },
    { slug: 'dao-on-co-bong', label: 'Vành thắt quanh cổ bông', value: 'vành thắt theo chu vi cổ bông' },
    { slug: 'lem-lep-hat', label: 'Mảng loang lổ, lấm tấm, không có hình cố định', value: 'mảng loang lổ bao phủ, lấm tấm, không có hình dạng cố định' },
  ],
  mauSac: [
    { slug: 'dao-on-la', label: 'Giữa vết xám tro, xám trắng — viền ngoài nâu', value: 'viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng' },
    { slug: 'dom-nau', label: 'Nâu nhạt lúc đầu, sau đậm dần lên', value: 'màu nâu nhạt ban đầu, sau đó phát triển thành màu nâu đậm hơn' },
    { slug: 'bac-la-chay-bia-la', label: 'Vàng xám nhạt rồi khô bạc trắng', value: 'vết cháy màu vàng xám nhạt rồi khô bạc trắng' },
    { slug: 'dao-on-co-bong', label: 'Xám đen, thâm đen sạm', value: 'chấm màu xám đen thâm đen sạm' },
    { slug: 'lem-lep-hat', label: 'Nâu thẫm, nâu đen trên vỏ hạt', value: 'màu nâu thẫm hoặc mảng nâu đen trên vỏ hạt' },
  ],
  phanBo: [
    { slug: 'dao-on-la', label: 'Ban đầu vài vết rời, nặng thì chập vào nhau thành mảng', value: 'lúc đầu vết rải từng cái riêng lẻ, khi nặng các vết liên kết dày đặc chập vào nhau thành mảng lớn' },
    { slug: 'dom-nau', label: 'Chấm to nhỏ không đều, thành từng đám khắp ruộng', value: 'những chấm to nhỏ không đều nhau, xuất hiện nhiều ở cả 2 mặt lá phần nửa cuối, theo từng đám khắp cả ruộng' },
    { slug: 'bac-la-chay-bia-la', label: 'Liền một vệt dài từ mép lá ăn vào', value: 'liền thành một vệt dài liên tục từ mép lá ăn vào, không tách thành đốm rời' },
    { slug: 'dao-on-co-bong', label: 'Khoanh vòng quanh cổ bông, mỗi bông một vết', value: 'khoanh vòng quanh một điểm ở cổ bông, mỗi bông một vết thắt' },
    { slug: 'lem-lep-hat', label: 'Lấm tấm trên vỏ hạt, loang dần phủ kín hạt', value: 'vết nằm rải trên vỏ hạt, lấm tấm rồi loang rộng phủ kín cả hạt, hạt bệnh xen hạt lành' },
  ],
};

async function main() {
  const uri =
    process.env.MONGODB_URI ?? process.env.DATABASE_URL ?? process.env.MONGO_URI ?? '';
  const mongo = new MongoClient(uri);
  await mongo.connect();
  const chunks = await mongo
    .db()
    .collection('disease_dim_chunks')
    .find({ isActive: { $ne: false } })
    .toArray();
  const chunkOf = (slug: string, dim: string) =>
    (chunks.find((c) => c.diseaseSlug === slug && c.chieu === dim)?.content ??
      '(KHÔNG CÓ CHUNK)') as string;
  await mongo.close();

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const scoring = app.get(DimScoringService);

  let sai = 0;
  let tong = 0;

  for (const dim of DISEASE_DIMS) {
    console.log('\n' + '='.repeat(78));
    console.log(`CHIỀU: ${dim}`);
    console.log('='.repeat(78));

    for (const opt of DIM_OPTIONS[dim]) {
      if (!opt.slug) continue;
      tong++;

      // Chấm điểm ĐÚNG như khi người dùng bấm nút: chỉ chiều đó có giá trị.
      const scores = await scoring.scoreDiseases({ [dim]: [opt.value] });
      const top = scores[0];
      const gap = scores.length > 1 ? top.score - scores[1].score : 1;
      const dung = top?.slug === opt.slug;
      if (!dung) sai++;

      console.log(`\n${dung ? '✓' : '✗ SAI'}  nút của: ${opt.slug}`);
      console.log(`   label: ${opt.label}`);
      console.log(`   value: ${opt.value}`);
      console.log(`   chunk: ${chunkOf(opt.slug, dim)}`);
      console.log(
        `   → top1 ${top?.slug ?? '—'} ${top?.score.toFixed(3) ?? '—'} ` +
          `| top2 ${scores[1]?.slug ?? '—'} ${scores[1]?.score.toFixed(3) ?? '—'} ` +
          `| gap ${gap.toFixed(4)}`,
      );
    }
  }

  console.log('\n' + '='.repeat(78));
  console.log(`TỔNG: ${tong - sai}/${tong} nút chấm ra ĐÚNG bệnh nó đại diện`);
  if (sai) {
    console.log(`⚠️  ${sai} nút SAI — sửa value cho bám chunk hiện tại trong DB.`);
  }
  console.log();

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
