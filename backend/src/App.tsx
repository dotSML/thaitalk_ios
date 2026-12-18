import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  LiveModelId,
  LivePresetId,
  LiveSttBackend,
  LiveTtsBackend,
  PartnerLanguage,
  ToneRegister,
  UserSettings,
} from './types/translator';
import {
  CLIENT_SESSION_ONLY_KEYS,
  getEffectiveClientDevConfig,
  getEffectiveServerDevOverrides,
  loadDevSettings,
  sanitizeClientDevConfig,
  sanitizeServerDevConfig,
  saveDevSettings,
  type ClientDevConfig,
  type DevSettingsState,
  type ServerDevConfig,
} from './utils/devSettings';
import { loadUserSettings } from './utils/storage';
import { getNextToneRegister } from './utils/faceToFaceLogic';
import { getLivePresetSpec } from './utils/liveModels';
import { parseWalkieDeepLink } from './utils/walkieLogic';
import { useVoiceRecorder } from './hooks/useVoiceRecorder';
import { useConversationSession } from './hooks/useConversationSession';
import {
  resolveEffectiveLiveModel,
  resolveEffectiveLiveStt,
  resolveEffectiveLiveTts,
  useLiveCapabilities,
} from './hooks/useLiveCapabilities';
import { useWalkieRoom } from './hooks/useWalkieRoom';
import { useAppUpdater } from './hooks/useAppUpdater';
import {
  useAppThemeAndViewport,
  type AppMode,
} from './hooks/useAppThemeAndViewport';
import { fetchAuthStatus, loginWithAccessToken } from './utils/api';
import { FaceToFaceView } from './components/FaceToFaceView';
import { GlobalOverlays } from './components/GlobalOverlays';
import { ErrorBoundary } from './components/ErrorBoundary';

const loadWalkieRoomScreen = () =>
  import('./components/walkie/WalkieRoomScreen').then((mod) => ({
    default: mod.WalkieRoomScreen,
  }));

