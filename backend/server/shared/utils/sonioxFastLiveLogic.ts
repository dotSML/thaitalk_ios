import type {
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
} from '../types/translator.ts';
import {
  buildSonioxLiveStartConfig,
  extractStreamingTtsChunk,
  isInvalidLiveTranslationOutput,
  type SonioxLiveConfigParams,
  type SonioxLiveStartPayload,
  type SonioxStreamToken,
} from './sonioxLiveLogic.ts';
import {
  classifySonioxTokenLane,
  isStrayThirdLanguageNoiseToken,
  type SonioxLaneId,
} from './sonioxDuplexLogic.ts';
import {
  isForeignOrNoiseHallucination,
  isInterpreterMetaCommentary,
} from './translationLogic.ts';
import { deloopTranscript } from './liveTranscriptLogic.ts';
import { evaluateTranslationGuardrail } from './translationGuardrail.ts';
import {
  resolveDefaultAmericanSonioxVoice,
  resolveStarterMatchedSonioxVoice,
} from './sonioxVoiceMatcher.ts';

export const SONIOX_TTS_MODEL = 'tts-rt-v2';
export const SONIOX_TTS_EU_WS_URL = 'wss://tts-rt.eu.soniox.com/tts-websocket';
export const SONIOX_TTS_GLOBAL_WS_URL = 'wss://tts-rt.soniox.com/tts-websocket';
export const SONIOX_TTS_SAMPLE_RATE = 24000;

export const SONIOX_FAST_LIVE_MODEL = 'soniox-stt-rt-v6+soniox-tts-rt-v2';
export const SONIOX_FAST_TEXT_MODEL = 'soniox-stt-rt-v6+soniox-direct-text';

export const FAST_TRANSLATION_TRAILING_SETTLE_MS = 80;
export const FAST_TRANSLATION_MAX_SETTLE_MS = 260;
export const FAST_TRANSLATION_WAIT_AFTER_END_MS = 1200;
export const FAST_MANUAL_FINALIZE_SETTLE_MS = 220;
export const FAST_MANUAL_FINALIZE_MAX_SETTLE_MS = 600;
export const FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS = 900;
export const FAST_ECHO_SUPPRESS_WINDOW_MS = 450;
export const FAST_IDLE_PENDING_STALE_MS = 2000;
/** Brief window after a turn is flushed (including across STT rotation) for trailing translation tokens. */
export const FAST_RECENTLY_FLUSHED_TURN_MS = 1000;

export const DEFAULT_SIMULTANEOUS_MIN_START_CHARS = 22;
export const SIMULTANEOUS_PUNCT_MIN_COMPACT_CHARS = 8;
const SIMULTANEOUS_CLAUSE_PUNCT_RE = /[.!?…,;:—–\n]/;
const SIMULTANEOUS_THAI_COMBINING_MARK_RE =
  /(?:\u0E30|\u0E32|\u0E33|\u0E45|\u0E46|[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E])/;
const SIMULTANEOUS_COMPACT_CHAR_RE = /[\p{L}\p{M}\p{N}]/gu;
const SIMULTANEOUS_THAI_MAX_CHARS_HEADROOM = 12;
const SIMULTANEOUS_THAI_MAX_CHARS_FLOOR = 36;

const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/;
const THAI_SCRIPT_GLOBAL_RE = /[\u0E00-\u0E7F]/g;
const LATIN_SCRIPT_RE = /[A-Za-zÄÖÜÕäöüõŠŽšž]/;
const LATIN_SCRIPT_GLOBAL_RE = /[A-Za-zÄÖÜÕäöüõŠŽšž]/g;
const LEAKED_DIRECTIVE_RE =
  /\[(?:Translate\s+[A-Za-z]+\s*->|INTERPRETER\s+REGISTER\s+UPDATE)/i;
const PUNCTUATED_THAI_REPEAT_RE =
  /([\u0E00-\u0E7F]{2,16})(?:[\s,.;:!?…—–-]*\1){2,}/u;
const FAST_SPEECH_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * Detects any repetition loop (unspaced Thai/Latin, 1-4 word n-gram loops, or
 * punctuated Thai chunk repeats) via `deloopTranscript` + punctuated Thai regex.
 */
export function hasFastTranslationRepetitionLoop(text: string): boolean {
  if (!text) return false;
  if (deloopTranscript(text).hadLoop) return true;
  return PUNCTUATED_THAI_REPEAT_RE.test(text);
}

const FAST_INTERJECTION_TOKEN_SPLIT_RE = /(?:\s|[,;—–…]|\.{2,})+/u;
const FAST_INTERJECTION_OUTER_PUNCT_RE =
  /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const FAST_THAI_TRAILING_POLITE_PARTICLE_RE =
  /(?:ครับผม|นะครับ|นะคะ|ครับ|ค่ะ|คะ|นะ|จ้า)$/u;

function normalizeFastInterjectionTokens(text: string): string[] {
  return text
    .split(FAST_INTERJECTION_TOKEN_SPLIT_RE)
    .map((token) =>
      token
        .replace(FAST_INTERJECTION_OUTER_PUNCT_RE, '')
        .toLowerCase()
    )
    .filter((token) => token.length > 0);
}

/**
 * Allows a faithful spaced translation of a source-driven repeated interjection
 * (e.g. "No, no, no!" -> "ไม่ ไม่ ไม่!" / "ไม่ ไม่ ไม่ ครับ") while still
 * rejecting decoder repetition loops. Self-contained so Fast Live validation does
 * not depend on translationGuardrail internals.
 */
function isFaithfulRepeatedInterjection(
  sourceText: string,
  outputText: string
): boolean {
  const sourceTokens = normalizeFastInterjectionTokens(sourceText);
  if (sourceTokens.length === 0) return false;
  let sourceMaxRun = 1;
  let currentRun = 1;
  for (let i = 1; i < sourceTokens.length; i += 1) {
    if (sourceTokens[i] === sourceTokens[i - 1]) {
      currentRun += 1;
      if (currentRun > sourceMaxRun) sourceMaxRun = currentRun;
    } else {
      currentRun = 1;
    }
  }
  const coreOutput = normalizeFastInterjectionTokens(outputText);
  if (coreOutput.length === 0) return false;
  // Strip at most 1 trailing Thai polite particle from the output.
  const lastIndex = coreOutput.length - 1;
  const lastToken = coreOutput[lastIndex]!;
  const strippedLast = lastToken.replace(
    FAST_THAI_TRAILING_POLITE_PARTICLE_RE,
    ''
  );
  if (strippedLast !== lastToken) {
    if (strippedLast) {
      coreOutput[lastIndex] = strippedLast;
    } else {
      coreOutput.pop();
    }
  }
  if (coreOutput.length < 3 || coreOutput.length > 4) return false;
  const firstToken = coreOutput[0]!;
  if (!coreOutput.every((token) => token === firstToken)) return false;
  if (coreOutput.length > sourceMaxRun) return false;
  if (sourceTokens.length > sourceMaxRun + 1) return false;
  return true;
}

export interface SonioxTtsStreamConfigPayload {
  model: string;
  language: LanguageCode;
  voice: string;
  audio_format: 'pcm_s16le';
  sample_rate: number;
  stream_id: string;
  return_timestamps: boolean;
}

export interface SonioxTtsTextChunkPayload {
  stream_id: string;
  text: string;
  text_end: boolean;
}

export interface SonioxTtsCancelPayload {
  stream_id: string;
  cancel: true;
}

export interface SonioxTtsServerMessage {
  streamId: string;
  audio?: string;
  audioEnd: boolean;
  terminated: boolean;
  errorCode?: number;
  errorType?: string;
  errorMessage?: string;
  characterStartTimesSeconds?: number[];
  characterEndTimesSeconds?: number[];
}

/**
 * Builds the `stt-rt-v6` start payload for Fast Live with built-in real-time
 * two-way (or directional one-way) translation enabled directly inside Soniox.
 */
export function buildSonioxFastStartConfig(
  params: SonioxLiveConfigParams
): SonioxLiveStartPayload {
  const base = buildSonioxLiveStartConfig(params);
  const partnerLang: PartnerLanguage = params.partnerLang === 'et' ? 'et' : 'en';

  if (params.direction === 'auto') {
    return {
      ...base,
      translation: {
        type: 'two_way',
        language_a: 'th',
        language_b: partnerLang,
      },
    };
  }

  const targetLang: LanguageCode =
    params.direction === 'en-to-th' || params.direction === 'et-to-th'
      ? 'th'
      : params.direction === 'th-to-et'
      ? 'et'
      : 'en';

  return {
    ...base,
    translation: {
      type: 'one_way',
      target_language: targetLang,
    },
  };
}

/**
 * Selects a natural Soniox `tts-rt-v2` universal voice matching the speaker's gender.
 * Every Soniox `tts-rt-v2` voice speaks Thai, English, and Estonian natively.
 * - `voiceAutoMatch === false`: strictly default American gender-only voices
 *   (`Adrian` male, `Grace` female/neutral), ignoring source language.
 * - `voiceAutoMatch === true`: accented starter preset matching gender + source
 *   language until acoustic matching locks a closer preset voice.
 * - Options omitted (legacy callers): preserves Thai accent starter presets for
 *   `sourceLang === 'th'` and default American gender-only voices otherwise.
 */
export function resolveSonioxTtsVoice(
  speakerGender: SpeakerGender,
  sourceLang?: LanguageCode,
  options?: { voiceAutoMatch?: boolean }
): string {
  if (options?.voiceAutoMatch === false) {
    return resolveDefaultAmericanSonioxVoice(speakerGender);
  }
  if (options?.voiceAutoMatch === true) {
    return resolveStarterMatchedSonioxVoice(speakerGender, sourceLang);
  }
  if (sourceLang === 'th') {
    return resolveStarterMatchedSonioxVoice(speakerGender, 'th');
  }
  return resolveDefaultAmericanSonioxVoice(speakerGender);
}

export function resolveSonioxFastSpeakerGender(params: {
  sourceLang: LanguageCode;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
}): SpeakerGender {
  return params.sourceLang === 'th'
    ? params.thSpeakerGender
    : params.enSpeakerGender;
}

export function buildSonioxTtsStreamConfig(params: {
  streamId: string;
  targetLang: LanguageCode;
  voice: string;
}): SonioxTtsStreamConfigPayload {
  return {
    model: SONIOX_TTS_MODEL,
    language: params.targetLang,
    voice: params.voice,
    audio_format: 'pcm_s16le',
    sample_rate: SONIOX_TTS_SAMPLE_RATE,
    stream_id: params.streamId,
    return_timestamps: true,
  };
}

export function buildSonioxTtsTextChunk(params: {
  streamId: string;
  text: string;
  textEnd: boolean;
}): SonioxTtsTextChunkPayload {
  return {
    stream_id: params.streamId,
    text: params.text,
    text_end: params.textEnd,
  };
}

export function buildSonioxTtsCancelMessage(
  streamId: string
): SonioxTtsCancelPayload {
  return {
    stream_id: streamId,
    cancel: true,
  };
}

function parseFiniteNumberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const numbers = value.filter(
    (entry): entry is number =>
      typeof entry === 'number' && Number.isFinite(entry)
  );
  return numbers.length > 0 ? numbers : undefined;
}

