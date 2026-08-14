import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { ObjectId } from 'mongodb';
import {
  DiseaseDimChunk,
  DiseaseDim,
  DISEASE_DIMS,
} from './entities/disease-dim-chunk.entity';
import { UpsertDimChunkDto } from './dto/dim-chunk.dto';
import { DiseasesService } from './diseases.service';
import { DimScoringService } from './dim-scoring.service';
import {
  EmbeddingService,
  EMBEDDING_DIM,
} from '../common/embedding/embedding.service';

/** Một chiều của bệnh khi trả về cho admin — kèm trạng thái vector. */
export interface DimChunkView {
  _id: string;
  diseaseSlug: string;
  diseaseName: string;
  chieu: DiseaseDim;
  content: string;
  isActive: boolean;
  /** Vector đã sinh và đúng số chiều chưa. false = chiều này đang KHÔNG được chấm. */
  hasEmbedding: boolean;
  updatedAt: Date;
}

/** Toàn cảnh 4 chiều của một bệnh — chiều nào chưa có thì `chunk` là null. */
export interface DiseaseDimsView {
  diseaseSlug: string;
  diseaseName: string;
  dims: { chieu: DiseaseDim; chunk: DimChunkView | null }[];
  /** Các chiều còn thiếu hoặc chưa embed được → admin thấy ngay phải bổ sung gì. */
  missingDims: DiseaseDim[];
}

/**
 * CRUD chunk theo chiều cho admin.
 *
 * Khác `DiseasesService` ở một điểm quan trọng: embedding lỗi thì NÉM LỖI chứ
 * không lưu vector rỗng. Lý do: bệnh thiếu embedding vẫn hiển thị bình thường,
 * còn chunk thiếu embedding bị `DimScoringService.loadChunks` lọc bỏ, làm bệnh
 * đó bị chấm thiếu một chiều — sai kết quả chẩn đoán mà không có dấu hiệu gì.
 * Thà admin thấy lỗi và bấm lại còn hơn dữ liệu hỏng nằm im trong DB.
 */
@Injectable()
export class DimChunksService {
  private readonly logger = new Logger(DimChunksService.name);

  constructor(
    @InjectRepository(DiseaseDimChunk)
    private readonly chunksRepository: MongoRepository<DiseaseDimChunk>,
    private readonly diseasesService: DiseasesService,
    private readonly dimScoringService: DimScoringService,
    private readonly embeddingService: EmbeddingService,
  ) {}

  /** Chunk đã sẵn sàng để chấm điểm chưa (có vector, đúng số chiều). */
  private hasEmbedding(c: DiseaseDimChunk): boolean {
    return Array.isArray(c.embedding) && c.embedding.length === EMBEDDING_DIM;
  }

  private toView(c: DiseaseDimChunk): DimChunkView {
    return {
      _id: c._id.toString(),
      diseaseSlug: c.diseaseSlug,
      diseaseName: c.diseaseName,
      chieu: c.chieu,
      content: c.content,
      isActive: c.isActive !== false,
      hasEmbedding: this.hasEmbedding(c),
      updatedAt: c.updatedAt,
    };
  }

  /**
   * Sinh embedding cho nội dung chunk.
   *
   * Ném lỗi thay vì trả mảng rỗng — xem ghi chú ở đầu class. `embedDocument` đã
   * L2-normalize sẵn nên `DimScoringService.dot` dùng thẳng làm cosine được.
   */
  private async embedContent(content: string): Promise<number[]> {
    if (!this.embeddingService.enabled) {
      throw new ServiceUnavailableException(
        'Chưa cấu hình GEMINI_API_KEY nên không sinh được vector cho chiều này. ' +
          'Cấu hình key rồi lưu lại, hoặc bấm "Sinh lại vector" sau.',
      );
    }

    const vec = await this.embeddingService.embedDocument(content.trim());
    if (vec.length !== EMBEDDING_DIM) {
      throw new ServiceUnavailableException(
        `Vector sinh ra có ${vec.length} chiều, cần ${EMBEDDING_DIM} — chưa lưu chiều này.`,
      );
    }
    return vec;
  }

  /**
   * Cache trong DimScoringService có TTL 5 phút, nên không xóa thì admin sửa xong
   * phải chờ tới 5 phút bot mới dùng bản mới. Gọi sau MỌI thao tác ghi.
   */
  private invalidate(): void {
    this.dimScoringService.invalidateCache();
  }

  /** 4 chiều của một bệnh (kể cả chiều chưa có chunk) — cho trang admin. */
  async findByDiseaseSlug(slug: string): Promise<DiseaseDimsView> {
    // Qua DiseasesService để 404 đúng khi slug sai, thay vì trả về 5 ô rỗng của
    // một bệnh không tồn tại.
    const disease = await this.diseasesService.findBySlug(slug);

    const chunks = await this.chunksRepository.find({
      where: { diseaseSlug: slug },
    });
    const byDim = new Map(chunks.map((c) => [c.chieu, c]));

    const dims = DISEASE_DIMS.map((chieu) => {
      const found = byDim.get(chieu);
      return { chieu, chunk: found ? this.toView(found) : null };
    });

    // "Thiếu" gồm cả chunk đang ẩn và chunk chưa embed được: cả hai đều KHÔNG
    // được chấm, nên với admin chúng giống nhau — đều là chiều cần xử lý.
    const missingDims = dims
      .filter(({ chunk }) => !chunk || !chunk.isActive || !chunk.hasEmbedding)
      .map(({ chieu }) => chieu);

    return {
      diseaseSlug: disease.slug,
      diseaseName: disease.name,
      dims,
      missingDims,
    };
  }

