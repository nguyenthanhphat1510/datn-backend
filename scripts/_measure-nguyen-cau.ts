import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): so cách chấm điểm GIỮ NGUYÊN CÂU với cách xé cụm.
 *
 * Ý tưởng đo (đề xuất của người dùng): thay vì trích slot rồi so từng cụm rời,
 * lấy nguyên đoạn mô tả của người dùng so thẳng với nguyên chunk. Lý do: nhiều
 * đặc điểm bệnh chỉ có nghĩa khi đọc liền mạch — "ban đầu vàng xám, SAU ĐÓ khô
 * bạc trắng" là diễn tiến; xé thành ["vàng xám", "khô trắng"] thì mất chữ "sau
 * đó", mất trật tự, và mỗi mảnh 2 chữ không còn đặc hiệu cho bệnh nào.
 *
 * 4 cách chấm:
 *   A. MAX cụm rời      — code hiện tại (trích slot, so từng cụm)
 *   B. Nối chuỗi        — ghép lại các cụm ĐÃ xé, theo chiều
 *   C. Nguyên câu × chiều — câu gốc người dùng so với chunk TỪNG CHIỀU, lấy TB
 *   D. Nguyên câu × cả bệnh — câu gốc so với TẤT CẢ chunk của bệnh, lấy MAX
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