export function parseSonioxTtsServerMessage(
  raw: string
): SonioxTtsServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const streamId = typeof obj.stream_id === 'string' ? obj.stream_id : '';
    const audio =
      typeof obj.audio === 'string' && obj.audio.length > 0
        ? obj.audio
        : undefined;
    const audioEnd = obj.audio_end === true;
    const terminated = obj.terminated === true;
    const errorCode =
      typeof obj.error_code === 'number' && Number.isFinite(obj.error_code)
        ? obj.error_code
        : undefined;
    const errorType =
      typeof obj.error_type === 'string' && obj.error_type.trim()
        ? obj.error_type.trim()
        : undefined;
    const errorMessage =
      typeof obj.error_message === 'string' && obj.error_message.trim()
        ? obj.error_message.trim()
        : undefined;
    const nestedTimestamps =
      obj.timestamps &&
      typeof obj.timestamps === 'object' &&
      !Array.isArray(obj.timestamps)
        ? (obj.timestamps as Record<string, unknown>)
        : null;
    const characterStartTimesSeconds = parseFiniteNumberArray(
      obj.character_start_times_seconds ??
        nestedTimestamps?.character_start_times_seconds
    );
    const characterEndTimesSeconds = parseFiniteNumberArray(
      obj.character_end_times_seconds ??
        nestedTimestamps?.character_end_times_seconds
    );
    return {
      streamId,
      audio,
      audioEnd,
      terminated,
      errorCode,
      errorType,
      errorMessage,
      ...(characterStartTimesSeconds
        ? { characterStartTimesSeconds }
        : {}),
      ...(characterEndTimesSeconds ? { characterEndTimesSeconds } : {}),
    };
  } catch {
    return null;
  }
}

export interface FastFrameSplitResult {
  originalTokens: SonioxStreamToken[];
  finalizedTranslationsByLane: Map<SonioxLaneId, string>;
  lastLane: SonioxLaneId;
}

export interface FastFrameSegment {
  /**
   * Original spoken tokens with any trailing `<end>` / `<fin>` kept glued in the
   * same segment so `SonioxLiveTurnAssembler` preserves prior provisional tokens.
   */
  originalTokens: SonioxStreamToken[];
  /** Non-control speech lanes present in `originalTokens` (excludes bare punctuation/control markers). */
  activeSpeechLanes: SonioxLaneId[];
  /** Finalized translation deltas belonging to this segment, dispatched before the next segment's originals. */
  finalizedTranslationsByLane: Map<SonioxLaneId, string>;
}

export interface FastFrameSegmentedResult {
  segments: FastFrameSegment[];
  lastLane: SonioxLaneId;
  lastSpeakerByLane?: Map<SonioxLaneId, string>;
}

export interface SegmentSonioxFastFrameOptions {
  splitOnSpeakerChange?: boolean;
  initialSpeakerByLane?: ReadonlyMap<SonioxLaneId, string>;
}

function classifyOriginalTokenLane(
  tok: SonioxStreamToken,
  partnerLang: PartnerLanguage,
  laneMode: boolean
): SonioxLaneId | null {
  if (!laneMode) return 'all';
  return classifySonioxTokenLane(tok, partnerLang);
}

function classifyTranslationTokenSourceLane(
  tok: SonioxStreamToken,
  partnerLang: PartnerLanguage,
  laneMode: boolean
): SonioxLaneId | null {
  if (!laneMode) return 'all';

  const src = (tok.source_language ?? '').trim().toLowerCase().slice(0, 2);
  if (src === 'th') return 'th';
  if (src === partnerLang || src === 'en' || src === 'et') return 'partner';

  // Target language is the opposite of the speaker's source lane in two-way translation
  const target = (tok.language ?? '').trim().toLowerCase().slice(0, 2);
  if (target === 'th') return 'partner';
  if (target === partnerLang || target === 'en' || target === 'et') return 'th';

  const text = typeof tok.text === 'string' ? tok.text : '';
  if (THAI_SCRIPT_RE.test(text)) return 'partner';
  if (LATIN_SCRIPT_RE.test(text)) return 'th';
  return null;
}

/**
 * True when a fast translation token carries an explicit third-language
 * `source_language` outside the allowed `{ th, partnerLang }` pair. Preserves
 * the documented Estonian `en`/`fi` exemption for Latin loanwords / mis-LID.
 */
function isExplicitThirdLanguageTranslationSource(
  tok: SonioxStreamToken,
  partnerLang: PartnerLanguage
): boolean {
  const src = (tok.source_language ?? '').trim().toLowerCase().slice(0, 2);
  if (!src) return false;
  if (src === 'th' || src === partnerLang) return false;
  if (partnerLang === 'et' && (src === 'en' || src === 'fi')) return false;
  return true;
}

function resolveFinalizedTranslationDelta(
  tok: SonioxStreamToken,
  partnerLang: PartnerLanguage,
  laneMode: boolean,
  fallbackLane: SonioxLaneId
): { lane: SonioxLaneId; text: string } | null {
  if (!tok.is_final) return null;
  if (isExplicitThirdLanguageTranslationSource(tok, partnerLang)) return null;
  const text = typeof tok.text === 'string' ? tok.text : '';
  return {
    lane:
      classifyTranslationTokenSourceLane(tok, partnerLang, laneMode) ??
      fallbackLane,
    text,
  };
}

function appendMapText(
  map: Map<SonioxLaneId, string>,
  lane: SonioxLaneId,
  text: string
): void {
  map.set(lane, (map.get(lane) ?? '') + text);
}

/**
 * Separates a Soniox `stt-rt-v6` message's tokens into:
 * 1. Original spoken tokens + `<end>`/`<fin>` markers (fed to `SonioxLanguageLaneRouter`), and
 * 2. Finalized `translation_status: 'translation'` deltas grouped by source speaker lane.
 * Also returns the ending `lastLane` so callers can persist lane state across translation-only frames.
 */
