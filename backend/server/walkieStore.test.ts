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

test('WalkieStore policy overrides clamp to their own bounds and now() falls back for non-finite clocks', () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const upper = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 400 * dayMs,
      roomMaxLifetimeMs: 400 * dayMs,
      maxMessagesPerRoom: 99_999,
      participantHeartbeatTimeoutMs: 400 * dayMs,
    },
  });
  try {
    assert.deepEqual(upper.getPolicy(), {
      roomIdleTtlMs: 365 * dayMs,
      roomMaxLifetimeMs: 365 * dayMs,
      maxMessagesPerRoom: 10_000,
      participantHeartbeatTimeoutMs: 365 * dayMs,
    });
  } finally {
    upper.close();
  }

  const invalid = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: -100,
      roomMaxLifetimeMs: Number.NaN,
      maxMessagesPerRoom: 0,
      participantHeartbeatTimeoutMs: Number.POSITIVE_INFINITY,
    },
  });
  try {
    assert.deepEqual(invalid.getPolicy(), {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 1,
      participantHeartbeatTimeoutMs: 150_000,
    });
  } finally {
    invalid.close();
  }

  const nonNumbers = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: '500' as unknown as number,
      roomMaxLifetimeMs: null as unknown as number,
      maxMessagesPerRoom: Number.NEGATIVE_INFINITY,
      participantHeartbeatTimeoutMs: 2.9,
    },
  });
  try {
    assert.deepEqual(nonNumbers.getPolicy(), {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 2_000,
      participantHeartbeatTimeoutMs: 2,
    });
  } finally {
    nonNumbers.close();
  }

  const fractional = new WalkieStore(':memory:', {
    policy: {},
    now: () => 1234.9,
  });
  try {
    const created = fractional.createRoom({ displayName: 'Fractional' });
    assert.equal(created.room.createdAtMs, 1234);
    assert.equal(created.room.updatedAtMs, 1234);
  } finally {
    fractional.close();
  }

  const fallbackBefore = Date.now();
  const fallback = new WalkieStore(':memory:', {
    now: () => Number.NaN,
  });
  try {
    const created = fallback.createRoom({ displayName: 'Fallback' });
    const fallbackAfter = Date.now();
    assert.ok(created.room.createdAtMs >= fallbackBefore);
    assert.ok(created.room.createdAtMs <= fallbackAfter);
  } finally {
    fallback.close();
  }
});

test('WalkieStore rolls back a failing migration and leaves user_version unchanged', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khuu-walkie-migfail-'));
  const dbPath = path.join(tempDir, 'khuu.db');
  try {
    const broken = new DatabaseSync(dbPath);
    try {
      broken.exec(`
        PRAGMA user_version = 0;
        CREATE TABLE walkie_messages (id TEXT PRIMARY KEY);
      `);
    } finally {
      broken.close();
    }

    assert.throws(
      () => new WalkieStore(dbPath),
      /no such column: room_code/
    );

    const inspected = new DatabaseSync(dbPath);
    try {
      const versionRow = inspected
        .prepare('PRAGMA user_version')
        .get() as { user_version?: number } | undefined;
      assert.equal(versionRow?.user_version, 0);
      const tables = inspected
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
        )
        .all() as Array<{ name?: string }>;
      assert.deepEqual(
        tables.map((row) => row.name),
        ['walkie_messages']
      );
      const columns = inspected
        .prepare('PRAGMA table_info(walkie_messages)')
        .all() as Array<{ name?: string }>;
      assert.deepEqual(
        columns.map((column) => column.name),
        ['id']
      );
    } finally {
      inspected.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('updateRoomMeta sanitizes name/tone/partnerLanguage and rejects missing rooms', () => {
  let clock = 10_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_meta000001',
      displayName: 'Alex',
      roomName: '  Initial Room  ',
      lang: 'en',
      tone: 'casual',
      partnerLanguage: 'et',
    });
    assert.equal(created.room.name, 'Initial Room');
    assert.equal(created.room.tone, 'casual');
    assert.equal(created.room.partnerLanguage, 'et');
    const roomCode = created.room.roomCode;

    assert.throws(
      () => store.updateRoomMeta('ZZZZZZ', { name: 'Nope' }),
      (err: unknown) =>
        err instanceof WalkieStoreError &&
        err.status === 404 &&
        err.message === 'Room not found.'
    );

    clock = 20_000;
    const updated = store.updateRoomMeta(roomCode, {
      name: '  New Name  ',
      tone: 'invalid' as never,
      partnerLanguage: 'fr' as never,
    });
    assert.equal(updated.name, 'New Name');
    assert.equal(updated.tone, 'casual');
    assert.equal(updated.partnerLanguage, 'et');
    assert.equal(updated.createdAtMs, 10_000);
    assert.equal(updated.updatedAtMs, 20_000);

    clock = 30_000;
    const blankName = store.updateRoomMeta(roomCode, {
      name: '   ',
      tone: 'polite',
      partnerLanguage: 'en',
    });
    assert.equal(blankName.name, 'New Name');
    assert.equal(blankName.tone, 'polite');
    assert.equal(blankName.partnerLanguage, 'en');
    assert.equal(blankName.updatedAtMs, 30_000);

    clock = 40_000;
    const longName = store.updateRoomMeta(roomCode, {
      name: 'n'.repeat(80),
    });
    assert.equal(longName.name.length, 60);
    assert.equal(longName.name, 'n'.repeat(60));
    assert.equal(longName.tone, 'polite');
    assert.equal(longName.partnerLanguage, 'en');
  } finally {
    store.close();
  }
});

