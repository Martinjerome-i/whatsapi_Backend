import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import {
  requestContextStorage,
  sanitizeCorrelationId,
} from '../../common/observability/request-context.js';
import { EmailOutboxService } from './email-outbox.service.js';
import { EmailJobData, EmailService } from './email.service.js';
import { classifySmtpError } from './smtp-error-classifier.js';

@Processor('email', {
  concurrency: Number(process.env.EMAIL_WORKER_CONCURRENCY || 5),
})
export class EmailProcessor extends WorkerHost {
  private readonly logger = new Logger(EmailProcessor.name);

  constructor(
    private readonly emailService: EmailService,
    private readonly outboxService: EmailOutboxService,
  ) {
    super();
  }

  async process(job: Job<EmailJobData>): Promise<void> {
    const correlationId = sanitizeCorrelationId(job.data.correlationId);
    return requestContextStorage.run({ correlationId, operation: 'email_job' }, async () => {
      const { outboxId } = job.data;

      if (outboxId) {
        const claimed = await this.outboxService.claimForProcessing(outboxId);
        if (!claimed) {
          this.logger.debug(`Outbox [${outboxId}] already claimed or sent; skipping duplicate`);
          return;
        }
      }

      try {
        await this.emailService.sendNow(job.data);
        if (outboxId) {
          await this.outboxService.markSent(outboxId);
        }
      } catch (error) {
        const classified = classifySmtpError(error);
        const isPermanent = classified.category === 'PERMANENT';
        if (outboxId) {
          const nextStatus = await this.outboxService.markAttemptFailed(
            outboxId,
            classified.message,
            isPermanent,
          );
          if (nextStatus === 'DEAD_LETTER') {
            throw new UnrecoverableError(classified.message);
          }
        } else if (isPermanent) {
          throw new UnrecoverableError(classified.message);
        }
        throw error;
      }
    });
  }
}
