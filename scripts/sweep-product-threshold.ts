/**
 * Quét ngưỡng `PRODUCT_MIN_SCORE` cho nhánh san_pham (gợi ý sản phẩm).
 *
 * Chạy:
 *   npx ts-node scripts/sweep-product-threshold.ts --rescore
 *   npx ts-node scripts/sweep-product-threshold.ts --pmin 0.90
 *
 * ─── Bài toán ───
 * Khi người dùng hỏi mua thuốc/phân, `handleSanPham` embed câu hỏi rồi vector
 * search trên products. Không SP nào vượt ngưỡng → trả câu "chưa tìm thấy sản
 * phẩm phù hợp". Vậy ngưỡng này KHÔNG chọn SP nào, nó chỉ quyết định CÓ GỢI Ý
 * HAY KHÔNG → bài toán NHỊ PHÂN, đo bằng precision-first như nhánh kỹ thuật.
 *
 * ─── Vì sao chỉ quét MỘT tham số, bỏ PRODUCT_SCORE_GAP ───
 * GAP chỉ tỉa danh sách SAU KHI đã có ít nhất một ứng viên, và candidates[0]
 * luôn thỏa `score >= topScore - GAP` nên không bao giờ bị chính GAP loại. Do
 * đó `findBestProducts` trả rỗng ⟺ `top1 < PRODUCT_MIN_SCORE`: GAP không thể
 * biến kết quả rỗng thành không-rỗng hay ngược lại. Nhãn in_scope/out_of_scope
 * chỉ đo được "có gợi ý hay không" nên nằm ngoài tầm với của GAP. Muốn đo GAP
 * cần bộ nhãn khác hẳn (nhóm hàng đúng của TỪNG SP trả về).
 *
 * ─── So với hai nhánh đã đo ───
 *                  | benh/          | ky-thuat/      | sanpham/ (đây)
 *   ứng viên       | 5 bệnh có nhãn | chunk không nhãn| SP, có nhãn NHÓM HÀNG
 *   tham số        | t, m           | t              | t
 *   chỉ số         | argmax macroF1 | precision-first| precision-first
 *
 * Khác biệt riêng của nhánh này: cột `expected_category` cho phép kiểm top-1 có
 * đúng NHÓM HÀNG người dùng hỏi không — thứ nhánh kỹ thuật không làm được vì
 * chunk tài liệu không có "chunk đúng". Xem mục KIỂM CHỨNG RETRIEVAL ở cuối.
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

/* Dải quét ĐẶT THEO SỐ ĐO THẬT, không phỏng đoán: lượt chấm đầu (48 SP, tập
   validation) cho điểm top-1 nằm trong [0.797, 0.907] — out_of_scope median
   0.821, in_scope median 0.878. Lấy [0.79, 0.91] để phủ trọn hai đuôi.
   Đo lại trên kho SP khác thì phải xem lại mục PHÂN BỐ rồi chỉnh dải này. */
const T_MIN = 0.79;
const T_MAX = 0.91;
const T_STEP = 0.001;

// Lấy sâu hơn PRODUCT_LIMIT = 4 để đổi limit mà không phải gọi Gemini lại.
const TOP_K = 10;

// Lấy điểm THÔ, ngưỡng áp offline khi quét.
const NO_FILTER = 0;

// Mục tiêu precision mặc định (đổi bằng --pmin).
const P_TARGET = 0.95;

// Ngưỡng đang chạy trong code, để làm bảng "trước/sau".
const NGUONG_CU = 0.8;

const IN = 'in_scope';
const OUT = 'out_of_scope';

// Free tier Gemini giới hạn theo phút — giãn nhịp cho 60 dòng chạy trọn.
const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = { text: string; label: string; expectedCategory: string };

