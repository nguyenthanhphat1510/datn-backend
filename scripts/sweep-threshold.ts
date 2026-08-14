import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import {
  DimScoringService,
  SymptomSlots,
} from '../src/diseases/dim-scoring.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';
import { THRESHOLDS } from '../src/chatbot/diagnosis-flow';

/**
 * Quét ngưỡng (t, m) theo quy trình tài liệu: chấm điểm tập validation, thử mọi
 * cặp ngưỡng, chọn cặp cho macro-F1 cao nhất.
 *
 * KHÔNG có tiền tố `_` vì đây là công cụ dùng lại (đổi chunk là chạy lại), khác
 * các script `_measure-*` đo một lần rồi thôi.
 *
 * Chạy:
 *   npx ts-node scripts/sweep-threshold.ts                  # validation
 *   npx ts-node scripts/sweep-threshold.ts --split test     # chấm điểm tập test
 *   npx ts-node scripts/sweep-threshold.ts --rescore        # bỏ cache, chấm lại
 *
 * ⚠️ THANG ĐIỂM: DimScoringService chấm bằng $vectorSearch nên điểm là
 * (1+cos)/2 ∈ [0,1], KHÔNG phải cosine thô. Dải quét dưới đây đã đặt theo thang
 * đó — đừng lấy dải 0.30..0.91 của tài liệu (đó là thang cosine thô của
 * sentence-transformers). Cột `cosThô` in ra để đối chiếu với script đo cũ.
 */

/* ─── Dải quét ─────────────────────────────────────────
   t: điểm sàn của bệnh top-1. Thang Atlas dồn mọi điểm về nửa trên nên quét từ
      0.70; dưới mức đó là ngưỡng nhận-tất, vô nghĩa.
   m: cách biệt top1 − top2. Hiệu hai điểm thang Atlas bằng MỘT NỬA hiệu cosine
      nên trần 0.15 đã quá rộng (ngưỡng hiện tại là 0.025).
   Bước 0.005 / 0.0025 vì dải đã co lại một nửa so với thang cosine.
─────────────────────────────────────────────────────── */
const T_MIN = 0.7;
const T_MAX = 0.98;
const T_STEP = 0.005;
const M_MIN = 0.0;
const M_MAX = 0.15;
const M_STEP = 0.0025;

/** Nhãn của lớp "không phải bệnh nào trong DB". Phải khớp giá trị trong CSV. */
const UNKNOWN = 'unknown';

const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'benh');

/** Nghỉ giữa các lần gọi Gemini — free tier tính quota theo NGÀY và theo phút. */
const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = { label: string; slots: SymptomSlots };

type Scored = {
  label: string;
  soChieu: number;
  top1Label: string;
  top1Score: number;
  top2Label: string;
  top2Score: number;
  margin: number;
};

/**
 * Parse CSV có dấu ngoặc kép (ô chứa dấu phẩy được bọc trong "..."), vì mô tả
 * triệu chứng thường có dấu phẩy giữa câu. Tự viết thay vì thêm dependency:
 * định dạng ở đây cố định 5 cột, không cần bộ parse tổng quát.
 */
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let cur: string[] = [];
  let field = '';
  let inQuote = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuote = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') inQuote = true;
    else if (ch === ',') {
      cur.push(field);
      field = '';
    } else if (ch === '\n') {
      cur.push(field);
      rows.push(cur);
      cur = [];
      field = '';
    } else if (ch !== '\r') field += ch;
  }
  if (field || cur.length) {
    cur.push(field);
    rows.push(cur);
  }

  const header = rows.shift()!.map((h) => h.trim().replace(/^﻿/, ''));
  return rows
    .filter((r) => r.some((c) => c.trim()))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

function loadRows(split: string): Row[] {
  const file = path.join(DATA_DIR, `${split}.csv`);
  const recs = parseCsv(fs.readFileSync(file, 'utf-8'));

  return recs.map((rec) => {
    const slots: SymptomSlots = {};
    for (const dim of DISEASE_DIMS) {
      const v = (rec[dim] ?? '').trim();
      // Chiều trống thì BỎ HẲN khỏi slots, không đặt mảng rỗng: scoreDiseases lọc
      // theo `slots[d]?.some(...)` nên hai cách tương đương, nhưng bỏ hẳn thì
      // soChieu đếm đúng và JSON cache gọn hơn.
      if (v) slots[dim] = [v];
    }
    return { label: (rec.label ?? '').trim(), slots };
  });
}

