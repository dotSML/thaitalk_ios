import { useCallback, useEffect, useRef } from 'react';
import type {
  AudioTrackDiagnostics,
  ContextMessage,
  GatheringSpeakerProfile,
  GatheringSpeakerVoiceStatus,
  LanguageCode,
  LiveDirection,
  LiveHealthEvent,
  LiveModelId,
  LivePausePacing,
  LiveScenePreset,
  LiveSttBackend,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UncertainSpan,
} from '../../types/translator';
import { sanitizeGatheringSpeakerUpdateFrame } from '../../utils/liveProtocolLogic.ts';
import type { ServerDevConfig } from '../../utils/devSettings.ts';
import {
  DEFAULT_LIVE_MODEL,
  getLiveModelSpec,
  isLiveLlmModelId,
  isLiveModelId,
  isLiveTtsBackend,
  parseLiveModel,
  parseLiveTts,
} from '../../utils/liveModels.ts';
import {
  isLiveSttBackend,
  parseLiveStt,
} from '../../utils/liveSttModels.ts';

export type ActiveMicTarget = LanguageCode | 'auto';

export type LiveStreamState =
  | 'idle'
  | 'connecting'
  | 'reconnecting'
  | 'listening'
  | 'speaking'
  | 'translating'
  | 'muted';

export interface LiveStreamUpdate {
  ready?: boolean;
  reconnecting?: boolean;
  turnId?: number;
  empty?: boolean;
  inputTranscript?: string;
  /** Trailing non-final ASR preview; replaces provisional display without mutating committed input. */
  provisionalInput?: string;
  outputTranscript?: string;
  /** When true, outputTranscript replaces the buffered output instead of appending. */
  replaceOutputTranscript?: boolean;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  turnProgress?: boolean;
  turnComplete?: boolean;
  turnAudioDataUrl?: string;
  inputAudioBase64?: string;
  inputAudioMimeType?: string;
  interrupted?: boolean;
  streamStopped?: boolean;
  closed?: boolean;
  discarded?: boolean;
  error?: string;
  /**
   * True when the turn came from a full-duplex session whose server already filtered
   * loudspeaker echo, so client-side echo heuristics must not drop it again.
   */
  echoFiltered?: boolean;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  healthEvent?: LiveHealthEvent;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
  gatheringSpeaker?: GatheringSpeakerProfile;
}

export interface GatheringSpeakerUpdateInput {
  speakerId: string;
  customName?: string;
  gender?: SpeakerGender;
}

export interface GatheringTurnSpeakerMeta {
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
}

export interface LiveMemoryUpdate {
  speakerMemory?: SpeakerMemory;
  sessionGlossary?: string;
  scenePreset?: LiveScenePreset;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
}

export interface LiveStartParams {
  speaker: ActiveMicTarget;
  direction: LiveDirection;
  partnerLang?: PartnerLanguage;
  turnMode?: 'auto' | 'manual';
  liveModel?: LiveModelId;
  liveTts?: LiveTtsBackend;
  liveStt?: LiveSttBackend;
  tone: ToneRegister;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  enSpeakerName?: string;
  thSpeakerName?: string;
  getSpeakerNames?: () => { enSpeakerName?: string; thSpeakerName?: string };
  muteVoiceOutput?: boolean;
  recentContext?: ContextMessage[];
  getRecentContext?: () => ContextMessage[];
  speakerMemory?: SpeakerMemory;
  getSpeakerMemory?: () => SpeakerMemory;
  scenePreset?: LiveScenePreset;
  sessionGlossary?: string;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
  gatheringMode?: boolean;
  gatheringAutoClone?: boolean;
  devConfig?: Partial<ServerDevConfig>;
}

export interface WakeLockSentinelLike {
  readonly released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? (result.split(',')[1] ?? '') : result;
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Failed to encode audio recording.'));
    reader.readAsDataURL(blob);
  });
}

export function getAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

/**
 * Calls `ctx.resume()` with a strict timeout so an autoplay-blocked or iOS-interrupted
 * AudioContext whose `resume()` promise never settles cannot deadlock playback or mic recovery.
 */
