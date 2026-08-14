import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { TechniqueChunk } from '../src/techniques/entities/technique-chunk.entity';
import { TechniquesService } from '../src/techniques/techniques.service';
import { EmbeddingService } from '../src/common/embedding/embedding.service';

/**
 * Cắt lại toàn bộ tài liệu kỹ thuật theo CHUNK_SIZE hiện hành và embed lại.
 *
 * KHÔNG có tiền tố `_`: mỗi lần đổi tham số cắt chunk trong TechniquesService là
 * phải chạy lại script này, nếu không kho chunk trong DB sẽ lệch với code.
 *
 * Cách làm: ghép các chunk cũ của mỗi tài liệu lại thành văn bản gốc (bỏ phần
 * overlap lặp, cùng thuật toán getDocContent), cắt lại bằng svc.chunk(), embed
 * từng chunk mới, rồi thay thế. Không cần file gốc.
 *
 * ⚠️ GHI ĐÈ DB: xóa hết chunk cũ của tài liệu rồi chèn chunk mới. Chạy thử bằng
 * --dry-run trước để xem sẽ tạo ra bao nhiêu chunk mà không đụng gì tới DB.
 *
 * Chạy:
 *   npx ts-node scripts/rechunk-tech-docs.ts --dry-run
 *   npx ts-node scripts/rechunk-tech-docs.ts
 */

const SLEEP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ghép các chunk lại thành văn bản gốc — cùng thuật toán với getDocContent. */
function ghepLai(chunks: TechniqueChunk[], overlapMax = 100): string {
  let text = chunks[0].content;
  for (let i = 1; i < chunks.length; i++) {
    const next = chunks[i].content;
    const maxOv = Math.min(overlapMax, text.length, next.length);
    let cut = 0;
    for (let len = maxOv; len > 0; len--) {
      if (text.slice(-len) === next.slice(0, len)) {
        cut = len;
        break;
      }
    }
    text += (cut > 0 ? '' : ' ') + next.slice(cut);
  }
  return text.trim();
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const repo = app.get<MongoRepository<TechniqueChunk>>(
    getRepositoryToken(TechniqueChunk),
  );
  const svc = app.get(TechniquesService);
  const embedding = app.get(EmbeddingService);

  const all = await repo.find({ order: { chunkIndex: 'ASC' } as any });
  if (!all.length) {
    console.log('Không có chunk nào trong DB.');
    await app.close();
    return;
  }

  const byDoc = new Map<string, TechniqueChunk[]>();
  for (const c of all) {
    if (!byDoc.has(c.docId)) byDoc.set(c.docId, []);
    byDoc.get(c.docId)!.push(c);
  }

  console.log(
    `\n${byDoc.size} tài liệu, ${all.length} chunk hiện tại.` +
      (dryRun ? '  [DRY RUN — không ghi DB]' : '') +
      '\n',
  );

  for (const [docId, chunks] of byDoc) {
    chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
    const docTitle = chunks[0].docTitle;
    const text = ghepLai(chunks);
    const moi = svc.chunk(text);
    const lens = moi.map((c) => c.length);

    console.log(`=== ${docTitle} ===`);
    console.log(`  văn bản ghép lại: ${text.length} ký tự`);
    console.log(
      `  ${chunks.length} chunk cũ → ${moi.length} chunk mới ` +
        `(min ${Math.min(...lens)} / tb ${Math.round(lens.reduce((a, b) => a + b, 0) / lens.length)} / max ${Math.max(...lens)} ký tự)`,
    );

    if (dryRun) {
      console.log('  (dry-run: bỏ qua embed và ghi DB)\n');
      continue;
    }

    // Embed TRƯỚC khi xóa: nếu hết quota giữa chừng thì chunk cũ vẫn còn nguyên,
    // chatbot không bị mất tài liệu.
    console.log('  đang embed...');
    const docs: TechniqueChunk[] = [];
    for (let i = 0; i < moi.length; i++) {
      const vec = await embedding.embedDocument(moi[i]);
      docs.push(
        repo.create({
          docId,
          docTitle,
          content: moi[i],
          chunkIndex: i,
          embedding: vec,
          isActive: true,
        }),
      );
      if ((i + 1) % 10 === 0 || i === moi.length - 1) {
        console.log(`    ${i + 1}/${moi.length}`);
      }
      await sleep(SLEEP_MS);
    }

    const thieu = docs.filter((d) => !d.embedding?.length).length;
    if (thieu) {
      console.error(
        `  ✗ ${thieu}/${docs.length} chunk KHÔNG có embedding — hủy, giữ nguyên chunk cũ.`,
      );
      continue;
    }

    await repo.deleteMany({ docId });
    await repo.save(docs);
    console.log(`  ✓ đã thay ${chunks.length} chunk cũ bằng ${docs.length} chunk mới\n`);
  }

  const sau = await repo.count();
  console.log(`Tổng chunk sau khi chạy: ${sau}`);
  if (!dryRun) {
    console.log(
      '\nBước tiếp theo: chấm lại điểm và quét ngưỡng trên kho chunk mới\n' +
        '  npx ts-node scripts/sweep-tech-threshold.ts --rescore\n',
    );
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
