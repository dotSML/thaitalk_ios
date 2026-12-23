import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  WalkieStore,
  WalkieStoreError,
  resolveWalkiePolicyConfig,
} from './walkieStore.ts';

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

test('joinRoom resumes an existing paired partner idempotently without rotating the token', () => {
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

    // Valid current partner token resumes idempotently: same token is returned
    // and stays valid across replays (dropped response / concurrent join safe).
    const resumedPartner = store.joinRoom({
      roomCode: created.room.roomCode,
      memberToken: joined.memberToken,
    });
    assert.equal(resumedPartner.slot, 'partner');
    assert.equal(resumedPartner.memberToken, joined.memberToken);
    assert.deepEqual(store.verifyMemberToken(joined.memberToken), {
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

test('room/member snapshots keep compatibility pushEnabled=false and ignore legacy push inputs', () => {
  const store = new WalkieStore(':memory:');
  try {
    const created = store.createRoom({
      deviceId: 'dev_creator_push01',
      displayName: 'Alex',
      lang: 'en',
    });
    const updated = store.upsertMember({
      roomCode: created.room.roomCode,
      slot: 'creator',
      displayName: 'Alex Updated',
    });
    assert.equal(updated.pushEnabled, false);
    assert.equal('pushEndpoint' in updated, false);
    assert.equal('pushP256dh' in updated, false);
    assert.equal('pushAuth' in updated, false);

    const snapshot = store.getRoomSnapshot(created.room.roomCode);
    const member = snapshot?.members.creator;
    assert.ok(member);
    assert.equal(member.pushEnabled, false);
    assert.equal('pushEndpoint' in member, false);
    assert.equal('pushP256dh' in member, false);
    assert.equal('pushAuth' in member, false);
  } finally {
    store.close();
  }
});

test('message ordering/pruning uses server time, same-sender duplicate IDs replay idempotently, cross-room collisions return 409, and history stays bounded', () => {
  const store = new WalkieStore(':memory:', {
    policy: { maxMessagesPerRoom: 200 },
  });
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

    const replayed = store.createMessage({
      roomCode: created.room.roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_creator_time01',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'dup',
      translatedText: 'dup',
      id: 'msg_server_order_1',
    });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.message.id, 'msg_server_order_1');
    assert.equal(replayed.message.translatedText, 'one');
    assert.equal(replayed.room.roomCode, created.room.roomCode);
    assert.deepEqual(
      store.getRoomSnapshot(created.room.roomCode)?.messages.map((m) => m.id),
      ['msg_server_order_1', 'msg_server_order_2']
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

test('WalkieStore idempotent replay scopes duplicate IDs to room, sender slot, and device, rejecting other senders with 409', () => {
  const store = new WalkieStore(':memory:');
  try {
    const created = store.createRoom({
      deviceId: 'dev_replay0001',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    store.joinRoom({
      roomCode,
      deviceId: 'dev_replay0002',
      displayName: 'May',
      lang: 'th',
    });

    const first = store.createMessage({
      roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_replay0001',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'hello',
      translatedText: 'สวัสดี',
      id: 'msg_replay_scope_1',
    });
    assert.equal(first.replayed, false);

    const replay = store.createMessage({
      roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_replay0001',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'hello retry',
      translatedText: 'สวัสดี retry',
      id: 'msg_replay_scope_1',
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.message.id, 'msg_replay_scope_1');
    assert.equal(replay.message.originalText, 'hello');
    assert.equal(replay.message.translatedText, 'สวัสดี');
    assert.equal(
      store.getRoomSnapshot(roomCode)?.messages.length,
      1,
      'Replay must not insert a duplicate message row'
    );

    // Different sender slot (partner) in the same room collides -> 409.
    assert.throws(
      () =>
        store.createMessage({
          roomCode,
          senderSlot: 'partner',
          senderDeviceId: 'dev_replay0002',
          senderName: 'May',
          sourceLang: 'th',
          targetLang: 'en',
          originalText: 'collide',
          translatedText: 'collide',
          id: 'msg_replay_scope_1',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    // Same slot but a different deviceId collides -> 409.
    assert.throws(
      () =>
        store.createMessage({
          roomCode,
          senderSlot: 'creator',
          senderDeviceId: 'dev_other_device',
          senderName: 'Alex',
          sourceLang: 'en',
          targetLang: 'th',
          originalText: 'collide device',
          translatedText: 'collide device',
          id: 'msg_replay_scope_1',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    assert.equal(store.getRoomSnapshot(roomCode)?.messages.length, 1);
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

test('resolveWalkiePolicyConfig applies safe defaults, clamps bounds, and ignores invalid env values', () => {
  const dayMs = 24 * 60 * 60 * 1000;
  assert.deepEqual(resolveWalkiePolicyConfig({}), {
    roomIdleTtlMs: 0,
    roomMaxLifetimeMs: 0,
    maxMessagesPerRoom: 2_000,
    participantHeartbeatTimeoutMs: 150_000,
  });

  assert.deepEqual(
    resolveWalkiePolicyConfig({
      WALKIE_ROOM_IDLE_TTL_MS: '1',
      WALKIE_ROOM_MAX_LIFETIME_MS: '999999999999',
      WALKIE_MAX_MESSAGES_PER_ROOM: '99999',
      WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS: 'not-a-number',
    }),
    {
      roomIdleTtlMs: 1,
      roomMaxLifetimeMs: 90 * dayMs,
      maxMessagesPerRoom: 10_000,
      participantHeartbeatTimeoutMs: 150_000,
    }
  );

  // Explicit positive overrides still opt into eviction; 0 disables retention caps.
  assert.equal(
    resolveWalkiePolicyConfig({ WALKIE_ROOM_IDLE_TTL_MS: '60000' })
      .roomIdleTtlMs,
    60_000
  );
  assert.equal(
    resolveWalkiePolicyConfig({ WALKIE_ROOM_MAX_LIFETIME_MS: '60000' })
      .roomMaxLifetimeMs,
    60_000
  );
  assert.equal(
    resolveWalkiePolicyConfig({ WALKIE_ROOM_IDLE_TTL_MS: '0' }).roomIdleTtlMs,
    0
  );
  assert.equal(
    resolveWalkiePolicyConfig({ WALKIE_ROOM_MAX_LIFETIME_MS: '0' })
      .roomMaxLifetimeMs,
    0
  );
  assert.equal(
    resolveWalkiePolicyConfig({ WALKIE_MAX_MESSAGES_PER_ROOM: '0' })
      .maxMessagesPerRoom,
    1
  );
  assert.equal(
    resolveWalkiePolicyConfig({
      WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS: '60000',
    }).participantHeartbeatTimeoutMs,
    60_000
  );
});

test('default policy never deletes rooms while explicit positive TTLs still evict', () => {
  let clock = 50_000_000;
  const store = new WalkieStore(':memory:', {
    env: {},
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_defaultkeep1',
      displayName: 'Owner',
      lang: 'en',
    });
    clock += 365 * 24 * 60 * 60 * 1000;
    const report = store.cleanupExpiredRooms();
    assert.deepEqual(report.deletedRoomCodes, []);
    assert.ok(store.getRoomSnapshot(created.room.roomCode));
  } finally {
    store.close();
  }
});

test('cleanupExpiredRooms enforces idle TTL, honors fresh heartbeat, and applies hard max lifetime', () => {
  let clock = 10_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 1_000,
      roomMaxLifetimeMs: 5_000,
      participantHeartbeatTimeoutMs: 500,
    },
    now: () => clock,
  });
  try {
    const idleRoom = store.createRoom({
      deviceId: 'dev_idle000001',
      displayName: 'Idle',
      lang: 'en',
    });
    const activeRoom = store.createRoom({
      deviceId: 'dev_active0001',
      displayName: 'Active',
      lang: 'en',
    });
    assert.equal(
      store.getPolicy().roomIdleTtlMs,
      1_000
    );

    clock += 900;
    assert.equal(
      store.touchMemberPresence(activeRoom.room.roomCode, 'creator'),
      true
    );

    clock = 10_000_000 + 1_001;
    const firstCleanup = store.cleanupExpiredRooms();
    assert.ok(firstCleanup.deletedRoomCodes.includes(idleRoom.room.roomCode));
    assert.equal(
      firstCleanup.deletedRoomCodes.includes(activeRoom.room.roomCode),
      false
    );
    assert.equal(store.getRoomSnapshot(idleRoom.room.roomCode), null);
    assert.ok(store.getRoomSnapshot(activeRoom.room.roomCode));

    // Max lifetime is a hard cap even when heartbeat/activity is fresh.
    clock = 10_000_000 + 4_900;
    store.touchMemberPresence(activeRoom.room.roomCode, 'creator');
    clock = 10_000_000 + 5_001;
    const lifetimeCleanup = store.cleanupExpiredRooms();
    assert.ok(
      lifetimeCleanup.deletedRoomCodes.includes(activeRoom.room.roomCode)
    );
    assert.equal(store.getRoomSnapshot(activeRoom.room.roomCode), null);
  } finally {
    store.close();
  }
});

test('idle cleanup preserves rooms with a fresh heartbeat even past idle TTL', () => {
  let clock = 20_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 1_000,
      roomMaxLifetimeMs: 100_000,
      participantHeartbeatTimeoutMs: 5_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_hbkeep0001',
      displayName: 'Heartbeat',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    clock += 1_001;
    const duringHeartbeat = store.cleanupExpiredRooms();
    assert.equal(duringHeartbeat.deletedRoomCodes.includes(roomCode), false);
    assert.ok(store.getRoomSnapshot(roomCode));

    clock += 4_001; // total +5002 > heartbeat timeout
    const afterHeartbeat = store.cleanupExpiredRooms();
    assert.ok(afterHeartbeat.deletedRoomCodes.includes(roomCode));
    assert.equal(store.getRoomSnapshot(roomCode), null);
  } finally {
    store.close();
  }
});

test('getRoomSnapshot is read-only and does not expire stale presence until periodic cleanup runs', () => {
  let clock = 60_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      participantHeartbeatTimeoutMs: 1_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_readonly01',
      displayName: 'Owner',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    clock += 5_000;
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.creator?.status,
      'online',
      'read must not mutate stale presence synchronously'
    );
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.creator?.status,
      'online'
    );
    const report = store.cleanupExpiredRooms();
    assert.ok(
      report.expiredPresence.some(
        (entry) =>
          entry.roomCode === roomCode &&
          entry.member.slot === 'creator' &&
          entry.member.status === 'offline'
      )
    );
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.creator?.status,
      'offline'
    );
  } finally {
    store.close();
  }
});

test('participant heartbeat expiry marks stale presence offline and touch refreshes it', () => {
  let clock = 30_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 100_000,
      roomMaxLifetimeMs: 1_000_000,
      participantHeartbeatTimeoutMs: 1_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_presence01',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    store.joinRoom({
      roomCode,
      deviceId: 'dev_presence02',
      displayName: 'May',
      lang: 'th',
    });
    store.upsertMember({ roomCode, slot: 'partner', status: 'speaking' });
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.partner?.status,
      'speaking'
    );

    clock += 1_001;
    const staleReport = store.cleanupExpiredRooms();
    assert.ok(
      staleReport.expiredPresence.some(
        (entry) =>
          entry.roomCode === roomCode &&
          entry.member.slot === 'partner' &&
          entry.member.status === 'offline'
      )
    );
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.partner?.status,
      'offline'
    );

    store.upsertMember({ roomCode, slot: 'partner', status: 'speaking' });
    clock += 500;
    assert.equal(store.touchMemberPresence(roomCode, 'partner'), true);
    clock += 800;
    const freshReport = store.cleanupExpiredRooms();
    assert.equal(
      freshReport.expiredPresence.some(
        (entry) => entry.member.slot === 'partner'
      ),
      false
    );
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.partner?.status,
      'speaking'
    );
  } finally {
    store.close();
  }
});

test('message retention is bounded by configured WalkieStore policy', () => {
  let clock = 40_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 1_000_000,
      roomMaxLifetimeMs: 2_000_000,
      maxMessagesPerRoom: 3,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => {
      clock += 1;
      return clock;
    },
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_retention1',
      displayName: 'Retention',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    for (let index = 0; index < 5; index += 1) {
      store.createMessage({
        roomCode,
        senderSlot: 'creator',
        senderDeviceId: 'dev_retention1',
        senderName: 'Retention',
        sourceLang: 'en',
        targetLang: 'th',
        originalText: `original ${index}`,
        translatedText: `translated ${index}`,
        id: `msg_policy_${index}`,
      });
    }
    const snapshot = store.getRoomSnapshot(roomCode);
    assert.deepEqual(
      snapshot?.messages.map((message) => message.id),
      ['msg_policy_2', 'msg_policy_3', 'msg_policy_4']
    );

    store.createMessage({
      roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_retention1',
      senderName: 'Retention',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'original 5',
      translatedText: 'translated 5',
      id: 'msg_policy_5',
    });
    const afterNewMessage = store.getRoomSnapshot(roomCode);
    assert.deepEqual(
      afterNewMessage?.messages.map((message) => message.id),
      ['msg_policy_3', 'msg_policy_4', 'msg_policy_5']
    );
  } finally {
    store.close();
  }
});

test('member token rotation and revocation invalidate old tokens while preserving join and creator rules', () => {
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 1_000_000,
      roomMaxLifetimeMs: 2_000_000,
      participantHeartbeatTimeoutMs: 100_000,
    },
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_tokens0001',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    const joined = store.joinRoom({
      roomCode,
      deviceId: 'dev_tokens0002',
      displayName: 'May',
      lang: 'th',
    });

    const rotatedCreator = store.rotateMemberToken(roomCode, 'creator');
    assert.notEqual(rotatedCreator.memberToken, created.memberToken);
    assert.equal(store.verifyMemberToken(created.memberToken), null);
    assert.deepEqual(store.verifyMemberToken(rotatedCreator.memberToken), {
      roomCode,
      slot: 'creator',
      deviceId: 'dev_tokens0001',
    });

    // New creator token resumes the creator slot and keeps the rotated token.
    const resumedCreator = store.joinRoom({
      roomCode,
      memberToken: rotatedCreator.memberToken,
    });
    assert.equal(resumedCreator.slot, 'creator');
    assert.equal(resumedCreator.memberToken, rotatedCreator.memberToken);

    // Old creator token is no longer accepted by join (paired room -> 409).
    assert.throws(
      () =>
        store.joinRoom({
          roomCode,
          memberToken: created.memberToken,
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 409
    );

    const rotatedPartner = store.rotateMemberToken(roomCode, 'partner');
    assert.notEqual(rotatedPartner.memberToken, joined.memberToken);
    assert.equal(store.verifyMemberToken(joined.memberToken), null);
    assert.deepEqual(store.verifyMemberToken(rotatedPartner.memberToken), {
      roomCode,
      slot: 'partner',
      deviceId: 'dev_tokens0002',
    });

    const revokedPartner = store.revokeMemberToken(roomCode, 'partner');
    assert.equal(revokedPartner.slot, 'partner');
    assert.equal(revokedPartner.status, 'offline');
    assert.equal(store.verifyMemberToken(rotatedPartner.memberToken), null);
    assert.equal(
      store.verifyMemberToken(rotatedCreator.memberToken)?.slot,
      'creator'
    );
    // Revoking the partner unpairs the room so they can cleanly re-pair instead
    // of hitting a permanent 409.
    const unpairSnapshot = store.getRoomSnapshot(roomCode);
    assert.equal(unpairSnapshot?.room.memberCount, 1);
    assert.equal(unpairSnapshot?.room.partnerDeviceId, '');

    const rejoined = store.joinRoom({
      roomCode,
      deviceId: 'dev_tokens0002',
      displayName: 'May',
      lang: 'th',
    });
    assert.equal(rejoined.slot, 'partner');
    assert.equal(rejoined.room.memberCount, 2);
    assert.equal(rejoined.room.partnerDeviceId, 'dev_tokens0002');
    assert.notEqual(rejoined.memberToken, rotatedPartner.memberToken);
    assert.deepEqual(store.verifyMemberToken(rejoined.memberToken), {
      roomCode,
      slot: 'partner',
      deviceId: 'dev_tokens0002',
    });

    assert.throws(
      () => store.revokeMemberToken('ZZZZZZ', 'partner'),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 404
    );
    const secondRoom = store.createRoom({
      deviceId: 'dev_tokens0003',
      displayName: 'Solo',
      lang: 'en',
    });
    assert.throws(
      () => store.rotateMemberToken(secondRoom.room.roomCode, 'partner'),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 404
    );
  } finally {
    store.close();
  }
});

