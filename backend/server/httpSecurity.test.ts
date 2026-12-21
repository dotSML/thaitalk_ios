import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_BINARY_AUDIO_HEADER_BYTES,
  LIVE_BINARY_TTS_HEADER_BYTES,
  LIVE_BINARY_TTS_MAGIC,
  LIVE_BINARY_TTS_SAMPLE_RATE,
  LIVE_BINARY_TTS_VERSION,
  MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
  MAX_LIVE_BINARY_TTS_FRAME_BYTES,
  MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES,
  MAX_LIVE_WS_BASE64_AUDIO_CHARS,
  MAX_LIVE_WS_BASE64_JSON_ENVELOPE_BYTES,
  MAX_LIVE_WS_BINARY_AUDIO_BYTES,
  MAX_LIVE_WS_INBOUND_FRAME_BYTES,
  SONIOX_WS_HARD_MAX_PAYLOAD_BYTES,
  WebSocketConnectionGuard,
  createWalkieTokenCookieHeader,
  encodeLiveBinaryTtsFrame,
  extractBearerToken,
  extractWalkieMemberToken,
  isApiAuthConfigured,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  normalizeAllowedWsOrigins,
  parseLiveBinaryAudioFrame,
  parseLiveBinaryTtsFrame,
  validateLiveWsBase64Audio,
  validateLiveWsInboundFrameSize,
  validateLiveWsUpgradeHeaders,
  validateLiveWsUpgradeOrigin,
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

test('WS frame and binary audio limits stay safely below the Soniox hard ceiling with base64 expansion margin', () => {
  assert.equal(SONIOX_WS_HARD_MAX_PAYLOAD_BYTES, 2_097_144);
  assert.equal(MAX_LIVE_WS_INBOUND_FRAME_BYTES, 512 * 1024);
  assert.equal(MAX_LIVE_WS_BINARY_AUDIO_BYTES, 256 * 1024);
  assert.equal(MAX_LIVE_BINARY_AUDIO_FRAME_BYTES, 20 + 256 * 1024);
  assert.equal(MAX_LIVE_WS_BASE64_AUDIO_CHARS, 349_528); // 4 * ceil(262144 / 3)
  assert.equal(MAX_LIVE_WS_BASE64_JSON_ENVELOPE_BYTES, 349_528 + 1024);
  assert.ok(MAX_LIVE_WS_INBOUND_FRAME_BYTES < SONIOX_WS_HARD_MAX_PAYLOAD_BYTES);
  assert.ok(MAX_LIVE_WS_BINARY_AUDIO_BYTES < SONIOX_WS_HARD_MAX_PAYLOAD_BYTES);
  assert.ok(
    MAX_LIVE_WS_BINARY_AUDIO_BYTES * 7 < SONIOX_WS_HARD_MAX_PAYLOAD_BYTES
  );
  assert.ok(
    MAX_LIVE_WS_BASE64_JSON_ENVELOPE_BYTES < MAX_LIVE_WS_INBOUND_FRAME_BYTES
  );
  assert.ok(
    MAX_LIVE_WS_BASE64_JSON_ENVELOPE_BYTES * 5 < SONIOX_WS_HARD_MAX_PAYLOAD_BYTES
  );

  assert.deepEqual(validateLiveWsInboundFrameSize(0), {
    ok: false,
    reason: 'empty',
    maxBytes: MAX_LIVE_WS_INBOUND_FRAME_BYTES,
    actualBytes: 0,
  });
  assert.equal(
    validateLiveWsInboundFrameSize(MAX_LIVE_WS_INBOUND_FRAME_BYTES).ok,
    true
  );
  const oversized = validateLiveWsInboundFrameSize(
    MAX_LIVE_WS_INBOUND_FRAME_BYTES + 1
  );
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.reason, 'oversized');

  assert.deepEqual(validateLiveWsBase64Audio('AAA='), {
    ok: true,
    decodedBytes: 2,
    maxBytes: MAX_LIVE_WS_BINARY_AUDIO_BYTES,
  });
  assert.equal(validateLiveWsBase64Audio('  ').ok, false);
  const oddBase64 = validateLiveWsBase64Audio('AAAA');
  assert.equal(!oddBase64.ok && oddBase64.reason, 'odd_pcm16');
  const malformedBase64 = validateLiveWsBase64Audio('not-base64!!');
  assert.equal(!malformedBase64.ok && malformedBase64.reason, 'invalid_base64');
  const oversizedBase64 = Buffer.alloc(
    MAX_LIVE_WS_BINARY_AUDIO_BYTES + 2,
    0
  ).toString('base64');
  const oversizedResult = validateLiveWsBase64Audio(oversizedBase64);
  assert.equal(!oversizedResult.ok && oversizedResult.reason, 'oversized');
});