test('upsertMember preserves untouched fields and handles partial voiceAutoPlay/status updates', () => {
  let clock = 50_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_upsert0001',
      displayName: 'Alex',
      lang: 'en',
      uiLocale: 'et',
      gender: 'male',
    });
    const roomCode = created.room.roomCode;
    assert.equal(created.members.creator?.voiceAutoPlay, true);
    assert.equal(created.members.creator?.displayName, 'Alex');
    assert.equal(created.members.creator?.uiLocale, 'et');

    clock = 60_000;
    const autoPlayOff = store.upsertMember({
      roomCode,
      slot: 'creator',
      voiceAutoPlay: false,
    });
    assert.deepEqual(
      {
        displayName: autoPlayOff.displayName,
        lang: autoPlayOff.lang,
        uiLocale: autoPlayOff.uiLocale,
        gender: autoPlayOff.gender,
        status: autoPlayOff.status,
        voiceAutoPlay: autoPlayOff.voiceAutoPlay,
        lastSeenAtMs: autoPlayOff.lastSeenAtMs,
        updatedAtMs: autoPlayOff.updatedAtMs,
      },
      {
        displayName: 'Alex',
        lang: 'en',
        uiLocale: 'et',
        gender: 'male',
        status: 'online',
        voiceAutoPlay: false,
        lastSeenAtMs: 60_000,
        updatedAtMs: 60_000,
      }
    );

    clock = 70_000;
    const invalidPartial = store.upsertMember({
      roomCode,
      slot: 'creator',
      displayName: '   ',
      lang: 'fr' as never,
      uiLocale: 'xx' as never,
      gender: 'robot' as never,
      status: 'sleeping' as never,
    });
    assert.equal(invalidPartial.displayName, 'Alex');
    assert.equal(invalidPartial.lang, 'en');
    assert.equal(invalidPartial.uiLocale, 'et');
    assert.equal(invalidPartial.gender, 'male');
    assert.equal(invalidPartial.status, 'online');
    assert.equal(invalidPartial.voiceAutoPlay, false);
    assert.equal(invalidPartial.updatedAtMs, 70_000);

    clock = 80_000;
    const statusOnly = store.upsertMember({
      roomCode,
      slot: 'creator',
      status: 'speaking',
    });
    assert.equal(statusOnly.status, 'speaking');
    assert.equal(statusOnly.displayName, 'Alex');
    assert.equal(statusOnly.lang, 'en');
    assert.equal(statusOnly.voiceAutoPlay, false);

    const autoPlayOn = store.upsertMember({
      roomCode,
      slot: 'creator',
      voiceAutoPlay: true,
    });
    assert.equal(autoPlayOn.voiceAutoPlay, true);
    assert.equal(autoPlayOn.status, 'speaking');

    assert.throws(
      () => store.upsertMember({ roomCode: 'ZZZZZZ', slot: 'creator' }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 404
    );
    assert.throws(
      () => store.upsertMember({ roomCode, slot: 'partner' }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 404
    );
  } finally {
    store.close();
  }
});

