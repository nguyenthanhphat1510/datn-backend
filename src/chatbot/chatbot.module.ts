import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatbotController } from './chatbot.controller';
import { ChatbotService } from './chatbot.service';
import { Disease } from '../diseases/entities/disease.entity';
import { DiseaseDimChunk } from '../diseases/entities/disease-dim-chunk.entity';
import { Product } from '../products/entities/product.entity';
import { TechniquesModule } from '../techniques/techniques.module';
import { DiseasesModule } from '../diseases/diseases.module';

@Module({
  imports: [
    // DiseaseDimChunk: chunk triệu chứng theo chiều, dùng cho chấm điểm slot-filling
    // ở nhánh trieu_chung (seed bằng scripts/seed-disease-dim-chunks.ts).
    TypeOrmModule.forFeature([Disease, DiseaseDimChunk, Product]),
    // Cung cấp TechniquesService cho nhánh ky_thuat (RAG trên tài liệu kỹ thuật).
    TechniquesModule,
    // Cung cấp DiseasePredictionService cho nhánh gửi ảnh (dự đoán bệnh từ ảnh).
    DiseasesModule,
  ],
  controllers: [ChatbotController],
  providers: [ChatbotService],
})
export class ChatbotModule {}
