import {
  Injectable,
  Logger,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import FormData from 'form-data';
import { DiseasesService } from './diseases.service';
import { Disease } from './entities/disease.entity';

// Một dự đoán thô trả về từ ml-service (FastAPI).
interface RawPrediction {
  class: string; // slug, khớp Disease.slug
  label: string; // tên hiển thị
  confidence: number; // 0..1
}

/**
 * Trạng thái do tầng OOD của ml-service quyết định (temperature + energy +
 * feature distance). Xem ml-service/app/ood.py.
 *   KNOWN_DISEASE         - cả 3 tín hiệu đồng ý, được phép kết luận + gợi ý thuốc.
 *   NEED_MORE_INFORMATION - vùng xám: model phân vân giữa 2 bệnh hoặc 1 tín hiệu
 *                           vượt ngưỡng. Nêu bệnh nghi ngờ nhưng KHÔNG gợi ý thuốc.
 *   UNKNOWN_DISEASE       - ảnh ngoài phân phối, không kết luận gì.
 */
export type PredictStatus =
  | 'KNOWN_DISEASE'
  | 'NEED_MORE_INFORMATION'
  | 'UNKNOWN_DISEASE';

// Chi tiết điểm OOD — giữ để log/hiển thị khi cần giải thích quyết định.
export interface OodInfo {
  energy_score: number;
  energy_threshold: number;
  energy_is_ood: boolean;
  feature_distance: number;
  distance_threshold: number;
  distance_is_ood: boolean;
  top_prob_calibrated: number;
  margin: number;
}

interface MlPredictResponse {
  status: PredictStatus;
  message: string;
  predictions: RawPrediction[];
  // null khi status = UNKNOWN_DISEASE (top-1 lúc đó vô nghĩa).
  top: RawPrediction | null;
  ood: OodInfo | null;
}

// Một dự đoán đã được "làm giàu" bằng thông tin bệnh trong DB (nếu khớp slug).
export interface EnrichedPrediction extends RawPrediction {
  // Thông tin bệnh trong DB nếu tìm thấy theo slug; null nếu model nhận ra class
  // nhưng DB chưa có bản ghi tương ứng.
  disease: Disease | null;
}

export interface PredictResult {
  status: PredictStatus;
  // Câu trả lời sẵn từ ml-service; chatbot có thể dùng hoặc tự soạn lại.
  message: string;
  predictions: EnrichedPrediction[];
  // null khi UNKNOWN_DISEASE — buộc nơi gọi phải xử lý trường hợp không kết luận.
  top: EnrichedPrediction | null;
  ood: OodInfo | null;
}

@Injectable()
export class DiseasePredictionService {
  private readonly logger = new Logger(DiseasePredictionService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly diseasesService: DiseasesService,
  ) {}

  /**
   * Gửi ảnh lá lúa sang ml-service để dự đoán, rồi map mỗi class (slug) với bản
   * ghi Disease trong MongoDB để FE có sẵn mô tả + thuốc gợi ý.
   */
  async predict(file: Express.Multer.File): Promise<PredictResult> {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Thiếu file ảnh');
    }

    const baseUrl = this.configService.get<string>('ML_SERVICE_URL');
    if (!baseUrl) {
      this.logger.error('Thiếu ML_SERVICE_URL trong .env');
      throw new ServiceUnavailableException('Dịch vụ dự đoán chưa được cấu hình');
    }

    const form = new FormData();
    form.append('file', file.buffer, {
      filename: file.originalname || 'leaf.jpg',
      contentType: file.mimetype,
    });

    let data: MlPredictResponse;
    try {
      const res = await firstValueFrom(
        this.httpService.post<MlPredictResponse>(`${baseUrl}/predict`, form, {
          headers: form.getHeaders(),
          maxBodyLength: Infinity,
          timeout: 30_000,
        }),
      );
      data = res.data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Gọi ml-service thất bại: ${msg}`);
      throw new ServiceUnavailableException(
        'Không kết nối được dịch vụ dự đoán bệnh',
      );
    }

    const predictions = await this.enrichAll(data.predictions);

    // Ảnh ngoài phân phối: top-1 không có ý nghĩa nên không trả về, tránh nơi
    // gọi lỡ dùng nó để tra thuốc.
    const top =
      data.status === 'UNKNOWN_DISEASE' ? null : (predictions[0] ?? null);

    return {
      // ml-service cũ (chưa có tầng OOD) không trả status -> coi như kết luận được.
      status: data.status ?? 'KNOWN_DISEASE',
      message: data.message ?? '',
      predictions,
      top,
      ood: data.ood ?? null,
    };
  }

  /** Map từng dự đoán với Disease theo slug. Bỏ qua bệnh không tìm thấy (disease=null). */
  private async enrichAll(raw: RawPrediction[]): Promise<EnrichedPrediction[]> {
    return Promise.all(
      raw.map(async (p) => ({
        ...p,
        disease: await this.findDiseaseBySlug(p.class),
      })),
    );
  }

  /** Tìm Disease theo slug; trả null nếu DB chưa có (không ném lỗi). */
  private async findDiseaseBySlug(slug: string): Promise<Disease | null> {
    try {
      return await this.diseasesService.findBySlugPublic(slug);
    } catch {
      return null;
    }
  }
}
