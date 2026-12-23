import type {
  ContextMessage,
  LivePausePacing,
  LiveScenePreset,
  PartnerProfile,
  RelationshipPreset,
  SpeakerGender,
  SpeakerMemory,
  ThaiPoliteParticle,
  ThaiSpeechRegister,
  ToneRegister,
} from '../types/translator.ts';
import { encodeBytesToBase64 } from './audioCodec.ts';
import {
  sanitizeServerDevConfig,
  type ServerDevConfig,
} from './devSettings.ts';
import { sanitizeSpeakerMemory } from './speakerMemoryLogic.ts';

export type LiveTurnMode = 'auto' | 'manual';

export const MAX_SESSION_GLOSSARY_CHARS = 400;
export const MAX_GLOSSARY_TERMS = 32;
export const MAX_GLOSSARY_TERM_LENGTH = 48;
export const DEV_CONFIG_UPDATE_MAX_PER_WINDOW = 30;
export const DEV_CONFIG_UPDATE_WINDOW_MS = 10_000;

export interface ClientPlaybackStateEvent {
  state: 'started' | 'ended';
  turnId?: number;
  remainingMs?: number;
  hardwareTailMs?: number;
  startsInMs?: number;
}

export interface SessionInitFrame {
  type: 'sessionInit';
  enSpeakerName?: string;
  thSpeakerName?: string;
  speakerMemory?: SpeakerMemory;
  recentContext?: ContextMessage[];
  scenePreset?: LiveScenePreset;
  sessionGlossary?: string;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
  partnerProfile?: PartnerProfile;
  partner_profile?: PartnerProfile;
  devConfig?: Partial<ServerDevConfig>;
}

export interface PartnerProfileFrame {
  type: 'partner_profile';
  partnerProfile?: PartnerProfile | null;
  politeParticle?: ThaiPoliteParticle;
  register?: ThaiSpeechRegister;
  customGlossary?: Record<string, string>;
  relationshipPreset?: RelationshipPreset;
}

export interface ClientPlaybackProgressEvent {
  turnId?: number;
  playedMs?: number;
  durationMs?: number;
  text?: string;
  characterIndex?: number;
  audioEnded?: boolean;
}

export interface PlaybackProgressFrame extends ClientPlaybackProgressEvent {
  type: 'playback_progress';
  /** Wire-compatible snake_case alias accepted by the server sanitizer. */
  audio_end?: boolean;
}

export interface MemoryUpdateFrame {
  type: 'memoryUpdate';
  speakerMemory?: SpeakerMemory;
  sessionGlossary?: string;
  scenePreset?: LiveScenePreset;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
}

export interface AmbientUpdateFrame {
  type: 'ambientUpdate';
  ambientNoisy?: boolean;
  aecActive?: boolean;
  outputIsolated?: boolean;
}

export interface GatheringSpeakerUpdateFrame {
  type: 'gatheringSpeakerUpdate';
  speakerId: string;
  customName?: string;
  gender?: SpeakerGender;
}

export interface DevConfigUpdateFrame {
  type: 'devConfigUpdate';
  devConfig: Partial<ServerDevConfig> | null;
}

export type ClientLiveFrame =
  | { type: 'ping' }
  | SessionInitFrame
  | MemoryUpdateFrame
  | AmbientUpdateFrame
  | GatheringSpeakerUpdateFrame
  | DevConfigUpdateFrame
  | { type: 'activityStart' }
  | { type: 'activityEnd' }
  | { type: 'audioStreamEnd' }
  | { type: 'toneUpdate'; tone: ToneRegister }
  | {
      type: 'genderUpdate';
      enSpeakerGender: SpeakerGender;
      thSpeakerGender: SpeakerGender;
    }
  | { type: 'voiceOutputUpdate'; muted: boolean }
  | { type: 'contextSeed'; turns: ContextMessage[] }
  | { type: 'cancelPlayback'; turnId?: number }
  | ({ type: 'playbackState' } & ClientPlaybackStateEvent)
  | PartnerProfileFrame
  | PlaybackProgressFrame
  | { audio: string };

export type LiveRealtimeInputPayload =
  | { activityStart: Record<string, never> }
  | { activityEnd: Record<string, never> }
  | { audioStreamEnd: true }
  | { audio: { data: string; mimeType: 'audio/pcm;rate=16000' } };

