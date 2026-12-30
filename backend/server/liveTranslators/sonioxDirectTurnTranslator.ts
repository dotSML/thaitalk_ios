import type {
  LanguageCode,
  SpeakerGender,
  ThaiSpeechRegister,
  UncertainSpan,
} from '../shared/types/translator.ts';
import type { PolishOutcome } from '../shared/utils/usageTelemetry.ts';
import { extractPcmChunksFromWavBase64 } from '../shared/utils/audioCodec.ts';
import {
  buildLiveSessionModelName,
  parseLiveTts,
} from '../shared/utils/liveModels.ts';
import { resolveNativeTtsModel } from '../shared/utils/requestResilience.ts';
import {
  classifySonioxTokenLane,
  shouldUseLanguageLanes,
  type SonioxLaneId,
} from '../shared/utils/sonioxDuplexLogic.ts';
import {
  FastLiveTranslationCoordinator,
  hasFastTranslationRepetitionLoop,
  hasTargetScriptForFastRelease,
  isInvalidFastTranslationFinal,
  isInvalidFastTranslationMidStream,
  resolveSonioxFastSpeakerGender,
  resolveSonioxTtsVoice,
  segmentSonioxFastFrameTokens,
  type FastFrameSegment,
  type FastTranslationCoordinatorCallbacks,
} from '../shared/utils/sonioxFastLiveLogic.ts';
import {
  applySpeakerMemoryCorrectionsToTranscript,
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
  extractStreamingTtsChunk,
  extractStreamingTtsGraphemeSafePrefix,
  shouldPushTurnToSessionContext,
  type SonioxStreamMessage,
} from '../shared/utils/sonioxLiveLogic.ts';
import { auditThaiRegister } from '../shared/utils/registerAudit.ts';
import { parseGlossaryTerms } from '../shared/utils/liveProtocolLogic.ts';
import { deloopTranscript } from '../shared/utils/liveTranscriptLogic.ts';
import { cleanLiveTranscript } from '../shared/utils/translationLogic.ts';
import {
  resolveEffectiveRegister,
  resolveEffectiveThaiPoliteParticle,
} from '../shared/utils/translationPrompts.ts';
import { isAnthropicConfigured } from '../anthropicClient.ts';
import { isGeminiConfigured } from '../geminiClient.ts';
import { isOpenRouterConfigured } from '../openrouterClient.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  LiveTranslatorHost,
  LiveTurnTranslator,
  UnifiedStreamTextTranslationFn,
} from '../liveBridgeTypes.ts';
import {
  TranslationGuardrailError,
  isGeminiTextCoolingDown,
  polishRegisterTranslation,
  streamLiveTextTranslation,
  streamNativeSpeech,
  synthesizeNativeSpeech,
} from '../translationService.ts';
import { evaluateTranslationGuardrail } from '../shared/utils/translationGuardrail.ts';
import type { SonioxTtsTimestamps } from '../sonioxTtsClient.ts';
import { applyPartnerProfileToInstruction } from './liveTurnPrompts.ts';

const FALLBACK_HTTP_TTS_TIMEOUT_MS = 10_500;
const GEMINI_FALLBACK_MODEL = 'gemini-4-helium';
const POLISH_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const SIMULTANEOUS_FIRST_AUDIO_SEAL_MS = 1_100;
const SIMULTANEOUS_CONTINUATION_IDLE_SEAL_MS = 1_800;
const SIMULTANEOUS_MAX_OPEN_CLAUSE_MS = 5_000;
const MID_STREAM_RESCUE_WAIT_MS = 2_000;
const PENDING_TTS_FLUSH_MS = 550;
const CONTINUATION_CLAUSE_PUNCT_RE = /[,.!?…;:—–]\s*$/u;
const TTS_HOLD_TOKEN_SPLIT_RE =
  /[\s,.;:!?…—–\-"'“”‘’()[\]{}]+/u;
const TTS_HOLD_THAI_RUN_RE = /[\u0E00-\u0E7F]+/gu;
const THAI_MAI_YAMOK = '\u0E46';

interface ConsecutiveDuplicateTtsHoldAnalysis {
  hasDuplicate: boolean;
  endsWithDuplicate: boolean;
}

function scalarLengthForTtsHold(value: string): number {
  return Array.from(value).length;
}

function normalizeTtsHoldToken(token: string): string {
  return token
    .normalize('NFC')
    .toLowerCase()
    .replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
}

function analyzeConsecutiveDuplicateForTtsHold(
  text: string
): ConsecutiveDuplicateTtsHoldAnalysis {
  const trimmed = text.trim();
  if (!trimmed || scalarLengthForTtsHold(trimmed) >= 48) {
    return { hasDuplicate: false, endsWithDuplicate: false };
  }
  const lowered = trimmed.normalize('NFC').toLowerCase();
  const tokens = lowered
    .split(TTS_HOLD_TOKEN_SPLIT_RE)
    .map(normalizeTtsHoldToken)
    .filter(Boolean);
  let hasDuplicate = false;
  let endsWithDuplicate = false;
  for (let i = 1; i < tokens.length; i++) {
    const previous = tokens[i - 1]!;
    const current = tokens[i]!;
    if (previous !== current) continue;
    if (scalarLengthForTtsHold(previous) < 2) continue;
    if (previous.includes(THAI_MAI_YAMOK)) continue;
    hasDuplicate = true;
    if (i === tokens.length - 1) {
      endsWithDuplicate = true;
    }
  }
  // Trailing non-Thai punctuation does not invalidate a trailing Thai repeat,
  // but any trailing Thai/Latin/digit token after the match does.
  const trimmedTailRe = /[\p{L}\p{N}]/u;
  for (const match of lowered.matchAll(TTS_HOLD_THAI_RUN_RE)) {
    const scalars = Array.from(match[0]);
    const matchStart = match.index ?? 0;
    const remainderAfterRun = lowered.slice(matchStart + match[0].length);
    const runAtTextEnd = !trimmedTailRe.test(remainderAfterRun);
    for (
      let chunkLength = 3;
      chunkLength <= 12 && chunkLength * 2 <= scalars.length;
      chunkLength += 1
    ) {
      for (
        let start = 0;
        start + chunkLength * 2 <= scalars.length;
        start += 1
      ) {
        let same = true;
        for (let k = 0; k < chunkLength; k += 1) {
          if (scalars[start + k] !== scalars[start + chunkLength + k]) {
            same = false;
            break;
          }
        }
        if (!same) continue;
        const chunk = scalars
          .slice(start, start + chunkLength)
          .join('');
        if (chunk.includes(THAI_MAI_YAMOK)) continue;
        const before = scalars[start - 1];
        const after = scalars[start + chunkLength * 2];
        if (before === THAI_MAI_YAMOK || after === THAI_MAI_YAMOK) continue;
        hasDuplicate = true;
        if (runAtTextEnd && start + chunkLength * 2 === scalars.length) {
          endsWithDuplicate = true;
        }
      }
    }
  }
  return { hasDuplicate, endsWithDuplicate };
}

function shouldHoldSimultaneousTtsForTrailingDuplicate(text: string): boolean {
  const analysis = analyzeConsecutiveDuplicateForTtsHold(text);
  return analysis.hasDuplicate && analysis.endsWithDuplicate;
}

interface BufferedTtsAudioChunk {
  chunk: string;
  timestamps?: SonioxTtsTimestamps;
}

interface DirectTurnLaneBarrier {
  prevBarrier: Promise<void>;
  markReady: () => void;
  prevBarrierPassed: boolean;
  readyCalled: boolean;
  readyRequested: boolean;
  bufferedChunks: BufferedTtsAudioChunk[];
}

interface DirectTurnRuntimeState {
  turnId: number;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  sourceText: string;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  rawSonioxOutput: string;
  heldOutputPrefix: string;
  outputReleased: boolean;
  emittedAnyOutput: boolean;
  finalTranslatedText: string;
  pendingTtsAppend: string;
  textFinished: boolean;
  ttsStarted: boolean;
  ttsSettled: boolean;
  ttsFinishRequested: boolean;
  ttsHadError: boolean;
  ttsReceivedAudio: boolean;
  hadAudibleAudio: boolean;
  currentStreamReceivedAudio: boolean;
  currentStreamOpenedAt: number;
  pendingTtsFlushTimer: ReturnType<typeof setTimeout> | null;
  firstAudioSealTimer: ReturnType<typeof setTimeout> | null;
  continuationIdleSealTimer: ReturnType<typeof setTimeout> | null;
  midStreamRescueTimer: ReturnType<typeof setTimeout> | null;
  clauseSealed: boolean;
  nextClausePendingText: string;
  clauseSealCount: number;
  ttsSubmittedText: string;
  fallbackInFlight: boolean;
  completed: boolean;
  guardrailRejected: boolean;
  guardrailReason?: string;
  guardrailEventEmitted?: boolean;
  awaitingFallbackRescue: boolean;
  lastProvisionalSourceText: string;
  rescueInvalidOutcome: boolean;
  enqueuedAt?: number;
  firstInputAt?: number;
  firstOutputAt?: number;
  ttsStartedAt?: number;
  firstAudioAt?: number;
  streamedSimultaneous?: boolean;
  gatheringSpeakerId?: string;
  wasSpeakerSplit?: boolean;
  usedFallback?: boolean;
  fallbackModel?: string;
  fallbackTtftMs?: number;
  fallbackDurationMs?: number;
  userCancelled?: boolean;
  laneBarrier?: DirectTurnLaneBarrier;
  pendingBarrierFinalize?: { empty: boolean | undefined } | null;
  textAbortController: AbortController;
  ttsAbortController: AbortController;
}

const TRIVIAL_NON_THAI_BACKCHANNELS: ReadonlySet<string> = new Set([
  'yes',
  'yeah',
  'yep',
  'no',
  'nope',
  'ok',
  'okay',
  'thanks',
  'thank you',
  'sorry',
  'excuse me',
  'hello',
  'hi',
  'bye',
  'goodbye',
  'sure',
  'right',
  'good',
  'great',
  'fine',
  'please',
  'welcome',
  "you're welcome",
  'jah',
  'jaa',
  'ei',
  'okei',
  'aitäh',
  'tänan',
  'palun',
  'vabandust',
  'tere',
  'tsau',
  'head aega',
  'hästi',
  'selge',
  'hea küll',
]);

/**
 * Strict tiny allowlist of universal 1–2 word acknowledgements that need no
 * polish round-trip when the target is non-Thai (TH→EN / TH→ET). Never used
 * for target `th` where particles/register always matter.
 */
export function isTrivialNonThaiBackchannel(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/u, '')
    .trim();
  if (!normalized) return false;
  return TRIVIAL_NON_THAI_BACKCHANNELS.has(normalized);
}

/**
 * Built-in Soniox Direct streaming translation executor (`soniox-direct`):
 * - Segments `stt-rt-v6` frames into original + translation deltas via
 *   `segmentSonioxFastFrameTokens` & `FastLiveTranslationCoordinator`.
 * - Enforces 0ms target-script prefix release without leaking same-language echoes
 *   or prematurely killing loanword-initial Thai phrases.
 * - Supports BOTH `soniox-tts-rt-v2` (pre-warmed pipelined streaming with Thai-safe
 *   `extractStreamingTtsChunk`) AND `gemini-3.8-tts` (post-turn streaming
 *   `streamNativeSpeech` with lazy Soniox TTS fallback).
 * - Guards all Gemini LLM / Gemini TTS fallback paths behind `canUseGeminiFallback()`
 *   so Soniox-only deployments (no `GEMINI_API_KEY`) never crash.
 */
