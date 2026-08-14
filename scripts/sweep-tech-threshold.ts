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
 * Quét ngưỡng truy hồi cho nhánh ky_thuat (TECHNIQUE_MIN_SCORE).
 *
 * KHÔNG có tiền tố `_` vì đây là công cụ dùng lại: admin nạp thêm tài liệu là
 * kho chunk đổi, phải quét lại ngưỡng.
 *
 * Chạy:
 *   npx ts-node scripts/sweep-tech-threshold.ts                 # validation
 *   npx ts-node scripts/sweep-tech-threshold.ts --split test    # chỉ chấm+cache
 *   npx ts-node scripts/sweep-tech-threshold.ts --rescore       # bỏ cache
 *   npx ts-node scripts/sweep-tech-threshold.ts --pmin 0.90     # nới mục tiêu P
 *
 * ⚠️ CÁCH TÍNH KHÁC HẲN sweep-threshold.ts (nhánh bệnh). Đừng bê công thức qua:
 *
 *   |                | nhánh bệnh          | nhánh kỹ thuật (file này)   |
 *   |----------------|---------------------|-----------------------------|
 *   | ứng viên       | 5 bệnh (có nhãn)    | chunk (KHÔNG có nhãn đúng)  |
 *   | bài toán       | 6 lớp               | NHỊ PHÂN in_scope/out       |
 *   | tham số        | t VÀ m (margin)     | CHỈ t                       |
 *   | chọn theo      | argmax macro-F1     | precision-first             |
 *
 * BỎ MARGIN: hai chunk liền kề của cùng tài liệu chồng lấn 100 ký tự nên điểm
 * gần hệt nhau. Cách biệt top1−top2 ở đây phản ánh CÁCH CẮT CHUNK, không phản
 * ánh câu hỏi có nằm trong phạm vi tài liệu hay không.
 *
 * BỎ ARGMAX F1: chi phí hai loại lỗi không cân nhau — xem chú thích P_TARGET.
 *
 * ⚠️ THANG ĐIỂM: $vectorSearch trả (1+cos)/2 ∈ [0,1], KHÔNG phải cosine thô.
 */

const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'ky-thuat');

/* ─── Dải quét — MỘT tham số duy nhất ─────────────────
   Đặt theo PHÂN BỐ ĐO ĐƯỢC (2026-08-08, 15 chunk): điểm thực tế nằm gọn trong
   [0.807, 0.918]. Quét 0.79–0.93 để phủ hết hai đuôi mà không phí bước.
   Bước 0.001 vì cả dải chỉ rộng 0.14 — hai lớp cách nhau ~0.03 ở median nên
   bước thô sẽ nhảy qua mất ngưỡng tốt.

   ⚠️ Nạp thêm tài liệu là phân bố đổi → chạy --rescore rồi ĐỌC LẠI mục PHÂN BỐ
   trước khi tin dải này. Script tự cảnh báo nếu điểm rơi ra ngoài dải.
──────────────────────────────────────────────────── */
const T_MIN = 0.79;
const T_MAX = 0.93;
const T_STEP = 0.001;

/** Lấy top-K điểm THÔ để quét offline. K = 10 > TECHNIQUE_LIMIT = 3: dư chỗ cho
    trường hợp searchRelevant lọc bớt chunk isActive=false SAU $vectorSearch. */
const TOP_K = 10;

/** minScore = 0 khi gọi searchRelevant: cần điểm thô, ngưỡng áp offline. */
const NO_FILTER = 0;

/** Mục tiêu precision của lớp in_scope. Chi phí lệch: RÒ (out_of_scope lọt qua)
    → Gemini nhận context lạc đề rồi bịa câu trả lời kỹ thuật, nông dân làm theo
    là hỏng ruộng. SÓT (in_scope bị chặn) → chỉ nhận câu fallback lịch sự, hỏi
    lại là xong. Nên precision là số TỐI ƯU, recall là số BÁO CÁO. */
