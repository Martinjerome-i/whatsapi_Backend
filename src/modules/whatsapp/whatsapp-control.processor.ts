import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { WhatsAppControlJobData } from './whatsapp-instance.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

@Processor('wa-control', { concurrency: 5 })
export class WhatsAppControlProcessor extends WorkerHost {
  private readonly logger = new Logger(WhatsAppControlProcessor.name);

  constructor(private readonly socketManager: WhatsAppSocketManager) {
    super();
  }

  async process(job: Job<WhatsAppControlJobData>): Promise<void> {
    const { tenantId, instanceId, action, phoneNumber } = job.data;

    if (action === 'start') {
      await this.socketManager.startSocket(instanceId, tenantId, phoneNumber);
      return;
    }

    if (action === 'disconnect') {
      await this.socketManager.disconnectInstance(instanceId);
      return;
    }

    if (action === 'logout') {
      await this.socketManager.logoutInstance(instanceId);
      return;
    }

    this.logger.warn(`Unknown wa-control action: ${String(action)}`);
  }
}
