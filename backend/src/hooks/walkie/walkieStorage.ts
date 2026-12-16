import { handleFirestoreError, OperationType } from '../../firebase';
import type { LanguageCode, PartnerLanguage } from '../../types/translator';
import type { WalkieMemberSlot } from '../../types/walkie';
import {
  formatWalkieActionError,
  generateDeviceId,
  isValidDeviceId,
  isValidRoomCode,
  normalizeRoomCode,
} from '../../utils/walkieLogic';

export const SAVED_ROOM_STORAGE_KEY = 'khuu_walkie_room_code_v1';
export const DEVICE_ID_STORAGE_KEY = 'khuu_walkie_device_id_v1';
export const ROOM_SLOT_PREFIX = 'khuu_walkie_slot_';
export const MY_LANG_STORAGE_KEY = 'khuu_walkie_my_lang_v1';
export const VOICE_AUTOPLAY_STORAGE_KEY = 'khuu_walkie_voice_auto_v1';

export function loadOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY) || '';
    if (isValidDeviceId(existing)) return existing;
    const created = generateDeviceId();
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return generateDeviceId();
  }
}

export function loadSavedRoomSlot(roomCode: string): WalkieMemberSlot | null {
  try {
    const raw = window.localStorage.getItem(`${ROOM_SLOT_PREFIX}${roomCode}`);
    if (raw === 'creator' || raw === 'partner') return raw;
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function persistSavedRoomSlot(
  roomCode: string,
  slot: WalkieMemberSlot
): void {
  try {
    window.localStorage.setItem(`${ROOM_SLOT_PREFIX}${roomCode}`, slot);
  } catch {
    // Ignore storage errors
  }
}

export function detectDeviceUiLocale(
  fallbackLang: PartnerLanguage
): LanguageCode {
  if (typeof navigator === 'undefined') return fallbackLang;
  const langs =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language];
  for (const raw of langs) {
    const clean = (raw || '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === 'th' || clean.startsWith('th-')) return 'th';
    if (clean === 'et' || clean.startsWith('et-')) return 'et';
    if (clean === 'en' || clean.startsWith('en-')) return 'en';
  }
  return fallbackLang;
}

export function loadSavedRoomCode(): string | null {
  try {
    const raw = window.localStorage.getItem(SAVED_ROOM_STORAGE_KEY);
    if (!raw) return null;
    const clean = normalizeRoomCode(raw);
    return isValidRoomCode(clean) ? clean : null;
  } catch {
    return null;
  }
}

export function persistSavedRoomCode(code: string | null): void {
  try {
    if (code && isValidRoomCode(code)) {
      window.localStorage.setItem(SAVED_ROOM_STORAGE_KEY, code);
    } else {
      window.localStorage.removeItem(SAVED_ROOM_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function loadSavedMyLang(fallback: LanguageCode): LanguageCode {
  try {
    const raw = window.localStorage.getItem(MY_LANG_STORAGE_KEY);
    if (raw === 'th' || raw === 'en' || raw === 'et') return raw;
  } catch {
    // Ignore
  }
  return fallback;
}

export function loadVoiceAutoPlay(): boolean {
  try {
    return window.localStorage.getItem(VOICE_AUTOPLAY_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function timestampToMs(val: unknown): number {
  if (
    val &&
    typeof val === 'object' &&
    'toMillis' in val &&
    typeof (val as { toMillis?: unknown }).toMillis === 'function'
  ) {
    const ms = Number((val as { toMillis: () => number }).toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return 0;
}

export function reportFirestoreError(
  err: unknown,
  op: OperationType,
  path: string | null,
  onUserMessage?: (msg: string) => void,
  fallbackMessage?: string
): void {
  try {
    handleFirestoreError(err, op, path);
  } catch (formattedErr) {
    if (onUserMessage && fallbackMessage) {
      onUserMessage(formatWalkieActionError(formattedErr, fallbackMessage));
    }
  }
}