export interface SanitizedMemoryUpdate {
  speakerMemory?: SpeakerMemory;
  sessionGlossary?: string;
  scenePreset?: LiveScenePreset;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
}

export interface SanitizedAmbientUpdate {
  ambientNoisy?: boolean;
  aecActive?: boolean;
  outputIsolated?: boolean;
}

export interface SanitizedGatheringSpeakerUpdate {
  speakerId: string;
  customName?: string;
  gender?: SpeakerGender;
}

export interface LiveGuardResult {
  inputs: LiveRealtimeInputPayload[];
  emitEmptyTurnComplete?: boolean;
  emitPong?: boolean;
  toneUpdate?: ToneRegister;
  genderUpdate?: {
    enSpeakerGender: SpeakerGender;
    thSpeakerGender: SpeakerGender;
  };
  voiceOutputMuted?: boolean;
  contextSeed?: ContextMessage[];
  cancelPlayback?: { turnId?: number };
  playbackState?: ClientPlaybackStateEvent;
  playbackProgress?: ClientPlaybackProgressEvent;
  partnerProfileUpdate?: PartnerProfile | null;
  memoryUpdate?: SanitizedMemoryUpdate;
  ambientUpdate?: SanitizedAmbientUpdate;
  gatheringSpeakerUpdate?: SanitizedGatheringSpeakerUpdate;
  devConfigUpdate?: Partial<ServerDevConfig>;
}

export const MAX_CONTEXT_SEED_TURNS = 4;
export const MAX_CONTEXT_SEED_TEXT_CHARS = 200;
const MAX_CONTEXT_SEED_SCAN = 50;
const MAX_AUDIO_FRAME_BYTES = 131_072;
const MAX_PROTOCOL_BINARY_AUDIO_BYTES = Math.max(
  MAX_AUDIO_FRAME_BYTES,
  262_144
);
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Validates and trims a client-provided conversation context seed for live sessions,
 * dropping placeholder/empty turns and bounding both turn count and character length.
 */
export function sanitizeContextSeedTurns(raw: unknown): ContextMessage[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const valid: ContextMessage[] = [];
  const startIdx = Math.max(0, raw.length - MAX_CONTEXT_SEED_SCAN);
  for (let i = startIdx; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<ContextMessage>;
    if (
      candidate.speaker !== 'en' &&
      candidate.speaker !== 'et' &&
      candidate.speaker !== 'th'
    ) {
      continue;
    }
    if (
      typeof candidate.originalText !== 'string' ||
      typeof candidate.translatedText !== 'string'
    ) {
      continue;
    }
    const originalText = candidate.originalText
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, MAX_CONTEXT_SEED_TEXT_CHARS);
    const translatedText = candidate.translatedText
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, MAX_CONTEXT_SEED_TEXT_CHARS);
    if (!originalText || originalText === '(Spoken turn)' || !translatedText) {
      continue;
    }
    const speakerLabel =
      typeof candidate.speakerLabel === 'string'
        ? stripControlCharsSingleLine(candidate.speakerLabel, 32)
        : '';
    valid.push({
      speaker: candidate.speaker,
      originalText,
      translatedText,
      ...(speakerLabel ? { speakerLabel } : {}),
    });
  }
  return valid.slice(-MAX_CONTEXT_SEED_TURNS);
}

function sanitizeProtocolScenePreset(
  raw: unknown
): LiveScenePreset | undefined {
  return raw === 'everyday' ||
    raw === 'dining' ||
    raw === 'travel' ||
    raw === 'medical' ||
    raw === 'work'
    ? raw
    : undefined;
}

function sanitizeProtocolPausePacing(
  raw: unknown
): LivePausePacing | undefined {
  return raw === 'normal' || raw === 'relaxed' ? raw : undefined;
}

function replaceAsciiControlChars(
  text: string,
  preserveNewline: boolean
): string {
  let out = '';
  let inControlRun = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isControl =
      (code <= 0x1f && (!preserveNewline || code !== 0x0a)) || code === 0x7f;
    if (isControl) {
      if (!inControlRun) {
        out += ' ';
        inControlRun = true;
      }
    } else {
      out += text[i];
      inControlRun = false;
    }
  }
  return out;
}