test('WalkieStore.countRooms reports persisted room count for metrics', () => {
  const store = new WalkieStore(':memory:', { env: {} });
  try {
    assert.equal(store.countRooms(), 0);
    const created = store.createRoom({ displayName: 'Counter' });
    assert.equal(store.countRooms(), 1);
    store.joinRoom({ roomCode: created.room.roomCode, displayName: 'Partner' });
    assert.equal(store.countRooms(), 1);
    store.deleteRoom(created.room.roomCode, 'creator');
    assert.equal(store.countRooms(), 0);
  } finally {
    store.close();
  }
  assert.equal(store.countRooms(), 0);
});

test('WalkieStore migrates a legacy user_version=2 database additively without losing members/messages', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-walkie-v2-'));
  const dbPath = path.join(tempDir, 'khuu.db');
  const legacyToken = 'legacy-member-token-0123456789abcdef';
  const tokenHash = crypto.createHash('sha256').update(legacyToken).digest('hex');
  try {
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        PRAGMA user_version = 2;
        CREATE TABLE walkie_rooms (
          room_code TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          creator_device_id TEXT NOT NULL,
          partner_device_id TEXT NOT NULL DEFAULT '',
          member_count INTEGER NOT NULL DEFAULT 1,
          tone TEXT NOT NULL DEFAULT 'couple',
          partner_language TEXT NOT NULL DEFAULT 'en',
          last_message_preview TEXT NOT NULL DEFAULT '',
          last_message_sender_slot TEXT NOT NULL DEFAULT '',
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE walkie_members (
          room_code TEXT NOT NULL,
          slot TEXT NOT NULL CHECK(slot IN ('creator','partner')),
          device_id TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          lang TEXT NOT NULL,
          ui_locale TEXT NOT NULL,
          gender TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'online',
          voice_auto_play INTEGER NOT NULL DEFAULT 1,
          push_enabled INTEGER NOT NULL DEFAULT 0,
          push_endpoint TEXT NOT NULL DEFAULT '',
          push_p256dh TEXT NOT NULL DEFAULT '',
          push_auth TEXT NOT NULL DEFAULT '',
          last_seen_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY(room_code, slot),
          FOREIGN KEY(room_code) REFERENCES walkie_rooms(room_code) ON DELETE CASCADE
        );
        CREATE TABLE walkie_messages (
          id TEXT PRIMARY KEY,
          room_code TEXT NOT NULL,
          sender_slot TEXT NOT NULL CHECK(sender_slot IN ('creator','partner')),
          sender_device_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          source_lang TEXT NOT NULL,
          target_lang TEXT NOT NULL,
          original_text TEXT NOT NULL,
          translated_text TEXT NOT NULL,
          phonetic TEXT NOT NULL DEFAULT '',
          tone TEXT NOT NULL,
          input_mode TEXT NOT NULL CHECK(input_mode IN ('voice','text')),
          client_created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          server_created_at_ms INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY(room_code) REFERENCES walkie_rooms(room_code) ON DELETE CASCADE
        );
      `);
      const now = Date.now();
      legacy
        .prepare(
          `INSERT INTO walkie_rooms (
             room_code, name, creator_device_id, partner_device_id,
             member_count, tone, partner_language, last_message_preview,
             last_message_sender_slot, created_at_ms, updated_at_ms
           ) VALUES ('KH7M4P', 'Legacy', 'dev_legacy0001', '', 1, 'couple',
                     'en', '', '', ?, ?)`
        )
        .run(now, now);
      legacy
        .prepare(
          `INSERT INTO walkie_members (
             room_code, slot, device_id, token_hash, display_name, lang,
             ui_locale, gender, status, voice_auto_play, push_enabled,
             push_endpoint, push_p256dh, push_auth, last_seen_at_ms,
             updated_at_ms
           ) VALUES ('KH7M4P', 'creator', 'dev_legacy0001', ?, 'Legacy',
                     'en', 'en', 'neutral', 'online', 1, 0, '', '', '', ?, ?)`
        )
        .run(tokenHash, now, now);
      legacy
        .prepare(
          `INSERT INTO walkie_messages (
             id, room_code, sender_slot, sender_device_id, sender_name,
             source_lang, target_lang, original_text, translated_text,
             phonetic, tone, input_mode, client_created_at_ms,
             updated_at_ms, server_created_at_ms
           ) VALUES ('msg_legacy_1', 'KH7M4P', 'creator',
                     'dev_legacy0001', 'Legacy', 'en', 'th', 'hi',
                     'สวัสดี', '', 'couple', 'text', ?, ?, ?)`
        )
        .run(now, now, now);
    } finally {
      legacy.close();
    }

    const reopened = new WalkieStore(dbPath);
    try {
      assert.deepEqual(reopened.verifyMemberToken(legacyToken), {
        roomCode: 'KH7M4P',
        slot: 'creator',
        deviceId: 'dev_legacy0001',
      });
      const snapshot = reopened.getRoomSnapshot('KH7M4P');
      assert.equal(snapshot?.messages.length, 1);
      assert.equal(snapshot?.messages[0]?.id, 'msg_legacy_1');
      assert.equal(snapshot?.members.creator?.pushEnabled, false);
    } finally {
      reopened.close();
    }

    const inspected = new DatabaseSync(dbPath);
    try {
      const versionRow = inspected
        .prepare('PRAGMA user_version')
        .get() as { user_version?: number } | undefined;
      assert.equal(versionRow?.user_version, 3);
      const memberColumns = inspected
        .prepare('PRAGMA table_info(walkie_members)')
        .all() as Array<{ name?: string }>;
      assert.ok(
        memberColumns.some((column) => column.name === 'token_revoked_at_ms')
      );
    } finally {
      inspected.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
