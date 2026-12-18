import type {
  ContextMessage,
  LanguageCode,
  LiveModelId,
  LiveModelProvider,
  LivePipelineKind,
  LiveSttBackend,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  TranslationResult,
} from '../types/translator';
import {
  DEFAULT_LIVE_TTS,
  isLiveLlmModelId,
  isLiveModelId,
  isLiveTtsBackend,
  LIVE_MODELS,
  LIVE_TTS_OPTIONS,
} from './liveModels.ts';
import {
  DEFAULT_LIVE_STT,
  isLiveSttBackend,
  LIVE_STT_OPTIONS,
} from './liveSttModels.ts';
import {
  fetchWithTimeout,
  RequestTimeoutError,
  resolveTtsTimeoutMs,
} from './requestResilience';

export interface LiveCapabilitiesModel {
  id: LiveModelId;
  provider: LiveModelProvider;
  pipeline: LivePipelineKind;
  available: boolean;
  supportsGathering: boolean;
  supportsTtsSelection: boolean;
  supportsSttSelection: boolean;
  experimental?: boolean;
}

export interface LiveCapabilitiesSttBackend {
  id: LiveSttBackend;
  provider: 'gemini' | 'soniox';
  available: boolean;
  supportsDiarization?: boolean;
  supportsConfidence?: boolean;
}

export interface LiveCapabilitiesTtsBackend {
  id: LiveTtsBackend;
  provider: 'gemini' | 'soniox';
  available: boolean;
}

export interface LiveCapabilitiesProModel {
  id: LiveModelId;
  provider: 'gemini' | 'anthropic' | 'openrouter';
  available: boolean;
}

export interface LiveCapabilities {
  providers: {
    soniox: boolean;
    gemini: boolean;
    anthropic: boolean;
    openrouter: boolean;
    apple: boolean;
  };
  defaultModel: LiveModelId;
  models: LiveCapabilitiesModel[];
  defaultTts: LiveTtsBackend;
  ttsBackends: LiveCapabilitiesTtsBackend[];
  defaultStt?: LiveSttBackend;
  sttBackends?: LiveCapabilitiesSttBackend[];
  defaultProModel?: LiveModelId;
  proModels?: LiveCapabilitiesProModel[];
  devConfigEnabled?: boolean;
}

export interface TranslateRequest {
  text: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  partnerLanguage?: PartnerLanguage;
  tone: ToneRegister;
  speakerGender: SpeakerGender;
  contextHistory?: ContextMessage[];
  speakerMemory?: SpeakerMemory;
  proMode?: boolean;
}

export interface TranslateResponse extends TranslationResult {
  detectedSourceLang: LanguageCode;
  targetLang: LanguageCode;
}

export interface VoiceTurnRequest {
  audioBase64: string;
  mimeType: string;
  sourceLang: LanguageCode | 'auto';
  targetLang: LanguageCode;
  partnerLanguage?: PartnerLanguage;
  tone: ToneRegister;
  speakerGender: SpeakerGender;
  enSpeakerName?: string;
  thSpeakerName?: string;
  ambientNoisy?: boolean;
  contextHistory?: ContextMessage[];
  speakerMemory?: SpeakerMemory;
  includeAudio: boolean;
  proMode?: boolean;
}

export interface VoiceTurnResponse extends TranslateResponse {
  transcript: string;
  audioBase64?: string;
  audioMimeType?: string;
}

const SAFE_AUDIO_MIME_RE = /^audio\/[a-z0-9.+-]+$/i;

function isLanguageCode(value: unknown): value is LanguageCode {
  return value === 'en' || value === 'et' || value === 'th';
}

function parseTranslationFields(
  data: Record<string, unknown>,
  fallbackError: string
): TranslateResponse {
  const translation =
    typeof data.translation === 'string' ? data.translation.trim() : '';
  if (!translation) {
    throw new Error(fallbackError);
  }
  const detectedSourceLang: LanguageCode = isLanguageCode(
    data.detectedSourceLang
  )
    ? data.detectedSourceLang
    : 'en';
  const targetLang: LanguageCode = isLanguageCode(data.targetLang)
    ? data.targetLang
    : detectedSourceLang === 'th'
    ? 'en'
    : 'th';
  const phonetic =
    typeof data.phonetic === 'string' ? data.phonetic.trim() : '';
  const alternatives = Array.isArray(data.alternatives)
    ? data.alternatives
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : [];

  return {
    translation,
    phonetic,
    alternatives,
    detectedSourceLang,
    targetLang,
  };
}