function stripControlCharsSingleLine(text: string, maxChars: number): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
        out += ' ';
      }
      continue;
    }
    out += ch;
  }
  return out.replace(/ {2,}/g, ' ').trim().slice(0, maxChars).trim();
}

function sanitizeProtocolGlossaryString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return replaceAsciiControlChars(raw, true)
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, MAX_SESSION_GLOSSARY_CHARS);
}

/**
 * Splits a user-provided session glossary string (comma/newline/semicolon separated)
 * into clean, deduplicated terms (2..48 chars each, capped at 32 terms) suitable for
 * Soniox `context.terms` and MT prompting.
 */
export function parseGlossaryTerms(raw?: string): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const bounded = raw.slice(0, MAX_SESSION_GLOSSARY_CHARS * 2);
  const parts = bounded.split(/[,\n;]+/);
  const seen = new Set<string>();
  const out: string[] = [];

  for (const part of parts) {
    const cleaned = replaceAsciiControlChars(part, false)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_GLOSSARY_TERM_LENGTH)
      .trim();
    if (cleaned.length < 2) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_GLOSSARY_TERMS) break;
  }

  return out;
}

/**
 * Sanitizes the post-connect `sessionInit` control frame carrying speaker names,
 * private SpeakerMemory, recent turns, scene preset, session glossary, and pause pacing
 * over WebSocket instead of URL query strings.
 */
export function sanitizePartnerProfile(
  raw: unknown
): PartnerProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const particle: ThaiPoliteParticle =
    obj.politeParticle === 'khrap' ||
    obj.politeParticle === 'kha' ||
    obj.politeParticle === 'none'
      ? obj.politeParticle
      : 'none';
  const register: ThaiSpeechRegister =
    obj.register === 'polite' ||
    obj.register === 'casual' ||
    obj.register === 'formal'
      ? obj.register
      : 'casual';
  const customGlossary: Record<string, string> = {};
  if (
    obj.customGlossary &&
    typeof obj.customGlossary === 'object' &&
    !Array.isArray(obj.customGlossary)
  ) {
    let count = 0;
    for (const [rawKey, rawValue] of Object.entries(
      obj.customGlossary as Record<string, unknown>
    )) {
      if (count >= 24) break;
      if (typeof rawValue !== 'string') continue;
      const key = stripControlCharsSingleLine(rawKey, 48);
      const value = stripControlCharsSingleLine(rawValue, 80);
      if (!key || !value) continue;
      customGlossary[key] = value;
      count += 1;
    }
  }
  const relationshipPreset: RelationshipPreset | undefined =
    obj.relationshipPreset === 'partner' ||
    obj.relationshipPreset === 'friend' ||
    obj.relationshipPreset === 'elder' ||
    obj.relationshipPreset === 'service'
      ? obj.relationshipPreset
      : undefined;
  return {
    politeParticle: particle,
    register,
    customGlossary,
    ...(relationshipPreset !== undefined ? { relationshipPreset } : {}),
  };
}

