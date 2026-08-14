import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  TechniquesService,
  TECHNIQUE_VECTOR_INDEX,
} from '../src/techniques/techniques.service';
import { TechniqueChunk } from '../src/techniques/entities/technique-chunk.entity';
import {
  EmbeddingService,
  EMBEDDING_MODEL,
  EMBEDDING_DIM,
} from '../src/common/embedding/embedding.service';

/**
 * Đánh giá CUỐI CÙNG nhánh ky_thuat trên tập test với ngưỡng ĐÃ KHÓA từ validation.
 *
 * Chạy:
 *   npx ts-node scripts/eval-tech-threshold.ts --t 0.865
 *   npx ts-node scripts/eval-tech-threshold.ts --t 0.865 --rescore
 *
 * ⚠️ QUY TẮC: chạy ĐÚNG MỘT LẦN, và KHÔNG được quay lại sửa t sau khi đã nhìn số
 * ở đây. Test tệ thì việc phải làm là bổ sung tài liệu / sửa cách cắt chunk rồi
 * CHỌN LẠI NGƯỠNG TỪ VALIDATION. Nhìn test rồi chỉnh ngưỡng là làm hỏng chính
 * tính độc lập mà việc tách hai tập sinh ra.
 *
 * Các hàm dùng chung được CHÉP từ sweep-tech-threshold.ts chứ không import — cùng
 * lý do với cặp script nhánh bệnh: script đánh giá mà import định nghĩa chỉ số từ
 * script quét thì có thể bị đổi âm thầm khi ai đó tinh chỉnh phần quét.
 */

const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'ky-thuat');
const TOP_K = 10;
const NO_FILTER = 0;
const IN = 'in_scope';
const OUT = 'out_of_scope';

/** Ngưỡng CŨ đặt cảm tính, để in bảng so sánh "trước/sau" cho báo cáo. */
const NGUONG_CU = 0.7;

const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = { text: string; label: string; kind: string };
type Scored = {
  text: string;
  label: string;
  kind: string;
  topScores: number[];
  topTitles: string[];
};
type Cache = { meta: Record<string, any>; rows: Scored[] };

/** Parse CSV có ô bọc ngoặc kép — xem chú thích ở sweep-tech-threshold.ts. */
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
  const file = path.join(DATA_DIR, `tech_${split}.csv`);
  return parseCsv(fs.readFileSync(file, 'utf-8')).map((rec, i) => {
    const label = (rec.label ?? '').trim();
    if (label !== IN && label !== OUT) {
      console.error(`Dòng ${i + 2} của ${path.basename(file)}: label "${label}" không hợp lệ.`);
      process.exit(1);
    }
    return {
      text: (rec.text ?? '').trim(),
      label,
      kind: (rec.kind ?? '').trim(),
    };
  });
}

const top1 = (s: Scored) => s.topScores[0] ?? 0;
const predict = (s: Scored, t: number) => (top1(s) >= t ? IN : OUT);

/**
 * Chỉ số nhị phân, LỚP DƯƠNG = in_scope.
 *
 * ⚠️ QUY ƯỚC: precision = 1 khi tp+fp = 0 (ngưỡng quá cao, không câu nào lọt →
 * không có ca rò nào). sklearn zero_division=0 trả 0 và làm hỏng quy tắc chọn
 * ngưỡng precision-first. ĐỪNG "sửa" cho giống macroScores của nhánh bệnh.
 */
function binaryMetrics(scored: Scored[], t: number) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const s of scored) {
    const pred = predict(s, t);
    if (s.label === IN && pred === IN) tp++;
    else if (s.label === OUT && pred === IN) fp++;
    else if (s.label === IN && pred === OUT) fn++;
    else tn++;
  }
  const p = tp + fp ? tp / (tp + fp) : 1;
  const r = tp + fn ? tp / (tp + fn) : 0;
  const f1 = p + r ? (2 * p * r) / (p + r) : 0;
  const pOut = tn + fn ? tn / (tn + fn) : 1;
  const rOut = tn + fp ? tn / (tn + fp) : 0;
  const f1Out = pOut + rOut ? (2 * pOut * rOut) / (pOut + rOut) : 0;
  return {
    tp,
    fp,
    fn,
    tn,
    p,
    r,
    f1,
    pOut,
    rOut,
    f1Out,
    macroF1: (f1 + f1Out) / 2,
    acc: (tp + tn) / scored.length,
  };
}

function quantiles(xs: number[]) {
  const a = [...xs].sort((x, y) => x - y);
  const at = (q: number) => a[Math.min(a.length - 1, Math.floor(q * a.length))];
  return { min: a[0], median: at(0.5), max: a[a.length - 1] };
}

function auc(inS: number[], outS: number[]): number {
  let win = 0;
  for (const a of inS) for (const b of outS) win += a > b ? 1 : a === b ? 0.5 : 0;
  return win / (inS.length * outS.length);
}

