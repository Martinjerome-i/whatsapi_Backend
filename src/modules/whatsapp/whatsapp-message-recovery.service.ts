import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { MessageType } from '@prisma/client';
import type { Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WhatsAppSendJobData } from './whatsapp-message.service.js';

export interface MessageRecoveryResult {
  attempted: number;
  recovered: number;
  skipped: number;
  failed: number;
  redisUnavailable: boolean;
}

interface RecoverableMessageRow {
  id: string;
  tenantId: string;
  instanceId: string;
  messageType: MessageType;
}

@Injectable()
export class WhatsAppMessageRecoveryService {
  private readonly logger = new Logger(WhatsAppMessageRecoveryService.name);
  private totalRecovered = 0;
  private totalFailed = 0;
  private lastRunAt: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    @Optional() @InjectQueue('wa-send') private readonly sendQueue?: Queue,
  ) {
    if (process.env.IS_WORKER_RUNTIME !== 'true') {
      throw new Error(
        'WhatsAppMessageRecoveryService may only be instantiated in the Worker runtime',
      );
    }
  }

  getMetrics() {
    return {
      totalRecovered: this.totalRecovered,
      totalFailed: this.totalFailed,
      lastRunAt: this.lastRunAt,
    };
  }

  async recoverPendingMessages(limit = 25): Promise<MessageRecoveryResult> {
    this.lastRunAt = new Date().toISOString();

    if (!this.redisService.isWhatsAppQueueEnabled() || !this.sendQueue || !this.redisService.isReady()) {
      return {
        attempted: 0,
        recovered: 0,
        skipped: 0,
        failed: 0,
        redisUnavailable: true,
      };
    }

    const boundedLimit = Math.min(Math.max(limit, 1), 100);
    const now = new Date();
    let recovered = 0;
    let skipped = 0;
    let failed = 0;

    // Hold row-level FOR UPDATE SKIP LOCKED while checking & enqueueing so
    // concurrent recovery workers cannot process the same QUEUED message.
    const attempted = await this.prisma.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<RecoverableMessageRow[]>`
        SELECT m."id", m."tenantId", m."instanceId", m."messageType"
        FROM "Message" m
        INNER JOIN "WhatsappInstance" wi ON wi."id" = m."instanceId" AND wi."tenantId" = m."tenantId"
        INNER JOIN "Tenant" t ON t."id" = m."tenantId"
        WHERE m."direction" = 'OUTBOUND'
          AND m."status" = 'QUEUED'
          AND (m."scheduledAt" IS NULL OR m."scheduledAt" <= ${now})
          AND wi."deletedAt" IS NULL
          AND wi."status" = 'AUTHORIZED'
          AND t."deletedAt" IS NULL
          AND t."status" = 'ACTIVE'
        ORDER BY m."createdAt" ASC
        LIMIT ${boundedLimit}
        FOR UPDATE OF m SKIP LOCKED
      `;

      for (const row of candidates) {
        try {
          if (typeof this.sendQueue?.getJob === 'function') {
            const existingJob = await this.sendQueue.getJob(row.id);
            if (existingJob) {
              skipped += 1;
              continue;
            }
          }

          const jobName = row.messageType === 'TEXT' ? 'send-text' : 'send-media';
          await this.sendQueue!.add(
            jobName,
            {
              tenantId: row.tenantId,
              instanceId: row.instanceId,
              messageId: row.id,
            } satisfies WhatsAppSendJobData,
            {
              jobId: row.id,
              attempts: 5,
              backoff: { type: 'exponential', delay: 3000 },
              removeOnComplete: { count: 200 },
              removeOnFail: { count: 500 },
            },
          );
          recovered += 1;
          this.totalRecovered += 1;
        } catch (err) {
          failed += 1;
          this.totalFailed += 1;
          const msg = err instanceof Error ? err.message : 'Recovery enqueue failed';
          this.logger.warn(`Failed recovering outbound message [${row.id}]: ${msg}`);
        }
      }

      return candidates.length;
    });

    if (recovered > 0) {
      this.logger.log(
        `Recovered ${recovered} durable outbound WhatsApp message(s) into wa-send (skipped=${skipped}, failed=${failed})`,
      );
    }

    return {
      attempted,
      recovered,
      skipped,
      failed,
      redisUnavailable: false,
    };
  }
}
