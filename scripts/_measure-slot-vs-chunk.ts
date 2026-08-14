import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { DimScoringService } from '../src/diseases/dim-scoring.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Lấy CHÍNH nội dung chunk trong DB, viết lại thành câu người dùng nói tự nhiên,
 * rồi xem LLM trích ra có cắt mất chữ nào không — và điểm chấm được là bao nhiêu.
 *
 * Vì sao ca đo này đáng tin: đáp án đúng đã biết trước (chunk gốc), nên đo được
 * CHÍNH XÁC chữ nào rơi rụng, thay vì phải tự nghĩ ra câu rồi đoán.
 *
 * Mỗi ca giữ nguyên MỌI đặc điểm của chunk, chỉ đổi giọng: bỏ chữ chuyên môn khô
 * cứng, thêm cách nói đời thường ("ruộng nhà tôi", "thấy có"). KHÔNG thêm và
 * KHÔNG bớt đặc điểm nào — có vậy mới quy được sai lệch về đúng khâu trích.
 *
 * Chạy: npx ts-node scripts/_measure-slot-vs-chunk.ts
 */

type Ca = {
  slug: string;
  ten: string;
  /** Câu người dùng — viết lại từ chunk, giữ nguyên mọi đặc điểm. */
  cau: string;
  /** Đặc điểm lấy từ chunk gốc, PHẢI còn trong slot sau khi trích. */
  phaiGiu: string[];
};

const CASES: Ca[] = [
  {
    slug: 'dao-on-la',
    ten: 'Đạo ôn lá',
    cau: 'Ruộng nhà tôi lá non bị đốm ở giữa phiến lá, chỗ thịt lá cách xa mép lá. Lúc đầu là chấm nhỏ rồi lan thành bầu dục, sau thành hình thoi hai đầu nhọn thuôn lại như con mắt. Màu thì lúc đầu xám nhạt hơi xanh xám như vết dầu, về sau viền ngoài nâu còn tâm giữa xám tro xám trắng. Ban đầu vết rải từng cái riêng lẻ, nặng lên thì các vết liên kết dày đặc chập vào nhau thành mảng lớn.',
    phaiGiu: [
      'giữa phiến lá',
      'thịt lá',
      'cách xa mép lá',
      'lá non',
      'hình thoi',
      'hai đầu nhọn',
      'con mắt',
      'xám nhạt',
      'vết dầu',
      'viền ngoài',
      'xám tro',
      'riêng lẻ',
      'liên kết',
      'mảng lớn',
    ],
  },
  {
    slug: 'dom-nau',
    ten: 'Đốm nâu',
    cau: 'Lá già với lá bánh tẻ nhà tôi bị khắp bề mặt lá, rải đều cả mặt trên lẫn mặt dưới, trên vỏ hạt cũng có. Ban đầu chỉ là chấm nhỏ, sau lớn thành vết hình tròn hoặc bầu dục, phía ngoài có đường viền đậm màu hơn. Màu nâu nhạt lúc đầu rồi đậm dần lên. Các chấm to nhỏ không đều nhau, mọc nhiều ở phần nửa cuối lá, thành từng đám khắp cả ruộng.',
    phaiGiu: [
      'lá già',
      'bánh tẻ',
      'khắp bề mặt lá',
      'mặt dưới',
      'vỏ hạt',
      'hình tròn',
      'bầu dục',
      'đường viền đậm',
      'nâu nhạt',
      'to nhỏ không đều',
      'nửa cuối',
      'từng đám',
    ],
  },
  {
    slug: 'bac-la-chay-bia-la',
    ten: 'Bạc lá (cháy bìa lá)',
    cau: 'Lúa nhà tôi bị ở mép lá với chóp lá trước, sau lan vào phiến lá, có chỗ xuống tới bẹ lá. Nó tạo thành các sọc từ mép lá gần đỉnh, phát triển dần cả chiều dài lẫn chiều rộng thành vết cháy. Màu vàng xám nhạt, chỗ giáp phần lá còn xanh có một đường màu sẫm ranh giới rõ ràng. Vết kéo dài theo gân lá thành vệt cháy khô dọc gân hay bìa lá, sau lan khắp phiến lá làm cả lá cháy khô.',
    phaiGiu: [
      'mép lá',
      'chóp lá',
      'phiến lá',
      'bẹ lá',
      'sọc',
      'vết cháy',
      'vàng xám nhạt',
      'đường màu sẫm',
      'gân lá',
      'bìa lá',
    ],
  },
  {
    slug: 'dao-on-co-bong',
    ten: 'Đạo ôn cổ bông',
    cau: 'Lúa tôi bị ngay cổ bông với cổ gié, chỗ bông nối vào thân, trên hạt cũng có, còn phiến lá thì không sao. Lúc đầu chỉ một chấm nhỏ quanh cổ bông, sau lan dần thành vành thắt theo chu vi cổ bông. Chấm đó màu xám đen thâm đen sạm, lan ra làm cổ bông với bông lúa bạc trắng. Nó khoanh vòng quanh một điểm ở cổ, mỗi bông một vết thắt.',
    phaiGiu: [
      'cổ bông',
      'cổ gié',
      'nối vào thân',
      'chấm nhỏ',
      'vành thắt',
      'chu vi',
      'xám đen',
      'bạc trắng',
      'khoanh vòng',
    ],
  },
  {
    slug: 'lem-lep-hat',
    ten: 'Lem lép hạt',
    cau: 'Ruộng tôi bị trên vỏ trấu với hạt gạo bên trong. Xuất hiện các đốm nhỏ rồi dần thành đốm hình bầu dục, mép không rõ ràng. Màu nâu thẫm, có mảng nâu bao phủ cả vỏ hạt, nặng thì toàn thể vỏ hạt nâu đen, hạt gạo bên trong lép hoặc biến màu. Vết nằm rải trên vỏ hạt, lúc đầu lấm tấm vài chỗ rồi loang rộng phủ kín cả hạt, trên cùng một bông thì hạt bệnh xen lẫn hạt còn lành.',
    phaiGiu: [
      'vỏ trấu',
      'hạt gạo',
      'đốm nhỏ',
      'bầu dục',
      'mép không rõ ràng',
      'nâu thẫm',
      'nâu đen',
      'lấm tấm',
      'loang rộng',
      'xen lẫn hạt',
    ],
  },
];

