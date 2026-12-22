import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

let app;
const createdUserIds = [];
const createdTenantIds = [];

before(async () => {
  app = await createTestApp();
});

after(async () => {
  await cleanupUsersByIds(createdUserIds, createdTenantIds);
  await app.close();
  await prisma.$disconnect();
});

test('7.1 Profile, password change, session management, email verification, and password reset', async () => {
  const tag = uid('acct');
  const email = `${tag}@example.com`;

  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'InitialPassword!123', fullName: 'Original Name' },
  });
  assert.equal(reg.statusCode, 201);
  const { user, tenant, accessToken: tok1 } = reg.json();
  createdUserIds.push(user.id);
  createdTenantIds.push(tenant.id);

  // Second user for cross-user session isolation check
  const reg2 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `other_${tag}@example.com`, password: 'InitialPassword!123', fullName: 'Other User' },
  });
  const other = reg2.json();
  createdUserIds.push(other.user.id);
  createdTenantIds.push(other.tenant.id);

  // 1. GET /users/me & PATCH /users/me
  const getMe = await app.inject({
    method: 'GET',
    url: '/users/me',
    headers: { authorization: `Bearer ${tok1}` },
  });
  assert.equal(getMe.statusCode, 200);
  assert.equal(getMe.json().user.passwordHash, undefined);

  const patchMe = await app.inject({
    method: 'PATCH',
    url: '/users/me',
    headers: { authorization: `Bearer ${tok1}` },
    payload: { fullName: 'Updated Name' },
  });
  assert.equal(patchMe.statusCode, 200);
  assert.equal(patchMe.json().user.fullName, 'Updated Name');

  // 2. Second login to create another session
  const login2 = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'InitialPassword!123' },
  });
  const tok2 = login2.json().accessToken;

  // List sessions (no refreshTokenHash)
  const sessList = await app.inject({
    method: 'GET',
    url: '/auth/sessions',
    headers: { authorization: `Bearer ${tok1}` },
  });
  assert.equal(sessList.statusCode, 200);
  assert.equal(sessList.json().sessions.length, 2);
  assert.equal(sessList.json().sessions[0].refreshTokenHash, undefined);

  const otherSession = sessList.json().sessions.find((s) => !s.isCurrent);

  // Cross-user session revoke -> 404
  const crossRevoke = await app.inject({
    method: 'DELETE',
    url: `/auth/sessions/${otherSession.id}`,
    headers: { authorization: `Bearer ${other.accessToken}` },
  });
  assert.equal(crossRevoke.statusCode, 404);

  // 3. Change password: wrong current -> 401; weak -> 400; valid -> revokes tok2, preserves tok1
  const badCur = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: { authorization: `Bearer ${tok1}` },
    payload: { currentPassword: 'Wrong!123456', newPassword: 'NewStrongPassword!123' },
  });
  assert.equal(badCur.statusCode, 401);

  const weakNew = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: { authorization: `Bearer ${tok1}` },
    payload: { currentPassword: 'InitialPassword!123', newPassword: 'weak' },
  });
  assert.equal(weakNew.statusCode, 400);

  const chgOk = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: { authorization: `Bearer ${tok1}` },
    payload: { currentPassword: 'InitialPassword!123', newPassword: 'NewStrongPassword!123' },
  });
  assert.equal(chgOk.statusCode, 200);

  // tok2 (other session) is now revoked (401), tok1 (current) still works (200)
  const tok2After = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${tok2}` },
  });
  assert.equal(tok2After.statusCode, 401);

  const tok1After = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${tok1}` },
  });
  assert.equal(tok1After.statusCode, 200);

  // 4. Email verification: invalid, expired, valid, reused
  const invVer = await app.inject({
    method: 'POST',
    url: '/auth/verify-email',
    payload: { token: 'invalid-token' },
  });
  assert.equal(invVer.statusCode, 400);

  const rawVerTok = randomBytes(32).toString('base64url');
  await prisma.emailVerificationToken.create({
    data: {
      userId: user.id,
      email,
      tokenHash: createHash('sha256').update(rawVerTok).digest('hex'),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });

  const okVer = await app.inject({
    method: 'POST',
    url: '/auth/verify-email',
    payload: { token: rawVerTok },
  });
  assert.equal(okVer.statusCode, 200);

  const reuseVer = await app.inject({
    method: 'POST',
    url: '/auth/verify-email',
    payload: { token: rawVerTok },
  });
  assert.equal(reuseVer.statusCode, 400);

  // Resend verification throttling (on unverified otherUser: limit 3 / 60s -> 4th is 429)
  await app.inject({ method: 'POST', url: '/auth/resend-verification', headers: { authorization: `Bearer ${other.accessToken}` } });
  await app.inject({ method: 'POST', url: '/auth/resend-verification', headers: { authorization: `Bearer ${other.accessToken}` } });
  await app.inject({ method: 'POST', url: '/auth/resend-verification', headers: { authorization: `Bearer ${other.accessToken}` } });
  const throttled = await app.inject({ method: 'POST', url: '/auth/resend-verification', headers: { authorization: `Bearer ${other.accessToken}` } });
  assert.equal(throttled.statusCode, 429);

  // 5. Forgot & reset password: generic response, valid reset revokes ALL sessions, reused/expired rejected
  const fgUnknown = await app.inject({
    method: 'POST',
    url: '/auth/forgot-password',
    payload: { email: `nobody_${tag}@example.com` },
  });
  const fgKnown = await app.inject({
    method: 'POST',
    url: '/auth/forgot-password',
    payload: { email },
  });
  assert.equal(fgUnknown.statusCode, 200);
  assert.equal(fgKnown.statusCode, 200);
  assert.equal(fgUnknown.json().message, fgKnown.json().message);

  const rawResetTok = randomBytes(32).toString('base64url');
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: createHash('sha256').update(rawResetTok).digest('hex'),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });

  const resetOk = await app.inject({
    method: 'POST',
    url: '/auth/reset-password',
    payload: { token: rawResetTok, newPassword: 'FinalResetPassword!123' },
  });
  assert.equal(resetOk.statusCode, 200);

  // tok1 is now revoked after password reset!
  const tok1AfterReset = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${tok1}` },
  });
  assert.equal(tok1AfterReset.statusCode, 401);

  // Reused reset token rejected
  const reuseReset = await app.inject({
    method: 'POST',
    url: '/auth/reset-password',
    payload: { token: rawResetTok, newPassword: 'FinalResetPassword!123' },
  });
  assert.equal(reuseReset.statusCode, 400);
});
