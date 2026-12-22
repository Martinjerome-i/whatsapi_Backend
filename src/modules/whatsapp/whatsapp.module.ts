import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Module, Provider } from '@nestjs/common';
import { WhatsAppAuthStateService } from './whatsapp-auth-state.service.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { WhatsAppControlProcessor } from './whatsapp-control.processor.js';
import { WhatsAppEngineConfig } from './whatsapp-engine.config.js';
import { WhatsAppEventHandler } from './whatsapp-event.handler.js';
import { WhatsAppInstanceLockService } from './whatsapp-instance-lock.service.js';
import { WhatsAppInstanceController } from './whatsapp-instance.controller.js';
import { WhatsAppInstanceService } from './whatsapp-instance.service.js';
import { WhatsAppSessionRecoveryService } from './whatsapp-session-recovery.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

@Module({})
export class WhatsAppModule {
  static forRoot(): DynamicModule {
    const isWorker = process.env.IS_WORKER_RUNTIME === 'true';
    const queueEnabled = process.env.EMAIL_QUEUE_ENABLED === 'true';

    const imports = queueEnabled ? [BullModule.registerQueue({ name: 'wa-control' })] : [];

    const providers: Provider[] = [
      WhatsAppEngineConfig,
      WhatsAppAuthStateService,
      WhatsAppInstanceLockService,
      WhatsAppConnectionService,
      WhatsAppInstanceService,
    ];

    if (isWorker) {
      providers.push(
        WhatsAppEventHandler,
        WhatsAppSocketManager,
        WhatsAppSessionRecoveryService,
      );
      if (queueEnabled) {
        providers.push(WhatsAppControlProcessor);
      }
    }

    return {
      module: WhatsAppModule,
      imports,
      controllers: [WhatsAppInstanceController],
      providers,
      exports: [
        WhatsAppEngineConfig,
        WhatsAppAuthStateService,
        WhatsAppInstanceLockService,
        WhatsAppConnectionService,
        WhatsAppInstanceService,
        ...(isWorker
          ? [WhatsAppEventHandler, WhatsAppSocketManager, WhatsAppSessionRecoveryService]
          : []),
      ],
    };
  }
}
