import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from './shared/types/translator.ts';
import type {
  WalkieMemberSlot,
  WalkieMemberStatus,
  WalkieMessage,
  WalkieRoom,
  WalkieRoomMember,
} from './shared/types/walkie.ts';
import {
  clampString,
  createReverseChronoMessageId,
  generateDeviceId,
  generateRoomCode,
  isValidDeviceId,
  isValidRoomCode,
  normalizeRoomCode,
} from './shared/utils/walkieLogic.ts';

const MAX_CLIENT_CLOCK_PAST_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Session policy defaults. Every value is intentionally env-overridable and
 * clamped by `resolveWalkiePolicyConfig`; policy cleanup never prompts and never
 * requires operator interaction.
 */
export const DEFAULT_WALKIE_ROOM_IDLE_TTL_MS = 0;
export const DEFAULT_WALKIE_ROOM_MAX_LIFETIME_MS = 0;
export const DEFAULT_WALKIE_MAX_MESSAGES_PER_ROOM = 2_000;
export const DEFAULT_WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS = 150_000;

export interface WalkiePolicyConfig {
  /** Evict rooms whose latest room/member activity is older than this TTL. */
  roomIdleTtlMs: number;
  /** Hard upper bound on room age regardless of activity. */
  roomMaxLifetimeMs: number;
  /** Maximum number of messages retained per room (oldest pruned first). */
  maxMessagesPerRoom: number;
  /** Non-offline members whose last heartbeat is older than this become offline. */
  participantHeartbeatTimeoutMs: number;
}

export const DEFAULT_WALKIE_POLICY_CONFIG: Readonly<WalkiePolicyConfig> = {
  roomIdleTtlMs: DEFAULT_WALKIE_ROOM_IDLE_TTL_MS,
  roomMaxLifetimeMs: DEFAULT_WALKIE_ROOM_MAX_LIFETIME_MS,
  maxMessagesPerRoom: DEFAULT_WALKIE_MAX_MESSAGES_PER_ROOM,
  participantHeartbeatTimeoutMs:
    DEFAULT_WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS,
};

type PolicyEnv = Record<string, string | undefined>;

const POLICY_ENV_BOUNDS = {
  roomIdleTtlMs: { min: 0, max: 30 * DAY_MS },
  roomMaxLifetimeMs: { min: 0, max: 90 * DAY_MS },
  maxMessagesPerRoom: { min: 1, max: 10_000 },
  participantHeartbeatTimeoutMs: { min: 60_000, max: DAY_MS },
} as const;

function parseBoundedIntEnv(
  raw: string | undefined,
  fallback: number,
  bounds: { min: number; max: number }
): number {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(bounds.min, Math.min(bounds.max, Math.floor(parsed)));
}

