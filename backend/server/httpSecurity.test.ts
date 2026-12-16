import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { verifyFirebaseIdToken } from './httpSecurity.ts';

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${h}.${p}`, 'utf8'), privateKey)
    .toString('base64url');
  return `${h}.${p}.${sig}`;
}

test('verifyFirebaseIdToken accepts valid RS256 signed Firebase ID token and rejects tampered/expired/unverified tokens', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const projectId = 'khuu-test-proj';
  const nowSec = 1_750_000_000;

  const loadCerts = async () => ({ 'kid-1': pubPem });

  const validToken = signJwt(
    { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'user_abc123',
      iat: nowSec - 60,
      exp: nowSec + 3600,
      email_verified: true,
    },
    privateKey
  );

  const ok = await verifyFirebaseIdToken(validToken, {
    projectId,
    nowSec,
    loadCerts,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.uid, 'user_abc123');

  // Tampered payload
  const parts = validToken.split('.');
  const tamperedPayload = Buffer.from(
    JSON.stringify({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'attacker_uid',
      iat: nowSec - 60,
      exp: nowSec + 3600,
      email_verified: true,
    })
  ).toString('base64url');
  const tampered = await verifyFirebaseIdToken(
    `${parts[0]}.${tamperedPayload}.${parts[2]}`,
    { projectId, nowSec, loadCerts }
  );
  assert.equal(tampered.ok, false);
  assert.equal(tampered.status, 401);

  // Expired token
  const expiredToken = signJwt(
    { alg: 'RS256', kid: 'kid-1' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'user_abc123',
      iat: nowSec - 7200,
      exp: nowSec - 10,
      email_verified: true,
    },
    privateKey
  );
  const expired = await verifyFirebaseIdToken(expiredToken, {
    projectId,
    nowSec,
    loadCerts,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 401);

  // Unverified email
  const unverifiedToken = signJwt(
    { alg: 'RS256', kid: 'kid-1' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'user_abc123',
      iat: nowSec - 60,
      exp: nowSec + 3600,
      email_verified: false,
    },
    privateKey
  );
  const unverified = await verifyFirebaseIdToken(unverifiedToken, {
    projectId,
    nowSec,
    loadCerts,
  });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.status, 403);

  // Wrong project / audience
  const wrongAudToken = signJwt(
    { alg: 'RS256', kid: 'kid-1' },
    {
      aud: 'other-project',
      iss: 'https://securetoken.google.com/other-project',
      sub: 'user_abc123',
      iat: nowSec - 60,
      exp: nowSec + 3600,
      email_verified: true,
    },
    privateKey
  );
  const wrongAud = await verifyFirebaseIdToken(wrongAudToken, {
    projectId,
    nowSec,
    loadCerts,
  });
  assert.equal(wrongAud.ok, false);
  assert.equal(wrongAud.status, 401);
});
