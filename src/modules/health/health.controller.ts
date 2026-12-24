import { Controller, Get, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { SkipRateLimit } from '../rate-limit/rate-limit.decorator.js';
import { RedisService } from '../redis/redis.service.js';
import { WorkerHeartbeatService } from './worker-heartbeat.service.js';

@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
    private readonly heartbeatService: WorkerHeartbeatService,
  ) {}

  private getRuntimeLabel(): 'combined' | 'worker' | 'api' {
    if (process.env.APP_RUNTIME_MODE === 'combined') {
      return 'combined';
    }
    return process.env.IS_WORKER_RUNTIME === 'true' ? 'worker' : 'api';
  }

  @Public()
  @SkipRateLimit()
  @Get('live')
  live() {
    return {
      status: 'ok',
      runtime: this.getRuntimeLabel(),
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @SkipRateLimit()
  @Get('ready')
  async ready() {
    let dbOk = false;
    let workerSummary: Awaited<ReturnType<WorkerHeartbeatService['getHeartbeatSummary']>> | null =
      null;

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbOk = true;
    } catch (err) {
      const code = (err as { code?: string; name?: string })?.code ?? (err as Error)?.name ?? 'UNKNOWN';
      this.logger.warn(`Database readiness check failed [code=${code}]`);
      dbOk = false;
    }

    if (dbOk) {
      try {
        workerSummary = await this.heartbeatService.getHeartbeatSummary();
      } catch (err) {
        const code = (err as { code?: string; name?: string })?.code ?? (err as Error)?.name ?? 'UNKNOWN';
        this.logger.warn(`Worker heartbeat readiness query failed [code=${code}]`);
      }
    }

    const redis = await this.redisService.pingHealth();
    const redisRequired = Boolean(
      this.configService.get<boolean>('RATE_LIMIT_REDIS_REQUIRED', false),
    );
    const workerRequired = this.heartbeatService.isHeartbeatRequired();
    const workerOk = !workerRequired || (workerSummary !== null && workerSummary.healthyCount > 0);
    const ready = dbOk && (!redisRequired || redis.ok) && workerOk;

    const payload = {
      status: ready ? 'ready' : 'not_ready',
      runtime: this.getRuntimeLabel(),
      checks: {
        database: { ok: dbOk },
        redis: {
          ok: redis.ok,
          enabled: redis.enabled,
          status: redis.status,
        },
        worker: workerSummary
          ? {
              ok: workerOk,
              required: workerSummary.required,
              healthyCount: workerSummary.healthyCount,
              staleCount: workerSummary.staleCount,
              latestAgeMs: workerSummary.latestAgeMs,
            }
          : { ok: false, required: workerRequired },
      },
      timestamp: new Date().toISOString(),
    };

    if (!ready) {
      throw new ServiceUnavailableException(payload);
    }

    return payload;
  }

  @Public()
  @SkipRateLimit()
  @Get()
  async health() {
    return this.ready();
  }
}
