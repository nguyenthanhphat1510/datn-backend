import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import {
  DiseaseDimChunk,
  DiseaseDim,
  DISEASE_DIMS,
} from './entities/disease-dim-chunk.entity';
import {
  EmbeddingService,
  EMBEDDING_DIM,
} from '../common/embedding/embedding.service';

/** Mô tả của người dùng đã tách theo chiều. Mỗi chiều là MẢNG các cụm rời. */
export type SymptomSlots = Partial<Record<DiseaseDim, string[]>>;

/**
 * Hai cụm NGƯỜI DÙNG nói trong cùng một chiều nhưng loại trừ nhau.
 *
 * Vd chiều `hinhDang`: lượt 1 "vết hình thoi", lượt 3 "tròn như hạt vừng" — người
 * dùng đang SỬA LẠI lời mình, không phải tả rõ thêm.
 *
 * Ai phát hiện: chính LLM trích slot, trong cùng request phân loại intent (tài
 * liệu mục 33 giao việc này cho khâu ngôn ngữ). Xem ChatbotService.docMauThuan.
 */
export interface SlotConflict {
  dim: DiseaseDim;
  /** Cụm nói trước — lấy từ SLOT thật, không phải lời LLM thuật lại. */
  older: string;
  /** Cụm nói sau — ý người dùng muốn sửa thành. */
  newer: string;
}

/** Điểm của một bệnh ứng viên sau khi chấm theo chiều. */
export interface DiseaseScore {
  slug: string;
  name: string;
  /** Điểm tổng = trung bình cosine các chiều người dùng CÓ nói (0..1). */
  score: number;
  /** Điểm từng chiều — để giải thích "khớp nhờ đâu" và chọn câu hỏi tiếp. */
  perDim: Partial<Record<DiseaseDim, number>>;
}

/**
 * Chấm điểm bệnh bằng cách so mô tả người dùng với chunk THEO TỪNG CHIỀU.
 *
 * Đây là chỗ DUY NHẤT khác tài liệu RAG_benhlua.pdf: tài liệu dùng bảng
 * disease_symptoms với positive_weight/negative_weight gán tay (~60 dòng cho 5
 * bệnh), ở đây thay bằng so embedding cùng chiều. Đổi được: không cần bảng enum
 * triệu chứng, không gán trọng số tay. Đổi lại: chunk phải viết đủ phân biệt.
 *
 * KHÔNG dùng $vectorSearch: chỉ có ~25 chunk (5 bệnh × 5 chiều) nên nạp hết vào
 * bộ nhớ rồi tự tính dot product vừa nhanh hơn (không round-trip Atlas cho từng
 * chiều), vừa khỏi phải tạo và bảo trì search index. Chunk đã normalize sẵn nên
 * dot product = cosine.
 */
@Injectable()
export class DimScoringService {
  private readonly logger = new Logger(DimScoringService.name);

  /** Cache chunk theo bệnh/chiều. Chunk là dữ liệu tĩnh (admin sửa mới đổi). */
  private cache: {
    at: number;
    byDisease: Map<string, { name: string; dims: Map<DiseaseDim, number[]> }>;
  } | null = null;

  /** TTL cache 5 phút — admin sửa chunk thì chậm nhất 5 phút là bot dùng bản mới. */
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000;

  constructor(
    @InjectRepository(DiseaseDimChunk)
    private readonly chunksRepository: MongoRepository<DiseaseDimChunk>,
    private readonly embeddingService: EmbeddingService,
  ) {}

  /** Xóa cache — gọi sau khi admin thêm/sửa/xóa chunk để có hiệu lực ngay. */
  invalidateCache(): void {
    this.cache = null;
  }

