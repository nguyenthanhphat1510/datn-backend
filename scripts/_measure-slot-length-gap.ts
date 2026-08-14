import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { GoogleGenAI, Type } from '@google/genai';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import {
  DimScoringService,
  SymptomSlots,
} from '../src/diseases/dim-scoring.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

/**
 * Script ĐO (không đụng DB, không sửa file dữ liệu): độ lệch giữa
 *
 *   (A) slot DÀI chép tay trong validation.csv / test.csv   ← thứ đang dùng để đo
 *   (B) slot NGẮN do LLM thật trích ra từ câu văn tự nhiên  ← thứ production nhận
 *
 * Vì sao cần: bảng số ngưỡng hiện tại chấm điểm trên (A). Nếu (A) và (B) lệch
 * nhau nhiều thì macro-F1 đang báo cáo là đo trên input mà hệ thống thật KHÔNG
 * BAO GIỜ nhận được → số đẹp hơn thực tế. Phải biết lệch bao nhiêu trước khi
 * quyết định có viết lại 128 dòng CSV hay không.
 *
 * Cách làm, mỗi dòng CSV:
 *   1. Ghép 4 ô slot thành một câu văn xuôi (giống cách nông dân gõ một lượt).
 *   2. Cho ĐÚNG prompt production (đọc thẳng từ chatbot.service.ts) trích lại slot.
 *   3. Chấm điểm CẢ HAI bộ slot bằng đúng scoreDiseases().
 *   4. So: top-1 có đổi bệnh không, điểm s1 và gap xê dịch bao nhiêu.
 *
 * Chạy:
 *   npx ts-node scripts/_measure-slot-length-gap.ts --split validation --n 25
 */

const MODEL = 'gemini-3.1-flash-lite';
const SLEEP_MS = 4500;
const DATA_DIR = path.join(__dirname, '..', 'data', 'threshold', 'benh');
const UNKNOWN = 'unknown';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DIMS = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'giaiDoan'] as const;
type Dim = (typeof DIMS)[number];

/** Lấy CLASSIFY_INSTRUCTION từ chính source — chép tay là số đo thành vô nghĩa. */
function docPrompt(): string {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'chatbot', 'chatbot.service.ts'),
    'utf8',
  );
  const moc = 'const CLASSIFY_INSTRUCTION = `';
  const dau = src.indexOf(moc);
  if (dau === -1) throw new Error('Không tìm thấy CLASSIFY_INSTRUCTION');
  const batDau = dau + moc.length;
  const cuoi = src.indexOf('`;', batDau);
  if (cuoi === -1) throw new Error('Không tìm thấy dấu đóng');
  return src.slice(batDau, cuoi);
}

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
 * Ghép 4 ô slot thành câu văn xuôi.
 *
 * KHÔNG gọi LLM để viết lại câu: làm vậy là thêm một khâu sinh chữ nữa vào giữa,
 * lệch đo được sẽ lẫn cả lỗi của khâu đó. Ghép cơ học bằng liên từ cố định thì
 * câu hơi thô nhưng giữ NGUYÊN VĂN mọi cụm mô tả của dòng CSV — đúng thứ cần so.
 */
function dungCau(rec: Record<string, string>): string {
  const phan: string[] = [];
  const viTri = (rec.viTri ?? '').trim();
  const hinhDang = (rec.hinhDang ?? '').trim();
  const mauSac = (rec.mauSac ?? '').trim();
  const phanBo = (rec.phanBo ?? '').trim();

  if (viTri) phan.push(`Lúa nhà tôi bị ở ${viTri.toLowerCase()}`);
  if (hinhDang) phan.push(`vết bệnh ${hinhDang}`);
  if (mauSac) phan.push(`màu thì ${mauSac}`);
  if (phanBo) phan.push(`${phanBo}`);
  return phan.join(', ') + '.';
}

type KetQua = {
  label: string;
  cau: string;
  slotDai: SymptomSlots;
  slotNgan: SymptomSlots;
  soChieuDai: number;
  soChieuNgan: number;
  kyTuDai: number;
  kyTuNgan: number;
  daiTop1: string;
  daiS1: number;
  daiGap: number;
  nganTop1: string;
  nganS1: number;
  nganGap: number;
  intent?: string;
};

