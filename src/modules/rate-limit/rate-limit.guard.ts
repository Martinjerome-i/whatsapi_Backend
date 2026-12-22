import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator.js';
import {
  RATE_LIMIT_KEY,
  RateLimitPolicy,
  SKIP_RATE_LIMIT_KEY,
} from './rate-limit.decorator.js';
import { RateLimitService } from './rate-limit.service.js';

const DEFAULT_POLICY: RateLimitPolicy = {
  category: 'global_default',
  scope: 'ip_or_user',
  defaultLimit: 60,
  defaultWindowSeconds: 60,
  sensitive: false,
};

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly configService: ConfigService,
    private readonly rateLimitService: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) {
      return true;
    }

    const policy =
      this.reflector.getAllAndOverride<RateLimitPolicy>(RATE_LIMIT_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? DEFAULT_POLICY;

    const limit = policy.limitEnvKey
      ? this.configService.get<number>(policy.limitEnvKey, policy.defaultLimit)
      : (policy.limit ?? policy.defaultLimit);
    const windowSeconds = policy.windowEnvKey
      ? this.configService.get<number>(policy.windowEnvKey, policy.defaultWindowSeconds)
      : (policy.windowSeconds ?? policy.defaultWindowSeconds);

    const request = context.switchToHttp().getRequest<
      FastifyRequest & {
        user?: AuthenticatedUser;
        params?: Record<string, string | undefined>;
      }
    >();
    const reply = context.switchToHttp().getResponse<FastifyReply>();

    const ip = request.ip || 'unknown';
    const userId = request.user?.userId;
    const tenantId =
      request.params?.tenantId?.trim() ||
      (typeof request.headers['x-tenant-id'] === 'string'
        ? request.headers['x-tenant-id'].trim()
        : undefined);

    let scopeType = 'ip';
    let identifier = ip;

    if (policy.scope === 'user' && userId) {
      scopeType = 'user';
      identifier = userId;
    } else if (policy.scope === 'tenant' && tenantId) {
      scopeType = 'tenant';
      // Include actor identity so non-members cannot exhaust another tenant's quota before TenantGuard runs
      identifier = userId ? `${tenantId}:${userId}` : `${tenantId}:${ip}`;
    } else if (policy.scope === 'ip_or_user') {
      if (userId) {
        scopeType = 'user';
        identifier = userId;
      } else {
        scopeType = 'ip';
        identifier = ip;
      }
    }

    const result = await this.rateLimitService.consume({
      category: policy.category,
      scopeType,
      identifier,
      limit,
      windowSeconds,
      sensitive: policy.sensitive,
    });

    void reply.header('X-RateLimit-Limit', String(result.limit));
    void reply.header('X-RateLimit-Remaining', String(result.remaining));
    void reply.header('X-RateLimit-Reset', String(result.resetEpochSeconds));

    if (!result.allowed) {
      void reply.header('Retry-After', String(result.retryAfterSeconds));

      if (result.mode === 'redis_required_unavailable') {
        throw new ServiceUnavailableException(
          'Rate limiting service temporarily unavailable',
        );
      }

      this.logger.warn(
        `Rate limit exceeded [category=${policy.category}, scope=${scopeType}, mode=${result.mode}]`,
      );

      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too many requests. Please try again later.',
          retryAfter: result.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }
}