/** Chấm điểm mọi dòng bằng ĐÚNG hàm production — không viết lại phép tính. */
async function scoreRows(
  svc: DimScoringService,
  rows: Row[],
): Promise<Scored[]> {
  const out: Scored[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const scores = await svc.scoreDiseases(r.slots);
    const soChieu = DISEASE_DIMS.filter((d) => r.slots[d]?.length).length;

    // Không có bệnh nào trả về (embedding lỗi / slot rỗng) → coi như điểm 0 để
    // dòng đó luôn rơi vào UNKNOWN thay vì làm hỏng cả lượt quét.
    const t1 = scores[0];
    const t2 = scores[1];
    out.push({
      label: r.label,
      soChieu,
      top1Label: t1?.slug ?? UNKNOWN,
      top1Score: t1?.score ?? 0,
      top2Label: t2?.slug ?? UNKNOWN,
      top2Score: t2?.score ?? 0,
      margin: t1 && t2 ? t1.score - t2.score : t1 ? 1 : 0,
    });

    if ((i + 1) % 10 === 0 || i === rows.length - 1) {
      console.log(`  đã chấm ${i + 1}/${rows.length}`);
    }
    await sleep(SLEEP_MS);
  }
  return out;
}

/** Macro-F1 tự cài (Node không có sklearn). Tương đương zero_division=0. */
function macroScores(yTrue: string[], yPred: string[]) {
  const classes = [...new Set([...yTrue, ...yPred])].sort();
  let sumP = 0;
  let sumR = 0;
  let sumF = 0;
  const perClass: Record<string, { p: number; r: number; f1: number; n: number }> =
    {};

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
    const f1 = p + r ? (2 * p * r) / (p + r) : 0;
    perClass[c] = { p, r, f1, n: tp + fn };
    sumP += p;
    sumR += r;
    sumF += f1;
  }

  const acc = yTrue.filter((y, i) => y === yPred[i]).length / yTrue.length;
  const k = classes.length;
  return { p: sumP / k, r: sumR / k, f1: sumF / k, acc, perClass };
}