  /**
   * Chấm điểm toàn bộ bệnh theo slot người dùng đã tả.
   *
   * Cách tính: với mỗi chiều người dùng CÓ nói, ghép các cụm của chiều đó thành
   * một KHỐI LIỀN rồi lấy cosine với chunk cùng chiều của bệnh (vẫn xét thêm từng
   * cụm rời và lấy điểm cao hơn); rồi lấy TRUNG BÌNH ĐỀU TAY qua các chiều đó.
   *
   * ⚠️ HẠN CHẾ ĐÃ ĐO (chưa sửa) — chiều mờ nghĩa dìm chiều đặc trưng:
   * cụm chung chung như "trên lá" cho MỌI bệnh điểm gần bằng nhau nên không mang
   * thông tin phân biệt, nhưng vẫn tính nặng ngang các chiều đặc trưng. Gặp mô tả
   * có một chiều mờ như vậy thì điểm tổng bị kéo về sát nhau và bot phải hỏi thêm.
   *
   * Hướng sửa khi cần: nhân trọng số theo mức chiều đó PHÂN BIỆT được các bệnh.
   * Chưa làm vì hệ quả chỉ là bot hỏi thêm một câu (dè dặt), KHÔNG phải chẩn đoán
   * sai bệnh — xem scripts/_debug-two-fails.ts để đo lại.
   *
   * Vì sao trung bình chứ không tổng: người tả 2 chiều và người tả 4 chiều phải
   * so được với nhau trên cùng thang 0..1, nếu cộng tổng thì tả càng nhiều điểm
   * càng cao bất kể đúng sai. Vì sao chiều không nói thì BỎ QUA chứ không tính 0:
   * không nói không có nghĩa là không có — tính 0 sẽ phạt oan bệnh đúng.
   *
   * Trả về mảng đã sắp theo điểm giảm dần. Rỗng nếu chưa cấu hình embedding,
   * không có chunk, hoặc slot rỗng.
   */
  async scoreDiseases(slots: SymptomSlots): Promise<DiseaseScore[]> {
    const dimsSaid = DISEASE_DIMS.filter((d) => slots[d]?.some((v) => v.trim()));
    if (dimsSaid.length === 0) return [];
    if (!this.embeddingService.enabled) return [];

    const byDisease = await this.loadChunks();
    if (byDisease.size === 0) return [];

    const vectors = await this.embedSlotValues(slots, dimsSaid);
    if (vectors.size === 0) return [];

    const scores: DiseaseScore[] = [];
    for (const [slug, { name, dims }] of byDisease) {
      const perDim: Partial<Record<DiseaseDim, number>> = {};

      for (const dim of dimsSaid) {
        const chunkVec = dims.get(dim);
        if (!chunkVec) continue; // bệnh này không có chunk chiều đó

        // Chấm trên KHỐI LIỀN của cả chiều, không băm nhỏ.
        //
        // Vì sao: chunk trong DB viết cả câu ("màu vàng xám nhạt RỒI khô bạc
        // trắng"), nên so một mảnh hai chữ với cả câu là lệch cỡ. Tệ hơn, mảnh
        // rời mất hết diễn tiến — "màu vàng" trơ trọi khớp Đốm nâu, "xanh xám"
        // trơ trọi khớp Đạo ôn lá, nên Bạc lá thua ở chính chiều nó đặc trưng
        // nhất. Đo trên 8 ca: băm nhỏ 5/8 đúng, giữ khối 8/8
        // (scripts/_measure-slot-nguyen-khoi.ts).
        //
        // `mergeSlots` giữ mỗi chiều đúng MỘT giá trị (lượt sau ghi đè lượt
        // trước) nên ở đây không còn cụm rời nào để xét thêm.
        const khoi = this.gopCum(slots[dim]);
        const qv = khoi ? vectors.get(khoi) : undefined;

        if (qv) perDim[dim] = this.dot(qv, chunkVec);
      }

      const vals = Object.values(perDim);
      if (vals.length === 0) continue;

      scores.push({
        slug,
        name,
        score: vals.reduce((a, b) => a + b, 0) / vals.length,
        perDim,
      });
    }

    return scores.sort((a, b) => b.score - a.score);
  }

  /**
   * Gộp các cụm của MỘT chiều thành một chuỗi liền.
   *
   * Nối bằng ", " chứ không phải khoảng trắng: hai cụm là hai ý rời, dính liền
   * không dấu sẽ thành câu sai ngữ pháp và embedding đọc ra nghĩa khác.
   *
   * `mergeSlots` đã giữ mỗi chiều đúng một phần tử nên hàm này thường chỉ trim
   * một chuỗi; nối nhiều phần tử là đường lùi cho slot cũ hoặc lượt LLM trả về
   * nhiều cụm. Trả chuỗi rỗng khi chiều đó không có gì.
   */
  private gopCum(values: string[] | undefined): string {
    return (values ?? [])
      .map((v) => v.trim())
      .filter(Boolean)
      .join(', ');
  }

