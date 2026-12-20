import type {
  ConversationTurn,
  GatheringSpeakerVoiceStatus,
  LiveModelId,
  LivePausePacing,
  LiveScenePreset,
  LiveTtsBackend,
  SpeakerMemory,
  UncertainSpan,
  UserSettings,
} from '../types/translator';
import { sanitizeSpeakerMemory } from './speakerMemoryLogic';
import {
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TTS,
  isLiveLlmModelId,
  parseLiveModel,
  parseLiveTts,
} from './liveModels.ts';
import {
  DEFAULT_LIVE_STT,
  parseLiveStt,
} from './liveSttModels.ts';

export { parseLiveModel, parseLiveTts };

const KEYS = {
  TURNS: 'khuu_conversation_turns_v1',
  SETTINGS: 'khuu_user_settings_v1',
  SPEAKER_MEMORY: 'khuu_speaker_memory_v1',
} as const;

export const DEFAULT_SETTINGS: UserSettings = {
  partnerLanguage: 'en',
  enSpeakerName: 'You',
  thSpeakerName: 'Partner',
  enSpeakerGender: 'male',
  thSpeakerGender: 'female',
  defaultTone: 'couple',
  autoPlayAudio: true,
  showPhonetics: true,
  darkMode: false,
  liveModel: DEFAULT_LIVE_MODEL,
  liveTts: DEFAULT_LIVE_TTS,
  liveStt: DEFAULT_LIVE_STT,
  scenePreset: 'everyday',
  sessionGlossary: '',
  pausePacing: 'normal',
  simultaneousSpeech: false,
  gatheringMode: false,
  gatheringAutoClone: true,
};

const MAX_SESSION_GLOSSARY_CHARS = 400;

export function parseScenePreset(value: unknown): LiveScenePreset {
  return value === 'dining' ||
    value === 'travel' ||
    value === 'medical' ||
    value === 'work' ||
    value === 'everyday'
    ? value
    : 'everyday';
}

export function parsePausePacing(value: unknown): LivePausePacing {
  return value === 'relaxed' || value === 'normal' ? value : 'normal';
}

function stripAsciiControlCharsExceptNewline(text: string): string {
  let out = '';
  let inControlRun = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const isControl = (code <= 0x1f && code !== 0x0a) || code === 0x7f;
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

export function sanitizeSessionGlossary(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripAsciiControlCharsExceptNewline(value)
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, MAX_SESSION_GLOSSARY_CHARS);
}

function parseStoredGatheringVoiceStatus(
  value: unknown
): GatheringSpeakerVoiceStatus | undefined {
  return value === 'preset' ||
    value === 'cloning' ||
    value === 'cloned' ||
    value === 'failed'
    ? value
    : undefined;
}

function sanitizeStoredSingleLineLabel(
  value: unknown,
  maxChars: number
): string | undefined {
  if (typeof value !== 'string') return undefined;
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
        out += ' ';
      }
      continue;
    }
    out += ch;
  }
  const clean = out.replace(/ {2,}/g, ' ').trim().slice(0, maxChars).trim();
  return clean || undefined;
}

function sanitizeStoredUncertainSpans(raw: unknown): UncertainSpan[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const spans: UncertainSpan[] = [];
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const start =
      typeof obj.start === 'number' && Number.isInteger(obj.start) && obj.start >= 0
        ? obj.start
        : -1;
    const end =
      typeof obj.end === 'number' && Number.isInteger(obj.end) && obj.end > start
        ? obj.end
        : -1;
    const text = typeof obj.text === 'string' ? obj.text : '';
    const confidence =
      typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
        ? Math.max(0, Math.min(1, obj.confidence))
        : -1;
    if (start < 0 || end <= start || !text || confidence < 0) continue;
    spans.push({
      start,
      end,
      text,
      confidence,
      ...(typeof obj.isEntityOrNumber === 'boolean'
        ? { isEntityOrNumber: obj.isEntityOrNumber }
        : {}),
    });
  }
  return spans.length > 0 ? spans : undefined;
}

