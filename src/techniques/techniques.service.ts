import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { TechniqueChunk } from './entities/technique-chunk.entity';
import { EmbeddingService } from '../common/embedding/embedding.service';

// Tên Vector Search Index tạo trên Atlas cho collection technique_chunks.
// PHẢI khớp tên index bạn tạo trên Atlas (field "embedding", 768 chiều, cosine).
export const TECHNIQUE_VECTOR_INDEX = 'technique_vector_index';

// Độ dài mục tiêu của mỗi chunk (số ký tự).
//
// ĐÃ GIẢM 800 → 350 (2026-08-08) sau khi đo ngưỡng nhánh ky_thuat:
// với 800, tài liệu quy trình canh tác chỉ ra 15 chunk, mỗi chunk gộp 4-5 chủ đề
// (nguyên tắc bón phân + phân hữu cơ + vôi trong CÙNG một vector). Câu hỏi cụ thể
// "đất chua bón vôi bao nhiêu" bị pha loãng, chỉ đạt 0.860 — THẤP HƠN nhiều câu
// ngoài phạm vi tài liệu. Hệ quả: không ngưỡng nào tách được hai lớp
// (xem scripts/sweep-tech-threshold.ts).
// 350 ~ một mục con hoặc vài gạch đầu dòng: đủ ngữ cảnh mà vẫn gói MỘT ý.
const CHUNK_SIZE = 350;

// Phần chồng lấp giữa hai chunk liền kề (số ký tự). Lặp lại đuôi chunk trước ở
// đầu chunk sau để không mất ý nằm ngay chỗ cắt.
const CHUNK_OVERLAP = 60;

// Chunk ngắn hơn mức này bị bỏ: chúng chỉ là phần overlap của chunk trước, không
// mang nội dung mới, nhưng vẫn được embed và vẫn cạnh tranh trong vector search.
// (Kho cũ có 3/15 chunk kiểu này, dài 64-100 ký tự.)
const MIN_CHUNK_SIZE = 80;

@Injectable()
export class TechniquesService {
  private readonly logger = new Logger(TechniquesService.name);

  constructor(
    @InjectRepository(TechniqueChunk)
    private readonly chunksRepository: MongoRepository<TechniqueChunk>,
    private readonly embeddingService: EmbeddingService,
  ) {}

  /* ─────────────────────────────────────────
     Nạp tài liệu: extract → chunk → embedding → lưu
  ───────────────────────────────────────── */

  /**
   * Nạp một file tài liệu (PDF/txt/md): tách text, cắt chunk, sinh embedding từng
   * chunk rồi lưu. Trả về tóm tắt số chunk đã nạp.
   */
  async ingest(
    file: Express.Multer.File,
  ): Promise<{ docId: string; docTitle: string; chunks: number }> {
    if (!file?.buffer?.length) {
      throw new BadRequestException('File rỗng hoặc không hợp lệ');
    }

    const text = await this.extractText(file);
    if (!text.trim()) {
      throw new BadRequestException(
        'Không trích được nội dung văn bản từ file',
      );
    }

    const pieces = this.chunk(text);
    if (pieces.length === 0) {
      throw new BadRequestException('Nội dung quá ngắn để tạo tài liệu');
    }

    // docId gom các chunk cùng tài liệu; thêm timestamp để upload trùng tên vẫn tách.
    const docTitle = file.originalname || 'tai-lieu';
    const docId = `${Date.now()}-${docTitle}`;

    const docs: TechniqueChunk[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const content = pieces[i];
      const embedding = await this.safeEmbed(content);
      docs.push(
        this.chunksRepository.create({
          docId,
          docTitle,
          content,
          chunkIndex: i,
          embedding,
          isActive: true,
        }),
      );
    }

    await this.chunksRepository.save(docs);
    this.logger.log(`Đã nạp tài liệu "${docTitle}" thành ${docs.length} chunk`);
    return { docId, docTitle, chunks: docs.length };
  }

