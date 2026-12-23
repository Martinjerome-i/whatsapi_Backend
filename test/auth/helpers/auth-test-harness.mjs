import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../../../dist/app.module.js';
import { configureApp } from '../../../dist/app.setup.js';

export const prisma = new PrismaClient();

export function uid(prefix = 'authtest') {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export async function createTestApp() {
  process.env.RATE_LIMIT_KEY_PREFIX = `rl:test:${randomUUID().slice(0, 8)}`;
  const app = await NestFactory.create(AppModule, new FastifyAdapter(), { logger: false });
  await configureApp(app);
  await app.init();
  return app;
}

export function extractCookie(setCookieHeader, name) {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const prefix = `${name}=`;
  const match = headers.find((h) => h.startsWith(prefix));
  if (!match) return null;
  const value = match.slice(prefix.length).split(';')[0];
  return { rawHeader: match, value };
}

export async function cleanupUsersByIds(userIds, tenantIds = []) {
  if (tenantIds.length) {
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  }
  if (userIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
}
