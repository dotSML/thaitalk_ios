import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_WS_MAX_CONNECTIONS_PER_IP,
  DEFAULT_WS_MAX_TOTAL_CONNECTIONS,
  DEFAULT_WS_UPGRADE_RATE_LIMIT_PER_IP,
  DEFAULT_WS_UPGRADE_RATE_LIMIT_TOTAL,
  DEFAULT_WS_UPGRADE_RATE_WINDOW_MS,
  KPA2_FLAG_IMPULSE_CLAMPED,
  KPA2_FLAG_PLAYBACK_ACTIVE,
  KPA2_FLAG_VPIO_CONVERGED,
  LIVE_BINARY_AUDIO_HEADER_BYTES,
  LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS,
  LIVE_BINARY_AUDIO_V2_MAGIC,
  LIVE_BINARY_AUDIO_V2_VERSION,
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
  asyncRoute,
  createResponseAbortController,
  createWalkieTokenCookieHeader,
  encodeLiveBinaryAudioFrameV2,
  encodeLiveBinaryTtsFrame,
  extractBearerToken,
  extractWalkieMemberToken,
  getTrustedClientIpFromRequest,
  isApiAuthConfigured,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  normalizeAllowedWsOrigins,
  parseCookieHeader,
  parseLiveBinaryAudioFrame,
  parseLiveBinaryTtsFrame,
  securityHeadersMiddleware,
  validateLiveWsBase64Audio,
  validateLiveWsInboundFrameSize,
  validateLiveWsUpgradeHeaders,
  validateLiveWsUpgradeOrigin,
  verifyApiToken,
  warnLegacyWalkieTokenUse,
  wsRawDataToUtf8,
} from './httpSecurity.ts';

function withProcessEnv(
  overrides: Record<string, string | undefined>,
  run: () => void
): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function buildBinaryFrame(params: {
  headerBytes: number;
  magic: string;
  version: number;
  type: number;
  configureHeader?: (header: Buffer) => void;
  sampleRate: number;
  sequenceOrTurnId: number;
  payloadLength?: number;
  payload: Buffer;
}): Buffer {
  const header = Buffer.alloc(params.headerBytes);
  header.write(params.magic, 0, 'ascii');
  header[4] = params.version;
  header[5] = params.type;
  params.configureHeader?.(header);
  header.writeUInt32LE(params.sampleRate, 8);
  header.writeUInt32LE(params.sequenceOrTurnId, 12);
  header.writeUInt32LE(params.payloadLength ?? params.payload.length, 16);
  return Buffer.concat([header, params.payload]);
}