  /** Toàn bộ chunk, gom theo bệnh — để admin soi bệnh nào còn thiếu chiều. */
  async findAllGrouped(): Promise<DiseaseDimsView[]> {
    const diseases = await this.diseasesService.findAll(true);
    const chunks = await this.chunksRepository.find();

    const bySlug = new Map<string, DiseaseDimChunk[]>();
    for (const c of chunks) {
      const list = bySlug.get(c.diseaseSlug) ?? [];
      list.push(c);
      bySlug.set(c.diseaseSlug, list);
    }

    return diseases.map((d) => {
      const byDim = new Map((bySlug.get(d.slug) ?? []).map((c) => [c.chieu, c]));
      const dims = DISEASE_DIMS.map((chieu) => {
        const found = byDim.get(chieu);
        return { chieu, chunk: found ? this.toView(found) : null };
      });
      return {
        diseaseSlug: d.slug,
        diseaseName: d.name,
        dims,
        missingDims: dims
          .filter(({ chunk }) => !chunk || !chunk.isActive || !chunk.hasEmbedding)
          .map(({ chieu }) => chieu),
      };
    });
  }

  /**
   * Tạo mới hoặc ghi đè chunk của (bệnh, chiều) — mỗi cặp chỉ có tối đa MỘT chunk.
   *
   * Upsert thay vì create/update riêng: ở trang admin, một chiều là một ô, admin
   * chỉ nghĩ "lưu ô này" chứ không quan tâm đã tồn tại hay chưa.
   *
   * `diseaseName` chép lại từ Disease mỗi lần lưu để chunk không bị lệch tên khi
   * bệnh được đổi tên (chunk lưu kèm tên để khỏi join lúc chấm điểm).
   */
  async upsert(slug: string, dto: UpsertDimChunkDto): Promise<DimChunkView> {
    const disease = await this.diseasesService.findBySlug(slug);
    const content = dto.content.trim();

    // Embed TRƯỚC khi ghi: lỗi thì không đụng gì tới DB, tránh để lại chunk có
    // content mới nhưng vector cũ (lệch content/embedding là lỗi ngầm khó thấy).
    const embedding = await this.embedContent(content);

    const existing = await this.chunksRepository.findOne({
      where: { diseaseSlug: slug, chieu: dto.chieu },
    });

    const saved = await this.chunksRepository.save(
      this.chunksRepository.create({
        ...(existing ?? {}),
        diseaseSlug: disease.slug,
        diseaseName: disease.name,
        chieu: dto.chieu,
        content,
        embedding,
        isActive: dto.isActive ?? existing?.isActive ?? true,
      }),
    );

    this.invalidate();
    this.logger.log(
      `${existing ? 'Cập nhật' : 'Tạo'} chunk ${slug}/${dto.chieu} (đã sinh vector)`,
    );
    return this.toView(saved);
  }

  /** Sinh lại vector từ `content` đang có — dùng khi lần lưu trước embed lỗi. */
  async reEmbed(id: string): Promise<DimChunkView> {
    const chunk = await this.findOneOrFail(id);
    chunk.embedding = await this.embedContent(chunk.content);
    const saved = await this.chunksRepository.save(chunk);
    this.invalidate();
    this.logger.log(`Đã sinh lại vector cho chunk ${chunk.diseaseSlug}/${chunk.chieu}`);
    return this.toView(saved);
  }

  /**
   * Sinh lại vector cho MỌI chunk đang thiếu/hỏng vector.
   *
   * Không dừng ở lỗi đầu tiên: hết quota giữa chừng là chuyện thường (free tier
   * tính theo ngày), nên làm được chunk nào hay chunk đó rồi báo lại số liệu để
   * admin biết mai chạy tiếp.
   */
  async reEmbedMissing(): Promise<{ total: number; done: number; failed: number }> {
    const chunks = await this.chunksRepository.find();
    const broken = chunks.filter((c) => !this.hasEmbedding(c) && c.content?.trim());

    let done = 0;
    let failed = 0;
    for (const chunk of broken) {
      try {
        chunk.embedding = await this.embedContent(chunk.content);
        await this.chunksRepository.save(chunk);
        done++;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Sinh lại vector chunk ${chunk.diseaseSlug}/${chunk.chieu} thất bại: ${msg}`,
        );
      }
    }

    if (done > 0) this.invalidate();
    return { total: broken.length, done, failed };
  }

  /** Bật/tắt chunk. Tắt = chiều đó không tham gia chấm điểm nữa. */
  async setActive(id: string, isActive: boolean): Promise<DimChunkView> {
    const chunk = await this.findOneOrFail(id);
    chunk.isActive = isActive;
    const saved = await this.chunksRepository.save(chunk);
    this.invalidate();
    return this.toView(saved);
  }

  /** Xóa hẳn chunk của một chiều. */
  async remove(id: string): Promise<{ message: string }> {
    const chunk = await this.findOneOrFail(id);
    await this.chunksRepository.remove(chunk);
    this.invalidate();
    return { message: `Đã xóa chiều ${chunk.chieu} của bệnh ${chunk.diseaseName}` };
  }

  private async findOneOrFail(id: string): Promise<DiseaseDimChunk> {
    if (!ObjectId.isValid(id)) {
      throw new NotFoundException(`ID chunk không hợp lệ: ${id}`);
    }
    const chunk = await this.chunksRepository.findOne({
      where: { _id: new ObjectId(id) },
    });
    if (!chunk) {
      throw new NotFoundException(`Không tìm thấy chunk với ID: ${id}`);
    }
    return chunk;
  }
}
