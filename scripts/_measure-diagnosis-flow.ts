import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { ChatMessageDto } from '../src/chatbot/dto/chat.dto';

/**
 * Script ĐO đầu-cuối: mô phỏng hội thoại NHIỀU LƯỢT qua ChatbotService thật
 * (Gemini + Atlas thật), kiểm tra vòng lặp slot-filling có hoạt động đúng:
 *  - mô tả sơ sài → PHẢI hỏi thêm, không chốt bệnh
 *  - trả lời bổ sung → PHẢI chốt đúng bệnh
 *  - bệnh ngoài DB → PHẢI không chốt, bung thẻ chọn
 *
 * Mỗi lượt gọi 1 request Gemini (phân loại + trích slot) nên chạy hết bộ ca mất
 * vài phút. Gemini free tier 15 req/phút → có sleep giữa các lượt.
 */

const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Một ca = chuỗi câu người dùng gõ lần lượt.
 * expect: tên bệnh phải chốt được ở lượt CUỐI, hoặc null = phải KHÔNG chốt.
 */
const CASES: { ten: string; turns: string[]; expect: string | null }[] = [
  {
    ten: 'Sơ sài rồi bổ sung dần → Đạo ôn lá (GÕ TAY)',
    turns: [
      'lá lúa có vết bệnh',
      'vết hình thoi hai đầu nhọn',
      'giữa vết màu xám tro, viền nâu',
      'các vết dính liền vào nhau thành mảng lớn trên lá non',
    ],
    expect: 'Đạo ôn lá',
  },
  {
    // Mô phỏng người dùng BẤM NÚT: các câu sau lượt 1 là `value` của option, tức
    // cụm chuẩn bám từ ngữ trong chunk — khác hẳn cụm mờ nghĩa họ tự gõ.
    ten: 'Đạo ôn lá — BẤM NÚT (value chuẩn)',
    turns: [
      'lá lúa có vết bệnh',
      'giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non',
      'hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt',
      'viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng',
      'các vết liên kết dày đặc chập vào nhau thành mảng lớn',
    ],
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'Sơ sài rồi bổ sung dần → Đốm nâu',
    turns: [
      'lá lúa bị đốm',
      'đốm tròn nhỏ như hạt vừng',
      'màu nâu, quanh mỗi vết có quầng vàng',
      'các vết rải rác riêng lẻ, rất nhiều vết trên một lá',
    ],
    expect: 'Đốm nâu',
  },
  {
    ten: 'Tả đủ 4 chiều ngay 1 lượt → Bạc lá',
    turns: [
      'lá lúa cháy từ mép lá và chóp lá vào, vết khô bạc trắng, cháy liền một vệt dài',
    ],
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    ten: 'Đạo ôn cổ bông — tả 3 chiều rồi trả lời phanBo',
    turns: [
      'cổ bông bị thâm đen, thắt lại quanh cổ bông, bông lúa bạc trắng gãy gục',
      'mỗi bông một vết thắt ngay chỗ cổ bông',
    ],
    expect: 'Đạo ôn cổ bông',
  },
  {
    ten: 'Lem lép hạt — tả 3 chiều rồi trả lời phanBo',
    turns: [
      'vỏ hạt lúa có mảng nâu đen loang lổ, hạt lép biến màu',
      'các vết lấm tấm khắp vỏ hạt, không theo hình dạng nào',
    ],
    expect: 'Lem lép hạt',
  },
  {
    ten: 'CẶP KHÓ tách bằng phanBo → Đốm nâu',
    turns: [
      'lá lúa có nhiều đốm nâu',
      'các vết rải rác riêng lẻ, đếm được mấy chục vết trên một lá',
    ],
    expect: 'Đốm nâu',
  },
  {
    ten: 'CHỈ gọi tên bệnh (không tả) → phải HỎI, không chốt',
    turns: ['lúa bị đốm nâu'],
    expect: null,
  },
  {
    ten: 'Mô tả NGHÈO 1 chiều → phải HỎI, không chốt',
    turns: ['lúa bị vàng lá'],
    expect: null,
  },
  {
    ten: 'NGOÀI DB (vàng lùn) tả đủ chiều → phải KHÔNG chốt',
    turns: [
      'bụi lúa thấp lùn hẳn, lá vàng cam xòe ngang 45 độ',
      'cả bụi lúa đều bị, không thấy vết đốm nào',
    ],
    expect: null,
  },
  {
    ten: 'NGOÀI DB (rầy nâu) → phải KHÔNG chốt',
    turns: [
      'lúa bị cháy khô vàng cả đám từ gốc lên',
      'thấy rầy bám dày ở gốc thân, cây khô dần rồi chết',
    ],
    expect: null,
  },
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['warn', 'error'],
  });
  const chatbot = app.get(ChatbotService);

  let pass = 0;
  const fails: string[] = [];

  for (const kase of CASES) {
    console.log(`\n${'='.repeat(72)}`);
    console.log(`CA: ${kase.ten}`);
    console.log(`mong đợi: ${kase.expect ?? 'KHÔNG chốt bệnh'}`);
    console.log('='.repeat(72));

    // Hội thoại tích lũy — đúng như FE gửi lại toàn bộ messages mỗi lượt.
    const messages: ChatMessageDto[] = [];
    let last: Awaited<ReturnType<typeof chatbot.chat>> | null = null;

    for (let i = 0; i < kase.turns.length; i++) {
      messages.push({ role: 'user', content: kase.turns[i] });
      console.log(`\n  [lượt ${i + 1}] user: ${kase.turns[i]}`);

      try {
        last = await chatbot.chat(messages);
      } catch (err) {
        console.log(`  ✗ LỖI: ${(err as Error).message}`);
        break;
      }

      // Cắt marker ẩn khi in cho dễ đọc.
      const reply = last.reply.replace(/[⁠​‌]/g, '');
      console.log(`  [lượt ${i + 1}] bot (${last.intent}): ${reply.slice(0, 180)}`);
      if (last.symptomOptions?.length) {
        console.log(
          `      → NÚT: ${last.symptomOptions.map((o) => o.label).join(' | ')}`,
        );
      }
      if (last.diagnosis) {
        console.log(`      → CHỐT: ${last.diagnosis.disease} (${last.diagnosis.confidence}%)`);
      }
      if (last.diseaseChoices?.length) {
        console.log(`      → THẺ CHỌN: ${last.diseaseChoices.map((c) => c.name).join(', ')}`);
      }

      // Đưa câu trả lời của bot vào hội thoại (giữ NGUYÊN marker để lượt sau đọc được).
      messages.push({ role: 'assistant', content: last.reply });
      await sleep(SLEEP_MS);
    }

    // Đánh giá lượt CUỐI
    const chot = last?.diagnosis?.disease ?? null;
    const ok = kase.expect === null ? chot === null : chot === kase.expect;
    if (ok) {
      pass++;
      console.log(`\n  ✓ ĐẠT`);
    } else {
      const msg = `${kase.ten}: chốt="${chot ?? 'không chốt'}" mong đợi="${kase.expect ?? 'không chốt'}"`;
      fails.push(msg);
      console.log(`\n  ✗ SAI — ${msg}`);
    }
  }

  console.log(`\n\n${'#'.repeat(72)}`);
  console.log(`KẾT QUẢ: ${pass}/${CASES.length} ca đạt`);
  if (fails.length) {
    console.log('\nCa sai:');
    for (const f of fails) console.log(`  - ${f}`);
  }
  console.log('#'.repeat(72));

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
