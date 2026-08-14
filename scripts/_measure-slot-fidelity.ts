import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Đo khâu trích slot có GIỮ ĐỦ CHỮ người dùng đã nói không.
 *
 * Lo ngại cần kiểm chứng: người dùng gõ "phiến lá" mà LLM chỉ trích "lá" — mất
 * chữ định danh, cụm ngắn lại, khớp chunk kém đi. Đây KHÔNG phải chuyện bịa thêm
 * (prompt cấm đúng rồi) mà là chuyện CẮT BỚT.
 *
 * Cách đo: mỗi ca là một câu người dùng, kèm danh sách chữ BẮT BUỘC phải còn lại
 * trong slot. Chữ nào biến mất thì in ra.
 *
 * Chạy: npx ts-node scripts/_measure-slot-fidelity.ts
 */

type Ca = {
  cau: string;
  /** Chữ người dùng ĐÃ NÓI, phải còn trong slot (không phân biệt hoa thường). */
  phaiGiu: string[];
};

const CASES: Ca[] = [
  {
    cau: 'trên phiến lá có vết hình thoi, tâm xám tro viền nâu',
    phaiGiu: ['phiến lá', 'hình thoi', 'xám tro', 'viền nâu'],
  },
  {
    cau: 'vết chấm nhỏ thành các vết hình thoi đặc trưng, có tâm xám tro và viền nâu. Khi bệnh nặng, các vết lan rộng làm lá khô cháy',
    phaiGiu: ['chấm nhỏ', 'hình thoi', 'xám tro', 'viền nâu'],
  },
  {
    cau: 'lá già có nhiều đốm tròn nhỏ như hạt vừng, màu nâu nhạt có quầng vàng bao quanh',
    phaiGiu: ['lá già', 'hạt vừng', 'nâu nhạt', 'quầng vàng'],
  },
  {
    cau: 'mép lá gần chóp bị cháy vàng xám nhạt, kéo dài thành vệt liên tục ăn vào trong',
    phaiGiu: ['mép lá', 'chóp', 'vàng xám', 'vệt'],
  },
  {
    cau: 'cổ bông chỗ nối vào thân bị thâm đen sạm, thắt vòng quanh',
    phaiGiu: ['cổ bông', 'thâm đen', 'thắt'],
  },
  {
    cau: 'vỏ trấu có mảng nâu thẫm lấm tấm, hạt bệnh xen hạt lành trên cùng một bông',
    phaiGiu: ['vỏ trấu', 'nâu thẫm', 'lấm tấm'],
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

  let tongThieu = 0;
  let tongChu = 0;

  for (const kase of CASES) {
    console.log('='.repeat(78));
    console.log(`user: "${kase.cau}"`);

    const res = await bot.classifyIntent([{ role: 'user', content: kase.cau }]);
    const slots = res.slots ?? {};

    const gop = DISEASE_DIMS.map((d) => (slots[d] ?? []).join(' ')).join(' ');
    const gopChuan = bo(gop);

    for (const d of DISEASE_DIMS) {
      const v = (slots[d] ?? []).join(' ');
      const soChu = v.trim() ? v.trim().split(/\s+/).length : 0;
      console.log(`   ${d.padEnd(9)} [${String(soChu).padStart(2)} chữ] ${v || '—'}`);
    }

    const thieu = kase.phaiGiu.filter((k) => !gopChuan.includes(bo(k)));
    tongChu += kase.phaiGiu.length;
    tongThieu += thieu.length;
    console.log(
      thieu.length
        ? `   ⚠️  MẤT CHỮ: ${thieu.map((x) => `"${x}"`).join(', ')}`
        : '   ✓ giữ đủ chữ',
    );

    // Gemini free tier 15 request/phút.
    await new Promise((r) => setTimeout(r, 4500));
  }

  console.log('='.repeat(78));
  console.log(
    `\nTỔNG: mất ${tongThieu}/${tongChu} cụm chữ người dùng đã nói ` +
      `(${((100 * tongThieu) / tongChu).toFixed(1)}%)\n`,
  );

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
