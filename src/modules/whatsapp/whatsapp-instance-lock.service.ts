import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RedisService } from '../redis/redis.service.js';

export interface LockAcquireResult {
  acquired: boolean;
  token?: string;
  reason?: 'already_locked' | 'redis_unavailable' | 'redis_error';
}

const RENEW_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

const RELEASE_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

@Injectable()
export class WhatsAppInstanceLockService {
  private readonly logger = new Logger(WhatsAppInstanceLockService.name);

  constructor(private readonly redisService: RedisService) {}

  buildLockKey(instanceId: string): string {
    return `wa:lock:instance:${instanceId}`;
  }

  async acquireLock(instanceId: string, ttlMs = 30_000): Promise<LockAcquireResult> {
    const client = this.redisService.getClient();
    if (!client || !this.redisService.isReady()) {
      return { acquired: false, reason: 'redis_unavailable' };
    }

    const key = this.buildLockKey(instanceId);
    const token = `${process.pid}:${randomUUID()}`;

    try {
      const res = await client.set(key, token, 'PX', ttlMs, 'NX');
      if (res === 'OK') {
        return { acquired: true, token };
      }
      return { acquired: false, reason: 'already_locked' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Redis lock error';
      this.logger.warn(`Failed to acquire lock [instanceId=${instanceId}]: ${msg}`);
      return { acquired: false, reason: 'redis_error' };
    }
  }

  async renewLock(instanceId: string, token: string, ttlMs = 30_000): Promise<boolean> {
    const client = this.redisService.getClient();
    if (!client || !this.redisService.isReady()) {
      return false;
    }

    try {
      const res = await client.eval(RENEW_LOCK_LUA, 1, this.buildLockKey(instanceId), token, String(ttlMs));
      return Number(res) === 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Redis renew error';
      this.logger.warn(`Failed to renew lock [instanceId=${instanceId}]: ${msg}`);
      return false;
    }
  }

  async releaseLock(instanceId: string, token: string): Promise<boolean> {
    const client = this.redisService.getClient();
    if (!client || !this.redisService.isReady()) {
      return false;
    }

    try {
      const res = await client.eval(RELEASE_LOCK_LUA, 1, this.buildLockKey(instanceId), token);
      return Number(res) === 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Redis release error';
      this.logger.warn(`Failed to release lock [instanceId=${instanceId}]: ${msg}`);
      return false;
    }
  }
}