function sanitizePlaybackProgressFrame(
  raw: unknown
): ClientPlaybackProgressEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const turnId =
    typeof obj.turnId === 'number' &&
    Number.isSafeInteger(obj.turnId) &&
    obj.turnId > 0
      ? obj.turnId
      : undefined;
  const playedMs =
    typeof obj.playedMs === 'number' && Number.isFinite(obj.playedMs)
      ? Math.max(0, Math.min(120_000, Math.round(obj.playedMs)))
      : undefined;
  const durationMs =
    typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
      ? Math.max(0, Math.min(120_000, Math.round(obj.durationMs)))
      : undefined;
  const characterIndex =
    typeof obj.characterIndex === 'number' &&
    Number.isFinite(obj.characterIndex)
      ? Math.max(0, Math.min(4000, Math.round(obj.characterIndex)))
      : undefined;
  const text =
    typeof obj.text === 'string'
      ? replaceAsciiControlChars(obj.text, false).slice(0, 2000)
      : undefined;
  const audioEnded = obj.audioEnded === true || obj.audio_end === true;
  if (
    turnId === undefined &&
    playedMs === undefined &&
    durationMs === undefined &&
    characterIndex === undefined &&
    text === undefined &&
    !audioEnded
  ) {
    return undefined;
  }
  return {
    ...(turnId !== undefined ? { turnId } : {}),
    ...(playedMs !== undefined ? { playedMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(characterIndex !== undefined ? { characterIndex } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(audioEnded ? { audioEnded: true } : {}),
  };
}

export function sanitizeSessionInitFrame(raw: unknown): {
  enSpeakerName: string;
  thSpeakerName: string;
  speakerMemory?: SpeakerMemory;
  recentContext: ContextMessage[];
  scenePreset?: LiveScenePreset;
  sessionGlossary?: string;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
  partnerProfile?: PartnerProfile;
  devConfig?: Partial<ServerDevConfig>;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enSpeakerName: '', thSpeakerName: '', recentContext: [] };
  }
  const obj = raw as Record<string, unknown>;
  const enSpeakerName =
    typeof obj.enSpeakerName === 'string'
      ? obj.enSpeakerName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24)
      : '';
  const thSpeakerName =
    typeof obj.thSpeakerName === 'string'
      ? obj.thSpeakerName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24)
      : '';
  const speakerMemory =
    obj.speakerMemory &&
    typeof obj.speakerMemory === 'object' &&
    !Array.isArray(obj.speakerMemory)
      ? sanitizeSpeakerMemory(obj.speakerMemory)
      : undefined;
  const recentContext = sanitizeContextSeedTurns(obj.recentContext);
  const scenePreset = sanitizeProtocolScenePreset(obj.scenePreset);
  const sessionGlossary = sanitizeProtocolGlossaryString(obj.sessionGlossary);
  const pausePacing = sanitizeProtocolPausePacing(obj.pausePacing);
  const simultaneousSpeech =
    typeof obj.simultaneousSpeech === 'boolean'
      ? obj.simultaneousSpeech
      : undefined;
  const partnerProfile = sanitizePartnerProfile(
    obj.partnerProfile ?? obj.partner_profile
  );
  const sanitizedDevConfig =
    obj.devConfig &&
    typeof obj.devConfig === 'object' &&
    !Array.isArray(obj.devConfig)
      ? sanitizeServerDevConfig(obj.devConfig)
      : undefined;
  const devConfig =
    sanitizedDevConfig && Object.keys(sanitizedDevConfig).length > 0
      ? sanitizedDevConfig
      : undefined;
  return {
    enSpeakerName,
    thSpeakerName,
    speakerMemory,
    recentContext,
    ...(scenePreset ? { scenePreset } : {}),
    ...(sessionGlossary !== undefined ? { sessionGlossary } : {}),
    ...(pausePacing ? { pausePacing } : {}),
    ...(simultaneousSpeech !== undefined ? { simultaneousSpeech } : {}),
    ...(partnerProfile ? { partnerProfile } : {}),
    ...(devConfig ? { devConfig } : {}),
  };
}

/**
 * Sanitizes a mid-session `memoryUpdate` control frame updating SpeakerMemory,
 * session glossary, scene preset, or pause pacing without reconnecting.
 */
export function sanitizeMemoryUpdateFrame(
  raw: unknown
): SanitizedMemoryUpdate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const speakerMemory =
    obj.speakerMemory &&
    typeof obj.speakerMemory === 'object' &&
    !Array.isArray(obj.speakerMemory)
      ? sanitizeSpeakerMemory(obj.speakerMemory)
      : undefined;
  const sessionGlossary = sanitizeProtocolGlossaryString(obj.sessionGlossary);
  const scenePreset = sanitizeProtocolScenePreset(obj.scenePreset);
  const pausePacing = sanitizeProtocolPausePacing(obj.pausePacing);
  const simultaneousSpeech =
    typeof obj.simultaneousSpeech === 'boolean'
      ? obj.simultaneousSpeech
      : undefined;
  if (
    !speakerMemory &&
    sessionGlossary === undefined &&
    !scenePreset &&
    !pausePacing &&
    simultaneousSpeech === undefined
  ) {
    return undefined;
  }
  return {
    ...(speakerMemory ? { speakerMemory } : {}),
    ...(sessionGlossary !== undefined ? { sessionGlossary } : {}),
    ...(scenePreset ? { scenePreset } : {}),
    ...(pausePacing ? { pausePacing } : {}),
    ...(simultaneousSpeech !== undefined ? { simultaneousSpeech } : {}),
  };
}