function safeRead<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeWrite(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadConversationTurns(): ConversationTurn[] {
  const turns = safeRead<unknown[]>(KEYS.TURNS, []);
  if (!Array.isArray(turns)) return [];

  return turns
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object'
    )
    .map((raw, idx) => {
      const isLang = (v: unknown): v is 'en' | 'et' | 'th' =>
        v === 'en' || v === 'et' || v === 'th';
      const sourceLang: 'en' | 'et' | 'th' = isLang(raw.sourceLang)
        ? raw.sourceLang
        : isLang(raw.speaker)
        ? raw.speaker
        : 'en';
      const targetLang: 'en' | 'et' | 'th' = isLang(raw.targetLang)
        ? raw.targetLang
        : sourceLang === 'th'
        ? 'en'
        : 'th';
      const speaker: 'en' | 'et' | 'th' = isLang(raw.speaker)
        ? raw.speaker
        : sourceLang;
      const tone =
        raw.tone === 'casual' || raw.tone === 'polite' ? raw.tone : 'couple';

      const uncertainSpans = sanitizeStoredUncertainSpans(raw.uncertainSpans);
      const avgConfidence =
        typeof raw.avgConfidence === 'number' && Number.isFinite(raw.avgConfidence)
          ? Math.max(0, Math.min(1, raw.avgConfidence))
          : undefined;
      const speakerId = sanitizeStoredSingleLineLabel(raw.speakerId, 24);
      const speakerLabel = sanitizeStoredSingleLineLabel(raw.speakerLabel, 32);
      const speakerColorIndex =
        typeof raw.speakerColorIndex === 'number' &&
        Number.isInteger(raw.speakerColorIndex) &&
        raw.speakerColorIndex >= 0 &&
        raw.speakerColorIndex < 64
          ? raw.speakerColorIndex
          : undefined;
      const speakerVoiceStatus = parseStoredGatheringVoiceStatus(
        raw.speakerVoiceStatus
      );
      const isGatheringTurn =
        typeof raw.isGatheringTurn === 'boolean' ? raw.isGatheringTurn : undefined;

      return {
        id:
          typeof raw.id === 'string' && raw.id
            ? raw.id
            : `legacy-turn-${idx}-${Date.now()}`,
        speaker,
        sourceLang,
        targetLang,
        originalText:
          typeof raw.originalText === 'string' ? raw.originalText : '',
        translatedText:
          typeof raw.translatedText === 'string' ? raw.translatedText : '',
        phonetic: typeof raw.phonetic === 'string' ? raw.phonetic : '',
        alternatives: Array.isArray(raw.alternatives)
          ? raw.alternatives.filter(
              (alt): alt is string =>
                typeof alt === 'string' && alt.trim().length > 0
            )
          : [],
        tone,
        timestamp:
          typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
        ...(uncertainSpans ? { uncertainSpans } : {}),
        ...(avgConfidence !== undefined ? { avgConfidence } : {}),
        ...(speakerId ? { speakerId } : {}),
        ...(speakerLabel ? { speakerLabel } : {}),
        ...(speakerColorIndex !== undefined ? { speakerColorIndex } : {}),
        ...(speakerVoiceStatus ? { speakerVoiceStatus } : {}),
        ...(isGatheringTurn !== undefined ? { isGatheringTurn } : {}),
      } satisfies ConversationTurn;
    })
    .filter(
      (t) => t.originalText.trim().length > 0 || t.translatedText.trim().length > 0
    );
}

export function saveConversationTurns(turns: ConversationTurn[]): void {
  // Strip large audio data URLs before persisting to keep localStorage lightweight
  const slim = turns.slice(-50).map(({ audioDataUrl: _drop, ...rest }) => rest);
  safeWrite(KEYS.TURNS, slim);
}

function resolveStoredLiveEngine(stored: Record<string, unknown>): {
  liveModel: LiveModelId;
  liveTts: LiveTtsBackend;
} {
  if (stored.liveModel !== undefined) {
    return {
      liveModel: parseLiveModel(stored.liveModel),
      liveTts: parseLiveTts(stored.liveTts ?? stored.proLiveTts),
    };
  }

  if (stored.liveMode === 'fast') {
    return {
      liveModel: 'soniox-direct',
      liveTts:
        typeof stored.liveTts === 'string'
          ? parseLiveTts(stored.liveTts)
          : typeof stored.proLiveTts === 'string'
          ? parseLiveTts(stored.proLiveTts)
          : 'soniox-tts-rt-v2',
    };
  }

  if (stored.liveMode === 'regular') {
    return {
      liveModel: 'gemini-4-live',
      liveTts: parseLiveTts(stored.liveTts ?? stored.proLiveTts),
    };
  }

  if (stored.liveMode === 'pro') {
    return {
      liveModel:
        typeof stored.proLiveModel === 'string'
          ? parseLiveModel(stored.proLiveModel)
          : DEFAULT_LIVE_MODEL,
      liveTts: parseLiveTts(stored.liveTts ?? stored.proLiveTts),
    };
  }

  const liveModel: LiveModelId =
    stored.gatheringMode === true
      ? typeof stored.proLiveModel === 'string' &&
        isLiveLlmModelId(stored.proLiveModel.trim().toLowerCase())
        ? parseLiveModel(stored.proLiveModel)
        : DEFAULT_LIVE_MODEL
      : DEFAULT_LIVE_MODEL;

  return {
    liveModel,
    liveTts: parseLiveTts(stored.liveTts ?? stored.proLiveTts),
  };
}

