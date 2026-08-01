import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): so 3 cách chấm điểm một chiều khi slot có NHIỀU CỤM.
 *
 *   A. MAX cụm rời           — cách code đang chạy
 *   B. Nối chuỗi             — gộp các cụm cùng chiều thành một câu rồi so
 *   C. MAX(A, B)             — phương án đề xuất, lấy cái nào cao hơn
 *
 * Đo trên nhiều nhóm ca để biết nối chuỗi CỨU được ca nào và có LÀM HỎNG ca nào
 * đang chạy tốt không — nhất là nhóm slot mâu thuẫn (nối lại thành câu vô nghĩa).
 *
 * ⚠️ Cosine THÔ (-1..1), không phải thang $vectorSearch của Atlas.
 */
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MIN_SCORE = 0.72;
const MIN_GAP = 0.05;

type Dim = 'viTri' | 'hinhDang' | 'mauSac' | 'phanBo' | 'giaiDoan';
type Slots = Partial<Record<Dim, string[]>>;

const CASES: { ten: string; slots: Slots; expect: string | null }[] = [
  {
    // Slot THẬT Gemini trích từ mô tả bạc lá dài trong tài liệu.
    ten: 'Bạc lá — mô tả DÀI trong tài liệu',
    slots: {
      viTri: ['mép lá', 'đỉnh lá', 'phiến lá'],
      hinhDang: ['sọc', 'giọt dầu', 'vết cháy'],
      mauSac: ['vàng xám nhạt', 'nâu sẫm', 'bạc trắng', 'vàng'],
      phanBo: ['lan rộng'],
      giaiDoan: ['sáng sớm còn sương', 'ngày mưa dầm ẩm ướt'],
    },
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    // Slot THẬT của ca người dùng gõ tay trong hội thoại bị insufficient.
    ten: 'Bạc lá — người dùng gõ tay (ca lỗi)',
    slots: {
      viTri: ['mép lá', 'chóp lá'],
      hinhDang: ['vết sọc'],
      mauSac: ['màu vàng', 'xanh xám', 'khô trắng'],
    },
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    // Ca một cụm mỗi chiều — nối chuỗi PHẢI không đổi gì.
    ten: 'Đạo ôn lá — mỗi chiều một cụm',
    slots: {
      viTri: ['giữa phiến lá'],
      hinhDang: ['hình thoi hai đầu nhọn'],
      mauSac: ['tâm xám tro viền nâu'],
    },
    expect: 'Đạo ôn lá',
  },
  {
    // Ca kể thêm chi tiết — lý do ban đầu chọn MAX (comment dòng 139).
    ten: 'Đốm nâu — kể thêm chi tiết cùng chiều',
    slots: {
      viTri: ['trên lá', 'khắp mặt lá', 'lá già'],
      hinhDang: ['đốm', 'tròn nhỏ', 'như hạt vừng'],
      mauSac: ['nâu', 'quầng vàng bao quanh'],
    },
    expect: 'Đốm nâu',
  },
  {
    // NHÓM RỦI RO: slot mâu thuẫn (người dùng sửa lời). Nối lại thành câu vô
    // nghĩa "hình thoi, tròn như hạt vừng" — xem có tạo điểm cao giả không.
    ten: 'MÂU THUẪN — hình thoi vs tròn hạt vừng',
    slots: {
      viTri: ['trên lá'],
      hinhDang: ['hình thoi hai đầu nhọn', 'tròn nhỏ như hạt vừng'],
      mauSac: ['nâu'],
    },
    expect: null, // không kỳ vọng bệnh nào — chỉ xem điểm có vọt lên bất thường
  },
  {
    // NHÓM RỦI RO: bệnh NGOÀI DB, tả nhiều cụm. Nối chuỗi không được kéo nó qua ngưỡng.
    ten: 'NGOÀI DB — vàng lùn',
    slots: {
      viTri: ['toàn cây', 'lá'],
      hinhDang: ['cây lùn thấp', 'lá xoăn'],
      mauSac: ['vàng cam', 'vàng nhạt'],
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
    .find({}, { projection: { diseaseName: 1, chieu: 1, embedding: 1 } })
    .toArray()) as any[];

  const byDisease = new Map<string, Map<string, number[]>>();
  for (const c of chunks) {
    if (!byDisease.has(c.diseaseName)) byDisease.set(c.diseaseName, new Map());
    byDisease.get(c.diseaseName)!.set(c.chieu, c.embedding);
  }

  const cache = new Map<string, number[]>();
  async function embed(text: string): Promise<number[]> {
    const key = text.trim();
    if (cache.has(key)) return cache.get(key)!;
    const res = await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: key,
      config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
    });
    const raw = res.embeddings?.[0]?.values ?? [];
    const n = Math.sqrt(raw.reduce((s, x) => s + x * x, 0));
    const v = raw.map((x) => x / n);
    cache.set(key, v);
    await sleep(SLEEP_MS);
    return v;
  }

  type Kq = { name: string; score: number };
  function xep(rows: Kq[]): { top: Kq; gap: number } {
    rows.sort((a, b) => b.score - a.score);
    return { top: rows[0], gap: rows[0].score - rows[1].score };
  }

  for (const c of CASES) {
    console.log('='.repeat(78));
    console.log(`CA: ${c.ten}`);
    console.log(`kỳ vọng: ${c.expect ?? '(không bệnh nào / không được chốt)'}`);

    const dimsSaid = (Object.keys(c.slots) as Dim[]).filter((d) => c.slots[d]?.length);

    // Chuẩn bị vector cho từng cụm rời + cụm gộp của mỗi chiều.
    const vRoi = new Map<string, number[]>();
    const vGop = new Map<Dim, number[]>();
    for (const dim of dimsSaid) {
      const vals = c.slots[dim]!;
      for (const v of vals) vRoi.set(`${dim}::${v}`, await embed(v));
      if (vals.length > 1) vGop.set(dim, await embed(vals.join(', ')));
    }

    const rowsA: Kq[] = [];
    const rowsB: Kq[] = [];
    const rowsC: Kq[] = [];

    for (const [name, dims] of byDisease) {
      const pA: number[] = [];
      const pB: number[] = [];
      const pC: number[] = [];

      for (const dim of dimsSaid) {
        const chunkVec = dims.get(dim);
        if (!chunkVec) continue;

        let best = -1;
        for (const v of c.slots[dim]!) {
          const qv = vRoi.get(`${dim}::${v}`);
          if (qv) best = Math.max(best, dot(qv, chunkVec));
        }
        const gopVec = vGop.get(dim);
        const gop = gopVec ? dot(gopVec, chunkVec) : best;

        if (best > -1) {
          pA.push(best);
          pB.push(gop);
          pC.push(Math.max(best, gop));
        }
      }

      if (!pA.length) continue;
      const tb = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
      rowsA.push({ name, score: tb(pA) });
      rowsB.push({ name, score: tb(pB) });
      rowsC.push({ name, score: tb(pC) });
    }

    const A = xep(rowsA);
    const B = xep(rowsB);
    const C = xep(rowsC);

    const chot = (r: { top: Kq; gap: number }) =>
      r.top.score >= MIN_SCORE && r.gap >= MIN_GAP;

    const danhGia = (r: { top: Kq; gap: number }) => {
      const duocChot = chot(r);
      if (c.expect === null) return duocChot ? '❌ CHỐT BỪA' : '✅ không chốt (đúng)';
      if (!duocChot) return '❌ không chốt được';
      return r.top.name === c.expect ? '✅ chốt ĐÚNG' : `❌ chốt SAI (${r.top.name})`;
    };

    for (const [ten, r] of [
      ['A. MAX cụm rời (hiện tại)', A],
      ['B. Nối chuỗi          ', B],
      ['C. MAX(rời, nối)      ', C],
    ] as const) {
      console.log(
        `  ${ten}  top=${r.top.name.padEnd(22)} score=${r.top.score.toFixed(4)} gap=${r.gap.toFixed(4)}  ${danhGia(r)}`,
      );
    }
    console.log();
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
