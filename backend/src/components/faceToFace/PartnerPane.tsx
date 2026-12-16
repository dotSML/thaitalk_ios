import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Pencil,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  ConversationTurn,
  LanguageCode,
  LiveModelId,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  UserSettings,
} from '../../types/translator';
import type {
  ActiveMicTarget,
  LiveStreamState,
} from '../../hooks/useVoiceRecorder';
import {
  getSpeakerGenderLabel,
  pickLiveTranscriptForPane,
  resolveAutoLiveSpeakerLang,
  resolveChessClockState,
  resolvePaneContent,
  type HealthBannerDescriptor,
  type LiveTranscriptPreview,
  type LiveTranscriptSlice,
} from '../../utils/faceToFaceLogic';
import { SegmentedControl } from '../ui';
import { getPaneCopy } from './paneCopy';
import { PartnerStatusActions } from './PartnerStatusActions';
import { PartnerTurnStage } from './PartnerTurnStage';
import {
  PartnerProfileCard,
  type MemoryRemovalTarget,
} from './PartnerProfileCard';
import { PartnerBottomDock } from './PartnerBottomDock';

export interface PartnerPaneProps {
  paneLang: LanguageCode;
  rotated: boolean;
  position: 'first' | 'second';
  isSideBySide: boolean;
  swapped: boolean;
  settings: UserSettings;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onSwapGenders: () => void;
  onSwapSides: () => void;
  onToggleVoiceOutput: () => void;
  onToggleDarkMode: () => void;
  onChangePartnerLanguage: (lang: PartnerLanguage) => void;
  effectiveLiveModel: LiveModelId;
  effectiveLiveTts: LiveTtsBackend;
  onOpenLiveSettings: () => void;
  viewedTurn: ConversationTurn | null;
  latestTurn: ConversationTurn | null;
  previousTurn: ConversationTurn | null;
  activeTurnIndex: number;
  totalTurns: number;
  onStepTurn: (delta: -1 | 1) => void;
  liveTranscript: LiveTranscriptSlice | null;
  /** Every in-flight full-duplex Auto Live turn (both partners may talk at once). */
  liveTranscripts?: LiveTranscriptPreview[];
  isRecording: boolean;
  isLiveActive: boolean;
  isStreamingLive: boolean;
  liveState: LiveStreamState;
  isLiveMuted: boolean;
  isAudioUnlockNeeded: boolean;
  healthBanner?: HealthBannerDescriptor | null;
  activeSpeaker: ActiveMicTarget | null;
  audioLevel: number;
  isVoiceDetected: boolean;
  recordingSeconds: number;
  isTranslating: boolean;
  speakingKey: string | null;
  onSpeakerMicPress: (speaker: ActiveMicTarget) => void;
  onCancelRecording: () => void;
  onToggleLiveMute: () => void;
  onInterruptLive: () => void;
  onCommitLiveTurn: () => void;
  onSwitchToTapToSpeak: () => void;
  onDismissHealthBanner?: () => void;
  onSendTextTurn: (text: string, speaker: LanguageCode) => Promise<void>;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void;
  speakerMemory: SpeakerMemory;
  onCorrectTurn: (turnId: string, correctedText: string) => Promise<void>;
  onAddMemoryTerm: (term: string) => void;
  onRemoveMemoryItem: (target: MemoryRemovalTarget) => void;
  onResetSpeakerMemory: () => void;
}