/** Mỗi ca có CẢ câu gốc lẫn slot đã trích, để so 4 cách trên cùng dữ liệu. */
const CASES: {
  ten: string;
  cauGoc: string;
  slots: Slots;
  expect: string | null;
}[] = [
  {
    ten: 'Bạc lá — mô tả DÀI trong tài liệu',
    cauGoc:
      'Vết bệnh tạo thành các sọc như giọt dầu từ mép lá gần đỉnh, vết bệnh phát triển dần theo cả chiều dài và chiều rộng tạo thành một vết cháy ở mép và đỉnh lá, màu vàng xám nhạt, giữa vết cháy và phần xanh còn lại của lá có ranh giới rõ ràng bởi một đường nâu sẫm. Vết bệnh có thể lan rộng làm cả phiến lá khô bạc trắng.',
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
    ten: 'Bạc lá — người dùng gõ tay (ca lỗi)',
    cauGoc:
      'bắt đầu từ mép hoặc chóp lá tạo thành vết sọc màu vàng hoặc xanh xám, sau đó khô trắng',
    slots: {
      viTri: ['mép lá', 'chóp lá'],
      hinhDang: ['vết sọc'],
      mauSac: ['màu vàng', 'xanh xám', 'khô trắng'],
    },
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    ten: 'Đạo ôn lá — tả gọn',
    cauGoc: 'giữa phiến lá có vết hình thoi hai đầu nhọn, tâm xám tro viền nâu',
    slots: {
      viTri: ['giữa phiến lá'],
      hinhDang: ['hình thoi hai đầu nhọn'],
      mauSac: ['tâm xám tro viền nâu'],
    },
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'Đốm nâu — tả đủ',
    cauGoc:
      'lá già có nhiều đốm tròn nhỏ như hạt vừng rải rác khắp mặt lá, màu nâu có quầng vàng bao quanh',
    slots: {
      viTri: ['lá già', 'khắp mặt lá'],
      hinhDang: ['đốm tròn nhỏ', 'như hạt vừng'],
      mauSac: ['nâu', 'quầng vàng bao quanh'],
    },
    expect: 'Đốm nâu',
  },
  {
    ten: 'Đạo ôn cổ bông — tả đủ',
    cauGoc:
      'cổ bông bị thâm đen, có vết thắt khoanh quanh cổ bông làm bông lúa bạc trắng lép',
    slots: {
      viTri: ['cổ bông'],
      hinhDang: ['vết thắt khoanh quanh'],
      mauSac: ['thâm đen', 'bạc trắng'],
    },
    expect: 'Đạo ôn cổ bông',
  },
  {
    ten: 'Lem lép hạt — tả đủ',
    cauGoc:
      'trên vỏ hạt lúa có các đốm nhỏ màu nâu thẫm nâu đen, lấm tấm rồi loang dần phủ kín hạt',
    slots: {
      viTri: ['vỏ hạt lúa'],
      hinhDang: ['đốm nhỏ', 'lấm tấm'],
      mauSac: ['nâu thẫm', 'nâu đen'],
    },
    expect: 'Lem lép hạt',
  },
  {
    ten: 'NGOÀI DB — vàng lùn',
    cauGoc: 'cây lúa lùn thấp hẳn, lá xoăn lại và ngả màu vàng cam, cả ruộng bị',
    slots: {
      viTri: ['toàn cây', 'lá'],
      hinhDang: ['cây lùn thấp', 'lá xoăn'],
      mauSac: ['vàng cam', 'vàng nhạt'],
    },
    expect: null,
  },
  {
    ten: 'NGOÀI DB — ốc bươu vàng cắn',
    cauGoc: 'lúa mới cấy bị cắn đứt ngang gốc, mất cây, có trứng hồng trên bờ',
    slots: {
      viTri: ['gốc lúa'],
      hinhDang: ['cắn đứt ngang'],
      mauSac: ['trứng hồng'],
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
  const tb = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;

  let thongKe: Record<string, { dung: number; sai: number }> = {
    A: { dung: 0, sai: 0 },
    B: { dung: 0, sai: 0 },
    C: { dung: 0, sai: 0 },
    D: { dung: 0, sai: 0 },
  };

  for (const c of CASES) {
    console.log('='.repeat(78));
    console.log(`CA: ${c.ten}`);
    console.log(`kỳ vọng: ${c.expect ?? '(không được chốt)'}`);

    const dimsSaid = (Object.keys(c.slots) as Dim[]).filter((d) => c.slots[d]?.length);

    const vRoi = new Map<string, number[]>();
    const vGop = new Map<Dim, number[]>();
    for (const dim of dimsSaid) {
      const vals = c.slots[dim]!;
      for (const v of vals) vRoi.set(`${dim}::${v}`, await embed(v));
      if (vals.length > 1) vGop.set(dim, await embed(vals.join(', ')));
    }
    const vCau = await embed(c.cauGoc);

    const rows: Record<string, Kq[]> = { A: [], B: [], C: [], D: [] };

    for (const [name, dims] of byDisease) {
      const pA: number[] = [];
      const pB: number[] = [];
      const pC: number[] = [];
      const pD: number[] = [];

      for (const dim of dimsSaid) {
        const chunkVec = dims.get(dim);
        if (!chunkVec) continue;

        let best = -1;
        for (const v of c.slots[dim]!) {
          const qv = vRoi.get(`${dim}::${v}`);
          if (qv) best = Math.max(best, dot(qv, chunkVec));
        }
        const gopVec = vGop.get(dim);
        if (best > -1) {
          pA.push(best);
          pB.push(gopVec ? dot(gopVec, chunkVec) : best);
          // C: nguyên câu so với chunk của CHÍNH chiều đó
          pC.push(dot(vCau, chunkVec));
        }
      }

      // D: nguyên câu so với MỌI chunk của bệnh (không giới hạn chiều đã nói)
      for (const [, cv] of dims) pD.push(dot(vCau, cv));

      if (pA.length) {
        rows.A.push({ name, score: tb(pA) });
        rows.B.push({ name, score: tb(pB) });
        rows.C.push({ name, score: tb(pC) });
      }
      if (pD.length) rows.D.push({ name, score: Math.max(...pD) });
    }

    for (const k of ['A', 'B', 'C', 'D']) {
      rows[k].sort((a, b) => b.score - a.score);
    }

    const ten: Record<string, string> = {
      A: 'A. MAX cụm rời (hiện tại)',
      B: 'B. Nối chuỗi theo chiều  ',
      C: 'C. Nguyên câu × chiều    ',
      D: 'D. Nguyên câu × cả bệnh  ',
    };

    for (const k of ['A', 'B', 'C', 'D']) {
      const r = rows[k];
      const top = r[0];
      const gap = top.score - r[1].score;
      const duocChot = top.score >= MIN_SCORE && gap >= MIN_GAP;

      let danhGia: string;
      if (c.expect === null) {
        danhGia = duocChot ? '❌ CHỐT BỪA' : '✅ không chốt (đúng)';
        if (duocChot) thongKe[k].sai++;
        else thongKe[k].dung++;
      } else if (!duocChot) {
        danhGia = `❌ không chốt được (top đúng? ${top.name === c.expect ? 'có' : 'KHÔNG'})`;
        thongKe[k].sai++;
      } else if (top.name === c.expect) {
        danhGia = '✅ chốt ĐÚNG';
        thongKe[k].dung++;
      } else {
        danhGia = `❌ chốt SAI (${top.name})`;
        thongKe[k].sai++;
      }

      console.log(
        `  ${ten[k]}  top=${top.name.padEnd(22)} score=${top.score.toFixed(4)} gap=${gap.toFixed(4)}  ${danhGia}`,
      );
    }
    console.log();
  }

  console.log('='.repeat(78));
  console.log('TỔNG KẾT');
  for (const k of ['A', 'B', 'C', 'D']) {
    console.log(`  ${k}: ${thongKe[k].dung}/${CASES.length} đúng`);
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
