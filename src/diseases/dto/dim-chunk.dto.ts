import { IsString, IsNotEmpty, IsOptional, IsBoolean, IsIn, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { DISEASE_DIMS } from '../entities/disease-dim-chunk.entity';
// `import type` bắt buộc: DiseaseDim là type thuần, mà emitDecoratorMetadata +
// isolatedModules không cho type xuất hiện trong import thường ở chữ ký có decorator.
import type { DiseaseDim } from '../entities/disease-dim-chunk.entity';

/**
 * Tạo/sửa MỘT chunk (một bệnh × một chiều).
 *
 * `content` là dữ liệu QUYẾT ĐỊNH CHẨN ĐOÁN, nên bắt buộc không rỗng: chunk có
 * chiều mà không có nội dung thì DimScoringService bỏ qua chiều đó âm thầm, bệnh
 * bị chấm thiếu chiều mà không ai biết (xem dim-scoring.service.ts).
 */
export class UpsertDimChunkDto {
  @IsIn(DISEASE_DIMS as unknown as string[], {
    message: `chieu phải là một trong: ${DISEASE_DIMS.join(', ')}`,
  })
  chieu: DiseaseDim;

  // Trim TRƯỚC khi validate: không có bước này thì chuỗi toàn khoảng trắng lọt qua
  // @IsNotEmpty, đi tới tận Gemini rồi mới hỏng, trả về 503 khó hiểu thay vì 400.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Nội dung chiều không được để trống' })
  @MaxLength(500, { message: 'Nội dung chiều tối đa 500 ký tự' })
  content: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
