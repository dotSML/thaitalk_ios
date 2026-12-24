import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRoomAllowedUids,
  buildWalkieInviteUrl,
  clampString,
  createReverseChronoMessageId,
  formatWalkieActionError,
  generateDeviceId,
  generateRoomCode,
  isPartnerOnlineRecently,
  isValidDeviceId,
  isValidRoomCode,
  mergeWalkieMessages,
  normalizeRoomCode,
  parseWalkieDeepLink,
  resolveMyWalkieSlot,
  resolveWalkieLanguages,
  resolveWalkieTextDirection,
  shouldSendWalkieOnRelease,
  shouldUseAutoLiveDirectionForWalkie,
} from './walkieLogic.ts';

test('generateRoomCode and normalizeRoomCode produce valid 6-character permanent codes', () => {
  const code = generateRoomCode();
  assert.equal(code.length, 6);
  assert.equal(isValidRoomCode(code), true);
  assert.equal(/[01OIL]/.test(code), false);

  assert.equal(normalizeRoomCode(' kh-7m4p! '), 'KH7M4P');
  assert.equal(isValidRoomCode('KH7M4P'), true);
  assert.equal(isValidRoomCode('KH7M4'), false);
  assert.equal(isValidRoomCode('KH7M4$'), false);
});

test('createReverseChronoMessageId sorts newest messages first lexicographically', () => {
  const older = createReverseChronoMessageId(1_700_000_000_000);
  const newer = createReverseChronoMessageId(1_700_000_005_000);
  assert.match(older, /^[a-zA-Z0-9_-]+$/);
  assert.match(newer, /^[a-zA-Z0-9_-]+$/);
  assert.ok(newer < older, 'Newer message ID should sort before older message ID');
});

test('parseWalkieDeepLink and buildWalkieInviteUrl handle QR and notification tap links', () => {
  const url = buildWalkieInviteUrl('https://khuu.example.com/', 'ab9k2m');
  assert.equal(url, 'https://khuu.example.com/?mode=walkie&room=AB9K2M');

  const parsed = parseWalkieDeepLink('?mode=walkie&room=ab9k2m');
  assert.deepEqual(parsed, { openWalkie: true, roomCode: 'AB9K2M' });

  const roomOnly = parseWalkieDeepLink('?room=KH7M4P');
  assert.deepEqual(roomOnly, { openWalkie: true, roomCode: 'KH7M4P' });

  const invalid = parseWalkieDeepLink('?room=bad');
  assert.deepEqual(invalid, { openWalkie: false, roomCode: null });
});

test('resolveWalkieLanguages, hold-to-talk, presence, and clampString behave accurately', () => {
  assert.deepEqual(resolveWalkieLanguages('th', 'en'), { sourceLang: 'th', targetLang: 'en' });
  assert.deepEqual(resolveWalkieLanguages('th', 'et'), { sourceLang: 'th', targetLang: 'et' });
  assert.deepEqual(resolveWalkieLanguages('en', 'en'), { sourceLang: 'en', targetLang: 'th' });
  assert.deepEqual(resolveWalkieLanguages('et', 'et'), { sourceLang: 'et', targetLang: 'th' });

  assert.equal(shouldSendWalkieOnRelease(750, false), true);
  assert.equal(shouldSendWalkieOnRelease(250, false), false);
  assert.equal(shouldSendWalkieOnRelease(900, true), false);

  assert.equal(isPartnerOnlineRecently(100_000, 150_000), true);
  assert.equal(isPartnerOnlineRecently(100_000, 400_000), false);
  assert.equal(clampString('  hello world  ', 5), 'hello');
});

