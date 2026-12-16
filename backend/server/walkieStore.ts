import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from '../src/types/translator.ts';
import type {
  WalkieMemberSlot,
  WalkieMemberStatus,
  WalkieMessage,
  WalkieRoom,
  WalkieRoomMember,
} from '../src/types/walkie.ts';
import {
  clampString,
  createReverseChronoMessageId,
  generateDeviceId,
  generateRoomCode,
  isValidDeviceId,
  isValidRoomCode,
  normalizeAllowedPushEndpoint,
  normalizeRoomCode,
} from '../src/utils/walkieLogic.ts';

const MAX_MESSAGES_PER_ROOM = 200;

export interface WalkieMemberAuthContext {
  roomCode: string;
  slot: WalkieMemberSlot;
  deviceId: string;
}

export interface WalkieRoomSnapshot {
  room: WalkieRoom;
  members: Partial<Record<WalkieMemberSlot, WalkieRoomMember>>;
  messages: WalkieMessage[];
}

export interface CreateWalkieRoomInput {
  deviceId?: string;
  displayName?: string;
  roomName?: string;
  lang?: LanguageCode;
  uiLocale?: LanguageCode;
  gender?: SpeakerGender;
  tone?: ToneRegister;
  partnerLanguage?: PartnerLanguage;
}

export interface JoinWalkieRoomInput {
  roomCode: string;
  deviceId?: string;
  memberToken?: string;
  displayName?: string;
  lang?: LanguageCode;
  uiLocale?: LanguageCode;
  gender?: SpeakerGender;
}

export interface UpsertMemberInput {
  roomCode: string;
  slot: WalkieMemberSlot;
  displayName?: string;
  lang?: LanguageCode;
  uiLocale?: LanguageCode;
  gender?: SpeakerGender;
  status?: WalkieMemberStatus;
  voiceAutoPlay?: boolean;
  pushEnabled?: boolean;
  pushEndpoint?: string;
  pushP256dh?: string;
  pushAuth?: string;
}

export interface CreateWalkieMessageInput {
  roomCode: string;
  senderSlot: WalkieMemberSlot;
  senderDeviceId: string;
  senderName: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  originalText: string;
  translatedText: string;
  phonetic?: string;
  tone?: ToneRegister;
  inputMode?: 'voice' | 'text';
  id?: string;
  clientCreatedAtMs?: number;
}

export interface CorrectWalkieMessageInput {
  roomCode: string;
  messageId: string;
  senderSlot: WalkieMemberSlot;
  originalText: string;
  translatedText: string;
  phonetic?: string;
}

interface RoomRow {
  room_code: string;
  name: string;
  creator_device_id: string;
  partner_device_id: string;
  member_count: number;
  tone: string;
  partner_language: string;
  last_message_preview: string;
  last_message_sender_slot: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface MemberRow {
  room_code: string;
  slot: string;
  device_id: string;
  token_hash: string;
  display_name: string;
  lang: string;
  ui_locale: string;
  gender: string;
  status: string;
  voice_auto_play: number;
  push_enabled: number;
  push_endpoint: string;
  push_p256dh: string;
  push_auth: string;
  last_seen_at_ms: number;
  updated_at_ms: number;
}

interface MessageRow {
  id: string;
  room_code: string;
  sender_slot: string;
  sender_device_id: string;
  sender_name: string;
  source_lang: string;
  target_lang: string;
  original_text: string;
  translated_text: string;
  phonetic: string;
  tone: string;
  input_mode: string;
  client_created_at_ms: number;
  updated_at_ms: number;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim(), 'utf8').digest('hex');
}

function createOpaqueMemberToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function sanitizeLang(value: unknown, fallback: LanguageCode = 'en'): LanguageCode {
  return value === 'th' || value === 'et' || value === 'en' ? value : fallback;
}

function sanitizePartnerLang(
  value: unknown,
  fallback: PartnerLanguage = 'en'
): PartnerLanguage {
  return value === 'et' ? 'et' : value === 'en' ? 'en' : fallback;
}

function sanitizeTone(value: unknown, fallback: ToneRegister = 'couple'): ToneRegister {
  return value === 'casual' || value === 'polite' || value === 'couple'
    ? value
    : fallback;
}

function sanitizeGender(
  value: unknown,
  fallback: SpeakerGender = 'neutral'
): SpeakerGender {
  return value === 'male' || value === 'female' || value === 'neutral'
    ? value
    : fallback;
}

