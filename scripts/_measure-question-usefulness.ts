import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI } from '@google/genai';

/**
 * Script ĐO (chỉ đọc DB): với mỗi chiều, hỏi chiều đó có THỰC SỰ gỡ được cặp bệnh
 * đang phân vân hay không.
 *
 * Vì sao cần: `rankDiscriminativeDims` hiện chọn chiều theo `spread` = khoảng cách
 * giữa hai CHUNK. Nhưng chunk mô tả cả quá trình diễn biến — Đạo ôn lá vừa "liên
 * kết thành mảng" (cấp tính) vừa "rải từng cái" (mãn tính), đúng thực tế sinh học
 * — nên chunk nằm "giữa đường", spread trông đẹp mà hỏi xong KHÔNG gỡ được gì:
 * người dùng bấm nút nào thì cả hai bệnh cũng ăn điểm gần bằng nhau.
 *
 * Cách đo ĐÚNG: giả lập người dùng bấm TỪNG nút của chiều đó, xem điểm hai bệnh
 * chênh nhau bao nhiêu. Chiều hữu ích = có ít nhất một nút tạo được chênh lệch lớn.
 *
 * ⚠️ THANG: cosine THÔ, cùng thang với dim-scoring.service.ts.
 */

const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;
const SLEEP_MS = 4500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Chieu = 'viTri' | 'hinhDang' | 'mauSac' | 'phanBo' | 'dienTien';

/** `value` của các nút, copy từ DIM_OPTIONS trong diagnosis-flow.ts. */
const NUT: Record<Chieu, { nhan: string; value: string }[]> = {
  viTri: [
    { nhan: 'Giữa phiến lá', value: 'giữa phiến lá, phần thịt lá, cách xa mép lá, trên lá non' },
    { nhan: 'Khắp bề mặt lá', value: 'khắp bề mặt lá, rải đều cả mặt trên và mặt dưới, trên lá già' },
    { nhan: 'Mép lá, chóp lá', value: 'mép lá và đỉnh lá, bắt đầu từ bìa lá gần chóp lá' },
    { nhan: 'Cổ bông', value: 'cổ bông, cổ gié, ngay chỗ bông nối vào thân' },
    { nhan: 'Vỏ hạt', value: 'vỏ hạt lúa, trên vỏ trấu và hạt gạo bên trong' },
  ],
  hinhDang: [
    { nhan: 'Hình thoi 2 đầu nhọn', value: 'hình thoi điển hình, hai đầu nhọn thuôn lại như con mắt' },
    { nhan: 'Tròn như hạt vừng', value: 'chấm tròn nhỏ, bầu dục giống hạt vừng, hai đầu tròn tù' },
    { nhan: 'Sọc dài giọt dầu', value: 'sọc dài chạy dọc như vết giọt dầu loang theo mép lá' },
    { nhan: 'Vành thắt cổ bông', value: 'vành thắt theo chu vi cổ bông' },
    { nhan: 'Mảng loang lổ', value: 'mảng loang lổ bao phủ, lấm tấm, không có hình dạng cố định' },
  ],
  mauSac: [
    { nhan: 'Xám tro, viền nâu', value: 'viền ngoài màu nâu và tâm giữa vết màu xám tro xám trắng' },
    { nhan: 'Nâu, quầng vàng', value: 'màu nâu nhạt, xung quanh mỗi vết có một quầng vàng bao quanh' },
    { nhan: 'Khô bạc trắng', value: 'vết cháy màu vàng xám nhạt rồi khô bạc trắng' },
    { nhan: 'Thâm đen', value: 'chấm màu xám đen thâm đen sạm' },
    { nhan: 'Nâu đen vỏ hạt', value: 'màu nâu thẫm hoặc mảng nâu đen trên vỏ hạt' },
  ],
  phanBo: [
    { nhan: 'Dính liền thành mảng', value: 'các vết liên kết dày đặc chập vào nhau thành mảng lớn' },
    { nhan: 'Rải rác riêng lẻ', value: 'rải rác riêng lẻ, mỗi vết tách rời độc lập, mật số rất nhiều' },
    { nhan: 'Vệt dài từ mép lá', value: 'liền thành một vệt dài liên tục từ mép lá ăn vào, không tách thành đốm rời' },
    { nhan: 'Khoanh vòng cổ bông', value: 'khoanh vòng quanh một điểm ở cổ bông, mỗi bông một vết thắt' },
  ],
  dienTien: [
    { nhan: 'Lan rất nhanh', value: 'vết cấp tính lan rất nhanh trong vài ngày rồi chững lại' },
    { nhan: 'Nặng dần từ từ', value: 'bệnh nặng dần làm cả lá vàng đi rồi khô' },
    { nhan: 'Lan sau mưa gió', value: 'lan mạnh theo ẩm độ và mưa gió' },
  ],
};