export function createSonioxDirectTurnTranslator(
  host: LiveTranslatorHost,
  options: ConnectUnifiedLiveBridgeOptions
): LiveTurnTranslator & { isFastCoordinatorIdle: () => boolean } {
  const isPolishMode = host.params.liveModel === 'soniox_gemini_polish';
  const requestedTts = parseLiveTts(host.params.liveTts);
  const streamTextFn: UnifiedStreamTextTranslationFn =
    options.streamTextTranslation ?? streamLiveTextTranslation;
  const streamTtsFn = options.streamNativeSpeech ?? streamNativeSpeech;
  const synthesizeFallbackSpeechFn =
    options.synthesizeFallbackSpeech ?? synthesizeNativeSpeech;

  const hasCustomStreamTts = Boolean(options.streamNativeSpeech);
  const hasCustomSynthesizeFallback = Boolean(options.synthesizeFallbackSpeech);
  const hasCustomStreamText = Boolean(options.streamTextTranslation);
  const POLISH_UNAVAILABLE_WARN_INTERVAL_MS = 30_000;
  let lastPolishUnavailableWarnAtMs = 0;
  const warnPolishUnavailableThrottled = (err: unknown): void => {
    const now = Date.now();
    if (now - lastPolishUnavailableWarnAtMs < POLISH_UNAVAILABLE_WARN_INTERVAL_MS) {
      return;
    }
    lastPolishUnavailableWarnAtMs = now;
    console.warn(
      '[UnifiedLiveBridge][SonioxDirect] Register polish unavailable; speaking direct Soniox translation:',
      err instanceof Error ? err.message : err
    );
  };

  const canAttemptGeminiTts = (): boolean =>
    options.canUseGeminiFallback !== undefined
      ? options.canUseGeminiFallback()
      : hasCustomStreamTts ||
        hasCustomSynthesizeFallback ||
        isGeminiConfigured();

  const canAttemptGeminiTextFallback = (): boolean =>
    options.canUseGeminiFallback !== undefined
      ? options.canUseGeminiFallback()
      : hasCustomStreamText || isGeminiConfigured();

  const hasNonGeminiTextFallbackProvider = (): boolean =>
    isAnthropicConfigured() || isOpenRouterConfigured();

  const canAttemptGeminiRegisterPolish = (): boolean =>
    canAttemptGeminiTextFallback() && !isGeminiTextCoolingDown();

  const canAttemptTextFallbackTranslation = (): boolean => {
    if (hasNonGeminiTextFallbackProvider()) return true;
    if (
      options.canUseGeminiFallback !== undefined &&
      !options.canUseGeminiFallback()
    ) {
      return false;
    }
    return hasCustomStreamText || isGeminiConfigured();
  };

  const canRescueInvalidTranslation = (): boolean =>
    canAttemptTextFallbackTranslation() && host.getDevConfig().allowModelFallback;

  const useSonioxPrimary =
    requestedTts === 'soniox-tts-rt-v2' || !canAttemptGeminiTts();
  const isSimultaneousActive = (): boolean =>
    host.isSimultaneousSpeechActive?.() === true;
  const hasClonedVoiceForState = (
    state: DirectTurnRuntimeState
  ): boolean => {
    const profile =
      state.gatheringSpeakerId && state.targetLang === 'th'
        ? host.getGatheringSpeakerProfile(state.gatheringSpeakerId)
        : undefined;
    if (
      profile?.voiceStatus === 'cloned' &&
      Boolean(profile.clonedVoiceId)
    ) {
      return true;
    }
    return Boolean(
      state.sourceLang &&
        host.resolveFaceToFaceClonedVoice?.(state.sourceLang)
    );
  };
  const shouldUseSonioxForTurn = (state?: DirectTurnRuntimeState): boolean =>
    useSonioxPrimary ||
    isSimultaneousActive() ||
    (state ? hasClonedVoiceForState(state) : false);
  const simultaneousFirstAudioSealMs =
    typeof options.simultaneousFirstAudioSealMs === 'number' &&
    Number.isFinite(options.simultaneousFirstAudioSealMs) &&
    options.simultaneousFirstAudioSealMs > 0
      ? Math.max(1, Math.round(options.simultaneousFirstAudioSealMs))
      : SIMULTANEOUS_FIRST_AUDIO_SEAL_MS;
  const simultaneousContinuationIdleSealMs =
    typeof options.simultaneousContinuationIdleSealMs === 'number' &&
    Number.isFinite(options.simultaneousContinuationIdleSealMs) &&
    options.simultaneousContinuationIdleSealMs > 0
      ? Math.max(1, Math.round(options.simultaneousContinuationIdleSealMs))
      : simultaneousFirstAudioSealMs > 10_000
        ? simultaneousFirstAudioSealMs
        : SIMULTANEOUS_CONTINUATION_IDLE_SEAL_MS;
  const simultaneousMaxOpenClauseMs = Math.max(
    SIMULTANEOUS_MAX_OPEN_CLAUSE_MS,
    simultaneousContinuationIdleSealMs
  );
  const midStreamRescueWaitMs =
    typeof options.midStreamRescueWaitMs === 'number' &&
    Number.isFinite(options.midStreamRescueWaitMs) &&
    options.midStreamRescueWaitMs > 0
      ? Math.max(1, Math.round(options.midStreamRescueWaitMs))
      : MID_STREAM_RESCUE_WAIT_MS;

  const laneMode = shouldUseLanguageLanes({
    direction: host.params.direction,
    turnMode: host.params.turnMode,
  });
  let lastFastLane: SonioxLaneId = laneMode ? 'partner' : 'all';
  const lastSpeakerByLane = new Map<SonioxLaneId, string>();
  const lastOrigSpeakerByLane = new Map<SonioxLaneId, string>();

  const turnSourceTextById = new Map<number, string>();
  const turnStates = new Map<number, DirectTurnRuntimeState>();
  const activeTurnIdByLane = new Map<SonioxLaneId, number>();
  const clearActiveTurnLaneForTurn = (turnId: number): void => {
    for (const [lane, activeTurnId] of activeTurnIdByLane) {
      if (activeTurnId === turnId) {
        activeTurnIdByLane.delete(lane);
      }
    }
  };
  const finalizedTurnIds = new Set<number>();
  const FINALIZED_TURN_ID_LIMIT = 256;
  const markTurnFinalized = (turnId: number): void => {
    finalizedTurnIds.delete(turnId);
    finalizedTurnIds.add(turnId);
    while (finalizedTurnIds.size > FINALIZED_TURN_ID_LIMIT) {
      const oldest = finalizedTurnIds.values().next().value;
      if (oldest === undefined) break;
      finalizedTurnIds.delete(oldest);
    }
  };

  const clearPendingTtsFlushTimer = (state: DirectTurnRuntimeState): void => {
    if (state.pendingTtsFlushTimer) {
      clearTimeout(state.pendingTtsFlushTimer);
      state.pendingTtsFlushTimer = null;
    }
  };

  const clearFirstAudioSealTimer = (state: DirectTurnRuntimeState): void => {
    if (state.firstAudioSealTimer) {
      clearTimeout(state.firstAudioSealTimer);
      state.firstAudioSealTimer = null;
    }
  };

  const clearContinuationIdleSealTimer = (
    state: DirectTurnRuntimeState
  ): void => {
    if (state.continuationIdleSealTimer) {
      clearTimeout(state.continuationIdleSealTimer);
      state.continuationIdleSealTimer = null;
    }
  };

  const clearMidStreamRescueTimer = (state: DirectTurnRuntimeState): void => {
    if (state.midStreamRescueTimer) {
      clearTimeout(state.midStreamRescueTimer);
      state.midStreamRescueTimer = null;
    }
  };

  const clearTurnTtsTimers = (state: DirectTurnRuntimeState): void => {
    clearPendingTtsFlushTimer(state);
    clearFirstAudioSealTimer(state);
    clearContinuationIdleSealTimer(state);
  };

  const resetTurnTtsCancelState = (
    state: DirectTurnRuntimeState,
    options: { abort: boolean; markCancelled: boolean }
  ): void => {
    clearTurnTtsTimers(state);
    state.clauseSealed = false;
    state.nextClausePendingText = '';
    if (state.laneBarrier) {
      state.laneBarrier.bufferedChunks.length = 0;
    }
    signalTurnLaneBarrierReady(state);
    if (options.markCancelled) {
      host.markTurnAudioCancelled(state.turnId);
    }
    if (options.abort) {
      state.ttsAbortController.abort();
    }
  };

  const getOrCreateTurnState = (turnId: number): DirectTurnRuntimeState => {
    let state = turnStates.get(turnId);
    if (!state) {
      const langs = host.getTurnLanguages(turnId);
      state = {
        turnId,
        sourceLang: langs?.sourceLang,
        targetLang: langs?.targetLang,
        sourceText: turnSourceTextById.get(turnId) ?? '',
        rawSonioxOutput: '',
        heldOutputPrefix: '',
        outputReleased: false,
        emittedAnyOutput: false,
        finalTranslatedText: '',
        pendingTtsAppend: '',
        textFinished: false,
        ttsStarted: false,
        ttsSettled: false,
        ttsFinishRequested: false,
        ttsHadError: false,
        ttsReceivedAudio: false,
        hadAudibleAudio: false,
        currentStreamReceivedAudio: false,
        currentStreamOpenedAt: 0,
        pendingTtsFlushTimer: null,
        firstAudioSealTimer: null,
        continuationIdleSealTimer: null,
        midStreamRescueTimer: null,
        clauseSealed: false,
        nextClausePendingText: '',
        clauseSealCount: 0,
        ttsSubmittedText: '',
        fallbackInFlight: false,
        completed: false,
        guardrailRejected: false,
        awaitingFallbackRescue: false,
        lastProvisionalSourceText: '',
        rescueInvalidOutcome: false,
        wasSpeakerSplit: false,
        textAbortController: new AbortController(),
        ttsAbortController: new AbortController(),
      };
      turnStates.set(turnId, state);
    }
    return state;
  };

  const isFastDirectThaiRegisterAudit =
    host.params.liveModel === 'soniox_sts_v6' ||
    host.params.liveModel === 'soniox_gemini_polish';

  const THAI_QUESTION_END_RE =
    /(?:(?:(?:หรือเปล่า|หรือยัง|รึยัง|อย่างไร|ยังไง|เมื่อไหร่|เมื่อไร|เท่าไหร่|เท่าไร|ที่ไหน|ทำไม|อะไร|หรือ|ใคร|ไหม|มั้ย|เหรอ|ป่าว|กี่|[?？])\s*[?？]?\s*(?:ครับผม|ครับ|ค่ะ|คะ)?\s*[?？]?|(?:ครับผม|ครับ|ค่ะ|คะ)\s*[?？]))\s*$/u;
  const isThaiQuestionEnding = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (THAI_QUESTION_END_RE.test(trimmed)) return true;
    const withoutTrailingPunct = trimmed.replace(/[.!?…\s]+$/u, '');
    return withoutTrailingPunct !== trimmed && THAI_QUESTION_END_RE.test(withoutTrailingPunct);
  };

  const applyFastThaiRegisterFix = (
    text: string,
    state?: DirectTurnRuntimeState,
    isFinal = false
  ): string => {
    if (!isFastDirectThaiRegisterAudit || !text) return text;
    const storedLangs = state ? host.getTurnLanguages(state.turnId) : undefined;
    const targetLang = state?.targetLang ?? storedLangs?.targetLang;
    const sourceLang = state?.sourceLang ?? storedLangs?.sourceLang;
    if (targetLang !== 'th' || !sourceLang) return text;
    const profile = host.getPartnerProfile();
    const relationshipPreset = profile?.relationshipPreset;
    if (!relationshipPreset) return text;
    const speakerGender: SpeakerGender = resolveSonioxFastSpeakerGender({
      sourceLang,
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    const resolvedRegister = resolveEffectiveRegister({
      tone: host.getTone(),
      partnerProfile: profile,
    });
    const register: ThaiSpeechRegister =
      resolvedRegister === 'couple' ? 'casual' : resolvedRegister;
    const resolvedParticle = resolveEffectiveThaiPoliteParticle({
      speakerGender,
      profile,
    });
    const politeParticle: 'khrap' | 'kha' | 'none' =
      resolvedParticle === 'khrap' || resolvedParticle === 'kha'
        ? resolvedParticle
        : 'none';
    const findings = auditThaiRegister({
      thaiText: text,
      speakerGender,
      relationshipPreset,
      register,
      politeParticle,
    });
    if (findings.length === 0) return text;
    let fixed = text;
    const normalizeParticles = (gender: 'male' | 'female') => {
      if (gender === 'male') {
        fixed = fixed
          .replace(/นะค่ะ(?=$|[\s,.!?…,])/g, 'นะครับ')
          .replace(/ค่ะ(?=$|[\s,.!?…,])/g, 'ครับ')
          .replace(/คะ(?=$|[\s,.!?…,])/g, 'ครับ');
      } else {
        const questionEnding = isThaiQuestionEnding(fixed);
        fixed = fixed
          .replace(/นะครับ(?=$|[\s,.!?…,])/g, 'นะคะ')
          .replace(
            /ครับผม(?=$|[\s,.!?…,])/g,
            (match, offset: number, whole: string) => {
              const isEnding = /^[\s.!?,;:…]*$/u.test(
                whole.slice(offset + match.length)
              );
              return questionEnding && isEnding ? 'คะ' : 'ค่ะ';
            }
          )
          .replace(
            /ครับ(?=$|[\s,.!?…,])/g,
            (match, offset: number, whole: string) => {
              const isEnding = /^[\s.!?,;:…]*$/u.test(
                whole.slice(offset + match.length)
              );
              return questionEnding && isEnding ? 'คะ' : 'ค่ะ';
            }
          );
      }
    };
    if (speakerGender === 'male') {
      normalizeParticles('male');
    } else if (speakerGender === 'female') {
      normalizeParticles('female');
    } else if (politeParticle === 'khrap') {
      normalizeParticles('male');
    } else if (politeParticle === 'kha') {
      normalizeParticles('female');
    }
    if (
      isFinal &&
      findings.some((finding) => finding.issue === 'missingPoliteEnding')
    ) {
      const femaleQuestion = isThaiQuestionEnding(fixed);
      const suffix =
        speakerGender === 'male'
          ? 'ครับ'
          : speakerGender === 'female'
          ? femaleQuestion
            ? 'คะ'
            : 'ค่ะ'
          : politeParticle === 'khrap'
          ? 'ครับ'
          : politeParticle === 'kha'
          ? femaleQuestion
            ? 'คะ'
            : 'ค่ะ'
          : '';
      const trimmedFixed = fixed.trimEnd();
      const trailingPunctMatch = trimmedFixed.match(/([.!?…]+)$/u);
      const trailingPunct = trailingPunctMatch?.[1] ?? '';
      const coreFixed = trailingPunct
        ? trimmedFixed.slice(0, -trailingPunct.length).trimEnd()
        : trimmedFixed;
      if (suffix && coreFixed && !/(?:ครับ|ค่ะ|คะ)$/u.test(coreFixed)) {
        fixed = `${coreFixed}${suffix}${trailingPunct}`;
      }
    }
    return fixed;
  };

  const cancelInFlightSonioxTtsForTurn = (
    state: DirectTurnRuntimeState | undefined,
    turnId: number
  ): void => {
    if (state) {
      clearTurnTtsTimers(state);
      state.ttsSettled = true;
      state.clauseSealed = false;
      state.nextClausePendingText = '';
    }
    host.markTurnAudioCancelled(turnId);
    host.audioSequencer.cancelTurn(turnId);
    host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
    host.pruneCancelledTurnIds();
  };

  const emitDirectGuardrailEventOnce = (
    state: DirectTurnRuntimeState,
    event: {
      turnId: number;
      targetLang?: LanguageCode;
      reason: string;
      detail?: string;
      action: 'rejected' | 'fallback';
    }
  ): void => {
    if (state.guardrailEventEmitted) return;
    state.guardrailEventEmitted = true;
    host.emitGuardrailEvent(event);
  };

  const resolveLaneForState = (state: DirectTurnRuntimeState): SonioxLaneId => {
    if (!laneMode) return 'all';
    return state.sourceLang === 'th' ? 'th' : 'partner';
  };

  const armMidStreamRescueTimer = (state: DirectTurnRuntimeState): void => {
    clearMidStreamRescueTimer(state);
    const timer = setTimeout(() => {
      state.midStreamRescueTimer = null;
      if (
        state.completed ||
        !state.awaitingFallbackRescue ||
        state.fallbackInFlight ||
        host.isClosedOrAborted()
      ) {
        return;
      }
      const delooped = deloopTranscript(
        state.sourceText || state.lastProvisionalSourceText
      );
      if (!delooped.droppedEntirely && delooped.text.trim()) {
        state.sourceText = delooped.text.trim();
        turnSourceTextById.set(state.turnId, state.sourceText);
        if (
          !handoffPendingGuardrailRescue(state, {
            markCoordinatorRejected: true,
          })
        ) {
          finalizeTurnNow(state, true);
        }
        return;
      }
      // Empty or pure-loop input can never be rescued; settle cleanly.
      finalizeTurnNow(state, true);
    }, midStreamRescueWaitMs);
    timer.unref?.();
    state.midStreamRescueTimer = timer;
  };

  const rejectMidStreamInvalid = (
    state: DirectTurnRuntimeState,
    outputText: string,
    turnId: number,
    forcedReason?: string
  ): void => {
    if (state.guardrailRejected) return;
    state.guardrailRejected = true;
    const lane = resolveLaneForState(state);
    fastCoordinator.noteTurnRejected(lane, turnId);
    const effectiveSource = state.sourceText || state.lastProvisionalSourceText;
    const guard = state.targetLang
      ? evaluateTranslationGuardrail({
          sourceText: effectiveSource,
          outputText,
          targetLang: state.targetLang,
          sourceLang: state.sourceLang,
        })
      : null;
    const repetitionLoop =
      forcedReason === 'repetition_loop' ||
      hasFastTranslationRepetitionLoop(outputText, effectiveSource);
    const reason =
      forcedReason ??
      (repetitionLoop
        ? 'repetition_loop'
        : guard && !guard.ok
        ? guard.reason ?? 'meta_commentary'
        : 'meta_commentary');
    const detail = repetitionLoop
      ? 'repetition loop detected mid-stream'
      : guard && !guard.ok
      ? guard.detail
      : 'invalid mid-stream direct output';
    state.guardrailReason = reason;
    state.finalTranslatedText = '';
    if (reason === 'repetition_loop') {
      host.noteSttRepetitionLoop?.(lane, turnId);
      host.requestSttFinalizeForLoop?.(lane, turnId);
    }
    if (state.ttsStarted && !state.ttsSettled) {
      cancelInFlightSonioxTtsForTurn(state, turnId);
    }
    // Mid-stream simultaneous turns have no finalized sourceText yet; fallback
    // rescuability is a configuration property, not a function of provisional
    // source availability. Keep the turn alive so onTurnDispatched can run the
    // clean text fallback once sourceText arrives, or a bounded timer can rescue
    // from delooped provisional source if <end> never arrives.
    const willRescue = canRescueInvalidTranslation();
    if (willRescue) {
      state.awaitingFallbackRescue = true;
      state.rescueInvalidOutcome = true;
    }
    emitDirectGuardrailEventOnce(state, {
      turnId,
      targetLang: state.targetLang ?? 'th',
      reason,
      detail,
      action: willRescue ? 'fallback' : 'rejected',
    });
    if (willRescue) {
      armMidStreamRescueTimer(state);
    } else {
      finalizeTurnNow(state, true);
    }
  };

  const cleanupDroppedTurnState = (turnId?: number): void => {
    if (typeof turnId !== 'number') return;
    clearActiveTurnLaneForTurn(turnId);
    const state = turnStates.get(turnId);
    if (state) {
      clearTurnTtsTimers(state);
      clearMidStreamRescueTimer(state);
      if (state.laneBarrier) {
        state.laneBarrier.bufferedChunks.length = 0;
      }
      signalTurnLaneBarrierReady(state);
      state.completed = true;
      state.textAbortController.abort();
      state.ttsAbortController.abort();
      turnStates.delete(turnId);
    }
    markTurnFinalized(turnId);
    host.markTurnAudioCancelled(turnId);
    host.audioSequencer.cancelTurn(turnId);
    host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
    host.pruneCancelledTurnIds();
    turnSourceTextById.delete(turnId);
  };

  const canStreamVoiceForState = (state: DirectTurnRuntimeState): boolean =>
    !host.isClosedOrAborted() &&
    !host.getIsTextOnly() &&
    !state.completed &&
    !host.isTurnAudioCancelled(state.turnId) &&
    !state.ttsAbortController.signal.aborted;

  const emitBufferedTurnAudio = (
    turnId: number,
    chunk: string,
    timestamps?: SonioxTtsTimestamps
  ): void => {
    if (host.emitAudio) {
      host.emitAudio(turnId, chunk, timestamps);
    } else {
      host.audioSequencer.pushAudio(turnId, chunk);
    }
  };

  const flushTurnLaneBarrier = (
    state: DirectTurnRuntimeState,
    barrier: DirectTurnLaneBarrier
  ): void => {
    const chunks = barrier.bufferedChunks.splice(0);
    if (chunks.length > 0) {
      if (canStreamVoiceForState(state)) {
        for (const buffered of chunks) {
          if (!canStreamVoiceForState(state)) break;
          emitBufferedTurnAudio(
            state.turnId,
            buffered.chunk,
            buffered.timestamps
          );
        }
      }
      barrier.readyRequested = true;
    }
    if (barrier.readyRequested && !barrier.readyCalled) {
      barrier.readyCalled = true;
      barrier.markReady();
    }
    const pendingFinalize = state.pendingBarrierFinalize;
    if (pendingFinalize) {
      state.pendingBarrierFinalize = null;
      finalizeTurnNow(state, pendingFinalize.empty);
    }
  };

  const signalTurnLaneBarrierReady = (
    state: DirectTurnRuntimeState
  ): void => {
    const barrier = state.laneBarrier;
    if (!barrier || barrier.readyCalled) return;
    if (barrier.prevBarrierPassed) {
      barrier.readyCalled = true;
      barrier.markReady();
      return;
    }
    barrier.readyRequested = true;
  };

  const ensureTurnLaneBarrier = (
    state: DirectTurnRuntimeState,
    targetLang: LanguageCode
  ): DirectTurnLaneBarrier => {
    if (state.laneBarrier) return state.laneBarrier;
    const { prevBarrier, markReady } =
      host.reserveLaneFirstAudioBarrier(targetLang);
    const barrier: DirectTurnLaneBarrier = {
      prevBarrier,
      markReady,
      prevBarrierPassed: false,
      readyCalled: false,
      readyRequested: false,
      bufferedChunks: [],
    };
    state.laneBarrier = barrier;
    void prevBarrier.then(() => {
      barrier.prevBarrierPassed = true;
      flushTurnLaneBarrier(state, barrier);
    });
    return barrier;
  };

  const pushAudioThroughTurnLaneBarrier = (
    state: DirectTurnRuntimeState,
    audioBase64: string,
    timestamps?: SonioxTtsTimestamps
  ): void => {
    if (!canStreamVoiceForState(state)) return;
    state.hadAudibleAudio = true;
    const barrier = state.laneBarrier;
    if (!barrier) {
      emitBufferedTurnAudio(state.turnId, audioBase64, timestamps);
      return;
    }
    if (barrier.prevBarrierPassed) {
      emitBufferedTurnAudio(state.turnId, audioBase64, timestamps);
      if (!barrier.readyCalled) {
        barrier.readyCalled = true;
        barrier.markReady();
      }
      return;
    }
    barrier.bufferedChunks.push({
      chunk: audioBase64,
      ...(timestamps ? { timestamps } : {}),
    });
  };

  const passesFastPrefixGate = (
    text: string,
    targetLang: LanguageCode
  ): boolean =>
    !host.getDevConfig().fastPrefixGateEnabled ||
    hasTargetScriptForFastRelease(text, targetLang);

  const isMidStreamInvalidForState = (
    state: DirectTurnRuntimeState,
    outputText: string
  ): boolean =>
    Boolean(
      state.targetLang &&
        isInvalidFastTranslationMidStream({
          outputText,
          sourceText: state.sourceText || state.lastProvisionalSourceText,
          targetLang: state.targetLang,
          partnerLang: host.params.partnerLang,
          knownTerms: host.getKnownCopyThroughTerms(),
        })
    );

  const finalizeTurnNow = (
    state: DirectTurnRuntimeState,
    empty: boolean | undefined
  ) => {
    if (state.completed) return;
    const laneBarrier = state.laneBarrier;
    if (
      laneBarrier &&
      !laneBarrier.prevBarrierPassed &&
      laneBarrier.bufferedChunks.length > 0 &&
      canStreamVoiceForState(state)
    ) {
      if (!state.pendingBarrierFinalize) {
        state.pendingBarrierFinalize = { empty };
      }
      return;
    }
    if (laneBarrier && !laneBarrier.prevBarrierPassed) {
      // Cancelled/closed/empty turns never release buffered audio, but they
      // must still release the lane barrier once the prior turn settles.
      laneBarrier.bufferedChunks.length = 0;
    }
    signalTurnLaneBarrierReady(state);
    markTurnFinalized(state.turnId);
    fastCoordinator.noteTurnRejected(resolveLaneForState(state), state.turnId);
    clearActiveTurnLaneForTurn(state.turnId);
    clearTurnTtsTimers(state);
    clearMidStreamRescueTimer(state);
    state.completed = true;
    state.awaitingFallbackRescue = false;
    state.rescueInvalidOutcome = false;
    turnSourceTextById.delete(state.turnId);
    turnStates.delete(state.turnId);
    // Fail-closed guardrail contract: a guardrail-rejected turn may only
    // complete non-empty when polish/fallback committed a clean replacement
    // translation. Rejected drafts with streamed partial output must never be
    // finalized as non-empty.
    const unrescuedGuardrailReject =
      state.guardrailRejected && !state.finalTranslatedText.trim();
    const effectiveEmpty = unrescuedGuardrailReject ? true : empty;
    if (
      state.finalTranslatedText &&
      !effectiveEmpty &&
      !unrescuedGuardrailReject
    ) {
      host.setFinalOutputText(
        state.turnId,
        state.finalTranslatedText,
        state.hadAudibleAudio
      );
      const now = Date.now();
      const mtTtftReference =
        state.streamedSimultaneous && state.firstInputAt !== undefined
          ? state.firstInputAt
          : state.enqueuedAt;
      host.attachTurnTelemetry(state.turnId, {
        mtModel: state.usedFallback
          ? state.fallbackModel ?? GEMINI_FALLBACK_MODEL
          : 'soniox-direct',
        mtUsedFallback: Boolean(state.usedFallback),
        ...(state.fallbackTtftMs !== undefined
          ? { mtTtftMs: state.fallbackTtftMs }
          : mtTtftReference !== undefined && state.firstOutputAt !== undefined
          ? { mtTtftMs: Math.max(0, state.firstOutputAt - mtTtftReference) }
          : {}),
        ...(state.fallbackDurationMs !== undefined
          ? { mtDurationMs: state.fallbackDurationMs }
          : {}),
        ...(state.ttsStartedAt !== undefined && state.firstAudioAt !== undefined
          ? { ttsFirstAudioMs: Math.max(0, state.firstAudioAt - state.ttsStartedAt) }
          : {}),
        ...(state.enqueuedAt !== undefined
          ? { e2eMs: Math.max(0, now - state.enqueuedAt) }
          : {}),
        simultaneousActive: state.streamedSimultaneous === true,
        engineSubMode: state.streamedSimultaneous
          ? 'simultaneous'
          : isPolishMode
          ? 'register_polished'
          : 'fast_direct',
        timestamp: now,
      });
    }
    host.emitTurnComplete(effectiveEmpty, state.turnId);
  };

  const emitValidatedOutput = (state: DirectTurnRuntimeState, delta: string) => {
    if (!delta || state.completed || host.isClosedOrAborted()) return;
    if (state.firstOutputAt === undefined) {
      state.firstOutputAt = Date.now();
    }
    state.emittedAnyOutput = true;
    const langs =
      state.sourceLang && state.targetLang
        ? { sourceLang: state.sourceLang, targetLang: state.targetLang }
        : host.getTurnLanguages(state.turnId);
    if (langs) {
      host.setTurnLanguages(state.turnId, langs);
    }
    host.emitOutputTranscript(delta, state.turnId);
  };

  const runGeminiSpeechForState = async (
    state: DirectTurnRuntimeState,
    text: string,
    isFallback: boolean,
    pushAudio: (chunk: string) => void
  ): Promise<void> => {
    if (
      !canStreamVoiceForState(state) ||
      !text.trim() ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      return;
    }
    host.emitTurnProgress(state.turnId);
    if (state.ttsStartedAt === undefined) {
      state.ttsStartedAt = Date.now();
    }
    const voiceGender = resolveSonioxFastSpeakerGender({
      sourceLang: state.sourceLang,
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    const tone = host.getTone();
    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    const geminiVoiceNameOverride = host.resolveGeminiVoiceOverride(
      state.targetLang
    );
    const pcmCoalesceMaxWaitMs =
      devOverrides.ttsPcmCoalesceMaxWaitMs !== undefined
        ? devCfg.ttsPcmCoalesceMaxWaitMs
        : options.ttsPcmCoalesceMaxWaitMs;

    try {
      // Preserve explicit HTTP synthesizeFallbackSpeech DI hook when injected without streamNativeSpeech
      if (isFallback && hasCustomSynthesizeFallback && !hasCustomStreamTts) {
        const wavBase64 = await synthesizeFallbackSpeechFn({
          text,
          targetLang: state.targetLang,
          sourceLang: state.sourceLang,
          tone,
          voiceGender,
          ...(geminiVoiceNameOverride
            ? { voiceNameOverride: geminiVoiceNameOverride }
            : {}),
          ...(devCfg.geminiTtsSlow ? { slow: true } : {}),
          maxTimeoutMs: FALLBACK_HTTP_TTS_TIMEOUT_MS,
          skipRetry: false,
          signal: state.ttsAbortController.signal,
        });
        if (!canStreamVoiceForState(state)) return;
        const chunks = extractPcmChunksFromWavBase64(wavBase64, 9_600);
        for (const chunk of chunks) {
          if (!canStreamVoiceForState(state)) break;
          if (state.firstAudioAt === undefined) {
            state.firstAudioAt = Date.now();
          }
          pushAudio(chunk);
        }
        return;
      }

      const ttsResult = await streamTtsFn({
        text,
        targetLang: state.targetLang,
        sourceLang: state.sourceLang,
        tone,
        voiceGender,
        ...(geminiVoiceNameOverride
          ? { voiceNameOverride: geminiVoiceNameOverride }
          : {}),
        ...(devCfg.geminiTtsSlow ? { slow: true } : {}),
        pcmCoalesceMaxWaitMs,
        signal: state.ttsAbortController.signal,
        isAborted: () => !canStreamVoiceForState(state),
        onAudioChunk: (audioBase64) => {
          if (state.firstAudioAt === undefined) {
            state.firstAudioAt = Date.now();
          }
          pushAudio(audioBase64);
        },
      });
      const expectedPrimaryTtsModel = resolveNativeTtsModel(state.targetLang);
      if (
        !isFallback &&
        ttsResult?.model &&
        ttsResult.model !== expectedPrimaryTtsModel
      ) {
        host.emitHealthEvent({
          code: 'tts_fallback',
          severity: 'info',
          message: 'Switched to backup voice model for this turn.',
          detail: `from=${expectedPrimaryTtsModel} to=${ttsResult.model}`,
        });
      }
    } catch (err) {
      if (!state.ttsAbortController.signal.aborted && !host.isClosedOrAborted()) {
        console.warn(
          isFallback
            ? '[UnifiedLiveBridge][SonioxDirect] Fallback Gemini TTS failed (delivering text only):'
            : '[UnifiedLiveBridge][SonioxDirect] Primary Gemini streaming TTS failed:',
          err instanceof Error ? err.message : err
        );
      }
    }
  };

  const resolveSonioxVoiceForState = (
    state: DirectTurnRuntimeState
  ): string => {
    const profile =
      state.gatheringSpeakerId && state.targetLang === 'th'
        ? host.getGatheringSpeakerProfile(state.gatheringSpeakerId)
        : undefined;
    if (profile?.voiceStatus === 'cloned' && profile.clonedVoiceId) {
      return profile.clonedVoiceId;
    }
    const override = state.targetLang
      ? host.resolveSonioxVoiceOverride(state.targetLang)
      : undefined;
    if (override) return override;
    const faceToFaceClonedVoice = state.sourceLang
      ? host.resolveFaceToFaceClonedVoice?.(state.sourceLang)
      : undefined;
    if (faceToFaceClonedVoice) return faceToFaceClonedVoice;
    if (profile?.sonioxVoiceName) {
      return profile.sonioxVoiceName;
    }
    const faceToFaceMatchedVoice = state.sourceLang
      ? host.resolveFaceToFaceMatchedVoice?.(state.sourceLang)
      : undefined;
    if (faceToFaceMatchedVoice) return faceToFaceMatchedVoice;
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang: state.sourceLang ?? 'en',
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    return resolveSonioxTtsVoice(speakerGender, state.sourceLang, {
      voiceAutoMatch: Boolean(host.voiceAutoMatch),
    });
  };

  const runSonioxSingleShotTts = async (
    state: DirectTurnRuntimeState,
    text: string,
    pushAudio: (chunk: string, timestamps?: SonioxTtsTimestamps) => void
  ): Promise<{ hadError: boolean; receivedAudio: boolean }> => {
    if (
      !canStreamVoiceForState(state) ||
      !text.trim() ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      return { hadError: false, receivedAudio: false };
    }
    const voice = resolveSonioxVoiceForState(state);
    if (isSimultaneousActive()) {
      state.streamedSimultaneous = true;
    }
    if (state.ttsStartedAt === undefined) {
      state.ttsStartedAt = Date.now();
    }
    host.emitTurnProgress(state.turnId);
    const ttsClient = host.getOrCreateSonioxTtsClient();
    return new Promise<{ hadError: boolean; receivedAudio: boolean }>(
      (resolve) => {
        state.ttsStarted = true;
        state.ttsFinishRequested = true;
        ttsClient.startStream({
          turnId: state.turnId,
          targetLang: state.targetLang!,
          voice,
          initialText: text,
          textEnd: true,
          onAudio: (audioBase64, timestamps) => {
            if (state.firstAudioAt === undefined) {
              state.firstAudioAt = Date.now();
            }
            pushAudio(audioBase64, timestamps);
          },
          onDone: (result) => {
            state.ttsSettled = true;
            state.ttsHadError = result.hadError;
            state.ttsReceivedAudio = result.receivedAudio;
            if (result.receivedAudio && canStreamVoiceForState(state)) {
              state.hadAudibleAudio = true;
            }
            resolve(result);
          },
        });
      }
    );
  };

  const runGeminiPrimaryTtsWithSonioxFallback = async (
    state: DirectTurnRuntimeState,
    text: string
  ): Promise<void> => {
    if (!state.targetLang || !state.sourceLang) {
      finalizeTurnNow(state, !state.emittedAnyOutput);
      return;
    }

    const barrier = ensureTurnLaneBarrier(state, state.targetLang);
    const pushSequenced = (
      audioBase64: string,
      timestamps?: SonioxTtsTimestamps
    ) => {
      pushAudioThroughTurnLaneBarrier(state, audioBase64, timestamps);
    };

    state.fallbackInFlight = true;
    try {
      if (canStreamVoiceForState(state) && text.trim().length > 0) {
        if (canAttemptGeminiTts()) {
          await runGeminiSpeechForState(state, text, false, pushSequenced);
        }
        if (host.isClosedOrAborted() || state.completed) return;

        // Lazy Soniox tts-rt-v2 fallback when Gemini streaming TTS fails or emits 0 bytes
        if (
          !state.hadAudibleAudio &&
          canStreamVoiceForState(state) &&
          host.getDevConfig().allowTtsFallback
        ) {
          host.emitHealthEvent({
            code: 'tts_fallback',
            severity: 'info',
            message: 'Switched to backup voice engine for this turn.',
            detail: 'from=gemini-3.8-tts to=soniox-tts-rt-v2',
          });
          await runSonioxSingleShotTts(state, text, pushSequenced);
        }
      }

      await barrier.prevBarrier;
      flushTurnLaneBarrier(state, barrier);
    } finally {
      signalTurnLaneBarrierReady(state);
      state.fallbackInFlight = false;
      if (!host.isClosedOrAborted()) {
        finalizeTurnNow(state, !state.emittedAnyOutput);
      }
    }
  };

  const isContinuationClauseReady = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (CONTINUATION_CLAUSE_PUNCT_RE.test(trimmed)) return true;
    return trimmed.length >= host.getDevConfig().simultaneousMinStartChars;
  };

  const appendUnsentTtsTail = (
    state: DirectTurnRuntimeState,
    cleanFull: string
  ): void => {
    if (!cleanFull) return;
    const plannedRaw =
      state.ttsSubmittedText +
      state.nextClausePendingText +
      (state.clauseSealed ? '' : state.pendingTtsAppend);
    const plannedClean = cleanLiveTranscript(plannedRaw);
    if (!plannedClean) return;
    if (!cleanFull.startsWith(plannedClean)) return;
    const tail = cleanFull.slice(plannedClean.length);
    if (!tail) return;
    if (state.clauseSealed) {
      state.nextClausePendingText += tail;
    } else {
      state.pendingTtsAppend += tail;
    }
  };

  const armPendingTtsFlushTimer = (state: DirectTurnRuntimeState): void => {
    if (
      state.pendingTtsFlushTimer ||
      !state.ttsStarted ||
      state.ttsSettled ||
      state.clauseSealed ||
      state.streamedSimultaneous !== true ||
      !state.pendingTtsAppend ||
      !canStreamVoiceForState(state)
    ) {
      return;
    }
    armContinuationIdleSealTimer(state);
    const timer = setTimeout(() => {
      state.pendingTtsFlushTimer = null;
      if (
        state.completed ||
        !state.ttsStarted ||
        state.ttsSettled ||
        state.clauseSealed ||
        !canStreamVoiceForState(state)
      ) {
        return;
      }
      if (!state.pendingTtsAppend || !state.targetLang) return;
      const { emit, remainder } = extractStreamingTtsGraphemeSafePrefix(
        state.pendingTtsAppend,
        state.targetLang
      );
      if (!emit) return;
      state.pendingTtsAppend = remainder;
      host.getOrCreateSonioxTtsClient().appendText(state.turnId, emit);
      state.ttsSubmittedText += emit;
      armContinuationIdleSealTimer(state);
    }, PENDING_TTS_FLUSH_MS);
    timer.unref?.();
    state.pendingTtsFlushTimer = timer;
  };

  const maybeCompleteOrFallbackTts = (state: DirectTurnRuntimeState) => {
    if (
      state.completed ||
      state.fallbackInFlight ||
      host.isClosedOrAborted()
    ) {
      return;
    }
    // Gate completion & TTS fallback on BOTH textFinished AND (ttsSettled || !ttsStarted)
    // so an early TTS drop never closes the turn or speaks truncated text before trailing tokens finish.
    if (!state.textFinished) return;
    if (state.ttsStarted && !state.ttsSettled) return;

    const needsGeminiTtsFallback =
      canStreamVoiceForState(state) &&
      !state.ttsReceivedAudio &&
      !state.hadAudibleAudio &&
      state.finalTranslatedText.trim().length > 0 &&
      host.getDevConfig().allowTtsFallback;

    if (needsGeminiTtsFallback) {
      if (!canAttemptGeminiTts()) {
        if (state.ttsHadError || !state.ttsReceivedAudio) {
          console.warn(
            '[UnifiedLiveBridge][SonioxDirect] Skipping Gemini TTS fallback (GEMINI_API_KEY not configured); delivering text only.'
          );
        }
        finalizeTurnNow(state, !state.emittedAnyOutput);
        return;
      }

      state.fallbackInFlight = true;
      host.emitHealthEvent({
        code: 'tts_fallback',
        severity: 'info',
        message: 'Switched to backup voice engine for this turn.',
        detail: 'from=soniox-tts-rt-v2 to=gemini-3.8-tts',
      });
      void runGeminiSpeechForState(
        state,
        state.finalTranslatedText,
        true,
        (chunk) => {
          pushAudioThroughTurnLaneBarrier(state, chunk);
        }
      ).finally(() => {
        state.fallbackInFlight = false;
        if (!host.isClosedOrAborted()) {
          finalizeTurnNow(state, !state.emittedAnyOutput);
        }
      });
      return;
    }

    finalizeTurnNow(state, !state.emittedAnyOutput);
  };

  const sealActiveSimultaneousClause = (
    state: DirectTurnRuntimeState
  ): void => {
    if (
      host.isClosedOrAborted() ||
      state.completed ||
      state.guardrailRejected ||
      state.ttsSettled ||
      state.clauseSealed
    ) {
      return;
    }
    flushPendingSonioxTtsChunks(state, true);
    clearPendingTtsFlushTimer(state);
    clearFirstAudioSealTimer(state);
    clearContinuationIdleSealTimer(state);
    state.clauseSealed = true;
    state.clauseSealCount += 1;
    host.noteTurnClauseSeal?.(state.turnId);
    state.ttsFinishRequested = true;
    host.getOrCreateSonioxTtsClient().finishText(state.turnId);
  };

  const armSimultaneousSealTimer = (state: DirectTurnRuntimeState): void => {
    const timer = setTimeout(() => {
      state.firstAudioSealTimer = null;
      if (
        host.isClosedOrAborted() ||
        state.completed ||
        state.guardrailRejected ||
        state.ttsSettled ||
        state.clauseSealed ||
        state.textFinished ||
        state.currentStreamReceivedAudio
      ) {
        return;
      }
      sealActiveSimultaneousClause(state);
    }, simultaneousFirstAudioSealMs);
    timer.unref?.();
    state.firstAudioSealTimer = timer;
  };

  const armContinuationIdleSealTimer = (
    state: DirectTurnRuntimeState
  ): void => {
    if (
      host.isClosedOrAborted() ||
      state.completed ||
      state.guardrailRejected ||
      state.ttsSettled ||
      state.clauseSealed ||
      state.ttsFinishRequested ||
      !state.ttsStarted ||
      state.streamedSimultaneous !== true ||
      !canStreamVoiceForState(state)
    ) {
      clearContinuationIdleSealTimer(state);
      return;
    }
    const elapsedSinceOpen = Math.max(
      0,
      Date.now() - state.currentStreamOpenedAt
    );
    const remainingMaxOpenMs =
      simultaneousMaxOpenClauseMs - elapsedSinceOpen;
    clearContinuationIdleSealTimer(state);
    const delayMs = Math.max(
      1,
      Math.min(
        simultaneousContinuationIdleSealMs,
        remainingMaxOpenMs > 0 ? remainingMaxOpenMs : 1
      )
    );
    const timer = setTimeout(() => {
      state.continuationIdleSealTimer = null;
      if (
        host.isClosedOrAborted() ||
        state.completed ||
        state.guardrailRejected ||
        state.ttsSettled ||
        state.clauseSealed ||
        state.ttsFinishRequested ||
        !state.ttsStarted ||
        state.streamedSimultaneous !== true
      ) {
        return;
      }
      sealActiveSimultaneousClause(state);
    }, delayMs);
    timer.unref?.();
    state.continuationIdleSealTimer = timer;
  };

  const startSonioxTtsStream = (
    state: DirectTurnRuntimeState,
    initialText: string,
    textEnd: boolean
  ) => {
    if (
      state.ttsStarted ||
      !canStreamVoiceForState(state) ||
      !state.sourceLang ||
      !state.targetLang
    ) {
      return;
    }
    const cleanInitial = cleanLiveTranscript(initialText).trim();
    if (!cleanInitial) return;
    const trailingSpace = !textEnd && /\s$/.test(initialText) ? ' ' : '';
    const submittedInitial = `${cleanInitial}${trailingSpace}`;

    clearTurnTtsTimers(state);
    state.clauseSealed = false;
    state.ttsStarted = true;
    state.ttsSettled = false;
    state.ttsFinishRequested = textEnd;
    state.currentStreamReceivedAudio = false;
    state.currentStreamOpenedAt = Date.now();
    state.ttsSubmittedText += submittedInitial;
    if (isSimultaneousActive()) {
      state.streamedSimultaneous = true;
    }
    if (state.ttsStartedAt === undefined) {
      state.ttsStartedAt = Date.now();
    }
    const voice = resolveSonioxVoiceForState(state);
    const ttsClient = host.getOrCreateSonioxTtsClient();
    ttsClient.startStream({
      turnId: state.turnId,
      targetLang: state.targetLang,
      voice,
      initialText: submittedInitial,
      textEnd,
      onAudio: (audioBase64, timestamps) => {
        if (!canStreamVoiceForState(state)) return;
        clearFirstAudioSealTimer(state);
        state.currentStreamReceivedAudio = true;
        state.ttsReceivedAudio = true;
        if (state.firstAudioAt === undefined) {
          state.firstAudioAt = Date.now();
        }
        pushAudioThroughTurnLaneBarrier(state, audioBase64, timestamps);
      },
      onDone: ({ hadError, receivedAudio }) => {
        clearTurnTtsTimers(state);
        if (host.isClosedOrAborted() || state.completed || state.ttsSettled) {
          return;
        }
        state.ttsSettled = true;
        state.ttsHadError = state.ttsHadError || hadError;
        state.ttsReceivedAudio = state.ttsReceivedAudio || receivedAudio;

        if (state.clauseSealed) {
          state.clauseSealed = false;
          if (!state.textFinished) {
            state.ttsStarted = false;
            state.ttsSettled = false;
            const nextText = state.nextClausePendingText;
            state.nextClausePendingText = '';
            if (isContinuationClauseReady(nextText)) {
              startSonioxTtsStream(state, nextText, false);
            } else {
              state.pendingTtsAppend = nextText;
              clearPendingTtsFlushTimer(state);
            }
            return;
          }
          const tail = state.nextClausePendingText.trim();
          state.nextClausePendingText = '';
          if (tail.length > 0) {
            state.ttsStarted = false;
            state.ttsSettled = false;
            startSonioxTtsStream(state, tail, true);
            return;
          }
        }
        maybeCompleteOrFallbackTts(state);
      },
    });

    if (!textEnd && state.streamedSimultaneous === true) {
      // Defer arming the seal watchdog until after startStream() has returned.
      // A synchronously/deferred refused stream invokes onDone before this
      // microtask and must never arm a clause-seal timer.
      queueMicrotask(() => {
        if (
          state.completed ||
          state.guardrailRejected ||
          state.ttsSettled ||
          host.isClosedOrAborted() ||
          state.streamedSimultaneous !== true
        ) {
          return;
        }
        armSimultaneousSealTimer(state);
        armContinuationIdleSealTimer(state);
      });
    }
  };

  const flushPendingSonioxTtsChunks = (
    state: DirectTurnRuntimeState,
    forceAll: boolean
  ) => {
    if (
      !state.ttsStarted ||
      state.ttsSettled ||
      state.clauseSealed ||
      !canStreamVoiceForState(state) ||
      !state.targetLang
    ) {
      return;
    }
    armContinuationIdleSealTimer(state);
    const ttsClient = host.getOrCreateSonioxTtsClient();
    if (forceAll) {
      if (state.pendingTtsAppend) {
        const tail = state.pendingTtsAppend;
        state.pendingTtsAppend = '';
        ttsClient.appendText(state.turnId, tail);
        state.ttsSubmittedText += tail;
      }
      clearPendingTtsFlushTimer(state);
      return;
    }
    const devCfg = host.getDevConfig();
    while (state.pendingTtsAppend) {
      const { emit, remainder } = extractStreamingTtsChunk(
        state.pendingTtsAppend,
        state.targetLang,
        {
          minBreakChars: devCfg.streamingTtsMinBreakChars,
          thaiMaxChars: devCfg.streamingTtsThaiMaxChars,
        }
      );
      if (!emit) break;
      state.pendingTtsAppend = remainder;
      ttsClient.appendText(state.turnId, emit);
      state.ttsSubmittedText += emit;
    }
    if (state.pendingTtsAppend) {
      armPendingTtsFlushTimer(state);
    } else {
      clearPendingTtsFlushTimer(state);
    }
  };

  const normalizeSourceMatchText = (value: string): string =>
    value
      .trim()
      .toLowerCase()
      .replace(/[’]/g, "'")
      .replace(/\s+/g, ' ')
      .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');

  const sourceContainsConfiguredTerm = (
    normalizedSource: string,
    rawTerm: string
  ): boolean => {
    if (typeof rawTerm !== 'string') return false;
    const normalizedTerm = normalizeSourceMatchText(rawTerm);
    if (!normalizedTerm) return false;
    if (normalizedSource === normalizedTerm) return true;
    const escaped = normalizedTerm
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\s+/g, '\\s+');
    return new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`,
      'iu'
    ).test(normalizedSource);
  };

  const sourceMatchesConfiguredTermsOrCorrections = (
    sourceText: string
  ): boolean => {
    const normalizedSource = normalizeSourceMatchText(sourceText);
    if (!normalizedSource) return false;
    const terms: string[] = [];
    const profile = host.getPartnerProfile();
    for (const key of Object.keys(profile?.customGlossary ?? {})) {
      terms.push(key);
    }
    for (const rawGlossary of [
      host.getSessionGlossary?.(),
      host.params.sessionGlossary,
    ]) {
      if (typeof rawGlossary === 'string' && rawGlossary.trim()) {
        terms.push(...parseGlossaryTerms(rawGlossary));
      }
    }
    const corrections = host.getEffectiveSpeakerMemory()?.corrections ?? [];
    for (const correction of corrections) {
      if (correction?.heard) terms.push(correction.heard);
      if (correction?.meant) terms.push(correction.meant);
    }
    return terms.some((term) =>
      sourceContainsConfiguredTerm(normalizedSource, term)
    );
  };

  const isDirectThaiRegisterCleanForSkip = (
    directText: string,
    sourceLang: LanguageCode
  ): boolean => {
    if (!directText.trim()) return false;
    const profile = host.getPartnerProfile();
    const relationshipPreset = profile?.relationshipPreset;
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang,
      enSpeakerGender: host.getEnSpeakerGender(),
      thSpeakerGender: host.getThSpeakerGender(),
    });
    if (relationshipPreset) {
      const resolvedRegister = resolveEffectiveRegister({
        tone: host.getTone(),
        partnerProfile: profile,
      });
      const register: ThaiSpeechRegister =
        resolvedRegister === 'couple' ? 'casual' : resolvedRegister;
      const resolvedParticle = resolveEffectiveThaiPoliteParticle({
        speakerGender,
        profile,
      });
      const politeParticle: 'khrap' | 'kha' | 'none' =
        resolvedParticle === 'khrap' || resolvedParticle === 'kha'
          ? resolvedParticle
          : 'none';
      const findings = auditThaiRegister({
        thaiText: directText,
        speakerGender,
        relationshipPreset,
        register,
        politeParticle,
      });
      if (findings.length > 0) return false;
    }
    const thaiTokens = directText.normalize('NFC').match(/[\u0E00-\u0E7F]+/gu) ?? [];
    if (thaiTokens.length === 0) return false;
    const effectiveGenderCheck: 'male' | 'female' | 'none' =
      speakerGender === 'male' || speakerGender === 'female'
        ? speakerGender
        : (() => {
            const particle = resolveEffectiveThaiPoliteParticle({
              speakerGender,
              profile,
            });
            if (particle === 'khrap') return 'male';
            if (particle === 'kha') return 'female';
            return 'none';
          })();
    if (effectiveGenderCheck === 'male') {
      if (
        thaiTokens.some((token) =>
          ['ค่ะ', 'คะ', 'นะค่ะ', 'นะคะ'].some(
            (particle) => token === particle || token.endsWith(particle)
          )
        )
      ) {
        return false;
      }
    } else if (effectiveGenderCheck === 'female') {
      if (
        thaiTokens.some((token) =>
          ['ครับ', 'นะครับ', 'ครับผม'].some(
            (particle) => token === particle || token.endsWith(particle)
          )
        )
      ) {
        return false;
      }
    }
    return true;
  };

  const runPolishAndSpeak = async (
    state: DirectTurnRuntimeState,
    directText: string,
    sourceLang: LanguageCode,
    targetLang: LanguageCode
  ): Promise<void> => {
    if (state.completed || host.isClosedOrAborted()) return;
    state.fallbackInFlight = true;
    let spokenText = directText;
    let usedPolished = false;
    let polishedModel: string | undefined;
    let polishOutcome: PolishOutcome = 'off';
    let handedOffToFallback = false;

    const handOffToFallbackText = (): void => {
      handedOffToFallback = true;
      state.fallbackInFlight = false;
      void runFallbackTextAndVoice(state);
    };

    try {
      if (isPolishMode && !isSimultaneousActive() && !state.ttsStarted) {
        ensureTurnLaneBarrier(state, targetLang);
      }
      const directVerdict = evaluateTranslationGuardrail({
        sourceText: state.sourceText,
        outputText: directText,
        targetLang,
        sourceLang,
      });
      const directValid = directVerdict.ok;
      if (!directValid) {
        state.guardrailRejected = true;
        state.guardrailReason = directVerdict.reason ?? 'meta_commentary';
        state.finalTranslatedText = '';
      }
      const forceSpeakerIsolationPolish =
        isPolishMode &&
        (state.wasSpeakerSplit === true ||
          (host.gatheringMode &&
            !directValid &&
            directVerdict.reason === 'length_ratio'));
      // Measure against `total_audio_proc_ms` (advances during endpoints) instead of
      // `final_audio_proc_ms`, which stalls for the 1500ms endpoint silence pause and
      // caused almost every healthy turn to shed Gemini polish.
      const currentLagMs =
        host.getCurrentProcessingLagMs?.() ?? host.getCurrentSttLagMs?.() ?? 0;
      // Estonian polish needs a slightly wider lag budget so mild network jitter
      // does not drop it back to raw Soniox direct translation.
      const polishLagBudgetMs =
        host.params.partnerLang === 'et' ? 2_500 : 1_800;
      const shouldShedPolish =
        !forceSpeakerIsolationPolish && currentLagMs > polishLagBudgetMs;
      const canPolish =
        canAttemptGeminiRegisterPolish() &&
        Boolean(state.sourceText.trim()) &&
        !shouldShedPolish;
      const canRescueViaFallbackText =
        canAttemptTextFallbackTranslation() &&
        host.getDevConfig().allowModelFallback;
      const isAutoTargetThaiTrivialSkip =
        canPolish &&
        host.params.turnMode === 'auto' &&
        targetLang === 'th' &&
        !forceSpeakerIsolationPolish &&
        directValid &&
        !hasFastTranslationRepetitionLoop(directText, state.sourceText) &&
        isTrivialNonThaiBackchannel(state.sourceText) &&
        !sourceMatchesConfiguredTermsOrCorrections(state.sourceText) &&
        isDirectThaiRegisterCleanForSkip(directText, sourceLang);
      const isTrivialTargetSkip =
        isAutoTargetThaiTrivialSkip ||
        (!forceSpeakerIsolationPolish &&
          directValid &&
          targetLang !== 'th' &&
          isTrivialNonThaiBackchannel(directText));

      const handleDirectGuardrailFailure = (): boolean => {
        if (directValid) return false;
        emitDirectGuardrailEventOnce(state, {
          turnId: state.turnId,
          targetLang,
          reason: directVerdict.reason ?? 'meta_commentary',
          detail: directVerdict.detail,
          action: canPolish || canRescueViaFallbackText ? 'fallback' : 'rejected',
        });
        if (state.ttsStarted && !state.ttsSettled) {
          cancelInFlightSonioxTtsForTurn(state, state.turnId);
        }
        if (!canPolish) {
          if (canRescueViaFallbackText) {
            state.rescueInvalidOutcome = true;
            handOffToFallbackText();
            return true;
          }
          polishOutcome =
            shouldShedPolish && canAttemptGeminiTextFallback()
              ? 'shed_lag'
              : 'off';
          host.noteTurnPolishOutcome?.(state.turnId, polishOutcome);
          finalizeTurnNow(state, true);
          return true;
        }
        return false;
      };

      if (handleDirectGuardrailFailure()) return;
      if (isTrivialTargetSkip) {
        polishOutcome = 'skipped_trivial';
      }

      if (canPolish && !isTrivialTargetSkip) {
        try {
          const speakerGender = resolveSonioxFastSpeakerGender({
            sourceLang,
            enSpeakerGender: host.getEnSpeakerGender(),
            thSpeakerGender: host.getThSpeakerGender(),
          });
          // Estonian pairs automatically route through gemini-4-helium + LOW
          // thinking inside polishRegisterTranslation; give them a wider timeout
          // so mild latency does not prematurely drop back to raw Soniox direct.
          // Auto-Live keeps polish on a tighter first-audio budget than manual mode.
          const polishLatencyBudgetMs =
            host.params.turnMode === 'auto'
              ? host.params.partnerLang === 'et'
                ? 1_750
                : 1_150
              : host.params.partnerLang === 'et'
                ? 2_600
                : 1_800;
          const polished = await polishRegisterTranslation({
            sourceText: state.sourceText,
            sourceLang,
            targetLang,
            tone: host.getTone(),
            speakerGender,
            partnerLanguage: host.params.partnerLang,
            partnerProfile: host.getPartnerProfile(),
            speakerMemory: host.getEffectiveSpeakerMemory(),
            verifiedContext: host.contextTracker.getRecent(3),
            maxLatencyMs: polishLatencyBudgetMs,
            singleAttempt: true,
            knownTerms: host.getKnownCopyThroughTerms(),
            signal: state.textAbortController.signal,
          });
          if (
            polished.translation.trim() &&
            !state.completed &&
            !host.isClosedOrAborted()
          ) {
            const polishedVerdict = evaluateTranslationGuardrail({
              sourceText: state.sourceText,
              outputText: polished.translation,
              targetLang,
              sourceLang,
            });
            if (polishedVerdict.ok) {
              spokenText = polished.translation.trim();
              usedPolished = true;
              polishedModel =
                typeof polished.model === 'string' && polished.model.trim()
                  ? polished.model.trim()
                  : undefined;
              polishOutcome = directValid ? 'polished' : 'rescued_guardrail';
            } else {
              emitDirectGuardrailEventOnce(state, {
                turnId: state.turnId,
                targetLang,
                reason: polishedVerdict.reason ?? 'meta_commentary',
                detail: polishedVerdict.detail,
                action: 'fallback',
              });
            }
          }
        } catch (polishErr) {
          if (polishErr instanceof TranslationGuardrailError) {
            emitDirectGuardrailEventOnce(state, {
              turnId: state.turnId,
              targetLang,
              reason: polishErr.reason,
              detail: polishErr.detail,
              action: 'fallback',
            });
          } else if (!state.textAbortController.signal.aborted) {
            warnPolishUnavailableThrottled(polishErr);
            if (
              isGeminiTextCoolingDown() &&
              !directValid &&
              canRescueViaFallbackText
            ) {
              state.rescueInvalidOutcome = true;
              handOffToFallbackText();
              return;
            }
          }
        }
      }

      if (state.completed || host.isClosedOrAborted()) return;
      if (!usedPolished && !directValid) {
        state.guardrailRejected = true;
        state.finalTranslatedText = '';
        if (canRescueViaFallbackText) {
          state.rescueInvalidOutcome = true;
          handOffToFallbackText();
          return;
        }
        host.noteTurnPolishOutcome?.(state.turnId, 'failed_polish');
        finalizeTurnNow(state, true);
        return;
      }
      if (!usedPolished && polishOutcome === 'off') {
        if (isTrivialTargetSkip) {
          polishOutcome = 'skipped_trivial';
        } else if (shouldShedPolish && canAttemptGeminiTextFallback()) {
          polishOutcome = 'shed_lag';
        } else if (canPolish && !isTrivialTargetSkip) {
          polishOutcome = directValid ? 'direct_fallback' : 'failed_polish';
        } else if (
          directValid &&
          canAttemptGeminiTextFallback() &&
          isGeminiTextCoolingDown()
        ) {
          polishOutcome = 'direct_fallback';
        }
      }
      host.noteTurnPolishOutcome?.(state.turnId, polishOutcome);
      if (usedPolished) {
        if (!state.emittedAnyOutput) {
          state.outputReleased = true;
          state.heldOutputPrefix = '';
          emitValidatedOutput(state, spokenText);
        } else if (spokenText !== directText) {
          host.replaceOutputTranscript?.(spokenText, state.turnId);
        }
      }
      state.finalTranslatedText = spokenText;
      state.usedFallback = usedPolished;
      state.fallbackModel = usedPolished
        ? polishedModel || POLISH_FALLBACK_MODEL
        : undefined;
      if (
        shouldPushTurnToSessionContext({
          sourceText: state.sourceText,
          avgConfidence: state.avgConfidence,
          uncertainSpans: state.uncertainSpans,
        })
      ) {
        host.contextTracker.push({
          speaker: sourceLang,
          originalText: state.sourceText,
          translatedText: spokenText,
        });
      }

      state.fallbackInFlight = false;
      if (
        usedPolished &&
        !directValid &&
        !state.completed &&
        !state.userCancelled &&
        !host.isClosedOrAborted()
      ) {
        // Mid-stream guardrail rejection may have cancelled corrupted direct TTS;
        // the clean rescued polished text is allowed to speak again unless the
        // user explicitly cancelled playback for this turn.
        state.ttsAbortController = new AbortController();
        state.ttsStarted = false;
        state.ttsSettled = false;
        host.unmarkTurnAudioCancelled?.(state.turnId);
      }
      if (!canStreamVoiceForState(state)) {
        finalizeTurnNow(state, !state.emittedAnyOutput);
        return;
      }
      if (shouldUseSonioxForTurn(state)) {
        startSonioxTtsStream(state, spokenText, true);
        maybeCompleteOrFallbackTts(state);
      } else {
        await runGeminiPrimaryTtsWithSonioxFallback(state, spokenText);
      }
    } finally {
      if (!handedOffToFallback) {
        state.fallbackInFlight = false;
      }
      // Release the lane barrier on every error/cancel/empty path. When an owned
      // Soniox TTS stream is still pending, its first audio / done / finalize
      // path will release it after the audio is actually sequenced.
      const ownedSonioxTtsStillPending =
        state.laneBarrier !== undefined &&
        state.ttsStarted &&
        !state.ttsSettled &&
        !state.hadAudibleAudio &&
        !state.completed &&
        canStreamVoiceForState(state);
      const fallbackHandoffOwnsBarrier =
        handedOffToFallback &&
        !state.completed &&
        !host.isClosedOrAborted();
      if (!ownedSonioxTtsStillPending && !fallbackHandoffOwnsBarrier) {
        signalTurnLaneBarrierReady(state);
      }
    }
  };

  const runFallbackTextAndVoice = async (
    state: DirectTurnRuntimeState
  ): Promise<void> => {
    if (
      state.completed ||
      state.fallbackInFlight ||
      host.isClosedOrAborted()
    ) {
      if (!state.fallbackInFlight) {
        state.awaitingFallbackRescue = false;
        signalTurnLaneBarrierReady(state);
      }
      return;
    }
    // Only a validated clean fallback replacement may be committed as final
    // output for this turn; never retain a rejected direct draft.
    state.finalTranslatedText = '';
    if (!state.sourceText.trim() || !state.sourceLang || !state.targetLang) {
      state.awaitingFallbackRescue = false;
      finalizeTurnNow(state, !state.emittedAnyOutput);
      return;
    }

    // Never attempt LLM text fallback when model fallback is disabled or no
    // text provider (Gemini, Anthropic, OpenRouter, or injected opener) exists.
    const devCfg = host.getDevConfig();
    if (!devCfg.allowModelFallback || !canAttemptTextFallbackTranslation()) {
      state.awaitingFallbackRescue = false;
      if (!canAttemptTextFallbackTranslation()) {
        console.warn(
          '[UnifiedLiveBridge][SonioxDirect] Skipping text fallback (no text translation provider configured).'
        );
      }
      finalizeTurnNow(state, true);
      return;
    }

    state.fallbackInFlight = true;
    host.emitTurnProgress(state.turnId);

    const { sourceLang, targetLang } = state;
    const currentTone = host.getTone();
    const currentEnGender = host.getEnSpeakerGender();
    const currentThGender = host.getThSpeakerGender();
    const speakerGender = resolveSonioxFastSpeakerGender({
      sourceLang,
      enSpeakerGender: currentEnGender,
      thSpeakerGender: currentThGender,
    });
    const directionLock: 'to-th' | 'to-partner' =
      targetLang === 'th' ? 'to-th' : 'to-partner';

    try {
      const systemInstruction = applyPartnerProfileToInstruction(
        buildSonioxToGeminiLiveSystemInstruction({
          partnerLang: host.params.partnerLang,
          tone: currentTone,
          enSpeakerGender: currentEnGender,
          thSpeakerGender: currentThGender,
          enSpeakerName: host.params.enSpeakerName,
          thSpeakerName: host.params.thSpeakerName,
          speakerMemory: host.getEffectiveSpeakerMemory(),
          scenePreset: host.getScenePreset(),
          outputMode: 'text',
          directionLock,
          ...(host.getPartnerProfile()?.relationshipPreset
            ? {
                relationshipPreset: host.getPartnerProfile()?.relationshipPreset,
              }
            : {}),
        }),
        host.getPartnerProfile(),
        {
          speakerGender:
            targetLang === 'th' ? currentEnGender : currentThGender,
          targetLang,
          directionLock,
          tone: currentTone,
        }
      );
      const turnPrompt = buildSonioxToGeminiLiveTurnPrompt({
        text: state.sourceText,
        sourceLang,
        targetLang,
        tone: currentTone,
        speakerGender,
        partnerLang: host.params.partnerLang,
      });

      const devOverrides = host.getDevOverrides();
      const ctxLimit =
        devOverrides.maxContextTurns !== undefined ? devCfg.maxContextTurns : 2;
      const fallbackParams = {
        systemInstruction,
        turnPrompt,
        recentContext: ctxLimit > 0 ? host.contextTracker.getRecent(ctxLimit) : [],
        maxContextTurns: ctxLimit,
        ...(devCfg.geminiThinkingLevel !== 'auto'
          ? { primaryThinkingLevel: devCfg.geminiThinkingLevel }
          : {}),
        ...(typeof devCfg.geminiTemperature === 'number'
          ? { temperature: devCfg.geminiTemperature }
          : {}),
        signal: state.textAbortController.signal,
        isAborted: () =>
          host.isClosedOrAborted() || state.textAbortController.signal.aborted,
        sourceText: state.sourceText,
        sourceLang,
        targetLang,
        partnerLang: host.params.partnerLang,
        knownTerms: host.getKnownCopyThroughTerms(),
        turnId: state.turnId,
        onTextDelta: () => {
          // Buffer fallback text until full validation passes so zero invalid output leaks
        },
      };
      const res = await streamTextFn(fallbackParams);

      if (
        host.isClosedOrAborted() ||
        state.completed ||
        state.textAbortController.signal.aborted
      ) {
        return;
      }

      const cleanFallback = cleanLiveTranscript(res.fullText);
      const fallbackGuardrail = cleanFallback
        ? evaluateTranslationGuardrail({
            sourceText: state.sourceText,
            outputText: cleanFallback,
            targetLang,
            sourceLang,
          })
        : null;
      if (fallbackGuardrail && !fallbackGuardrail.ok) {
        emitDirectGuardrailEventOnce(state, {
          turnId: state.turnId,
          targetLang,
          reason: fallbackGuardrail.reason ?? 'meta_commentary',
          detail: fallbackGuardrail.detail,
          action: 'rejected',
        });
      }
      if (
        !res.producedOutput ||
        !cleanFallback ||
        (fallbackGuardrail && !fallbackGuardrail.ok) ||
        isInvalidFastTranslationFinal({
          outputText: cleanFallback,
          sourceText: state.sourceText,
          targetLang,
          partnerLang: host.params.partnerLang,
          knownTerms: host.getKnownCopyThroughTerms(),
        })
      ) {
        state.guardrailRejected = true;
        state.guardrailReason =
          fallbackGuardrail && !fallbackGuardrail.ok
            ? fallbackGuardrail.reason ?? state.guardrailReason ?? 'meta_commentary'
            : state.guardrailReason ?? 'meta_commentary';
        state.finalTranslatedText = '';
        state.awaitingFallbackRescue = false;
        state.rescueInvalidOutcome = false;
        finalizeTurnNow(state, true);
        return;
      }

      // Clean fallback translation has passed guardrails and is committed;
      // only now record the rescued_invalid outcome in turn telemetry.
      state.awaitingFallbackRescue = false;
      state.finalTranslatedText = cleanFallback;
      state.usedFallback = true;
      if (state.rescueInvalidOutcome) {
        state.rescueInvalidOutcome = false;
        host.noteTurnPolishOutcome?.(state.turnId, 'rescued_invalid');
      }
      state.fallbackModel =
        typeof res.model === 'string' && res.model.trim()
          ? res.model
          : GEMINI_FALLBACK_MODEL;
      if (typeof res.ttftMs === 'number' && Number.isFinite(res.ttftMs)) {
        state.fallbackTtftMs = Math.round(res.ttftMs);
      }
      if (typeof res.durationMs === 'number' && Number.isFinite(res.durationMs)) {
        state.fallbackDurationMs = Math.round(res.durationMs);
      }
      state.outputReleased = true;
      state.heldOutputPrefix = '';
      if (state.emittedAnyOutput) {
        // Rescued fallback text atomically replaces any already-streamed broken
        // direct prefix; never append onto the invalid caption stream.
        host.replaceOutputTranscript?.(cleanFallback, state.turnId);
      } else {
        emitValidatedOutput(state, cleanFallback);
      }
      if (
        shouldPushTurnToSessionContext({
          sourceText: state.sourceText,
          avgConfidence: state.avgConfidence,
          uncertainSpans: state.uncertainSpans,
        })
      ) {
        host.contextTracker.push({
          speaker: sourceLang,
          originalText: state.sourceText,
          translatedText: cleanFallback,
        });
      }

      if (
        !state.completed &&
        !state.userCancelled &&
        !host.isClosedOrAborted()
      ) {
        // Mid-stream guardrail rejection may have cancelled corrupted direct TTS;
        // the clean rescued fallback text is allowed to speak again unless the
        // user explicitly cancelled playback for this turn.
        state.ttsAbortController = new AbortController();
        state.ttsSettled = false;
        host.unmarkTurnAudioCancelled?.(state.turnId);
      }

      if (!canStreamVoiceForState(state)) {
        finalizeTurnNow(state, false);
        return;
      }

      if (shouldUseSonioxForTurn(state)) {
        const ttsResult = await runSonioxSingleShotTts(
          state,
          cleanFallback,
          (chunk, timestamps) => {
            pushAudioThroughTurnLaneBarrier(state, chunk, timestamps);
          }
        );
        if (host.isClosedOrAborted() || state.completed) return;

        if (
          !ttsResult.receivedAudio &&
          !state.hadAudibleAudio &&
          canStreamVoiceForState(state) &&
          host.getDevConfig().allowTtsFallback &&
          canAttemptGeminiTts()
        ) {
          await runGeminiSpeechForState(state, cleanFallback, true, (chunk) => {
            pushAudioThroughTurnLaneBarrier(state, chunk);
          });
        }
        if (!host.isClosedOrAborted()) {
          finalizeTurnNow(state, false);
        }
        return;
      }

      // Gemini 3.8 primary TTS mode for fallback text
      state.fallbackInFlight = false;
      await runGeminiPrimaryTtsWithSonioxFallback(state, cleanFallback);
    } catch (err) {
      state.awaitingFallbackRescue = false;
      state.rescueInvalidOutcome = false;
      if (!state.textAbortController.signal.aborted) {
        console.warn(
          '[UnifiedLiveBridge][SonioxDirect] Fallback translation failed:',
          err instanceof Error ? err.message : err
        );
      }
      if (!host.isClosedOrAborted()) {
        finalizeTurnNow(state, !state.emittedAnyOutput);
      }
    } finally {
      state.awaitingFallbackRescue = false;
      state.fallbackInFlight = false;
      signalTurnLaneBarrierReady(state);
    }
  };

  const resolveRescueSourceText = (state: DirectTurnRuntimeState): string => {
    if (state.sourceText.trim()) return state.sourceText;
    const provisional = state.lastProvisionalSourceText.trim();
    if (!provisional) return '';
    const langs = host.getTurnLanguages(state.turnId);
    state.sourceLang ??= langs?.sourceLang;
    state.targetLang ??= langs?.targetLang;
    const corrected = applySpeakerMemoryCorrectionsToTranscript(
      provisional,
      host.getEffectiveSpeakerMemory(),
      state.sourceLang
    );
    state.sourceText = corrected;
    turnSourceTextById.set(state.turnId, corrected);
    return corrected;
  };

  const handoffPendingGuardrailRescue = (
    state: DirectTurnRuntimeState,
    options?: { markCoordinatorRejected?: boolean; lane?: SonioxLaneId }
  ): boolean => {
    if (state.completed || !state.awaitingFallbackRescue) return false;
    if (state.fallbackInFlight) return true;
    if (host.isClosedOrAborted()) return false;
    const sourceText = resolveRescueSourceText(state);
    const langs = host.getTurnLanguages(state.turnId);
    state.sourceLang ??= langs?.sourceLang;
    state.targetLang ??= langs?.targetLang;
    if (
      !sourceText ||
      !state.sourceLang ||
      !state.targetLang ||
      !canRescueInvalidTranslation()
    ) {
      return false;
    }
    state.textFinished = true;
    state.rescueInvalidOutcome = true;
    clearMidStreamRescueTimer(state);
    if (state.ttsStarted && !state.ttsSettled) {
      cancelInFlightSonioxTtsForTurn(state, state.turnId);
    }
    if (options?.markCoordinatorRejected) {
      fastCoordinator.noteTurnRejected(
        options.lane ?? resolveLaneForState(state),
        state.turnId
      );
    }
    void runFallbackTextAndVoice(state);
    return true;
  };

  const resolveFastSettleTuning = () => {
    const devCfg = host.getDevConfig();
    const devOverrides = host.getDevOverrides();
    const trailingSettleMs =
      devOverrides.fastTrailingSettleMs !== undefined
        ? devCfg.fastTrailingSettleMs
        : options.trailingSettleMs ?? devCfg.fastTrailingSettleMs;
    const rawMaxSettleMs =
      devOverrides.fastMaxSettleMs !== undefined
        ? devCfg.fastMaxSettleMs
        : options.maxSettleMs ?? devCfg.fastMaxSettleMs;
    return {
      trailingSettleMs,
      maxSettleMs: Math.max(trailingSettleMs, rawMaxSettleMs),
    };
  };

  const initialFastTuning = resolveFastSettleTuning();

  const onOutputTranscript: FastTranslationCoordinatorCallbacks['onOutputTranscript'] = (delta, turnId, langs) => {
    if (host.isClosedOrAborted() || !delta || finalizedTurnIds.has(turnId)) return;
    const state = getOrCreateTurnState(turnId);
    if (state.completed || state.guardrailRejected) return;
    const resolved = langs ?? host.getTurnLanguages(turnId);
    if (resolved) {
      state.sourceLang = resolved.sourceLang;
      state.targetLang = resolved.targetLang;
      host.setTurnLanguages(turnId, resolved);
    }
    const fixedDelta = applyFastThaiRegisterFix(delta, state, false);
    state.rawSonioxOutput += fixedDelta;

    if (state.outputReleased) {
      if (isMidStreamInvalidForState(state, state.rawSonioxOutput)) {
        rejectMidStreamInvalid(state, state.rawSonioxOutput, turnId);
        return;
      }
      emitValidatedOutput(state, fixedDelta);
      return;
    }

    // Zero-latency target-script prefix gate: release immediately (0ms) once target
    // script appears and mid-stream validation passes; hold ONLY zero-target-script
    // prefixes (e.g. leading loanwords or same-language echoes) or unresolved langs.
    state.heldOutputPrefix += fixedDelta;
    if (!state.targetLang || !state.sourceLang) return;
    if (isMidStreamInvalidForState(state, state.heldOutputPrefix)) {
      rejectMidStreamInvalid(state, state.heldOutputPrefix, turnId);
      return;
    }
    if (passesFastPrefixGate(state.heldOutputPrefix, state.targetLang)) {
      const flush = state.heldOutputPrefix;
      state.heldOutputPrefix = '';
      state.outputReleased = true;
      emitValidatedOutput(state, flush);
    }
  };
  const onStartTts: FastTranslationCoordinatorCallbacks['onStartTts'] = ({ turnId, sourceLang, targetLang, initialText }) => {
    if (host.isClosedOrAborted() || finalizedTurnIds.has(turnId)) return;
    const state = getOrCreateTurnState(turnId);
    if (state.completed || state.guardrailRejected) return;

    state.sourceLang = sourceLang;
    state.targetLang = targetLang;
    if (!state.sourceText) {
      state.sourceText = turnSourceTextById.get(turnId) ?? '';
    }
    host.setTurnLanguages(turnId, { sourceLang, targetLang });
    host.emitTurnProgress(turnId);

    const fixedInitial = applyFastThaiRegisterFix(initialText, state, false);
    const cleanInitial = cleanLiveTranscript(fixedInitial).trim();
    if (!cleanInitial) return;
    if (
      isInvalidFastTranslationMidStream({
        outputText: cleanInitial,
        sourceText: state.sourceText || state.lastProvisionalSourceText,
        targetLang,
        partnerLang: host.params.partnerLang,
        knownTerms: host.getKnownCopyThroughTerms(),
      })
    ) {
      rejectMidStreamInvalid(state, cleanInitial, turnId);
      return;
    }
    if (isPolishMode && !isSimultaneousActive()) {
      return;
    }
    if (!shouldUseSonioxForTurn(state)) {
      return;
    }
    if (!passesFastPrefixGate(cleanInitial, targetLang)) {
      // Leading zero-target-script prefix (e.g. English proper noun before Thai
      // script arrives): keep it buffered so onAppendTts can release the full prefix.
      state.pendingTtsAppend += fixedInitial;
      return;
    }

    if (!state.outputReleased && state.heldOutputPrefix) {
      const flush = state.heldOutputPrefix;
      state.heldOutputPrefix = '';
      state.outputReleased = true;
      emitValidatedOutput(state, flush);
    }

    if (
      !state.ttsStarted &&
      isSimultaneousActive() &&
      !state.textFinished &&
      shouldUseSonioxForTurn(state) &&
      shouldHoldSimultaneousTtsForTrailingDuplicate(cleanInitial)
    ) {
      state.pendingTtsAppend += fixedInitial;
      return;
    }

    startSonioxTtsStream(state, fixedInitial, false);
  };
  const onAppendTts: FastTranslationCoordinatorCallbacks['onAppendTts'] = (turnId, delta) => {
    if (host.isClosedOrAborted() || !delta || finalizedTurnIds.has(turnId)) return;
    const state = turnStates.get(turnId);
    if (!state || state.completed || state.guardrailRejected || !state.targetLang) return;
    if (!state.ttsStarted && isPolishMode && !isSimultaneousActive()) return;
    const fixedDelta = applyFastThaiRegisterFix(delta, state, false);

    if (state.clauseSealed) {
      state.nextClausePendingText += fixedDelta;
      return;
    }

    if (!state.ttsStarted && !shouldUseSonioxForTurn(state)) {
      if (!state.outputReleased && state.heldOutputPrefix) {
        const candidate = cleanLiveTranscript(state.rawSonioxOutput).trim();
        if (
          candidate &&
          isInvalidFastTranslationMidStream({
            outputText: candidate,
            sourceText: state.sourceText || state.lastProvisionalSourceText,
            targetLang: state.targetLang,
            partnerLang: host.params.partnerLang,
            knownTerms: host.getKnownCopyThroughTerms(),
          })
        ) {
          rejectMidStreamInvalid(state, candidate, turnId);
          return;
        }
        if (
          candidate &&
          passesFastPrefixGate(candidate, state.targetLang)
        ) {
          const flush = state.heldOutputPrefix;
          state.heldOutputPrefix = '';
          state.outputReleased = true;
          emitValidatedOutput(state, flush);
        }
      }
      return;
    }

    if (!state.ttsStarted) {
      const combinedRaw =
        state.pendingTtsAppend || state.clauseSealCount > 0
          ? state.pendingTtsAppend + fixedDelta
          : state.rawSonioxOutput;
      const candidate = cleanLiveTranscript(combinedRaw).trim();
      if (!candidate) {
        state.pendingTtsAppend = combinedRaw;
        return;
      }
      if (
        isInvalidFastTranslationMidStream({
          outputText: candidate,
          sourceText: state.sourceText || state.lastProvisionalSourceText,
          targetLang: state.targetLang,
          partnerLang: host.params.partnerLang,
          knownTerms: host.getKnownCopyThroughTerms(),
        })
      ) {
        rejectMidStreamInvalid(state, candidate, turnId);
        return;
      }
      if (!passesFastPrefixGate(candidate, state.targetLang)) {
        state.pendingTtsAppend = combinedRaw;
        return;
      }
      if (!state.outputReleased && state.heldOutputPrefix) {
        const flush = state.heldOutputPrefix;
        state.heldOutputPrefix = '';
        state.outputReleased = true;
        emitValidatedOutput(state, flush);
      }
      if (
        isSimultaneousActive() &&
        !state.textFinished &&
        shouldUseSonioxForTurn(state) &&
        shouldHoldSimultaneousTtsForTrailingDuplicate(candidate)
      ) {
        state.pendingTtsAppend = combinedRaw;
        return;
      }
      const devCfg = host.getDevConfig();
      const { emit, remainder } = extractStreamingTtsChunk(
        candidate,
        state.targetLang,
        {
          minBreakChars: devCfg.streamingTtsMinBreakChars,
          thaiMaxChars: devCfg.streamingTtsThaiMaxChars,
        }
      );
      const readyChunk = emit.trim() ? emit : candidate;
      state.pendingTtsAppend = emit.trim() ? remainder : '';
      startSonioxTtsStream(state, readyChunk, false);
      if (state.ttsStarted && state.pendingTtsAppend) {
        flushPendingSonioxTtsChunks(state, false);
      }
      return;
    }

    if (!canStreamVoiceForState(state) || state.ttsSettled) {
      return;
    }
    state.pendingTtsAppend += fixedDelta;
    flushPendingSonioxTtsChunks(state, false);
  };
  const onFinishTts: FastTranslationCoordinatorCallbacks['onFinishTts'] = (turnId, fullText) => {
    if (host.isClosedOrAborted() || finalizedTurnIds.has(turnId)) return;
    const state = turnStates.get(turnId);
    if (!state || state.completed) return;

    if (handoffPendingGuardrailRescue(state, { markCoordinatorRejected: true })) {
      return;
    }

    const fixedFullText = applyFastThaiRegisterFix(fullText, state, true);
    const cleanFull = cleanLiveTranscript(fixedFullText).trim();
    const previouslyStreamed = cleanLiveTranscript(
      state.rawSonioxOutput
    ).trim();

    const storedLangs = host.getTurnLanguages(turnId);
    const targetLang = state.targetLang ?? storedLangs?.targetLang;
    const sourceLang = state.sourceLang ?? storedLangs?.sourceLang;
    if (sourceLang && targetLang) {
      state.sourceLang = sourceLang;
      state.targetLang = targetLang;
    }

    const finalGuardrail = targetLang
      ? evaluateTranslationGuardrail({
          sourceText: state.sourceText,
          outputText: cleanFull,
          targetLang,
          sourceLang,
        })
      : null;
    const isFinalInvalid =
      !cleanFull ||
      !targetLang ||
      (finalGuardrail !== null && !finalGuardrail.ok) ||
      isInvalidFastTranslationFinal({
        outputText: cleanFull,
        sourceText: state.sourceText,
        targetLang: targetLang ?? 'th',
        partnerLang: host.params.partnerLang,
        knownTerms: host.getKnownCopyThroughTerms(),
      });

    // Preserve Gemini register polish rescue for guardrail-length-invalid direct
    // drafts on healthy polish turns; loops/structural invalidity still take the
    // fail-closed fallback/reject path below. Gathering polish always routes
    // length_ratio-invalid direct drafts through polish/fallback so cross-speaker
    // glued Soniox translations are never emitted.
    const canTryPolishRescue =
      isPolishMode &&
      !state.guardrailRejected &&
      (host.gatheringMode ||
        (!isSimultaneousActive() && !state.ttsStarted)) &&
      Boolean(sourceLang && targetLang && cleanFull) &&
      finalGuardrail !== null &&
      !finalGuardrail.ok &&
      finalGuardrail.reason === 'length_ratio' &&
      !hasFastTranslationRepetitionLoop(
        cleanFull,
        state.sourceText || state.lastProvisionalSourceText
      ) &&
      canAttemptGeminiRegisterPolish();
    if (canTryPolishRescue && sourceLang && targetLang) {
      state.textFinished = true;
      void runPolishAndSpeak(state, cleanFull, sourceLang, targetLang);
      return;
    }

    if (state.guardrailRejected || isFinalInvalid) {
      if (state.ttsStarted && !state.ttsSettled) {
        cancelInFlightSonioxTtsForTurn(state, turnId);
      }
      const repetitionLoop = hasFastTranslationRepetitionLoop(
        cleanFull,
        state.sourceText || state.lastProvisionalSourceText
      );
      const reason =
        state.guardrailReason ??
        (repetitionLoop
          ? 'repetition_loop'
          : finalGuardrail && !finalGuardrail.ok
          ? finalGuardrail.reason ?? 'meta_commentary'
          : 'meta_commentary');
      const detail = 'invalid final direct output';
      state.guardrailRejected = true;
      state.guardrailReason = reason;
      state.finalTranslatedText = '';
      state.textFinished = true;
      // Prevent any trailing translation deltas from resurrecting this turn after
      // rejection/fallback replacement.
      fastCoordinator.noteTurnRejected(resolveLaneForState(state), turnId);
      const canRescue =
        Boolean(state.sourceText.trim()) &&
        canAttemptTextFallbackTranslation() &&
        host.getDevConfig().allowModelFallback;
      if (canRescue) {
        emitDirectGuardrailEventOnce(state, {
          turnId,
          targetLang: targetLang ?? 'th',
          reason,
          detail,
          action: 'fallback',
        });
        state.rescueInvalidOutcome = true;
        void runFallbackTextAndVoice(state);
        return;
      }
      emitDirectGuardrailEventOnce(state, {
        turnId,
        targetLang: targetLang ?? 'th',
        reason,
        detail,
        action: 'rejected',
      });
      if (isPolishMode) {
        host.noteTurnPolishOutcome?.(
          turnId,
          canAttemptTextFallbackTranslation() ? 'failed_polish' : 'off'
        );
      }
      finalizeTurnNow(state, true);
      return;
    }

    if (
      state.emittedAnyOutput &&
      cleanFull &&
      previouslyStreamed &&
      previouslyStreamed !== cleanFull
    ) {
      host.replaceOutputTranscript?.(cleanFull, turnId);
    }
    state.textFinished = true;
    state.finalTranslatedText = cleanFull;

    if (!state.outputReleased && state.heldOutputPrefix) {
      const flush = state.heldOutputPrefix;
      state.heldOutputPrefix = '';
      state.outputReleased = true;
      emitValidatedOutput(state, flush);
    }

    if (
      isPolishMode &&
      !isSimultaneousActive() &&
      !state.ttsStarted &&
      sourceLang &&
      targetLang
    ) {
      void runPolishAndSpeak(state, cleanFull, sourceLang, targetLang);
      return;
    }

    if (
      sourceLang &&
      state.sourceText.trim() &&
      shouldPushTurnToSessionContext({
        sourceText: state.sourceText,
        avgConfidence: state.avgConfidence,
        uncertainSpans: state.uncertainSpans,
      })
    ) {
      host.contextTracker.push({
        speaker: sourceLang,
        originalText: state.sourceText,
        translatedText: cleanFull,
      });
    }

    if (!canStreamVoiceForState(state)) {
      if (state.ttsStarted && !state.ttsSettled) {
        cancelInFlightSonioxTtsForTurn(state, turnId);
      }
      finalizeTurnNow(state, !state.emittedAnyOutput);
      return;
    }

    if (state.clauseSealed) {
      appendUnsentTtsTail(state, cleanFull);
      clearTurnTtsTimers(state);
      maybeCompleteOrFallbackTts(state);
      return;
    }

    if (!shouldUseSonioxForTurn(state) && !state.ttsStarted) {
      void runGeminiPrimaryTtsWithSonioxFallback(state, cleanFull);
      return;
    }

    if (!state.ttsStarted) {
      if (state.clauseSealCount > 0) {
        appendUnsentTtsTail(state, cleanFull);
        const combinedContinuation = `${state.pendingTtsAppend}${state.nextClausePendingText}`;
        state.pendingTtsAppend = '';
        state.nextClausePendingText = '';
        clearTurnTtsTimers(state);
        if (combinedContinuation.trim()) {
          startSonioxTtsStream(state, combinedContinuation, true);
        } else {
          // All text was already synthesized by the sealed clause(s); do not replay cleanFull.
          state.ttsSettled = true;
        }
      } else {
        state.pendingTtsAppend = '';
        clearTurnTtsTimers(state);
        startSonioxTtsStream(state, cleanFull, true);
      }
    } else if (!state.ttsSettled) {
      appendUnsentTtsTail(state, cleanFull);
      clearTurnTtsTimers(state);
      flushPendingSonioxTtsChunks(state, true);
      state.ttsFinishRequested = true;
      host.getOrCreateSonioxTtsClient().finishText(turnId);
    }

    maybeCompleteOrFallbackTts(state);
  };
  const onTurnEmpty: FastTranslationCoordinatorCallbacks['onTurnEmpty'] = (turnId, langs) => {
    if (host.isClosedOrAborted() || finalizedTurnIds.has(turnId)) return;
    const state = getOrCreateTurnState(turnId);
    if (state.completed) return;
    state.sourceLang = langs.sourceLang;
    state.targetLang = langs.targetLang;
    if (!state.sourceText) {
      state.sourceText = turnSourceTextById.get(turnId) ?? '';
    }
    host.setTurnLanguages(turnId, langs);
    state.textFinished = true;

    if (handoffPendingGuardrailRescue(state, { markCoordinatorRejected: true })) {
      return;
    }

    if (state.emittedAnyOutput) {
      if (state.guardrailRejected && !state.finalTranslatedText.trim()) {
        if (state.ttsStarted && !state.ttsSettled) {
          cancelInFlightSonioxTtsForTurn(state, turnId);
        }
        state.finalTranslatedText = '';
        finalizeTurnNow(state, true);
        return;
      }
      if (!state.guardrailRejected && !state.finalTranslatedText) {
        state.finalTranslatedText = cleanLiveTranscript(
          state.rawSonioxOutput
        ).trim();
      }
      if (
        canStreamVoiceForState(state) &&
        state.ttsStarted &&
        !state.ttsSettled
      ) {
        clearTurnTtsTimers(state);
        flushPendingSonioxTtsChunks(state, true);
        state.ttsFinishRequested = true;
        host.getOrCreateSonioxTtsClient().finishText(turnId);
        maybeCompleteOrFallbackTts(state);
        return;
      }
      finalizeTurnNow(state, false);
      return;
    }
    if (state.sourceText.trim()) {
      if (
        state.wasSpeakerSplit === true &&
        isPolishMode &&
        state.sourceLang &&
        state.targetLang &&
        canAttemptGeminiRegisterPolish() &&
        !host.isClosedOrAborted()
      ) {
        // Speaker 1's isolated source text must never be dropped just because
        // Soniox's embedded translation did not finish before Speaker 2 began.
        void runPolishAndSpeak(state, '', state.sourceLang, state.targetLang);
        return;
      }
      if (isPolishMode) {
        state.rescueInvalidOutcome = true;
      }
      void runFallbackTextAndVoice(state);
      return;
    }
    if (isPolishMode) {
      host.noteTurnPolishOutcome?.(turnId, 'off');
    }
    finalizeTurnNow(state, true);
  };
  const onCancelTurnTts: FastTranslationCoordinatorCallbacks['onCancelTurnTts'] = (turnId) => {
    const state = turnStates.get(turnId);
    if (state) {
      clearTurnTtsTimers(state);
      clearMidStreamRescueTimer(state);
      state.clauseSealed = false;
      state.nextClausePendingText = '';
      state.ttsSettled = true;
      if (state.laneBarrier) {
        state.laneBarrier.bufferedChunks.length = 0;
      }
      signalTurnLaneBarrierReady(state);
    }
    host.getExistingSonioxTtsClient()?.cancelTurn(turnId);
    host.markTurnAudioCancelled(turnId);
    host.audioSequencer.cancelTurn(turnId);
    host.pruneCancelledTurnIds();
  };

  const fastCoordinator = new FastLiveTranslationCoordinator({
    trailingSettleMs: initialFastTuning.trailingSettleMs,
    maxSettleMs: initialFastTuning.maxSettleMs,
    waitAfterEndMs: options.waitAfterEndMs,
    manualFinalizeSettleMs: options.manualFinalizeSettleMs,
    manualFinalizeMaxSettleMs: options.manualFinalizeMaxSettleMs,
    manualFinalizeWaitEmptyMs: options.manualFinalizeWaitEmptyMs,
    simultaneousEnabled: isSimultaneousActive(),
    simultaneousMinStartChars: host.getDevConfig().simultaneousMinStartChars,
    callbacks: {
      onOutputTranscript,
      onStartTts,
      onAppendTts,
      onFinishTts,
      onTurnEmpty,
      onCancelTurnTts,
    },
  });

  let lastSimultaneousActive = isSimultaneousActive();
  const syncFastCoordinatorTuning = () => {
    const simultaneousNow = isSimultaneousActive();
    const devCfg = host.getDevConfig();
    fastCoordinator.updateTuning({
      ...resolveFastSettleTuning(),
      simultaneousEnabled: simultaneousNow,
      simultaneousMinStartChars: devCfg.simultaneousMinStartChars,
    });
    if (
      simultaneousNow &&
      !lastSimultaneousActive &&
      !host.getIsTextOnly() &&
      !host.isClosedOrAborted()
    ) {
      host.getOrCreateSonioxTtsClient().prewarm();
    }
    lastSimultaneousActive = simultaneousNow;
  };

  const recordDominantSpeakers = (
    segment: FastFrameSegment
  ): void => {
    // Record the dominant diarized speaker per active lane from finalized original
    // tokens so mid-utterance simultaneous TTS can speak with the right gathering voice
    // before turn-end dispatch populates task.gatheringSpeakerProfile.
    const speakerWeightsByLane = new Map<SonioxLaneId, Map<string, number>>();
    for (const tok of segment.originalTokens) {
      if (tok.translation_status === 'translation') continue;
      if (tok.is_final !== true) continue;
      const speakerId =
        typeof tok.speaker === 'string' ? tok.speaker.trim() : '';
      if (!speakerId) continue;
      const text = typeof tok.text === 'string' ? tok.text : '';
      if (!text.trim() || text === '<end>' || text === '<fin>') continue;
      let lane: SonioxLaneId | null;
      if (laneMode) {
        lane =
          classifySonioxTokenLane(tok, host.params.partnerLang) ??
          (segment.activeSpeechLanes.length === 1
            ? segment.activeSpeechLanes[0] ?? null
            : null);
      } else {
        lane = 'all';
      }
      if (!lane) continue;
      let weights = speakerWeightsByLane.get(lane);
      if (!weights) {
        weights = new Map<string, number>();
        speakerWeightsByLane.set(lane, weights);
      }
      weights.set(
        speakerId,
        (weights.get(speakerId) ?? 0) + Math.max(1, text.trim().length)
      );
    }
    for (const [lane, weights] of speakerWeightsByLane) {
      let dominantSpeaker: string | null = null;
      let dominantWeight = -1;
      for (const [speakerId, weight] of weights) {
        if (weight > dominantWeight) {
          dominantWeight = weight;
          dominantSpeaker = speakerId;
        }
      }
      if (dominantSpeaker) {
        lastSpeakerByLane.set(lane, dominantSpeaker);
      }
    }
  };

  return {
    get modelName() {
      return buildLiveSessionModelName(
        host.params.liveModel,
        host.getIsTextOnly(),
        useSonioxPrimary ? 'soniox-tts-rt-v2' : 'gemini-3.8-tts'
      );
    },
    onSttConnected: () => {
      if ((useSonioxPrimary || isSimultaneousActive()) && !host.getIsTextOnly()) {
        host.getOrCreateSonioxTtsClient().prewarm();
      }
    },
    onSttStreamReset: () => {
      fastCoordinator.flushAll();
      for (const state of Array.from(turnStates.values())) {
        if (state.completed) continue;
        if (state.awaitingFallbackRescue) {
          if (handoffPendingGuardrailRescue(state)) {
            continue;
          }
          if (!state.fallbackInFlight) {
            if (state.ttsStarted && !state.ttsSettled) {
              cancelInFlightSonioxTtsForTurn(state, state.turnId);
            }
            finalizeTurnNow(state, true);
            continue;
          }
        }
        if (state.ttsStarted && !state.ttsSettled) {
          clearTurnTtsTimers(state);
          const ttsClient = host.getExistingSonioxTtsClient();
          const hadAudibleOrText =
            state.hadAudibleAudio ||
            state.ttsReceivedAudio ||
            state.emittedAnyOutput;
          if (hadAudibleOrText && ttsClient) {
            flushPendingSonioxTtsChunks(state, true);
            if (!state.ttsFinishRequested) {
              state.ttsFinishRequested = true;
              ttsClient.finishText(state.turnId);
            }
          } else if (ttsClient) {
            cancelInFlightSonioxTtsForTurn(state, state.turnId);
          } else {
            state.ttsSettled = true;
          }
          if (state.completed || state.fallbackInFlight) continue;
          if (state.ttsSettled || !ttsClient) {
            finalizeTurnNow(state, !state.emittedAnyOutput);
          } else {
            maybeCompleteOrFallbackTts(state);
          }
          continue;
        }
        if (
          state.enqueuedAt !== undefined &&
          !state.fallbackInFlight &&
          !state.textFinished &&
          !state.ttsStarted
        ) {
          finalizeTurnNow(state, !state.emittedAnyOutput);
          continue;
        }
        if (
          state.enqueuedAt === undefined &&
          !state.fallbackInFlight &&
          !state.textFinished &&
          !state.ttsStarted
        ) {
          finalizeTurnNow(state, true);
          continue;
        }
        if (state.ttsStarted && state.ttsSettled && !state.fallbackInFlight) {
          finalizeTurnNow(state, !state.emittedAnyOutput);
        }
      }
      fastCoordinator.reset();
      activeTurnIdByLane.clear();
      lastSpeakerByLane.clear();
      lastOrigSpeakerByLane.clear();
      lastFastLane = laneMode ? 'partner' : 'all';
    },
    isFastCoordinatorIdle: () => fastCoordinator.isIdle(),
    handleRawSttMessage: (
      msg: SonioxStreamMessage,
      pushOriginalMessage: (originalMsg: SonioxStreamMessage) => void
    ) => {
      if (host.isClosedOrAborted()) return;
      if (msg.error_message || typeof msg.error_code === 'number') {
        pushOriginalMessage(msg);
        return;
      }

      const rawTokens = Array.isArray(msg.tokens) ? msg.tokens : [];
      if (rawTokens.length === 0) {
        // Still forward empty token frames so provisional retractions and
        // `final_audio_proc_ms` updates run through the shared spine.
        pushOriginalMessage(msg);
        return;
      }

      const segmented = segmentSonioxFastFrameTokens(
        rawTokens,
        host.params.partnerLang,
        laneMode,
        lastFastLane,
        {
          splitOnSpeakerChange:
            host.gatheringMode && host.params.turnMode === 'auto',
          initialSpeakerByLane: lastOrigSpeakerByLane,
        }
      );
      lastFastLane = segmented.lastLane;
      if (segmented.lastSpeakerByLane) {
        lastOrigSpeakerByLane.clear();
        for (const [lane, speaker] of segmented.lastSpeakerByLane) {
          lastOrigSpeakerByLane.set(lane, speaker);
        }
      }

      for (const segment of segmented.segments) {
        if (host.isClosedOrAborted()) return;

        recordDominantSpeakers(segment);

        // Seal any prior dispatched turn whenever new speech enters a lane (even echo-held)
        for (const speechLane of segment.activeSpeechLanes) {
          fastCoordinator.noteLaneSpeechActivity(speechLane);
        }

        if (segment.originalTokens.length > 0) {
          pushOriginalMessage({
            ...msg,
            tokens: segment.originalTokens,
          });
          // Keep a provisional source transcript per active turn so a
          // mid-stream guardrail rescue can still run if STT resets before dispatch.
          for (const tok of segment.originalTokens) {
            if (tok.is_final !== true) continue;
            if (tok.translation_status === 'translation') continue;
            const text = typeof tok.text === 'string' ? tok.text : '';
            if (!text.trim() || text === '<end>' || text === '<fin>') continue;
            const tokenLane: SonioxLaneId | null = laneMode
              ? classifySonioxTokenLane(tok, host.params.partnerLang) ??
                (segment.activeSpeechLanes.length === 1
                  ? segment.activeSpeechLanes[0] ?? null
                  : null)
              : 'all';
            if (!tokenLane) continue;
            const activeTurnId = activeTurnIdByLane.get(tokenLane);
            if (activeTurnId === undefined) continue;
            const activeState = turnStates.get(activeTurnId);
            if (!activeState || activeState.completed) continue;
            const prevProv = activeState.lastProvisionalSourceText;
            const needsSpace =
              prevProv.length > 0 &&
              /[A-Za-z0-9ÄÖÜÕäöüõŠŽšž]$/.test(prevProv) &&
              /^[A-Za-z0-9ÄÖÜÕäöüõŠŽšž]/.test(text);
            activeState.lastProvisionalSourceText += needsSpace
              ? ` ${text}`
              : text;
          }
        }

        for (const [lane, delta] of segment.finalizedTranslationsByLane) {
          if (!delta) continue;
          const langs = host.resolveLangPairForLane(lane);
          fastCoordinator.pushTranslationDelta(lane, delta, langs);
        }
      }
    },
    onInputTranscriptEmitted: (lane, turnId, langs) => {
      if (finalizedTurnIds.has(turnId)) return;
      const resolvedLane: SonioxLaneId =
        lane ?? (laneMode ? 'partner' : 'all');
      activeTurnIdByLane.set(resolvedLane, turnId);
      if (langs) {
        host.setTurnLanguages(turnId, langs);
      }
      const state = getOrCreateTurnState(turnId);
      if (state.firstInputAt === undefined) {
        state.firstInputAt = Date.now();
      }
      const laneSpeaker = lastSpeakerByLane.get(resolvedLane);
      if (laneSpeaker && !state.gatheringSpeakerId) {
        state.gatheringSpeakerId = laneSpeaker;
      }
      fastCoordinator.noteInputEmitted(
        resolvedLane,
        turnId,
        langs,
        laneSpeaker
      );
    },
    onInputRepetitionLoop: (lane, turnId, text) => {
      if (host.isClosedOrAborted() || finalizedTurnIds.has(turnId)) return;
      const state = getOrCreateTurnState(turnId);
      if (state.completed || state.guardrailRejected) return;
      state.lastProvisionalSourceText = text;
      const langs =
        host.getTurnLanguages(turnId) ?? host.resolveLangPairForLane(lane);
      if (langs) {
        state.sourceLang = langs.sourceLang;
        state.targetLang = langs.targetLang;
        host.setTurnLanguages(turnId, langs);
      }
      rejectMidStreamInvalid(state, text, turnId, 'repetition_loop');
    },
    onEchoDropped: (lane, turnId) => {
      fastCoordinator.noteEchoDropped(lane, turnId);
      fastCoordinator.noteTurnRejected(lane, turnId);
      cleanupDroppedTurnState(turnId);
    },
    onLaneIdle: (lane) => {
      fastCoordinator.noteLaneIdle(lane);
    },
    onTurnDropped: (lane, turnId) => {
      const resolvedLane = lane ?? (laneMode ? 'partner' : 'all');
      fastCoordinator.noteEchoDropped(resolvedLane, turnId);
      fastCoordinator.noteTurnRejected(resolvedLane, turnId);
      cleanupDroppedTurnState(turnId);
    },
    onTurnDispatched: (task) => {
      if (finalizedTurnIds.has(task.turnId)) return;
      const resolvedLane: SonioxLaneId =
        task.lane ?? (laneMode ? 'partner' : 'all');
      const { sourceLang, targetLang } = task.langs;
      host.setTurnLanguages(task.turnId, task.langs);
      turnSourceTextById.set(task.turnId, task.cleanedOriginal);

      const state = getOrCreateTurnState(task.turnId);
      clearMidStreamRescueTimer(state);
      state.sourceLang = sourceLang;
      state.targetLang = targetLang;
      state.sourceText = task.cleanedOriginal;
      state.avgConfidence = task.turn.avgConfidence;
      state.uncertainSpans =
        task.alignedUncertainSpans ?? task.turn.uncertainSpans;
      state.enqueuedAt = task.enqueuedAt;
      state.wasSpeakerSplit = task.turn.reason === 'speaker_change';
      if (task.gatheringSpeakerId) {
        state.gatheringSpeakerId = task.gatheringSpeakerId;
      } else if (!state.gatheringSpeakerId) {
        const laneSpeaker = lastSpeakerByLane.get(resolvedLane);
        if (laneSpeaker) state.gatheringSpeakerId = laneSpeaker;
      }

      if (state.awaitingFallbackRescue) {
        if (
          !handoffPendingGuardrailRescue(state, {
            markCoordinatorRejected: true,
            lane: resolvedLane,
          })
        ) {
          fastCoordinator.noteTurnRejected(resolvedLane, task.turnId);
          finalizeTurnNow(state, true);
        }
        return;
      }

      fastCoordinator.onTurnDispatched({
        laneId: resolvedLane,
        turnId: task.turnId,
        sourceLang,
        targetLang,
        immediateFinalize: task.turn.reason === 'finalize',
        speakerId: state.gatheringSpeakerId,
        reason: task.turn.reason,
      });
    },
    emitTurnProgressTick: () => {
      for (const state of turnStates.values()) {
        if (!state.completed) {
          host.emitTurnProgress(state.turnId);
        }
      }
    },
    onVoiceOutputUpdate: (muted) => {
      if (muted) {
        host.clearClientPlaybackDeadline();
        const cancelled = host.audioSequencer.cancelAll();
        for (const id of cancelled) {
          host.markTurnAudioCancelled(id);
          const state = turnStates.get(id);
          if (state) {
            state.userCancelled = true;
            resetTurnTtsCancelState(state, {
              abort: true,
              markCancelled: false,
            });
          }
        }
        for (const state of turnStates.values()) {
          state.userCancelled = true;
          resetTurnTtsCancelState(state, {
            abort: true,
            markCancelled: true,
          });
        }
        host.getExistingSonioxTtsClient()?.cancelAll();
        host.pruneCancelledTurnIds();
        host.echoTracker.notePlaybackCancelled();
      } else if (
        !host.isClosedOrAborted() &&
        (useSonioxPrimary ||
          isSimultaneousActive() ||
          host.hasActiveOrPendingClonedVoices())
      ) {
        host.getOrCreateSonioxTtsClient().prewarm();
      }
      syncFastCoordinatorTuning();
    },
    onDevConfigUpdate: () => {
      syncFastCoordinatorTuning();
    },
    onMemoryUpdate: () => {
      syncFastCoordinatorTuning();
    },
    onCancelPlayback: (turnId) => {
      const sonioxTtsClient = host.getExistingSonioxTtsClient();
      if (typeof turnId === 'number' && turnId > 0) {
        const scopedState = turnStates.get(turnId);
        if (
          scopedState &&
          !scopedState.completed &&
          scopedState.awaitingFallbackRescue
        ) {
          // A stale cancelPlayback for a mid-stream guardrail-flagged turn must
          // not abort its pending text fallback rescue or finalize it empty.
          // Silence any corrupted direct TTS stream only.
          cancelInFlightSonioxTtsForTurn(scopedState, turnId);
          if (host.audioSequencer.speakingTurnId === null) {
            host.clearClientPlaybackDeadline();
            host.echoTracker.notePlaybackCancelled();
          }
          host.pruneCancelledTurnIds();
          return;
        }
        // Scoped cancel: preserve other queued/active turns and only abort this
        // turn's audio stream.
        host.audioSequencer.cancelTurn(turnId);
        host.markTurnAudioCancelled(turnId);
        sonioxTtsClient?.cancelTurn(turnId);
        if (scopedState) {
          scopedState.userCancelled = true;
          resetTurnTtsCancelState(scopedState, {
            abort: true,
            markCancelled: false,
          });
          scopedState.textAbortController.abort();
          // Settle & remove the cancelled turn so turnStates / turnSourceTextById
          // never retain residual entries across long sessions.
          finalizeTurnNow(scopedState, !scopedState.emittedAnyOutput);
        } else {
          turnSourceTextById.delete(turnId);
        }
        if (host.audioSequencer.speakingTurnId === null) {
          host.clearClientPlaybackDeadline();
          host.echoTracker.notePlaybackCancelled();
        }
      } else {
        host.clearClientPlaybackDeadline();
        const cancelled = host.audioSequencer.cancelAll();
        for (const id of cancelled) {
          host.markTurnAudioCancelled(id);
          sonioxTtsClient?.cancelTurn(id);
          const state = turnStates.get(id);
          if (state) {
            state.userCancelled = true;
            resetTurnTtsCancelState(state, {
              abort: true,
              markCancelled: false,
            });
            state.textAbortController.abort();
          }
        }
        for (const state of turnStates.values()) {
          state.userCancelled = true;
          resetTurnTtsCancelState(state, {
            abort: true,
            markCancelled: true,
          });
          state.textAbortController.abort();
        }
        sonioxTtsClient?.cancelAll();
        host.echoTracker.notePlaybackCancelled();
      }
      host.pruneCancelledTurnIds();
    },
    dispose: () => {
      for (const state of turnStates.values()) {
        clearTurnTtsTimers(state);
        clearMidStreamRescueTimer(state);
        if (state.laneBarrier) {
          state.laneBarrier.bufferedChunks.length = 0;
        }
        signalTurnLaneBarrierReady(state);
        state.completed = true;
        state.textAbortController.abort();
        state.ttsAbortController.abort();
      }
      turnStates.clear();
      turnSourceTextById.clear();
      activeTurnIdByLane.clear();
      finalizedTurnIds.clear();
      lastOrigSpeakerByLane.clear();
      fastCoordinator.reset();
    },
  };
}
