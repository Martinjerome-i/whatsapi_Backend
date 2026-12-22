import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

@Injectable()
export class WhatsAppConnectionService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly socketManager?: WhatsAppSocketManager,
  ) {}

  isWorkerSocketOwner(): boolean {
    return Boolean(this.socketManager) && process.env.IS_WORKER_RUNTIME === 'true';
  }

  async getInstanceState(instanceId: string, tenantId: string) {
    return this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: {
        id: true,
        tenantId: true,
        instanceCode: true,
        name: true,
        status: true,
        phoneNumber: true,
        lastConnectedAt: true,
        lastDisconnectedAt: true,
      },
    });
  }

  async connectInWorker(instanceId: string, tenantId: string) {
    if (!this.socketManager) {
      throw new Error('Socket management is only available in the Worker runtime');
    }
    return this.socketManager.startSocket(instanceId, tenantId);
  }

  async disconnectInWorker(instanceId: string): Promise<void> {
    if (!this.socketManager) {
      throw new Error('Socket management is only available in the Worker runtime');
    }
    await this.socketManager.disconnectInstance(instanceId);
  }

  async logoutInWorker(instanceId: string): Promise<void> {
    if (!this.socketManager) {
      throw new Error('Socket management is only available in the Worker runtime');
    }
    await this.socketManager.logoutInstance(instanceId);
  }
}
