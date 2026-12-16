import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  AudioWaveform,
  Check,
  Info,
  Loader2,
  Mic,
  MicOff,
  Moon,
  Pencil,
  Radio,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Sun,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  ConversationTurn,
  GatheringSpeakerProfile,
  GatheringSpeakerVoiceStatus,
  LanguageCode,
  LiveModelId,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  UncertainSpan,
  UserSettings,
} from '../../types/translator';
import type {
  ActiveMicTarget,
  GatheringSpeakerUpdateInput,
  LiveStreamState,
} from '../../hooks/useVoiceRecorder';
import {
  formatLiveSettingsSummary,
  getGatheringSpeakerPalette,
  needsSpaceBetweenCommittedAndProvisional,
  segmentTextWithUncertainSpans,
  type ActiveGatheringTurn,
  type HealthBannerDescriptor,
} from '../../utils/faceToFaceLogic';
import { resolveLiveTurnLanguages } from '../../utils/translationLogic';
import {
  DEFAULT_DEV_SETTINGS_STATE,
  type DevSettingsState,
} from '../../utils/devSettings';
import type { LiveDiagnosticsState } from '../../types/translator';
import { LiveDiagnosticsHud } from './LiveDiagnosticsHud';
import { SegmentedControl } from '../ui';
import { AudioBars } from './AudioBars';
import { GENDER_OPTIONS, getPaneCopy } from './paneCopy';

export interface GatheringViewProps {
  uiLang: LanguageCode;
  turns: ConversationTurn[];
  activeGatheringTurns: ActiveGatheringTurn[];
  gatheringSpeakers: GatheringSpeakerProfile[];
  settings: UserSettings;
  effectiveLiveModel: LiveModelId;
  effectiveLiveTts: LiveTtsBackend;
  isRecording: boolean;
  isStreamingLive: boolean;
  liveState: LiveStreamState;
  isLiveMuted: boolean;
  isAudioUnlockNeeded: boolean;
  liveDiagnostics?: LiveDiagnosticsState | null;
  devSettings?: DevSettingsState;
  onOpenDevSettings?: () => void;
  healthBanner: HealthBannerDescriptor | null;
  activeSpeaker: ActiveMicTarget | null;
  audioLevel: number;
  isVoiceDetected: boolean;
  isTranslating: boolean;
  speakingKey: string | null;
  onToggleGatheringMode: () => void;
  onToggleGatheringAutoClone: () => void;
  onUpdateGatheringSpeaker: (update: GatheringSpeakerUpdateInput) => void;
  onChangePartnerLanguage: (lang: PartnerLanguage) => void;
  onOpenLiveSettings: () => void;
  onToggleVoiceOutput: () => void;
  onToggleDarkMode: () => void;
  onClearTurns: () => void;
  onSpeakerMicPress: (speaker: ActiveMicTarget) => void;
  onCancelRecording: () => void;
  onToggleLiveMute: () => void;
  onInterruptLive: () => void;
  onCommitLiveTurn: () => void;
  onSwitchToTapToSpeak: () => void;
  onDismissHealthBanner: () => void;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedUrl?: string,
    speakerOrigin?: LanguageCode,
    genderOverride?: SpeakerGender
  ) => void;
  onCorrectTurn: (turnId: string, correctedText: string) => Promise<void>;
}

function getGenderSymbol(gender: SpeakerGender): string {
  switch (gender) {
    case 'male':
      return '♂';
    case 'female':
      return '♀';
    case 'neutral':
      return '○';
  }
}

function getVoiceStatusDotClass(
  status: GatheringSpeakerVoiceStatus | undefined,
  fallbackDotClass: string
): string {
  switch (status) {
    case 'cloned':
      return 'bg-emerald-500 dark:bg-emerald-400';
    case 'cloning':
      return 'bg-violet-500 dark:bg-violet-400 animate-pulse';
    case 'preset':
    case 'failed':
    case undefined:
      return fallbackDotClass;
  }
}

function renderSegmentedSource(options: {
  committedText: string;
  provisionalText?: string;
  uncertainSpans?: UncertainSpan[];
  canTapToFix: boolean;
  onTapFix?: () => void;
  noisyTitle: string;
  fixAria: (word: string) => string;
}): React.ReactNode {
  const {
    committedText,
    provisionalText,
    uncertainSpans,
    canTapToFix,
    onTapFix,
    noisyTitle,
    fixAria,
  } = options;
  const segments = committedText
    ? segmentTextWithUncertainSpans(committedText, uncertainSpans)
    : [];
  const showSpace =
    Boolean(committedText && provisionalText) &&
    needsSpaceBetweenCommittedAndProvisional(
      committedText,
      provisionalText ?? ''
    );

  return (
    <>
      {segments.map((seg, idx) =>
        seg.uncertain ? (
          canTapToFix && onTapFix ? (
            <button
              key={`u-${idx}`}
              type="button"
              onClick={onTapFix}
              title={noisyTitle}
              aria-label={fixAria(seg.text)}
              className="inline p-0 m-0 bg-transparent border-0 [font:inherit] [letter-spacing:inherit] [line-height:inherit] text-inherit align-baseline underline decoration-dotted decoration-amber-500/80 underline-offset-4 hover:decoration-amber-600 dark:hover:decoration-amber-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/70 rounded-xs cursor-pointer"
            >
              {seg.text}
            </button>
          ) : (
            <span
              key={`u-${idx}`}
              className="underline decoration-dotted decoration-amber-500/80 underline-offset-4"
            >
              {seg.text}
            </span>
          )
        ) : (
          <React.Fragment key={`t-${idx}`}>{seg.text}</React.Fragment>
        )
      )}
      {showSpace ? ' ' : null}
      {provisionalText && (
        <span className="opacity-60 italic">{provisionalText}</span>
      )}
    </>
  );
}

