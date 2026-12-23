import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  type WAVersion,
  type WASocket,
} from '@whiskeysockets/baileys';
import { InstanceStatus } from '@prisma/client';
import QRCode from 'qrcode';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WebhookService } from '../webhooks/webhook.service.js';
import { WhatsAppAuthStateService } from './whatsapp-auth-state.service.js';
import { WhatsAppEngineConfig } from './whatsapp-engine.config.js';
import { WhatsAppEventHandler } from './whatsapp-event.handler.js';
import { WhatsAppInstanceLockService } from './whatsapp-instance-lock.service.js';

export interface ManagedSocketEntry {
  instanceId: string;
  tenantId: string;
  sock: WASocket;
  lockToken: string;
  status: InstanceStatus;
  phoneNumber: string | null;
  renewTimer: NodeJS.Timeout;
  reconnectTimer?: NodeJS.Timeout;
  manualClose: boolean;
  closing: boolean;
}

const silentBaileysLogger = {
  level: 'silent',
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => silentBaileysLogger,
};

@Injectable()
export class WhatsAppSocketManager implements OnModuleDestroy {
  private readonly logger = new Logger(WhatsAppSocketManager.name);
  private readonly sockets = new Map<string, ManagedSocketEntry>();
  private readonly inFlightStarts = new Map<string, Promise<ManagedSocketEntry>>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly pendingReconnectTimers = new Map<string, NodeJS.Timeout>();
  private cachedWaVersion: WAVersion | null = null;
  private isShuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly authStateService: WhatsAppAuthStateService,
    private readonly lockService: WhatsAppInstanceLockService,
    private readonly engineConfig: WhatsAppEngineConfig,
    private readonly eventHandler: WhatsAppEventHandler,
    @Optional() private readonly webhookService?: WebhookService,
  ) {
    if (process.env.IS_WORKER_RUNTIME !== 'true') {
      throw new Error('WhatsAppSocketManager may only be instantiated in the Worker runtime');
    }
  }

  hasActiveSocket(instanceId: string): boolean {
    return this.sockets.has(instanceId);
  }

  getAuthorizedSocket(instanceId: string, tenantId: string): WASocket | null {
    const entry = this.sockets.get(instanceId);
    if (!entry || entry.closing || entry.tenantId !== tenantId || entry.status !== 'AUTHORIZED') {
      return null;
    }
    return entry.sock;
  }

  getActiveSocketCount(): number {
    return this.sockets.size;
  }

  private async getWaVersion(): Promise<WAVersion> {
    if (this.cachedWaVersion) {
      return this.cachedWaVersion;
    }
    try {
      const { version } = await fetchLatestBaileysVersion();
      this.cachedWaVersion = version;
      return version;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Version fetch failed';
      this.logger.warn(`fetchLatestBaileysVersion failed, using fallback: ${msg}`);
      return [2, 3000, 1015901307];
    }
  }

  async startSocket(
    instanceId: string,
    tenantId: string,
    phoneNumber?: string,
  ): Promise<ManagedSocketEntry> {
    const pendingTimer = this.pendingReconnectTimers.get(instanceId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingReconnectTimers.delete(instanceId);
    }

    const existing = this.sockets.get(instanceId);
    if (existing && !existing.closing) {
      return existing;
    }

    const pending = this.inFlightStarts.get(instanceId);
    if (pending) {
      return pending;
    }

    const startPromise = this.initializeSocket(instanceId, tenantId, phoneNumber).finally(() => {
      this.inFlightStarts.delete(instanceId);
    });
    this.inFlightStarts.set(instanceId, startPromise);
    return startPromise;
  }

  private async initializeSocket(
    instanceId: string,
    tenantId: string,
    phoneNumber?: string,
  ): Promise<ManagedSocketEntry> {
    const instance = await this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: { id: true, tenantId: true },
    });
    if (!instance) {
      throw new Error(`WhatsApp instance ${instanceId} not found for tenant`);
    }

    const lockTtl = this.engineConfig.getLockTtlMs();
    const lock = await this.lockService.acquireLock(instanceId, lockTtl);
    if (!lock.acquired || !lock.token) {
      throw new Error(`Failed to acquire distributed lock for ${instanceId}: ${lock.reason}`);
    }

    const lockToken = lock.token;
    let sock: WASocket | null = null;
    let renewTimer: NodeJS.Timeout | null = null;

    try {
      await this.prisma.whatsappInstance.update({
        where: { id: instanceId },
        data: { status: 'CONNECTING' },
      });

      const { state, saveCreds } = await this.authStateService.getAuthState(instanceId);
      const version = await this.getWaVersion();

      sock = makeWASocket({
        version,
        auth: state,
        logger: silentBaileysLogger,
        browser: this.engineConfig.getBrowserTuple(),
        syncFullHistory: false,
      });

      renewTimer = setInterval(() => {
        void this.handleLockRenewal(instanceId, lockToken, lockTtl);
      }, this.engineConfig.getLockRenewIntervalMs());

      const entry: ManagedSocketEntry = {
        instanceId,
        tenantId,
        sock,
        lockToken,
        status: 'CONNECTING',
        phoneNumber: null,
        renewTimer,
        manualClose: false,
        closing: false,
      };
      this.sockets.set(instanceId, entry);

      if (phoneNumber && !state.creds.registered) {
        const cleanDigits = phoneNumber.replace(/\D/g, '');
        if (cleanDigits.length >= 7) {
          try {
            const pairingCode = await sock.requestPairingCode(cleanDigits);
            await this.cacheQrOrPairing(tenantId, instanceId, { pairingCode });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Pairing code request failed';
            this.logger.warn(`Failed requesting pairing code for ${instanceId}: ${msg}`);
          }
        }
      }

      sock.ev.on('creds.update', () => {
        void saveCreds().catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : 'creds.update persistence error';
          this.logger.error(`Failed saving creds for ${instanceId}: ${msg}`);
        });
      });

      sock.ev.on('connection.update', (update) => {
        void this.handleConnectionUpdate(entry, update);
      });

      sock.ev.on('messages.upsert', (upsert) => {
        void this.eventHandler.handleMessagesUpsert(instanceId, tenantId, upsert);
      });

      sock.ev.on('messages.update', (updates) => {
        void this.eventHandler.handleMessagesUpdate(instanceId, tenantId, updates);
      });

      sock.ev.on('message-receipt.update', (receipts) => {
        void this.eventHandler.handleMessageReceiptUpdate(instanceId, tenantId, receipts);
      });

      return entry;
    } catch (err) {
      if (renewTimer) clearInterval(renewTimer);
      try {
        sock?.end(undefined);
      } catch {
        // Ignore close error on failed init
      }
      this.sockets.delete(instanceId);
      await this.lockService.releaseLock(instanceId, lockToken);
      throw err;
    }
  }

  private async handleLockRenewal(instanceId: string, token: string, ttlMs: number): Promise<void> {
    const entry = this.sockets.get(instanceId);
    if (!entry || entry.closing || entry.lockToken !== token) {
      return;
    }
    const renewed = await this.lockService.renewLock(instanceId, token, ttlMs);
    if (!renewed) {
      this.logger.warn(`Lost Redis lease lock for ${instanceId}; tearing down socket`);
      const wasManual = entry.manualClose;
      await this.cleanupEntry(entry, 'DISCONNECTED');
      if (!wasManual && !this.isShuttingDown) {
        this.scheduleReconnect(instanceId, entry.tenantId);
      }
    }
  }

  private async cacheQrOrPairing(
    tenantId: string,
    instanceId: string,
    payload: { qr?: string; qrDataUrl?: string; pairingCode?: string },
  ): Promise<void> {
    const client = this.redisService.getClient();
    if (!client || !this.redisService.isReady()) {
      return;
    }
    try {
      await client.set(
        `wa:qr:${tenantId}:${instanceId}`,
        JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }),
        'EX',
        60,
      );
    } catch {
      // Ignore Redis cache write error
    }
  }

  private async clearQrCache(tenantId: string, instanceId: string): Promise<void> {
    const client = this.redisService.getClient();
    if (!client || !this.redisService.isReady()) {
      return;
    }
    try {
      await client.del(`wa:qr:${tenantId}:${instanceId}`);
    } catch {
      // Ignore Redis cache delete error
    }
  }

  private async handleConnectionUpdate(
    entry: ManagedSocketEntry,
    update: { connection?: string; lastDisconnect?: { error?: unknown }; qr?: string },
  ): Promise<void> {
    if (entry.closing) {
      return;
    }

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      entry.status = 'QR';
      const qrDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 }).catch(() => undefined);
      await this.cacheQrOrPairing(entry.tenantId, entry.instanceId, { qr, qrDataUrl });
      await this.prisma.whatsappInstance
        .update({ where: { id: entry.instanceId }, data: { status: 'QR' } })
        .catch(() => {});
      void this.webhookService
        ?.dispatchEvent({
          tenantId: entry.tenantId,
          instanceId: entry.instanceId,
          eventType: 'INSTANCE_STATE_CHANGED',
          idempotencyKey: `inst-state:${entry.instanceId}:QR:${Date.now()}`,
          payload: { status: 'QR', phoneNumber: null },
        })
        .catch(() => {});
    }

    if (connection === 'open') {
      entry.status = 'AUTHORIZED';
      this.reconnectAttempts.delete(entry.instanceId);
      const rawId = entry.sock.user?.id || '';
      entry.phoneNumber = rawId.split(':')[0].split('@')[0] || null;
      await this.clearQrCache(entry.tenantId, entry.instanceId);
      await this.prisma.whatsappInstance
        .update({
          where: { id: entry.instanceId },
          data: {
            status: 'AUTHORIZED',
            phoneNumber: entry.phoneNumber,
            lastConnectedAt: new Date(),
          },
        })
        .catch(() => {});
      void this.webhookService
        ?.dispatchEvent({
          tenantId: entry.tenantId,
          instanceId: entry.instanceId,
          eventType: 'INSTANCE_STATE_CHANGED',
          idempotencyKey: `inst-state:${entry.instanceId}:AUTHORIZED:${Date.now()}`,
          payload: { status: 'AUTHORIZED', phoneNumber: entry.phoneNumber },
        })
        .catch(() => {});
      this.logger.log(`Instance ${entry.instanceId} authorized`);
    }

    if (connection === 'close') {
      const errObj = lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
      const statusCode = errObj?.output?.statusCode ?? null;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;

      await this.clearQrCache(entry.tenantId, entry.instanceId);
      await this.cleanupEntry(entry, isLoggedOut ? 'LOGGED_OUT' : 'DISCONNECTED');

      if (isLoggedOut) {
        this.reconnectAttempts.delete(entry.instanceId);
        await this.authStateService.clearAuthState(entry.instanceId).catch(() => {});
      } else if (!entry.manualClose && !this.isShuttingDown) {
        this.scheduleReconnect(entry.instanceId, entry.tenantId);
      }
    }
  }

  private scheduleReconnect(instanceId: string, tenantId: string): void {
    const attempt = (this.reconnectAttempts.get(instanceId) ?? 0) + 1;
    if (attempt > 5) {
      this.logger.warn(`Max reconnect attempts reached for ${instanceId}; stopping retries`);
      this.reconnectAttempts.delete(instanceId);
      return;
    }
    this.reconnectAttempts.set(instanceId, attempt);

    const baseDelay = Math.min(3000 * 2 ** (attempt - 1), 60_000);
    const delayMs = Math.floor(baseDelay * (0.85 + Math.random() * 0.3));

    const timer = setTimeout(() => {
      this.pendingReconnectTimers.delete(instanceId);
      if (!this.isShuttingDown) {
        void this.startSocket(instanceId, tenantId).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : 'Reconnect failed';
          this.logger.warn(`Reconnect attempt ${attempt} failed for ${instanceId}: ${msg}`);
        });
      }
    }, delayMs);

    this.pendingReconnectTimers.set(instanceId, timer);
  }

  private async cleanupEntry(entry: ManagedSocketEntry, finalStatus: InstanceStatus): Promise<void> {
    if (entry.closing) {
      return;
    }
    entry.closing = true;
    clearInterval(entry.renewTimer);
    this.sockets.delete(entry.instanceId);

    try {
      entry.sock.ev.removeAllListeners('creds.update');
      entry.sock.ev.removeAllListeners('connection.update');
      entry.sock.ev.removeAllListeners('messages.upsert');
      entry.sock.ev.removeAllListeners('messages.update');
      entry.sock.ev.removeAllListeners('message-receipt.update');
      entry.sock.end(undefined);
    } catch {
      // Ignore socket close error
    }

    await this.authStateService.flushPendingWrites(entry.instanceId);
    await this.lockService.releaseLock(entry.instanceId, entry.lockToken);

    await this.prisma.whatsappInstance
      .update({
        where: { id: entry.instanceId },
        data: {
          status: finalStatus,
          lastDisconnectedAt: new Date(),
          ...(finalStatus === 'LOGGED_OUT' ? { phoneNumber: null } : {}),
        },
      })
      .catch(() => {});

    void this.webhookService
      ?.dispatchEvent({
        tenantId: entry.tenantId,
        instanceId: entry.instanceId,
        eventType: 'INSTANCE_STATE_CHANGED',
        idempotencyKey: `inst-state:${entry.instanceId}:${finalStatus}:${Date.now()}`,
        payload: {
          status: finalStatus,
          phoneNumber: finalStatus === 'LOGGED_OUT' ? null : entry.phoneNumber,
        },
      })
      .catch(() => {});
  }

  async disconnectInstance(instanceId: string): Promise<void> {
    const pendingTimer = this.pendingReconnectTimers.get(instanceId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingReconnectTimers.delete(instanceId);
    }
    this.reconnectAttempts.delete(instanceId);

    const entry = this.sockets.get(instanceId);
    if (!entry) {
      return;
    }
    entry.manualClose = true;
    await this.cleanupEntry(entry, 'DISCONNECTED');
  }

  async logoutInstance(instanceId: string): Promise<void> {
    const pendingTimer = this.pendingReconnectTimers.get(instanceId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingReconnectTimers.delete(instanceId);
    }
    this.reconnectAttempts.delete(instanceId);

    const entry = this.sockets.get(instanceId);
    if (entry) {
      entry.manualClose = true;
      try {
        if (entry.status === 'AUTHORIZED') {
          await Promise.race([
            entry.sock.logout(),
            new Promise((resolve) => setTimeout(resolve, 6000)),
          ]);
        }
      } catch {
        // Ignore logout socket timeout
      }
      await this.clearQrCache(entry.tenantId, entry.instanceId);
      await this.cleanupEntry(entry, 'LOGGED_OUT');
    }
    await this.authStateService.clearAuthState(instanceId);
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    for (const timer of this.pendingReconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingReconnectTimers.clear();
    const entries = Array.from(this.sockets.values());
    for (const entry of entries) {
      entry.manualClose = true;
    }
    await Promise.allSettled(entries.map((entry) => this.cleanupEntry(entry, 'DISCONNECTED')));
  }
}
