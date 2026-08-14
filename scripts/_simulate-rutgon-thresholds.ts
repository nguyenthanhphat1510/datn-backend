import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { NestFactory } from '@nestjs/core';
import { MongoClient } from 'mongodb';
import { AppModule } from '../src/app.module';
import { EmbeddingService } from '../src/common/embedding/embedding.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Script MÔ PHỎNG (KHÔNG ghi gì vào DB, KHÔNG sửa file CSV): trả lời câu hỏi
 *
 *   "Nếu rút gọn CẢ chunk DB LẪN tập đo cho khớp nhau thì (t, m) tốt hơn hay tệ
 *    hơn hiện trạng?"
 *
 * Vì sao mô phỏng chứ không sửa thật: sửa thật là viết lại 20 chunk trong DB +
 * 128 dòng CSV, và mục 6.1 README ghi rõ một lần rút gọn chunk đã làm dao-on-la
 * tụt F1 0.727 → 0.267. Phải biết số trước khi trả giá đó.
 *
 * Chấm điểm bằng cosine TẠI CHỖ thay vì $vectorSearch: vector đã được
 * L2-normalize (EmbeddingService.normalize) nên dot product = cosine, và Atlas
 * trả (1+cos)/2 — tái tạo lại đúng thang đó bằng công thức. Nhờ vậy so được bản
 * chunk rút gọn mà không cần ghi nó vào DB.
 *
 * Đã kiểm chứng: bản "hiện trạng" tính bằng đường này phải khớp scored_*.json
 * (do eval-threshold.ts sinh qua $vectorSearch thật). Script tự in sai lệch.
 *
 * Chạy: npx ts-node scripts/_simulate-rutgon-thresholds.ts
 */

const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'benh');
const UNKNOWN = 'unknown';

/**
 * Bản RÚT GỌN của 20 chunk — giữ đúng cụm phân biệt, bỏ phần diễn giải dài.
 *
 * Nguyên tắc viết: mỗi chiều còn ~40-60 ký tự (bằng cỡ slot LLM thật trích ra,
 * đo được 149 ký tự / 3.63 chiều ≈ 41 ký tự mỗi chiều), nhưng KHÔNG bỏ cụm dân
 * gian phân biệt được bệnh ("mắt én", "vết dầu", "cách xa mép lá") vì mục 6.1
 * README chỉ đích danh việc bỏ chúng là nguyên nhân sập lần trước.
 */
