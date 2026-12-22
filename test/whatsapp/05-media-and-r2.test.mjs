import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { R2StorageService } from '../../dist/modules/whatsapp/r2-storage.service.js';
import { WhatsAppEventHandler } from '../../dist/modules/whatsapp/whatsapp-event.handler.js';
import { WhatsAppMediaService } from '../../dist/modules/whatsapp/whatsapp-media.service.js';
import { WhatsAppMessageService } from '../../dist/modules/whatsapp/whatsapp-message.service.js';
import { WhatsAppSendProcessor } from '../../dist/modules/whatsapp/whatsapp-send.processor.js';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

let app;
const createdUserIds = [];
const createdTenantIds = [];

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body'),
]);
const PDF_BYTES = Buffer.from('%PDF-1.4\nfake-pdf-body');
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const OGG_BYTES = Buffer.from('OggS-fake-audio-stream');

function createMockR2Bucket() {
  const objects = new Map();
  let transientFailures = 0;

  const mockClient = {
    send: async (cmd) => {
      const name = cmd.constructor.name;
      if (transientFailures > 0) {
        transientFailures--;
        const err = new Error('Transient 503');
        err.$metadata = { httpStatusCode: 503 };
        throw err;
      }
      if (name === 'PutObjectCommand') {
        objects.set(cmd.input.Key, {
          body: Buffer.isBuffer(cmd.input.Body) ? cmd.input.Body : Buffer.from(cmd.input.Body),
          contentType: cmd.input.ContentType,
          contentLength: cmd.input.ContentLength ?? Buffer.byteLength(cmd.input.Body),
        });
        return {};
      }
      if (name === 'GetObjectCommand') {
        const obj = objects.get(cmd.input.Key);
        if (!obj) throw new Error('NoSuchKey');
        return { Body: obj.body };
      }
      if (name === 'HeadObjectCommand') {
        const obj = objects.get(cmd.input.Key);
        if (!obj) throw new Error('NoSuchKey');
        return { ContentType: obj.contentType, ContentLength: obj.contentLength };
      }
      if (name === 'DeleteObjectCommand') {
        objects.delete(cmd.input.Key);
        return {};
      }
      return {};
    },
  };

  const mockPresigner = async (_client, cmd, opts) =>
    `https://r2.example.invalid/${cmd.input.Key}?X-Amz-Expires=${opts.expiresIn}`;

  return {
    objects,
    mockClient,
    mockPresigner,
    setTransientFailures: (n) => {
      transientFailures = n;
    },
  };
}

before(async () => {
  process.env.R2_BUCKET_NAME = 'test-bucket';
  app = await createTestApp();
});

after(async () => {
  delete process.env.R2_BUCKET_NAME;
  await cleanupUsersByIds(createdUserIds, createdTenantIds);
  await app.close();
  await prisma.$disconnect();
});

async function registerUser(email, fullName, ip) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: ip,
    payload: { email, password: 'StrongPassword!123', fullName },
  });
  assert.equal(res.statusCode, 201);
  const body = res.json();
  createdUserIds.push(body.user.id);
  createdTenantIds.push(body.tenant.id);
  return body;
}

async function createAuthorizedInstance(tenantId, ownerToken) {
  const res = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: { authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    payload: { name: `Media_${uid('m')}` },
  });
  assert.equal(res.statusCode, 201);
  const inst = res.json().instance;
  await prisma.whatsappInstance.update({ where: { id: inst.id }, data: { status: 'AUTHORIZED' } });
  return inst;
}