test('Bearer auth helpers enforce KHUU_API_TOKEN with fail-closed production behavior', () => {
  withProcessEnv(
    {
      NODE_ENV: 'production',
      npm_lifecycle_event: undefined,
      KHUU_API_TOKEN: undefined,
      ALLOW_WALKIE_TOKEN_FOR_AI: undefined,
    },
    () => {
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
    }
  );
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
  ): Buffer =>
    buildBinaryFrame({
      headerBytes: LIVE_BINARY_AUDIO_HEADER_BYTES,
      magic: overrides.magic ?? 'KPA1',
      version: overrides.version ?? 1,
      type: overrides.type ?? 1,
      configureHeader: (header) => {
        header.writeUInt16LE(overrides.flags ?? 0, 6);
      },
      sampleRate: overrides.sampleRate ?? 16_000,
      sequenceOrTurnId: overrides.sequence ?? 7,
      payloadLength: overrides.payloadLength ?? pcm.length,
      payload: pcm,
    });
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

test('KPA2 wire codec matches the cross-language golden byte vector, packs telemetry, and stays KPA1 backward compatible', () => {
  assert.equal(LIVE_BINARY_AUDIO_V2_MAGIC, 'KPA2');
  assert.equal(LIVE_BINARY_AUDIO_V2_VERSION, 2);
  assert.deepEqual([...LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS], [1, 2]);
  assert.equal(KPA2_FLAG_PLAYBACK_ACTIVE, 0x01);
  assert.equal(KPA2_FLAG_VPIO_CONVERGED, 0x02);
  assert.equal(KPA2_FLAG_IMPULSE_CLAMPED, 0x04);

  const pcm = Buffer.from([0x01, 0x02, 0xfe, 0xff]);
  const telemetry = {
    sileroSpeechProb: 0.75,
    levelerGainDb: 9.25,
    isPlaybackActive: true,
    isVpioConverged: true,
    isImpulseClamped: false,
  };
  const goldenHex = '4b5041320213bf25803e00002a000000040000000102feff';
  const encoded = encodeLiveBinaryAudioFrameV2({
    pcm,
    sampleRate: 16_000,
    sequence: 42,
    telemetry,
  });
  assert.equal(encoded.length, 24);
  assert.equal(encoded.toString('hex'), goldenHex);
  assert.equal(encoded[5], 0x13);

  for (const input of [encoded, Buffer.from(goldenHex, 'hex')]) {
    const parsed = parseLiveBinaryAudioFrame(input);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) continue;
    assert.equal(parsed.version, 2);
    assert.equal(parsed.sampleRate, 16_000);
    assert.equal(parsed.sequence, 42);
    assert.equal(parsed.payloadBytes, 4);
    assert.equal(parsed.totalBytes, 24);
    assert.deepEqual(parsed.pcm, pcm);
    assert.deepEqual(parsed.telemetry, {
      sileroSpeechProb: 191 / 255,
      levelerGainDb: 9.25,
      isPlaybackActive: true,
      isVpioConverged: true,
      isImpulseClamped: false,
    });
  }

  // Negative gain encodes as signed Int8 in 0.25 dB steps (-2.5 * 4 = -10 = 0xF6).
  const negativeGain = encodeLiveBinaryAudioFrameV2({
    pcm,
    sampleRate: 16_000,
    sequence: 43,
    telemetry: { ...telemetry, levelerGainDb: -2.5 },
  });
  assert.equal(negativeGain.readInt8(7), -10);
  assert.equal(negativeGain[7], 0xf6);
  const parsedNegative = parseLiveBinaryAudioFrame(negativeGain);
  assert.equal(parsedNegative.ok, true);
  if (parsedNegative.ok) {
    assert.equal(parsedNegative.telemetry?.levelerGainDb, -2.5);
  }

  // Out-of-range telemetry clamps to the representable bounds.
  const clampedLow = encodeLiveBinaryAudioFrameV2({
    pcm,
    sampleRate: 8_000,
    sequence: 1,
    telemetry: {
      sileroSpeechProb: 2,
      levelerGainDb: -100,
      isPlaybackActive: false,
      isVpioConverged: false,
      isImpulseClamped: true,
    },
  });
  assert.equal(clampedLow[5], 0x14);
  assert.equal(clampedLow[6], 255);
  assert.equal(clampedLow.readInt8(7), -128);
  const clampedHigh = encodeLiveBinaryAudioFrameV2({
    pcm,
    sampleRate: 16_000,
    sequence: 2,
    telemetry: {
      sileroSpeechProb: -1,
      levelerGainDb: 100,
      isPlaybackActive: true,
      isVpioConverged: false,
      isImpulseClamped: false,
    },
  });
  assert.equal(clampedHigh[5], 0x11);
  assert.equal(clampedHigh[6], 0);
  assert.equal(clampedHigh.readInt8(7), 127);

  // Reserved flag bit 3, bad frame type nibble, and magic/version mismatch reject.
  const reservedFlags = Buffer.from(goldenHex, 'hex');
  reservedFlags[5] = (reservedFlags[5] ?? 0) | 0x08;
  const reservedResult = parseLiveBinaryAudioFrame(reservedFlags);
  assert.equal(reservedResult.ok, false);
  if (!reservedResult.ok) assert.equal(reservedResult.reason, 'unsupported_flags');

  const badType = Buffer.from(goldenHex, 'hex');
  badType[5] = 0x07;
  const badTypeResult = parseLiveBinaryAudioFrame(badType);
  assert.equal(badTypeResult.ok, false);
  if (!badTypeResult.ok) assert.equal(badTypeResult.reason, 'unsupported_type');

  const wrongVersion = Buffer.from(goldenHex, 'hex');
  wrongVersion[4] = 1;
  const wrongVersionResult = parseLiveBinaryAudioFrame(wrongVersion);
  assert.equal(wrongVersionResult.ok, false);
  if (!wrongVersionResult.ok) {
    assert.equal(wrongVersionResult.reason, 'unsupported_version');
  }

  const kpa1MagicWithV2 = Buffer.from(goldenHex, 'hex');
  kpa1MagicWithV2.write('KPA1', 0, 'ascii');
  const kpa1MagicWithV2Result = parseLiveBinaryAudioFrame(kpa1MagicWithV2);
  assert.equal(kpa1MagicWithV2Result.ok, false);
  if (!kpa1MagicWithV2Result.ok) {
    assert.equal(kpa1MagicWithV2Result.reason, 'unsupported_version');
  }

  // KPA1 remains unchanged and carries no telemetry.
  const kpa1Frame = buildBinaryFrame({
    headerBytes: LIVE_BINARY_AUDIO_HEADER_BYTES,
    magic: 'KPA1',
    version: 1,
    type: 1,
    sampleRate: 16_000,
    sequenceOrTurnId: 42,
    payload: pcm,
  });
  const parsedKpa1 = parseLiveBinaryAudioFrame(kpa1Frame);
  assert.equal(parsedKpa1.ok, true);
  if (parsedKpa1.ok) {
    assert.equal(parsedKpa1.version, 1);
    assert.equal(parsedKpa1.sequence, 42);
    assert.equal(parsedKpa1.telemetry, undefined);
    assert.deepEqual(parsedKpa1.pcm, pcm);
  }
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
    return buildBinaryFrame({
      headerBytes: LIVE_BINARY_TTS_HEADER_BYTES,
      magic: overrides.magic ?? 'KPT1',
      version: overrides.version ?? 1,
      type: overrides.type ?? 1,
      configureHeader: (header) => {
        header[6] = overrides.targetLangCode ?? 0;
        header[7] = overrides.flags ?? 0;
      },
      sampleRate: overrides.sampleRate ?? LIVE_BINARY_TTS_SAMPLE_RATE,
      sequenceOrTurnId: overrides.turnId ?? 3,
      payloadLength: overrides.payloadLength ?? payload.length,
      payload,
    });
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

test('parseLiveBinaryAudioFrame and parseLiveBinaryTtsFrame reject non-buffer inputs and honor custom options', () => {
  assert.deepEqual(parseLiveBinaryAudioFrame(null as unknown as Buffer), {
    ok: false,
    reason: 'invalid_input',
    maxFrameBytes: MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
    maxPayloadBytes: MAX_LIVE_WS_BINARY_AUDIO_BYTES,
  });
  assert.deepEqual(parseLiveBinaryAudioFrame('not-a-buffer' as unknown as Buffer), {
    ok: false,
    reason: 'invalid_input',
    maxFrameBytes: MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
    maxPayloadBytes: MAX_LIVE_WS_BINARY_AUDIO_BYTES,
  });
  assert.deepEqual(parseLiveBinaryTtsFrame({} as unknown as Buffer), {
    ok: false,
    reason: 'invalid_input',
    maxFrameBytes: MAX_LIVE_BINARY_TTS_FRAME_BYTES,
    maxPayloadBytes: MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES,
  });

  const makeAudioFrame = (sampleRate = 16_000, payload = Buffer.from([1, 2, 3, 4, 5, 6])): Buffer =>
    buildBinaryFrame({
      headerBytes: LIVE_BINARY_AUDIO_HEADER_BYTES,
      magic: 'KPA1',
      version: 1,
      type: 1,
      sampleRate,
      sequenceOrTurnId: 5,
      payloadLength: payload.length,
      payload,
    });
  const audioFrame = makeAudioFrame();
  const customFrameTooSmall = parseLiveBinaryAudioFrame(audioFrame, {
    maxFrameBytes: 25,
  });
  assert.equal(customFrameTooSmall.ok, false);
  if (!customFrameTooSmall.ok) {
    assert.equal(customFrameTooSmall.reason, 'oversized_frame');
    assert.equal(customFrameTooSmall.maxFrameBytes, 25);
    assert.equal(customFrameTooSmall.actualBytes, audioFrame.length);
  }
  const customPayloadTooSmall = parseLiveBinaryAudioFrame(audioFrame, {
    maxFrameBytes: 100,
    maxPayloadBytes: 4,
  });
  assert.equal(customPayloadTooSmall.ok, false);
  if (!customPayloadTooSmall.ok) {
    assert.equal(customPayloadTooSmall.reason, 'oversized_payload');
    assert.equal(customPayloadTooSmall.maxFrameBytes, 100);
    assert.equal(customPayloadTooSmall.maxPayloadBytes, 4);
  }
  const invalidMaxFrameFallsBack = parseLiveBinaryAudioFrame(audioFrame, {
    maxPayloadBytes: 100,
    maxFrameBytes: -5,
  });
  assert.equal(invalidMaxFrameFallsBack.ok, true);
  if (invalidMaxFrameFallsBack.ok) {
    assert.equal(invalidMaxFrameFallsBack.totalBytes, audioFrame.length);
  }
  const zeroMaxFrameFallsBack = parseLiveBinaryAudioFrame(audioFrame, {
    maxPayloadBytes: 100,
    maxFrameBytes: 0,
  });
  assert.equal(zeroMaxFrameFallsBack.ok, true);

  const emptySampleRates = parseLiveBinaryAudioFrame(audioFrame, {
    allowedSampleRates: [],
  });
  assert.equal(emptySampleRates.ok, false);
  if (!emptySampleRates.ok) assert.equal(emptySampleRates.reason, 'unsupported_sample_rate');

  const makeTtsFrame = (
    overrides: { targetLangCode?: number; sampleRate?: number; payload?: Buffer } = {}
  ): Buffer => {
    const payload = overrides.payload ?? Buffer.from([1, 2, 3, 4]);
    return buildBinaryFrame({
      headerBytes: LIVE_BINARY_TTS_HEADER_BYTES,
      magic: LIVE_BINARY_TTS_MAGIC,
      version: LIVE_BINARY_TTS_VERSION,
      type: 1,
      configureHeader: (header) => {
        header[6] = overrides.targetLangCode ?? 3;
        header[7] = 0;
      },
      sampleRate: overrides.sampleRate ?? LIVE_BINARY_TTS_SAMPLE_RATE,
      sequenceOrTurnId: 11,
      payloadLength: payload.length,
      payload,
    });
  };
  const maxLangFrame = parseLiveBinaryTtsFrame(makeTtsFrame({ targetLangCode: 3 }));
  assert.equal(maxLangFrame.ok, true);
  if (maxLangFrame.ok) assert.equal(maxLangFrame.targetLang, 'et');
  const overLangFrame = parseLiveBinaryTtsFrame(makeTtsFrame({ targetLangCode: 4 }));
  assert.equal(overLangFrame.ok, false);
  if (!overLangFrame.ok) {
    assert.equal(overLangFrame.reason, 'unsupported_target_lang');
    assert.equal(overLangFrame.actualBytes, 24);
  }
  const customRateFrame = parseLiveBinaryTtsFrame(
    makeTtsFrame({ sampleRate: 16_000 }),
    { allowedSampleRates: [16_000] }
  );
  assert.equal(customRateFrame.ok, true);
  if (customRateFrame.ok) assert.equal(customRateFrame.sampleRate, 16_000);
  const customTtsFrameTooSmall = parseLiveBinaryTtsFrame(makeTtsFrame(), {
    maxFrameBytes: 23,
  });
  assert.equal(customTtsFrameTooSmall.ok, false);
  if (!customTtsFrameTooSmall.ok) {
    assert.equal(customTtsFrameTooSmall.reason, 'oversized_frame');
    assert.equal(customTtsFrameTooSmall.maxFrameBytes, 23);
  }
  const customTtsPayloadTooSmall = parseLiveBinaryTtsFrame(makeTtsFrame(), {
    maxFrameBytes: 100,
    maxPayloadBytes: 2,
  });
  assert.equal(customTtsPayloadTooSmall.ok, false);
  if (!customTtsPayloadTooSmall.ok) {
    assert.equal(customTtsPayloadTooSmall.reason, 'oversized_payload');
    assert.equal(customTtsPayloadTooSmall.maxPayloadBytes, 2);
  }
});

test('encodeLiveBinaryTtsFrame rejects non-object, non-buffer, and boundary-invalid inputs', () => {
  const pcm = Buffer.from([1, 2]);
  assert.equal(
    encodeLiveBinaryTtsFrame(null as unknown as Parameters<typeof encodeLiveBinaryTtsFrame>[0]),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({} as unknown as Parameters<typeof encodeLiveBinaryTtsFrame>[0]),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({
      pcm: new Uint8Array([1, 2]) as unknown as Buffer,
      turnId: 1,
    }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({ pcm, turnId: Number.NaN }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({ pcm, turnId: Number.POSITIVE_INFINITY }),
    null
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({
      pcm,
      turnId: 0,
      targetLang: 1 as unknown as 'th',
    }),
    null
  );
  assert.ok(
    encodeLiveBinaryTtsFrame({
      pcm,
      turnId: 0xffffffff,
      targetLang: 'et',
    })
  );
  assert.equal(
    encodeLiveBinaryTtsFrame({
      pcm: Buffer.alloc(MAX_LIVE_BINARY_TTS_PAYLOAD_BYTES),
      turnId: 1,
      sampleRate: LIVE_BINARY_TTS_SAMPLE_RATE,
    })?.length,
    MAX_LIVE_BINARY_TTS_FRAME_BYTES
  );
});

test('validateLiveWsUpgradeOrigin enforces origin length, control chars, host arrays, and allowMissingOrigin:false', () => {
  const base = 'https://api.khuu.example/';
  const exact = `${base}${'a'.repeat(2048 - base.length)}`;
  assert.equal(exact.length, 2048);
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: exact,
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).allowed,
    true
  );
  const tooLong = `${exact}a`;
  assert.equal(tooLong.length, 2049);
  assert.deepEqual(
    validateLiveWsUpgradeOrigin({
      originHeader: tooLong,
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }),
    { allowed: false, reason: 'invalid_origin' }
  );

  for (const origin of ['', '   ', 'https://api.khuu.example/\u0001', 'https://api.khuu.example/\u007f']) {
    assert.deepEqual(
      validateLiveWsUpgradeOrigin({
        originHeader: origin,
        hostHeader: 'api.khuu.example',
        isProduction: true,
      }),
      { allowed: false, reason: 'invalid_origin' },
      JSON.stringify(origin)
    );
  }

  assert.deepEqual(
    validateLiveWsUpgradeOrigin({
      originHeader: 'https://api.khuu.example',
      hostHeader: ['api.khuu.example', 'other.example'],
      isProduction: true,
    }),
    { allowed: false, reason: 'invalid_origin' }
  );
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: 'https://api.khuu.example',
      hostHeader: ['api.khuu.example'],
      isProduction: true,
    }).allowed,
    true
  );
  assert.equal(
    validateLiveWsUpgradeOrigin({
      originHeader: ['https://api.khuu.example'],
      hostHeader: 'api.khuu.example',
      isProduction: true,
    }).allowed,
    true
  );

  assert.deepEqual(
    validateLiveWsUpgradeOrigin({
      originHeader: undefined,
      hostHeader: 'localhost:3000',
      isProduction: false,
      allowMissingOrigin: false,
    }),
    { allowed: false, reason: 'missing_origin' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeOrigin({
      originHeader: undefined,
      hostHeader: 'api.khuu.example',
      isProduction: false,
      allowMissingOrigin: false,
    }),
    { allowed: false, reason: 'missing_origin' }
  );
});