function sanitizePolicyOverride(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Resolves typed Walkie session policy from environment variables. Invalid
 * values fall back to safe defaults; numeric out-of-range values are clamped.
 *
 * - WALKIE_ROOM_IDLE_TTL_MS (default 0 = disabled, clamp 0..30d; alias WALKIE_ROOM_TTL_MS)
 * - WALKIE_ROOM_MAX_LIFETIME_MS (default 0 = disabled, clamp 0..90d)
 * - WALKIE_MAX_MESSAGES_PER_ROOM (default 2000, clamp 1..10000)
 * - WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS (default 150s, clamp 1m..24h)
 */
export function resolveWalkiePolicyConfig(
  env: PolicyEnv = process.env
): WalkiePolicyConfig {
  return {
    roomIdleTtlMs: parseBoundedIntEnv(
      env.WALKIE_ROOM_IDLE_TTL_MS ?? env.WALKIE_ROOM_TTL_MS,
      DEFAULT_WALKIE_POLICY_CONFIG.roomIdleTtlMs,
      POLICY_ENV_BOUNDS.roomIdleTtlMs
    ),
    roomMaxLifetimeMs: parseBoundedIntEnv(
      env.WALKIE_ROOM_MAX_LIFETIME_MS,
      DEFAULT_WALKIE_POLICY_CONFIG.roomMaxLifetimeMs,
      POLICY_ENV_BOUNDS.roomMaxLifetimeMs
    ),
    maxMessagesPerRoom: parseBoundedIntEnv(
      env.WALKIE_MAX_MESSAGES_PER_ROOM,
      DEFAULT_WALKIE_POLICY_CONFIG.maxMessagesPerRoom,
      POLICY_ENV_BOUNDS.maxMessagesPerRoom
    ),
    participantHeartbeatTimeoutMs: parseBoundedIntEnv(
      env.WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS,
      DEFAULT_WALKIE_POLICY_CONFIG.participantHeartbeatTimeoutMs,
      POLICY_ENV_BOUNDS.participantHeartbeatTimeoutMs
    ),
  };
}

export interface WalkieStoreOptions {
  /** Explicit policy override for tests/embedding; when supplied, env is ignored. */
  policy?: Partial<WalkiePolicyConfig>;
  /** Environment source used when `policy` is not supplied (defaults to process.env). */
  env?: PolicyEnv;
  /** Injectable clock (epoch ms) for deterministic governance tests. */
  now?: () => number;
}

export interface WalkieExpiredPresence {
  roomCode: string;
  member: WalkieRoomMember;
}

export interface WalkieCleanupOptions {
  nowMs?: number;
  roomIdleTtlMs?: number;
  roomMaxLifetimeMs?: number;
  participantHeartbeatTimeoutMs?: number;
}

export interface WalkieCleanupReport {
  deletedRoomCodes: string[];
  expiredPresence: WalkieExpiredPresence[];
}

export interface RotatedWalkieMemberToken {
  roomCode: string;
  slot: WalkieMemberSlot;
  deviceId: string;
  memberToken: string;
}

// BE-7 deferred: SQLite access currently runs synchronously on the event loop.
// Offloading DatabaseSync to a dedicated worker_threads worker while preserving
// the synchronous WalkieStore/WalkieHub API is tracked as a follow-up; keep
// store methods small and avoid wrapping multi-statement operations differently.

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
  push_enabled?: number;
  last_seen_at_ms: number;
  updated_at_ms: number;
  token_revoked_at_ms?: number;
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
  server_created_at_ms: number;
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
    // Web Push is PWA-only and no longer supported by the server; keep the
    // contract field for wire compatibility with existing clients/fixtures.
    pushEnabled: false,
    lastSeenAtMs: row.last_seen_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/**
 * Returns the client-facing member view. Web Push credentials are no longer
 * stored or serialized; legacy DB columns remain untouched for compatibility.
 */
function toPublicMember(member: WalkieRoomMember): WalkieRoomMember {
  return {
    slot: member.slot,
    uid: member.uid,
    deviceId: member.deviceId,
    displayName: member.displayName,
    lang: member.lang,
    uiLocale: member.uiLocale,
    gender: member.gender,
    status: member.status,
    voiceAutoPlay: member.voiceAutoPlay,
    pushEnabled: member.pushEnabled,
    lastSeenAtMs: member.lastSeenAtMs,
    updatedAtMs: member.updatedAtMs,
  };
}

function clampClientCreatedAtMs(raw: unknown, serverNow: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return serverNow;
  }
  const floor = Math.floor(raw);
  const earliest = serverNow - MAX_CLIENT_CLOCK_PAST_MS;
  return Math.max(earliest, Math.min(serverNow, floor));
}

function mapMessageRow(row: MessageRow, room: RoomRow): WalkieMessage {
  const senderSlot: WalkieMemberSlot =
    row.sender_slot === 'partner' ? 'partner' : 'creator';
  const allowedUids = room.partner_device_id
    ? [room.creator_device_id, room.partner_device_id]
    : [room.creator_device_id];
  const serverCreatedAtMs =
    row.server_created_at_ms > 0
      ? row.server_created_at_ms
      : row.client_created_at_ms;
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
    serverCreatedAtMs,
  };
}

function tableHasColumn(
  db: DatabaseSync,
  table: string,
  column: string
): boolean {
  const rows = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name?: unknown }>;
  return rows.some((row) => row.name === column);
}