test('4.6-1 R2StorageService upload, download, head, delete, retry, and signed URL TTL', async () => {
  const cfg = new ConfigService({
    R2_BUCKET_NAME: 'test-bucket',
    R2_SIGNED_URL_TTL_SECONDS: 300,
  });
  const r2 = new R2StorageService(cfg);
  const mock = createMockR2Bucket();
  r2.setClientForTests(mock.mockClient, mock.mockPresigner);

  const key = r2.buildTenantObjectKey('tenant-1', 'inst-1', 'outbound', 'photo.png');
  assert.ok(key.startsWith('tenants/tenant-1/instances/inst-1/outbound/'));

  // Transient 503 retries and succeeds
  mock.setTransientFailures(2);
  await r2.uploadObject({ key, body: PNG_BYTES, contentType: 'image/png', contentLength: PNG_BYTES.length });

  const downloaded = await r2.downloadObjectBuffer(key);
  assert.equal(Buffer.compare(downloaded, PNG_BYTES), 0);

  const meta = await r2.headObject(key);
  assert.equal(meta.contentType, 'image/png');
  assert.equal(meta.contentLength, PNG_BYTES.length);

  const signed = await r2.getSignedDownloadUrl(key, 9999);
  assert.equal(signed.expiresInSeconds, 300); // Capped at max TTL
  assert.match(signed.url, /X-Amz-Expires=300/);

  await r2.deleteObject(key);
  assert.equal(mock.objects.size, 0);
});

test('4.6-2 Media validation rejects invalid MIME, extension mismatch, magic-byte spoofing, and oversized files', () => {
  const mediaSvc = new WhatsAppMediaService(new ConfigService({ MEDIA_MAX_SIZE_BYTES: 1024 }));

  assert.throws(
    () => mediaSvc.validateMediaBuffer({ buffer: PNG_BYTES, mimeType: 'application/x-msdownload', fileName: 'bad.exe' }),
    /Unsupported media MIME/,
  );

  assert.throws(
    () => mediaSvc.validateMediaBuffer({ buffer: PNG_BYTES, mimeType: 'image/png', fileName: 'photo.jpg' }),
    /does not match MIME/,
  );

  assert.throws(
    () => mediaSvc.validateMediaBuffer({ buffer: Buffer.from('not-a-pdf'), mimeType: 'application/pdf', fileName: 'fake.pdf' }),
    /signature/,
  );

  assert.throws(
    () => mediaSvc.validateMediaBuffer({ buffer: Buffer.alloc(2048), mimeType: 'text/plain', fileName: 'big.txt' }),
    /between 1 byte and 1024 bytes/,
  );

  assert.equal(mediaSvc.sanitizeFilename('../../evil path/my file?.png', '.png'), 'my_file_.png');
});

test('4.6-3 Outbound image/document/video/audio sending, SSRF rejection, and cross-tenant media isolation', async () => {
  const tag = uid('med');
  const ownerA = await registerUser(`ownA_${tag}@example.com`, 'Owner A', '10.46.0.1');
  const ownerB = await registerUser(`ownB_${tag}@example.com`, 'Owner B', '10.46.0.2');
  const instA = await createAuthorizedInstance(ownerA.tenant.id, ownerA.accessToken);

  const r2 = app.get(R2StorageService);
  const mock = createMockR2Bucket();
  r2.setClientForTests(mock.mockClient, mock.mockPresigner);

  // SSRF attempt with arbitrary external URL rejected (400 forbidNonWhitelisted)
  const ssrfRes = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages/media`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: { to: '+919876543210', mimeType: 'image/png', mediaUrl: 'http://169.254.169.254/latest/meta-data/' },
  });
  assert.equal(ssrfRes.statusCode, 400);

  // Cross-tenant mediaKey rejected (403 Forbidden)
  const crossKeyRes = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages/media`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: {
      to: '+919876543210',
      mimeType: 'image/png',
      mediaKey: `tenants/${ownerB.tenant.id}/instances/x/outbound/secret.png`,
    },
  });
  assert.equal(crossKeyRes.statusCode, 403);

  // Send image, document, video, audio via base64 -> R2 -> WhatsAppSendProcessor
  const sentPayloads = [];
  const processor = new WhatsAppSendProcessor(
    prisma,
    { getAuthorizedSocket: () => ({ sendMessage: async (_jid, p) => { sentPayloads.push(p); return { key: { id: `WA_${sentPayloads.length}` } }; } }) },
    app.get(WhatsAppMessageService),
    r2,
    app.get(WhatsAppMediaService),
  );

  for (const [buf, mime, fname, caption] of [
    [PNG_BYTES, 'image/png', 'img.png', 'Pic'],
    [PDF_BYTES, 'application/pdf', 'doc.pdf', 'Doc'],
    [MP4_BYTES, 'video/mp4', 'vid.mp4', 'Vid'],
    [OGG_BYTES, 'audio/ogg', 'aud.ogg', undefined],
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: `/instances/${instA.id}/messages/media`,
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
      payload: {
        to: '+919876543210',
        mimeType: mime,
        fileName: fname,
        caption,
        fileBase64: buf.toString('base64'),
      },
    });
    assert.equal(res.statusCode, 202);
    const msgId = res.json().message.id;
    await processor.process({ data: { tenantId: ownerA.tenant.id, instanceId: instA.id, messageId: msgId } });

    // Signed media access works for Owner A, rejected for Owner B
    const accessA = await app.inject({
      method: 'GET',
      url: `/instances/${instA.id}/messages/${msgId}/media`,
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    });
    assert.equal(accessA.statusCode, 200);
    assert.match(accessA.json().url, /X-Amz-Expires=300/);

    const accessB = await app.inject({
      method: 'GET',
      url: `/instances/${instA.id}/messages/${msgId}/media`,
      headers: { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerB.tenant.id },
    });
    assert.equal(accessB.statusCode, 404);
  }

  assert.ok(Buffer.isBuffer(sentPayloads[0].image));
  assert.ok(Buffer.isBuffer(sentPayloads[1].document));
  assert.ok(Buffer.isBuffer(sentPayloads[2].video));
  assert.ok(Buffer.isBuffer(sentPayloads[3].audio));
});