test('parseLiveBinaryAudioFrame accepts valid KPA1 PCM16LE frames and rejects malformed/oversized frames', () => {
  const makeFrame = (
    pcm: Buffer,
    overrides: {
      magic?: string;
      version?: number;
      type?: number;
      flags?: number;
      sampleRate?: number;
      sequence?: number;
      payloadLength?: number;
    } = {}
  ): Buffer => {
    const header = Buffer.alloc(LIVE_BINARY_AUDIO_HEADER_BYTES);
    header.write(overrides.magic ?? 'KPA1', 0, 'ascii');
    header[4] = overrides.version ?? 1;
    header[5] = overrides.type ?? 1;
    header.writeUInt16LE(overrides.flags ?? 0, 6);
    header.writeUInt32LE(overrides.sampleRate ?? 16_000, 8);
    header.writeUInt32LE(overrides.sequence ?? 7, 12);
    header.writeUInt32LE(overrides.payloadLength ?? pcm.length, 16);
    return Buffer.concat([header, pcm]);
  };
  const pcm = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff]);
  const valid = makeFrame(pcm, { sequence: 9 });

  const parsed = parseLiveBinaryAudioFrame(valid);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.sampleRate, 16_000);
    assert.equal(parsed.sequence, 9);
    assert.equal(parsed.payloadBytes, pcm.length);
    assert.deepEqual(parsed.pcm, pcm);
  }
  assert.equal(parseLiveBinaryAudioFrame(new Uint8Array(valid)).ok, true);
  const arrayBufferCopy = new ArrayBuffer(valid.length);
  new Uint8Array(arrayBufferCopy).set(valid);
  assert.equal(parseLiveBinaryAudioFrame(arrayBufferCopy).ok, true);
  assert.equal(parseLiveBinaryAudioFrame([valid]).ok, true);

  const reject = (
    input: unknown,
    reason: string,
    options?: Parameters<typeof parseLiveBinaryAudioFrame>[1]
  ): void => {
    const result = parseLiveBinaryAudioFrame(
      input as Buffer,
      options
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, reason);
  };

  reject(Buffer.alloc(0), 'empty');
  reject(valid.subarray(0, 19), 'truncated_header');
  reject(
    Buffer.alloc(MAX_LIVE_BINARY_AUDIO_FRAME_BYTES + 1),
    'oversized_frame'
  );
  reject(makeFrame(pcm, { magic: 'BAD1' }), 'invalid_magic');
  reject(makeFrame(pcm, { version: 2 }), 'unsupported_version');
  reject(makeFrame(pcm, { type: 2 }), 'unsupported_type');
  reject(makeFrame(pcm, { flags: 1 }), 'unsupported_flags');
  reject(makeFrame(pcm, { sampleRate: 22_050 }), 'unsupported_sample_rate');
  reject(makeFrame(pcm, { sampleRate: 8_000 }), 'unsupported_sample_rate', {
    allowedSampleRates: [16_000],
  });
  reject(makeFrame(pcm, { payloadLength: 0 }), 'invalid_payload_length');
  reject(
    makeFrame(pcm, { payloadLength: MAX_LIVE_WS_BINARY_AUDIO_BYTES + 2 }),
    'oversized_payload'
  );
  reject(makeFrame(Buffer.alloc(3, 1)), 'odd_pcm16_length');
  reject(makeFrame(pcm, { payloadLength: 4 }), 'payload_length_mismatch');
  reject(makeFrame(Buffer.from(pcm.subarray(0, 4)), { payloadLength: 6 }), 'payload_length_mismatch');
});

