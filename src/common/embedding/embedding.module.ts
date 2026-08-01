import { Global, Module } from '@nestjs/common';
import { EmbeddingService } from './embedding.service';
import { GeminiKeysService } from '../gemini/gemini-keys.service';

// Global: cả DiseasesService (sinh embedding khi CRUD) lẫn ChatbotService
// (embedding câu hỏi) đều dùng chung, khỏi import lặp ở mỗi module.
//
// GeminiKeysService (kho API key, tự đổi key khi hết quota) đặt chung ở đây vì
// cùng phạm vi dùng: embedding và chatbot gọi Gemini bằng cùng một bộ key.
@Global()
@Module({
  providers: [GeminiKeysService, EmbeddingService],
  exports: [GeminiKeysService, EmbeddingService],
})
export class EmbeddingModule {}
