import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): kiểm tra phương án "LLM trích slot theo chiều → so
 * embedding với chunk CÙNG CHIỀU của từng bệnh → cộng điểm" có tách được bệnh hay
 * không, TRƯỚC khi viết vào chatbot.service.
 *
 * Vì chưa có search index trên disease_dim_chunks, script tự tính cosine trong bộ
 * nhớ. Chunk trong DB được embed bằng RETRIEVAL_DOCUMENT + normalize, câu người
 * dùng dùng RETRIEVAL_QUERY + normalize → dot product = cosine.
 *
 * ⚠️ THANG ĐIỂM: đây là cosine THÔ (-1..1), KHÔNG phải điểm $vectorSearch của
 * Atlas (= (1+cosine)/2). Đừng so số ở đây với VECTOR_MIN_SCORE=0.82.
 */

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

// Gemini free tier: 15 generate/phút → chờ giữa các lần gọi để không bị 429.
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 5 chiều có trong disease_dim_chunks. */
type Chieu = 'viTri' | 'hinhDang' | 'mauSac' | 'phanBo' | 'dienTien';
const CHIEU_LIST: Chieu[] = ['viTri', 'hinhDang', 'mauSac', 'phanBo', 'dienTien'];

/** Slot người dùng: mỗi chiều là MẢNG (memory: chuỗi gộp bị trung bình hóa). */
type Slots = Partial<Record<Chieu, string[]>>;

/**
 * Ca đo: slot đã trích tay (để đo riêng khâu CHẤM ĐIỂM, không lẫn lỗi khâu LLM).
 * expect = bệnh đúng, hoặc null = không bệnh nào (ngoài DB) → phải hỏi lại.
 */
