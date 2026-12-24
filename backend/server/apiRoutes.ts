import type { Express, Request, Response } from 'express';
import os from 'os';
import path from 'path';
import {
  detectPrimaryLanguage,
  isForeignOrNoiseHallucination,
} from './shared/utils/translationLogic.ts';
import { SlidingWindowRateLimiter } from './shared/utils/requestResilience.ts';
import {
  defaultMetricsRegistry,
  evaluateMetricsAccess,
  metricsLanguagePair,
  type MetricsRegistry,
} from './metrics.ts';
import {
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TTS,
  LIVE_LLM_MODELS,
  LIVE_MODELS,
  LIVE_TTS_OPTIONS,
} from './shared/utils/liveModels.ts';
import {
  DEFAULT_LIVE_STT,
  LIVE_STT_OPTIONS,
} from './shared/utils/liveSttModels.ts';
import { sanitizePartnerProfile } from './shared/utils/liveProtocolLogic.ts';
import { sanitizeSpeakerMemory } from './shared/utils/speakerMemoryLogic.ts';
import { isSonioxLiveEnabled } from './shared/utils/sonioxLiveLogic.ts';
import { resolveSonioxTtsVoice } from './shared/utils/sonioxFastLiveLogic.ts';
import {
  extractVoiceAcousticProfileFromWav,
  matchSonioxPresetVoice,
} from './shared/utils/sonioxVoiceMatcher.ts';
import type {
  ContextMessage,
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from './shared/types/translator.ts';
import { isAnthropicConfigured } from './anthropicClient.ts';
import {
  isGeminiConfigured,
  mapGeminiError,
} from './geminiClient.ts';
import { isOpenRouterConfigured } from './openrouterClient.ts';
import {
  asyncRoute,
  createResponseAbortController,
  extractWalkieMemberToken,
  getTrustedClientIpFromRequest,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  warnLegacyWalkieTokenUse,
} from './httpSecurity.ts';
import type { WalkieStore } from './walkieStore.ts';
import {
  TranslationGuardrailError,
  enrichThaiPhonetics,
  generateNativeTranslation,
  synthesizeNativeSpeech,
  transcribeVoiceAudio,
} from './translationService.ts';
import {
  cleanLiveTranscript,
  HARD_NON_SPEECH_PHANTOM_RE,
} from './shared/utils/liveTranscriptLogic.ts';
import { emitUsageTelemetry } from './shared/utils/usageTelemetry.ts';
import {
  SavedVoicesStore,
  sanitizeClonedVoiceId,
  type SavedVoiceRecord,
  type SavedVoiceSlot,
  type SavedVoicesState,
} from './savedVoicesStore.ts';
import {
  createSonioxClonedVoice,
  deleteSonioxClonedVoice,
  normalizeEnrollmentAudioToWav,
  resolveDefaultSonioxRegion,
  resolveSonioxVoiceApiBaseUrl,
  waitForSonioxVoiceReady,
  type SonioxClonedVoiceResponse,
} from './sonioxVoiceCloneClient.ts';
import { synthesizeSonioxTtsWavBase64 } from './sonioxTtsClient.ts';

const MAX_VOICE_AUDIO_BASE64_LENGTH = 16_000_000; // ~12 MB raw audio ceiling
const MAX_SAVED_VOICE_AUDIO_BASE64_LENGTH = 14_000_000; // ~10 MB JSON upload ceiling
const SAVED_VOICE_ENROLL_POLL_TIMEOUT_MS = 30_000;
const REST_SONIOX_TTS_TIMEOUT_MS = 12_000;
const MAX_CONTEXT_HISTORY_ITEMS = 6;
const MAX_CONTEXT_ITEM_TEXT_CHARS = 400;
const MAX_SAVED_VOICE_LABEL_CHARS = 32;
const MAX_TRANSLATE_TEXT_CHARS = 2000;
const MAX_SPEAKER_NAME_CHARS = 24;
const VOICE_TURN_TOTAL_BUDGET_MS = 36_000;
const VOICE_TURN_MIN_TTS_BUDGET_MS = 4_500;
const VOICE_TURN_TTS_BUDGET_MARGIN_MS = 500;
const VOICE_TURN_SKIP_RETRY_BUDGET_MS = 18_000;
const INVALID_VOICE_SLOT_ERROR =
  'Invalid voice slot. Expected "partner" or "th".';
const GUARDRAIL_TRANSLATION_REJECTED_ERROR =
  'Translation was withheld because it failed deterministic safety validation.';
const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/mp4',
  'audio/m4a',
  'audio/mpeg',
  'audio/ogg',
  'audio/aac',
  'audio/flac',
]);

function parseTone(value: unknown): ToneRegister {
  return value === 'casual' || value === 'polite' ? value : 'couple';
}

function parseGender(
  value: unknown,
  fallback: SpeakerGender = 'neutral'
): SpeakerGender {
  return value === 'male' || value === 'female' || value === 'neutral'
    ? value
    : fallback;
}

