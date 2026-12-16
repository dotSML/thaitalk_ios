import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type {
  LanguageCode,
  SpeakerGender,
  SpeakerMemory,
  UserSettings,
} from '../../types/translator';
import type {
  WalkieMemberStatus,
  WalkieMessage,
  WalkieRoom,
  WalkieRoomMember,
} from '../../types/walkie';
import {
  formatWalkieActionError,
  resolveWalkieLanguages,
  resolveWalkieTextDirection,
  shouldUseAutoLiveDirectionForWalkie,
} from '../../utils/walkieLogic';
import {
  cleanLiveTranscript,
  detectPrimaryLanguage,
  isForeignOrNoiseHallucination,
  prepareLiveTurnCommit,
  sanitizeLivePreviewInput,
} from '../../utils/translationLogic';
import { submitVoiceTurn, translateText } from '../../utils/api';
import type { LiveStreamUpdate, useVoiceRecorder } from '../useVoiceRecorder';

type VoiceRecorderHandle = ReturnType<typeof useVoiceRecorder>;

export interface CommitWalkieMessagePayload {
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  originalText: string;
  translatedText: string;
  phonetic?: string;
  inputMode: 'voice' | 'text';
  expectedRoomCode?: string;
}

interface UseWalkieVoiceOptions {
  recorderRef: MutableRefObject<VoiceRecorderHandle>;
  roomRef: MutableRefObject<WalkieRoom | null>;
  partnerMemberRef: MutableRefObject<WalkieRoomMember | null>;
  messagesRef: MutableRefObject<WalkieMessage[]>;
  speakerMemoryRef: MutableRefObject<SpeakerMemory>;
  settings: UserSettings;
  myLang: LanguageCode;
  myName: string;
  myGender: SpeakerGender;
  uiLocale: LanguageCode;
  isSending: boolean;
  setIsSending: (sending: boolean) => void;
  setErrorMessage: (msg: string | null) => void;
  commitWalkieMessage: (payload: CommitWalkieMessagePayload) => Promise<void>;
  upsertMyMember: (
    targetRoomCode: string,
    statusOverride?: WalkieMemberStatus
  ) => Promise<boolean>;
}

/**
 * Manages push-to-talk live voice capture, transcript preview buffering,
 * same-language echo rescue, and 16kHz WAV fallback submission for Walkie-Talkie rooms.
 */