const P_TARGET = 0.95;

const IN = 'in_scope';
const OUT = 'out_of_scope';

/** Nghỉ giữa các lần gọi Gemini — free tier tính quota theo NGÀY lẫn theo phút. */
const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = { text: string; label: string; kind: string };

/** Một dòng đã chấm. Lưu CẢ top-K để đổi TOP_K/quét lại mà không gọi Gemini. */
type Scored = {
  text: string;
  label: string;
  kind: string;
  topScores: number[];
  topTitles: string[];
};

type Cache = {
  meta: {
    scoredAt: string;
    split: string;
    topK: number;
    embeddingModel: string;
    embeddingDim: number;
    taskType: string;
    vectorIndex: string;
    chunkCount: number;
  };
  rows: Scored[];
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

/**
 * Đọc CSV nhãn. Tên file có tiền tố `tech_` (khác nhánh bệnh dùng tên trần) để
 * mở thư mục ra là biết ngay thuộc nhánh nào.
 */
function loadRows(split: string): Row[] {
  const file = path.join(DATA_DIR, `tech_${split}.csv`);
  const recs = parseCsv(fs.readFileSync(file, 'utf-8'));

  return recs.map((rec, i) => {
    const label = (rec.label ?? '').trim();
    // Nhãn gõ sai lặng lẽ sinh ra lớp thứ ba và làm hỏng mọi chỉ số — chặn sớm,
    // báo đúng dòng nào để sửa.
    if (label !== IN && label !== OUT) {
      console.error(
        `Dòng ${i + 2} của ${path.basename(file)}: label = "${label}" không hợp lệ ` +
          `(chỉ chấp nhận "${IN}" hoặc "${OUT}").`,
      );
      process.exit(1);
    }
    return {
      text: (rec.text ?? '').trim(),
      label,
      kind: (rec.kind ?? '').trim(),
    };
  });
}

/**
 * Chấm điểm mọi dòng bằng ĐÚNG đường đi của production `handleKyThuat`:
 * embedQuery → searchRelevant. Dùng embedDocument sẽ lệch điểm một cách hệ
 * thống (task type khác nhau) và ngưỡng đo ra sẽ sai khi lên production.
 */
async function scoreRows(
  embedding: EmbeddingService,
  techniques: TechniquesService,
  rows: Row[],
): Promise<Scored[]> {
  const out: Scored[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let topScores: number[] = [];
    let topTitles: string[] = [];

    try {
      const v = await embedding.embedQuery(r.text);
      // Cùng guard với production (chatbot.service.ts dòng 1331).
      if (v.length === EMBEDDING_DIM) {
        const hits = await techniques.searchRelevant(v, TOP_K, NO_FILTER);
        topScores = hits.map((h) => h.score);
        topTitles = hits.map((h) => h.docTitle);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ⚠️ dòng ${i + 1} lỗi embedding: ${msg}`);
    }

    // Không lấy được chunk nào → coi điểm 0 → luôn rơi out_of_scope, ĐÚNG như
    // production (chunks.length === 0 → fallback). Không loại bỏ dòng.
    out.push({ text: r.text, label: r.label, kind: r.kind, topScores, topTitles });

    if ((i + 1) % 10 === 0 || i === rows.length - 1) {
      console.log(`  đã chấm ${i + 1}/${rows.length}`);
    }
    await sleep(SLEEP_MS);
  }
  return out;
}

const top1 = (s: Scored) => s.topScores[0] ?? 0;

/**
 * Dự đoán: chỉ so top-1 với t. Đây là mô hình TRUNG THỰC của production —
 * searchRelevant trả kết quả sắp giảm dần và lọc `score >= minScore`, nên
 * `chunks.length === 0` ⟺ `top1 < t` ⟺ trả câu fallback.
 */
const predict = (s: Scored, t: number) => (top1(s) >= t ? IN : OUT);

type Metrics = {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  p: number;
  r: number;
  f1: number;
  pOut: number;
  rOut: number;
  f1Out: number;
  macroF1: number;
  acc: number;
};

/**
 * Chỉ số nhị phân với LỚP DƯƠNG = in_scope (khác macroScores của nhánh bệnh vốn
 * đối xứng giữa các lớp).
 *
 * ⚠️ QUY ƯỚC: precision = 1 khi tp+fp = 0. Ở ngưỡng rất cao không câu nào lọt
 * qua, tức KHÔNG có ca rò nào — đó là precision hoàn hảo theo đúng nghĩa hệ
 * thống quan tâm. sklearn zero_division=0 sẽ trả 0 và làm quy tắc chọn ngưỡng
 * precision-first hỏng hoàn toàn. ĐỪNG "sửa lỗi" dòng này cho giống nhánh bệnh.
 */
function binaryMetrics(scored: Scored[], t: number): Metrics {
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
  return {
    min: a[0],
    q1: at(0.25),
    median: at(0.5),
    q3: at(0.75),
    max: a[a.length - 1],
    mean: a.reduce((s, x) => s + x, 0) / a.length,
  };
}

/**
 * AUC = xác suất một câu in_scope được điểm cao hơn một câu out_of_scope.
 * Số duy nhất KHÔNG phụ thuộc ngưỡng, cho biết tín hiệu truy hồi có tách được
 * hai lớp hay không. AUC ≈ 0.5 nghĩa là không ngưỡng nào cứu được.
 */
function auc(inScores: number[], outScores: number[]): number {
  let win = 0;
  for (const a of inScores) {
    for (const b of outScores) {
      if (a > b) win += 1;
      else if (a === b) win += 0.5;
    }
  }
  return win / (inScores.length * outScores.length);
}

/** In phân bố điểm — mục PHẢI đọc TRƯỚC khi tin bất cứ ngưỡng nào. */
function inPhanBo(scored: Scored[]) {
  const sIn = scored.filter((s) => s.label === IN).map(top1);
  const sOut = scored.filter((s) => s.label === OUT).map(top1);

  console.log(
    '=== PHÂN BỐ ĐIỂM top-1 (thang Atlas (1+cos)/2, KHÔNG phải cosine thô) ===',
  );
  console.log(
    'lớp'.padEnd(16) + 'n    min     q1      median  q3      max     tb',
  );
  for (const [ten, xs] of [
    [IN, sIn],
    [OUT, sOut],
  ] as const) {
    const q = quantiles(xs);
    console.log(
      ten.padEnd(16) +
        String(xs.length).padEnd(5) +
        [q.min, q.q1, q.median, q.q3, q.max, q.mean]
          .map((x) => x.toFixed(3).padEnd(8))
          .join(''),
    );
  }
  const mIn = quantiles(sIn).median;
  const mOut = quantiles(sOut).median;
  console.log(
    `${' '.repeat(21)}(cosThô: ${IN} median ${(2 * mIn - 1).toFixed(3)} | ` +
      `${OUT} median ${(2 * mOut - 1).toFixed(3)})`,
  );

  // Vùng chồng lấn: không ngưỡng nào tách được các dòng nằm trong đây.
  const lo = Math.min(...sIn);
  const hi = Math.max(...sOut);
  console.log();
  if (lo <= hi) {
    const nIn = sIn.filter((x) => x >= lo && x <= hi).length;
    const nOut = sOut.filter((x) => x >= lo && x <= hi).length;
    console.log(
      `Vùng chồng lấn: [${lo.toFixed(3)}, ${hi.toFixed(3)}] — ` +
        `${nIn} dòng ${IN} và ${nOut} dòng ${OUT} rơi vào đây.`,
    );
    console.log(
      'Không ngưỡng nào tách được các dòng này; đó là TRẦN của phương pháp một ngưỡng.',
    );
  } else {
    console.log(
      `✓ Hai lớp TÁCH RỜI hoàn toàn: mọi ${IN} > ${hi.toFixed(3)} > mọi ${OUT}. ` +
        `Ngưỡng nào trong khoảng (${hi.toFixed(3)}, ${lo.toFixed(3)}) cũng đạt 100%.`,
    );
  }

  // Histogram gộp hai lớp: nhìn một cái là thấy có tách được không.
  console.log('\nHistogram (bước 0.02):  # = out_of_scope   @ = in_scope');
  const all = [...sIn, ...sOut];
  const from = Math.floor(Math.min(...all) / 0.02) * 0.02;
  const to = Math.ceil(Math.max(...all) / 0.02) * 0.02;
  for (let b = from; b < to - 1e-9; b += 0.02) {
    const cOut = sOut.filter((x) => x >= b && x < b + 0.02).length;
    const cIn = sIn.filter((x) => x >= b && x < b + 0.02).length;
    if (!cOut && !cIn) continue;
    const bar = '#'.repeat(cOut) + '@'.repeat(cIn);
    const ghi = [cOut ? `out ${cOut}` : '', cIn ? `in ${cIn}` : '']
      .filter(Boolean)
      .join(' / ');
    console.log(`  ${b.toFixed(2)} |${bar.padEnd(32)}(${ghi})`);
  }

  // Cảnh báo dải quét lệch thực tế.
  const maxAll = Math.max(...all);
  const minAll = Math.min(...all);
  if (maxAll < T_MIN) {
    console.log(
      `\n⚠️ Mọi điểm (max ${maxAll.toFixed(3)}) nằm DƯỚI T_MIN=${T_MIN}. Hạ T_MIN rồi chạy lại.`,
    );
  }
  if (minAll > T_MAX) {
    console.log(
      `\n⚠️ Mọi điểm (min ${minAll.toFixed(3)}) nằm TRÊN T_MAX=${T_MAX}. Nâng T_MAX rồi chạy lại.`,
    );
  }
  const rong = scored.filter((s) => s.topScores.length === 0).length;
  if (rong) {
    console.log(
      `\n⚠️ ${rong} dòng không lấy được chunk nào (embedding lỗi hoặc collection rỗng) — coi như điểm 0.`,
    );
  }

  console.log('\n=== TRẦN CỦA MỌI NGƯỠNG ===');
  const a = auc(sIn, sOut);
  console.log(
    `AUC (xác suất một câu ${IN} điểm cao hơn một câu ${OUT}): ${a.toFixed(4)}`,
  );
  if (a < 0.7) {
    console.log(
      '⚠️ AUC THẤP — tín hiệu truy hồi gần như không tách được hai lớp.\n' +
        '   KHÔNG ngưỡng nào cứu được. Việc phải làm là sửa cách cắt chunk, hoặc\n' +
        '   chuyển lớp gác sang prompt sinh (buộc Gemini nói "tài liệu không có"),\n' +
        '   hoặc thêm bước rerank. Con số ngưỡng bên dưới chỉ là chọn cái ít tệ nhất.',
    );
  } else if (a < 0.85) {
    console.log('   (0.7–0.85: tách được nhưng chồng lấn đáng kể)');
  } else {
    console.log('   (≥ 0.85: tín hiệu tách tốt)');
  }
  console.log();
}

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.includes('--split')
    ? argv[argv.indexOf('--split') + 1]
    : 'validation';
  const rescore = argv.includes('--rescore');
  const pTarget = argv.includes('--pmin')
    ? Number(argv[argv.indexOf('--pmin') + 1])
    : P_TARGET;

  const rows = loadRows(split);
  const nIn = rows.filter((r) => r.label === IN).length;
  console.log(
    `\nTập ${split}: ${rows.length} dòng  (${IN} ${nIn} / ${OUT} ${rows.length - nIn})\n`,
  );

  if (split === 'test') {
    console.log(
      '⚠️ Đang quét trên tập TEST. Số ở đây CHỈ để tham khảo — chọn ngưỡng\n' +
        '   phải làm trên validation, rồi khóa và chạy eval-tech-threshold.ts.\n',
    );
  }

  /* ─── Chấm điểm (có cache) ─── */
  const cacheFile = path.join(DATA_DIR, `tech_scored_${split}.json`);
  let scored: Scored[];
  let cachedChunkCount: number | null = null;

  const cacheHopLe = (() => {
    if (rescore || !fs.existsSync(cacheFile)) return null;
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) as Cache;
      // Cache dạng cũ (mảng trần) hoặc thiếu chiều sâu top-K → buộc chấm lại.
      if (!c?.meta?.topK || c.meta.topK < TOP_K || !Array.isArray(c.rows)) {
        return null;
      }
      return c;
    } catch {
      return null;
    }
  })();

  if (cacheHopLe) {
    scored = cacheHopLe.rows;
    cachedChunkCount = cacheHopLe.meta.chunkCount;
    console.log(
      `Dùng điểm đã cache (${path.basename(cacheFile)}, chấm lúc ` +
        `${cacheHopLe.meta.scoredAt}). Thêm --rescore để chấm lại.\n`,
    );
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

    console.log(`Kho tài liệu: ${chunkCount} chunk đang active.`);
    if (chunkCount === 0) {
      console.error(
        '✗ Chưa có chunk nào trong technique_chunks — nạp tài liệu trước khi đo.',
      );
      await app.close();
      process.exit(1);
    }

    console.log('Đang chấm điểm (gọi Gemini embedQuery + $vectorSearch)...');
    scored = await scoreRows(embedding, techniques, rows);

    const cache: Cache = {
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
    };
    fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), 'utf-8');
    await app.close();
    console.log(`\nĐã lưu điểm vào ${cacheFile}\n`);
  }

  // Kho chunk đổi được lúc chạy (admin upload tài liệu) — đây là cách phép đo
  // này âm thầm hỏng dễ nhất, nên kiểm tra mỗi lần nạp cache.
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
        `⚠️ Số chunk trong DB (${now}) KHÁC lúc chấm điểm (${cachedChunkCount}) — ` +
          `cache đã cũ. Chạy lại với --rescore.\n`,
      );
    }
  }

  inPhanBo(scored);

  /* ─── Quét t ─── */
  type Rec = { t: number } & Metrics;
  const records: Rec[] = [];
  for (let t = T_MIN; t <= T_MAX + 1e-9; t += T_STEP) {
    records.push({ t: +t.toFixed(4), ...binaryMetrics(scored, +t.toFixed(4)) });
  }

  const outCsv = path.join(DATA_DIR, `tech_threshold_results_${split}.csv`);
  fs.writeFileSync(
    outCsv,
    [
      't,tp,fp,fn,tn,precision_in,recall_in,f1_in,precision_out,recall_out,f1_out,f1_macro,accuracy',
      ...records.map((x) =>
        [
          x.t,
          x.tp,
          x.fp,
          x.fn,
          x.tn,
          x.p.toFixed(6),
          x.r.toFixed(6),
          x.f1.toFixed(6),
          x.pOut.toFixed(6),
          x.rOut.toFixed(6),
          x.f1Out.toFixed(6),
          x.macroF1.toFixed(6),
          x.acc.toFixed(6),
        ].join(','),
      ),
    ].join('\n'),
    'utf-8',
  );
  console.log(`Đã quét ${records.length} mốc t → ${outCsv}\n`);

  /* ─── Bảng quét: gộp các mốc t cho CÙNG confusion ───
     Với 60 dòng, phần lớn trong 141 mốc t là trùng nhau. In hết sẽ chôn mất câu
     trả lời, nên chỉ in mỗi khi (tp,fp,fn,tn) đổi. */
  console.log('=== BẢNG QUÉT (chỉ in các mốc điểm thay đổi) ===');
  console.log(
    't'.padEnd(15) + 'TP  FP  FN  TN   P(in)   R(in)   F1(in)  F1_macro  acc',
  );
  const cKey = (x: Rec) => `${x.tp}|${x.fp}|${x.fn}|${x.tn}`;
  let i0 = 0;
  for (let i = 1; i <= records.length; i++) {
    if (i < records.length && cKey(records[i]) === cKey(records[i0])) continue;
    const x = records[i0];
    const dai =
      i - 1 === i0
        ? x.t.toFixed(3)
        : `${x.t.toFixed(3)}–${records[i - 1].t.toFixed(3)}`;
    console.log(
      dai.padEnd(15) +
        [x.tp, x.fp, x.fn, x.tn].map((n) => String(n).padEnd(4)).join('') +
        ` ${x.p.toFixed(3)}   ${x.r.toFixed(3)}   ${x.f1.toFixed(3)}   ` +
        `${x.macroF1.toFixed(3)}     ${x.acc.toFixed(3)}`,
    );
    i0 = i;
  }

  /* ─── Chọn ngưỡng: precision-first ─── */
  console.log('\n=== CHỌN NGƯỠNG ===');
  console.log(
    `Quy tắc: t NHỎ NHẤT sao cho precision(${IN}) >= ${pTarget}, rồi báo cáo recall đạt được.\n` +
      'Vì sao không lấy argmax F1: chi phí hai loại lỗi KHÔNG cân nhau. Một câu lạc đề\n' +
      'lọt qua sẽ được Gemini trả lời bằng ngữ cảnh sai (nông dân tin và làm theo);\n' +
      'một câu đúng phạm vi bị chặn chỉ nhận câu fallback lịch sự, hỏi lại là xong.\n' +
      'F1 vẫn in ra để đối chiếu với quy trình trong tài liệu tham khảo.\n',
  );

  const show = (nhan: string, x: Rec, ghi = '') =>
    console.log(
      `  ${nhan.padEnd(20)} t = ${x.t.toFixed(3)}   P(in)=${x.p.toFixed(3)}  ` +
        `R(in)=${x.r.toFixed(3)}  F1(in)=${x.f1.toFixed(3)}  ` +
        `F1_macro=${x.macroF1.toFixed(3)}  RÒ=${x.fp} SÓT=${x.fn}${ghi}`,
    );

  // Chỉ xét các mốc còn nhận được ÍT NHẤT một câu: t quá cao thì precision = 1
  // theo quy ước nhưng hệ thống chặn sạch, vô dụng.
  const datChuan = records.filter((x) => x.p >= pTarget && x.tp > 0);
  const argmaxF1 = records.reduce((a, b) => (b.f1 > a.f1 ? b : a));
  const hienTai = records.reduce((a, b) =>
    Math.abs(b.t - 0.7) < Math.abs(a.t - 0.7) ? b : a,
  );

  let deXuat: Rec | null = null;

  if (!datChuan.length) {
    const maxP = records.filter((x) => x.tp > 0).reduce((a, b) => (b.p > a.p ? b : a));
    console.log(
      `  ⚠️ KHÔNG mốc nào đạt precision ${pTarget} mà vẫn nhận được câu nào.\n` +
        `     Cao nhất: P = ${maxP.p.toFixed(3)} tại t = ${maxP.t.toFixed(3)} ` +
        `(R = ${maxP.r.toFixed(3)}, RÒ = ${maxP.fp}, SÓT = ${maxP.fn}).\n` +
        `     → Hoặc hạ mục tiêu bằng --pmin, hoặc chấp nhận rằng dữ liệu KHÔNG\n` +
        `       tách được bằng một ngưỡng (xem AUC ở trên) và phải sửa cách cắt\n` +
        `       chunk / chuyển lớp gác sang prompt sinh.\n` +
        `     Script KHÔNG tự chọn ngưỡng trong trường hợp này.\n`,
    );
    show('max_precision', maxP);
  } else {
    const tFirst = datChuan[0];

    /* Trung điểm CAO NGUYÊN, không phải mép vực.
       Với 30 dòng dương, một dòng đổi precision ~0.03 nên t nhỏ nhất đạt chuẩn
       nằm đúng chỗ vừa có một dòng nhảy qua ranh giới — điểm mong manh nhất
       trên đường cong. Lấy đoạn t liên tục còn giữ precision >= mục tiêu VÀ
       recall không tụt quá 0.02 so với tFirst, rồi lấy giữa đoạn đó. */
    const idxFirst = records.indexOf(tFirst);
    let idxEnd = idxFirst;
    while (
      idxEnd + 1 < records.length &&
      records[idxEnd + 1].p >= pTarget &&
      records[idxEnd + 1].tp > 0 &&
      tFirst.r - records[idxEnd + 1].r <= 0.02
    ) {
      idxEnd++;
    }
    const tStable = records[Math.floor((idxFirst + idxEnd) / 2)];

    show('t_precision_first', tFirst);
    show(
      't_ổn_định',
      tStable,
      `  (giữa đoạn ${tFirst.t.toFixed(3)}–${records[idxEnd].t.toFixed(3)})`,
    );
    show(
      't_argmax_F1',
      argmaxF1,
      argmaxF1.p < pTarget ? '  ← KHÔNG chọn: P < mục tiêu' : '',
    );
    show('ngưỡng HIỆN TẠI', hienTai);

    deXuat = tStable;
    console.log(
      `\n→ ĐỀ XUẤT: TECHNIQUE_MIN_SCORE = ${deXuat.t.toFixed(3)}\n` +
        `   (chọn t_ổn_định thay vì t_precision_first để không nằm sát mép vực)`,
    );
  }

  if (!deXuat) return;

  /* ─── Ca sai ─── */
  const t = deXuat.t;
  console.log(`\n=== CA SAI tại t = ${t.toFixed(3)} ===`);
  const ro = scored.filter((s) => s.label === OUT && predict(s, t) === IN);
  const sot = scored.filter((s) => s.label === IN && predict(s, t) === OUT);

  console.log(
    `\nRÒ (${OUT} lọt qua → Gemini sẽ bịa từ ngữ cảnh sai): ${ro.length} ca`,
  );
  for (const s of ro) {
    console.log(
      `  [${s.kind || '—'}] s1=${top1(s).toFixed(3)}  "${s.text}"\n` +
        `      nguồn top-1: ${s.topTitles[0] ?? '(không có)'}`,
    );
  }

  console.log(
    `\nSÓT (${IN} bị chặn → chỉ nhận câu fallback): ${sot.length} ca`,
  );
  for (const s of sot) {
    console.log(`  s1=${top1(s).toFixed(3)}  "${s.text}"`);
  }

  /* ─── Rò theo `kind` (chẩn đoán, KHÔNG dùng tính chỉ số) ─── */
  console.log('\n=== RÒ THEO `kind` (chẩn đoán, KHÔNG dùng để tính chỉ số) ===');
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
  if (!kinds.includes('router_nham') || !kinds.includes('ngoai_mien')) {
    console.log(
      '\n⚠️ HẠN CHẾ (ghi vào báo cáo): tập âm hiện chỉ gồm một loại hard negative.\n' +
        '   Đây là loại KHÓ NHẤT (câu vẫn về lúa, chỉ là tài liệu không có) nên\n' +
        '   ngưỡng đo ra thiên về AN TOÀN. Nhưng nó chưa từng được thử với câu bị\n' +
        '   router định tuyến nhầm hoặc câu ngoài hẳn miền nông nghiệp.',
    );
  }

  console.log(
    `\nBước tiếp theo: khóa ngưỡng rồi chạy ĐÚNG MỘT LẦN\n` +
      `  npx ts-node scripts/eval-tech-threshold.ts --t ${t.toFixed(3)}\n`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