async function main() {
  const argv = process.argv.slice(2);
  const t = argv.includes('--t') ? Number(argv[argv.indexOf('--t') + 1]) : NaN;
  const rescore = argv.includes('--rescore');
  const split = argv.includes('--split')
    ? argv[argv.indexOf('--split') + 1]
    : 'test';

  if (!Number.isFinite(t)) {
    console.error('Thiếu ngưỡng. Vd: --t 0.865');
    process.exit(1);
  }

  const rows = loadRows(split);
  const nIn = rows.filter((r) => r.label === IN).length;
  console.log(
    `\n=== ĐÁNH GIÁ CUỐI nhánh ky_thuat trên tập ${split} ` +
      `(${rows.length} dòng: ${IN} ${nIn} / ${OUT} ${rows.length - nIn}) ===\n` +
      `Ngưỡng đã khóa từ validation: t = ${t}\n`,
  );

  /* ─── Chấm điểm (có cache) ─── */
  const cacheFile = path.join(DATA_DIR, `tech_scored_${split}.json`);
  let scored: Scored[];
  let cachedChunkCount: number | null = null;

  const cache = (() => {
    if (rescore || !fs.existsSync(cacheFile)) return null;
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) as Cache;
      if (!c?.meta?.topK || c.meta.topK < TOP_K || !Array.isArray(c.rows)) return null;
      return c;
    } catch {
      return null;
    }
  })();

  if (cache) {
    scored = cache.rows;
    cachedChunkCount = cache.meta.chunkCount;
    console.log(`Dùng điểm đã cache (chấm lúc ${cache.meta.scoredAt}).\n`);
  } else {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    const embedding = app.get(EmbeddingService);
    const techniques = app.get(TechniquesService);
    const repo = app.get<MongoRepository<TechniqueChunk>>(
      getRepositoryToken(TechniqueChunk),
    );
    const chunkCount = await repo.count({ isActive: { $ne: false } } as any);
    console.log(`Kho tài liệu: ${chunkCount} chunk active. Đang chấm điểm...`);

    scored = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      let topScores: number[] = [];
      let topTitles: string[] = [];
      try {
        const v = await embedding.embedQuery(r.text);
        if (v.length === EMBEDDING_DIM) {
          const hits = await techniques.searchRelevant(v, TOP_K, NO_FILTER);
          topScores = hits.map((h) => h.score);
          topTitles = hits.map((h) => h.docTitle);
        }
      } catch (err) {
        console.log(`  ⚠️ dòng ${i + 1} lỗi: ${err instanceof Error ? err.message : err}`);
      }
      scored.push({ text: r.text, label: r.label, kind: r.kind, topScores, topTitles });
      if ((i + 1) % 10 === 0 || i === rows.length - 1) {
        console.log(`  đã chấm ${i + 1}/${rows.length}`);
      }
      await sleep(SLEEP_MS);
    }

    fs.writeFileSync(
      cacheFile,
      JSON.stringify(
        {
          meta: {
            scoredAt: new Date().toISOString(),
            split,
            topK: TOP_K,
            embeddingModel: EMBEDDING_MODEL,
            embeddingDim: EMBEDDING_DIM,
            taskType: 'RETRIEVAL_QUERY',
            vectorIndex: TECHNIQUE_VECTOR_INDEX,
            chunkCount,
          },
          rows: scored,
        },
        null,
        2,
      ),
      'utf-8',
    );
    await app.close();
    console.log();
  }

  if (cachedChunkCount !== null) {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error'],
    });
    const repo = app.get<MongoRepository<TechniqueChunk>>(
      getRepositoryToken(TechniqueChunk),
    );
    const now = await repo.count({ isActive: { $ne: false } } as any);
    await app.close();
    if (now !== cachedChunkCount) {
      console.log(
        `⚠️ Số chunk trong DB (${now}) KHÁC lúc chấm (${cachedChunkCount}) — chạy --rescore.\n`,
      );
    }
  }

  /* ─── Phân bố: ngưỡng có chuyển giao được từ validation sang không? ─── */
  const sIn = scored.filter((s) => s.label === IN).map(top1);
  const sOut = scored.filter((s) => s.label === OUT).map(top1);
  const qIn = quantiles(sIn);
  const qOut = quantiles(sOut);
  console.log('=== PHÂN BỐ ĐIỂM top-1 ===');
  console.log(
    `${IN.padEnd(16)}${String(sIn.length).padEnd(5)}min ${qIn.min.toFixed(3)}  ` +
      `median ${qIn.median.toFixed(3)}  max ${qIn.max.toFixed(3)}`,
  );
  console.log(
    `${OUT.padEnd(16)}${String(sOut.length).padEnd(5)}min ${qOut.min.toFixed(3)}  ` +
      `median ${qOut.median.toFixed(3)}  max ${qOut.max.toFixed(3)}`,
  );
  console.log(
    `AUC: ${auc(sIn, sOut).toFixed(4)}  ` +
      `(lệch nhiều so với validation = ngưỡng không chuyển giao được — phải ghi vào báo cáo)\n`,
  );

  /* ─── Chỉ số ─── */
  const m = binaryMetrics(scored, t);
  console.log(`=== CHỈ SỐ (lớp dương = ${IN}) ===`);
  console.log(
    `  Precision (${IN}) : ${m.p.toFixed(4)}   ← quan trọng nhất: tỉ lệ câu được trả lời mà ĐÚNG là trong phạm vi`,
  );
  console.log(`  Recall    (${IN}) : ${m.r.toFixed(4)}`);
  console.log(`  F1        (${IN}) : ${m.f1.toFixed(4)}`);
  console.log(`  F1        (macro)   : ${m.macroF1.toFixed(4)}   (để đối chiếu với quy trình tài liệu)`);
  console.log(`  Accuracy            : ${m.acc.toFixed(4)}\n`);

  /* ─── Ma trận nhầm lẫn ─── */
  console.log('=== MA TRẬN NHẦM LẪN (hàng = thật, cột = đoán) ===');
  console.log('thật\\đoán'.padEnd(18) + IN.padEnd(14) + OUT);
  console.log(IN.padEnd(18) + String(m.tp).padEnd(14) + m.fn);
  console.log(OUT.padEnd(18) + String(m.fp).padEnd(14) + m.tn);
  console.log(
    `\n  RÒ  (FP) = ${m.fp} → ${m.fp} câu lạc đề sẽ được Gemini trả lời từ ngữ cảnh sai\n` +
      `  SÓT (FN) = ${m.fn} → ${m.fn} câu đúng phạm vi nhận câu fallback\n`,
  );

  /* ─── Ca sai ─── */
  console.log('=== CA SAI ===');
  const ro = scored.filter((s) => s.label === OUT && predict(s, t) === IN);
  const sot = scored.filter((s) => s.label === IN && predict(s, t) === OUT);
  console.log(`\nRÒ: ${ro.length} ca`);
  for (const s of ro) {
    console.log(
      `  [${s.kind || '—'}] s1=${top1(s).toFixed(3)}  "${s.text}"\n` +
        `      nguồn top-1: ${s.topTitles[0] ?? '(không có)'}`,
    );
  }
  console.log(`\nSÓT: ${sot.length} ca`);
  for (const s of sot) console.log(`  s1=${top1(s).toFixed(3)}  "${s.text}"`);

  /* ─── Rò theo kind ─── */
  console.log('\n=== RÒ THEO `kind` (chẩn đoán) ===');
  console.log('kind'.padEnd(26) + 'tổng  rò   tỉ lệ rò');
  const kinds = [...new Set(scored.filter((s) => s.label === OUT).map((s) => s.kind))];
  for (const k of kinds.sort()) {
    const tong = scored.filter((s) => s.label === OUT && s.kind === k);
    const nRo = tong.filter((s) => predict(s, t) === IN).length;
    console.log(
      (k || '(trống)').padEnd(26) +
        String(tong.length).padEnd(6) +
        String(nRo).padEnd(5) +
        `${((100 * nRo) / tong.length).toFixed(1)}%`,
    );
  }
  for (const k of ['router_nham', 'ngoai_mien']) {
    if (!kinds.includes(k)) {
      console.log(`(${k})`.padEnd(26) + '0     -    — chưa có dòng nào trong tập');
    }
  }

  /* ─── So sánh với ngưỡng cũ ───
     Hợp lệ khi in số test của 0.7: giá trị đó KHÔNG được chọn từ dữ liệu này
     (nó có sẵn trong code từ trước), nên không phá tính độc lập của tập test. */
  const cu = binaryMetrics(scored, NGUONG_CU);
  console.log(`\n=== SO SÁNH VỚI NGƯỠNG CŨ (${NGUONG_CU}, đặt cảm tính) ===`);
  console.log('t'.padEnd(12) + 'P(in)    R(in)    F1(in)   acc      RÒ   SÓT');
  for (const [nhan, x] of [
    [`${NGUONG_CU}`, cu],
    [`${t}`, m],
  ] as const) {
    console.log(
      nhan.padEnd(12) +
        `${x.p.toFixed(3)}    ${x.r.toFixed(3)}    ${x.f1.toFixed(3)}    ` +
        `${x.acc.toFixed(3)}    ${String(x.fp).padEnd(5)}${x.fn}`,
    );
  }

  console.log(
    '\n⚠️  Số trên là kết quả CUỐI CÙNG. Không sửa t theo nó — muốn cải thiện thì\n' +
      '    bổ sung tài liệu / sửa cách cắt chunk rồi CHỌN LẠI NGƯỠNG TỪ VALIDATION.\n',
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