  /** Tách text thuần từ file. PDF qua pdf-parse; txt/md đọc buffer trực tiếp. */
  private async extractText(file: Express.Multer.File): Promise<string> {
    const name = (file.originalname || '').toLowerCase();
    const isPdf = file.mimetype === 'application/pdf' || name.endsWith('.pdf');

    let raw: string;
    if (isPdf) {
      try {
        // pdf-parse là CommonJS (export =) → dynamic import rồi lấy default.
        const pdfParse = (await import('pdf-parse')).default;
        const parsed = await pdfParse(file.buffer);
        raw = parsed.text ?? '';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Đọc PDF thất bại: ${msg}`);
        // pdf-parse không đọc được file (PDF hỏng, mã hóa, hoặc cấu trúc lạ).
        throw new BadRequestException(
          'Không đọc được file PDF này (file có thể bị hỏng, được mã hóa, hoặc là bản scan). ' +
            'Bạn thử lưu lại PDF bằng "In ra PDF" rồi tải lên, hoặc dùng file .txt (copy nội dung ra text).',
        );
      }

      // PDF đọc được nhưng KHÔNG có text (PDF scan = ảnh, không có lớp văn bản).
      if (!raw.trim()) {
        throw new BadRequestException(
          'File PDF này không chứa văn bản trích xuất được (nhiều khả năng là bản scan/ảnh). ' +
            'Bạn dùng công cụ OCR hoặc copy nội dung sang file .txt rồi tải lên nhé.',
        );
      }
    } else {
      // txt / md / text thuần
      raw = file.buffer.toString('utf-8');
    }

    // Chuẩn hóa khoảng trắng: gộp nhiều dòng trống thành 1, bỏ space thừa cuối dòng.
    return raw
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Cắt text thành các chunk ~CHUNK_SIZE ký tự.
   *
   * Cắt theo RANH GIỚI NGỮ NGHĨA, không theo số ký tự:
   *   1) tách thành các đơn vị nhỏ nhất còn trọn ý — mục đánh số ("1.4. Quản lý
   *      nước"), gạch đầu dòng ("- ", "• "), rồi mới đến câu;
   *   2) gộp dần các đơn vị đó tới gần CHUNK_SIZE.
   *
   * Cách cũ cắt cứng `para.slice(i, i + CHUNK_SIZE)` chặt ngang giữa từ, sinh ra
   * chunk mở đầu bằng mảnh cụt ("p canh tác và sinh học...", "kg N, 50-60 kg
   * P2O5..."). Embedding của đoạn mở đầu bằng từ cụt bị nhiễu nặng, kéo điểm
   * truy hồi xuống — đo được ở scripts/sweep-tech-threshold.ts.
   *
   * Hàm thuần, dễ test/chỉnh.
   */
  chunk(text: string): string[] {
    const donVi = this.splitSemantic(text);

    const chunks: string[] = [];
    let buf = '';

    const flush = () => {
      const trimmed = buf.trim();
      if (trimmed) chunks.push(trimmed);
      // Overlap: lặp lại phần ĐUÔI của chunk vừa chốt, cắt theo ranh giới từ để
      // chunk sau không mở đầu bằng một mảnh từ cụt.
      buf = trimmed ? this.duoiTheoTu(trimmed, CHUNK_OVERLAP) : '';
    };

    for (const dv of donVi) {
      // Đơn vị đơn lẻ vẫn dài hơn CHUNK_SIZE (câu rất dài, bảng liệt kê): cắt
      // theo ranh giới TỪ, không chặt giữa từ.
      if (dv.length > CHUNK_SIZE) {
        if (buf.trim()) flush();
        for (const phan of this.catTheoTu(dv, CHUNK_SIZE)) chunks.push(phan);
        buf = chunks.length
          ? this.duoiTheoTu(chunks[chunks.length - 1], CHUNK_OVERLAP)
          : '';
        continue;
      }

      if (buf && buf.length + 1 + dv.length > CHUNK_SIZE) flush();
      buf = buf ? `${buf} ${dv}` : dv;
    }
    if (buf.trim()) chunks.push(buf.trim());

    return (
      chunks
        // Bỏ chunk chỉ chứa phần overlap, không có nội dung mới — xem MIN_CHUNK_SIZE.
        .filter((c) => c.length >= MIN_CHUNK_SIZE)
        // Loại chunk trùng hệt nhau (sinh ra do overlap khi đoạn ngắn).
        .filter((c, i, arr) => arr.indexOf(c) === i)
    );
  }

  /**
   * Tách text thành các đơn vị nhỏ nhất còn trọn ý, theo thứ tự ưu tiên:
   * đoạn văn → mục đánh số / gạch đầu dòng → câu.
   */
  private splitSemantic(text: string): string[] {
    const doan = text
      .split(/\n{2,}/)
      .map((p) => p.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    const out: string[] = [];
    for (const p of doan) {
      // Chèn ranh giới trước mục đánh số ("1.4.", "a)") và gạch đầu dòng ("-", "•")
      // rồi tách. Dùng lookahead để GIỮ LẠI ký hiệu mở đầu ở đầu đơn vị.
      const phan = p
        .replace(/\s+(?=(?:\d+\.){1,3}\s)/g, ' ')
        .replace(/\s+(?=[-•]\s)/g, ' ')
        .split(' ')
        .map((s) => s.trim())
        .filter(Boolean);

      for (const m of phan) {
        // Mục vẫn quá dài → tách tiếp theo câu (dấu chấm + khoảng trắng).
        if (m.length > CHUNK_SIZE) {
          const cau = m
            .split(/(?<=[.:;])\s+/)
            .map((s) => s.trim())
            .filter(Boolean);
          out.push(...cau);
        } else {
          out.push(m);
        }
      }
    }
    return out;
  }

  /** Cắt chuỗi dài thành các phần ≤ max ký tự, luôn cắt ở ranh giới TỪ. */
  private catTheoTu(s: string, max: number): string[] {
    const tu = s.split(' ');
    const out: string[] = [];
    let cur = '';
    for (const t of tu) {
      if (cur && cur.length + 1 + t.length > max) {
        out.push(cur);
        cur = t;
      } else {
        cur = cur ? `${cur} ${t}` : t;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /** Lấy ~n ký tự cuối của chuỗi, mở rộng ra ranh giới từ gần nhất. */
  private duoiTheoTu(s: string, n: number): string {
    if (s.length <= n) return s;
    const duoi = s.slice(-n);
    const cach = duoi.indexOf(' ');
    return cach === -1 ? duoi : duoi.slice(cach + 1);
  }

  /**
   * Sinh embedding cho một chunk. Bọc try/catch để lỗi (vd hết quota) KHÔNG chặn
   * việc nạp tài liệu — chỉ log, lưu vector rỗng và có thể re-embed sau.
   * (Cùng pattern safeEmbed của DiseasesService.)
   */
  private async safeEmbed(text: string): Promise<number[]> {
    if (!text || !this.embeddingService.enabled) return [];
    try {
      return await this.embeddingService.embedDocument(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Sinh embedding chunk thất bại, lưu vector rỗng: ${msg}`,
      );
      return [];
    }
  }

