import { Injectable, OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 4,
  raw: false,
} as const;

@Injectable()
export class PasswordService implements OnModuleInit {
  private dummyHash = '';

  async onModuleInit(): Promise<void> {
    this.dummyHash = await argon2.hash('DummyPassword!123456', ARGON2_OPTIONS);
  }

  async hash(plainPassword: string): Promise<string> {
    return argon2.hash(plainPassword, ARGON2_OPTIONS);
  }

  async verify(hash: string | null | undefined, plainPassword: string): Promise<boolean> {
    const targetHash = hash || this.dummyHash;
    try {
      const valid = await argon2.verify(targetHash, plainPassword);
      return Boolean(hash) && valid;
    } catch {
      return false;
    }
  }
}
