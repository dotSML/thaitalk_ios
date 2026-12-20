import type { LanguageCode, PartnerLanguage } from '../types/translator.ts';
import { detectPrimaryLanguage } from './liveTranscriptLogic.ts';

// Unambiguous uppercase alphabet (excludes 0, O, 1, I, L)
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;
const MAX_REVERSE_TIMESTAMP = 9999999999999;

// Official browser Web Push service host allowlist to block SSRF
const ALLOWED_PUSH_HOST_EXACT = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
  '.webpush.googleapis.com',
];

const VALID_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// Reject whitespace & ASCII control chars that WHATWG URL() silently strips (parser-differential SSRF guard)
function hasUnsafeUrlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || /\s/.test(value[i] ?? '')) {
      return true;
    }
  }
  return false;
}

export function normalizeRoomCode(raw: string): string {
  return (raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_REGEX.test(code);
}

function sampleUniformAlphabet(
  alphabet: string,
  length: number,
  randomBytesFn?: (length: number) => Uint8Array
): string {
  const maxByte = 256 - (256 % alphabet.length);
  if (randomBytesFn) {
    const bytes = randomBytesFn(length);
    let out = '';
    for (let i = 0; i < length; i++) {
      out += alphabet[(bytes[i] ?? 0) % alphabet.length];
    }
    return out;
  }

  let out = '';
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    const buf = new Uint8Array(length * 2);
    while (out.length < length) {
      globalThis.crypto.getRandomValues(buf);
      for (let i = 0; i < buf.length && out.length < length; i++) {
        const byte = buf[i];
        if (byte !== undefined && byte < maxByte) {
          out += alphabet[byte % alphabet.length];
        }
      }
    }
    return out;
  }

  for (let i = 0; i < length; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

export function generateRoomCode(randomBytesFn?: (length: number) => Uint8Array): string {
  return sampleUniformAlphabet(ROOM_CODE_ALPHABET, 6, randomBytesFn);
}

/**
 * Generates a Firestore-safe message document ID whose ascending lexicographic order
 * is strictly newest-first, avoiding composite index requirements on subcollection queries.
 */
export function createReverseChronoMessageId(nowMs = Date.now()): string {
  const clampedNow = Math.max(0, Math.min(MAX_REVERSE_TIMESTAMP, Math.floor(nowMs)));
  const inv = String(MAX_REVERSE_TIMESTAMP - clampedNow).padStart(13, '0');
  const suffix = generateRoomCode().toLowerCase();
  return `msg_${inv}_${suffix}`;
}

export interface WalkieDeepLink {
  openWalkie: boolean;
  roomCode: string | null;
}

export function parseWalkieDeepLink(search: string): WalkieDeepLink {
  const params = new URLSearchParams(search || '');
  const mode = (params.get('mode') || '').trim().toLowerCase();
  const rawRoom = params.get('room') || '';
  const strippedRoom = rawRoom.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const validRoom =
    strippedRoom.length === 6 && isValidRoomCode(strippedRoom)
      ? strippedRoom
      : null;
  return {
    openWalkie: mode === 'walkie' || validRoom !== null,
    roomCode: validRoom,
  };
}

export function buildWalkieInviteUrl(origin: string, roomCode: string): string {
  const cleanOrigin = (origin || '').replace(/\/+$/, '');
  const cleanCode = normalizeRoomCode(roomCode);
  return `${cleanOrigin}/?mode=walkie&room=${encodeURIComponent(cleanCode)}`;
}

export function resolveWalkieLanguages(
  myLang: LanguageCode,
  partnerNonThaiLang: PartnerLanguage
): { sourceLang: LanguageCode; targetLang: LanguageCode } {
  if (myLang === 'th') {
    return {
      sourceLang: 'th',
      targetLang: partnerNonThaiLang === 'et' ? 'et' : 'en',
    };
  }
  return {
    sourceLang: myLang === 'et' ? 'et' : 'en',
    targetLang: 'th',
  };
}

const SCRIPT_LETTER_REGEX = /[A-Za-zÄÖÜÕäöüõŠŽšž\u0E00-\u0E7F]/;

/**
 * Resolves the translation direction for a Walkie message using the actual script
 * of the text first, preventing Thai->Thai or EN->EN misfires when a sender's phone
 * defaulted to the wrong `myLang` toggle (e.g. English-OS iPhones in Thailand).
 */
export function resolveWalkieTextDirection(params: {
  text: string;
  myLang: LanguageCode;
  partnerNonThaiLang: PartnerLanguage;
}): { sourceLang: LanguageCode; targetLang: LanguageCode } {
  const { text, myLang, partnerNonThaiLang } = params;
  const nonThai: PartnerLanguage = partnerNonThaiLang === 'et' ? 'et' : 'en';
  const clean = (text || '').trim();
  if (clean && SCRIPT_LETTER_REGEX.test(clean)) {
    const detected = detectPrimaryLanguage(clean, nonThai);
    if (detected === 'th') {
      return { sourceLang: 'th', targetLang: nonThai };
    }
    const sourceLang: LanguageCode =
      myLang === 'en' || myLang === 'et' ? myLang : nonThai;
    return { sourceLang, targetLang: 'th' };
  }
  return resolveWalkieLanguages(myLang, nonThai);
}

/**
 * Returns true when both phones currently show a non-Thai language (e.g. iOS defaulted both
 * devices to English), so voice mode should run auto two-way detection instead of locking EN->TH.
 */
export function shouldUseAutoLiveDirectionForWalkie(
  myLang: LanguageCode,
  partnerMemberLang?: LanguageCode | null
): boolean {
  if (!partnerMemberLang) return false;
  return myLang === partnerMemberLang;
}

/**
 * Resolves the language that the receiving partner actually needs notifications in.
 */
export function resolveWalkieRecipientLang(params: {
  partnerLang?: LanguageCode | null;
  partnerUiLocale?: LanguageCode | null;
  messageSourceLang: LanguageCode;
  originalText?: string;
  roomPartnerLanguage: PartnerLanguage;
}): LanguageCode {
  const {
    partnerLang,
    partnerUiLocale,
    messageSourceLang,
    originalText = '',
    roomPartnerLanguage,
  } = params;
  const nonThai: PartnerLanguage = roomPartnerLanguage === 'et' ? 'et' : 'en';
  const effectiveSource: LanguageCode =
    originalText && SCRIPT_LETTER_REGEX.test(originalText)
      ? detectPrimaryLanguage(originalText, nonThai)
      : messageSourceLang;

  if (partnerLang && partnerLang !== effectiveSource) {
    return partnerLang;
  }
  if (partnerUiLocale && partnerUiLocale !== effectiveSource) {
    return partnerUiLocale;
  }
  return effectiveSource === 'th' ? nonThai : 'th';
}

/**
 * Ensures push notifications and background alerts always deliver text in the recipient's
 * language rather than raw source text (rescuing swapped fields or flagging re-translation).
 */
export function selectWalkieNotificationText(params: {
  originalText: string;
  translatedText: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  recipientLang: LanguageCode;
  partnerNonThaiLang: PartnerLanguage;
}): {
  text: string;
  needsTranslation: boolean;
  sourceLangForTranslation: LanguageCode;
  targetLangForTranslation: LanguageCode;
} {
  const nonThai: PartnerLanguage = params.partnerNonThaiLang === 'et' ? 'et' : 'en';
  const cleanTranslated = clampString(params.translatedText, 2000);
  const cleanOriginal = clampString(params.originalText, 2000);
  const trHasLetters = SCRIPT_LETTER_REGEX.test(cleanTranslated);
  const origHasLetters = SCRIPT_LETTER_REGEX.test(cleanOriginal);

  const matchesRecipient = (
    text: string,
    hasLetters: boolean,
    declaredLang: LanguageCode
  ): boolean => {
    if (!text) return false;
    if (!hasLetters) return true;
    const scriptLang = detectPrimaryLanguage(
      text,
      params.recipientLang === 'et' ? 'et' : nonThai
    );
    if (params.recipientLang === 'th') {
      return scriptLang === 'th';
    }
    if (scriptLang === 'th') {
      return false;
    }
    return declaredLang === params.recipientLang;
  };

  if (matchesRecipient(cleanTranslated, trHasLetters, params.targetLang)) {
    return {
      text: cleanTranslated,
      needsTranslation: false,
      sourceLangForTranslation: params.sourceLang,
      targetLangForTranslation: params.recipientLang,
    };
  }

  if (matchesRecipient(cleanOriginal, origHasLetters, params.sourceLang)) {
    return {
      text: cleanOriginal,
      needsTranslation: false,
      sourceLangForTranslation: params.sourceLang,
      targetLangForTranslation: params.recipientLang,
    };
  }

  const fallbackText = cleanOriginal || cleanTranslated;
  const fallbackSource: LanguageCode =
    fallbackText && SCRIPT_LETTER_REGEX.test(fallbackText)
      ? detectPrimaryLanguage(fallbackText, nonThai)
      : params.sourceLang;

  return {
    text: fallbackText,
    needsTranslation: Boolean(fallbackText && SCRIPT_LETTER_REGEX.test(fallbackText)),
    sourceLangForTranslation:
      fallbackSource === params.recipientLang ? params.sourceLang : fallbackSource,
    targetLangForTranslation: params.recipientLang,
  };
}

export function clampString(value: string, maxLen: number): string {
  const clean = (value || '').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen).trim();
}

export interface LocalizedPushPayload {
  title: string;
  body: string;
  roomCode: string;
  lang: LanguageCode;
  tag: string;
}

/**
 * Formats an incoming walkie-talkie push notification strictly in the recipient's UI language
 * with the translated message body so tapping opens straight into the couple's room.
 */
export function buildLocalizedPushNotification(params: {
  recipientLocale: LanguageCode;
  senderName: string;
  translatedText: string;
  roomCode: string;
  messageId: string;
}): LocalizedPushPayload {
  const cleanName = clampString(params.senderName, 40) || 'Khuu';
  const cleanBody = clampString(params.translatedText, 240);
  const cleanRoom = normalizeRoomCode(params.roomCode);
  const tag = clampString(`khuu-msg-${params.messageId}`, 64) || 'khuu-msg';

  if (params.recipientLocale === 'th') {
    return {
      title: `${cleanName} ส่งข้อความ · Khuu`,
      body: cleanBody || 'มีข้อความแปลใหม่เข้ามานะ',
      roomCode: cleanRoom,
      lang: 'th',
      tag,
    };
  }

  if (params.recipientLocale === 'et') {
    return {
      title: `${cleanName} saatis sõnumi · Khuu`,
      body: cleanBody || 'Uus tõlgitud sõnum saabus',
      roomCode: cleanRoom,
      lang: 'et',
      tag,
    };
  }

  return {
    title: `${cleanName} · Khuu`,
    body: cleanBody || 'New translated message',
    roomCode: cleanRoom,
    lang: 'en',
    tag,
  };
}

/**
 * Validates and normalizes a Web Push endpoint URL, ensuring it belongs strictly to
 * an official browser push service over HTTPS with no whitespace/control characters,
 * credentials, non-standard ports, or invalid DNS labels. Returns the normalized URL
 * string or `null` if rejected.
 */
export function normalizeAllowedPushEndpoint(rawEndpoint: string): string | null {
  if (
    typeof rawEndpoint !== 'string' ||
    rawEndpoint.length < 16 ||
    rawEndpoint.length > 1000 ||
    hasUnsafeUrlChars(rawEndpoint)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (parsed.port && parsed.port !== '443') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(':') ||
    !VALID_HOSTNAME_RE.test(host)
  ) {
    return null;
  }

  const allowed =
    ALLOWED_PUSH_HOST_EXACT.has(host) ||
    ALLOWED_PUSH_HOST_SUFFIXES.some(
      (suffix) => host.endsWith(suffix) && host.length > suffix.length
    );

  return allowed ? parsed.href : null;
}

/**
 * Validates that a Web Push endpoint URL belongs strictly to an official browser push service
 * over HTTPS, preventing SSRF against internal or arbitrary hosts.
 */
export function isAllowedPushEndpoint(rawEndpoint: string): boolean {
  return normalizeAllowedPushEndpoint(rawEndpoint) !== null;
}

const DEFAULT_VAPID_SUBJECT = 'mailto:notifications@khuu.app';
const VAPID_KEY_REGEX = /^[A-Za-z0-9_-]{20,256}$/;

function unwrapMarkdownOrQuoted(raw: string | undefined): string {
  let clean = (raw || '').trim();
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    clean = clean.slice(1, -1).trim();
  }
  const mdMatch = clean.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  if (mdMatch && mdMatch[1]) {
    clean = mdMatch[1].trim();
  }
  return clean;
}

