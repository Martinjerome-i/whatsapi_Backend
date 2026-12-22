import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { createHash } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { getCorrelationId } from '../../common/observability/request-context.js';
import { RedisService } from '../redis/redis.service.js';
import { EmailOutboxService } from './email-outbox.service.js';
import { classifySmtpError } from './smtp-error-classifier.js';

export interface EmailSendPayload {
  to: string;
  subject: string;
  text: string;
  html: string;
  templateName: string;
  dedupeKey?: string;
}

export interface EmailJobData extends EmailSendPayload {
  outboxId?: string;
  correlationId?: string;
}

export interface EmailDeliveryResult {
  queued: boolean;
  queueUnavailable: boolean;
  delivered: boolean;
  skipped: boolean;
  deduplicated?: boolean;
  outboxId?: string;
  status: 'QUEUED' | 'PENDING_OUTBOX' | 'DELIVERED' | 'SKIPPED' | 'DEDUPLICATED' | 'FAILED';
  error?: string;
}

@Injectable()
export class EmailService implements OnModuleDestroy {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly outboxService: EmailOutboxService,
    private readonly redisService: RedisService,
    @Optional() @InjectQueue('email') private readonly emailQueue?: Queue,
  ) {}

  isSmtpEnabled(): boolean {
    return Boolean(this.configService.get<boolean>('SMTP_ENABLED', false));
  }

  private getTransporter(): Transporter {
    if (this.transporter) {
      return this.transporter;
    }

    const host = this.configService.get<string>('SMTP_HOST');
    const port = this.configService.get<number>('SMTP_PORT', 587);
    const secure = this.configService.get<boolean>('SMTP_SECURE', false);
    const user = this.configService.get<string>('SMTP_USER');
    const pass = this.configService.get<string>('SMTP_PASSWORD');
    const timeoutMs = this.configService.get<number>('SMTP_TIMEOUT_MS', 10000);

    if (!host) {
      throw new Error('SMTP_HOST is not configured');
    }

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: user ? { user, pass: pass ?? '' } : undefined,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
    });

    return this.transporter;
  }

  async verifyConnection(): Promise<{ ok: boolean; enabled: boolean; message: string }> {
    if (!this.isSmtpEnabled()) {
      return { ok: false, enabled: false, message: 'SMTP is disabled (SMTP_ENABLED=false)' };
    }

    try {
      const transporter = this.getTransporter();
      await transporter.verify();
      return { ok: true, enabled: true, message: 'SMTP connection verified' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'SMTP verification failed';
      this.logger.warn(`SMTP verify failed: ${msg}`);
      return { ok: false, enabled: true, message: msg };
    }
  }

  onModuleDestroy(): void {
    this.transporter?.close?.();
    this.transporter = null;
  }

  private buildDeterministicMessageId(dedupeKey: string | undefined, fromEmail: string): string | undefined {
    if (!dedupeKey) {
      return undefined;
    }
    const domain = fromEmail.split('@')[1]?.trim() || 'whatsapi.local';
    const hash = createHash('sha256').update(dedupeKey).digest('hex').slice(0, 32);
    return `<${hash}@${domain}>`;
  }

  async sendNow(payload: EmailSendPayload): Promise<void> {
    if (!this.isSmtpEnabled()) {
      throw new Error('SMTP is disabled');
    }

    const fromEmail = this.configService.get<string>('SMTP_FROM_EMAIL');
    const rawFromName = this.configService.get<string>('SMTP_FROM_NAME', 'WhatsApp API SaaS');
    const fromName = rawFromName.replace(/[\r\n"]/g, ' ').trim();

    if (!fromEmail) {
      throw new Error('SMTP_FROM_EMAIL is not configured');
    }

    const messageId = this.buildDeterministicMessageId(payload.dedupeKey, fromEmail);
    const transporter = this.getTransporter();
    await transporter.sendMail({
      from: `"${fromName}" <${fromEmail}>`,
      to: payload.to,
      subject: payload.subject,
      text: payload.text,
      html: payload.html,
      ...(messageId ? { messageId } : {}),
    });

    this.logger.log(`Email sent [template=${payload.templateName}]`);
  }

  async sendWithRetry(
    payload: EmailSendPayload,
    maxAttempts = 3,
    baseDelayMs = 200,
  ): Promise<EmailDeliveryResult> {
    if (!this.isSmtpEnabled()) {
      this.logger.debug(`SMTP disabled; skipped [template=${payload.templateName}]`);
      return {
        queued: false,
        queueUnavailable: false,
        delivered: false,
        skipped: true,
        status: 'SKIPPED',
      };
    }

    let lastError = 'Unknown SMTP error';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.sendNow(payload);
        return {
          queued: false,
          queueUnavailable: false,
          delivered: true,
          skipped: false,
          status: 'DELIVERED',
        };
      } catch (error) {
        const classified = classifySmtpError(error);
        lastError = classified.message;
        this.logger.warn(
          `Email delivery attempt ${attempt}/${maxAttempts} failed [${classified.category}:${classified.code}] [template=${payload.templateName}]: ${lastError}`,
        );
        if (classified.category === 'PERMANENT') {
          break;
        }
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)));
        }
      }
    }

    return {
      queued: false,
      queueUnavailable: false,
      delivered: false,
      skipped: false,
      status: 'FAILED',
      error: lastError,
    };
  }

  async enqueueOrSendAsync(payload: EmailSendPayload): Promise<EmailDeliveryResult> {
    if (!this.isSmtpEnabled()) {
      return {
        queued: false,
        queueUnavailable: false,
        delivered: false,
        skipped: true,
        status: 'SKIPPED',
      };
    }

    const { outbox, deduplicated } = await this.outboxService.persistOutbox(payload);
    if (deduplicated && (outbox.status === 'SENT' || outbox.status === 'PROCESSING')) {
      return {
        queued: false,
        queueUnavailable: false,
        delivered: outbox.status === 'SENT',
        skipped: false,
        deduplicated: true,
        outboxId: outbox.id,
        status: 'DEDUPLICATED',
      };
    }

    const queueEnabled = this.redisService.isQueueEnabled();
    if (queueEnabled && this.emailQueue && this.redisService.isReady()) {
      try {
        const correlationId = getCorrelationId();
        await this.emailQueue.add(
          'send-email',
          {
            ...payload,
            outboxId: outbox.id,
            ...(correlationId ? { correlationId } : {}),
          } satisfies EmailJobData,
          {
            jobId: outbox.idempotencyKey,
            attempts: 5,
            backoff: { type: 'exponential', delay: 1000 },
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 500 },
          },
        );
        return {
          queued: true,
          queueUnavailable: false,
          delivered: false,
          skipped: false,
          deduplicated,
          outboxId: outbox.id,
          status: 'QUEUED',
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'BullMQ enqueue failed';
        this.logger.warn(`BullMQ enqueue failed, persisted in EmailOutbox [${outbox.id}]: ${msg}`);
        await this.outboxService.markQueueUnavailable(outbox.id, `Queue unavailable: ${msg}`);
        return {
          queued: false,
          queueUnavailable: true,
          delivered: false,
          skipped: false,
          deduplicated,
          outboxId: outbox.id,
          status: 'PENDING_OUTBOX',
          error: msg,
        };
      }
    }

    const reason = queueEnabled
      ? 'Redis queue unavailable; persisted in EmailOutbox'
      : 'Email queue disabled; persisted in EmailOutbox';
    await this.outboxService.markQueueUnavailable(outbox.id, reason);

    return {
      queued: false,
      queueUnavailable: true,
      delivered: false,
      skipped: false,
      deduplicated,
      outboxId: outbox.id,
      status: 'PENDING_OUTBOX',
      error: reason,
    };
  }

  async processOutboxBatch(limit = 20): Promise<{ processed: number; sent: number; failed: number }> {
    if (!this.isSmtpEnabled()) {
      return { processed: 0, sent: 0, failed: 0 };
    }

    await this.outboxService.recoverStaleProcessing();
    const due = await this.outboxService.findDuePending(limit);
    let processed = 0;
    let sent = 0;
    let failed = 0;

    for (const row of due) {
      const claimed = await this.outboxService.claimForProcessing(row.id, true);
      if (!claimed) {
        continue;
      }
      processed++;

      try {
        await this.sendNow({
          to: row.to,
          subject: row.subject,
          text: row.textBody,
          html: row.htmlBody,
          templateName: row.templateName,
          dedupeKey: row.idempotencyKey,
        });
        await this.outboxService.markSent(row.id);
        sent++;
      } catch (error) {
        const classified = classifySmtpError(error);
        await this.outboxService.markAttemptFailed(
          row.id,
          classified.message,
          classified.category === 'PERMANENT',
        );
        failed++;
      }
    }

    return { processed, sent, failed };
  }

  resetTransporterForTests(): void {
    this.transporter?.close?.();
    this.transporter = null;
  }
}