function sanitizeStatus(
  value: unknown,
  fallback: WalkieMemberStatus = 'online'
): WalkieMemberStatus {
  return value === 'online' ||
    value === 'speaking' ||
    value === 'translating' ||
    value === 'offline'
    ? value
    : fallback;
}

function sanitizeDeviceId(raw: unknown): string {
  if (typeof raw === 'string' && isValidDeviceId(raw.trim())) {
    return raw.trim();
  }
  return generateDeviceId();
}

function mapRoomRow(row: RoomRow): WalkieRoom {
  return {
    roomCode: row.room_code,
    name: row.name,
    creatorUid: row.creator_device_id,
    partnerUid: row.partner_device_id,
    creatorDeviceId: row.creator_device_id,
    partnerDeviceId: row.partner_device_id,
    memberCount: row.member_count,
    tone: sanitizeTone(row.tone),
    partnerLanguage: sanitizePartnerLang(row.partner_language),
    lastMessagePreview: row.last_message_preview,
    lastMessageSenderUid: row.last_message_sender_slot,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function mapMemberRow(row: MemberRow): WalkieRoomMember {
  const slot: WalkieMemberSlot = row.slot === 'partner' ? 'partner' : 'creator';
  return {
    slot,
    uid: row.device_id,
    deviceId: row.device_id,
    displayName: row.display_name,
    lang: sanitizeLang(row.lang),
    uiLocale: sanitizeLang(row.ui_locale),
    gender: sanitizeGender(row.gender),
    status: sanitizeStatus(row.status),
    voiceAutoPlay: row.voice_auto_play === 1,
    pushEnabled: row.push_enabled === 1,
    pushEndpoint: row.push_endpoint,
    pushP256dh: row.push_p256dh,
    pushAuth: row.push_auth,
    lastSeenAtMs: row.last_seen_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function mapMessageRow(row: MessageRow, room: RoomRow): WalkieMessage {
  const senderSlot: WalkieMemberSlot =
    row.sender_slot === 'partner' ? 'partner' : 'creator';
  const allowedUids = room.partner_device_id
    ? [room.creator_device_id, room.partner_device_id]
    : [room.creator_device_id];
  return {
    id: row.id,
    senderUid: row.sender_device_id,
    senderSlot,
    senderName: row.sender_name,
    roomCreatorUid: room.creator_device_id,
    roomPartnerUid: room.partner_device_id,
    allowedUids,
    sourceLang: sanitizeLang(row.source_lang),
    targetLang: sanitizeLang(row.target_lang),
    originalText: row.original_text,
    translatedText: row.translated_text,
    phonetic: row.phonetic,
    tone: sanitizeTone(row.tone),
    inputMode: row.input_mode === 'text' ? 'text' : 'voice',
    clientCreatedAtMs: row.client_created_at_ms,
  };
}

export class WalkieStoreError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'WalkieStoreError';
    this.status = status;
  }
}

export class WalkieStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS walkie_rooms (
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

      CREATE TABLE IF NOT EXISTS walkie_members (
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

      CREATE INDEX IF NOT EXISTS idx_walkie_members_token_hash
        ON walkie_members(token_hash);

      CREATE TABLE IF NOT EXISTS walkie_messages (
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
        FOREIGN KEY(room_code) REFERENCES walkie_rooms(room_code) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_walkie_messages_room_time
        ON walkie_messages(room_code, client_created_at_ms DESC);
    `);
  }

  ping(): boolean {
    if (this.closed) return false;
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as
        | { ok?: number }
        | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore close race
    }
  }

  private allocateRoomCode(): string {
    const check = this.db.prepare(
      'SELECT 1 FROM walkie_rooms WHERE room_code = ?'
    );
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const code = generateRoomCode();
      if (!check.get(code)) {
        return code;
      }
    }
    throw new WalkieStoreError(503, 'Could not allocate unique room code.');
  }

  private getRoomRow(roomCode: string): RoomRow | undefined {
    const clean = normalizeRoomCode(roomCode);
    if (!isValidRoomCode(clean)) return undefined;
    return this.db
      .prepare('SELECT * FROM walkie_rooms WHERE room_code = ?')
      .get(clean) as RoomRow | undefined;
  }

  createRoom(input: CreateWalkieRoomInput): WalkieRoomSnapshot & {
    slot: WalkieMemberSlot;
    memberToken: string;
    deviceId: string;
  } {
    const now = Date.now();
    const roomCode = this.allocateRoomCode();
    const deviceId = sanitizeDeviceId(input.deviceId);
    const displayName = clampString(input.displayName || 'You', 60) || 'You';
    const roomName = clampString(input.roomName || 'Couple Room', 60) || 'Couple Room';
    const lang = sanitizeLang(input.lang, 'en');
    const uiLocale = sanitizeLang(input.uiLocale, lang);
    const gender = sanitizeGender(input.gender, 'neutral');
    const tone = sanitizeTone(input.tone, 'couple');
    const partnerLanguage = sanitizePartnerLang(
      input.partnerLanguage,
      lang === 'et' ? 'et' : 'en'
    );
    const memberToken = createOpaqueMemberToken();
    const tokenHash = hashToken(memberToken);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO walkie_rooms (
             room_code, name, creator_device_id, partner_device_id,
             member_count, tone, partner_language,
             last_message_preview, last_message_sender_slot,
             created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, '', 1, ?, ?, '', '', ?, ?)`
        )
        .run(roomCode, roomName, deviceId, tone, partnerLanguage, now, now);

      this.db
        .prepare(
          `INSERT INTO walkie_members (
             room_code, slot, device_id, token_hash, display_name,
             lang, ui_locale, gender, status, voice_auto_play,
             push_enabled, push_endpoint, push_p256dh, push_auth,
             last_seen_at_ms, updated_at_ms
           ) VALUES (?, 'creator', ?, ?, ?, ?, ?, ?, 'online', 1, 0, '', '', '', ?, ?)`
        )
        .run(roomCode, deviceId, tokenHash, displayName, lang, uiLocale, gender, now, now);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const snapshot = this.getRoomSnapshot(roomCode);
    if (!snapshot) {
      throw new WalkieStoreError(500, 'Created room could not be loaded.');
    }
    return {
      ...snapshot,
      slot: 'creator',
      memberToken,
      deviceId,
    };
  }

  joinRoom(input: JoinWalkieRoomInput): WalkieRoomSnapshot & {
    slot: WalkieMemberSlot;
    memberToken: string;
    deviceId: string;
  } {
    const cleanCode = normalizeRoomCode(input.roomCode);
    if (!isValidRoomCode(cleanCode)) {
      throw new WalkieStoreError(400, 'Invalid 6-character room code.');
    }

    const now = Date.now();
    const deviceId = sanitizeDeviceId(input.deviceId);
    const displayName = clampString(input.displayName || 'Partner', 60) || 'Partner';
    const lang = sanitizeLang(input.lang, 'th');
    const uiLocale = sanitizeLang(input.uiLocale, lang);
    const gender = sanitizeGender(input.gender, 'neutral');

    // If caller presents a valid existing member token for this room, resume seamlessly
    if (input.memberToken?.trim()) {
      const verified = this.verifyMemberToken(input.memberToken);
      if (verified && verified.roomCode === cleanCode) {
        this.upsertMember({
          roomCode: cleanCode,
          slot: verified.slot,
          status: 'online',
        });
        const snap = this.getRoomSnapshot(cleanCode);
        if (snap) {
          return {
            ...snap,
            slot: verified.slot,
            memberToken: input.memberToken.trim(),
            deviceId: verified.deviceId,
          };
        }
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    let assignedSlot: WalkieMemberSlot;
    let memberToken: string;
    let effectiveDeviceId = deviceId;
    try {
      const room = this.db
        .prepare('SELECT * FROM walkie_rooms WHERE room_code = ?')
        .get(cleanCode) as RoomRow | undefined;

      if (!room) {
        throw new WalkieStoreError(404, 'Room not found. Double-check the 6-character code.');
      }

      if (room.partner_device_id && room.partner_device_id !== deviceId) {
        throw new WalkieStoreError(
          409,
          'This room already has two paired devices.'
        );
      }

      if (room.creator_device_id === deviceId && !room.partner_device_id) {
        // Second tab on same device without token: allocate a fresh partner device id only if needed
        effectiveDeviceId = generateDeviceId();
      }

      assignedSlot = 'partner';
      memberToken = createOpaqueMemberToken();
      const tokenHash = hashToken(memberToken);

      if (!room.partner_device_id) {
        this.db
          .prepare(
            `UPDATE walkie_rooms
             SET partner_device_id = ?, member_count = 2, updated_at_ms = ?
             WHERE room_code = ?`
          )
          .run(effectiveDeviceId, now, cleanCode);

        this.db
          .prepare(
            `INSERT INTO walkie_members (
               room_code, slot, device_id, token_hash, display_name,
               lang, ui_locale, gender, status, voice_auto_play,
               push_enabled, push_endpoint, push_p256dh, push_auth,
               last_seen_at_ms, updated_at_ms
             ) VALUES (?, 'partner', ?, ?, ?, ?, ?, ?, 'online', 1, 0, '', '', '', ?, ?)`
          )
          .run(
            cleanCode,
            effectiveDeviceId,
            tokenHash,
            displayName,
            lang,
            uiLocale,
            gender,
            now,
            now
          );
      } else {
        // Same partner device rejoining: rotate token cleanly
        this.db
          .prepare(
            `UPDATE walkie_members
             SET token_hash = ?, display_name = ?, lang = ?, ui_locale = ?,
                 gender = ?, status = 'online', last_seen_at_ms = ?, updated_at_ms = ?
             WHERE room_code = ? AND slot = 'partner'`
          )
          .run(tokenHash, displayName, lang, uiLocale, gender, now, now, cleanCode);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const snapshot = this.getRoomSnapshot(cleanCode);
    if (!snapshot) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    return {
      ...snapshot,
      slot: assignedSlot,
      memberToken,
      deviceId: effectiveDeviceId,
    };
  }

  verifyMemberToken(
    rawToken: string | null | undefined
  ): WalkieMemberAuthContext | null {
    if (typeof rawToken !== 'string') return null;
    const clean = rawToken.trim();
    if (clean.length < 16 || clean.length > 256) return null;
    const digest = hashToken(clean);
    const row = this.db
      .prepare(
        'SELECT room_code, slot, device_id FROM walkie_members WHERE token_hash = ?'
      )
      .get(digest) as
      | { room_code: string; slot: string; device_id: string }
      | undefined;
    if (!row) return null;
    return {
      roomCode: row.room_code,
      slot: row.slot === 'partner' ? 'partner' : 'creator',
      deviceId: row.device_id,
    };
  }

  getRoomSnapshot(roomCode: string): WalkieRoomSnapshot | null {
    const roomRow = this.getRoomRow(roomCode);
    if (!roomRow) return null;

    const memberRows = this.db
      .prepare('SELECT * FROM walkie_members WHERE room_code = ?')
      .all(roomRow.room_code) as unknown as MemberRow[];

    const members: Partial<Record<WalkieMemberSlot, WalkieRoomMember>> = {};
    for (const m of memberRows) {
      const mapped = mapMemberRow(m);
      members[mapped.slot] = mapped;
    }

    const messageRows = this.db
      .prepare(
        `SELECT * FROM walkie_messages
         WHERE room_code = ?
         ORDER BY client_created_at_ms ASC, id ASC
         LIMIT ?`
      )
      .all(roomRow.room_code, MAX_MESSAGES_PER_ROOM) as unknown as MessageRow[];

    return {
      room: mapRoomRow(roomRow),
      members,
      messages: messageRows.map((m) => mapMessageRow(m, roomRow)),
    };
  }

  updateRoomMeta(
    roomCode: string,
    patch: {
      name?: string;
      tone?: ToneRegister;
      partnerLanguage?: PartnerLanguage;
    }
  ): WalkieRoom {
    const existing = this.getRoomRow(roomCode);
    if (!existing) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    const now = Date.now();
    const nextName =
      typeof patch.name === 'string' && clampString(patch.name, 60)
        ? clampString(patch.name, 60)
        : existing.name;
    const nextTone = patch.tone
      ? sanitizeTone(patch.tone, sanitizeTone(existing.tone))
      : sanitizeTone(existing.tone);
    const nextPartnerLang = patch.partnerLanguage
      ? sanitizePartnerLang(
          patch.partnerLanguage,
          sanitizePartnerLang(existing.partner_language)
        )
      : sanitizePartnerLang(existing.partner_language);

    this.db
      .prepare(
        `UPDATE walkie_rooms
         SET name = ?, tone = ?, partner_language = ?, updated_at_ms = ?
         WHERE room_code = ?`
      )
      .run(nextName, nextTone, nextPartnerLang, now, existing.room_code);

    const updated = this.getRoomRow(existing.room_code);
    if (!updated) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    return mapRoomRow(updated);
  }

  upsertMember(input: UpsertMemberInput): WalkieRoomMember {
    const cleanCode = normalizeRoomCode(input.roomCode);
    const existing = this.db
      .prepare(
        'SELECT * FROM walkie_members WHERE room_code = ? AND slot = ?'
      )
      .get(cleanCode, input.slot) as MemberRow | undefined;

    if (!existing) {
      throw new WalkieStoreError(404, 'Room member slot not found.');
    }

    const now = Date.now();
    const nextDisplayName =
      typeof input.displayName === 'string' && clampString(input.displayName, 60)
        ? clampString(input.displayName, 60)
        : existing.display_name;
    const nextLang = input.lang
      ? sanitizeLang(input.lang, sanitizeLang(existing.lang))
      : sanitizeLang(existing.lang);
    const nextUiLocale = input.uiLocale
      ? sanitizeLang(input.uiLocale, sanitizeLang(existing.ui_locale))
      : sanitizeLang(existing.ui_locale);
    const nextGender = input.gender
      ? sanitizeGender(input.gender, sanitizeGender(existing.gender))
      : sanitizeGender(existing.gender);
    const nextStatus = input.status
      ? sanitizeStatus(input.status, sanitizeStatus(existing.status))
      : sanitizeStatus(existing.status);
    const nextAutoPlay =
      typeof input.voiceAutoPlay === 'boolean'
        ? input.voiceAutoPlay
          ? 1
          : 0
        : existing.voice_auto_play;

    let nextPushEnabled = existing.push_enabled;
    let nextPushEndpoint = existing.push_endpoint;
    let nextPushP256dh = existing.push_p256dh;
    let nextPushAuth = existing.push_auth;

    if (typeof input.pushEnabled === 'boolean') {
      if (!input.pushEnabled) {
        nextPushEnabled = 0;
        nextPushEndpoint = '';
        nextPushP256dh = '';
        nextPushAuth = '';
      } else if (typeof input.pushEndpoint === 'string') {
        const safeEndpoint = normalizeAllowedPushEndpoint(input.pushEndpoint);
        const safeP256dh = clampString(input.pushP256dh || '', 256);
        const safeAuth = clampString(input.pushAuth || '', 128);
        if (safeEndpoint && safeP256dh && safeAuth) {
          nextPushEnabled = 1;
          nextPushEndpoint = safeEndpoint;
          nextPushP256dh = safeP256dh;
          nextPushAuth = safeAuth;
        }
      }
    }

    this.db
      .prepare(
        `UPDATE walkie_members
         SET display_name = ?, lang = ?, ui_locale = ?, gender = ?,
             status = ?, voice_auto_play = ?,
             push_enabled = ?, push_endpoint = ?, push_p256dh = ?, push_auth = ?,
             last_seen_at_ms = ?, updated_at_ms = ?
         WHERE room_code = ? AND slot = ?`
      )
      .run(
        nextDisplayName,
        nextLang,
        nextUiLocale,
        nextGender,
        nextStatus,
        nextAutoPlay,
        nextPushEnabled,
        nextPushEndpoint,
        nextPushP256dh,
        nextPushAuth,
        now,
        now,
        cleanCode,
        input.slot
      );

    const updated = this.db
      .prepare(
        'SELECT * FROM walkie_members WHERE room_code = ? AND slot = ?'
      )
      .get(cleanCode, input.slot) as MemberRow | undefined;

    if (!updated) {
      throw new WalkieStoreError(404, 'Room member slot not found.');
    }
    return mapMemberRow(updated);
  }

  createMessage(input: CreateWalkieMessageInput): {
    message: WalkieMessage;
    room: WalkieRoom;
  } {
    const room = this.getRoomRow(input.roomCode);
    if (!room) {
      throw new WalkieStoreError(404, 'Room not found.');
    }

    const originalText = clampString(input.originalText, 2000);
    const translatedText = clampString(input.translatedText, 2000);
    if (!originalText || !translatedText) {
      throw new WalkieStoreError(400, 'Message original and translated text are required.');
    }

    const now = Date.now();
    const clientCreatedAtMs =
      typeof input.clientCreatedAtMs === 'number' &&
      Number.isFinite(input.clientCreatedAtMs) &&
      input.clientCreatedAtMs > 0
        ? Math.floor(input.clientCreatedAtMs)
        : now;
    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    const id =
      rawId && /^[a-zA-Z0-9_-]{1,128}$/.test(rawId)
        ? rawId
        : createReverseChronoMessageId(clientCreatedAtMs);
    const senderName = clampString(input.senderName || 'Khuu', 60) || 'Khuu';
    const phonetic = clampString(input.phonetic || '', 1000);
    const sourceLang = sanitizeLang(input.sourceLang, 'en');
    const targetLang = sanitizeLang(input.targetLang, sourceLang === 'th' ? 'en' : 'th');
    const tone = sanitizeTone(input.tone, sanitizeTone(room.tone));
    const inputMode = input.inputMode === 'text' ? 'text' : 'voice';
    const preview = clampString(translatedText, 240);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO walkie_messages (
             id, room_code, sender_slot, sender_device_id, sender_name,
             source_lang, target_lang, original_text, translated_text,
             phonetic, tone, input_mode, client_created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          room.room_code,
          input.senderSlot,
          input.senderDeviceId,
          senderName,
          sourceLang,
          targetLang,
          originalText,
          translatedText,
          phonetic,
          tone,
          inputMode,
          clientCreatedAtMs,
          now
        );

      this.db
        .prepare(
          `UPDATE walkie_rooms
           SET last_message_preview = ?, last_message_sender_slot = ?, updated_at_ms = ?
           WHERE room_code = ?`
        )
        .run(preview, input.senderSlot, now, room.room_code);

      // Keep message history bounded at MAX_MESSAGES_PER_ROOM
      this.db
        .prepare(
          `DELETE FROM walkie_messages
           WHERE room_code = ? AND id NOT IN (
             SELECT id FROM walkie_messages
             WHERE room_code = ?
             ORDER BY client_created_at_ms DESC, id DESC
             LIMIT ?
           )`
        )
        .run(room.room_code, room.room_code, MAX_MESSAGES_PER_ROOM);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const updatedRoom = this.getRoomRow(room.room_code);
    const msgRow = this.db
      .prepare('SELECT * FROM walkie_messages WHERE id = ? AND room_code = ?')
      .get(id, room.room_code) as MessageRow | undefined;

    if (!updatedRoom || !msgRow) {
      throw new WalkieStoreError(500, 'Failed to load persisted walkie message.');
    }

    return {
      message: mapMessageRow(msgRow, updatedRoom),
      room: mapRoomRow(updatedRoom),
    };
  }

  correctMessage(input: CorrectWalkieMessageInput): WalkieMessage {
    const room = this.getRoomRow(input.roomCode);
    if (!room) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    const existing = this.db
      .prepare('SELECT * FROM walkie_messages WHERE id = ? AND room_code = ?')
      .get(input.messageId, room.room_code) as MessageRow | undefined;
    if (!existing) {
      throw new WalkieStoreError(404, 'Message not found.');
    }
    if (existing.sender_slot !== input.senderSlot) {
      throw new WalkieStoreError(403, 'Only the message author can correct it.');
    }

    const originalText = clampString(input.originalText, 2000);
    const translatedText = clampString(input.translatedText, 2000);
    if (!originalText || !translatedText) {
      throw new WalkieStoreError(400, 'Corrected original and translated text are required.');
    }
    const phonetic = clampString(input.phonetic || '', 1000);
    const now = Date.now();

    this.db
      .prepare(
        `UPDATE walkie_messages
         SET original_text = ?, translated_text = ?, phonetic = ?, updated_at_ms = ?
         WHERE id = ? AND room_code = ?`
      )
      .run(originalText, translatedText, phonetic, now, existing.id, room.room_code);

    const updated = this.db
      .prepare('SELECT * FROM walkie_messages WHERE id = ? AND room_code = ?')
      .get(existing.id, room.room_code) as MessageRow | undefined;
    if (!updated) {
      throw new WalkieStoreError(404, 'Message not found.');
    }
    return mapMessageRow(updated, room);
  }

  clearMessages(roomCode: string): void {
    const room = this.getRoomRow(roomCode);
    if (!room) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('DELETE FROM walkie_messages WHERE room_code = ?')
        .run(room.room_code);
      this.db
        .prepare(
          `UPDATE walkie_rooms
           SET last_message_preview = '', last_message_sender_slot = '', updated_at_ms = ?
           WHERE room_code = ?`
        )
        .run(now, room.room_code);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteRoom(roomCode: string, slot: WalkieMemberSlot): void {
    if (slot !== 'creator') {
      throw new WalkieStoreError(403, 'Only the room creator can delete a room.');
    }
    const clean = normalizeRoomCode(roomCode);
    this.db.prepare('DELETE FROM walkie_rooms WHERE room_code = ?').run(clean);
  }
}