export function splitSonioxFastFrameTokens(
  tokens: SonioxStreamToken[],
  partnerLang: PartnerLanguage,
  laneMode: boolean,
  fallbackLane: SonioxLaneId = laneMode ? 'partner' : 'all'
): FastFrameSplitResult {
  const originalTokens: SonioxStreamToken[] = [];
  const finalizedTranslationsByLane = new Map<SonioxLaneId, string>();
  let lastLane: SonioxLaneId = laneMode ? fallbackLane : 'all';

  for (const tok of tokens) {
    const text = typeof tok.text === 'string' ? tok.text : '';
    if (!text) continue;

    if (tok.translation_status === 'translation') {
      const resolved = resolveFinalizedTranslationDelta(
        tok,
        partnerLang,
        laneMode,
        lastLane
      );
      if (!resolved) continue;
      lastLane = resolved.lane;
      appendMapText(finalizedTranslationsByLane, resolved.lane, resolved.text);
      continue;
    }

    originalTokens.push(tok);
    if (laneMode && text !== '<end>' && text !== '<fin>') {
      const origLane = classifyOriginalTokenLane(tok, partnerLang, laneMode);
      if (origLane) {
        lastLane = origLane;
      }
    }
  }

  return { originalTokens, finalizedTranslationsByLane, lastLane };
}

/**
 * Segments a Soniox `stt-rt-v6` token frame along `<end>` / `<fin>` boundaries so:
 * - Each turn's original tokens and its `<end>` / `<fin>` stay glued in the same
 *   `laneRouter.pushMessage` call (preventing `SonioxLiveTurnAssembler` from wiping
 *   provisional tokens on `<fin>`).
 * - Translations belonging to Turn 1 (whether emitted immediately before OR immediately
 *   after `<end>` / `<fin>`) are delivered to `FastLiveTranslationCoordinator` BEFORE
 *   Turn 2's opening original tokens seal Turn 1.
 * - `lastLane` is persisted across frames so untagged punctuation/digits in a
 *   translation-only frame stay in the active speaker's lane instead of leaking into `'partner'`.
 */
export function segmentSonioxFastFrameTokens(
  tokens: SonioxStreamToken[],
  partnerLang: PartnerLanguage,
  laneMode: boolean,
  fallbackLane: SonioxLaneId = laneMode ? 'partner' : 'all',
  splitOrOptions?: boolean | SegmentSonioxFastFrameOptions,
  initialSpeakerByLaneArg?: ReadonlyMap<SonioxLaneId, string>
): FastFrameSegmentedResult {
  const splitOnSpeakerChange =
    typeof splitOrOptions === 'boolean'
      ? splitOrOptions
      : splitOrOptions?.splitOnSpeakerChange === true;
  const initialSpeakerByLane =
    typeof splitOrOptions === 'boolean'
      ? initialSpeakerByLaneArg
      : splitOrOptions?.initialSpeakerByLane;
  const activeOrigSpeakerByLane = new Map<SonioxLaneId, string>(
    initialSpeakerByLane ?? []
  );
  const segments: FastFrameSegment[] = [];
  let lastLane: SonioxLaneId = laneMode ? fallbackLane : 'all';

  let currentOriginalTokens: SonioxStreamToken[] = [];
  let currentActiveSpeechLanes = new Set<SonioxLaneId>();
  let currentTranslationsByLane = new Map<SonioxLaneId, string>();
  let sawBoundary = false;
  let sawPostBoundaryTranslation = false;

  const flushSegment = () => {
    if (
      currentOriginalTokens.length === 0 &&
      currentTranslationsByLane.size === 0
    ) {
      return;
    }
    segments.push({
      originalTokens: currentOriginalTokens,
      activeSpeechLanes: Array.from(currentActiveSpeechLanes),
      finalizedTranslationsByLane: currentTranslationsByLane,
    });
    currentOriginalTokens = [];
    currentActiveSpeechLanes = new Set<SonioxLaneId>();
    currentTranslationsByLane = new Map<SonioxLaneId, string>();
    sawBoundary = false;
    sawPostBoundaryTranslation = false;
  };

  for (const tok of tokens) {
    const text = typeof tok.text === 'string' ? tok.text : '';
    if (!text) continue;

    if (tok.translation_status === 'translation') {
      const resolved = resolveFinalizedTranslationDelta(
        tok,
        partnerLang,
        laneMode,
        lastLane
      );
      if (!resolved) continue;
      lastLane = resolved.lane;
      appendMapText(currentTranslationsByLane, resolved.lane, resolved.text);
      if (sawBoundary) {
        sawPostBoundaryTranslation = true;
      }
      continue;
    }

    if (isStrayThirdLanguageNoiseToken(tok, partnerLang)) {
      // Forward the token untouched so `SonioxLanguageLaneRouter` still counts
      // `onStrayNoiseTokens` and strips it, without marking any lane active or
      // disturbing speaker-change / boundary segmentation.
      currentOriginalTokens.push(tok);
      continue;
    }

    const isBoundary = text === '<end>' || text === '<fin>';
    if (isBoundary) {
      if (sawBoundary && sawPostBoundaryTranslation) {
        flushSegment();
      }
      currentOriginalTokens.push(tok);
      sawBoundary = true;
      // Reset active speaker tracking at utterance boundaries so the next
      // utterance starts fresh instead of bleeding its speaker identity.
      activeOrigSpeakerByLane.clear();
      continue;
    }

    const classifiedLane = classifyOriginalTokenLane(
      tok,
      partnerLang,
      laneMode
    );
    if (splitOnSpeakerChange && tok.is_final && FAST_SPEECH_CHAR_RE.test(text)) {
      const speaker =
        typeof tok.speaker === 'string' ? tok.speaker.trim() : '';
      if (speaker) {
        const speechLane: SonioxLaneId = laneMode
          ? classifiedLane ?? lastLane
          : 'all';
        const prevSpeaker = activeOrigSpeakerByLane.get(speechLane);
        if (
          prevSpeaker &&
          prevSpeaker !== speaker &&
          (currentOriginalTokens.length > 0 ||
            currentTranslationsByLane.size > 0)
        ) {
          // Flush Speaker 1's originals + translations BEFORE appending
          // Speaker 2's opening original token so Turn 1 seals cleanly.
          flushSegment();
        }
        activeOrigSpeakerByLane.set(speechLane, speaker);
      }
    }

    // A non-boundary original token after `<end>`/`<fin>`, OR after leading translation
    // tokens at the start of a frame (e.g. `[late_trans1, orig2, trans2]` when Turn 1
    // dispatched in a prior frame), starts a new segment so the previous turn's
    // translations attach before the next turn's speech seals Turn 1.
    if (
      sawBoundary ||
      (currentOriginalTokens.length === 0 &&
        currentTranslationsByLane.size > 0)
    ) {
      flushSegment();
    }

    currentOriginalTokens.push(tok);
    if (classifiedLane) {
      lastLane = classifiedLane;
    }
    if (FAST_SPEECH_CHAR_RE.test(text)) {
      const speechLane: SonioxLaneId = laneMode
        ? classifiedLane ?? lastLane
        : 'all';
      currentActiveSpeechLanes.add(speechLane);
    }
  }

  flushSegment();
  return { segments, lastLane, lastSpeakerByLane: activeOrigSpeakerByLane };
}

/**
 * Zero-latency target-script check for Fast Live output release:
 * returns `true` on the very first token when target-language script is present
 * (or for numeric-only outputs), and `false` ONLY for zero-target-script prefixes
 * (such as a leading English loanword `"Grab"` before Thai text, or a same-language
 * echo `"Hello"` when `targetLang === 'th'`) so those hold briefly without leaking
 * or being prematurely killed by `isFinal: true`.
 */
export function hasTargetScriptForFastRelease(
  text: string,
  targetLang: LanguageCode
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const thaiCount = trimmed.match(THAI_SCRIPT_GLOBAL_RE)?.length ?? 0;
  const latinCount = trimmed.match(LATIN_SCRIPT_GLOBAL_RE)?.length ?? 0;
  if (thaiCount === 0 && latinCount === 0) {
    return /\d/.test(trimmed);
  }
  if (targetLang === 'th') {
    return thaiCount > 0;
  }
  return latinCount > 0 && latinCount >= thaiCount;
}

