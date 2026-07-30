import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsIn,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Các CHIỀU triệu chứng đã trích được từ mô tả người dùng (nhánh trieu_chung).
 *
 * Vì sao tách 5 chiều thay vì để nguyên câu: điểm cosine của cả câu KHÔNG phản ánh
 * mô tả kỹ hay sơ — đo được "lúa bị đốm nâu" (0 triệu chứng) đạt 0.9103 còn "vết
 * hình thoi tâm xám viền nâu" (chi tiết) chỉ 0.8899. Đếm số chiều có nội dung thì
 * đo được ĐỘ ĐẦY ĐỦ của mô tả, độc lập với độ giống.
 *
 * Whitelist đúng 5 khóa (class-validator loại field lạ khi bật whitelist) — không
 * để FE bơm khóa tùy ý vào rồi lọt xuống khâu embedding.
 */
export class SymptomSlotsDto {
  @ApiProperty({ required: false, example: 'phiến lá' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  viTri?: string;

  @ApiProperty({ required: false, example: 'viền nâu, tâm xám trắng' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  mauSac?: string;

  @ApiProperty({ required: false, example: 'hình thoi' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  hinhDang?: string;

  @ApiProperty({ required: false, example: 'nhiều vết dính lại thành mảng' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  phanBo?: string;

  @ApiProperty({ required: false, example: 'lúa đang đẻ nhánh, lan nhanh' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  dienTien?: string;
}

/** Một tin nhắn trong lịch sử hội thoại do frontend gửi lên. */
export class ChatMessageDto {
  @ApiProperty({
    enum: ['user', 'assistant'],
    example: 'user',
    description: 'Vai trò: "user" là người dùng, "assistant" là bot',
  })
  @IsIn(['user', 'assistant'], {
    message: 'role chỉ được là "user" hoặc "assistant"',
  })
  role: 'user' | 'assistant';

  @ApiProperty({
    example: 'Lúa của tôi bị vàng lá, nên làm gì?',
    description: 'Nội dung tin nhắn',
  })
  @IsString()
  @IsNotEmpty({ message: 'content không được để trống' })
  @MaxLength(4000, { message: 'content tối đa 4000 ký tự' })
  content: string;

  @ApiProperty({
    required: false,
    example: true,
    description:
      'Chỉ có ở tin assistant: tin này ĐÃ CHỐT được bệnh (có thẻ chẩn đoán). ' +
      'Backend dùng làm RANH GIỚI ca chẩn đoán — chốt xong là ca đó kết thúc, ' +
      'các mô tả trước đó không được gộp vào lượt sau nữa.',
  })
  @IsOptional()
  @IsBoolean()
  daChotBenh?: boolean;

  @ApiProperty({
    required: false,
    example: 'trieu_chung',
    description:
      'Nhánh xử lý của lượt này (intent backend đã phân loại), do FE gửi lại. ' +
      'Nhánh trieu_chung dùng để CHỈ gộp các mô tả triệu chứng khi chẩn đoán — ' +
      'câu hỏi giá thuốc / kỹ thuật xen giữa không lọt vào câu tìm bệnh.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  intent?: string;

  @ApiProperty({
    required: false,
    type: SymptomSlotsDto,
    description:
      'Chỉ có ở tin assistant thuộc nhánh trieu_chung: các CHIỀU triệu chứng đã ' +
      'thu được tới lượt đó, do backend trả về và FE gửi lại nguyên vẹn. Nhờ vậy ' +
      'lượt sau LLM chỉ cần trích chiều MỚI từ câu trả lời ngắn ("trắng bạc") mà ' +
      'không mất các chiều đã tả trước — giữ đúng thiết kế stateless (backend ' +
      'không lưu phiên chẩn đoán).',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => SymptomSlotsDto)
  slots?: SymptomSlotsDto;
}

export class ChatDto {
  @ApiProperty({
    type: [ChatMessageDto],
    description:
      'Toàn bộ lịch sử hội thoại (kể cả câu hỏi mới nhất ở cuối mảng). Backend không lưu, frontend gửi lại mỗi lần.',
  })
  @IsArray()
  @ArrayNotEmpty({ message: 'messages không được rỗng' })
  @ArrayMaxSize(30, { message: 'messages tối đa 30 tin nhắn' })
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages: ChatMessageDto[];

  @ApiProperty({
    type: [String],
    required: false,
    description:
      'ID các sản phẩm đang hiển thị mà FE gửi kèm để bot SO SÁNH (nhánh so_sanh). Bỏ trống nếu không có.',
    example: ['665f1a2b3c4d5e6f7a8b9c0d'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10, { message: 'comparedProductIds tối đa 10 sản phẩm' })
  @IsMongoId({ each: true, message: 'comparedProductIds phải là danh sách ID hợp lệ' })
  comparedProductIds?: string[];
}
