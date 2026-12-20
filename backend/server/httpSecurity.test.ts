import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  isApiAuthConfigured,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  loadFirebaseProjectId,
  verifyApiToken,
  verifyFirebaseIdToken,
  verifySessionCookie,
  warnLegacyWalkieTokenUse,
} from './httpSecurity.ts';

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

test('loadFirebaseProjectId reads FIREBASE_PROJECT_ID env and rejects blank or placeholder values', () => {
  const prev = process.env.FIREBASE_PROJECT_ID;
  try {
    delete process.env.FIREBASE_PROJECT_ID;
    assert.equal(loadFirebaseProjectId('/unused'), null);

    process.env.FIREBASE_PROJECT_ID = '   ';
    assert.equal(loadFirebaseProjectId('/unused'), null);

    process.env.FIREBASE_PROJECT_ID = 'remixed-project-id';
    assert.equal(loadFirebaseProjectId('/unused'), null);

    process.env.FIREBASE_PROJECT_ID = '  khuu-test-proj  ';
    assert.equal(loadFirebaseProjectId('/unused'), 'khuu-test-proj');
  } finally {
    if (prev === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = prev;
  }
});

test('production auth helpers fail closed when KHUU_API_TOKEN is blank', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevLifecycle = process.env.npm_lifecycle_event;
  const prevToken = process.env.KHUU_API_TOKEN;
  const prevFlag = process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.npm_lifecycle_event;
    delete process.env.KHUU_API_TOKEN;
    delete process.env.ALLOW_WALKIE_TOKEN_FOR_AI;

    assert.equal(isApiAuthConfigured(), false);
    assert.equal(isProductionAuthMisconfigured(), true);
    assert.equal(isAuthorizedApiRequest({ headers: {} }), false);
    assert.equal(verifyApiToken('anything'), false);
    assert.equal(verifySessionCookie(undefined), false);
    assert.equal(isLegacyWalkieTokenForAiAllowed(), false);

    process.env.KHUU_API_TOKEN = 'configured-production-token';
    assert.equal(isProductionAuthMisconfigured(), false);
    assert.equal(
      isAuthorizedApiRequest({
        headers: { authorization: 'Bearer configured-production-token' },
      }),
      true
    );
    assert.equal(
      isAuthorizedApiRequest({ headers: { authorization: 'Bearer wrong' } }),
      false
    );

    process.env.ALLOW_WALKIE_TOKEN_FOR_AI = '1';
    assert.equal(isLegacyWalkieTokenForAiAllowed(), true);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevLifecycle === undefined) delete process.env.npm_lifecycle_event;
    else process.env.npm_lifecycle_event = prevLifecycle;
    if (prevToken === undefined) delete process.env.KHUU_API_TOKEN;
    else process.env.KHUU_API_TOKEN = prevToken;
    if (prevFlag === undefined) delete process.env.ALLOW_WALKIE_TOKEN_FOR_AI;
    else process.env.ALLOW_WALKIE_TOKEN_FOR_AI = prevFlag;
  }
});

test('legacy Walkie AI-token warning is throttled per context', () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const context = `test-legacy-context-${Date.now()}`;
    warnLegacyWalkieTokenUse(context, 1_000_000);
    warnLegacyWalkieTokenUse(context, 1_000_001);
    assert.equal(warnings.length, 1);
    warnLegacyWalkieTokenUse(context, 1_060_001);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] ?? '', /ALLOW_WALKIE_TOKEN_FOR_AI/);
  } finally {
    console.warn = originalWarn;
  }
});