const predict = (s: Scored, t: number, m: number) =>
  s.top1Score >= t && s.margin >= m ? s.top1Label : UNKNOWN;

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.includes('--split')
    ? argv[argv.indexOf('--split') + 1]
    : 'validation';
  const rescore = argv.includes('--rescore');

  const rows = loadRows(split);
  console.log(`\nTập ${split}: ${rows.length} dòng\n`);

  // Cache điểm: điểm chỉ phụ thuộc slot + chunk trong DB, KHÔNG phụ thuộc (t, m).
  // Quét ~3500 tổ hợp mà gọi lại Gemini mỗi lần là vô nghĩa và chắc chắn dính
  // rate limit. Đổi chunk thì chạy lại với --rescore.
  const cacheFile = path.join(DATA_DIR, `scored_${split}.json`);
  let scored: Scored[];

  if (!rescore && fs.existsSync(cacheFile)) {
    scored = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    console.log(`Dùng điểm đã cache (${cacheFile}). Thêm --rescore để chấm lại.\n`);
  } else {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    const svc = app.get(DimScoringService);
    console.log('Đang chấm điểm (gọi Gemini + $vectorSearch)...');
    scored = await scoreRows(svc, rows);
    fs.writeFileSync(cacheFile, JSON.stringify(scored, null, 2), 'utf-8');
    await app.close();
    console.log(`\nĐã lưu điểm vào ${cacheFile}\n`);
  }

  /* ─── Kiểm tra thang điểm TRƯỚC khi tin bất cứ số nào ─── */
  const diem = scored.map((s) => s.top1Score).filter((x) => x > 0);
  const lo = Math.min(...diem);
  const hi = Math.max(...diem);
  console.log(
    `Thang điểm: top1 ∈ [${lo.toFixed(3)}, ${hi.toFixed(3)}] ` +
      `(cosThô ≈ [${(2 * lo - 1).toFixed(3)}, ${(2 * hi - 1).toFixed(3)}])`,
  );
  if (lo < 0.6) {
    console.log(
      '⚠️  Điểm thấp bất thường — kiểm tra xem có phải đang là cosine thô không.',
    );
  }

  /* ─── Sanity check: bệnh đúng có nằm top-1 không? ─── */
  const top1Dung = scored.filter(
    (s) => s.label !== UNKNOWN && s.top1Label === s.label,
  ).length;
  const tongBenh = scored.filter((s) => s.label !== UNKNOWN).length;
  console.log(
    `Top-1 đúng bệnh: ${top1Dung}/${tongBenh} ` +
      `(${((100 * top1Dung) / tongBenh).toFixed(1)}%) — TRẦN của mọi ngưỡng\n`,
  );

  /* ─── Quét (t, m) ─── */
  const yTrue = scored.map((s) => s.label);
  type Rec = { t: number; m: number; p: number; r: number; f1: number; acc: number };
  const records: Rec[] = [];

  for (let t = T_MIN; t <= T_MAX + 1e-9; t += T_STEP) {
    for (let m = M_MIN; m <= M_MAX + 1e-9; m += M_STEP) {
      const yPred = scored.map((s) => predict(s, t, m));
      const { p, r, f1, acc } = macroScores(yTrue, yPred);
      records.push({ t: +t.toFixed(4), m: +m.toFixed(4), p, r, f1, acc });
    }
  }

  const csv = [
    't,m,precision_macro,recall_macro,f1_macro,accuracy',
    ...records.map(
      (x) =>
        `${x.t},${x.m},${x.p.toFixed(6)},${x.r.toFixed(6)},${x.f1.toFixed(6)},${x.acc.toFixed(6)}`,
    ),
  ].join('\n');
  const outCsv = path.join(DATA_DIR, `threshold_results_${split}.csv`);
  fs.writeFileSync(outCsv, csv, 'utf-8');
  console.log(`Đã quét ${records.length} cặp (t, m) → ${outCsv}\n`);

  /* ─── best_raw: argmax thẳng, như tài liệu ─── */
  const maxF1 = Math.max(...records.map((x) => x.f1));
  const bestRaw = records.find((x) => x.f1 === maxF1)!;

  /* ─── best_stable: giữa CAO NGUYÊN, không phải đỉnh nhọn ───
     Với ~60 dòng, argmax thô rất dễ trúng một đỉnh do đúng 1 ca may mắn. Trong
     các cặp gần tối ưu (cách max ≤ 0.01), chọn cặp có F1 trung bình vùng lân cận
     cao nhất — cặp nằm giữa mảng ổn định, đổi ngưỡng một chút vẫn không tụt.
     Chính tài liệu cũng khuyến nghị "ưu tiên ngưỡng ổn định" thay vì chênh lệch
     ở chữ số thứ ba. */
  const NEAR = 0.01;
  const key = (t: number, m: number) => `${t.toFixed(4)}|${m.toFixed(4)}`;
  const byKey = new Map(records.map((x) => [key(x.t, x.m), x]));
  const ungVien = records.filter((x) => x.f1 >= maxF1 - NEAR);

  let bestStable = ungVien[0];
  let bestNeighbour = -1;
  for (const c of ungVien) {
    const vals: number[] = [];
    for (const dt of [-T_STEP, 0, T_STEP]) {
      for (const dm of [-M_STEP, 0, M_STEP]) {
        const n = byKey.get(key(c.t + dt, c.m + dm));
        if (n) vals.push(n.f1);
      }
    }
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    if (avg > bestNeighbour) {
      bestNeighbour = avg;
      bestStable = c;
    }
  }

  const show = (nhan: string, x: Rec) =>
    console.log(
      `${nhan.padEnd(14)} t=${x.t.toFixed(3)}  m=${x.m.toFixed(4)}  ` +
        `F1=${x.f1.toFixed(4)}  P=${x.p.toFixed(4)}  R=${x.r.toFixed(4)}  acc=${x.acc.toFixed(4)}`,
    );

  console.log('=== KẾT QUẢ QUÉT ===');
  show('best_raw', bestRaw);
  show('best_stable', bestStable);
  console.log(`               (F1 trung bình vùng lân cận: ${bestNeighbour.toFixed(4)})`);

  // Ngưỡng đang chạy trong code, để so "trước/sau" khi viết báo cáo.
  const cur = records.find(
    (x) =>
      Math.abs(x.t - THRESHOLDS.MIN_SCORE_TO_CONCLUDE) < T_STEP / 2 &&
      Math.abs(x.m - THRESHOLDS.MIN_GAP_TO_CONCLUDE) < M_STEP / 2,
  );
  if (cur) show('ngưỡng HIỆN TẠI', cur);
  console.log();

  /* ─── F1 từng lớp tại best_stable ─── */
  const yPredBest = scored.map((s) => predict(s, bestStable.t, bestStable.m));
  const { perClass } = macroScores(yTrue, yPredBest);
  console.log('=== F1 TỪNG LỚP tại best_stable ===');
  console.log('lớp'.padEnd(22) + 'n    P       R       F1');
  for (const [c, v] of Object.entries(perClass).sort()) {
    console.log(
      c.padEnd(22) +
        String(v.n).padEnd(5) +
        `${v.p.toFixed(3)}   ${v.r.toFixed(3)}   ${v.f1.toFixed(3)}`,
    );
  }

  /* ─── Ca sai — phần đáng đọc nhất cho chương phân tích lỗi ─── */
  console.log('\n=== CA SAI tại best_stable ===');
  const sai = scored
    .map((s, i) => ({ s, pred: yPredBest[i] }))
    .filter((x) => x.pred !== x.s.label);
  if (!sai.length) console.log('  (không có)');
  for (const { s, pred } of sai) {
    const kieu =
      s.label === UNKNOWN
        ? 'RÒ  (unknown → chốt bừa)'
        : pred === UNKNOWN
          ? 'SÓT (đúng bệnh → unknown)'
          : 'NHẦM BỆNH';
    console.log(
      `  ${kieu.padEnd(26)} thật=${s.label.padEnd(20)} đoán=${pred.padEnd(20)} ` +
        `s1=${s.top1Score.toFixed(3)} gap=${s.margin.toFixed(4)} (top1=${s.top1Label})`,
    );
  }

  console.log(
    `\nBước tiếp theo: khóa ngưỡng rồi chạy\n` +
      `  npx ts-node scripts/eval-threshold.ts --t ${bestStable.t} --m ${bestStable.m}\n`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