async function fetchJsonWithTimeout(
  url: string,
  payload: unknown,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      },
      timeoutMs
    );
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      if (response.ok) {
        throw new Error('Unexpected response from translation server.');
      }
      parsed = {};
    }
    const isPlainObj =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    if (response.ok && !isPlainObj) {
      throw new Error('Unexpected response format from translation server.');
    }
    return {
      ok: response.ok,
      data: isPlainObj ? (parsed as Record<string, unknown>) : {},
    };
  } catch (err) {
    if (err instanceof RequestTimeoutError) {
      throw new Error(timeoutMessage);
    }
    if (err instanceof Error && err.name === 'AbortError') {
      if (signal?.aborted) {
        throw err;
      }
      throw new Error(timeoutMessage);
    }
    throw err;
  }
}

export async function translateText(
  payload: TranslateRequest,
  signal?: AbortSignal
): Promise<TranslateResponse> {
  const { ok, data } = await fetchJsonWithTimeout(
    '/api/translate',
    payload,
    19000,
    'Translation took too long. Please check your connection and try again.',
    signal
  );
  if (!ok) {
    throw new Error(
      typeof data.error === 'string'
        ? data.error
        : 'Could not translate message right now.'
    );
  }
  return parseTranslationFields(data, 'Could not translate message right now.');
}

export async function submitVoiceTurn(
  payload: VoiceTurnRequest,
  signal?: AbortSignal
): Promise<VoiceTurnResponse> {
  const { ok, data } = await fetchJsonWithTimeout(
    '/api/voice-turn',
    payload,
    42000,
    'Voice translation timed out. Please try speaking again.',
    signal
  );
  if (!ok) {
    throw new Error(
      typeof data.error === 'string'
        ? data.error
        : 'Voice translation failed. Please try again.'
    );
  }
  const base = parseTranslationFields(
    data,
    'Voice translation failed. Please try again.'
  );
  const transcript =
    typeof data.transcript === 'string' ? data.transcript.trim() : '';
  const audioBase64 =
    typeof data.audioBase64 === 'string' && data.audioBase64
      ? data.audioBase64
      : undefined;
  const audioMimeType =
    typeof data.audioMimeType === 'string' &&
    SAFE_AUDIO_MIME_RE.test(data.audioMimeType.trim())
      ? data.audioMimeType.trim()
      : audioBase64
      ? 'audio/wav'
      : undefined;
  return {
    ...base,
    transcript,
    audioBase64,
    audioMimeType,
  };
}

export async function fetchSpeechAudio(
  params: {
    text: string;
    targetLang: LanguageCode;
    tone: ToneRegister;
    voiceGender: SpeakerGender;
    slow?: boolean;
  },
  signal?: AbortSignal
): Promise<string> {
  const clientTimeoutMs = Math.min(
    45000,
    resolveTtsTimeoutMs(params.text.length) + 8000
  );
  const { ok, data } = await fetchJsonWithTimeout(
    '/api/tts',
    params,
    clientTimeoutMs,
    'Speech audio timed out. Tap Listen to try again.',
    signal
  );
  if (!ok || typeof data.audioBase64 !== 'string' || !data.audioBase64) {
    throw new Error(
      typeof data.error === 'string'
        ? data.error
        : 'Could not generate speech audio.'
    );
  }
  const rawMime = typeof data.mimeType === 'string' ? data.mimeType.trim() : '';
  const mimeType = SAFE_AUDIO_MIME_RE.test(rawMime) ? rawMime : 'audio/wav';
  return `data:${mimeType};base64,${data.audioBase64}`;
}

