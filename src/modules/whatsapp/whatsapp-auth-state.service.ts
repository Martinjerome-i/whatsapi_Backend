import { Injectable, Logger } from '@nestjs/common';
import {
  type AuthenticationCreds,
  type AuthenticationState,
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { WhatsAppEngineConfig } from './whatsapp-engine.config.js';

const KEY_VERSION = 1;
const CREDS_KEY_TYPE = 'creds';
const CREDS_KEY_ID = 'default';

const silentBaileysLogger = {
  level: 'silent',
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => silentBaileysLogger,
};

@Injectable()
export class WhatsAppAuthStateService {
  private readonly logger = new Logger(WhatsAppAuthStateService.name);
  private readonly inFlightWrites = new Map<string, Set<Promise<unknown>>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly engineConfig: WhatsAppEngineConfig,
  ) {}

  encryptData(plaintext: string): string {
    const key = this.engineConfig.getSessionEncryptionKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `v${KEY_VERSION}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decryptData(payload: string): string {
    const key = this.engineConfig.getSessionEncryptionKey();
    const parts = payload.split(':');
    if (parts.length !== 4 || !parts[0].startsWith('v')) {
      throw new Error('Invalid encrypted auth-state payload format');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const authTag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');

    if (iv.length !== 12 || authTag.length !== 16) {
      throw new Error('Invalid AES-256-GCM IV or authentication tag length');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  }

  private trackWrite<T>(instanceId: string, promise: Promise<T>): Promise<T> {
    let set = this.inFlightWrites.get(instanceId);
    if (!set) {
      set = new Set();
      this.inFlightWrites.set(instanceId, set);
    }
    set.add(promise);
    return promise.finally(() => {
      set?.delete(promise);
      if (set?.size === 0) {
        this.inFlightWrites.delete(instanceId);
      }
    });
  }

  async flushPendingWrites(instanceId: string): Promise<void> {
    const set = this.inFlightWrites.get(instanceId);
    if (!set || set.size === 0) {
      return;
    }
    await Promise.allSettled(Array.from(set));
  }

  async saveCreds(instanceId: string, creds: AuthenticationCreds): Promise<void> {
    const serialized = JSON.stringify(creds, BufferJSON.replacer);
    const dataEncrypted = this.encryptData(serialized);

    await this.trackWrite(
      instanceId,
      this.prisma.whatsappAuthState.upsert({
        where: {
          instanceId_keyType_keyId: {
            instanceId,
            keyType: CREDS_KEY_TYPE,
            keyId: CREDS_KEY_ID,
          },
        },
        update: {
          dataEncrypted,
          keyVersion: KEY_VERSION,
        },
        create: {
          instanceId,
          keyType: CREDS_KEY_TYPE,
          keyId: CREDS_KEY_ID,
          dataEncrypted,
          keyVersion: KEY_VERSION,
        },
      }),
    );
  }

  async loadCreds(instanceId: string): Promise<AuthenticationCreds> {
    const row = await this.prisma.whatsappAuthState.findUnique({
      where: {
        instanceId_keyType_keyId: {
          instanceId,
          keyType: CREDS_KEY_TYPE,
          keyId: CREDS_KEY_ID,
        },
      },
    });

    if (!row) {
      return initAuthCreds();
    }

    const json = this.decryptData(row.dataEncrypted);
    return JSON.parse(json, BufferJSON.reviver) as AuthenticationCreds;
  }

  async clearAuthState(instanceId: string): Promise<void> {
    await this.flushPendingWrites(instanceId);
    await this.prisma.whatsappAuthState.deleteMany({
      where: { instanceId },
    });
  }

  async getAuthState(instanceId: string): Promise<{
    state: AuthenticationState;
    saveCreds: () => Promise<void>;
  }> {
    const creds = await this.loadCreds(instanceId);

    const backingStore: SignalKeyStore = {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        if (ids.length === 0) {
          return {} as { [id: string]: SignalDataTypeMap[T] };
        }

        const rows = await this.prisma.whatsappAuthState.findMany({
          where: {
            instanceId,
            keyType: String(type),
            keyId: { in: ids },
          },
        });

        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const row of rows) {
          const decrypted = this.decryptData(row.dataEncrypted);
          let parsed = JSON.parse(decrypted, BufferJSON.reviver);
          if (type === 'app-state-sync-key' && parsed) {
            parsed = proto.Message.AppStateSyncKeyData.create(parsed);
          }
          result[row.keyId] = parsed as SignalDataTypeMap[T];
        }
        return result;
      },

      set: async (data: SignalDataSet) => {
        const upserts: Array<{ keyType: string; keyId: string; dataEncrypted: string }> = [];
        const deletes: Array<{ keyType: string; keyId: string }> = [];

        for (const [category, entries] of Object.entries(data)) {
          if (!entries) continue;
          for (const [id, value] of Object.entries(entries)) {
            if (value === null || value === undefined) {
              deletes.push({ keyType: category, keyId: id });
            } else {
              const serialized = JSON.stringify(value, BufferJSON.replacer);
              upserts.push({
                keyType: category,
                keyId: id,
                dataEncrypted: this.encryptData(serialized),
              });
            }
          }
        }

        if (upserts.length === 0 && deletes.length === 0) {
          return;
        }

        await this.trackWrite(
          instanceId,
          this.prisma.$transaction(async (tx) => {
            for (const item of upserts) {
              await tx.whatsappAuthState.upsert({
                where: {
                  instanceId_keyType_keyId: {
                    instanceId,
                    keyType: item.keyType,
                    keyId: item.keyId,
                  },
                },
                update: {
                  dataEncrypted: item.dataEncrypted,
                  keyVersion: KEY_VERSION,
                },
                create: {
                  instanceId,
                  keyType: item.keyType,
                  keyId: item.keyId,
                  dataEncrypted: item.dataEncrypted,
                  keyVersion: KEY_VERSION,
                },
              });
            }

            if (deletes.length > 0) {
              await tx.whatsappAuthState.deleteMany({
                where: {
                  instanceId,
                  OR: deletes.map((d) => ({ keyType: d.keyType, keyId: d.keyId })),
                },
              });
            }
          }),
        );
      },
    };

    const cacheableKeys = makeCacheableSignalKeyStore(backingStore, silentBaileysLogger);

    return {
      state: {
        creds,
        keys: cacheableKeys,
      },
      saveCreds: async () => {
        try {
          await this.saveCreds(instanceId, creds);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to persist Baileys creds';
          this.logger.error(`Auth-state creds save failed [instanceId=${instanceId}]: ${msg}`);
          throw err;
        }
      },
    };
  }
}