/**
 * Normalizes VAPID_SUBJECT from environment/secrets (including accidental markdown links or quotes)
 * into a valid `mailto:` or `https://` URL accepted by web-push, falling back safely if invalid.
 */
export function sanitizeVapidSubject(
  raw: string | undefined,
  fallback = DEFAULT_VAPID_SUBJECT
): string {
  const candidate = unwrapMarkdownOrQuoted(raw);
  if (!candidate) return fallback;

  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(candidate)) {
    return candidate;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' && parsed.hostname) {
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    }
  } catch {
    // Fall through to default
  }

  return fallback;
}

export function sanitizeVapidKey(raw: string | undefined): string {
  const candidate = unwrapMarkdownOrQuoted(raw).replace(/=+$/g, '');
  return VAPID_KEY_REGEX.test(candidate) ? candidate : '';
}

/**
 * Hold-to-talk (>= 500ms press-and-hold sends on release) vs Tap-to-talk (< 500ms latches mic open).
 */
export function shouldSendWalkieOnRelease(
  pressDurationMs: number,
  wasAlreadyRecordingOnPress: boolean
): boolean {
  if (wasAlreadyRecordingOnPress) return false;
  return Number.isFinite(pressDurationMs) && pressDurationMs >= 500;
}

export function isPartnerOnlineRecently(
  lastSeenMs: number | null | undefined,
  nowMs = Date.now(),
  thresholdMs = 150_000
): boolean {
  if (!lastSeenMs || !Number.isFinite(lastSeenMs)) return false;
  return nowMs - lastSeenMs <= thresholdMs;
}