export const PartnerPane: React.FC<PartnerPaneProps> = ({
  paneLang,
  rotated,
  position,
  isSideBySide,
  swapped,
  settings,
  onUpdateSettings,
  onSwapGenders,
  onSwapSides,
  onToggleVoiceOutput,
  onToggleDarkMode,
  onChangePartnerLanguage,
  effectiveLiveModel,
  effectiveLiveTts,
  onOpenLiveSettings,
  viewedTurn,
  latestTurn,
  previousTurn,
  activeTurnIndex,
  totalTurns,
  onStepTurn,
  liveTranscript: sharedLiveTranscript,
  liveTranscripts,
  isRecording,
  isLiveActive,
  isStreamingLive,
  liveState,
  isLiveMuted,
  isAudioUnlockNeeded,
  healthBanner = null,
  activeSpeaker,
  audioLevel,
  isVoiceDetected,
  recordingSeconds,
  isTranslating,
  speakingKey,
  onSpeakerMicPress,
  onCancelRecording,
  onToggleLiveMute,
  onInterruptLive,
  onCommitLiveTurn,
  onSwitchToTapToSpeak,
  onDismissHealthBanner,
  onSendTextTurn,
  onSpeakText,
  speakerMemory,
  onCorrectTurn,
  onAddMemoryTerm,
  onRemoveMemoryItem,
  onResetSpeakerMemory,
}) => {
  const [profileOpen, setProfileOpen] = useState(false);
  const [isEditingFix, setIsEditingFix] = useState(false);
  const [fixDraft, setFixDraft] = useState('');
  const [isSavingFix, setIsSavingFix] = useState(false);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return Boolean(
      window.matchMedia?.('(max-width: 767px), (max-height: 759px)').matches
    );
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia || profileOpen) return;
    const mq = window.matchMedia('(max-width: 767px), (max-height: 759px)');
    const syncCompact = () => setIsCompactViewport(mq.matches);
    syncCompact();
    mq.addEventListener('change', syncCompact);
    return () => mq.removeEventListener('change', syncCompact);
  }, [profileOpen]);

  const isThai = paneLang === 'th';
  const copy = getPaneCopy(paneLang, settings.partnerLanguage);
  const speakerName = isThai ? settings.thSpeakerName : settings.enSpeakerName;
  const [nameDraft, setNameDraft] = useState(speakerName);
  const fixReqIdRef = useRef(0);
  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const viewedTurnId = viewedTurn?.id ?? null;

  useEffect(() => {
    if (stageScrollRef.current) {
      stageScrollRef.current.scrollTop = 0;
    }
  }, [viewedTurnId]);

  useEffect(() => {
    setNameDraft((prev) => (prev.trim() === speakerName.trim() ? prev : speakerName));
  }, [speakerName]);

  useEffect(() => {
    if (profileOpen) {
      setNameDraft(speakerName);
    }
  }, [profileOpen, speakerName]);

  const partnerName = isThai ? settings.enSpeakerName : settings.thSpeakerName;
  const speakerGender = isThai
    ? settings.thSpeakerGender
    : settings.enSpeakerGender;
  const genderLabel = getSpeakerGenderLabel(speakerGender, paneLang);
  const voiceEnabled = settings.autoPlayAudio;

  useEffect(() => {
    if (isLiveActive) {
      setProfileOpen(false);
    }
  }, [isLiveActive]);

  const clockState = resolveChessClockState({
    paneLang,
    activeSpeaker,
    isRecording,
    isStreamingLive,
    liveState,
    isTranslating,
    latestTurn,
  });
  const isThisMicActive = clockState === 'recording';
  const isPartnerRecording = clockState === 'partner-recording';
  const isTurnBusyTranslating = clockState === 'translating';
  const isManualLiveSpeaking =
    isStreamingLive &&
    (activeSpeaker === 'en' || activeSpeaker === 'et' || activeSpeaker === 'th') &&
    liveState === 'speaking';
  const isAutoActive = isLiveActive && activeSpeaker === 'auto';

  const autoPausedForFixRef = useRef(false);
  const autoLiveStateRef = useRef({
    isAutoActive,
    isLiveMuted,
    liveState,
    isAudioUnlockNeeded,
    onToggleLiveMute,
  });
  autoLiveStateRef.current = {
    isAutoActive,
    isLiveMuted,
    liveState,
    isAudioUnlockNeeded,
    onToggleLiveMute,
  };

  const resumeMicIfAutoPausedForFix = useCallback(() => {
    if (!autoPausedForFixRef.current) return;
    autoPausedForFixRef.current = false;
    const {
      isAutoActive: autoNow,
      isLiveMuted: mutedNow,
      liveState: stateNow,
      isAudioUnlockNeeded: unlockNow,
      onToggleLiveMute: toggleMute,
    } = autoLiveStateRef.current;
    if (autoNow && !unlockNow && (mutedNow || stateNow === 'muted')) {
      toggleMute();
    }
  }, []);

  useEffect(() => {
    fixReqIdRef.current += 1;
    setIsEditingFix(false);
    setFixDraft('');
    setIsSavingFix(false);
    resumeMicIfAutoPausedForFix();
  }, [
    viewedTurn?.id,
    profileOpen,
    isLiveActive,
    paneLang,
    isTurnBusyTranslating,
    resumeMicIfAutoPausedForFix,
  ]);

  useEffect(() => {
    return () => {
      resumeMicIfAutoPausedForFix();
    };
  }, [resumeMicIfAutoPausedForFix]);
  // In full-duplex Auto Live each pane shows its own relevant turn (own speaker's words
  // or the translation meant for this partner), even while the other partner talks.
  const liveTranscript = isAutoActive
    ? pickLiveTranscriptForPane({
        paneLang,
        liveTranscripts,
        fallback: sharedLiveTranscript,
        partnerLang: settings.partnerLanguage,
      })
    : sharedLiveTranscript;
  const isYourTurn = clockState === 'your-turn';
  const liveDetectedSpeaker = isAutoActive
    ? resolveAutoLiveSpeakerLang(liveTranscript, settings.partnerLanguage)
    : null;
  const isAutoSpeakingHere = isAutoActive && liveDetectedSpeaker === paneLang;
  const isAutoReceivingHere =
    isAutoActive &&
    liveDetectedSpeaker !== null &&
    liveDetectedSpeaker !== paneLang;

  const content = resolvePaneContent({
    paneLang,
    latestTurn: viewedTurn,
    liveTranscript,
    activeSpeaker,
    partnerLang: settings.partnerLanguage,
  });

  const previousRaw = previousTurn
    ? (paneLang === 'th'
        ? previousTurn.targetLang === 'th'
        : previousTurn.targetLang !== 'th')
      ? previousTurn.translatedText
      : previousTurn.originalText
    : null;
  const previousText =
    previousRaw && previousRaw !== '(Spoken turn)' ? previousRaw : null;

  const handleSetGender = (nextGender: SpeakerGender) => {
    if (isThai) {
      onUpdateSettings({ thSpeakerGender: nextGender });
    } else {
      onUpdateSettings({ enSpeakerGender: nextGender });
    }
  };

  const handleNameChange = (value: string) => {
    const nextValue = value.slice(0, 24);
    setNameDraft(nextValue);
    const trimmed = nextValue.trim();
    if (!trimmed) return;
    if (isThai) {
      onUpdateSettings({ thSpeakerName: trimmed });
    } else {
      onUpdateSettings({ enSpeakerName: trimmed });
    }
  };

  const handleNameBlur = () => {
    const trimmed = nameDraft.trim();
    const fallback = isThai
      ? 'คู่สนทนา'
      : paneLang === 'et'
      ? 'Mina'
      : 'You';
    const finalName = trimmed || fallback;
    setNameDraft(finalName);
    if (isThai) {
      onUpdateSettings({ thSpeakerName: finalName });
    } else {
      onUpdateSettings({ enSpeakerName: finalName });
    }
  };

  const safeEdgeClass = isSideBySide
    ? 'f2f-pane-side'
    : position === 'first'
    ? 'f2f-pane-top'
    : 'f2f-pane-bottom';

  const canFixTurn = Boolean(
    viewedTurn &&
      content &&
      !content.isLivePreview &&
      !profileOpen &&
      (!isLiveActive || isAutoActive) &&
      !isTurnBusyTranslating &&
      viewedTurn.sourceLang === paneLang &&
      viewedTurn.originalText &&
      viewedTurn.originalText !== '(Spoken turn)'
  );

  const handleStartFix = () => {
    if (!viewedTurn) return;
    if (
      isAutoActive &&
      !isLiveMuted &&
      liveState !== 'muted' &&
      !isAudioUnlockNeeded
    ) {
      autoPausedForFixRef.current = true;
      onToggleLiveMute();
    }
    setFixDraft(viewedTurn.originalText);
    setIsEditingFix(true);
  };

  const handleCancelFix = () => {
    setIsEditingFix(false);
    resumeMicIfAutoPausedForFix();
  };

  const handleSubmitFix = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!viewedTurn || isSavingFix) return;
    const cleaned = fixDraft.trim();
    if (!cleaned || cleaned === viewedTurn.originalText.trim()) {
      setIsEditingFix(false);
      resumeMicIfAutoPausedForFix();
      return;
    }
    const reqId = ++fixReqIdRef.current;
    setIsSavingFix(true);
    try {
      await onCorrectTurn(viewedTurn.id, cleaned);
    } finally {
      if (fixReqIdRef.current === reqId) {
        setIsSavingFix(false);
        setIsEditingFix(false);
      }
      resumeMicIfAutoPausedForFix();
    }
  };

  const flipClass = rotated ? 'f2f-flip-crisp' : '';
  const showHistoryStepper =
    totalTurns > 1 && !isLiveActive && !isTurnBusyTranslating && !profileOpen;

  return (
    <section
      lang={paneLang}
      aria-label={copy.sectionAria}
      data-testid={`f2f-pane-${paneLang}`}
      className={`relative flex-1 min-h-0 min-w-0 flex justify-between gap-1.5 sm:gap-2.5 overflow-hidden ${safeEdgeClass} ${
        rotated ? 'flex-col-reverse' : 'flex-col'
      } ${
        isThai
          ? 'bg-[#F6FAF9] dark:bg-[#0D1519]'
          : 'bg-[#F8FAFC] dark:bg-[#0B1117]'
      }`}
    >
      {/* Chess-Clock Active / Your-Turn / Auto-Live Solid Inset Frame (keeps y = 0 100% opaque) */}
      {(isThisMicActive || isAutoActive || isYourTurn) && (
        <div
          aria-hidden="true"
          data-testid={`f2f-turn-border-${paneLang}`}
          className={`pointer-events-none absolute f2f-turn-border rounded-[22px] border-2 transition-colors duration-200 ${
            isSideBySide
              ? 'f2f-turn-border-side'
              : position === 'first'
              ? 'f2f-turn-border-top'
              : 'f2f-turn-border-bottom'
          } ${
            isThisMicActive
              ? 'border-rose-500 dark:border-rose-500'
              : isAutoActive
              ? isAutoReceivingHere || liveState === 'speaking'
                ? 'border-emerald-500 dark:border-emerald-500'
                : isAutoSpeakingHere
                ? isThai
                  ? 'border-teal-500 dark:border-teal-500'
                  : 'border-blue-500 dark:border-blue-500'
                : isThai
                ? 'border-teal-200 dark:border-teal-900'
                : 'border-blue-200 dark:border-blue-900'
              : isThai
              ? 'border-teal-300 dark:border-teal-800'
              : 'border-blue-300 dark:border-blue-800'
          }`}
        />
      )}

      {/* Partner Header Strip */}
      <div
        className={`relative z-10 shrink-0 min-h-[40px] flex items-center justify-between gap-1.5 sm:gap-2 ${flipClass}`}
      >
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 text-xs sm:text-sm">
          <button
            type="button"
            onClick={() => setProfileOpen((prev) => !prev)}
            aria-expanded={profileOpen}
            aria-label={copy.profileAria}
            data-testid={`f2f-profile-btn-${paneLang}`}
            className={`inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-[40px] px-2 sm:px-2.5 rounded-xl font-bold transition-colors cursor-pointer min-w-0 ${
              isThai ? '' : 'tracking-tight'
            } ${
              profileOpen
                ? isThai
                  ? 'bg-teal-100/90 dark:bg-teal-900/50 text-teal-950 dark:text-teal-200'
                  : 'bg-blue-100/90 dark:bg-blue-900/50 text-blue-950 dark:text-blue-200'
                : isThai
                ? 'text-teal-900 dark:text-teal-300 hover:bg-teal-100/60 dark:hover:bg-teal-950/50'
                : 'text-blue-900 dark:text-blue-300 hover:bg-blue-100/60 dark:hover:bg-blue-950/50'
            }`}
          >
            <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
              {speakerName}
              {isThai ? (
                <span className="sm:hidden font-semibold opacity-80">
                  {' '}
                  · {genderLabel.short}
                </span>
              ) : null}
              <span className="hidden sm:inline font-semibold opacity-85">
                {' '}
                · {copy.langFull} · {genderLabel.short}
              </span>
            </span>
            <SlidersHorizontal
              className="w-3.5 h-3.5 opacity-70 shrink-0"
              aria-hidden="true"
            />
          </button>

          {/* 1-Tap English <-> Estonian Language Switcher on the non-Thai partner header */}
          {!isThai && (
            <SegmentedControl<PartnerLanguage>
              ariaLabel={
                paneLang === 'et'
                  ? 'Vali keel: inglise või eesti'
                  : 'Choose language: English or Estonian'
              }
              testId="f2f-partner-lang-toggle"
              size="xs"
              variant="surface"
              defaultActiveClassName="bg-blue-700 text-white dark:bg-blue-600"
              className={`bg-white dark:bg-slate-900 border-blue-200 dark:border-slate-700 shrink-0 ${
                showHistoryStepper ? 'hidden sm:inline-flex' : ''
              }`}
              value={settings.partnerLanguage}
              onChange={onChangePartnerLanguage}
              options={[
                { value: 'en', label: 'EN', testId: 'f2f-lang-en' },
                { value: 'et', label: 'ET', testId: 'f2f-lang-et' },
              ]}
            />
          )}

          {isYourTurn &&
            !isLiveActive &&
            !isTurnBusyTranslating &&
            !profileOpen && (
              <>
                <span
                  aria-hidden="true"
                  className="hidden md:inline text-slate-400 dark:text-slate-500"
                >
                  ·
                </span>
                <span
                  className={`hidden md:inline font-semibold whitespace-nowrap ${
                    isThai
                      ? 'text-teal-700 dark:text-teal-400 thai-text'
                      : 'text-blue-700 dark:text-blue-400'
                  }`}
                >
                  {copy.yourTurn}
                </span>
              </>
            )}
        </div>

        {/* Status / History Stepper / Replay Quick Actions */}
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {showHistoryStepper && (
              <div className="inline-flex items-center gap-0.5 text-xs font-medium text-slate-600 dark:text-slate-300 tabular-nums">
                <button
                  type="button"
                  disabled={activeTurnIndex <= 0}
                  onClick={() => onStepTurn(-1)}
                  aria-label={copy.prevTurnAria}
                  data-testid={`f2f-prev-turn-${paneLang}`}
                  className="min-h-[38px] min-w-[34px] rounded-lg inline-flex items-center justify-center hover:bg-white/80 dark:hover:bg-slate-800/80 disabled:opacity-30 cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                </button>
                <span className="px-0.5 text-[11px] sm:text-xs select-none">
                  {activeTurnIndex + 1}/{totalTurns}
                </span>
                <button
                  type="button"
                  disabled={activeTurnIndex >= totalTurns - 1}
                  onClick={() => onStepTurn(1)}
                  aria-label={copy.nextTurnAria}
                  data-testid={`f2f-next-turn-${paneLang}`}
                  className="min-h-[38px] min-w-[34px] rounded-lg inline-flex items-center justify-center hover:bg-white/80 dark:hover:bg-slate-800/80 disabled:opacity-30 cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            )}

          {isAutoActive && canFixTurn && !isEditingFix && (
            <button
              type="button"
              onClick={handleStartFix}
              aria-label={copy.fixAria}
              data-testid={`f2f-fix-turn-${paneLang}`}
              className="inline-flex items-center gap-1 px-2 sm:px-2.5 min-h-[36px] rounded-xl text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-white/75 dark:hover:bg-slate-800/80 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Pencil className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className={`hidden sm:inline ${isThai ? 'thai-text' : ''}`}>
                {copy.fixWord}
              </span>
            </button>
          )}

          <PartnerStatusActions
            paneLang={paneLang}
            partnerName={partnerName}
            copy={copy}
            isManualLiveSpeaking={isManualLiveSpeaking}
            isTurnBusyTranslating={isTurnBusyTranslating}
            isStreamingLive={isStreamingLive}
            liveState={liveState}
            isAutoActive={isAutoActive}
            isThisMicActive={isThisMicActive}
            isPartnerRecording={isPartnerRecording}
            isVoiceDetected={isVoiceDetected}
            isAutoSpeakingHere={isAutoSpeakingHere}
            isAutoReceivingHere={isAutoReceivingHere}
            recordingSeconds={recordingSeconds}
            content={content}
            profileOpen={profileOpen}
            canFixTurn={canFixTurn}
            isEditingFix={isEditingFix}
            speakingKey={speakingKey}
            onInterruptLive={onInterruptLive}
            onToggleLiveMute={onToggleLiveMute}
            onStartFix={handleStartFix}
            onSpeakText={onSpeakText}
          />
        </div>
      </div>

      {/* Center Display Stage: rotate the scroll container itself (when not rendering modal profile)
          so overflowing text starts at the across-the-table partner's top edge and scrolls naturally */}
      <div
        ref={stageScrollRef}
        className={`relative z-10 flex-1 min-h-0 flex flex-col overflow-y-auto overflow-x-hidden overscroll-contain py-2 ${
          !profileOpen ? flipClass : ''
        }`}
      >
        {profileOpen ? (
          <PartnerProfileCard
            paneLang={paneLang}
            position={position}
            isSideBySide={isSideBySide}
            flipClass={flipClass}
            isCompactViewport={isCompactViewport}
            speakerName={speakerName}
            copy={copy}
            settings={settings}
            nameDraft={nameDraft}
            speakerGender={speakerGender}
            voiceEnabled={voiceEnabled}
            speakerMemory={speakerMemory}
            onNameChange={handleNameChange}
            onNameBlur={handleNameBlur}
            onChangePartnerLanguage={onChangePartnerLanguage}
            effectiveLiveModel={effectiveLiveModel}
            effectiveLiveTts={effectiveLiveTts}
            onOpenLiveSettings={onOpenLiveSettings}
            onSetGender={handleSetGender}
            onSwapGenders={onSwapGenders}
            onSwapSides={onSwapSides}
            onToggleVoiceOutput={onToggleVoiceOutput}
            onToggleDarkMode={onToggleDarkMode}
            onAddMemoryTerm={onAddMemoryTerm}
            onRemoveMemoryItem={onRemoveMemoryItem}
            onResetSpeakerMemory={onResetSpeakerMemory}
            onClose={() => {
              handleNameBlur();
              setProfileOpen(false);
            }}
          />
        ) : (
          <PartnerTurnStage
            paneLang={paneLang}
            rotated={rotated}
            isSideBySide={isSideBySide}
            swapped={swapped}
            flipClass=""
            copy={copy}
            settings={settings}
            isAutoActive={isAutoActive}
            content={content}
            viewedTurn={viewedTurn}
            previousText={previousText}
            canFixTurn={canFixTurn}
            isEditingFix={isEditingFix}
            fixDraft={fixDraft}
            isSavingFix={isSavingFix}
            onStartFix={handleStartFix}
            onFixDraftChange={setFixDraft}
            onCancelFix={handleCancelFix}
            onSubmitFix={handleSubmitFix}
            onSpeakText={onSpeakText}
            onSwapSides={onSwapSides}
          />
        )}
      </div>

      {/* Bottom Edge Dock */}
      <PartnerBottomDock
        paneLang={paneLang}
        partnerName={partnerName}
        rotated={rotated}
        isSideBySide={isSideBySide}
        flipClass={flipClass}
        copy={copy}
        isAutoActive={isAutoActive}
        liveState={liveState}
        isAudioUnlockNeeded={isAudioUnlockNeeded}
        healthBanner={healthBanner}
        isAutoSpeakingHere={isAutoSpeakingHere}
        isAutoReceivingHere={isAutoReceivingHere}
        isThisMicActive={isThisMicActive}
        isPartnerRecording={isPartnerRecording}
        isTurnBusyTranslating={isTurnBusyTranslating}
        isManualLiveSpeaking={isManualLiveSpeaking}
        isYourTurn={isYourTurn}
        isTranslating={isTranslating}
        audioLevel={audioLevel}
        isVoiceDetected={isVoiceDetected}
        onSpeakerMicPress={onSpeakerMicPress}
        onCancelRecording={onCancelRecording}
        onToggleLiveMute={onToggleLiveMute}
        onInterruptLive={onInterruptLive}
        onCommitLiveTurn={onCommitLiveTurn}
        onSwitchToTapToSpeak={onSwitchToTapToSpeak}
        onDismissHealthBanner={onDismissHealthBanner}
        onSendTextTurn={onSendTextTurn}
      />
    </section>
  );
};