const SCHEMA_MIGRATIONS: Array<(db: DatabaseSync) => void> = [
  (db) => {
    db.exec(`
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
  },
  (db) => {
    // Additive migration: authoritative server timestamp for ordering/pruning.
    // Existing rows remain untouched (server_created_at_ms = 0) and queries fall
    // back to client_created_at_ms only for legacy rows.
    if (!tableHasColumn(db, 'walkie_messages', 'server_created_at_ms')) {
      db.exec(
        'ALTER TABLE walkie_messages ADD COLUMN server_created_at_ms INTEGER NOT NULL DEFAULT 0'
      );
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_walkie_messages_room_server_time
        ON walkie_messages(room_code, server_created_at_ms DESC, id DESC);
    `);
  },
  (db) => {
    // Additive migration: token revocation audit timestamp + cleanup indexes.
    // Legacy members default to 0 (active) and old DB files upgrade in place.
    if (!tableHasColumn(db, 'walkie_members', 'token_revoked_at_ms')) {
      db.exec(
        'ALTER TABLE walkie_members ADD COLUMN token_revoked_at_ms INTEGER NOT NULL DEFAULT 0'
      );
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_walkie_rooms_updated_at
        ON walkie_rooms(updated_at_ms);
      CREATE INDEX IF NOT EXISTS idx_walkie_rooms_created_at
        ON walkie_rooms(created_at_ms);
    `);
  },
];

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
  private readonly policy: WalkiePolicyConfig;
  private readonly nowFn: () => number;
  private closed = false;

  constructor(dbPath: string, options?: WalkieStoreOptions) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.policy = this.resolveStorePolicy(options);
    this.nowFn = options?.now ?? Date.now;
    this.runMigrations();
  }

  private resolveStorePolicy(options?: WalkieStoreOptions): WalkiePolicyConfig {
    if (options?.policy) {
      const overrides = options.policy;
      const defaults = DEFAULT_WALKIE_POLICY_CONFIG;
      return {
        roomIdleTtlMs: sanitizePolicyOverride(
          overrides.roomIdleTtlMs,
          defaults.roomIdleTtlMs,
          0,
          365 * DAY_MS
        ),
        roomMaxLifetimeMs: sanitizePolicyOverride(
          overrides.roomMaxLifetimeMs,
          defaults.roomMaxLifetimeMs,
          0,
          365 * DAY_MS
        ),
        maxMessagesPerRoom: sanitizePolicyOverride(
          overrides.maxMessagesPerRoom,
          defaults.maxMessagesPerRoom,
          1,
          10_000
        ),
        participantHeartbeatTimeoutMs: sanitizePolicyOverride(
          overrides.participantHeartbeatTimeoutMs,
          defaults.participantHeartbeatTimeoutMs,
          1,
          365 * DAY_MS
        ),
      };
    }
    return resolveWalkiePolicyConfig(options?.env ?? process.env);
  }

  private now(): number {
    const value = this.nowFn();
    return Number.isFinite(value) ? Math.floor(value) : Date.now();
  }

  getPolicy(): Readonly<WalkiePolicyConfig> {
    return { ...this.policy };
  }

  /**
   * Ordered additive migrations tracked via PRAGMA user_version. Each migration
   * runs in its own write transaction and bumps user_version only on success.
   */
  private runMigrations(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as
      | { user_version?: number }
      | undefined;
    const current =
      typeof row?.user_version === 'number' && Number.isFinite(row.user_version)
        ? row.user_version
        : 0;
    for (
      let version = current;
      version < SCHEMA_MIGRATIONS.length;
      version += 1
    ) {
      const migration = SCHEMA_MIGRATIONS[version];
      if (!migration) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        migration(this.db);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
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

  /**
   * Read-only count of persisted Walkie rooms, used for the
   * `khuu_walkie_active_rooms` Prometheus gauge.
   */
  countRooms(): number {
    if (this.closed) return 0;
    try {
      const row = this.db
        .prepare('SELECT COUNT(*) AS count FROM walkie_rooms')
        .get() as { count?: number | bigint } | undefined;
      const raw = row?.count;
      const numeric = typeof raw === 'bigint' ? Number(raw) : raw;
      if (
        typeof numeric !== 'number' ||
        !Number.isFinite(numeric) ||
        numeric <= 0
      ) {
        return 0;
      }
      return Math.min(Math.floor(numeric), Number.MAX_SAFE_INTEGER);
    } catch {
      return 0;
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
    const now = this.now();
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
             last_seen_at_ms, updated_at_ms
           ) VALUES (?, 'creator', ?, ?, ?, ?, ?, ?, 'online', 1, ?, ?)`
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

    const now = this.now();
    const deviceId = sanitizeDeviceId(input.deviceId);
    const displayName = clampString(input.displayName || 'Partner', 60) || 'Partner';
    const lang = sanitizeLang(input.lang, 'th');
    const uiLocale = sanitizeLang(input.uiLocale, lang);
    const gender = sanitizeGender(input.gender, 'neutral');

    // If caller presents a valid existing member token for this room, resume seamlessly.
    // Never rotate an already-valid token: a dropped HTTP response or concurrent join
    // must be able to replay the same token idempotently instead of locking out the
    // partner behind an already-paired 409. deviceId alone is never proof of ownership.
    if (input.memberToken?.trim()) {
      const verified = this.verifyMemberToken(input.memberToken);
      if (verified && verified.roomCode === cleanCode) {
        const memberToken = input.memberToken.trim();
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
            memberToken,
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

      if (room.partner_device_id) {
        // Already paired: never rotate/overwrite the partner token based on deviceId alone.
        throw new WalkieStoreError(
          409,
          'This room already has two paired devices.'
        );
      }

      if (room.creator_device_id === deviceId) {
        // Second tab on same device without token: allocate a fresh partner device id
        effectiveDeviceId = generateDeviceId();
      }

      assignedSlot = 'partner';
      memberToken = createOpaqueMemberToken();
      const tokenHash = hashToken(memberToken);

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
             last_seen_at_ms, updated_at_ms
           ) VALUES (?, 'partner', ?, ?, ?, ?, ?, ?, 'online', 1, ?, ?)
           ON CONFLICT(room_code, slot) DO UPDATE SET
             device_id = excluded.device_id,
             token_hash = excluded.token_hash,
             display_name = excluded.display_name,
             lang = excluded.lang,
             ui_locale = excluded.ui_locale,
             gender = excluded.gender,
             status = 'online',
             voice_auto_play = 1,
             last_seen_at_ms = excluded.last_seen_at_ms,
             updated_at_ms = excluded.updated_at_ms,
             token_revoked_at_ms = 0`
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
        `SELECT room_code, slot, device_id FROM walkie_members
         WHERE token_hash = ? AND token_revoked_at_ms = 0`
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

    // Presence expiry is handled by periodic cleanup / explicit expireStalePresence()
    // calls rather than writing to SQLite on every read.
    const memberRows = this.db
      .prepare('SELECT * FROM walkie_members WHERE room_code = ?')
      .all(roomRow.room_code) as unknown as MemberRow[];

    const members: Partial<Record<WalkieMemberSlot, WalkieRoomMember>> = {};
    for (const m of memberRows) {
      const mapped = toPublicMember(mapMemberRow(m));
      members[mapped.slot] = mapped;
    }

    const messageRows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM walkie_messages
           WHERE room_code = ?
           ORDER BY CASE WHEN server_created_at_ms > 0
                         THEN server_created_at_ms
                         ELSE client_created_at_ms END DESC,
                    id DESC
           LIMIT ?
         )
         ORDER BY CASE WHEN server_created_at_ms > 0
                       THEN server_created_at_ms
                       ELSE client_created_at_ms END ASC,
                  id ASC`
      )
      .all(
        roomRow.room_code,
        this.policy.maxMessagesPerRoom
      ) as unknown as MessageRow[];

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
    const now = this.now();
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

    const now = this.now();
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

    this.db
      .prepare(
        `UPDATE walkie_members
         SET display_name = ?, lang = ?, ui_locale = ?, gender = ?,
             status = ?, voice_auto_play = ?,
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
    return toPublicMember(mapMemberRow(updated));
  }

  createMessage(input: CreateWalkieMessageInput): {
    message: WalkieMessage;
    room: WalkieRoom;
    replayed: boolean;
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

    const now = this.now();
    // Server time is authoritative for ordering and pruning. Client timestamps are
    // kept only as a clamped display field and can never influence retention order.
    const serverCreatedAtMs = now;
    const clientCreatedAtMs = clampClientCreatedAtMs(
      input.clientCreatedAtMs,
      serverCreatedAtMs
    );
    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    const id =
      rawId && /^[a-zA-Z0-9_-]{1,128}$/.test(rawId)
        ? rawId
        : createReverseChronoMessageId(serverCreatedAtMs);
    const senderDeviceId =
      typeof input.senderDeviceId === 'string'
        ? input.senderDeviceId.trim()
        : '';
    const senderName = clampString(input.senderName || 'Khuu', 60) || 'Khuu';
    const phonetic = clampString(input.phonetic || '', 1000);
    const sourceLang = sanitizeLang(input.sourceLang, 'en');
    const targetLang = sanitizeLang(input.targetLang, sourceLang === 'th' ? 'en' : 'th');
    const tone = sanitizeTone(input.tone, sanitizeTone(room.tone));
    const inputMode = input.inputMode === 'text' ? 'text' : 'voice';
    const preview = clampString(translatedText, 240);

    let replayed = false;
    let replayedRow: MessageRow | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const collision = this.db
        .prepare('SELECT * FROM walkie_messages WHERE id = ?')
        .get(id) as MessageRow | undefined;
      if (collision) {
        const sameSenderIdentity =
          collision.room_code === room.room_code &&
          collision.sender_slot === input.senderSlot &&
          (senderDeviceId === '' ||
            collision.sender_device_id === senderDeviceId);
        if (!sameSenderIdentity) {
          throw new WalkieStoreError(
            409,
            'Message ID already exists. Retry with a new message ID.'
          );
        }
        // Idempotent replay: same room + sender retry after a lost HTTP
        // response. Do not insert a duplicate or mutate room metadata.
        replayed = true;
        replayedRow = collision;
        this.db.exec('COMMIT');
      } else {
        this.db
          .prepare(
            `INSERT INTO walkie_messages (
               id, room_code, sender_slot, sender_device_id, sender_name,
               source_lang, target_lang, original_text, translated_text,
               phonetic, tone, input_mode, client_created_at_ms,
               server_created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            room.room_code,
            input.senderSlot,
            senderDeviceId,
            senderName,
            sourceLang,
            targetLang,
            originalText,
            translatedText,
            phonetic,
            tone,
            inputMode,
            clientCreatedAtMs,
            serverCreatedAtMs,
            now
          );

        this.db
          .prepare(
            `UPDATE walkie_rooms
             SET last_message_preview = ?, last_message_sender_slot = ?, updated_at_ms = ?
             WHERE room_code = ?`
          )
          .run(preview, input.senderSlot, now, room.room_code);

        // Keep message history bounded at the configured per-room policy limit.
        this.db
          .prepare(
            `DELETE FROM walkie_messages
             WHERE room_code = ? AND id NOT IN (
               SELECT id FROM walkie_messages
               WHERE room_code = ?
               ORDER BY CASE WHEN server_created_at_ms > 0
                             THEN server_created_at_ms
                             ELSE client_created_at_ms END DESC,
                        id DESC
               LIMIT ?
             )`
          )
          .run(room.room_code, room.room_code, this.policy.maxMessagesPerRoom);

        this.db.exec('COMMIT');
      }
    } catch (err) {
      this.db.exec('ROLLBACK');
      if (err instanceof WalkieStoreError) throw err;
      const message = err instanceof Error ? err.message : '';
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(message)) {
        throw new WalkieStoreError(
          409,
          'Message ID already exists. Retry with a new message ID.'
        );
      }
      throw err;
    }

    const updatedRoom = this.getRoomRow(room.room_code);
    if (!updatedRoom) {
      throw new WalkieStoreError(500, 'Failed to load persisted walkie message.');
    }

    if (replayed && replayedRow) {
      return {
        message: mapMessageRow(replayedRow, updatedRoom),
        room: mapRoomRow(updatedRoom),
        replayed: true,
      };
    }

    const msgRow = this.db
      .prepare('SELECT * FROM walkie_messages WHERE id = ? AND room_code = ?')
      .get(id, room.room_code) as MessageRow | undefined;

    if (!msgRow) {
      throw new WalkieStoreError(500, 'Failed to load persisted walkie message.');
    }

    return {
      message: mapMessageRow(msgRow, updatedRoom),
      room: mapRoomRow(updatedRoom),
      replayed: false,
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
    const now = this.now();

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
    const now = this.now();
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
    const room = this.getRoomRow(roomCode);
    if (!room) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    this.db
      .prepare('DELETE FROM walkie_rooms WHERE room_code = ?')
      .run(room.room_code);
  }

  /**
   * Refreshes a connected member's heartbeat timestamp without changing status.
   * Called from WebSocket ping/pong and message handling.
   */
  touchMemberPresence(
    roomCode: string,
    slot: WalkieMemberSlot,
    nowMs: number = this.now()
  ): boolean {
    const cleanCode = normalizeRoomCode(roomCode);
    if (!isValidRoomCode(cleanCode)) return false;
    if (slot !== 'creator' && slot !== 'partner') return false;
    const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : this.now();
    const result = this.db
      .prepare(
        `UPDATE walkie_members
         SET last_seen_at_ms = ?, updated_at_ms = ?
         WHERE room_code = ? AND slot = ?`
      )
      .run(now, now, cleanCode, slot);
    return Number(result.changes) > 0;
  }

  /**
   * Marks non-offline members whose heartbeat is older than the configured
   * timeout as offline. Returns the affected members for bridge broadcasts.
   */
  expireStalePresence(
    nowMs: number = this.now(),
    options?: { participantHeartbeatTimeoutMs?: number }
  ): WalkieExpiredPresence[] {
    const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : this.now();
    const timeout =
      typeof options?.participantHeartbeatTimeoutMs === 'number' &&
      Number.isFinite(options.participantHeartbeatTimeoutMs) &&
      options.participantHeartbeatTimeoutMs > 0
        ? Math.floor(options.participantHeartbeatTimeoutMs)
        : this.policy.participantHeartbeatTimeoutMs;
    if (timeout <= 0) return [];
    const cutoff = now - timeout;
    if (!Number.isFinite(cutoff)) return [];

    const staleRows = this.db
      .prepare(
        `SELECT * FROM walkie_members
         WHERE status != 'offline' AND last_seen_at_ms <= ?`
      )
      .all(cutoff) as unknown as MemberRow[];
    if (staleRows.length === 0) return [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const update = this.db.prepare(
        `UPDATE walkie_members
         SET status = 'offline', updated_at_ms = ?
         WHERE room_code = ? AND slot = ?
           AND status != 'offline' AND last_seen_at_ms <= ?`
      );
      for (const row of staleRows) {
        update.run(now, row.room_code, row.slot, cutoff);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return staleRows.map((row) => {
      const updated: MemberRow = {
        ...row,
        status: 'offline',
        updated_at_ms: now,
      };
      return {
        roomCode: row.room_code,
        member: toPublicMember(mapMemberRow(updated)),
      };
    });
  }

  /**
   * Rotates the member token for a slot. The previous token stops verifying
   * immediately. Callers must authenticate the current token first.
   */
  rotateMemberToken(
    roomCode: string,
    slot: WalkieMemberSlot,
    nowMs: number = this.now()
  ): RotatedWalkieMemberToken {
    const room = this.getRoomRow(roomCode);
    if (!room) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    const existing = this.db
      .prepare(
        'SELECT * FROM walkie_members WHERE room_code = ? AND slot = ?'
      )
      .get(room.room_code, slot) as MemberRow | undefined;
    if (!existing) {
      throw new WalkieStoreError(404, 'Room member slot not found.');
    }
    const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : this.now();
    const memberToken = createOpaqueMemberToken();
    this.db
      .prepare(
        `UPDATE walkie_members
         SET token_hash = ?, token_revoked_at_ms = 0, updated_at_ms = ?
         WHERE room_code = ? AND slot = ?`
      )
      .run(hashToken(memberToken), now, room.room_code, slot);
    return {
      roomCode: room.room_code,
      slot,
      deviceId: existing.device_id,
      memberToken,
    };
  }

  /**
   * Revokes the member token for a slot. The old token no longer verifies and
   * the member is marked offline. Revoking the partner also unpairs the room
   * (clearing partner_device_id and decrementing member_count) so the partner
   * can cleanly re-pair instead of hitting a permanent 409.
   */
  revokeMemberToken(
    roomCode: string,
    slot: WalkieMemberSlot,
    nowMs: number = this.now()
  ): WalkieRoomMember {
    const room = this.getRoomRow(roomCode);
    if (!room) {
      throw new WalkieStoreError(404, 'Room not found.');
    }
    const existing = this.db
      .prepare(
        'SELECT * FROM walkie_members WHERE room_code = ? AND slot = ?'
      )
      .get(room.room_code, slot) as MemberRow | undefined;
    if (!existing) {
      throw new WalkieStoreError(404, 'Room member slot not found.');
    }
    const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : this.now();
    const revokedSentinel = `revoked:${crypto.randomBytes(16).toString('hex')}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE walkie_members
           SET token_hash = ?, token_revoked_at_ms = ?, status = 'offline',
               updated_at_ms = ?
           WHERE room_code = ? AND slot = ?`
        )
        .run(revokedSentinel, now, now, room.room_code, slot);
      if (slot === 'partner') {
        this.db
          .prepare(
            `UPDATE walkie_rooms
             SET partner_device_id = '', member_count = 1, updated_at_ms = ?
             WHERE room_code = ?`
          )
          .run(now, room.room_code);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    const updatedRow = this.db
      .prepare(
        'SELECT * FROM walkie_members WHERE room_code = ? AND slot = ?'
      )
      .get(room.room_code, slot) as MemberRow | undefined;
    if (!updatedRow) {
      throw new WalkieStoreError(404, 'Room member slot not found.');
    }
    return toPublicMember(mapMemberRow(updatedRow));
  }

  /**
   * Runs all session-governance maintenance for a point in time:
   * - expires stale online/speaking/translating presence to offline;
   * - deletes rooms past max lifetime or idle TTL while honoring recent
   *   participant heartbeat activity for idle eviction.
   */
  cleanupExpiredRooms(
    options: WalkieCleanupOptions = {}
  ): WalkieCleanupReport {
    const now =
      typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
        ? Math.floor(options.nowMs)
        : this.now();
    const idleTtlMs =
      typeof options.roomIdleTtlMs === 'number' &&
      Number.isFinite(options.roomIdleTtlMs) &&
      options.roomIdleTtlMs >= 0
        ? Math.floor(options.roomIdleTtlMs)
        : this.policy.roomIdleTtlMs;
    const maxLifetimeMs =
      typeof options.roomMaxLifetimeMs === 'number' &&
      Number.isFinite(options.roomMaxLifetimeMs) &&
      options.roomMaxLifetimeMs >= 0
        ? Math.floor(options.roomMaxLifetimeMs)
        : this.policy.roomMaxLifetimeMs;
    const heartbeatTimeoutMs =
      typeof options.participantHeartbeatTimeoutMs === 'number' &&
      Number.isFinite(options.participantHeartbeatTimeoutMs) &&
      options.participantHeartbeatTimeoutMs > 0
        ? Math.floor(options.participantHeartbeatTimeoutMs)
        : this.policy.participantHeartbeatTimeoutMs;

    const expiredPresenceAll = this.expireStalePresence(now, {
      participantHeartbeatTimeoutMs: heartbeatTimeoutMs,
    });
    const deletedRoomCodes = this.deleteExpiredRooms(
      now,
      idleTtlMs,
      maxLifetimeMs,
      heartbeatTimeoutMs
    );
    const deletedSet = new Set(deletedRoomCodes);
    return {
      deletedRoomCodes,
      expiredPresence: expiredPresenceAll.filter(
        (entry) => !deletedSet.has(entry.roomCode)
      ),
    };
  }

  private deleteExpiredRooms(
    now: number,
    idleTtlMs: number,
    maxLifetimeMs: number,
    heartbeatTimeoutMs: number
  ): string[] {
    const rooms = this.db
      .prepare('SELECT room_code, created_at_ms, updated_at_ms FROM walkie_rooms')
      .all() as Array<{
      room_code: string;
      created_at_ms: number;
      updated_at_ms: number;
    }>;
    if (rooms.length === 0) return [];

    const memberRows = this.db
      .prepare(
        `SELECT room_code, slot, last_seen_at_ms
         FROM walkie_members`
      )
      .all() as Array<{
      room_code: string;
      slot: string;
      last_seen_at_ms: number;
    }>;
    type MemberActivity = { lastActivityMs: number; freshHeartbeat: boolean };
    const activityByRoom = new Map<string, MemberActivity>();
    const heartbeatCutoff = now - heartbeatTimeoutMs;
    for (const member of memberRows) {
      const lastSeen =
        Number.isFinite(member.last_seen_at_ms) && member.last_seen_at_ms > 0
          ? member.last_seen_at_ms
          : 0;
      const previous = activityByRoom.get(member.room_code) ?? {
        lastActivityMs: 0,
        freshHeartbeat: false,
      };
      // Member heartbeat timestamps are the source of truth; presence-expiry
      // status updates must not count as fresh room activity.
      previous.lastActivityMs = Math.max(previous.lastActivityMs, lastSeen);
      if (heartbeatTimeoutMs > 0 && lastSeen > heartbeatCutoff) {
        previous.freshHeartbeat = true;
      }
      activityByRoom.set(member.room_code, previous);
    }

    const idleCutoff = now - idleTtlMs;
    const lifetimeCutoff = now - maxLifetimeMs;
    const expiredCodes: string[] = [];
    for (const room of rooms) {
      const memberActivity = activityByRoom.get(room.room_code);
      const lastActivityMs = Math.max(
        Number.isFinite(room.updated_at_ms) ? room.updated_at_ms : 0,
        memberActivity?.lastActivityMs ?? 0
      );
      const lifetimeExpired =
        maxLifetimeMs > 0 &&
        Number.isFinite(room.created_at_ms) &&
        room.created_at_ms <= lifetimeCutoff;
      const idleExpired =
        idleTtlMs > 0 &&
        lastActivityMs <= idleCutoff &&
        !(memberActivity?.freshHeartbeat ?? false);
      if (lifetimeExpired || idleExpired) {
        expiredCodes.push(room.room_code);
      }
    }
    if (expiredCodes.length === 0) return [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const remove = this.db.prepare(
        'DELETE FROM walkie_rooms WHERE room_code = ?'
      );
      for (const code of expiredCodes) {
        remove.run(code);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return expiredCodes;
  }

  /**
   * Legacy helper: deletes rooms whose own updated_at_ms is older than maxAgeMs.
   * Prefer `cleanupExpiredRooms` for policy-driven heartbeat-aware cleanup.
   * Returns the deleted room codes so callers can notify/close sockets.
   */
  deleteAbandonedRooms(
    maxAgeMs: number,
    nowMs: number = this.now()
  ): string[] {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return [];
    if (!Number.isFinite(nowMs)) return [];
    const cutoff = Math.floor(nowMs - maxAgeMs);
    if (!Number.isFinite(cutoff)) return [];
    const rows = this.db
      .prepare('SELECT room_code FROM walkie_rooms WHERE updated_at_ms < ?')
      .all(cutoff) as Array<{ room_code?: unknown }>;
    const codes = rows
      .map((row) => row.room_code)
      .filter((code): code is string => typeof code === 'string' && code.length > 0);
    if (codes.length === 0) return [];
    this.db
      .prepare('DELETE FROM walkie_rooms WHERE updated_at_ms < ?')
      .run(cutoff);
    return codes;
  }
}