test('strict WS origin validation normalizes ALLOWED_WS_ORIGINS and enforces production semantics', () => {
  assert.deepEqual(
    normalizeAllowedWsOrigins(
      ' https://APP.khuu.example/ , http://localhost:3000, ftp://bad.example, https://app.khuu.example:443/path, not-a-url, '
    ),
    ['https://app.khuu.example', 'http://localhost:3000']
  );

  assert.deepEqual(
    validateLiveWsUpgradeOrigin({
      originHeader: undefined,
      hostHeader: 'localhost:3000',
      isProduction: false,
    }),
    { allowed: true, reason: 'ok', normalizedOrigin: null }
  );
  const missingProd = validateLiveWsUpgradeOrigin({
    originHeader: undefined,
    hostHeader: 'api.khuu.example',
    isProduction: true,
  });
  assert.equal(missingProd.allowed, false);
  if (!missingProd.allowed) assert.equal(missingProd.reason, 'missing_origin');
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: undefined,
      hostHeader: 'api.khuu.example',
      isProduction: true,
      allowMissingOrigin: true,
    }).allowed,
    true
  );

  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: 'https://api.khuu.example',
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).allowed,
    true
  );
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: 'https://APP.khuu.example',
      hostHeader: 'api.khuu.example',
      allowedOriginsEnv: ' https://app.khuu.example/ ',
      isProduction: true,
    }).allowed,
    true
  );
  const cross = validateLiveWsUpgradeOrigin({
    originHeader: 'https://evil.example',
    hostHeader: 'api.khuu.example',
    isProduction: true,
  });
  assert.equal(cross.allowed, false);
  if (!cross.allowed) assert.equal(cross.reason, 'cross_origin');
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: 'http://api.khuu.example',
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).allowed,
    false
  );
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: 'not a url',
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).reason,
    'invalid_origin'
  );
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: 'ftp://api.khuu.example',
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).reason,
    'invalid_origin'
  );
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: ['https://api.khuu.example', 'https://evil.example'],
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).reason,
    'invalid_origin'
  );
});