/**
 * Extracts the first clause/phrase of a finalized mid-utterance translation for
 * Simultaneous Speech streaming TTS:
 * - Releases early on a clause punctuation boundary (`,.!?…,;:—–\n`) once the
 *   prefix has at least `SIMULTANEOUS_PUNCT_MIN_COMPACT_CHARS` letters/digits,
 *   or on a complete short sentence ending in `.!?…`.
 * - Otherwise delegates to `extractStreamingTtsChunk` with `minBreakChars`
 *   (`simultaneousMinStartChars`) and a Thai-safe max of
 *   `max(minStartChars + 12, 36)` so unspaced Thai never splits before combining
 *   vowels/tone marks or leaves trailing leading vowels (`เ แ โ ใ ไ`).
 */
export function extractSimultaneousStartChunk(
  pending: string,
  targetLang: LanguageCode,
  minStartChars = DEFAULT_SIMULTANEOUS_MIN_START_CHARS
): { emit: string; remainder: string } {
  if (!pending || !pending.trim()) {
    return { emit: '', remainder: pending };
  }
  const safeMinStartChars = Math.max(
    1,
    Math.floor(
      Number.isFinite(minStartChars) && minStartChars > 0
        ? minStartChars
        : DEFAULT_SIMULTANEOUS_MIN_START_CHARS
    )
  );

  for (let i = 0; i < pending.length; i++) {
    const ch = pending[i]!;
    if (!SIMULTANEOUS_CLAUSE_PUNCT_RE.test(ch)) continue;
    const isSentenceEnd =
      ch === '.' || ch === '!' || ch === '?' || ch === '…';
    // Never release on a decimal separator ("3.14") mid-number.
    if (ch === '.' && /\d/.test(pending[i + 1] ?? '')) continue;

    let cut = i + 1;
    while (
      cut < pending.length &&
      SIMULTANEOUS_THAI_COMBINING_MARK_RE.test(pending[cut]!)
    ) {
      cut += 1;
    }
    while (cut < pending.length && pending[cut] === ' ') {
      cut += 1;
    }

    const compactCount =
      pending.slice(0, i).match(SIMULTANEOUS_COMPACT_CHAR_RE)?.length ?? 0;
    if (
      compactCount >= SIMULTANEOUS_PUNCT_MIN_COMPACT_CHARS ||
      (isSentenceEnd && compactCount > 0)
    ) {
      return {
        emit: pending.slice(0, cut),
        remainder: pending.slice(cut),
      };
    }
  }

  return extractStreamingTtsChunk(pending, targetLang, {
    minBreakChars: safeMinStartChars,
    thaiMaxChars: Math.max(
      safeMinStartChars + SIMULTANEOUS_THAI_MAX_CHARS_HEADROOM,
      SIMULTANEOUS_THAI_MAX_CHARS_FLOOR
    ),
  });
}

/**
 * Lightweight mid-stream validation for Fast Live: blocks leaked directives,
 * meta-commentary, third-language script hallucinations, and obvious wrong-language
 * drift without falsely rejecting leading loanwords or incomplete phrases.
 */
export function isInvalidFastTranslationMidStream(params: {
  outputText: string;
  sourceText: string;
  targetLang: LanguageCode;
  partnerLang: PartnerLanguage;
  knownTerms?: string[];
}): boolean {
  const outClean = params.outputText.replace(/\s+/g, ' ').trim();
  if (!outClean) return false;
  const faithfulRepeatedInterjection = isFaithfulRepeatedInterjection(
    params.sourceText,
    outClean
  );
  if (
    !faithfulRepeatedInterjection &&
    hasFastTranslationRepetitionLoop(outClean)
  ) {
    return true;
  }
  if (LEAKED_DIRECTIVE_RE.test(outClean)) return true;
  if (
    isInterpreterMetaCommentary(outClean, params.sourceText, params.partnerLang)
  ) {
    return true;
  }
  if (
    isInvalidLiveTranslationOutput({
      outputText: outClean,
      sourceText: params.sourceText,
      targetLang: params.targetLang,
      isFinal: false,
      knownTerms: params.knownTerms,
    })
  ) {
    return true;
  }
  // Reject non-EN/ET/TH scripts mid-stream once letters appear
  const thaiCount = outClean.match(THAI_SCRIPT_GLOBAL_RE)?.length ?? 0;
  const latinCount = outClean.match(LATIN_SCRIPT_GLOBAL_RE)?.length ?? 0;
  if (
    thaiCount === 0 &&
    latinCount === 0 &&
    /\p{L}/u.test(outClean) &&
    isForeignOrNoiseHallucination(outClean, params.partnerLang)
  ) {
    return true;
  }
  return false;
}

/**
 * Strict final validation for Fast Live completed turns (executed ONLY on final
 * completion, never on partial opening prefixes).
 */
export function isInvalidFastTranslationFinal(params: {
  outputText: string;
  sourceText: string;
  targetLang: LanguageCode;
  partnerLang: PartnerLanguage;
  knownTerms?: string[];
}): boolean {
  const outClean = params.outputText.replace(/\s+/g, ' ').trim();
  if (!outClean) return true;
  const faithfulRepeatedInterjection = isFaithfulRepeatedInterjection(
    params.sourceText,
    outClean
  );
  if (
    !faithfulRepeatedInterjection &&
    hasFastTranslationRepetitionLoop(outClean)
  ) {
    return true;
  }
  if (LEAKED_DIRECTIVE_RE.test(outClean)) return true;
  if (
    isInterpreterMetaCommentary(outClean, params.sourceText, params.partnerLang)
  ) {
    return true;
  }
  const faithfulAllowedRepeatedInterjection =
    faithfulRepeatedInterjection &&
    /^[\u0E00-\u0E7F\p{Script=Latin}\p{N}\p{P}\p{S}\s]*$/u.test(outClean);
  if (
    isForeignOrNoiseHallucination(outClean, params.partnerLang) &&
    !faithfulAllowedRepeatedInterjection
  ) {
    return true;
  }
  if (faithfulAllowedRepeatedInterjection) {
    // Preserve isInvalidLiveTranslationOutput's script/bloat/echo checks while
    // exempting only its repeated-token hallucination loop rejection.
    const thaiCount = outClean.match(THAI_SCRIPT_GLOBAL_RE)?.length ?? 0;
    const latinCount = outClean.match(LATIN_SCRIPT_GLOBAL_RE)?.length ?? 0;
    const srcCompact = params.sourceText
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    const outCompact = outClean
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    if (srcCompact.length > 0 && srcCompact.length <= 8 && outClean.length > 95) {
      return true;
    }
    if (params.targetLang === 'th') {
      if (thaiCount === 0 && latinCount >= 4) return true;
    } else if (
      (thaiCount > latinCount && thaiCount >= 4) ||
      (thaiCount >= 2 && latinCount === 0)
    ) {
      return true;
    }
    if (
      srcCompact.length >= 4 &&
      /\p{L}/u.test(srcCompact) &&
      outCompact === srcCompact
    ) {
      return true;
    }
  } else if (
    isInvalidLiveTranslationOutput({
      outputText: outClean,
      sourceText: params.sourceText,
      targetLang: params.targetLang,
      isFinal: true,
      knownTerms: params.knownTerms,
    })
  ) {
    return true;
  }
  const guardrail = evaluateTranslationGuardrail({
    sourceText: params.sourceText,
    outputText: outClean,
    targetLang: params.targetLang,
    sourceLang: params.targetLang === 'th' ? params.partnerLang : 'th',
  });
  if (
    !guardrail.ok &&
    !(
      faithfulRepeatedInterjection && guardrail.reason === 'repetition_loop'
    )
  ) {
    return true;
  }
  return false;
}

type TimerHandle = ReturnType<typeof setTimeout> | number;

export interface FastTranslationCoordinatorCallbacks {
  onOutputTranscript: (
    delta: string,
    turnId: number,
    langs?: { sourceLang: LanguageCode; targetLang: LanguageCode }
  ) => void;
  onStartTts: (params: {
    turnId: number;
    sourceLang: LanguageCode;
    targetLang: LanguageCode;
    initialText: string;
  }) => void;
  onAppendTts: (turnId: number, delta: string) => void;
  onFinishTts: (turnId: number, fullText: string) => void;
  onTurnEmpty: (
    turnId: number,
    langs: { sourceLang: LanguageCode; targetLang: LanguageCode }
  ) => void;
  /** Optional hook to abort an already-opened mid-utterance TTS stream when its turn is dropped as echo/hygiene. */
  onCancelTurnTts?: (turnId: number) => void;
}

interface DispatchedFastTurnState {
  turnId: number;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  totalText: string;
  ttsOpened: boolean;
  ttsFinished: boolean;
  dispatchedAt: number;
  firstTextAt: number;
  trailingSettleMs: number;
  maxSettleMs: number;
  settleTimer: TimerHandle | null;
  waitTimer: TimerHandle | null;
  speakerId?: string;
  isSpeakerSplit?: boolean;
}

