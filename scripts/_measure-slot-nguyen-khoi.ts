import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): phương án "trích slot theo chiều nhưng GIỮ NGUYÊN KHỐI".
 *
 * Phân biệt với các phương án đã đo trước:
 *   A. MAX cụm rời   — trích theo chiều RỒI băm nhỏ, so từng mảnh (code hiện tại)
 *   C. Nguyên câu    — không trích, lấy cả câu gốc so với mọi chiều
 *   E. NGUYÊN KHỐI   — vẫn trích theo chiều, nhưng mỗi chiều là MỘT khối liền
 *
 * Vì sao E hợp lý hơn cả hai: trích chiều là cần (phải so đúng chiều với đúng
 * chunk), còn băm nhỏ TRONG một chiều là thừa — "màu vàng, xanh xám, khô trắng"
 * đã biết là mauSac rồi thì cứ so cả ý đó với chunk màu. Đây cũng là dạng dữ liệu
 * mà `value` của nút bấm vốn đã dùng (câu dài), nên gõ tay và bấm nút mới đồng bộ.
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

/**
 * Mỗi ca có 2 dạng slot của CÙNG một mô tả:
 *  - `bam`:   dạng băm nhỏ (đúng những gì Gemini đang trích ra hiện nay)
 *  - `khoi`:  dạng nguyên khối (mỗi chiều một câu liền, giữ trật tự + chữ nối)
 */
