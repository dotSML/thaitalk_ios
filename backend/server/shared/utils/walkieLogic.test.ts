import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLocalizedPushNotification,
  buildRoomAllowedUids,
  buildWalkieInviteUrl,
  clampString,
  createReverseChronoMessageId,
  formatWalkieActionError,
  generateDeviceId,
  generateRoomCode,
  isAllowedPushEndpoint,
  isPartnerOnlineRecently,
  isValidDeviceId,
  isValidRoomCode,
  mergeWalkieMessages,
  normalizeRoomCode,
  parseWalkieDeepLink,
  resolveMyWalkieSlot,
  resolveWalkieLanguages,
  resolveWalkieRecipientLang,
  resolveWalkieTextDirection,
  sanitizeVapidKey,
  sanitizeVapidSubject,
  selectWalkieNotificationText,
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

test('buildLocalizedPushNotification localizes titles and bodies for Thai, English, and Estonian recipients', () => {
  const thPush = buildLocalizedPushNotification({
    recipientLocale: 'th',
    senderName: 'Laur',
    translatedText: 'กินข้าวหรือยังครับ',
    roomCode: 'KH7M4P',
    messageId: 'msg_123',
  });
  assert.equal(thPush.title, 'Laur ส่งข้อความ · Khuu');
  assert.equal(thPush.body, 'กินข้าวหรือยังครับ');
  assert.equal(thPush.lang, 'th');
  assert.equal(thPush.roomCode, 'KH7M4P');

  const enPush = buildLocalizedPushNotification({
    recipientLocale: 'en',
    senderName: 'Ploy',
    translatedText: 'I miss you so much!',
    roomCode: 'KH7M4P',
    messageId: 'msg_124',
  });
  assert.equal(enPush.title, 'Ploy · Khuu');
  assert.equal(enPush.body, 'I miss you so much!');
  assert.equal(enPush.lang, 'en');

  const etPush = buildLocalizedPushNotification({
    recipientLocale: 'et',
    senderName: 'Ploy',
    translatedText: 'Igatsen sind väga!',
    roomCode: 'KH7M4P',
    messageId: 'msg_125',
  });
  assert.equal(etPush.title, 'Ploy saatis sõnumi · Khuu');
  assert.equal(etPush.lang, 'et');
});