test('validateLiveWsUpgradeHeaders enforces content types, cookie/token auth, and header size/control limits', () => {
  const validHeaders: Record<string, string | undefined> = {
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  };
  for (const contentType of [
    'audio/pcm',
    'application/octet-stream',
    'application/json; charset=utf-8',
    'Audio/PCM; rate=16000',
  ]) {
    assert.deepEqual(
      validateLiveWsUpgradeHeaders({ ...validHeaders, 'content-type': contentType }),
      { ok: true },
      contentType
    );
  }
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, 'content-type': 'text/plain' },
      { allowedContentTypes: ['text/plain'] }
    ),
    { ok: true }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, 'content-type': 'application/json' },
      { allowedContentTypes: ['text/plain'] }
    ),
    { ok: false, statusCode: 415, reason: 'unsupported_content_type' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({
      ...validHeaders,
      'content-type': 'application/json\u0001',
    }),
    { ok: false, statusCode: 415, reason: 'invalid_content_type' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders({
      ...validHeaders,
      'content-type': ['application/json', 'text/plain'],
    } as unknown as Parameters<typeof validateLiveWsUpgradeHeaders>[0]),
    { ok: false, statusCode: 415, reason: 'invalid_content_type' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      {
        ...validHeaders,
        'sec-websocket-key': 'AAAAAAAAAAAAAAAA',
        'content-type': 'application/octet-stream',
      },
      { maxHeaderValueLength: 16 }
    ),
    { ok: false, statusCode: 415, reason: 'invalid_content_type' }
  );

  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, cookie: 'khuu_walkie_token=' },
      { requireAuthToken: true }
    ),
    { ok: false, statusCode: 401, reason: 'missing_auth_token' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, cookie: 'khuu_walkie_token' },
      { requireAuthToken: true }
    ),
    { ok: false, statusCode: 401, reason: 'missing_auth_token' }
  );
  assert.equal(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, cookie: `khuu_walkie_token=${'a'.repeat(50)}` },
      { requireAuthToken: true, maxHeaderValueLength: 50 }
    ).ok,
    true
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, cookie: `khuu_walkie_token=${'a'.repeat(51)}` },
      { requireAuthToken: true, maxHeaderValueLength: 50 }
    ),
    { ok: false, statusCode: 401, reason: 'missing_auth_token' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, cookie: 'khuu_walkie_token=bad\u0001token' },
      { requireAuthToken: true }
    ),
    { ok: false, statusCode: 401, reason: 'missing_auth_token' }
  );
  assert.equal(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, authorization: 'Bearer token-only' },
      { requireAuthToken: true }
    ).ok,
    true
  );
  assert.equal(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, 'x-walkie-token': 'walkie-only' },
      { requireAuthToken: true }
    ).ok,
    true
  );

  for (const authorization of [
    'Bearer ',
    'Bearer a b',
    'Bearer a\u0001b',
    'Basic abc',
    'bearer lowercase',
  ]) {
    assert.deepEqual(
      validateLiveWsUpgradeHeaders({ ...validHeaders, authorization }),
      { ok: false, statusCode: 401, reason: 'invalid_authorization' },
      authorization
    );
  }
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      {
        ...validHeaders,
        'sec-websocket-key': 'AAAAAAAAAAAAAAAA',
        authorization: `Bearer ${'a'.repeat(20)}`,
      },
      { maxHeaderValueLength: 20 }
    ),
    { ok: false, statusCode: 401, reason: 'invalid_authorization' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      {
        ...validHeaders,
        authorization: 'Bearer token',
        'x-walkie-token': '   ',
      },
      { requireAuthToken: true }
    ),
    { ok: false, statusCode: 401, reason: 'invalid_auth_token' }
  );
  assert.deepEqual(
    validateLiveWsUpgradeHeaders(
      { ...validHeaders, 'x-walkie-token': 'a'.repeat(51) },
      { requireAuthToken: true, maxHeaderValueLength: 50 }
    ),
    { ok: false, statusCode: 401, reason: 'invalid_auth_token' }
  );
});