  /* ─────────────────────────────────────────
     Truy vấn: tìm chunk liên quan cho chatbot
  ───────────────────────────────────────── */

  /**
   * Atlas Vector Search: tìm các chunk gần nghĩa nhất với vector câu hỏi (đang
   * active). Trả về content + docTitle + score.
   */
  async searchRelevant(
    queryVector: number[],
    limit: number,
    minScore: number,
  ): Promise<{ content: string; docTitle: string; score: number }[]> {
    if (!queryVector.length) return [];

    try {
      const results = (await this.chunksRepository
        .aggregate([
          {
            $vectorSearch: {
              index: TECHNIQUE_VECTOR_INDEX,
              path: 'embedding',
              queryVector,
              numCandidates: 100,
              limit,
            },
          },
          {
            $project: {
              content: 1,
              docTitle: 1,
              isActive: 1,
              score: { $meta: 'vectorSearchScore' },
            },
          },
        ])
        .toArray()) as Array<{
        content: string;
        docTitle: string;
        isActive?: boolean;
        score: number;
      }>;

      return results
        .filter((r) => r.isActive !== false && r.score >= minScore)
        .map((r) => ({
          content: r.content,
          docTitle: r.docTitle,
          score: r.score,
        }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Vector search tài liệu thất bại (đã tạo index "${TECHNIQUE_VECTOR_INDEX}" trên Atlas chưa?): ${msg}`,
      );
      return [];
    }
  }

  /* ─────────────────────────────────────────
     Quản lý tài liệu (cho admin)
  ───────────────────────────────────────── */

  /** Liệt kê các tài liệu đã nạp (gom theo docId), kèm số chunk của mỗi tài liệu. */
  async listDocs(): Promise<
    { docId: string; docTitle: string; chunks: number; createdAt: Date }[]
  > {
    const rows = (await this.chunksRepository
      .aggregate([
        {
          $group: {
            _id: '$docId',
            docTitle: { $first: '$docTitle' },
            chunks: { $sum: 1 },
            createdAt: { $min: '$createdAt' },
          },
        },
        { $sort: { createdAt: -1 } },
      ])
      .toArray()) as Array<{
      _id: string;
      docTitle: string;
      chunks: number;
      createdAt: Date;
    }>;

    return rows.map((r) => ({
      docId: r._id,
      docTitle: r.docTitle,
      chunks: r.chunks,
      createdAt: r.createdAt,
    }));
  }

  /**
   * Lấy toàn bộ nội dung một tài liệu để HIỂN THỊ cho người đọc (storefront).
   * Ghép các chunk theo chunkIndex và loại bỏ phần overlap lặp ở đầu mỗi chunk
   * (CHUNK_OVERLAP ký tự đuôi chunk trước được lặp lại ở đầu chunk sau) để văn
   * bản đọc liền mạch, không bị lặp. Không trả embedding (nặng, vô nghĩa với UI).
   */
  async getDocContent(docId: string): Promise<{
    docId: string;
    docTitle: string;
    content: string;
    chunks: number;
    createdAt: Date | null;
  }> {
    const rows = await this.chunksRepository.find({
      where: { docId, isActive: true },
      order: { chunkIndex: 'ASC' } as any,
    });
    if (rows.length === 0) {
      throw new NotFoundException('Không tìm thấy tài liệu');
    }

    // Ghép chunk: từ chunk thứ 2 trở đi, bỏ phần đầu trùng với đuôi chunk trước
    // (do overlap). Khớp linh hoạt: tìm độ chồng lấp thực tế tối đa CHUNK_OVERLAP.
    let content = rows[0].content;
    for (let i = 1; i < rows.length; i++) {
      const next = rows[i].content;
      const maxOverlap = Math.min(CHUNK_OVERLAP, content.length, next.length);
      let cut = 0;
      for (let len = maxOverlap; len > 0; len--) {
        if (content.slice(-len) === next.slice(0, len)) {
          cut = len;
          break;
        }
      }
      content += (cut > 0 ? '' : ' ') + next.slice(cut);
    }

    return {
      docId,
      docTitle: rows[0].docTitle,
      content: content.trim(),
      chunks: rows.length,
      createdAt: rows[0].createdAt ?? null,
    };
  }

  /** Xóa toàn bộ chunk của một tài liệu theo docId. */
  async removeDoc(
    docId: string,
  ): Promise<{ message: string; deleted: number }> {
    const res = await this.chunksRepository.deleteMany({ docId });
    const deleted = res.deletedCount ?? 0;
    if (deleted === 0) {
      throw new NotFoundException('Không tìm thấy tài liệu để xóa');
    }
    return { message: 'Đã xóa tài liệu thành công', deleted };
  }
}