function parseLanguageCode(value: unknown): LanguageCode | undefined {
  return value === 'en' || value === 'et' || value === 'th' ? value : undefined;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function sanitizeIncomingContextHistory(
  raw: unknown,
  maxItems = MAX_CONTEXT_HISTORY_ITEMS
): ContextMessage[] {
  if (!Array.isArray(raw)) return [];
  const clean: ContextMessage[] = [];
  for (const item of raw.slice(-maxItems)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const speaker = parseLanguageCode(obj.speaker);
    if (!speaker) continue;
    const originalText =
      typeof obj.originalText === 'string'
        ? obj.originalText.trim().slice(0, MAX_CONTEXT_ITEM_TEXT_CHARS)
        : '';
    const translatedText =
      typeof obj.translatedText === 'string'
        ? obj.translatedText.trim().slice(0, MAX_CONTEXT_ITEM_TEXT_CHARS)
        : '';
    if (!originalText && !translatedText) continue;
    clean.push({ speaker, originalText, translatedText });
  }
  return clean;
}

export function sanitizeAudioMimeType(raw: unknown): string {
  if (typeof raw !== 'string') return 'audio/wav';
  const base = (raw.split(';')[0] ?? '').trim().toLowerCase();
  return ALLOWED_AUDIO_MIME_TYPES.has(base) ? base : 'audio/wav';
}

const TTS_MAX_TEXT_CHARS = 2000;

function hasTtsControlCharCorruption(text: string): boolean {
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    if (
      (cp <= 0x1f && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      (cp >= 0x7f && cp <= 0x9f) ||
      cp === 0xfffd
    ) {
      return true;
    }
  }
  return false;
}

type TtsTextValidationResult =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 422; reason: string; error: string };

function validateTtsText(raw: unknown): TtsTextValidationResult {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      reason: 'empty_text',
      error: 'Text is required for speech playback.',
    };
  }
  if (raw.length > TTS_MAX_TEXT_CHARS) {
    return {
      ok: false,
      status: 400,
      reason: 'text_too_long',
      error:
        'Text is too long for speech playback (maximum 2,000 characters).',
    };
  }
  if (hasTtsControlCharCorruption(raw)) {
    return {
      ok: false,
      status: 400,
      reason: 'control_chars',
      error: 'Text contains invalid control characters.',
    };
  }
  const text = raw.trim();
  const cleaned = cleanLiveTranscript(text);
  if (!cleaned || HARD_NON_SPEECH_PHANTOM_RE.test(cleaned)) {
    return {
      ok: false,
      status: 422,
      reason: 'non_speech_phantom',
      error:
        'Speech synthesis aborted: the requested text failed deterministic speech safety validation.',
    };
  }
  return { ok: true, text };
}

function voiceTurnErrorReason(status: number): string {
  if (status === 400) return 'bad_request';
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'service_unavailable';
  if (status === 504) return 'timeout';
  return status >= 500 ? 'upstream_error' : 'request_error';
}

const aiRouteRateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 240,
  windowMs: 60_000,
});

function enforceLimiter(
  limiter: SlidingWindowRateLimiter,
  key: string,
  res: Response,
  errorMessage: string
): boolean {
  const verdict = limiter.check(key);
  if (!verdict.allowed) {
    res.set('Retry-After', String(Math.ceil(verdict.retryAfterMs / 1000)));
    res.status(429).json({ error: errorMessage });
    return false;
  }
  return true;
}

function enforceAiRateLimit(req: Request, res: Response): boolean {
  return enforceLimiter(
    aiRouteRateLimiter,
    getTrustedClientIpFromRequest(req),
    res,
    'Too many translation requests. Please wait a moment and try again.'
  );
}

export interface SavedVoiceCloneApiOps {
  create?: typeof createSonioxClonedVoice;
  waitForReady?: typeof waitForSonioxVoiceReady;
  delete?: typeof deleteSonioxClonedVoice;
}

function getConfiguredSonioxApiKey(): string | undefined {
  const raw = process.env.SONIOX_API_KEY;
  if (typeof raw !== 'string' || !isSonioxLiveEnabled(raw)) return undefined;
  return raw.trim();
}

function getProviderAvailability() {
  return {
    soniox: isSonioxLiveEnabled(process.env.SONIOX_API_KEY),
    gemini: isGeminiConfigured(process.env.GEMINI_API_KEY),
    anthropic: isAnthropicConfigured(process.env.ANTHROPIC_API_KEY),
    openrouter: isOpenRouterConfigured(process.env.OPENROUTER_API_KEY),
    apple: true,
  };
}

function findSavedVoiceRegion(
  state: SavedVoicesState,
  voiceId: string
): 'eu' | 'global' | undefined {
  if (state.partner?.voiceId === voiceId) return state.partner.region;
  if (state.th?.voiceId === voiceId) return state.th.region;
  return undefined;
}

function parseSavedVoiceSlot(value: unknown): SavedVoiceSlot | undefined {
  return value === 'partner' || value === 'th' ? value : undefined;
}

function buildSavedVoiceName(slot: SavedVoiceSlot, rawLabel: unknown): string {
  const base = `khuu-saved-${slot}`;
  if (typeof rawLabel !== 'string') return base;
  const sanitized = rawLabel
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SAVED_VOICE_LABEL_CHARS);
  return sanitized ? `${base}-${sanitized}` : base;
}

