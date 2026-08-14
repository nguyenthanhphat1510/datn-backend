/**
 * Soi MỘT câu bất kỳ đi vào nhánh nào, mô phỏng đúng thứ tự 3 lớp định tuyến của
 * chatbot.service.ts: lớp 1 luật từ khóa → cổng hủy đường tắt san_pham → lớp 2 Gemini.
 *
 * Chạy: npx ts-node scripts/_probe-mot-cau.ts "câu cần soi"
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { GoogleGenAI, Type } from '@google/genai';
import { CLASSIFY_INSTRUCTION, INTENTS } from '../src/chatbot/chatbot.service';
import { DISEASE_DIMS } from '../src/diseases/entities/disease-dim-chunk.entity';

const MODEL = 'gemini-3.1-flash-lite';

// Chép từ chatbot.service.ts (các hằng này không export).
function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

const PEST_KEYWORDS = [
  'sau', 'ray', 'oc', 'chuot', 'bo tri', 'nhen', 'tuyen trung',
];

const KEYWORD_RULES: { intent: string; keywords: string[] }[] = [
  { intent: 'don_hang', keywords: ['don hang', 'don cua toi', 'giao toi dau', 'giao den dau', 'da mua', 'lich su mua', 'gio hang', 'tra cuu don', 'theo doi don', 'ma don'] },
  { intent: 'so_sanh', keywords: ['so sanh', 'loai nao tot hon', 'cai nao tot hon', 'loai nao tot', 'cai nao tot', 'nen chon', 'nen mua cai nao', 'nen mua loai nao', 'chon cai nao', 'chon loai nao', 'khac nhau'] },
  { intent: 'san_pham', keywords: ['gia bao nhieu', 'bao nhieu tien', 'bao nhieu mot', 'gia cua', 'co thuoc', 'thuoc nao', 'loai thuoc', 'co loai nao', 'san pham', 'con hang', 'dat mua', 'muon mua', 'can mua', 'tu van phan bon', 'thuoc tri sau benh'] },
  { intent: 'trieu_chung', keywords: ['chan doan benh', 'cay lua bi benh gi', 'la lua bi benh gi', 'lua bi benh gi', 'la benh gi'] },
  { intent: 'ky_thuat', keywords: ['ky thuat', 'cach lam dat', 'lam dat', 'gieo sa', 'ngam u giong', 'chon giong', 'cach bon phan', 'bon phan cho lua', 'quan ly nuoc', 'tuoi nuoc', 'lam co', 'thu hoach', 'bao quan lua', 'mua vu', 'cach trong lua', 'cham soc lua'] },
  { intent: 'khac', keywords: ['xin chao', 'chao shop', 'chao ban', 'hello', 'alo', 'cam on', 'cam on nhe', 'thanks', 'thank you', 'tam biet', 'co ai khong', 'co ai o day', 'ban la ai', 'ban ten gi', 'ban lam duoc gi', 'ban giup duoc gi', 'giup duoc gi', 'ho tro gi', 'lien he nhan vien', 'gap nhan vien'] },
];

function ruleClassify(text: string): { intent: string; kw: string } | null {
  const norm = normalize(text);
  for (const rule of KEYWORD_RULES) {
    const kw = rule.keywords.find((k) => norm.includes(k));
    if (kw) return { intent: rule.intent, kw };
  }
  return null;
}

function mentionsKnownPest(text: string): boolean {
  const norm = normalize(text);
  return PEST_KEYWORDS.some((kw) => norm.includes(kw));
}

function normalizeDiseaseText(s: string): string {
  return normalize(s).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

async function main() {
  const q = process.argv[2];
  if (!q) {
    console.error('Dùng: npx ts-node scripts/_probe-mot-cau.ts "câu cần soi"');
    process.exit(1);
  }

  console.log(`\nCâu: "${q}"`);
  console.log(`Chuẩn hoá: "${normalize(q)}"\n`);

  // ── Lớp 1: luật từ khóa ──
  const rule = ruleClassify(q);
  if (rule) {
    console.log(`Lớp 1 (keyword): khớp "${rule.kw}" → ${rule.intent}`);
  } else {
    console.log('Lớp 1 (keyword): KHÔNG khớp luật nào');
  }

  // ── Cổng hủy đường tắt san_pham ──
  let ruleIntent = rule?.intent ?? null;
  if (ruleIntent === 'san_pham') {
    if (mentionsKnownPest(q)) {
      console.log('  Cổng: câu nhắc DỊCH HẠI quen → GIỮ đường tắt san_pham');
    } else {
      const client = new MongoClient(process.env.MONGODB_URI!);
      await client.connect();
      const rows = await client.db().collection('diseases')
        .find({ isActive: { $ne: false } }, { projection: { name: 1, slug: 1 } })
        .toArray();
      await client.close();

      const hay = normalizeDiseaseText(q);
      const hit = rows.find((d) => {
        const aliases = [d.name, d.slug].filter(Boolean).map((a: string) => normalizeDiseaseText(String(a).replace(/-/g, ' ')));
        return aliases.some((a) => a && hay.includes(a));
      });
      if (hit) {
        console.log(`  Cổng: câu chứa tên bệnh DB "${hit.name}" → GIỮ đường tắt san_pham`);
      } else {
        console.log('  Cổng: KHÔNG có tên bệnh nào của DB → HỦY đường tắt, đẩy xuống Gemini');
        ruleIntent = null;
      }
    }
  }

  if (ruleIntent) {
    console.log(`\n►► NHÁNH CUỐI: ${ruleIntent} (chốt ở lớp 1, không gọi Gemini)\n`);
    return;
  }

  // ── Lớp 2: Gemini ──
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
  const res = await ai.models.generateContent({
    model: MODEL,
    contents: [{ role: 'user', parts: [{ text: q }] }],
    config: {
      systemInstruction: CLASSIFY_INSTRUCTION,
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          intent: { type: Type.STRING, enum: [...INTENTS] },
          confidence: { type: Type.NUMBER },
          reason: { type: Type.STRING },
          mentionedDisease: { type: Type.STRING },
          ...Object.fromEntries(DISEASE_DIMS.map((d) => [d, { type: Type.ARRAY, items: { type: Type.STRING } }])),
          mauThuanChieu: { type: Type.STRING },
          mauThuanCumCu: { type: Type.STRING },
          mauThuanCumMoi: { type: Type.STRING },
        },
        required: ['intent', 'confidence', 'reason', 'mentionedDisease', ...DISEASE_DIMS, 'mauThuanChieu', 'mauThuanCumCu', 'mauThuanCumMoi'],
      },
    },
  });

  const p = JSON.parse((res.text ?? '{}').trim()) as Record<string, unknown>;
  console.log(`\nLớp 2 (Gemini): ${p.intent}  (confidence ${p.confidence})`);
  console.log(`  lý do: ${p.reason}`);
  console.log(`  mentionedDisease: "${p.mentionedDisease}"`);
  for (const d of DISEASE_DIMS) {
    const v = (p[d] as string[] | undefined) ?? [];
    console.log(`  ${d}: [${v.join(' | ')}]`);
  }
  console.log(`\n►► NHÁNH CUỐI: ${p.intent}\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
