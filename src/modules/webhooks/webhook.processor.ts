import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service.js';
import { WebhookDeliveryJobData, WebhookService } from './webhook.service.js';

@Processor('wa-webhook', { concurrency: 5 })
export class WebhookProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhookProcessor.name);
  private readonly maxAttempts = 5;

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhookService: WebhookService,
  ) {
    super();
  }

  async process(job: Job<WebhookDeliveryJobData>): Promise<void> {
    const { tenantId, webhookId, deliveryId } = job.data;

    const delivery = await this.prisma.webhookDelivery.findFirst({
      where: {
        id: deliveryId,
        webhookId,
        tenantId,
        status: { in: ['PENDING', 'RETRYING'] },
      },
      include: {
        webhook: {
          select: {
            id: true,
            url: true,
            secretEncrypted: true,
            isActive: true,
          },
        },
      },
    });

    if (!delivery || !delivery.webhook || !delivery.webhook.isActive) {
      return;
    }

    try {
      await this.webhookService.validateDestinationUrl(delivery.webhook.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'SSRF URL validation failed';
      await this.markFailed(tenantId, deliveryId, delivery.attemptCount + 1, null, msg, true);
      throw new UnrecoverableError(msg);
    }

    const secret = this.webhookService.decryptSecret(delivery.webhook.secretEncrypted);
    const rawBody = JSON.stringify(delivery.payload);
    const timestampSec = Math.floor(Date.now() / 1000);
    const signature = this.webhookService.computeSignature(secret, timestampSec, rawBody);

    const nextAttempt = delivery.attemptCount + 1;

    try {
      const res = await fetch(delivery.webhook.url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'WhatsAPI-Webhook/1.0',
          'X-WhatsAPI-Event': delivery.eventType,
          'X-WhatsAPI-Delivery-Id': delivery.id,
          'X-WhatsAPI-Timestamp': String(timestampSec),
          'X-WhatsAPI-Signature': signature,
        },
        body: rawBody,
      });

      if (res.status >= 300 && res.status < 400) {
        const msg = `Webhook redirect (${res.status}) blocked`;
        await this.markFailed(tenantId, deliveryId, nextAttempt, res.status, msg, true);
        throw new UnrecoverableError(msg);
      }

      const respText = await res.text().catch(() => '');
      const truncatedResp = respText.slice(0, 1000);

      if (res.ok) {
        await this.prisma.webhookDelivery.updateMany({
          where: { id: deliveryId, tenantId },
          data: {
            status: 'SUCCESS',
            httpStatus: res.status,
            responseBody: truncatedResp,
            attemptCount: nextAttempt,
            deliveredAt: new Date(),
            nextRetryAt: null,
            errorMessage: null,
          },
        });
        return;
      }

      const isPermanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      const errMsg = `HTTP ${res.status}`;
      const terminal = await this.markFailed(
        tenantId,
        deliveryId,
        nextAttempt,
        res.status,
        errMsg,
        isPermanent,
        truncatedResp,
      );

      if (terminal) {
        throw new UnrecoverableError(errMsg);
      }
      throw new Error(errMsg);
    } catch (err) {
      if (err instanceof UnrecoverableError) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : 'Webhook request failed';
      const terminal = await this.markFailed(tenantId, deliveryId, nextAttempt, null, errMsg, false);
      if (terminal) {
        throw new UnrecoverableError(errMsg);
      }
      throw err;
    }
  }

  private async markFailed(
    tenantId: string,
    deliveryId: string,
    attemptCount: number,
    httpStatus: number | null,
    errorMessage: string,
    permanent: boolean,
    responseBody?: string,
  ): Promise<boolean> {
    const isTerminal = permanent || attemptCount >= this.maxAttempts;
    const baseMs = Math.min(3000 * 2 ** attemptCount, 300_000);
    const jitterMs = Math.floor(baseMs * (0.8 + Math.random() * 0.4));

    await this.prisma.webhookDelivery.updateMany({
      where: { id: deliveryId, tenantId },
      data: {
        status: isTerminal ? 'FAILED' : 'RETRYING',
        attemptCount,
        httpStatus,
        ...(responseBody !== undefined ? { responseBody } : {}),
        nextRetryAt: isTerminal ? null : new Date(Date.now() + jitterMs),
        errorMessage: errorMessage.slice(0, 1000),
      },
    });

    if (isTerminal) {
      this.logger.warn(`Webhook delivery [${deliveryId}] failed permanently: ${errorMessage}`);
    }
    return isTerminal;
  }
}