const CHUNK_RUT_GON: Record<string, Record<string, string>> = {
  'dao-on-la': {
    viTri: 'Giữa phiến lá, cách xa mép lá',
    hinhDang: 'Hình thoi hai đầu nhọn như mắt én',
    mauSac: 'Xám xanh như vết dầu, tâm xám tro viền nâu',
    phanBo: 'Vết riêng lẻ, nặng thì liên kết thành mảng',
  },
  'dao-on-co-bong': {
    viTri: 'Cổ bông, cổ gié, không ở phiến lá',
    hinhDang: 'Vành thắt khoanh quanh cổ bông',
    mauSac: 'Xám đen quanh cổ bông, bông bạc trắng',
    phanBo: 'Mỗi bông một vết thắt ở cổ',
  },
  'dom-nau': {
    viTri: 'Khắp mặt lá, lá già và lá bánh tẻ',
    hinhDang: 'Đốm tròn hoặc bầu dục nhỏ như hạt vừng',
    mauSac: 'Nâu nhạt rồi nâu đậm, có quầng vàng',
    phanBo: 'Chấm to nhỏ không đều, rải khắp hai mặt lá',
  },
  'bac-la-chay-bia-la': {
    viTri: 'Mép lá và chóp lá, lan vào phiến lá',
    hinhDang: 'Sọc dài chạy dọc từ mép lá thành vết cháy',
    mauSac: 'Vàng xám nhạt rồi khô bạc trắng, ranh giới rõ',
    phanBo: 'Vệt dài liên tục dọc gân lá và bìa lá',
  },
  'lem-lep-hat': {
    viTri: 'Trên vỏ trấu và hạt gạo bên trong',
    hinhDang: 'Đốm bầu dục nhỏ, mép không rõ ràng',
    mauSac: 'Nâu thẫm đến nâu đen phủ vỏ hạt, hạt lép',
    phanBo: 'Lấm tấm rồi loang kín hạt, hạt bệnh xen hạt lành',
  },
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

/**
 * Rút gọn MỘT ô slot của CSV về cỡ LLM thật hay trả.
 *
 * Cách làm cơ học, không gọi LLM: cắt theo dấu `;` và lấy mệnh đề ĐẦU (mệnh đề
 * đầu gần như luôn là đặc trưng chính, các mệnh đề sau là diễn tiến "sau đó...",
 * "khi nặng..."), rồi chặn độ dài. Cơ học thì tái lập được và không trộn thêm sai
 * số của một khâu sinh chữ nữa vào phép đo.
 */
function rutGonO(s: string): string {
  const t = s.trim();
  if (!t) return '';
  const manh = t.split(/[;]/).map((x) => x.trim()).filter(Boolean);
  let ra = manh[0] ?? t;
  if (ra.length > 60) {
    const cum = ra.split(/,\s*/);
    ra = '';
    for (const c of cum) {
      if (!ra) ra = c;
      else if ((ra + ', ' + c).length <= 60) ra += ', ' + c;
      else break;
    }
  }
  return ra;
}

function macroF1(yTrue: string[], yPred: string[]) {
  const classes = [...new Set([...yTrue, ...yPred])].sort();
  let sumP = 0, sumR = 0, sumF = 0;
  const per: Record<string, { p: number; r: number; f1: number; n: number }> = {};
  for (const c of classes) {
    let tp = 0, fp = 0, fn = 0;
    for (let i = 0; i < yTrue.length; i++) {
      if (yPred[i] === c && yTrue[i] === c) tp++;
      else if (yPred[i] === c) fp++;
      else if (yTrue[i] === c) fn++;
    }
    const p = tp + fp ? tp / (tp + fp) : 0;
    const r = tp + fn ? tp / (tp + fn) : 0;
    const f1 = p + r ? (2 * p * r) / (p + r) : 0;
    per[c] = { p, r, f1, n: tp + fn };
    sumP += p; sumR += r; sumF += f1;
  }
  const acc = yTrue.filter((y, i) => y === yPred[i]).length / yTrue.length;
  const k = classes.length;
  return { p: sumP / k, r: sumR / k, f1: sumF / k, acc, per };
}

type Scored = { label: string; top1: string; s1: number; gap: number };

/** Quét (t, m) đúng dải README: t 0.70–0.98 bước .005, m 0–0.15 bước .0025. */
function sweep(scored: Scored[]) {
  let best = { t: 0, m: 0, f1: -1, p: 0, r: 0, acc: 0 };
  const grid: { t: number; m: number; f1: number }[] = [];
  for (let ti = 0; ti <= 56; ti++) {
    const t = 0.7 + ti * 0.005;
    for (let mi = 0; mi <= 60; mi++) {
      const m = mi * 0.0025;
      const yTrue = scored.map((s) => s.label);
      const yPred = scored.map((s) =>
        s.s1 >= t && s.gap >= m ? s.top1 : UNKNOWN,
      );
      const r = macroF1(yTrue, yPred);
      grid.push({ t, m, f1: r.f1 });
      if (r.f1 > best.f1) best = { t, m, f1: r.f1, p: r.p, r: r.r, acc: r.acc };
    }
  }
  // best_stable: trong các cặp cách cực đại ≤ 0.01, chọn cặp có F1 trung bình
  // 8 ô lân cận cao nhất (đúng định nghĩa README mục 5 bước 3).
  const gần = grid.filter((g) => g.f1 >= best.f1 - 0.01);
  const key = (t: number, m: number) => `${t.toFixed(3)}|${m.toFixed(4)}`;
  const map = new Map(grid.map((g) => [key(g.t, g.m), g.f1]));
  let stable = { t: best.t, m: best.m, avg: -1 };
  for (const g of gần) {
    let sum = 0, cnt = 0;
    for (const dt of [-0.005, 0, 0.005])
      for (const dm of [-0.0025, 0, 0.0025]) {
        if (!dt && !dm) continue;
        const v = map.get(key(g.t + dt, g.m + dm));
        if (v !== undefined) { sum += v; cnt++; }
      }
    const avg = cnt ? sum / cnt : 0;
    if (avg > stable.avg) stable = { t: g.t, m: g.m, avg };
  }
  return { best, stable };
}

function danhGia(scored: Scored[], t: number, m: number) {
  const yTrue = scored.map((s) => s.label);
  const yPred = scored.map((s) => (s.s1 >= t && s.gap >= m ? s.top1 : UNKNOWN));
  return macroF1(yTrue, yPred);
}

/**
 * Cache embedding ra đĩa, khóa = taskType + text.
 *
 * Quota free tier là 1000 lượt embed MỖI NGÀY (tính theo ngày, không phải phút),
 * mà mô phỏng này cần ~500 lượt. Chạy lại vì bất kỳ lý do gì mà embed lại từ đầu
 * là cháy quota cả ngày. Có cache thì lần chạy sau chỉ tốn phần còn thiếu.
 */
const CACHE_FILE = path.join(DATA_DIR, '_embed_cache.json');

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const embSvc = app.get(EmbeddingService);

  const cache: Record<string, number[]> = fs.existsSync(CACHE_FILE)
    ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'))
    : {};
  let moi = 0;
  const luu = () =>
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf-8');

  /**
   * Thử lại khi Gemini trả 503 tạm thời.
   *
   * EmbeddingService nuốt lỗi gốc và ném ServiceUnavailableException chung, nên
   * ở đây in nguyên văn message để phân biệt "quá tải nhất thời" (thử lại được)
   * với "hết quota ngày" (thử lại vô ích). Chờ tăng dần 5s/15s/45s.
   */
  const thu = async (fn: () => Promise<number[]>, nhan: string) => {
    const cho = [5000, 15000, 45000, 60000, 60000, 90000];
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (i >= cho.length || /quá tải lượt truy vấn/.test(msg)) throw err;
        console.log(
          `   (lỗi "${msg}" ở "${nhan.slice(0, 40)}..." → chờ ${cho[i] / 1000}s rồi thử lại)`,
        );
        await new Promise((r) => setTimeout(r, cho[i]));
      }
    }
  };

  /** Bọc embed: tra cache trước, chỉ gọi API khi thiếu, ghi đĩa ngay mỗi mục mới. */
  const emb = {
    async embedDocument(text: string): Promise<number[]> {
      const k = 'D|' + text;
      if (cache[k]) return cache[k];
      // Ghi đĩa NGAY mỗi mục mới: hết quota giữa chừng là ném lỗi thoát tiến
      // trình, ghi định kỳ hay process.on('exit') đều mất phần vừa gọi — mà mỗi
      // lượt mất là một lượt quota/ngày không lấy lại được.
      cache[k] = await thu(() => embSvc.embedDocument(text), text);
      moi++;
      luu();
      return cache[k];
    },
    async embedQuery(text: string): Promise<number[]> {
      const k = 'Q|' + text;
      if (cache[k]) return cache[k];
      cache[k] = await thu(() => embSvc.embedQuery(text), text);
      moi++;
      luu();
      return cache[k];
    },
  };

  process.on('exit', luu);
  const soCu = Object.keys(cache).length;
  console.log(`Cache embedding: ${soCu} mục có sẵn (${CACHE_FILE})`);

  // ---- Nạp chunk HIỆN TRẠNG (kèm vector đã có) từ DB, chỉ ĐỌC ----
  const uri =
    process.env.MONGODB_URI ??
    process.env.DATABASE_URL ??
    process.env.MONGO_URI ??
    '';
  const cli = new MongoClient(uri);
  await cli.connect();
  const rows = (await cli
    .db()
    .collection('disease_dim_chunks')
    .find({}, { projection: { diseaseSlug: 1, chieu: 1, content: 1, embedding: 1 } })
    .toArray()) as any[];
  await cli.close();

  const hienTrang = new Map<string, Map<string, number[]>>();
  const doDaiHT: number[] = [];
  for (const r of rows) {
    if (!hienTrang.has(r.diseaseSlug)) hienTrang.set(r.diseaseSlug, new Map());
    hienTrang.get(r.diseaseSlug)!.set(r.chieu, r.embedding);
    doDaiHT.push((r.content ?? '').length);
  }

  // ---- Embed bản RÚT GỌN tại chỗ (không ghi DB) ----
  console.log('Đang embed 20 chunk rút gọn (không ghi DB)...');
  const rutGon = new Map<string, Map<string, number[]>>();
  const doDaiRG: number[] = [];
  for (const [slug, dims] of Object.entries(CHUNK_RUT_GON)) {
    rutGon.set(slug, new Map());
    for (const [dim, text] of Object.entries(dims)) {
      rutGon.get(slug)!.set(dim, await emb.embedDocument(text));
      doDaiRG.push(text.length);
    }
  }

  const dot = (a: number[], b: number[]) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  };
  /** Atlas $vectorSearch trả (1+cos)/2 — tái tạo đúng thang đó. */
  const atlas = (a: number[], b: number[]) => (1 + dot(a, b)) / 2;

  async function chamTap(
    split: string,
    chunks: Map<string, Map<string, number[]>>,
    rutGonSlot: boolean,
  ): Promise<Scored[]> {
    const recs = parseCsv(
      fs.readFileSync(path.join(DATA_DIR, `${split}.csv`), 'utf-8'),
    );
    const out: Scored[] = [];
    for (const rec of recs) {
      const diem = new Map<string, number[]>();
      for (const dim of DISEASE_DIMS) {
        let v = (rec[dim] ?? '').trim();
        if (!v) continue;
        if (rutGonSlot) v = rutGonO(v);
        if (!v) continue;
        const qv = await emb.embedQuery(v);
        for (const [slug, dims] of chunks) {
          const cv = dims.get(dim);
          if (!cv) continue;
          if (!diem.has(slug)) diem.set(slug, []);
          diem.get(slug)!.push(atlas(qv, cv));
        }
      }
      const bang = [...diem.entries()]
        .map(([slug, xs]) => ({
          slug,
          score: xs.reduce((a, b) => a + b, 0) / xs.length,
        }))
        .sort((a, b) => b.score - a.score);
      out.push({
        label: (rec.label ?? '').trim(),
        top1: bang[0]?.slug ?? UNKNOWN,
        s1: bang[0]?.score ?? 0,
        gap: bang[0] && bang[1] ? bang[0].score - bang[1].score : 0,
      });
    }
    return out;
  }

  /**
   * HIỆN TRẠNG lấy thẳng từ scored_*.json — đó là điểm do eval-threshold.ts chấm
   * qua $vectorSearch THẬT. Dùng lại vừa khỏi tốn ~256 lượt embed (quota free tier
   * 1000/ngày), vừa đúng hơn mọi cách tái tạo tại chỗ.
   */
  const docScored = (split: string): Scored[] => {
    const f = path.join(DATA_DIR, `scored_${split}.json`);
    const raw = JSON.parse(fs.readFileSync(f, 'utf-8')) as any[];
    return raw.map((r) => ({
      label: r.label,
      top1: r.top1Label,
      s1: r.top1Score,
      gap: r.margin,
    }));
  };

  console.log('HIỆN TRẠNG: dùng điểm $vectorSearch thật từ scored_*.json');
  const htVal = docScored('validation');
  const htTest = docScored('test');
  console.log('Đang chấm: RÚT GỌN / validation...');
  const rgVal = await chamTap('validation', rutGon, true);
  console.log('Đang chấm: RÚT GỌN / test...');
  const rgTest = await chamTap('test', rutGon, true);

  const tb = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  console.log(`\n=== ĐỘ DÀI CHUNK ===`);
  console.log(`  hiện trạng: ${tb(doDaiHT).toFixed(0)} ký tự / chunk`);
  console.log(`  rút gọn   : ${tb(doDaiRG).toFixed(0)} ký tự / chunk`);

  for (const [ten, val, test] of [
    ['HIỆN TRẠNG (chunk dài + slot dài)', htVal, htTest],
    ['RÚT GỌN (chunk ngắn + slot ngắn)', rgVal, rgTest],
  ] as [string, Scored[], Scored[]][]) {
    console.log(`\n${'='.repeat(64)}\n=== ${ten} ===`);

    const benh = val.filter((s) => s.label !== UNKNOWN);
    const dung = benh.filter((s) => s.top1 === s.label).length;
    console.log(
      `Top-1 đúng bệnh (val): ${dung}/${benh.length} ` +
        `(${((100 * dung) / benh.length).toFixed(1)}%) — TRẦN của mọi ngưỡng`,
    );

    const { best, stable } = sweep(val);
    console.log(
      `best_raw    t=${best.t.toFixed(3)} m=${best.m.toFixed(4)} F1=${best.f1.toFixed(4)}`,
    );
    const sEval = danhGia(val, stable.t, stable.m);
    console.log(
      `best_stable t=${stable.t.toFixed(3)} m=${stable.m.toFixed(4)} F1=${sEval.f1.toFixed(4)}`,
    );

    const tEval = danhGia(test, stable.t, stable.m);
    console.log(
      `→ TEST tại best_stable: F1=${tEval.f1.toFixed(4)} P=${tEval.p.toFixed(4)} ` +
        `R=${tEval.r.toFixed(4)} acc=${tEval.acc.toFixed(4)}`,
    );

    console.log(`  F1 từng lớp (test):`);
    for (const [c, v] of Object.entries(tEval.per).sort(
      (a, b) => b[1].f1 - a[1].f1,
    )) {
      console.log(
        `    ${c.padEnd(20)} n=${String(v.n).padEnd(3)} P=${v.p.toFixed(3)} R=${v.r.toFixed(3)} F1=${v.f1.toFixed(3)}`,
      );
    }
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