export default function App() {
  const [WalkieScreenComponent, setWalkieScreenComponent] = useState(() =>
    lazy(loadWalkieRoomScreen)
  );
  const [settings, setSettings] = useState<UserSettings>(() =>
    loadUserSettings()
  );
  const [devSettings, setDevSettings] = useState<DevSettingsState>(() => {
    const loaded = loadDevSettings();
    if (typeof window !== 'undefined') {
      const devParam = new URLSearchParams(window.location.search)
        .get('dev')
        ?.trim()
        .toLowerCase();
      if (devParam === '1' || devParam === 'true') {
        return { ...loaded, enabled: true };
      }
    }
    return loaded;
  });
  const [initialDeepLink] = useState(() =>
    typeof window !== 'undefined'
      ? parseWalkieDeepLink(window.location.search)
      : { openWalkie: false, roomCode: null }
  );
  const [appMode, setAppMode] = useState<AppMode>(() =>
    initialDeepLink.openWalkie ? 'walkie' : 'face-to-face'
  );
  const [authGateRequired, setAuthGateRequired] = useState(false);
  const [accessTokenInput, setAccessTokenInput] = useState('');
  const [accessTokenError, setAccessTokenError] = useState<string | null>(null);
  const [isSubmittingAccessToken, setIsSubmittingAccessToken] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthStatus(controller.signal).then((status) => {
      if (!controller.signal.aborted) {
        setAuthGateRequired(status.authRequired && !status.authenticated);
      }
    });
    return () => controller.abort();
  }, []);

  const handleSubmitAccessToken = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = accessTokenInput.trim();
      if (!trimmed || isSubmittingAccessToken) return;
      setIsSubmittingAccessToken(true);
      setAccessTokenError(null);
      try {
        const res = await loginWithAccessToken(trimmed);
        if (res.ok) {
          setAuthGateRequired(false);
          setAccessTokenInput('');
          window.location.reload();
        } else {
          setAccessTokenError(res.error || 'Invalid access token.');
        }
      } catch (err) {
        setAccessTokenError(
          err instanceof Error ? err.message : 'Could not sign in.'
        );
      } finally {
        setIsSubmittingAccessToken(false);
      }
    },
    [accessTokenInput, isSubmittingAccessToken]
  );

  const tone: ToneRegister = settings.defaultTone;

  const didMountDevSaveRef = useRef(false);
  useEffect(() => {
    if (!didMountDevSaveRef.current) {
      didMountDevSaveRef.current = true;
      if (devSettings.enabled) {
        saveDevSettings(devSettings);
      }
      return;
    }
    saveDevSettings(devSettings);
  }, [devSettings]);

  const effectiveClientDevConfig = useMemo(
    () => getEffectiveClientDevConfig(devSettings),
    [devSettings]
  );
  const effectiveServerDevOverrides = useMemo(
    () => getEffectiveServerDevOverrides(devSettings),
    [devSettings]
  );
  const showDiagnosticsHud = devSettings.enabled && devSettings.showHud;

  const recorder = useVoiceRecorder({
    clientDevConfig: effectiveClientDevConfig,
    serverDevOverrides: effectiveServerDevOverrides,
    showDiagnosticsHud,
  });
  const appUpdater = useAppUpdater();
  const liveCapabilities = useLiveCapabilities();
  const {
    effectiveModel: effectiveLiveModel,
    isSavedModelUnavailable,
    isGatheringFallback,
    availableMap: modelAvailableMap,
  } = resolveEffectiveLiveModel(settings.liveModel, liveCapabilities, {
    gatheringMode: Boolean(settings.gatheringMode),
  });
  const {
    effectiveTts: effectiveLiveTts,
    isCoupledNative: isCoupledNativeTts,
    isSavedTtsUnavailable,
    availableMap: ttsAvailableMap,
  } = resolveEffectiveLiveTts(
    settings.liveTts,
    effectiveLiveModel,
    liveCapabilities
  );
  const {
    effectiveStt: effectiveLiveStt,
    isCoupledNative: isCoupledNativeStt,
    isGatheringForced: isGatheringForcedStt,
    isSavedSttUnavailable,
    availableMap: sttAvailableMap,
  } = resolveEffectiveLiveStt(
    settings.liveStt,
    effectiveLiveModel,
    liveCapabilities,
    { gatheringMode: Boolean(settings.gatheringMode) }
  );
  useAppThemeAndViewport(settings, appMode);
  const session = useConversationSession({
    settings,
    effectiveLiveModel,
    effectiveLiveTts,
    effectiveLiveStt,
    recorder,
    serverDevOverrides: effectiveServerDevOverrides,
  });

  // Destructure stable callbacks so high-frequency audioLevel updates on facade objects
  // never trigger effect churn or callback recreation across child trees.
  const {
    resetActiveCapture,
    handleSpeakText,
    setSpeakerMemory,
    handleRestartLiveSession,
    updateLiveDevConfig,
  } = session;
  const {
    setVoiceOutputMuted,
    updateLiveGenders,
    updateLiveTone,
    stopAudioPlayback,
    unlockAudio,
  } = recorder;

  const gatheringModeRef = useRef<boolean>(Boolean(settings.gatheringMode));
  gatheringModeRef.current = Boolean(settings.gatheringMode);

  const gatheringAutoCloneRef = useRef<boolean>(
    settings.gatheringAutoClone !== false
  );
  gatheringAutoCloneRef.current = settings.gatheringAutoClone !== false;

  const handleUpdateSettings = useCallback(
    (patch: Partial<UserSettings>) => {
      const gatheringChanging =
        patch.gatheringMode !== undefined &&
        Boolean(patch.gatheringMode) !== gatheringModeRef.current;
      const autoCloneChanging =
        patch.gatheringAutoClone !== undefined &&
        (patch.gatheringAutoClone !== false) !== gatheringAutoCloneRef.current;
      if (gatheringChanging) {
        gatheringModeRef.current = Boolean(patch.gatheringMode);
      }
      if (autoCloneChanging) {
        gatheringAutoCloneRef.current = patch.gatheringAutoClone !== false;
      }
      if (
        gatheringChanging ||
        (autoCloneChanging && gatheringModeRef.current)
      ) {
        resetActiveCapture();
      }
      setSettings((prev) => ({ ...prev, ...patch }));
    },
    [resetActiveCapture]
  );

  const handleToggleGatheringMode = useCallback(() => {
    const nextGathering = !gatheringModeRef.current;
    gatheringModeRef.current = nextGathering;
    resetActiveCapture();
    setSettings((prev) => ({
      ...prev,
      gatheringMode: nextGathering,
    }));
  }, [resetActiveCapture]);

  const handleToggleGatheringAutoClone = useCallback(() => {
    const nextAutoClone = !gatheringAutoCloneRef.current;
    gatheringAutoCloneRef.current = nextAutoClone;
    if (gatheringModeRef.current) {
      resetActiveCapture();
    }
    setSettings((prev) => ({
      ...prev,
      gatheringAutoClone: nextAutoClone,
    }));
  }, [resetActiveCapture]);

  const handleOpenWalkieFromNotification = useCallback(() => {
    resetActiveCapture();
    setAppMode('walkie');
  }, [resetActiveCapture]);

  const walkie = useWalkieRoom({
    active: appMode === 'walkie',
    initialRoomCode: initialDeepLink.roomCode,
    settings,
    speakerMemory: session.speakerMemory,
    recorder,
    onUpdateSettings: handleUpdateSettings,
    onUpdateSpeakerMemory: setSpeakerMemory,
    onSpeakText: handleSpeakText,
    onOpenWalkieRoomFromNotification: handleOpenWalkieFromNotification,
  });

  const { cancelWalkieVoice, dismissIncomingAlert } = walkie;

  // Sync Text-Only / Voice Output mute state only stopping active playback on an explicit mute toggle
  const prevAutoPlayRef = useRef(settings.autoPlayAudio);
  useEffect(() => {
    const changed = prevAutoPlayRef.current !== settings.autoPlayAudio;
    prevAutoPlayRef.current = settings.autoPlayAudio;
    setVoiceOutputMuted(!settings.autoPlayAudio, changed && !settings.autoPlayAudio);
  }, [setVoiceOutputMuted, settings.autoPlayAudio]);

  // Keep dual-voice Auto Live sessions synchronized if partner genders are changed or swapped mid-session
  const prevGendersRef = useRef({
    en: settings.enSpeakerGender,
    th: settings.thSpeakerGender,
  });
  useEffect(() => {
    const changed =
      prevGendersRef.current.en !== settings.enSpeakerGender ||
      prevGendersRef.current.th !== settings.thSpeakerGender;
    prevGendersRef.current = {
      en: settings.enSpeakerGender,
      th: settings.thSpeakerGender,
    };
    if (changed) {
      updateLiveGenders(settings.enSpeakerGender, settings.thSpeakerGender);
    }
  }, [settings.enSpeakerGender, settings.thSpeakerGender, updateLiveGenders]);

  const handleSwapGenders = useCallback(() => {
    setSettings((prev) => ({
      ...prev,
      enSpeakerGender: prev.thSpeakerGender,
      thSpeakerGender: prev.enSpeakerGender,
    }));
  }, []);

  const handleToggleVoiceOutput = useCallback(() => {
    setSettings((prev) => ({ ...prev, autoPlayAudio: !prev.autoPlayAudio }));
  }, []);

  const handleToggleDarkMode = useCallback(() => {
    setSettings((prev) => ({ ...prev, darkMode: !prev.darkMode }));
  }, []);

  const partnerLanguageRef = useRef<PartnerLanguage>(settings.partnerLanguage);
  partnerLanguageRef.current = settings.partnerLanguage;

  const handleChangePartnerLanguage = useCallback(
    (nextLang: PartnerLanguage) => {
      if (nextLang === partnerLanguageRef.current) return;
      resetActiveCapture();
      setSettings((prev) => ({
        ...prev,
        partnerLanguage: nextLang,
      }));
    },
    [resetActiveCapture]
  );

  const isLiveActive = recorder.isRecording || recorder.isStreamingLive;
  const isLiveActiveRef = useRef<boolean>(isLiveActive);
  isLiveActiveRef.current = isLiveActive;

  // Track client session-start-only keys changed while Live is active (resets on start/stop/restart)
  const sessionStartClientDevRef = useRef<ClientDevConfig | null>(null);
  const [clientPendingRestartKeys, setClientPendingRestartKeys] = useState<
    string[]
  >([]);

  useEffect(() => {
    if (!isLiveActive) {
      sessionStartClientDevRef.current = null;
      setClientPendingRestartKeys([]);
      return;
    }
    if (!sessionStartClientDevRef.current) {
      sessionStartClientDevRef.current = effectiveClientDevConfig;
      setClientPendingRestartKeys([]);
      return;
    }
    const baseline = sessionStartClientDevRef.current;
    const changed: string[] = [];
    for (const key of CLIENT_SESSION_ONLY_KEYS) {
      if (effectiveClientDevConfig[key] !== baseline[key]) {
        changed.push(key);
      }
    }
    setClientPendingRestartKeys(changed);
  }, [effectiveClientDevConfig, isLiveActive]);

  // Debounce (150ms) pushing server developer overrides over the active WebSocket
  const serverDevOverridesKey = useMemo(
    () => JSON.stringify(effectiveServerDevOverrides),
    [effectiveServerDevOverrides]
  );
  const prevServerDevKeyRef = useRef(serverDevOverridesKey);
  useEffect(() => {
    if (prevServerDevKeyRef.current === serverDevOverridesKey) {
      return;
    }
    prevServerDevKeyRef.current = serverDevOverridesKey;
    if (!recorder.isStreamingLive) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (isLiveActiveRef.current) {
        updateLiveDevConfig(effectiveServerDevOverrides);
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [
    effectiveServerDevOverrides,
    recorder.isStreamingLive,
    serverDevOverridesKey,
    updateLiveDevConfig,
  ]);

  const handleToggleDevMode = useCallback(() => {
    setDevSettings((prev) => ({ ...prev, enabled: !prev.enabled }));
  }, []);

  const handleToggleDevHud = useCallback(() => {
    setDevSettings((prev) => ({ ...prev, showHud: !prev.showHud }));
  }, []);

  const handleChangeClientDevSetting = useCallback(
    <K extends keyof ClientDevConfig>(key: K, value: ClientDevConfig[K]) => {
      setDevSettings((prev) => ({
        ...prev,
        client: sanitizeClientDevConfig(
          { ...prev.client, [key]: value },
          { stripDefaults: true }
        ),
      }));
    },
    []
  );

  const handleResetClientDevSetting = useCallback(
    (key: keyof ClientDevConfig) => {
      setDevSettings((prev) => {
        const nextClient = { ...prev.client };
        delete nextClient[key];
        return { ...prev, client: nextClient };
      });
    },
    []
  );

  const handleChangeServerDevSetting = useCallback(
    <K extends keyof ServerDevConfig>(key: K, value: ServerDevConfig[K]) => {
      setDevSettings((prev) => ({
        ...prev,
        server: sanitizeServerDevConfig(
          { ...prev.server, [key]: value },
          { stripDefaults: true }
        ),
      }));
    },
    []
  );

  const handleResetServerDevSetting = useCallback(
    (key: keyof ServerDevConfig) => {
      setDevSettings((prev) => {
        const nextServer = { ...prev.server };
        delete nextServer[key];
        return { ...prev, server: nextServer };
      });
    },
    []
  );

  const handleResetAllDevSettings = useCallback(() => {
    setDevSettings((prev) => ({
      ...prev,
      client: {},
      server: {},
    }));
  }, []);

  const handleImportDevSettings = useCallback(
    (
      client: Partial<ClientDevConfig>,
      server: Partial<ServerDevConfig>
    ) => {
      setDevSettings((prev) => ({
        ...prev,
        client: sanitizeClientDevConfig(client, { stripDefaults: true }),
        server: sanitizeServerDevConfig(server, { stripDefaults: true }),
      }));
    },
    []
  );

  const effectiveClientDevConfigRef = useRef(effectiveClientDevConfig);
  effectiveClientDevConfigRef.current = effectiveClientDevConfig;

  const onRestartLiveSession = useCallback(() => {
    sessionStartClientDevRef.current = effectiveClientDevConfigRef.current;
    setClientPendingRestartKeys([]);
    void handleRestartLiveSession();
  }, [handleRestartLiveSession]);

  const liveModelRef = useRef<LiveModelId>(settings.liveModel);
  liveModelRef.current = settings.liveModel;

  const liveTtsRef = useRef<LiveTtsBackend>(settings.liveTts);
  liveTtsRef.current = settings.liveTts;

  const liveSttRef = useRef<LiveSttBackend>(settings.liveStt ?? 'soniox-stt-rt-v6');
  liveSttRef.current = settings.liveStt ?? 'soniox-stt-rt-v6';

  const handleChangeLiveStt = useCallback(
    (nextStt: LiveSttBackend) => {
      if (nextStt === liveSttRef.current) return;
      liveSttRef.current = nextStt;
      if (isLiveActiveRef.current) {
        resetActiveCapture();
      }
      setSettings((prev) => ({
        ...prev,
        liveStt: nextStt,
      }));
    },
    [resetActiveCapture]
  );

  const handleChangeLiveModel = useCallback(
    (nextModel: LiveModelId) => {
      if (nextModel === liveModelRef.current) return;
      liveModelRef.current = nextModel;
      if (isLiveActiveRef.current) {
        resetActiveCapture();
      }
      setSettings((prev) => ({
        ...prev,
        liveModel: nextModel,
      }));
    },
    [resetActiveCapture]
  );

  const handleChangeLiveTts = useCallback(
    (nextTts: LiveTtsBackend) => {
      if (nextTts === liveTtsRef.current) return;
      liveTtsRef.current = nextTts;
      if (isLiveActiveRef.current) {
        resetActiveCapture();
      }
      setSettings((prev) => ({
        ...prev,
        liveTts: nextTts,
      }));
    },
    [resetActiveCapture]
  );

  const handleApplyLivePreset = useCallback(
    (presetId: LivePresetId) => {
      const preset = getLivePresetSpec(presetId);
      const modelChanged = preset.liveModel !== liveModelRef.current;
      const ttsChanged =
        preset.liveTts !== undefined && preset.liveTts !== liveTtsRef.current;
      if (!modelChanged && !ttsChanged) return;
      liveModelRef.current = preset.liveModel;
      if (preset.liveTts !== undefined) {
        liveTtsRef.current = preset.liveTts;
      }
      if (isLiveActiveRef.current) {
        resetActiveCapture();
      }
      setSettings((prev) => ({
        ...prev,
        liveModel: preset.liveModel,
        ...(preset.liveTts !== undefined ? { liveTts: preset.liveTts } : {}),
      }));
    },
    [resetActiveCapture]
  );

  const defaultToneRef = useRef<ToneRegister>(settings.defaultTone);
  defaultToneRef.current = settings.defaultTone;

  const handleCycleTone = useCallback(() => {
    const nextTone = getNextToneRegister(defaultToneRef.current);
    defaultToneRef.current = nextTone;
    setSettings((prev) => ({ ...prev, defaultTone: nextTone }));
    updateLiveTone(nextTone);
  }, [updateLiveTone]);

  const handleOpenWalkieMode = useCallback(() => {
    resetActiveCapture();
    setAppMode('walkie');
  }, [resetActiveCapture]);

  const handleBackFromWalkie = useCallback(() => {
    cancelWalkieVoice({ skipOnlineStatus: true });
    stopAudioPlayback();
    setAppMode('face-to-face');
  }, [cancelWalkieVoice, stopAudioPlayback]);

  const handleRetryWalkieScreen = useCallback(() => {
    setWalkieScreenComponent(() => lazy(loadWalkieRoomScreen));
  }, []);

  const handleOpenIncomingWalkieBanner = useCallback(() => {
    dismissIncomingAlert();
    handleOpenWalkieMode();
  }, [dismissIncomingAlert, handleOpenWalkieMode]);

  if (authGateRequired && !initialDeepLink.roomCode) {
    return (
      <main className="khuu-app-shell flex items-center justify-center bg-[#F8F9FA] dark:bg-[#0B1117] px-4 text-slate-900 dark:text-slate-100">
        <form
          onSubmit={(e) => {
            void handleSubmitAccessToken(e);
          }}
          className="w-full max-w-sm rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111923] p-6 space-y-4 shadow-sm"
        >
          <div className="space-y-1">
            <h1 className="text-xl font-bold tracking-tight">Khuu Access</h1>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Enter your server access token to unlock live translation.
            </p>
          </div>
          <input
            type="password"
            value={accessTokenInput}
            onChange={(e) => setAccessTokenInput(e.target.value)}
            placeholder="Access token"
            autoComplete="current-password"
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3.5 py-2.5 text-sm outline-none focus:ring-2 focus:ring-teal-500"
          />
          {accessTokenError && (
            <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
              {accessTokenError}
            </p>
          )}
          <button
            type="submit"
            disabled={!accessTokenInput.trim() || isSubmittingAccessToken}
            className="w-full rounded-xl bg-teal-600 hover:bg-teal-700 disabled:opacity-50 text-white font-semibold py-2.5 text-sm transition-colors cursor-pointer"
          >
            {isSubmittingAccessToken ? 'Unlocking...' : 'Unlock Khuu'}
          </button>
        </form>
      </main>
    );
  }

  return (
    <>
      {appMode === 'walkie' ? (
        <>
          <div
            aria-hidden="true"
            data-testid="khuu-top-edge-cap"
            className="khuu-top-edge-cap bg-white dark:bg-[#111923]"
          />
          <ErrorBoundary
            title="2-Phone Walkie paused"
            descriptionSuffix="Your main Face-to-Face translator is unaffected."
            primaryActionLabel="Retry"
            reloadOnPrimaryAction={false}
            onRetry={handleRetryWalkieScreen}
            onExit={handleBackFromWalkie}
            logPrefix="[Walkie ErrorBoundary]"
          >
            <Suspense
              fallback={
                <main className="khuu-app-shell flex items-center justify-center bg-[#F8F9FA] dark:bg-[#0B1117] text-sm text-slate-600 dark:text-slate-300">
                  Loading 2-Phone Walkie...
                </main>
              }
            >
              <WalkieScreenComponent
                walkie={walkie}
                partnerNonThaiLang={settings.partnerLanguage}
                showPhonetics={settings.showPhonetics}
                onSpeakText={handleSpeakText}
                onUnlockAudio={unlockAudio}
                onBackToFaceToFace={handleBackFromWalkie}
              />
            </Suspense>
          </ErrorBoundary>
        </>
      ) : (
        <FaceToFaceView
          turns={session.turns}
          tone={tone}
          onCycleTone={handleCycleTone}
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onSwapGenders={handleSwapGenders}
          onToggleVoiceOutput={handleToggleVoiceOutput}
          onToggleDarkMode={handleToggleDarkMode}
          onChangePartnerLanguage={handleChangePartnerLanguage}
          onChangeLiveModel={handleChangeLiveModel}
          onChangeLiveTts={handleChangeLiveTts}
          onChangeLiveStt={handleChangeLiveStt}
          onApplyLivePreset={handleApplyLivePreset}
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
          walkieRoomPaired={Boolean(walkie.savedRoomCode || walkie.room)}
          onOpenWalkieMode={handleOpenWalkieMode}
          gatheringMode={Boolean(settings.gatheringMode)}
          onToggleGatheringMode={handleToggleGatheringMode}
          onToggleGatheringAutoClone={handleToggleGatheringAutoClone}
          gatheringSpeakers={session.gatheringSpeakers}
          activeGatheringTurns={session.activeGatheringTurns}
          onUpdateGatheringSpeaker={session.handleUpdateGatheringSpeaker}
          onClearTurns={session.handleClearTurns}
          isRecording={recorder.isRecording}
          isStreamingLive={recorder.isStreamingLive}
          liveState={recorder.liveState}
          isLiveMuted={recorder.isLiveMuted}
          isAudioUnlockNeeded={session.isAudioUnlockNeeded}
          liveDiagnostics={session.liveDiagnostics}
          activeSpeaker={recorder.activeSpeaker}
          audioLevel={recorder.audioLevel}
          isVoiceDetected={recorder.isVoiceDetected}
          isTranslating={session.isTranslating}
          errorMessage={session.errorMessage}
          onDismissError={session.dismissError}
          liveTranscript={session.liveTranscript}
          liveTranscripts={session.liveTranscripts}
          onSpeakerMicPress={session.handleSpeakerMicPress}
          onCancelRecording={session.handleCancelRecording}
          onToggleLiveMute={recorder.toggleLiveMute}
          onInterruptLive={session.handleInterruptLive}
          onCommitLiveTurn={recorder.commitLiveTurn}
          onSwitchToTapToSpeak={session.handleSwitchToTapToSpeak}
          onSendTextTurn={session.handleSendTextTurn}
          onSpeakText={handleSpeakText}
          speakingKey={session.speakingKey}
          speakerMemory={session.speakerMemory}
          onCorrectTurn={session.handleCorrectTurn}
          onAddMemoryTerm={session.handleAddMemoryTerm}
          onRemoveMemoryItem={session.handleRemoveMemoryItem}
          onResetSpeakerMemory={session.handleResetSpeakerMemory}
          devSettings={devSettings}
          onToggleDevMode={handleToggleDevMode}
          onToggleDevHud={handleToggleDevHud}
          onChangeClientDevSetting={handleChangeClientDevSetting}
          onResetClientDevSetting={handleResetClientDevSetting}
          onChangeServerDevSetting={handleChangeServerDevSetting}
          onResetServerDevSetting={handleResetServerDevSetting}
          onResetAllDevSettings={handleResetAllDevSettings}
          onImportDevSettings={handleImportDevSettings}
          clientPendingRestartKeys={clientPendingRestartKeys}
          onRestartLiveSession={onRestartLiveSession}
        />
      )}

      <GlobalOverlays
        showIncomingWalkieBanner={appMode === 'face-to-face'}
        incomingAlert={walkie.incomingAlert}
        walkieCopy={walkie.copy}
        onOpenIncomingWalkie={handleOpenIncomingWalkieBanner}
        onDismissIncomingWalkie={dismissIncomingAlert}
        updateVisible={appUpdater.updateAvailable && !appUpdater.promptDismissed}
        currentRelease={appUpdater.currentRelease}
        latestRelease={appUpdater.latestRelease}
        isApplyingUpdate={appUpdater.isApplyingUpdate}
        onUpdateNow={appUpdater.applyUpdate}
        onDismissUpdate={appUpdater.dismissPrompt}
        uiLocale={walkie.uiLocale}
      />
    </>
  );
}
