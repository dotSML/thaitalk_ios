import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BoundedLruCache } from '../utils/requestResilience';
import { LiveTurnBuffer } from '../utils/liveTurnBuffer';
import type {
  ActiveGatheringTurn,
  LiveTranscriptPreview,
  LiveTranscriptSlice,
} from '../utils/faceToFaceLogic';
import type {
  ConversationTurn,
  GatheringSpeakerProfile,
  GatheringSpeakerVoiceStatus,
  LanguageCode,
  LiveDirection,
  LiveModelId,
  LiveSttBackend,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UncertainSpan,
  UserSettings,
} from '../types/translator';
import { getLiveModelSpec } from '../utils/liveModels';
import type { ServerDevConfig } from '../utils/devSettings';
import { sanitizeGatheringSpeakerUpdateFrame } from '../utils/liveProtocolLogic';
import {
  loadConversationTurns,
  loadSpeakerMemory,
  saveConversationTurns,
  saveSpeakerMemory,
} from '../utils/storage';
import {
  cleanLiveTranscript,
  isForeignOrNoiseHallucination,
  isLikelyPlaybackEcho,
  prepareLiveTurnCommit,
  resolveLiveTurnLanguages,
  sanitizeLivePreviewInput,
} from '../utils/translationLogic';
import {
  addVocabularyTerm,
  createEmptySpeakerMemory,
  extractCorrectionPair,
  recordCorrection,
  removeMemoryItem,
  type MemoryRemovalTarget,
} from '../utils/speakerMemoryLogic';
import {
  enrichLiveTurnPhonetics,
  fetchSpeechAudio,
  submitVoiceTurn,
  translateText,
} from '../utils/api';
import {
  canRescueManualTurnWithAudio,
  formatMicStartErrorMessage,
} from '../utils/manualTurnResilience';
import type {
  ActiveMicTarget,
  GatheringSpeakerUpdateInput,
  LiveStreamUpdate,
  useVoiceRecorder,
} from './useVoiceRecorder';

export type { ActiveGatheringTurn };

type LiveTurnCommitMeta = {
  uncertainSpans?: UncertainSpan[];
  avgConfidence?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
};

function pickTurnCommitMeta(source?: LiveTurnCommitMeta): LiveTurnCommitMeta | undefined {
  if (!source) return undefined;
  return {
    ...(source.uncertainSpans ? { uncertainSpans: source.uncertainSpans } : {}),
    ...(source.avgConfidence !== undefined
      ? { avgConfidence: source.avgConfidence }
      : {}),
    ...(source.speakerId ? { speakerId: source.speakerId } : {}),
    ...(source.speakerLabel ? { speakerLabel: source.speakerLabel } : {}),
    ...(source.speakerColorIndex !== undefined
      ? { speakerColorIndex: source.speakerColorIndex }
      : {}),
    ...(source.speakerVoiceStatus
      ? { speakerVoiceStatus: source.speakerVoiceStatus }
      : {}),
  };
}

type VoiceRecorderHandle = ReturnType<typeof useVoiceRecorder>;

interface UseConversationSessionOptions {
  settings: UserSettings;
  effectiveLiveModel: LiveModelId;
  effectiveLiveTts: LiveTtsBackend;
  effectiveLiveStt: LiveSttBackend;
  recorder: VoiceRecorderHandle;
  serverDevOverrides?: Partial<ServerDevConfig>;
}

const MAX_IN_MEMORY_TURNS = 200;

/**
 * Bounds in-memory turns and uncompressed WAV data URLs to recent turns
 * (older turns replay cleanly via /api/tts on demand).
 */
function trimOldTurnAudioDataUrls(
  turns: ConversationTurn[],
  maxKeep = 12
): ConversationTurn[] {
  const bounded =
    turns.length > MAX_IN_MEMORY_TURNS
      ? turns.slice(-MAX_IN_MEMORY_TURNS)
      : turns;
  const audioCutoff = Math.max(0, bounded.length - maxKeep);
  if (audioCutoff === 0) return bounded;
  return bounded.map((item, idx) =>
    idx < audioCutoff && item.audioDataUrl
      ? { ...item, audioDataUrl: undefined }
      : item
  );
}

/**
 * Manages conversation turn history, text translation, TTS replay caching,
 * manual turn-by-turn & Auto Live transcript buffering, and dropped-turn rescue.
 */