test('device IDs, allowedUids, and creator/partner slots work for separate and identical Google accounts', () => {
  const devA = generateDeviceId();
  const devB = generateDeviceId();
  assert.equal(isValidDeviceId(devA), true);
  assert.equal(isValidDeviceId(devB), true);
  assert.equal(isValidDeviceId('bad-id'), false);

  assert.deepEqual(buildRoomAllowedUids('uid_1', ''), ['uid_1']);
  assert.deepEqual(buildRoomAllowedUids('uid_1', 'uid_1'), ['uid_1']);
  assert.deepEqual(buildRoomAllowedUids('uid_1', 'uid_2'), ['uid_1', 'uid_2']);

  // Separate Google accounts
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_1',
      myDeviceId: devA,
      creatorUid: 'uid_1',
      partnerUid: 'uid_2',
      creatorDeviceId: devA,
      partnerDeviceId: devB,
    }),
    'creator'
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_2',
      myDeviceId: devB,
      creatorUid: 'uid_1',
      partnerUid: 'uid_2',
      creatorDeviceId: devA,
      partnerDeviceId: devB,
    }),
    'partner'
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_intruder',
      myDeviceId: devB,
      creatorUid: 'uid_1',
      partnerUid: 'uid_2',
    }),
    null
  );

  // Two phones signed into the SAME Google account
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_same',
      myDeviceId: devA,
      creatorUid: 'uid_same',
      partnerUid: 'uid_same',
      creatorDeviceId: devA,
      partnerDeviceId: devB,
    }),
    'creator'
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_same',
      myDeviceId: devB,
      creatorUid: 'uid_same',
      partnerUid: 'uid_same',
      creatorDeviceId: devA,
      partnerDeviceId: devB,
    }),
    'partner'
  );
});

test('mergeWalkieMessages deduplicates optimistic and remote snapshots in chronological order', () => {
  const remote = [
    { id: 'msg_2', clientCreatedAtMs: 2000, text: 'remote-confirmed' },
    { id: 'msg_1', clientCreatedAtMs: 1000, text: 'first' },
  ];
  const optimistic = [
    { id: 'msg_2', clientCreatedAtMs: 2000, text: 'optimistic-stale' },
    { id: 'msg_3', clientCreatedAtMs: 3000, text: 'optimistic-new' },
  ];
  const merged = mergeWalkieMessages(remote, optimistic);
  assert.deepEqual(
    merged.map((m) => ({ id: m.id, text: m.text })),
    [
      { id: 'msg_1', text: 'first' },
      { id: 'msg_2', text: 'remote-confirmed' },
      { id: 'msg_3', text: 'optimistic-new' },
    ]
  );

  assert.equal(
    formatWalkieActionError(
      new Error('{"error":"Missing or insufficient permissions."}'),
      'Friendly fallback'
    ),
    'Friendly fallback'
  );
});

test('resolveWalkieTextDirection detects Thai or Latin script even when phone toggle is mismatched', () => {
  // Girlfriend on an English-OS iPhone (myLang === 'en') types Thai -> must translate TH -> EN/ET, never EN -> TH!
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'กินข้าวหรือยัง คิดถึงนะ',
      myLang: 'en',
      partnerNonThaiLang: 'en',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'ถึงบ้านแล้วนะ',
      myLang: 'et',
      partnerNonThaiLang: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );

  // Thai toggle user types English -> translates EN -> TH
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'See you at 7pm!',
      myLang: 'th',
      partnerNonThaiLang: 'en',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );

  // Digits/emojis only -> fall back to myLang toggle
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: '555 ❤️',
      myLang: 'th',
      partnerNonThaiLang: 'en',
    }),
    { sourceLang: 'th', targetLang: 'en' }
  );

  assert.equal(shouldUseAutoLiveDirectionForWalkie('en', 'en'), true);
  assert.equal(shouldUseAutoLiveDirectionForWalkie('th', 'en'), false);
});

