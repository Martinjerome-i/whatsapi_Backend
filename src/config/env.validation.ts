import { plainToInstance, Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  validateSync,
} from 'class-validator';

export enum Environment {
  Development = 'development',
  Production = 'production',
  Test = 'test',
}

const INVALID_BOOLEAN = Symbol('INVALID_BOOLEAN');

const toBoolean = ({ value, obj, key }: { value: unknown; obj?: Record<string, unknown>; key?: string }) => {
  const raw = obj && key && key in obj ? obj[key] : value;
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  }
  return INVALID_BOOLEAN;
};

export class EnvironmentVariables {
  @IsEnum(Environment)
  @IsOptional()
  NODE_ENV: Environment = Environment.Development;

  @IsInt()
  @Min(1)
  @Max(65535)
  @IsOptional()
  PORT: number = 4000;

  @IsString()
  @IsOptional()
  HOST: string = '0.0.0.0';

  @IsString()
  @IsNotEmpty()
  DATABASE_URL!: string;

  @IsString()
  @IsOptional()
  DIRECT_URL?: string;

  @IsString()
  @IsOptional()
  REDIS_URL?: string;

  @IsString()
  @IsOptional()
  REDIS_HOST: string = 'localhost';

  @IsInt()
  @Min(1)
  @Max(65535)
  @IsOptional()
  REDIS_PORT: number = 6379;

  @IsString()
  @IsOptional()
  REDIS_PASSWORD?: string;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  REDIS_TLS: boolean = false;

  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_SECRET!: string;

  @IsString()
  @IsOptional()
  JWT_ISSUER: string = 'whatsapi-backend';

  @IsString()
  @IsOptional()
  JWT_AUDIENCE: string = 'whatsapi-frontend';

  @IsString()
  @IsOptional()
  FRONTEND_URL: string = 'http://localhost:3000';

  @IsString()
  @IsOptional()
  APP_PUBLIC_URL: string = 'http://localhost:3000';

  @IsString()
  @IsOptional()
  CORS_ALLOWED_ORIGINS?: string;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  COOKIE_SECURE?: boolean;

  @IsIn(['lax', 'strict', 'none'])
  @IsOptional()
  COOKIE_SAME_SITE: 'lax' | 'strict' | 'none' = 'lax';

  @IsString()
  @IsOptional()
  SESSION_ENCRYPTION_KEY?: string;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  TRUST_PROXY: boolean = false;

  // Distributed Rate Limiting Configuration
  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  RATE_LIMIT_ENABLED: boolean = true;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  RATE_LIMIT_REDIS_REQUIRED: boolean = false;

  @IsString()
  @IsOptional()
  RATE_LIMIT_KEY_PREFIX?: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  AUTH_LOGIN_LIMIT: number = 5;

  @IsInt()
  @Min(1)
  @IsOptional()
  AUTH_LOGIN_WINDOW_SECONDS: number = 60;

  @IsInt()
  @Min(1)
  @IsOptional()
  AUTH_REGISTER_LIMIT: number = 5;

  @IsInt()
  @Min(1)
  @IsOptional()
  AUTH_REGISTER_WINDOW_SECONDS: number = 60;

  @IsInt()
  @Min(1)
  @IsOptional()
  AUTH_PASSWORD_RESET_LIMIT: number = 3;

  @IsInt()
  @Min(1)
  @IsOptional()
  AUTH_PASSWORD_RESET_WINDOW_SECONDS: number = 60;

  @IsInt()
  @Min(1)
  @IsOptional()
  EMAIL_RESEND_LIMIT: number = 3;

  @IsInt()
  @Min(1)
  @IsOptional()
  EMAIL_RESEND_WINDOW_SECONDS: number = 60;

  @IsInt()
  @Min(1)
  @IsOptional()
  INVITATION_LIMIT: number = 10;

  @IsInt()
  @Min(1)
  @IsOptional()
  INVITATION_WINDOW_SECONDS: number = 60;

  // SMTP & Email Workflow Configuration
  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  SMTP_ENABLED: boolean = false;

  @IsString()
  @IsOptional()
  SMTP_HOST?: string;

  @IsInt()
  @Min(1)
  @Max(65535)
  @IsOptional()
  SMTP_PORT: number = 587;

  @IsString()
  @IsOptional()
  SMTP_USER?: string;

  @IsString()
  @IsOptional()
  SMTP_PASSWORD?: string;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  SMTP_SECURE: boolean = false;

  @IsString()
  @IsOptional()
  SMTP_FROM_EMAIL?: string;

  @IsString()
  @IsOptional()
  SMTP_FROM_NAME: string = 'WhatsApp API SaaS';

  @IsInt()
  @Min(1000)
  @Max(60000)
  @IsOptional()
  SMTP_TIMEOUT_MS: number = 10000;

  @IsInt()
  @Min(500)
  @Max(30000)
  @IsOptional()
  REDIS_CONNECT_TIMEOUT_MS: number = 5000;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  EMAIL_QUEUE_ENABLED: boolean = false;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  WA_QUEUE_ENABLED: boolean = false;

  @IsInt()
  @Min(1)
  @Max(50)
  @IsOptional()
  EMAIL_WORKER_CONCURRENCY: number = 5;

  @IsInt()
  @Min(1000)
  @Max(300000)
  @IsOptional()
  EMAIL_OUTBOX_POLL_INTERVAL_MS: number = 15000;

  @IsInt()
  @Min(1000)
  @Max(300000)
  @IsOptional()
  WA_OUTBOX_POLL_INTERVAL_MS: number = 15000;