test('createMessage enforces required text, clamps client clocks and display fields, and generates fallback IDs', () => {
  let clock = 100_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => clock,
  });
  try {
    assert.throws(
      () =>
        store.createMessage({
          roomCode: 'ZZZZZZ',
          senderSlot: 'creator',
          senderDeviceId: 'dev_msgs000001',
          senderName: 'Alex',
          sourceLang: 'en',
          targetLang: 'th',
          originalText: 'hello',
          translatedText: 'สวัสดี',
        }),
      (err: unknown) => err instanceof WalkieStoreError && err.status === 404
    );

    const created = store.createRoom({
      deviceId: 'dev_msgs000001',
      displayName: 'Alex',
      lang: 'en',
      tone: 'polite',
    });
    const roomCode = created.room.roomCode;
    for (const bad of [
      { originalText: '   ', translatedText: 'ok' },
      { originalText: 'ok', translatedText: '' },
      { originalText: '', translatedText: '' },
    ]) {
      assert.throws(
        () =>
          store.createMessage({
            roomCode,
            senderSlot: 'creator',
            senderDeviceId: 'dev_msgs000001',
            senderName: 'Alex',
            sourceLang: 'en',
            targetLang: 'th',
            ...bad,
          }),
        (err: unknown) =>
          err instanceof WalkieStoreError &&
          err.status === 400 &&
          err.message ===
            'Message original and translated text are required.'
      );
    }
    assert.equal(store.getRoomSnapshot(roomCode)?.messages.length, 0);

    clock = 200_000_000;
    const makeMessage = (
      overrides: Partial<Parameters<WalkieStore['createMessage']>[0]> = {}
    ) =>
      store.createMessage({
        roomCode,
        senderSlot: 'creator',
        senderDeviceId: 'dev_msgs000001',
        senderName: 'Alex',
        sourceLang: 'en',
        targetLang: 'th',
        originalText: 'hello',
        translatedText: 'สวัสดี',
        ...overrides,
      });

    const future = makeMessage({
      id: 'msg_future',
      clientCreatedAtMs: 200_500_000,
    });
    assert.equal(future.message.clientCreatedAtMs, 200_000_000);
    assert.equal(future.message.serverCreatedAtMs, 200_000_000);

    const withinWindow = makeMessage({
      id: 'msg_within',
      clientCreatedAtMs: 200_000_000 - 1000.9,
    });
    assert.equal(withinWindow.message.clientCreatedAtMs, 199_998_999);

    const tooOld = makeMessage({
      id: 'msg_too_old',
      clientCreatedAtMs: 1,
    });
    assert.equal(tooOld.message.clientCreatedAtMs, 200_000_000 - 86_400_000);

    for (const badClock of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = makeMessage({
        id: `msg_bad_clock_${String(badClock)}`,
        clientCreatedAtMs: badClock,
      });
      assert.equal(result.message.clientCreatedAtMs, 200_000_000);
    }
    const omittedClock = makeMessage({
      id: 'msg_omitted_clock',
      clientCreatedAtMs: undefined,
    });
    assert.equal(omittedClock.message.clientCreatedAtMs, 200_000_000);

    const trimmedId = makeMessage({ id: '  msg_trimmed_ok  ' });
    assert.equal(trimmedId.message.id, 'msg_trimmed_ok');

    for (const invalidId of [
      '',
      '   ',
      'bad id',
      'a'.repeat(129),
      'slash/id',
      123 as unknown as string,
    ]) {
      const generated = makeMessage({ id: invalidId });
      assert.match(generated.message.id, /^msg_\d{13}_[a-z0-9]{6}$/);
      assert.notEqual(generated.message.id, invalidId);
    }

    const display = makeMessage({
      id: 'msg_display_fields',
      senderName: '   ',
      phonetic: 'p'.repeat(1500),
      sourceLang: 'th',
      targetLang: undefined as unknown as 'en',
      tone: 'invalid' as never,
      inputMode: 'video' as never,
      originalText: 'o'.repeat(2500),
      translatedText: 't'.repeat(2500),
    });
    assert.equal(display.message.senderName, 'Khuu');
    assert.equal(display.message.phonetic.length, 1000);
    assert.equal(display.message.sourceLang, 'th');
    assert.equal(display.message.targetLang, 'en');
    assert.equal(display.message.tone, 'polite');
    assert.equal(display.message.inputMode, 'voice');
    assert.equal(display.message.originalText.length, 2000);
    assert.equal(display.message.translatedText.length, 2000);
    assert.equal(display.room.lastMessagePreview.length, 240);

    const clampedName = makeMessage({
      id: 'msg_clamped_name',
      senderName: `  ${'A'.repeat(90)}  `,
      sourceLang: 'en',
      targetLang: 'th',
      inputMode: 'text',
      tone: 'casual',
    });
    assert.equal(clampedName.message.senderName.length, 60);
    assert.equal(clampedName.message.inputMode, 'text');
    assert.equal(clampedName.message.tone, 'casual');
  } finally {
    store.close();
  }
});