test('parseWalkieDeepLink rejects over-long codes, resolveMyWalkieSlot blocks 3rd-device hijack, and formatWalkieActionError masks permission strings', () => {
  // Over-long invalid room param must NOT silently truncate to a 6-char room code
  assert.deepEqual(parseWalkieDeepLink('?room=KH7M4PEXTRA'), {
    openWalkie: false,
    roomCode: null,
  });

  // Same-account 3rd device (neither creatorDeviceId nor partnerDeviceId) returns null instead of hijacking creator
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_same',
      myDeviceId: 'dev_3rd_device_xyz',
      creatorUid: 'uid_same',
      partnerUid: 'uid_same',
      creatorDeviceId: 'dev_phone_a_1234',
      partnerDeviceId: 'dev_phone_b_5678',
    }),
    null
  );

  // Plain-text Firestore permission errors and JSON without .error fall back safely
  assert.equal(
    formatWalkieActionError(new Error('Missing or insufficient permissions.'), 'Safe fallback'),
    'Safe fallback'
  );
  assert.equal(
    formatWalkieActionError(new Error('{"status":500}'), 'Safe fallback'),
    'Safe fallback'
  );
});

test('walkie RNG helpers honor custom bytes, rejection paths, and timestamp clamping', () => {
  assert.equal(
    generateRoomCode((length) => {
      const bytes = new Uint8Array(length);
      const pattern = [0, 30, 0, 30, 0, 30];
      for (let i = 0; i < length; i++) bytes[i] = pattern[i] ?? 0;
      return bytes;
    }),
    'A9A9A9'
  );
  assert.equal(generateRoomCode(() => new Uint8Array(2)), 'AAAAAA');
  assert.equal(
    generateDeviceId((length) => new Uint8Array(length)),
    'dev_aaaaaaaaaa'
  );
  assert.equal(isValidDeviceId('dev_abcdefghij'), true);
  assert.equal(isValidDeviceId('dev_ABCDEFGHIJ'), false);
  assert.equal(isValidDeviceId('dev_abcdefghi'), false);
  assert.equal(isValidDeviceId('dev_abcdefghijk'), false);
  assert.equal(isValidDeviceId(''), false);

  const cryptoObj = globalThis.crypto as unknown as {
    getRandomValues: typeof globalThis.crypto.getRandomValues;
  };
  const original = cryptoObj.getRandomValues;
  let calls = 0;
  try {
    cryptoObj.getRandomValues = ((buf: Uint8Array) => {
      buf.fill(calls === 0 ? 255 : 0);
      calls += 1;
      return buf;
    }) as typeof globalThis.crypto.getRandomValues;
    assert.equal(generateRoomCode(), 'AAAAAA');
    assert.equal(calls, 2);
  } finally {
    cryptoObj.getRandomValues = original;
  }

  const invOf = (nowMs: number) =>
    createReverseChronoMessageId(nowMs).split('_')[1];
  assert.equal(invOf(-50), '9999999999999');
  assert.equal(invOf(0), '9999999999999');
  assert.equal(invOf(1_000.9), '9999999998999');
  assert.equal(invOf(9_999_999_999_999), '0000000000000');
  assert.equal(invOf(10_000_000_000_000), '0000000000000');
  assert.equal(invOf(Number.POSITIVE_INFINITY), '0000000000000');
  assert.equal(invOf(Number.NEGATIVE_INFINITY), '9999999999999');
  assert.equal(invOf(Number.NaN), '0000000000NaN');
  assert.match(createReverseChronoMessageId(Number.NaN), /^msg_0000000000NaN_[a-z0-9]{6}$/);
});

