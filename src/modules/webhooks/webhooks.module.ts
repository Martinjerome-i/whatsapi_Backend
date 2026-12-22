import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Global, Module, Provider } from '@nestjs/common';
import { WebhookController } from './webhook.controller.js';
import { WebhookProcessor } from './webhook.processor.js';
import { WebhookService } from './webhook.service.js';

@Global()
@Module({})
export class WebhooksModule {
  static forRoot(): DynamicModule {
    const isWorker = process.env.IS_WORKER_RUNTIME === 'true';
    const queueEnabled =
      process.env.WA_QUEUE_ENABLED === 'true' || process.env.EMAIL_QUEUE_ENABLED === 'true';

    const imports = queueEnabled ? [BullModule.registerQueue({ name: 'wa-webhook' })] : [];
    const providers: Provider[] = [WebhookService];

    if (isWorker && queueEnabled) {
      providers.push(WebhookProcessor);
    }

    return {
      module: WebhooksModule,
      imports,
      controllers: [WebhookController],
      providers,
      exports: [WebhookService],
    };
  }
}
