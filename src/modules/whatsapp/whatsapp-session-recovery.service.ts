import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

@Injectable()
export class WhatsAppSessionRecoveryService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WhatsAppSessionRecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly socketManager: WhatsAppSocketManager,
  ) {
    if (process.env.IS_WORKER_RUNTIME !== 'true') {
      throw new Error('WhatsAppSessionRecoveryService may only run in Worker runtime');
    }
  }

  onApplicationBootstrap(): void {
    // Non-blocking startup recovery so boot never hangs, while waiting boundedly for Redis readiness
    void (async () => {
      if (this.redisService.isWhatsAppQueueEnabled() && !this.redisService.isReady()) {
        await this.redisService.waitUntilReady(10_000);
      }
      await this.recoverActiveSessions();
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Session recovery error';
      this.logger.warn(`Session recovery failed: ${msg}`);
    });
  }

  async recoverActiveSessions(): Promise<{ attempted: number; started: number }> {
    if (!this.redisService.isWhatsAppQueueEnabled() || !this.redisService.isReady()) {
      return { attempted: 0, started: 0 };
    }

    const instances = await this.prisma.whatsappInstance.findMany({
      where: {
        deletedAt: null,
        status: { in: ['AUTHORIZED', 'CONNECTING', 'QR'] },
        tenant: { deletedAt: null, status: 'ACTIVE' },
      },
      select: { id: true, tenantId: true },
    });

    let started = 0;
    for (const inst of instances) {
      try {
        await this.socketManager.startSocket(inst.id, inst.tenantId);
        started += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Recovery start failed';
        this.logger.warn(`Failed recovering session [instanceId=${inst.id}]: ${msg}`);
      }
    }

    return { attempted: instances.length, started };
  }
}
