import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('joinRoom only rotates an existing partner token when the current token is presented', () => {
  const store = new WalkieStore(':memory:');
  try {
    const created = store.createRoom({
      deviceId: 'dev_creatorrt1',
      displayName: 'Alex',
      lang: 'en',
    });
    const joined = store.joinRoom({
      roomCode: created.room.roomCode,
      deviceId: 'dev_partrot001',
      displayName: 'May',
      lang: 'th',
    });
    assert.equal(joined.slot, 'partner');

    // Same deviceId without a token is not proof of ownership -> 409.
    assert.throws(
      () =>
        store.joinRoom({
          roomCode: created.room.roomCode,
          deviceId: 'dev_partrot001',
          displayName: 'May',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    // Invalid token + known deviceId is still rejected with 409.
    assert.throws(
      () =>
        store.joinRoom({
          roomCode: created.room.roomCode,
          deviceId: 'dev_partrot001',
          memberToken: 'not-a-valid-member-token-123456',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    // Valid current partner token rotates the token.
    const rotated = store.joinRoom({
      roomCode: created.room.roomCode,
      memberToken: joined.memberToken,
    });
    assert.equal(rotated.slot, 'partner');
    assert.notEqual(rotated.memberToken, joined.memberToken);
    assert.equal(store.verifyMemberToken(joined.memberToken), null);
    assert.deepEqual(store.verifyMemberToken(rotated.memberToken), {
      roomCode: created.room.roomCode,
      slot: 'partner',
      deviceId: 'dev_partrot001',
    });

    // Valid creator token resumes the creator slot and keeps the same token.
    const resumedCreator = store.joinRoom({
      roomCode: created.room.roomCode,
      memberToken: created.memberToken,
    });
    assert.equal(resumedCreator.slot, 'creator');
    assert.equal(resumedCreator.memberToken, created.memberToken);
  } finally {
    store.close();
  }
});

test('room/member snapshots omit push credentials while internal lookup still works', () => {
  const store = new WalkieStore(':memory:');
  try {
    const created = store.createRoom({
      deviceId: 'dev_creator_push01',
      displayName: 'Alex',
      lang: 'en',
    });
    const endpoint = 'https://fcm.googleapis.com/fcm/send/registered-endpoint-123456';
    const updated = store.upsertMember({
      roomCode: created.room.roomCode,
      slot: 'creator',
      pushEnabled: true,
      pushEndpoint: endpoint,
      pushP256dh: 'p256dh-secret-value',
      pushAuth: 'auth-secret-value',
    });
    assert.equal(updated.pushEnabled, true);
    assert.equal('pushEndpoint' in updated, false);
    assert.equal('pushP256dh' in updated, false);
    assert.equal('pushAuth' in updated, false);

    const snapshot = store.getRoomSnapshot(created.room.roomCode);
    const member = snapshot?.members.creator;
    assert.ok(member);
    assert.equal('pushEndpoint' in member, false);
    assert.equal('pushP256dh' in member, false);
    assert.equal('pushAuth' in member, false);
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes('p256dh-secret-value'), false);
    assert.equal(serialized.includes('auth-secret-value'), false);
    assert.equal(serialized.includes(endpoint), false);

    assert.deepEqual(
      store.getMemberPushSubscription(created.room.roomCode, 'creator'),
      {
        roomCode: created.room.roomCode,
        slot: 'creator',
        endpoint,
        p256dh: 'p256dh-secret-value',
        auth: 'auth-secret-value',
      }
    );
    assert.deepEqual(
      store.findPushSubscriptionByEndpoint(created.room.roomCode, endpoint),
      {
        roomCode: created.room.roomCode,
        slot: 'creator',
        endpoint,
        p256dh: 'p256dh-secret-value',
        auth: 'auth-secret-value',
      }
    );
    assert.equal(
      store.findPushSubscriptionByEndpoint(
        created.room.roomCode,
        'https://fcm.googleapis.com/fcm/send/other-endpoint-654321'
      ),
      null
    );
    assert.equal(
      store.findPushSubscriptionByEndpoint('ZZZZZZ', endpoint),
      null
    );
  } finally {
    store.close();
  }
});

test('message ordering/pruning uses server time, duplicate IDs return 409, and history stays bounded', () => {
  const store = new WalkieStore(':memory:');
  try {
    const created = store.createRoom({
      deviceId: 'dev_creator_time01',
      displayName: 'Alex',
      lang: 'en',
    });
    const now = Date.now();
    const first = store.createMessage({
      roomCode: created.room.roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_creator_time01',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'first',
      translatedText: 'one',
      id: 'msg_server_order_1',
      clientCreatedAtMs: now + 10_000_000,
    });
    const second = store.createMessage({
      roomCode: created.room.roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_creator_time01',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'second',
      translatedText: 'two',
      id: 'msg_server_order_2',
      clientCreatedAtMs: now - 10_000_000,
    });
    assert.ok(
      first.message.clientCreatedAtMs <=
        (first.message.serverCreatedAtMs ?? first.message.clientCreatedAtMs)
    );
    assert.ok(
      second.message.clientCreatedAtMs <=
        (second.message.serverCreatedAtMs ?? second.message.clientCreatedAtMs)
    );

    const snapshot = store.getRoomSnapshot(created.room.roomCode);
    assert.deepEqual(
      snapshot?.messages.map((message) => message.id),
      ['msg_server_order_1', 'msg_server_order_2']
    );

    assert.throws(
      () =>
        store.createMessage({
          roomCode: created.room.roomCode,
          senderSlot: 'creator',
          senderDeviceId: 'dev_creator_time01',
          senderName: 'Alex',
          sourceLang: 'en',
          targetLang: 'th',
          originalText: 'dup',
          translatedText: 'dup',
          id: 'msg_server_order_1',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    const otherRoom = store.createRoom({
      deviceId: 'dev_creator_time02',
      displayName: 'Sam',
      lang: 'en',
    });
    assert.throws(
      () =>
        store.createMessage({
          roomCode: otherRoom.room.roomCode,
          senderSlot: 'creator',
          senderDeviceId: 'dev_creator_time02',
          senderName: 'Sam',
          sourceLang: 'en',
          targetLang: 'th',
          originalText: 'dup other room',
          translatedText: 'dup other room',
          id: 'msg_server_order_1',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    const pruneRoom = store.createRoom({
      deviceId: 'dev_creator_prune01',
      displayName: 'Prune',
      lang: 'en',
    });
    for (let index = 0; index < 205; index += 1) {
      store.createMessage({
        roomCode: pruneRoom.room.roomCode,
        senderSlot: 'creator',
        senderDeviceId: 'dev_creator_prune01',
        senderName: 'Prune',
        sourceLang: 'en',
        targetLang: 'th',
        originalText: `msg ${index}`,
        translatedText: `msg ${index}`,
        id: `msg_prune_${String(index).padStart(3, '0')}`,
        // The first message claims a far-future client timestamp; server time must still prune it.
        clientCreatedAtMs: index === 0 ? now + 99_999_999 : now - 1_000_000,
      });
    }
    const prunedSnapshot = store.getRoomSnapshot(pruneRoom.room.roomCode);
    assert.equal(prunedSnapshot?.messages.length, 200);
    assert.equal(
      prunedSnapshot?.messages.some((message) => message.id === 'msg_prune_000'),
      false
    );
    assert.equal(
      prunedSnapshot?.messages.some((message) => message.id === 'msg_prune_204'),
      true
    );
  } finally {
    store.close();
  }
});

test('WalkieStore applies ordered user_version migrations and reopens cleanly', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-walkie-migrate-'));
  const dbPath = path.join(tempDir, 'khuu.db');
  try {
    const first = new WalkieStore(dbPath);
    first.close();

    const db = new DatabaseSync(dbPath);
    try {
      const versionRow = db
        .prepare('PRAGMA user_version')
        .get() as { user_version?: number } | undefined;
      assert.ok((versionRow?.user_version ?? 0) >= 2);
      const columns = db
        .prepare('PRAGMA table_info(walkie_messages)')
        .all() as Array<{ name?: string }>;
      assert.ok(columns.some((column) => column.name === 'server_created_at_ms'));
    } finally {
      db.close();
    }

    const reopened = new WalkieStore(dbPath);
    try {
      assert.equal(reopened.ping(), true);
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('deleteRoom requires creator auth and deleteAbandonedRooms cleans idle rooms', () => {
  const store = new WalkieStore(':memory:');
  try {
    const created = store.createRoom({
      deviceId: 'dev_creator_del01',
      displayName: 'Alex',
      lang: 'en',
    });
    assert.throws(
      () => store.deleteRoom(created.room.roomCode, 'partner'),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 403
    );
    store.deleteRoom(created.room.roomCode, 'creator');
    assert.equal(store.getRoomSnapshot(created.room.roomCode), null);
    assert.throws(
      () => store.deleteRoom(created.room.roomCode, 'creator'),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 404
    );

    const abandoned = store.createRoom({
      deviceId: 'dev_creator_old01',
      displayName: 'Old',
      lang: 'en',
    });
    const deletedCodes = store.deleteAbandonedRooms(1000, Date.now() + 2000);
    assert.ok(deletedCodes.includes(abandoned.room.roomCode));
    assert.equal(store.getRoomSnapshot(abandoned.room.roomCode), null);
  } finally {
    store.close();
  }
});