test('WebSocketConnectionGuard applies default limits, truncates IP keys, and evicts rate keys', () => {
  assert.deepEqual(
    [
      DEFAULT_WS_MAX_TOTAL_CONNECTIONS,
      DEFAULT_WS_MAX_CONNECTIONS_PER_IP,
      DEFAULT_WS_UPGRADE_RATE_LIMIT_PER_IP,
      DEFAULT_WS_UPGRADE_RATE_LIMIT_TOTAL,
      DEFAULT_WS_UPGRADE_RATE_WINDOW_MS,
    ],
    [100, 8, 180, 1_800, 60_000]
  );
  const defaults = new WebSocketConnectionGuard();
  const defaultAcquires = [];
  for (let i = 0; i < 8; i += 1) {
    const acquired = defaults.acquire('203.0.113.10', 1_000 + i);
    assert.equal(acquired.allowed, true);
    defaultAcquires.push(acquired);
  }
  const ninth = defaults.acquire('203.0.113.10', 1_010);
  assert.equal(ninth.allowed, false);
  if (!ninth.allowed) assert.equal(ninth.reason, 'per_ip_connection_limit');
  for (const acquired of defaultAcquires) {
    if (acquired.allowed) acquired.release();
  }

  for (let i = 0; i < 12; i += 1) {
    for (let j = 0; j < 8; j += 1) {
      const acquired = defaults.acquire(`10.0.${i}.${j + 1}`, 2_000 + i * 10 + j);
      assert.equal(acquired.allowed, true);
      if (acquired.allowed) acquired.release();
    }
  }
  const totalGuard = new WebSocketConnectionGuard({
    maxTotalConnections: 2,
    maxConnectionsPerIp: 2,
    upgradeRateLimitPerIp: 10,
    upgradeRateLimitTotal: 10,
  });
  const firstA = totalGuard.acquire('10.0.0.1', 5_000);
  const firstB = totalGuard.acquire('10.0.0.2', 5_001);
  const globalLimit = totalGuard.acquire('10.0.0.3', 5_002);
  assert.equal(firstA.allowed, true);
  assert.equal(firstB.allowed, true);
  assert.equal(globalLimit.allowed, false);
  if (!globalLimit.allowed) assert.equal(globalLimit.reason, 'global_connection_limit');
  if (firstA.allowed) firstA.release();
  if (firstB.allowed) firstB.release();

  const keyGuard = new WebSocketConnectionGuard({
    maxTotalConnections: 10,
    maxConnectionsPerIp: 1,
    upgradeRateLimitPerIp: 100,
    upgradeRateLimitTotal: 100,
  });
  const longA = `${'a'.repeat(128)}x`;
  const longB = `${'a'.repeat(128)}y`;
  const firstLong = keyGuard.acquire(longA, 6_000);
  assert.equal(firstLong.allowed, true);
  const secondLong = keyGuard.acquire(longB, 6_001);
  assert.equal(secondLong.allowed, false);
  if (!secondLong.allowed) {
    assert.equal(secondLong.reason, 'per_ip_connection_limit');
  }
  assert.deepEqual(keyGuard.getStats(), {
    activeTotalConnections: 1,
    activeConnectionsByIp: { ['a'.repeat(128)]: 1 },
  });
  if (firstLong.allowed) firstLong.release();
  const unknownA = keyGuard.acquire('', 6_002);
  assert.equal(unknownA.allowed, true);
  const unknownB = keyGuard.acquire('   ', 6_003);
  assert.equal(unknownB.allowed, false);
  if (!unknownB.allowed) {
    assert.equal(unknownB.reason, 'per_ip_connection_limit');
  }
  assert.deepEqual(keyGuard.getStats(), {
    activeTotalConnections: 1,
    activeConnectionsByIp: { unknown: 1 },
  });
  if (unknownA.allowed) unknownA.release();

  const rateGuard = new WebSocketConnectionGuard({
    maxTotalConnections: 1_000,
    maxConnectionsPerIp: 10,
    upgradeRateLimitPerIp: 1,
    upgradeRateLimitTotal: 1_000,
    upgradeRateWindowMs: 60_000,
    maxRateKeys: 2,
  });
  const ip0First = rateGuard.acquire('ip0', 10_000);
  assert.equal(ip0First.allowed, true);
  if (ip0First.allowed) ip0First.release();
  const ip0Blocked = rateGuard.acquire('ip0', 10_001);
  assert.equal(ip0Blocked.allowed, false);
  if (!ip0Blocked.allowed) {
    assert.equal(ip0Blocked.reason, 'per_ip_rate_limit');
    assert.equal(ip0Blocked.retryAfterMs, 59_999);
  }
  // SlidingWindowRateLimiter clamps maxKeys to a minimum of 32, so 32 other
  // distinct keys are needed to evict ip0 from the per-IP limiter.
  for (let i = 1; i <= 32; i += 1) {
    const acquired = rateGuard.acquire(`ip${i}`, 10_001);
    assert.equal(acquired.allowed, true);
    if (acquired.allowed) acquired.release();
  }
  const ip0AfterEviction = rateGuard.acquire('ip0', 10_002);
  assert.equal(ip0AfterEviction.allowed, true);
});

