import React, { useEffect, useState } from 'react';
import { useSyncedToast } from './ui';
import type {
  ConversationTurn,
  GatheringSpeakerProfile,
  LanguageCode,
  LiveDiagnosticsState,
  LiveModelId,
  LivePresetId,
  LiveSttBackend,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerMemory,
  ToneRegister,
  UserSettings,
} from '../types/translator';
import type { LiveCapabilities } from '../utils/api';
import type {
  ActiveMicTarget,
  GatheringSpeakerUpdateInput,
  LiveStreamState,
} from '../hooks/useVoiceRecorder';
import {
  getSpineLabels,
  resolvePaneOrder,
  resolveViewedTurn,
  selectPrimaryHealthBanner,
  type ActiveGatheringTurn,
  type FaceToFaceLayout,
  type LiveTranscriptPreview,
  type LiveTranscriptSlice,
} from '../utils/faceToFaceLogic';
import { resolveTopEdgeSurfaceColors } from '../utils/viewportLayout';
import {
  loadFaceToFacePrefs,
  saveFaceToFacePrefs,
} from './faceToFace/paneCopy';
import {
  DEFAULT_DEV_SETTINGS_STATE,
  countModifiedDevSettings,
  type ClientDevConfig,
  type DevSettingsState,
  type ServerDevConfig,
} from '../utils/devSettings';
import { CenterControlSpine } from './faceToFace/CenterControlSpine';
import { DevSettingsModal } from './faceToFace/DevSettingsModal';
import { GatheringView } from './faceToFace/GatheringView';
import { LiveDiagnosticsHud } from './faceToFace/LiveDiagnosticsHud';
import { LiveSettingsModal } from './faceToFace/LiveSettingsModal';
import { PartnerPane } from './faceToFace/PartnerPane';
import type { MemoryRemovalTarget } from './faceToFace/PartnerProfileCard';

interface FaceToFaceViewProps {
  turns: ConversationTurn[];
  tone: ToneRegister;
  onCycleTone: () => void;
  settings: UserSettings;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onSwapGenders: () => void;
  onToggleVoiceOutput: () => void;
  onToggleDarkMode: () => void;
  onChangePartnerLanguage: (lang: PartnerLanguage) => void;
  onChangeLiveModel: (model: LiveModelId) => void;
  onChangeLiveTts: (tts: LiveTtsBackend) => void;
  onChangeLiveStt: (stt: LiveSttBackend) => void;
  onApplyLivePreset: (presetId: LivePresetId) => void;
  liveCapabilities: LiveCapabilities | null;
  effectiveLiveModel: LiveModelId;
  isSavedModelUnavailable: boolean;
  isGatheringFallback: boolean;
  modelAvailableMap: ReadonlyMap<LiveModelId, boolean> | null;
  effectiveLiveTts: LiveTtsBackend;
  isCoupledNativeTts: boolean;
  isSavedTtsUnavailable: boolean;
  ttsAvailableMap: ReadonlyMap<LiveTtsBackend, boolean> | null;
  effectiveLiveStt: LiveSttBackend;
  isCoupledNativeStt: boolean;
  isGatheringForcedStt: boolean;
  isSavedSttUnavailable: boolean;
  sttAvailableMap: ReadonlyMap<LiveSttBackend, boolean> | null;
  walkieRoomPaired: boolean;
  onOpenWalkieMode: () => void;
  gatheringMode?: boolean;
  onToggleGatheringMode?: () => void;
  onToggleGatheringAutoClone?: () => void;
  gatheringSpeakers?: GatheringSpeakerProfile[];
  activeGatheringTurns?: ActiveGatheringTurn[];
  onUpdateGatheringSpeaker?: (update: GatheringSpeakerUpdateInput) => void;
  onClearTurns: () => void;
  isRecording: boolean;
  isStreamingLive: boolean;
  liveState: LiveStreamState;
  isLiveMuted: boolean;
  isAudioUnlockNeeded: boolean;
  liveDiagnostics: LiveDiagnosticsState | null;
  activeSpeaker: ActiveMicTarget | null;
  audioLevel: number;
  isVoiceDetected: boolean;
  isTranslating: boolean;
  errorMessage: string | null;
  onDismissError: () => void;
  liveTranscript: LiveTranscriptSlice | null;
  liveTranscripts?: LiveTranscriptPreview[];
  onSpeakerMicPress: (speaker: ActiveMicTarget) => void;
  onCancelRecording: () => void;
  onToggleLiveMute: () => void;
  onInterruptLive: () => void;
  onCommitLiveTurn: () => void;
  onSwitchToTapToSpeak: () => void;
  onSendTextTurn: (text: string, speaker: LanguageCode) => Promise<void>;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void;
  speakingKey: string | null;
  speakerMemory: SpeakerMemory;
  onCorrectTurn: (turnId: string, correctedText: string) => Promise<void>;
  onAddMemoryTerm: (term: string) => void;
  onRemoveMemoryItem: (target: MemoryRemovalTarget) => void;
  onResetSpeakerMemory: () => void;
  devSettings?: DevSettingsState;
  onToggleDevMode?: () => void;
  onToggleDevHud?: () => void;
  onChangeClientDevSetting?: <K extends keyof ClientDevConfig>(
    key: K,
    value: ClientDevConfig[K]
  ) => void;
  onResetClientDevSetting?: (key: keyof ClientDevConfig) => void;
  onChangeServerDevSetting?: <K extends keyof ServerDevConfig>(
    key: K,
    value: ServerDevConfig[K]
  ) => void;
  onResetServerDevSetting?: (key: keyof ServerDevConfig) => void;
  onResetAllDevSettings?: () => void;
  onImportDevSettings?: (
    client: Partial<ClientDevConfig>,
    server: Partial<ServerDevConfig>
  ) => void;
  clientPendingRestartKeys?: string[];
  onRestartLiveSession?: () => void;
}

