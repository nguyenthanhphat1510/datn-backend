import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Quét BA ngưỡng (t_low, t_high, m) cho mô hình 4 TRẠNG THÁI của tài liệu (Bước 4).
 *
 *   s₁ < t_low                    → LOW_CONFIDENCE  (chưa đủ thông tin, xin tả thêm)
 *   t_low ≤ s₁ < t_high           → UNCERTAIN       (hỏi triệu chứng phân biệt top1/top2)
 *   s₁ ≥ t_high và margin ≥ m     → ACCEPT          (đề xuất bệnh top-1)
 *   s₁ ≥ t_high nhưng margin < m  → AMBIGUOUS       (nêu top-2, hỏi câu phân biệt)
 *
 * Dùng LẠI điểm đã chấm trong scored_*.json — không gọi Gemini, chạy trong vài giây.
 * Phải chạy sweep-threshold.ts trước để có file đó.
 *
 * Chạy:  npx ts-node scripts/sweep-four-states.ts
 *
 * Cách quy 4 trạng thái về nhãn để tính F1: chỉ ACCEPT mới là "chốt bệnh top-1";
 * ba trạng thái còn lại đều KHÔNG chốt nên quy về `unknown`. Nhờ vậy so sánh được
 * trực tiếp với mô hình 2 ngưỡng hiện tại trên cùng một thang macro-F1.
 *
 * Lưu ý cách đọc kết quả: mô hình 4 trạng thái KHÔNG thể có macro-F1 cao hơn mô
 * hình 2 ngưỡng — đặt t_low = 0 là nó thoái hóa thành đúng mô hình 2 ngưỡng. Giá
 * trị của nó nằm ở chỗ CHIA NHỎ nhóm "không chốt" thành các hành động khác nhau,
 * không phải ở chỗ chốt đúng nhiều hơn.
 */

import { classifyState, THRESHOLDS } from '../src/chatbot/diagnosis-flow';

const UNKNOWN = 'unknown';
const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'benh');

type Scored = {
  label: string;
  top1Label: string;
  top1Score: number;
  top2Label: string;
  top2Score: number;
  margin: number;
};

type State = 'LOW_CONFIDENCE' | 'UNCERTAIN' | 'ACCEPT' | 'AMBIGUOUS';

function classify(s: Scored, tLow: number, tHigh: number, m: number): State {
  if (s.top1Score < tLow) return 'LOW_CONFIDENCE';
  if (s.top1Score < tHigh) return 'UNCERTAIN';
  return s.margin >= m ? 'ACCEPT' : 'AMBIGUOUS';
}

function macroF1(yTrue: string[], yPred: string[]) {
  const classes = [...new Set([...yTrue, ...yPred])].sort();
  let sumP = 0;
  let sumR = 0;
  let sumF = 0;
  for (const c of classes) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (let i = 0; i < yTrue.length; i++) {
      if (yPred[i] === c && yTrue[i] === c) tp++;
      else if (yPred[i] === c) fp++;
      else if (yTrue[i] === c) fn++;
    }
    const p = tp + fp ? tp / (tp + fp) : 0;
    const r = tp + fn ? tp / (tp + fn) : 0;
    sumP += p;
    sumR += r;
    sumF += p + r ? (2 * p * r) / (p + r) : 0;
  }
  const k = classes.length;
  const acc = yTrue.filter((y, i) => y === yPred[i]).length / yTrue.length;
  return { p: sumP / k, r: sumR / k, f1: sumF / k, acc };
}