test('parseCookieHeader parses robust cookie variants into a plain object', () => {
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(parseCookieHeader(''), {});
  assert.deepEqual(parseCookieHeader('   '), {});
  assert.deepEqual(
    parseCookieHeader(' a=1; b = 2 ; c= x=y ; =skip; noval; k= ; a=3 '),
    { a: '3', b: '2', c: 'x=y', k: '' }
  );
  assert.deepEqual(parseCookieHeader(['a=1', 'b=2; c=3']), {
    a: '1',
    b: '2',
    c: '3',
  });
  assert.deepEqual(parseCookieHeader('=v'), {});
  assert.deepEqual(parseCookieHeader(';;;'), {});
});

test('createResponseAbortController aborts only on close before writableEnded and cleans up listener', () => {
  class FakeResponse extends EventEmitter {
    writableEnded = false;
  }
  const makeController = (writableEnded: boolean) => {
    const res = new FakeResponse();
    res.writableEnded = writableEnded;
    const controller = createResponseAbortController(
      res as unknown as Parameters<typeof createResponseAbortController>[0]
    );
    return { res, controller };
  };

  const open = makeController(false);
  assert.equal(open.controller.signal.aborted, false);
  assert.equal(open.res.listenerCount('close'), 1);
  open.res.emit('close');
  assert.equal(open.controller.signal.aborted, true);
  const reason = open.controller.signal.reason;
  assert.ok(reason instanceof Error);
  assert.equal(reason.message, 'Client disconnected.');
  open.controller.cleanup();
  assert.equal(open.res.listenerCount('close'), 0);

  const ended = makeController(true);
  ended.res.emit('close');
  assert.equal(ended.controller.signal.aborted, false);
  ended.controller.cleanup();
  assert.equal(ended.res.listenerCount('close'), 0);

  const cleanedBeforeClose = makeController(false);
  cleanedBeforeClose.controller.cleanup();
  assert.equal(cleanedBeforeClose.res.listenerCount('close'), 0);
  cleanedBeforeClose.res.emit('close');
  assert.equal(cleanedBeforeClose.controller.signal.aborted, false);
});