export function useWalkieVoice({
  recorderRef,
  roomRef,
  partnerMemberRef,
  messagesRef,
  speakerMemoryRef,
  settings,
  myLang,
  myName,
  myGender,
  uiLocale,
  isSending,
  setIsSending,
  setErrorMessage,
  commitWalkieMessage,
  upsertMyMember,
}: UseWalkieVoiceOptions) {
  const [isWalkieListening, setIsWalkieListening] = useState(false);
  const [livePreview, setLivePreview] = useState<{
    original: string;
    translated: string;
  } | null>(null);

  const isWalkieListeningRef = useRef(false);
  const isFinishingWalkieRef = useRef(false);
  const liveInputRef = useRef('');
  const liveOutputRef = useRef('');
  const latestInputAudioBase64Ref = useRef<string | undefined>(undefined);
  const finishTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);
  const isSendingRef = useRef(isSending);
  isSendingRef.current = isSending;

  const clearFinishTimer = useCallback(() => {
    if (finishTimerRef.current !== null) {
      window.clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearFinishTimer();
    };
  }, [clearFinishTimer]);

  // If the user closes/backgrounds the app mid-Walkie voice turn or while finalizing,
  // reset local Walkie capture/sending flags so returning never leaves the mic button locked.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const handleBackground = () => {
      if (!isWalkieListeningRef.current && !isFinishingWalkieRef.current) {
        return;
      }
      clearFinishTimer();
      isFinishingWalkieRef.current = false;
      isWalkieListeningRef.current = false;
      liveInputRef.current = '';
      liveOutputRef.current = '';
      latestInputAudioBase64Ref.current = undefined;
      recorderRef.current.stopLiveStream();
      if (isMountedRef.current) {
        setIsWalkieListening(false);
        setIsSending(false);
        setLivePreview(null);
      }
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
  }, [clearFinishTimer, recorderRef, setIsSending]);

  const finalizeWalkieLiveTurn = useCallback(
    async (
      rawIn: string,
      rawOut: string,
      capturedInputAudioBase64?: string,
      isForcedTimeout = false
    ) => {
      const currentRoom = roomRef.current;
      if (!currentRoom) return;
      const targetRoomCode = currentRoom.roomCode;
      const partnerNonThai =
        partnerMemberRef.current && partnerMemberRef.current.lang !== 'th'
          ? partnerMemberRef.current.lang
          : currentRoom.partnerLanguage;

      const usableIn = cleanLiveTranscript(rawIn);
      const hasValidIn = Boolean(
        usableIn && !isForeignOrNoiseHallucination(usableIn, partnerNonThai)
      );
      const usableOut = cleanLiveTranscript(rawOut);
      const hasValidOut = Boolean(
        usableOut && !isForeignOrNoiseHallucination(usableOut, partnerNonThai)
      );

      // Detect actual spoken language from input script first so an outdated myLang toggle
      // (e.g. English-OS iPhone defaulting to EN when speaking Thai) never flips direction.
      const resolved = hasValidIn
        ? resolveWalkieTextDirection({
            text: usableIn,
            myLang,
            partnerNonThaiLang: partnerNonThai,
          })
        : shouldUseAutoLiveDirectionForWalkie(myLang, partnerMemberRef.current?.lang) &&
          hasValidOut
        ? {
            sourceLang:
              detectPrimaryLanguage(usableOut, partnerNonThai) === 'th'
                ? partnerNonThai
                : ('th' as LanguageCode),
            targetLang: detectPrimaryLanguage(usableOut, partnerNonThai),
          }
        : resolveWalkieLanguages(myLang, partnerNonThai);

      // When a failsafe timeout fires before `turnComplete`, `rawOut` may be truncated mid-stream.
      // Prefer re-translating the full transcript (or audio) cleanly rather than saving a partial sentence.
      const skipPossiblyTruncatedOutput =
        isForcedTimeout && (hasValidIn || Boolean(capturedInputAudioBase64));

      const prepared = skipPossiblyTruncatedOutput
        ? null
        : prepareLiveTurnCommit({
            speaker: resolved.sourceLang,
            rawIn,
            rawOut,
            partnerLang: partnerNonThai,
          });

      if (prepared) {
        await commitWalkieMessage({
          sourceLang: prepared.sourceLang,
          targetLang: prepared.targetLang,
          originalText: prepared.originalText,
          translatedText: prepared.translatedText,
          inputMode: 'voice',
          expectedRoomCode: targetRoomCode,
        });
        return;
      }

      // Rescue via text translation if Gemini Live returned a same-language echo or missed output
      const rescueText = hasValidIn
        ? usableIn
        : hasValidOut &&
          detectPrimaryLanguage(usableOut, partnerNonThai) === resolved.sourceLang
        ? usableOut
        : '';

      if (rescueText) {
        const rescueDirection = resolveWalkieTextDirection({
          text: rescueText,
          myLang,
          partnerNonThaiLang: partnerNonThai,
        });
        try {
          const translated = await translateText({
            text: rescueText,
            sourceLang: rescueDirection.sourceLang,
            targetLang: rescueDirection.targetLang,
            partnerLanguage: partnerNonThai,
            tone: currentRoom.tone,
            speakerGender:
              rescueDirection.sourceLang === 'th'
                ? settings.thSpeakerGender
                : myGender,
            contextHistory: messagesRef.current.slice(-4).map((m) => ({
              speaker: m.sourceLang,
              originalText: m.originalText,
              translatedText: m.translatedText,
            })),
            speakerMemory: speakerMemoryRef.current,
            proMode: false,
          });
          if (roomRef.current?.roomCode !== targetRoomCode) return;

          await commitWalkieMessage({
            sourceLang: rescueDirection.sourceLang,
            targetLang: rescueDirection.targetLang,
            originalText: rescueText,
            translatedText: translated.translation,
            phonetic: translated.phonetic,
            inputMode: 'voice',
            expectedRoomCode: targetRoomCode,
          });
          return;
        } catch (textRescueErr) {
          // If we also have the captured WAV audio, fall through to /api/voice-turn rescue
          if (!capturedInputAudioBase64) {
            throw textRescueErr;
          }
        }
      }

      // Audio rescue fallback: when Gemini Live misses short single-word utterances like "yes",
      // transcribe & translate the captured 16kHz WAV directly via dedicated /api/voice-turn.
      if (capturedInputAudioBase64) {
        if (roomRef.current?.roomCode !== targetRoomCode) return;
        const useAutoVoiceDirection = shouldUseAutoLiveDirectionForWalkie(
          myLang,
          partnerMemberRef.current?.lang
        );
        const defaultDirs = resolveWalkieLanguages(myLang, partnerNonThai);
        const voiceResult = await submitVoiceTurn({
          audioBase64: capturedInputAudioBase64,
          mimeType: 'audio/wav',
          sourceLang: useAutoVoiceDirection ? 'auto' : defaultDirs.sourceLang,
          targetLang: defaultDirs.targetLang,
          partnerLanguage: partnerNonThai,
          tone: currentRoom.tone,
          speakerGender:
            defaultDirs.sourceLang === 'th' ? settings.thSpeakerGender : myGender,
          enSpeakerName:
            myLang !== 'th'
              ? myName
              : partnerMemberRef.current?.displayName || settings.enSpeakerName,
          thSpeakerName:
            myLang === 'th'
              ? myName
              : partnerMemberRef.current?.displayName || settings.thSpeakerName,
          contextHistory: messagesRef.current.slice(-4).map((m) => ({
            speaker: m.sourceLang,
            originalText: m.originalText,
            translatedText: m.translatedText,
          })),
          speakerMemory: speakerMemoryRef.current,
          includeAudio: false,
          proMode: false,
        });
        if (roomRef.current?.roomCode !== targetRoomCode) return;

        const cleanTranscript = cleanLiveTranscript(voiceResult.transcript);
        if (cleanTranscript && voiceResult.translation.trim()) {
          await commitWalkieMessage({
            sourceLang: voiceResult.detectedSourceLang || defaultDirs.sourceLang,
            targetLang: voiceResult.targetLang || defaultDirs.targetLang,
            originalText: cleanTranscript,
            translatedText: voiceResult.translation,
            phonetic: voiceResult.phonetic,
            inputMode: 'voice',
            expectedRoomCode: targetRoomCode,
          });
          return;
        }
      }

      if (isMountedRef.current) {
        setErrorMessage(
          uiLocale === 'th'
            ? 'ไม่ได้ยินเสียงพูด กรุณากดค้างสักครู่แล้วพูดให้ชัดเจน'
            : uiLocale === 'et'
            ? 'Kõnet ei olnud kuulda. Hoia nuppu hetke all ja räägi selgelt.'
            : "Didn't catch any speech. Hold a moment and speak clearly."
        );
      }
    },
    [
      commitWalkieMessage,
      messagesRef,
      myGender,
      myLang,
      myName,
      partnerMemberRef,
      roomRef,
      setErrorMessage,
      settings.enSpeakerName,
      settings.thSpeakerGender,
      settings.thSpeakerName,
      speakerMemoryRef,
      uiLocale,
    ]
  );

  const flushCurrentLiveTurn = useCallback(
    (fallbackInputAudioBase64?: string, isForcedTimeout = false) => {
      clearFinishTimer();
      isFinishingWalkieRef.current = false;
      const currentRoom = roomRef.current;
      const inText = liveInputRef.current;
      const outText = liveOutputRef.current;
      const inputAudioBase64 =
        fallbackInputAudioBase64 || latestInputAudioBase64Ref.current;
      liveInputRef.current = '';
      liveOutputRef.current = '';
      latestInputAudioBase64Ref.current = undefined;
      isWalkieListeningRef.current = false;
      if (isMountedRef.current) {
        setIsWalkieListening(false);
        setLivePreview(null);
        setIsSending(true);
      }
      void finalizeWalkieLiveTurn(
        inText,
        outText,
        inputAudioBase64,
        isForcedTimeout
      )
        .catch((err) => {
          if (!isMountedRef.current) return;
          setErrorMessage(
            formatWalkieActionError(
              err,
              uiLocale === 'th'
                ? 'ส่งข้อความเสียงไม่สำเร็จ'
                : uiLocale === 'et'
                ? 'Häälsõnumi saatmine ebaõnnestus.'
                : 'Could not send voice message.'
            )
          );
        })
        .finally(() => {
          if (isMountedRef.current) {
            setIsSending(false);
          }
          if (currentRoom && roomRef.current?.roomCode === currentRoom.roomCode) {
            void upsertMyMember(currentRoom.roomCode, 'online');
          }
        });
    },
    [
      clearFinishTimer,
      finalizeWalkieLiveTurn,
      roomRef,
      setErrorMessage,
      setIsSending,
      uiLocale,
      upsertMyMember,
    ]
  );

  const armWalkieFinishTimer = useCallback(
    (hasStreamingOutput: boolean) => {
      clearFinishTimer();
      // Activity-refreshed safety fallback (9s initial finalize+open, 6.5s while streaming output):
      // prevents killing long translations mid-stream while still rescuing genuinely stalled sockets.
      const delayMs = hasStreamingOutput ? 6500 : 9000;
      finishTimerRef.current = window.setTimeout(() => {
        finishTimerRef.current = null;
        const latestRec = recorderRef.current;
        const rescuedWav =
          latestRec.getCapturedManualInputWavBase64() ||
          latestInputAudioBase64Ref.current;
        latestRec.stopLiveStream();
        flushCurrentLiveTurn(rescuedWav, true);
      }, delayMs);
    },
    [clearFinishTimer, flushCurrentLiveTurn, recorderRef]
  );

  const handleWalkieStreamUpdate = useCallback(
    (update: LiveStreamUpdate) => {
      if (!isMountedRef.current) return;
      const currentRoom = roomRef.current;
      const partnerNonThai =
        partnerMemberRef.current && partnerMemberRef.current.lang !== 'th'
          ? partnerMemberRef.current.lang
          : currentRoom?.partnerLanguage ?? settings.partnerLanguage;

      if (update.inputAudioBase64) {
        latestInputAudioBase64Ref.current = update.inputAudioBase64;
      }

      if (update.error) {
        clearFinishTimer();
        isFinishingWalkieRef.current = false;
        const rescuedAudio =
          update.inputAudioBase64 || latestInputAudioBase64Ref.current;
        if (
          liveInputRef.current.trim() ||
          liveOutputRef.current.trim() ||
          rescuedAudio
        ) {
          flushCurrentLiveTurn(rescuedAudio);
          return;
        }
        isWalkieListeningRef.current = false;
        setIsWalkieListening(false);
        setIsSending(false);
        setLivePreview(null);
        setErrorMessage(update.error);
        if (currentRoom) void upsertMyMember(currentRoom.roomCode, 'online');
        return;
      }

      if (update.closed) {
        clearFinishTimer();
        isFinishingWalkieRef.current = false;
        if (update.discarded) {
          liveInputRef.current = '';
          liveOutputRef.current = '';
          latestInputAudioBase64Ref.current = undefined;
          isWalkieListeningRef.current = false;
          setIsWalkieListening(false);
          setIsSending(false);
          setLivePreview(null);
          if (currentRoom) void upsertMyMember(currentRoom.roomCode, 'online');
          return;
        }
        const rescuedAudio =
          update.inputAudioBase64 || latestInputAudioBase64Ref.current;
        if (
          liveInputRef.current.trim() ||
          liveOutputRef.current.trim() ||
          rescuedAudio
        ) {
          flushCurrentLiveTurn(rescuedAudio);
          return;
        }
        isWalkieListeningRef.current = false;
        setIsWalkieListening(false);
        setIsSending(false);
        setLivePreview(null);
        if (currentRoom) void upsertMyMember(currentRoom.roomCode, 'online');
        return;
      }

      if (update.interrupted || update.streamStopped) {
        clearFinishTimer();
        isFinishingWalkieRef.current = false;
        const rescuedAudio =
          update.inputAudioBase64 || latestInputAudioBase64Ref.current;
        if (
          liveInputRef.current.trim() ||
          liveOutputRef.current.trim() ||
          rescuedAudio
        ) {
          flushCurrentLiveTurn(rescuedAudio);
          return;
        }
        isWalkieListeningRef.current = false;
        setIsWalkieListening(false);
        setIsSending(false);
        setLivePreview(null);
        if (currentRoom) void upsertMyMember(currentRoom.roomCode, 'online');
        return;
      }

      if (update.turnProgress && isFinishingWalkieRef.current) {
        armWalkieFinishTimer(Boolean(liveOutputRef.current.trim()));
      }

      if (update.inputTranscript) {
        liveInputRef.current += update.inputTranscript;
        if (isFinishingWalkieRef.current) {
          armWalkieFinishTimer(Boolean(liveOutputRef.current.trim()));
        }
      }
      if (update.outputTranscript) {
        liveOutputRef.current += update.outputTranscript;
        if (isFinishingWalkieRef.current) {
          armWalkieFinishTimer(true);
        }
      }
      if (update.inputTranscript || update.outputTranscript) {
        setLivePreview({
          original: sanitizeLivePreviewInput(
            liveInputRef.current,
            partnerNonThai
          ),
          translated: cleanLiveTranscript(liveOutputRef.current),
        });
      }

      if (update.turnComplete) {
        flushCurrentLiveTurn(update.inputAudioBase64, false);
      }
    },
    [
      armWalkieFinishTimer,
      clearFinishTimer,
      flushCurrentLiveTurn,
      partnerMemberRef,
      roomRef,
      setErrorMessage,
      setIsSending,
      settings.partnerLanguage,
      upsertMyMember,
    ]
  );

  const handleWalkieStreamUpdateRef = useRef(handleWalkieStreamUpdate);
  handleWalkieStreamUpdateRef.current = handleWalkieStreamUpdate;

  const startWalkieVoice = useCallback(async () => {
    const rec = recorderRef.current;
    rec.unlockAudio();
    const currentRoom = roomRef.current;
    if (!currentRoom || isWalkieListeningRef.current || isSendingRef.current) return;

    clearFinishTimer();
    isFinishingWalkieRef.current = false;
    setErrorMessage(null);
    liveInputRef.current = '';
    liveOutputRef.current = '';
    latestInputAudioBase64Ref.current = undefined;
    setLivePreview({ original: '', translated: '' });
    isWalkieListeningRef.current = true;
    setIsWalkieListening(true);

    const partnerNonThai =
      partnerMemberRef.current && partnerMemberRef.current.lang !== 'th'
        ? partnerMemberRef.current.lang
        : currentRoom.partnerLanguage;
    const { sourceLang, targetLang } = resolveWalkieLanguages(
      myLang,
      partnerNonThai
    );
    const useAutoVoiceDirection = shouldUseAutoLiveDirectionForWalkie(
      myLang,
      partnerMemberRef.current?.lang
    );
    const direction = useAutoVoiceDirection
      ? 'auto'
      : sourceLang === 'th'
      ? targetLang === 'et'
        ? 'th-to-et'
        : 'th-to-en'
      : sourceLang === 'et'
      ? 'et-to-th'
      : 'en-to-th';

    void upsertMyMember(currentRoom.roomCode, 'speaking');

    try {
      await rec.startLiveStream(
        {
          speaker: useAutoVoiceDirection ? 'auto' : myLang,
          direction,
          partnerLang: partnerNonThai,
          turnMode: 'manual',
          tone: currentRoom.tone,
          enSpeakerGender: settings.enSpeakerGender,
          thSpeakerGender: settings.thSpeakerGender,
          enSpeakerName:
            myLang !== 'th'
              ? myName
              : partnerMemberRef.current?.displayName || settings.enSpeakerName,
          thSpeakerName:
            myLang === 'th'
              ? myName
              : partnerMemberRef.current?.displayName || settings.thSpeakerName,
          muteVoiceOutput: true,
          recentContext: messagesRef.current.slice(-6).map((m) => ({
            speaker: m.sourceLang,
            originalText: m.originalText,
            translatedText: m.translatedText,
          })),
          speakerMemory: speakerMemoryRef.current,
          getSpeakerMemory: () => speakerMemoryRef.current,
        },
        (update) => handleWalkieStreamUpdateRef.current(update)
      );
    } catch (err) {
      clearFinishTimer();
      isFinishingWalkieRef.current = false;
      isWalkieListeningRef.current = false;
      const errName = err instanceof Error ? err.name : '';
      const micMsg =
        errName === 'NotFoundError' || errName === 'DevicesNotFoundError'
          ? uiLocale === 'th'
            ? 'ไม่พบไมโครโฟนในอุปกรณ์นี้'
            : uiLocale === 'et'
            ? 'Selles seadmes ei leitud mikrofoni.'
            : 'No microphone was found on this device.'
          : errName === 'NotReadableError' || errName === 'TrackStartError'
          ? uiLocale === 'th'
            ? 'ไมโครโฟนกำลังถูกแอปอื่นใช้งานอยู่ กรุณาลองอีกครั้ง'
            : uiLocale === 'et'
            ? 'Mikrofon on teises rakenduses kasutusel. Proovi uuesti.'
            : 'Microphone is busy in another app. Please try again.'
          : uiLocale === 'th'
          ? 'กรุณาอนุญาตการใช้ไมโครโฟนเพื่อส่งข้อความเสียง'
          : uiLocale === 'et'
          ? 'Häälsõnumite saatmiseks on vaja mikrofoni luba.'
          : 'Microphone access is needed to send voice messages.';
      if (isMountedRef.current) {
        setIsWalkieListening(false);
        setIsSending(false);
        setLivePreview(null);
        setErrorMessage(micMsg);
      }
      if (roomRef.current?.roomCode === currentRoom.roomCode) {
        void upsertMyMember(currentRoom.roomCode, 'online');
      }
    }
  }, [
    clearFinishTimer,
    messagesRef,
    myLang,
    myName,
    partnerMemberRef,
    recorderRef,
    roomRef,
    setErrorMessage,
    setIsSending,
    settings.enSpeakerGender,
    settings.enSpeakerName,
    settings.thSpeakerGender,
    settings.thSpeakerName,
    speakerMemoryRef,
    uiLocale,
    upsertMyMember,
  ]);

  const finishWalkieVoice = useCallback(() => {
    if (!isWalkieListeningRef.current) return;
    const rec = recorderRef.current;
    rec.unlockAudio();
    isFinishingWalkieRef.current = true;
    setIsSending(true);
    if (roomRef.current) {
      void upsertMyMember(roomRef.current.roomCode, 'translating');
    }
    rec.finishLiveTurn();

    // Activity-refreshed safety fallback: resets on incoming transcript/output chunks
    // and cleanly re-translates full text or rescued WAV if upstream truly stalls.
    armWalkieFinishTimer(Boolean(liveOutputRef.current.trim()));
  }, [
    armWalkieFinishTimer,
    recorderRef,
    roomRef,
    setIsSending,
    upsertMyMember,
  ]);

  const cancelWalkieVoice = useCallback(
    (options?: { skipOnlineStatus?: boolean }) => {
      clearFinishTimer();
      isFinishingWalkieRef.current = false;
      recorderRef.current.stopLiveStream();
      liveInputRef.current = '';
      liveOutputRef.current = '';
      latestInputAudioBase64Ref.current = undefined;
      isWalkieListeningRef.current = false;
      setIsWalkieListening(false);
      setIsSending(false);
      setLivePreview(null);
      if (!options?.skipOnlineStatus && roomRef.current) {
        void upsertMyMember(roomRef.current.roomCode, 'online');
      }
    },
    [clearFinishTimer, recorderRef, roomRef, setIsSending, upsertMyMember]
  );

  return {
    isWalkieListening,
    livePreview,
    startWalkieVoice,
    finishWalkieVoice,
    cancelWalkieVoice,
  };
}
