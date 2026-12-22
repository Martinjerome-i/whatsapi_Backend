import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { MessageStatus, MessageType, Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { randomInt } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { SendMessageDto } from './dto/send-message.dto.js';
import { R2StorageService } from './r2-storage.service.js';
import { WhatsAppMediaService } from './whatsapp-media.service.js';

export interface WhatsAppSendJobData {
  tenantId: string;
  instanceId: string;
  messageId: string;
}

const RESERVE_PACE_SLOT_LUA = `
local prev = tonumber(redis.call('GET', KEYS[1]) or '0')
local now = tonumber(ARGV[1])
local stagger = tonumber(ARGV[2])
local sendAt = now
if prev > now then
  sendAt = prev
end
local nextSlot = sendAt + stagger
local ttl = (nextSlot - now) + 60000
redis.call('SET', KEYS[1], tostring(nextSlot), 'PX', tostring(ttl))
return sendAt - now
`;

@Injectable()
export class WhatsAppMessageService {
  private readonly logger = new Logger(WhatsAppMessageService.name);
  readonly maxSendAttempts = 5;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly r2Storage: R2StorageService,
    private readonly mediaService: WhatsAppMediaService,
    @Optional() @InjectQueue('wa-send') private readonly sendQueue?: Queue,
  ) {}

  normalizeRemoteJid(to: string): string {
    const trimmed = to.trim();
    if (trimmed.includes('@')) {
      return trimmed.slice(0, 128);
    }
    const digits = trimmed.replace(/\D/g, '');
    return `${digits}@s.whatsapp.net`.slice(0, 128);
  }

  /**
   * Computes the daily allowance window date using a 09:00 UTC boundary.
   * Before 09:00 UTC belongs to the previous day's 09:00 window.
   */
  getUsageWindowDate(now: Date = new Date(), resetHourUtc = 9): Date {
    const shifted = new Date(now.getTime() - resetHourUtc * 60 * 60 * 1000);
    return new Date(
      Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()),
    );
  }

  async reservePacingDelayMs(
    instanceId: string,
    minDelaySec: number,
    maxDelaySec: number,
  ): Promise<number> {
    const client = this.redisService.getClient();
    if (!client || !this.redisService.isReady()) {
      return 0;
    }

    const minMs = Math.max(1, minDelaySec) * 1000;
    const maxMs = Math.max(minMs, maxDelaySec * 1000);
    const staggerMs = randomInt(minMs, maxMs + 1);
    const nowMs = Date.now();
    const key = `wa:pace:instance:${instanceId}`;

    try {
      const delayMs = await client.eval(
        RESERVE_PACE_SLOT_LUA,
        1,
        key,
        String(nowMs),
        String(staggerMs),
      );
      return Math.max(0, Number(delayMs) || 0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Redis pacing error';
      this.logger.warn(`Pacing reservation failed [instanceId=${instanceId}]: ${msg}`);
      return 0;
    }
  }

  async enqueueTextMessage(
    tenantId: string,
    instanceId: string,
    dto: SendMessageDto,
  ) {
    const remoteJid = this.normalizeRemoteJid(dto.to);
    const idempotencyKey = dto.idempotencyKey?.trim() || null;
    const usageDate = this.getUsageWindowDate(new Date());

    let txResult: {
      message: {
        id: string;
        tenantId: string;
        instanceId: string;
        remoteJid: string;
        status: MessageStatus;
        idempotencyKey: string | null;
        scheduledAt: Date | null;
        createdAt: Date;
      };
      deduplicated: boolean;
      minDelaySec: number;
      maxDelaySec: number;
    };

    try {
      txResult = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "WhatsappInstance" WHERE id = ${instanceId}::uuid AND "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL FOR UPDATE`;

        const instance = await tx.whatsappInstance.findFirst({
          where: { id: instanceId, tenantId, deletedAt: null },
          select: {
            id: true,
            status: true,
            dailyLimit: true,
            minDelaySec: true,
            maxDelaySec: true,
          },
        });

        if (!instance) {
          throw new NotFoundException('WhatsApp instance not found');
        }

        if (idempotencyKey) {
          const existing = await tx.message.findUnique({
            where: {
              instanceId_idempotencyKey: {
                instanceId,
                idempotencyKey,
              },
            },
            select: {
              id: true,
              tenantId: true,
              instanceId: true,
              remoteJid: true,
              status: true,
              idempotencyKey: true,
              scheduledAt: true,
              createdAt: true,
            },
          });

          if (existing) {
            return {
              message: existing,
              deduplicated: true,
              minDelaySec: instance.minDelaySec,
              maxDelaySec: instance.maxDelaySec,
            };
          }
        }

        if (instance.status !== 'AUTHORIZED') {
          throw new ConflictException('WhatsApp instance is not authorized');
        }

        // Ensure UsageRecord exists, then atomically increment only if below dailyLimit
        await tx.usageRecord.upsert({
          where: { instanceId_usageDate: { instanceId, usageDate } },
          update: {},
          create: { tenantId, instanceId, usageDate, messagesSent: 0 },
        });

        const reserved = await tx.usageRecord.updateMany({
          where: {
            instanceId,
            usageDate,
            messagesSent: { lt: instance.dailyLimit },
          },
          data: {
            messagesSent: { increment: 1 },
          },
        });

        if (reserved.count !== 1) {
          throw new HttpException(
            'Daily message limit reached for this instance. Allowance resets at 09:00 UTC.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }

        const created = await tx.message.create({
          data: {
            tenantId,
            instanceId,
            direction: 'OUTBOUND',
            remoteJid,
            messageType: 'TEXT',
            body: dto.body,
            status: 'QUEUED',
            idempotencyKey,
            scheduledAt: new Date(),
          },
          select: {
            id: true,
            tenantId: true,
            instanceId: true,
            remoteJid: true,
            status: true,
            idempotencyKey: true,
            scheduledAt: true,
            createdAt: true,
          },
        });

        await tx.messageStatusHistory.create({
          data: {
            tenantId,
            messageId: created.id,
            previousStatus: null,
            newStatus: 'QUEUED',
            source: 'api_enqueue',
          },
        });

        return {
          message: created,
          deduplicated: false,
          minDelaySec: instance.minDelaySec,
          maxDelaySec: instance.maxDelaySec,
        };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && idempotencyKey) {
        const existing = await this.prisma.message.findUnique({
          where: { instanceId_idempotencyKey: { instanceId, idempotencyKey } },
          select: {
            id: true,
            tenantId: true,
            instanceId: true,
            remoteJid: true,
            status: true,
            idempotencyKey: true,
            scheduledAt: true,
            createdAt: true,
          },
        });
        if (existing) {
          return {
            message: existing,
            deduplicated: true,
            queued: false,
            queueUnavailable: false,
            delayMs: 0,
          };
        }
      }
      throw err;
    }

    if (txResult.deduplicated) {
      return {
        message: txResult.message,
        deduplicated: true,
        queued: false,
        queueUnavailable: false,
        delayMs: 0,
      };
    }

    const queueEnabled = this.redisService.isWhatsAppQueueEnabled();
    if (!queueEnabled || !this.sendQueue || !this.redisService.isReady()) {
      return {
        message: txResult.message,
        deduplicated: false,
        queued: false,
        queueUnavailable: true,
        delayMs: 0,
      };
    }

    const delayMs = await this.reservePacingDelayMs(
      instanceId,
      txResult.minDelaySec,
      txResult.maxDelaySec,
    );

    if (delayMs > 0) {
      await this.prisma.message.updateMany({
        where: { id: txResult.message.id, tenantId },
        data: { scheduledAt: new Date(Date.now() + delayMs) },
      });
    }

    try {
      await this.sendQueue.add(
        'send-text',
        {
          tenantId,
          instanceId,
          messageId: txResult.message.id,
        } satisfies WhatsAppSendJobData,
        {
          jobId: txResult.message.id,
          delay: delayMs,
          attempts: this.maxSendAttempts,
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 500 },
        },
      );

      return {
        message: txResult.message,
        deduplicated: false,
        queued: true,
        queueUnavailable: false,
        delayMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'BullMQ enqueue failed';
      this.logger.warn(`Failed to enqueue wa-send [${txResult.message.id}]: ${msg}`);
      return {
        message: txResult.message,
        deduplicated: false,
        queued: false,
        queueUnavailable: true,
        delayMs: 0,
      };
    }
  }

  async listMessages(
    tenantId: string,
    instanceId: string,
    options: { limit?: number; status?: MessageStatus } = {},
  ) {
    const inst = await this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!inst) {
      throw new NotFoundException('WhatsApp instance not found');
    }

    const take = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const messages = await this.prisma.message.findMany({
      where: {
        tenantId,
        instanceId,
        ...(options.status ? { status: options.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        direction: true,
        remoteJid: true,
        remoteName: true,
        messageType: true,
        body: true,
        status: true,
        externalMessageId: true,
        idempotencyKey: true,
        attempts: true,
        scheduledAt: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        receivedAt: true,
        errorMessage: true,
        createdAt: true,
      },
    });

    return { messages };
  }

  async getMessage(tenantId: string, instanceId: string, messageId: string) {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, instanceId, tenantId },
      include: {
        statusHistory: {
          orderBy: { occurredAt: 'asc' },
        },
      },
    });

    if (!message) {
      throw new NotFoundException('Message not found');
    }

    return { message };
  }

  async enqueueMediaMessage(
    tenantId: string,
    instanceId: string,
    params: {
      to: string;
      caption?: string;
      idempotencyKey?: string;
      buffer?: Buffer;
      fileBase64?: string;
      mediaKey?: string;
      mimeType: string;
      fileName?: string;
    },
  ) {
    if (!/^(\+?[1-9]\d{6,14}|[1-9]\d{6,14}@s\.whatsapp\.net|[0-9-]+@g\.us)$/.test(params.to.trim())) {
      throw new BadRequestException('to must be a valid E.164 phone number or WhatsApp JID');
    }

    const remoteJid = this.normalizeRemoteJid(params.to);
    const idempotencyKey = params.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = await this.prisma.message.findUnique({
        where: { instanceId_idempotencyKey: { instanceId, idempotencyKey } },
        select: {
          id: true,
          tenantId: true,
          instanceId: true,
          remoteJid: true,
          messageType: true,
          status: true,
          mediaKey: true,
          mediaName: true,
          mediaMime: true,
          mediaSizeBytes: true,
          idempotencyKey: true,
          scheduledAt: true,
          createdAt: true,
        },
      });
      if (existing && existing.tenantId === tenantId) {
        return {
          message: existing,
          deduplicated: true,
          queued: false,
          queueUnavailable: false,
          delayMs: 0,
        };
      }
    }

    let uploadedNewKey: string | null = null;
    let resolvedKey: string;
    let resolvedType: MessageType;
    let resolvedMime: string;
    let resolvedName: string;
    let resolvedSize: number;

    if (params.buffer || params.fileBase64) {
      const rawBuf = params.buffer ?? Buffer.from(params.fileBase64!, 'base64');
      const validated = this.mediaService.validateMediaBuffer({
        buffer: rawBuf,
        mimeType: params.mimeType,
        fileName: params.fileName,
      });

      resolvedType = validated.messageType;
      resolvedMime = validated.mimeType;
      resolvedName = validated.sanitizedFilename;
      resolvedSize = validated.sizeBytes;
      resolvedKey = this.r2Storage.buildTenantObjectKey(
        tenantId,
        instanceId,
        'outbound',
        resolvedName,
      );

      await this.r2Storage.uploadObject({
        key: resolvedKey,
        body: rawBuf,
        contentType: resolvedMime,
        contentLength: resolvedSize,
      });
      uploadedNewKey = resolvedKey;
    } else if (params.mediaKey) {
      this.r2Storage.assertKeyBelongsToTenant(params.mediaKey, tenantId);
      const head = await this.r2Storage.headObject(params.mediaKey);
      const validated = this.mediaService.validateMediaBuffer({
        buffer: Buffer.alloc(Math.min(head.contentLength ?? 4, 4)),
        mimeType: head.contentType || params.mimeType,
        fileName: params.fileName || params.mediaKey,
      });
      // For pre-uploaded mediaKey, trust R2 metadata size if present
      resolvedKey = params.mediaKey;
      resolvedType = validated.messageType;
      resolvedMime = validated.mimeType;
      resolvedName = validated.sanitizedFilename;
      resolvedSize = head.contentLength ?? 0;
      if (resolvedSize <= 0 || resolvedSize > this.mediaService.getMaxSizeBytes()) {
        throw new BadRequestException('Referenced media object size is invalid or exceeds limit');
      }
    } else {
      throw new BadRequestException('Either file upload, fileBase64, or tenant mediaKey is required');
    }

    const usageDate = this.getUsageWindowDate(new Date());

    let txResult: {
      message: {
        id: string;
        tenantId: string;
        instanceId: string;
        remoteJid: string;
        messageType: MessageType;
        status: MessageStatus;
        mediaKey: string | null;
        mediaName: string | null;
        mediaMime: string | null;
        mediaSizeBytes: number | null;
        idempotencyKey: string | null;
        scheduledAt: Date | null;
        createdAt: Date;
      };
      minDelaySec: number;
      maxDelaySec: number;
    };

    try {
      txResult = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "WhatsappInstance" WHERE id = ${instanceId}::uuid AND "tenantId" = ${tenantId}::uuid AND "deletedAt" IS NULL FOR UPDATE`;

        const instance = await tx.whatsappInstance.findFirst({
          where: { id: instanceId, tenantId, deletedAt: null },
          select: {
            id: true,
            status: true,
            dailyLimit: true,
            minDelaySec: true,
            maxDelaySec: true,
          },
        });

        if (!instance) {
          throw new NotFoundException('WhatsApp instance not found');
        }
        if (instance.status !== 'AUTHORIZED') {
          throw new ConflictException('WhatsApp instance is not authorized');
        }

        await tx.usageRecord.upsert({
          where: { instanceId_usageDate: { instanceId, usageDate } },
          update: {},
          create: { tenantId, instanceId, usageDate, messagesSent: 0 },
        });

        const reserved = await tx.usageRecord.updateMany({
          where: { instanceId, usageDate, messagesSent: { lt: instance.dailyLimit } },
          data: { messagesSent: { increment: 1 } },
        });
        if (reserved.count !== 1) {
          throw new HttpException(
            'Daily message limit reached for this instance. Allowance resets at 09:00 UTC.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }

        const created = await tx.message.create({
          data: {
            tenantId,
            instanceId,
            direction: 'OUTBOUND',
            remoteJid,
            messageType: resolvedType,
            body: params.caption?.trim() || null,
            mediaKey: resolvedKey,
            mediaName: resolvedName,
            mediaMime: resolvedMime,
            mediaSizeBytes: resolvedSize,
            status: 'QUEUED',
            idempotencyKey,
            scheduledAt: new Date(),
          },
          select: {
            id: true,
            tenantId: true,
            instanceId: true,
            remoteJid: true,
            messageType: true,
            status: true,
            mediaKey: true,
            mediaName: true,
            mediaMime: true,
            mediaSizeBytes: true,
            idempotencyKey: true,
            scheduledAt: true,
            createdAt: true,
          },
        });

        await tx.messageStatusHistory.create({
          data: {
            tenantId,
            messageId: created.id,
            previousStatus: null,
            newStatus: 'QUEUED',
            source: 'api_enqueue_media',
          },
        });

        return {
          message: created,
          minDelaySec: instance.minDelaySec,
          maxDelaySec: instance.maxDelaySec,
        };
      });
    } catch (err) {
      if (uploadedNewKey) {
        await this.r2Storage.deleteObject(uploadedNewKey).catch(() => {});
      }
      throw err;
    }

    const queueEnabled = this.redisService.isWhatsAppQueueEnabled();
    if (!queueEnabled || !this.sendQueue || !this.redisService.isReady()) {
      return {
        message: txResult.message,
        deduplicated: false,
        queued: false,
        queueUnavailable: true,
        delayMs: 0,
      };
    }

    const delayMs = await this.reservePacingDelayMs(
      instanceId,
      txResult.minDelaySec,
      txResult.maxDelaySec,
    );

    if (delayMs > 0) {
      await this.prisma.message.updateMany({
        where: { id: txResult.message.id, tenantId },
        data: { scheduledAt: new Date(Date.now() + delayMs) },
      });
    }

    try {
      await this.sendQueue.add(
        'send-media',
        { tenantId, instanceId, messageId: txResult.message.id } satisfies WhatsAppSendJobData,
        {
          jobId: txResult.message.id,
          delay: delayMs,
          attempts: this.maxSendAttempts,
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 500 },
        },
      );
      return {
        message: txResult.message,
        deduplicated: false,
        queued: true,
        queueUnavailable: false,
        delayMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'BullMQ enqueue failed';
      this.logger.warn(`Failed to enqueue wa-send media [${txResult.message.id}]: ${msg}`);
      return {
        message: txResult.message,
        deduplicated: false,
        queued: false,
        queueUnavailable: true,
        delayMs: 0,
      };
    }
  }

  async getSignedMediaAccess(tenantId: string, instanceId: string, messageId: string) {
    const message = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        instanceId,
        tenantId,
        instance: { deletedAt: null },
      },
      select: {
        id: true,
        mediaKey: true,
        mediaName: true,
        mediaMime: true,
        mediaSizeBytes: true,
      },
    });

    if (!message || !message.mediaKey) {
      throw new NotFoundException('Media object not found for message');
    }

    this.r2Storage.assertKeyBelongsToTenant(message.mediaKey, tenantId);
    const signed = await this.r2Storage.getSignedDownloadUrl(message.mediaKey);

    return {
      messageId: message.id,
      url: signed.url,
      expiresInSeconds: signed.expiresInSeconds,
      mediaName: message.mediaName,
      mediaMime: message.mediaMime,
      mediaSizeBytes: message.mediaSizeBytes,
    };
  }
}