test('WS upgrade header validation requires well-formed upgrade, auth, token, and content-type headers', () => {
  const validHeaders = {
    upgrade: 'websocket',
    connection: 'keep-alive, Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    authorization: 'Bearer secret-token',
    'x-walkie-token': 'member-token',
    'content-type': 'application/json; charset=utf-8',
  };
  assert.deepEqual(validateLiveWsUpgradeHeaders(validHeaders), { ok: true });
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({}, {
      requireUpgradeHeader: false,
      requireConnectionUpgrade: false,
      requireWebSocketVersion: false,
      requireWebSocketKey: false,
    }),
    { ok: true }
  );

  const without = (key: keyof typeof validHeaders) => {
    const headers: Record<string, string | string[] | undefined> = {
      ...validHeaders,
    };
    delete headers[key];
    return validateLiveWsUpgradeHeaders(headers);
  };
  assert.deepEqual(without('upgrade'), {
    ok: false,
    statusCode: 400,
    reason: 'missing_upgrade_header',
  });
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({ ...validHeaders, upgrade: 'h2c' }),
    { ok: false, statusCode: 400, reason: 'invalid_upgrade_header' }
  );
  assert.deepEqual(without('connection'), {
    ok: false,
    statusCode: 400,
    reason: 'missing_connection_header',
  });
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({ ...validHeaders, connection: 'keep-alive' }),
    { ok: false, statusCode: 400, reason: 'invalid_connection_header' }
  );
  assert.deepEqual(without('sec-websocket-version'), {
    ok: false,
    statusCode: 426,
    reason: 'missing_websocket_version',
  });
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({
      ...validHeaders,
      'sec-websocket-version': '8',
    }),
    { ok: false, statusCode: 426, reason: 'unsupported_websocket_version' }
  );
  assert.deepEqual(without('sec-websocket-key'), {
    ok: false,
    statusCode: 400,
    reason: 'missing_websocket_key',
  });
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({ ...validHeaders, 'sec-websocket-key': 'bad' }),
    { ok: false, statusCode: 400, reason: 'invalid_websocket_key' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({
      ...validHeaders,
      'content-type': 'text/plain',
    }),
    { ok: false, statusCode: 415, reason: 'unsupported_content_type' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({ ...validHeaders, authorization: 'Token abc' }),
    { ok: false, statusCode: 401, reason: 'invalid_authorization' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({ ...validHeaders, authorization: 'Bearer bad\nvalue' }),
    { ok: false, statusCode: 401, reason: 'invalid_authorization' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, authorization: undefined },
      { requireAuthorization: true }
    ),
    { ok: false, statusCode: 401, reason: 'missing_authorization' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({
      ...validHeaders,
      'x-walkie-token': 'bad\r\ntoken',
    }),
    { ok: false, statusCode: 401, reason: 'invalid_auth_token' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
      { requireAuthToken: true }
    ),
    { ok: false, statusCode: 401, reason: 'missing_auth_token' }
  );
  assert.equal(
    validateLiveWsUpgradeHeaders(
      {
        ...validHeaders,
        authorization: undefined,
      },
      { requireAuthToken: true }
    ).ok,
    true
  );
  assert.equal(
    validateLiveWsUpgradeHeaders(
      {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        cookie: 'khuu_walkie_token=cookie-token',
      },
      { requireAuthToken: true }
    ).ok,
    true
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({
      ...validHeaders,
      upgrade: ['websocket', 'websocket'],
    } as unknown as Parameters<typeof validateLiveWsUpgradeHeaders>[0]),
    { ok: false, statusCode: 400, reason: 'invalid_upgrade_header' }
  );
});