test('correctMessage and clearMessages reject missing rooms/messages and reset preview metadata', () => {
  let clock = 30_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_correct001',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;
    assert.throws(
      () =>
        store.correctMessage({
          roomCode: 'ZZZZZZ',
          messageId: 'msg_x',
          senderSlot: 'creator',
          originalText: 'a',
          translatedText: 'b',
        }),
      (err: unknown) =>
        err instanceof WalkieStoreError &&
        err.status === 404 &&
        err.message === 'Room not found.'
    );
    assert.throws(
      () =>
        store.correctMessage({
          roomCode,
          messageId: 'msg_missing',
          senderSlot: 'creator',
          originalText: 'a',
          translatedText: 'b',
        }),
      (err: unknown) =>
        err instanceof WalkieStoreError &&
        err.status === 404 &&
        err.message === 'Message not found.'
    );

    const msg = store.createMessage({
      roomCode,
      senderSlot: 'creator',
      senderDeviceId: 'dev_correct001',
      senderName: 'Alex',
      sourceLang: 'en',
      targetLang: 'th',
      originalText: 'hello',
      translatedText: 'สวัสดี',
      phonetic: 'sa-wat-dii',
      id: 'msg_correct_1',
    });
    assert.equal(msg.room.lastMessagePreview, 'สวัสดี');

    assert.throws(
      () =>
        store.correctMessage({
          roomCode,
          messageId: 'msg_correct_1',
          senderSlot: 'creator',
          originalText: '   ',
          translatedText: 'ok',
        }),
      (err: unknown) =>
        err instanceof WalkieStoreError &&
        err.status === 400 &&
        err.message ===
          'Corrected original and translated text are required.'
    );

    clock = 40_000;
    const corrected = store.correctMessage({
      roomCode,
      messageId: 'msg_correct_1',
      senderSlot: 'creator',
      originalText: '  updated hello  ',
      translatedText: '  อัปเดต  ',
    });
    assert.equal(corrected.originalText, 'updated hello');
    assert.equal(corrected.translatedText, 'อัปเดต');
    assert.equal(corrected.phonetic, '');

    assert.throws(
      () => store.clearMessages('ZZZZZZ'),
      (err: unknown) =>
        err instanceof WalkieStoreError &&
        err.status === 404 &&
        err.message === 'Room not found.'
    );
    clock = 50_000;
    store.clearMessages(roomCode);
    const snapshot = store.getRoomSnapshot(roomCode);
    assert.deepEqual(snapshot?.messages, []);
    assert.equal(snapshot?.room.lastMessagePreview, '');
    assert.equal(snapshot?.room.lastMessageSenderUid, '');
    assert.equal(snapshot?.room.updatedAtMs, 50_000);
  } finally {
    store.close();
  }
});

test('expireStalePresence applies direct nowMs and timeout option overrides with fallback', () => {
  let clock = 5_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 1_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_expire0001',
      displayName: 'Alex',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;

    const expired = store.expireStalePresence(5_500, {
      participantHeartbeatTimeoutMs: 400,
    });
    assert.equal(expired.length, 1);
    assert.equal(expired[0]?.roomCode, roomCode);
    assert.equal(expired[0]?.member.slot, 'creator');
    assert.equal(expired[0]?.member.status, 'offline');
    assert.equal(expired[0]?.member.updatedAtMs, 5_500);
    assert.equal(
      store.getRoomSnapshot(roomCode)?.members.creator?.status,
      'offline'
    );

    clock = 6_000;
    store.upsertMember({
      roomCode,
      slot: 'creator',
      status: 'online',
    });
    // Non-positive / invalid timeout options fall back to policy 1,000 ms.
    assert.deepEqual(
      store.expireStalePresence(6_500, {
        participantHeartbeatTimeoutMs: -5,
      }),
      []
    );
    assert.deepEqual(
      store.expireStalePresence(6_500, {
        participantHeartbeatTimeoutMs: Number.NaN,
      }),
      []
    );
    assert.deepEqual(
      store.expireStalePresence(6_500, {
        participantHeartbeatTimeoutMs: 0,
      }),
      []
    );

    // Decimal option is floored: 999.9ms => cutoff 6001 at now 7000.
    const floored = store.expireStalePresence(7_000, {
      participantHeartbeatTimeoutMs: 999.9,
    });
    assert.equal(floored.length, 1);
    assert.equal(floored[0]?.member.status, 'offline');

    clock = 8_000;
    store.upsertMember({
      roomCode,
      slot: 'creator',
      status: 'online',
    });
    // Non-finite nowMs falls back to this.now() (8,000), self-expiring at +1ms.
    clock = 8_500;
    const nanNow = store.expireStalePresence(Number.NaN, {
      participantHeartbeatTimeoutMs: 1,
    });
    assert.equal(nanNow.length, 1);
    assert.equal(nanNow[0]?.member.updatedAtMs, 8_500);
  } finally {
    store.close();
  }
});

