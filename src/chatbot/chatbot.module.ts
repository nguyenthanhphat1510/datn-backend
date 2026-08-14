import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatbotController } from './chatbot.controller';
import { ChatbotService } from './chatbot.service';
import { Disease } from '../diseases/entities/disease.entity';
import { Product } from '../products/entities/product.entity';
import { TechniquesModule } from '../techniques/techniques.module';
import { DiseasesModule } from '../diseases/diseases.module';
import { ProductsModule } from '../products/products.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Disease, Product]),
    // Cung cấp TechniquesService cho nhánh ky_thuat (RAG trên tài liệu kỹ thuật).
    TechniquesModule,
    // Cung cấp DiseasePredictionService cho nhánh gửi ảnh (dự đoán bệnh từ ảnh).
    DiseasesModule,
    // Cung cấp ProductsService.searchRelevant cho nhánh san_pham. IMPORT module
    // chứ không thêm ProductsService vào providers — thêm vào providers sẽ tạo
    // instance THỨ HAI, chạy vẫn được nhưng service bị nhân đôi.
    ProductsModule,
  ],
  controllers: [ChatbotController],
  providers: [ChatbotService],
})
export class ChatbotModule {}
