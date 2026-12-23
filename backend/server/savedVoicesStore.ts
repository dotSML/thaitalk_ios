import fs from 'fs';
import path from 'path';

export type SavedVoiceSlot = 'partner' | 'th';

export interface SavedVoiceRecord {
  slot: SavedVoiceSlot;
  voiceId: string;
  name: string;
  createdAt: string;
  durationSec?: number;
  region?: 'eu' | 'global';
}

export interface SavedVoicesState {
  partner: SavedVoiceRecord | null;
  th: SavedVoiceRecord | null;
}

const CLONED_VOICE_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_CLONED_VOICE_ID_LENGTH = 128;
const MAX_VOICE_NAME_LENGTH = 128;

export function sanitizeClonedVoiceId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_CLONED_VOICE_ID_LENGTH) {
    return undefined;
  }
  return CLONED_VOICE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

function emptyState(): SavedVoicesState {
  return { partner: null, th: null };
}

function cloneRecord(record: SavedVoiceRecord): SavedVoiceRecord {
  return { ...record };
}

function cloneState(state: SavedVoicesState): SavedVoicesState {
  return {
    partner: state.partner ? cloneRecord(state.partner) : null,
    th: state.th ? cloneRecord(state.th) : null,
  };
}

function sanitizeLoadedRecord(
  slot: SavedVoiceSlot,
  raw: unknown
): SavedVoiceRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const voiceId = sanitizeClonedVoiceId(obj.voiceId);
  if (!voiceId) return null;

  const name =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim().slice(0, MAX_VOICE_NAME_LENGTH)
      : `khuu-saved-${slot}`;
  const createdAt =
    typeof obj.createdAt === 'string' && obj.createdAt.trim()
      ? obj.createdAt.trim()
      : new Date().toISOString();

  const record: SavedVoiceRecord = { slot, voiceId, name, createdAt };
  if (
    typeof obj.durationSec === 'number' &&
    Number.isFinite(obj.durationSec) &&
    obj.durationSec >= 0
  ) {
    record.durationSec = obj.durationSec;
  }
  if (obj.region === 'eu' || obj.region === 'global') {
    record.region = obj.region;
  }
  return record;
}

function loadStateFromDisk(filePath: string): SavedVoicesState {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch {
    return emptyState();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return emptyState();
  }

  if (!parsed || typeof parsed !== 'object') {
    return emptyState();
  }
  const obj = parsed as Record<string, unknown>;
  return {
    partner: sanitizeLoadedRecord('partner', obj.partner),
    th: sanitizeLoadedRecord('th', obj.th),
  };
}

/**
 * Persistent, single-user store for up to two saved Soniox cloned voices
 * (`partner` = English/Estonian speaker, `th` = Thai speaker).
 * Loads safely from disk (missing/corrupt JSON -> empty state) and writes
 * atomically via a same-directory temp file + `renameSync`.
 */
export class SavedVoicesStore {
  private readonly filePath: string;
  private state: SavedVoicesState;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = loadStateFromDisk(filePath);
  }

  private persist(nextState: SavedVoicesState): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2)}.tmp`
    );
    try {
      fs.writeFileSync(tempPath, JSON.stringify(nextState, null, 2), 'utf8');
      fs.renameSync(tempPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch {
        // Best-effort temp cleanup; surface the original write failure.
      }
      throw err;
    }
  }

  getAll(): SavedVoicesState {
    return cloneState(this.state);
  }

  get(slot: SavedVoiceSlot): SavedVoiceRecord | null {
    const record = this.state[slot];
    return record ? cloneRecord(record) : null;
  }

  set(record: SavedVoiceRecord): SavedVoicesState {
    if (record.slot !== 'partner' && record.slot !== 'th') {
      throw new Error('Invalid saved voice slot.');
    }
    if (!sanitizeClonedVoiceId(record.voiceId)) {
      throw new Error('Invalid saved voice id.');
    }
    const nextState: SavedVoicesState = {
      ...this.state,
      [record.slot]: cloneRecord(record),
    };
    this.persist(nextState);
    this.state = nextState;
    return cloneState(nextState);
  }

  delete(slot: SavedVoiceSlot): {
    removed: SavedVoiceRecord | null;
    state: SavedVoicesState;
  } {
    const existing = this.state[slot];
    if (!existing) {
      return { removed: null, state: cloneState(this.state) };
    }
    const removed = cloneRecord(existing);
    const nextState: SavedVoicesState = {
      ...this.state,
      [slot]: null,
    };
    this.persist(nextState);
    this.state = nextState;
    return { removed, state: cloneState(nextState) };
  }
}
