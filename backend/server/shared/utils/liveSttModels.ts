import type { LiveSttBackend } from '../types/translator.ts';

export interface LiveSttSpec {
  id: LiveSttBackend;
  apiModelId: string;
  provider: 'soniox' | 'gemini';
  label: string;
  shortLabel: string;
  supportsDiarization: boolean;
  supportsConfidence: boolean;
  supportsUncertainSpans: boolean;
  supportsRegion: boolean;
  supportsGathering: boolean;
  maxSessionMs?: number;
}

export const DEFAULT_LIVE_STT: LiveSttBackend = 'soniox-stt-rt-v6';

const SONIOX_STT_SESSION_PREFIX = 'soniox-stt-rt-v6';

const SONIOX_STT_RT_V6_SPEC: LiveSttSpec = Object.freeze({
  id: 'soniox-stt-rt-v6',
  apiModelId: 'stt-rt-v6',
  provider: 'soniox',
  label: 'Soniox STT',
  shortLabel: 'Soniox',
  supportsDiarization: true,
  supportsConfidence: true,
  supportsUncertainSpans: true,
  supportsRegion: true,
  supportsGathering: true,
});

const GEMINI_TRANSCRIBE_LIVE_1_SPEC: LiveSttSpec = Object.freeze({
  id: 'gemini-transcribe-live-1',
  apiModelId: 'gemini-transcribe-live-1',
  provider: 'gemini',
  label: 'Gemini Transcribe Live 1',
  shortLabel: 'Gemini STT',
  supportsDiarization: false,
  supportsConfidence: false,
  supportsUncertainSpans: false,
  supportsRegion: false,
  supportsGathering: false,
  maxSessionMs: 10 * 60 * 1000,
});

export const LIVE_STT_OPTIONS: readonly LiveSttSpec[] = Object.freeze([
  SONIOX_STT_RT_V6_SPEC,
  GEMINI_TRANSCRIBE_LIVE_1_SPEC,
]);

export const LIVE_STT_MAP: ReadonlyMap<LiveSttBackend, LiveSttSpec> = new Map(
  LIVE_STT_OPTIONS.map((spec) => [spec.id, spec])
);

const LIVE_STT_ID_SET: ReadonlySet<string> = new Set(
  LIVE_STT_OPTIONS.map((spec) => spec.id)
);

const LIVE_STT_ALIASES: ReadonlyMap<string, LiveSttBackend> = new Map([
  ['soniox', 'soniox-stt-rt-v6'],
  ['soniox-stt', 'soniox-stt-rt-v6'],
  ['stt-rt-v6', 'soniox-stt-rt-v6'],
  ['soniox-stt-rt-v6', 'soniox-stt-rt-v6'],
  ['gemini', 'gemini-transcribe-live-1'],
  ['gemini-stt', 'gemini-transcribe-live-1'],
  ['gemini-transcribe', 'gemini-transcribe-live-1'],
  ['gemini-transcribe-live-1', 'gemini-transcribe-live-1'],
]);

export function isLiveSttBackend(value: unknown): value is LiveSttBackend {
  return typeof value === 'string' && LIVE_STT_ID_SET.has(value);
}

export function parseLiveStt(value: unknown): LiveSttBackend {
  if (typeof value !== 'string') return DEFAULT_LIVE_STT;
  const normalized = value.trim().toLowerCase();
  if (isLiveSttBackend(normalized)) return normalized;
  return LIVE_STT_ALIASES.get(normalized) ?? DEFAULT_LIVE_STT;
}

export function getLiveSttSpec(id: LiveSttBackend): LiveSttSpec {
  return LIVE_STT_MAP.get(id) ?? SONIOX_STT_RT_V6_SPEC;
}

export function getLiveSttSessionPrefix(id: LiveSttBackend): string {
  const spec = getLiveSttSpec(id);
  // Historical Soniox session model names use the provider-qualified prefix.
  return spec.id === 'soniox-stt-rt-v6'
    ? SONIOX_STT_SESSION_PREFIX
    : spec.apiModelId;
}
