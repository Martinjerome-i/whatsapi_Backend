import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Global, Module, Provider } from '@nestjs/common';
import { R2StorageService } from './r2-storage.service.js';
import { WhatsAppAuthStateService } from './whatsapp-auth-state.service.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { WhatsAppControlProcessor } from './whatsapp-control.processor.js';
import { WhatsAppEngineConfig } from './whatsapp-engine.config.js';
import { WhatsAppEventHandler } from './whatsapp-event.handler.js';
import { WhatsAppInstanceLockService } from './whatsapp-instance-lock.service.js';
import { WhatsAppInstanceController } from './whatsapp-instance.controller.js';
import { WhatsAppInstanceService } from './whatsapp-instance.service.js';
import { WhatsAppMediaService } from './whatsapp-media.service.js';
import { WhatsAppMessageController } from './whatsapp-message.controller.js';
import { WhatsAppMessageRecoveryService } from './whatsapp-message-recovery.service.js';
import { WhatsAppMessageService } from './whatsapp-message.service.js';
import { WhatsAppSendProcessor } from './whatsapp-send.processor.js';
import { WhatsAppSessionRecoveryService } from './whatsapp-session-recovery.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

@Global()
@Module({})
export class WhatsAppModule {
  static forRoot(): DynamicModule {
    const isWorker = process.env.IS_WORKER_RUNTIME === 'true';
    const queueEnabled =
      process.env.WA_QUEUE_ENABLED === 'true' || process.env.EMAIL_QUEUE_ENABLED === 'true';

    const imports = queueEnabled
      ? [BullModule.registerQueue({ name: 'wa-control' }, { name: 'wa-send' })]
      : [];

    const providers: Provider[] = [
      WhatsAppEngineConfig,
      R2StorageService,
      WhatsAppMediaService,
      WhatsAppAuthStateService,
      WhatsAppInstanceLockService,
      WhatsAppConnectionService,
      WhatsAppInstanceService,
      WhatsAppMessageService,
    ];

    if (isWorker) {
      providers.push(
        WhatsAppEventHandler,
        WhatsAppSocketManager,
        WhatsAppSessionRecoveryService,
        WhatsAppMessageRecoveryService,
      );
      if (queueEnabled) {
        providers.push(WhatsAppControlProcessor, WhatsAppSendProcessor);
      }
    }

    return {
      module: WhatsAppModule,
      imports,
      controllers: [WhatsAppInstanceController, WhatsAppMessageController],
      providers,
      exports: [
        WhatsAppEngineConfig,
        R2StorageService,
        WhatsAppMediaService,
        WhatsAppAuthStateService,
        WhatsAppInstanceLockService,
        WhatsAppConnectionService,
        WhatsAppInstanceService,
        WhatsAppMessageService,
        ...(isWorker
          ? [
              WhatsAppEventHandler,
              WhatsAppSocketManager,
              WhatsAppSessionRecoveryService,
              WhatsAppMessageRecoveryService,
            ]
          : []),
      ],
    };
  }
}
