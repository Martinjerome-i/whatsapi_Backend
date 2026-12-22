import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Prisma, WebhookEvent } from '@prisma/client';
import type { Queue } from 'bullmq';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestMeta } from '../auth/auth.service.js';
import { RedisService } from '../redis/redis.service.js';
import { CreateWebhookDto } from './dto/create-webhook.dto.js';
import { UpdateWebhookDto } from './dto/update-webhook.dto.js';
import { validateWebhookUrl } from './ssrf-validator.js';

export interface WebhookDeliveryJobData {
  tenantId: string;
  webhookId: string;
  deliveryId: string;
}

const WEBHOOK_SELECT = {
  id: true,
  tenantId: true,
  instanceId: true,
  name: true,
  url: true,
  events: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);
  private allowLocalhostForTests = false;
  private testEncryptionKey: Buffer | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    @Optional() @InjectQueue('wa-webhook') private readonly webhookQueue?: Queue,
  ) {}

  setAllowLocalhostForTests(allow: boolean): void {
    this.allowLocalhostForTests = allow;
  }

  setEncryptionKeyForTests(hexKey: string | null): void {
    this.testEncryptionKey = hexKey ? Buffer.from(hexKey, 'hex') : null;
  }

  private getEncryptionKey(): Buffer {
    if (this.testEncryptionKey) {
      return this.testEncryptionKey;
    }
    const raw = this.configService.get<string>('SESSION_ENCRYPTION_KEY')?.trim();
    if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) {
      throw new Error(
        'SESSION_ENCRYPTION_KEY must be a valid 64-character hex string (32 bytes) for webhook secret encryption',
      );
    }
    return Buffer.from(raw, 'hex');
  }

  encryptSecret(secret: string): string {
    const key = this.getEncryptionKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decryptSecret(payload: string): string {
    const key = this.getEncryptionKey();
    const parts = payload.split(':');
    if (parts.length !== 4 || !parts[0].startsWith('v')) {
      throw new Error('Invalid encrypted webhook secret format');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  generateSigningSecret(): string {
    return `whsec_${randomBytes(32).toString('base64url')}`;
  }

  computeSignature(secret: string, timestampSec: number, rawBody: string): string {
    const mac = createHmac('sha256', secret)
      .update(`${timestampSec}.${rawBody}`)
      .digest('hex');
    return `sha256=${mac}`;
  }

  async validateDestinationUrl(url: string): Promise<void> {
    const isProd = this.configService.get<string>('NODE_ENV') === 'production';
    await validateWebhookUrl(url, {
      requireHttps: isProd,
      allowLocalhostForTests: !isProd && this.allowLocalhostForTests,
    });
  }

  async createWebhook(
    tenantId: string,
    actorUserId: string,
    dto: CreateWebhookDto,
    meta: RequestMeta,
  ) {
    await this.validateDestinationUrl(dto.url);

    if (dto.instanceId) {
      const inst = await this.prisma.whatsappInstance.findFirst({
        where: { id: dto.instanceId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!inst) {
        throw new NotFoundException('WhatsApp instance not found');
      }
    }

    const rawSecret = this.generateSigningSecret();
    const secretEncrypted = this.encryptSecret(rawSecret);

    const webhook = await this.prisma.$transaction(async (tx) => {
      const created = await tx.webhook.create({
        data: {
          tenantId,
          instanceId: dto.instanceId ?? null,
          name: dto.name.trim(),
          url: dto.url.trim(),
          secretEncrypted,
          events: Array.from(new Set(dto.events)),
          isActive: dto.isActive ?? true,
        },
        select: WEBHOOK_SELECT,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'webhook.created',
          entityType: 'Webhook',
          entityId: created.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { events: created.events, instanceId: created.instanceId },
        },
      });

      return created;
    });

    return {
      webhook,
      signingSecret: rawSecret,
    };
  }

  async listWebhooks(tenantId: string) {
    const webhooks = await this.prisma.webhook.findMany({
      where: { tenantId },
      select: WEBHOOK_SELECT,
      orderBy: { createdAt: 'desc' },
    });
    return { webhooks };
  }

  async getWebhook(tenantId: string, webhookId: string) {
    const webhook = await this.prisma.webhook.findFirst({
      where: { id: webhookId, tenantId },
      select: WEBHOOK_SELECT,
    });
    if (!webhook) {
      throw new NotFoundException('Webhook not found');
    }
    return { webhook };
  }

  async updateWebhook(
    tenantId: string,
    webhookId: string,
    actorUserId: string,
    dto: UpdateWebhookDto,
    meta: RequestMeta,
  ) {
    await this.getWebhook(tenantId, webhookId);

    const data: Prisma.WebhookUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.url !== undefined) {
      await this.validateDestinationUrl(dto.url);
      data.url = dto.url.trim();
    }
    if (dto.events !== undefined) data.events = Array.from(new Set(dto.events));
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    if (Object.keys(data).length === 0) {
      throw new BadRequestException('At least one field must be provided');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.webhook.updateMany({
        where: { id: webhookId, tenantId },
        data,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'webhook.updated',
          entityType: 'Webhook',
          entityId: webhookId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { updatedFields: Object.keys(data) },
        },
      });

      return tx.webhook.findFirst({
        where: { id: webhookId, tenantId },
        select: WEBHOOK_SELECT,
      });
    });

    return { webhook: updated };
  }

  async rotateSecret(
    tenantId: string,
    webhookId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    await this.getWebhook(tenantId, webhookId);
    const rawSecret = this.generateSigningSecret();
    const secretEncrypted = this.encryptSecret(rawSecret);

    await this.prisma.$transaction(async (tx) => {
      await tx.webhook.updateMany({
        where: { id: webhookId, tenantId },
        data: { secretEncrypted },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'webhook.secret_rotated',
          entityType: 'Webhook',
          entityId: webhookId,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
    });

    return { webhookId, signingSecret: rawSecret };
  }

  async deleteWebhook(
    tenantId: string,
    webhookId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    await this.getWebhook(tenantId, webhookId);

    await this.prisma.$transaction(async (tx) => {
      await tx.webhook.deleteMany({
        where: { id: webhookId, tenantId },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'webhook.deleted',
          entityType: 'Webhook',
          entityId: webhookId,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
    });

    return { success: true };
  }

  async listDeliveries(tenantId: string, webhookId: string, limit = 50) {
    await this.getWebhook(tenantId, webhookId);
    const take = Math.min(Math.max(limit, 1), 100);
    const deliveries = await this.prisma.webhookDelivery.findMany({
      where: { tenantId, webhookId },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        webhookId: true,
        eventType: true,
        idempotencyKey: true,
        status: true,
        httpStatus: true,
        attemptCount: true,
        nextRetryAt: true,
        errorMessage: true,
        deliveredAt: true,
        createdAt: true,
      },
    });
    return { deliveries };
  }

  async retryDelivery(
    tenantId: string,
    webhookId: string,
    deliveryId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    await this.getWebhook(tenantId, webhookId);

    const existing = await this.prisma.webhookDelivery.findFirst({
      where: { id: deliveryId, webhookId, tenantId },
      select: { id: true, status: true },
    });

    if (!existing) {
      throw new NotFoundException('Webhook delivery not found');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.webhookDelivery.updateMany({
        where: { id: deliveryId, webhookId, tenantId },
        data: {
          status: 'PENDING',
          nextRetryAt: new Date(),
          errorMessage: null,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'webhook.delivery_retried',
          entityType: 'WebhookDelivery',
          entityId: deliveryId,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
    });

    const queued = await this.enqueueDeliveryJob(tenantId, webhookId, deliveryId);
    return { retried: true, queued, deliveryId };
  }

  async dispatchEvent(params: {
    tenantId: string;
    instanceId: string;
    eventType: WebhookEvent;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): Promise<{ createdCount: number }> {
    const webhooks = await this.prisma.webhook.findMany({
      where: {
        tenantId: params.tenantId,
        isActive: true,
        events: { has: params.eventType },
        OR: [{ instanceId: null }, { instanceId: params.instanceId }],
      },
      select: { id: true },
    });

    if (webhooks.length === 0) {
      return { createdCount: 0 };
    }

    const envelope = {
      version: '2026-01',
      event: params.eventType,
      tenantId: params.tenantId,
      instanceId: params.instanceId,
      occurredAt: new Date().toISOString(),
      data: params.payload,
    };

    let createdCount = 0;
    for (const wh of webhooks) {
      try {
        const delivery = await this.prisma.webhookDelivery.create({
          data: {
            tenantId: params.tenantId,
            webhookId: wh.id,
            eventType: params.eventType,
            idempotencyKey: params.idempotencyKey.slice(0, 128),
            payload: envelope as Prisma.InputJsonValue,
            status: 'PENDING',
          },
          select: { id: true },
        });
        createdCount += 1;
        await this.enqueueDeliveryJob(params.tenantId, wh.id, delivery.id);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          // Idempotent duplicate event for this webhook
          continue;
        }
        const msg = err instanceof Error ? err.message : 'Webhook dispatch error';
        this.logger.warn(`Failed dispatching webhook [${wh.id}]: ${msg}`);
      }
    }

    return { createdCount };
  }

  private async enqueueDeliveryJob(
    tenantId: string,
    webhookId: string,
    deliveryId: string,
  ): Promise<boolean> {
    if (!this.redisService.isWhatsAppQueueEnabled() || !this.webhookQueue || !this.redisService.isReady()) {
      return false;
    }

    try {
      await this.webhookQueue.add(
        'deliver-webhook',
        { tenantId, webhookId, deliveryId } satisfies WebhookDeliveryJobData,
        {
          jobId: `${deliveryId}:${Date.now()}`,
          attempts: 5,
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: { count: 200 },
          removeOnFail: { count: 500 },
        },
      );
      return true;
    } catch {
      return false;
    }
  }
}
