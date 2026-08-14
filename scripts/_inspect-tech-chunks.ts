import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { TechniqueChunk } from '../src/techniques/entities/technique-chunk.entity';

/**
 * Xem kho chunk kỹ thuật hiện có: bao nhiêu tài liệu, mỗi chunk dài bao nhiêu,
 * nội dung ra sao. Chạy một lần để quyết định cắt lại chunk thế nào.
 */
async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const repo = app.get<MongoRepository<TechniqueChunk>>(
    getRepositoryToken(TechniqueChunk),
  );

  const all = await repo.find({ order: { chunkIndex: 'ASC' } as any });
  console.log(`Tổng: ${all.length} chunk\n`);

  const byDoc = new Map<string, TechniqueChunk[]>();
  for (const c of all) {
    if (!byDoc.has(c.docId)) byDoc.set(c.docId, []);
    byDoc.get(c.docId)!.push(c);
  }

  for (const [docId, chunks] of byDoc) {
    const lens = chunks.map((c) => c.content.length);
    console.log(`=== ${chunks[0].docTitle} ===`);
    console.log(`docId: ${docId}`);
    console.log(
      `${chunks.length} chunk, độ dài: min ${Math.min(...lens)} / ` +
        `tb ${Math.round(lens.reduce((a, b) => a + b, 0) / lens.length)} / ` +
        `max ${Math.max(...lens)} ký tự`,
    );
    console.log(`Tổng ký tự: ${lens.reduce((a, b) => a + b, 0)}`);
    console.log(
      `embedding: ${chunks.filter((c) => c.embedding?.length).length}/${chunks.length} chunk có vector`,
    );
    console.log(
      `isActive: ${chunks.filter((c) => c.isActive !== false).length}/${chunks.length}\n`,
    );

    chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
    for (const c of chunks) {
      console.log(
        `--- chunk ${c.chunkIndex} (${c.content.length} ký tự) ---\n` +
          c.content.slice(0, 400) +
          (c.content.length > 400 ? ' […]' : '') +
          '\n',
      );
    }
  }

  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
