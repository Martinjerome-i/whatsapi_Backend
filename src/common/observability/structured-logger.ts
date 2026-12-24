import { LoggerService } from '@nestjs/common';
import { getCorrelationId } from './request-context.js';

const SENSITIVE_KEY_REGEX =
  /^(authorization|cookie|set-cookie|password|currentpassword|newpassword|refreshtoken|accesstoken|token|smtppassword|jwtsecret|sessionencryptionkey|secret)$/i;

export function sanitizeLogText(input: string): string {
  return input
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+@/g, '$1[REDACTED]@')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
}

export function redactLogObject(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeLogText(value);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (value instanceof Error) {
    const errOut: Record<string, unknown> = {
      name: sanitizeLogText(value.name || 'Error'),
      message: sanitizeLogText(value.message || ''),
    };
    if (value.stack) {
      errOut.stack = value.stack
        .split('\n')
        .slice(0, 12)
        .map((line) => sanitizeLogText(line));
    }
    for (const [k, v] of Object.entries(value as unknown as Record<string, unknown>)) {
      if (SENSITIVE_KEY_REGEX.test(k)) {
        errOut[k] = '[REDACTED]';
      } else {
        errOut[k] = redactLogObject(v, depth + 1);
      }
    }
    return errOut;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactLogObject(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_REGEX.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactLogObject(v, depth + 1);
    }
  }
  return out;
}

export type RuntimeServiceLabel = 'api' | 'worker' | 'combined';

export class StructuredLogger implements LoggerService {
  private readonly service: RuntimeServiceLabel;
  private readonly env: string;

  constructor(service?: RuntimeServiceLabel) {
    const mode = process.env.APP_RUNTIME_MODE;
    this.service =
      service ??
      (mode === 'combined'
        ? 'combined'
        : process.env.IS_WORKER_RUNTIME === 'true'
          ? 'worker'
          : 'api');
    this.env = process.env.NODE_ENV || 'development';
  }

  private emit(
    level: 'log' | 'error' | 'warn' | 'debug' | 'verbose',
    message: unknown,
    context?: string,
    extra?: Record<string, unknown>,
  ): void {
    const correlationId = getCorrelationId();
    const record: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      env: this.env,
      ...(context ? { context: sanitizeLogText(context) } : {}),
      ...(correlationId ? { correlationId } : {}),
      ...(extra ? (redactLogObject(extra) as Record<string, unknown>) : {}),
      message:
        typeof message === 'string'
          ? sanitizeLogText(message)
          : redactLogObject(message),
    };

    const line = JSON.stringify(record);
    if (level === 'error') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  log(message: unknown, context?: string): void {
    this.emit('log', message, context);
  }

  error(message: unknown, stackOrContext?: string, context?: string): void {
    const hasStack = typeof stackOrContext === 'string' && stackOrContext.includes('\n');
    const resolvedContext = context ?? (stackOrContext && !hasStack ? stackOrContext : undefined);
    const stackLines = hasStack
      ? stackOrContext
          .split('\n')
          .slice(0, 12)
          .map((line) => sanitizeLogText(line))
      : undefined;

    if (message instanceof Error) {
      const extra: Record<string, unknown> = {
        errorName: sanitizeLogText(message.name || 'Error'),
        ...(stackLines
          ? { stack: stackLines }
          : message.stack
            ? { stack: message.stack.split('\n').slice(0, 12).map((l) => sanitizeLogText(l)) }
            : {}),
      };
      this.emit('error', sanitizeLogText(message.message || message.name || 'Error'), resolvedContext, extra);
      return;
    }

    const extra = stackLines ? { stack: stackLines } : undefined;
    this.emit('error', message, resolvedContext, extra);
  }

  warn(message: unknown, context?: string): void {
    this.emit('warn', message, context);
  }

  debug(message: unknown, context?: string): void {
    if (this.env === 'production') return;
    this.emit('debug', message, context);
  }

  verbose(message: unknown, context?: string): void {
    if (this.env === 'production') return;
    this.emit('verbose', message, context);
  }
}
