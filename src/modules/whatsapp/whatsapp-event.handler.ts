import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  downloadMediaMessage,
  type MessageUpsertType,
  type MessageUserReceiptUpdate,
  type WAMessage,
  type WAMessageUpdate,
  WAMessageStatus,
} from '@whiskeysockets/baileys';
import { MessageStatus, MessageType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { WebhookService } from '../webhooks/webhook.service.js';
import { R2StorageService } from './r2-storage.service.js';
import { WhatsAppMediaService } from './whatsapp-media.service.js';

const STATUS_RANK: Record<MessageStatus, number> = {
  QUEUED: 0,
  PROCESSING: 1,
  SENT: 2,
  DELIVERED: 3,
  READ: 4,
  FAILED: 4,
  RECEIVED: 5,
};

@Injectable()
export class WhatsAppEventHandler {
  private readonly logger = new Logger(WhatsAppEventHandler.name);
  private mediaDownloader: (msg: WAMessage) => Promise<Buffer> = async (msg) =>
    (await downloadMediaMessage(msg, 'buffer', {})) as Buffer;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly r2Storage?: R2StorageService,
    @Optional() private readonly mediaService?: WhatsAppMediaService,
    @Optional() private readonly webhookService?: WebhookService,
  ) {
    if (process.env.IS_WORKER_RUNTIME !== 'true') {
      throw new Error('WhatsAppEventHandler may only be instantiated in the Worker runtime');
    }
  }

  setMediaDownloaderForTests(fn: (msg: WAMessage) => Promise<Buffer>): void {
    this.mediaDownloader = fn;
  }

  async handleMessagesUpsert(
    instanceId: string,
    tenantId: string,
    payload: { messages?: WAMessage[]; type?: MessageUpsertType } | undefined,
  ): Promise<void> {
    if (!payload || !Array.isArray(payload.messages)) {
      return;
    }

    const instance = await this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: { id: true, tenantId: true },
    });
    if (!instance) {
      return;
    }

    for (const msg of payload.messages) {
      try {
        await this.processSingleInboundMessage(instance.id, instance.tenantId, msg);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Inbound message processing error';
        this.logger.warn(
          `Failed processing inbound message [instanceId=${instanceId}]: ${errMsg}`,
        );
      }
    }
  }

  private async processSingleInboundMessage(
    instanceId: string,
    tenantId: string,
    msg: WAMessage | undefined,
  ): Promise<void> {
    if (!msg || !msg.key) {
      return;
    }

    const { remoteJid, fromMe, id: externalMessageId } = msg.key;
    if (fromMe === true || !remoteJid || !externalMessageId || remoteJid === 'status@broadcast') {
      return;
    }

    if (!msg.message || typeof msg.message !== 'object') {
      return;
    }

    const extracted = this.extractMessageContent(msg);
    if (!extracted) {
      return;
    }

    const receivedAt = this.extractTimestamp(msg.messageTimestamp);
    const usageDate = new Date(
      Date.UTC(receivedAt.getUTCFullYear(), receivedAt.getUTCMonth(), receivedAt.getUTCDate()),
    );

    // Pre-check idempotency before downloading inbound media to avoid duplicate downloads
    const alreadyExists = await this.prisma.message.findUnique({
      where: {
        instanceId_direction_externalMessageId: {
          instanceId,
          direction: 'INBOUND',
          externalMessageId: externalMessageId.slice(0, 128),
        },
      },
      select: { id: true },
    });
    if (alreadyExists) {
      return;
    }

    let mediaKey: string | null = null;
    let mediaName = extracted.mediaName;
    let mediaMime = extracted.mediaMime;
    let mediaSizeBytes = extracted.mediaSizeBytes;
    let mediaError: string | null = null;

    if (
      ['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT'].includes(extracted.messageType) &&
      this.r2Storage?.isConfigured() &&
      this.mediaService
    ) {
      try {
        const buffer = await this.mediaDownloader(msg);
        const maxBytes = this.mediaService.getMaxSizeBytes();
        if (!Buffer.isBuffer(buffer) || buffer.byteLength <= 0 || buffer.byteLength > maxBytes) {
          throw new Error('Inbound media size exceeds configured limit');
        }
        const safeName = this.mediaService.sanitizeFilename(
          mediaName ?? undefined,
          this.defaultExtForType(extracted.messageType),
        );
        const resolvedMime = (mediaMime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        const key = this.r2Storage.buildTenantObjectKey(tenantId, instanceId, 'inbound', safeName);
        await this.r2Storage.uploadObject({
          key,
          body: buffer,
          contentType: resolvedMime,
          contentLength: buffer.byteLength,
        });
        mediaKey = key;
        mediaName = safeName;
        mediaMime = resolvedMime;
        mediaSizeBytes = buffer.byteLength;
      } catch (err) {
        mediaError = err instanceof Error ? err.message : 'Inbound media unavailable or expired';
        this.logger.warn(`Inbound media download/upload failed [instanceId=${instanceId}]: ${mediaError}`);
      }
    }

    try {
      const createdMessage = await this.prisma.$transaction(async (tx) => {
        const created = await tx.message.create({
          data: {
            tenantId,
            instanceId,
            direction: 'INBOUND',
            remoteJid: remoteJid.slice(0, 128),
            remoteName: msg.pushName ? String(msg.pushName).slice(0, 255) : null,
            messageType: extracted.messageType,
            body: extracted.body,
            mediaKey,
            mediaName,
            mediaMime,
            mediaSizeBytes,
            errorMessage: mediaError ? mediaError.slice(0, 500) : null,
            status: 'RECEIVED',
            externalMessageId: externalMessageId.slice(0, 128),
            receivedAt,
          },
        });

        await tx.messageStatusHistory.create({
          data: {
            tenantId,
            messageId: created.id,
            previousStatus: null,
            newStatus: 'RECEIVED',
            source: 'baileys_upsert',
            occurredAt: receivedAt,
          },
        });

        await tx.usageRecord.upsert({
          where: {
            instanceId_usageDate: {
              instanceId,
              usageDate,
            },
          },
          update: {
            messagesReceived: { increment: 1 },
          },
          create: {
            tenantId,
            instanceId,
            usageDate,
            messagesReceived: 1,
          },
        });

        return created;
      });

      void this.webhookService
        ?.dispatchEvent({
          tenantId,
          instanceId,
          eventType: 'MESSAGE_RECEIVED',
          idempotencyKey: `msg-in:${createdMessage.id}`,
          payload: {
            messageId: createdMessage.id,
            externalMessageId: createdMessage.externalMessageId,
            remoteJid: createdMessage.remoteJid,
            remoteName: createdMessage.remoteName,
            messageType: createdMessage.messageType,
            body: createdMessage.body,
            mediaMime: createdMessage.mediaMime,
            mediaName: createdMessage.mediaName,
            receivedAt: createdMessage.receivedAt,
          },
        })
        .catch(() => {});
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Idempotent duplicate inbound message
        return;
      }
      throw err;
    }
  }

  async handleMessagesUpdate(
    instanceId: string,
    tenantId: string,
    updates: WAMessageUpdate[] | undefined,
  ): Promise<void> {
    if (!Array.isArray(updates)) {
      return;
    }

    for (const item of updates) {
      try {
        const externalMessageId = item?.key?.id;
        const rawStatus = item?.update?.status;
        if (!externalMessageId || typeof rawStatus !== 'number') {
          continue;
        }

        const mappedStatus = this.mapBaileysStatus(rawStatus);
        if (!mappedStatus) {
          continue;
        }

        await this.applyStatusUpdate(instanceId, tenantId, externalMessageId, mappedStatus, 'baileys_ack');
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'ACK update processing error';
        this.logger.warn(`Failed processing message update [instanceId=${instanceId}]: ${errMsg}`);
      }
    }
  }

  async handleMessageReceiptUpdate(
    instanceId: string,
    tenantId: string,
    receipts: MessageUserReceiptUpdate[] | undefined,
  ): Promise<void> {
    if (!Array.isArray(receipts)) {
      return;
    }

    for (const item of receipts) {
      try {
        const externalMessageId = item?.key?.id;
        const receipt = item?.receipt;
        if (!externalMessageId || !receipt) {
          continue;
        }

        let mappedStatus: MessageStatus | null = null;
        if (receipt.readTimestamp || receipt.playedTimestamp) {
          mappedStatus = 'READ';
        } else if (receipt.receiptTimestamp) {
          mappedStatus = 'DELIVERED';
        }

        if (!mappedStatus) {
          continue;
        }

        await this.applyStatusUpdate(
          instanceId,
          tenantId,
          externalMessageId,
          mappedStatus,
          'baileys_receipt',
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Receipt update processing error';
        this.logger.warn(`Failed processing receipt update [instanceId=${instanceId}]: ${errMsg}`);
      }
    }
  }

  private async applyStatusUpdate(
    instanceId: string,
    tenantId: string,
    externalMessageId: string,
    newStatus: MessageStatus,
    source: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.message.findFirst({
        where: {
          tenantId,
          instanceId,
          externalMessageId,
        },
        select: {
          id: true,
          status: true,
          sentAt: true,
          deliveredAt: true,
          readAt: true,
        },
      });

      if (!existing) {
        return;
      }

      if (existing.status === newStatus || STATUS_RANK[existing.status] >= STATUS_RANK[newStatus]) {
        return;
      }

      const now = new Date();
      const updated = await tx.message.updateMany({
        where: {
          id: existing.id,
          tenantId,
          status: existing.status,
        },
        data: {
          status: newStatus,
          ...(newStatus === 'SENT' && !existing.sentAt ? { sentAt: now } : {}),
          ...(newStatus === 'DELIVERED' && !existing.deliveredAt ? { deliveredAt: now } : {}),
          ...(newStatus === 'READ' && !existing.readAt ? { readAt: now } : {}),
        },
      });

      if (updated.count === 1) {
        await tx.messageStatusHistory.create({
          data: {
            tenantId,
            messageId: existing.id,
            previousStatus: existing.status,
            newStatus,
            source,
            occurredAt: now,
          },
        });

        const mappedEvent =
          newStatus === 'SENT'
            ? 'MESSAGE_SENT'
            : newStatus === 'DELIVERED'
              ? 'MESSAGE_DELIVERED'
              : newStatus === 'READ'
                ? 'MESSAGE_READ'
                : newStatus === 'FAILED'
                  ? 'MESSAGE_FAILED'
                  : null;

        if (mappedEvent) {
          void this.webhookService
            ?.dispatchEvent({
              tenantId,
              instanceId,
              eventType: mappedEvent,
              idempotencyKey: `msg-status:${existing.id}:${newStatus}`,
              payload: {
                messageId: existing.id,
                externalMessageId,
                previousStatus: existing.status,
                status: newStatus,
                occurredAt: now.toISOString(),
              },
            })
            .catch(() => {});
        }
      }
    });
  }

  private mapBaileysStatus(status: number): MessageStatus | null {
    switch (status) {
      case WAMessageStatus.ERROR:
        return 'FAILED';
      case WAMessageStatus.SERVER_ACK:
        return 'SENT';
      case WAMessageStatus.DELIVERY_ACK:
        return 'DELIVERED';
      case WAMessageStatus.READ:
      case WAMessageStatus.PLAYED:
        return 'READ';
      default:
        return null;
    }
  }

  private extractTimestamp(ts: unknown): Date {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
      return new Date(ts * 1000);
    }
    if (ts && typeof ts === 'object' && 'toNumber' in ts && typeof (ts as { toNumber: () => number }).toNumber === 'function') {
      const n = (ts as { toNumber: () => number }).toNumber();
      if (Number.isFinite(n) && n > 0) {
        return new Date(n * 1000);
      }
    }
    return new Date();
  }

  private extractMessageContent(msg: WAMessage): {
    messageType: MessageType;
    body: string | null;
    mediaName: string | null;
    mediaMime: string | null;
    mediaSizeBytes: number | null;
  } | null {
    const content = msg.message;
    if (!content) {
      return null;
    }

    if (typeof content.conversation === 'string') {
      return {
        messageType: 'TEXT',
        body: content.conversation,
        mediaName: null,
        mediaMime: null,
        mediaSizeBytes: null,
      };
    }

    if (content.extendedTextMessage?.text) {
      return {
        messageType: 'TEXT',
        body: content.extendedTextMessage.text,
        mediaName: null,
        mediaMime: null,
        mediaSizeBytes: null,
      };
    }

    if (content.imageMessage) {
      return {
        messageType: 'IMAGE',
        body: content.imageMessage.caption ?? null,
        mediaName: null,
        mediaMime: content.imageMessage.mimetype?.slice(0, 128) ?? null,
        mediaSizeBytes: this.toSafeInt(content.imageMessage.fileLength),
      };
    }

    if (content.videoMessage) {
      return {
        messageType: 'VIDEO',
        body: content.videoMessage.caption ?? null,
        mediaName: null,
        mediaMime: content.videoMessage.mimetype?.slice(0, 128) ?? null,
        mediaSizeBytes: this.toSafeInt(content.videoMessage.fileLength),
      };
    }

    if (content.audioMessage) {
      return {
        messageType: 'AUDIO',
        body: null,
        mediaName: null,
        mediaMime: content.audioMessage.mimetype?.slice(0, 128) ?? null,
        mediaSizeBytes: this.toSafeInt(content.audioMessage.fileLength),
      };
    }

    if (content.documentMessage) {
      return {
        messageType: 'DOCUMENT',
        body: content.documentMessage.caption ?? null,
        mediaName: content.documentMessage.fileName ?? null,
        mediaMime: content.documentMessage.mimetype?.slice(0, 128) ?? null,
        mediaSizeBytes: this.toSafeInt(content.documentMessage.fileLength),
      };
    }

    if (content.stickerMessage) {
      return {
        messageType: 'STICKER',
        body: null,
        mediaName: null,
        mediaMime: content.stickerMessage.mimetype?.slice(0, 128) ?? null,
        mediaSizeBytes: this.toSafeInt(content.stickerMessage.fileLength),
      };
    }

    return null;
  }

  private defaultExtForType(type: MessageType): string {
    switch (type) {
      case 'IMAGE':
        return '.jpg';
      case 'VIDEO':
        return '.mp4';
      case 'AUDIO':
        return '.ogg';
      case 'DOCUMENT':
      default:
        return '.bin';
    }
  }

  private toSafeInt(val: unknown): number | null {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return Math.trunc(val);
    }
    if (val && typeof val === 'object' && 'toNumber' in val && typeof (val as { toNumber: () => number }).toNumber === 'function') {
      const n = (val as { toNumber: () => number }).toNumber();
      return Number.isFinite(n) ? Math.trunc(n) : null;
    }
    return null;
  }
}
