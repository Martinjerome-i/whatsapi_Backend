import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Global, Module, Provider } from '@nestjs/common';
import { EmailOutboxService } from './email-outbox.service.js';
import { EmailController } from './email.controller.js';
import { EmailProcessor } from './email.processor.js';
import { EmailService } from './email.service.js';

@Global()
@Module({})
export class EmailModule {
  static forRoot(): DynamicModule {
    const queueEnabled = process.env.EMAIL_QUEUE_ENABLED === 'true';
    const isWorker = process.env.IS_WORKER_RUNTIME === 'true';

    const imports = queueEnabled ? [BullModule.registerQueue({ name: 'email' })] : [];
    const providers: Provider[] = [EmailOutboxService, EmailService];

    // Only the Worker runtime processes BullMQ jobs; API runtime only enqueues
    if (queueEnabled && isWorker) {
      providers.push(EmailProcessor);
    }

    return {
      module: EmailModule,
      imports,
      controllers: [EmailController],
      providers,
      exports: [EmailService, EmailOutboxService],
    };
  }
}
