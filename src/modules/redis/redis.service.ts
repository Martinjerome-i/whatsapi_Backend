import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { buildRedisOptions } from './redis.config.js';

export interface RedisHealthStatus {
  ok: boolean;
  enabled: boolean;
  status: string;
  latencyMs?: number;
  error?: string;
}

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private isShuttingDown = false;

  constructor(private readonly configService: ConfigService) {}

  isQueueEnabled(): boolean {
    return Boolean(this.configService.get<boolean>('EMAIL_QUEUE_ENABLED', false));
  }

  isWhatsAppQueueEnabled(): boolean {
    return (
      Boolean(this.configService.get<boolean>('WA_QUEUE_ENABLED', false)) ||
      this.isQueueEnabled()
    );
  }

  getClient(): Redis | null {
    if (!this.isWhatsAppQueueEnabled()) {
      return null;
    }

    if (!this.client) {
      const options = buildRedisOptions(this.configService);
      this.client = new Redis(options);

      this.client.on('error', (err: Error) => {
        if (!this.isShuttingDown) {
          this.logger.warn(`Redis connection error: ${err.message}`);
        }
      });

      this.client.on('ready', () => {
        this.logger.log('Redis connection ready');
      });

      this.client.on('reconnecting', () => {
        if (!this.isShuttingDown) {
          this.logger.warn('Redis reconnecting...');
        }
      });
    }

    return this.client;
  }

  async onModuleInit(): Promise<void> {
    const client = this.getClient();
    if (!client) {
      return;
    }

    try {
      await client.connect();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Initial Redis connect failed';
      this.logger.warn(`Redis unavailable on startup (will retry in background): ${msg}`);
    }
  }

  isReady(): boolean {
    return this.client?.status === 'ready';
  }

  async waitUntilReady(timeoutMs = 10000): Promise<boolean> {
    if (!this.isWhatsAppQueueEnabled()) {
      return false;
    }

    const client = this.getClient();
    if (!client) {
      return false;
    }
    if (client.status === 'ready') {
      return true;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.off('ready', onReady);
        client.off('end', onEnd);
        resolve(ok);
      };
      const onReady = () => done(true);
      const onEnd = () => done(false);
      const timer = setTimeout(() => done(client.status === 'ready'), timeoutMs);
      client.once('ready', onReady);
      client.once('end', onEnd);
    });
  }

  async pingHealth(): Promise<RedisHealthStatus> {
    if (!this.isWhatsAppQueueEnabled()) {
      return {
        ok: false,
        enabled: false,
        status: 'disabled',
        error: 'WA_QUEUE_ENABLED=false and EMAIL_QUEUE_ENABLED=false',
      };
    }

    const client = this.getClient();
    if (!client) {
      return { ok: false, enabled: true, status: 'uninitialized' };
    }

    if (client.status !== 'ready') {
      return {
        ok: false,
        enabled: true,
        status: client.status,
        error: `Redis client is ${client.status}`,
      };
    }

    const start = Date.now();
    try {
      const pong = await client.ping();
      return {
        ok: pong === 'PONG',
        enabled: true,
        status: client.status,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        enabled: true,
        status: client.status,
        error: err instanceof Error ? err.message : 'Redis ping failed',
      };
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.isShuttingDown = true;
    if (!this.client) {
      return;
    }

    const client = this.client;
    this.client = null;
    try {
      await Promise.race([
        client.quit(),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch {
      // Ignore quit errors on already-closed socket
    } finally {
      client.disconnect();
    }
  }
}