function main() {
  const split = process.argv.includes('--split')
    ? process.argv[process.argv.indexOf('--split') + 1]
    : 'validation';

  const file = path.join(DATA_DIR, `scored_${split}.json`);
  if (!fs.existsSync(file)) {
    console.error(`Chưa có ${file}. Chạy sweep-threshold.ts trước.`);
    process.exit(1);
  }
  const scored: Scored[] = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const yTrue = scored.map((s) => s.label);

  console.log(`\nTập ${split}: ${scored.length} dòng`);
  const diem = scored.map((s) => s.top1Score);
  console.log(
    `Dải điểm top-1: [${Math.min(...diem).toFixed(3)} .. ${Math.max(...diem).toFixed(3)}]\n`,
  );

  /* ─── Quét (t_low, t_high, m) ─── */
  const T_MIN = 0.7;
  const T_MAX = 0.98;
  const T_STEP = 0.005;
  const M_MAX = 0.15;
  const M_STEP = 0.0025;

  type Rec = {
    tLow: number;
    tHigh: number;
    m: number;
    f1: number;
    p: number;
    r: number;
    acc: number;
  };
  let best: Rec | null = null;
  const records: Rec[] = [];

  for (let tLow = T_MIN; tLow <= T_MAX + 1e-9; tLow += T_STEP) {
    for (let tHigh = tLow; tHigh <= T_MAX + 1e-9; tHigh += T_STEP) {
      for (let m = 0; m <= M_MAX + 1e-9; m += M_STEP) {
        const yPred = scored.map((s) =>
          classify(s, tLow, tHigh, m) === 'ACCEPT' ? s.top1Label : UNKNOWN,
        );
        const { p, r, f1, acc } = macroF1(yTrue, yPred);
        const rec = {
          tLow: +tLow.toFixed(4),
          tHigh: +tHigh.toFixed(4),
          m: +m.toFixed(4),
          f1,
          p,
          r,
          acc,
        };
        records.push(rec);
        if (!best || f1 > best.f1) best = rec;
      }
    }
  }

  console.log(`Đã quét ${records.length} bộ (t_low, t_high, m)\n`);
  console.log('=== TỐT NHẤT theo macro-F1 ===');
  console.log(
    `  t_low=${best!.tLow.toFixed(3)}  t_high=${best!.tHigh.toFixed(3)}  m=${best!.m.toFixed(4)}`,
  );
  console.log(
    `  F1=${best!.f1.toFixed(4)}  P=${best!.p.toFixed(4)}  R=${best!.r.toFixed(4)}  acc=${best!.acc.toFixed(4)}\n`,
  );

  /* ─── So với mô hình 2 ngưỡng hiện tại ─── */
  const T2 = 0.85;
  const M2 = 0.0025;
  const yPred2 = scored.map((s) =>
    s.top1Score >= T2 && s.margin >= M2 ? s.top1Label : UNKNOWN,
  );
  const m2 = macroF1(yTrue, yPred2);
  console.log('=== SO SÁNH ===');
  console.log(
    `  2 ngưỡng (t=${T2}, m=${M2})              F1=${m2.f1.toFixed(4)}  acc=${m2.acc.toFixed(4)}`,
  );
  console.log(
    `  4 trạng thái (tốt nhất)                  F1=${best!.f1.toFixed(4)}  acc=${best!.acc.toFixed(4)}`,
  );
  console.log(
    `  chênh lệch                               ${(best!.f1 - m2.f1 >= 0 ? '+' : '') + (best!.f1 - m2.f1).toFixed(4)}\n`,
  );

  /* ─── Luật ĐANG CHẠY trong code (import từ diagnosis-flow) ─── */
  const yPredCode = scored.map((s) =>
    classifyState(s.top1Score, s.margin) === 'ACCEPT' ? s.top1Label : UNKNOWN,
  );
  const mc = macroF1(yTrue, yPredCode);
  console.log(
    `  luật đang chạy trong code                F1=${mc.f1.toFixed(4)}  acc=${mc.acc.toFixed(4)}\n` +
      `    (t_low=${THRESHOLDS.MIN_SCORE_UNCERTAIN} t_high=${THRESHOLDS.MIN_SCORE_TO_CONCLUDE} m=${THRESHOLDS.MIN_GAP_TO_CONCLUDE})\n`,
  );

  /* ─── Phân bố 4 trạng thái THEO LUẬT ĐANG CHẠY ─── */
  const distCode: Record<State, number> = {
    LOW_CONFIDENCE: 0,
    UNCERTAIN: 0,
    ACCEPT: 0,
    AMBIGUOUS: 0,
  };
  for (const s of scored) distCode[classifyState(s.top1Score, s.margin)]++;
  console.log('=== PHÂN BỐ 4 TRẠNG THÁI theo luật đang chạy ===');
  for (const [k, v] of Object.entries(distCode)) {
    console.log(`  ${k.padEnd(18)}${v}`);
  }
  console.log();

  /* ─── Phân bố 4 trạng thái tại bộ tốt nhất ─── */
  const dist: Record<State, { tong: number; dungBenh: number; laUnknown: number }> =
    {
      LOW_CONFIDENCE: { tong: 0, dungBenh: 0, laUnknown: 0 },
      UNCERTAIN: { tong: 0, dungBenh: 0, laUnknown: 0 },
      ACCEPT: { tong: 0, dungBenh: 0, laUnknown: 0 },
      AMBIGUOUS: { tong: 0, dungBenh: 0, laUnknown: 0 },
    };
  for (const s of scored) {
    const st = classify(s, best!.tLow, best!.tHigh, best!.m);
    dist[st].tong++;
    if (s.label === UNKNOWN) dist[st].laUnknown++;
    else if (s.top1Label === s.label) dist[st].dungBenh++;
  }

  console.log('=== PHÂN BỐ 4 TRẠNG THÁI tại bộ tốt nhất ===');
  console.log(
    'trạng thái'.padEnd(18) + 'số ca'.padEnd(8) + 'top1 đúng'.padEnd(12) + 'là unknown',
  );
  for (const [k, v] of Object.entries(dist)) {
    console.log(
      k.padEnd(18) +
        String(v.tong).padEnd(8) +
        String(v.dungBenh).padEnd(12) +
        String(v.laUnknown),
    );
  }

  /* ─── Vùng LOW_CONFIDENCE có thực sự tách được gì không? ─── */
  console.log('\n=== KIỂM: t_low có tách được vùng nào không ===');
  const lowCount = dist.LOW_CONFIDENCE.tong;
  if (lowCount === 0) {
    console.log(
      '  t_low tối ưu KHÔNG bắt ca nào → vùng LOW_CONFIDENCE rỗng.\n' +
        '  Nghĩa là mô hình 4 trạng thái thoái hóa về đúng mô hình 2 ngưỡng:\n' +
        '  chia thêm vùng theo điểm KHÔNG mang lại thông tin trên dữ liệu này.',
    );
  } else {
    console.log(
      `  LOW_CONFIDENCE bắt ${lowCount} ca, trong đó ${dist.LOW_CONFIDENCE.laUnknown} ca đúng là unknown.`,
    );
  }

  // Nếu t_low chỉ hữu ích khi > min điểm, in ngưỡng tốt nhất khi ÉP t_low tách thật
  const epLow = records
    .filter((r) => r.tLow > Math.min(...diem) + 1e-9)
    .reduce((a, b) => (b.f1 > a.f1 ? b : a), records[0]);
  console.log(
    `\n  Khi ÉP t_low > điểm thấp nhất (${Math.min(...diem).toFixed(3)}):\n` +
      `    t_low=${epLow.tLow.toFixed(3)} t_high=${epLow.tHigh.toFixed(3)} m=${epLow.m.toFixed(4)} → F1=${epLow.f1.toFixed(4)}`,
  );
  console.log();
}

main();
