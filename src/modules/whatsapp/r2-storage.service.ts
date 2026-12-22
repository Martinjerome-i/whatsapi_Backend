import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

export interface R2ObjectMetadata {
  contentType: string | null;
  contentLength: number | null;
}

@Injectable()
export class R2StorageService {
  private readonly logger = new Logger(R2StorageService.name);
  private client: S3Client | null = null;
  private presignerFn: typeof getSignedUrl = getSignedUrl;
  private testBucketName: string | null = null;

  constructor(private readonly configService: ConfigService) {}

  setClientForTests(
    client: S3Client | null,
    presigner?: typeof getSignedUrl,
    testBucketName = 'test-bucket',
  ): void {
    this.client = client;
    this.testBucketName = client ? testBucketName : null;
    if (presigner) {
      this.presignerFn = presigner;
    }
  }

  isConfigured(): boolean {
    if (this.client) return true;
    const accountId = this.configService.get<string>('R2_ACCOUNT_ID')?.trim();
    const endpoint = this.configService.get<string>('R2_ENDPOINT')?.trim();
    const accessKeyId = this.configService.get<string>('R2_ACCESS_KEY_ID')?.trim();
    const secretAccessKey = this.configService.get<string>('R2_SECRET_ACCESS_KEY')?.trim();
    const bucket = this.configService.get<string>('R2_BUCKET_NAME')?.trim();
    return Boolean((endpoint || accountId) && accessKeyId && secretAccessKey && bucket);
  }

  private getBucket(): string {
    if (this.testBucketName) {
      return this.testBucketName;
    }
    const bucket = this.configService.get<string>('R2_BUCKET_NAME')?.trim();
    if (!bucket) {
      throw new ServiceUnavailableException('R2 storage bucket is not configured');
    }
    return bucket;
  }

  private getClient(): S3Client {
    if (this.client) {
      return this.client;
    }

    const accountId = this.configService.get<string>('R2_ACCOUNT_ID')?.trim();
    const endpoint =
      this.configService.get<string>('R2_ENDPOINT')?.trim() ||
      (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);
    const accessKeyId = this.configService.get<string>('R2_ACCESS_KEY_ID')?.trim();
    const secretAccessKey = this.configService.get<string>('R2_SECRET_ACCESS_KEY')?.trim();
    const region = this.configService.get<string>('R2_REGION', 'auto');

    if (!endpoint || !accessKeyId || !secretAccessKey) {
      throw new ServiceUnavailableException('R2 storage is not configured');
    }

    this.client = new S3Client({
      region,
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
    });
    return this.client;
  }

  buildTenantObjectKey(
    tenantId: string,
    instanceId: string,
    direction: 'inbound' | 'outbound',
    sanitizedFilename: string,
  ): string {
    return `tenants/${tenantId}/instances/${instanceId}/${direction}/${randomUUID()}-${sanitizedFilename}`;
  }

  assertKeyBelongsToTenant(key: string, tenantId: string): void {
    if (!key || key.includes('..') || !key.startsWith(`tenants/${tenantId}/`)) {
      throw new ForbiddenException('Access to media object is denied');
    }
  }

  private async withRetry<T>(opName: string, fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        if (status && status >= 400 && status < 500 && status !== 429) {
          throw err;
        }
        if (attempt < maxAttempts) {
          const base = 200 * 2 ** (attempt - 1);
          const jitter = Math.floor(base * (0.8 + Math.random() * 0.4));
          await new Promise((r) => setTimeout(r, jitter));
        }
      }
    }
    const msg = lastErr instanceof Error ? lastErr.message : 'R2 operation failed';
    this.logger.warn(`R2 ${opName} failed after ${maxAttempts} attempts: ${msg}`);
    throw lastErr;
  }

  async uploadObject(params: {
    key: string;
    body: Buffer | Readable;
    contentType: string;
    contentLength?: number;
  }): Promise<void> {
    const client = this.getClient();
    const bucket = this.getBucket();
    await this.withRetry('PutObject', () =>
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: params.key,
          Body: params.body,
          ContentType: params.contentType,
          ...(params.contentLength !== undefined ? { ContentLength: params.contentLength } : {}),
        }),
      ),
    );
  }

  async downloadObjectBuffer(key: string): Promise<Buffer> {
    const client = this.getClient();
    const bucket = this.getBucket();
    const res = await this.withRetry('GetObject', () =>
      client.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
    );

    if (!res.Body) {
      throw new Error('Empty R2 object body');
    }

    if (Buffer.isBuffer(res.Body)) {
      return res.Body;
    }

    const bodyAny = res.Body as {
      transformToByteArray?: () => Promise<Uint8Array>;
      [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
    };
    if (typeof bodyAny.transformToByteArray === 'function') {
      const arr = await bodyAny.transformToByteArray();
      return Buffer.from(arr);
    }

    const chunks: Buffer[] = [];
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async headObject(key: string): Promise<R2ObjectMetadata> {
    const client = this.getClient();
    const bucket = this.getBucket();
    const res = await this.withRetry('HeadObject', () =>
      client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
    );
    return {
      contentType: res.ContentType ?? null,
      contentLength: res.ContentLength ?? null,
    };
  }

  async deleteObject(key: string): Promise<void> {
    const client = this.getClient();
    const bucket = this.getBucket();
    await this.withRetry('DeleteObject', () =>
      client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
    );
  }

  async getSignedDownloadUrl(
    key: string,
    expiresInSeconds?: number,
  ): Promise<{ url: string; expiresInSeconds: number }> {
    const client = this.getClient();
    const bucket = this.getBucket();
    const maxTtl = this.configService.get<number>('R2_SIGNED_URL_TTL_SECONDS', 300);
    const ttl = Math.min(Math.max(expiresInSeconds ?? maxTtl, 30), maxTtl);

    const url = await this.presignerFn(
      client,
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { expiresIn: ttl },
    );

    return { url, expiresInSeconds: ttl };
  }
}