test('WebSocketConnectionGuard enforces rate limits, concurrent connection limits, and idempotent release', () => {
  const guard = new WebSocketConnectionGuard({
    maxTotalConnections: 3,
    maxConnectionsPerIp: 2,
    upgradeRateLimitPerIp: 2,
    upgradeRateLimitTotal: 3,
    upgradeRateWindowMs: 1_000,
    maxRateKeys: 32,
  });
  const a1 = guard.acquire('10.0.0.1', 1_000);
  assert.equal(a1.allowed, true);
  const a2 = guard.acquire('10.0.0.1', 1_100);
  assert.equal(a2.allowed, true);
  const aRateLimited = guard.acquire('10.0.0.1', 1_200);
  assert.equal(aRateLimited.allowed, false);
  if (!aRateLimited.allowed) {
    assert.equal(aRateLimited.reason, 'per_ip_rate_limit');
    assert.ok((aRateLimited.retryAfterMs ?? 0) >= 1_000);
  }
  const b1 = guard.acquire('10.0.0.2', 1_200);
  assert.equal(b1.allowed, true);
  const cGlobalRate = guard.acquire('10.0.0.3', 1_200);
  assert.equal(cGlobalRate.allowed, false);
  if (!cGlobalRate.allowed) {
    assert.equal(cGlobalRate.reason, 'global_rate_limit');
    assert.ok((cGlobalRate.retryAfterMs ?? 0) >= 1_000);
  }
  if (a1.allowed) {
    a1.release();
    a1.release();
  }
  if (a2.allowed) a2.release();
  if (b1.allowed) b1.release();
  assert.deepEqual(guard.getStats(), {
    activeTotalConnections: 0,
    activeConnectionsByIp: {},
  });

  const concurrencyGuard = new WebSocketConnectionGuard({
    maxTotalConnections: 3,
    maxConnectionsPerIp: 2,
    upgradeRateLimitPerIp: 100,
    upgradeRateLimitTotal: 100,
  });
  const x1 = concurrencyGuard.acquire('10.1.0.1', 2_000);
  const x2 = concurrencyGuard.acquire('10.1.0.1', 2_001);
  const x3 = concurrencyGuard.acquire('10.1.0.1', 2_002);
  assert.equal(x1.allowed, true);
  assert.equal(x2.allowed, true);
  assert.equal(x3.allowed, false);
  if (!x3.allowed) assert.equal(x3.reason, 'per_ip_connection_limit');
  const y1 = concurrencyGuard.acquire('10.1.0.2', 2_003);
  assert.equal(y1.allowed, true);
  const y2 = concurrencyGuard.acquire('10.1.0.2', 2_004);
  assert.equal(y2.allowed, false);
  if (!y2.allowed) assert.equal(y2.reason, 'global_connection_limit');
  if (x1.allowed) x1.release();
  const x3Retry = concurrencyGuard.acquire('10.1.0.1', 2_005);
  assert.equal(x3Retry.allowed, true);
  if (x2.allowed) x2.release();
  if (y1.allowed) y1.release();
  if (x3Retry.allowed) x3Retry.release();
  assert.deepEqual(concurrencyGuard.getStats(), {
    activeTotalConnections: 0,
    activeConnectionsByIp: {},
  });
});

