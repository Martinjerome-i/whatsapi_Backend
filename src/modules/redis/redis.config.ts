import { ConfigService } from '@nestjs/config';
import type { RedisOptions } from 'ioredis';

export function buildRedisOptions(configService: ConfigService): RedisOptions {
  const redisUrl = configService.get<string>('REDIS_URL');
  const connectTimeout = configService.get<number>('REDIS_CONNECT_TIMEOUT_MS', 5000);
  const tlsEnabled = Boolean(configService.get<boolean>('REDIS_TLS', false));

  const baseOptions: RedisOptions = {
    connectTimeout,
    maxRetriesPerRequest: null, // Required by BullMQ
    enableReadyCheck: true,
    lazyConnect: true,
    retryStrategy: (times: number) => {
      // Bounded exponential-like backoff capped at 5s
      return Math.min(times * 250, 5000);
    },
  };

  if (redisUrl) {
    const parsed = new URL(redisUrl);
    return {
      ...baseOptions,
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 6379,
      username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      ...(parsed.protocol === 'rediss:' || tlsEnabled ? { tls: {} } : {}),
    };
  }

  const host = configService.get<string>('REDIS_HOST', 'localhost');
  const port = configService.get<number>('REDIS_PORT', 6379);
  const password = configService.get<string>('REDIS_PASSWORD') || undefined;

  return {
    ...baseOptions,
    host,
    port,
    password,
    ...(tlsEnabled ? { tls: {} } : {}),
  };
}
