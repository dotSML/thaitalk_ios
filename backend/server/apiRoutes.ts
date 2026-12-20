import type { Express, Request, Response } from 'express';
import {
  detectPrimaryLanguage,
  isForeignOrNoiseHallucination,
} from './shared/utils/translationLogic.ts';
import { SlidingWindowRateLimiter } from './shared/utils/requestResilience.ts';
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
import type {
  ContextMessage,
  LanguageCode,
  PartnerLanguage,
  SpeakerGender,
  ToneRegister,
} from './shared/types/translator.ts';
import { isAnthropicConfigured } from './anthropicClient.ts';
import {
  getServerReleaseInfo,
  isGeminiConfigured,
  mapGeminiError,
} from './geminiClient.ts';
import { isOpenRouterConfigured } from './openrouterClient.ts';
import {
  asyncRoute,
  clearSessionCookieHeader,
  createResponseAbortController,
  createSessionCookieHeader,
  extractWalkieMemberToken,
  getTrustedClientIpFromRequest,
  isApiAuthConfigured,
  isAuthorizedApiRequest,
  isLegacyWalkieTokenForAiAllowed,
  isProductionAuthMisconfigured,
  verifyApiToken,
  verifyFirebaseBearerAuth,
  warnLegacyWalkieTokenUse,
} from './httpSecurity.ts';
import type { WalkieStore } from './walkieStore.ts';
import {
  getVapidPublicKeyInfo,
  sendWalkiePushNotification,
} from './pushService.ts';
import {
  TranslationGuardrailError,
  enrichThaiPhonetics,
  generateNativeTranslation,
  synthesizeNativeSpeech,
  transcribeVoiceAudio,
} from './translationService.ts';
import { evaluateTranslationGuardrail } from './shared/utils/translationGuardrail.ts';

const MAX_VOICE_AUDIO_BASE64_LENGTH = 16_000_000; // ~12 MB raw audio ceiling
const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/webm',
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

function sanitizeIncomingContextHistory(
  raw: unknown,
  maxItems = 6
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
        ? obj.originalText.trim().slice(0, 400)
        : '';
    const translatedText =
      typeof obj.translatedText === 'string'
        ? obj.translatedText.trim().slice(0, 400)
        : '';
    if (!originalText && !translatedText) continue;
    clean.push({ speaker, originalText, translatedText });
  }
  return clean;
}

function sanitizeAudioMimeType(raw: unknown): string {
  if (typeof raw !== 'string') return 'audio/webm';
  const base = (raw.split(';')[0] ?? '').trim().toLowerCase();
  return ALLOWED_AUDIO_MIME_TYPES.has(base) ? base : 'audio/webm';
}

const aiRouteRateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 240,
  windowMs: 60_000,
});

const pushIpRateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 40,
  windowMs: 60_000,
});