test('walkie deep links, language resolution, release timing, presence, and string clamp boundaries', () => {
  assert.deepEqual(parseWalkieDeepLink('?mode=walkie'), {
    openWalkie: true,
    roomCode: null,
  });
  assert.deepEqual(parseWalkieDeepLink('?mode= WALKIE &room='), {
    openWalkie: true,
    roomCode: null,
  });
  assert.deepEqual(parseWalkieDeepLink('?mode=other'), {
    openWalkie: false,
    roomCode: null,
  });
  assert.deepEqual(parseWalkieDeepLink('?room=kh-7m4p!'), {
    openWalkie: true,
    roomCode: 'KH7M4P',
  });
  assert.deepEqual(parseWalkieDeepLink('?room=ab9k2'), {
    openWalkie: false,
    roomCode: null,
  });
  assert.deepEqual(parseWalkieDeepLink(''), {
    openWalkie: false,
    roomCode: null,
  });
  assert.deepEqual(parseWalkieDeepLink('?room=%20%20'), {
    openWalkie: false,
    roomCode: null,
  });

  assert.deepEqual(resolveWalkieLanguages('en', 'et'), {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(resolveWalkieLanguages('et', 'en'), {
    sourceLang: 'et',
    targetLang: 'th',
  });
  assert.deepEqual(resolveWalkieLanguages('th' as const, 'et'), {
    sourceLang: 'th',
    targetLang: 'et',
  });
  assert.deepEqual(resolveWalkieLanguages('fr' as unknown as 'en', 'et'), {
    sourceLang: 'en',
    targetLang: 'th',
  });
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'Hello there',
      myLang: 'et',
      partnerNonThaiLang: 'en',
    }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'Hello there',
      myLang: 'th',
      partnerNonThaiLang: 'et',
    }),
    { sourceLang: 'et', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'Hello there',
      myLang: 'th',
      partnerNonThaiLang: 'en',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: '   ',
      myLang: 'en',
      partnerNonThaiLang: 'et',
    }),
    { sourceLang: 'en', targetLang: 'th' }
  );
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: '',
      myLang: 'th',
      partnerNonThaiLang: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );
  assert.deepEqual(
    resolveWalkieTextDirection({
      text: 'ไปไหน',
      myLang: 'en',
      partnerNonThaiLang: 'et',
    }),
    { sourceLang: 'th', targetLang: 'et' }
  );

  assert.equal(shouldSendWalkieOnRelease(500, false), true);
  assert.equal(shouldSendWalkieOnRelease(499.9, false), false);
  assert.equal(shouldSendWalkieOnRelease(Number.NaN, false), false);
  assert.equal(shouldSendWalkieOnRelease(Number.POSITIVE_INFINITY, false), false);
  assert.equal(shouldSendWalkieOnRelease(1000, true), false);

  assert.equal(isPartnerOnlineRecently(0, 150_000), false);
  assert.equal(isPartnerOnlineRecently(Number.NaN, 150_000), false);
  assert.equal(isPartnerOnlineRecently(100_000, 250_000, 150_000), true);
  assert.equal(isPartnerOnlineRecently(100_000, 250_001, 150_000), false);
  assert.equal(isPartnerOnlineRecently(101_000, 100_000, 150_000), true);

  assert.equal(clampString('', 5), '');
  assert.equal(clampString('   ', 5), '');
  assert.equal(clampString(' a  b ', 10), 'a  b');
  assert.equal(clampString('abcd ef', 5), 'abcd');
  assert.equal(clampString('abcde   f', 5), 'abcde');
  assert.equal(clampString('abc', 0), '');
});

test('shouldUseAutoLiveDirectionForWalkie locks equality-only behavior including th/th', () => {
  assert.equal(shouldUseAutoLiveDirectionForWalkie('th', 'th'), true);
  assert.equal(shouldUseAutoLiveDirectionForWalkie('et', 'et'), true);
  assert.equal(shouldUseAutoLiveDirectionForWalkie('en', 'et'), false);
  assert.equal(shouldUseAutoLiveDirectionForWalkie('th', 'en'), false);
  assert.equal(shouldUseAutoLiveDirectionForWalkie('en', undefined), false);
  assert.equal(shouldUseAutoLiveDirectionForWalkie('en', null), false);
});

