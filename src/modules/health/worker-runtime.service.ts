import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service.js';
import { WhatsAppMessageRecoveryService } from '../whatsapp/whatsapp-message-recovery.service.js';
import { MetricsService } from './metrics.service.js';
import { WorkerHeartbeatService } from './worker-heartbeat.service.js';

@Injectable()
export class WorkerRuntimeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkerRuntimeService.name);
  private started = false;
  private isShuttingDown = false;
  private activeBatch: Promise<void> | null = null;
  private activeWaRecovery: Promise<void> | null = null;
  private activeHeartbeat: Promise<boolean> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private waPollTimer: NodeJS.Timeout | null = null;
  private hbTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly heartbeatService: WorkerHeartbeatService,
    private readonly metricsService: MetricsService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly waMessageRecoveryService?: WhatsAppMessageRecoveryService,
  ) {
    if (process.env.IS_WORKER_RUNTIME !== 'true') {
      throw new Error('WorkerRuntimeService may only be instantiated when worker runtime is enabled');
    }
  }

  private async runEmailPoll(): Promise<void> {
    if (this.isShuttingDown || this.activeBatch || !this.emailService) return;
    this.activeBatch = (async () => {
      const res = await this.emailService!.processOutboxBatch();
      if (res.processed > 0) {
        this.metricsService.recordEmailBatch(res.processed, res.sent, res.failed);
      }
    })()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Outbox poll error';
        this.logger.warn(`Outbox poll failed: ${msg}`);
      })
      .finally(() => {
        this.activeBatch = null;
      });
    await this.activeBatch;
  }

  private async runWaRecovery(): Promise<void> {
    if (this.isShuttingDown || this.activeWaRecovery || !this.waMessageRecoveryService) return;
    this.activeWaRecovery = this.waMessageRecoveryService
      .recoverPendingMessages()
      .then(() => undefined)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'WA message recovery error';
        this.logger.warn(`WA message recovery poll failed: ${msg}`);
      })
      .finally(() => {
        this.activeWaRecovery = null;
      });
    await this.activeWaRecovery;
  }

  private async runHeartbeat(): Promise<void> {
    if (this.isShuttingDown || this.activeHeartbeat) return;
    this.activeHeartbeat = this.heartbeatService
      .recordHeartbeat('running')
      .finally(() => {
        this.activeHeartbeat = null;
      });
    await this.activeHeartbeat;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.started || process.env.IS_WORKER_RUNTIME !== 'true') {
      return;
    }
    this.started = true;

    const pollIntervalMs = this.configService.get<number>('EMAIL_OUTBOX_POLL_INTERVAL_MS', 15000);
    const waPollIntervalMs = this.configService.get<number>('WA_OUTBOX_POLL_INTERVAL_MS', 15000);
    const heartbeatIntervalMs = this.configService.get<number>('WORKER_HEARTBEAT_INTERVAL_MS', 15000);

    await this.heartbeatService.recordHeartbeat('running');

    this.hbTimer = setInterval(() => {
      void this.runHeartbeat();
    }, heartbeatIntervalMs);

    this.pollTimer = setInterval(() => {
      void this.runEmailPoll();
    }, pollIntervalMs);

    this.waPollTimer = setInterval(() => {
      void this.runWaRecovery();
    }, waPollIntervalMs);

    this.logger.log(
      `Worker runtime loops started [instanceId=${this.heartbeatService.workerInstanceId}, poll=${pollIntervalMs}ms, waPoll=${waPollIntervalMs}ms, heartbeat=${heartbeatIntervalMs}ms]`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.isShuttingDown = true;
    this.started = false;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.waPollTimer) {
      clearInterval(this.waPollTimer);
      this.waPollTimer = null;
    }
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }

    await this.heartbeatService.recordHeartbeat('stopping');
    if (this.activeHeartbeat) await this.activeHeartbeat;
    if (this.activeBatch) await this.activeBatch;
    if (this.activeWaRecovery) await this.activeWaRecovery;
    await this.heartbeatService.recordHeartbeat('stopped');
  }
}