/**
 * Sanitizes a mid-session `ambientUpdate` control frame reporting client-side
 * ambient noise / AEC state changes.
 */
export function sanitizeAmbientUpdateFrame(
  raw: unknown
): SanitizedAmbientUpdate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const ambientNoisy =
    typeof obj.ambientNoisy === 'boolean' ? obj.ambientNoisy : undefined;
  const aecActive =
    typeof obj.aecActive === 'boolean' ? obj.aecActive : undefined;
  const outputIsolated =
    typeof obj.outputIsolated === 'boolean' ? obj.outputIsolated : undefined;
  if (
    ambientNoisy === undefined &&
    aecActive === undefined &&
    outputIsolated === undefined
  ) {
    return undefined;
  }
  return {
    ...(ambientNoisy !== undefined ? { ambientNoisy } : {}),
    ...(aecActive !== undefined ? { aecActive } : {}),
    ...(outputIsolated !== undefined ? { outputIsolated } : {}),
  };
}

/**
 * Sanitizes a mid-session `gatheringSpeakerUpdate` control frame updating a
 * detected Gathering Mode speaker's custom display name and/or gender override.
 */
export function sanitizeGatheringSpeakerUpdateFrame(
  raw: unknown
): SanitizedGatheringSpeakerUpdate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.speakerId !== 'string') return undefined;
  const speakerId = stripControlCharsSingleLine(obj.speakerId, 24);
  if (!speakerId) return undefined;

  const customName =
    typeof obj.customName === 'string'
      ? stripControlCharsSingleLine(obj.customName, 32)
      : undefined;
  const gender: SpeakerGender | undefined =
    obj.gender === 'male' || obj.gender === 'female' || obj.gender === 'neutral'
      ? obj.gender
      : undefined;

  if (customName === undefined && gender === undefined) {
    return undefined;
  }

  return {
    speakerId,
    ...(customName !== undefined ? { customName } : {}),
    ...(gender !== undefined ? { gender } : {}),
  };
}

/**
 * Sanitizes a mid-session `devConfigUpdate` control frame carrying sparse
 * server developer overrides (`null` or `{}` resets all overrides to defaults).
 */
export function sanitizeDevConfigUpdateFrame(
  raw: unknown
): Partial<ServerDevConfig> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.devConfig === null) {
    return {};
  }
  if (
    !obj.devConfig ||
    typeof obj.devConfig !== 'object' ||
    Array.isArray(obj.devConfig)
  ) {
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(obj.devConfig);
  if (proto !== Object.prototype && proto !== null) {
    return undefined;
  }
  return sanitizeServerDevConfig(obj.devConfig);
}

/**
 * Minimum PCM16 16kHz byte count before sending `activityEnd` on `gemini-4-live`
 * (250ms @ 16kHz mono PCM16 = 8,000 bytes) so ultra-short taps never trip
 * server-side `FAILED_PRECONDITION` errors.
 */
export const MIN_MANUAL_TURN_AUDIO_BYTES = 8000;

/**
 * Right-context lookahead silence (200ms @ 16kHz mono PCM16 = 6,400 bytes) appended
 * right before `activityEnd` so Soniox `stt-rt-v6` and Gemini Live's acoustic encoder
 * never clip sentence-final consonants, Estonian suffixes, or Thai tonal particles
 * while keeping manual PTT latency snappy.
 */
export const TRAILING_LOOKAHEAD_SILENCE_BYTES = 6400;

/**
 * Sliding-window context compression caps for `gemini-4-live` so multi-turn
 * face-to-face sessions retain recent pronoun context without quadratic token billing.
 */
export const LIVE_CONTEXT_WINDOW_COMPRESSION = {
  triggerTokens: '2048',
  slidingWindow: {
    targetTokens: '1024',
  },
} as const;

/**
 * Estimates decoded byte length of a base64 string without allocating a full buffer.
 */