export function resumeAudioContextBounded(
  ctx: AudioContext,
  timeoutMs = 700
): Promise<boolean> {
  if (ctx.state === 'running') return Promise.resolve(true);
  if (ctx.state === 'closed') return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(ok);
    };
    const timer = window.setTimeout(() => {
      finish(ctx.state === 'running');
    }, timeoutMs);
    ctx
      .resume()
      .then(() => finish(ctx.state === 'running'))
      .catch(() => finish(false));
  });
}

/**
 * Synchronously schedules a 1-sample silent buffer on an AudioContext inside a user gesture
 * so iOS WebKit / standalone PWA reliably transitions AVAudioSession out of suspended/interrupted.
 */
export function playSilentAudioUnlockProbe(ctx: AudioContext): void {
  try {
    if (ctx.state === 'closed') return;
    const buffer = ctx.createBuffer(1, 1, Math.max(8000, ctx.sampleRate || 22050));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
    source.onended = () => {
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect error
      }
    };
  } catch {
    // Ignore if AudioContext cannot schedule probe
  }
}

const BLUETOOTH_TRACK_LABEL_RE =
  /(?:\b(?:bluetooth|airpods?|earbuds?|headset|hands[-\s]?free|hfp|bose|jabra|beats)\b|\bbuds|\bsony\s*w[hf])/i;

export const SPEECH_HPF_CUTOFF_HZ = 65;
export const SPEECH_HPF_Q = 0.707;

export const DEFAULT_SIMULTANEOUS_SPEAKER_DUCK_GAIN = 0.62;
export const MIN_SIMULTANEOUS_SPEAKER_DUCK_GAIN = 0.35;
export const MAX_SIMULTANEOUS_SPEAKER_DUCK_GAIN = 1.0;

/**
 * Clamps the configured speakerphone ducking multiplier used during simultaneous
 * playback while local microphone speech overlaps, falling back to `0.62`.
 */
export function resolveSimultaneousSpeakerDuckGain(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SIMULTANEOUS_SPEAKER_DUCK_GAIN;
  }
  return Math.max(
    MIN_SIMULTANEOUS_SPEAKER_DUCK_GAIN,
    Math.min(MAX_SIMULTANEOUS_SPEAKER_DUCK_GAIN, value)
  );
}

/**
 * Returns true when the model runs the Soniox full-duplex streaming pipeline
 * (`soniox-direct` or `soniox-gemini-polish`) that supports Simultaneous Speech.
 */
export function isSimultaneousSpeechCapableModel(
  modelId: LiveModelId | null | undefined
): boolean {
  if (!modelId) return false;
  const spec = getLiveModelSpec(modelId);
  return (
    spec.provider === 'soniox' &&
    (spec.pipeline === 'soniox-direct' ||
      spec.pipeline === 'soniox-gemini-polish')
  );
}

/**
 * Inspects active capture MediaStreamTrack settings and AudioContext metadata to surface
 * hardware AEC status, Bluetooth headset labels, narrowband 8 kHz HFP detection, and output latency.
 */
export function inspectAudioTrackDiagnostics(
  stream: MediaStream | null,
  ctx: AudioContext | null
): AudioTrackDiagnostics {
  let track: MediaStreamTrack | undefined;
  try {
    const tracks = stream?.getAudioTracks?.() ?? [];
    track = tracks.find((t) => t.readyState === 'live') ?? tracks[0];
  } catch {
    track = undefined;
  }

  let settings: MediaTrackSettings | undefined;
  if (track && typeof track.getSettings === 'function') {
    try {
      settings = track.getSettings();
    } catch {
      settings = undefined;
    }
  }

  const aecStatus: AudioTrackDiagnostics['aecStatus'] =
    settings?.echoCancellation === true
      ? 'on'
      : settings?.echoCancellation === false
      ? 'off'
      : 'unknown';

  const noiseSuppression =
    typeof settings?.noiseSuppression === 'boolean'
      ? settings.noiseSuppression
      : null;

  const autoGainControl =
    typeof settings?.autoGainControl === 'boolean'
      ? settings.autoGainControl
      : null;

  const trackSampleRate =
    typeof settings?.sampleRate === 'number' &&
    Number.isFinite(settings.sampleRate) &&
    settings.sampleRate > 0
      ? settings.sampleRate
      : 0;
  const ctxSampleRate =
    typeof ctx?.sampleRate === 'number' &&
    Number.isFinite(ctx.sampleRate) &&
    ctx.sampleRate > 0
      ? ctx.sampleRate
      : 0;
  const sampleRateHz =
    trackSampleRate > 0 && ctxSampleRate > 0
      ? Math.min(trackSampleRate, ctxSampleRate)
      : trackSampleRate || ctxSampleRate;

  const channelCount =
    typeof settings?.channelCount === 'number' &&
    Number.isFinite(settings.channelCount) &&
    settings.channelCount > 0
      ? Math.round(settings.channelCount)
      : 0;

  const label = typeof track?.label === 'string' ? track.label : '';
  const isBluetoothLabel = label.length > 0 && BLUETOOTH_TRACK_LABEL_RE.test(label);
  const narrowbandDetected = sampleRateHz > 0 && sampleRateHz <= 8500;

  const rawOutputLatency = ctx?.outputLatency;
  const outputLatencyMs =
    typeof rawOutputLatency === 'number' &&
    Number.isFinite(rawOutputLatency) &&
    rawOutputLatency > 0
      ? Math.round(rawOutputLatency * 1000)
      : null;

  return {
    aecStatus,
    noiseSuppression,
    autoGainControl,
    sampleRateHz,
    channelCount,
    isBluetoothLabel,
    narrowbandDetected,
    outputLatencyMs,
  };
}

