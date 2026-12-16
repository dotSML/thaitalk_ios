import type {
  ConversationTurn,
  GatheringSpeakerVoiceStatus,
  LanguageCode,
  LiveDiagnosticsState,
  LiveHealthEventCode,
  LiveModelId,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
  UncertainSpan,
} from '../types/translator.ts';
import type { LiveStreamState } from '../hooks/audio/audioUtils.ts';
import { MIC_CLIPPING_RATIO_THRESHOLD } from './liveHealthMonitor.ts';
import {
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TTS,
  getLiveModelSpec,
  getLiveTtsSpec,
  parseLiveModel,
  parseLiveTts,
} from './liveModels.ts';
import { resolveLiveTurnLanguages } from './translationLogic.ts';

export type FaceToFaceLayout = 'across' | 'side-by-side';

export interface PaneDisplayContent {
  primaryText: string;
  committedText: string;
  provisionalText?: string;
  secondaryText: string;
  phonetic: string;
  alternatives: string[];
  isLivePreview: boolean;
  liveRole?: 'speaking' | 'receiving';
  speakText: string;
  speakLang: LanguageCode;
  speakerOrigin: LanguageCode;
  cachedAudioUrl?: string;
  uncertainSpans?: UncertainSpan[];
  avgConfidence?: number;
}

export interface TextUncertaintySegment {
  text: string;
  uncertain?: UncertainSpan;
}

export type HealthBannerCode =
  | 'tap-to-unlock'
  | 'aec_off'
  | 'echo_leak'
  | 'asr_stall'
  | 'recovering-mic'
  | 'narrowband_bt'
  | 'mic_clipping'
  | 'mic_low'
  | 'speaking_fast'
  | 'rtf_shedding'
  | 'queue_busy'
  | 'model_fallback'
  | 'tts_fallback';

export interface HealthBannerDescriptor {
  code: HealthBannerCode;
  severity: 'info' | 'warn';
  showSwitchToPtt: boolean;
  showTapToUnlock?: boolean;
  detail?: string;
}

const THAI_CHAR_END_RE = /[\u0E00-\u0E7F]$/;
const THAI_CHAR_START_RE = /^[\u0E00-\u0E7F]/;
const LEADING_CLOSING_PUNCT_RE = /^[.,!?;:)\]}"'”’]/;
const TRANSIENT_HEALTH_EVENT_TTL_MS = 12_000;

export function needsSpaceBetweenCommittedAndProvisional(
  committed: string,
  provisional: string
): boolean {
  if (!committed || !provisional) return false;
  if (/\s$/.test(committed) || /^\s/.test(provisional)) return false;
  if (LEADING_CLOSING_PUNCT_RE.test(provisional)) return false;
  if (THAI_CHAR_END_RE.test(committed) && THAI_CHAR_START_RE.test(provisional)) {
    return false;
  }
  return true;
}

function joinCommittedAndProvisional(
  committed: string,
  provisional: string
): string {
  if (!committed) return provisional;
  if (!provisional) return committed;
  return needsSpaceBetweenCommittedAndProvisional(committed, provisional)
    ? `${committed} ${provisional}`
    : `${committed}${provisional}`;
}

const MAX_UNCERTAIN_SPAN_DRIFT_CHARS = 32;

/**
 * Partitions `text` into contiguous non-overlapping segments tagged with any
 * calibrated uncertain span. Verifies `text.slice(start, end) === span.text`
 * and relocates drifted spans (e.g. from coalesced punctuation differences) to
 * the nearest cursor-ordered exact match within a bounded window, skipping any
 * absent span so wrong or shifted characters are never underlined. Preserves
 * every character of `text` with zero character loss or mutation.
 */
export function segmentTextWithUncertainSpans(
  text: string,
  spans?: UncertainSpan[]
): TextUncertaintySegment[] {
  if (!text) return [];
  if (!Array.isArray(spans) || spans.length === 0) {
    return [{ text }];
  }

  const len = text.length;
  const normalized: Array<{
    rawStart: number;
    rawEnd: number;
    span: UncertainSpan;
  }> = [];
  for (const raw of spans) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.text !== 'string' || raw.text.length === 0) continue;
    const rawStart = Number.isFinite(raw.start) ? Math.floor(raw.start) : NaN;
    const rawEnd = Number.isFinite(raw.end) ? Math.floor(raw.end) : NaN;
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    if (rawEnd <= rawStart) continue;
    normalized.push({ rawStart, rawEnd, span: raw });
  }

  if (normalized.length === 0) {
    return [{ text }];
  }

  normalized.sort((a, b) => {
    if (a.rawStart !== b.rawStart) return a.rawStart - b.rawStart;
    if (a.span.confidence !== b.span.confidence) {
      return a.span.confidence - b.span.confidence;
    }
    return b.rawEnd - a.rawEnd;
  });

  const segments: TextUncertaintySegment[] = [];
  let cursor = 0;

  for (const item of normalized) {
    const clampedStart = Math.max(0, Math.min(len, item.rawStart));
    const clampedEnd = Math.max(0, Math.min(len, item.rawEnd));
    const needle = item.span.text;

    let resolvedStart = -1;
    let resolvedEnd = -1;
    let wasRelocated = false;

    if (
      clampedEnd > clampedStart &&
      text.slice(clampedStart, clampedEnd) === needle
    ) {
      resolvedStart = clampedStart;
      resolvedEnd = clampedEnd;
    } else {
      const minStart = Math.max(
        cursor,
        item.rawStart - MAX_UNCERTAIN_SPAN_DRIFT_CHARS
      );
      const maxStart = Math.min(
        len - needle.length,
        item.rawStart + MAX_UNCERTAIN_SPAN_DRIFT_CHARS
      );
      let bestStart = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      if (minStart <= maxStart) {
        let idx = text.indexOf(needle, minStart);
        while (idx !== -1 && idx <= maxStart) {
          const dist = Math.abs(idx - item.rawStart);
          if (dist < bestDist) {
            bestDist = dist;
            bestStart = idx;
          }
          idx = text.indexOf(needle, idx + 1);
        }
      }
      if (bestStart !== -1) {
        resolvedStart = bestStart;
        resolvedEnd = bestStart + needle.length;
        wasRelocated = true;
      }
    }

    if (resolvedStart === -1 || resolvedEnd <= cursor) continue;
    const effectiveStart = Math.max(cursor, resolvedStart);
    if (effectiveStart > cursor) {
      segments.push({ text: text.slice(cursor, effectiveStart) });
    }
    const slice = text.slice(effectiveStart, resolvedEnd);
    if (slice) {
      const spanValue = wasRelocated
        ? { ...item.span, start: resolvedStart, end: resolvedEnd }
        : item.span;
      segments.push({
        text: slice,
        uncertain: spanValue,
      });
    }
    cursor = resolvedEnd;
  }

  if (cursor < len) {
    segments.push({ text: text.slice(cursor) });
  }

  return segments;
}

