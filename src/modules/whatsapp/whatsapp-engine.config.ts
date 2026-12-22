import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class WhatsAppEngineConfig {
  constructor(private readonly configService: ConfigService) {}

  getSessionEncryptionKey(): Buffer {
    const raw = this.configService.get<string>('SESSION_ENCRYPTION_KEY')?.trim();
    if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) {
      throw new Error(
        'SESSION_ENCRYPTION_KEY must be a valid 64-character hex string (32 bytes) for AES-256-GCM',
      );
    }
    return Buffer.from(raw, 'hex');
  }

  getLockTtlMs(): number {
    return 30_000;
  }

  getLockRenewIntervalMs(): number {
    return 10_000;
  }

  getBrowserTuple(): [string, string, string] {
    return ['WhatsAPI', 'Chrome', '1.0.0'];
  }
}