/**
 * Returns true when confirmed non-echo ASR text contains enough real speech
 * (`>= minWords` words or `>= minChars` non-punctuation/non-whitespace characters)
 * to trigger opt-in full-duplex barge-in and cancel active local TTS playback.
 */
export function isConfirmedBargeInText(
  text: string,
  minWords = 2,
  minChars = 6
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const words = trimmed
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]+/gu, ''))
    .filter((w) => w.length > 0);
  if (words.length >= minWords) return true;
  const compactChars = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '');
  return compactChars.length >= minChars;
}

export interface SpeechOutputBusConfig {
  gain?: number;
  limiterThresholdDb?: number;
  limiterRatio?: number;
}

export interface SpeechOutputBus {
  input: GainNode;
  setGain: (gain: number) => void;
  configure: (config: SpeechOutputBusConfig) => void;
  disconnect: () => void;
}

/**
 * Builds a clean voice playback output bus (GainNode -> soft-limiting DynamicsCompressorNode -> destination)
 * so quiet TTS and live speech voices play at clear phone-speaker loudness without clipping transient peaks.
 */
export function createSpeechOutputBus(
  ctx: AudioContext,
  initialGain = 1.8,
  initialLimiter?: { thresholdDb?: number; ratio?: number }
): SpeechOutputBus {
  const input = ctx.createGain();
  input.gain.value = initialGain;

  const applyGain = (gain: number) => {
    try {
      const nowSec = ctx.currentTime;
      if (typeof input.gain.cancelScheduledValues === 'function') {
        input.gain.cancelScheduledValues(nowSec);
      }
      input.gain.setValueAtTime(gain, nowSec);
    } catch {
      input.gain.value = gain;
    }
  };

  if (typeof ctx.createDynamicsCompressor === 'function') {
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = initialLimiter?.thresholdDb ?? -3;
    limiter.knee.value = 6;
    limiter.ratio.value = initialLimiter?.ratio ?? 12;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;

    input.connect(limiter);
    limiter.connect(ctx.destination);

    return {
      input,
      setGain: applyGain,
      configure: (config: SpeechOutputBusConfig) => {
        if (typeof config.gain === 'number' && Number.isFinite(config.gain)) {
          applyGain(config.gain);
        }
        if (
          typeof config.limiterThresholdDb === 'number' &&
          Number.isFinite(config.limiterThresholdDb)
        ) {
          try {
            limiter.threshold.setValueAtTime(
              config.limiterThresholdDb,
              ctx.currentTime
            );
          } catch {
            limiter.threshold.value = config.limiterThresholdDb;
          }
        }
        if (
          typeof config.limiterRatio === 'number' &&
          Number.isFinite(config.limiterRatio)
        ) {
          try {
            limiter.ratio.setValueAtTime(config.limiterRatio, ctx.currentTime);
          } catch {
            limiter.ratio.value = config.limiterRatio;
          }
        }
      },
      disconnect: () => {
        for (const node of [input, limiter]) {
          try {
            node.disconnect();
          } catch {
            // Ignore disconnect errors
          }
        }
      },
    };
  }

  input.connect(ctx.destination);
  return {
    input,
    setGain: applyGain,
    configure: (config: SpeechOutputBusConfig) => {
      if (typeof config.gain === 'number' && Number.isFinite(config.gain)) {
        applyGain(config.gain);
      }
    },
    disconnect: () => {
      try {
        input.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    },
  };
}

export function createSpeechFilterChain(
  ctx: AudioContext,
  source: MediaStreamAudioSourceNode,
  _initialNoiseFloor = 0.005,
  initialHighPassHz = SPEECH_HPF_CUTOFF_HZ
): {
  outputNode: AudioNode;
  adaptToAmbient: (noiseFloor: number) => void;
  setHighPassHz: (hz: number) => void;
  disconnect: () => void;
} {
  // Transparent fixed gentle 65 Hz Butterworth high-pass filter (Q = 0.707): removes
  // sub-65 Hz AC rumble, table bumps, and DC offset while preserving deep male Thai tones
  // and 100% of natural vocal dynamics without sweeping into vocal fundamentals.
  const resolveCutoffHz = (hz: number): number => {
    if (!Number.isFinite(hz)) return SPEECH_HPF_CUTOFF_HZ;
    if (hz <= 0) return 1;
    return Math.max(1, Math.min(250, hz));
  };

  const highPass = ctx.createBiquadFilter();
  highPass.type = 'highpass';
  highPass.frequency.value = resolveCutoffHz(initialHighPassHz);
  highPass.Q.value = SPEECH_HPF_Q;

  source.connect(highPass);

  const adaptToAmbient = (_noiseFloor: number) => {
    // Intentionally fixed at configured HPF cutoff so deep male fundamentals remain untouched in noisy rooms.
  };

  const setHighPassHz = (hz: number) => {
    const targetHz = resolveCutoffHz(hz);
    try {
      if (typeof highPass.frequency.setValueAtTime === 'function') {
        highPass.frequency.setValueAtTime(targetHz, ctx.currentTime);
      } else {
        highPass.frequency.value = targetHz;
      }
    } catch {
      highPass.frequency.value = targetHz;
    }
  };

  return {
    outputNode: highPass,
    adaptToAmbient,
    setHighPassHz,
    disconnect: () => {
      for (const node of [source, highPass]) {
        try {
          node.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
    },
  };
}

const LIVE_MODEL_QUERY_ALIASES: ReadonlyMap<string, LiveModelId> = new Map([
  ['default', 'soniox_gemini_polish'],
  ['polish', 'soniox_gemini_polish'],
  ['soniox-gemini-polish', 'soniox_gemini_polish'],
  ['soniox-sts-v6', 'soniox_sts_v6'],
  ['fast', 'soniox_sts_v6'],
  ['soniox', 'soniox_sts_v6'],
  ['soniox-fast', 'soniox_sts_v6'],
  ['regular', 'gemini_live_translate'],
  ['gemini-live', 'gemini_live_translate'],
  ['gemini-live-translate', 'gemini_live_translate'],
  ['gemini-live-native', 'gemini-live-1'],
  ['gemini-live-1', 'gemini-live-1'],
  ['live-1', 'gemini-live-1'],
  ['live1', 'gemini-live-1'],
  ['gemini-4-live', 'gemini-live-1'],
  ['gemini-live-duplex-1', 'gemini-live-duplex-1'],
  ['gemini-live-duplex', 'gemini-live-duplex-1'],
  ['live-duplex-1', 'gemini-live-duplex-1'],
  ['duplex', 'gemini-live-duplex-1'],
  ['duplex-1', 'gemini-live-duplex-1'],
  ['duplex1', 'gemini-live-duplex-1'],
  ['soniox-direct', 'soniox-direct'],
  ['apple_offline', 'apple_offline'],
  ['apple-offline', 'apple_offline'],
  ['offline', 'apple_offline'],
  ['helium', 'gemini-4-helium'],
  ['neon', 'gemini-4-neon'],
  ['haiku', 'claude-haiku-5-5'],
  ['claude', 'claude-haiku-5-5'],
  ['luna', 'gpt-6-luna-fast'],
  ['luna-fast', 'gpt-6-luna-fast'],
  ['gpt-6-luna', 'gpt-6-luna-fast'],
  ['gpt-6-luna-fast', 'gpt-6-luna-fast'],
  ['openrouter', 'gpt-6-luna-fast'],
]);

function parseLiveModelQueryOverride(
  rawValue: string | null | undefined
): LiveModelId | undefined {
  if (!rawValue) return undefined;
  const normalized = rawValue.trim().toLowerCase();
  if (isLiveModelId(normalized)) return normalized;
  return LIVE_MODEL_QUERY_ALIASES.get(normalized);
}

function parseProModelQueryOverride(
  rawValue: string | null | undefined
): LiveModelId | undefined {
  const parsed = parseLiveModelQueryOverride(rawValue);
  return parsed && isLiveLlmModelId(parsed) ? parsed : undefined;
}

/**
 * Resolves the `/ws/live-translate` `liveModel` query parameter uniformly for both
 * hands-free (`auto`) and manual tap-to-speak (`manual`) sessions:
 * 1. Explicit `?liveModel=<id|alias>` URL overrides take highest precedence.
 * 2. Legacy `?liveEngine=fast|regular|pro` URL overrides map cleanly to
 *    `soniox_sts_v6`, `gemini_live_translate`, or `?proModel=` / `DEFAULT_LIVE_MODEL`.
 * 3. Standalone legacy `?proModel=<llm-id|alias>` URL overrides apply next.
 * 4. Otherwise falls back safely to `parseLiveModel(params.liveModel)` (defaulting
 *    to `DEFAULT_LIVE_MODEL` when omitted, e.g. Walkie-Talkie).
 */
export function resolveLiveModelParam(
  params: Pick<LiveStartParams, 'liveModel'>,
  pageSearch?: string
): LiveModelId {
  if (pageSearch) {
    const search = new URLSearchParams(pageSearch);
    const explicitModel = parseLiveModelQueryOverride(search.get('liveModel'));
    if (explicitModel) {
      return explicitModel;
    }

    const rawPageEngine = search.get('liveEngine')?.trim().toLowerCase();
    if (rawPageEngine === 'fast') {
      return 'soniox_sts_v6';
    }
    if (rawPageEngine === 'regular') {
      return 'gemini_live_translate';
    }
    if (rawPageEngine === 'pro') {
      return (
        parseProModelQueryOverride(search.get('proModel')) ?? DEFAULT_LIVE_MODEL
      );
    }

    const legacyProModel = parseProModelQueryOverride(search.get('proModel'));
    if (legacyProModel) {
      return legacyProModel;
    }
  }

  return parseLiveModel(params.liveModel);
}

const LIVE_TTS_QUERY_ALIASES: ReadonlyMap<string, LiveTtsBackend> = new Map([
  ['gemini', 'gemini-3.8-tts'],
  ['gemini-3.8', 'gemini-3.8-tts'],
  ['gemini3.8', 'gemini-3.8-tts'],
  ['soniox', 'soniox-tts-rt-v2'],
  ['soniox-tts', 'soniox-tts-rt-v2'],
]);

function parseLiveTtsQueryOverride(
  rawValue: string | null | undefined
): LiveTtsBackend | undefined {
  if (!rawValue) return undefined;
  const normalized = rawValue.trim().toLowerCase();
  if (isLiveTtsBackend(normalized)) return normalized;
  return LIVE_TTS_QUERY_ALIASES.get(normalized);
}

/**
 * Resolves the `/ws/live-translate` `liveTts` query parameter:
 * 1. Omitted (`undefined`) when `resolvedModel` uses a coupled native voice
 *    (`!getLiveModelSpec(resolvedModel).supportsTtsSelection`, e.g. `gemini_live_translate`,
 *    `apple_offline`, or legacy `gemini-4-live`).
 * 2. Explicit valid `?liveTts=<id|alias>` URL overrides take highest precedence.
 * 3. Legacy `?proTts=<id|alias>` URL overrides apply next.
 * 4. Legacy `?liveEngine=fast` (without explicit `?liveModel=`/`?liveTts=`/`?proTts=`)
 *    selects `soniox-tts-rt-v2` for 1:1 Fast Live parity.
 * 5. Otherwise falls back safely to `parseLiveTts(params.liveTts)`.
 */
export function resolveLiveTtsParam(
  params: Pick<LiveStartParams, 'liveTts'>,
  resolvedModel: LiveModelId,
  pageSearch?: string
): LiveTtsBackend | undefined {
  if (!getLiveModelSpec(resolvedModel).supportsTtsSelection) {
    return undefined;
  }

  if (pageSearch) {
    const search = new URLSearchParams(pageSearch);
    const liveTtsOverride = parseLiveTtsQueryOverride(search.get('liveTts'));
    if (liveTtsOverride) {
      return liveTtsOverride;
    }
    const proTtsOverride = parseLiveTtsQueryOverride(search.get('proTts'));
    if (proTtsOverride) {
      return proTtsOverride;
    }
    const hasExplicitLiveModel = Boolean(
      parseLiveModelQueryOverride(search.get('liveModel'))
    );
    const rawPageEngine = search.get('liveEngine')?.trim().toLowerCase();
    if (!hasExplicitLiveModel && rawPageEngine === 'fast') {
      return 'soniox-tts-rt-v2';
    }
  }

  return parseLiveTts(params.liveTts);
}

const LIVE_STT_QUERY_ALIASES: ReadonlyMap<string, LiveSttBackend> = new Map([
  ['soniox', 'soniox-stt-rt-v6'],
  ['soniox-stt', 'soniox-stt-rt-v6'],
  ['stt-rt-v6', 'soniox-stt-rt-v6'],
  ['gemini', 'gemini-transcribe-live-1'],
  ['gemini-stt', 'gemini-transcribe-live-1'],
  ['gemini-transcribe', 'gemini-transcribe-live-1'],
]);

function parseLiveSttQueryOverride(
  rawValue: string | null | undefined
): LiveSttBackend | undefined {
  if (!rawValue) return undefined;
  const normalized = rawValue.trim().toLowerCase();
  if (isLiveSttBackend(normalized)) return normalized;
  return LIVE_STT_QUERY_ALIASES.get(normalized);
}

/**
 * Resolves the `/ws/live-translate` `liveStt` query parameter. Omitted when
 * the model has no external STT stage (Soniox-coupled, Direct Gemini Live
 * Translate/Duplex, or Apple Offline). Gathering Mode forces Soniox STT.
 */
export function resolveLiveSttParam(
  params: Pick<LiveStartParams, 'liveStt'>,
  resolvedModel: LiveModelId,
  gatheringMode: boolean,
  pageSearch?: string
): LiveSttBackend | undefined {
  if (!getLiveModelSpec(resolvedModel).supportsSttSelection) {
    return undefined;
  }
  if (gatheringMode) {
    return 'soniox-stt-rt-v6';
  }
  if (pageSearch) {
    const search = new URLSearchParams(pageSearch);
    const override = parseLiveSttQueryOverride(search.get('liveStt'));
    if (override) return override;
  }
  return parseLiveStt(params.liveStt);
}

export function parseGatheringSpeakerVoiceStatus(
  value: unknown
): GatheringSpeakerVoiceStatus | undefined {
  return value === 'preset' ||
    value === 'cloning' ||
    value === 'cloned' ||
    value === 'failed'
    ? value
    : undefined;
}

export function parseGatheringTurnSpeakerMeta(
  raw: unknown
): GatheringTurnSpeakerMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const speakerId =
    typeof obj.speakerId === 'string' && obj.speakerId.trim().length > 0
      ? obj.speakerId.trim()
      : undefined;
  const speakerLabel =
    typeof obj.speakerLabel === 'string' && obj.speakerLabel.trim().length > 0
      ? obj.speakerLabel.trim()
      : undefined;
  const speakerColorIndex =
    typeof obj.speakerColorIndex === 'number' &&
    Number.isInteger(obj.speakerColorIndex) &&
    obj.speakerColorIndex >= 0
      ? obj.speakerColorIndex
      : undefined;
  const speakerVoiceStatus = parseGatheringSpeakerVoiceStatus(
    obj.speakerVoiceStatus
  );

  return {
    ...(speakerId !== undefined ? { speakerId } : {}),
    ...(speakerLabel !== undefined ? { speakerLabel } : {}),
    ...(speakerColorIndex !== undefined ? { speakerColorIndex } : {}),
    ...(speakerVoiceStatus !== undefined ? { speakerVoiceStatus } : {}),
  };
}

export function parseGatheringSpeakerProfile(
  raw: unknown
): GatheringSpeakerProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const speakerId =
    typeof obj.speakerId === 'string' ? obj.speakerId.trim() : '';
  const label = typeof obj.label === 'string' ? obj.label.trim() : '';
  const gender: SpeakerGender | undefined =
    obj.gender === 'male' || obj.gender === 'female' || obj.gender === 'neutral'
      ? obj.gender
      : undefined;
  const geminiVoiceName =
    typeof obj.geminiVoiceName === 'string' ? obj.geminiVoiceName.trim() : '';
  const sonioxVoiceName =
    typeof obj.sonioxVoiceName === 'string' ? obj.sonioxVoiceName.trim() : '';
  const voiceStatus = parseGatheringSpeakerVoiceStatus(obj.voiceStatus);
  const colorIndex =
    typeof obj.colorIndex === 'number' &&
    Number.isInteger(obj.colorIndex) &&
    obj.colorIndex >= 0
      ? obj.colorIndex
      : undefined;
  const speechDurationMs =
    typeof obj.speechDurationMs === 'number' &&
    Number.isFinite(obj.speechDurationMs) &&
    obj.speechDurationMs >= 0
      ? obj.speechDurationMs
      : undefined;

  if (
    !speakerId ||
    !label ||
    !gender ||
    !geminiVoiceName ||
    !sonioxVoiceName ||
    !voiceStatus ||
    colorIndex === undefined ||
    speechDurationMs === undefined
  ) {
    return undefined;
  }

  const customName =
    typeof obj.customName === 'string' && obj.customName.trim().length > 0
      ? obj.customName.trim()
      : undefined;
  const estimatedPitchHz =
    typeof obj.estimatedPitchHz === 'number' &&
    Number.isFinite(obj.estimatedPitchHz) &&
    obj.estimatedPitchHz > 0
      ? obj.estimatedPitchHz
      : undefined;
  const clonedVoiceId =
    typeof obj.clonedVoiceId === 'string' && obj.clonedVoiceId.trim().length > 0
      ? obj.clonedVoiceId.trim()
      : undefined;

  return {
    speakerId,
    label,
    ...(customName !== undefined ? { customName } : {}),
    gender,
    ...(estimatedPitchHz !== undefined ? { estimatedPitchHz } : {}),
    geminiVoiceName,
    sonioxVoiceName,
    ...(clonedVoiceId !== undefined ? { clonedVoiceId } : {}),
    voiceStatus,
    colorIndex,
    speechDurationMs,
  };
}

export function mergeGatheringSpeakerUpdate(
  store: Map<string, GatheringSpeakerUpdateInput>,
  rawUpdate: GatheringSpeakerUpdateInput,
  maxEntries = 64
):
  | {
      sentUpdate: GatheringSpeakerUpdateInput;
      storedUpdate: GatheringSpeakerUpdateInput;
    }
  | undefined {
  const sanitized = sanitizeGatheringSpeakerUpdateFrame(rawUpdate);
  if (!sanitized) return undefined;

  const existing = store.get(sanitized.speakerId);
  const merged: GatheringSpeakerUpdateInput = {
    speakerId: sanitized.speakerId,
    ...(existing?.customName !== undefined
      ? { customName: existing.customName }
      : {}),
    ...(existing?.gender !== undefined ? { gender: existing.gender } : {}),
    ...(sanitized.customName !== undefined
      ? { customName: sanitized.customName }
      : {}),
    ...(sanitized.gender !== undefined ? { gender: sanitized.gender } : {}),
  };

  if (existing !== undefined) {
    store.delete(sanitized.speakerId);
  }
  store.set(sanitized.speakerId, merged);
  while (store.size > maxEntries) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }

  return { sentUpdate: sanitized, storedUpdate: merged };
}