export function loadUserSettings(): UserSettings {
  const raw = safeRead<unknown>(KEYS.SETTINGS, null);
  const stored =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const parseGender = (
    value: unknown,
    fallback: UserSettings['enSpeakerGender']
  ): UserSettings['enSpeakerGender'] =>
    value === 'male' || value === 'female' || value === 'neutral'
      ? value
      : fallback;

  const parseTone = (value: unknown): UserSettings['defaultTone'] =>
    value === 'couple' || value === 'casual' || value === 'polite'
      ? value
      : DEFAULT_SETTINGS.defaultTone;

  const parseName = (value: unknown, fallback: string): string => {
    if (typeof value !== 'string') return fallback;
    const clean = value.trim().slice(0, 24);
    return clean || fallback;
  };

  const rawThName = parseName(stored.thSpeakerName, DEFAULT_SETTINGS.thSpeakerName);
  const thSpeakerName = rawThName === 'Her' ? 'Partner' : rawThName;
  const { liveModel, liveTts } = resolveStoredLiveEngine(stored);

  return {
    partnerLanguage: stored.partnerLanguage === 'et' ? 'et' : 'en',
    enSpeakerName: parseName(stored.enSpeakerName, DEFAULT_SETTINGS.enSpeakerName),
    thSpeakerName,
    enSpeakerGender: parseGender(
      stored.enSpeakerGender,
      DEFAULT_SETTINGS.enSpeakerGender
    ),
    thSpeakerGender: parseGender(
      stored.thSpeakerGender,
      DEFAULT_SETTINGS.thSpeakerGender
    ),
    defaultTone: parseTone(stored.defaultTone),
    autoPlayAudio:
      typeof stored.autoPlayAudio === 'boolean'
        ? stored.autoPlayAudio
        : DEFAULT_SETTINGS.autoPlayAudio,
    showPhonetics:
      typeof stored.showPhonetics === 'boolean'
        ? stored.showPhonetics
        : DEFAULT_SETTINGS.showPhonetics,
    darkMode:
      typeof stored.darkMode === 'boolean'
        ? stored.darkMode
        : DEFAULT_SETTINGS.darkMode,
    liveModel,
    liveTts,
    liveStt: parseLiveStt(stored.liveStt),
    scenePreset: parseScenePreset(stored.scenePreset),
    sessionGlossary: sanitizeSessionGlossary(stored.sessionGlossary),
    pausePacing: parsePausePacing(stored.pausePacing),
    simultaneousSpeech:
      typeof stored.simultaneousSpeech === 'boolean'
        ? stored.simultaneousSpeech
        : false,
    gatheringMode:
      typeof stored.gatheringMode === 'boolean'
        ? stored.gatheringMode
        : DEFAULT_SETTINGS.gatheringMode,
    gatheringAutoClone:
      typeof stored.gatheringAutoClone === 'boolean'
        ? stored.gatheringAutoClone
        : DEFAULT_SETTINGS.gatheringAutoClone,
  };
}

export function saveUserSettings(settings: UserSettings): void {
  const {
    liveMode: _dropLiveMode,
    proLiveModel: _dropProLiveModel,
    proLiveTts: _dropProLiveTts,
    ...cleanSettings
  } = settings as UserSettings & {
    liveMode?: unknown;
    proLiveModel?: unknown;
    proLiveTts?: unknown;
  };
  safeWrite(KEYS.SETTINGS, {
    ...cleanSettings,
    liveModel: parseLiveModel(settings.liveModel),
    liveTts: parseLiveTts(settings.liveTts),
    liveStt: parseLiveStt(settings.liveStt),
    scenePreset: parseScenePreset(settings.scenePreset),
    sessionGlossary: sanitizeSessionGlossary(settings.sessionGlossary),
    pausePacing: parsePausePacing(settings.pausePacing),
    simultaneousSpeech:
      typeof settings.simultaneousSpeech === 'boolean'
        ? settings.simultaneousSpeech
        : DEFAULT_SETTINGS.simultaneousSpeech,
    gatheringMode:
      typeof settings.gatheringMode === 'boolean'
        ? settings.gatheringMode
        : DEFAULT_SETTINGS.gatheringMode,
    gatheringAutoClone:
      typeof settings.gatheringAutoClone === 'boolean'
        ? settings.gatheringAutoClone
        : DEFAULT_SETTINGS.gatheringAutoClone,
  });
}

export function loadSpeakerMemory(): SpeakerMemory {
  const raw = safeRead<unknown>(KEYS.SPEAKER_MEMORY, null);
  return sanitizeSpeakerMemory(raw);
}

export function saveSpeakerMemory(memory: SpeakerMemory): void {
  safeWrite(KEYS.SPEAKER_MEMORY, sanitizeSpeakerMemory(memory));
}