export const GatheringView: React.FC<GatheringViewProps> = ({
  uiLang,
  turns,
  activeGatheringTurns,
  gatheringSpeakers,
  settings,
  effectiveLiveModel,
  effectiveLiveTts,
  isRecording,
  isStreamingLive,
  liveState,
  isLiveMuted,
  isAudioUnlockNeeded,
  liveDiagnostics = null,
  devSettings = DEFAULT_DEV_SETTINGS_STATE,
  onOpenDevSettings,
  healthBanner,
  activeSpeaker,
  audioLevel,
  isVoiceDetected,
  isTranslating,
  speakingKey,
  onToggleGatheringMode,
  onToggleGatheringAutoClone,
  onUpdateGatheringSpeaker,
  onChangePartnerLanguage,
  onOpenLiveSettings,
  onToggleVoiceOutput,
  onToggleDarkMode,
  onClearTurns,
  onSpeakerMicPress,
  onCancelRecording,
  onToggleLiveMute,
  onInterruptLive,
  onCommitLiveTurn,
  onSwitchToTapToSpeak,
  onDismissHealthBanner,
  onSpeakText,
  onCorrectTurn,
}) => {
  const isUiThai = uiLang === 'th';
  const copy = getPaneCopy(uiLang, settings.partnerLanguage);
  const voiceEnabled = settings.autoPlayAudio;
  const autoCloneEnabled = settings.gatheringAutoClone !== false;
  const isLiveActive = isRecording || isStreamingLive;
  const isAutoLiveActive = isLiveActive && activeSpeaker === 'auto';
  const isManualActive =
    isLiveActive &&
    (activeSpeaker === 'en' || activeSpeaker === 'et' || activeSpeaker === 'th');
  const isManualRoomCapturing =
    isManualActive &&
    activeSpeaker !== 'th' &&
    (liveState === 'connecting' ||
      liveState === 'listening' ||
      liveState === 'muted');
  const isManualThaiCapturing =
    isManualActive &&
    activeSpeaker === 'th' &&
    (liveState === 'connecting' ||
      liveState === 'listening' ||
      liveState === 'muted');
  const isManualBusyTranslating =
    isTranslating ||
    (isManualActive &&
      (liveState === 'translating' || liveState === 'speaking'));

  const liveSettingsSummary = formatLiveSettingsSummary(
    effectiveLiveModel,
    effectiveLiveTts
  );

  // Speaker rename / gender editor state
  const [editingSpeakerId, setEditingSpeakerId] = useState<string | null>(null);
  const [speakerNameDraft, setSpeakerNameDraft] = useState('');
  const [speakerGenderDraft, setSpeakerGenderDraft] =
    useState<SpeakerGender>('neutral');

  const speakerById = useMemo(() => {
    const map = new Map<string, GatheringSpeakerProfile>();
    for (const speaker of gatheringSpeakers) {
      map.set(speaker.speakerId, speaker);
    }
    return map;
  }, [gatheringSpeakers]);

  const editingSpeaker = editingSpeakerId
    ? speakerById.get(editingSpeakerId) ?? null
    : null;

  useEffect(() => {
    if (editingSpeakerId && !speakerById.has(editingSpeakerId)) {
      setEditingSpeakerId(null);
    }
  }, [editingSpeakerId, speakerById]);

  const handleToggleSpeakerEditor = (speaker: GatheringSpeakerProfile) => {
    if (editingSpeakerId === speaker.speakerId) {
      setEditingSpeakerId(null);
      return;
    }
    setEditingSpeakerId(speaker.speakerId);
    setSpeakerNameDraft(speaker.customName ?? '');
    setSpeakerGenderDraft(speaker.gender);
  };

  const handleSaveSpeakerEditor = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSpeaker) return;
    onUpdateGatheringSpeaker({
      speakerId: editingSpeaker.speakerId,
      customName: speakerNameDraft.trim(),
      gender: speakerGenderDraft,
    });
    setEditingSpeakerId(null);
  };

  // Inline turn Fix state (with auto-pause/resume of hands-free mic)
  const [editingTurnId, setEditingTurnId] = useState<string | null>(null);
  const [fixDraft, setFixDraft] = useState('');
  const [isSavingFix, setIsSavingFix] = useState(false);
  const fixReqIdRef = useRef(0);
  const autoPausedForFixRef = useRef(false);
  const autoLiveStateRef = useRef({
    isAutoLiveActive,
    isLiveMuted,
    liveState,
    isAudioUnlockNeeded,
    onToggleLiveMute,
  });
  autoLiveStateRef.current = {
    isAutoLiveActive,
    isLiveMuted,
    liveState,
    isAudioUnlockNeeded,
    onToggleLiveMute,
  };

  const resumeMicIfAutoPausedForFix = useCallback(() => {
    if (!autoPausedForFixRef.current) return;
    autoPausedForFixRef.current = false;
    const {
      isAutoLiveActive: autoNow,
      isLiveMuted: mutedNow,
      liveState: stateNow,
      isAudioUnlockNeeded: unlockNow,
      onToggleLiveMute: toggleMute,
    } = autoLiveStateRef.current;
    if (autoNow && !unlockNow && (mutedNow || stateNow === 'muted')) {
      toggleMute();
    }
  }, []);

  const [activeReplayTurnId, setActiveReplayTurnId] = useState<string | null>(
    null
  );
  const isSpeaking = speakingKey !== null;

  useEffect(() => {
    if (!isSpeaking) {
      setActiveReplayTurnId(null);
    }
  }, [isSpeaking]);

  useEffect(() => {
    if (!isAutoLiveActive) {
      autoPausedForFixRef.current = false;
    }
  }, [isAutoLiveActive]);

  useEffect(() => {
    if (editingTurnId && !turns.some((t) => t.id === editingTurnId)) {
      setEditingTurnId(null);
      setFixDraft('');
      setIsSavingFix(false);
      resumeMicIfAutoPausedForFix();
    }
  }, [editingTurnId, resumeMicIfAutoPausedForFix, turns]);

  useEffect(() => {
    return () => {
      resumeMicIfAutoPausedForFix();
    };
  }, [resumeMicIfAutoPausedForFix]);

  const handleStartFix = (turn: ConversationTurn) => {
    if (!turn.originalText || turn.originalText === '(Spoken turn)') return;
    if (
      isAutoLiveActive &&
      !isLiveMuted &&
      liveState !== 'muted' &&
      !isAudioUnlockNeeded &&
      !autoPausedForFixRef.current
    ) {
      autoPausedForFixRef.current = true;
      onToggleLiveMute();
    }
    setEditingTurnId(turn.id);
    setFixDraft(turn.originalText);
  };

  const handleCancelFix = () => {
    setEditingTurnId(null);
    setFixDraft('');
    resumeMicIfAutoPausedForFix();
  };

  const handleSubmitFix = async (
    e: React.FormEvent,
    turn: ConversationTurn
  ) => {
    e.preventDefault();
    if (isSavingFix) return;
    const cleaned = fixDraft.trim();
    if (!cleaned || cleaned === turn.originalText.trim()) {
      handleCancelFix();
      return;
    }
    const reqId = ++fixReqIdRef.current;
    setIsSavingFix(true);
    try {
      await onCorrectTurn(turn.id, cleaned);
    } finally {
      if (fixReqIdRef.current === reqId) {
        setIsSavingFix(false);
        setEditingTurnId(null);
        setFixDraft('');
      }
      resumeMicIfAutoPausedForFix();
    }
  };

  // Auto-scroll conversation feed to bottom on new turns or streaming previews
  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const lastTurnCountRef = useRef(turns.length);

  const handleFeedScroll = () => {
    const el = feedScrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distFromBottom <= 120;
  };

  const activePreviewFingerprint = activeGatheringTurns
    .map(
      (t) =>
        `${t.turnId}:${t.committedInput.length}:${t.provisionalInput?.length ?? 0}:${t.output.length}`
    )
    .join('|');

  useEffect(() => {
    const el = feedScrollRef.current;
    if (!el) return;
    const addedTurn = turns.length > lastTurnCountRef.current;
    lastTurnCountRef.current = turns.length;
    if (addedTurn || isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turns.length, activePreviewFingerprint]);

  const hasClearableContent =
    turns.length > 0 ||
    activeGatheringTurns.length > 0 ||
    gatheringSpeakers.length > 0;

  const hideRedundantUnlockBanner = Boolean(
    healthBanner?.code === 'tap-to-unlock' &&
      isAutoLiveActive &&
      isAudioUnlockNeeded &&
      liveState !== 'connecting' &&
      liveState !== 'reconnecting'
  );
  const visibleHealthBanner = hideRedundantUnlockBanner ? null : healthBanner;

  const liveStatusLabel = (() => {
    if (liveState === 'connecting') return copy.connecting;
    if (liveState === 'reconnecting') return copy.reconnecting;
    if (isAudioUnlockNeeded) return copy.tapToResumeAudio;
    if (liveState === 'muted' || isLiveMuted) return copy.pausedResume;
    if (liveState === 'speaking') return copy.speakingTranslation;
    if (liveState === 'translating') return copy.translating;
    return copy.gathering.listeningRoomAndThai;
  })();

  const getVoiceStatusLabel = (status: GatheringSpeakerVoiceStatus): string => {
    switch (status) {
      case 'cloned':
        return copy.gathering.voiceMatched;
      case 'cloning':
        return copy.gathering.matchingVoice;
      case 'preset':
      case 'failed':
        return copy.gathering.distinctVoice;
    }
  };

  return (
    <main
      lang={uiLang}
      aria-label={copy.gathering.title}
      data-testid="gathering-view"
      className="khuu-app-shell flex flex-col bg-[#F8F9FA] dark:bg-[#0B1117] text-slate-900 dark:text-slate-100 select-none overflow-hidden"
    >
      {/* Solid 100%-opaque top-edge cap matching Gathering header for Safari/iPadOS */}
      <div
        aria-hidden="true"
        data-testid="khuu-top-edge-cap"
        className="khuu-top-edge-cap bg-white dark:bg-[#111923]"
      />

      {/* Top Bar */}
      <header className="relative z-20 shrink-0 bg-white dark:bg-[#111923] border-b border-slate-200 dark:border-slate-800 lc-header-safe">
        <div className="max-w-3xl mx-auto space-y-2">
          {/* Primary Header Row */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
              <button
                type="button"
                onClick={onToggleGatheringMode}
                aria-label={copy.gathering.backToTwoPersonAria}
                data-testid="gathering-back-btn"
                className="inline-flex items-center gap-1.5 min-h-[38px] px-2.5 sm:px-3 rounded-xl text-xs font-bold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <ArrowLeft className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className={isUiThai ? 'thai-text' : ''}>
                  {copy.gathering.backToTwoPerson}
                </span>
              </button>

              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-violet-100/90 dark:bg-violet-950/60 border border-violet-200/80 dark:border-violet-800/70 text-violet-900 dark:text-violet-200 min-w-0">
                <Users
                  className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 shrink-0"
                  aria-hidden="true"
                />
                <span
                  className={`text-xs sm:text-sm font-bold truncate ${
                    isUiThai ? 'thai-text' : ''
                  }`}
                >
                  {copy.gathering.title}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              {/* Room Language Toggle (ET / EN <-> TH) */}
              <div className="inline-flex items-center gap-1 shrink-0">
                <SegmentedControl<PartnerLanguage>
                  ariaLabel="Room language: English or Estonian"
                  testId="gathering-lang-toggle"
                  size="xs"
                  variant="surface"
                  defaultActiveClassName="bg-violet-600 text-white dark:bg-violet-500"
                  className="bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-700"
                  value={settings.partnerLanguage}
                  onChange={onChangePartnerLanguage}
                  options={[
                    { value: 'en', label: 'EN', testId: 'gathering-lang-en' },
                    { value: 'et', label: 'ET', testId: 'gathering-lang-et' },
                  ]}
                />
                <span className="hidden sm:inline text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  ↔ TH
                </span>
              </div>

              {/* Voice Output Toggle */}
              <button
                type="button"
                onClick={onToggleVoiceOutput}
                aria-pressed={voiceEnabled}
                aria-label={voiceEnabled ? copy.voiceOn : copy.textOnly}
                title={voiceEnabled ? copy.voiceOn : copy.textOnly}
                data-testid="gathering-voice-toggle"
                className={`inline-flex items-center justify-center gap-1 min-h-[38px] min-w-[38px] sm:px-2.5 rounded-xl text-xs font-semibold border transition-colors cursor-pointer shrink-0 ${
                  voiceEnabled
                    ? 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                    : 'border-amber-300 dark:border-amber-700 bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200'
                }`}
              >
                {voiceEnabled ? (
                  <Volume2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                ) : (
                  <VolumeX className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                <span
                  className={`hidden md:inline ${isUiThai ? 'thai-text' : ''}`}
                >
                  {voiceEnabled ? copy.voiceOn : copy.textOnly}
                </span>
              </button>

              {/* Theme Toggle */}
              <button
                type="button"
                onClick={onToggleDarkMode}
                aria-label={
                  settings.darkMode
                    ? copy.themeToLightAria
                    : copy.themeToDarkAria
                }
                title={
                  settings.darkMode
                    ? copy.themeToLightAria
                    : copy.themeToDarkAria
                }
                data-testid="gathering-theme-toggle"
                className="inline-flex items-center justify-center min-h-[38px] min-w-[38px] rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
              >
                {settings.darkMode ? (
                  <Sun
                    className="w-4 h-4 text-amber-400 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Moon className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
              </button>

              {/* Clear History Button */}
              {hasClearableContent && (
                <button
                  type="button"
                  onClick={onClearTurns}
                  aria-label={copy.gathering.clearHistoryAria}
                  title={copy.gathering.clearHistoryAria}
                  data-testid="gathering-clear-btn"
                  className="inline-flex items-center justify-center min-h-[38px] min-w-[38px] rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                >
                  <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {/* Secondary Control Strip: Live Settings + Auto-match Voices */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={onOpenLiveSettings}
              aria-label={copy.gathering.backendPickerAria}
              data-testid="gathering-backend-btn"
              className="inline-flex items-center gap-1.5 min-h-[34px] px-2.5 rounded-xl text-xs font-semibold border border-violet-200/80 dark:border-violet-800/70 bg-violet-50/80 dark:bg-violet-950/35 text-violet-900 dark:text-violet-200 hover:bg-violet-100/80 dark:hover:bg-violet-900/50 transition-colors cursor-pointer whitespace-nowrap"
            >
              <SlidersHorizontal
                className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 shrink-0"
                aria-hidden="true"
              />
              <span>{liveSettingsSummary}</span>
            </button>

            <button
              type="button"
              onClick={onToggleGatheringAutoClone}
              aria-pressed={autoCloneEnabled}
              title={copy.gathering.autoMatchVoicesHint}
              data-testid="gathering-autoclone-toggle"
              className={`inline-flex items-center gap-1.5 min-h-[34px] px-2.5 rounded-xl text-xs font-semibold border transition-colors cursor-pointer whitespace-nowrap ${
                autoCloneEnabled
                  ? 'border-teal-300 dark:border-teal-700 bg-teal-50/90 dark:bg-teal-950/50 text-teal-900 dark:text-teal-200 hover:bg-teal-100 dark:hover:bg-teal-900/60'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <AudioWaveform
                className={`w-3.5 h-3.5 shrink-0 ${
                  autoCloneEnabled
                    ? 'text-teal-600 dark:text-teal-400'
                    : 'opacity-65'
                }`}
                aria-hidden="true"
              />
              <span className={isUiThai ? 'thai-text' : ''}>
                {copy.gathering.autoMatchVoices}
              </span>
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-full shrink-0 ${
                  autoCloneEnabled
                    ? 'bg-emerald-500'
                    : 'bg-slate-300 dark:bg-slate-600'
                }`}
              />
            </button>
          </div>
        </div>
      </header>

      {/* Active Speakers Strip */}
      {(gatheringSpeakers.length > 0 || isAutoLiveActive) && (
        <div
          data-testid="gathering-speakers-strip"
          className="relative z-10 shrink-0 bg-slate-50/90 dark:bg-[#0E151E] border-b border-slate-200/80 dark:border-slate-800/80 px-3 sm:px-5 py-2"
        >
          <div className="max-w-3xl mx-auto space-y-2">
            {gatheringSpeakers.length === 0 ? (
              <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 rounded-full bg-violet-500 animate-pulse shrink-0"
                />
                <span className={isUiThai ? 'thai-text' : ''}>
                  {copy.gathering.listeningForSpeakers}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
                {gatheringSpeakers.map((speaker) => {
                  const palette = getGatheringSpeakerPalette(speaker.colorIndex);
                  const displayName = speaker.customName || speaker.label;
                  const isSelected = editingSpeakerId === speaker.speakerId;
                  const statusLabel = getVoiceStatusLabel(speaker.voiceStatus);
                  return (
                    <button
                      key={speaker.speakerId}
                      type="button"
                      onClick={() => handleToggleSpeakerEditor(speaker)}
                      aria-expanded={isSelected}
                      aria-label={copy.gathering.editSpeakerAria(displayName)}
                      data-testid={`gathering-speaker-pill-${speaker.speakerId}`}
                      className={`inline-flex items-center gap-1.5 min-h-[34px] px-2.5 py-1 rounded-xl text-xs font-semibold border transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                        palette.badge
                      } ${
                        isSelected
                          ? 'ring-2 ring-violet-500/60 dark:ring-violet-400/60'
                          : ''
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-2.5 w-2.5 rounded-full shrink-0 ${palette.dot}`}
                      />
                      <span className="max-w-[120px] truncate">
                        {displayName}
                      </span>
                      <span
                        aria-hidden="true"
                        className="text-[11px] opacity-70"
                      >
                        {getGenderSymbol(speaker.gender)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${
                          speaker.voiceStatus === 'cloned'
                            ? 'bg-emerald-100/95 dark:bg-emerald-950/80 text-emerald-800 dark:text-emerald-300'
                            : speaker.voiceStatus === 'cloning'
                            ? 'bg-violet-200/80 dark:bg-violet-900/70 text-violet-900 dark:text-violet-200 animate-pulse'
                            : 'bg-white/75 dark:bg-slate-900/60 text-slate-600 dark:text-slate-300'
                        } ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {statusLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Inline Speaker Rename + Gender Editor */}
            {editingSpeaker && (
              <form
                onSubmit={handleSaveSpeakerEditor}
                data-testid="gathering-speaker-editor"
                className="flex flex-wrap items-center gap-2 rounded-xl bg-white dark:bg-[#151F2B] border border-slate-200 dark:border-slate-700 p-2 shadow-xs"
              >
                <div className="flex items-center gap-1.5 flex-1 min-w-[160px]">
                  <span
                    aria-hidden="true"
                    className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                      getGatheringSpeakerPalette(editingSpeaker.colorIndex).dot
                    }`}
                  />
                  <input
                    type="text"
                    autoFocus
                    maxLength={32}
                    value={speakerNameDraft}
                    onChange={(e) => setSpeakerNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingSpeakerId(null);
                      }
                    }}
                    placeholder={
                      editingSpeaker.label || copy.gathering.renamePlaceholder
                    }
                    aria-label={copy.gathering.renameSpeaker}
                    data-testid="gathering-speaker-name-input"
                    className="flex-1 min-w-0 min-h-[36px] px-2.5 rounded-lg bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:border-violet-500"
                  />
                </div>

                <div
                  role="group"
                  aria-label={copy.gathering.speakerGender}
                  className="inline-flex items-center gap-1 shrink-0"
                >
                  {GENDER_OPTIONS.map((g) => {
                    const active = speakerGenderDraft === g;
                    return (
                      <button
                        key={g}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setSpeakerGenderDraft(g);
                          onUpdateGatheringSpeaker({
                            speakerId: editingSpeaker.speakerId,
                            gender: g,
                          });
                        }}
                        data-testid={`gathering-speaker-gender-${g}`}
                        className={`min-h-[36px] min-w-[36px] rounded-lg text-sm font-bold border transition-colors cursor-pointer ${
                          active
                            ? 'bg-violet-600 text-white border-violet-600 dark:bg-violet-500 dark:border-violet-500'
                            : 'bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        {getGenderSymbol(g)}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="submit"
                    data-testid="gathering-speaker-save-btn"
                    className="min-h-[36px] px-3 rounded-lg text-xs font-semibold bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 text-white inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span className={isUiThai ? 'thai-text' : ''}>
                      {copy.gathering.saveSpeaker}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingSpeakerId(null)}
                    aria-label={copy.cancelFix}
                    className="min-h-[36px] min-w-[36px] rounded-lg inline-flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Multi-Speaker Conversation Feed */}
      <div
        ref={feedScrollRef}
        onScroll={handleFeedScroll}
        data-testid="gathering-feed"
        className="relative z-10 flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-5 py-3 sm:py-4"
      >
        <div className="max-w-3xl mx-auto space-y-3 min-h-full flex flex-col">
          {turns.length === 0 && activeGatheringTurns.length === 0 ? (
            <div
              data-testid="gathering-empty-state"
              className="my-auto mx-auto max-w-md text-center rounded-3xl bg-white/90 dark:bg-[#111923] border border-slate-200/80 dark:border-slate-800 p-6 sm:p-8 shadow-xs space-y-3"
            >
              <div className="mx-auto w-12 h-12 rounded-2xl bg-violet-100 dark:bg-violet-950/60 border border-violet-200/80 dark:border-violet-800/70 flex items-center justify-center">
                <Users
                  className="w-6 h-6 text-violet-600 dark:text-violet-400"
                  aria-hidden="true"
                />
              </div>
              <h2
                className={`text-lg sm:text-xl font-bold text-slate-900 dark:text-white ${
                  isUiThai ? 'thai-text' : ''
                }`}
              >
                {copy.gathering.emptyTitle}
              </h2>
              <p
                className={`text-sm leading-relaxed text-slate-600 dark:text-slate-300 ${
                  isUiThai ? 'thai-text' : ''
                }`}
              >
                {copy.gathering.emptyHint}
              </p>
            </div>
          ) : (
            <>
              {/* Committed Conversation Turns */}
              {turns.map((turn) => {
                const isRoomTurn = turn.targetLang === 'th';
                const isEditingThis = editingTurnId === turn.id;
                const canFix = Boolean(
                  turn.originalText && turn.originalText !== '(Spoken turn)'
                );

                if (isRoomTurn) {
                  const liveSpeaker = turn.speakerId
                    ? speakerById.get(turn.speakerId)
                    : undefined;
                  const speakerName =
                    liveSpeaker?.customName ||
                    liveSpeaker?.label ||
                    turn.speakerLabel ||
                    copy.gathering.roomSpeakerFallback;
                  const colorIndex =
                    liveSpeaker?.colorIndex ?? turn.speakerColorIndex ?? 0;
                  const voiceStatus =
                    liveSpeaker?.voiceStatus ?? turn.speakerVoiceStatus;
                  const palette = getGatheringSpeakerPalette(colorIndex);
                  const statusDotClass = getVoiceStatusDotClass(
                    voiceStatus,
                    palette.dot
                  );
                  const isReplayingListen =
                    activeReplayTurnId === turn.id &&
                    speakingKey === 'th:normal';
                  const isReplayingSlow =
                    activeReplayTurnId === turn.id && speakingKey === 'th:slow';

                  return (
                    <article
                      key={turn.id}
                      data-testid={`gathering-turn-room-${turn.id}`}
                      className={`mr-auto w-full max-w-[94%] sm:max-w-[82%] rounded-2xl bg-white dark:bg-[#111923] border border-l-4 shadow-xs p-3.5 sm:p-4 space-y-2 ${palette.border}`}
                    >
                      {/* Room Speaker Badge */}
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold border ${palette.badge}`}
                        >
                          <span
                            aria-hidden="true"
                            className={`h-2 w-2 rounded-full shrink-0 ${statusDotClass}`}
                          />
                          <span>{speakerName}</span>
                        </span>
                        {voiceStatus && voiceStatus !== 'preset' && voiceStatus !== 'failed' && (
                          <span
                            className={`text-[10px] font-semibold ${
                              voiceStatus === 'cloned'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-violet-700 dark:text-violet-300 animate-pulse'
                            } ${isUiThai ? 'thai-text' : ''}`}
                          >
                            {getVoiceStatusLabel(voiceStatus)}
                          </span>
                        )}
                      </div>

                      {/* Large Thai Translation */}
                      <p
                        lang="th"
                        className="thai-text thai-display text-xl sm:text-2xl font-bold text-slate-900 dark:text-white break-words select-text"
                      >
                        {turn.translatedText}
                      </p>

                      {settings.showPhonetics && turn.phonetic && (
                        <p className="text-xs sm:text-sm font-medium text-teal-700 dark:text-teal-400 select-text">
                          {turn.phonetic}
                        </p>
                      )}

                      {/* Original Room Speech OR Inline Fix Form */}
                      {isEditingThis ? (
                        <form
                          onSubmit={(e) => {
                            void handleSubmitFix(e, turn);
                          }}
                          className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1"
                        >
                          <input
                            type="text"
                            autoFocus
                            maxLength={2000}
                            value={fixDraft}
                            onChange={(e) => setFixDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === 'Escape' &&
                                !e.nativeEvent.isComposing &&
                                !isSavingFix
                              ) {
                                e.preventDefault();
                                handleCancelFix();
                              }
                            }}
                            disabled={isSavingFix}
                            placeholder={copy.fixPlaceholder}
                            aria-label={copy.fixAria}
                            data-testid={`gathering-fix-input-${turn.id}`}
                            className="flex-1 min-w-0 min-h-[38px] px-3 rounded-xl bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:border-violet-500"
                          />
                          <div className="flex items-center justify-end gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={isSavingFix}
                              onClick={handleCancelFix}
                              className="min-h-[34px] px-2.5 rounded-xl text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                            >
                              {copy.cancelFix}
                            </button>
                            <button
                              type="submit"
                              disabled={isSavingFix || !fixDraft.trim()}
                              data-testid={`gathering-fix-save-${turn.id}`}
                              className="min-h-[34px] px-3 rounded-xl text-xs font-semibold text-white bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                            >
                              {isSavingFix ? (
                                <Loader2
                                  className="w-3.5 h-3.5 animate-spin shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Check
                                  className="w-3.5 h-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span>{copy.saveFix}</span>
                            </button>
                          </div>
                        </form>
                      ) : (
                        <>
                          {canFix && (
                            <p
                              lang={turn.sourceLang}
                              className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 break-words select-text"
                            >
                              {renderSegmentedSource({
                                committedText: turn.originalText,
                                uncertainSpans: turn.uncertainSpans,
                                canTapToFix: true,
                                onTapFix: () => handleStartFix(turn),
                                noisyTitle: copy.noisyAudioTapToEdit,
                                fixAria: copy.fixUncertainAria,
                              })}
                            </p>
                          )}

                          {/* Compact Card Actions */}
                          <div className="flex items-center gap-1.5 pt-0.5">
                            <button
                              type="button"
                              onClick={() => {
                                setActiveReplayTurnId(turn.id);
                                onSpeakText(
                                  turn.translatedText,
                                  'th',
                                  false,
                                  turn.audioDataUrl,
                                  turn.speaker,
                                  liveSpeaker?.gender
                                );
                              }}
                              aria-label={copy.listenAria}
                              className={`inline-flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                                isReplayingListen
                                  ? 'bg-violet-100 dark:bg-violet-950/60 text-violet-800 dark:text-violet-200'
                                  : 'bg-slate-100/90 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-700'
                              }`}
                            >
                              <Volume2
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span className={isUiThai ? 'thai-text' : ''}>
                                {copy.listen}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveReplayTurnId(turn.id);
                                onSpeakText(
                                  turn.translatedText,
                                  'th',
                                  true,
                                  undefined,
                                  turn.speaker,
                                  liveSpeaker?.gender
                                );
                              }}
                              aria-label={copy.slowAria}
                              className={`inline-flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                                isReplayingSlow
                                  ? 'bg-violet-100 dark:bg-violet-950/60 text-violet-800 dark:text-violet-200'
                                  : 'bg-slate-100/90 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-700'
                              }`}
                            >
                              <span className={isUiThai ? 'thai-text' : ''}>
                                {copy.slow}
                              </span>
                            </button>
                            {canFix && (
                              <button
                                type="button"
                                onClick={() => handleStartFix(turn)}
                                aria-label={copy.fixAria}
                                data-testid={`gathering-fix-btn-${turn.id}`}
                                className="inline-flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                              >
                                <Pencil
                                  className="w-3 h-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span className={isUiThai ? 'thai-text' : ''}>
                                  {copy.fixWord}
                                </span>
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </article>
                  );
                }

                // Thai Speaker Card (Right-aligned teal-tinted card)
                const thaiName =
                  settings.thSpeakerName || copy.gathering.thaiSpeakerFallback;
                const isReplayingThaiListen =
                  activeReplayTurnId === turn.id &&
                  speakingKey === `${turn.targetLang}:normal`;
                const isReplayingThaiSlow =
                  activeReplayTurnId === turn.id &&
                  speakingKey === `${turn.targetLang}:slow`;
                return (
                  <article
                    key={turn.id}
                    data-testid={`gathering-turn-thai-${turn.id}`}
                    className="ml-auto w-full max-w-[94%] sm:max-w-[82%] rounded-2xl bg-teal-50/95 dark:bg-teal-950/45 border border-teal-200/90 dark:border-teal-800/70 shadow-xs p-3.5 sm:p-4 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-teal-100/90 dark:bg-teal-900/60 text-teal-900 dark:text-teal-200 border border-teal-200 dark:border-teal-700/70">
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 rounded-full bg-teal-500 dark:bg-teal-400 shrink-0"
                        />
                        <span className="thai-text">{thaiName}</span>
                      </span>
                    </div>

                    {/* Large Translated Estonian / English for the room */}
                    <p
                      lang={turn.targetLang}
                      className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white tracking-tight leading-snug break-words select-text"
                    >
                      {turn.translatedText}
                    </p>

                    {/* Spoken Thai OR Inline Fix Form */}
                    {isEditingThis ? (
                      <form
                        onSubmit={(e) => {
                          void handleSubmitFix(e, turn);
                        }}
                        className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1"
                      >
                        <input
                          type="text"
                          autoFocus
                          maxLength={2000}
                          value={fixDraft}
                          onChange={(e) => setFixDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (
                              e.key === 'Escape' &&
                              !e.nativeEvent.isComposing &&
                              !isSavingFix
                            ) {
                              e.preventDefault();
                              handleCancelFix();
                            }
                          }}
                          disabled={isSavingFix}
                          placeholder={copy.fixPlaceholder}
                          aria-label={copy.fixAria}
                          data-testid={`gathering-fix-input-${turn.id}`}
                          className="thai-text flex-1 min-w-0 min-h-[38px] px-3 rounded-xl bg-white dark:bg-[#0B1117] border border-teal-200 dark:border-teal-800 text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:border-teal-500"
                        />
                        <div className="flex items-center justify-end gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={isSavingFix}
                            onClick={handleCancelFix}
                            className="min-h-[34px] px-2.5 rounded-xl text-xs font-medium bg-white/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                          >
                            {copy.cancelFix}
                          </button>
                          <button
                            type="submit"
                            disabled={isSavingFix || !fixDraft.trim()}
                            data-testid={`gathering-fix-save-${turn.id}`}
                            className="min-h-[34px] px-3 rounded-xl text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 dark:bg-teal-600 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                          >
                            {isSavingFix ? (
                              <Loader2
                                className="w-3.5 h-3.5 animate-spin shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <Check
                                className="w-3.5 h-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span>{copy.saveFix}</span>
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        {canFix && (
                          <p
                            lang="th"
                            className="thai-text text-sm sm:text-base text-teal-900/85 dark:text-teal-200/85 break-words select-text"
                          >
                            {renderSegmentedSource({
                              committedText: turn.originalText,
                              uncertainSpans: turn.uncertainSpans,
                              canTapToFix: true,
                              onTapFix: () => handleStartFix(turn),
                              noisyTitle: copy.noisyAudioTapToEdit,
                              fixAria: copy.fixUncertainAria,
                            })}
                          </p>
                        )}

                        <div className="flex items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveReplayTurnId(turn.id);
                              onSpeakText(
                                turn.translatedText,
                                turn.targetLang,
                                false,
                                turn.audioDataUrl,
                                'th'
                              );
                            }}
                            aria-label={copy.listenAria}
                            className={`inline-flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                              isReplayingThaiListen
                                ? 'bg-teal-200/90 dark:bg-teal-900 text-teal-950 dark:text-teal-100'
                                : 'bg-white/80 dark:bg-teal-900/40 text-teal-900 dark:text-teal-200 hover:bg-white dark:hover:bg-teal-900/60'
                            }`}
                          >
                            <Volume2
                              className="w-3 h-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span className={isUiThai ? 'thai-text' : ''}>
                              {copy.listen}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setActiveReplayTurnId(turn.id);
                              onSpeakText(
                                turn.translatedText,
                                turn.targetLang,
                                true,
                                undefined,
                                'th'
                              );
                            }}
                            aria-label={copy.slowAria}
                            className={`inline-flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                              isReplayingThaiSlow
                                ? 'bg-teal-200/90 dark:bg-teal-900 text-teal-950 dark:text-teal-100'
                                : 'bg-white/80 dark:bg-teal-900/40 text-teal-900 dark:text-teal-200 hover:bg-white dark:hover:bg-teal-900/60'
                            }`}
                          >
                            <span className={isUiThai ? 'thai-text' : ''}>
                              {copy.slow}
                            </span>
                          </button>
                          {canFix && (
                            <button
                              type="button"
                              onClick={() => handleStartFix(turn)}
                              aria-label={copy.fixAria}
                              data-testid={`gathering-fix-btn-${turn.id}`}
                              className="inline-flex items-center gap-1 min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold text-teal-800 dark:text-teal-300 hover:bg-white/70 dark:hover:bg-teal-900/50 transition-colors cursor-pointer"
                            >
                              <Pencil
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span className={isUiThai ? 'thai-text' : ''}>
                                {copy.fixWord}
                              </span>
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </article>
                );
              })}

              {/* In-flight Streaming Live Preview Cards */}
              {activeGatheringTurns.map((liveTurn) => {
                const combinedIn =
                  liveTurn.committedInput && liveTurn.provisionalInput
                    ? needsSpaceBetweenCommittedAndProvisional(
                        liveTurn.committedInput,
                        liveTurn.provisionalInput
                      )
                      ? `${liveTurn.committedInput} ${liveTurn.provisionalInput}`
                      : `${liveTurn.committedInput}${liveTurn.provisionalInput}`
                    : liveTurn.committedInput || liveTurn.provisionalInput || '';
                const resolvedLangs =
                  liveTurn.sourceLang && liveTurn.targetLang
                    ? {
                        sourceLang: liveTurn.sourceLang,
                        targetLang: liveTurn.targetLang,
                      }
                    : resolveLiveTurnLanguages(
                        'auto',
                        combinedIn,
                        liveTurn.output,
                        settings.partnerLanguage
                      );
                const isRoomTurn = resolvedLangs.targetLang === 'th';

                if (isRoomTurn) {
                  const liveSpeaker = liveTurn.speakerId
                    ? speakerById.get(liveTurn.speakerId)
                    : undefined;
                  const speakerName =
                    liveSpeaker?.customName ||
                    liveSpeaker?.label ||
                    liveTurn.speakerLabel ||
                    copy.gathering.roomSpeakerFallback;
                  const colorIndex =
                    liveSpeaker?.colorIndex ?? liveTurn.speakerColorIndex ?? 0;
                  const voiceStatus =
                    liveSpeaker?.voiceStatus ?? liveTurn.speakerVoiceStatus;
                  const palette = getGatheringSpeakerPalette(colorIndex);
                  const statusDotClass = getVoiceStatusDotClass(
                    voiceStatus,
                    palette.dot
                  );

                  return (
                    <article
                      key={`live-${liveTurn.turnId}`}
                      aria-live="polite"
                      data-testid={`gathering-live-turn-${liveTurn.turnId}`}
                      className={`mr-auto w-full max-w-[94%] sm:max-w-[82%] rounded-2xl bg-white/95 dark:bg-[#111923] border border-l-4 ring-1 ring-violet-400/40 dark:ring-violet-500/40 shadow-xs p-3.5 sm:p-4 space-y-2 ${palette.border}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold border ${palette.badge}`}
                        >
                          <span
                            aria-hidden="true"
                            className={`h-2 w-2 rounded-full shrink-0 ${statusDotClass}`}
                          />
                          <span>{speakerName}</span>
                        </span>
                        <span
                          aria-hidden="true"
                          className="inline-block h-2 w-2 rounded-full bg-violet-500 animate-pulse"
                        />
                      </div>

                      {liveTurn.output ? (
                        <p
                          lang="th"
                          className="thai-text thai-display text-xl sm:text-2xl font-bold text-slate-900 dark:text-white break-words"
                        >
                          {liveTurn.output}
                          <span
                            aria-hidden="true"
                            className="inline-block align-middle ml-1.5 w-2 h-2 rounded-full bg-emerald-500 animate-pulse"
                          />
                        </p>
                      ) : (
                        <p
                          className={`inline-flex items-center gap-2 text-sm font-semibold text-slate-500 dark:text-slate-400 ${
                            isUiThai ? 'thai-text' : ''
                          }`}
                        >
                          <Loader2
                            className="w-4 h-4 animate-spin text-violet-500 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{copy.translating}</span>
                        </p>
                      )}

                      {(liveTurn.committedInput || liveTurn.provisionalInput) && (
                        <p
                          lang={resolvedLangs.sourceLang}
                          className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 break-words"
                        >
                          {renderSegmentedSource({
                            committedText: liveTurn.committedInput,
                            provisionalText: liveTurn.provisionalInput,
                            uncertainSpans: liveTurn.uncertainSpans,
                            canTapToFix: false,
                            noisyTitle: copy.noisyAudioTapToEdit,
                            fixAria: copy.fixUncertainAria,
                          })}
                        </p>
                      )}
                    </article>
                  );
                }

                // Active Thai speaker streaming card
                const thaiName =
                  settings.thSpeakerName || copy.gathering.thaiSpeakerFallback;
                return (
                  <article
                    key={`live-${liveTurn.turnId}`}
                    aria-live="polite"
                    data-testid={`gathering-live-turn-${liveTurn.turnId}`}
                    className="ml-auto w-full max-w-[94%] sm:max-w-[82%] rounded-2xl bg-teal-50/95 dark:bg-teal-950/45 border border-teal-300 dark:border-teal-700 ring-1 ring-teal-400/40 shadow-xs p-3.5 sm:p-4 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-teal-100/90 dark:bg-teal-900/60 text-teal-900 dark:text-teal-200 border border-teal-200 dark:border-teal-700/70">
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 rounded-full bg-teal-500 animate-pulse shrink-0"
                        />
                        <span className="thai-text">{thaiName}</span>
                      </span>
                    </div>

                    {liveTurn.output ? (
                      <p
                        lang={resolvedLangs.targetLang}
                        className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white tracking-tight leading-snug break-words"
                      >
                        {liveTurn.output}
                        <span
                          aria-hidden="true"
                          className="inline-block align-middle ml-1.5 w-2 h-2 rounded-full bg-emerald-500 animate-pulse"
                        />
                      </p>
                    ) : (
                      <p
                        className={`inline-flex items-center gap-2 text-sm font-semibold text-teal-700 dark:text-teal-300 ${
                          isUiThai ? 'thai-text' : ''
                        }`}
                      >
                        <Loader2
                          className="w-4 h-4 animate-spin text-teal-600 dark:text-teal-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span>{copy.translating}</span>
                      </p>
                    )}

                    {(liveTurn.committedInput || liveTurn.provisionalInput) && (
                      <p
                        lang="th"
                        className="thai-text text-sm sm:text-base text-teal-900/85 dark:text-teal-200/85 break-words"
                      >
                        {renderSegmentedSource({
                          committedText: liveTurn.committedInput,
                          provisionalText: liveTurn.provisionalInput,
                          uncertainSpans: liveTurn.uncertainSpans,
                          canTapToFix: false,
                          noisyTitle: copy.noisyAudioTapToEdit,
                          fixAria: copy.fixUncertainAria,
                        })}
                      </p>
                    )}
                  </article>
                );
              })}
            </>
          )}
        </div>
      </div>

      {/* Live Diagnostics HUD (Developer Mode) */}
      {devSettings.enabled && devSettings.showHud && (
        <div className="relative z-20 shrink-0 bg-[#F8F9FA] dark:bg-[#0B1117]">
          <LiveDiagnosticsHud
            diagnostics={liveDiagnostics}
            liveState={liveState}
            audioLevel={audioLevel}
            effectiveLiveModel={effectiveLiveModel}
            effectiveLiveTts={effectiveLiveTts}
            devSettings={devSettings}
            onOpenDevSettings={onOpenDevSettings ?? (() => {})}
            placement="inline"
          />
        </div>
      )}

      {/* Bottom Hands-Free Dock */}
      <footer className="relative z-20 shrink-0 bg-white dark:bg-[#111923] border-t border-slate-200 dark:border-slate-800 lc-footer-safe">
        <div className="max-w-3xl mx-auto space-y-2">
          {/* Prioritized Live Health Banner */}
          {visibleHealthBanner && (
            <div
              role="status"
              data-testid="gathering-health-banner"
              data-health-code={visibleHealthBanner.code}
              className={`px-2.5 py-1.5 rounded-xl border text-[11px] sm:text-xs font-medium flex items-center justify-between gap-2 ${
                visibleHealthBanner.severity === 'warn'
                  ? 'bg-amber-50/95 dark:bg-amber-950/60 border-amber-300/90 dark:border-amber-700/80 text-amber-950 dark:text-amber-200'
                  : 'bg-slate-100/95 dark:bg-slate-900/90 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
              }`}
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                {visibleHealthBanner.severity === 'warn' ? (
                  <AlertTriangle
                    className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                ) : (
                  <Info
                    className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400"
                    aria-hidden="true"
                  />
                )}
                <span className={`truncate ${isUiThai ? 'thai-text' : ''}`}>
                  {copy.healthBanners[visibleHealthBanner.code]}
                </span>
              </span>

              <span className="inline-flex items-center gap-1 shrink-0">
                {visibleHealthBanner.showTapToUnlock && (
                  <button
                    type="button"
                    onClick={onToggleLiveMute}
                    data-testid="gathering-health-unlock-audio"
                    className={`px-2 py-0.5 rounded-lg text-[11px] font-bold bg-amber-600 hover:bg-amber-700 text-white transition-colors cursor-pointer whitespace-nowrap ${
                      isUiThai ? 'thai-text' : ''
                    }`}
                  >
                    {copy.tapToResumeAudio}
                  </button>
                )}
                {visibleHealthBanner.showSwitchToPtt && (
                  <button
                    type="button"
                    onClick={onSwitchToTapToSpeak}
                    data-testid="gathering-health-switch-ptt"
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold bg-amber-600 hover:bg-amber-700 text-white transition-colors cursor-pointer whitespace-nowrap ${
                      isUiThai ? 'thai-text' : ''
                    }`}
                  >
                    <Mic className="w-3 h-3 shrink-0" aria-hidden="true" />
                    <span>{copy.switchToTapToSpeak}</span>
                  </button>
                )}
                {!visibleHealthBanner.showTapToUnlock && (
                  <button
                    type="button"
                    onClick={onDismissHealthBanner}
                    aria-label={copy.dismissHealthAria}
                    data-testid="gathering-health-dismiss"
                    className="p-0.5 rounded-md opacity-70 hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 transition-opacity cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </span>
            </div>
          )}

          {/* Ephemeral-voice privacy notice */}
          {autoCloneEnabled && (
            <p
              data-testid="gathering-privacy-note"
              className={`flex items-center justify-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 text-center ${
                isUiThai ? 'thai-text' : ''
              }`}
            >
              <ShieldCheck
                className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0"
                aria-hidden="true"
              />
              <span>{copy.gathering.ephemeralVoicesNotice}</span>
            </p>
          )}

          {/* Live Hands-Free Controls OR Idle + Manual Fallback */}
          {isAutoLiveActive ? (
            <div className="space-y-2">
              {liveState !== 'connecting' && liveState !== 'reconnecting' && (
                <div className="flex items-center justify-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={onToggleLiveMute}
                    aria-pressed={isLiveMuted}
                    data-testid="gathering-mute-btn"
                    className={`inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-xl text-xs font-semibold border transition-colors cursor-pointer ${
                      isAudioUnlockNeeded
                        ? 'bg-amber-600 border-amber-600 text-white hover:bg-amber-700'
                        : isLiveMuted || liveState === 'muted'
                        ? 'bg-amber-100 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200'
                        : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {isAudioUnlockNeeded ? (
                      <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : isLiveMuted || liveState === 'muted' ? (
                      <MicOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <Mic className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className={isUiThai ? 'thai-text' : ''}>
                      {isAudioUnlockNeeded
                        ? copy.tapToResumeAudio
                        : isLiveMuted || liveState === 'muted'
                        ? copy.gathering.resumeMic
                        : copy.gathering.pauseMic}
                    </span>
                  </button>

                  {liveState === 'speaking' && (
                    <button
                      type="button"
                      onClick={onInterruptLive}
                      data-testid="gathering-interrupt-btn"
                      className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white transition-colors cursor-pointer"
                    >
                      <span className={isUiThai ? 'thai-text' : ''}>
                        {copy.replyNow}
                      </span>
                    </button>
                  )}

                  {liveState === 'listening' &&
                    !isLiveMuted &&
                    !isAudioUnlockNeeded && (
                      <button
                        type="button"
                        onClick={onCommitLiveTurn}
                        data-testid="gathering-commit-btn"
                        className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-xl text-xs font-bold bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 text-white transition-colors cursor-pointer"
                      >
                        <span className={isUiThai ? 'thai-text' : ''}>
                          {copy.translateNow}
                        </span>
                      </button>
                    )}
                </div>
              )}

              <div className="flex items-center gap-2">
                {isAudioUnlockNeeded ? (
                  <>
                    <button
                      type="button"
                      onClick={onToggleLiveMute}
                      data-testid="gathering-unlock-btn"
                      className="flex-1 min-w-0 h-[52px] sm:h-[56px] px-4 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-center gap-2 bg-amber-600 hover:bg-amber-700 text-white shadow-sm transition-colors cursor-pointer"
                    >
                      <Volume2
                        className="w-5 h-5 shrink-0"
                        aria-hidden="true"
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.tapToResumeAudio}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onSpeakerMicPress('auto')}
                      aria-pressed={true}
                      data-testid="gathering-live-btn"
                      className="h-[52px] sm:h-[56px] px-4 rounded-2xl font-bold text-sm flex items-center justify-center gap-1.5 bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-colors cursor-pointer shrink-0"
                    >
                      <Square
                        className="w-4 h-4 fill-current shrink-0"
                        aria-hidden="true"
                      />
                      <span className={isUiThai ? 'thai-text' : ''}>
                        {copy.stop}
                      </span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => onSpeakerMicPress('auto')}
                    aria-pressed={true}
                    data-testid="gathering-live-btn"
                    className="w-full h-[54px] sm:h-[58px] px-4 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-between gap-3 bg-rose-600 hover:bg-rose-700 text-white ring-4 ring-rose-500/20 shadow-sm transition-colors cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-2.5 min-w-0">
                      {liveState === 'connecting' ||
                      liveState === 'reconnecting' ? (
                        <Loader2
                          className="w-5 h-5 animate-spin shrink-0"
                          aria-hidden="true"
                        />
                      ) : (
                        <AudioBars
                          level={audioLevel}
                          voiceDetected={isVoiceDetected}
                          light
                        />
                      )}
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {liveStatusLabel}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/20 text-xs sm:text-sm font-bold shrink-0">
                      <Square
                        className="w-3.5 h-3.5 fill-current shrink-0"
                        aria-hidden="true"
                      />
                      <span className={isUiThai ? 'thai-text' : ''}>
                        {copy.gathering.stopGathering}
                      </span>
                    </span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {/* Hero Start Gathering Button */}
              <button
                type="button"
                disabled={isManualActive || isManualBusyTranslating}
                onClick={() => onSpeakerMicPress('auto')}
                aria-pressed={false}
                data-testid="gathering-live-btn"
                className="w-full h-[54px] sm:h-[58px] px-5 rounded-2xl font-bold text-base sm:text-lg flex items-center justify-center gap-2.5 bg-violet-600 hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-400 text-white shadow-sm transition-colors cursor-pointer disabled:opacity-45"
              >
                <Radio className="w-5 h-5 shrink-0" aria-hidden="true" />
                <span className={isUiThai ? 'thai-text' : ''}>
                  {copy.gathering.startGathering}
                </span>
              </button>

              {/* Compact Manual Tap-to-Speak Fallback Buttons */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={
                    isManualThaiCapturing ||
                    (isManualBusyTranslating && liveState !== 'speaking')
                  }
                  onClick={() => onSpeakerMicPress(settings.partnerLanguage)}
                  aria-pressed={isManualRoomCapturing}
                  data-testid="gathering-manual-room-btn"
                  className={`flex-1 min-w-0 min-h-[42px] px-3 rounded-xl text-xs sm:text-sm font-semibold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 ${
                    isManualRoomCapturing
                      ? 'bg-rose-600 border-rose-600 text-white hover:bg-rose-700'
                      : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {isManualRoomCapturing ? (
                    <>
                      <AudioBars
                        level={audioLevel}
                        voiceDetected={isVoiceDetected}
                        light
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.doneTranslate}
                      </span>
                    </>
                  ) : isManualBusyTranslating && activeSpeaker !== 'th' ? (
                    <>
                      <Loader2
                        className="w-4 h-4 animate-spin shrink-0"
                        aria-hidden="true"
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.translating}
                      </span>
                    </>
                  ) : (
                    <>
                      <Mic
                        className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 shrink-0"
                        aria-hidden="true"
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.gathering.manualRoomSpeak}
                      </span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={
                    isManualRoomCapturing ||
                    (isManualBusyTranslating && liveState !== 'speaking')
                  }
                  onClick={() => onSpeakerMicPress('th')}
                  aria-pressed={isManualThaiCapturing}
                  data-testid="gathering-manual-thai-btn"
                  className={`flex-1 min-w-0 min-h-[42px] px-3 rounded-xl text-xs sm:text-sm font-semibold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 ${
                    isManualThaiCapturing
                      ? 'bg-rose-600 border-rose-600 text-white hover:bg-rose-700'
                      : 'bg-teal-50/80 dark:bg-teal-950/40 border-teal-200 dark:border-teal-800/70 text-teal-900 dark:text-teal-200 hover:bg-teal-100/80 dark:hover:bg-teal-900/50'
                  }`}
                >
                  {isManualThaiCapturing ? (
                    <>
                      <AudioBars
                        level={audioLevel}
                        voiceDetected={isVoiceDetected}
                        light
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.doneTranslate}
                      </span>
                    </>
                  ) : isManualBusyTranslating && activeSpeaker === 'th' ? (
                    <>
                      <Loader2
                        className="w-4 h-4 animate-spin shrink-0"
                        aria-hidden="true"
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.translating}
                      </span>
                    </>
                  ) : (
                    <>
                      <Mic
                        className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0"
                        aria-hidden="true"
                      />
                      <span
                        className={`truncate ${isUiThai ? 'thai-text' : ''}`}
                      >
                        {copy.gathering.manualThaiSpeak}
                      </span>
                    </>
                  )}
                </button>

                {(isManualActive || isManualBusyTranslating) && (
                  <button
                    type="button"
                    onClick={onCancelRecording}
                    aria-label={copy.cancelRecAria}
                    title={copy.cancelTitle}
                    data-testid="gathering-manual-cancel-btn"
                    className="min-h-[42px] min-w-[42px] rounded-xl flex items-center justify-center border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 transition-colors cursor-pointer shrink-0"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </footer>
    </main>
  );
};
