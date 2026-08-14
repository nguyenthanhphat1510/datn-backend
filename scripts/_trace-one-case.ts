import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { ChatbotService } from '../src/chatbot/chatbot.service';
import { DimScoringService } from '../src/diseases/dim-scoring.service';
import { ChatMessageDto } from '../src/chatbot/dto/chat.dto';
import {
  THRESHOLDS,
  decideNext,
  mergeSlots,
} from '../src/chatbot/diagnosis-flow';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Script ĐO: lần theo MỘT hội thoại, in mọi bước bên trong từng lượt (slot Gemini
 * trích, điểm từng bệnh, điểm từng chiều, ngưỡng nào đạt/thiếu, quyết định).
 *
 * Dùng để trả lời "nhập câu X thì hệ thống làm gì" bằng số thật thay vì suy luận.
 * Đổi TURNS rồi chạy lại để xem ca khác.
 */
const TURNS = [
  'lúa có các đốm nâu',
  // Các lượt sau: trả lời câu bot vừa hỏi.
  'đốm tròn nhỏ như hạt vừng, rải rác riêng lẻ nhiều vết',
];

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const chatbot = app.get(ChatbotService);
  const scoring = app.get(DimScoringService);
  const anyBot = chatbot as any;

  console.log(
    `NGƯỠNG CHỐT: điểm >= ${THRESHOLDS.MIN_SCORE_TO_CONCLUDE} | ` +
      `gap >= ${THRESHOLDS.MIN_GAP_TO_CONCLUDE} | ` +
      `chiều hỏi được = ${THRESHOLDS.ASKABLE_DIMS.join('+')} | ` +
      `tối đa ${THRESHOLDS.MAX_ASK_TURNS} lượt hỏi\n`,
  );

  const messages: ChatMessageDto[] = [];

  for (let i = 0; i < TURNS.length; i++) {
    messages.push({ role: 'user', content: TURNS[i] });

    console.log('█'.repeat(74));
    console.log(`LƯỢT ${i + 1} — user: "${TURNS[i]}"`);
    console.log('█'.repeat(74));

    // ── Bước 1: phân loại + trích slot (đúng request mà chat() sẽ gọi)
    const cls = await anyBot.classifyIntent(messages);
    console.log(`\n① PHÂN LOẠI + TRÍCH SLOT (1 request Gemini)`);
    console.log(`   intent = ${cls.intent}  (confidence ${cls.confidence})`);
    console.log(`   mentionedDisease = "${cls.mentionedDisease}"`);
    console.log(`   slot lượt này:`);
    for (const d of DISEASE_DIMS) {
      const v = cls.slots[d];
      console.log(`     ${d.padEnd(10)} ${v?.length ? JSON.stringify(v) : '—'}`);
    }

    // ── Bước 2: state suy lại từ lịch sử (stateless)
    const st = anyBot.buildDiagnosisState(messages);
    const slotCu = await anyBot.slotsFromHistory(messages);
    const merged = mergeSlots(slotCu, cls.slots);
    console.log(`\n② GỘP SLOT (state suy từ lịch sử, không đọc DB)`);
    console.log(`   đã hỏi các chiều: ${st.askedDims.join(', ') || '(chưa hỏi gì)'}`);
    console.log(`   số lượt đã hỏi: ${st.turnCount}`);
    console.log(`   slot SAU KHI GỘP:`);
    for (const d of DISEASE_DIMS) {
      const v = merged[d];
      console.log(`     ${d.padEnd(10)} ${v?.length ? JSON.stringify(v) : '—'}`);
    }

    // ── Bước 3: chấm điểm
    const scores = await scoring.scoreDiseases(merged);
    console.log(`\n③ CHẤM ĐIỂM (so slot với chunk CÙNG CHIỀU của từng bệnh)`);
    if (scores.length === 0) {
      console.log('   (không chấm được — chưa tả dấu hiệu nào)');
    }
    for (const s of scores) {
      const dims = DISEASE_DIMS.filter((d) => s.perDim[d] !== undefined)
        .map((d) => `${d}=${s.perDim[d]!.toFixed(3)}`)
        .join('  ');
      console.log(`   ${s.score.toFixed(3)}  ${s.name.padEnd(22)} ${dims}`);
    }

    // ── Bước 4: đối chiếu ngưỡng.
    // Gọi THẲNG decideNext của code thật, không tự tính lại — script tự tính lại
    // sẽ lệch khỏi code khi logic đổi và báo bug oan.
    if (scores.length > 0) {
      const gap = scores.length > 1 ? scores[0].score - scores[1].score : 1;
      const daTa = DISEASE_DIMS.filter((d) => merged[d]?.length);
      const conHoiDuoc = THRESHOLDS.ASKABLE_DIMS.filter(
        (d) => !daTa.includes(d) && !st.askedDims.includes(d),
      );
      const nextDims = await scoring.rankDiscriminativeDims(
        scores.slice(0, 3).map((s) => s.slug),
        [...st.askedDims, ...daTa],
      );
      const outcome = decideNext(
        { slots: merged, askedDims: st.askedDims, turnCount: st.turnCount },
        scores,
        nextDims,
      );

      console.log(`\n④ ĐỐI CHIẾU NGƯỠNG (gọi decideNext thật)`);
      console.log(`   chiều đã tả:        ${daTa.join(', ') || '—'}`);
      console.log(
        `   chiều còn hỏi được: ${conHoiDuoc.join(', ') || '(hết chiều)'}`,
      );
      console.log(
        `   điểm  ${scores[0].score.toFixed(3)} ${scores[0].score >= THRESHOLDS.MIN_SCORE_TO_CONCLUDE ? '✓' : '✗'}` +
          `   gap  ${gap.toFixed(3)} ${gap >= THRESHOLDS.MIN_GAP_TO_CONCLUDE ? '✓' : '✗'}`,
      );
      console.log(`   thứ tự chiều nên hỏi: ${nextDims.join(' > ') || '—'}`);
      console.log(
        `   → QUYẾT ĐỊNH: ${outcome.kind}` +
          (outcome.kind === 'need_more' ? ` (hỏi ${outcome.dim})` : '') +
          (outcome.kind === 'insufficient' ? ` (${outcome.reason})` : '') +
          (outcome.kind === 'completed' ? ` → ${outcome.disease.name}` : ''),
      );
    }

    // ── Chạy thật qua chat() để lấy câu bot trả lời
    const res = await chatbot.chat(messages);
    console.log(`\n⑤ BOT TRẢ LỜI:`);
    console.log('   ' + res.reply.replace(/[​‍]/g, '').split('\n').join('\n   '));
    if (res.diagnosis) {
      console.log(`\n   → 🎯 CHỐT: ${res.diagnosis.disease} (${res.diagnosis.confidence}%)`);
    }
    if (res.diseaseChoices?.length) {
      console.log(`\n   → 🃏 THẺ CHỌN: ${res.diseaseChoices.map((c) => c.name).join(' | ')}`);
    }
    if (res.products?.length) {
      console.log(`   → 💊 THUỐC: ${res.products.map((p) => p.name).join(' | ')}`);
    }
    const markedDim = anyBot.parseDimMarker(res.reply);
    console.log(`\n   [marker ẩn] chiều bot vừa hỏi = ${markedDim ?? 'không hỏi chiều nào'}`);

    messages.push({ role: 'assistant', content: res.reply });
    console.log();
    await new Promise((r) => setTimeout(r, 4500));
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
