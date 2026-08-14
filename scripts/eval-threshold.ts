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

/**
 * Đánh giá CUỐI CÙNG trên tập test với ngưỡng ĐÃ KHÓA từ validation.
 *
 * Chạy:
 *   npx ts-node scripts/eval-threshold.ts --t 0.85 --m 0.0025
 *   npx ts-node scripts/eval-threshold.ts --t 0.85 --m 0.0025 --rescore
 *
 * ⚠️ QUY TẮC: chạy ĐÚNG MỘT LẦN, và KHÔNG được quay lại sửa (t, m) sau khi đã
 * nhìn số ở đây. Test tệ thì việc phải làm là bổ sung dữ liệu hoặc sửa chunk rồi
 * chọn lại ngưỡng TỪ VALIDATION. Nhìn test rồi chỉnh ngưỡng là làm hỏng chính
 * tính độc lập mà việc tách hai tập sinh ra (tài liệu, phần "Chia dữ liệu").
 */

const UNKNOWN = 'unknown';
const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'benh');
const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Scored = {
  label: string;
  soChieu: number;
  top1Label: string;
  top1Score: number;
  top2Label: string;
  top2Score: number;
  margin: number;
};

/** Parse CSV có ô bọc ngoặc kép — xem chú thích ở sweep-threshold.ts. */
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
  return { p: sumP / k, r: sumR / k, f1: sumF / k, acc, perClass, classes };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (n: string) =>
    argv.includes(n) ? Number(argv[argv.indexOf(n) + 1]) : NaN;
  const t = arg('--t');
  const m = arg('--m');
  const rescore = argv.includes('--rescore');
  const split = argv.includes('--split')
    ? argv[argv.indexOf('--split') + 1]
    : 'test';

  if (!Number.isFinite(t) || !Number.isFinite(m)) {
    console.error('Thiếu ngưỡng. Vd: --t 0.85 --m 0.0025');
    process.exit(1);
  }

  const recs = parseCsv(
    fs.readFileSync(path.join(DATA_DIR, `${split}.csv`), 'utf-8'),
  );
  const rows = recs.map((rec) => {
    const slots: SymptomSlots = {};
    for (const dim of DISEASE_DIMS) {
      const v = (rec[dim] ?? '').trim();
      if (v) slots[dim] = [v];
    }
    return { label: (rec.label ?? '').trim(), slots };
  });

  console.log(
    `\n=== ĐÁNH GIÁ CUỐI trên tập ${split} (${rows.length} dòng) ===\n` +
      `Ngưỡng đã khóa: t = ${t}, m = ${m}\n`,
  );

  const cacheFile = path.join(DATA_DIR, `scored_${split}.json`);
  let scored: Scored[];

  if (!rescore && fs.existsSync(cacheFile)) {
    scored = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    console.log('Dùng điểm đã cache.\n');
  } else {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    const svc = app.get(DimScoringService);
    console.log('Đang chấm điểm...');
    scored = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const s = await svc.scoreDiseases(r.slots);
      scored.push({
        label: r.label,
        soChieu: DISEASE_DIMS.filter((d) => r.slots[d]?.length).length,
        top1Label: s[0]?.slug ?? UNKNOWN,
        top1Score: s[0]?.score ?? 0,
        top2Label: s[1]?.slug ?? UNKNOWN,
        top2Score: s[1]?.score ?? 0,
        margin: s[0] && s[1] ? s[0].score - s[1].score : s[0] ? 1 : 0,
      });
      if ((i + 1) % 10 === 0 || i === rows.length - 1) {
        console.log(`  đã chấm ${i + 1}/${rows.length}`);
      }
      await sleep(SLEEP_MS);
    }
    fs.writeFileSync(cacheFile, JSON.stringify(scored, null, 2), 'utf-8');
    await app.close();
    console.log();
  }

  const yTrue = scored.map((s) => s.label);
  const yPred = scored.map((s) =>
    s.top1Score >= t && s.margin >= m ? s.top1Label : UNKNOWN,
  );
  const { p, r, f1, acc, perClass, classes } = macroScores(yTrue, yPred);

  console.log('=== CHỈ SỐ TỔNG ===');
  console.log(`  Precision (macro) : ${p.toFixed(4)}`);
  console.log(`  Recall    (macro) : ${r.toFixed(4)}`);
  console.log(`  F1        (macro) : ${f1.toFixed(4)}`);
  console.log(`  Accuracy          : ${acc.toFixed(4)}`);

  const top1Dung = scored.filter(
    (s) => s.label !== UNKNOWN && s.top1Label === s.label,
  ).length;
  const tongBenh = scored.filter((s) => s.label !== UNKNOWN).length;
  console.log(
    `  Top-1 đúng bệnh   : ${top1Dung}/${tongBenh} ` +
      `(${((100 * top1Dung) / tongBenh).toFixed(1)}%) — trần của mọi ngưỡng\n`,
  );

  console.log('=== F1 TỪNG LỚP ===');
  console.log('lớp'.padEnd(22) + 'n    P       R       F1');
  for (const [c, v] of Object.entries(perClass).sort()) {
    console.log(
      c.padEnd(22) +
        String(v.n).padEnd(5) +
        `${v.p.toFixed(3)}   ${v.r.toFixed(3)}   ${v.f1.toFixed(3)}`,
    );
  }

  /* ─── Confusion matrix ─── */
  console.log('\n=== CONFUSION MATRIX (hàng = thật, cột = đoán) ===');
  const ngan = (s: string) => s.slice(0, 8).padEnd(9);
  console.log('thật\\đoán'.padEnd(22) + classes.map(ngan).join(''));
  for (const a of classes) {
    const cells = classes.map((b) => {
      const n = yTrue.filter((y, i) => y === a && yPred[i] === b).length;
      return String(n).padEnd(9);
    });
    console.log(a.padEnd(22) + cells.join(''));
  }

  /* ─── Ca sai ─── */
  console.log('\n=== CA SAI ===');
  const sai = scored
    .map((s, i) => ({ s, pred: yPred[i] }))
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
        `s1=${s.top1Score.toFixed(3)} gap=${s.margin.toFixed(4)}`,
    );
  }

  console.log(
    '\n⚠️  Số trên là kết quả CUỐI CÙNG. Không sửa (t, m) theo nó — ' +
      'muốn cải thiện thì sửa dữ liệu/chunk rồi chọn lại ngưỡng từ validation.\n',
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