const DEVICE_ID_REGEX = /^dev_[a-z0-9]{10}$/;

export function isValidDeviceId(id: string): boolean {
  return DEVICE_ID_REGEX.test(id || '');
}

export function generateDeviceId(randomBytesFn?: (length: number) => Uint8Array): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return `dev_${sampleUniformAlphabet(alphabet, 10, randomBytesFn)}`;
}

/**
 * Builds the strictly bounded (1..2 element) UID allowlist for Firestore list queries
 * (`where('allowedUids', 'array-contains', uid)`), supporting both two separate Google accounts
 * and two phones signed into the same Google account.
 */
export function buildRoomAllowedUids(creatorUid: string, partnerUid: string): string[] {
  const c = (creatorUid || '').trim();
  const p = (partnerUid || '').trim();
  if (!c && !p) return [];
  if (!p || p === c) return [c];
  if (!c) return [p];
  return [c, p];
}

/**
 * Resolves whether this browser/device occupies the 'creator' or 'partner' slot in a 2-phone room,
 * supporting both separate Google accounts and two devices signed into the same Google account.
 */
export function resolveMyWalkieSlot(params: {
  myUid: string;
  myDeviceId: string;
  creatorUid: string;
  partnerUid: string;
  creatorDeviceId?: string;
  partnerDeviceId?: string;
  savedSlotHint?: 'creator' | 'partner' | null;
}): 'creator' | 'partner' | null {
  const {
    myUid,
    myDeviceId,
    creatorUid,
    partnerUid,
    creatorDeviceId = '',
    partnerDeviceId = '',
    savedSlotHint = null,
  } = params;

  if (!myUid) return null;

  // Distinct Google accounts: UID unambiguously determines the slot
  if (partnerUid && partnerUid !== creatorUid) {
    if (myUid === creatorUid) return 'creator';
    if (myUid === partnerUid) return 'partner';
    return null;
  }

  // Same Google account on 1 or 2 phones (or partner hasn't joined yet)
  if (myUid !== creatorUid && myUid !== partnerUid) {
    return null;
  }

  if (partnerDeviceId && myDeviceId === partnerDeviceId) {
    return 'partner';
  }
  if (creatorDeviceId && myDeviceId === creatorDeviceId) {
    return 'creator';
  }
  if (savedSlotHint === 'partner' && partnerUid === myUid) {
    return 'partner';
  }
  if (savedSlotHint === 'creator' && creatorUid === myUid && (!creatorDeviceId || myDeviceId === creatorDeviceId)) {
    return 'creator';
  }

  // If both creator and partner slots are already bound to distinct devices on the same account,
  // never let an unknown/cleared 3rd device silently hijack the creator slot.
  if (
    creatorDeviceId &&
    partnerDeviceId &&
    myDeviceId !== creatorDeviceId &&
    myDeviceId !== partnerDeviceId
  ) {
    return null;
  }

  // Legacy room without deviceId where creator is the current user
  return myUid === creatorUid ? 'creator' : 'partner';
}