/** Cặp bệnh cần tách — cặp khó nhất, đúng ca người dùng gặp. */
const CAP: [string, string] = ['Đạo ôn lá', 'Đốm nâu'];

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function main() {
  const uri =
    process.env.MONGODB_URI ?? process.env.DATABASE_URL ?? process.env.MONGO_URI ?? '';
  const keys = [process.env.GEMINI_API_KEY, process.env['GEMINI_API_KEY-V1']].filter(
    Boolean,
  ) as string[];
  if (!uri || keys.length === 0) throw new Error('Thiếu MONGODB_URI / GEMINI_API_KEY');

  const client = new MongoClient(uri);
  await client.connect();
  const chunks = (await client
    .db()
    .collection('disease_dim_chunks')
    .find({ isActive: { $ne: false } })
    .toArray()) as any[];

  const byDisease = new Map<string, Map<Chieu, number[]>>();
  for (const c of chunks) {
    if (!Array.isArray(c.embedding) || c.embedding.length !== EMBEDDING_DIM) continue;
    if (!byDisease.has(c.diseaseName)) byDisease.set(c.diseaseName, new Map());
    byDisease.get(c.diseaseName)!.set(c.chieu as Chieu, c.embedding);
  }

  const clients = keys.map((k) => new GoogleGenAI({ apiKey: k }));
  let idx = 0;
  async function embed(text: string): Promise<number[]> {
    let res: any;
    for (let i = 0; i < clients.length; i++) {
      try {
        res = await clients[(idx + i) % clients.length].models.embedContent({
          model: EMBEDDING_MODEL,
          contents: text,
          config: { taskType: 'RETRIEVAL_QUERY', outputDimensionality: EMBEDDING_DIM },
        });
        idx = (idx + i) % clients.length;
        break;
      } catch (e) {
        if (i === clients.length - 1) throw e;
      }
    }
    const raw = res.embeddings?.[0]?.values ?? [];
    const n = Math.sqrt(raw.reduce((s: number, x: number) => s + x * x, 0));
    await sleep(SLEEP_MS);
    return n === 0 ? raw : raw.map((x: number) => x / n);
  }

  const [A, B] = CAP;
  const chunkA = byDisease.get(A)!;
  const chunkB = byDisease.get(B)!;

  console.log(`\n=== HỎI CHIỀU NÀO THÌ TÁCH ĐƯỢC "${A}" khỏi "${B}"? ===`);
  console.log('spread  = khoảng cách giữa 2 CHUNK (cách rankDiscriminativeDims đang dùng)');
  console.log('gỡ thật = chênh lệch điểm khi người dùng BẤM NÚT (cách đo đúng)\n');

  const ketQua: { chieu: Chieu; spread: number; goThat: number }[] = [];

  for (const chieu of Object.keys(NUT) as Chieu[]) {
    const cA = chunkA.get(chieu);
    const cB = chunkB.get(chieu);
    if (!cA || !cB) continue;

    const spread = 1 - dot(cA, cB);

    // Với mỗi nút: |điểm bệnh A − điểm bệnh B|. Lấy nút tách mạnh nhất.
    let goThat = 0;
    let nutTot = '';
    console.log(`── chiều ${chieu} (spread ${spread.toFixed(3)})`);
    for (const nut of NUT[chieu]) {
      const v = await embed(nut.value);
      const dA = dot(v, cA);
      const dB = dot(v, cB);
      const chenh = Math.abs(dA - dB);
      const ai = dA > dB ? A : B;
      console.log(
        `     ${nut.nhan.padEnd(24)} ${A}=${dA.toFixed(3)}  ${B}=${dB.toFixed(3)}` +
          `  → ${ai} +${chenh.toFixed(3)}`,
      );
      if (chenh > goThat) {
        goThat = chenh;
        nutTot = nut.nhan;
      }
    }
    console.log(`     ⇒ tách mạnh nhất: "${nutTot}" (+${goThat.toFixed(3)})\n`);
    ketQua.push({ chieu, spread, goThat });
  }

  console.log('\n=== XẾP HẠNG ===\n');
  console.log('  chiều       spread(đang dùng)   gỡ thật(đúng)');
  console.log('  ' + '─'.repeat(46));
  const theoSpread = [...ketQua].sort((a, b) => b.spread - a.spread);
  const theoGoThat = [...ketQua].sort((a, b) => b.goThat - a.goThat);

  for (const r of theoSpread) {
    const hangSpread = theoSpread.indexOf(r) + 1;
    const hangGo = theoGoThat.indexOf(r) + 1;
    const co = hangSpread !== hangGo ? `  ⚠ lệch hạng ${hangSpread}→${hangGo}` : '';
    console.log(
      `  ${r.chieu.padEnd(12)}${r.spread.toFixed(3)} (hạng ${hangSpread})` +
        `      ${r.goThat.toFixed(3)} (hạng ${hangGo})${co}`,
    );
  }

  console.log(
    `\n  Nên hỏi: ${theoGoThat[0].chieu} (gỡ +${theoGoThat[0].goThat.toFixed(3)})`,
  );
  console.log(
    `  Đang hỏi: ${theoSpread[0].chieu} (gỡ +${theoSpread[0].goThat.toFixed(3)})`,
  );

  await client.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
