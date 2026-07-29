import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsBoolean,
  IsArray,
  IsMongoId,
  IsObject,
  MinLength,
  MaxLength,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Đặc trưng nhận dạng rút gọn (3 chiều + giai đoạn) để chatbot hiển thị thẻ cho
 * người dùng đối chiếu. viTri/hinhDang/mauSac được chatbot ghép thành query khi
 * người dùng bấm thẻ (xem ChatbotService.toDiseaseChoices) — giaiDoan CHỈ hiển thị.
 */
export class KeyFeaturesDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  viTri?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  hinhDang?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  mauSac?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  giaiDoan?: string;
}

export class CreateDiseaseDto {
  @IsString()
  @IsNotEmpty({ message: 'Tên bệnh không được để trống' })
  @MinLength(1)
  @MaxLength(100, { message: 'Tên bệnh tối đa 100 ký tự' })
  name: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9-]+$/, {
    message: 'Slug chỉ chứa chữ thường, số và dấu gạch ngang',
  })
  @MaxLength(120)
  slug?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  symptoms?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsArray()
  @IsMongoId({ each: true, message: 'recommendedProductIds phải là danh sách ID hợp lệ' })
  recommendedProductIds?: string[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => KeyFeaturesDto)
  keyFeatures?: KeyFeaturesDto;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
