import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HttpModule } from '@nestjs/axios';
import { DiseasesService } from './diseases.service';
import { DiseasePredictionService } from './disease-prediction.service';
import { DimScoringService } from './dim-scoring.service';
import { DimChunksService } from './dim-chunks.service';
import { DiseasesController } from './diseases.controller';
import { DimChunksController } from './dim-chunks.controller';
import { Disease } from './entities/disease.entity';
import { DiseaseDimChunk } from './entities/disease-dim-chunk.entity';
import { ProductsModule } from '../products/products.module';

@Module({
  // ProductsModule để dùng ProductsService.reEmbed khi liên kết bệnh-thuốc đổi.
  // HttpModule để gọi ml-service (FastAPI) dự đoán bệnh từ ảnh.
  imports: [
    TypeOrmModule.forFeature([Disease, DiseaseDimChunk]),
    ProductsModule,
    HttpModule,
  ],
  controllers: [DiseasesController, DimChunksController],
  providers: [
    DiseasesService,
    DiseasePredictionService,
    DimScoringService,
    DimChunksService,
  ],
  // DiseasePredictionService export để ChatbotModule tái dùng (nhánh gửi ảnh trong chatbot).
  // DimScoringService export để ChatbotModule chấm điểm bệnh theo chiều triệu chứng.
  exports: [DiseasesService, DiseasePredictionService, DimScoringService],
})
export class DiseasesModule {}