export function useConversationSession({
  settings,
  effectiveLiveModel,
  effectiveLiveTts,
  effectiveLiveStt,
  recorder,
  serverDevOverrides,
}: UseConversationSessionOptions) {
  const tone: ToneRegister = settings.defaultTone;
  const partnerLanguage: PartnerLanguage = settings.partnerLanguage;
  const useProHttpMode =
    getLiveModelSpec(effectiveLiveModel).pipeline === 'llm-tts' ||
    Boolean(settings.gatheringMode);

  const [turns, setTurns] = useState<ConversationTurn[]>(() =>
    loadConversationTurns()
  );
  const [speakerMemory, setSpeakerMemory] = useState<SpeakerMemory>(() =>
    loadSpeakerMemory()
  );
  const [isTranslating, setIsTranslating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [speakingKey, setSpeakingKey] = useState<string | null>(null);
  const [liveTranscript, setLiveTranscript] =
    useState<LiveTranscriptSlice | null>(null);
  const [liveTranscripts, setLiveTranscripts] = useState<LiveTranscriptPreview[]>([]);
  const [gatheringSpeakers, setGatheringSpeakers] = useState<
    GatheringSpeakerProfile[]
  >([]);
  const [activeGatheringTurns, setActiveGatheringTurns] = useState<
    ActiveGatheringTurn[]
  >([]);

  const liveTurnBufferRef = useRef<LiveTurnBuffer>(new LiveTurnBuffer());
  const liveSpeakerRef = useRef<ActiveMicTarget>('auto');
  const lastLiveOutputRef = useRef<{ text: string; endedAt: number } | null>(
    null
  );
  const turnsRef = useRef<ConversationTurn[]>(turns);
  const gatheringSpeakersRef = useRef<GatheringSpeakerProfile[]>(gatheringSpeakers);
  gatheringSpeakersRef.current = gatheringSpeakers;
  const speakerMemoryRef = useRef<SpeakerMemory>(speakerMemory);
  const audioCacheRef = useRef<BoundedLruCache<string, string>>(
    new BoundedLruCache<string, string>(24)
  );
  const speakReqIdRef = useRef<number>(0);
  const autoPreviewTimersRef = useRef<Map<number, number>>(new Map());
  const recorderRef = useRef<VoiceRecorderHandle>(recorder);
  recorderRef.current = recorder;
  const serverDevOverridesRef = useRef<Partial<ServerDevConfig>>(
    serverDevOverrides ?? {}
  );
  serverDevOverridesRef.current = serverDevOverrides ?? {};
  const autoPlayAudioRef = useRef<boolean>(settings.autoPlayAudio);
  autoPlayAudioRef.current = settings.autoPlayAudio;
  const speakerNamesRef = useRef({
    enSpeakerName: settings.enSpeakerName,
    thSpeakerName: settings.thSpeakerName,
  });
  speakerNamesRef.current = {
    enSpeakerName: settings.enSpeakerName,
    thSpeakerName: settings.thSpeakerName,
  };
  const isMountedRef = useRef<boolean>(true);
  const clearGenRef = useRef<number>(0);
  const rescueGenRef = useRef<number>(0);
  const textTurnAbortRef = useRef<AbortController | null>(null);
  const rescueAbortRef = useRef<AbortController | null>(null);
  const correctTurnAbortsRef = useRef<Map<string, AbortController>>(new Map());

  const clearAutoPreviewTimer = useCallback((turnId?: number) => {
    if (typeof turnId === 'number') {
      const existing = autoPreviewTimersRef.current.get(turnId);
      if (existing !== undefined) {
        window.clearTimeout(existing);
        autoPreviewTimersRef.current.delete(turnId);
      }
      return;
    }
    for (const timerId of autoPreviewTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    autoPreviewTimersRef.current.clear();
  }, []);

  const syncLivePreviewState = useCallback(
    (fallbackEmpty = false) => {
      const sanitizeOptionalProvisional = (
        raw?: string
      ): string | undefined => {
        if (!raw) return undefined;
        const sanitized = sanitizeLivePreviewInput(raw, partnerLanguage);
        return sanitized || undefined;
      };

      const preview = liveTurnBufferRef.current.getPreview();
      if (preview) {
        const provisionalInput = sanitizeOptionalProvisional(
          preview.provisionalInput
        );
        setLiveTranscript({
          input: sanitizeLivePreviewInput(preview.input, partnerLanguage),
          ...(provisionalInput ? { provisionalInput } : {}),
          output: cleanLiveTranscript(preview.output),
          ...(preview.sourceLang && preview.targetLang
            ? { sourceLang: preview.sourceLang, targetLang: preview.targetLang }
            : {}),
          ...(preview.uncertainSpans && preview.uncertainSpans.length > 0
            ? { uncertainSpans: preview.uncertainSpans }
            : {}),
          ...(preview.avgConfidence !== undefined
            ? { avgConfidence: preview.avgConfidence }
            : {}),
        });
      } else {
        setLiveTranscript(fallbackEmpty ? { input: '', output: '' } : null);
      }
      // Full-duplex Auto Live: expose every in-flight turn so each partner pane can show
      // its own speaker's live words and the translation meant for it at the same time.
      const activeBufferTurns = liveTurnBufferRef.current.getActiveTurns();
      setLiveTranscripts(
        activeBufferTurns.map((t) => {
          const provisionalInput = sanitizeOptionalProvisional(
            t.provisionalInput
          );
          return {
            turnId: t.turnId,
            input: sanitizeLivePreviewInput(t.input, partnerLanguage),
            ...(provisionalInput ? { provisionalInput } : {}),
            output: cleanLiveTranscript(t.output),
            ...(t.sourceLang && t.targetLang
              ? { sourceLang: t.sourceLang, targetLang: t.targetLang }
              : {}),
            ...(t.uncertainSpans && t.uncertainSpans.length > 0
              ? { uncertainSpans: t.uncertainSpans }
              : {}),
            ...(t.avgConfidence !== undefined
              ? { avgConfidence: t.avgConfidence }
              : {}),
          };
        })
      );
      setActiveGatheringTurns(
        activeBufferTurns.map((t) => {
          const provisionalInput = sanitizeOptionalProvisional(
            t.provisionalInput
          );
          return {
            turnId: t.turnId,
            committedInput: sanitizeLivePreviewInput(t.input, partnerLanguage),
            ...(provisionalInput ? { provisionalInput } : {}),
            output: cleanLiveTranscript(t.output),
            ...(t.sourceLang && t.targetLang
              ? { sourceLang: t.sourceLang, targetLang: t.targetLang }
              : {}),
            ...(t.speakerId ? { speakerId: t.speakerId } : {}),
            ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
            ...(t.speakerColorIndex !== undefined
              ? { speakerColorIndex: t.speakerColorIndex }
              : {}),
            ...(t.speakerVoiceStatus
              ? { speakerVoiceStatus: t.speakerVoiceStatus }
              : {}),
            ...(t.uncertainSpans && t.uncertainSpans.length > 0
              ? { uncertainSpans: t.uncertainSpans }
              : {}),
            ...(t.avgConfidence !== undefined
              ? { avgConfidence: t.avgConfidence }
              : {}),
          };
        })
      );
    },
    [partnerLanguage]
  );

  useEffect(() => {
    isMountedRef.current = true;
    const correctAborts = correctTurnAbortsRef.current;
    return () => {
      isMountedRef.current = false;
      textTurnAbortRef.current?.abort();
      textTurnAbortRef.current = null;
      rescueAbortRef.current?.abort();
      rescueAbortRef.current = null;
      for (const controller of correctAborts.values()) {
        controller.abort();
      }
      correctAborts.clear();
      clearAutoPreviewTimer();
    };
  }, [clearAutoPreviewTimer]);

  const didMountMemorySaveRef = useRef(false);
  const didMountTurnsSaveRef = useRef(false);

  // Persist private on-device speaker memory and keep ref fresh for live sessions
  useEffect(() => {
    speakerMemoryRef.current = speakerMemory;
    if (!didMountMemorySaveRef.current) {
      didMountMemorySaveRef.current = true;
      return;
    }
    saveSpeakerMemory(speakerMemory);
  }, [speakerMemory]);

  // Push updated speaker memory, session glossary, scene preset, pause pacing, and
  // simultaneous speech mode directly into any active live session without disconnecting.
  const prevLiveMemorySyncRef = useRef({
    speakerMemory,
    sessionGlossary: settings.sessionGlossary,
    scenePreset: settings.scenePreset,
    pausePacing: settings.pausePacing,
    simultaneousSpeech: settings.simultaneousSpeech === true,
  });
  useEffect(() => {
    const simultaneousSpeech = settings.simultaneousSpeech === true;
    const prev = prevLiveMemorySyncRef.current;
    const memoryChanged = prev.speakerMemory !== speakerMemory;
    const glossaryChanged = prev.sessionGlossary !== settings.sessionGlossary;
    const sceneChanged = prev.scenePreset !== settings.scenePreset;
    const pacingChanged = prev.pausePacing !== settings.pausePacing;
    const simultaneousChanged = prev.simultaneousSpeech !== simultaneousSpeech;
    prevLiveMemorySyncRef.current = {
      speakerMemory,
      sessionGlossary: settings.sessionGlossary,
      scenePreset: settings.scenePreset,
      pausePacing: settings.pausePacing,
      simultaneousSpeech,
    };
    if (
      !recorderRef.current.isStreamingLive ||
      (!memoryChanged &&
        !glossaryChanged &&
        !sceneChanged &&
        !pacingChanged &&
        !simultaneousChanged)
    ) {
      return;
    }

    const pushUpdate = () => {
      if (!recorderRef.current.isStreamingLive) return;
      recorderRef.current.updateLiveMemory({
        speakerMemory,
        sessionGlossary: settings.sessionGlossary,
        scenePreset: settings.scenePreset,
        pausePacing: settings.pausePacing,
        simultaneousSpeech: settings.simultaneousSpeech === true,
      });
    };

    // Debounce glossary-only keystrokes slightly so typing comma-separated terms
    // does not flood live control frames mid-word.
    if (
      glossaryChanged &&
      !memoryChanged &&
      !sceneChanged &&
      !pacingChanged &&
      !simultaneousChanged
    ) {
      const timer = window.setTimeout(pushUpdate, 350);
      return () => window.clearTimeout(timer);
    }
    pushUpdate();
    return undefined;
  }, [
    speakerMemory,
    settings.sessionGlossary,
    settings.scenePreset,
    settings.pausePacing,
    settings.simultaneousSpeech,
  ]);

  // Persist conversation turns without re-writing on initial mount or partnerLanguage toggles
  useEffect(() => {
    turnsRef.current = turns;
    if (!didMountTurnsSaveRef.current) {
      didMountTurnsSaveRef.current = true;
      return;
    }
    saveConversationTurns(turns);
  }, [turns]);

  const clearLiveBuffers = useCallback(() => {
    clearAutoPreviewTimer();
    liveTurnBufferRef.current.clear();
    lastLiveOutputRef.current = null;
    setLiveTranscript(null);
    setLiveTranscripts([]);
    setActiveGatheringTurns([]);
  }, [clearAutoPreviewTimer]);

  const resetActiveCapture = useCallback(() => {
    clearGenRef.current += 1;
    rescueGenRef.current += 1;
    rescueAbortRef.current?.abort();
    rescueAbortRef.current = null;
    speakReqIdRef.current += 1;
    textTurnAbortRef.current?.abort();
    textTurnAbortRef.current = null;
    const rec = recorderRef.current;
    rec.stopAudioPlayback();
    if (rec.isStreamingLive) {
      rec.stopLiveStream();
      clearLiveBuffers();
    }
    setGatheringSpeakers([]);
    setSpeakingKey(null);
    setIsTranslating(false);
  }, [clearLiveBuffers]);

  const dismissError = useCallback(() => {
    setErrorMessage(null);
  }, []);

  const handleSpeakText = useCallback(
    async (
      text: string,
      lang: LanguageCode,
      slow = false,
      cachedUrl?: string,
      speakerOrigin?: LanguageCode,
      genderOverride?: SpeakerGender
    ) => {
      const rec = recorderRef.current;
      // Avoid dual-AudioContext speech overlap if replaying audio while Auto Live is speaking
      if (rec.isStreamingLive && rec.activeSpeaker === 'auto') {
        rec.interruptLivePlayback();
      }
      // Unlock iOS Safari AudioContext synchronously within the tap gesture
      rec.unlockAudio();
      rec.acquireWakeLock().catch(() => {});

      const voiceGender =
        genderOverride ??
        (speakerOrigin === 'th'
          ? settings.thSpeakerGender
          : speakerOrigin
          ? settings.enSpeakerGender
          : lang === 'th'
          ? settings.thSpeakerGender
          : settings.enSpeakerGender);

      const myReqId = speakReqIdRef.current + 1;
      speakReqIdRef.current = myReqId;
      const cacheKey = `${text}|${lang}|${tone}|${voiceGender}|${slow ? 'slow' : 'normal'}`;
      setSpeakingKey(`${lang}:${slow ? 'slow' : 'normal'}`);
      try {
        if (cachedUrl && !slow) {
          await rec.playAudioDataUrl(cachedUrl);
          return;
        }
        const existing = audioCacheRef.current.get(cacheKey);
        if (existing) {
          await rec.playAudioDataUrl(existing);
          return;
        }
        const dataUrl = await fetchSpeechAudio({
          text,
          targetLang: lang,
          tone,
          voiceGender,
          slow,
        });
        audioCacheRef.current.set(cacheKey, dataUrl);
        if (!isMountedRef.current || speakReqIdRef.current !== myReqId) return;
        await recorderRef.current.playAudioDataUrl(dataUrl);
      } catch (err) {
        if (isMountedRef.current && speakReqIdRef.current === myReqId) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : 'Unable to play speech right now.'
          );
        }
      } finally {
        if (isMountedRef.current && speakReqIdRef.current === myReqId) {
          setSpeakingKey(null);
        }
        const activeRec = recorderRef.current;
        if (!activeRec.isStreamingLive && !activeRec.isRecording) {
          activeRec.releaseWakeLock();
        }
      }
    },
    [settings.enSpeakerGender, settings.thSpeakerGender, tone]
  );

  const handleSendTextTurn = useCallback(
    async (text: string, speaker: LanguageCode) => {
      const rec = recorderRef.current;
      // Abort any prior in-flight text turn or manual rescue and stop non-Auto capture before starting this turn
      textTurnAbortRef.current?.abort();
      rescueAbortRef.current?.abort();
      rescueAbortRef.current = null;
      const controller = new AbortController();
      textTurnAbortRef.current = controller;
      rec.stopAudioPlayback();
      if (rec.isStreamingLive && rec.activeSpeaker !== 'auto') {
        rec.stopLiveStream();
        clearLiveBuffers();
      }

      const myClearGen = clearGenRef.current;
      const myRescueGen = ++rescueGenRef.current;
      if (autoPlayAudioRef.current) {
        rec.unlockAudio();
      }
      rec.acquireWakeLock().catch(() => {});

      const sourceLang = speaker;
      const targetLang: LanguageCode =
        speaker === 'th' ? partnerLanguage : 'th';
      const speakerGender =
        speaker === 'th' ? settings.thSpeakerGender : settings.enSpeakerGender;

      setIsTranslating(true);
      setErrorMessage(null);

      try {
        const contextHistory = turnsRef.current.slice(-6).map((t) => ({
          speaker: t.speaker,
          originalText: t.originalText,
          translatedText: t.translatedText,
          ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
        }));

        const translated = await translateText(
          {
            text,
            sourceLang,
            targetLang,
            partnerLanguage,
            tone,
            speakerGender,
            contextHistory,
            speakerMemory: speakerMemoryRef.current,
            proMode: useProHttpMode,
          },
          controller.signal
        );
        if (
          !isMountedRef.current ||
          clearGenRef.current !== myClearGen ||
          rescueGenRef.current !== myRescueGen ||
          controller.signal.aborted
        ) {
          if (isMountedRef.current && rescueGenRef.current === myRescueGen) {
            setIsTranslating(false);
          }
          return;
        }

        const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newTurn: ConversationTurn = {
          id: turnId,
          speaker,
          sourceLang,
          targetLang,
          originalText: text,
          translatedText: translated.translation,
          phonetic: translated.phonetic,
          alternatives: translated.alternatives,
          tone,
          timestamp: Date.now(),
        };

        setTurns((prev) => trimOldTurnAudioDataUrls([...prev, newTurn]));
        setIsTranslating(false);

        if (autoPlayAudioRef.current && translated.translation) {
          const cacheKey = `${translated.translation}|${targetLang}|${tone}|${speakerGender}|normal`;
          const myReqId = speakReqIdRef.current + 1;
          speakReqIdRef.current = myReqId;
          setSpeakingKey(`${targetLang}:normal`);
          try {
            let dataUrl = audioCacheRef.current.get(cacheKey);
            if (!dataUrl) {
              dataUrl = await fetchSpeechAudio(
                {
                  text: translated.translation,
                  targetLang,
                  tone,
                  voiceGender: speakerGender,
                  slow: false,
                },
                controller.signal
              );
              audioCacheRef.current.set(cacheKey, dataUrl);
            }
            if (
              !isMountedRef.current ||
              clearGenRef.current !== myClearGen ||
              rescueGenRef.current !== myRescueGen ||
              controller.signal.aborted
            ) {
              return;
            }
            setTurns((prev) =>
              trimOldTurnAudioDataUrls(
                prev.map((item) =>
                  item.id === turnId ? { ...item, audioDataUrl: dataUrl } : item
                )
              )
            );
            if (autoPlayAudioRef.current && speakReqIdRef.current === myReqId) {
              const activeRec = recorderRef.current;
              if (activeRec.isStreamingLive && activeRec.activeSpeaker === 'auto') {
                activeRec.interruptLivePlayback();
              }
              await activeRec.playAudioDataUrl(dataUrl);
            }
          } catch {
            // Non-blocking: text translation is already displayed cleanly
          } finally {
            if (isMountedRef.current && speakReqIdRef.current === myReqId) {
              setSpeakingKey(null);
            }
          }
        }
      } catch (err) {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        if (rescueGenRef.current === myRescueGen) {
          setIsTranslating(false);
        }
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Translation failed. Please check your connection and try again.'
        );
      } finally {
        if (textTurnAbortRef.current === controller) {
          textTurnAbortRef.current = null;
        }
        const activeRec = recorderRef.current;
        if (!activeRec.isStreamingLive && !activeRec.isRecording) {
          activeRec.releaseWakeLock();
        }
      }
    },
    [
      clearLiveBuffers,
      partnerLanguage,
      settings.enSpeakerGender,
      settings.thSpeakerGender,
      tone,
      useProHttpMode,
    ]
  );

  const commitBufferedLiveTurn = useCallback(
    (
      rawIn: string,
      rawOut: string,
      targetSpeaker: ActiveMicTarget,
      turnAudioDataUrl?: string,
      langHint?: { sourceLang?: LanguageCode; targetLang?: LanguageCode },
      meta?: LiveTurnCommitMeta
    ): boolean => {
      const prepared = prepareLiveTurnCommit({
        speaker: targetSpeaker,
        rawIn,
        rawOut,
        partnerLang: partnerLanguage,
        sourceLang: langHint?.sourceLang,
        targetLang: langHint?.targetLang,
      });
      if (!prepared) return false;

      const { sourceLang, targetLang, originalText, translatedText } = prepared;
      const turnId = `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const uncertainSpans =
        originalText !== '(Spoken turn)' &&
        Array.isArray(meta?.uncertainSpans) &&
        meta.uncertainSpans.length > 0
          ? meta.uncertainSpans
          : undefined;
      const avgConfidence =
        typeof meta?.avgConfidence === 'number' &&
        Number.isFinite(meta.avgConfidence)
          ? meta.avgConfidence
          : undefined;
      const speakerId =
        typeof meta?.speakerId === 'string' && meta.speakerId.trim()
          ? meta.speakerId.trim()
          : undefined;
      const liveSpeakerProfile = speakerId
        ? gatheringSpeakersRef.current.find((s) => s.speakerId === speakerId)
        : undefined;
      const speakerLabel =
        liveSpeakerProfile?.customName ||
        liveSpeakerProfile?.label ||
        (typeof meta?.speakerLabel === 'string' && meta.speakerLabel.trim()
          ? meta.speakerLabel.trim()
          : undefined);
      const speakerColorIndex =
        typeof meta?.speakerColorIndex === 'number' &&
        Number.isInteger(meta.speakerColorIndex) &&
        meta.speakerColorIndex >= 0
          ? meta.speakerColorIndex
          : liveSpeakerProfile?.colorIndex;
      const speakerVoiceStatus =
        meta?.speakerVoiceStatus ?? liveSpeakerProfile?.voiceStatus;

      if (
        targetSpeaker === 'auto' &&
        translatedText &&
        (autoPlayAudioRef.current || Boolean(turnAudioDataUrl))
      ) {
        lastLiveOutputRef.current = {
          text: translatedText,
          endedAt: Date.now(),
        };
      }

      setTurns((prev) =>
        trimOldTurnAudioDataUrls([
          ...prev,
          {
            id: turnId,
            speaker: sourceLang,
            sourceLang,
            targetLang,
            originalText,
            translatedText,
            phonetic: '',
            alternatives: [],
            tone,
            timestamp: Date.now(),
            audioDataUrl: turnAudioDataUrl,
            ...(uncertainSpans ? { uncertainSpans } : {}),
            ...(avgConfidence !== undefined ? { avgConfidence } : {}),
            ...(speakerId ? { speakerId } : {}),
            ...(speakerLabel ? { speakerLabel } : {}),
            ...(speakerColorIndex !== undefined ? { speakerColorIndex } : {}),
            ...(speakerVoiceStatus ? { speakerVoiceStatus } : {}),
            isGatheringTurn: Boolean(settings.gatheringMode),
          },
        ])
      );

      // Background phonetic enrichment for Thai turns (non-blocking)
      const thaiText =
        targetLang === 'th'
          ? translatedText
          : originalText !== '(Spoken turn)'
          ? originalText
          : '';
      if (thaiText && /[\u0E00-\u0E7F]/.test(thaiText)) {
        const myClearGen = clearGenRef.current;
        enrichLiveTurnPhonetics({
          thaiText,
          partnerLanguage,
        })
          .then(({ phonetic }) => {
            if (!isMountedRef.current || clearGenRef.current !== myClearGen) return;
            if (!phonetic) return;
            setTurns((prev) =>
              prev.map((item) =>
                item.id === turnId ? { ...item, phonetic } : item
              )
            );
          })
          .catch(() => {
            // Non-blocking enrichment
          });
      }
      return true;
    },
    [partnerLanguage, settings.gatheringMode, tone]
  );

  const rescueDroppedLiveTurn = useCallback(
    (
      inText: string,
      outText: string,
      activeSpeakerTarget: ActiveMicTarget,
      inputAudioBase64?: string,
      inputAudioMimeType?: string
    ) => {
      // Never synthesize out-of-band rescue TTS in hands-free Auto Live, as rejected turns
      // in Auto Live are noise/echoes and speaking them out loud causes unexpected voice blurts.
      if (activeSpeakerTarget === 'auto') {
        return;
      }

      const usableIn = cleanLiveTranscript(inText);
      const usableOut = cleanLiveTranscript(outText);

      // Immediately silence any still-playing rejected live audio (same-language echo,
      // meta-commentary, wrong-script output, or hallucination) before fetching rescue TTS.
      if (usableOut && recorderRef.current.isStreamingLive) {
        recorderRef.current.stopLiveStream();
      }

      const runVoiceTurnAudioRescue = () => {
        if (
          !canRescueManualTurnWithAudio({
            speaker: activeSpeakerTarget,
            inputAudioBase64,
          })
        ) {
          setErrorMessage("Didn't catch any speech. Tap and speak clearly.");
          return;
        }
        const sourceLang: LanguageCode = activeSpeakerTarget;
        const targetLang: LanguageCode =
          sourceLang === 'th' ? partnerLanguage : 'th';
        const speakerGender =
          sourceLang === 'th'
            ? settings.thSpeakerGender
            : settings.enSpeakerGender;

        const myClearGen = clearGenRef.current;
        const myRescueGen = ++rescueGenRef.current;
        rescueAbortRef.current?.abort();
        const controller = new AbortController();
        rescueAbortRef.current = controller;
        setIsTranslating(true);

        submitVoiceTurn(
          {
            audioBase64: inputAudioBase64!,
            mimeType: inputAudioMimeType || 'audio/wav',
            sourceLang,
            targetLang,
            partnerLanguage,
            tone,
            speakerGender,
            enSpeakerName: settings.enSpeakerName,
            thSpeakerName: settings.thSpeakerName,
            contextHistory: turnsRef.current.slice(-4).map((t) => ({
              speaker: t.speaker,
              originalText: t.originalText,
              translatedText: t.translatedText,
              ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
            })),
            speakerMemory: speakerMemoryRef.current,
            includeAudio: autoPlayAudioRef.current,
            ambientNoisy: recorderRef.current.getIsAmbientNoisy?.() ?? false,
            proMode: useProHttpMode,
          },
          controller.signal
        )
          .then(async (res) => {
            if (rescueAbortRef.current === controller) {
              rescueAbortRef.current = null;
            }
            if (
              !isMountedRef.current ||
              clearGenRef.current !== myClearGen ||
              rescueGenRef.current !== myRescueGen ||
              controller.signal.aborted
            ) {
              if (isMountedRef.current && rescueGenRef.current === myRescueGen) {
                setIsTranslating(false);
              }
              return;
            }
            setIsTranslating(false);
            const cleanOriginal = cleanLiveTranscript(res.transcript);
            if (!cleanOriginal || !res.translation.trim()) {
              setErrorMessage("Didn't catch any speech. Tap and speak clearly.");
              return;
            }
            const audioDataUrl = res.audioBase64
              ? `data:${res.audioMimeType || 'audio/wav'};base64,${res.audioBase64}`
              : undefined;
            const rescueId = `voice-${Date.now()}-${Math.random()
              .toString(36)
              .slice(2, 6)}`;
            const effectiveSource = res.detectedSourceLang || sourceLang;
            const effectiveTarget = res.targetLang || targetLang;

            setTurns((prev) =>
              trimOldTurnAudioDataUrls([
                ...prev,
                {
                  id: rescueId,
                  speaker: effectiveSource,
                  sourceLang: effectiveSource,
                  targetLang: effectiveTarget,
                  originalText: cleanOriginal,
                  translatedText: res.translation,
                  phonetic: res.phonetic,
                  alternatives: res.alternatives,
                  tone,
                  timestamp: Date.now(),
                  audioDataUrl,
                  isGatheringTurn: Boolean(settings.gatheringMode),
                },
              ])
            );

            if (autoPlayAudioRef.current && audioDataUrl) {
              const cacheKey = `${res.translation}|${effectiveTarget}|${tone}|${speakerGender}|normal`;
              audioCacheRef.current.set(cacheKey, audioDataUrl);
              const mySpeakId = ++speakReqIdRef.current;
              setSpeakingKey(`${effectiveTarget}:normal`);
              try {
                if (recorderRef.current.isStreamingLive) {
                  recorderRef.current.stopLiveStream();
                }
                if (speakReqIdRef.current === mySpeakId) {
                  await recorderRef.current.playAudioDataUrl(audioDataUrl);
                }
              } catch {
                // Non-blocking: rescued text is already displayed
              } finally {
                if (isMountedRef.current && speakReqIdRef.current === mySpeakId) {
                  setSpeakingKey(null);
                }
              }
            }
          })
          .catch((err) => {
            if (rescueAbortRef.current === controller) {
              rescueAbortRef.current = null;
            }
            if (
              !isMountedRef.current ||
              rescueGenRef.current !== myRescueGen ||
              controller.signal.aborted ||
              (err instanceof Error && err.name === 'AbortError')
            ) {
              return;
            }
            setIsTranslating(false);
            setErrorMessage(
              err instanceof Error && err.message
                ? err.message
                : "Didn't catch any speech. Tap and speak clearly."
            );
          });
      };

      if (
        usableIn &&
        !isForeignOrNoiseHallucination(usableIn, partnerLanguage)
      ) {
        const resolvedLangs = resolveLiveTurnLanguages(
          activeSpeakerTarget,
          usableIn,
          '',
          partnerLanguage
        );
        const fallbackGender =
          resolvedLangs.sourceLang === 'th'
            ? settings.thSpeakerGender
            : settings.enSpeakerGender;

        const myClearGen = clearGenRef.current;
        const myRescueGen = ++rescueGenRef.current;
        rescueAbortRef.current?.abort();
        const controller = new AbortController();
        rescueAbortRef.current = controller;
        setIsTranslating(true);
        translateText(
          {
            text: usableIn,
            sourceLang: resolvedLangs.sourceLang,
            targetLang: resolvedLangs.targetLang,
            partnerLanguage,
            tone,
            speakerGender: fallbackGender,
            contextHistory: turnsRef.current.slice(-4).map((t) => ({
              speaker: t.speaker,
              originalText: t.originalText,
              translatedText: t.translatedText,
              ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
            })),
            speakerMemory: speakerMemoryRef.current,
            proMode: useProHttpMode,
          },
          controller.signal
        )
          .then(async (res) => {
            if (
              !isMountedRef.current ||
              clearGenRef.current !== myClearGen ||
              rescueGenRef.current !== myRescueGen ||
              controller.signal.aborted
            ) {
              if (rescueAbortRef.current === controller) {
                rescueAbortRef.current = null;
              }
              if (isMountedRef.current && rescueGenRef.current === myRescueGen) {
                setIsTranslating(false);
              }
              return;
            }
            setIsTranslating(false);
            const rescueId = `live-${Date.now()}-${Math.random()
              .toString(36)
              .slice(2, 6)}`;
            // Always discard rejected live turnAudioDataUrl — it belongs to rejected/empty
            // live output, never to the newly re-translated text.
            let rescueAudioUrl: string | undefined = undefined;

            setTurns((prev) =>
              trimOldTurnAudioDataUrls([
                ...prev,
                {
                  id: rescueId,
                  speaker: resolvedLangs.sourceLang,
                  sourceLang: resolvedLangs.sourceLang,
                  targetLang: resolvedLangs.targetLang,
                  originalText: usableIn,
                  translatedText: res.translation,
                  phonetic: res.phonetic,
                  alternatives: res.alternatives,
                  tone,
                  timestamp: Date.now(),
                  audioDataUrl: rescueAudioUrl,
                  isGatheringTurn: Boolean(settings.gatheringMode),
                },
              ])
            );

            if (autoPlayAudioRef.current && res.translation) {
              const cacheKey = `${res.translation}|${resolvedLangs.targetLang}|${tone}|${fallbackGender}|normal`;
              const mySpeakId = ++speakReqIdRef.current;
              setSpeakingKey(`${resolvedLangs.targetLang}:normal`);
              try {
                let dataUrl = audioCacheRef.current.get(cacheKey);
                if (!dataUrl) {
                  dataUrl = await fetchSpeechAudio(
                    {
                      text: res.translation,
                      targetLang: resolvedLangs.targetLang,
                      tone,
                      voiceGender: fallbackGender,
                      slow: false,
                    },
                    controller.signal
                  );
                  audioCacheRef.current.set(cacheKey, dataUrl);
                }
                rescueAudioUrl = dataUrl;
                if (
                  !isMountedRef.current ||
                  clearGenRef.current !== myClearGen ||
                  rescueGenRef.current !== myRescueGen ||
                  controller.signal.aborted
                ) {
                  return;
                }
                setTurns((prev) =>
                  trimOldTurnAudioDataUrls(
                    prev.map((item) =>
                      item.id === rescueId
                        ? { ...item, audioDataUrl: rescueAudioUrl }
                        : item
                    )
                  )
                );
                if (
                  autoPlayAudioRef.current &&
                  speakReqIdRef.current === mySpeakId
                ) {
                  if (recorderRef.current.isStreamingLive) {
                    recorderRef.current.stopLiveStream();
                  }
                  await recorderRef.current.playAudioDataUrl(rescueAudioUrl);
                }
              } catch {
                // Non-blocking: rescued text is already displayed
              } finally {
                if (rescueAbortRef.current === controller) {
                  rescueAbortRef.current = null;
                }
                if (isMountedRef.current && speakReqIdRef.current === mySpeakId) {
                  setSpeakingKey(null);
                }
              }
            } else if (rescueAbortRef.current === controller) {
              rescueAbortRef.current = null;
            }
          })
          .catch((err) => {
            if (rescueAbortRef.current === controller) {
              rescueAbortRef.current = null;
            }
            if (
              !isMountedRef.current ||
              rescueGenRef.current !== myRescueGen ||
              controller.signal.aborted ||
              (err instanceof Error && err.name === 'AbortError')
            ) {
              return;
            }
            setIsTranslating(false);
            runVoiceTurnAudioRescue();
          });
        return;
      }

      // Seamless HTTP /api/voice-turn rescue using the browser-captured 16kHz WAV whenever
      // the live WebSocket hiccuped, timed out, or missed a short spoken word.
      runVoiceTurnAudioRescue();
    },
    [
      partnerLanguage,
      settings.enSpeakerGender,
      settings.enSpeakerName,
      settings.gatheringMode,
      settings.thSpeakerGender,
      settings.thSpeakerName,
      tone,
      useProHttpMode,
    ]
  );

  const handleLiveStreamUpdate = useCallback(
    (update: LiveStreamUpdate) => {
      if (update.gatheringSpeaker) {
        const incoming = update.gatheringSpeaker;
        setGatheringSpeakers((prev) => {
          const idx = prev.findIndex((s) => s.speakerId === incoming.speakerId);
          if (idx === -1) {
            return [...prev, incoming];
          }
          const next = [...prev];
          next[idx] = incoming;
          return next;
        });
      }

      const turnId =
        typeof update.turnId === 'number' && Number.isFinite(update.turnId)
          ? update.turnId
          : 0;

      if (update.error) {
        clearAutoPreviewTimer();
        const drained = liveTurnBufferRef.current.drainAll();
        const combinedIn = drained.map((t) => t.input).join(' ').trim();
        const combinedOut = drained.map((t) => t.output).join(' ').trim();
        const activeSpeakerTarget = liveSpeakerRef.current;
        setLiveTranscript(null);
        setLiveTranscripts([]);
        setActiveGatheringTurns([]);
        setGatheringSpeakers([]);
        if (activeSpeakerTarget === 'auto') {
          for (const item of drained) {
            if (item.output.trim()) {
              commitBufferedLiveTurn(
                item.input,
                item.output,
                activeSpeakerTarget,
                undefined,
                item.sourceLang && item.targetLang
                  ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
                  : undefined,
                pickTurnCommitMeta(item)
              );
            }
          }
          setErrorMessage(update.error);
          return;
        }
        if (
          combinedIn ||
          combinedOut ||
          canRescueManualTurnWithAudio({
            speaker: activeSpeakerTarget,
            inputAudioBase64: update.inputAudioBase64,
          })
        ) {
          const singleDrained = drained.length === 1 ? drained[0] : undefined;
          const committed = commitBufferedLiveTurn(
            combinedIn,
            combinedOut,
            activeSpeakerTarget,
            update.turnAudioDataUrl,
            undefined,
            pickTurnCommitMeta(singleDrained)
          );
          if (!committed) {
            rescueDroppedLiveTurn(
              combinedIn,
              combinedOut,
              activeSpeakerTarget,
              update.inputAudioBase64,
              update.inputAudioMimeType
            );
          }
          return;
        }
        setErrorMessage(update.error);
        return;
      }
      if (update.closed) {
        if (update.discarded) {
          clearLiveBuffers();
          setGatheringSpeakers([]);
          return;
        }
        clearAutoPreviewTimer();
        const drained = liveTurnBufferRef.current.drainAll();
        const activeSpeakerTarget = liveSpeakerRef.current;
        setLiveTranscript(null);
        setLiveTranscripts([]);
        setActiveGatheringTurns([]);
        setGatheringSpeakers([]);
        let anyCommitted = false;
        const rescueInputs: string[] = [];
        const rescueOutputs: string[] = [];
        for (const item of drained) {
          if (item.input.trim() || item.output.trim()) {
            const committed = commitBufferedLiveTurn(
              item.input,
              item.output,
              activeSpeakerTarget,
              undefined,
              item.sourceLang && item.targetLang
                ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
                : undefined,
              pickTurnCommitMeta(item)
            );
            if (committed) {
              anyCommitted = true;
            } else if (activeSpeakerTarget !== 'auto') {
              if (item.input.trim()) rescueInputs.push(item.input.trim());
              if (item.output.trim()) rescueOutputs.push(item.output.trim());
            }
          }
        }
        if (
          !anyCommitted &&
          activeSpeakerTarget !== 'auto' &&
          (rescueInputs.length > 0 ||
            rescueOutputs.length > 0 ||
            canRescueManualTurnWithAudio({
              speaker: activeSpeakerTarget,
              inputAudioBase64: update.inputAudioBase64,
            }))
        ) {
          rescueDroppedLiveTurn(
            rescueInputs.join(' '),
            rescueOutputs.join(' '),
            activeSpeakerTarget,
            update.inputAudioBase64,
            update.inputAudioMimeType
          );
        }
        return;
      }
      if (update.reconnecting) {
        clearAutoPreviewTimer();
        // Preserve any in-flight turn that already received translated output before clearing
        // the live buffer for the fresh WebSocket session.
        const drained = liveTurnBufferRef.current.drainAll();
        const activeSpeakerTarget = liveSpeakerRef.current;
        for (const item of drained) {
          if (item.output.trim()) {
            commitBufferedLiveTurn(
              item.input,
              item.output,
              activeSpeakerTarget,
              undefined,
              item.sourceLang && item.targetLang
                ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
                : undefined,
              pickTurnCommitMeta(item)
            );
          }
        }
        setLiveTranscript({ input: '', output: '' });
        setLiveTranscripts([]);
        setActiveGatheringTurns([]);
        setGatheringSpeakers([]);
        return;
      }
      if (update.interrupted) {
        clearAutoPreviewTimer(turnId);
        const stillStreaming =
          !update.streamStopped && recorderRef.current.isStreamingLive;
        liveTurnBufferRef.current.interruptTurn(
          update.turnId,
          liveSpeakerRef.current === 'auto' || !stillStreaming
        );
        syncLivePreviewState(stillStreaming);
        return;
      }
      if (update.turnProgress) {
        if (liveSpeakerRef.current === 'auto') {
          const refreshPreviewExpiry = (targetTurnId: number) => {
            clearAutoPreviewTimer(targetTurnId);
            const timerId = window.setTimeout(() => {
              autoPreviewTimersRef.current.delete(targetTurnId);
              if (
                liveSpeakerRef.current === 'auto' &&
                liveTurnBufferRef.current.expireStaleInputOnly(targetTurnId)
              ) {
                syncLivePreviewState(true);
              }
            }, 24_000);
            autoPreviewTimersRef.current.set(targetTurnId, timerId);
          };
          if (turnId === 0) {
            for (const active of liveTurnBufferRef.current.getActiveTurns()) {
              if (
                (active.input.trim() || active.provisionalInput?.trim()) &&
                !active.output.trim()
              ) {
                refreshPreviewExpiry(active.turnId);
              }
            }
          } else {
            const currentTurn = liveTurnBufferRef.current.getTurn(turnId);
            if (
              currentTurn &&
              (currentTurn.input.trim() || currentTurn.provisionalInput?.trim()) &&
              !currentTurn.output.trim()
            ) {
              refreshPreviewExpiry(turnId);
            }
          }
        }
        return;
      }
      const updateLangHint =
        update.sourceLang && update.targetLang
          ? { sourceLang: update.sourceLang, targetLang: update.targetLang }
          : undefined;
      const nowMs = Date.now();
      const hasSpeakerMeta =
        update.speakerId !== undefined ||
        update.speakerLabel !== undefined ||
        update.speakerColorIndex !== undefined ||
        update.speakerVoiceStatus !== undefined;
      const hasInputMeta =
        update.avgConfidence !== undefined ||
        update.uncertainSpans !== undefined ||
        update.speakingRateWpm !== undefined ||
        hasSpeakerMeta;

      if (update.provisionalInput !== undefined) {
        liveTurnBufferRef.current.setProvisionalInput(
          turnId,
          update.provisionalInput,
          updateLangHint,
          nowMs
        );
      }
      if (update.inputTranscript) {
        liveTurnBufferRef.current.appendInput(
          update.inputTranscript,
          turnId,
          nowMs,
          updateLangHint
        );
      } else if (hasInputMeta && updateLangHint) {
        liveTurnBufferRef.current.appendInput(
          '',
          turnId,
          nowMs,
          updateLangHint
        );
      }
      if (hasInputMeta) {
        liveTurnBufferRef.current.setInputMetadata(
          turnId,
          {
            ...(update.avgConfidence !== undefined
              ? { avgConfidence: update.avgConfidence }
              : {}),
            ...(update.uncertainSpans !== undefined
              ? { uncertainSpans: update.uncertainSpans }
              : {}),
            ...(update.speakingRateWpm !== undefined
              ? { speakingRateWpm: update.speakingRateWpm }
              : {}),
            ...(update.speakerId !== undefined
              ? { speakerId: update.speakerId }
              : {}),
            ...(update.speakerLabel !== undefined
              ? { speakerLabel: update.speakerLabel }
              : {}),
            ...(update.speakerColorIndex !== undefined
              ? { speakerColorIndex: update.speakerColorIndex }
              : {}),
            ...(update.speakerVoiceStatus !== undefined
              ? { speakerVoiceStatus: update.speakerVoiceStatus }
              : {}),
          },
          nowMs
        );
      }
      if (update.outputTranscript) {
        clearAutoPreviewTimer(turnId);
        if (update.replaceOutputTranscript) {
          liveTurnBufferRef.current.replaceOutput(
            update.outputTranscript,
            turnId,
            nowMs,
            updateLangHint
          );
        } else {
          liveTurnBufferRef.current.appendOutput(
            update.outputTranscript,
            turnId,
            nowMs,
            updateLangHint
          );
        }
      }
      if (
        update.provisionalInput !== undefined ||
        update.inputTranscript ||
        update.outputTranscript ||
        hasInputMeta
      ) {
        syncLivePreviewState(true);

        // In Auto Live, arm a per-turn stale preview timer at 24s (strictly ABOVE the
        // 20s upstream stall watchdog and aligned with useLiveVoiceSession's 25s prune,
        // refreshed by server `turnProgress` frames) so slow turns never lose originalText.
        const currentTurn = liveTurnBufferRef.current.getTurn(turnId);
        if (
          liveSpeakerRef.current === 'auto' &&
          currentTurn &&
          (currentTurn.input.trim() || currentTurn.provisionalInput?.trim()) &&
          !currentTurn.output.trim()
        ) {
          clearAutoPreviewTimer(turnId);
          const timerId = window.setTimeout(() => {
            autoPreviewTimersRef.current.delete(turnId);
            if (
              liveSpeakerRef.current === 'auto' &&
              liveTurnBufferRef.current.expireStaleInputOnly(turnId)
            ) {
              syncLivePreviewState(true);
            }
          }, 24_000);
          autoPreviewTimersRef.current.set(turnId, timerId);
        }
      }
      if (update.turnComplete) {
        clearAutoPreviewTimer(
          typeof update.turnId === 'number' ? update.turnId : undefined
        );
        const activeSpeakerTarget = liveSpeakerRef.current;

        if (update.empty && activeSpeakerTarget === 'auto') {
          liveTurnBufferRef.current.discardTurn(turnId);
          syncLivePreviewState(true);
          return;
        }

        const completed = liveTurnBufferRef.current.completeTurnOrDrain(
          update.turnId,
          activeSpeakerTarget !== 'auto'
        );
        const inText = completed.input;
        const outText = completed.output;
        syncLivePreviewState(activeSpeakerTarget === 'auto');

        // Final safety net in Auto Live: if an external Bluetooth/loudspeaker bled
        // our own previous spoken translation back into the mic, drop the echo silently.
        // (Full-duplex sessions already filtered echo server-side.)
        if (
          activeSpeakerTarget === 'auto' &&
          lastLiveOutputRef.current &&
          !update.echoFiltered
        ) {
          const cleanedIn = cleanLiveTranscript(inText);
          const elapsedMs = Date.now() - lastLiveOutputRef.current.endedAt;
          if (
            cleanedIn &&
            isLikelyPlaybackEcho(
              cleanedIn,
              lastLiveOutputRef.current.text,
              elapsedMs
            )
          ) {
            return;
          }
        }

        const resolvedLangHint =
          update.sourceLang && update.targetLang
            ? { sourceLang: update.sourceLang, targetLang: update.targetLang }
            : completed.sourceLang && completed.targetLang
            ? { sourceLang: completed.sourceLang, targetLang: completed.targetLang }
            : undefined;
        const turnUncertainSpans =
          update.uncertainSpans ?? completed.uncertainSpans;
        const turnAvgConfidence =
          update.avgConfidence ?? completed.avgConfidence;
        const turnSpeakerId = update.speakerId ?? completed.speakerId;
        const turnSpeakerLabel = update.speakerLabel ?? completed.speakerLabel;
        const turnSpeakerColorIndex =
          update.speakerColorIndex ?? completed.speakerColorIndex;
        const turnSpeakerVoiceStatus =
          update.speakerVoiceStatus ?? completed.speakerVoiceStatus;

        const committed = commitBufferedLiveTurn(
          inText,
          outText,
          activeSpeakerTarget,
          update.turnAudioDataUrl,
          resolvedLangHint,
          {
            uncertainSpans: turnUncertainSpans,
            avgConfidence: turnAvgConfidence,
            speakerId: turnSpeakerId,
            speakerLabel: turnSpeakerLabel,
            speakerColorIndex: turnSpeakerColorIndex,
            speakerVoiceStatus: turnSpeakerVoiceStatus,
          }
        );
        if (!committed) {
          rescueDroppedLiveTurn(
            inText,
            outText,
            activeSpeakerTarget,
            update.inputAudioBase64,
            update.inputAudioMimeType
          );
        }
      }
    },
    [
      clearAutoPreviewTimer,
      clearLiveBuffers,
      commitBufferedLiveTurn,
      rescueDroppedLiveTurn,
      syncLivePreviewState,
    ]
  );

  // Always invoke the latest handleLiveStreamUpdate so mid-session tone/settings changes
  // immediately apply to committed turns and phonetic enrichment instead of staying stale.
  const handleLiveStreamUpdateRef = useRef(handleLiveStreamUpdate);
  handleLiveStreamUpdateRef.current = handleLiveStreamUpdate;

  const handleInterruptLive = useCallback(() => {
    const rec = recorderRef.current;
    if (liveSpeakerRef.current !== 'auto') {
      const drained = liveTurnBufferRef.current.drainAll();
      const combinedIn = drained.map((t) => t.input).join(' ').trim();
      const combinedOut = drained.map((t) => t.output).join(' ').trim();
      if (combinedOut) {
        const singleDrained = drained.length === 1 ? drained[0] : undefined;
        // Commit the buffered manual translation before tearing down early playback
        // (omit turnAudioDataUrl so a truncated replay WAV is never cached).
        commitBufferedLiveTurn(
          combinedIn,
          combinedOut,
          liveSpeakerRef.current,
          undefined,
          undefined,
          pickTurnCommitMeta(singleDrained)
        );
      }
      clearLiveBuffers();
    }
    rec.interruptLivePlayback();
  }, [clearLiveBuffers, commitBufferedLiveTurn]);

  const handleSwitchToTapToSpeak = useCallback(() => {
    const rec = recorderRef.current;
    if (rec.isStreamingLive) {
      rec.stopLiveStream();
      for (const item of liveTurnBufferRef.current.drainAll()) {
        if (item.output.trim()) {
          commitBufferedLiveTurn(
            item.input,
            item.output,
            liveSpeakerRef.current,
            undefined,
            item.sourceLang && item.targetLang
              ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
              : undefined,
            pickTurnCommitMeta(item)
          );
        }
      }
      clearLiveBuffers();
    }
    setGatheringSpeakers([]);
    setErrorMessage(null);
  }, [clearLiveBuffers, commitBufferedLiveTurn]);

  const handleSpeakerMicPress = useCallback(
    async (speaker: ActiveMicTarget) => {
      const rec = recorderRef.current;
      // Cancel any stale in-flight dropped-turn rescue or text translation so its late
      // response can never kill the newly started live stream or play outdated audio.
      rescueGenRef.current += 1;
      rescueAbortRef.current?.abort();
      rescueAbortRef.current = null;
      textTurnAbortRef.current?.abort();
      textTurnAbortRef.current = null;
      setIsTranslating(false);
      speakReqIdRef.current += 1;
      setSpeakingKey(null);
      setErrorMessage(null);

      if (rec.isStreamingLive) {
        if (speaker === 'auto' || rec.activeSpeaker === 'auto') {
          rec.stopLiveStream();
          for (const item of liveTurnBufferRef.current.drainAll()) {
            commitBufferedLiveTurn(
              item.input,
              item.output,
              liveSpeakerRef.current,
              undefined,
              item.sourceLang && item.targetLang
                ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
                : undefined,
              pickTurnCommitMeta(item)
            );
          }
          clearLiveBuffers();
          setGatheringSpeakers([]);
          return;
        }
        if (rec.liveState === 'translating') {
          return;
        }
        if (rec.liveState === 'speaking') {
          // 1-tap interrupt-and-reply: commit/clear the current playback and start the new turn right away.
          handleInterruptLive();
        } else {
          rec.finishLiveTurn();
          return;
        }
      }

      const isGathering = Boolean(settings.gatheringMode);
      const isManualTurn = speaker !== 'auto';
      const direction: LiveDirection =
        speaker === 'en'
          ? 'en-to-th'
          : speaker === 'et'
          ? 'et-to-th'
          : speaker === 'th'
          ? partnerLanguage === 'et'
            ? 'th-to-et'
            : 'th-to-en'
          : 'auto';

      const recentContext = turnsRef.current.slice(-6).map((t) => ({
        speaker: t.speaker,
        originalText: t.originalText,
        translatedText: t.translatedText,
        ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
      }));

      liveSpeakerRef.current = speaker;
      liveTurnBufferRef.current.clear();
      setLiveTranscript({ input: '', output: '' });
      setLiveTranscripts([]);
      setActiveGatheringTurns([]);
      if (isGathering) {
        setGatheringSpeakers([]);
      }

      try {
        await rec.startLiveStream(
          {
            speaker,
            direction,
            partnerLang: partnerLanguage,
            turnMode: isManualTurn ? 'manual' : 'auto',
            liveModel: effectiveLiveModel,
            liveTts: effectiveLiveTts,
            liveStt: effectiveLiveStt,
            tone,
            enSpeakerGender: settings.enSpeakerGender,
            thSpeakerGender: settings.thSpeakerGender,
            enSpeakerName: settings.enSpeakerName,
            thSpeakerName: settings.thSpeakerName,
            getSpeakerNames: () => speakerNamesRef.current,
            muteVoiceOutput: !autoPlayAudioRef.current,
            recentContext,
            getRecentContext: () =>
              turnsRef.current.slice(-6).map((t) => ({
                speaker: t.speaker,
                originalText: t.originalText,
                translatedText: t.translatedText,
                ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
              })),
            speakerMemory: speakerMemoryRef.current,
            getSpeakerMemory: () => speakerMemoryRef.current,
            scenePreset: settings.scenePreset,
            sessionGlossary: settings.sessionGlossary,
            pausePacing: settings.pausePacing,
            simultaneousSpeech: settings.simultaneousSpeech === true,
            ...(Object.keys(serverDevOverridesRef.current).length > 0
              ? { devConfig: serverDevOverridesRef.current }
              : {}),
            ...(isGathering
              ? {
                  gatheringMode: true,
                  gatheringAutoClone:
                    !isManualTurn && settings.gatheringAutoClone !== false,
                }
              : {}),
          },
          (update) => handleLiveStreamUpdateRef.current(update)
        );
      } catch (err) {
        if (!isMountedRef.current) return;
        setErrorMessage(formatMicStartErrorMessage(err));
        setLiveTranscript(null);
        setLiveTranscripts([]);
        setActiveGatheringTurns([]);
      }
    },
    [
      clearLiveBuffers,
      commitBufferedLiveTurn,
      effectiveLiveModel,
      effectiveLiveTts,
      effectiveLiveStt,
      handleInterruptLive,
      partnerLanguage,
      settings.enSpeakerGender,
      settings.enSpeakerName,
      settings.gatheringAutoClone,
      settings.gatheringMode,
      settings.pausePacing,
      settings.scenePreset,
      settings.sessionGlossary,
      settings.simultaneousSpeech,
      settings.thSpeakerGender,
      settings.thSpeakerName,
      tone,
    ]
  );

  const handleRestartLiveSession = useCallback(async () => {
    const rec = recorderRef.current;
    if (!rec.isStreamingLive) return;
    const targetSpeaker: ActiveMicTarget =
      rec.activeSpeaker ?? liveSpeakerRef.current ?? 'auto';

    // Commit any in-flight translated turns before restarting the WebSocket + mic stream
    for (const item of liveTurnBufferRef.current.drainAll()) {
      if (item.output.trim()) {
        commitBufferedLiveTurn(
          item.input,
          item.output,
          liveSpeakerRef.current,
          undefined,
          item.sourceLang && item.targetLang
            ? { sourceLang: item.sourceLang, targetLang: item.targetLang }
            : undefined,
          pickTurnCommitMeta(item)
        );
      }
    }
    clearLiveBuffers();
    setErrorMessage(null);

    const isGathering = Boolean(settings.gatheringMode);
    const isManualTurn = targetSpeaker !== 'auto';
    const direction: LiveDirection =
      targetSpeaker === 'en'
        ? 'en-to-th'
        : targetSpeaker === 'et'
        ? 'et-to-th'
        : targetSpeaker === 'th'
        ? partnerLanguage === 'et'
          ? 'th-to-et'
          : 'th-to-en'
        : 'auto';

    const recentContext = turnsRef.current.slice(-6).map((t) => ({
      speaker: t.speaker,
      originalText: t.originalText,
      translatedText: t.translatedText,
      ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
    }));

    liveSpeakerRef.current = targetSpeaker;
    liveTurnBufferRef.current.clear();
    setLiveTranscript({ input: '', output: '' });
    setLiveTranscripts([]);
    setActiveGatheringTurns([]);
    if (isGathering) {
      setGatheringSpeakers([]);
    }

    try {
      await rec.startLiveStream(
        {
          speaker: targetSpeaker,
          direction,
          partnerLang: partnerLanguage,
          turnMode: isManualTurn ? 'manual' : 'auto',
          liveModel: effectiveLiveModel,
          liveTts: effectiveLiveTts,
          liveStt: effectiveLiveStt,
          tone,
          enSpeakerGender: settings.enSpeakerGender,
          thSpeakerGender: settings.thSpeakerGender,
          enSpeakerName: settings.enSpeakerName,
          thSpeakerName: settings.thSpeakerName,
          getSpeakerNames: () => speakerNamesRef.current,
          muteVoiceOutput: !autoPlayAudioRef.current,
          recentContext,
          getRecentContext: () =>
            turnsRef.current.slice(-6).map((t) => ({
              speaker: t.speaker,
              originalText: t.originalText,
              translatedText: t.translatedText,
              ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
            })),
          speakerMemory: speakerMemoryRef.current,
          getSpeakerMemory: () => speakerMemoryRef.current,
          scenePreset: settings.scenePreset,
          sessionGlossary: settings.sessionGlossary,
          pausePacing: settings.pausePacing,
          simultaneousSpeech: settings.simultaneousSpeech === true,
          ...(Object.keys(serverDevOverridesRef.current).length > 0
            ? { devConfig: serverDevOverridesRef.current }
            : {}),
          ...(isGathering
            ? {
                gatheringMode: true,
                gatheringAutoClone:
                  !isManualTurn && settings.gatheringAutoClone !== false,
              }
            : {}),
        },
        (update) => handleLiveStreamUpdateRef.current(update)
      );
    } catch (err) {
      if (!isMountedRef.current) return;
      setErrorMessage(formatMicStartErrorMessage(err));
      setLiveTranscript(null);
      setLiveTranscripts([]);
      setActiveGatheringTurns([]);
    }
  }, [
    clearLiveBuffers,
    commitBufferedLiveTurn,
    effectiveLiveModel,
    effectiveLiveTts,
    effectiveLiveStt,
    partnerLanguage,
    settings.enSpeakerGender,
    settings.enSpeakerName,
    settings.gatheringAutoClone,
    settings.gatheringMode,
    settings.pausePacing,
    settings.scenePreset,
    settings.sessionGlossary,
    settings.simultaneousSpeech,
    settings.thSpeakerGender,
    settings.thSpeakerName,
    tone,
  ]);

  const handleUpdateGatheringSpeaker = useCallback(
    (update: GatheringSpeakerUpdateInput) => {
      const sanitized = sanitizeGatheringSpeakerUpdateFrame(update);
      if (!sanitized) return;

      const existingIdx = gatheringSpeakersRef.current.findIndex(
        (s) => s.speakerId === sanitized.speakerId
      );
      const fallbackDefaultLabel =
        existingIdx >= 0 ? `Speaker ${existingIdx + 1}` : undefined;

      setGatheringSpeakers((prev) =>
        prev.map((speaker, idx) => {
          if (speaker.speakerId !== sanitized.speakerId) return speaker;
          const { customName: _prevCustom, ...rest } = speaker;
          const nextCustomName =
            sanitized.customName !== undefined
              ? sanitized.customName || undefined
              : speaker.customName;
          const nextLabel =
            sanitized.customName !== undefined
              ? sanitized.customName || `Speaker ${idx + 1}`
              : speaker.label;
          return {
            ...rest,
            label: nextLabel,
            ...(nextCustomName ? { customName: nextCustomName } : {}),
            ...(sanitized.gender ? { gender: sanitized.gender } : {}),
          };
        })
      );

      if (sanitized.customName !== undefined) {
        setTurns((prev) => {
          let changed = false;
          const next = prev.map((item) => {
            if (item.speakerId !== sanitized.speakerId) return item;
            const nextLabel =
              sanitized.customName || fallbackDefaultLabel || item.speakerLabel;
            if (nextLabel === item.speakerLabel) return item;
            changed = true;
            return { ...item, speakerLabel: nextLabel };
          });
          return changed ? next : prev;
        });
      }

      recorderRef.current.updateGatheringSpeaker(sanitized);
    },
    []
  );

  const handleCorrectTurn = useCallback(
    async (turnId: string, correctedOriginalText: string) => {
      const cleaned = correctedOriginalText.trim();
      if (!cleaned) return;
      const targetTurn = turnsRef.current.find((t) => t.id === turnId);
      if (!targetTurn || cleaned === targetTurn.originalText.trim()) return;

      // Cancel any older in-flight correction for this same turnId so rapid edits never apply out of order
      correctTurnAbortsRef.current.get(turnId)?.abort();
      const controller = new AbortController();
      correctTurnAbortsRef.current.set(turnId, controller);
      const myClearGen = clearGenRef.current;

      // Learn the narrowed misheard -> meant correction pair right away (using Thai-aware Intl.Segmenter)
      const pair = extractCorrectionPair(targetTurn.originalText, cleaned);
      let memoryForRequest = speakerMemoryRef.current;
      if (pair) {
        const correctionInput = {
          heard: pair.heard,
          meant: pair.meant,
          lang: targetTurn.sourceLang,
        };
        memoryForRequest = recordCorrection(memoryForRequest, correctionInput);
        speakerMemoryRef.current = memoryForRequest;
        prevLiveMemorySyncRef.current.speakerMemory = memoryForRequest;
        setSpeakerMemory(memoryForRequest);
        // Push learned correction immediately into the active Pro / Live session without disconnecting
        if (recorderRef.current.isStreamingLive) {
          recorderRef.current.updateLiveMemory({
            speakerMemory: memoryForRequest,
          });
        }
      }

      if (autoPlayAudioRef.current) {
        recorderRef.current.unlockAudio();
      }

      // Immediately update the original text on screen and clear stale uncertainty underlines
      setTurns((prev) =>
        prev.map((item) =>
          item.id === turnId
            ? {
                ...item,
                originalText: cleaned,
                audioDataUrl: undefined,
                uncertainSpans: undefined,
                avgConfidence: undefined,
              }
            : item
        )
      );

      const gatheringSpeaker = targetTurn.speakerId
        ? gatheringSpeakersRef.current.find(
            (s) => s.speakerId === targetTurn.speakerId
          )
        : undefined;
      const speakerGender =
        targetTurn.sourceLang === 'th'
          ? settings.thSpeakerGender
          : gatheringSpeaker?.gender ?? settings.enSpeakerGender;

      let audioReplayStarted = false;
      const releaseController = () => {
        if (correctTurnAbortsRef.current.get(turnId) === controller) {
          correctTurnAbortsRef.current.delete(turnId);
        }
      };

      try {
        const res = await translateText(
          {
            text: cleaned,
            sourceLang: targetTurn.sourceLang,
            targetLang: targetTurn.targetLang,
            partnerLanguage,
            tone: targetTurn.tone,
            speakerGender,
            contextHistory: turnsRef.current
              .filter((t) => t.id !== turnId)
              .slice(-4)
              .map((t) => ({
                speaker: t.speaker,
                originalText: t.originalText,
                translatedText: t.translatedText,
                ...(t.speakerLabel ? { speakerLabel: t.speakerLabel } : {}),
              })),
            speakerMemory: memoryForRequest,
            proMode: useProHttpMode,
          },
          controller.signal
        );

        if (
          !isMountedRef.current ||
          clearGenRef.current !== myClearGen ||
          controller.signal.aborted
        ) {
          return;
        }

        setTurns((prev) =>
          prev.map((item) =>
            item.id === turnId
              ? {
                  ...item,
                  originalText: cleaned,
                  translatedText: res.translation,
                  phonetic: res.phonetic,
                  alternatives: res.alternatives,
                  audioDataUrl: undefined,
                  uncertainSpans: undefined,
                  avgConfidence: undefined,
                }
              : item
          )
        );

        // Replay repaired audio when voice output is enabled (non-blocking so edit UI closes immediately)
        if (autoPlayAudioRef.current && res.translation) {
          audioReplayStarted = true;
          const cacheKey = `${res.translation}|${targetTurn.targetLang}|${targetTurn.tone}|${speakerGender}|normal`;
          const myReqId = ++speakReqIdRef.current;
          setSpeakingKey(`${targetTurn.targetLang}:normal`);
          void (async () => {
            try {
              let dataUrl = audioCacheRef.current.get(cacheKey);
              if (!dataUrl) {
                dataUrl = await fetchSpeechAudio(
                  {
                    text: res.translation,
                    targetLang: targetTurn.targetLang,
                    tone: targetTurn.tone,
                    voiceGender: speakerGender,
                    slow: false,
                  },
                  controller.signal
                );
                audioCacheRef.current.set(cacheKey, dataUrl);
              }
              if (
                !isMountedRef.current ||
                clearGenRef.current !== myClearGen ||
                controller.signal.aborted
              ) {
                return;
              }
              setTurns((prev) =>
                trimOldTurnAudioDataUrls(
                  prev.map((item) =>
                    item.id === turnId ? { ...item, audioDataUrl: dataUrl } : item
                  )
                )
              );
              if (autoPlayAudioRef.current && speakReqIdRef.current === myReqId) {
                const activeRec = recorderRef.current;
                if (
                  activeRec.isStreamingLive &&
                  activeRec.activeSpeaker === 'auto'
                ) {
                  activeRec.interruptLivePlayback();
                }
                await activeRec.playAudioDataUrl(dataUrl);
              }
            } catch {
              // Non-blocking: repaired translation text is already displayed
            } finally {
              releaseController();
              if (isMountedRef.current && speakReqIdRef.current === myReqId) {
                setSpeakingKey(null);
              }
            }
          })();
        }
      } catch (err) {
        if (!isMountedRef.current || controller.signal.aborted) return;
        // Keep the user's corrected original text even if re-translation fails offline,
        // and surface a clear status message so the user knows why the translation didn't update.
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Saved your correction, but could not refresh the translation.'
        );
      } finally {
        if (!audioReplayStarted) {
          releaseController();
        }
      }
    },
    [
      partnerLanguage,
      settings.enSpeakerGender,
      settings.thSpeakerGender,
      useProHttpMode,
    ]
  );

  const handleAddMemoryTerm = useCallback((term: string) => {
    setSpeakerMemory((prev) => addVocabularyTerm(prev, term));
  }, []);

  const handleRemoveMemoryItem = useCallback((target: MemoryRemovalTarget) => {
    setSpeakerMemory((prev) => removeMemoryItem(prev, target));
  }, []);

  const handleResetSpeakerMemory = useCallback(() => {
    setSpeakerMemory(createEmptySpeakerMemory());
  }, []);

  const handleCancelRecording = useCallback(() => {
    rescueGenRef.current += 1;
    rescueAbortRef.current?.abort();
    rescueAbortRef.current = null;
    speakReqIdRef.current += 1;
    textTurnAbortRef.current?.abort();
    textTurnAbortRef.current = null;
    const rec = recorderRef.current;
    rec.stopAudioPlayback();
    rec.stopLiveStream();
    setSpeakingKey(null);
    setIsTranslating(false);
    setErrorMessage(null);
    setGatheringSpeakers([]);
    clearLiveBuffers();
  }, [clearLiveBuffers]);

  const handleClearTurns = useCallback(() => {
    clearGenRef.current += 1;
    rescueGenRef.current += 1;
    rescueAbortRef.current?.abort();
    rescueAbortRef.current = null;
    speakReqIdRef.current += 1;
    textTurnAbortRef.current?.abort();
    textTurnAbortRef.current = null;
    const rec = recorderRef.current;
    rec.stopAudioPlayback();
    if (rec.isStreamingLive) {
      rec.stopLiveStream();
    }
    setSpeakingKey(null);
    setIsTranslating(false);
    setTurns([]);
    setGatheringSpeakers([]);
    clearLiveBuffers();
  }, [clearLiveBuffers]);

  // Clear stuck speaking or in-flight text translation states when the OS backgrounds/freezes the app
  // so returning to Face-to-Face always finds buttons responsive without force-quitting.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const handleBackground = () => {
      speakReqIdRef.current += 1;
      rescueGenRef.current += 1;
      setSpeakingKey(null);
      if (textTurnAbortRef.current) {
        textTurnAbortRef.current.abort();
        textTurnAbortRef.current = null;
      }
      if (rescueAbortRef.current) {
        rescueAbortRef.current.abort();
        rescueAbortRef.current = null;
      }
      setIsTranslating(false);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        handleBackground();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    document.addEventListener('freeze', handleBackground);
    window.addEventListener('pagehide', handleBackground);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      document.removeEventListener('freeze', handleBackground);
      window.removeEventListener('pagehide', handleBackground);
    };
  }, []);

  return useMemo(
    () => ({
      turns,
      speakerMemory,
      setSpeakerMemory,
      isTranslating,
      errorMessage,
      speakingKey,
      liveTranscript,
      liveTranscripts,
      gatheringSpeakers,
      activeGatheringTurns,
      liveDiagnostics: recorder.liveDiagnostics,
      isAudioUnlockNeeded: recorder.isAudioUnlockNeeded,
      dismissError,
      resetActiveCapture,
      handleSpeakText,
      handleSendTextTurn,
      handleInterruptLive,
      handleSwitchToTapToSpeak,
      handleSpeakerMicPress,
      handleRestartLiveSession,
      handleUpdateGatheringSpeaker,
      updateLiveDevConfig: recorder.updateLiveDevConfig,
      handleCorrectTurn,
      handleAddMemoryTerm,
      handleRemoveMemoryItem,
      handleResetSpeakerMemory,
      handleCancelRecording,
      handleClearTurns,
    }),
    [
      turns,
      speakerMemory,
      isTranslating,
      errorMessage,
      speakingKey,
      liveTranscript,
      liveTranscripts,
      gatheringSpeakers,
      activeGatheringTurns,
      recorder.liveDiagnostics,
      recorder.isAudioUnlockNeeded,
      dismissError,
      resetActiveCapture,
      handleSpeakText,
      handleSendTextTurn,
      handleInterruptLive,
      handleSwitchToTapToSpeak,
      handleSpeakerMicPress,
      handleRestartLiveSession,
      handleUpdateGatheringSpeaker,
      recorder.updateLiveDevConfig,
      handleCorrectTurn,
      handleAddMemoryTerm,
      handleRemoveMemoryItem,
      handleResetSpeakerMemory,
      handleCancelRecording,
      handleClearTurns,
    ]
  );
}