const CASES: { ten: string; slots: Slots; expect: string | null }[] = [
  // ── Đủ chiều, đặc trưng rõ → phải chốt đúng
  {
    ten: 'Đạo ôn lá đầy đủ',
    slots: {
      viTri: ['giữa phiến lá'],
      hinhDang: ['hình thoi hai đầu nhọn'],
      mauSac: ['tâm xám tro viền nâu'],
    },
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'Đốm nâu đầy đủ',
    slots: {
      viTri: ['khắp mặt lá'],
      hinhDang: ['đốm tròn nhỏ như hạt vừng'],
      mauSac: ['nâu có quầng vàng'],
    },
    expect: 'Đốm nâu',
  },
  {
    ten: 'Bạc lá đầy đủ',
    slots: {
      viTri: ['mép lá từ chóp lá'],
      hinhDang: ['vệt cháy dài'],
      mauSac: ['khô bạc trắng'],
    },
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    ten: 'Đạo ôn cổ bông đầy đủ',
    slots: {
      viTri: ['cổ bông'],
      hinhDang: ['vành thắt quanh cổ bông'],
      mauSac: ['thâm đen'],
    },
    expect: 'Đạo ôn cổ bông',
  },
  {
    ten: 'Lem lép hạt đầy đủ',
    slots: {
      viTri: ['vỏ hạt lúa'],
      hinhDang: ['mảng loang lổ'],
      mauSac: ['nâu đen'],
    },
    expect: 'Lem lép hạt',
  },

  // ── Cặp KHÓ: chỉ khác nhau ở 1 chiều (memory: cặp Đạo ôn lá / Đốm nâu)
  {
    ten: 'CẶP KHÓ chỉ hinhDang (thoi)',
    slots: { hinhDang: ['hình thoi'] },
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'CẶP KHÓ chỉ hinhDang (tròn)',
    slots: { hinhDang: ['đốm tròn nhỏ'] },
    expect: 'Đốm nâu',
  },
  {
    ten: 'CẶP KHÓ chỉ phanBo (liên kết)',
    slots: { phanBo: ['các vết liên kết thành mảng lớn'] },
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'CẶP KHÓ chỉ phanBo (rải rác)',
    slots: { phanBo: ['rải rác riêng lẻ rất nhiều vết'] },
    expect: 'Đốm nâu',
  },
  {
    ten: 'CẶP KHÓ chỉ mauSac (quầng vàng)',
    slots: { mauSac: ['nâu có quầng vàng xung quanh'] },
    expect: 'Đốm nâu',
  },

  // ── NGHÈO: 1 chiều mơ hồ → mong đợi gap NHỎ để buộc hỏi thêm
  { ten: 'NGHÈO lá vàng', slots: { mauSac: ['vàng'] }, expect: null },
  { ten: 'NGHÈO có đốm', slots: { hinhDang: ['có đốm'] }, expect: null },
  { ten: 'NGHÈO trên lá', slots: { viTri: ['trên lá'] }, expect: null },

  // ── NGOÀI DB: bệnh thật nhưng không có trong 5 bệnh → phải hỏi lại
  {
    ten: 'NGOÀI DB vàng lùn',
    slots: {
      viTri: ['cả bụi lúa'],
      hinhDang: ['cây thấp lùn lá xòe ngang'],
      mauSac: ['lá vàng cam'],
    },
    expect: null,
  },
  {
    ten: 'NGOÀI DB rầy nâu',
    slots: {
      viTri: ['gốc thân lúa'],
      hinhDang: ['cháy khô cả đám'],
      mauSac: ['khô vàng'],
    },
    expect: null,
  },
];

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function main() {
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();

  const chunks = (await client
    .db()
    .collection('disease_dim_chunks')
    .find({ isActive: { $ne: false } })
    .toArray()) as any[];

  // Gom chunk theo (bệnh, chiều)
  const byDiseaseDim = new Map<string, Map<Chieu, number[]>>();
  for (const c of chunks) {
    if (!Array.isArray(c.embedding) || c.embedding.length !== EMBEDDING_DIM) continue;
    if (!byDiseaseDim.has(c.diseaseName)) byDiseaseDim.set(c.diseaseName, new Map());
    byDiseaseDim.get(c.diseaseName)!.set(c.chieu as Chieu, c.embedding);
  }
  const diseaseNames = [...byDiseaseDim.keys()];

  // ── PHẦN 0: chunk có PHÂN BIỆT được bệnh không?
  // Với mỗi chiều, đo cosine giữa chunk của các cặp bệnh. Càng gần 1 = càng lẫn.
  console.log('=== PHẦN 0: độ LẪN giữa chunk cùng chiều (cosine, cao = khó tách) ===');
  for (const chieu of CHIEU_LIST) {
    const pairs: { pair: string; cos: number }[] = [];
    for (let i = 0; i < diseaseNames.length; i++) {
      for (let j = i + 1; j < diseaseNames.length; j++) {
        const a = byDiseaseDim.get(diseaseNames[i])!.get(chieu);
        const b = byDiseaseDim.get(diseaseNames[j])!.get(chieu);
        if (!a || !b) continue;
        pairs.push({
          pair: `${diseaseNames[i]} / ${diseaseNames[j]}`,
          cos: dot(a, b),
        });
      }
    }
    pairs.sort((x, y) => y.cos - x.cos);
    console.log(`\n  chiều ${chieu} — 3 cặp lẫn nhất:`);
    for (const p of pairs.slice(0, 3)) {
      const flag = p.cos >= 0.9 ? ' ⚠ LẪN' : '';
      console.log(`    ${p.cos.toFixed(3)}  ${p.pair}${flag}`);
    }
  }

  // ── PHẦN 1: chấm điểm từng ca
  console.log('\n\n=== PHẦN 1: chấm điểm theo chiều ===');
  console.log('Điểm bệnh = TRUNG BÌNH cosine các chiều user có nói (chiều không nói → bỏ qua)\n');

  // Cache embedding để không gọi API trùng (tiết kiệm quota)
  const cache = new Map<string, number[]>();
  async function embedQuery(text: string): Promise<number[]> {
    const hit = cache.get(text);
    if (hit) return hit;
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: text,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const raw = res.embeddings?.[0]?.values ?? [];
    const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    const vec = n === 0 ? raw : raw.map((x) => x / n);
    cache.set(text, vec);
    await sleep(SLEEP_MS);
    return vec;
  }

  let dung = 0;
  let tong = 0;
  const rows: string[] = [];

  for (const kase of CASES) {
    // Điểm mỗi bệnh: với từng chiều user CÓ nói, lấy max cosine giữa các giá trị
    // của chiều đó và chunk cùng chiều của bệnh; rồi trung bình qua các chiều.
    const perDisease = new Map<string, number>();

    for (const name of diseaseNames) {
      const dimMap = byDiseaseDim.get(name)!;
      const dimScores: number[] = [];

      for (const chieu of CHIEU_LIST) {
        const values = kase.slots[chieu];
        if (!values?.length) continue; // user không nói chiều này
        const chunkVec = dimMap.get(chieu);
        if (!chunkVec) continue; // bệnh này không có chunk chiều đó

        let best = -1;
        for (const v of values) {
          const qv = await embedQuery(v);
          best = Math.max(best, dot(qv, chunkVec));
        }
        if (best > -1) dimScores.push(best);
      }

      if (dimScores.length) {
        perDisease.set(name, dimScores.reduce((a, b) => a + b, 0) / dimScores.length);
      }
    }

    const ranked = [...perDisease.entries()].sort((a, b) => b[1] - a[1]);
    const [top1, top2] = ranked;
    const gap = top2 ? top1[1] - top2[1] : 1;

    const soChieu = CHIEU_LIST.filter((c) => kase.slots[c]?.length).length;
    const ok = kase.expect === null ? null : top1[0] === kase.expect;
    if (ok !== null) {
      tong++;
      if (ok) dung++;
    }

    const mark = ok === null ? '—' : ok ? '✓' : '✗';
    rows.push(
      `${mark} ${kase.ten.padEnd(30)} chiều=${soChieu}  top1=${top1[0].padEnd(22)}${top1[1].toFixed(3)}  ` +
        `top2=${(top2?.[0] ?? '-').padEnd(22)}${(top2?.[1] ?? 0).toFixed(3)}  gap=${gap.toFixed(3)}` +
        (kase.expect ? `  (đúng: ${kase.expect})` : '  (mong đợi: HỎI LẠI)'),
    );
  }

  for (const r of rows) console.log(r);
  console.log(`\nTop-1 đúng: ${dung}/${tong} (chỉ tính ca có bệnh đúng trong DB)`);
  console.log(
    '\nĐọc gap: ca NGHÈO/NGOÀI DB nên có gap NHỎ (→ hỏi thêm), ca đầy đủ nên gap LỚN (→ chốt).',
  );
  console.log('⚠️ Số trên là cosine THÔ. Quy sang thang Atlas: (1+cos)/2.');

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
