import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('1.1 Prisma connects to whatsapp_saas_dev as whatsapp_saas_app with citext 1.6', async () => {
  const [info] = await prisma.$queryRawUnsafe(
    'SELECT current_database() AS db, current_user AS usr, version() AS ver',
  );
  const [ext] = await prisma.$queryRawUnsafe(
    "SELECT extname, extversion FROM pg_extension WHERE extname = 'citext'",
  );

  assert.equal(info.db, 'whatsapp_saas_dev');
  assert.equal(info.usr, 'whatsapp_saas_app');
  assert.match(info.ver, /PostgreSQL 17\.4/);
  assert.equal(ext.extname, 'citext');
  assert.equal(ext.extversion, '1.6');
});
