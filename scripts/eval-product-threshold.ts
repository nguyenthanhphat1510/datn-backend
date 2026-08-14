/**
 * Đánh giá CUỐI CÙNG ngưỡng `PRODUCT_MIN_SCORE` trên tập TEST độc lập.
 *
 * Chạy ĐÚNG MỘT LẦN, sau khi đã chốt ngưỡng từ validation:
 *   npx ts-node scripts/eval-product-threshold.ts --t 0.854
 *
 * ⚠️ Nhìn số ở đây rồi quay lại chỉnh `t` là phá chính tính độc lập mà việc tách
 * hai tập sinh ra — con số đó không còn được phép viết vào báo cáo. Test tệ thì
 * việc phải làm là làm giàu embedding SP / bổ sung dữ liệu rồi CHỌN LẠI NGƯỠNG
 * TỪ VALIDATION.
 *
 * Vì sao CHÉP `binaryMetrics`/`parseCsv`/`auc` từ sweep-product-threshold.ts thay
 * vì import: script đánh giá mà import định nghĩa chỉ số từ script quét thì có
 * thể bị đổi âm thầm khi ai đó tinh chỉnh phần quét. Hai bản phải độc lập.
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  EmbeddingService,
  EMBEDDING_MODEL,
  EMBEDDING_DIM,
} from '../src/common/embedding/embedding.service';
import {
  ProductsService,
  PRODUCT_VECTOR_INDEX,
} from '../src/products/products.service';
import { Product } from '../src/products/entities/product.entity';
import { Subcategory } from '../src/subcategories/entities/subcategory.entity';

const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'sanpham');
const TOP_K = 10;
const NO_FILTER = 0;

// Ngưỡng đặt cảm tính trong code trước khi đo — để làm bảng "trước/sau".
const NGUONG_CU = 0.8;

const IN = 'in_scope';
const OUT = 'out_of_scope';

const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = { text: string; label: string; expectedCategory: string };

type Scored = {
  text: string;
  label: string;
  expectedCategory: string;
  topScores: number[];
  topNames: string[];
  topCategories: string[];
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
    productCount: number;
    embeddedCount: number;
  };
  rows: Scored[];
};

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
  const file = path.join(DATA_DIR, `product_${split}.csv`);
  const recs = parseCsv(fs.readFileSync(file, 'utf-8'));

  return recs.map((rec, i) => {
    const label = (rec.label ?? '').trim();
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
      expectedCategory: (rec.expected_category ?? '').trim(),
    };
  });
}

const top1 = (s: Scored) => s.topScores[0] ?? 0;

/** Mô hình trung thực của production: candidates rỗng ⟺ top1 < t. */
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
 * ⚠️ QUY ƯỚC: precision = 1 khi tp+fp = 0 — xem chú thích đầy đủ ở
 * sweep-product-threshold.ts. ĐỪNG đổi thành 0 cho giống nhánh bệnh.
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
  return { min: a[0], median: at(0.5), max: a[a.length - 1] };
}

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

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.includes('--split')
    ? argv[argv.indexOf('--split') + 1]
    : 'test';
  const rescore = argv.includes('--rescore');
  const t = argv.includes('--t') ? Number(argv[argv.indexOf('--t') + 1]) : NaN;

  if (!Number.isFinite(t)) {
    console.error(
      'Thiếu ngưỡng. Vd: npx ts-node scripts/eval-product-threshold.ts --t 0.854',
    );
    process.exit(1);
  }

  const rows = loadRows(split);
  const nIn = rows.filter((r) => r.label === IN).length;
  console.log(
    `\n=== ĐÁNH GIÁ CUỐI CÙNG — tập ${split}, t = ${t} ===\n` +
      `${rows.length} dòng  (${IN} ${nIn} / ${OUT} ${rows.length - nIn})\n`,
  );

  /* ─── Chấm điểm (có cache) ─── */
  const cacheFile = path.join(DATA_DIR, `product_scored_${split}.json`);
  let scored: Scored[];
  let cachedCounts: { productCount: number; embeddedCount: number } | null = null;

  const cacheHopLe = (() => {
    if (rescore || !fs.existsSync(cacheFile)) return null;
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) as Cache;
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
    cachedCounts = {
      productCount: cacheHopLe.meta.productCount,
      embeddedCount: cacheHopLe.meta.embeddedCount,
    };
    console.log(
      `Dùng điểm đã cache (${path.basename(cacheFile)}, chấm lúc ` +
        `${cacheHopLe.meta.scoredAt}). Thêm --rescore để chấm lại.\n`,
    );
  } else {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    const embedding = app.get(EmbeddingService);
    const products = app.get(ProductsService);
    const repo = app.get<MongoRepository<Product>>(getRepositoryToken(Product));
    const subRepo = app.get<MongoRepository<Subcategory>>(
      getRepositoryToken(Subcategory),
    );

    const productCount = await repo.count({ isActive: { $ne: false } } as any);
    const embeddedCount = await repo.count({
      isActive: { $ne: false },
      embedding: { $exists: true, $ne: [] },
    } as any);

    console.log(
      `Kho sản phẩm: ${productCount} SP active, ${embeddedCount} có embedding.`,
    );
    if (productCount === 0) {
      console.error('✗ Chưa có sản phẩm nào — nạp dữ liệu trước khi đo.');
      await app.close();
      process.exit(1);
    }
    // Chặn cứng: SP thiếu embedding không bao giờ được $vectorSearch trả về nên
    // recall sẽ thấp giả, và ta sẽ đổ lỗi cho ngưỡng thay vì cho dữ liệu.
    if (embeddedCount < productCount) {
      console.error(
        `✗ ${productCount - embeddedCount}/${productCount} SP active CHƯA có embedding.\n` +
          '  Chạy backfill (ProductsService.reEmbedAll) rồi đo lại.',
      );
      await app.close();
      process.exit(1);
    }

    const subs = await subRepo.find();
    const subCategoryName = new Map(
      subs.map((s) => [String(s._id), s.name] as const),
    );

    console.log('Đang chấm điểm (gọi Gemini embedQuery + $vectorSearch)...');
    scored = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      let topScores: number[] = [];
      let topNames: string[] = [];
      let topCategories: string[] = [];
      try {
        // embedQuery, KHÔNG embedDocument — phải cùng task type với production.
        const v = await embedding.embedQuery(r.text);
        if (v.length === EMBEDDING_DIM) {
          const hits = await products.searchRelevant(v, TOP_K, NO_FILTER);
          topScores = hits.map((h) => h.score);
          topNames = hits.map((h) => h.name);
          topCategories = hits.map(
            (h) => subCategoryName.get(String(h.subcategoryId ?? '')) ?? '',
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`  ⚠️ dòng ${i + 1} lỗi embedding: ${msg}`);
      }
      scored.push({
        text: r.text,
        label: r.label,
        expectedCategory: r.expectedCategory,
        topScores,
        topNames,
        topCategories,
      });
      if ((i + 1) % 10 === 0 || i === rows.length - 1) {
        console.log(`  đã chấm ${i + 1}/${rows.length}`);
      }
      await sleep(SLEEP_MS);
    }

    const cache: Cache = {
      meta: {
        scoredAt: new Date().toISOString(),
        split,
        topK: TOP_K,
        embeddingModel: EMBEDDING_MODEL,
        embeddingDim: EMBEDDING_DIM,
        taskType: 'RETRIEVAL_QUERY',
        vectorIndex: PRODUCT_VECTOR_INDEX,
        productCount,
        embeddedCount,
      },
      rows: scored,
    };
    fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), 'utf-8');
    await app.close();
    console.log(`\nĐã lưu điểm vào ${cacheFile}\n`);
  }

  if (cachedCounts !== null) {
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error'],
    });
    const repo = app.get<MongoRepository<Product>>(getRepositoryToken(Product));
    const nowProduct = await repo.count({ isActive: { $ne: false } } as any);
    const nowEmbedded = await repo.count({
      isActive: { $ne: false },
      embedding: { $exists: true, $ne: [] },
    } as any);
    await app.close();
    if (
      nowProduct !== cachedCounts.productCount ||
      nowEmbedded !== cachedCounts.embeddedCount
    ) {
      console.log(
        `⚠️ Kho SP trong DB (${nowProduct} active / ${nowEmbedded} có embedding) KHÁC lúc ` +
          `chấm điểm (${cachedCounts.productCount} / ${cachedCounts.embeddedCount}) — ` +
          `cache đã cũ. Chạy lại với --rescore.\n`,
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
    `  Precision (${IN}) : ${m.p.toFixed(4)}   ← quan trọng nhất: tỉ lệ câu được gợi ý SP mà ĐÚNG là hàng cửa hàng bán`,
  );
  console.log(`  Recall    (${IN}) : ${m.r.toFixed(4)}`);
  console.log(`  F1        (${IN}) : ${m.f1.toFixed(4)}`);
  console.log(
    `  F1        (macro)   : ${m.macroF1.toFixed(4)}   (để đối chiếu với quy trình tài liệu)`,
  );
  console.log(`  Accuracy            : ${m.acc.toFixed(4)}\n`);

  /* ─── Ma trận nhầm lẫn ─── */
  console.log('=== MA TRẬN NHẦM LẪN (hàng = thật, cột = đoán) ===');
  console.log('thật\\đoán'.padEnd(18) + IN.padEnd(14) + OUT);
  console.log(IN.padEnd(18) + String(m.tp).padEnd(14) + m.fn);
  console.log(OUT.padEnd(18) + String(m.fp).padEnd(14) + m.tn);
  console.log(
    `\n  RÒ  (FP) = ${m.fp} → ${m.fp} câu hỏi mặt hàng KHÔNG BÁN vẫn được gợi ý SP lạc đề\n` +
      `  SÓT (FN) = ${m.fn} → ${m.fn} câu hỏi hợp lệ nhận câu xin lỗi\n`,
  );

  /* ─── Ca sai ─── */
  console.log('=== CA SAI ===');
  const ro = scored.filter((s) => s.label === OUT && predict(s, t) === IN);
  const sot = scored.filter((s) => s.label === IN && predict(s, t) === OUT);
  console.log(`\nRÒ: ${ro.length} ca`);
  for (const s of ro) {
    console.log(
      `  s1=${top1(s).toFixed(3)}  "${s.text}"\n` +
        `      SP top-1: ${s.topNames[0] ?? '(không có)'}` +
        `${s.topCategories[0] ? ` [${s.topCategories[0]}]` : ''}`,
    );
  }
  console.log(`\nSÓT: ${sot.length} ca`);
  for (const s of sot) {
    console.log(
      `  s1=${top1(s).toFixed(3)}  [${s.expectedCategory || '—'}]  "${s.text}"\n` +
        `      SP top-1: ${s.topNames[0] ?? '(không có)'}` +
        `${s.topCategories[0] ? ` [${s.topCategories[0]}]` : ''}`,
    );
  }

  /* ─── SÓT theo nhóm hàng (chẩn đoán) ───
     Nhóm trên dòng in_scope: expected_category chỉ điền cho in_scope, NGƯỢC
     hướng với cột `kind` của nhánh kỹ thuật. */
  console.log('\n=== SÓT THEO `expected_category` (chẩn đoán) ===');
  console.log('nhóm hàng'.padEnd(26) + 'tổng  sót  tỉ lệ sót');
  const cats = [
    ...new Set(scored.filter((s) => s.label === IN).map((s) => s.expectedCategory)),
  ];
  for (const c of cats.sort()) {
    const tong = scored.filter((s) => s.label === IN && s.expectedCategory === c);
    const nSot = tong.filter((s) => predict(s, t) === OUT).length;
    console.log(
      (c || '(trống)').padEnd(26) +
        String(tong.length).padEnd(6) +
        String(nSot).padEnd(5) +
        `${((100 * nSot) / tong.length).toFixed(1)}%`,
    );
  }

  /* ─── Kiểm chứng retrieval: top-1 có đúng nhóm hàng không ─── */
  const tp = scored.filter((s) => s.label === IN && predict(s, t) === IN);
  const coNhom = tp.filter((s) => s.expectedCategory && s.topCategories[0]);
  if (coNhom.length) {
    const dung = coNhom.filter((s) => s.topCategories[0] === s.expectedCategory);
    const sai = coNhom.filter((s) => s.topCategories[0] !== s.expectedCategory);
    console.log(
      '\n=== KIỂM CHỨNG RETRIEVAL: top-1 có đúng nhóm hàng không (chỉ ca TP) ===',
    );
    console.log(
      `đúng nhóm: ${dung.length}/${coNhom.length}   sai nhóm: ${sai.length}/${coNhom.length}`,
    );
    for (const s of sai) {
      console.log(
        `  s1=${top1(s).toFixed(3)}  "${s.text}"\n` +
          `      mong đợi: ${s.expectedCategory}  →  top-1: ${s.topNames[0]} [${s.topCategories[0]}]`,
      );
    }
    if (sai.length) {
      console.log(
        '\n   NGƯỠNG không sửa được các ca này (chúng đã vượt ngưỡng) — đây là\n' +
          '   vấn đề chất lượng embedding sản phẩm.',
      );
    }
  }

  /* ─── So sánh với ngưỡng cũ ───
     Hợp lệ khi in số test của 0.8: giá trị đó KHÔNG được chọn từ dữ liệu này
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
      '    làm giàu embedding SP / bổ sung dữ liệu rồi CHỌN LẠI NGƯỠNG TỪ VALIDATION.\n',
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