export function buildLiveWebSocketUrl(options: {
  params: LiveStartParams;
  turnMode: 'auto' | 'manual';
  tone: ToneRegister;
  ambientNoisy: boolean;
  voiceOutputMuted?: boolean;
  inputSampleRate?: 8000 | 16000;
  scenePreset?: LiveScenePreset;
  pausePacing?: LivePausePacing;
  simultaneousSpeech?: boolean;
  gatheringMode?: boolean;
  gatheringAutoClone?: boolean;
  devConfig?: Partial<ServerDevConfig>;
}): string {
  const {
    params,
    turnMode,
    tone,
    ambientNoisy,
    voiceOutputMuted,
    inputSampleRate,
    scenePreset,
    pausePacing,
    simultaneousSpeech,
    gatheringMode,
    gatheringAutoClone,
  } = options;
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({
    direction: params.direction,
    partnerLang: params.partnerLang === 'et' ? 'et' : 'en',
    turnMode,
    tone,
    enGender: params.enSpeakerGender,
    thGender: params.thSpeakerGender,
    ambientNoisy: ambientNoisy ? '1' : '0',
    awaitInit: '1',
  });
  if (voiceOutputMuted ?? Boolean(params.muteVoiceOutput)) {
    query.set('textOnly', '1');
  }
  if (inputSampleRate === 8000 || inputSampleRate === 16000) {
    query.set('inputSampleRate', String(inputSampleRate));
  }
  const resolvedScene = scenePreset ?? params.scenePreset;
  if (
    resolvedScene === 'everyday' ||
    resolvedScene === 'dining' ||
    resolvedScene === 'travel' ||
    resolvedScene === 'medical' ||
    resolvedScene === 'work'
  ) {
    query.set('scene', resolvedScene);
  }
  const resolvedPausePacing = pausePacing ?? params.pausePacing;
  if (resolvedPausePacing === 'normal' || resolvedPausePacing === 'relaxed') {
    query.set('pausePacing', resolvedPausePacing);
  }
  const resolvedSimultaneousSpeech =
    simultaneousSpeech !== undefined
      ? simultaneousSpeech
      : params.simultaneousSpeech;
  if (resolvedSimultaneousSpeech === true) {
    query.set('simultaneous', '1');
  }
  const resolvedModel = resolveLiveModelParam(params, window.location.search);
  query.set('liveModel', resolvedModel);
  const resolvedTts = resolveLiveTtsParam(
    params,
    resolvedModel,
    window.location.search
  );
  if (resolvedTts) {
    query.set('liveTts', resolvedTts);
  }
  const resolvedGatheringMode =
    gatheringMode !== undefined ? gatheringMode : params.gatheringMode;
  const resolvedStt = resolveLiveSttParam(
    params,
    resolvedModel,
    resolvedGatheringMode === true,
    window.location.search
  );
  if (resolvedStt) {
    query.set('liveStt', resolvedStt);
  }
  if (resolvedGatheringMode === true) {
    query.set('gathering', '1');
    const resolvedAutoClone =
      gatheringAutoClone !== undefined
        ? gatheringAutoClone
        : params.gatheringAutoClone;
    query.set('autoClone', resolvedAutoClone === false ? '0' : '1');
  }

  return `${protocol}//${window.location.host}/ws/live-translate?${query.toString()}`;
}