  /**
   * Embed lời người dùng ở các chiều cho trước, gom về Map[chuỗi → vector].
   *
   * Embed KHỐI của từng chiều (các cụm nối bằng ", ") vì `scoreDiseases` chấm
   * điểm trên khối — xem `gopCum`.
   *
   * Gộp mọi chiều rồi embed một lượt để chuỗi trùng nhau chỉ tốn một lần gọi API
   * (Set khử trước). Chuỗi nào lỗi thì bỏ RIÊNG nó — chặn cả lượt vì một chuỗi là
   * quá gắt; chỗ gọi tự xử lý việc thiếu vector.
   */
  private async embedSlotValues(
    slots: SymptomSlots,
    dims: readonly DiseaseDim[],
  ): Promise<Map<string, number[]>> {
    const texts = new Set(dims.map((d) => this.gopCum(slots[d])).filter(Boolean));

    const vectors = new Map<string, number[]>();
    for (const text of texts) {
      try {
        const vec = await this.embeddingService.embedQuery(text);
        if (vec.length === EMBEDDING_DIM) vectors.set(text, vec);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Bỏ qua cụm "${text}" vì embedding lỗi: ${msg}`);
      }
    }
    return vectors;
  }

  /**
   * Những chiều mà các bệnh đang cạnh tranh KHÁC NHAU nhiều nhất — dùng để chọn
   * câu hỏi tiếp theo hỏi đúng chỗ đang phân vân.
   *
   * Tương ứng `select_next_question` của tài liệu (mục 20) nhưng đo bằng dữ liệu
   * thay vì cột discrimination_weight gán tay: chiều nào chunk của 2 bệnh đầu
   * cách xa nhau thì hỏi chiều đó tách được chúng.
   *
   * @param topSlugs slug các bệnh đang dẫn đầu (thường 2-3 bệnh)
   * @param skipDims các chiều đã hỏi hoặc đã có đáp án → không hỏi lại
   */
  async rankDiscriminativeDims(
    topSlugs: string[],
    skipDims: DiseaseDim[],
  ): Promise<DiseaseDim[]> {
    const byDisease = await this.loadChunks();
    const candidates = topSlugs
      .map((s) => byDisease.get(s))
      .filter((d): d is { name: string; dims: Map<DiseaseDim, number[]> } => !!d);

    if (candidates.length < 2) {
      // Chưa có 2 ứng viên để so → cứ hỏi theo thứ tự chiều dễ trả lời nhất.
      return DISEASE_DIMS.filter((d) => !skipDims.includes(d));
    }

    const ranked: { dim: DiseaseDim; spread: number }[] = [];
    for (const dim of DISEASE_DIMS) {
      if (skipDims.includes(dim)) continue;

      const vecs = candidates.map((c) => c.dims.get(dim));

      // Có ứng viên thiếu chunk chiều này → hỏi xong cũng không so đủ được, nên
      // xếp CUỐI (spread âm) thay vì loại hẳn: nhánh gọi có thể vẫn cần hỏi vì đây
      // là chiều BẮT BUỘC (xem REQUIRED_DIMS trong diagnosis-flow).
      if (vecs.some((v) => !v)) {
        ranked.push({ dim, spread: -1 });
        continue;
      }

      // spread = 1 - cosine nhỏ nhất giữa các cặp → càng lớn càng tách được bệnh.
      let minCos = 1;
      for (let i = 0; i < vecs.length; i++) {
        for (let j = i + 1; j < vecs.length; j++) {
          minCos = Math.min(minCos, this.dot(vecs[i]!, vecs[j]!));
        }
      }
      ranked.push({ dim, spread: 1 - minCos });
    }

    return ranked.sort((a, b) => b.spread - a.spread).map((r) => r.dim);
  }

  /** Nạp chunk từ DB vào Map[slug → {name, Map[chiều → vector]}], có cache. */
  private async loadChunks(): Promise<
    Map<string, { name: string; dims: Map<DiseaseDim, number[]> }>
  > {
    const now = Date.now();
    if (this.cache && now - this.cache.at < DimScoringService.CACHE_TTL_MS) {
      return this.cache.byDisease;
    }

    const byDisease = new Map<
      string,
      { name: string; dims: Map<DiseaseDim, number[]> }
    >();

    try {
      const chunks = await this.chunksRepository.find({
        where: { isActive: { $ne: false } },
      });

      for (const c of chunks) {
        // Chunk thiếu/lệch số chiều embedding là dữ liệu hỏng → bỏ, đừng để nó
        // làm sai điểm âm thầm.
        if (!Array.isArray(c.embedding) || c.embedding.length !== EMBEDDING_DIM) {
          this.logger.warn(
            `Chunk ${c.diseaseSlug}/${c.chieu} thiếu embedding hợp lệ → bỏ qua`,
          );
          continue;
        }
        if (!byDisease.has(c.diseaseSlug)) {
          byDisease.set(c.diseaseSlug, {
            name: c.diseaseName,
            dims: new Map(),
          });
        }
        byDisease.get(c.diseaseSlug)!.dims.set(c.chieu, c.embedding);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Nạp disease_dim_chunks thất bại: ${msg}`);
      // Không cache kết quả lỗi — lần sau thử lại.
      return byDisease;
    }

    this.cache = { at: now, byDisease };
    return byDisease;
  }

  /** Dot product = cosine vì cả 2 vector đã được L2-normalize khi sinh. */
  private dot(a: number[], b: number[]): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
  }
}
