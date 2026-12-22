import { SetMetadata } from '@nestjs/common';

export type RateLimitScope = 'ip' | 'user' | 'tenant' | 'ip_or_user';

export interface RateLimitPolicy {
  category: string;
  scope: RateLimitScope;
  limit?: number;
  windowSeconds?: number;
  limitEnvKey?: string;
  windowEnvKey?: string;
  defaultLimit: number;
  defaultWindowSeconds: number;
  sensitive?: boolean;
}

export const RATE_LIMIT_KEY = 'rateLimitPolicy';
export const SKIP_RATE_LIMIT_KEY = 'skipRateLimit';

export const RateLimit = (policy: RateLimitPolicy) => SetMetadata(RATE_LIMIT_KEY, policy);
export const SkipRateLimit = () => SetMetadata(SKIP_RATE_LIMIT_KEY, true);