  // Worker Heartbeat & Observability
  @IsInt()
  @Min(1000)
  @Max(300000)
  @IsOptional()
  WORKER_HEARTBEAT_INTERVAL_MS: number = 15000;

  @IsInt()
  @Min(5000)
  @Max(600000)
  @IsOptional()
  WORKER_HEARTBEAT_STALE_MS: number = 60000;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  WORKER_HEARTBEAT_REQUIRED: boolean = false;

  // Cloudflare R2 Media Storage
  @IsString()
  @IsOptional()
  R2_ACCOUNT_ID?: string;

  @IsString()
  @IsOptional()
  R2_ACCESS_KEY_ID?: string;

  @IsString()
  @IsOptional()
  R2_SECRET_ACCESS_KEY?: string;

  @IsString()
  @IsOptional()
  R2_BUCKET_NAME?: string;

  @IsString()
  @IsOptional()
  R2_ENDPOINT?: string;

  @IsString()
  @IsOptional()
  R2_REGION: string = 'auto';

  @IsInt()
  @Min(30)
  @Max(3600)
  @IsOptional()
  R2_SIGNED_URL_TTL_SECONDS: number = 300;

  @IsInt()
  @Min(1024)
  @Max(52428800)
  @IsOptional()
  MEDIA_MAX_SIZE_BYTES: number = 16777216;

  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  EMAIL_VERIFICATION_REQUIRED: boolean = false;

  @IsInt()
  @Min(60)
  @IsOptional()
  EMAIL_VERIFICATION_TOKEN_TTL: number = 86400; // 24 hours

  @IsInt()
  @Min(60)
  @IsOptional()
  PASSWORD_RESET_TOKEN_TTL: number = 3600; // 1 hour

  @IsInt()
  @Min(60)
  @IsOptional()
  INVITATION_TOKEN_TTL: number = 604800; // 7 days
}

export function validateEnv(config: Record<string, unknown>): EnvironmentVariables {
  const validatedConfig = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });

  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
  });

  if (errors.length > 0) {
    throw new Error(`Environment validation failed: ${errors.toString()}`);
  }

  // Validate URLs
  for (const [dbKey, dbRaw] of [
    ['DATABASE_URL', validatedConfig.DATABASE_URL],
    ['DIRECT_URL', validatedConfig.DIRECT_URL],
  ] as const) {
    if (!dbRaw) continue;
    try {
      const dbUrl = new URL(dbRaw);
      if (dbUrl.protocol !== 'postgresql:' && dbUrl.protocol !== 'postgres:') {
        throw new Error(`${dbKey} must use postgresql:// or postgres:// protocol`);
      }
    } catch (err) {
      throw new Error(
        `Invalid ${dbKey}: ${err instanceof Error ? err.message : 'malformed URL'}`,
      );
    }
  }

  for (const [key, val] of [
    ['FRONTEND_URL', validatedConfig.FRONTEND_URL],
    ['APP_PUBLIC_URL', validatedConfig.APP_PUBLIC_URL],
  ] as const) {
    try {
      const parsed = new URL(val);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`${key} must use http:// or https://`);
      }
    } catch {
      throw new Error(`Invalid ${key}: must be a valid http(s) URL`);
    }
  }

  if (validatedConfig.REDIS_URL) {
    try {
      const rUrl = new URL(validatedConfig.REDIS_URL);
      if (rUrl.protocol !== 'redis:' && rUrl.protocol !== 'rediss:') {
        throw new Error('REDIS_URL must use redis:// or rediss:// protocol');
      }
    } catch (err) {
      throw new Error(
        `Invalid REDIS_URL: ${err instanceof Error ? err.message : 'malformed URL'}`,
      );
    }
  }

  if (validatedConfig.COOKIE_SAME_SITE === 'none' && validatedConfig.COOKIE_SECURE !== true) {
    throw new Error('COOKIE_SECURE must be true when COOKIE_SAME_SITE=none');
  }

  if (validatedConfig.NODE_ENV === Environment.Production) {
    const weakSecrets = ['change-me', 'dev-secret', 'test-secret', 'secret', 'default'];
    const jwtLower = validatedConfig.JWT_ACCESS_SECRET.toLowerCase();
    if (
      validatedConfig.JWT_ACCESS_SECRET.length < 32 ||
      weakSecrets.some((w) => jwtLower.includes(w))
    ) {
      throw new Error(
        'JWT_ACCESS_SECRET must be at least 32 characters and not a placeholder in production',
      );
    }

    if (validatedConfig.DATABASE_URL.toLowerCase().includes('change-me')) {
      throw new Error('DATABASE_URL must not contain placeholder credentials in production');
    }

    if (validatedConfig.COOKIE_SECURE === false) {
      throw new Error('COOKIE_SECURE must not be false in production');
    }

    const origins = (validatedConfig.CORS_ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (origins.length === 0 || origins.includes('*')) {
      throw new Error(
        'CORS_ALLOWED_ORIGINS must be explicitly configured without wildcards in production',
      );
    }

    const encKey = validatedConfig.SESSION_ENCRYPTION_KEY?.trim() || '';
    if (
      !encKey ||
      encKey.toLowerCase().includes('change-me') ||
      !/^[0-9a-f]{64}$/i.test(encKey)
    ) {
      throw new Error(
        'SESSION_ENCRYPTION_KEY must be a 64-character hex string (32 bytes) in production',
      );
    }
  }

  if (validatedConfig.SMTP_ENABLED) {
    if (!validatedConfig.SMTP_HOST?.trim() || !validatedConfig.SMTP_FROM_EMAIL?.trim()) {
      throw new Error('SMTP_HOST and SMTP_FROM_EMAIL are required when SMTP_ENABLED=true');
    }
  }

  return validatedConfig;
}
