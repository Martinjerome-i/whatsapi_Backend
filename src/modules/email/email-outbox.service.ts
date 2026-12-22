import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';

export interface OutboxInput {
  to: string;
  subject: string;
  text: string;
  html: string;
  templateName: string;
  dedupeKey?: string;
  maxAttempts?: number;
}

@Injectable()
export class EmailOutboxService {
  private readonly logger = new Logger(EmailOutboxService.name);

  constructor(private readonly prisma: PrismaService) {}

  async persistOutbox(input: OutboxInput) {
    const idempotencyKey = input.dedupeKey?.slice(0, 191) || `outbox:${randomUUID()}`;

    try {
      const outbox = await this.prisma.emailOutbox.create({
        data: {
          idempotencyKey,
          to: input.to.trim().toLowerCase(),
          subject: input.subject,
          textBody: input.text,
          htmlBody: input.html,
          templateName: input.templateName.slice(0, 64),
          status: 'PENDING',
          maxAttempts: input.maxAttempts ?? 5,
        },
      });
      return { outbox, deduplicated: false };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.prisma.emailOutbox.findUnique({
          where: { idempotencyKey },
        });
        if (existing) {
          return { outbox: existing, deduplicated: true };
        }
      }
      throw error;
    }
  }

  async claimForProcessing(outboxId: string, respectNextAttemptAt = false): Promise<boolean> {
    const now = new Date();
    const res = await this.prisma.emailOutbox.updateMany({
      where: {
        id: outboxId,
        status: 'PENDING',
        ...(respectNextAttemptAt ? { nextAttemptAt: { lte: now } } : {}),
      },
      data: {
        status: 'PROCESSING',
        lockedAt: now,
      },
    });
    return res.count === 1;
  }

  async markSent(outboxId: string): Promise<boolean> {
    const res = await this.prisma.emailOutbox.updateMany({
      where: {
        id: outboxId,
        status: 'PROCESSING',
      },
      data: {
        status: 'SENT',
        sentAt: new Date(),
        lockedAt: null,
        lastError: null,
        textBody: '[REDACTED]',
        htmlBody: '[REDACTED]',
      },
    });
    return res.count === 1;
  }

  async markAttemptFailed(
    outboxId: string,
    errorMessage: string,
    permanent = false,
  ): Promise<'PENDING' | 'DEAD_LETTER' | 'SENT'> {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.emailOutbox.findUnique({
        where: { id: outboxId },
        select: { status: true, attempts: true, maxAttempts: true },
      });

      if (!current) {
        return 'DEAD_LETTER';
      }

      if (current.status === 'SENT' || current.status === 'DEAD_LETTER') {
        return current.status;
      }

      const nextAttempts = current.attempts + 1;
      const isDeadLetter = permanent || nextAttempts >= current.maxAttempts;
      const baseBackoffMs = Math.min(5000 * 2 ** nextAttempts, 300_000);
      const jitterFactor = 0.8 + Math.random() * 0.4;
      const backoffMs = Math.floor(baseBackoffMs * jitterFactor);

      await tx.emailOutbox.updateMany({
        where: {
          id: outboxId,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: {
          attempts: nextAttempts,
          status: isDeadLetter ? 'DEAD_LETTER' : 'PENDING',
          nextAttemptAt: isDeadLetter ? new Date() : new Date(Date.now() + backoffMs),
          lockedAt: null,
          lastError: errorMessage.slice(0, 1000),
        },
      });

      return isDeadLetter ? 'DEAD_LETTER' : 'PENDING';
    });
  }

  async requeueDeadLetter(outboxId: string): Promise<boolean> {
    const res = await this.prisma.emailOutbox.updateMany({
      where: {
        id: outboxId,
        status: 'DEAD_LETTER',
      },
      data: {
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(),
        lockedAt: null,
        lastError: null,
      },
    });
    return res.count === 1;
  }

  async markQueueUnavailable(outboxId: string, reason: string): Promise<void> {
    await this.prisma.emailOutbox.updateMany({
      where: { id: outboxId, status: 'PENDING' },
      data: { lastError: reason.slice(0, 1000) },
    });
  }

  async recoverStaleProcessing(staleMs = 120_000): Promise<number> {
    const cutoff = new Date(Date.now() - staleMs);
    const res = await this.prisma.emailOutbox.updateMany({
      where: {
        status: 'PROCESSING',
        lockedAt: { lt: cutoff },
      },
      data: {
        status: 'PENDING',
        lockedAt: null,
      },
    });
    if (res.count > 0) {
      this.logger.warn(`Recovered ${res.count} stale EmailOutbox record(s) back to PENDING`);
    }
    return res.count;
  }

  async findDuePending(limit = 20) {
    return this.prisma.emailOutbox.findMany({
      where: {
        status: 'PENDING',
        nextAttemptAt: { lte: new Date() },
      },
      orderBy: { nextAttemptAt: 'asc' },
      take: limit,
    });
  }

  async getMetrics() {
    const [pendingCount, processingCount, deadLetterCount, sentCount, oldestPending, lastFailed] =
      await Promise.all([
        this.prisma.emailOutbox.count({ where: { status: 'PENDING' } }),
        this.prisma.emailOutbox.count({ where: { status: 'PROCESSING' } }),
        this.prisma.emailOutbox.count({ where: { status: 'DEAD_LETTER' } }),
        this.prisma.emailOutbox.count({ where: { status: 'SENT' } }),
        this.prisma.emailOutbox.findFirst({
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
        this.prisma.emailOutbox.findFirst({
          where: {
            lastError: { not: null },
            status: { in: ['PENDING', 'DEAD_LETTER'] },
          },
          orderBy: { updatedAt: 'desc' },
          select: { updatedAt: true, lastError: true, status: true },
        }),
      ]);

    const oldestPendingAgeSeconds = oldestPending
      ? Math.max(0, Math.floor((Date.now() - oldestPending.createdAt.getTime()) / 1000))
      : null;

    return {
      pendingCount,
      processingCount,
      deadLetterCount,
      sentCount,
      oldestPendingAgeSeconds,
      lastFailure: lastFailed
        ? {
            occurredAt: lastFailed.updatedAt,
            status: lastFailed.status,
            error: lastFailed.lastError?.slice(0, 200) ?? null,
          }
        : null,
    };
  }
}
