import { DynamicModule, Module, Provider } from '@nestjs/common';
import { WhatsAppAuthStateService } from './whatsapp-auth-state.service.js';
import { WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { WhatsAppEngineConfig } from './whatsapp-engine.config.js';
import { WhatsAppEventHandler } from './whatsapp-event.handler.js';
import { WhatsAppInstanceLockService } from './whatsapp-instance-lock.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

@Module({})
export class WhatsAppModule {
  static forRoot(): DynamicModule {
    const isWorker = process.env.IS_WORKER_RUNTIME === 'true';

    const providers: Provider[] = [
      WhatsAppEngineConfig,
      WhatsAppAuthStateService,
      WhatsAppInstanceLockService,
      WhatsAppConnectionService,
    ];

    if (isWorker) {
      providers.push(WhatsAppEventHandler, WhatsAppSocketManager);
    }

    return {
      module: WhatsAppModule,
      providers,
      exports: [
        WhatsAppEngineConfig,
        WhatsAppAuthStateService,
        WhatsAppInstanceLockService,
        WhatsAppConnectionService,
        ...(isWorker ? [WhatsAppEventHandler, WhatsAppSocketManager] : []),
      ],
    };
  }
}
