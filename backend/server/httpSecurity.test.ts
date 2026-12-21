import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWalkieTokenCookieHeader,
  extractBearerToken,
  extractWalkieMemberToken,
  isApiAuthConfigured,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  verifyApiToken,
  warnLegacyWalkieTokenUse,
} from './httpSecurity.ts';

test('Bearer auth helpers enforce KHUU_API_TOKEN with fail-closed production behavior', () => {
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

test('token extraction prefers x-walkie-token, then walkie cookie, then Bearer', () => {
  assert.equal(
    extractBearerToken({ headers: { authorization: 'Bearer abc123' } }),
    'abc123'
  );
  assert.equal(extractBearerToken({ headers: {} }), null);

  assert.equal(
    extractWalkieMemberToken({
      headers: {
        'x-walkie-token': 'header-token',
        cookie: 'khuu_walkie_token=cookie-token',
        authorization: 'Bearer bearer-token',
      },
    }),
    'header-token'
  );
  assert.equal(
    extractWalkieMemberToken({
      headers: {
        cookie: `other=1; ${createWalkieTokenCookieHeader('cookie-token', true)}`,
      },
    }),
    'cookie-token'
  );
  assert.equal(
    extractWalkieMemberToken({
      headers: { authorization: 'Bearer bearer-token' },
    }),
    'bearer-token'
  );
  assert.equal(extractWalkieMemberToken({ headers: {} }), null);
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