test('isAllowedPushEndpoint accepts official browser push services and blocks SSRF targets', () => {
  assert.equal(
    isAllowedPushEndpoint('https://web.push.apple.com/QABCD1234567890'),
    true
  );
  assert.equal(
    isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/e1234567890'),
    true
  );
  assert.equal(
    isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc123'),
    true
  );
  assert.equal(
    isAllowedPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=abc'),
    true
  );

  assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc'), false);
  assert.equal(isAllowedPushEndpoint('https://127.0.0.1/push'), false);
  assert.equal(isAllowedPushEndpoint('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedPushEndpoint('https://localhost:3000/api/health'), false);
  assert.equal(isAllowedPushEndpoint('https://evil.example.com/push.apple.com'), false);
  assert.equal(isAllowedPushEndpoint('javascript:alert(1)'), false);
  // Parser-differential SSRF guards: embedded tabs/newlines, empty DNS labels, non-prod hosts
  assert.equal(
    isAllowedPushEndpoint('https://fcm.google\tapis.com/fcm/send/1234567890'),
    false
  );
  assert.equal(
    isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/1234\n5678'),
    false
  );
  assert.equal(
    isAllowedPushEndpoint('https://a..push.apple.com/QABCD1234567890'),
    false
  );
  assert.equal(
    isAllowedPushEndpoint('https://updates-autopush.dev.mozaws.net/wpush/v2/abc'),
    false
  );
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

test('sanitizeVapidSubject and sanitizeVapidKey handle markdown links, quotes, and fallback cleanly', () => {
  assert.equal(
    sanitizeVapidSubject('[https://thaitalk.ai.studio](https://thaitalk.ai.studio)'),
    'https://thaitalk.ai.studio'
  );
  assert.equal(
    sanitizeVapidSubject('  "mailto:hello@khuu.app"  '),
    'mailto:hello@khuu.app'
  );
  assert.equal(
    sanitizeVapidSubject('not-a-valid-subject'),
    'mailto:notifications@khuu.app'
  );
  assert.equal(
    sanitizeVapidSubject('http://insecure.example.com'),
    'mailto:notifications@khuu.app'
  );

  assert.equal(
    sanitizeVapidKey('"BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U="'),
    'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U'
  );
  assert.equal(sanitizeVapidKey('short'), '');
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

test('resolveWalkieRecipientLang and selectWalkieNotificationText ensure notifications arrive in recipient language', () => {
  // Normal GF (TH) -> BF (EN)
  const recipientEn = resolveWalkieRecipientLang({
    partnerLang: 'en',
    partnerUiLocale: 'en',
    messageSourceLang: 'th',
    originalText: 'คิดถึงนะ',
    roomPartnerLanguage: 'en',
  });
  assert.equal(recipientEn, 'en');

  const normalSelection = selectWalkieNotificationText({
    originalText: 'คิดถึงนะ',
    translatedText: 'I miss you!',
    sourceLang: 'th',
    targetLang: 'en',
    recipientLang: recipientEn,
    partnerNonThaiLang: 'en',
  });
  assert.equal(normalSelection.text, 'I miss you!');
  assert.equal(normalSelection.needsTranslation, false);

  // Edge case 1: translatedText accidentally ended up as raw Thai while recipient wants English
  const thaiInTranslated = selectWalkieNotificationText({
    originalText: 'คิดถึงนะ',
    translatedText: 'คิดถึงนะ',
    sourceLang: 'th',
    targetLang: 'en',
    recipientLang: 'en',
    partnerNonThaiLang: 'en',
  });
  assert.equal(thaiInTranslated.needsTranslation, true);
  assert.equal(thaiInTranslated.sourceLangForTranslation, 'th');
  assert.equal(thaiInTranslated.targetLangForTranslation, 'en');

  // Edge case 2: GF's phone had myLang='en' when sending Thai, so sourceLang was wrongly saved as 'en'
  const mislabeledRecipient = resolveWalkieRecipientLang({
    partnerLang: 'en',
    partnerUiLocale: 'en',
    messageSourceLang: 'en',
    originalText: 'หิวข้าวแล้วอ่ะ',
    roomPartnerLanguage: 'en',
  });
  assert.equal(mislabeledRecipient, 'en');

  const mislabeledSelection = selectWalkieNotificationText({
    originalText: 'หิวข้าวแล้วอ่ะ',
    translatedText: 'หิวข้าวแล้วอ่ะ',
    sourceLang: 'en',
    targetLang: 'th',
    recipientLang: mislabeledRecipient,
    partnerNonThaiLang: 'en',
  });
  assert.equal(mislabeledSelection.needsTranslation, true);
  assert.equal(mislabeledSelection.sourceLangForTranslation, 'th');
  assert.equal(mislabeledSelection.targetLangForTranslation, 'en');

  // Edge case 3: Swapped original/translated fields (translatedText is Thai, originalText is already English)
  const swappedSelection = selectWalkieNotificationText({
    originalText: 'Dinner is ready!',
    translatedText: 'กับข้าวเสร็จแล้วนะ',
    sourceLang: 'en',
    targetLang: 'th',
    recipientLang: 'en',
    partnerNonThaiLang: 'en',
  });
  assert.equal(swappedSelection.text, 'Dinner is ready!');
  assert.equal(swappedSelection.needsTranslation, false);

  // Edge case 4 (AUD-064d): Estonian recipient must NOT get English translatedText when sourceLang === 'th'
  const etFromEnTranslated = selectWalkieNotificationText({
    originalText: 'คิดถึงนะ',
    translatedText: 'I miss you!',
    sourceLang: 'th',
    targetLang: 'en',
    recipientLang: 'et',
    partnerNonThaiLang: 'et',
  });
  assert.equal(etFromEnTranslated.needsTranslation, true);
  assert.equal(etFromEnTranslated.sourceLangForTranslation, 'th');
  assert.equal(etFromEnTranslated.targetLangForTranslation, 'et');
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


