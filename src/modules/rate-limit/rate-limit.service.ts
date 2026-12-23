import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { RedisService } from '../redis/redis.service.js';

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetEpochSeconds: number;
  mode: 'redis' | 'local_fallback' | 'disabled' | 'redis_required_unavailable';
}

interface LocalCounterEntry {
  count: number;
  expiresAtMs: number;
}

const ATOMIC_INCR_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {current, ttl}
`;

@Injectable()
export class RateLimitService {
  private readonly logger = new Logger(RateLimitService.name);
  private readonly localCounters = new Map<string, LocalCounterEntry>();
  private degradedModeLogged = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
  ) {}

  isEnabled(): boolean {
    return Boolean(this.configService.get<boolean>('RATE_LIMIT_ENABLED', true));
  }

  isRedisRequired(): boolean {
    return Boolean(this.configService.get<boolean>('RATE_LIMIT_REDIS_REQUIRED', false));
  }

  buildSafeKey(category: string, scopeType: string, rawIdentifier: string): string {
    const prefix = this.configService.get<string>('RATE_LIMIT_KEY_PREFIX')?.trim() || 'rl:v1';
    const hashedId = createHash('sha256').update(rawIdentifier).digest('hex').slice(0, 24);
    return `${prefix}:${category}:${scopeType}:${hashedId}`;
  }

  private checkLocalFallback(
    key: string,
    limit: number,
    windowMs: number,
  ): RateLimitCheckResult {
    const now = Date.now();
    // Bounded cleanup to avoid unbounded memory growth
    if (this.localCounters.size > 10_000) {
      for (const [k, v] of this.localCounters.entries()) {
        if (v.expiresAtMs <= now) {
          this.localCounters.delete(k);
        }
      }
    }

    const existing = this.localCounters.get(key);
    let entry: LocalCounterEntry;

    if (!existing || existing.expiresAtMs <= now) {
      entry = { count: 1, expiresAtMs: now + windowMs };
      this.localCounters.set(key, entry);
    } else {
      existing.count += 1;
      entry = existing;
    }

    const ttlMs = Math.max(1000, entry.expiresAtMs - now);
    const retryAfterSeconds = Math.ceil(ttlMs / 1000);
    const remaining = Math.max(0, limit - entry.count);

    return {
      allowed: entry.count <= limit,
      limit,
      remaining,
      retryAfterSeconds,
      resetEpochSeconds: Math.ceil(entry.expiresAtMs / 1000),
      mode: 'local_fallback',
    };
  }

  async consume(params: {
    category: string;
    scopeType: string;
    identifier: string;
    limit: number;
    windowSeconds: number;
    sensitive?: boolean;
  }): Promise<RateLimitCheckResult> {
    const { category, scopeType, identifier, limit, windowSeconds, sensitive } = params;
    const windowMs = windowSeconds * 1000;

    if (!this.isEnabled()) {
      return {
        allowed: true,
        limit,
        remaining: limit,
        retryAfterSeconds: 0,
        resetEpochSeconds: Math.ceil((Date.now() + windowMs) / 1000),
        mode: 'disabled',
      };
    }

    const key = this.buildSafeKey(category, scopeType, identifier);
    const redisClient = this.redisService.getClient();

    if (redisClient && this.redisService.isReady()) {
      try {
        const result = (await redisClient.eval(
          ATOMIC_INCR_LUA,
          1,
          key,
          String(windowMs),
        )) as [number, number];

        if (this.degradedModeLogged) {
          this.degradedModeLogged = false;
          this.logger.log('Rate limiter recovered: distributed Redis protection active');
        }

        const count = Number(result[0]);
        const ttlMs = Math.max(1000, Number(result[1]) > 0 ? Number(result[1]) : windowMs);
        const retryAfterSeconds = Math.ceil(ttlMs / 1000);

        return {
          allowed: count <= limit,
          limit,
          remaining: Math.max(0, limit - count),
          retryAfterSeconds,
          resetEpochSeconds: Math.ceil((Date.now() + ttlMs) / 1000),
          mode: 'redis',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Redis eval error';
        this.logger.warn(`Redis rate limit failed [${category}]: ${msg}`);
      }
    }

    if (this.isRedisRequired() && sensitive) {
      if (!this.degradedModeLogged) {
        this.degradedModeLogged = true;
        this.logger.error(
          `Redis unavailable and RATE_LIMIT_REDIS_REQUIRED=true; rejecting sensitive request [${category}]`,
        );
      }
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds: 30,
        resetEpochSeconds: Math.ceil((Date.now() + 30_000) / 1000),
        mode: 'redis_required_unavailable',
      };
    }

    if (!this.degradedModeLogged) {
      this.degradedModeLogged = true;
      this.logger.warn(
        `Rate limiter running in degraded single-instance fallback mode (Redis unavailable)`,
      );
    }

    // Conservative emergency fallback (same or tighter limit)
    return this.checkLocalFallback(key, limit, windowMs);
  }
}
