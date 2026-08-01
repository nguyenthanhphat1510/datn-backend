import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { DimChunksService } from './dim-chunks.service';
import { UpsertDimChunkDto } from './dto/dim-chunk.dto';
import { Public } from '../auth/decorators/public.decorator';
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { Roles } from '../auth/decorators/roles.decorator';
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { UserRole } from '../users/entities/user.entity';
// ^ Giữ import để dễ revert khi bật lại @Roles(UserRole.ADMIN).

/**
 * Quản lý chunk theo chiều của bệnh.
 *
 * Prefix RIÊNG (`/disease-dims`) chứ không lồng trong `DiseasesController`: ở đó
 * đã có route `GET /diseases/:id`, nên `GET /diseases/dims` sẽ bị nuốt thành id
 * = "dims". Tách controller là cách chắc chắn nhất, khỏi phụ thuộc thứ tự khai báo.
 */
@Controller('disease-dims')
export class DimChunksController {
  constructor(private readonly dimChunksService: DimChunksService) {}

  /**
   * GET /disease-dims
   * Mọi bệnh kèm 5 chiều + danh sách chiều còn thiếu — trang tổng quan admin.
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @Get()
  findAll() {
    return this.dimChunksService.findAllGrouped();
  }

  /**
   * POST /disease-dims/re-embed-missing
   * Sinh lại vector cho mọi chunk đang thiếu/hỏng vector.
   * Khai báo TRƯỚC `:slug` để không bị nuốt thành slug = "re-embed-missing".
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @Post('re-embed-missing')
  @HttpCode(HttpStatus.OK)
  reEmbedMissing() {
    return this.dimChunksService.reEmbedMissing();
  }

  /**
   * PATCH /disease-dims/chunk/:id/re-embed
   * Sinh lại vector cho 1 chunk từ content đang có.
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @Patch('chunk/:id/re-embed')
  reEmbed(@Param('id') id: string) {
    return this.dimChunksService.reEmbed(id);
  }

  /**
   * PATCH /disease-dims/chunk/:id/active
   * Bật/tắt một chiều (tắt = không tham gia chấm điểm).
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @Patch('chunk/:id/active')
  setActive(@Param('id') id: string, @Body('isActive') isActive: boolean) {
    return this.dimChunksService.setActive(id, isActive);
  }

  /**
   * DELETE /disease-dims/chunk/:id
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @HttpCode(HttpStatus.OK)
  @Delete('chunk/:id')
  remove(@Param('id') id: string) {
    return this.dimChunksService.remove(id);
  }

  /**
   * GET /disease-dims/:slug
   * 5 chiều của một bệnh (chiều chưa có thì trả null) — cho tab trong chi tiết bệnh.
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @Get(':slug')
  findByDisease(@Param('slug') slug: string) {
    return this.dimChunksService.findByDiseaseSlug(slug);
  }

  /**
   * PUT /disease-dims/:slug
   * Tạo/ghi đè chunk của (bệnh, chiều) — luôn sinh lại vector.
   * PUT vì thao tác là upsert bất biến (gửi 2 lần cho kết quả như 1 lần).
   */
  // TODO: bật lại @Roles(UserRole.ADMIN) khi cô yêu cầu phân quyền
  @Public()
  @Put(':slug')
  upsert(@Param('slug') slug: string, @Body() dto: UpsertDimChunkDto) {
    return this.dimChunksService.upsert(slug, dto);
  }
}
