import 'dotenv/config';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { AddressSuggestService } from '../src/address-suggest/address-suggest.service';

/**
 * Script KIỂM (gọi gogoduk thật): chứng minh chuỗi địa chỉ của /v1/suggest KHÁC
 * chuỗi của /v1/place/resolve.
 *
 * Vì sao cần: frontend từng quyết định "có kèm toạ độ hay không" bằng cách so
 *   placeDetail.address === <chuỗi trong ô nhập>
 * mà ô nhập chứa `prediction.text` (từ suggest) còn `placeDetail.address` đến từ
 * resolve — resolve thêm ", Việt Nam" ở cuối. Hai chuỗi KHÔNG BAO GIỜ bằng nhau
 * nên toạ độ bị vứt ở mọi lần lưu địa chỉ → sổ địa chỉ toàn lat/lon = null →
 * trang thanh toán không tính được quãng đường.
 *
 * Nếu script này in "GIỐNG NHAU" ở mọi dòng thì gogoduk đã đổi hành vi và cách
 * so chuỗi cũ có thể dùng lại được; còn "KHÁC NHAU" thì phải giữ cách so với
 * chuỗi đã chọn (pickedText) như hiện tại.
 *
 * Chạy (từ backend/):  npx ts-node scripts/_verify-suggest-resolve-text.ts
 */

const HET = '\x1b[0m';
const XANH = '\x1b[32m';
const DO = '\x1b[31m';

const TU_KHOA = [
  '100 Nguyen Van Cu Can Tho',
  'Ben Ninh Kieu',
  'Dai hoc Can Tho',
];

async function main() {
  const svc = new AddressSuggestService(
    new HttpService(),
    new ConfigService() as any,
  );

  let soKhac = 0;
  let soDo = 0;

  for (const tu of TU_KHOA) {
    const { predictions } = await svc.suggest(tu);
    const p = predictions[0];
    if (!p) {
      console.log(`\n"${tu}" → không có gợi ý nào, bỏ qua`);
      continue;
    }

    const detail = await svc.resolve(p.placeId);
    if (!detail) {
      console.log(`\n"${tu}" → resolve thất bại, bỏ qua`);
      continue;
    }

    soDo++;
    const giongNhau = p.text === detail.address;
    if (!giongNhau) soKhac++;

    console.log(`\n"${tu}"`);
    console.log(`  suggest.text    : ${JSON.stringify(p.text)}`);
    console.log(`  resolve.address : ${JSON.stringify(detail.address)}`);
    console.log(`  toạ độ          : ${detail.lat}, ${detail.lon}`);
    console.log(
      giongNhau
        ? `  → ${XANH}GIỐNG NHAU${HET}`
        : `  → ${DO}KHÁC NHAU${HET} (so bằng === sẽ vứt mất toạ độ)`,
    );
  }

  console.log(
    `\n${soKhac}/${soDo} trường hợp hai chuỗi KHÁC nhau.` +
      (soKhac > 0
        ? ` ${DO}Phải so với pickedText, không so với resolve.address.${HET}\n`
        : ` ${XANH}Hai nguồn đang trả cùng chuỗi.${HET}\n`),
  );

  // Đo được ít nhất 1 ca là script chạy đúng; không khẳng định đúng/sai ở đây.
  process.exit(soDo > 0 ? 0 : 1);
}

void main();