/**
 * Merges Firestore snapshot messages with optimistic in-flight messages, deduplicating by ID
 * and sorting chronologically (oldest top -> newest bottom).
 */
export function mergeWalkieMessages<T extends { id: string; clientCreatedAtMs: number }>(
  remoteMessages: T[],
  optimisticMessages: T[]
): T[] {
  const byId = new Map<string, T>();
  for (const msg of optimisticMessages) {
    byId.set(msg.id, msg);
  }
  for (const msg of remoteMessages) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values()).sort((a, b) => {
    const aMs = Number.isFinite(a.clientCreatedAtMs) ? a.clientCreatedAtMs : 0;
    const bMs = Number.isFinite(b.clientCreatedAtMs) ? b.clientCreatedAtMs : 0;
    if (aMs !== bMs) {
      return aMs - bMs;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function formatWalkieActionError(err: unknown, fallback: string): string {
  if (!(err instanceof Error) || !err.message) return fallback;
  const raw = err.message.trim();
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: unknown };
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        if (/permission/i.test(parsed.error)) {
          return fallback;
        }
        return parsed.error.trim();
      }
      return fallback;
    } catch {
      return fallback;
    }
  }
  if (/missing or insufficient permissions|permission[- ]denied/i.test(raw)) {
    return fallback;
  }
  return raw;
}

