import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service.js';
import { WebhookService } from '../webhooks/webhook.service.js';
import { R2StorageService } from './r2-storage.service.js';
import { WhatsAppMediaService } from './whatsapp-media.service.js';
import { WhatsAppMessageService, WhatsAppSendJobData } from './whatsapp-message.service.js';
import { WhatsAppSocketManager } from './whatsapp-socket.manager.js';

const PERMANENT_SEND_PATTERNS = [
  /not-authorized/i,
  /bad-request/i,
  /invalid jid/i,
  /not-registered/i,
  /recipient/i,
];

@Processor('wa-send', { concurrency: 5 })
export class WhatsAppSendProcessor extends WorkerHost {
  private readonly logger = new Logger(WhatsAppSendProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly socketManager: WhatsAppSocketManager,
    private readonly messageService: WhatsAppMessageService,
    private readonly r2Storage: R2StorageService,
    private readonly mediaService: WhatsAppMediaService,
    @Optional() private readonly webhookService?: WebhookService,
  ) {
    super();
  }

  private isPermanentError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    const status = (err as { output?: { statusCode?: number } })?.output?.statusCode;
    if (status === 400 || status === 404 || status === 422) {
      return true;
    }
    return PERMANENT_SEND_PATTERNS.some((re) => re.test(msg));
  }

  async process(job: Job<WhatsAppSendJobData>): Promise<void> {
    const { tenantId, instanceId, messageId } = job.data;

    // Atomically claim QUEUED -> PROCESSING
    const claimed = await this.prisma.$transaction(async (tx) => {
      const res = await tx.message.updateMany({
        where: { id: messageId, tenantId, instanceId, status: 'QUEUED' },
        data: { status: 'PROCESSING', attempts: { increment: 1 } },
      });

      if (res.count !== 1) {
        return null;
      }

      const msg = await tx.message.findFirst({
        where: { id: messageId, tenantId, instanceId },
        select: {
          id: true,
          remoteJid: true,
          messageType: true,
          body: true,
          mediaKey: true,
          mediaName: true,
          mediaMime: true,
          attempts: true,
        },
      });

      if (msg) {
        await tx.messageStatusHistory.create({
          data: {
            tenantId,
            messageId: msg.id,
            previousStatus: 'QUEUED',
            newStatus: 'PROCESSING',
            source: 'wa_send_worker',
          },
        });
      }

      return msg;
    });

    if (!claimed) {
      this.logger.debug(`Message [${messageId}] already claimed or sent; skipping duplicate`);
      return;
    }

    const sock = this.socketManager.getAuthorizedSocket(instanceId, tenantId);
    if (!sock) {
      await this.handleFailure(
        tenantId,
        instanceId,
        claimed.id,
        claimed.attempts,
        'WhatsApp socket is not authorized or unavailable',
        false,
      );
      throw new Error('WhatsApp socket unavailable');
    }

    try {
      let payload;
      if (claimed.messageType === 'TEXT') {
        payload = { text: claimed.body ?? '' };
      } else {
        if (!claimed.mediaKey || !claimed.mediaMime) {
          throw new Error('Missing mediaKey or mediaMime for outbound media message');
        }
        this.r2Storage.assertKeyBelongsToTenant(claimed.mediaKey, tenantId);
        const mediaBuffer = await this.r2Storage.downloadObjectBuffer(claimed.mediaKey);
        payload = this.mediaService.buildBaileysMediaPayload({
          messageType: claimed.messageType,
          buffer: mediaBuffer,
          mimeType: claimed.mediaMime,
          fileName: claimed.mediaName,
          caption: claimed.body,
        });
      }

      const result = await sock.sendMessage(claimed.remoteJid, payload);
      const externalMessageId = result?.key?.id ?? null;
      const now = new Date();

      await this.prisma.$transaction(async (tx) => {
        const upd = await tx.message.updateMany({
          where: { id: claimed.id, tenantId, status: 'PROCESSING' },
          data: {
            status: 'SENT',
            externalMessageId,
            sentAt: now,
            errorMessage: null,
          },
        });

        if (upd.count === 1) {
          await tx.messageStatusHistory.create({
            data: {
              tenantId,
              messageId: claimed.id,
              previousStatus: 'PROCESSING',
              newStatus: 'SENT',
              source: 'wa_send_worker',
              occurredAt: now,
            },
          });
        }
      });

      void this.webhookService
        ?.dispatchEvent({
          tenantId,
          instanceId,
          eventType: 'MESSAGE_SENT',
          idempotencyKey: `msg-status:${claimed.id}:SENT`,
          payload: {
            messageId: claimed.id,
            externalMessageId,
            status: 'SENT',
            sentAt: now.toISOString(),
          },
        })
        .catch(() => {});
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'WhatsApp send failed';
      const permanent = this.isPermanentError(err);
      const terminal = await this.handleFailure(
        tenantId,
        instanceId,
        claimed.id,
        claimed.attempts,
        errMsg,
        permanent,
      );

      if (terminal) {
        throw new UnrecoverableError(errMsg);
      }
      throw err;
    }
  }

  private async handleFailure(
    tenantId: string,
    instanceId: string,
    messageId: string,
    attempts: number,
    errorMessage: string,
    permanent: boolean,
  ): Promise<boolean> {
    const isTerminal = permanent || attempts >= this.messageService.maxSendAttempts;
    const nextStatus = isTerminal ? 'FAILED' : 'QUEUED';
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const upd = await tx.message.updateMany({
        where: { id: messageId, tenantId, status: 'PROCESSING' },
        data: {
          status: nextStatus,
          errorMessage: errorMessage.slice(0, 1000),
        },
      });

      if (upd.count === 1) {
        await tx.messageStatusHistory.create({
          data: {
            tenantId,
            messageId,
            previousStatus: 'PROCESSING',
            newStatus: nextStatus,
            source: 'wa_send_worker',
            errorMessage: errorMessage.slice(0, 500),
            occurredAt: now,
          },
        });

        if (isTerminal) {
          const usageDate = this.messageService.getUsageWindowDate(now);
          await tx.usageRecord.upsert({
            where: { instanceId_usageDate: { instanceId, usageDate } },
            update: { messagesFailed: { increment: 1 } },
            create: { tenantId, instanceId, usageDate, messagesFailed: 1 },
          });

          void this.webhookService
            ?.dispatchEvent({
              tenantId,
              instanceId,
              eventType: 'MESSAGE_FAILED',
              idempotencyKey: `msg-status:${messageId}:FAILED`,
              payload: {
                messageId,
                status: 'FAILED',
                errorMessage: errorMessage.slice(0, 500),
                occurredAt: now.toISOString(),
              },
            })
            .catch(() => {});
        }
      }
    });

    return isTerminal;
  }
}