interface FastLaneTranslationState {
  pendingTranslation: string;
  pendingTranslationUpdatedAt: number;
  hasActiveSpeech: boolean;
  activeUnheldTurnId: number | null;
  activeTtsOpenedTurnId: number | null;
  emittedTtsPrefixLen: number;
  emittedPreviewForPending: string;
  activeSpeakerId: string | undefined;
  dispatched: DispatchedFastTurnState | null;
  suppressEchoUntilMs: number;
  suppressOrphanDeltaUntilMs: number;
}

export interface FastTranslationCoordinatorOptions {
  callbacks: FastTranslationCoordinatorCallbacks;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  trailingSettleMs?: number;
  maxSettleMs?: number;
  waitAfterEndMs?: number;
  manualFinalizeSettleMs?: number;
  manualFinalizeMaxSettleMs?: number;
  manualFinalizeWaitEmptyMs?: number;
  simultaneousEnabled?: boolean;
  simultaneousMinStartChars?: number;
}

interface RecentlyFlushedFastTurn {
  turnId: number;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  text: string;
  flushedAt: number;
}

function normalizeFastSpeakerId(speakerId?: string): string | undefined {
  if (typeof speakerId !== 'string') return undefined;
  const trimmed = speakerId.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Coordinates Soniox `stt-rt-v6` real-time translation tokens with turn dispatch
 * and streaming `tts-rt-v2` synthesis per language lane:
 * - Streams live translated captions immediately for unheld turns.
 * - Starts TTS with zero wait as soon as `<end>` / `<fin>` dispatches a turn with text,
 *   while keeping the TTS stream open briefly (idle-reset `80ms` trailing settle capped at
 *   `260ms` auto / `220ms` manual) so any trailing post-boundary translation tokens append
 *   seamlessly without clipping.
 * - Handles turns whose translation tokens arrive slightly after `<end>` or `<fin>`
 *   cleanly without dropping manual turns at 0ms or leaking tokens into the next turn.
 * - Seals settled turns whenever new speech enters a lane (even while echo-held),
 *   checks echo suppression before `lane.dispatched`, and discards stale idle tokens.
 */
export class FastLiveTranslationCoordinator {
  private readonly callbacks: FastTranslationCoordinatorCallbacks;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private trailingSettleMs: number;
  private maxSettleMs: number;
  private readonly waitAfterEndMs: number;
  private readonly manualFinalizeSettleMs: number;
  private readonly manualFinalizeMaxSettleMs: number;
  private readonly manualFinalizeWaitEmptyMs: number;
  private simultaneousEnabled: boolean;
  private simultaneousMinStartChars: number;
  private readonly lanes = new Map<SonioxLaneId, FastLaneTranslationState>();
  private readonly recentlyFlushedByLane = new Map<
    SonioxLaneId,
    RecentlyFlushedFastTurn
  >();
  private readonly rejectedTurnIds = new Set<number>();

  constructor(options: FastTranslationCoordinatorOptions) {
    this.callbacks = options.callbacks;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.trailingSettleMs =
      options.trailingSettleMs ?? FAST_TRANSLATION_TRAILING_SETTLE_MS;
    this.maxSettleMs = options.maxSettleMs ?? FAST_TRANSLATION_MAX_SETTLE_MS;
    this.waitAfterEndMs =
      options.waitAfterEndMs ?? FAST_TRANSLATION_WAIT_AFTER_END_MS;
    this.manualFinalizeSettleMs =
      options.manualFinalizeSettleMs ?? FAST_MANUAL_FINALIZE_SETTLE_MS;
    this.manualFinalizeMaxSettleMs =
      options.manualFinalizeMaxSettleMs ?? FAST_MANUAL_FINALIZE_MAX_SETTLE_MS;
    this.manualFinalizeWaitEmptyMs =
      options.manualFinalizeWaitEmptyMs ?? FAST_MANUAL_FINALIZE_WAIT_EMPTY_MS;
    this.simultaneousEnabled = options.simultaneousEnabled === true;
    this.simultaneousMinStartChars =
      typeof options.simultaneousMinStartChars === 'number' &&
      Number.isFinite(options.simultaneousMinStartChars) &&
      options.simultaneousMinStartChars > 0
        ? Math.max(1, Math.round(options.simultaneousMinStartChars))
        : DEFAULT_SIMULTANEOUS_MIN_START_CHARS;
  }

  updateTuning(tuning: {
    trailingSettleMs?: number;
    maxSettleMs?: number;
    simultaneousEnabled?: boolean;
    simultaneousMinStartChars?: number;
  }): void {
    const hasTrailing =
      typeof tuning.trailingSettleMs === 'number' &&
      Number.isFinite(tuning.trailingSettleMs);
    const hasMax =
      typeof tuning.maxSettleMs === 'number' &&
      Number.isFinite(tuning.maxSettleMs);
    if (hasTrailing) {
      this.trailingSettleMs = Math.max(0, Math.round(tuning.trailingSettleMs!));
    }
    if (hasMax) {
      this.maxSettleMs = Math.max(0, Math.round(tuning.maxSettleMs!));
    }
    if (this.maxSettleMs < this.trailingSettleMs) {
      if (hasMax && !hasTrailing) {
        this.trailingSettleMs = this.maxSettleMs;
      } else {
        this.maxSettleMs = this.trailingSettleMs;
      }
    }
    if (typeof tuning.simultaneousEnabled === 'boolean') {
      this.simultaneousEnabled = tuning.simultaneousEnabled;
    }
    if (
      typeof tuning.simultaneousMinStartChars === 'number' &&
      Number.isFinite(tuning.simultaneousMinStartChars) &&
      tuning.simultaneousMinStartChars > 0
    ) {
      this.simultaneousMinStartChars = Math.max(
        1,
        Math.round(tuning.simultaneousMinStartChars)
      );
    }
  }

  setSimultaneousEnabled(enabled: boolean): void {
    this.simultaneousEnabled = enabled === true;
  }

  private getLane(laneId: SonioxLaneId): FastLaneTranslationState {
    let state = this.lanes.get(laneId);
    if (!state) {
      state = {
        pendingTranslation: '',
        pendingTranslationUpdatedAt: 0,
        hasActiveSpeech: false,
        activeUnheldTurnId: null,
        activeTtsOpenedTurnId: null,
        emittedTtsPrefixLen: 0,
        emittedPreviewForPending: '',
        activeSpeakerId: undefined,
        dispatched: null,
        suppressEchoUntilMs: 0,
        suppressOrphanDeltaUntilMs: 0,
      };
      this.lanes.set(laneId, state);
    }
    return state;
  }

  /**
   * Streams mid-utterance translation clauses into `onStartTts` / `onAppendTts`
   * while an unheld active turn is still open (never for echo-held turns where
   * `activeUnheldTurnId === null`).
   */
  private maybeStreamSimultaneousForActiveLane(
    lane: FastLaneTranslationState,
    langs?: { sourceLang: LanguageCode; targetLang: LanguageCode }
  ): void {
    if (!this.simultaneousEnabled || lane.activeUnheldTurnId === null) return;
    if (!langs) return;
    const turnId = lane.activeUnheldTurnId;
    if (lane.activeTtsOpenedTurnId !== turnId) {
      const { emit, remainder } = extractSimultaneousStartChunk(
        lane.pendingTranslation,
        langs.targetLang,
        this.simultaneousMinStartChars
      );
      if (!emit.trim()) return;
      lane.activeTtsOpenedTurnId = turnId;
      lane.emittedTtsPrefixLen = lane.pendingTranslation.length - remainder.length;
      this.callbacks.onStartTts({
        turnId,
        sourceLang: langs.sourceLang,
        targetLang: langs.targetLang,
        initialText: emit,
      });
      if (remainder.length > 0) {
        this.callbacks.onAppendTts(turnId, remainder);
        lane.emittedTtsPrefixLen = lane.pendingTranslation.length;
      }
      return;
    }
    const newTail = lane.pendingTranslation.slice(lane.emittedTtsPrefixLen);
    if (!newTail) return;
    lane.emittedTtsPrefixLen = lane.pendingTranslation.length;
    this.callbacks.onAppendTts(turnId, newTail);
  }

  private clearDispatchedTimers(d: DispatchedFastTurnState): void {
    if (d.settleTimer !== null) {
      this.clearTimer(d.settleTimer);
      d.settleTimer = null;
    }
    if (d.waitTimer !== null) {
      this.clearTimer(d.waitTimer);
      d.waitTimer = null;
    }
  }

  private finalizeDispatchedTurn(
    laneId: SonioxLaneId,
    options?: { suppressRecentlyFlushed?: boolean }
  ): void {
    const lane = this.getLane(laneId);
    const d = lane.dispatched;
    if (!d) return;
    lane.dispatched = null;
    this.clearDispatchedTimers(d);
    const speakerChangedFromLane =
      d.speakerId !== undefined &&
      lane.activeSpeakerId !== undefined &&
      d.speakerId !== lane.activeSpeakerId &&
      (lane.hasActiveSpeech || lane.activeUnheldTurnId !== null);
    const isSpeakerSplitActive =
      d.isSpeakerSplit === true &&
      (lane.hasActiveSpeech ||
        lane.activeUnheldTurnId !== null ||
        (d.speakerId !== undefined &&
          lane.activeSpeakerId !== undefined &&
          d.speakerId !== lane.activeSpeakerId));
    const suppressRecentlyFlushed =
      options?.suppressRecentlyFlushed === true ||
      speakerChangedFromLane ||
      isSpeakerSplitActive;
    if (this.rejectedTurnIds.has(d.turnId)) {
      this.recentlyFlushedByLane.delete(laneId);
    } else if (suppressRecentlyFlushed) {
      this.recentlyFlushedByLane.delete(laneId);
    } else {
      this.recentlyFlushedByLane.set(laneId, {
        turnId: d.turnId,
        sourceLang: d.sourceLang,
        targetLang: d.targetLang,
        text: d.totalText,
        flushedAt: this.now(),
      });
    }
    if (d.ttsFinished) return;
    d.ttsFinished = true;

    const clean = d.totalText.replace(/\s+/g, ' ').trim();
    if (!clean) {
      this.callbacks.onTurnEmpty(d.turnId, {
        sourceLang: d.sourceLang,
        targetLang: d.targetLang,
      });
      return;
    }
    if (!d.ttsOpened) {
      d.ttsOpened = true;
      this.callbacks.onStartTts({
        turnId: d.turnId,
        sourceLang: d.sourceLang,
        targetLang: d.targetLang,
        initialText: clean,
      });
    }
    this.callbacks.onFinishTts(d.turnId, clean);
  }

  private armTrailingSettle(laneId: SonioxLaneId, d: DispatchedFastTurnState): void {
    if (d.settleTimer !== null) {
      this.clearTimer(d.settleTimer);
      d.settleTimer = null;
    }
    if (d.waitTimer !== null) {
      this.clearTimer(d.waitTimer);
      d.waitTimer = null;
    }
    const anchorAt = d.firstTextAt > 0 ? d.firstTextAt : d.dispatchedAt;
    const elapsed = Math.max(0, this.now() - anchorAt);
    const remainingBudget = Math.max(0, d.maxSettleMs - elapsed);
    const delay = Math.min(d.trailingSettleMs, remainingBudget);
    if (delay <= 0) {
      this.finalizeDispatchedTurn(laneId);
      return;
    }
    d.settleTimer = this.setTimer(() => {
      this.finalizeDispatchedTurn(laneId);
    }, delay);
  }

  /**
   * Called when non-control speech tokens arrive for `laneId` (even while echo-held).
   * Seals any previous dispatched turn immediately so Turn 2's translations can never
   * attach to Turn 1, and marks the lane active so echo-held translations accumulate safely.
   */
  noteLaneSpeechActivity(laneId: SonioxLaneId): void {
    this.recentlyFlushedByLane.delete(laneId);
    const lane = this.getLane(laneId);
    lane.suppressEchoUntilMs = 0;
    if (lane.dispatched) {
      const isSpeakerSplit = lane.dispatched.isSpeakerSplit === true;
      const speakerChanged =
        lane.dispatched.speakerId !== undefined &&
        lane.activeSpeakerId !== undefined &&
        lane.dispatched.speakerId !== lane.activeSpeakerId;
      this.finalizeDispatchedTurn(laneId, {
        suppressRecentlyFlushed: isSpeakerSplit || speakerChanged,
      });
    }
    lane.hasActiveSpeech = true;
  }

  /**
   * Called when a lane has no pending ASR text and no active coalesced turn
   * (e.g. after `tokens: []` retraction or stray-noise filtering). Leaves the
   * lane cleanly idle so proactive STT rotation / memory refresh can proceed.
   */
  noteLaneIdle(laneId: SonioxLaneId): void {
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    if (lane.activeUnheldTurnId !== null || lane.dispatched !== null) return;
    lane.hasActiveSpeech = false;
    lane.pendingTranslation = '';
    lane.pendingTranslationUpdatedAt = 0;
    lane.emittedPreviewForPending = '';
  }

  /**
   * Called when `SonioxLanguageLaneRouter` emits an unheld `inputTranscript` delta for `turnId`.
   * Signals that this lane has real speech (not echo-held) and seals any previous dispatched
   * turn that was still waiting on trailing translation tokens.
   */
  noteInputEmitted(
    laneId: SonioxLaneId,
    turnId: number,
    langs?: { sourceLang: LanguageCode; targetLang: LanguageCode },
    speakerId?: string
  ): void {
    const normalizedSpeakerId = normalizeFastSpeakerId(speakerId);
    this.recentlyFlushedByLane.delete(laneId);
    const lane = this.getLane(laneId);
    lane.suppressEchoUntilMs = 0;
    lane.hasActiveSpeech = true;

    const priorDispatched = lane.dispatched;
    const priorActiveUnheldTurnId = lane.activeUnheldTurnId;
    const priorActiveSpeakerId = lane.activeSpeakerId;
    const dispatchedIsDifferentTurn =
      priorDispatched !== null && priorDispatched.turnId !== turnId;
    const speakerChanged =
      normalizedSpeakerId !== undefined &&
      priorActiveSpeakerId !== normalizedSpeakerId;
    const justFinalizedSpeakerSplit =
      dispatchedIsDifferentTurn && priorDispatched?.isSpeakerSplit === true;
    const activeTurnIsDifferent =
      priorActiveUnheldTurnId !== null &&
      priorActiveUnheldTurnId !== turnId;
    const differentTurnArrived =
      activeTurnIsDifferent ||
      dispatchedIsDifferentTurn ||
      (priorActiveUnheldTurnId === null &&
        priorDispatched === null &&
        priorActiveSpeakerId !== undefined &&
        speakerChanged);

    // A new utterance has started speaking in this lane -> finalize prior turn immediately
    if (dispatchedIsDifferentTurn) {
      this.finalizeDispatchedTurn(laneId, {
        suppressRecentlyFlushed: justFinalizedSpeakerSplit || speakerChanged,
      });
    }
    if (normalizedSpeakerId !== undefined) {
      lane.activeSpeakerId = normalizedSpeakerId;
    }

    // Speaker change (or a speaker-split dispatched turn just finalized):
    // NEVER flush leftover pendingTranslation from Speaker 1 onto Speaker 2's
    // new turnId. Clear it before setting up the new turn.
    if (
      differentTurnArrived &&
      (justFinalizedSpeakerSplit || speakerChanged)
    ) {
      lane.pendingTranslation = '';
      lane.pendingTranslationUpdatedAt = 0;
      lane.emittedPreviewForPending = '';
    }

    if (lane.activeUnheldTurnId !== turnId) {
      lane.suppressOrphanDeltaUntilMs = 0;
      if (
        lane.activeTtsOpenedTurnId !== null &&
        lane.activeTtsOpenedTurnId !== turnId
      ) {
        const cancelledTtsTurnId = lane.activeTtsOpenedTurnId;
        this.callbacks.onCancelTurnTts?.(cancelledTtsTurnId);
      }
      lane.activeUnheldTurnId = turnId;
      lane.activeTtsOpenedTurnId = null;
      lane.emittedTtsPrefixLen = 0;
      lane.emittedPreviewForPending = '';
      if (
        lane.pendingTranslation.trim() &&
        lane.pendingTranslationUpdatedAt > 0 &&
        this.now() - lane.pendingTranslationUpdatedAt > FAST_IDLE_PENDING_STALE_MS
      ) {
        lane.pendingTranslation = '';
        lane.pendingTranslationUpdatedAt = 0;
      }
      if (lane.pendingTranslation.trim()) {
        const flush = lane.pendingTranslation;
        lane.emittedPreviewForPending = flush;
        this.callbacks.onOutputTranscript(flush, turnId, langs);
      }
      this.maybeStreamSimultaneousForActiveLane(lane, langs);
    }
  }

  /**
   * Called when `SonioxLanguageLaneRouter` drops an utterance as speaker echo.
   * With `turnId`, scoped to that dropped turn so a stray noise/echo turn never
   * kills a previous valid turn's in-flight TTS or settling translation state.
   */
  noteEchoDropped(laneId: SonioxLaneId, turnId?: number): void {
    const lane = this.getLane(laneId);
    const nowMs = this.now();
    if (typeof turnId !== 'number' || !Number.isFinite(turnId)) {
      this.recentlyFlushedByLane.delete(laneId);
      if (lane.dispatched) {
        this.finalizeDispatchedTurn(laneId);
      }
      if (lane.activeTtsOpenedTurnId !== null) {
        const cancelledTurnId = lane.activeTtsOpenedTurnId;
        this.callbacks.onCancelTurnTts?.(cancelledTurnId);
      }
      lane.pendingTranslation = '';
      lane.pendingTranslationUpdatedAt = 0;
      lane.emittedPreviewForPending = '';
      lane.activeUnheldTurnId = null;
      lane.activeTtsOpenedTurnId = null;
      lane.emittedTtsPrefixLen = 0;
      lane.hasActiveSpeech = false;
      lane.suppressEchoUntilMs = nowMs + FAST_ECHO_SUPPRESS_WINDOW_MS;
      return;
    }

    const dispatchedMatches = lane.dispatched?.turnId === turnId;
    const activeUnheldMatches = lane.activeUnheldTurnId === turnId;
    const activeTtsMatches = lane.activeTtsOpenedTurnId === turnId;
    const hasOtherActiveTurn =
      (lane.dispatched !== null && !dispatchedMatches) ||
      (lane.activeUnheldTurnId !== null && !activeUnheldMatches) ||
      (lane.activeTtsOpenedTurnId !== null && !activeTtsMatches);

    if (dispatchedMatches && lane.dispatched) {
      this.finalizeDispatchedTurn(laneId);
    }
    if (activeTtsMatches) {
      const cancelledTurnId = lane.activeTtsOpenedTurnId;
      if (cancelledTurnId !== null) {
        this.callbacks.onCancelTurnTts?.(cancelledTurnId);
      }
      lane.activeTtsOpenedTurnId = null;
      lane.emittedTtsPrefixLen = 0;
    }
    const recent = this.recentlyFlushedByLane.get(laneId);
    if (recent?.turnId === turnId) {
      this.recentlyFlushedByLane.delete(laneId);
    }

    if (!hasOtherActiveTurn) {
      lane.pendingTranslation = '';
      lane.pendingTranslationUpdatedAt = 0;
      lane.emittedPreviewForPending = '';
      lane.activeUnheldTurnId = null;
      lane.activeTtsOpenedTurnId = null;
      lane.emittedTtsPrefixLen = 0;
      lane.hasActiveSpeech = false;
      lane.suppressEchoUntilMs = nowMs + FAST_ECHO_SUPPRESS_WINDOW_MS;
      return;
    }

    // Another valid turn owns the lane: only clear state belonging to the dropped turn.
    if (activeUnheldMatches || lane.activeUnheldTurnId === null) {
      lane.suppressOrphanDeltaUntilMs = nowMs + FAST_ECHO_SUPPRESS_WINDOW_MS;
    }
    if (activeUnheldMatches) {
      lane.activeUnheldTurnId = null;
      lane.pendingTranslation = '';
      lane.pendingTranslationUpdatedAt = 0;
      lane.emittedPreviewForPending = '';
    }
  }

  /**
   * Marks a turn as rejected/cancelled so trailing translation deltas can never
   * resurrect it through the recently-flushed turn slot.
   */
  noteTurnRejected(laneId: SonioxLaneId, turnId: number): void {
    if (!Number.isFinite(turnId)) return;
    this.rejectedTurnIds.add(turnId);
    while (this.rejectedTurnIds.size > 128) {
      const oldest = this.rejectedTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.rejectedTurnIds.delete(oldest);
    }
    const recent = this.recentlyFlushedByLane.get(laneId);
    if (recent?.turnId === turnId) {
      this.recentlyFlushedByLane.delete(laneId);
    }
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    if (lane.dispatched?.turnId === turnId) {
      this.clearDispatchedTimers(lane.dispatched);
      lane.dispatched = null;
    }
    if (lane.activeTtsOpenedTurnId === turnId) {
      this.callbacks.onCancelTurnTts?.(turnId);
      lane.activeTtsOpenedTurnId = null;
      lane.emittedTtsPrefixLen = 0;
    }
    if (lane.activeUnheldTurnId === turnId) {
      lane.activeUnheldTurnId = null;
      lane.pendingTranslation = '';
      lane.pendingTranslationUpdatedAt = 0;
      lane.emittedPreviewForPending = '';
    }
    if (
      lane.dispatched === null &&
      lane.activeUnheldTurnId === null &&
      lane.activeTtsOpenedTurnId === null
    ) {
      lane.hasActiveSpeech = false;
    }
  }

  private attachDeltaToDispatchedTurn(
    laneId: SonioxLaneId,
    delta: string
  ): boolean {
    const lane = this.getLane(laneId);
    if (
      !lane.dispatched ||
      lane.activeUnheldTurnId !== null ||
      lane.hasActiveSpeech
    ) {
      return false;
    }
    const d = lane.dispatched;
    const hadText = d.totalText.trim().length > 0;
    d.totalText += delta;
    if (!hadText && !d.totalText.trim()) {
      return true;
    }
    if (d.firstTextAt === 0) {
      d.firstTextAt = this.now();
    }
    this.callbacks.onOutputTranscript(delta, d.turnId, {
      sourceLang: d.sourceLang,
      targetLang: d.targetLang,
    });
    if (!d.ttsOpened) {
      const cleanInitial = d.totalText.trim();
      if (cleanInitial) {
        d.ttsOpened = true;
        this.callbacks.onStartTts({
          turnId: d.turnId,
          sourceLang: d.sourceLang,
          targetLang: d.targetLang,
          initialText: cleanInitial,
        });
      }
    } else {
      this.callbacks.onAppendTts(d.turnId, delta);
    }
    this.armTrailingSettle(laneId, d);
    return true;
  }

  private attachDeltaToRecentlyFlushedTurn(
    laneId: SonioxLaneId,
    delta: string
  ): boolean {
    const recent = this.recentlyFlushedByLane.get(laneId);
    if (!recent) return false;
    if (this.rejectedTurnIds.has(recent.turnId)) {
      this.recentlyFlushedByLane.delete(laneId);
      return true;
    }
    if (this.now() - recent.flushedAt > FAST_RECENTLY_FLUSHED_TURN_MS) {
      this.recentlyFlushedByLane.delete(laneId);
      return false;
    }
    if (
      hasFastTranslationRepetitionLoop(delta) ||
      hasFastTranslationRepetitionLoop(`${recent.text}${delta}`)
    ) {
      this.recentlyFlushedByLane.delete(laneId);
      this.rejectedTurnIds.add(recent.turnId);
      return true;
    }
    const lane = this.getLane(laneId);
    if (!lane.hasActiveSpeech && lane.activeUnheldTurnId === null) {
      recent.text += delta;
      this.callbacks.onOutputTranscript(delta, recent.turnId, {
        sourceLang: recent.sourceLang,
        targetLang: recent.targetLang,
      });
      return true;
    }
    return false;
  }

  /**
   * Feeds a finalized translation text delta emitted by Soniox `stt-rt-v6` for `laneId`.
   */
  pushTranslationDelta(
    laneId: SonioxLaneId,
    delta: string,
    langs?: { sourceLang: LanguageCode; targetLang: LanguageCode }
  ): void {
    if (!delta) return;
    const lane = this.getLane(laneId);

    // 1. Check echo suppression FIRST so trailing tokens from an echo-dropped turn
    //    can never contaminate a still-settling dispatched turn.
    if (lane.suppressEchoUntilMs > 0 && this.now() < lane.suppressEchoUntilMs) {
      return;
    }
    lane.suppressEchoUntilMs = 0;

    // 2. If a recently dispatched turn is still settling / awaiting its translation
    //    and no new utterance has started speaking yet, attach trailing tokens to it.
    if (this.attachDeltaToDispatchedTurn(laneId, delta)) {
      return;
    }

    // 3. Trailing translation delta for a briefly-recently-flushed turn (including
    //    across an STT stream rotation reset): keep it attached to that turn's caption
    //    stream instead of discarding it as an orphan.
    if (this.attachDeltaToRecentlyFlushedTurn(laneId, delta)) {
      return;
    }

    // 3b. A scoped echo/noise drop while an earlier valid turn still owns the lane
    //     suppresses unattributed trailing deltas for a short window so they cannot
    //     accumulate in pendingTranslation or contaminate the next turn.
    if (lane.suppressOrphanDeltaUntilMs > 0) {
      if (this.now() < lane.suppressOrphanDeltaUntilMs) {
        return;
      }
      lane.suppressOrphanDeltaUntilMs = 0;
    }

    // 4. Discard orphaned trailing translation tokens arriving while the lane is idle
    //    (no active speech and no dispatched turn) so they never prepend onto Turn N+1.
    if (!lane.hasActiveSpeech && lane.activeUnheldTurnId === null) {
      return;
    }

    // 5. Accumulate for the currently speaking turn; stream live captions if unheld
    lane.pendingTranslation += delta;
    lane.pendingTranslationUpdatedAt = this.now();
    if (lane.activeUnheldTurnId !== null) {
      lane.emittedPreviewForPending += delta;
      this.callbacks.onOutputTranscript(delta, lane.activeUnheldTurnId, langs);
      this.maybeStreamSimultaneousForActiveLane(lane, langs);
    }
  }

  /**
   * Called when `SonioxLanguageLaneRouter` dispatches a completed spoken turn (`<end>` / `<fin>` / idle flush).
   */
  onTurnDispatched(params: {
    laneId: SonioxLaneId;
    turnId: number;
    sourceLang: LanguageCode;
    targetLang: LanguageCode;
    immediateFinalize?: boolean;
    speakerId?: string;
    reason?: string;
  }): void {
    const {
      laneId,
      turnId,
      sourceLang,
      targetLang,
      immediateFinalize = false,
      speakerId,
      reason,
    } = params;
    const normalizedSpeakerId = normalizeFastSpeakerId(speakerId);
    const isSpeakerSplit = reason === 'speaker_change';
    const lane = this.getLane(laneId);

    if (lane.dispatched) {
      const previousDispatched = lane.dispatched;
      const previousSpeakerChanged =
        normalizedSpeakerId !== undefined &&
        previousDispatched.speakerId !== undefined &&
        normalizedSpeakerId !== previousDispatched.speakerId;
      this.finalizeDispatchedTurn(laneId, {
        suppressRecentlyFlushed:
          previousDispatched.isSpeakerSplit === true || previousSpeakerChanged,
      });
    }
    if (normalizedSpeakerId !== undefined) {
      lane.activeSpeakerId = normalizedSpeakerId;
    }

    const accumulated = lane.pendingTranslation;
    const alreadyEmitted =
      lane.activeUnheldTurnId === turnId ? lane.emittedPreviewForPending : '';
    const alreadyOpenedMidTurn =
      lane.activeUnheldTurnId === turnId &&
      lane.activeTtsOpenedTurnId === turnId;
    const unemittedTtsDelta = alreadyOpenedMidTurn
      ? accumulated.slice(lane.emittedTtsPrefixLen)
      : '';

    lane.pendingTranslation = '';
    lane.pendingTranslationUpdatedAt = 0;
    lane.emittedPreviewForPending = '';
    lane.activeUnheldTurnId = null;
    lane.activeTtsOpenedTurnId = null;
    lane.emittedTtsPrefixLen = 0;
    lane.hasActiveSpeech = false;
    lane.suppressEchoUntilMs = 0;

    const cleanAccumulated = accumulated.trim();
    const effectiveImmediateFinalize =
      immediateFinalize ||
      (isSpeakerSplit && cleanAccumulated.length === 0);
    const unemittedDelta = accumulated.startsWith(alreadyEmitted)
      ? accumulated.slice(alreadyEmitted.length)
      : accumulated;

    const nowMs = this.now();
    const dispatchedSpeakerId = normalizedSpeakerId ?? lane.activeSpeakerId;
    const dispatched: DispatchedFastTurnState = {
      turnId,
      sourceLang,
      targetLang,
      totalText: accumulated,
      ttsOpened: alreadyOpenedMidTurn,
      ttsFinished: false,
      dispatchedAt: nowMs,
      firstTextAt: cleanAccumulated ? nowMs : 0,
      trailingSettleMs: effectiveImmediateFinalize
        ? this.manualFinalizeSettleMs
        : this.trailingSettleMs,
      maxSettleMs: effectiveImmediateFinalize
        ? this.manualFinalizeMaxSettleMs
        : this.maxSettleMs,
      settleTimer: null,
      waitTimer: null,
      ...(dispatchedSpeakerId !== undefined
        ? { speakerId: dispatchedSpeakerId }
        : {}),
      ...(isSpeakerSplit ? { isSpeakerSplit: true } : {}),
    };
    lane.dispatched = dispatched;

    if (cleanAccumulated) {
      if (unemittedDelta.trim()) {
        this.callbacks.onOutputTranscript(unemittedDelta, turnId, {
          sourceLang,
          targetLang,
        });
      }
      if (alreadyOpenedMidTurn) {
        if (unemittedTtsDelta) {
          this.callbacks.onAppendTts(turnId, unemittedTtsDelta);
        }
        this.armTrailingSettle(laneId, dispatched);
        return;
      }
      dispatched.ttsOpened = true;
      this.callbacks.onStartTts({
        turnId,
        sourceLang,
        targetLang,
        initialText: cleanAccumulated,
      });
      this.armTrailingSettle(laneId, dispatched);
      return;
    }

    if (alreadyOpenedMidTurn) {
      if (unemittedTtsDelta) {
        this.callbacks.onAppendTts(turnId, unemittedTtsDelta);
      }
      this.armTrailingSettle(laneId, dispatched);
      return;
    }

    // Even on manual `<fin>`, Soniox's finalized translation tokens frequently arrive
    // 50-300ms after `<fin>` (or in the same frame's post-original translation step).
    const waitMs = effectiveImmediateFinalize
      ? this.manualFinalizeWaitEmptyMs
      : this.waitAfterEndMs;
    dispatched.waitTimer = this.setTimer(() => {
      this.finalizeDispatchedTurn(laneId);
    }, waitMs);
  }

  /**
   * Flushes all waiting dispatched turns (e.g. on manual finalize or stream end),
   * and settles any mid-utterance Simultaneous TTS stream that is still open so
   * STT rotation cannot orphan a hanging TTS turn.
   */
  flushAll(): void {
    for (const laneId of Array.from(this.lanes.keys())) {
      this.finalizeDispatchedTurn(laneId);
      const lane = this.lanes.get(laneId);
      if (!lane || lane.activeTtsOpenedTurnId === null) continue;
      const openTurnId = lane.activeTtsOpenedTurnId;
      const rawEmittedText =
        lane.pendingTranslation.trim().length > 0
          ? lane.pendingTranslation
          : lane.emittedPreviewForPending;
      const cleanEmittedText = rawEmittedText.replace(/\s+/g, ' ').trim();
      lane.activeTtsOpenedTurnId = null;
      lane.activeUnheldTurnId = null;
      lane.emittedTtsPrefixLen = 0;
      lane.emittedPreviewForPending = '';
      lane.pendingTranslation = '';
      lane.pendingTranslationUpdatedAt = 0;
      lane.hasActiveSpeech = false;
      if (cleanEmittedText) {
        this.callbacks.onFinishTts(openTurnId, cleanEmittedText);
      } else {
        this.callbacks.onCancelTurnTts?.(openTurnId);
      }
    }
  }

  /**
   * True when no lane has an open utterance, pending translation, or trailing
   * settle timer. Used by the bridge's `isRouterIdle()` to defer proactive STT
   * rotation until Fast Direct has fully settled.
   */
  isIdle(): boolean {
    for (const lane of this.lanes.values()) {
      if (
        lane.activeUnheldTurnId !== null ||
        lane.activeTtsOpenedTurnId !== null ||
        lane.hasActiveSpeech ||
        lane.pendingTranslation.trim().length > 0 ||
        lane.dispatched !== null
      ) {
        return false;
      }
    }
    return true;
  }

  reset(): void {
    for (const lane of this.lanes.values()) {
      if (lane.dispatched) {
        this.clearDispatchedTimers(lane.dispatched);
      }
    }
    this.lanes.clear();
    // Keep only fresh recently-flushed turn slots across resets (e.g. STT rotation)
    // so trailing translation tokens can still settle onto their original turn.
    const nowMs = this.now();
    for (const [laneId, recent] of this.recentlyFlushedByLane.entries()) {
      if (nowMs - recent.flushedAt > FAST_RECENTLY_FLUSHED_TURN_MS) {
        this.recentlyFlushedByLane.delete(laneId);
      }
    }
  }
}