export function useScreenWakeLock(shouldKeepAwake: boolean) {
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const wakeLockGenRef = useRef<number>(0);
  const wakeLockInFlightRef = useRef<boolean>(false);

  const releaseWakeLock = useCallback(() => {
    wakeLockGenRef.current += 1;
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel && !sentinel.released) {
      sentinel.release().catch(() => {});
    }
  }, []);

  const acquireWakeLock = useCallback(async () => {
    try {
      const nav = navigator as unknown as {
        wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
      };
      if (!nav.wakeLock) return;
      if (wakeLockRef.current && !wakeLockRef.current.released) return;
      if (wakeLockRef.current?.released) {
        wakeLockRef.current = null;
      }
      if (wakeLockInFlightRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      const reqGen = ++wakeLockGenRef.current;
      wakeLockInFlightRef.current = true;
      try {
        const sentinel = await nav.wakeLock.request('screen');
        if (
          reqGen !== wakeLockGenRef.current ||
          (typeof document !== 'undefined' && document.visibilityState !== 'visible')
        ) {
          sentinel.release().catch(() => {});
          return;
        }
        wakeLockRef.current = sentinel;
        sentinel.addEventListener?.('release', () => {
          if (wakeLockRef.current === sentinel) {
            wakeLockRef.current = null;
          }
        });
      } finally {
        wakeLockInFlightRef.current = false;
      }
    } catch {
      // Wake Lock not supported or blocked; fail gracefully
    }
  }, []);

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && shouldKeepAwake) {
        acquireWakeLock().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [acquireWakeLock, shouldKeepAwake]);

  useEffect(() => {
    return () => {
      releaseWakeLock();
    };
  }, [releaseWakeLock]);

  return { acquireWakeLock, releaseWakeLock };
}