test('encodeLiveBinaryTtsFrame and parseLiveBinaryTtsFrame round-trip KPT1 PCM16LE frames and reject malformed inputs', () => {
  const pcm = Buffer.from([0x10, 0x20, 0x30, 0x40, 0xfe, 0xff]);
  const encoded = encodeLiveBinaryTtsFrame({
    pcm,
    turnId: 42,
    targetLang: 'th',
  });
  assert.ok(encoded);
  assert.equal(encoded.length, LIVE_BINARY_TTS_HEADER_BYTES + pcm.length);
  assert.equal(encoded.toString('ascii', 0, 4), LIVE_BINARY_TTS_MAGIC);
  assert.equal(encoded[4], LIVE_BINARY_TTS_VERSION);
  assert.equal(encoded[5], 1);
  assert.equal(encoded[6], 2);
  assert.equal(encoded[7], 0);
  assert.equal(encoded.readUInt32LE(8), LIVE_BINARY_TTS_SAMPLE_RATE);
  assert.equal(encoded.readUInt32LE(12), 42);
  assert.equal(encoded.readUInt32LE(16), pcm.length);
  assert.deepEqual(encoded.subarray(LIVE_BINARY_TTS_HEADER_BYTES), pcm);
  assert.equal(
    MAX_LIVE_BINARY_TTS_FRAME_BYTES,
    LIVE_BINARY_TTS_HEADER_BYTES + MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES
  );

  const parsed = parseLiveBinaryTtsFrame(encoded);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.sampleRate, LIVE_BINARY_TTS_SAMPLE_RATE);
    assert.equal(parsed.turnId, 42);
    assert.equal(parsed.targetLang, 'th');
    assert.equal(parsed.payloadBytes, pcm.length);
    assert.equal(parsed.totalBytes, encoded.length);
    assert.deepEqual(parsed.pcm, pcm);
  }
  assert.equal(parseLiveBinaryTtsFrame(new Uint8Array(encoded)).ok, true);
  const arrayBuffer = new ArrayBuffer(encoded.length);
  new Uint8Array(arrayBuffer).set(encoded);
  assert.equal(parseLiveBinaryTtsFrame(arrayBuffer).ok, true);
  assert.equal(parseLiveBinaryTtsFrame([encoded]).ok, true);

  const langCases: Array<
    ['en' | 'th' | 'et' | undefined, number, string | undefined]
  > = [
    [undefined, 0, undefined],
    ['en', 1, 'en'],
    ['th', 2, 'th'],
    ['et', 3, 'et'],
  ];
  for (const [targetLang, expectedCode, expectedParsed] of langCases) {
    const frame = encodeLiveBinaryTtsFrame({
      pcm,
      turnId: 7,
      ...(targetLang ? { targetLang } : {}),
    });
    assert.ok(frame);
    assert.equal(frame[6], expectedCode);
    const result = parseLiveBinaryTtsFrame(frame);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.targetLang, expectedParsed);
  }

  // Invalid encoder inputs return null so callers can fall back to JSON.
  assert.equal(encodeLiveBinaryTtsFrame({ pcm: Buffer.alloc(0), turnId: 1 }), null);
  assert.equal(encodeLiveBinaryTtsFrame({ pcm: Buffer.alloc(3), turnId: 1 }), null);
  assert.equal(
    encodeLiveBinaryTtsFrame({
      pcm: Buffer.alloc(MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES + 2),
      turnId: 1,
    }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({ pcm, turnId: -1 }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({ pcm, turnId: 1.5 }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({ pcm, turnId: 0x1_0000_0000 }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({ pcm, turnId: 1, sampleRate: 16_000 }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({
      pcm,
      turnId: 1,
      targetLang: 'fr' as 'th',
    }),
    null
  );

  const makeFrame = (
    overrides: {
      magic?: string;
      version?: number;
      type?: number;
      targetLangCode?: number;
      flags?: number;
      sampleRate?: number;
      turnId?: number;
      payloadLength?: number;
      payload?: Buffer;
    } = {}
  ): Buffer => {
    const payload = overrides.payload ?? pcm;
    const header = Buffer.alloc(LIVE_BINARY_TTS_HEADER_BYTES);
    header.write(overrides.magic ?? 'KPT1', 0, 'ascii');
    header[4] = overrides.version ?? 1;
    header[5] = overrides.type ?? 1;
    header[6] = overrides.targetLangCode ?? 0;
    header[7] = overrides.flags ?? 0;
    header.writeUInt32LE(overrides.sampleRate ?? LIVE_BINARY_TTS_SAMPLE_RATE, 8);
    header.writeUInt32LE(overrides.turnId ?? 3, 12);
    header.writeUInt32LE(overrides.payloadLength ?? payload.length, 16);
    return Buffer.concat([header, payload]);
  };
  const reject = (frame: Buffer, reason: string): void => {
    const result = parseLiveBinaryTtsFrame(frame);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, reason);
  };
  reject(Buffer.alloc(0), 'empty');
  reject(Buffer.alloc(LIVE_BINARY_TTS_HEADER_BYTES - 1), 'truncated_header');
  reject(Buffer.alloc(MAX_LIVE_BINARY_TTS_FRAME_BYTES + 1), 'oversized_frame');
  reject(makeFrame({ magic: 'KPA1' }), 'invalid_magic');
  reject(makeFrame({ version: 2 }), 'unsupported_version');
  reject(makeFrame({ type: 2 }), 'unsupported_type');
  reject(makeFrame({ targetLangCode: 9 }), 'unsupported_target_lang');
  reject(makeFrame({ flags: 1 }), 'unsupported_flags');
  reject(makeFrame({ sampleRate: 16_000 }), 'unsupported_sample_rate');
  reject(makeFrame({ payloadLength: 0 }), 'invalid_payload_length');
  reject(
    makeFrame({ payloadLength: MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES + 2 }),
    'oversized_payload'
  );
  reject(makeFrame({ payload: Buffer.alloc(3, 1) }), 'odd_pcm16_length');
  reject(makeFrame({ payloadLength: pcm.length - 2 }), 'payload_length_mismatch');
});
