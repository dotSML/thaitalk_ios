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


