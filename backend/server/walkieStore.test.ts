import assert from 'node:assert/strict';
import test from 'node:test';
import { WalkieStore, WalkieStoreError } from './walkieStore.ts';

test('WalkieStore creates room, pairs partner, blocks 3rd device, and manages messages', () => {
  const store = new WalkieStore(':memory:');
  try {
    assert.equal(store.ping(), true);

    const created = store.createRoom({
      deviceId: 'dev_creator001',
      displayName: 'Alex',
      roomName: 'Our Room',
      lang: 'en',
      uiLocale: 'en',
      gender: 'male',
      tone: 'couple',
      partnerLanguage: 'en',
    });

    assert.equal(created.slot, 'creator');
    assert.equal(created.room.memberCount, 1);
    assert.equal(created.room.name, 'Our Room');
    assert.ok(created.memberToken.length >= 32);

    const verifiedCreator = store.verifyMemberToken(created.memberToken);
    assert.deepEqual(verifiedCreator, {
      roomCode: created.room.roomCode,
      slot: 'creator',
      deviceId: 'dev_creator001',
    });

    const joined = store.joinRoom({
      roomCode: created.room.roomCode,
      deviceId: 'dev_partner001',
      displayName: 'May',
      lang: 'th',
      uiLocale: 'th',
      gender: 'female',
    });
    assert.equal(joined.slot, 'partner');
    assert.equal(joined.room.memberCount, 2);

    // 3rd device cannot hijack an already paired room
    assert.throws(
      () =>
        store.joinRoom({
          roomCode: created.room.roomCode,
          deviceId: 'dev_intruder99',
          displayName: 'Intruder',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    // Resuming with valid creator token preserves slot
    const resumed = store.joinRoom({
      roomCode: created.room.roomCode,
      memberToken: created.memberToken,
    });
    assert.equal(resumed.slot, 'creator');

    // Create message and verify author-only correction
    const { message, room } = store.createMessage({
      roomCode: created.room.roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_creator001',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'I miss you',
      translatedText: 'คิดถึงนะ',
      phonetic: 'khit thueng na',
      inputMode: 'voice',
    });
    assert.equal(room.lastMessagePreview, 'คิดถึงนะ');
    assert.equal(message.senderSlot, 'creator');

    assert.throws(
      () =>
        store.correctMessage({
          roomCode: created.room.roomCode,
          messageId: message.id,
          senderSlot: 'partner',
          originalText: 'spoof',
          translatedText: 'spoof',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 403
    );

    const corrected = store.correctMessage({
      roomCode: created.room.roomCode,
      messageId: message.id,
      senderSlot: 'creator',
      originalText: 'I really miss you',
      translatedText: 'คิดถึงมากนะ',
      phonetic: 'khit thueng mak na',
    });
    assert.equal(corrected.translatedText, 'คิดถึงมากนะ');

    store.clearMessages(created.room.roomCode);
    const afterClear = store.getRoomSnapshot(created.room.roomCode);
    assert.equal(afterClear?.messages.length, 0);
  } finally {
    store.close();
  }
});