test('securityHeadersMiddleware sets baseline headers, conditional HSTS, and calls next', () => {
  const run = (
    req: { secure?: boolean; headers: Record<string, string | string[] | undefined> }
  ): { headers: Record<string, string>; nextCalls: number } => {
    const headers: Record<string, string> = {};
    let nextCalls = 0;
    const res = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };
    const request = {
      secure: req.secure ?? false,
      headers: req.headers,
    };
    securityHeadersMiddleware(
      request as unknown as Parameters<typeof securityHeadersMiddleware>[0],
      res as unknown as Parameters<typeof securityHeadersMiddleware>[1],
      () => {
        nextCalls += 1;
      }
    );
    return { headers, nextCalls };
  };

  const baseline = run({ headers: {} });
  assert.equal(baseline.nextCalls, 1);
  assert.deepEqual(baseline.headers, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'geolocation=(), payment=()',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self' ws: wss: https:; frame-ancestors 'self'",
  });

  const secure = run({ secure: true, headers: {} });
  assert.equal(
    secure.headers['Strict-Transport-Security'],
    'max-age=31536000; includeSubDomains'
  );
  const forwardedHttps = run({
    headers: { 'x-forwarded-proto': 'https, http' },
  });
  assert.equal(
    forwardedHttps.headers['Strict-Transport-Security'],
    'max-age=31536000; includeSubDomains'
  );
  const forwardedArrayHttps = run({
    headers: { 'x-forwarded-proto': ['https', 'http'] },
  });
  assert.equal(
    forwardedArrayHttps.headers['Strict-Transport-Security'],
    'max-age=31536000; includeSubDomains'
  );
  const forwardedArrayHttpFirst = run({
    headers: { 'x-forwarded-proto': ['http', 'https'] },
  });
  assert.equal('Strict-Transport-Security' in forwardedArrayHttpFirst.headers, false);
  const forwardedHttp = run({ headers: { 'x-forwarded-proto': 'http' } });
  assert.equal('Strict-Transport-Security' in forwardedHttp.headers, false);
  const forwardedUppercase = run({
    headers: { 'x-forwarded-proto': 'HTTPS' },
  });
  assert.equal('Strict-Transport-Security' in forwardedUppercase.headers, false);
  const forwardedPadded = run({
    headers: { 'x-forwarded-proto': ' https ' },
  });
  assert.equal(
    forwardedPadded.headers['Strict-Transport-Security'],
    'max-age=31536000; includeSubDomains'
  );
});