test('4.6-4 Inbound media download/upload, duplicate skip, and expired media handling', async () => {
  const tag = uid('inmed');
  const owner = await registerUser(`inm_${tag}@example.com`, 'Inbound Owner', '10.46.0.3');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken);

  const mock = createMockR2Bucket();
  const r2 = new R2StorageService(new ConfigService({ R2_BUCKET_NAME: 'test-bucket' }));
  r2.setClientForTests(mock.mockClient, mock.mockPresigner);

  const prevWorker = process.env.IS_WORKER_RUNTIME;
  process.env.IS_WORKER_RUNTIME = 'true';
  try {
    const handler = new WhatsAppEventHandler(
      prisma,
      r2,
      app.get(WhatsAppMediaService),
    );
    let downloadCalls = 0;
    handler.setMediaDownloaderForTests(async () => {
      downloadCalls += 1;
      return PNG_BYTES;
    });

    const extId = `IN_MED_${tag}`;
    const upsert = {
      messages: [
        {
          key: { remoteJid: '919876543210@s.whatsapp.net', fromMe: false, id: extId },
          messageTimestamp: Math.floor(Date.now() / 1000),
          message: { imageMessage: { mimetype: 'image/png', caption: 'Incoming pic', fileLength: PNG_BYTES.length } },
        },
      ],
    };

    await handler.handleMessagesUpsert(inst.id, owner.tenant.id, upsert);
    await handler.handleMessagesUpsert(inst.id, owner.tenant.id, upsert); // Duplicate!

    assert.equal(downloadCalls, 1);
    const saved = await prisma.message.findFirst({
      where: { instanceId: inst.id, externalMessageId: extId },
    });
    assert.ok(saved?.mediaKey?.startsWith(`tenants/${owner.tenant.id}/instances/${inst.id}/inbound/`));

    // Expired media error does not crash worker
    handler.setMediaDownloaderForTests(async () => {
      throw new Error('410 Gone: media expired');
    });
    await handler.handleMessagesUpsert(inst.id, owner.tenant.id, {
      messages: [
        {
          key: { remoteJid: '919876543210@s.whatsapp.net', fromMe: false, id: `EXP_${tag}` },
          message: { documentMessage: { mimetype: 'application/pdf', fileName: 'old.pdf' } },
        },
      ],
    });
    const expSaved = await prisma.message.findFirst({
      where: { instanceId: inst.id, externalMessageId: `EXP_${tag}` },
    });
    assert.equal(expSaved?.mediaKey, null);
    assert.match(expSaved?.errorMessage ?? '', /expired/);
  } finally {
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
  }
});
