/**
 * Test hàm đếm CHIỀU triệu chứng (Cách 1) trước khi đưa vào chatbot.service.
 * Bảng chiều rút TỪ symptoms THẬT trong DB (xem scripts/_dump-symptoms.ts):
 * 4 trục phân biệt bệnh — Màu sắc / Vị trí / Hình dạng / Giai đoạn.
 *
 * Chạy (từ backend/):  npx ts-node scripts/test-count-dimensions.ts
 */

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim();
}

// 4 chiều, từ vựng lấy từ chính symptoms trong DB (dạng đã normalize, không dấu).
const SYMPTOM_DIMENSIONS: { label: string; keywords: string[] }[] = [
  {
    label: 'Màu sắc',
    keywords: [
      'nau', 'vang', 'trang', 'xam', 'den', 'tham', 'bac', 'xanh luc', 'xanh',
    ],
  },
  {
    label: 'Vị trí',
    keywords: [
      'la', 'la dong', 'phien la', 'mep', 'dinh la', 'chop', 'than', 'be',
      'goc', 're', 'co bong', 'co gie', 'bong', 'hat', 'vo hat', 'vo trau', 'gao',
    ],
  },
  {
    label: 'Hình dạng',
    keywords: [
      'dom', 'cham', 'vet', 'hinh thoi', 'bau duc', 'hat vung', 'soc', 'van',
      'mang', 'quang', 'chay', 'kho', 'bac trang', 'thoi', 'heo', 'lep', 'lun',
      'lui', 'guc', 'moc', 'bien mau',
    ],
  },
  {
    label: 'Giai đoạn',
    keywords: [
      'ma', 'de nhanh', 'lam dong', 'dong', 'tro', 'tros', 'chac', 'chin',
      'chin sua', 'giai doan',
    ],
  },
];

function matchesKeyword(norm: string, kw: string): boolean {
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}(\\s|$)`).test(norm);
}

function countDimensions(text: string): { count: number; hit: string[] } {
  const norm = normalize(text);
  const hit: string[] = [];
  for (const dim of SYMPTOM_DIMENSIONS) {
    if (dim.keywords.some((k) => matchesKeyword(norm, k))) hit.push(dim.label);
  }
  return { count: hit.length, hit };
}

const CASES: { q: string; want: 'HỎI LẠI' | 'CHẨN ĐOÁN' }[] = [
  // Nghèo → nên HỎI LẠI (< 2 chiều)
  { q: 'lúa bị vàng', want: 'HỎI LẠI' },
  { q: 'lá lúa bị bệnh', want: 'HỎI LẠI' },
  { q: 'cây bị héo', want: 'HỎI LẠI' },
  { q: 'ruộng lúa nhìn xấu quá', want: 'HỎI LẠI' },
  { q: 'lúa của tôi bị sao ấy', want: 'HỎI LẠI' },
  { q: 'giúp tôi với', want: 'HỎI LẠI' },
  // Đủ chất → nên CHẨN ĐOÁN (>= 2 chiều)
  { q: 'lá có vết hình thoi màu nâu', want: 'CHẨN ĐOÁN' },
  { q: 'cây lúa lùn, lá vàng xoắn vặn', want: 'CHẨN ĐOÁN' },
  { q: 'mép lá khô cháy từ chóp vào, chuyển trắng xám', want: 'CHẨN ĐOÁN' },
  { q: 'bẹ lá có vết vằn da hổ loang lổ', want: 'CHẨN ĐOÁN' },
  { q: 'cổ bông bị thâm đen, bông gãy gục, hạt lép', want: 'CHẨN ĐOÁN' },
  { q: 'lá có nhiều đốm nâu tròn nhỏ như hạt vừng', want: 'CHẨN ĐOÁN' },
  { q: 'lá lúa bị đốm nâu', want: 'CHẨN ĐOÁN' },
  { q: 'vỏ hạt có mảng nâu đen', want: 'CHẨN ĐOÁN' },
  { q: 'sọc vàng từ mép lá giai đoạn trổ', want: 'CHẨN ĐOÁN' },
];

const MIN = 2;
let pass = 0;
console.log('chiều | các chiều chạm             | mong muốn  | thực tế    | ok? | câu');
console.log('-'.repeat(95));
for (const c of CASES) {
  const { count, hit } = countDimensions(c.q);
  const got = count >= MIN ? 'CHẨN ĐOÁN' : 'HỎI LẠI';
  const ok = got === c.want;
  if (ok) pass++;
  console.log(
    `  ${count}   | ${hit.join(', ').padEnd(26)}| ${c.want.padEnd(10)} | ${got.padEnd(10)} | ${ok ? ' ✓ ' : ' ✗ '} | ${c.q}`,
  );
}
console.log(`\nĐúng ${pass}/${CASES.length} ca (ngưỡng >= ${MIN} chiều = CHẨN ĐOÁN).`);