async function main() {
  const argv = process.argv.slice(2);
  const split = argv.includes('--split')
    ? argv[argv.indexOf('--split') + 1]
    : 'validation';
  const n = argv.includes('--n') ? Number(argv[argv.indexOf('--n') + 1]) : 25;

  const recs = parseCsv(
    fs.readFileSync(path.join(DATA_DIR, `${split}.csv`), 'utf-8'),
  );

  /** Lấy mẫu TRẢI ĐỀU các lớp, không lấy n dòng đầu (CSV xếp theo lớp). */
  const theoLop = new Map<string, Record<string, string>[]>();
  for (const r of recs) {
    const l = (r.label ?? '').trim();
    if (!theoLop.has(l)) theoLop.set(l, []);
    theoLop.get(l)!.push(r);
  }
  const mau: Record<string, string>[] = [];
  let vong = 0;
  while (mau.length < Math.min(n, recs.length)) {
    let them = false;
    for (const ds of theoLop.values()) {
      if (vong < ds.length && mau.length < n) {
        mau.push(ds[vong]);
        them = true;
      }
    }
    if (!them) break;
    vong++;
  }

  const tenBien = [
    'GEMINI_API_KEY',
    ...Array.from({ length: 5 }, (_, i) => `GEMINI_API_KEY-V${i + 1}`),
  ];
  const keys = tenBien
    .map((ten) => ({ ten, key: process.env[ten]?.trim() }))
    .filter((k): k is { ten: string; key: string } => !!k.key);
  if (keys.length === 0) throw new Error('Thiếu GEMINI_API_KEY trong .env');
  let idx = 0;
  const run = async (fn: (ai: GoogleGenAI) => Promise<any>) => {
    for (let thu = 0; thu < keys.length; thu++) {
      try {
        return await fn(new GoogleGenAI({ apiKey: keys[idx].key }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const st = (err as { status?: number })?.status;
        if (st !== 429 && st !== 503 && !msg.includes('429')) throw err;
        console.log(`   (${keys[idx].ten} hết quota → đổi key)`);
        idx = (idx + 1) % keys.length;
      }
    }
    throw new Error('Mọi key đều hết quota');
  };

  const instruction = docPrompt();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const svc = app.get(DimScoringService);

  console.log(
    `\n=== ĐO ĐỘ LỆCH SLOT DÀI (CSV) vs SLOT NGẮN (LLM thật) ===\n` +
      `Tập ${split}, lấy ${mau.length}/${recs.length} dòng trải đều các lớp\n`,
  );

  const kq: KetQua[] = [];

  for (let i = 0; i < mau.length; i++) {
    const rec = mau[i];
    const label = (rec.label ?? '').trim();
    const cau = dungCau(rec);

    const slotDai: SymptomSlots = {};
    for (const dim of DISEASE_DIMS) {
      const v = (rec[dim] ?? '').trim();
      if (v) slotDai[dim] = [v];
    }

    const res = await run((ai) =>
      ai.models.generateContent({
        model: MODEL,
        contents: [{ role: 'user', parts: [{ text: cau }] }],
        config: {
          systemInstruction: instruction,
          thinkingConfig: { thinkingBudget: 0 },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              intent: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              reason: { type: Type.STRING },
              mentionedDisease: { type: Type.STRING },
              ...Object.fromEntries(
                DIMS.map((d) => [
                  d,
                  { type: Type.ARRAY, items: { type: Type.STRING } },
                ]),
              ),
              mauThuanChieu: { type: Type.STRING },
              mauThuanCumCu: { type: Type.STRING },
              mauThuanCumMoi: { type: Type.STRING },
            },
            required: [
              'intent',
              'confidence',
              'reason',
              'mentionedDisease',
              ...DIMS,
              'mauThuanChieu',
              'mauThuanCumCu',
              'mauThuanCumMoi',
            ],
          },
        },
      }),
    );

    const p = JSON.parse((res.text ?? '{}').trim()) as {
      intent?: string;
    } & Partial<Record<Dim, string[]>>;

    const slotNgan: SymptomSlots = {};
    for (const dim of DISEASE_DIMS) {
      const vals = (p[dim as Dim] ?? []).filter((v) => v?.trim());
      if (vals.length) slotNgan[dim] = vals;
    }

    const sDai = await svc.scoreDiseases(slotDai);
    const sNgan = Object.keys(slotNgan).length
      ? await svc.scoreDiseases(slotNgan)
      : [];

    const kyTu = (s: SymptomSlots) =>
      Object.values(s).reduce(
        (a, v) => a + (v ?? []).join(' ').length,
        0,
      );

    kq.push({
      label,
      cau,
      slotDai,
      slotNgan,
      soChieuDai: Object.keys(slotDai).length,
      soChieuNgan: Object.keys(slotNgan).length,
      kyTuDai: kyTu(slotDai),
      kyTuNgan: kyTu(slotNgan),
      daiTop1: sDai[0]?.slug ?? UNKNOWN,
      daiS1: sDai[0]?.score ?? 0,
      daiGap: sDai[0] && sDai[1] ? sDai[0].score - sDai[1].score : 0,
      nganTop1: sNgan[0]?.slug ?? UNKNOWN,
      nganS1: sNgan[0]?.score ?? 0,
      nganGap: sNgan[0] && sNgan[1] ? sNgan[0].score - sNgan[1].score : 0,
      intent: p.intent,
    });

    console.log(`  đã đo ${i + 1}/${mau.length}`);
    await sleep(SLEEP_MS);
  }

  await app.close();

  const out = path.join(DATA_DIR, `slot_length_gap_${split}.json`);
  fs.writeFileSync(out, JSON.stringify(kq, null, 2), 'utf-8');

  // ---- Tổng hợp ----
  const tb = (xs: number[]) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

  console.log(`\n=== ĐỘ DÀI SLOT ===`);
  console.log(`  CSV (dài)      : ${tb(kq.map((k) => k.kyTuDai)).toFixed(0)} ký tự / dòng, ${tb(kq.map((k) => k.soChieuDai)).toFixed(2)} chiều`);
  console.log(`  LLM thật (ngắn): ${tb(kq.map((k) => k.kyTuNgan)).toFixed(0)} ký tự / dòng, ${tb(kq.map((k) => k.soChieuNgan)).toFixed(2)} chiều`);

  const benh = kq.filter((k) => k.label !== UNKNOWN);
  const dungDai = benh.filter((k) => k.daiTop1 === k.label).length;
  const dungNgan = benh.filter((k) => k.nganTop1 === k.label).length;

  console.log(`\n=== TOP-1 ĐÚNG BỆNH (trần của mọi ngưỡng) ===`);
  console.log(`  dùng slot CSV dài : ${dungDai}/${benh.length} (${((100 * dungDai) / benh.length).toFixed(1)}%)`);
  console.log(`  dùng slot LLM thật: ${dungNgan}/${benh.length} (${((100 * dungNgan) / benh.length).toFixed(1)}%)`);

  const doiTop1 = kq.filter((k) => k.daiTop1 !== k.nganTop1).length;
  console.log(`\n=== XÊ DỊCH ===`);
  console.log(`  Số ca top-1 ĐỔI bệnh khi dùng slot thật: ${doiTop1}/${kq.length}`);
  console.log(`  s1  trung bình: dài ${tb(kq.map((k) => k.daiS1)).toFixed(4)} → ngắn ${tb(kq.map((k) => k.nganS1)).toFixed(4)} (Δ ${(tb(kq.map((k) => k.nganS1)) - tb(kq.map((k) => k.daiS1))).toFixed(4)})`);
  console.log(`  gap trung bình: dài ${tb(kq.map((k) => k.daiGap)).toFixed(4)} → ngắn ${tb(kq.map((k) => k.nganGap)).toFixed(4)} (Δ ${(tb(kq.map((k) => k.nganGap)) - tb(kq.map((k) => k.daiGap))).toFixed(4)})`);

  // Áp ngưỡng đang khóa để xem đổi kết luận thế nào
  const T = 0.85;
  const M = 0.0025;
  const duDoan = (s1: number, gap: number, top1: string) =>
    s1 >= T && gap >= M ? top1 : UNKNOWN;
  const dungCuoiDai = kq.filter(
    (k) => duDoan(k.daiS1, k.daiGap, k.daiTop1) === k.label,
  ).length;
  const dungCuoiNgan = kq.filter(
    (k) => duDoan(k.nganS1, k.nganGap, k.nganTop1) === k.label,
  ).length;
  console.log(`\n=== SAU NGƯỠNG t=${T} m=${M} (accuracy trên mẫu này) ===`);
  console.log(`  slot CSV dài : ${dungCuoiDai}/${kq.length} (${((100 * dungCuoiDai) / kq.length).toFixed(1)}%)`);
  console.log(`  slot LLM thật: ${dungCuoiNgan}/${kq.length} (${((100 * dungCuoiNgan) / kq.length).toFixed(1)}%)`);

  console.log(`\n=== CA TOP-1 ĐỔI BỆNH ===`);
  for (const k of kq.filter((x) => x.daiTop1 !== x.nganTop1)) {
    console.log(`  thật=${k.label}`);
    console.log(`    dài  → ${k.daiTop1} (s1=${k.daiS1.toFixed(3)})`);
    console.log(`    ngắn → ${k.nganTop1} (s1=${k.nganS1.toFixed(3)})`);
    console.log(`    LLM trích: ${JSON.stringify(k.slotNgan)}`);
  }

  console.log(`\nChi tiết đã ghi: ${out}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