/**
 * Selects at most ONE prioritized, non-cluttered operational health banner for active live sessions.
 * Priority: tap-to-unlock > aec_off/echo_leak (with 1-tap Tap-to-Speak) > asr_stall/recovering-mic >
 * narrowband_bt > mic_clipping/mic_low > speaking_fast > rtf_shedding/queue_busy/model_fallback/tts_fallback.
 */
export function selectPrimaryHealthBanner(
  diagnostics: LiveDiagnosticsState | null,
  liveState: LiveStreamState,
  isAudioUnlockNeeded: boolean,
  nowMs?: number
): HealthBannerDescriptor | null {
  if (liveState === 'idle') {
    return null;
  }

  if (isAudioUnlockNeeded || diagnostics?.recoveryState === 'tap-to-unlock') {
    return {
      code: 'tap-to-unlock',
      severity: 'warn',
      showSwitchToPtt: false,
      showTapToUnlock: true,
    };
  }

  if (!diagnostics) {
    return null;
  }

  const rawEvent = diagnostics.lastHealthEvent;
  const activeEvent =
    rawEvent && rawEvent.detail !== 'recovered' ? rawEvent : null;

  const isTransientEventActive = (code: LiveHealthEventCode): boolean => {
    if (!activeEvent || activeEvent.code !== code) return false;
    if (
      typeof nowMs === 'number' &&
      Number.isFinite(nowMs) &&
      typeof activeEvent.atMs === 'number' &&
      Number.isFinite(activeEvent.atMs)
    ) {
      return nowMs - activeEvent.atMs < TRANSIENT_HEALTH_EVENT_TTL_MS;
    }
    return true;
  };

  if (
    diagnostics.track?.aecStatus === 'off' ||
    activeEvent?.code === 'aec_off'
  ) {
    return {
      code: 'aec_off',
      severity: 'warn',
      showSwitchToPtt: true,
      ...(activeEvent?.code === 'aec_off' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }
  if (activeEvent?.code === 'echo_leak') {
    return {
      code: 'echo_leak',
      severity: 'warn',
      showSwitchToPtt: true,
      ...(activeEvent.detail ? { detail: activeEvent.detail } : {}),
    };
  }

  if (
    diagnostics.recoveryState === 'slow-translation' ||
    isTransientEventActive('asr_stall')
  ) {
    return {
      code: 'asr_stall',
      severity: 'warn',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'asr_stall' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }
  if (diagnostics.recoveryState === 'recovering-mic') {
    return {
      code: 'recovering-mic',
      severity: 'warn',
      showSwitchToPtt: false,
    };
  }

  if (
    diagnostics.track?.narrowbandDetected ||
    activeEvent?.code === 'narrowband_bt'
  ) {
    return {
      code: 'narrowband_bt',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'narrowband_bt' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }

  if (
    diagnostics.clippingRatio > MIC_CLIPPING_RATIO_THRESHOLD ||
    isTransientEventActive('mic_clipping')
  ) {
    return {
      code: 'mic_clipping',
      severity: 'warn',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'mic_clipping' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }
  if (diagnostics.micLowWarning || isTransientEventActive('mic_low')) {
    return {
      code: 'mic_low',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'mic_low' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }

  if (
    diagnostics.speakingFastWarning ||
    isTransientEventActive('speaking_fast')
  ) {
    return {
      code: 'speaking_fast',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'speaking_fast' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }

  if (diagnostics.rtfShedding || isTransientEventActive('rtf_shedding')) {
    return {
      code: 'rtf_shedding',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'rtf_shedding' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }
  if (
    diagnostics.recoveryState === 'queue-busy' ||
    isTransientEventActive('queue_busy')
  ) {
    return {
      code: 'queue_busy',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.code === 'queue_busy' && activeEvent.detail
        ? { detail: activeEvent.detail }
        : {}),
    };
  }
  if (isTransientEventActive('model_fallback')) {
    return {
      code: 'model_fallback',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.detail ? { detail: activeEvent.detail } : {}),
    };
  }
  if (isTransientEventActive('tts_fallback')) {
    return {
      code: 'tts_fallback',
      severity: 'info',
      showSwitchToPtt: false,
      ...(activeEvent?.detail ? { detail: activeEvent.detail } : {}),
    };
  }

  return null;
}

const TONE_CYCLE: ToneRegister[] = ['couple', 'casual', 'polite'];

export function getNextToneRegister(current: ToneRegister): ToneRegister {
  const idx = TONE_CYCLE.indexOf(current);
  if (idx === -1) return 'couple';
  return TONE_CYCLE[(idx + 1) % TONE_CYCLE.length] ?? 'couple';
}

/**
 * Formats a concise active engine summary (e.g., `Hydrogen · Gemini 3.8`,
 * `Soniox Direct`, `Soniox Direct · Gemini 3.8`, `Gemini 4 Live`) for
 * the Center Control Spine button, ProfileCard shortcut, and Gathering header.
 */
export function formatLiveSettingsSummary(
  liveModel: LiveModelId = DEFAULT_LIVE_MODEL,
  liveTts: LiveTtsBackend = DEFAULT_LIVE_TTS
): string {
  const modelSpec = getLiveModelSpec(parseLiveModel(liveModel));
  if (!modelSpec.supportsTtsSelection) {
    return modelSpec.fullLabel;
  }
  const ttsSpec = getLiveTtsSpec(parseLiveTts(liveTts));
  if (modelSpec.id === 'soniox-direct') {
    return ttsSpec.id === 'soniox-tts-rt-v2'
      ? modelSpec.fullLabel
      : `${modelSpec.fullLabel} · ${ttsSpec.shortLabel}`;
  }
  return `${modelSpec.shortLabel} · ${ttsSpec.shortLabel}`;
}

export function formatLiveSettingsFull(
  liveModel: LiveModelId = DEFAULT_LIVE_MODEL,
  liveTts: LiveTtsBackend = DEFAULT_LIVE_TTS
): string {
  const modelSpec = getLiveModelSpec(parseLiveModel(liveModel));
  if (!modelSpec.supportsTtsSelection) {
    return modelSpec.fullLabel;
  }
  const ttsSpec = getLiveTtsSpec(parseLiveTts(liveTts));
  return `${modelSpec.fullLabel} · ${ttsSpec.label}`;
}

export function getToneBadgeLabel(tone: ToneRegister): {
  en: string;
  et: string;
  th: string;
} {
  switch (tone) {
    case 'couple':
      return { en: 'Couple', et: 'Paar', th: 'แฟน' };
    case 'casual':
      return { en: 'Casual', et: 'Vaba', th: 'กันเอง' };
    case 'polite':
      return { en: 'Polite', et: 'Viisakas', th: 'สุภาพ' };
    default:
      return { en: 'Couple', et: 'Paar', th: 'แฟน' };
  }
}

/**
 * Returns compact and full gender/particle labels localized for English, Estonian, or Thai partner panes.
 */
export function getSpeakerGenderLabel(
  gender: SpeakerGender,
  uiLang: LanguageCode
): { short: string; full: string } {
  if (uiLang === 'th') {
    switch (gender) {
      case 'male':
        return { short: 'ชาย · ครับ', full: 'ผู้ชาย · ครับ' };
      case 'female':
        return { short: 'หญิง · ค่ะ', full: 'ผู้หญิง · ค่ะ' };
      case 'neutral':
      default:
        return { short: 'ไม่ระบุ', full: 'ไม่ระบุเพศ' };
    }
  }

  if (uiLang === 'et') {
    switch (gender) {
      case 'male':
        return { short: 'Mees · ครับ', full: 'Mees (ครับ)' };
      case 'female':
        return { short: 'Naine · ค่ะ', full: 'Naine (ค่ะ)' };
      case 'neutral':
      default:
        return { short: 'Neutraalne', full: 'Neutraalne' };
    }
  }

  switch (gender) {
    case 'male':
      return { short: 'Male · ครับ', full: 'Male (ครับ)' };
    case 'female':
      return { short: 'Female · ค่ะ', full: 'Female (ค่ะ)' };
    case 'neutral':
    default:
      return { short: 'Neutral', full: 'Neutral' };
  }
}

/**
 * Resolves the currently viewed turn and previous turn context when browsing turn history.
 */
export function resolveViewedTurn(
  turns: ConversationTurn[],
  requestedIndex: number | null
): {
  activeTurn: ConversationTurn | null;
  previousTurn: ConversationTurn | null;
  activeIndex: number;
  totalTurns: number;
  isViewingLatest: boolean;
} {
  const totalTurns = turns.length;
  if (totalTurns === 0) {
    return {
      activeTurn: null,
      previousTurn: null,
      activeIndex: -1,
      totalTurns: 0,
      isViewingLatest: true,
    };
  }

  const latestIndex = totalTurns - 1;
  const clampedIndex =
    requestedIndex === null || !Number.isFinite(requestedIndex)
      ? latestIndex
      : Math.max(0, Math.min(latestIndex, Math.floor(requestedIndex)));

  return {
    activeTurn: turns[clampedIndex] ?? null,
    previousTurn: clampedIndex > 0 ? (turns[clampedIndex - 1] ?? null) : null,
    activeIndex: clampedIndex,
    totalTurns,
    isViewingLatest: clampedIndex === latestIndex,
  };
}

/**
 * Supports both Tap-to-Toggle chess-clock turns (<650ms tap latches mic open)
 * and Walkie-Talkie Hold-to-Talk (>=650ms press-and-hold commits immediately on release).
 */
export function shouldCommitOnPointerRelease(
  pressDurationMs: number,
  wasAlreadyCapturingOnPress: boolean
): boolean {
  if (wasAlreadyCapturingOnPress) return false;
  return Number.isFinite(pressDurationMs) && pressDurationMs >= 650;
}

/**
 * Decides whether releasing a held manual mic button should commit the turn immediately.
 * Allows release-to-commit during both `'listening'` and `'connecting'` so short holds
 * while the live socket is still establishing do not leave the mic stuck open.
 */
export function shouldCommitManualHoldRelease(params: {
  pressDurationMs: number;
  wasAlreadyCapturingOnPress: boolean;
  isThisMicActive: boolean;
  liveState:
    | 'idle'
    | 'connecting'
    | 'reconnecting'
    | 'listening'
    | 'speaking'
    | 'translating'
    | 'muted';
}): boolean {
  return (
    shouldCommitOnPointerRelease(
      params.pressDurationMs,
      params.wasAlreadyCapturingOnPress
    ) &&
    params.isThisMicActive &&
    (params.liveState === 'listening' || params.liveState === 'connecting')
  );
}

/**
 * Automatically places the Thai side at the bottom upright (swapped = true) when the device's
 * primary browser locale is Thai (e.g. "th", "th-TH"), and English at the bottom otherwise.
 */
export function resolveDefaultSwappedFromLocales(
  locales: readonly string[]
): boolean {
  for (const raw of locales) {
    const trimmed = (raw ?? '').trim().toLowerCase();
    if (!trimmed) continue;
    return trimmed === 'th' || trimmed.startsWith('th-');
  }
  return false;
}

/**
 * Determines which language is assigned to the first (top/left) and second (bottom/right) pane.
 * By default (swapped = false), Thai sits across the top (180°) and English sits at the bottom (upright).
 * When swapped = true, English sits across the top (180°) and Thai sits at the bottom (upright).
 */
export function resolvePaneOrder(
  swapped: boolean,
  partnerLang: PartnerLanguage = 'en'
): {
  firstPaneLang: LanguageCode;
  secondPaneLang: LanguageCode;
} {
  return swapped
    ? { firstPaneLang: partnerLang, secondPaneLang: 'th' }
    : { firstPaneLang: 'th', secondPaneLang: partnerLang };
}

/**
 * Detects which partner is actively speaking during a hands-free Auto Live turn
 * from the streaming input/output transcripts. Returns null when idle/waiting.
 */
export interface LiveTranscriptSlice {
  input: string;
  provisionalInput?: string;
  output: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  uncertainSpans?: UncertainSpan[];
  avgConfidence?: number;
}

export function resolveAutoLiveSpeakerLang(
  liveTranscript: LiveTranscriptSlice | null,
  partnerLang: PartnerLanguage = 'en'
): LanguageCode | null {
  const liveIn = liveTranscript?.input?.trim() ?? '';
  const liveProvisional = liveTranscript?.provisionalInput?.trim() ?? '';
  const combinedIn = joinCommittedAndProvisional(liveIn, liveProvisional);
  const liveOut = liveTranscript?.output?.trim() ?? '';
  if (liveTranscript?.sourceLang && (combinedIn || liveOut)) {
    return liveTranscript.sourceLang;
  }
  const hasLetters =
    /[A-Za-zÄÖÜÕäöüõŠŽšž\u0E00-\u0E7F]/.test(combinedIn) ||
    /[A-Za-zÄÖÜÕäöüõŠŽšž\u0E00-\u0E7F]/.test(liveOut);
  if (!hasLetters) {
    return null;
  }
  return resolveLiveTurnLanguages('auto', combinedIn, liveOut, partnerLang).sourceLang;
}

export interface LiveTranscriptPreview extends LiveTranscriptSlice {
  turnId: number;
}

export interface ActiveGatheringTurn {
  turnId: number;
  committedInput: string;
  provisionalInput?: string;
  output: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
  uncertainSpans?: UncertainSpan[];
  avgConfidence?: number;
}

export interface GatheringSpeakerPalette {
  badge: string;
  dot: string;
  border: string;
}

const GATHERING_SPEAKER_PALETTES: readonly GatheringSpeakerPalette[] = [
  {
    badge:
      'bg-violet-100/90 dark:bg-violet-950/60 text-violet-900 dark:text-violet-200 border-violet-200 dark:border-violet-800/70',
    dot: 'bg-violet-500 dark:bg-violet-400',
    border:
      'border-l-violet-500 dark:border-l-violet-400 border-violet-200/80 dark:border-violet-800/60',
  },
  {
    badge:
      'bg-sky-100/90 dark:bg-sky-950/60 text-sky-900 dark:text-sky-200 border-sky-200 dark:border-sky-800/70',
    dot: 'bg-sky-500 dark:bg-sky-400',
    border:
      'border-l-sky-500 dark:border-l-sky-400 border-sky-200/80 dark:border-sky-800/60',
  },
  {
    badge:
      'bg-amber-100/90 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800/70',
    dot: 'bg-amber-500 dark:bg-amber-400',
    border:
      'border-l-amber-500 dark:border-l-amber-400 border-amber-200/80 dark:border-amber-800/60',
  },
  {
    badge:
      'bg-rose-100/90 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border-rose-200 dark:border-rose-800/70',
    dot: 'bg-rose-500 dark:bg-rose-400',
    border:
      'border-l-rose-500 dark:border-l-rose-400 border-rose-200/80 dark:border-rose-800/60',
  },
  {
    badge:
      'bg-emerald-100/90 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800/70',
    dot: 'bg-emerald-500 dark:bg-emerald-400',
    border:
      'border-l-emerald-500 dark:border-l-emerald-400 border-emerald-200/80 dark:border-emerald-800/60',
  },
  {
    badge:
      'bg-indigo-100/90 dark:bg-indigo-950/60 text-indigo-900 dark:text-indigo-200 border-indigo-200 dark:border-indigo-800/70',
    dot: 'bg-indigo-500 dark:bg-indigo-400',
    border:
      'border-l-indigo-500 dark:border-l-indigo-400 border-indigo-200/80 dark:border-indigo-800/60',
  },
];

/**
 * Returns light/dark Tailwind classes (`badge`, `dot`, `border`) across 6 harmonious
 * colors (violet, sky, amber, rose, emerald, indigo) for Gathering Mode room speakers.
 */
export function getGatheringSpeakerPalette(
  colorIndex: number
): GatheringSpeakerPalette {
  const count = GATHERING_SPEAKER_PALETTES.length;
  const safeIndex = Number.isFinite(colorIndex)
    ? ((Math.floor(colorIndex) % count) + count) % count
    : 0;
  return GATHERING_SPEAKER_PALETTES[safeIndex] ?? GATHERING_SPEAKER_PALETTES[0]!;
}

/**
 * Full-duplex Auto Live can have both partners' turns in flight at once. Picks the one
 * turn a given partner pane should show:
 * 1. the newest translation streaming INTO this pane's language (what the partner said),
 * 2. otherwise this pane's own speaker's newest live words,
 * 3. otherwise the partner's newest still-untranslated words.
 * Returns `fallback` when there are no concurrent previews (single-turn behaviour).
 */
export function pickLiveTranscriptForPane(params: {
  paneLang: LanguageCode;
  liveTranscripts: LiveTranscriptPreview[] | undefined;
  fallback: LiveTranscriptSlice | null;
  partnerLang?: PartnerLanguage;
}): LiveTranscriptSlice | null {
  const toSlice = (item: LiveTranscriptPreview): LiveTranscriptSlice => ({
    input: item.input,
    output: item.output,
    ...(item.provisionalInput
      ? { provisionalInput: item.provisionalInput }
      : {}),
    ...(item.sourceLang && item.targetLang
      ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
      : {}),
    ...(item.uncertainSpans && item.uncertainSpans.length > 0
      ? { uncertainSpans: item.uncertainSpans }
      : {}),
    ...(typeof item.avgConfidence === 'number' &&
    Number.isFinite(item.avgConfidence)
      ? { avgConfidence: item.avgConfidence }
      : {}),
  });
  const list = params.liveTranscripts ?? [];
  if (list.length === 0) return params.fallback;
  const firstPreview = list[0];
  if (list.length === 1 && firstPreview) {
    return toSlice(firstPreview);
  }

  const partnerLang: PartnerLanguage = params.partnerLang === 'et' ? 'et' : 'en';
  // Thai pane vs. partner-language pane (EN/ET collapse to the same side)
  const paneIsThai = params.paneLang === 'th';
  let receivingWithOutput: LiveTranscriptPreview | null = null;
  let speaking: LiveTranscriptPreview | null = null;
  let receivingPending: LiveTranscriptPreview | null = null;

  for (const item of list) {
    const source = resolveAutoLiveSpeakerLang(item, partnerLang);
    if (!source) continue;
    const sourceIsThai = source === 'th';
    const isSpeakerPane = sourceIsThai === paneIsThai;
    const hasInput = Boolean(item.input.trim() || item.provisionalInput?.trim());
    if (isSpeakerPane) {
      if (hasInput) speaking = item;
    } else if (item.output.trim()) {
      receivingWithOutput = item;
    } else if (hasInput) {
      receivingPending = item;
    }
  }

  const chosen = receivingWithOutput ?? speaking ?? receivingPending;
  return chosen ? toSlice(chosen) : params.fallback;
}

/**
 * Resolves the exact primary/secondary text, committed vs. provisional preview,
 * uncertainty spans, phonetics, alternatives, and audio replay target
 * to render inside a specific partner's Face-to-Face pane.
 */
export function resolvePaneContent(params: {
  paneLang: LanguageCode;
  latestTurn: ConversationTurn | null;
  liveTranscript: LiveTranscriptSlice | null;
  activeSpeaker: LanguageCode | 'auto' | null;
  partnerLang?: PartnerLanguage;
}): PaneDisplayContent | null {
  const { paneLang, latestTurn, liveTranscript, activeSpeaker } = params;
  const effectivePartnerLang: PartnerLanguage =
    params.partnerLang === 'et' || paneLang === 'et' || activeSpeaker === 'et'
      ? 'et'
      : 'en';

  const liveIn = liveTranscript?.input?.trim() ?? '';
  const liveProvisional = liveTranscript?.provisionalInput?.trim() ?? '';
  const combinedIn = joinCommittedAndProvisional(liveIn, liveProvisional);
  const liveOut = liveTranscript?.output?.trim() ?? '';

  if (combinedIn || liveOut) {
    const langHint =
      liveTranscript?.sourceLang && liveTranscript?.targetLang
        ? {
            sourceLang: liveTranscript.sourceLang,
            targetLang: liveTranscript.targetLang,
          }
        : undefined;
    const resolvedLiveLangs =
      activeSpeaker === 'auto' || activeSpeaker === null
        ? resolveLiveTurnLanguages(
            'auto',
            combinedIn,
            liveOut,
            effectivePartnerLang,
            langHint
          )
        : resolveLiveTurnLanguages(
            activeSpeaker,
            combinedIn,
            liveOut,
            effectivePartnerLang,
            langHint
          );

    const isSpeakerPane =
      activeSpeaker === 'auto' || activeSpeaker === null
        ? paneLang === 'th'
          ? resolvedLiveLangs.sourceLang === 'th'
          : resolvedLiveLangs.sourceLang !== 'th'
        : paneLang === 'th'
        ? activeSpeaker === 'th'
        : activeSpeaker !== 'th';

    const committedText = isSpeakerPane ? liveIn : liveOut;
    const provisionalText =
      isSpeakerPane && liveProvisional ? liveProvisional : undefined;
    const primaryText = isSpeakerPane ? combinedIn : liveOut;
    const secondaryText = isSpeakerPane ? liveOut : combinedIn;
    const speakText = primaryText || secondaryText;
    const speakLang: LanguageCode = primaryText
      ? paneLang
      : paneLang === 'th'
      ? effectivePartnerLang
      : 'th';
    const uncertainSpans =
      isSpeakerPane &&
      Array.isArray(liveTranscript?.uncertainSpans) &&
      liveTranscript.uncertainSpans.length > 0
        ? liveTranscript.uncertainSpans
        : undefined;
    const avgConfidence =
      isSpeakerPane &&
      typeof liveTranscript?.avgConfidence === 'number' &&
      Number.isFinite(liveTranscript.avgConfidence)
        ? liveTranscript.avgConfidence
        : undefined;

    return {
      primaryText,
      committedText,
      ...(provisionalText ? { provisionalText } : {}),
      secondaryText: secondaryText === primaryText ? '' : secondaryText,
      phonetic: '',
      alternatives: [],
      isLivePreview: true,
      liveRole: isSpeakerPane ? 'speaking' : 'receiving',
      speakText,
      speakLang,
      speakerOrigin: resolvedLiveLangs.sourceLang,
      ...(uncertainSpans ? { uncertainSpans } : {}),
      ...(avgConfidence !== undefined ? { avgConfidence } : {}),
    };
  }

  if (!latestTurn) {
    return null;
  }

  // Treat any non-Thai turn side as belonging to the active partner language pane (EN/ET)
  // so older turns stay readable cleanly even if the user toggles between EN and ET.
  const isTargetSide =
    paneLang === 'th'
      ? latestTurn.targetLang === 'th'
      : latestTurn.targetLang !== 'th';
  const originalText =
    typeof latestTurn.originalText === 'string' ? latestTurn.originalText : '';
  const translatedText =
    typeof latestTurn.translatedText === 'string'
      ? latestTurn.translatedText
      : '';
  const primaryText = isTargetSide ? translatedText : originalText;
  const secondaryText = isTargetSide ? originalText : translatedText;

  // Show Thai phonetic pronunciation guide on the non-Thai partner's side
  const phonetic =
    paneLang !== 'th' && typeof latestTurn.phonetic === 'string'
      ? latestTurn.phonetic
      : '';
  const rawAlternatives = Array.isArray(latestTurn.alternatives)
    ? latestTurn.alternatives.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      )
    : [];
  const alternatives = isTargetSide ? rawAlternatives.slice(0, 2) : [];

  const cachedAudioUrl = isTargetSide ? latestTurn.audioDataUrl : undefined;
  const speakerOrigin: LanguageCode =
    latestTurn.speaker === 'en' ||
    latestTurn.speaker === 'et' ||
    latestTurn.speaker === 'th'
      ? latestTurn.speaker
      : latestTurn.sourceLang === 'en' ||
        latestTurn.sourceLang === 'et' ||
        latestTurn.sourceLang === 'th'
      ? latestTurn.sourceLang
      : paneLang;

  const speakLang: LanguageCode =
    paneLang === 'th'
      ? 'th'
      : isTargetSide
      ? latestTurn.targetLang
      : latestTurn.sourceLang;

  const uncertainSpans =
    !isTargetSide &&
    Array.isArray(latestTurn.uncertainSpans) &&
    latestTurn.uncertainSpans.length > 0
      ? latestTurn.uncertainSpans
      : undefined;
  const avgConfidence =
    !isTargetSide &&
    typeof latestTurn.avgConfidence === 'number' &&
    Number.isFinite(latestTurn.avgConfidence)
      ? latestTurn.avgConfidence
      : undefined;

  return {
    primaryText,
    committedText: primaryText,
    secondaryText,
    phonetic,
    alternatives,
    isLivePreview: false,
    speakText: primaryText,
    speakLang,
    speakerOrigin,
    cachedAudioUrl,
    ...(uncertainSpans ? { uncertainSpans } : {}),
    ...(avgConfidence !== undefined ? { avgConfidence } : {}),
  };
}

export type ChessClockPaneState =
  | 'recording'
  | 'partner-recording'
  | 'translating'
  | 'auto-live'
  | 'your-turn'
  | 'waiting'
  | 'ready';

/**
 * Resolves the chess-clock turn-taking visual state for a specific partner pane
 * in Face-to-Face tabletop mode.
 */
export function resolveChessClockState(params: {
  paneLang: LanguageCode;
  activeSpeaker: LanguageCode | 'auto' | null;
  isRecording: boolean;
  isStreamingLive: boolean;
  liveState?:
    | 'idle'
    | 'connecting'
    | 'reconnecting'
    | 'listening'
    | 'speaking'
    | 'translating'
    | 'muted';
  isTranslating: boolean;
  latestTurn: ConversationTurn | null;
}): ChessClockPaneState {
  const {
    paneLang,
    activeSpeaker,
    isRecording,
    isStreamingLive,
    liveState,
    isTranslating,
    latestTurn,
  } = params;

  if (isStreamingLive && activeSpeaker === 'auto') {
    return 'auto-live';
  }

  const isLiveManualTurn =
    isStreamingLive &&
    (activeSpeaker === 'en' || activeSpeaker === 'et' || activeSpeaker === 'th');

  if (
    isTranslating ||
    (isLiveManualTurn &&
      (liveState === 'translating' || liveState === 'speaking'))
  ) {
    return 'translating';
  }

  const isTurnCapturing = isRecording || isLiveManualTurn;
  if (isTurnCapturing && activeSpeaker === paneLang) {
    return 'recording';
  }
  if (isTurnCapturing && activeSpeaker && activeSpeaker !== paneLang) {
    return 'partner-recording';
  }
  if (!latestTurn) {
    return 'ready';
  }
  // Chess clock handoff: after partner finishes speaking, highlight THIS pane as "Your turn"
  const latestWasThisPane =
    paneLang === 'th'
      ? latestTurn.speaker === 'th'
      : latestTurn.speaker !== 'th';
  return !latestWasThisPane ? 'your-turn' : 'waiting';
}

/**
 * Formats elapsed recording seconds into a crisp chess-clock timer (e.g. 0:04, 1:12).
 */
export function formatRecordingDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds)
    ? Math.max(0, Math.floor(totalSeconds))
    : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
export interface SpineLocalizedLabels {
  toolbarAria: string;
  tonePrimary: string;
  toneSecondary: string;
  toneAria: string;
  toneTitle: string;
  clearLabel: string;
  clearAria: string;
  autoLiveIdle: string;
  autoLiveConnecting: string;
  autoLiveStop: string;
  autoLiveAria: string;
  liveSettingsShort: string;
  liveSettingsModelShort: string;
  liveSettingsAria: string;
  liveSettingsTitle: string;
  muteLiveAria: string;
  muteLiveTitle: string;
  voiceLabel: string;
  voiceAria: string;
  voiceTitle: string;
  layoutSideBySideLabel: string;
  layoutAria: string;
  swapSidesAria: string;
  swapSidesTitle: string;
  walkieLabel: string;
  walkieAria: string;
  walkieTitle: string;
  gatheringLabel: string;
  gatheringAria: string;
  gatheringTitle: string;
  themeAria: string;
  dismissErrorLabel: string;
}

/**
 * Localizes all Center Control Spine buttons, tooltips, and accessibility labels
 * to match the primary device holder's language (the upright bottom/right pane).
 */
export function getSpineLabels(params: {
  mainLang: LanguageCode;
  partnerLang?: PartnerLanguage;
  tone: ToneRegister;
  liveModel?: LiveModelId;
  liveTts?: LiveTtsBackend;
  isAutoLiveActive: boolean;
  isLiveMuted: boolean;
  voiceEnabled: boolean;
  isSideBySide: boolean;
  darkMode: boolean;
}): SpineLocalizedLabels {
  const {
    mainLang,
    partnerLang = 'en',
    tone,
    liveModel = DEFAULT_LIVE_MODEL,
    liveTts = DEFAULT_LIVE_TTS,
    isAutoLiveActive,
    isLiveMuted,
    voiceEnabled,
    isSideBySide,
    darkMode,
  } = params;
  const toneBadge = getToneBadgeLabel(tone);
  const resolvedModel = parseLiveModel(liveModel);
  const resolvedTts = parseLiveTts(liveTts);
  const modelSpec = getLiveModelSpec(resolvedModel);
  const liveSettingsShort = formatLiveSettingsSummary(
    resolvedModel,
    resolvedTts
  );
  const liveSettingsFull = formatLiveSettingsFull(resolvedModel, resolvedTts);

  if (mainLang === 'th') {
    const partnerToneLabel = partnerLang === 'et' ? toneBadge.et : toneBadge.en;
    return {
      toolbarAria: 'แถบควบคุมการแปล',
      tonePrimary: toneBadge.th,
      toneSecondary: partnerToneLabel,
      toneAria: `เปลี่ยนโทนคำแปล ตอนนี้คือ ${toneBadge.th}`,
      toneTitle: `โทนภาษา: ${toneBadge.th} (${partnerToneLabel}) — แตะเพื่อเปลี่ยน`,
      clearLabel: 'ล้าง',
      clearAria: 'ล้างบทสนทนา',
      autoLiveIdle: 'แปลสด',
      autoLiveConnecting: 'เชื่อม…',
      autoLiveStop: 'หยุด',
      autoLiveAria: isAutoLiveActive
        ? 'หยุดแปลสดอัตโนมัติ'
        : 'เริ่มแปลสดอัตโนมัติสองภาษา',
      liveSettingsShort,
      liveSettingsModelShort: modelSpec.shortLabel,
      liveSettingsAria: `ตั้งค่าแปลสด (${liveSettingsFull})`,
      liveSettingsTitle: `ตั้งค่าแปลสด · ${liveSettingsFull}`,
      muteLiveAria: isLiveMuted ? 'เปิดไมค์ต่อ' : 'พักไมค์ชั่วคราว',
      muteLiveTitle: isLiveMuted ? 'เปิดไมค์' : 'พักไมค์',
      voiceLabel: voiceEnabled ? 'เปิดเสียง' : 'เฉพาะข้อความ',
      voiceAria: voiceEnabled
        ? 'ปิดเสียงพูดคำแปล (แสดงเฉพาะข้อความ)'
        : 'เปิดเสียงพูดคำแปล',
      voiceTitle: voiceEnabled
        ? 'เปิดเสียงอยู่ — แตะเพื่อแสดงเฉพาะข้อความ'
        : 'โหมดเฉพาะข้อความ (ปิดเสียง) — แตะเพื่อเปิดเสียง',
      layoutSideBySideLabel: 'นั่งข้างกัน',
      layoutAria: isSideBySide
        ? 'สลับเป็นโหมดนั่งตรงข้าม (กลับหัว 180°)'
        : 'สลับเป็นโหมดนั่งข้างกัน',
      swapSidesAria: 'สลับฝั่งบนและล่าง',
      swapSidesTitle: 'สลับฝั่งคนถือเครื่องด้านล่างกับฝั่งตรงข้าม',
      walkieLabel: '2 เครื่อง',
      walkieAria: 'สลับเป็นโหมดคุย 2 เครื่อง (วิทยุสื่อสารซิงก์ถาวร)',
      walkieTitle: 'โหมดคุย 2 เครื่อง — ซิงก์ห้องถาวรและส่งแจ้งเตือนข้ามเครื่อง',
      gatheringLabel: 'วงสนทนา',
      gatheringAria: 'เปิดโหมดวงสนทนา — แปลสดหลายคนพร้อมแยกเสียง',
      gatheringTitle: 'โหมดวงสนทนา — แปลสดหลายคนพร้อมแยกเสียงผู้พูด',
      themeAria: darkMode ? 'เปลี่ยนเป็นโหมดสว่าง' : 'เปลี่ยนเป็นโหมดมืด',
      dismissErrorLabel: 'ปิด',
    };
  }

  if (mainLang === 'et') {
    return {
      toolbarAria: 'Tõlgi juhtnupud',
      tonePrimary: toneBadge.et,
      toneSecondary: toneBadge.th,
      toneAria: `Muuda tõlke tooni, praegu ${toneBadge.et}`,
      toneTitle: `Toon: ${toneBadge.et} (${toneBadge.th}) — Puuduta vahetamiseks`,
      clearLabel: 'Puhasta',
      clearAria: 'Puhasta vestlus',
      autoLiveIdle: 'Otse',
      autoLiveConnecting: 'Otse…',
      autoLiveStop: 'Peata',
      autoLiveAria: isAutoLiveActive
        ? 'Peata käed-vaba otsetõlge'
        : 'Alusta käed-vaba kahepoolset otsetõlget',
      liveSettingsShort,
      liveSettingsModelShort: modelSpec.shortLabel,
      liveSettingsAria: `Otsetõlke seaded (${liveSettingsFull})`,
      liveSettingsTitle: `Otsetõlke seaded · ${liveSettingsFull}`,
      muteLiveAria: isLiveMuted ? 'Jätka mikrofoni' : 'Pane mikrofon pausile',
      muteLiveTitle: isLiveMuted ? 'Jätka mikrit' : 'Paus mikrile',
      voiceLabel: voiceEnabled ? 'Hääl sees' : 'Ainult tekst',
      voiceAria: voiceEnabled
        ? 'Lülita hääleväljund välja (ainult tekst)'
        : 'Lülita hääleväljund sisse',
      voiceTitle: voiceEnabled
        ? 'Hääl sees — Puuduta vaikse tekstirežiimi jaoks'
        : 'Ainult tekst (hääl vaigistatud) — Puuduta hääle sisselülitamiseks',
      layoutSideBySideLabel: 'Kõrvuti',
      layoutAria: isSideBySide
        ? 'Lülitu üle laua 180° režiimile'
        : 'Lülitu kõrvuti istumise režiimile',
      swapSidesAria: 'Vaheta ülemine ja alumine pool',
      swapSidesTitle: 'Vaheta, kumb pool on all (seadme hoidja) ja kumb üleval',
      walkieLabel: '2-Tel',
      walkieAria: 'Ava kahe telefoni raadiosaatja tuba',
      walkieTitle: '2 telefoni režiim — püsiv pilvetuba ja tõlketeavitused',
      gatheringLabel: 'Seltskond',
      gatheringAria: 'Ava seltskonnarežiim — mitme rääkijaga otsetõlge',
      gatheringTitle: 'Seltskond — mitme rääkijaga otsetõlge',
      themeAria: darkMode ? 'Lülitu heledale teemale' : 'Lülitu tumedale teemale',
      dismissErrorLabel: 'Sulge',
    };
  }

  return {
    toolbarAria: 'Interpreter controls',
    tonePrimary: toneBadge.en,
    toneSecondary: toneBadge.th,
    toneAria: `Change translation tone, currently ${toneBadge.en}`,
    toneTitle: `Tone: ${toneBadge.en} (${toneBadge.th}) — Tap to cycle`,
    clearLabel: 'Clear',
    clearAria: 'Clear conversation',
    autoLiveIdle: 'Live',
    autoLiveConnecting: 'Live…',
    autoLiveStop: 'Stop',
    autoLiveAria: isAutoLiveActive
      ? 'Stop hands-free Live interpreter'
      : 'Start hands-free two-way Live interpreter',
    liveSettingsShort,
    liveSettingsModelShort: modelSpec.shortLabel,
    liveSettingsAria: `Live settings (${liveSettingsFull})`,
    liveSettingsTitle: `Live settings · ${liveSettingsFull}`,
    muteLiveAria: isLiveMuted
      ? 'Resume live microphone'
      : 'Pause live microphone',
    muteLiveTitle: isLiveMuted ? 'Resume mic' : 'Pause mic',
    voiceLabel: voiceEnabled ? 'Voice On' : 'Text Only',
    voiceAria: voiceEnabled
      ? 'Turn off voice output (Text-only mode)'
      : 'Turn on voice output',
    voiceTitle: voiceEnabled
      ? 'Voice On — Tap for silent Text-Only mode'
      : 'Text-Only mode (Voice muted) — Tap to enable voice',
    layoutSideBySideLabel: 'Side-by-Side',
    layoutAria: isSideBySide
      ? 'Switch to Across-the-Table 180° flip mode'
      : 'Switch to Side-by-Side iPad couch mode',
    swapSidesAria: 'Swap top and bottom sides',
    swapSidesTitle:
      'Swap who sits at the bottom (holding device) vs top (across)',
    walkieLabel: '2-Phone',
    walkieAria: 'Open 2-Phone Walkie-Talkie permanent room',
    walkieTitle: '2-Phone Walkie — permanent cloud room with push notifications',
    gatheringLabel: 'Gathering',
    gatheringAria: 'Open Gathering Mode — Multi-Speaker Live Translation',
    gatheringTitle: 'Gathering Mode — Multi-Speaker Live Translation',
    themeAria: darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode',
    dismissErrorLabel: 'Dismiss',
  };
}