const bo = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFC')
    .replace(/[.,;:!?()"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const bot = app.get(ChatbotService) as unknown as {
    classifyIntent(m: { role: string; content: string }[]): Promise<{
      slots: Record<string, string[] | undefined>;
    }>;
  };
  const scoring = app.get(DimScoringService);

  let tongThieu = 0;
  let tongDacDiem = 0;
  let dungBenh = 0;

  for (const kase of CASES) {
    console.log('='.repeat(78));
    console.log(`${kase.ten}  —  câu viết lại từ chunk`);
    console.log(`"${kase.cau}"`);

    const res = await bot.classifyIntent([{ role: 'user', content: kase.cau }]);
    const slots = res.slots ?? {};

    console.log('\n  slot LLM trích:');
    for (const d of DISEASE_DIMS) {
      const v = (slots[d] ?? []).join(' ');
      const n = v.trim() ? v.trim().split(/\s+/).length : 0;
      console.log(`   ${d.padEnd(9)} [${String(n).padStart(2)} chữ] ${v || '—'}`);
    }

    const gop = bo(DISEASE_DIMS.map((d) => (slots[d] ?? []).join(' ')).join(' '));
    const thieu = kase.phaiGiu.filter((k) => !gop.includes(bo(k)));
    tongDacDiem += kase.phaiGiu.length;
    tongThieu += thieu.length;

    console.log(
      thieu.length
        ? `  ⚠️  MẤT ${thieu.length}/${kase.phaiGiu.length}: ${thieu.map((x) => `"${x}"`).join(', ')}`
        : `  ✓ giữ đủ ${kase.phaiGiu.length}/${kase.phaiGiu.length} đặc điểm`,
    );

    // Chấm điểm bằng slot vừa trích — xem có ra đúng bệnh gốc không.
    const scores = await scoring.scoreDiseases(slots);
    if (scores.length) {
      const gap = scores.length > 1 ? scores[0].score - scores[1].score : 1;
      const dung = scores[0].slug === kase.slug;
      if (dung) dungBenh++;
      console.log(
        `  điểm: top1 ${scores[0].name} ${scores[0].score.toFixed(3)} ` +
          `| top2 ${scores[1]?.name ?? '—'} ${scores[1]?.score.toFixed(3) ?? '—'} ` +
          `| gap ${gap.toFixed(4)}  ${dung ? '✓ đúng bệnh' : '✗ SAI BỆNH'}`,
      );
    }

    await new Promise((r) => setTimeout(r, 4500));
  }

  console.log('='.repeat(78));
  console.log(
    `\nTỔNG: mất ${tongThieu}/${tongDacDiem} đặc điểm ` +
      `(${((100 * tongThieu) / tongDacDiem).toFixed(1)}%) | ` +
      `top-1 đúng bệnh ${dungBenh}/${CASES.length}\n`,
  );

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
