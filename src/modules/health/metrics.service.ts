import { Injectable } from '@nestjs/common';

export type HttpMethodBucket = 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'OTHER';

@Injectable()
export class MetricsService {
  private totalRequests = 0;
  private status2xx = 0;
  private status4xx = 0;
  private status5xx = 0;
  private totalLatencyMs = 0;
  private maxLatencyMs = 0;
  private readonly byMethod: Record<HttpMethodBucket, number> = {
    GET: 0,
    POST: 0,
    PATCH: 0,
    DELETE: 0,
    OTHER: 0,
  };

  private emailProcessed = 0;
  private emailSent = 0;
  private emailFailed = 0;

  recordHttpRequest(method: string, statusCode: number, durationMs: number): void {
    this.totalRequests += 1;
    if (statusCode >= 200 && statusCode < 400) {
      this.status2xx += 1;
    } else if (statusCode >= 400 && statusCode < 500) {
      this.status4xx += 1;
    } else if (statusCode >= 500) {
      this.status5xx += 1;
    }

    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.totalLatencyMs += safeDuration;
    if (safeDuration > this.maxLatencyMs) {
      this.maxLatencyMs = safeDuration;
    }

    const upper = method.toUpperCase();
    const bucket: HttpMethodBucket =
      upper === 'GET' || upper === 'POST' || upper === 'PATCH' || upper === 'DELETE'
        ? upper
        : 'OTHER';
    this.byMethod[bucket] += 1;
  }

  recordEmailBatch(processed: number, sent: number, failed: number): void {
    this.emailProcessed += processed;
    this.emailSent += sent;
    this.emailFailed += failed;
  }

  getSnapshot() {
    const avgLatencyMs =
      this.totalRequests > 0 ? Math.round((this.totalLatencyMs / this.totalRequests) * 100) / 100 : 0;

    return {
      http: {
        totalRequests: this.totalRequests,
        status2xx: this.status2xx,
        status4xx: this.status4xx,
        status5xx: this.status5xx,
        avgLatencyMs,
        maxLatencyMs: Math.round(this.maxLatencyMs * 100) / 100,
        byMethod: { ...this.byMethod },
      },
      emailWorker: {
        processed: this.emailProcessed,
        sent: this.emailSent,
        failed: this.emailFailed,
      },
    };
  }
}