export const FaceToFaceView: React.FC<FaceToFaceViewProps> = ({
  turns,
  tone,
  onCycleTone,
  settings,
  onUpdateSettings,
  onSwapGenders,
  onToggleVoiceOutput,
  onToggleDarkMode,
  onChangePartnerLanguage,
  onChangeLiveModel,
  onChangeLiveTts,
  onChangeLiveStt,
  onApplyLivePreset,
  liveCapabilities,
  effectiveLiveModel,
  isSavedModelUnavailable,
  isGatheringFallback,
  modelAvailableMap,
  effectiveLiveTts,
  isCoupledNativeTts,
  isSavedTtsUnavailable,
  ttsAvailableMap,
  effectiveLiveStt,
  isCoupledNativeStt,
  isGatheringForcedStt,
  isSavedSttUnavailable,
  sttAvailableMap,
  walkieRoomPaired,
  onOpenWalkieMode,
  gatheringMode,
  onToggleGatheringMode,
  onToggleGatheringAutoClone,
  gatheringSpeakers = [],
  activeGatheringTurns = [],
  onUpdateGatheringSpeaker,
  onClearTurns,
  isRecording,
  isStreamingLive,
  liveState,
  isLiveMuted,
  isAudioUnlockNeeded,
  liveDiagnostics,
  activeSpeaker,
  audioLevel,
  isVoiceDetected,
  isTranslating,
  errorMessage,
  onDismissError,
  liveTranscript,
  liveTranscripts,
  onSpeakerMicPress,
  onCancelRecording,
  onToggleLiveMute,
  onInterruptLive,
  onCommitLiveTurn,
  onSwitchToTapToSpeak,
  onSendTextTurn,
  onSpeakText,
  speakingKey,
  speakerMemory,
  onCorrectTurn,
  onAddMemoryTerm,
  onRemoveMemoryItem,
  onResetSpeakerMemory,
  devSettings = DEFAULT_DEV_SETTINGS_STATE,
  onToggleDevMode,
  onToggleDevHud,
  onChangeClientDevSetting,
  onResetClientDevSetting,
  onChangeServerDevSetting,
  onResetServerDevSetting,
  onResetAllDevSettings,
  onImportDevSettings,
  clientPendingRestartKeys = [],
  onRestartLiveSession,
}) => {
  const [prefs, setPrefs] = useState<{
    layout: FaceToFaceLayout;
    swapped: boolean;
  }>(() => loadFaceToFacePrefs());
  const { layout, swapped } = prefs;
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [viewingTurnIndex, setViewingTurnIndex] = useState<number | null>(null);
  const [healthNowMs, setHealthNowMs] = useState<number>(() => Date.now());
  const [dismissedBannerKey, setDismissedBannerKey] = useState<string | null>(
    null
  );
  const [liveSettingsOpen, setLiveSettingsOpen] = useState(false);
  const [devSettingsOpen, setDevSettingsOpen] = useState(false);
  const [isTabletOrWider, setIsTabletOrWider] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 768px)');
    const sync = () => setIsTabletOrWider(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    saveFaceToFacePrefs(prefs);
  }, [prefs]);

  const isLiveActive = isRecording || isStreamingLive;
  const latestTurnId = turns.at(-1)?.id ?? null;

  useEffect(() => {
    setViewingTurnIndex(null);
  }, [latestTurnId, isLiveActive]);

  const isCapturingLiveTurn =
    isStreamingLive &&
    (activeSpeaker === 'en' ||
      activeSpeaker === 'et' ||
      activeSpeaker === 'th') &&
    (liveState === 'connecting' ||
      liveState === 'listening' ||
      liveState === 'muted');
  const isTurnTimerActive =
    isRecording || (isCapturingLiveTurn && liveState !== 'connecting');

  useEffect(() => {
    if (!isTurnTimerActive) {
      setRecordingSeconds(0);
      return;
    }
    setRecordingSeconds(0);
    const id = window.setInterval(() => {
      setRecordingSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [isTurnTimerActive, activeSpeaker]);

  const isAutoLiveActive = isLiveActive && activeSpeaker === 'auto';
  const viewed = resolveViewedTurn(turns, viewingTurnIndex);
  const latestTurn = turns.at(-1) ?? null;
  const { firstPaneLang, secondPaneLang } = resolvePaneOrder(
    swapped,
    settings.partnerLanguage
  );
  const isSideBySide = layout === 'side-by-side' && isTabletOrWider;
  const voiceEnabled = settings.autoPlayAudio;
  const isMainThai = secondPaneLang === 'th';
  const isGatheringMode = Boolean(gatheringMode ?? settings.gatheringMode);
  const topSurface = resolveTopEdgeSurfaceColors({
    appMode: 'face-to-face',
    firstPaneLang,
    secondPaneLang,
    isSideBySide,
    darkMode: settings.darkMode,
  });
  const effectiveTopHex = isGatheringMode
    ? settings.darkMode
      ? '#111923'
      : '#FFFFFF'
    : topSurface.primaryHex;

  // Sync root/body/theme-color with exact 100%-opaque top pane surface color
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.style.backgroundColor = effectiveTopHex;
    document.body.style.backgroundColor = effectiveTopHex;
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', effectiveTopHex);
    }
  }, [effectiveTopHex]);

  const spine = getSpineLabels({
    mainLang: secondPaneLang,
    partnerLang: settings.partnerLanguage,
    tone,
    liveModel: effectiveLiveModel,
    liveTts: effectiveLiveTts,
    isAutoLiveActive,
    isLiveMuted,
    voiceEnabled,
    isSideBySide,
    darkMode: settings.darkMode,
  });

  useSyncedToast({
    id: 'face-to-face-error',
    message: errorMessage,
    tone: 'error',
    dismissLabel: spine.dismissErrorLabel,
    thaiText: isMainThai,
    onDismiss: onDismissError,
  });
  const hasConversationContent =
    turns.length > 0 ||
    Boolean(
      liveTranscript?.input?.trim() ||
        liveTranscript?.provisionalInput?.trim() ||
        liveTranscript?.output?.trim()
    );

  const lastHealthEventAtMs = liveDiagnostics?.lastHealthEvent?.atMs;
  useEffect(() => {
    if (liveState === 'idle') {
      setDismissedBannerKey(null);
      return;
    }
    const now = Date.now();
    setHealthNowMs(now);
    if (
      typeof lastHealthEventAtMs === 'number' &&
      Number.isFinite(lastHealthEventAtMs)
    ) {
      const remaining = lastHealthEventAtMs + 12_050 - now;
      if (remaining > 0) {
        const timer = window.setTimeout(() => {
          setHealthNowMs(Date.now());
        }, remaining);
        return () => window.clearTimeout(timer);
      }
    }
    return undefined;
  }, [lastHealthEventAtMs, liveState]);

  const rawHealthBanner = selectPrimaryHealthBanner(
    liveDiagnostics,
    liveState,
    isAudioUnlockNeeded,
    healthNowMs
  );
  const bannerKey = rawHealthBanner
    ? `${rawHealthBanner.code}:${lastHealthEventAtMs ?? 0}`
    : null;
  const activeHealthBanner =
    rawHealthBanner &&
    (rawHealthBanner.showTapToUnlock || bannerKey !== dismissedBannerKey)
      ? rawHealthBanner
      : null;

  const handleDismissHealthBanner = () => {
    if (bannerKey) {
      setDismissedBannerKey(bannerKey);
    }
  };

  const handleStepTurn = (delta: -1 | 1) => {
    if (turns.length <= 1) return;
    const base =
      viewingTurnIndex === null ? turns.length - 1 : viewingTurnIndex;
    const next = Math.max(0, Math.min(turns.length - 1, base + delta));
    setViewingTurnIndex(next === turns.length - 1 ? null : next);
  };

  const handleSwapSides = () => {
    setPrefs((prev) => ({ ...prev, swapped: !prev.swapped }));
  };

  const handleToggleLayout = () => {
    setPrefs((prev) => ({
      ...prev,
      layout: prev.layout === 'across' ? 'side-by-side' : 'across',
    }));
  };

  const handleOpenLiveSettings = () => {
    setLiveSettingsOpen(true);
  };

  const handleOpenDevSettings = () => {
    setLiveSettingsOpen(false);
    setDevSettingsOpen(true);
  };

  const devModifiedCount = countModifiedDevSettings(devSettings);
  const serverPendingRestartKeys =
    liveDiagnostics?.pendingServerRestartKeys ?? [];
  const serverDevConfigDisabled = liveCapabilities?.devConfigEnabled === false;

  const liveSettingsModal = (
    <LiveSettingsModal
      open={liveSettingsOpen}
      onClose={() => setLiveSettingsOpen(false)}
      uiLang={secondPaneLang}
      context={isGatheringMode ? 'gathering' : 'face-to-face'}
      isLiveActive={isLiveActive}
      settings={settings}
      liveCapabilities={liveCapabilities}
      effectiveLiveModel={effectiveLiveModel}
      isSavedModelUnavailable={isSavedModelUnavailable}
      isGatheringFallback={isGatheringFallback}
      modelAvailableMap={modelAvailableMap}
      effectiveLiveTts={effectiveLiveTts}
      isCoupledNativeTts={isCoupledNativeTts}
      isSavedTtsUnavailable={isSavedTtsUnavailable}
      ttsAvailableMap={ttsAvailableMap}
      effectiveLiveStt={effectiveLiveStt}
      isCoupledNativeStt={isCoupledNativeStt}
      isGatheringForcedStt={isGatheringForcedStt}
      isSavedSttUnavailable={isSavedSttUnavailable}
      sttAvailableMap={sttAvailableMap}
      onApplyLivePreset={onApplyLivePreset}
      onChangeLiveModel={onChangeLiveModel}
      onChangeLiveTts={onChangeLiveTts}
      onChangeLiveStt={onChangeLiveStt}
      onUpdateSettings={onUpdateSettings}
      onToggleGatheringMode={onToggleGatheringMode}
      devModeEnabled={devSettings.enabled}
      devHudEnabled={devSettings.showHud}
      devModifiedCount={devModifiedCount}
      onToggleDevMode={onToggleDevMode}
      onToggleDevHud={onToggleDevHud}
      onOpenDevSettings={handleOpenDevSettings}
    />
  );

  const devSettingsModal = (
    <DevSettingsModal
      open={devSettingsOpen}
      onClose={() => setDevSettingsOpen(false)}
      devSettings={devSettings}
      onChangeClientSetting={onChangeClientDevSetting ?? (() => {})}
      onResetClientSetting={onResetClientDevSetting ?? (() => {})}
      onChangeServerSetting={onChangeServerDevSetting ?? (() => {})}
      onResetServerSetting={onResetServerDevSetting ?? (() => {})}
      onResetAll={onResetAllDevSettings ?? (() => {})}
      onImportSettings={onImportDevSettings ?? (() => {})}
      onToggleHud={onToggleDevHud ?? (() => {})}
      isLiveActive={isLiveActive}
      clientPendingRestartKeys={clientPendingRestartKeys}
      serverPendingRestartKeys={serverPendingRestartKeys}
      onRestartLiveSession={onRestartLiveSession ?? (() => {})}
      serverDevConfigDisabled={serverDevConfigDisabled}
    />
  );

  const sharedPaneProps = {
    isSideBySide,
    swapped,
    settings,
    onUpdateSettings,
    onSwapGenders,
    onSwapSides: handleSwapSides,
    onToggleVoiceOutput,
    onToggleDarkMode,
    onChangePartnerLanguage,
    effectiveLiveModel,
    effectiveLiveTts,
    onOpenLiveSettings: handleOpenLiveSettings,
    viewedTurn: viewed.activeTurn,
    latestTurn,
    previousTurn: viewed.previousTurn,
    activeTurnIndex: viewed.activeIndex,
    totalTurns: viewed.totalTurns,
    onStepTurn: handleStepTurn,
    liveTranscript,
    liveTranscripts,
    isRecording,
    isLiveActive,
    isStreamingLive,
    liveState,
    isLiveMuted,
    isAudioUnlockNeeded,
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
    onDismissHealthBanner: handleDismissHealthBanner,
    onSendTextTurn,
    onSpeakText,
    speakerMemory,
    onCorrectTurn,
    onAddMemoryTerm,
    onRemoveMemoryItem,
    onResetSpeakerMemory,
  };

  if (isGatheringMode) {
    return (
      <>
        <GatheringView
          uiLang={secondPaneLang}
          turns={turns}
          activeGatheringTurns={activeGatheringTurns}
          gatheringSpeakers={gatheringSpeakers}
          settings={settings}
          effectiveLiveModel={effectiveLiveModel}
          effectiveLiveTts={effectiveLiveTts}
          isRecording={isRecording}
          isStreamingLive={isStreamingLive}
          liveState={liveState}
          isLiveMuted={isLiveMuted}
          isAudioUnlockNeeded={isAudioUnlockNeeded}
          liveDiagnostics={liveDiagnostics}
          devSettings={devSettings}
          onOpenDevSettings={handleOpenDevSettings}
          healthBanner={activeHealthBanner}
          activeSpeaker={activeSpeaker}
          audioLevel={audioLevel}
          isVoiceDetected={isVoiceDetected}
          isTranslating={isTranslating}
          speakingKey={speakingKey}
          onToggleGatheringMode={
            onToggleGatheringMode ??
            (() => onUpdateSettings({ gatheringMode: false }))
          }
          onToggleGatheringAutoClone={
            onToggleGatheringAutoClone ??
            (() =>
              onUpdateSettings({
                gatheringAutoClone: settings.gatheringAutoClone === false,
              }))
          }
          onUpdateGatheringSpeaker={onUpdateGatheringSpeaker ?? (() => {})}
          onChangePartnerLanguage={onChangePartnerLanguage}
          onOpenLiveSettings={handleOpenLiveSettings}
          onToggleVoiceOutput={onToggleVoiceOutput}
          onToggleDarkMode={onToggleDarkMode}
          onClearTurns={onClearTurns}
          onSpeakerMicPress={onSpeakerMicPress}
          onCancelRecording={onCancelRecording}
          onToggleLiveMute={onToggleLiveMute}
          onInterruptLive={onInterruptLive}
          onCommitLiveTurn={onCommitLiveTurn}
          onSwitchToTapToSpeak={onSwitchToTapToSpeak}
          onDismissHealthBanner={handleDismissHealthBanner}
          onSpeakText={onSpeakText}
          onCorrectTurn={onCorrectTurn}
        />
        {liveSettingsModal}
        {devSettingsModal}
      </>
    );
  }

  return (
    <main
      aria-label="Khuu Face-to-Face Tabletop Interpreter"
      data-testid="face-to-face-view"
      className="khuu-app-shell flex flex-col text-slate-900 dark:text-slate-100 select-none overflow-hidden"
    >
      {/* Bounded 100%-opaque fixed top-edge cap satisfying WebKit LocalFrameView::fixedContainerEdges */}
      {topSurface.isSplit ? (
        <div
          aria-hidden="true"
          data-testid="khuu-top-edge-cap"
          className={`khuu-top-edge-cap flex ${topSurface.primaryBgClass}`}
        >
          <div className={`flex-1 h-full ${topSurface.primaryBgClass}`} />
          <div className="hidden md:block md:w-[82px] shrink-0 h-full bg-white dark:bg-[#111923] border-x border-slate-200 dark:border-slate-800" />
          <div className={`flex-1 h-full ${topSurface.secondaryBgClass}`} />
        </div>
      ) : (
        <div
          aria-hidden="true"
          data-testid="khuu-top-edge-cap"
          className={`khuu-top-edge-cap ${topSurface.primaryBgClass}`}
        />
      )}

      {/* Solid opaque backdrop nested inside shell */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[#F8F9FA] dark:bg-[#0B1117]"
      />

      {/* Main Split Container: Across-the-Table OR Side-by-Side */}
      <div
        className={`relative z-10 flex-1 min-h-0 flex ${
          isSideBySide ? 'flex-col md:flex-row' : 'flex-col'
        }`}
      >
        <PartnerPane
          key={firstPaneLang === 'th' ? 'thai-pane' : 'partner-pane'}
          paneLang={firstPaneLang}
          rotated={!isSideBySide}
          position="first"
          healthBanner={null}
          {...sharedPaneProps}
        />

        <CenterControlSpine
          spine={spine}
          tone={tone}
          effectiveLiveModel={effectiveLiveModel}
          effectiveLiveTts={effectiveLiveTts}
          isMainThai={isMainThai}
          isSideBySide={isSideBySide}
          hasConversationContent={hasConversationContent}
          isLiveActive={isLiveActive}
          isAutoLiveActive={isAutoLiveActive}
          liveState={liveState}
          isLiveMuted={isLiveMuted}
          isAudioUnlockNeeded={isAudioUnlockNeeded}
          isTranslating={isTranslating}
          audioLevel={audioLevel}
          isVoiceDetected={isVoiceDetected}
          voiceEnabled={voiceEnabled}
          walkieRoomPaired={walkieRoomPaired}
          onCycleTone={onCycleTone}
          onOpenLiveSettings={handleOpenLiveSettings}
          onClearTurns={onClearTurns}
          onSpeakerMicPress={onSpeakerMicPress}
          onToggleLiveMute={onToggleLiveMute}
          onToggleVoiceOutput={onToggleVoiceOutput}
          onToggleLayout={handleToggleLayout}
          onSwapSides={handleSwapSides}
          onOpenWalkieMode={onOpenWalkieMode}
          gatheringMode={isGatheringMode}
          onToggleGatheringMode={onToggleGatheringMode}
        />

        <PartnerPane
          key={secondPaneLang === 'th' ? 'thai-pane' : 'partner-pane'}
          paneLang={secondPaneLang}
          rotated={false}
          position="second"
          healthBanner={activeHealthBanner}
          {...sharedPaneProps}
        />
      </div>

      {devSettings.enabled && devSettings.showHud && (
        <LiveDiagnosticsHud
          diagnostics={liveDiagnostics}
          liveState={liveState}
          audioLevel={audioLevel}
          effectiveLiveModel={effectiveLiveModel}
          effectiveLiveTts={effectiveLiveTts}
          devSettings={devSettings}
          onOpenDevSettings={handleOpenDevSettings}
          placement="floating"
        />
      )}

      {liveSettingsModal}
      {devSettingsModal}
    </main>
  );
};