test('resolveMyWalkieSlot resolves saved-slot hints, device combinations, and account branches', () => {
  assert.equal(
    resolveMyWalkieSlot({
      myUid: '',
      myDeviceId: 'dev_a',
      creatorUid: 'uid_1',
      partnerUid: 'uid_2',
    }),
    null
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_other',
      myDeviceId: 'dev_a',
      creatorUid: 'uid_1',
      partnerUid: 'uid_2',
      savedSlotHint: 'creator',
    }),
    null
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_2',
      myDeviceId: 'dev_other',
      creatorUid: 'uid_1',
      partnerUid: 'uid_2',
      savedSlotHint: 'creator',
    }),
    'partner'
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_other',
      myDeviceId: 'dev_a',
      creatorUid: 'uid_1',
      partnerUid: '',
    }),
    null
  );

  const sameAccountBase = {
    myUid: 'uid_same',
    creatorUid: 'uid_same',
    partnerUid: 'uid_same',
  };
  assert.equal(
    resolveMyWalkieSlot({
      ...sameAccountBase,
      myDeviceId: 'dev_b',
      creatorDeviceId: 'dev_a',
      partnerDeviceId: 'dev_b',
      savedSlotHint: 'creator',
    }),
    'partner'
  );
  assert.equal(
    resolveMyWalkieSlot({
      ...sameAccountBase,
      myDeviceId: 'dev_a',
      creatorDeviceId: 'dev_a',
      partnerDeviceId: 'dev_b',
      savedSlotHint: 'partner',
    }),
    'creator'
  );
  assert.equal(
    resolveMyWalkieSlot({
      ...sameAccountBase,
      myDeviceId: 'dev_x',
      creatorDeviceId: 'dev_a',
      partnerDeviceId: 'dev_b',
      savedSlotHint: 'partner',
    }),
    'partner'
  );
  assert.equal(
    resolveMyWalkieSlot({
      ...sameAccountBase,
      myDeviceId: 'dev_x',
      creatorDeviceId: 'dev_a',
      partnerDeviceId: 'dev_b',
      savedSlotHint: 'creator',
    }),
    null
  );
  assert.equal(
    resolveMyWalkieSlot({
      ...sameAccountBase,
      myDeviceId: 'dev_x',
      creatorDeviceId: '',
      partnerDeviceId: 'dev_b',
      savedSlotHint: 'creator',
    }),
    'creator'
  );
  assert.equal(
    resolveMyWalkieSlot({
      ...sameAccountBase,
      myDeviceId: 'dev_x',
    }),
    'creator'
  );
  assert.equal(
    resolveMyWalkieSlot({
      myUid: 'uid_same',
      creatorUid: 'uid_same',
      partnerUid: '',
      myDeviceId: 'dev_x',
      savedSlotHint: 'partner',
    }),
    'creator'
  );
});

test('mergeWalkieMessages clamps invalid timestamps, sorts ties by id, and formats action errors', () => {
  const merged = mergeWalkieMessages(
    [
      { id: 'b', clientCreatedAtMs: 100 },
      { id: 'a', clientCreatedAtMs: 100 },
      { id: 'neg', clientCreatedAtMs: -5 },
      { id: 'nan', clientCreatedAtMs: Number.NaN },
      { id: 'inf', clientCreatedAtMs: Number.POSITIVE_INFINITY },
    ],
    [
      { id: 'a', clientCreatedAtMs: 50, text: 'optimistic' },
      { id: 'zero', clientCreatedAtMs: 0 },
    ]
  );
  assert.deepEqual(
    merged.map((item) => item.id),
    ['neg', 'inf', 'nan', 'zero', 'a', 'b']
  );
  assert.equal('text' in (merged.find((m) => m.id === 'a') ?? {}), false);

  assert.equal(
    formatWalkieActionError(
      new Error('{"error":"  quota exceeded  "}'),
      'fallback'
    ),
    'quota exceeded'
  );
  for (const err of [
    new Error('{"error":""}'),
    new Error('{"error":5}'),
    new Error('{"error":"permission denied"}'),
    new Error('{broken'),
    new Error(''),
    new Error('Missing or insufficient permissions.'),
    new Error('permission denied'),
    'boom',
    null,
  ]) {
    assert.equal(formatWalkieActionError(err, 'fallback'), 'fallback', String(err));
  }
  assert.equal(formatWalkieActionError(new Error('  plain error  '), 'fallback'), 'plain error');
  assert.equal(formatWalkieActionError(new Error('   '), 'fallback'), '');
});