test('cleanupExpiredRooms honors option overrides and filters expired presence for deleted rooms', () => {
  let clock = 1_000_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => clock,
  });
  try {
    const idleRoom = store.createRoom({
      deviceId: 'dev_cleanup001',
      displayName: 'Idle',
      lang: 'en',
    });
    const idleReport = store.cleanupExpiredRooms({
      nowMs: 1_300_000,
      roomIdleTtlMs: 1_000,
      roomMaxLifetimeMs: 0,
      participantHeartbeatTimeoutMs: 100_000,
    });
    assert.deepEqual(idleReport.deletedRoomCodes, [idleRoom.room.roomCode]);
    assert.deepEqual(idleReport.expiredPresence, []);
    assert.equal(store.getRoomSnapshot(idleRoom.room.roomCode), null);

    const keptRoom = store.createRoom({
      deviceId: 'dev_cleanup002',
      displayName: 'Kept',
      lang: 'en',
    });
    const negativeIdle = store.cleanupExpiredRooms({
      nowMs: 1_300_000,
      roomIdleTtlMs: -5,
      roomMaxLifetimeMs: 0,
      participantHeartbeatTimeoutMs: 100_000,
    });
    assert.deepEqual(negativeIdle.deletedRoomCodes, []);
    assertDequeuedPresence(negativeIdle.expiredPresence, keptRoom.room.roomCode);
    assert.equal(
      store.getRoomSnapshot(keptRoom.room.roomCode)?.members.creator?.status,
      'offline'
    );
    store.deleteRoom(keptRoom.room.roomCode, 'creator');

    clock = 1_000_000;
    const lifetimeRoom = store.createRoom({
      deviceId: 'dev_cleanup003',
      displayName: 'Lifetime',
      lang: 'en',
    });
    const lifetimeReport = store.cleanupExpiredRooms({
      nowMs: 1_300_000,
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 1_000,
      participantHeartbeatTimeoutMs: 100_000,
    });
    assert.deepEqual(lifetimeReport.deletedRoomCodes, [
      lifetimeRoom.room.roomCode,
    ]);
    assert.deepEqual(lifetimeReport.expiredPresence, []);

    clock = 1_000_000;
    const nanNowRoom = store.createRoom({
      deviceId: 'dev_cleanup004',
      displayName: 'NanNow',
      lang: 'en',
    });
    clock = 1_400_000;
    const nanNowReport = store.cleanupExpiredRooms({
      nowMs: Number.NaN,
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      participantHeartbeatTimeoutMs: 100_000,
    });
    assert.deepEqual(nanNowReport.deletedRoomCodes, []);
    assertDequeuedPresence(nanNowReport.expiredPresence, nanNowRoom.room.roomCode);
  } finally {
    store.close();
  }
});

function assertDequeuedPresence(
  entries: Array<{ roomCode: string; member: { status: string } }>,
  roomCode: string
): void {
  const matched = entries.filter((entry) => entry.roomCode === roomCode);
  assert.equal(matched.length, 1);
  assert.equal(matched[0]?.member.status, 'offline');
}

test('deleteAbandonedRooms rejects invalid args and uses strict cutoff comparison', () => {
  let clock = 50_000;
  const store = new WalkieStore(':memory:', {
    policy: {
      roomIdleTtlMs: 0,
      roomMaxLifetimeMs: 0,
      maxMessagesPerRoom: 100,
      participantHeartbeatTimeoutMs: 100_000,
    },
    now: () => clock,
  });
  try {
    const created = store.createRoom({
      deviceId: 'dev_abandon001',
      displayName: 'Abandoned',
      lang: 'en',
    });
    const roomCode = created.room.roomCode;

    for (const invalidAge of [
      Number.NaN,
      0,
      -1,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      assert.deepEqual(store.deleteAbandonedRooms(invalidAge, 51_000), []);
    }
    for (const invalidNow of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      assert.deepEqual(store.deleteAbandonedRooms(1_000, invalidNow), []);
    }
    assert.deepEqual(
      store.deleteAbandonedRooms(Number.MAX_VALUE, -Number.MAX_VALUE),
      []
    );

    // updated_at_ms == cutoff is not strictly less, so the room survives.
    assert.deepEqual(store.deleteAbandonedRooms(1_000, 51_000), []);
    assert.ok(store.getRoomSnapshot(roomCode));
    assert.deepEqual(store.deleteAbandonedRooms(1_000, 51_001), [roomCode]);
    assert.equal(store.getRoomSnapshot(roomCode), null);
  } finally {
    store.close();
  }
});