const CASES: {
  ten: string;
  bam: Partial<Record<Dim, string[]>>;
  khoi: Partial<Record<Dim, string>>;
  expect: string | null;
}[] = [
  {
    ten: 'Bạc lá — mô tả DÀI trong tài liệu',
    bam: {
      viTri: ['mép lá', 'đỉnh lá', 'phiến lá'],
      hinhDang: ['sọc', 'giọt dầu', 'vết cháy'],
      mauSac: ['vàng xám nhạt', 'nâu sẫm', 'bạc trắng', 'vàng'],
      phanBo: ['lan rộng'],
    },
    khoi: {
      viTri: 'từ mép lá gần đỉnh, lan ra cả phiến lá',
      hinhDang: 'các sọc như giọt dầu phát triển thành vết cháy',
      mauSac:
        'màu vàng xám nhạt, có ranh giới rõ bởi đường nâu sẫm, sau khô bạc trắng',
      phanBo: 'lan rộng dần theo cả chiều dài và chiều rộng lá',
    },
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    ten: 'Bạc lá — người dùng gõ tay (ca lỗi)',
    bam: {
      viTri: ['mép lá', 'chóp lá'],
      hinhDang: ['vết sọc'],
      mauSac: ['màu vàng', 'xanh xám', 'khô trắng'],
    },
    khoi: {
      viTri: 'bắt đầu từ mép lá hoặc chóp lá',
      hinhDang: 'vết sọc',
      mauSac: 'màu vàng hoặc xanh xám, sau đó khô trắng',
    },
    expect: 'Bạc lá (cháy bìa lá)',
  },
  {
    // Ca CHỐT ĐƯỢC ở phương án A nhưng HỎNG ở phương án C — phép thử quan trọng nhất.
    ten: 'Đạo ôn lá — tả gọn',
    bam: {
      viTri: ['giữa phiến lá'],
      hinhDang: ['hình thoi hai đầu nhọn'],
      mauSac: ['tâm xám tro viền nâu'],
    },
    khoi: {
      viTri: 'giữa phiến lá',
      hinhDang: 'vết hình thoi hai đầu nhọn',
      mauSac: 'tâm xám tro, viền nâu',
    },
    expect: 'Đạo ôn lá',
  },
  {
    ten: 'Đốm nâu — tả đủ',
    bam: {
      viTri: ['lá già', 'khắp mặt lá'],
      hinhDang: ['đốm tròn nhỏ', 'như hạt vừng'],
      mauSac: ['nâu', 'quầng vàng bao quanh'],
    },
    khoi: {
      viTri: 'trên lá già, rải khắp mặt lá',
      hinhDang: 'đốm tròn nhỏ như hạt vừng',
      mauSac: 'màu nâu, có quầng vàng bao quanh',
    },
    expect: 'Đốm nâu',
  },
  {
    ten: 'Đạo ôn cổ bông — tả đủ',
    bam: {
      viTri: ['cổ bông'],
      hinhDang: ['vết thắt khoanh quanh'],
      mauSac: ['thâm đen', 'bạc trắng'],
    },
    khoi: {
      viTri: 'cổ bông',
      hinhDang: 'vết thắt khoanh quanh cổ bông',
      mauSac: 'thâm đen, làm bông lúa bạc trắng',
    },
    expect: 'Đạo ôn cổ bông',
  },
  {
    ten: 'Lem lép hạt — tả đủ',
    bam: {
      viTri: ['vỏ hạt lúa'],
      hinhDang: ['đốm nhỏ', 'lấm tấm'],
      mauSac: ['nâu thẫm', 'nâu đen'],
    },
    khoi: {
      viTri: 'trên vỏ hạt lúa',
      hinhDang: 'các đốm nhỏ lấm tấm rồi loang dần phủ kín hạt',
      mauSac: 'màu nâu thẫm, nâu đen',
    },
    expect: 'Lem lép hạt',
  },
  {
    ten: 'NGOÀI DB — vàng lùn',
    bam: {
      viTri: ['toàn cây', 'lá'],
      hinhDang: ['cây lùn thấp', 'lá xoăn'],
      mauSac: ['vàng cam', 'vàng nhạt'],
    },
    khoi: {
      viTri: 'toàn cây, cả lá',
      hinhDang: 'cây lùn thấp hẳn, lá xoăn lại',
      mauSac: 'ngả màu vàng cam, vàng nhạt',
    },
    expect: null,
  },
  {
    ten: 'NGOÀI DB — ốc bươu vàng cắn',
    bam: {
      viTri: ['gốc lúa'],
      hinhDang: ['cắn đứt ngang'],
      mauSac: ['trứng hồng'],
    },
    khoi: {
      viTri: 'ngang gốc lúa mới cấy',
      hinhDang: 'bị cắn đứt ngang, mất cây',
      mauSac: 'có trứng màu hồng trên bờ',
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

  const tb = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const thongKe = { A: 0, E: 0, F: 0 };

  for (const c of CASES) {
    console.log('='.repeat(78));
    console.log(`CA: ${c.ten}`);
    console.log(`kỳ vọng: ${c.expect ?? '(không được chốt)'}`);

    const dims = (Object.keys(c.khoi) as Dim[]).filter((d) => c.khoi[d]);

    const vBam = new Map<string, number[]>();
    for (const d of dims) {
      for (const v of c.bam[d] ?? []) vBam.set(`${d}::${v}`, await embed(v));
    }
    const vKhoi = new Map<Dim, number[]>();
    for (const d of dims) vKhoi.set(d, await embed(c.khoi[d]!));

    const rows: Record<string, { name: string; score: number }[]> = { A: [], E: [], F: [] };

    for (const [name, dchunks] of byDisease) {
      const pA: number[] = [];
      const pE: number[] = [];
      const pF: number[] = [];

      for (const d of dims) {
        const cv = dchunks.get(d);
        if (!cv) continue;

        let best = -1;
        for (const v of c.bam[d] ?? []) {
          const qv = vBam.get(`${d}::${v}`);
          if (qv) best = Math.max(best, dot(qv, cv));
        }
        const khoi = dot(vKhoi.get(d)!, cv);

        if (best > -1) pA.push(best);
        pE.push(khoi);
        pF.push(best > -1 ? Math.max(best, khoi) : khoi);
      }

      if (pA.length) rows.A.push({ name, score: tb(pA) });
      if (pE.length) {
        rows.E.push({ name, score: tb(pE) });
        rows.F.push({ name, score: tb(pF) });
      }
    }

    const ten: Record<string, string> = {
      A: 'A. MAX cụm rời (hiện tại)',
      E: 'E. Slot NGUYÊN KHỐI     ',
      F: 'F. MAX(rời, khối)       ',
    };

    for (const k of ['A', 'E', 'F']) {
      const r = rows[k].sort((a, b) => b.score - a.score);
      const top = r[0];
      const gap = top.score - r[1].score;
      const duocChot = top.score >= MIN_SCORE && gap >= MIN_GAP;

      let dg: string;
      if (c.expect === null) {
        dg = duocChot ? '❌ CHỐT BỪA' : '✅ không chốt (đúng)';
        if (!duocChot) thongKe[k as 'A']++;
      } else if (!duocChot) {
        dg = `❌ không chốt được (top đúng? ${top.name === c.expect ? 'có' : 'KHÔNG'})`;
      } else if (top.name === c.expect) {
        dg = '✅ chốt ĐÚNG';
        thongKe[k as 'A']++;
      } else {
        dg = `❌ chốt SAI (${top.name})`;
      }

      console.log(
        `  ${ten[k]}  top=${top.name.padEnd(22)} score=${top.score.toFixed(4)} gap=${gap.toFixed(4)}  ${dg}`,
      );
    }
    console.log();
  }

  console.log('='.repeat(78));
  console.log('TỔNG KẾT');
  for (const k of ['A', 'E', 'F'] as const) {
    console.log(`  ${k}: ${thongKe[k]}/${CASES.length} đúng`);
  }

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
