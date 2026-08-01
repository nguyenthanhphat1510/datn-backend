import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import {
  GeminiKeysService,
  isQuotaError,
} from '../src/common/gemini/gemini-keys.service';

/**
 * Script KIỂM (không gọi API thật): xác nhận cơ chế đổi sang key Gemini dự phòng.
 *
 * Dùng key giả + lỗi giả nên chạy được kể cả khi quota đã hết. Phần đúng/sai của
 * việc NHẬN DIỆN lỗi hết quota (`isQuotaError`) mới là thứ quyết định cơ chế có
 * chạy hay không, nên nó được kiểm bằng lỗi thật đã gặp (copy nguyên văn từ log).
 */

const HET = '\x1b[0m';
const XANH = '\x1b[32m';
const DO = '\x1b[31m';

let dung = 0;
let tong = 0;

function kiem(ten: string, dieuKien: boolean, thucTe = '') {
  tong++;
  if (dieuKien) {
    dung++;
    console.log(`  ${XANH}✓${HET} ${ten}`);
  } else {
    console.log(`  ${DO}✗${HET} ${ten}${thucTe ? `\n      thực tế: ${thucTe}` : ''}`);
  }
}

/** ConfigService giả — trả key theo bảng cho sẵn. */
function fakeConfig(keys: Record<string, string>): ConfigService {
  return { get: (ten: string) => keys[ten] } as unknown as ConfigService;
}

/** Lỗi 429 giống hệt lỗi SDK ném ra (có `.status`). */
function loi429() {
  const e: any = new Error('quota exceeded');
  e.status = 429;
  return e;
}

async function main() {
console.log('\n=== 1. isQuotaError nhận đúng lỗi THẬT đã gặp ===');
{
  // Nguyên văn lỗi khi chạy _measure-conflict-threshold.ts (2026-07-31).
  const loiThat = new Error(
    '{"error":{"code":429,"message":"You exceeded your current quota, please check ' +
      'your plan and billing details. * Quota exceeded for metric: ' +
      'generativelanguage.googleapis.com/embed_content_free_tier_requests, ' +
      'limit: 1000","status":"RESOURCE_EXHAUSTED"}}',
  );
  kiem('lỗi 429 hết quota theo ngày', isQuotaError(loiThat));

  const coStatus: any = new Error('bất kỳ');
  coStatus.status = 429;
  kiem('lỗi có .status = 429', isQuotaError(coStatus));

  const quaTai: any = new Error('model is overloaded');
  quaTai.status = 503;
  kiem('lỗi 503 quá tải', isQuotaError(quaTai));

  // Quan trọng KHÔNG kém: lỗi thường phải bị coi là KHÔNG hết quota, nếu không
  // mọi lỗi lặt vặt đều đốt luôn quota của key dự phòng.
  kiem('key sai KHÔNG bị coi là hết quota', !isQuotaError(new Error('API key not valid')));
  kiem('mạng lỗi KHÔNG bị coi là hết quota', !isQuotaError(new Error('ECONNRESET')));
  kiem(
    'prompt sai KHÔNG bị coi là hết quota',
    !isQuotaError(new Error('Invalid JSON payload received')),
  );
}

console.log('\n=== 2. Nạp key theo đúng thứ tự ưu tiên ===');
{
  const svc = new GeminiKeysService(
    fakeConfig({ 'GEMINI_API_KEY': 'A', 'GEMINI_API_KEY-V1': 'B' }),
  );
  kiem('có key thì enabled = true', svc.enabled);

  const trong = new GeminiKeysService(fakeConfig({}));
  kiem('không key nào thì enabled = false', !trong.enabled);
}

console.log('\n=== 3. Hết quota key chính → tự dùng key dự phòng ===');
{
  const svc = new GeminiKeysService(
    fakeConfig({ 'GEMINI_API_KEY': 'A', 'GEMINI_API_KEY-V1': 'B' }),
  );

  const daGoi: string[] = [];
  const ketQua = await svc.run(async (ai) => {
    const key = (ai as any).apiClient?.apiKey ?? 'ẩn';
    daGoi.push(key);
    // Key đầu tiên luôn hết quota, key thứ hai chạy được.
    if (daGoi.length === 1) throw loi429();
    return 'ok';
  });

  kiem('vẫn trả về kết quả nhờ key dự phòng', ketQua === 'ok', String(ketQua));
  kiem('đã thử đúng 2 key', daGoi.length === 2, `${daGoi.length} lần`);
}

console.log('\n=== 4. Nhớ key đang dùng, không thử lại key đã hỏng ===');
{
  const svc = new GeminiKeysService(
    fakeConfig({ 'GEMINI_API_KEY': 'A', 'GEMINI_API_KEY-V1': 'B' }),
  );

  let soLan = 0;
  // Lần 1: key chính hỏng → chuyển sang dự phòng.
  await svc.run(async () => {
    soLan++;
    if (soLan === 1) throw loi429();
    return 'ok';
  });

  const truocLan2 = soLan;
  // Lần 2: phải vào thẳng key dự phòng, KHÔNG thử lại key chính.
  await svc.run(async () => {
    soLan++;
    return 'ok';
  });

  kiem(
    'lần gọi sau chỉ tốn 1 request (không thử lại key hỏng)',
    soLan - truocLan2 === 1,
    `${soLan - truocLan2} request`,
  );
}

console.log('\n=== 5. Lỗi KHÔNG phải hết quota → ném ngay, không đốt key dự phòng ===');
{
  const svc = new GeminiKeysService(
    fakeConfig({ 'GEMINI_API_KEY': 'A', 'GEMINI_API_KEY-V1': 'B' }),
  );

  let soLan = 0;
  let daNem = false;
  try {
    await svc.run(async () => {
      soLan++;
      throw new Error('API key not valid');
    });
  } catch {
    daNem = true;
  }

  kiem('ném lỗi ra ngoài', daNem);
  kiem('chỉ gọi 1 lần, không thử key khác', soLan === 1, `${soLan} lần`);
}

console.log('\n=== 6. MỌI key hết quota → ném lỗi để tầng trên báo người dùng ===');
{
  const svc = new GeminiKeysService(
    fakeConfig({ 'GEMINI_API_KEY': 'A', 'GEMINI_API_KEY-V1': 'B' }),
  );

  let soLan = 0;
  let loiNem: unknown;
  try {
    await svc.run(async () => {
      soLan++;
      throw loi429();
    });
  } catch (e) {
    loiNem = e;
  }

  kiem('đã thử hết mọi key', soLan === 2, `${soLan} lần`);
  kiem(
    'lỗi ném ra vẫn nhận diện được là hết quota',
    isQuotaError(loiNem),
    String(loiNem),
  );
}

console.log(`\n${dung === tong ? XANH : DO}${dung}/${tong} kiểm tra đạt${HET}\n`);
process.exit(dung === tong ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