const pushEndpointRateLimiter = new SlidingWindowRateLimiter({
  maxRequests: 20,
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

export function registerApiRoutes(
  app: Express,
  options: {
    rootDir: string;
    isProduction: boolean;
    walkieStore?: WalkieStore;
  }
): void {
  const sessionLoginRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: 10,
    windowMs: 60_000,
  });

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

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/ready', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const providers = {
      soniox: isSonioxLiveEnabled(process.env.SONIOX_API_KEY),
      gemini: isGeminiConfigured(process.env.GEMINI_API_KEY),
      anthropic: isAnthropicConfigured(process.env.ANTHROPIC_API_KEY),
      openrouter: isOpenRouterConfigured(process.env.OPENROUTER_API_KEY),
      apple: true,
    };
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

  app.get('/api/auth/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const configured = isApiAuthConfigured();
    const misconfigured = isProductionAuthMisconfigured();
    const authRequired = configured || misconfigured;
    const authenticated = configured
      ? isAuthorizedApiRequest(req)
      : !misconfigured;
    res.json({ authRequired, authenticated });
  });

  app.post('/api/auth/session', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (
      !enforceLimiter(
        sessionLoginRateLimiter,
        getTrustedClientIpFromRequest(req),
        res,
        'Too many login attempts. Please wait a moment and try again.'
      )
    ) {
      return;
    }
    if (isProductionAuthMisconfigured()) {
      res.status(503).json({
        ok: false,
        error: 'Server auth not configured.',
        authRequired: true,
      });
      return;
    }
    if (!isApiAuthConfigured()) {
      res.json({ ok: true, authRequired: false, authenticated: true });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body.token === 'string' ? body.token : '';
    if (!verifyApiToken(token)) {
      res.status(401).json({
        ok: false,
        error: 'Invalid access token.',
        authRequired: true,
      });
      return;
    }
    res.setHeader(
      'Set-Cookie',
      createSessionCookieHeader(token, options.isProduction)
    );
    res.json({ ok: true, authRequired: true, authenticated: true });
  });

  app.delete('/api/auth/session', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', clearSessionCookieHeader(options.isProduction));
    res.json({ ok: true });
  });

  app.get('/api/live-capabilities', (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    res.set('Cache-Control', 'no-store');
    const providers = {
      soniox: isSonioxLiveEnabled(process.env.SONIOX_API_KEY),
      gemini: isGeminiConfigured(process.env.GEMINI_API_KEY),
      anthropic: isAnthropicConfigured(process.env.ANTHROPIC_API_KEY),
      openrouter: isOpenRouterConfigured(process.env.OPENROUTER_API_KEY),
      apple: true,
    };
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
    res.json({
      providers,
      defaultModel: DEFAULT_LIVE_MODEL,
      models: LIVE_MODELS.map((spec) => ({
        id: spec.id,
        provider: spec.provider,
        pipeline: spec.pipeline,
        available: isModelAvailable(spec),
        supportsGathering: spec.supportsGathering,
        supportsTtsSelection: spec.supportsTtsSelection,
        supportsSttSelection: spec.supportsSttSelection,
        ...(spec.experimental ? { experimental: true } : {}),
      })),
      defaultTts: DEFAULT_LIVE_TTS,
      ttsBackends,
      defaultStt: DEFAULT_LIVE_STT,
      sttBackends,
      defaultProModel: DEFAULT_LIVE_MODEL,
      proModels: LIVE_LLM_MODELS.map((spec) => ({
        id: spec.id,
        provider: spec.provider,
        available: isModelAvailable(spec),
      })),
      devConfigEnabled: process.env.DISABLE_CLIENT_DEV_CONFIG !== '1',
    });
  });

  app.get('/api/version', (_req, res) => {
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });
    res.json(getServerReleaseInfo(options.rootDir, options.isProduction));
  });

  app.get('/api/push/vapid-public-key', (_req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(getVapidPublicKeyInfo());
    } catch {
      res.status(500).json({ error: 'VAPID push keys unavailable.' });
    }
  });

  app.post('/api/push/send', asyncRoute(async (req, res) => {
    if (
      !enforceLimiter(
        pushIpRateLimiter,
        getTrustedClientIpFromRequest(req),
        res,
        'Too many push requests. Please wait a moment and try again.'
      )
    ) {
      return;
    }

    if (isProductionAuthMisconfigured()) {
      return res.status(503).json({
        ok: false,
        error: 'Server auth not configured.',
      });
    }

    // Walkie member tokens are never accepted here: require configured API auth
    // (Bearer/cookie) or a verified Firebase ID token.
    const hasApiAuth =
      isApiAuthConfigured() && isAuthorizedApiRequest(req);
    if (!hasApiAuth) {
      const authResult = await verifyFirebaseBearerAuth(req, options.rootDir);
      if (!authResult.ok) {
        return res
          .status(authResult.status ?? 401)
          .json({ ok: false, error: authResult.error || 'Authentication required.' });
      }
    }

    try {
      const {
        endpoint,
        title,
        body,
        roomCode,
        lang = 'en',
        tag = 'khuu-msg',
        forceShow = false,
      } = req.body ?? {};

      if (
        typeof endpoint !== 'string' ||
        typeof title !== 'string' ||
        typeof body !== 'string' ||
        typeof roomCode !== 'string'
      ) {
        return res.status(400).json({ ok: false, error: 'Invalid push payload.' });
      }

      // Never trust caller-supplied endpoint/keys: resolve the stored subscription
      // for the supplied room and deliver using server-held credentials only.
      const subscription = options.walkieStore?.findPushSubscriptionByEndpoint(
        roomCode,
        endpoint
      );
      if (!subscription) {
        return res.status(403).json({
          ok: false,
          error: 'Push endpoint is not registered for this room.',
        });
      }

      if (
        !enforceLimiter(
          pushEndpointRateLimiter,
          subscription.endpoint.slice(0, 128),
          res,
          'Too many notifications sent to this device. Please wait a moment.'
        )
      ) {
        return;
      }

      const cleanLang: LanguageCode =
        lang === 'th' ? 'th' : lang === 'et' ? 'et' : 'en';

      const result = await sendWalkiePushNotification({
        endpoint: subscription.endpoint,
        p256dh: subscription.p256dh,
        auth: subscription.auth,
        title,
        body,
        roomCode: subscription.roomCode,
        lang: cleanLang,
        tag: typeof tag === 'string' ? tag : 'khuu-msg',
        forceShow: Boolean(forceShow),
      });

      if (result.expired) {
        try {
          options.walkieStore?.upsertMember({
            roomCode: subscription.roomCode,
            slot: subscription.slot,
            pushEnabled: false,
          });
        } catch {
          // Room/member may have been deleted concurrently
        }
      }

      if (!result.ok && !result.expired) {
        return res.status(400).json(result);
      }
      return res.json(result);
    } catch {
      return res.status(500).json({ ok: false, error: 'Push send failed.' });
    }
  }));

  // Native English/Estonian <-> Thai text translation
  app.post('/api/translate', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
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
      if (text.length > 2000) {
        return res
          .status(400)
          .json({ error: 'Message is too long (maximum 2,000 characters).' });
      }

      const result = await generateNativeTranslation({
        text: text.trim(),
        sourceLang: parseLanguageCode(sourceLang),
        targetLang: parseLanguageCode(targetLang),
        partnerLanguage: partnerLanguage === 'et' ? 'et' : 'en',
        tone: parseTone(tone),
        speakerGender: parseGender(speakerGender, 'neutral'),
        contextHistory: sanitizeIncomingContextHistory(contextHistory, 6),
        speakerMemory: speakerMemory ? sanitizeSpeakerMemory(speakerMemory) : undefined,
        proMode: Boolean(proMode),
        ...(() => {
          const cleanProfile = sanitizePartnerProfile(partnerProfile ?? partner_profile);
          return cleanProfile ? { partnerProfile: cleanProfile } : {};
        })(),
        signal,
      });

      if (signal.aborted || res.writableEnded) return;
      return res.json(result);
    } catch (err) {
      if (signal.aborted || res.writableEnded) return;
      if (err instanceof TranslationGuardrailError) {
        return res.status(422).json({
          error:
            'Translation was withheld because it failed deterministic safety validation.',
        });
      }
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    } finally {
      cleanup();
    }
  }));

  // Turn-by-turn Voice Translation: Transcribe -> Native Translate -> Optional TTS
  app.post('/api/voice-turn', asyncRoute(async (req, res) => {
    if (!enforceApiAuth(req, res)) return;
    if (!enforceAiRateLimit(req, res)) return;
    const { signal, cleanup } = createResponseAbortController(res);
    const startedAt = Date.now();
    try {
      const {
        audioBase64,
        mimeType = 'audio/webm',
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

      if (
        typeof audioBase64 !== 'string' ||
        audioBase64.length < 32 ||
        audioBase64.length > MAX_VOICE_AUDIO_BASE64_LENGTH
      ) {
        return res.status(400).json({
          error:
            typeof audioBase64 === 'string' &&
            audioBase64.length > MAX_VOICE_AUDIO_BASE64_LENGTH
              ? 'Audio recording is too long. Please keep turns shorter and try again.'
              : 'No audio recording was captured. Please try speaking again.',
        });
      }

      const safeContextHistory = sanitizeIncomingContextHistory(contextHistory, 6);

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

      // Step 1: Accurate speech transcription with automatic hallucination self-healing
      const transcript = await transcribeVoiceAudio({
        audioBase64,
        mimeType: sanitizeAudioMimeType(mimeType),
        sourceLang: cleanSource,
        partnerLang: partnerLangForTurn,
        enSpeakerName: typeof enSpeakerName === 'string' ? enSpeakerName.slice(0, 24) : '',
        thSpeakerName: typeof thSpeakerName === 'string' ? thSpeakerName.slice(0, 24) : '',
        ambientNoisy: Boolean(ambientNoisy),
        contextHistory: safeContextHistory,
        speakerMemory: cleanMemory,
        signal,
      });

      if (signal.aborted || res.writableEnded) return;

      if (!transcript || isForeignOrNoiseHallucination(transcript, partnerLangForTurn)) {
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

      // Step 2: Native translation with full couple/cultural tone
      const translated = await generateNativeTranslation({
        text: transcript,
        sourceLang: effectiveSource,
        targetLang: effectiveTarget,
        partnerLanguage: partnerLangForTurn,
        tone: validTone,
        speakerGender: validGender,
        contextHistory: sanitizeIncomingContextHistory(contextHistory, 6),
        speakerMemory: cleanMemory,
        proMode: Boolean(proMode),
        ...(cleanPartnerProfile ? { partnerProfile: cleanPartnerProfile } : {}),
        signal,
      });

      if (signal.aborted || res.writableEnded) return;

      // Step 3: Native voice TTS playback bounded within overall request budget
      // (returns text cleanly without audio if remaining budget is tight or TTS fails)
      let ttsBase64: string | undefined;
      const remainingBudgetMs = 36_000 - (Date.now() - startedAt);
      if (includeAudio && remainingBudgetMs >= 4_500) {
        try {
          ttsBase64 = await synthesizeNativeSpeech({
            text: translated.translation,
            targetLang: effectiveTarget,
            tone: validTone,
            voiceGender: validGender,
            maxTimeoutMs: Math.min(12_000, remainingBudgetMs - 500),
            skipRetry: remainingBudgetMs < 18_000,
            signal,
          });
        } catch (ttsErr) {
          console.error(
            'TTS synthesis fallback (returning text without audio):',
            ttsErr
          );
        }
      }

      if (signal.aborted || res.writableEnded) return;
      return res.json({
        transcript,
        ...translated,
        audioBase64: ttsBase64,
        audioMimeType: ttsBase64 ? 'audio/wav' : undefined,
      });
    } catch (err) {
      if (signal.aborted || res.writableEnded) return;
      if (err instanceof TranslationGuardrailError) {
        return res.status(422).json({
          error:
            'Translation was withheld because it failed deterministic safety validation.',
        });
      }
      const mapped = mapGeminiError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    } finally {
      cleanup();
    }
  }));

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

      if (typeof text !== 'string' || text.trim().length === 0) {
        return res
          .status(400)
          .json({ error: 'Text is required for speech playback.' });
      }
      if (text.length > 2000) {
        return res
          .status(400)
          .json({ error: 'Text is too long for speech playback (maximum 2,000 characters).' });
      }

      const targetForGuard:
        | 'th'
        | 'en'
        | 'et' =
        targetLang === 'en' ? 'en' : targetLang === 'et' ? 'et' : 'th';
      const guardVerdict = evaluateTranslationGuardrail({
        sourceText: '',
        outputText: text.trim(),
        targetLang: targetForGuard,
      });
      if (!guardVerdict.ok) {
        return res.status(422).json({
          error:
            'Speech synthesis aborted: the requested text failed deterministic translation safety validation.',
        });
      }

      const audioBase64 = await synthesizeNativeSpeech({
        text: text.trim(),
        targetLang:
          targetLang === 'en' ? 'en' : targetLang === 'et' ? 'et' : 'th',
        tone: parseTone(tone),
        voiceGender: parseGender(voiceGender, 'female'),
        slow: Boolean(slow),
        signal,
      });

      if (signal.aborted || res.writableEnded) return;
      return res.json({ audioBase64, mimeType: 'audio/wav' });
    } catch (err) {
      if (signal.aborted || res.writableEnded) return;
      if (err instanceof TranslationGuardrailError) {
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
}
