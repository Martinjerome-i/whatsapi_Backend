import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface RequestContextStore {
  correlationId: string;
  operation?: string;
}

const CORRELATION_ID_REGEX = /^[a-zA-Z0-9._-]{8,64}$/;

export const requestContextStorage = new AsyncLocalStorage<RequestContextStore>();

export function sanitizeCorrelationId(raw?: string | string[]): string {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (CORRELATION_ID_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return randomUUID();
}

export function getCorrelationId(): string | undefined {
  return requestContextStorage.getStore()?.correlationId;
}