test('asyncRoute forwards promise rejections to next and propagates synchronous throws', async () => {
  const req = {} as Parameters<ReturnType<typeof asyncRoute>>[0];
  const res = {} as Parameters<ReturnType<typeof asyncRoute>>[1];
  const nextCalls: unknown[][] = [];
  const next = ((...args: unknown[]) => {
    nextCalls.push(args);
  }) as Parameters<ReturnType<typeof asyncRoute>>[2];

  const okRoute = asyncRoute(async () => 'ok');
  assert.equal(okRoute(req, res, next), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(nextCalls, []);

  const failed = new Error('async failure');
  const failRoute = asyncRoute(async () => {
    throw failed;
  });
  failRoute(req, res, next);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(nextCalls, [[failed]]);

  const syncError = new Error('sync boom');
  const syncRoute = asyncRoute(() => {
    throw syncError;
  });
  assert.throws(() => syncRoute(req, res, next), /sync boom/);
  assert.deepEqual(nextCalls, [[failed]]);
});

test('wsRawDataToUtf8 decodes buffers, chunk arrays, and ArrayBuffers including split UTF-8', () => {
  const thai = Buffer.from('สวัสดี', 'utf8');
  assert.equal(wsRawDataToUtf8(thai), 'สวัสดี');
  assert.equal(wsRawDataToUtf8(Buffer.alloc(0)), '');

  const splitChunks = [
    thai.subarray(0, 2),
    thai.subarray(2, 5),
    thai.subarray(5),
  ];
  assert.equal(wsRawDataToUtf8(splitChunks), 'สวัสดี');

  const arrayBuffer = thai.buffer.slice(
    thai.byteOffset,
    thai.byteOffset + thai.byteLength
  );
  assert.equal(wsRawDataToUtf8(arrayBuffer), 'สวัสดี');

  const view = new Uint8Array(thai);
  assert.equal(
    wsRawDataToUtf8(view as unknown as Buffer),
    'สวัสดี'
  );
});

test('getTrustedClientIpFromRequest resolves proxy/Cloudflare headers and req.ip fallback', async () => {
  const keys = [
    'TRUST_CLOUDFLARE',
    'TRUST_PROXY',
    'K_SERVICE',
  ];
  const previous = new Map<string, string | undefined>();
  for (const key of keys) previous.set(key, process.env[key]);
  const runWithEnv = <T>(
    env: Record<string, string | undefined>,
    run: () => T
  ): T => {
    for (const key of keys) delete process.env[key];
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) process.env[key] = value;
    }
    return run();
  };
  const makeReq = (
    headers: Record<string, string | string[] | undefined>,
    options: { remoteAddress?: string; ip?: string } = {}
  ): Parameters<typeof getTrustedClientIpFromRequest>[0] =>
    ({
      headers,
      socket:
        options.remoteAddress !== undefined
          ? { remoteAddress: options.remoteAddress }
          : undefined,
      ...(options.ip !== undefined ? { ip: options.ip } : {}),
    }) as unknown as Parameters<typeof getTrustedClientIpFromRequest>[0];

  try {
    assert.equal(
      runWithEnv({}, () =>
        getTrustedClientIpFromRequest(
          makeReq({}, { remoteAddress: ' 203.0.113.5 ' })
        )
      ),
      '203.0.113.5'
    );
    assert.equal(
      runWithEnv({}, () =>
        getTrustedClientIpFromRequest(
          makeReq({ 'x-forwarded-for': '203.0.113.9' }, { remoteAddress: '127.0.0.1' }
          )
        )
      ),
      '203.0.113.9'
    );
    assert.equal(
      runWithEnv({}, () =>
        getTrustedClientIpFromRequest(
          makeReq(
            { 'x-forwarded-for': '203.0.113.9' },
            { remoteAddress: '203.0.113.5' }
          )
        )
      ),
      '203.0.113.5'
    );
    assert.equal(
      runWithEnv({ TRUST_PROXY: '1' }, () =>
        getTrustedClientIpFromRequest(
          makeReq(
            {
              'x-forwarded-for': [
                '198.51.100.1',
                ' 203.0.113.9 ',
              ],
            },
            { remoteAddress: '203.0.113.5' }
          )
        )
      ),
      '203.0.113.9'
    );
    assert.equal(
      runWithEnv({ TRUST_PROXY: '0' }, () =>
        getTrustedClientIpFromRequest(
          makeReq(
            { 'x-forwarded-for': '203.0.113.9' },
            { remoteAddress: '127.0.0.1' }
          )
        )
      ),
      '127.0.0.1'
    );
    assert.equal(
      runWithEnv({ K_SERVICE: 'khuu-web' }, () =>
        getTrustedClientIpFromRequest(
          makeReq(
            { 'x-forwarded-for': '203.0.113.9' },
            { remoteAddress: '203.0.113.5' }
          )
        )
      ),
      '203.0.113.9'
    );
    assert.equal(
      runWithEnv({ TRUST_CLOUDFLARE: '1' }, () =>
        getTrustedClientIpFromRequest(
          makeReq(
            {
              'cf-connecting-ip': ' 198.51.100.7 ',
              'x-forwarded-for': '203.0.113.9',
            },
            { remoteAddress: '127.0.0.1' }
          )
        )
      ),
      '198.51.100.7'
    );
    assert.equal(
      runWithEnv({ TRUST_CLOUDFLARE: '1' }, () =>
        getTrustedClientIpFromRequest(
          makeReq(
            {
              'cf-connecting-ip': '   ',
              'x-forwarded-for': '203.0.113.9',
            },
            { remoteAddress: '127.0.0.1' }
          )
        )
      ),
      '203.0.113.9'
    );
    assert.equal(
      runWithEnv({}, () =>
        getTrustedClientIpFromRequest(makeReq({}, { ip: '10.0.0.7' }))
      ),
      '10.0.0.7'
    );
    assert.equal(
      runWithEnv({}, () =>
        getTrustedClientIpFromRequest(
          makeReq({ 'x-forwarded-for': ' , ' }, { remoteAddress: '127.0.0.1' })
        )
      ),
      '127.0.0.1'
    );
    assert.equal(
      runWithEnv({}, () => getTrustedClientIpFromRequest(makeReq({}))),
      'unknown'
    );
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