export async function enrichLiveTurnPhonetics(
  params: {
    thaiText: string;
    partnerLanguage?: PartnerLanguage;
  },
  signal?: AbortSignal
): Promise<{ phonetic: string }> {
  try {
    const { ok, data } = await fetchJsonWithTimeout(
      '/api/phonetic-enrich',
      params,
      9000,
      'Phonetic enrichment timed out.',
      signal
    );
    if (!ok) return { phonetic: '' };
    return {
      phonetic: typeof data.phonetic === 'string' ? data.phonetic : '',
    };
  } catch {
    return { phonetic: '' };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLiveModelProvider(value: unknown): value is LiveModelProvider {
  return (
    value === 'soniox' ||
    value === 'gemini' ||
    value === 'anthropic' ||
    value === 'openrouter' ||
    value === 'apple'
  );
}

function isLiveLlmProvider(
  value: unknown
): value is 'gemini' | 'anthropic' | 'openrouter' {
  return (
    value === 'gemini' || value === 'anthropic' || value === 'openrouter'
  );
}

function isLiveTtsProvider(value: unknown): value is 'gemini' | 'soniox' {
  return value === 'gemini' || value === 'soniox';
}

function isSonioxOnlyAvailability(sonioxAvailable: boolean): boolean {
  return sonioxAvailable;
}

function isLivePipelineKind(value: unknown): value is LivePipelineKind {
  return (
    value === 'soniox-direct' ||
    value === 'soniox-gemini-polish' ||
    value === 'gemini-live-native' ||
    value === 'gemini-live-native-full' ||
    value === 'gemini-live-translate' ||
    value === 'gemini-live-duplex' ||
    value === 'llm-tts' ||
    value === 'apple-offline'
  );
}

function parseLegacyProModels(
  rawProModels: unknown
): LiveCapabilitiesProModel[] | null {
  if (!Array.isArray(rawProModels) || rawProModels.length === 0) {
    return null;
  }

  const proModels: LiveCapabilitiesProModel[] = [];
  for (const item of rawProModels) {
    if (
      !isPlainRecord(item) ||
      typeof item.id !== 'string' ||
      !isLiveLlmProvider(item.provider) ||
      typeof item.available !== 'boolean'
    ) {
      return null;
    }
    if (isLiveLlmModelId(item.id)) {
      proModels.push({
        id: item.id,
        provider: item.provider,
        available: item.available,
      });
    }
  }

  return proModels.length > 0 ? proModels : null;
}

export function parseLiveCapabilities(raw: unknown): LiveCapabilities | null {
  if (!isPlainRecord(raw)) return null;
  if (!isPlainRecord(raw.providers)) return null;

  const { soniox, gemini, anthropic, openrouter } = raw.providers;
  const apple = raw.providers.apple;
  if (
    typeof soniox !== 'boolean' ||
    typeof gemini !== 'boolean' ||
    typeof anthropic !== 'boolean' ||
    (openrouter !== undefined && typeof openrouter !== 'boolean') ||
    (apple !== undefined && typeof apple !== 'boolean')
  ) {
    return null;
  }
  const providers = {
    soniox,
    gemini,
    anthropic,
    openrouter: typeof openrouter === 'boolean' ? openrouter : false,
    apple: typeof apple === 'boolean' ? apple : false,
  };

  let devConfigEnabled = true;
  if (raw.devConfigEnabled !== undefined) {
    if (typeof raw.devConfigEnabled !== 'boolean') {
      return null;
    }
    devConfigEnabled = raw.devConfigEnabled;
  }

  const hasUnifiedShape =
    'defaultModel' in raw ||
    'models' in raw ||
    'defaultTts' in raw ||
    'ttsBackends' in raw ||
    'defaultStt' in raw ||
    'sttBackends' in raw;

  if (hasUnifiedShape) {
    if (!isLiveModelId(raw.defaultModel)) {
      return null;
    }
    if (!Array.isArray(raw.models) || raw.models.length === 0) {
      return null;
    }

    const models: LiveCapabilitiesModel[] = [];
    for (const item of raw.models) {
      if (
        !isPlainRecord(item) ||
        typeof item.id !== 'string' ||
        !isLiveModelProvider(item.provider) ||
        !isLivePipelineKind(item.pipeline) ||
        typeof item.available !== 'boolean' ||
        typeof item.supportsGathering !== 'boolean' ||
        typeof item.supportsTtsSelection !== 'boolean'
      ) {
        return null;
      }
      if (item.supportsSttSelection !== undefined && typeof item.supportsSttSelection !== 'boolean') {
        return null;
      }
      if (item.experimental !== undefined && typeof item.experimental !== 'boolean') {
        return null;
      }
      const canonicalModelId =
        item.id === 'gemini-4-live' ? 'gemini-live-1' : item.id;
      if (isLiveModelId(canonicalModelId)) {
        const spec = LIVE_MODELS.find((entry) => entry.id === canonicalModelId);
        const supportsSttSelection =
          typeof item.supportsSttSelection === 'boolean'
            ? item.supportsSttSelection
            : spec?.supportsSttSelection ?? false;
        const experimental =
          typeof item.experimental === 'boolean'
            ? item.experimental
            : spec?.experimental ?? false;
        models.push({
          id: canonicalModelId,
          provider: item.provider,
          pipeline: item.pipeline,
          available: item.available,
          supportsGathering: item.supportsGathering,
          supportsTtsSelection: item.supportsTtsSelection,
          supportsSttSelection,
          ...(experimental ? { experimental: true } : {}),
        });
      }
    }

    if (models.length === 0) {
      return null;
    }

    let defaultTts: LiveTtsBackend = DEFAULT_LIVE_TTS;
    if (raw.defaultTts !== undefined) {
      if (!isLiveTtsBackend(raw.defaultTts)) {
        return null;
      }
      defaultTts = raw.defaultTts;
    }

    let ttsBackends: LiveCapabilitiesTtsBackend[];
    if (raw.ttsBackends !== undefined) {
      if (!Array.isArray(raw.ttsBackends) || raw.ttsBackends.length === 0) {
        return null;
      }
      ttsBackends = [];
      for (const item of raw.ttsBackends) {
        if (
          !isPlainRecord(item) ||
          typeof item.id !== 'string' ||
          !isLiveTtsProvider(item.provider) ||
          typeof item.available !== 'boolean'
        ) {
          return null;
        }
        if (isLiveTtsBackend(item.id)) {
          ttsBackends.push({
            id: item.id,
            provider: item.provider,
            available: item.available,
          });
        }
      }
      if (ttsBackends.length === 0) {
        return null;
      }
    } else {
      ttsBackends = LIVE_TTS_OPTIONS.map((spec) => ({
        id: spec.id,
        provider: spec.provider,
        available: providers[spec.provider],
      }));
    }

    let defaultStt: LiveSttBackend = DEFAULT_LIVE_STT;
    if (raw.defaultStt !== undefined) {
      if (!isLiveSttBackend(raw.defaultStt)) {
        return null;
      }
      defaultStt = raw.defaultStt;
    }

    let sttBackends: LiveCapabilitiesSttBackend[];
    if (raw.sttBackends !== undefined) {
      if (!Array.isArray(raw.sttBackends) || raw.sttBackends.length === 0) {
        return null;
      }
      sttBackends = [];
      for (const item of raw.sttBackends) {
        if (
          !isPlainRecord(item) ||
          typeof item.id !== 'string' ||
          !isLiveTtsProvider(item.provider) ||
          typeof item.available !== 'boolean'
        ) {
          return null;
        }
        if (isLiveSttBackend(item.id)) {
          const spec = LIVE_STT_OPTIONS.find((entry) => entry.id === item.id);
          sttBackends.push({
            id: item.id,
            provider: item.provider,
            available: item.available,
            ...(spec
              ? {
                  supportsDiarization: spec.supportsDiarization,
                  supportsConfidence: spec.supportsConfidence,
                }
              : {}),
          });
        }
      }
      if (sttBackends.length === 0) {
        return null;
      }
    } else {
      // Older servers only had Soniox STT; do not advertise Gemini STT.
      sttBackends = [
        {
          id: 'soniox-stt-rt-v6',
          provider: 'soniox',
          available: isSonioxOnlyAvailability(soniox),
          supportsDiarization: true,
          supportsConfidence: true,
        },
      ];
      defaultStt = 'soniox-stt-rt-v6';
    }

    let defaultProModel: LiveModelId | undefined;
    if (raw.defaultProModel !== undefined) {
      if (!isLiveModelId(raw.defaultProModel)) {
        return null;
      }
      defaultProModel = raw.defaultProModel;
    }

    let proModels: LiveCapabilitiesProModel[] | undefined;
    if (raw.proModels !== undefined) {
      const parsedPro = parseLegacyProModels(raw.proModels);
      if (!parsedPro) {
        return null;
      }
      proModels = parsedPro;
    }

    return {
      providers,
      defaultModel: raw.defaultModel,
      models,
      defaultTts,
      ttsBackends,
      defaultStt,
      sttBackends,
      ...(defaultProModel ? { defaultProModel } : {}),
      ...(proModels ? { proModels } : {}),
      devConfigEnabled,
    };
  }

  // Legacy fallback: older server returning only { providers, defaultProModel, proModels }
  if (!isLiveModelId(raw.defaultProModel)) {
    return null;
  }

  const proModels = parseLegacyProModels(raw.proModels);
  if (!proModels) {
    return null;
  }

  const legacyProAvailability = new Map<LiveModelId, boolean>(
    proModels.map((entry) => [entry.id, entry.available])
  );

  const models: LiveCapabilitiesModel[] = LIVE_MODELS.map((spec) => ({
    id: spec.id,
    provider: spec.provider,
    pipeline: spec.pipeline,
    available: isLiveLlmModelId(spec.id)
      ? (legacyProAvailability.get(spec.id) ?? providers[spec.provider])
      : providers[spec.provider],
    supportsGathering: spec.supportsGathering,
    supportsTtsSelection: spec.supportsTtsSelection,
    supportsSttSelection: spec.supportsSttSelection,
    ...(spec.experimental ? { experimental: true } : {}),
  }));

  const ttsBackends: LiveCapabilitiesTtsBackend[] = LIVE_TTS_OPTIONS.map(
    (spec) => ({
      id: spec.id,
      provider: spec.provider,
      available: providers[spec.provider],
    })
  );

  return {
    providers,
    defaultModel: raw.defaultProModel,
    models,
    defaultTts: DEFAULT_LIVE_TTS,
    ttsBackends,
    defaultStt: DEFAULT_LIVE_STT,
    sttBackends: [
      {
        id: 'soniox-stt-rt-v6',
        provider: 'soniox',
        available: providers.soniox,
        supportsDiarization: true,
        supportsConfidence: true,
      },
    ],
    defaultProModel: raw.defaultProModel,
    proModels,
    devConfigEnabled,
  };
}

export async function fetchLiveCapabilities(
  signal?: AbortSignal
): Promise<LiveCapabilities | null> {
  try {
    const response = await fetchWithTimeout(
      '/api/live-capabilities',
      {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      },
      5000
    );
    if (!response.ok) return null;
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      return null;
    }
    return parseLiveCapabilities(parsed);
  } catch {
    return null;
  }
}

export interface ServerAuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export async function fetchAuthStatus(
  signal?: AbortSignal
): Promise<ServerAuthStatus> {
  try {
    const response = await fetchWithTimeout(
      '/api/auth/status',
      {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      },
      5000
    );
    if (!response.ok) {
      return { authRequired: false, authenticated: true };
    }
    const parsed = (await response.json()) as Partial<ServerAuthStatus>;
    return {
      authRequired: Boolean(parsed.authRequired),
      authenticated:
        typeof parsed.authenticated === 'boolean' ? parsed.authenticated : true,
    };
  } catch {
    return { authRequired: false, authenticated: true };
  }
}

export async function loginWithAccessToken(
  token: string
): Promise<{ ok: boolean; error?: string }> {
  const { ok, data } = await fetchJsonWithTimeout(
    '/api/auth/session',
    { token: token.trim() },
    8000,
    'Could not reach server to sign in.'
  );
  if (!ok) {
    return {
      ok: false,
      error:
        typeof data.error === 'string'
          ? data.error
          : 'Invalid access token.',
    };
  }
  return { ok: true };
}