type Scored = {
  text: string;
  label: string;
  expectedCategory: string;
  topScores: number[];
  topNames: string[];
  // Nhóm hàng của từng SP top-K (đã map subcategoryId → tên). '' nếu không map được.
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
    // Số SP active THỰC SỰ có embedding. Tách riêng khỏi productCount vì
    // safeEmbed cố ý nuốt lỗi quota (products.service.ts): SP vẫn được lưu với
    // embedding rỗng và sẽ KHÔNG BAO GIỜ được $vectorSearch trả về. Đo trên kho
    // thiếu embedding cho recall thấp giả và ta sẽ đổ lỗi cho ngưỡng.
    embeddedCount: number;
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
 * Đọc CSV nhãn (`product_<split>.csv`).
 *
 * ⚠️ Cột `expected_category` NGƯỢC HƯỚNG với cột `kind` của nhánh kỹ thuật:
 * `kind` chỉ điền cho out_of_scope (lý do bị chặn), còn `expected_category` chỉ
 * điền cho in_scope (nhóm hàng mong đợi khớp). Cảnh báo cả hai chiều lệch.
 */
function loadRows(split: string): Row[] {
  const file = path.join(DATA_DIR, `product_${split}.csv`);
  const recs = parseCsv(fs.readFileSync(file, 'utf-8'));

  const rows = recs.map((rec, i) => {
    const label = (rec.label ?? '').trim();
    // Nhãn gõ sai lặng lẽ sinh ra lớp thứ ba và làm hỏng mọi chỉ số — chặn sớm.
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

  const thieu = rows.filter((r) => r.label === IN && !r.expectedCategory).length;
  const thua = rows.filter((r) => r.label === OUT && r.expectedCategory).length;
  if (thieu) {
    console.log(
      `⚠️ ${thieu} dòng ${IN} thiếu expected_category — phần chẩn đoán sẽ gộp vào nhóm "(trống)".`,
    );
  }
  if (thua) {
    console.log(
      `⚠️ ${thua} dòng ${OUT} LẠI CÓ expected_category — dấu hiệu chép nhầm cột.`,
    );
  }

  return rows;
}

/**
 * Chấm điểm mọi dòng bằng ĐÚNG đường đi của production `findBestProducts`:
 * embedQuery → ProductsService.searchRelevant.
 *
 * ⚠️ Phải là embedQuery, KHÔNG phải embedDocument. Bẫy này nguy hiểm hơn ở
 * nhánh sản phẩm vì chính products.service.ts dùng embedDocument cho phía GHI
 * (safeEmbed). Hai task type khác nhau, dùng nhầm là lệch điểm hệ thống.
 *
 * ⚠️ Gọi với minScore = NO_FILTER để lấy điểm thô — áp ngưỡng khi quét. Và
 * KHÔNG áp PRODUCT_SCORE_GAP ở đây: làm vậy sẽ cắt cụt topScores và mọi số sai.
 */
async function scoreRows(
  embedding: EmbeddingService,
  products: ProductsService,
  subCategoryName: Map<string, string>,
  rows: Row[],
): Promise<Scored[]> {
  const out: Scored[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let topScores: number[] = [];
    let topNames: string[] = [];
    let topCategories: string[] = [];

    try {
      const v = await embedding.embedQuery(r.text);
      // Cùng guard với production.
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

    // Không lấy được SP nào → coi điểm 0 → luôn rơi out_of_scope, ĐÚNG như
    // production (candidates rỗng → câu xin lỗi). Không loại bỏ dòng.
    out.push({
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
  return out;
}

const top1 = (s: Scored) => s.topScores[0] ?? 0;

/**
 * Dự đoán: chỉ so top-1 với t. Đây là mô hình TRUNG THỰC của production —
 * searchRelevant lọc `score >= minScore` và GAP không loại được top1, nên
 * `candidates.length === 0` ⟺ `top1 < t` ⟺ trả câu "chưa tìm thấy SP phù hợp".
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
 * Chỉ số nhị phân với LỚP DƯƠNG = in_scope.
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
 * Số duy nhất KHÔNG phụ thuộc ngưỡng. AUC ≈ 0.5 nghĩa là không ngưỡng nào cứu
 * được và việc phải làm là sửa dữ liệu chứ không phải dò số.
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
  // Dải quá rộng cũng đáng nói: mốc nằm ngoài [min,max] chỉ lặp lại cùng một
  // confusion, làm loãng bảng quét.
  if (minAll > T_MIN + 0.02 || maxAll < T_MAX - 0.02) {
    console.log(
      `\nGợi ý siết dải: điểm thực tế nằm trong [${minAll.toFixed(3)}, ${maxAll.toFixed(3)}]. ` +
        `Dải hiện tại [${T_MIN}, ${T_MAX}] rộng hơn cần thiết\n` +
        `   (nhớ vẫn phải bao NGUONG_CU = ${NGUONG_CU} để bảng "trước/sau" đúng).`,
    );
  }
  const rong = scored.filter((s) => s.topScores.length === 0).length;
  if (rong) {
    console.log(
      `\n⚠️ ${rong} dòng không lấy được SP nào (embedding lỗi hoặc kho SP rỗng) — coi như điểm 0.`,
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
        '   KHÔNG ngưỡng nào cứu được. Việc phải làm là làm giàu embedding SP\n' +
        '   (buildEmbeddingText: tên + mô tả + công dụng + tên bệnh trị), hoặc\n' +
        '   thêm bước lọc theo danh mục. Con số ngưỡng bên dưới chỉ là chọn cái\n' +
        '   ít tệ nhất.',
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
  const pRaw = argv.includes('--pmin')
    ? Number(argv[argv.indexOf('--pmin') + 1])
    : P_TARGET;
  if (!Number.isFinite(pRaw) || pRaw <= 0 || pRaw > 1) {
    console.error(`--pmin không hợp lệ: "${pRaw}". Cần một số trong (0, 1].`);
    process.exit(1);
  }
  const pTarget = pRaw;

  const rows = loadRows(split);
  const nIn = rows.filter((r) => r.label === IN).length;
  console.log(
    `\nTập ${split}: ${rows.length} dòng  (${IN} ${nIn} / ${OUT} ${rows.length - nIn})\n`,
  );

  if (split === 'test') {
    console.log(
      '⚠️ Đang quét trên tập TEST. Số ở đây CHỈ để tham khảo — chọn ngưỡng\n' +
        '   phải làm trên validation, rồi khóa và chạy eval-product-threshold.ts.\n',
    );
  }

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
    // CHẶN CỨNG, không chỉ cảnh báo: SP thiếu embedding không bao giờ được
    // $vectorSearch trả về, nên recall sẽ thấp và ta sẽ đổ lỗi cho NGƯỠNG thay
    // vì cho DỮ LIỆU. Phép đo khi đó vô nghĩa.
    if (embeddedCount < productCount) {
      console.error(
        `✗ ${productCount - embeddedCount}/${productCount} SP active CHƯA có embedding.\n` +
          '  safeEmbed nuốt lỗi quota nên SP vẫn lưu được với vector rỗng.\n' +
          '  Chạy backfill (ProductsService.reEmbedAll) rồi đo lại — nếu không,\n' +
          '  phép đo sẽ đổ lỗi cho ngưỡng thay vì cho dữ liệu thiếu.',
      );
      await app.close();
      process.exit(1);
    }

    const subs = await subRepo.find();
    const subCategoryName = new Map(
      subs.map((s) => [String(s._id), s.name] as const),
    );

    console.log('Đang chấm điểm (gọi Gemini embedQuery + $vectorSearch)...');
    scored = await scoreRows(embedding, products, subCategoryName, rows);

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

  // Kho SP đổi được bất cứ lúc nào (admin thêm/xóa/sửa SP → reEmbed) — đây là
  // cách phép đo này âm thầm hỏng dễ nhất, nên kiểm tra mỗi lần nạp cache.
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

  inPhanBo(scored);

  /* ─── Quét t ─── */
  type Rec = { t: number } & Metrics;
  const records: Rec[] = [];
  for (let t = T_MIN; t <= T_MAX + 1e-9; t += T_STEP) {
    records.push({ t: +t.toFixed(4), ...binaryMetrics(scored, +t.toFixed(4)) });
  }

  const outCsv = path.join(DATA_DIR, `product_threshold_results_${split}.csv`);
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

  /* ─── Bảng quét: gộp các mốc t cho CÙNG confusion ─── */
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
      'Vì sao không lấy argmax F1: chi phí hai loại lỗi KHÔNG cân nhau. Một câu hỏi\n' +
      'mặt hàng cửa hàng KHÔNG BÁN mà lọt qua sẽ được gợi ý 4 thẻ SP lạc đề kèm câu\n' +
      'dẫn dắt do Gemini viết (khách mua nhầm thuốc sai cây trồng); còn một câu hỏi\n' +
      'hợp lệ bị chặn chỉ nhận câu xin lỗi, hỏi lại là xong.\n' +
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
  // Ngưỡng đang chạy: tính TRỰC TIẾP, không lấy mốc gần nhất trong records —
  // nếu sau này siết dải quét không còn bao NGUONG_CU thì "mốc gần nhất" sẽ là
  // mép dải và bảng "trước/sau" in số của một ngưỡng khác.
  const hienTai: Rec = {
    t: NGUONG_CU,
    ...binaryMetrics(scored, NGUONG_CU),
  };

  let deXuat: Rec | null = null;

  if (!datChuan.length) {
    const maxP = records
      .filter((x) => x.tp > 0)
      .reduce((a, b) => (b.p > a.p ? b : a));
    console.log(
      `  ⚠️ KHÔNG mốc nào đạt precision ${pTarget} mà vẫn nhận được câu nào.\n` +
        `     Cao nhất: P = ${maxP.p.toFixed(3)} tại t = ${maxP.t.toFixed(3)} ` +
        `(R = ${maxP.r.toFixed(3)}, RÒ = ${maxP.fp}, SÓT = ${maxP.fn}).\n` +
        `     → Hoặc hạ mục tiêu bằng --pmin, hoặc chấp nhận rằng dữ liệu KHÔNG\n` +
        `       tách được bằng một ngưỡng (xem AUC ở trên) và phải làm giàu\n` +
        `       embedding sản phẩm trước.\n` +
        `     Script KHÔNG tự chọn ngưỡng trong trường hợp này.\n`,
    );
    show('max_precision', maxP);
    show('ngưỡng HIỆN TẠI', hienTai);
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
      `\n→ ĐỀ XUẤT: PRODUCT_MIN_SCORE = ${deXuat.t.toFixed(3)}\n` +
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
    `\nRÒ (${OUT} lọt qua → gợi ý SP cửa hàng KHÔNG BÁN): ${ro.length} ca`,
  );
  for (const s of ro) {
    console.log(
      `  s1=${top1(s).toFixed(3)}  "${s.text}"\n` +
        `      SP top-1: ${s.topNames[0] ?? '(không có)'}` +
        `${s.topCategories[0] ? ` [${s.topCategories[0]}]` : ''}`,
    );
  }

  console.log(`\nSÓT (${IN} bị chặn → chỉ nhận câu xin lỗi): ${sot.length} ca`);
  for (const s of sot) {
    console.log(
      `  s1=${top1(s).toFixed(3)}  [${s.expectedCategory || '—'}]  "${s.text}"\n` +
        `      SP top-1: ${s.topNames[0] ?? '(không có)'}` +
        `${s.topCategories[0] ? ` [${s.topCategories[0]}]` : ''}`,
    );
  }

  /* ─── SÓT theo nhóm hàng (chẩn đoán, KHÔNG dùng tính chỉ số) ───
     ⚠️ Nhóm trên các dòng in_scope, KHÔNG phải out_of_scope: expected_category
     ngược hướng với cột `kind` của nhánh kỹ thuật (chỉ điền cho in_scope).
     Nếu SÓT dồn vào một nhóm hàng thì nút thắt là EMBEDDING SP của nhóm đó
     nghèo, không phải ngưỡng — buildEmbeddingText bồi thêm "tên bệnh liên quan"
     cho thuốc BVTV, còn phân bón không liên kết bệnh nào nên vector nghèo hơn. */
  console.log(
    '\n=== SÓT THEO `expected_category` (chẩn đoán, KHÔNG dùng để tính chỉ số) ===',
  );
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

  /* ─── Kiểm chứng retrieval: top-1 có ĐÚNG nhóm hàng không ───
     Nhánh kỹ thuật không làm được (chunk tài liệu không có "chunk đúng"), ở đây
     làm được vì 8 subcategory khớp đúng 8 giá trị expected_category.
     Chỉ xét ca TP: câu hợp lệ ĐÃ vượt ngưỡng. Vượt ngưỡng mà sai nhóm nghĩa là
     hệ thống gợi ý nhầm mặt hàng — chỉ số này ngưỡng KHÔNG sửa được. */
  const tp = scored.filter((s) => s.label === IN && predict(s, t) === IN);
  const coNhom = tp.filter((s) => s.expectedCategory && s.topCategories[0]);
  if (coNhom.length) {
    const dung = coNhom.filter((s) => s.topCategories[0] === s.expectedCategory);
    const sai = coNhom.filter((s) => s.topCategories[0] !== s.expectedCategory);
    console.log(
      `\n=== KIỂM CHỨNG RETRIEVAL: top-1 có đúng nhóm hàng không (chỉ ca TP) ===`,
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
        '\n   Ghi chú: NGƯỠNG không sửa được các ca này (chúng đã vượt ngưỡng).\n' +
          '   Sai nhóm là vấn đề CHẤT LƯỢNG EMBEDDING sản phẩm, cần làm giàu\n' +
          '   buildEmbeddingText hoặc thêm bước lọc theo danh mục.',
      );
    }
  }

  console.log(
    `\nBước tiếp theo: khóa ngưỡng rồi chạy ĐÚNG MỘT LẦN\n` +
      `  npx ts-node scripts/eval-product-threshold.ts --t ${t.toFixed(3)}\n`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