export function registerApiRoutes(
  app: Express,
  options: {
    walkieStore?: WalkieStore;
    metrics?: MetricsRegistry;
    /** Optional read-only callback for the Walkie room gauge. */
    getWalkieActiveRooms?: () => number;
    /** Persistent saved cloned-voice store; falls back to a temp-backed store in tests. */
    savedVoicesStore?: SavedVoicesStore;
    /** Optional Soniox voice-cloning operation overrides for deterministic tests. */
    voiceCloneOps?: SavedVoiceCloneApiOps;
    /** Optional Soniox REST TTS override for deterministic tests. */
    synthesizeSonioxTts?: typeof synthesizeSonioxTtsWavBase64;
    /** Optional Gemini native speech synthesis override for deterministic tests. */
    synthesizeNativeSpeech?: typeof synthesizeNativeSpeech;
  }
): void {
  const metrics = options.metrics ?? defaultMetricsRegistry;
  const savedVoicesStore =
    options.savedVoicesStore ??
    new SavedVoicesStore(
      path.join(
        os.tmpdir(),
        `khuu-saved-voices-fallback-${process.pid}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2)}.json`
      )
    );
  const createClonedVoice =
    options.voiceCloneOps?.create ?? createSonioxClonedVoice;
  const waitForClonedVoiceReady =
    options.voiceCloneOps?.waitForReady ?? waitForSonioxVoiceReady;
  const deleteClonedVoice =
    options.voiceCloneOps?.delete ?? deleteSonioxClonedVoice;
  const synthesizeSoniox =
    options.synthesizeSonioxTts ?? synthesizeSonioxTtsWavBase64;
  const synthesizeSpeech =
    options.synthesizeNativeSpeech ?? synthesizeNativeSpeech;
  const bestEffortDeleteClonedVoice = async (
    apiKey: string,
    voiceId: string,
    baseUrl: string
  ): Promise<boolean> => {
    try {
      return await deleteClonedVoice({ apiKey, voiceId, baseUrl });
    } catch {
      return false;
    }
  };
  const recordGuardrailIntervention = (provider: string, reason: unknown): void => {
    metrics.incGuardrailIntervention(
      provider,
      typeof reason === 'string' && reason.trim() ? reason : 'other',
      'rejected'
    );
  };
  const recordTurnDuration = (
    provider: string,
    sourceLang: unknown,
    targetLang: unknown,
    startedAtMs: number
  ): void => {
    metrics.observeTurnTranslationDuration(
      provider,
      metricsLanguagePair(sourceLang, targetLang),
      Math.max(0, Date.now() - startedAtMs)
    );
  };

  const isAuthorizedForAiOrLive = (req: Request): boolean => {
    if (isAuthorizedApiRequest(req)) return true;
    if (isProductionAuthMisconfigured()) return false;
    if (!isLegacyWalkieTokenForAiAllowed()) return false;
    const walkieToken = extractWalkieMemberToken(req);
    if (walkieToken && options.walkieStore?.verifyMemberToken(walkieToken)) {
      warnLegacyWalkieTokenUse('AI/live API');
      return true;
    }
    return false;
  };

  const enforceApiAuth = (req: Request, res: Response): boolean => {
    if (isProductionAuthMisconfigured()) {
      res.status(503).json({
        error: 'Server auth not configured.',
        authRequired: true,
      });
      return false;
    }
    if (isAuthorizedForAiOrLive(req)) return true;
    res.status(401).json({
      error: 'Authentication required.',
      authRequired: true,
    });
    return false;
  };

  const handleVoiceTurn = async (
    req: Request,
    res: Response
  ) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
    const startedAt = Date.now();
    let transcribeMs = 0;
    let translateMs = 0;
    let ttsMs = 0;
    let metricsSourceLang: unknown;
    let metricsTargetLang: unknown;
    let telemetrySource = 'en';
    let telemetryTarget = 'th';
    let pipelineStartedAt: number | null = null;
    const recordPipelineDuration = (): void => {
      if (pipelineStartedAt === null) return;
      const metricStart = pipelineStartedAt;
      pipelineStartedAt = null;
      recordTurnDuration(
        'gemini',
        metricsSourceLang,
        metricsTargetLang,
        metricStart
      );
    };
    try {
      const {
        audioBase64,
        mimeType = 'audio/wav',
        sourceLang = 'en',
        targetLang = 'th',
        partnerLanguage,
        tone = 'couple',
        speakerGender = 'neutral',
        enSpeakerName = '',
        thSpeakerName = '',
        ambientNoisy = false,
        contextHistory = [],
        speakerMemory,
        includeAudio = true,
        proMode = true,
        partnerProfile,
        partner_profile,
      } = req.body ?? {};
      const voiceId = sanitizeClonedVoiceId(req.body?.voiceId);
      const voiceAutoMatch: boolean | undefined = parseOptionalBoolean(
        req.body?.voiceAutoMatch
      );
      const hasVoiceAutoMatch = voiceAutoMatch !== undefined;
      telemetrySource =
        sourceLang === 'th' ? 'th' : sourceLang === 'et' ? 'et' : 'en';
      telemetryTarget =
        targetLang === 'th' ? 'th' : targetLang === 'et' ? 'et' : 'en';

      if (
        typeof audioBase64 !== 'string' ||
        audioBase64.length < 32 ||
        audioBase64.length > MAX_VOICE_AUDIO_BASE64_LENGTH
      ) {
        emitUsageTelemetry('rest_voice_turn', {
          src: telemetrySource,
          tgt: telemetryTarget,
          status: 'error',
          reason: 'invalid_audio',
          transcribeMs: 0,
          translateMs: 0,
          ttsMs: 0,
          totalMs: Math.max(0, Date.now() - startedAt),
          hasAudio: false,
        });
        return res.status(400).json({
          error:
            typeof audioBase64 === 'string' &&
            audioBase64.length > MAX_VOICE_AUDIO_BASE64_LENGTH
              ? 'Audio recording is too long. Please keep turns shorter and try again.'
              : 'No audio recording was captured. Please try speaking again.',
        });
      }

      const safeContextHistory = sanitizeIncomingContextHistory(
        contextHistory,
        MAX_CONTEXT_HISTORY_ITEMS
      );

      const isAutoSource = sourceLang === 'auto';
      const cleanSource: LanguageCode | 'auto' = isAutoSource
        ? 'auto'
        : sourceLang === 'th'
        ? 'th'
        : sourceLang === 'et'
        ? 'et'
        : 'en';
      const cleanTarget: LanguageCode =
        targetLang === 'th' ? 'th' : targetLang === 'et' ? 'et' : 'en';
      const partnerLangForTurn: PartnerLanguage =
        partnerLanguage === 'et' || cleanSource === 'et' || cleanTarget === 'et'
          ? 'et'
          : 'en';
      const validTone = parseTone(tone);
      const validGender = parseGender(speakerGender, 'neutral');
      const cleanMemory = speakerMemory
        ? sanitizeSpeakerMemory(speakerMemory)
        : undefined;
      const cleanPartnerProfile = sanitizePartnerProfile(
        partnerProfile ?? partner_profile
      );
      metricsSourceLang = isAutoSource
        ? partnerLangForTurn === 'et'
          ? 'et'
          : 'en'
        : cleanSource;
      metricsTargetLang = cleanTarget;
      telemetrySource =
        isAutoSource ? partnerLangForTurn : cleanSource;
      telemetryTarget = cleanTarget;

      // Step 1: Accurate speech transcription with automatic hallucination self-healing
      pipelineStartedAt = Date.now();
      const transcribeStartedAt = Date.now();
      const transcript = await transcribeVoiceAudio({
        audioBase64,
        mimeType: sanitizeAudioMimeType(mimeType),
        sourceLang: cleanSource,
        partnerLang: partnerLangForTurn,
        enSpeakerName: typeof enSpeakerName === 'string' ? enSpeakerName.slice(0, MAX_SPEAKER_NAME_CHARS) : '',
        thSpeakerName: typeof thSpeakerName === 'string' ? thSpeakerName.slice(0, MAX_SPEAKER_NAME_CHARS) : '',
        ambientNoisy: Boolean(ambientNoisy),
        contextHistory: safeContextHistory,
        speakerMemory: cleanMemory,
        signal,
      });
      transcribeMs = Math.max(0, Date.now() - transcribeStartedAt);

      if (signal.aborted || res.writableEnded) return;

      if (!transcript || isForeignOrNoiseHallucination(transcript, partnerLangForTurn)) {
        recordPipelineDuration();
        emitUsageTelemetry('rest_voice_turn', {
          src: isAutoSource ? partnerLangForTurn : cleanSource,
          tgt: cleanTarget,
          status: 'empty_transcript',
          reason: 'empty_transcript',
          transcribeMs,
          translateMs: 0,
          ttsMs: 0,
          totalMs: Math.max(0, Date.now() - startedAt),
          hasAudio: false,
        });
        return res.status(422).json({
          error:
            "Couldn't catch clear speech over the background noise. Hold closer and try again.",
        });
      }

      const effectiveSource: LanguageCode =
        cleanSource === 'auto'
          ? detectPrimaryLanguage(transcript, partnerLangForTurn)
          : cleanSource;
      const effectiveTarget: LanguageCode =
        cleanSource === 'auto'
          ? effectiveSource === 'th'
            ? partnerLangForTurn
            : 'th'
          : cleanTarget;
      metricsSourceLang = effectiveSource;
      metricsTargetLang = effectiveTarget;
      telemetrySource = effectiveSource;
      telemetryTarget = effectiveTarget;

      // Step 2: Native translation with full couple/cultural tone
      const translateStartedAt = Date.now();
      const translated = await generateNativeTranslation({
        text: transcript,
        sourceLang: effectiveSource,
        targetLang: effectiveTarget,
        partnerLanguage: partnerLangForTurn,
        tone: validTone,
        speakerGender: validGender,
        contextHistory: sanitizeIncomingContextHistory(contextHistory, MAX_CONTEXT_HISTORY_ITEMS),
        speakerMemory: cleanMemory,
        proMode: Boolean(proMode),
        ...(cleanPartnerProfile ? { partnerProfile: cleanPartnerProfile } : {}),
        signal,
      });
      translateMs = Math.max(0, Date.now() - translateStartedAt);

      if (signal.aborted || res.writableEnded) return;

      // Step 3: Native voice TTS playback bounded within overall request budget
      // (returns text cleanly without audio if noop, budget tight, or TTS fails)
      let ttsBase64: string | undefined;
      let matchedVoiceId: string | undefined;
      const remainingBudgetMs = VOICE_TURN_TOTAL_BUDGET_MS - (Date.now() - startedAt);
      if (
        includeAudio &&
        translated.status === 'translated' &&
        translated.translation.trim().length > 0 &&
        remainingBudgetMs >= VOICE_TURN_MIN_TTS_BUDGET_MS
      ) {
        const ttsStartedAt = Date.now();
        const voiceTurnTtsTimeoutMs = Math.min(
          REST_SONIOX_TTS_TIMEOUT_MS,
          remainingBudgetMs - VOICE_TURN_TTS_BUDGET_MARGIN_MS
        );
        try {
          let clonedAudioBase64: string | undefined;
          let presetAudioBase64: string | undefined;
          const sonioxKey =
            voiceId || hasVoiceAutoMatch
              ? getConfiguredSonioxApiKey()
              : undefined;
          if (voiceId && sonioxKey) {
            const matchedRegion = findSavedVoiceRegion(
              savedVoicesStore.getAll(),
              voiceId
            );
            try {
              clonedAudioBase64 = await synthesizeSoniox({
                apiKey: sonioxKey,
                voice: voiceId,
                targetLang: effectiveTarget,
                text: translated.translation,
                region: matchedRegion ?? resolveDefaultSonioxRegion(),
                timeoutMs: voiceTurnTtsTimeoutMs,
                signal,
              });
            } catch (sonioxErr) {
              if (signal.aborted || res.writableEnded) return;
              console.warn(
                '[Khuu API] Soniox cloned-voice TTS failed for voice-turn; falling back to Gemini TTS:',
                sonioxErr instanceof Error ? sonioxErr.message : sonioxErr
              );
            }
          }
          if (
            !voiceId &&
            hasVoiceAutoMatch &&
            sonioxKey
          ) {
            const matchedPreset =
              voiceAutoMatch === true
                ? matchSonioxPresetVoice({
                    gender: validGender,
                    sourceLang: effectiveSource,
                    acoustics: extractVoiceAcousticProfileFromWav(
                      Buffer.from(audioBase64, 'base64')
                    ),
                  })
                : undefined;
            const presetVoiceId =
              voiceAutoMatch === true
                ? matchedPreset!.voiceId
                : resolveSonioxTtsVoice(validGender, effectiveSource, {
                    voiceAutoMatch: false,
                  });
            try {
              presetAudioBase64 = await synthesizeSoniox({
                apiKey: sonioxKey,
                voice: presetVoiceId,
                targetLang: effectiveTarget,
                text: translated.translation,
                region: resolveDefaultSonioxRegion(),
                timeoutMs: voiceTurnTtsTimeoutMs,
                signal,
              });
              if (matchedPreset) {
                matchedVoiceId = matchedPreset.voiceId;
              }
            } catch (sonioxErr) {
              if (signal.aborted || res.writableEnded) return;
              console.warn(
                '[Khuu API] Soniox preset-voice TTS failed for voice-turn; falling back to Gemini TTS:',
                sonioxErr instanceof Error ? sonioxErr.message : sonioxErr
              );
            }
          }
          if (clonedAudioBase64 || presetAudioBase64) {
            ttsBase64 = clonedAudioBase64 ?? presetAudioBase64;
          } else {
            ttsBase64 = await synthesizeSpeech({
              text: translated.translation,
              targetLang: effectiveTarget,
              ...(voiceAutoMatch === false
                ? {}
                : { sourceLang: effectiveSource }),
              tone: validTone,
              voiceGender: validGender,
              maxTimeoutMs: voiceTurnTtsTimeoutMs,
              skipRetry: remainingBudgetMs < VOICE_TURN_SKIP_RETRY_BUDGET_MS,
              signal,
            });
          }
        } catch (ttsErr) {
          console.error(
            'TTS synthesis fallback (returning text without audio):',
            ttsErr
          );
        } finally {
          ttsMs = Math.max(0, Date.now() - ttsStartedAt);
        }
      }

      if (signal.aborted || res.writableEnded) return;
      recordPipelineDuration();
      emitUsageTelemetry('rest_voice_turn', {
        src: effectiveSource,
        tgt: effectiveTarget,
        status: translated.status,
        transcribeMs,
        translateMs,
        ttsMs,
        totalMs: Math.max(0, Date.now() - startedAt),
        hasAudio: Boolean(ttsBase64),
      });
      return res.json({
        transcript,
        ...translated,
        audioBase64: ttsBase64,
        audioMimeType: ttsBase64 ? 'audio/wav' : undefined,
        ...(matchedVoiceId ? { matchedVoiceId } : {}),
      });
    } catch (err) {
      if (signal.aborted || res.writableEnded) {
        emitUsageTelemetry('rest_voice_turn', {
          src: telemetrySource,
          tgt: telemetryTarget,
          status: 'aborted',
          reason: 'client_aborted',
          transcribeMs,
          translateMs,
          ttsMs,
          totalMs: Math.max(0, Date.now() - startedAt),
          hasAudio: false,
        });
        return;
      }
      recordPipelineDuration();
      if (err instanceof TranslationGuardrailError) {
        recordGuardrailIntervention('gemini', err.reason);
        emitUsageTelemetry('rest_voice_turn', {
          src: telemetrySource,
          tgt: telemetryTarget,
          status: 'guardrail_rejected',
          reason: err.reason,
          transcribeMs,
          translateMs,
          ttsMs,
          totalMs: Math.max(0, Date.now() - startedAt),
          hasAudio: false,
        });
        return res.status(422).json({
          error: GUARDRAIL_TRANSLATION_REJECTED_ERROR,
        });
      }
      const mapped = mapGeminiError(err);
      emitUsageTelemetry('rest_voice_turn', {
        src: telemetrySource,
        tgt: telemetryTarget,
        status: 'error',
        reason: voiceTurnErrorReason(mapped.status),
        transcribeMs,
        translateMs,
        ttsMs,
        totalMs: Math.max(0, Date.now() - startedAt),
        hasAudio: false,
      });
      return res.status(mapped.status).json({ error: mapped.message });
    } finally {
      cleanup();
    }
  };

  const registerMetricsAndHealthRoutes = (app: Express) => {
    app.get('/metrics', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const access = evaluateMetricsAccess(req);
    if (!access.allowed) {
      if (access.status === 401) {
        res.set('WWW-Authenticate', 'Bearer');
      }
      res.status(access.status ?? 403).json({
        error: access.error ?? 'Metrics access denied.',
        ...(access.authRequired ? { authRequired: true } : {}),
      });
      return;
    }
    if (options.getWalkieActiveRooms) {
      try {
        metrics.setWalkieActiveRooms(options.getWalkieActiveRooms());
      } catch {
        // Scraping must not fail because an optional gauge source throws.
      }
    }
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).end(metrics.render());
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/ready', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const providers = getProviderAvailability();
    const walkieDb = options.walkieStore ? options.walkieStore.ping() : true;
    if (isProductionAuthMisconfigured()) {
      res.status(503).json({
        ok: false,
        reason: 'Server auth not configured: KHUU_API_TOKEN is required in production.',
        providers,
        walkieDb,
      });
      return;
    }
    if (!walkieDb) {
      res.status(503).json({ ok: false, providers, walkieDb });
      return;
    }
    res.json({ ok: true, providers, walkieDb });
  });
  };

  const registerLiveCapabilitiesRoute = (app: Express) => {
    app.get('/api/live-capabilities', (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    res.set('Cache-Control', 'no-store');
    const providers = getProviderAvailability();
    const sttBackends = LIVE_STT_OPTIONS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      available: providers[spec.provider],
      supportsDiarization: spec.supportsDiarization,
      supportsConfidence: spec.supportsConfidence,
    }));
    const ttsBackends = LIVE_TTS_OPTIONS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      available: providers[spec.provider],
    }));
    const hasUsableStt = sttBackends.some((entry) => entry.available);
    const hasUsableTts = ttsBackends.some((entry) => entry.available);
    const duplexDisabled = process.env.DISABLE_GEMINI_LIVE_DUPLEX === '1';
    const isModelAvailable = (spec: (typeof LIVE_MODELS)[number]): boolean => {
      if (spec.pipeline === 'gemini-live-duplex') {
        return !duplexDisabled && providers.gemini;
      }
      if (spec.pipeline === 'gemini-live-translate') {
        return providers.gemini;
      }
      if (!providers[spec.provider]) return false;
      if (spec.supportsSttSelection && !hasUsableStt) return false;
      if (spec.supportsTtsSelection && !hasUsableTts) return false;
      return true;
    };
    const models = LIVE_MODELS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      pipeline: spec.pipeline,
      available: isModelAvailable(spec),
      supportsGathering: spec.supportsGathering,
      supportsTtsSelection: spec.supportsTtsSelection,
      supportsSttSelection: spec.supportsSttSelection,
      ...(spec.experimental ? { experimental: true } : {}),
    }));
    const proModels = LIVE_LLM_MODELS.map((spec) => ({
      id: spec.id,
      provider: spec.provider,
      available: isModelAvailable(spec),
    }));
    const pickAvailableId = <T extends { id: string; available: boolean }>(
      preferredId: string,
      entries: readonly T[]
    ): string => {
      const preferred = entries.find((entry) => entry.id === preferredId);
      if (preferred?.available) return preferred.id;
      return entries.find((entry) => entry.available)?.id ?? preferredId;
    };
    res.json({
      providers,
      defaultModel: pickAvailableId(DEFAULT_LIVE_MODEL, models),
      models,
      defaultTts: pickAvailableId(DEFAULT_LIVE_TTS, ttsBackends),
      ttsBackends,
      defaultStt: pickAvailableId(DEFAULT_LIVE_STT, sttBackends),
      sttBackends,
      defaultProModel: pickAvailableId(DEFAULT_LIVE_MODEL, models),
      proModels,
      devConfigEnabled: process.env.DISABLE_CLIENT_DEV_CONFIG !== '1',
    });
  });
  };

  const registerSavedVoiceRoutes = (app: Express) => {
    app.get('/api/voices', (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    res.set('Cache-Control', 'no-store');
    res.json({
      voices: savedVoicesStore.getAll(),
      sonioxConfigured: isSonioxLiveEnabled(process.env.SONIOX_API_KEY),
    });
  });

  app.post('/api/voices/enroll', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
    try {
      const slot = parseSavedVoiceSlot(req.body?.slot);
      if (!slot) {
        return res.status(400).json({
          error: INVALID_VOICE_SLOT_ERROR,
        });
      }
      const audioBase64 = req.body?.audioBase64;
      if (typeof audioBase64 !== 'string' || audioBase64.trim().length === 0) {
        return res.status(400).json({
          error: 'Audio recording is required to enroll a voice.',
        });
      }
      if (audioBase64.length > MAX_SAVED_VOICE_AUDIO_BASE64_LENGTH) {
        return res.status(400).json({
          error:
            'Audio recording is too large. Please keep voice samples under 30 seconds.',
        });
      }
      const apiKey = getConfiguredSonioxApiKey();
      if (!apiKey) {
        return res.status(503).json({
          error:
            'Voice cloning is not configured on this server (missing SONIOX_API_KEY).',
        });
      }

      const audioBuffer = Buffer.from(audioBase64, 'base64');
      if (audioBuffer.byteLength === 0) {
        return res.status(400).json({
          error: 'Invalid audio recording. Please send a base64 WAV recording.',
        });
      }
      const parsedSampleRate =
        typeof req.body?.sampleRate === 'number' &&
        Number.isFinite(req.body.sampleRate) &&
        req.body.sampleRate > 0
          ? Math.round(req.body.sampleRate)
          : undefined;
      const normalized = normalizeEnrollmentAudioToWav(
        audioBuffer,
        parsedSampleRate
      );
      if ('error' in normalized) {
        return res.status(400).json({ error: normalized.error });
      }

      const region = resolveDefaultSonioxRegion();
      const baseUrl = resolveSonioxVoiceApiBaseUrl(region);
      const requestedLabel = req.body?.name ?? req.body?.userName;
      const voiceName = buildSavedVoiceName(slot, requestedLabel);

      let created: SonioxClonedVoiceResponse;
      try {
        created = await createClonedVoice({
          apiKey,
          name: voiceName,
          wavBuffer: normalized.wavBuffer,
          baseUrl,
          signal,
        });
      } catch (err) {
        if (signal.aborted || res.writableEnded) return;
        console.warn(
          '[Khuu API] Soniox voice enrollment failed:',
          err instanceof Error ? err.message : err
        );
        return res.status(502).json({
          error: 'Voice cloning failed. Please try again.',
        });
      }

      if (signal.aborted || res.writableEnded) {
        void bestEffortDeleteClonedVoice(apiKey, created.id, baseUrl);
        return;
      }

      let isReady = false;
      try {
        isReady = await waitForClonedVoiceReady({
          apiKey,
          voiceId: created.id,
          baseUrl,
          timeoutMs: SAVED_VOICE_ENROLL_POLL_TIMEOUT_MS,
          signal,
        });
      } catch {
        isReady = false;
      }

      if (!isReady) {
        await bestEffortDeleteClonedVoice(apiKey, created.id, baseUrl);
        if (signal.aborted || res.writableEnded) return;
        return res.status(502).json({
          error: 'Voice cloning did not finish in time. Please try again.',
        });
      }

      const previous = savedVoicesStore.get(slot);
      const record: SavedVoiceRecord = {
        slot,
        voiceId: created.id,
        name:
          typeof created.name === 'string' && created.name.trim()
            ? created.name.trim()
            : voiceName,
        createdAt: new Date().toISOString(),
        durationSec: Math.round(normalized.durationSec * 100) / 100,
        region,
      };
      const voices = savedVoicesStore.set(record);
      if (previous && previous.voiceId !== record.voiceId) {
        await bestEffortDeleteClonedVoice(
          apiKey,
          previous.voiceId,
          resolveSonioxVoiceApiBaseUrl(previous.region ?? region)
        );
      }

      if (signal.aborted || res.writableEnded) return;
      res.set('Cache-Control', 'no-store');
      return res.json({ voice: record, voices });
    } finally {
      cleanup();
    }
  }));

  app.delete('/api/voices/:slot', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    const slot = parseSavedVoiceSlot(req.params?.slot);
    if (!slot) {
      return res.status(400).json({
        error: INVALID_VOICE_SLOT_ERROR,
      });
    }
    const { removed, state } = savedVoicesStore.delete(slot);
    const apiKey = getConfiguredSonioxApiKey();
    if (removed && apiKey) {
      await bestEffortDeleteClonedVoice(
        apiKey,
        removed.voiceId,
        resolveSonioxVoiceApiBaseUrl(removed.region ?? resolveDefaultSonioxRegion())
      );
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ deleted: Boolean(removed), voices: state });
  }));
  };

  const registerTranslationRoutes = (app: Express) => {
    // Native English/Estonian <-> Thai text translation
    app.post('/api/translate', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
    let metricsSourceLang: unknown;
    let metricsTargetLang: unknown;
    let translationStartedAt: number | null = null;
    try {
      const {
        text,
        sourceLang,
        targetLang,
        partnerLanguage = 'en',
        tone = 'couple',
        speakerGender = 'neutral',
        contextHistory = [],
        speakerMemory,
        proMode = false,
        partnerProfile,
        partner_profile,
      } = req.body ?? {};

      if (typeof text !== 'string' || text.trim().length === 0) {
        return res.status(400).json({ error: 'Please enter text to translate.' });
      }
      if (text.length > MAX_TRANSLATE_TEXT_CHARS) {
        return res
          .status(400)
          .json({ error: 'Message is too long (maximum 2,000 characters).' });
      }

      const partnerForMetrics: PartnerLanguage =
        partnerLanguage === 'et' ? 'et' : 'en';
      metricsSourceLang =
        parseLanguageCode(sourceLang) ??
        detectPrimaryLanguage(text.trim(), partnerForMetrics);
      metricsTargetLang =
        parseLanguageCode(targetLang) ??
        (metricsSourceLang === 'th' ? partnerForMetrics : 'th');
      const startedAt = Date.now();
      translationStartedAt = startedAt;
      const result = await generateNativeTranslation({
        text: text.trim(),
        sourceLang: parseLanguageCode(sourceLang),
        targetLang: parseLanguageCode(targetLang),
        partnerLanguage: partnerForMetrics,
        tone: parseTone(tone),
        speakerGender: parseGender(speakerGender, 'neutral'),
        contextHistory: sanitizeIncomingContextHistory(contextHistory, MAX_CONTEXT_HISTORY_ITEMS),
        speakerMemory: speakerMemory ? sanitizeSpeakerMemory(speakerMemory) : undefined,
        proMode: Boolean(proMode),
        ...(() => {
          const cleanProfile = sanitizePartnerProfile(partnerProfile ?? partner_profile);
          return cleanProfile ? { partnerProfile: cleanProfile } : {};
        })(),
        signal,
      });

      if (signal.aborted || res.writableEnded) return;
      metricsSourceLang = result.detectedSourceLang ?? metricsSourceLang;
      metricsTargetLang = result.targetLang ?? metricsTargetLang;
      recordTurnDuration(
        'gemini',
        metricsSourceLang,
        metricsTargetLang,
        startedAt
      );
      translationStartedAt = null;
      return res.json(result);
    } catch (err) {
      if (signal.aborted || res.writableEnded) return;
      if (translationStartedAt !== null) {
        recordTurnDuration(
          'gemini',
          metricsSourceLang,
          metricsTargetLang,
          translationStartedAt
        );
        translationStartedAt = null;
      }
      if (err instanceof TranslationGuardrailError) {
        recordGuardrailIntervention('gemini', err.reason);
        return res.status(422).json({
          error: GUARDRAIL_TRANSLATION_REJECTED_ERROR,
        });
      }
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    } finally {
      cleanup();
    }
  }));

  // Turn-by-turn Voice Translation: Transcribe -> Native Translate -> Optional TTS
  app.post('/api/voice-turn', asyncRoute(handleVoiceTurn));

  // On-demand native Text-to-Speech endpoint (for replay & slow pronunciation practice)
  app.post('/api/tts', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
    try {
      const {
        text,
        targetLang = 'th',
        tone = 'couple',
        voiceGender = 'female',
        slow = false,
      } = req.body ?? {};

      const validatedText = validateTtsText(text);
      if (!validatedText.ok) {
        return res.status(validatedText.status).json({
          error: validatedText.error,
          reason: validatedText.reason,
        });
      }
      const ttsText = validatedText.text;

      const parsedSourceLang = parseLanguageCode(req.body?.sourceLang);
      const targetForTts: LanguageCode =
        targetLang === 'en' ? 'en' : targetLang === 'et' ? 'et' : 'th';
      const voiceId = sanitizeClonedVoiceId(req.body?.voiceId);
      const voiceAutoMatch: boolean | undefined = parseOptionalBoolean(
        req.body?.voiceAutoMatch
      );
      const hasVoiceAutoMatch = voiceAutoMatch !== undefined;
      const parsedVoiceGender = parseGender(voiceGender, 'female');
      const isSlowPlayback = Boolean(slow);
      let audioBase64: string | undefined;
      const sonioxKey =
        (voiceId || hasVoiceAutoMatch) && !isSlowPlayback
          ? getConfiguredSonioxApiKey()
          : undefined;
      if (voiceId && !isSlowPlayback && sonioxKey) {
        const matchedRegion = findSavedVoiceRegion(
          savedVoicesStore.getAll(),
          voiceId
        );
        try {
          audioBase64 = await synthesizeSoniox({
            apiKey: sonioxKey,
            voice: voiceId,
            targetLang: targetForTts,
            text: ttsText,
            region: matchedRegion ?? resolveDefaultSonioxRegion(),
            timeoutMs: REST_SONIOX_TTS_TIMEOUT_MS,
            signal,
          });
        } catch (sonioxErr) {
          if (signal.aborted || res.writableEnded) return;
          console.warn(
            '[Khuu API] Soniox cloned-voice TTS failed; falling back to Gemini TTS:',
            sonioxErr instanceof Error ? sonioxErr.message : sonioxErr
          );
        }
      }
      if (
        !audioBase64 &&
        !voiceId &&
        !isSlowPlayback &&
        hasVoiceAutoMatch &&
        sonioxKey
      ) {
        const presetVoice = resolveSonioxTtsVoice(
          parsedVoiceGender,
          parsedSourceLang,
          { voiceAutoMatch }
        );
        try {
          audioBase64 = await synthesizeSoniox({
            apiKey: sonioxKey,
            voice: presetVoice,
            targetLang: targetForTts,
            text: ttsText,
            region: resolveDefaultSonioxRegion(),
            timeoutMs: REST_SONIOX_TTS_TIMEOUT_MS,
            signal,
          });
        } catch (sonioxErr) {
          if (signal.aborted || res.writableEnded) return;
          console.warn(
            '[Khuu API] Soniox preset-voice TTS failed; falling back to Gemini TTS:',
            sonioxErr instanceof Error ? sonioxErr.message : sonioxErr
          );
        }
      }
      if (!audioBase64) {
        audioBase64 = await synthesizeSpeech({
          text: ttsText,
          targetLang: targetForTts,
          ...(voiceAutoMatch === false
            ? {}
            : parsedSourceLang
              ? { sourceLang: parsedSourceLang }
              : {}),
          tone: parseTone(tone),
          voiceGender: parsedVoiceGender,
          slow: isSlowPlayback,
          signal,
        });
      }

      if (signal.aborted || res.writableEnded) return;
      return res.json({ audioBase64, mimeType: 'audio/wav' });
    } catch (err) {
      if (signal.aborted || res.writableEnded) return;
      if (err instanceof TranslationGuardrailError) {
        recordGuardrailIntervention('gemini', err.reason);
        return res.status(422).json({
          error:
            'Speech synthesis aborted: the requested text failed deterministic translation safety validation.',
        });
      }
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    } finally {
      cleanup();
    }
  }));

  // Ultra-fast background phonetic enrichment for completed Live voice turns
  app.post('/api/phonetic-enrich', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
    try {
      const { thaiText, partnerLanguage = 'en' } = req.body ?? {};
      if (typeof thaiText !== 'string' || thaiText.trim().length === 0) {
        return res.json({ phonetic: '' });
      }

      const result = await enrichThaiPhonetics({
        thaiText,
        partnerLanguage: partnerLanguage === 'et' ? 'et' : 'en',
        signal,
      });
      if (signal.aborted || res.writableEnded) return;
      return res.json(result);
    } catch {
      if (signal.aborted || res.writableEnded) return;
      return res.json({ phonetic: '' });
    } finally {
      cleanup();
    }
  }));
  };

  registerMetricsAndHealthRoutes(app);
  registerLiveCapabilitiesRoute(app);
  registerSavedVoiceRoutes(app);
  registerTranslationRoutes(app);
}