export function estimateBase64ByteLength(base64: string): number {
  const trimmed = base64.trim();
  if (!trimmed) return 0;
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

/**
 * Creates a base64-encoded zero-filled PCM16 silence chunk of at least `byteCount` bytes
 * (rounded up to an even 16-bit sample boundary).
 */
export function createSilencePcmBase64(byteCount: number): string {
  const safeBytes =
    Number.isFinite(byteCount) && byteCount > 0 ? Math.ceil(byteCount) : 2;
  const evenBytes = Math.max(2, safeBytes + (safeBytes % 2));
  return encodeBytesToBase64(new Uint8Array(evenBytes));
}

/**
 * Pure protocol state machine guarding `gemini-4-live` / `gemini-4-live-translate` realtime inputs.
 * Prevents every common "Precondition check failed." protocol violation:
 * 1. Never forwards audio/control frames before `setupComplete`.
 * 2. In manual push-to-talk mode (`automaticActivityDetection.disabled = true`),
 *    opens `activityStart` lazily ONLY when the first real audio chunk arrives
 *    (so an early Done tap with 0 bytes never opens an empty activity).
 * 3. Rejects duplicate `activityStart` or stray `activityEnd` when no activity is open,
 *    emitting a clean `{ empty: true }` completion instead of crashing the upstream socket.
 * 4. Pads ultra-brief manual speech (<250ms) with clean trailing PCM silence before `activityEnd`.
 * 5. In automatic VAD mode (`auto`), never sends manual `activityStart`/`activityEnd`
 *    and only sends `audioStreamEnd` after real audio was streamed.
 */
export class LiveSessionProtocolGuard {
  private readonly turnMode: LiveTurnMode;
  private readonly now: () => number;
  private readonly devConfigUpdateTimestamps: number[] = [];
  private setupComplete = false;
  private activityOpen = false;
  private audioBytesInTurn = 0;

  constructor(turnMode: LiveTurnMode, options?: { now?: () => number }) {
    this.turnMode = turnMode;
    this.now = options?.now ?? Date.now;
  }

  markSetupComplete(): void {
    this.setupComplete = true;
  }

  isSetupComplete(): boolean {
    return this.setupComplete;
  }

  isActivityOpen(): boolean {
    return this.activityOpen;
  }

  getAudioBytesInTurn(): number {
    return this.audioBytesInTurn;
  }

  /**
   * Resets per-turn audio counters after a translation turn completes or is interrupted.
   * In Auto mode, preserves `audioBytesInTurn` so concurrent full-duplex turns completing
   * never block an in-progress partner's `audioStreamEnd` flush.
   */
  onServerTurnEnded(): void {
    // In manual mode, closeManualActivity() already resets activityOpen & audioBytesInTurn
    // on Done. Never wipe a newer turn that is already accumulating audio if an earlier
    // turn's turnComplete arrives late on a reused socket.
    if (
      this.turnMode === 'manual' &&
      this.activityOpen &&
      this.audioBytesInTurn > 0
    ) {
      return;
    }
    this.activityOpen = false;
    if (this.turnMode === 'manual') {
      this.audioBytesInTurn = 0;
    }
  }

  /**
   * Records PCM16LE byte volume from an accepted binary KPA1 frame so manual
   * `activityEnd` (and auto `audioStreamEnd`) see real audio activity just like
   * legacy JSON base64 `{ audio }` frames.
   */
  recordBinaryAudioBytes(byteLen: number): boolean {
    if (!this.setupComplete) {
      return false;
    }
    if (
      typeof byteLen !== 'number' ||
      !Number.isFinite(byteLen) ||
      byteLen < 2 ||
      byteLen % 2 !== 0 ||
      byteLen > MAX_PROTOCOL_BINARY_AUDIO_BYTES
    ) {
      return false;
    }
    if (this.turnMode === 'manual' && !this.activityOpen) {
      this.activityOpen = true;
      this.audioBytesInTurn = 0;
    }
    this.audioBytesInTurn += byteLen;
    return true;
  }

  handleClientFrame(frame: ClientLiveFrame): LiveGuardResult {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      return { inputs: [] };
    }
    if ('type' in frame && frame.type === 'ping') {
      return { inputs: [], emitPong: true };
    }

    if ('type' in frame && frame.type === 'sessionInit') {
      return { inputs: [] };
    }

    // Never forward realtime audio, control, or context updates before setupComplete
    if (!this.setupComplete) {
      return { inputs: [] };
    }

    if (
      'type' in frame &&
      frame.type === 'toneUpdate' &&
      (frame.tone === 'couple' || frame.tone === 'casual' || frame.tone === 'polite')
    ) {
      return { inputs: [], toneUpdate: frame.tone };
    }

    if (
      'type' in frame &&
      frame.type === 'genderUpdate' &&
      (frame.enSpeakerGender === 'male' ||
        frame.enSpeakerGender === 'female' ||
        frame.enSpeakerGender === 'neutral') &&
      (frame.thSpeakerGender === 'male' ||
        frame.thSpeakerGender === 'female' ||
        frame.thSpeakerGender === 'neutral')
    ) {
      return {
        inputs: [],
        genderUpdate: {
          enSpeakerGender: frame.enSpeakerGender,
          thSpeakerGender: frame.thSpeakerGender,
        },
      };
    }

    if (
      'type' in frame &&
      frame.type === 'voiceOutputUpdate' &&
      typeof frame.muted === 'boolean'
    ) {
      return { inputs: [], voiceOutputMuted: frame.muted };
    }

    if ('type' in frame && frame.type === 'contextSeed') {
      const turns = sanitizeContextSeedTurns(frame.turns);
      if (turns.length > 0) {
        return { inputs: [], contextSeed: turns };
      }
      return { inputs: [] };
    }

    if ('type' in frame && frame.type === 'memoryUpdate') {
      const memoryUpdate = sanitizeMemoryUpdateFrame(frame);
      if (memoryUpdate) {
        return { inputs: [], memoryUpdate };
      }
      return { inputs: [] };
    }

    if ('type' in frame && frame.type === 'ambientUpdate') {
      const ambientUpdate = sanitizeAmbientUpdateFrame(frame);
      if (ambientUpdate) {
        return { inputs: [], ambientUpdate };
      }
      return { inputs: [] };
    }

    if ('type' in frame && frame.type === 'gatheringSpeakerUpdate') {
      const gatheringSpeakerUpdate = sanitizeGatheringSpeakerUpdateFrame(frame);
      if (gatheringSpeakerUpdate) {
        return { inputs: [], gatheringSpeakerUpdate };
      }
      return { inputs: [] };
    }

    if ('type' in frame && frame.type === 'devConfigUpdate') {
      const nowMs = this.now();
      while (
        this.devConfigUpdateTimestamps.length > 0 &&
        nowMs - (this.devConfigUpdateTimestamps[0] ?? 0) >=
          DEV_CONFIG_UPDATE_WINDOW_MS
      ) {
        this.devConfigUpdateTimestamps.shift();
      }
      if (
        this.devConfigUpdateTimestamps.length >=
        DEV_CONFIG_UPDATE_MAX_PER_WINDOW
      ) {
        return { inputs: [] };
      }
      const devConfigUpdate = sanitizeDevConfigUpdateFrame(frame);
      if (devConfigUpdate === undefined) {
        return { inputs: [] };
      }
      this.devConfigUpdateTimestamps.push(nowMs);
      return { inputs: [], devConfigUpdate };
    }

    if ('type' in frame && frame.type === 'partner_profile') {
      const merged: Record<string, unknown> = {};
      if (frame.partnerProfile === null) {
        return { inputs: [], partnerProfileUpdate: null };
      }
      const base = sanitizePartnerProfile(
        frame.partnerProfile ?? frame
      );
      if (!base) return { inputs: [] };
      merged.politeParticle = base.politeParticle;
      merged.register = base.register;
      merged.customGlossary = base.customGlossary;
      return { inputs: [], partnerProfileUpdate: base };
    }

    if ('type' in frame && frame.type === 'playback_progress') {
      const playbackProgress = sanitizePlaybackProgressFrame(frame);
      if (playbackProgress) {
        return { inputs: [], playbackProgress };
      }
      return { inputs: [] };
    }

    if ('type' in frame && frame.type === 'cancelPlayback') {
      const turnId =
        typeof frame.turnId === 'number' &&
        Number.isSafeInteger(frame.turnId) &&
        frame.turnId > 0
          ? frame.turnId
          : undefined;
      return { inputs: [], cancelPlayback: { turnId } };
    }

    if (
      'type' in frame &&
      frame.type === 'playbackState' &&
      (frame.state === 'started' || frame.state === 'ended')
    ) {
      const turnId =
        typeof frame.turnId === 'number' &&
        Number.isSafeInteger(frame.turnId) &&
        frame.turnId > 0
          ? frame.turnId
          : undefined;
      const remainingMs =
        typeof frame.remainingMs === 'number' &&
        Number.isFinite(frame.remainingMs)
          ? Math.max(0, Math.min(60_000, Math.round(frame.remainingMs)))
          : undefined;
      const hardwareTailMs =
        typeof frame.hardwareTailMs === 'number' &&
        Number.isFinite(frame.hardwareTailMs)
          ? Math.max(0, Math.min(1200, Math.round(frame.hardwareTailMs)))
          : undefined;
      const startsInMs =
        typeof frame.startsInMs === 'number' && Number.isFinite(frame.startsInMs)
          ? Math.max(0, Math.min(30_000, Math.round(frame.startsInMs)))
          : undefined;
      return {
        inputs: [],
        playbackState: {
          state: frame.state,
          turnId,
          remainingMs,
          hardwareTailMs,
          ...(startsInMs !== undefined ? { startsInMs } : {}),
        },
      };
    }

    if ('type' in frame && frame.type === 'activityStart') {
      // Lazy start: wait for the first real PCM audio chunk before sending activityStart
      // so a 0-byte tap never leaves an unclosed/empty activity on Gemini Live.
      return { inputs: [] };
    }

    // `audioStreamEnd` is the canonical auto-mode flush marker. Older iOS
    // clients (and manual taps forwarded by newer clients) send `activityEnd`
    // in Auto Live; treat it as an alias for `audioStreamEnd` so tapping
    // "Translate Now" always flushes the in-progress turn immediately.
    if (
      'type' in frame &&
      (frame.type === 'activityEnd' || frame.type === 'audioStreamEnd')
    ) {
      if (this.turnMode === 'manual') {
        return this.closeManualActivity();
      }
      if (this.audioBytesInTurn === 0) {
        return { inputs: [] };
      }
      this.audioBytesInTurn = 0;
      return { inputs: [{ audioStreamEnd: true }] };
    }

    if ('audio' in frame && typeof frame.audio === 'string') {
      const trimmedAudio = frame.audio.trim();
      if (
        !trimmedAudio ||
        trimmedAudio.length % 4 !== 0 ||
        !STRICT_BASE64_RE.test(trimmedAudio)
      ) {
        return { inputs: [] };
      }
      const byteLen = estimateBase64ByteLength(trimmedAudio);
      if (byteLen < 2 || byteLen % 2 !== 0 || byteLen > MAX_AUDIO_FRAME_BYTES) {
        return { inputs: [] };
      }

      const inputs: LiveRealtimeInputPayload[] = [];
      if (this.turnMode === 'manual' && !this.activityOpen) {
        this.activityOpen = true;
        this.audioBytesInTurn = 0;
        inputs.push({ activityStart: {} });
      }

      this.audioBytesInTurn += byteLen;
      inputs.push({
        audio: {
          data: trimmedAudio,
          mimeType: 'audio/pcm;rate=16000',
        },
      });
      return { inputs };
    }

    return { inputs: [] };
  }

  private closeManualActivity(): LiveGuardResult {
    if (!this.activityOpen || this.audioBytesInTurn === 0) {
      this.activityOpen = false;
      this.audioBytesInTurn = 0;
      return { inputs: [], emitEmptyTurnComplete: true };
    }

    const inputs: LiveRealtimeInputPayload[] = [];
    const minRequiredPad = Math.max(
      0,
      MIN_MANUAL_TURN_AUDIO_BYTES - this.audioBytesInTurn
    );
    const padBytes = Math.max(minRequiredPad, TRAILING_LOOKAHEAD_SILENCE_BYTES);
    inputs.push({
      audio: {
        data: createSilencePcmBase64(padBytes),
        mimeType: 'audio/pcm;rate=16000',
      },
    });

    inputs.push({ activityEnd: {} });
    this.activityOpen = false;
    this.audioBytesInTurn = 0;
    return { inputs };
  }
}
