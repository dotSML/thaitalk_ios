import KhuuCore
import AVFAudio
import Foundation
import Observation

/// Main @Observable coordinator for Face-to-Face and Gathering live translation sessions.
/// Delegates connection/diagnostics, transcript stage, audio meter, and surface projection
/// to narrow observable stores while preserving the public facade used by views and tests.
@MainActor
@Observable
public final class ConversationViewModel {
    public var settings: UserSettings
    public var speakerMemory: SpeakerMemory
    public var panesSwapped: Bool
    public var sideBySide: Bool
    public private(set) var isPlayingLiveAudio: Bool = false
    public private(set) var activePlaybackTargetLang: LanguageCode? = nil

    // MARK: - Persistent Saved Voices (Voice Studio state)
    public var savedVoicesState: SavedVoicesStateDTO = SavedVoicesStateDTO()
    public var isRefreshingSavedVoices: Bool = false
    public var enrollingVoiceSlot: SavedVoiceSlot? = nil
    public var deletingVoiceSlot: SavedVoiceSlot? = nil
    public var previewingVoiceSlot: SavedVoiceSlot? = nil
    public var savedVoiceErrorMessage: String? = nil
    public var sonioxVoiceCloningAvailable: Bool = true

    public let api: any KhuuAPIProviding
    public let audioRoute: AudioRouteController
    public let keychain: KeychainStore
    public let audioMeter: AudioMeterStore
    public let sessionConnection: SessionConnectionStore
    public let transcriptStage: TranscriptStageStore
    public let surfaceSync: SurfaceSyncCoordinator

    @ObservationIgnored private let ws: any LiveWebSocketProviding
    @ObservationIgnored private let audioEngine: any LiveAudioEngineProviding
    @ObservationIgnored private let persistence: LocalPersistence
    @ObservationIgnored private let haptics: HapticsController?
    @ObservationIgnored private let networkMonitor: NetworkMonitor?
    @ObservationIgnored private let offlineService: OfflineTranslationService?
    @ObservationIgnored private let toastCenter: ToastCenter?
    @ObservationIgnored private let micPermissionProvider: (@Sendable () async -> Bool)?
    @ObservationIgnored private let idleTimer: IdleTimerController
    @ObservationIgnored private var audioEngineLease: AudioEngineOwnershipLease?
    @ObservationIgnored private let handshakeBuffer = ManualHandshakeBuffer()

    @ObservationIgnored private var activeManualFallbackTask: Task<Void, Never>?
    @ObservationIgnored private var pendingManualFallback: PendingManualFallback?
    @ObservationIgnored private var pendingManualStartId: UInt64 = 0
    @ObservationIgnored private var manualStartSequence: UInt64 = 0
    @ObservationIgnored private var manualCompletionDeadlineTask: Task<Void, Never>?
    @ObservationIgnored private let manualFallbackDelayMs: UInt64
    @ObservationIgnored private let manualHardDeadlineMs: UInt64
    @ObservationIgnored private var isManualFallbackInFlight = false
    @ObservationIgnored private var lastPersistedSettings: UserSettings? = nil
    @ObservationIgnored private var lastPersistedDevSettings: DevSettingsState? = nil
    @ObservationIgnored private var stalePruneTask: Task<Void, Never>?
    @ObservationIgnored private var isStartingAutoLive = false
    @ObservationIgnored private var autoLiveStartToken: UInt64 = 0
    @ObservationIgnored private var autoLiveStartTask: Task<Void, Never>?
    @ObservationIgnored private var autoLiveStartTaskSeq: UInt64 = 0
    @ObservationIgnored private var isAutoLivePausedForOffline = false
    @ObservationIgnored private nonisolated(unsafe) var offlineRetryTask: Task<Void, Never>?
    @ObservationIgnored private nonisolated(unsafe) var captureHealRetryTask: Task<Void, Never>?
    @ObservationIgnored private var captureHealRetryGeneration: UInt64 = 0
    @ObservationIgnored private var captureHealRetryCount: Int = 0
    @ObservationIgnored private var manualCaptureVerificationTask: Task<Void, Never>?
    @ObservationIgnored private let pendingConfirmedSpeechFrames = KhuuStateLock(
        initialState: PendingConfirmedSpeechFrames()
    )
    @ObservationIgnored private let neuralVadEnabledForWatchdog = KhuuStateLock(initialState: true)
    @ObservationIgnored private var lastUserToggleStopUptime: Double = 0
    @ObservationIgnored private let wsCallbackEpoch = KhuuStateLock<UInt64>(initialState: 0)
    /// Incremented atomically whenever a server `.ready` frame is processed so stale
    /// async reconnect/disconnect callbacks captured before `.ready` can be dropped.
    @ObservationIgnored private let readyEventSeq = KhuuStateLock<UInt64>(initialState: 0)
    @ObservationIgnored private var lastReadySocketAttemptID: UInt64 = 0
    @ObservationIgnored private let audioCallbackEpoch = KhuuStateLock<UInt64>(initialState: 0)
    @ObservationIgnored private let inboundAudioGate = KhuuStateLock(initialState: InboundAudioGateState())
    @ObservationIgnored private var inboundConsumerTask: Task<Void, Never>?
    @ObservationIgnored private let inboundStream: AsyncStream<InboundEvent>
    @ObservationIgnored private let inboundStreamContinuation: AsyncStream<InboundEvent>.Continuation
    @ObservationIgnored private var lastFrameSpeechAtMs: Double = 0
    @ObservationIgnored private var lastMutedToastAtMs: Double = 0
    @ObservationIgnored private var lastConnectionWarningHapticAtMs: Double = 0
    @ObservationIgnored private var lastSpeechGateHapticAtMs: Double = 0
    @ObservationIgnored private var wasGateOpenLastFrame = false
    @ObservationIgnored private var playbackProgressTask: Task<Void, Never>?
    @ObservationIgnored private var playbackProgressTracker = LivePlaybackProgressTracker()
    @ObservationIgnored private var benchmarkPlayoutStartedAtMs: Double?
    @ObservationIgnored private var benchmarkPlayoutTurnId: Int?
    @ObservationIgnored private var benchmarkPlayoutText: String = ""
    @ObservationIgnored private var turnTargetLangById: [Int: LanguageCode] = [:]
    @ObservationIgnored private var completedOrRejectedTurnIds: [Int] = []
    @ObservationIgnored private var explicitlyBlockedTurnIds: [Int] = []
    @ObservationIgnored private var guardrailRejectedReasonByTurnId: [Int: String] = [:]
    internal static let streamStallThresholdMs: Double = 6_000
    internal static let playbackProgressTickIntervalMs: Int = 100
    private static let maxCompletedOrRejectedTurnIds = 64
    private static let maxGuardrailRejectedReasonEntries = 64

    // MARK: - Zero-PII persisted usage telemetry (no @Observable overhead)
    @ObservationIgnored private var sessionTelemetryActive = false
    @ObservationIgnored private var sessionTelemetryGathering = false
    @ObservationIgnored private var sessionStartedAtUptimeMs: Double = 0
    @ObservationIgnored private var connectAttemptStartedAtUptimeMs: Double = 0
    @ObservationIgnored private var sessionTurnCount: Int = 0
    @ObservationIgnored private var sessionEmptyTurnCount: Int = 0
    @ObservationIgnored private var sessionFallbackCount: Int = 0
    @ObservationIgnored private var sessionVpioFlipCount: Int = 0
    @ObservationIgnored private var lastObservedVpioState: Bool?
    @ObservationIgnored private var hasEstablishedVpioBaseline: Bool = false
    @ObservationIgnored private var lastLoggedAecStateKey: (vpio: Bool, aecActive: Bool, resent: Bool)?
    @ObservationIgnored private var sessionTelemetrySid: String = ConversationViewModel.makeLocalTelemetrySid()
    /// Last `aecActive` value actually transmitted to the server in this session so a
    /// slow VPIO spin-up after `.ready` always triggers a corrective `.ambientUpdate`.
    @ObservationIgnored private var lastSentAecActiveToServer: Bool?
    @ObservationIgnored private var turnTelemetryById: [Int: TurnTelemetryTiming] = [:]
    @ObservationIgnored private var turnTelemetryOrder: [Int] = []
    @ObservationIgnored internal var loggedTurnTelemetryForTesting: [TurnTelemetryLogRecord] = []
    @ObservationIgnored internal var lastSessionReadyHandshakeMsForTesting: Int?

    internal var trackedTurnTelemetryCountForTesting: Int {
        turnTelemetryById.count
    }

    internal var connectAttemptStartedAtUptimeMsForTesting: Double {
        connectAttemptStartedAtUptimeMs
    }

    internal var sessionTelemetrySidForTesting: String {
        sessionTelemetrySid
    }

    internal var sessionVpioFlipCountForTesting: Int {
        sessionVpioFlipCount
    }

    internal struct TransientSessionStateSnapshotForTesting {
        let activeTurnsCount: Int
        let pendingPlaybackProgressTurnIds: [Int]
        let isPlaybackProgressTaskRunning: Bool
        let turnTargetLangById: [Int: LanguageCode]
        let completedOrRejectedTurnIds: [Int]
        let guardrailRejectedReasonByTurnId: [Int: String]
        let pendingConfirmedSpeechFrames: Int
        let pendingConfirmedSpeechFlushScheduled: Bool
        let lastTurnCommitMonotonicMs: Double?
        let wasGateOpenLastFrame: Bool
    }

    internal var transientSessionStateSnapshotForTesting: TransientSessionStateSnapshotForTesting {
        let pendingSpeech = pendingConfirmedSpeechFrames.withLock { $0 }
        return TransientSessionStateSnapshotForTesting(
            activeTurnsCount: activeTurns.count,
            pendingPlaybackProgressTurnIds: playbackProgressTracker.pendingTurnIds,
            isPlaybackProgressTaskRunning: playbackProgressTask != nil,
            turnTargetLangById: turnTargetLangById,
            completedOrRejectedTurnIds: completedOrRejectedTurnIds,
            guardrailRejectedReasonByTurnId: guardrailRejectedReasonByTurnId,
            pendingConfirmedSpeechFrames: pendingSpeech.frames,
            pendingConfirmedSpeechFlushScheduled: pendingSpeech.flushScheduled,
            lastTurnCommitMonotonicMs: lastTurnCommitMonotonicMs,
            wasGateOpenLastFrame: wasGateOpenLastFrame
        )
    }

    internal var handshakeBufferHealthForTesting: ManualHandshakeHealth {
        handshakeBuffer.health()
    }

    internal var captureHealRetryCountForTesting: Int {
        captureHealRetryCount
    }

    private static func makeLocalTelemetrySid() -> String {
        String(format: "%08x", UInt32.random(in: UInt32.min...UInt32.max))
    }

    // MARK: - Facade State Forwarding

    public var devSettings: DevSettingsState {
        get { sessionConnection.devSettings } set { sessionConnection.devSettings = newValue }
    }

    /// Latest on-device Stage E benchmark session folder under Documents/TabletopBenchmarks.
    public var latestBenchmarkSessionURL: URL? {
        audioEngine.latestBenchmarkSessionDirectoryURL
    }

    /// True while the audio engine is actively writing a Stage E benchmark session.
    public var isBenchmarkRecording: Bool {
        audioEngine.isBenchmarkRecording
    }

    /// Finalizes any in-flight benchmark TTS playout event and stops the active recording session.
    @discardableResult
    public func stopBenchmarkRecordingAndGetURL() -> URL? {
        finishBenchmarkTtsPlayoutIfNeeded(
            atMs: ProcessInfo.processInfo.systemUptime * 1000.0
        )
        return audioEngine.stopBenchmarkRecording()
    }

    public var turns: [ConversationTurn] {
        get { transcriptStage.turns } set { transcriptStage.turns = newValue }
    }

    public var viewingTurnIndexFromEnd: Int {
        get { transcriptStage.viewingTurnIndexFromEnd } set { transcriptStage.viewingTurnIndexFromEnd = newValue }
    }

    public var capabilities: LiveCapabilities? {
        get { sessionConnection.capabilities } set { sessionConnection.capabilities = newValue }
    }

    public var onServerSettingsChanged: (() -> Void)? {
        get { sessionConnection.onServerSettingsChanged } set { sessionConnection.onServerSettingsChanged = newValue }
    }

    public var onUnauthorized: (() -> Void)? {
        get { sessionConnection.onUnauthorized } set { sessionConnection.onUnauthorized = newValue }
    }

    public var liveState: LiveStreamState {
        get { sessionConnection.liveState } set { sessionConnection.liveState = newValue }
    }

    public var liveMode: String? {
        get { sessionConnection.liveMode } set { sessionConnection.liveMode = newValue }
    }

    public var activeManualSpeaker: LanguageCode? {
        get { sessionConnection.activeManualSpeaker } set { sessionConnection.activeManualSpeaker = newValue }
    }

    public var recordingElapsedSeconds: Int {
        get { transcriptStage.recordingElapsedSeconds } set { transcriptStage.recordingElapsedSeconds = newValue }
    }

    public var isMicMuted: Bool {
        get { sessionConnection.isMicMuted } set { sessionConnection.isMicMuted = newValue }
    }

    public var replayingTurnId: String? {
        get { transcriptStage.replayingTurnId } set { transcriptStage.replayingTurnId = newValue }
    }

    public var replayingSlow: Bool {
        get { transcriptStage.replayingSlow } set { transcriptStage.replayingSlow = newValue }
    }

    public var audioLevel: Double {
        audioMeter.audioLevel
    }

    public var isVoiceDetected: Bool {
        audioMeter.isVoiceDetected
    }

    public var isSendingText: Bool {
        get { transcriptStage.isSendingText } set { transcriptStage.isSendingText = newValue }
    }

    public var errorMessage: String? {
        get { sessionConnection.errorMessage } set { sessionConnection.errorMessage = newValue }
    }

    public var activeTurns: [LiveTurnSnapshot] {
        get { transcriptStage.activeTurns } set { transcriptStage.activeTurns = newValue }
    }

    public var gatheringSpeakers: [GatheringSpeakerProfile] {
        get { transcriptStage.gatheringSpeakers } set { transcriptStage.gatheringSpeakers = newValue }
    }

    public var diagnostics: LiveDiagnosticsState {
        get { sessionConnection.diagnostics } set { sessionConnection.diagnostics = newValue }
    }

    public var activeHealthBanner: LiveHealthEvent? {
        get { sessionConnection.activeHealthBanner } set { sessionConnection.activeHealthBanner = newValue }
    }

    public var authUnauthorized: Bool {
        get { sessionConnection.authUnauthorized } set { sessionConnection.authUnauthorized = newValue }
    }

    public var isHoldingFinalizedTurn: Bool {
        get { transcriptStage.isHoldingFinalizedTurn } set { transcriptStage.isHoldingFinalizedTurn = newValue }
    }

    public var isStreamStalled: Bool {
        get { sessionConnection.isStreamStalled } set { sessionConnection.isStreamStalled = newValue }
    }

    public var checkingMeaningTurnId: String? {
        get { transcriptStage.checkingMeaningTurnId } set { transcriptStage.checkingMeaningTurnId = newValue }
    }

    public var selectedAudioProfile: KhuuAudioProfile {
        sessionConnection.selectedAudioProfile
    }

    public var isAutoLiveActive: Bool {
        sessionConnection.isAutoLiveActive
    }

    // MARK: - Internal Forwarding Helpers

    private var sessionGeneration: UInt64 {
        get { sessionConnection.sessionGeneration } set { sessionConnection.sessionGeneration = newValue }
    }

    private var activeSessionSampleRateHz: Int? {
        get { sessionConnection.activeSessionSampleRateHz } set { sessionConnection.activeSessionSampleRateHz = newValue }
    }

    private var pendingDeactivateAfterPlayback: Bool {
        get { sessionConnection.pendingDeactivateAfterPlayback } set { sessionConnection.pendingDeactivateAfterPlayback = newValue }
    }

    private var isInterrupted: Bool {
        get { sessionConnection.isInterrupted } set { sessionConnection.isInterrupted = newValue }
    }

    private var wasAutoMutedByInterruption: Bool {
        get { sessionConnection.wasAutoMutedByInterruption } set { sessionConnection.wasAutoMutedByInterruption = newValue }
    }

    private var capturePausedByInterruption: Bool {
        get { sessionConnection.capturePausedByInterruption } set { sessionConnection.capturePausedByInterruption = newValue }
    }

    private var desiredCaptureProfile: KhuuAudioProfile {
        sessionConnection.desiredCaptureProfile
    }

    private var lastTurnCommitMonotonicMs: Double? {
        get { transcriptStage.lastTurnCommitMonotonicMs } set { transcriptStage.lastTurnCommitMonotonicMs = newValue }
    }

    private var turnBuffer: LiveTurnBuffer {
        transcriptStage.turnBuffer
    }

    public init(
        api: any KhuuAPIProviding,
        ws: any LiveWebSocketProviding,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        keychain: KeychainStore,
        haptics: HapticsController? = nil,
        liveActivity: LiveActivityController? = nil,
        carPlayWidgetSync: CarPlayWidgetSyncController? = nil,
        networkMonitor: NetworkMonitor? = nil,
        offlineService: OfflineTranslationService? = nil,
        toastCenter: ToastCenter? = nil,
        wireAudioRouteCallbacks: Bool = true,
        manualFallbackDelayMs: UInt64 = 12_000,
        manualHardDeadlineMs: UInt64? = nil,
        micPermissionProvider: (@Sendable () async -> Bool)? = nil,
        idleTimer: IdleTimerController? = nil
    ) {
        let (inboundStream, inboundStreamContinuation) = AsyncStream<InboundEvent>.makeStream()
        self.inboundStream = inboundStream
        self.inboundStreamContinuation = inboundStreamContinuation
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.persistence = persistence
        self.keychain = keychain
        self.haptics = haptics
        self.networkMonitor = networkMonitor
        self.offlineService = offlineService
        self.toastCenter = toastCenter
        self.manualFallbackDelayMs = manualFallbackDelayMs
        self.manualHardDeadlineMs = manualHardDeadlineMs ?? max(20_000, manualFallbackDelayMs * 2)
        self.micPermissionProvider = micPermissionProvider
        let resolvedIdleTimer = idleTimer ?? IdleTimerController()
        self.idleTimer = resolvedIdleTimer

        let loadedSettings = persistence.loadSettings()
        self.settings = loadedSettings
        resolvedIdleTimer.setKeepScreenAwake(loadedSettings.keepScreenAwake)
        self.speakerMemory = persistence.loadSpeakerMemory()
        self.panesSwapped = persistence.loadPanesSwapped()
        self.sideBySide = persistence.loadSideBySide()
        self.lastPersistedSettings = loadedSettings

        let loadedDevSettings = persistence.loadDevSettings()
        self.lastPersistedDevSettings = loadedDevSettings
        let loadedAudioProfile: KhuuAudioProfile = {
            guard let rawProfile = persistence.loadAudioProfileRaw(),
                  let savedProfile = KhuuAudioProfile(rawValue: rawProfile) else {
                return .tabletopSpeakerphone
            }
            return savedProfile
        }()
        let audioMeter = AudioMeterStore()
        self.audioMeter = audioMeter
        let sessionConnection = SessionConnectionStore(
            api: api,
            ws: ws,
            audioEngine: audioEngine,
            audioRoute: audioRoute,
            audioMeter: audioMeter,
            persistence: persistence,
            haptics: haptics,
            toastCenter: toastCenter,
            devSettings: loadedDevSettings,
            preferredAudioProfile: loadedAudioProfile
        )
        self.sessionConnection = sessionConnection
        let transcriptStage = TranscriptStageStore(
            persistence: persistence,
            api: api,
            ws: ws,
            offlineService: offlineService,
            networkMonitor: networkMonitor,
            haptics: haptics,
            toastCenter: toastCenter,
            audioEngine: audioEngine,
            audioRoute: audioRoute,
            sessionConnection: sessionConnection
        )
        self.transcriptStage = transcriptStage
        self.surfaceSync = SurfaceSyncCoordinator(
            liveActivity: liveActivity,
            carPlayWidgetSync: carPlayWidgetSync,
            audioRoute: audioRoute,
            sessionConnection: sessionConnection,
            transcriptStage: transcriptStage
        )

        configureStores()
        if let rawProfile = persistence.loadAudioProfileRaw(),
           let savedProfile = KhuuAudioProfile(rawValue: rawProfile) {
            audioRoute.setPreferredProfile(savedProfile)
        }

        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
        toastCenter?.hapticsEnabled = settings.hapticsEnabled
        surfaceSync.configureLiveActivityEnabled(settings.carPlayLiveActivityEnabled)

        wireCallbacks(wireAudioRouteCallbacks: wireAudioRouteCallbacks)
        offlineService?.onSpeakingStateChanged = { [weak self] active in
            self?.audioEngine.setExternalSpeechActive(active)
        }
        syncAudioConfig()
        surfaceSync.syncAppBridge(snapshot: nil)
    }

    private func configureStores() {
        sessionConnection.configure(
            settings: { [weak self] in self?.settings ?? UserSettings() },
            speakerMemory: { [weak self] in self?.speakerMemory ?? SpeakerMemory() },
            recentContext: { [weak self] in self?.transcriptStage.recentContextMessages(limit: 8) ?? [] },
            hasAudioEngineLease: { [weak self] in self?.audioEngineLease != nil },
            activeTurnsCount: { [weak self] in self?.transcriptStage.activeTurns.count ?? 0 },
            updateSettings: { [weak self] newSettings in self?.settings = newSettings },
            persistSettings: { [weak self] in self?.persistSettings() },
            syncCarPlaySurfaces: { [weak self] immediate in self?.syncCarPlaySurfaces(immediate: immediate) },
            stopLiveSession: { [weak self] flush in self?.stopLiveSession(flushPlayback: flush) },
            stopReplay: { [weak self] in self?.stopReplay() },
            isPlayingLiveAudio: { [weak self] in self?.isPlayingLiveAudio ?? false },
            hasReplayingTurn: { [weak self] in self?.transcriptStage.replayingTurnId != nil },
            clearReplayingTurn: { [weak self] in self?.transcriptStage.replayingTurnId = nil },
            isAutoLivePausedForOffline: { [weak self] in self?.isAutoLivePausedForOffline ?? false }
        )
        sessionConnection.onAudioConfigSyncedHook = { [weak self] in
            self?.syncNeuralVadEnabledForWatchdog()
            self?.refreshInboundAudioGate()
        }
        transcriptStage.configure(
            settings: { [weak self] in self?.settings ?? UserSettings() },
            speakerMemory: { [weak self] in self?.speakerMemory ?? SpeakerMemory() },
            offlineEnThOnlyNotice: { [weak self] in self?.offlineEnThOnlyMessage ?? "" },
            learnedCorrection: { [weak self] heard, meant, lang in
                self?.recordLearnedCorrection(heard: heard, meant: meant, lang: lang)
            },
            syncCarPlaySurfaces: { [weak self] immediate in self?.syncCarPlaySurfaces(immediate: immediate) },
            syncCarPlayAppBridge: { [weak self] in self?.syncCarPlayAppBridge() },
            markStandalonePlayback: { [weak self] in self?.sessionConnection.markStandalonePlaybackIfNeeded() },
            maybeDeactivateAfterTrailingPlayback: { [weak self] in self?.sessionConnection.maybeDeactivateAfterTrailingPlayback() },
            resolveDualRouteBus: { [weak self] lang in self?.resolveDualRouteBus(for: lang) ?? .defaultBus },
            finishManualTurn: { [weak self] in self?.finishManualTurn() },
            syncAudioConfig: { [weak self] in self?.syncAudioConfig() }
        )
        transcriptStage.onDidClearTranscriptHook = { [weak self] in
            self?.handleTranscriptCleared()
        }
        surfaceSync.configure(
            settings: { [weak self] in self?.settings ?? UserSettings() },
            isPlayingLiveAudio: { [weak self] in self?.isPlayingLiveAudio ?? false }
        )
    }

    public var partnerLangCode: LanguageCode {
        settings.partnerLanguage == .et ? .et : .en
    }

    private var uiPaneLanguage: LanguageCode {
        panesSwapped ? partnerLangCode : .th
    }

    private var offlineEnThOnlyMessage: String {
        PaneCopy.make(pane: uiPaneLanguage, partner: settings.partnerLanguage).offlineEnThOnlyNotice
    }

    public func targetLanguage(for speaker: LanguageCode) -> LanguageCode {
        speaker == .th ? partnerLangCode : .th
    }

    /// Returns the active cloned voice ID for a turn whose source language is `sourceLang`,
    /// respecting the per-speaker toggle and trimming blank persisted IDs.
    public func activeSavedVoiceId(for sourceLang: LanguageCode) -> String? {
        guard settings.voiceCloningEnabled else { return nil }
        let raw: String?
        if sourceLang == .th {
            raw = settings.useSavedThVoice ? settings.savedThVoiceId : nil
        } else {
            raw = settings.useSavedEnVoice ? settings.savedEnVoiceId : nil
        }
        return Self.normalizedSavedVoiceId(raw)
    }

    private static func normalizedSavedVoiceId(_ raw: String?) -> String? {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    public func isYourTurn(for lang: LanguageCode) -> Bool {
        guard liveMode == nil, !isSendingText, let latest = turns.last else { return false }
        return latest.targetLang == lang
    }

    public func setPartnerLanguage(_ lang: PartnerLanguage) {
        guard settings.partnerLanguage != lang else { return }
        let wasActive = isAutoLiveActive
        settings.partnerLanguage = lang
        if lang == .et && settings.liveModel == .appleOffline {
            settings.liveModel = capabilities?.defaultModel ?? .sonioxGeminiPolish
        }
        persistSettings()
        if wasActive {
            stopLiveSession()
            scheduleAutoLiveRestart()
        }
    }

    public func applyCapabilities(_ caps: LiveCapabilities) {
        sessionConnection.applyCapabilities(caps)
    }

    public func refreshCapabilities() async {
        await sessionConnection.refreshCapabilities()
    }

    public func handleUnauthorized() {
        sessionConnection.handleUnauthorized()
    }

    private func noteUnauthorizedIfNeeded(_ error: Error) {
        sessionConnection.noteUnauthorizedIfNeeded(error)
    }

    /// Reconnects active Auto Live socket after server URL or token changes in Settings.
    public func handleServerSettingsChanged() {
        onServerSettingsChanged?()
        guard isAutoLiveActive else { return }
        ws.updateOptions(sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto"))
        ws.forceReconnect(reason: .serverConfigChanged)
    }

    // MARK: - Persistence & Settings Mutations

    public func persistSettings() {
        let previous = lastPersistedSettings ?? settings
        lastPersistedSettings = settings
        let wasLiveActivityEnabled = surfaceSync.isLiveActivityEnabled
        persistence.saveSettings(settings)
        idleTimer.setKeepScreenAwake(settings.keepScreenAwake)
        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
        toastCenter?.hapticsEnabled = settings.hapticsEnabled
        surfaceSync.setLiveActivityEnabled(settings.carPlayLiveActivityEnabled)
        if previous.autoPlayAudio && !settings.autoPlayAudio {
            audioEngine.flushLivePlayback()
            stopReplay()
        }
        syncAudioConfig()
        if previous.partnerLanguage != settings.partnerLanguage {
            transcriptStage.refreshPhoneticsForCurrentPartnerLanguage(clearExisting: true)
        } else if !previous.showPhonetics && settings.showPhonetics {
            transcriptStage.refreshPhoneticsForCurrentPartnerLanguage(clearExisting: false)
        }
        syncPersistedLiveSettings(previous: previous, wasLiveActivityEnabled: wasLiveActivityEnabled)
    }

    private func syncPersistedLiveSettings(previous: UserSettings, wasLiveActivityEnabled: Bool) {
        guard isAutoLiveActive, settings.liveModel != .appleOffline else { return }
        let connectTimeChanged =
            previous.liveModel != settings.liveModel ||
            previous.liveTts != settings.liveTts ||
            previous.liveStt != settings.liveStt ||
            previous.enSpeakerName != settings.enSpeakerName ||
            previous.thSpeakerName != settings.thSpeakerName ||
            previous.savedEnVoiceId != settings.savedEnVoiceId ||
            previous.savedThVoiceId != settings.savedThVoiceId ||
            previous.useSavedEnVoice != settings.useSavedEnVoice ||
            previous.useSavedThVoice != settings.useSavedThVoice ||
            previous.voiceAutoMatch != settings.voiceAutoMatch ||
            previous.voiceCloningEnabled != settings.voiceCloningEnabled
        ws.updateOptions(sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto"))
        if connectTimeChanged {
            ws.forceReconnect(reason: .serverConfigChanged)
        } else {
            if previous.defaultTone != settings.defaultTone {
                ws.send(.toneUpdate(settings.defaultTone))
            }
            if previous.enSpeakerGender != settings.enSpeakerGender
                || previous.thSpeakerGender != settings.thSpeakerGender {
                ws.send(.genderUpdate(enSpeakerGender: settings.enSpeakerGender, thSpeakerGender: settings.thSpeakerGender))
            }
            if previous.autoPlayAudio != settings.autoPlayAudio {
                ws.send(.voiceOutputUpdate(muted: !settings.autoPlayAudio))
            }
            if previous.sessionGlossary != settings.sessionGlossary
                || previous.scenePreset != settings.scenePreset
                || previous.pausePacing != settings.pausePacing
                || previous.simultaneousSpeech != settings.simultaneousSpeech {
                ws.send(
                    .memoryUpdate(
                        speakerMemory: speakerMemory,
                        sessionGlossary: settings.sessionGlossary,
                        scenePreset: settings.scenePreset,
                        pausePacing: settings.pausePacing,
                        simultaneousSpeech: settings.simultaneousSpeech
                    )
                )
            }
            if previous.partnerProfile != settings.partnerProfile {
                ws.send(.partnerProfile(settings.partnerProfile))
            }
        }
        if !wasLiveActivityEnabled && settings.carPlayLiveActivityEnabled {
            surfaceSync.startLiveActivity()
        }
        syncCarPlaySurfaces(immediate: true)
    }

    // MARK: - Persistent Saved Voices (Voice Studio)

    public func refreshSavedVoices() async {
        guard !isRefreshingSavedVoices else { return }
        isRefreshingSavedVoices = true
        savedVoiceErrorMessage = nil
        defer { isRefreshingSavedVoices = false }
        do {
            let response = try await api.fetchSavedVoices()
            savedVoicesState = response.voices
            sonioxVoiceCloningAvailable = response.sonioxConfigured
            let enId = Self.normalizedSavedVoiceId(response.voices.partner?.voiceId)
            let thId = Self.normalizedSavedVoiceId(response.voices.th?.voiceId)
            var changed = false
            if settings.savedEnVoiceId != enId {
                settings.savedEnVoiceId = enId
                changed = true
            }
            if settings.savedThVoiceId != thId {
                settings.savedThVoiceId = thId
                changed = true
            }
            if changed {
                persistSettings()
            }
        } catch is CancellationError {
            return
        } catch {
            noteUnauthorizedIfNeeded(error)
            savedVoiceErrorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func enrollSavedVoice(
        slot: SavedVoiceSlot,
        wavData: Data,
        name: String? = nil
    ) async -> Bool {
        guard enrollingVoiceSlot == nil else { return false }
        enrollingVoiceSlot = slot
        savedVoiceErrorMessage = nil
        defer { enrollingVoiceSlot = nil }
        do {
            let response = try await api.enrollSavedVoice(
                EnrollVoiceRequestDTO(
                    slot: slot,
                    audioBase64: wavData.base64EncodedString(),
                    mimeType: "audio/wav",
                    sampleRate: 16_000,
                    name: name
                )
            )
            savedVoicesState = response.voices
            let partnerId = Self.normalizedSavedVoiceId(response.voices.partner?.voiceId)
            let thId = Self.normalizedSavedVoiceId(response.voices.th?.voiceId)
            let enrolledId = Self.normalizedSavedVoiceId(response.voice.voiceId)
            settings.savedEnVoiceId = slot == .partner ? (partnerId ?? enrolledId) : partnerId
            settings.savedThVoiceId = slot == .th ? (thId ?? enrolledId) : thId
            if slot == .partner, settings.savedEnVoiceId != nil {
                settings.useSavedEnVoice = true
            } else if slot == .th, settings.savedThVoiceId != nil {
                settings.useSavedThVoice = true
            }
            persistSettings()
            return true
        } catch is CancellationError {
            return false
        } catch {
            noteUnauthorizedIfNeeded(error)
            savedVoiceErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func deleteSavedVoice(slot: SavedVoiceSlot) async -> Bool {
        guard deletingVoiceSlot == nil else { return false }
        deletingVoiceSlot = slot
        savedVoiceErrorMessage = nil
        defer { deletingVoiceSlot = nil }
        do {
            let response = try await api.deleteSavedVoice(slot: slot)
            savedVoicesState = response.voices
            settings.savedEnVoiceId = Self.normalizedSavedVoiceId(response.voices.partner?.voiceId)
            settings.savedThVoiceId = Self.normalizedSavedVoiceId(response.voices.th?.voiceId)
            persistSettings()
            return true
        } catch is CancellationError {
            return false
        } catch {
            noteUnauthorizedIfNeeded(error)
            savedVoiceErrorMessage = error.localizedDescription
            return false
        }
    }

    public func previewSavedVoice(slot: SavedVoiceSlot) async {
        let voiceId: String?
        switch slot {
        case .partner:
            voiceId = Self.normalizedSavedVoiceId(settings.savedEnVoiceId)
        case .th:
            voiceId = Self.normalizedSavedVoiceId(settings.savedThVoiceId)
        }
        guard let voiceId else {
            savedVoiceErrorMessage = "No saved voice available to preview yet."
            return
        }
        savedVoiceErrorMessage = nil
        previewingVoiceSlot = slot

        let partnerLang: LanguageCode = settings.partnerLanguage == .et ? .et : .en
        let request = savedVoicePreviewRequest(slot: slot, voiceId: voiceId, partnerLang: partnerLang)

        do {
            let wav = try await api.fetchTTS(request)
            guard previewingVoiceSlot == slot else { return }
            sessionConnection.markStandalonePlaybackIfNeeded()
            audioRoute.ensureActive(profile: sessionConnection.desiredCaptureProfile, intent: .tabletopFarField)
            audioEngine.playWavData(wav, playbackRate: 1.0, bus: .defaultBus) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if self.previewingVoiceSlot == slot {
                        self.previewingVoiceSlot = nil
                    }
                    self.sessionConnection.maybeDeactivateAfterTrailingPlayback()
                }
            }
        } catch is CancellationError {
            if previewingVoiceSlot == slot {
                previewingVoiceSlot = nil
            }
        } catch {
            noteUnauthorizedIfNeeded(error)
            if previewingVoiceSlot == slot {
                previewingVoiceSlot = nil
            }
            savedVoiceErrorMessage = error.localizedDescription
        }
    }

    private func savedVoicePreviewRequest(
        slot: SavedVoiceSlot,
        voiceId: String,
        partnerLang: LanguageCode
    ) -> TTSRequestDTO {
        switch slot {
        case .partner:
            let text = settings.enSpeakerGender == .female
                ? "สวัสดีค่ะ นี่คือเสียงของฉันเวลาพูดภาษาไทยค่ะ"
                : "สวัสดีครับ นี่คือเสียงของผมเวลาพูดภาษาไทยครับ"
            return TTSRequestDTO(
                text: text,
                targetLang: .th,
                tone: settings.defaultTone,
                voiceGender: settings.enSpeakerGender,
                slow: false,
                sourceLang: partnerLang,
                voiceId: voiceId
            )
        case .th:
            let text = settings.partnerLanguage == .et
                ? "Tere! Selline on minu hääl eesti keeles."
                : "Hello! This is how my voice sounds in English."
            return TTSRequestDTO(
                text: text,
                targetLang: partnerLang,
                tone: settings.defaultTone,
                voiceGender: settings.thSpeakerGender,
                slow: false,
                sourceLang: .th,
                voiceId: voiceId
            )
        }
    }

    public func persistSpeakerMemory() {
        persistence.saveSpeakerMemory(speakerMemory)
        if isAutoLiveActive {
            ws.updateOptions(sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.send(
                .memoryUpdate(
                    speakerMemory: speakerMemory,
                    sessionGlossary: settings.sessionGlossary,
                    scenePreset: settings.scenePreset,
                    pausePacing: settings.pausePacing,
                    simultaneousSpeech: settings.simultaneousSpeech
                )
            )
        }
    }

    public func persistDevSettings() {
        let previousDevSettings = lastPersistedDevSettings ?? devSettings
        let previousBinaryAudio = previousDevSettings.enabled
            ? previousDevSettings.client.binaryAudioEnabled
            : true
        let previousKpa2 = previousDevSettings.enabled
            ? previousDevSettings.client.kpa2Enabled
            : true
        let currentBinaryAudio = devSettings.enabled
            ? devSettings.client.binaryAudioEnabled
            : true
        let currentKpa2 = devSettings.enabled
            ? devSettings.client.kpa2Enabled
            : true
        let clientWireConfigChanged =
            previousDevSettings.client.binaryAudioEnabled != devSettings.client.binaryAudioEnabled
            || previousDevSettings.client.kpa2Enabled != devSettings.client.kpa2Enabled
        let effectiveWireConfigChanged = previousBinaryAudio != currentBinaryAudio
            || previousKpa2 != currentKpa2
        let wireFormatChanged = clientWireConfigChanged || effectiveWireConfigChanged
        lastPersistedDevSettings = devSettings

        persistence.saveDevSettings(devSettings)
        syncAudioConfig()
        if isAutoLiveActive {
            ws.updateOptions(sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.send(.devConfigUpdate(sessionConnection.effectiveServerDevConfig()))
            if wireFormatChanged {
                ws.forceReconnect(reason: .serverConfigChanged)
            }
        }
    }

    public func cycleTone() {
        settings.defaultTone = settings.defaultTone.next
        persistSettings()
    }

    public func toggleVoiceOutput() {
        settings.autoPlayAudio.toggle()
        persistSettings()
        KhuuUsageTelemetry.logVoiceOutputToggle(
            gathering: settings.gatheringMode,
            voiceOn: settings.autoPlayAudio,
            sid: sessionTelemetrySid
        )
    }

    public func toggleKeepScreenAwake() {
        settings.keepScreenAwake.toggle()
        persistSettings()
    }

    public func togglePanesSwapped() {
        panesSwapped.toggle()
        persistence.savePanesSwapped(panesSwapped)
    }

    public func toggleSideBySide() {
        sideBySide.toggle()
        persistence.saveSideBySide(sideBySide)
    }

    public func applyAudioProfile(_ profile: KhuuAudioProfile) {
        sessionConnection.applyAudioProfile(profile)
    }

    public func presentSystemMicrophoneModes() async {
        await sessionConnection.presentSystemMicrophoneModes()
    }

    public func stopMicrophoneModeProbe() {
        sessionConnection.stopMicrophoneModeProbe()
    }

    public func setGatheringMode(_ enabled: Bool) {
        let wasActive = isAutoLiveActive
        if liveMode == "manual" {
            stopLiveSession()
        }
        settings.gatheringMode = enabled
        persistSettings()
        if wasActive {
            stopLiveSession()
            scheduleAutoLiveRestart()
        }
    }

    public func clearConversation() {
        transcriptStage.clearTranscript()
        if isAutoLiveActive {
            syncCarPlaySurfaces(immediate: true)
        } else {
            syncCarPlayAppBridge(snapshot: nil)
        }
    }

    public func dismissError() {
        sessionConnection.dismissError()
    }

    public func dismissHealthBanner() {
        sessionConnection.dismissHealthBanner()
    }

    public func dismissVoiceIsolationWarning() {
        sessionConnection.dismissVoiceIsolationWarning()
    }

    public func updateGatheringSpeaker(speakerId: String, customName: String?, gender: SpeakerGender?) {
        transcriptStage.updateGatheringSpeaker(speakerId: speakerId, customName: customName, gender: gender)
    }

    // MARK: - Unified System Audio Lifecycle Handlers (invoked by AppContainer or AudioRouteController)

    public func handleAudioRouteDidChange() {
        sessionConnection.handleAudioRouteDidChange()
        noteCaptureStartedIfNeeded()
    }

    public func handleAutoCarProfileChanged(connected: Bool, portName: String?) {
        sessionConnection.handleAutoCarProfileChanged(connected: connected, portName: portName)
    }

    public func handleAudioInterruption(began: Bool, shouldResume: Bool) {
        // Close/open the nonisolated inbound audio gate synchronously so already-decoded
        // fast-path chunks cannot enqueue past this interruption/barge-in boundary.
        inboundAudioGate.withLock { $0.isInterrupted = began }
        if began {
            pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
        }
        sessionConnection.handleAudioInterruption(began: began, shouldResume: shouldResume)
        refreshInboundAudioGate()
    }

    public func handleMediaServicesReset() {
        sessionConnection.handleMediaServicesReset()
        noteCaptureStartedIfNeeded()
    }

    // MARK: - Live Audio Session Control

    public func toggleAutoLive() {
        if isStartingAutoLive || autoLiveStartTask != nil {
            // A second tap during an in-flight startup must cancel the pending start
            // cleanly instead of being swallowed and leaving a surprise connect/ready
            // -> 1000 disconnect cascade behind.
            cancelInFlightAutoLiveStart()
            return
        }
        if isAutoLiveActive {
            lastUserToggleStopUptime = ProcessInfo.processInfo.systemUptime
            stopLiveSession()
        } else {
            // Short coalescing window only (not the old 0.6 s tap-eating cooldown):
            // immediate same-tick double-fires are ignored, but an intentional restart
            // right after a stop is allowed.
            let sinceStop = ProcessInfo.processInfo.systemUptime - lastUserToggleStopUptime
            guard sinceStop >= 0.15 else { return }
            autoLiveStartTaskSeq &+= 1
            let taskSeq = autoLiveStartTaskSeq
            autoLiveStartTask = Task { @MainActor [weak self] in
                guard let self, !Task.isCancelled else { return }
                await self.startAutoLive()
                if self.autoLiveStartTaskSeq == taskSeq {
                    self.autoLiveStartTask = nil
                }
            }
        }
    }

    private func cancelInFlightAutoLiveStart() {
        autoLiveStartToken &+= 1
        autoLiveStartTaskSeq &+= 1
        autoLiveStartTask?.cancel()
        autoLiveStartTask = nil
        isStartingAutoLive = false
        if liveMode == "auto", liveState == .connecting {
            stopLiveSession(flushPlayback: true, deactivateAudioSession: false, endReason: "cancelled")
        } else if liveMode == nil {
            updateLiveState(.idle)
            handshakeBuffer.reset(mode: nil)
            refreshInboundAudioGate(resetTurnState: true)
        }
    }

    private func scheduleAutoLiveRestart() {
        let restartGen = sessionGeneration
        Task { @MainActor [weak self] in
            guard let self, self.sessionGeneration == restartGen else { return }
            await self.startAutoLive()
        }
    }

    public func toggleMute() {
        guard isAutoLiveActive else { return }
        setMicMuted(!isMicMuted)
    }

    public func setMicMuted(_ muted: Bool) {
        if muted {
            pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
        }
        sessionConnection.setMicMuted(muted)
    }

    public func handleNetworkBecameOnline() {
        sessionConnection.handleNetworkBecameOnline()
        if isAutoLivePausedForOffline, liveMode == "auto" {
            // Keep a bounded retry armed until `.ready` arrives in case the immediate
            // reconnect on network-up hits a transient DNS/TLS error.
            startOfflineRetryLoop()
        } else {
            cancelOfflineRetryTask()
        }
        sessionConnection.healAutoLiveCaptureIfNeeded()
        noteCaptureStartedIfNeeded()
    }

    /// NWPathMonitor offline transition: pause Auto Live capture immediately instead of
    /// waiting for the socket watchdog/stale timeout to notice the dead network path.
    public func handleNetworkBecameOffline() {
        sessionConnection.resetNetworkHandoffCoalescing()
        guard liveMode == "auto", !isAutoLivePausedForOffline else { return }
        pauseAutoLiveForOffline(reason: "You're offline. Waiting for network.")
    }

    public func handleNetworkInterfaceChanged() {
        sessionConnection.handleNetworkInterfaceChanged()
    }

    public func replayLastIncomingTurn(slow: Bool = false) {
        guard let last = turns.last else { return }
        Task { [weak self] in await self?.replayTurn(last, slow: slow) }
    }

    public func startAutoLive() async {
        guard !isStartingAutoLive else { return }
        if liveMode != nil {
            // Only bail if a live/manual session is genuinely active; recover cleanly
            // instead of deadlocking if liveState was cleared to .idle while liveMode remained set.
            guard liveState == .idle else { return }
            stopLiveSession(flushPlayback: true, deactivateAudioSession: false, endReason: "restart")
        }
        let startToken = autoLiveStartToken
        isStartingAutoLive = true
        defer {
            if autoLiveStartToken == startToken {
                isStartingAutoLive = false
            }
        }
        isAutoLivePausedForOffline = false
        cancelOfflineRetryTask()
        invalidatePendingManualStart()

        if settings.liveModel == .appleOffline {
            let msg: String
            if settings.partnerLanguage == .et {
                msg = offlineEnThOnlyMessage
            } else {
                msg = "Apple On-Device Offline works with Tap-to-Speak and typing. Use Manual mode or choose a cloud model for Auto Live."
            }
            errorMessage = msg
            toastCenter?.show(.init(id: "apple-offline-auto", message: msg, tone: .warning, placement: .top))
            return
        }

        let startGen = sessionGeneration
        if let monitor = networkMonitor {
            if !monitor.hasReceivedInitialPath {
                await monitor.waitForInitialPath()
            }
            guard !Task.isCancelled,
                  autoLiveStartToken == startToken,
                  sessionGeneration == startGen else { return }
            if !monitor.isConnected {
                let msg: String
                if settings.offlineFallbackEnabled && settings.partnerLanguage == .et {
                    msg = offlineEnThOnlyMessage
                } else if settings.offlineFallbackEnabled {
                    msg = "Auto Live requires internet. Use Tap-to-Speak or typing for offline EN↔TH translation."
                } else {
                    msg = "You're offline. Reconnect to start Auto Live."
                }
                errorMessage = msg
                toastCenter?.show(.init(id: "auto-live-offline", message: msg, tone: .warning, placement: .top))
                return
            }
        }

        guard !Task.isCancelled, autoLiveStartToken == startToken else { return }
        guard await ensureMicPermission() else {
            errorMessage = "Microphone access is required for live voice translation."
            return
        }
        guard !Task.isCancelled,
              autoLiveStartToken == startToken,
              sessionGeneration == startGen else { return }

        stopLiveSession(flushPlayback: true, deactivateAudioSession: false, endReason: "restart")
        // Advance WS callback epoch after tearing down any prior socket so async `.idle`
        // recovery snapshots queued by `ws.disconnect()` cannot clobber `.connecting`.
        wsCallbackEpoch.withLock { $0 &+= 1 }
        lastReadySocketAttemptID = 0
        resetTransientDiagnostics()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        sessionConnection.resetRuntimeEchoLeakState()
        isMicMuted = false
        isInterrupted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        wasGateOpenLastFrame = false
        pendingDeactivateAfterPlayback = false
        sessionConnection.cancelPendingDeactivateSafetyTimer()
        transcriptStage.resetTurnSignatures()
        gatheringSpeakers.removeAll()
        lastTurnCommitMonotonicMs = nil
        sessionConnection.markStreamWatchdogBaselineNow()
        isHoldingFinalizedTurn = false
        checkingMeaningTurnId = nil
        liveMode = "auto"
        updateLiveState(.connecting)
        activeManualSpeaker = nil
        handshakeBuffer.reset(mode: "auto")
        refreshInboundAudioGate(resetTurnState: true)
        guard audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) else {
            errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to retry."
            liveMode = nil
            updateLiveState(.idle)
            handshakeBuffer.reset(mode: nil)
            refreshInboundAudioGate(resetTurnState: true)
            return
        }
        audioRoute.setHardwareInputMuted(false)
        activeSessionSampleRateHz = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        syncAudioConfig()
        beginSessionTelemetry(mode: "auto")
        installBinaryAudioCallback(expectedSessionGeneration: sessionGeneration)

        let options = sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto")
        ws.connect(options: options)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        noteCaptureStartedIfNeeded()
        setIdleTimerDisabled(true)
        startStalePruneLoop()
        sessionConnection.startStreamWatchdog()
        surfaceSync.activateSurfaces()
    }

    /// Starts a turn-by-turn manual turn synchronously when mic permission is already granted,
    /// avoiding async Task hops and redundant AVAudioSession reconfiguration delays.
    public func beginManualTurn(for speaker: LanguageCode) {
        if activeManualSpeaker == speaker && liveMode == "manual" && liveState == .speaking {
            finishManualTurn()
            return
        }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            startManualTurnWithGrantedPermission(for: speaker)
        case .denied:
            errorMessage = "Microphone access is required to record voice."
        case .undetermined:
            let token = beginPendingManualStart()
            Task { @MainActor [weak self] in
                await self?.requestManualTurnStart(for: speaker, token: token)
            }
        @unknown default:
            errorMessage = "Microphone access is required to record voice."
        }
    }

    public func startManualTurn(for speaker: LanguageCode) async {
        if activeManualSpeaker == speaker && liveMode == "manual" && liveState == .speaking {
            finishManualTurn()
            return
        }
        let token = beginPendingManualStart()
        await requestManualTurnStart(for: speaker, token: token)
    }

    private func requestManualTurnStart(for speaker: LanguageCode, token: UInt64) async {
        let startGen = sessionGeneration
        let granted = await ensureMicPermission()
        guard consumePendingManualStart(token), sessionGeneration == startGen else { return }
        guard granted else {
            errorMessage = "Microphone access is required to record voice."
            return
        }
        startManualTurnWithGrantedPermission(for: speaker)
    }

    private func beginPendingManualStart() -> UInt64 {
        manualStartSequence &+= 1
        pendingManualStartId = manualStartSequence
        return pendingManualStartId
    }

    private func invalidatePendingManualStart() {
        manualStartSequence &+= 1
        pendingManualStartId = 0
    }

    private func consumePendingManualStart(_ token: UInt64) -> Bool {
        guard pendingManualStartId == token else { return false }
        pendingManualStartId = 0
        return true
    }

    private func startManualTurnWithGrantedPermission(for speaker: LanguageCode) {
        invalidatePendingManualStart()
        let target = targetLanguage(for: speaker)
        let useLocalTurn = settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)
        if useLocalTurn {
            if settings.partnerLanguage == .et
                || !OfflineTranslationService.supportsPair(source: speaker, target: target) {
                errorMessage = offlineEnThOnlyMessage
                return
            }
            if offlineService == nil {
                errorMessage = "Offline translation is unavailable on this device."
                return
            }
        }
        if liveMode != nil || liveState != .idle {
            stopLiveSession(flushPlayback: false, deactivateAudioSession: false, endReason: "restart")
        }
        if isPlayingLiveAudio || audioEngine.hasPendingLivePlayback {
            audioEngine.flushLivePlayback()
            isPlayingLiveAudio = false
        }
        wsCallbackEpoch.withLock { $0 &+= 1 }
        lastReadySocketAttemptID = 0
        sessionGeneration &+= 1
        invalidateInboundAudioGateForNewSession()
        manualCaptureVerificationTask?.cancel()
        manualCaptureVerificationTask = nil
        resetTransientDiagnostics()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        sessionConnection.resetRuntimeEchoLeakState()
        stopReplay()
        isManualFallbackInFlight = false
        pendingManualFallback = nil
        isAutoLivePausedForOffline = false
        cancelOfflineRetryTask()
        pendingDeactivateAfterPlayback = false
        sessionConnection.cancelPendingDeactivateSafetyTimer()

        transcriptStage.resetTurnSignatures()
        gatheringSpeakers.removeAll()
        lastTurnCommitMonotonicMs = nil
        sessionConnection.markStreamWatchdogBaselineNow()
        isHoldingFinalizedTurn = false
        checkingMeaningTurnId = nil
        liveMode = "manual"
        activeManualSpeaker = speaker
        updateLiveState(.speaking)
        recordingElapsedSeconds = 0
        isMicMuted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        wasGateOpenLastFrame = false
        handshakeBuffer.reset(mode: "manual")
        refreshInboundAudioGate(resetTurnState: true)
        guard audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .handheldDirectional) else {
            errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to retry."
            liveMode = nil
            activeManualSpeaker = nil
            updateLiveState(.idle)
            handshakeBuffer.reset(mode: nil)
            refreshInboundAudioGate(resetTurnState: true)
            return
        }
        activeSessionSampleRateHz = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        syncAudioConfig()
        audioRoute.setHardwareInputMuted(false)
        let expectedManualGen = sessionGeneration
        installBinaryAudioCallback(expectedSessionGeneration: expectedManualGen)

        if useLocalTurn {
            audioEngine.setMuted(false)
            audioEngine.startCapture(clearManualBuffer: true)
            noteCaptureStartedIfNeeded()
            scheduleManualCaptureStartVerification(expectedGen: expectedManualGen)
            setIdleTimerDisabled(true)
            transcriptStage.startRecordingTimer()
            haptics?.play(.walkiePTTDown)
            return
        }

        let direction: LiveDirection
        switch (speaker, settings.partnerLanguage) {
        case (.en, _): direction = .enToTh
        case (.et, _): direction = .etToTh
        case (.th, .et): direction = .thToEt
        case (.th, .en): direction = .thToEn
        }

        beginSessionTelemetry(mode: "manual")
        let options = sessionConnection.buildSessionStartOptions(direction: direction, turnMode: "manual")
        ws.connect(options: options)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        noteCaptureStartedIfNeeded()
        scheduleManualCaptureStartVerification(expectedGen: expectedManualGen)
        setIdleTimerDisabled(true)
        transcriptStage.startRecordingTimer()
        sessionConnection.startStreamWatchdog()
        haptics?.play(.walkiePTTDown)
    }

    private func scheduleManualCaptureStartVerification(expectedGen: UInt64) {
        manualCaptureVerificationTask?.cancel()
        manualCaptureVerificationTask = Task { @MainActor [weak self] in
            // Allow already-active routes 350ms for audioQueue startCapture, while
            // giving slow Bluetooth/AirPods AVAudioSession activations up to 1.5s
            // so healthy slow starts are never aborted early.
            let startedAt = ProcessInfo.processInfo.systemUptime
            let activeRouteDeadline = startedAt + 0.35
            let slowActivationDeadline = startedAt + 1.5
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .milliseconds(120))
                } catch {
                    return
                }
                guard !Task.isCancelled, let self else { return }
                guard self.sessionGeneration == expectedGen,
                      self.liveMode == "manual",
                      self.liveState == .speaking else {
                    self.manualCaptureVerificationTask = nil
                    return
                }
                if self.audioEngine.isCapturing {
                    self.captureHealRetryCount = 0
                    self.manualCaptureVerificationTask = nil
                    return
                }
                let nowUptime = ProcessInfo.processInfo.systemUptime
                let activationStillInFlight =
                    !self.audioRoute.isSessionActive && self.audioRoute.isSessionDesiredActive
                if activationStillInFlight && nowUptime < slowActivationDeadline {
                    continue
                }
                if self.audioRoute.isSessionActive && nowUptime < activeRouteDeadline {
                    continue
                }
                self.manualCaptureVerificationTask = nil
                self.failManualCaptureStart(
                    reason: self.errorMessage ?? "Microphone capture failed to start. Tap to try again."
                )
                return
            }
        }
    }

    private func failManualCaptureStart(reason: String) {
        guard liveMode == "manual", liveState == .speaking else { return }
        manualCaptureVerificationTask?.cancel()
        manualCaptureVerificationTask = nil
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let message = trimmed.isEmpty
            ? "Microphone capture failed to start. Tap to try again."
            : reason
        errorMessage = message
        toastCenter?.show(.init(
            id: "manual-capture-failed",
            message: message,
            tone: .warning,
            placement: .top
        ))
        stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "capture_failed")
    }

    private func noteCaptureStartedIfNeeded() {
        if audioEngine.isCapturing {
            captureHealRetryCount = 0
        }
    }

    public func finishManualTurn() {
        invalidatePendingManualStart()
        guard liveMode == "manual", liveState == .speaking, let speaker = activeManualSpeaker else { return }
        manualCaptureVerificationTask?.cancel()
        manualCaptureVerificationTask = nil
        let expectedGen = sessionGeneration
        transcriptStage.stopRecordingTimer()
        updateLiveState(.translating)
        updateAudioLevel(0)
        updateVoiceDetected(false)
        haptics?.play(.walkiePTTUp)

        // Hard completion deadline: runs independently of partial output so a server that
        // streams some text and then stalls can never leave the session stuck translating.
        manualCompletionDeadlineTask?.cancel()
        let hardDeadlineMs = manualHardDeadlineMs
        manualCompletionDeadlineTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: .milliseconds(Int(hardDeadlineMs)))
            guard !Task.isCancelled, self.sessionGeneration == expectedGen else { return }
            guard self.liveMode == "manual", self.liveState == .translating else { return }
            self.ws.disconnect()
            self.errorMessage = "Translation did not complete. Tap to retry."
            self.stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "manual_timeout")
        }

        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let capturedWav = await self.audioEngine.stopCaptureAndExportManualWavBase64()
            guard !Task.isCancelled, self.sessionGeneration == expectedGen, self.liveMode == "manual" else { return }
            guard let capturedWav, !capturedWav.isEmpty else {
                self.errorMessage = "No audio was captured. Hold the button a little longer and try again."
                self.stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "no_audio")
                return
            }

            let useOnDeviceOffline = self.settings.liveModel == .appleOffline
            if useOnDeviceOffline || (self.networkMonitor?.isOnline == false && self.settings.offlineFallbackEnabled) {
                self.ws.disconnect()
                await self.runOfflineVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
                return
            }

            if !self.handshakeBuffer.isReady() {
                // Short utterance finished before WS handshake completed (or WS dropped while speaking) — submit full WAV via REST.
                self.ws.disconnect()
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
                return
            }

            self.pendingManualFallback = PendingManualFallback(
                speaker: speaker,
                wavBase64: capturedWav,
                expectedGen: expectedGen
            )
            defer {
                if self.pendingManualFallback?.expectedGen == expectedGen {
                    self.pendingManualFallback = nil
                }
            }

            let phase = self.ws.currentRecoverySnapshot().phase
            let socketDead = phase == .reconnecting || phase == .offline || phase == .degraded
            if socketDead {
                // Socket is already dead/half-open: skip the 12 s WS grace sleep and submit via REST now.
                self.ws.disconnect()
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
                return
            }

            // Manual mode sends only `activityEnd` (matching web `useLiveVoiceSession`).
            self.ws.send(.activityEnd)

            try? await Task.sleep(for: .milliseconds(Int(self.manualFallbackDelayMs)))
            guard !Task.isCancelled, self.sessionGeneration == expectedGen else { return }
            guard self.liveMode == "manual", self.liveState == .translating else { return }
            let hasStreamedOutput =
                self.isPlayingLiveAudio ||
                self.turnBuffer.getActiveTurns().contains { !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if !hasStreamedOutput {
                // Disconnect WS before handing off to the REST fallback so late WS frames cannot
                // cancel the fallback mid-flight and destroy buffered TTS.
                self.ws.disconnect()
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
            }
            // If partial output exists, leave the stream running; the hard deadline task above
            // decides when to give up.
        }
    }

    public func cancelManualTurn() {
        invalidatePendingManualStart()
        guard liveMode == "manual" else { return }
        stopLiveSession()
    }

    /// Scene lifecycle hook: a tap-latched manual PTT recording must never keep
    /// ticking/capturing in the background for the full 60 s cap on a dead socket.
    public func handleAppDidEnterBackground() {
        if liveMode == "manual", liveState == .speaking {
            cancelManualTurn()
        } else if liveMode == nil {
            invalidatePendingManualStart()
        }
    }

    private func handleTwoTierBargeInStopRequested() {
        // The audio engine only invokes this Tier-B stop after enforcing the effective
        // simultaneous-speech mode (which may be OFF even when the raw user toggle is ON
        // due to model/AEC/echo-hold gating). Never skip playback interruption here, or
        // late audio/captions can resurrect after a barge-in.
        guard liveMode == "auto" else { return }
        interruptLivePlayback()
    }

    private func beginBenchmarkTtsPlayoutIfNeeded(
        atMs: Double,
        turnId: Int?,
        text: String
    ) {
        if benchmarkPlayoutStartedAtMs != nil {
            // Back-to-back TTS turn without an intervening isPlaying=false: close the
            // previous turn's tts_playout event before opening the new one.
            finishBenchmarkTtsPlayoutIfNeeded(atMs: atMs)
        }
        guard devSettings.client.benchmarkRecordingEnabled else { return }
        benchmarkPlayoutStartedAtMs = atMs
        benchmarkPlayoutTurnId = turnId
        benchmarkPlayoutText = text
    }

    private func finishBenchmarkTtsPlayoutIfNeeded(
        atMs: Double,
        latestText: String? = nil
    ) {
        guard let startedAtMs = benchmarkPlayoutStartedAtMs else { return }
        let endedAtMs = max(startedAtMs, atMs)
        let resolvedText: String
        if let latestText, !latestText.isEmpty {
            resolvedText = latestText
        } else {
            resolvedText = benchmarkPlayoutText
        }
        let resolvedTurnId = benchmarkPlayoutTurnId.map { String($0) } ?? "0"
        benchmarkPlayoutStartedAtMs = nil
        benchmarkPlayoutTurnId = nil
        benchmarkPlayoutText = ""
        guard devSettings.client.benchmarkRecordingEnabled else { return }
        audioEngine.recordBenchmarkTtsPlayout(
            turnId: resolvedTurnId,
            ttsText: resolvedText,
            startedAtMs: startedAtMs,
            endedAtMs: endedAtMs
        )
    }

    public func interruptLivePlayback() {
        finishBenchmarkTtsPlayoutIfNeeded(
            atMs: ProcessInfo.processInfo.systemUptime * 1000.0
        )
        // Block every active/tracked turn so late in-flight KPT1/JSON audio AND late
        // outputTranscript frames cannot restart playback or resurrect captions after barging in.
        let activeSnapshots = turnBuffer.getActiveTurns()
        let blockedTurnIds = activeSnapshots.map(\.turnId) + playbackProgressTracker.pendingTurnIds
        for turnId in blockedTurnIds {
            markTurnCompletedOrRejected(turnId, explicit: true)
        }
        InboundAudioFastPath.blockTurns(blockedTurnIds, gate: inboundAudioGate)
        audioEngine.flushLivePlayback()
        stopReplay()
        haptics?.play(.bargeInInterrupt)
        for snapshot in activeSnapshots
        where !snapshot.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            turnBuffer.interruptTurn(snapshot.turnId)
        }
        activeTurns = turnBuffer.getActiveTurns()
        activePlaybackTargetLang = nil
        turnTargetLangById.removeAll(keepingCapacity: false)
        playbackProgressTask?.cancel()
        playbackProgressTask = nil
        let endedUpdates = playbackProgressTracker.cancelAllTurns()
        if !endedUpdates.isEmpty {
            sendPlaybackProgressUpdates(endedUpdates)
        }
        if isAutoLiveActive {
            ws.send(.cancelPlayback(turnId: nil))
            updateLiveState(isMicMuted ? .muted : .listening)
            syncCarPlaySurfaces(immediate: true)
        }
    }

    public func commitLiveTurn() {
        guard isAutoLiveActive else { return }
        ws.send(.audioStreamEnd)
    }

    public func stopLiveSession(flushPlayback: Bool = true) {
        stopLiveSession(flushPlayback: flushPlayback, deactivateAudioSession: true, endReason: "user")
    }

    private func captureSessionTeardownTelemetry() -> SessionTeardownTelemetry {
        let wasActive = sessionTelemetryActive
        let mode = liveMode ?? "unknown"
        let turns = sessionTurnCount
        let emptyTurns = sessionEmptyTurnCount
        let fallbacks = sessionFallbackCount
        let reconnects = diagnostics.wsReconnectCount
        let underruns = diagnostics.playbackUnderrunCount
        let vpioFlips = sessionVpioFlipCount
        let gathering = sessionTelemetryGathering
        let speakers = gatheringSpeakers.count
        let capture = sessionConnection.captureTelemetrySnapshot()
        return SessionTeardownTelemetry(
            wasActive: wasActive,
            mode: mode,
            turns: turns,
            emptyTurns: emptyTurns,
            fallbacks: fallbacks,
            reconnects: reconnects,
            underruns: underruns,
            vpioFlips: vpioFlips,
            gathering: gathering,
            speakers: speakers,
            capture: capture
        )
    }

    private func logSessionTeardownTelemetryIfNeeded(
        _ telemetry: SessionTeardownTelemetry,
        endReason: String
    ) {
        guard telemetry.wasActive else { return }
        let nowMs = telemetryNowMs()
        let durationSec = sessionStartedAtUptimeMs > 0
            ? Int(max(0, (nowMs - sessionStartedAtUptimeMs) / 1000.0).rounded())
            : 0
        KhuuUsageTelemetry.logSessionEnd(
            mode: telemetry.mode,
            durSec: durationSec,
            turns: telemetry.turns,
            emptyTurns: telemetry.emptyTurns,
            fallbacks: telemetry.fallbacks,
            reconnects: telemetry.reconnects,
            underruns: telemetry.underruns,
            vpioFlips: telemetry.vpioFlips,
            reason: endReason,
            gathering: telemetry.gathering,
            speakers: telemetry.speakers,
            sid: sessionTelemetrySid,
            gateClosedMs: telemetry.capture.gateClosedMs,
            shieldedMs: telemetry.capture.shieldedMs,
            rejectedNoiseFrames: telemetry.capture.rejectedNoiseFrames,
            captureFramesIn: telemetry.capture.captureFramesIn,
            captureFramesSent: telemetry.capture.captureFramesSent
        )
        resetSessionTelemetry()
    }

    private func stopLiveSession(
        flushPlayback: Bool,
        deactivateAudioSession: Bool,
        endReason: String = "stop"
    ) {
        finishBenchmarkTtsPlayoutIfNeeded(
            atMs: ProcessInfo.processInfo.systemUptime * 1000.0
        )
        let telemetry = captureSessionTeardownTelemetry()
        let hadPendingPlaybackTurns = playbackProgressTracker.hasPendingTurns
        let pendingPlaybackEnded = playbackProgressTracker.drainAllAsEnded()
        if !pendingPlaybackEnded.isEmpty {
            sendPlaybackProgressUpdates(pendingPlaybackEnded)
        }
        invalidatePendingManualStart()
        let hasPendingOrActiveLivePlayback = isPlayingLiveAudio
            || hadPendingPlaybackTurns
            || audioEngine.hasPendingLivePlayback
            || replayingTurnId != nil
        sessionGeneration &+= 1
        invalidateInboundAudioGateForNewSession()
        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = nil
        pendingManualFallback = nil
        manualCompletionDeadlineTask?.cancel()
        manualCompletionDeadlineTask = nil
        manualCaptureVerificationTask?.cancel()
        manualCaptureVerificationTask = nil
        captureHealRetryTask?.cancel()
        captureHealRetryTask = nil
        captureHealRetryGeneration = 0
        captureHealRetryCount = 0
        pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
        isManualFallbackInFlight = false
        transcriptStage.stopRecordingTimer()
        stalePruneTask?.cancel()
        stalePruneTask = nil
        transcriptStage.cancelFinalizedHold()
        sessionConnection.stopStreamWatchdog()
        transcriptStage.cancelVolatileCaptionFlush()
        playbackProgressTask?.cancel()
        playbackProgressTask = nil
        sessionConnection.cancelPendingDeactivateSafetyTimer()
        sessionConnection.resetRuntimeEchoLeakState()
        playbackProgressTracker.reset()
        clearCompletedOrRejectedTurnIds()
        guardrailRejectedReasonByTurnId.removeAll(keepingCapacity: true)
        turnTargetLangById.removeAll(keepingCapacity: false)
        activePlaybackTargetLang = nil
        isHoldingFinalizedTurn = false
        sessionConnection.resetStreamWatchdog()
        checkingMeaningTurnId = nil

        handshakeBuffer.reset(mode: nil)
        wsCallbackEpoch.withLock { $0 &+= 1 }
        lastReadySocketAttemptID = 0
        sessionConnection.resetNetworkHandoffCoalescing()
        // Preserve audio callback epoch while intentionally draining trailing buffered TTS
        // (`flushPlayback == false && hasPendingOrActiveLivePlayback`) so the final
        // `onPlaybackStateChanged(isPlaying: false)` still deactivates the audio session.
        if flushPlayback || !hasPendingOrActiveLivePlayback {
            audioCallbackEpoch.withLock { $0 &+= 1 }
        }
        ws.disconnect()
        if flushPlayback {
            offlineService?.stopSpeaking()
            audioEngine.stopAll()
            isPlayingLiveAudio = false
            pendingDeactivateAfterPlayback = false
            if deactivateAudioSession {
                audioRoute.deactivate()
            }
        } else {
            audioEngine.stopCapture()
            if deactivateAudioSession {
                if !hasPendingOrActiveLivePlayback {
                    audioEngine.stopAll()
                    audioRoute.deactivate()
                    pendingDeactivateAfterPlayback = false
                } else {
                    pendingDeactivateAfterPlayback = true
                    sessionConnection.schedulePendingDeactivateSafetyTimer()
                }
            }
        }
        if isMicMuted {
            audioRoute.setHardwareInputMuted(false)
        }
        surfaceSync.endSession(
            lastSnapshot: currentCarPlaySnapshot(),
            previousTurn: turns.last
        )
        turnBuffer.clear()
        activeTurns = []
        liveMode = nil
        activeManualSpeaker = nil
        activeSessionSampleRateHz = nil
        recordingElapsedSeconds = 0
        updateLiveState(.idle)
        isMicMuted = false
        isInterrupted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        updateAudioLevel(0)
        updateVoiceDetected(false)
        wasGateOpenLastFrame = false
        resetTransientDiagnostics()
        isAutoLivePausedForOffline = false
        cancelOfflineRetryTask()
        setIdleTimerDisabled(false)
        refreshInboundAudioGate(resetTurnState: true)
        syncCarPlayAppBridge(snapshot: nil)
        logSessionTeardownTelemetryIfNeeded(telemetry, endReason: endReason)
    }

    public func switchToPushToTalk() {
        stopLiveSession()
        activeHealthBanner = nil
    }

    private func resetTransientDiagnostics() {
        sessionConnection.resetTransientDiagnostics()
    }

    private func updateLiveState(_ newState: LiveStreamState) {
        sessionConnection.updateLiveState(newState)
    }

    private func updateVoiceDetected(_ value: Bool) {
        audioMeter.updateVoiceDetected(value)
    }

    private func updateAudioLevel(_ value: Double) {
        audioMeter.update(level: value)
    }

    private func syncFrameDiagnostics(_ event: CaptureFrameEvent, recordTelemetry: Bool = true) {
        sessionConnection.syncFrameDiagnostics(event, recordTelemetry: recordTelemetry)
    }

    // MARK: - Text Translation, Corrections & Replay

    @discardableResult
    private func passesGuardrail(
        sourceText: String,
        translation: String,
        targetLang: LanguageCode
    ) -> Bool {
        sessionConnection.passesGuardrail(
            sourceText: sourceText,
            translation: translation,
            targetLang: targetLang
        )
    }

    private var guardrailErrorMessage: String {
        SessionConnectionStore.guardrailErrorMessage
    }

    /// One-tap back-translation ("Check Meaning") using Apple's on-device
    /// TranslationSession first and schema-locked Gemini 3.5 Flash-Lite fallback.
    public func backTranslateTurn(_ turn: ConversationTurn) async -> String? {
        await transcriptStage.backTranslateTurn(turn)
    }

    /// Prioritizes phonetic backfill for the currently viewed history turn.
    public func ensurePhonetic(for turn: ConversationTurn) {
        transcriptStage.ensurePhoneticEnrichment(for: turn)
    }

    /// Cancels in-flight text translation/TTS work when switching into Walkie mode.
    public func cancelPendingTextWork() {
        transcriptStage.cancelPendingTextWork()
        stopReplay()
    }

    @discardableResult
    public func sendTextTurn(text: String, speaker: LanguageCode) async -> Bool {
        await transcriptStage.sendTextTurn(text: text, speaker: speaker)
    }

    @discardableResult
    public func correctTurn(turnId: String, correctedOriginal: String) async -> Bool {
        await transcriptStage.correctTurn(turnId: turnId, correctedOriginal: correctedOriginal)
    }

    public func replayTurn(_ turn: ConversationTurn, slow: Bool) async {
        await transcriptStage.replayTurn(turn, slow: slow)
    }

    public func speakAlternativeText(_ text: String, targetLang: LanguageCode) async {
        await transcriptStage.speakAlternativeText(text, targetLang: targetLang)
    }

    public func stopReplay() {
        transcriptStage.stopReplay()
    }

    public func bindAudioEngineCallbacks() {
        let callbackEpochLock = audioCallbackEpoch
        let callbackEpoch = callbackEpochLock.withLock { state -> UInt64 in
            state &+= 1
            return state
        }
        let callbacks = AudioEngineCallbacks(
            onCaptureFrame: { [weak self] event in
                guard let self,
                      callbackEpochLock.withLock({ $0 }) == callbackEpoch else { return }
                self.handleCaptureFrameFromAudioThread(event, callbackEpoch: callbackEpoch)
            },
            onBargeInStopRequested: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch else { return }
                    self.handleTwoTierBargeInStopRequested()
                }
            },
            onPlaybackStateChanged: { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self,
                      self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch else { return }
                let isStandaloneReplayOnly = self.transcriptStage.replayingTurnId != nil
                    && !self.audioEngine.hasPendingLivePlayback
                    && self.activePlaybackTargetLang == nil
                let wasPlayingLiveAudio = self.isPlayingLiveAudio
                self.isPlayingLiveAudio = event.isPlaying
                self.diagnostics.playbackUnderrunCount = event.underrunCount
                if self.isAutoLiveActive {
                    self.syncCarPlaySurfaces(immediate: false)
                }
                let playbackNowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                let pendingTurnIds = self.playbackProgressTracker.pendingTurnIds
                let singleTurnId = pendingTurnIds.count == 1 ? pendingTurnIds.first : nil
                let benchmarkTurnId = singleTurnId ?? pendingTurnIds.first
                let benchmarkText = benchmarkTurnId.flatMap { self.turnBuffer.getTurn($0)?.output }
                    ?? self.turnBuffer.getActiveTurns().first?.output
                    ?? ""
                if event.isPlaying {
                    if !wasPlayingLiveAudio {
                        self.beginBenchmarkTtsPlayoutIfNeeded(
                            atMs: playbackNowMs,
                            turnId: benchmarkTurnId,
                            text: benchmarkText
                        )
                    }
                } else {
                    self.finishBenchmarkTtsPlayoutIfNeeded(
                        atMs: playbackNowMs,
                        latestText: benchmarkText
                    )
                }
                if event.isPlaying {
                    let updates = self.playbackProgressTracker.setPlaybackActive(true, nowMs: playbackNowMs)
                    self.sendPlaybackProgressUpdates(updates)
                    if self.playbackProgressTracker.hasPendingTurns {
                        self.ensurePlaybackProgressLoopRunning(emitImmediateTick: updates.isEmpty)
                    }
                } else {
                    let endedUpdates = self.playbackProgressTracker.setPlaybackActive(false, nowMs: playbackNowMs)
                    self.sendPlaybackProgressUpdates(endedUpdates)
                    if self.playbackProgressTracker.hasPendingTurns {
                        // Pending completed turns still need the 1.5s grace finalizer; keep
                        // the tick loop alive instead of wedging agent_text open.
                        self.ensurePlaybackProgressLoopRunning(emitImmediateTick: false)
                    } else {
                        self.playbackProgressTask?.cancel()
                        self.playbackProgressTask = nil
                    }
                    self.activePlaybackTargetLang = nil
                    self.sessionConnection.maybeDeactivateAfterTrailingPlayback()
                    if self.liveMode == "auto",
                       self.liveState == .translating,
                       !self.turnBuffer.hasAnyOutput,
                       self.activeTurns.isEmpty {
                        self.updateLiveState(self.isMicMuted ? .muted : .listening)
                    }
                }
                if !isStandaloneReplayOnly && (self.isAutoLiveActive || self.liveMode == "manual") {
                    let shouldNotifyServer = event.isSpeakerAudible || !event.isPlaying
                    // With multiple simultaneous turns pending, a turn-less "ended"
                    // playbackState would make the backend settle ALL agent_text turns
                    // and prematurely close sibling echo suppression. Per-turn
                    // playback_progress updates close each turn instead.
                    let isTurnlessEndedWithSiblings = !event.isSpeakerAudible
                        && singleTurnId == nil
                        && pendingTurnIds.count > 1
                    if shouldNotifyServer && !isTurnlessEndedWithSiblings {
                        self.ws.send(
                            .playbackState(
                                state: event.isSpeakerAudible ? "started" : "ended",
                                turnId: singleTurnId,
                                remainingMs: event.remainingMs,
                                hardwareTailMs: event.hardwareTailMs,
                                startsInMs: nil
                            )
                        )
                    }
                }
            }
            },
            onEngineError: { [weak self] msg in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch else { return }
                    self.errorMessage = msg
                    if self.liveMode == "manual", self.liveState == .speaking {
                        self.failManualCaptureStart(reason: msg)
                        return
                    }
                    self.scheduleAutoLiveCaptureHealRetryIfNeeded()
                }
            },
            onMutedSpeechDetected: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self,
                      self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch,
                      self.isAutoLiveActive, self.isMicMuted else { return }
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                guard nowMs - self.lastMutedToastAtMs > 6_000 else { return }
                self.lastMutedToastAtMs = nowMs
                self.toastCenter?.show(
                    .init(
                        id: "muted-speech",
                        message: "Microphone is muted — tap mic or pinch AirPods to speak.",
                        tone: .warning,
                        placement: .top
                    )
                )
            }
            },
            onAmbientNoisyChanged: { [weak self] isNoisy in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch else { return }
                    self.diagnostics.isAmbientNoisy = isNoisy
                    if !self.devSettings.enabled || self.devSettings.client.whisperSafeMode == "auto" {
                        self.syncAudioConfig()
                    }
                    if self.isAutoLiveActive {
                        self.ws.updateOptions(self.buildSessionStartOptions(direction: .auto, turnMode: "auto"))
                        self.ws.send(
                            .ambientUpdate(
                                ambientNoisy: isNoisy,
                                aecActive: self.diagnostics.aecActive,
                                outputIsolated: self.sessionConnection.isIsolatedEarbudRoute
                            )
                        )
                        self.lastSentAecActiveToServer = self.diagnostics.aecActive
                    }
                }
            },
            onStateChanged: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch,
                          self.audioEngineLease != nil, self.liveMode != nil else { return }
                    if self.audioEngine.isCapturing {
                        // A successful capture start/heal resets the bounded retry budget
                        // so future transient capture failures can be healed again.
                        self.captureHealRetryCount = 0
                        if self.liveMode == "manual", self.liveState == .speaking {
                            self.manualCaptureVerificationTask?.cancel()
                            self.manualCaptureVerificationTask = nil
                        }
                    }
                    self.noteVpioTelemetryIfNeeded()
                    let previousAec = self.diagnostics.aecActive
                    self.syncAudioConfig()
                    let currentAec = self.diagnostics.aecActive
                    let needsServerResync = currentAec != self.lastSentAecActiveToServer
                    if currentAec != previousAec || needsServerResync {
                        let shouldSend = self.handshakeBuffer.isReady()
                        let didSend = shouldSend && needsServerResync
                        if didSend {
                            self.ws.send(
                                .ambientUpdate(
                                    ambientNoisy: self.diagnostics.isAmbientNoisy,
                                    aecActive: currentAec,
                                    outputIsolated: self.sessionConnection.isIsolatedEarbudRoute
                                )
                            )
                            self.lastSentAecActiveToServer = currentAec
                        }
                        let vpio = self.audioEngine.isVoiceProcessingActive
                        let aecStateKey = (vpio: vpio, aecActive: currentAec, resent: didSend)
                        let shouldLogAecState: Bool = {
                            guard let previous = self.lastLoggedAecStateKey else { return true }
                            return previous != aecStateKey
                        }()
                        if shouldLogAecState {
                            self.lastLoggedAecStateKey = aecStateKey
                            KhuuUsageTelemetry.logAecState(
                                vpio: vpio,
                                aecActive: currentAec,
                                resent: didSend,
                                sid: self.sessionTelemetrySid
                            )
                        }
                    }
                }
            }
        )
        audioEngineLease = audioEngine.acquireOwnership(.conversation, callbacks: callbacks)
    }

    /// Releases the shared engine callback slots so another screen can take ownership safely.
    public func releaseAudioEngineOwnership() {
        audioCallbackEpoch.withLock { $0 &+= 1 }
        guard let lease = audioEngineLease else { return }
        audioEngineLease = nil
        audioEngine.releaseOwnership(lease)
    }

    // MARK: - Internal Wiring & Event Handlers

    private func wireCallbacks(wireAudioRouteCallbacks: Bool) {
        let epochLock = wsCallbackEpoch
        let readySeqLock = readyEventSeq
        let socket = ws
        let stream = inboundStream
        inboundConsumerTask?.cancel()
        inboundConsumerTask = Task { @MainActor [weak self] in
            for await event in stream {
                guard let self, !Task.isCancelled else { break }
                switch event {
                case .frame(let frame, let audioFastEnqueued, let epoch):
                    guard self.wsCallbackEpoch.withLock({ $0 }) == epoch else { continue }
                    self.handleServerFrame(frame, audioFastEnqueued: audioFastEnqueued)
                case .binaryAudio(
                    let turnId,
                    let targetLang,
                    let pcmByteCount,
                    let sampleRate,
                    let fallbackPCM,
                    let audioFastEnqueued,
                    let epoch,
                    let sessionGeneration
                ):
                    guard self.wsCallbackEpoch.withLock({ $0 }) == epoch,
                          self.sessionGeneration == sessionGeneration,
                          self.liveMode != nil,
                          self.liveState != .idle else { continue }
                    self.handleBinaryAudioFrame(
                        turnId: turnId,
                        targetLang: targetLang,
                        pcmByteCount: pcmByteCount,
                        sampleRate: sampleRate,
                        fallbackPCM: fallbackPCM,
                        audioFastEnqueued: audioFastEnqueued
                    )
                }
            }
        }
        installBinaryAudioCallback(expectedSessionGeneration: sessionGeneration)
        ws.onRttMeasured = { [weak self] rttMs in
            let capturedEpoch = epochLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch,
                      self.liveMode != nil else { return }
                self.diagnostics.wsRttMs = rttMs
            }
        }
        ws.onReconnecting = { [weak self] attempt in
            let capturedEpoch = epochLock.withLock { $0 }
            let capturedAttemptID = socket.currentSocketAttemptID
            let capturedReadySeq = readySeqLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch,
                      self.readyEventSeq.withLock({ $0 }) == capturedReadySeq else { return }
                if capturedAttemptID != 0,
                   (self.ws.currentSocketAttemptID != capturedAttemptID
                    || self.lastReadySocketAttemptID == capturedAttemptID) {
                    return
                }
                guard self.isAutoLiveActive else { return }
                updateLiveState(.reconnecting)
                self.sessionConnection.resetStreamWatchdog()
                self.isStreamStalled = false
                self.diagnostics.isStreamStalled = false
                self.diagnostics.reconnectAttempts = attempt
                self.diagnostics.wsReconnectCount += 1
                self.connectAttemptStartedAtUptimeMs = self.telemetryNowMs()
                self.turnBuffer.clear()
                self.activeTurns = []
                self.transcriptStage.resetTurnSignatures()
                self.lastTurnCommitMonotonicMs = nil
                self.wasGateOpenLastFrame = false
                // A new server bridge restarts turn ids at 1 and sends a fresh `ready`:
                // re-arm pre-ready buffering, drop stale playback-progress tracking and
                // old captured TTS audio keyed by reused turn ids, and clear the old
                // session's echo-leak latch.
                self.handshakeBuffer.reset(mode: "auto-reconnect")
                self.playbackProgressTask?.cancel()
                self.playbackProgressTask = nil
                self.playbackProgressTracker.reset()
                self.pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
                self.turnTargetLangById.removeAll(keepingCapacity: false)
                self.activePlaybackTargetLang = nil
                self.audioEngine.flushLivePlayback()
                self.audioEngine.clearCapturedTurnAudio()
                self.sessionConnection.resetRuntimeEchoLeakState()
                self.clearCompletedOrRejectedTurnIds()
                self.guardrailRejectedReasonByTurnId.removeAll(keepingCapacity: true)
                self.refreshInboundAudioGate(resetTurnState: true)
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if attempt == 1, nowMs - self.lastConnectionWarningHapticAtMs >= 20_000 {
                    self.lastConnectionWarningHapticAtMs = nowMs
                    self.haptics?.play(.connectionWarning)
                }
                self.syncCarPlaySurfaces(immediate: true)
            }
        }
        ws.onDisconnected = { [weak self] reason in
            let capturedEpoch = epochLock.withLock { $0 }
            let capturedAttemptID = socket.currentSocketAttemptID
            let capturedReadySeq = readySeqLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch,
                      self.readyEventSeq.withLock({ $0 }) == capturedReadySeq else { return }
                // Drop only if a newer socket attempt already superseded this one.
                // Do NOT reject when lastReadySocketAttemptID == capturedAttemptID:
                // a previously-ready socket can legitimately disconnect terminally.
                if capturedAttemptID != 0, self.ws.currentSocketAttemptID != capturedAttemptID {
                    return
                }
                self.handleSocketDisconnected(reason: reason)
            }
        }
        ws.onRecoveryStateChange = { [weak self] snapshot in
            let capturedEpoch = epochLock.withLock { $0 }
            let capturedAttemptID = socket.currentSocketAttemptID
            let capturedReadySeq = readySeqLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch,
                      self.readyEventSeq.withLock({ $0 }) == capturedReadySeq else { return }
                // Drop only if a newer socket attempt already superseded this one.
                // Terminal/offline recovery snapshots on a previously-ready attempt
                // must still be delivered.
                if capturedAttemptID != 0, self.ws.currentSocketAttemptID != capturedAttemptID {
                    return
                }
                let isSupervisedAutoRetry = self.liveMode == "auto" && (
                    snapshot.phase == .offline
                        || (snapshot.phase == .degraded && snapshot.isRetryableDegraded)
                )
                if isSupervisedAutoRetry {
                    // Auto Live keeps its session alive across offline/retry-exhausted drops so
                    // network return or the bounded retry loop can resume capture instead of
                    // forcing a manual tap on Live.
                    self.sessionConnection.lastRecoveryPhase = snapshot.phase
                    self.sessionConnection.lastRecoveryMessage = snapshot.message
                    self.updateLiveState(.reconnecting)
                    self.isStreamStalled = false
                    self.diagnostics.isStreamStalled = false
                    self.refreshInboundAudioGate()
                    return
                }
                self.sessionConnection.applyRecoverySnapshot(snapshot)
                self.refreshInboundAudioGate()
            }
        }
        let optionsSnapshot = sessionConnection.sessionOptionsSnapshot
        ws.optionsProvider = {
            optionsSnapshot.withLock { $0 }
        }

        bindAudioEngineCallbacks()

        if wireAudioRouteCallbacks {
            audioRoute.onRouteDidChange = { [weak self] in
                self?.handleAudioRouteDidChange()
            }
            audioRoute.onAutoCarProfileChanged = { [weak self] connected, portName in
                self?.handleAutoCarProfileChanged(connected: connected, portName: portName)
            }
            audioRoute.onHardwareMuteChanged = { [weak self] muted in
                self?.setMicMuted(muted)
            }
            audioRoute.onInterruptionChanged = { [weak self] began, shouldResume in
                self?.handleAudioInterruption(began: began, shouldResume: shouldResume)
            }
            audioRoute.onMediaServicesReset = { [weak self] in
                self?.handleMediaServicesReset()
            }
        }
    }

    internal nonisolated static func isWatchdogConfirmedSpeechFrame(
        _ event: CaptureFrameEvent,
        neuralVadEnabled: Bool
    ) -> Bool {
        guard event.isActiveSpeech && !event.shielded else { return false }
        if neuralVadEnabled
            && event.rejectedNoiseConfidence >= 0.55
            && event.speechConfidence < 0.35 {
            return false
        }
        // Cap the noise-floor-derived watchdog RMS threshold at LiveSpeechGate's
        // non-whisper idle ceiling (0.026) so genuine speech in loud rooms still
        // arms the deaf-ASR watchdog even when neural VAD is disabled or quiet.
        let floorThreshold = max(0.008, min(event.noiseFloor * 2.2, 0.026))
        return event.frameRms >= floorThreshold
            || (neuralVadEnabled && event.speechConfidence >= 0.45 && event.frameRms >= 0.003)
    }

    private nonisolated func handleCaptureFrameFromAudioThread(
        _ event: CaptureFrameEvent,
        callbackEpoch: UInt64
    ) {
        if !event.framesPCM16.isEmpty {
            let toSendPCM16 = handshakeBuffer.acceptCapturedPCM16Frames(event.framesPCM16)
            let telemetryFrames = event.frameTelemetry
            let isTelemetryAligned = toSendPCM16.count == event.framesPCM16.count
            for (index, chunk) in toSendPCM16.enumerated() {
                if isTelemetryAligned, index < telemetryFrames.count {
                    let telemetry = telemetryFrames[index]
                    ws.sendAudioPCM16(
                        chunk,
                        telemetry: Kpa2FrameTelemetry(
                            sileroSpeechProb: telemetry.sileroSpeechProb,
                            levelerGainDb: telemetry.levelerGainDb,
                            isPlaybackActive: telemetry.isPlaybackActive,
                            isVpioConverged: telemetry.isVpioConverged,
                            isImpulseClamped: telemetry.isImpulseClamped
                        )
                    )
                } else {
                    ws.sendAudioPCM16(chunk, telemetry: nil)
                }
            }
        } else if !event.framesBase64.isEmpty {
            let toSend = handshakeBuffer.acceptCapturedFrames(event.framesBase64)
            for chunk in toSend {
                ws.send(.audio(base64Pcm: chunk))
            }
        }
        // Record every 20 ms capture frame off the MainActor so capture telemetry reflects
        // the true 50 fps stream rather than the ~10 fps UI-throttled subset.
        sessionConnection.recordCaptureFrameTelemetry(event)
        let neuralVadOn = neuralVadEnabledForWatchdog.withLock { $0 }
        if Self.isWatchdogConfirmedSpeechFrame(event, neuralVadEnabled: neuralVadOn) {
            recordConfirmedSpeechFrameForWatchdog()
        }
        guard event.shouldUpdateUI else { return }
        Task { @MainActor [weak self] in
            guard let self,
                  self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch,
                  self.liveMode != nil else { return }
            self.updateAudioLevel(event.levelNormalized)
            self.updateVoiceDetected(event.gateOpen && !event.shielded)
            self.syncFrameDiagnostics(event, recordTelemetry: false)

            if event.gateOpen && !self.wasGateOpenLastFrame && self.liveMode == "auto" && !self.isMicMuted,
               (self.liveState == .listening || self.liveState == .speaking) {
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if nowMs - self.lastSpeechGateHapticAtMs >= 1_500 {
                    self.lastSpeechGateHapticAtMs = nowMs
                    self.haptics?.play(.speechGateOpened)
                }
            }
            self.wasGateOpenLastFrame = event.gateOpen

            let handshakeReady = self.handshakeBuffer.isReady()
            if event.gateOpen {
                self.lastFrameSpeechAtMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if self.liveMode == "auto" && !self.isMicMuted && handshakeReady &&
                    (self.liveState == .listening || self.liveState == .speaking || self.liveState == .translating) {
                    self.updateLiveState(.speaking)
                }
            } else if self.liveMode == "auto" && !self.isMicMuted && handshakeReady &&
                        self.liveState == .speaking {
                self.updateLiveState(
                    self.turnBuffer.hasAnyOutput || self.isPlayingLiveAudio ? .translating : .listening
                )
            }
        }
    }

    /// Coalesces confirmed-speech capture frames from the audio thread and feeds them to
    /// the Auto Live deaf-ASR watchdog on the MainActor without per-frame task churn.
    private nonisolated func recordConfirmedSpeechFrameForWatchdog() {
        let frameNowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let callbackEpoch = audioCallbackEpoch.withLock { $0 }
        let shouldSchedule = pendingConfirmedSpeechFrames.withLock { state -> Bool in
            if state.epoch != callbackEpoch {
                state = PendingConfirmedSpeechFrames(epoch: callbackEpoch)
            }
            if state.firstFrameAtMs == nil {
                state.firstFrameAtMs = frameNowMs
            }
            state.lastFrameAtMs = frameNowMs
            state.frames += 1
            if state.flushScheduled { return false }
            state.flushScheduled = true
            return true
        }
        guard shouldSchedule else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            let epochMatches = self.audioCallbackEpoch.withLock({ $0 }) == callbackEpoch
            guard epochMatches else {
                // Only clear pending state if it still belongs to the stale epoch so
                // frames queued for a restarted session are never clobbered.
                self.pendingConfirmedSpeechFrames.withLock { state in
                    if state.epoch == callbackEpoch {
                        state = PendingConfirmedSpeechFrames()
                    }
                }
                return
            }
            self.pendingConfirmedSpeechFrames.withLock { state in
                if state.epoch == callbackEpoch {
                    state.flushScheduled = false
                }
            }
            self.flushPendingConfirmedSpeechIfEligible()
        }
    }

    private func flushPendingConfirmedSpeechIfEligible() {
        let pending = pendingConfirmedSpeechFrames.withLock { state -> (frames: Int, firstFrameAtMs: Double?, lastFrameAtMs: Double?) in
            guard state.frames > 0 else { return (0, state.firstFrameAtMs, state.lastFrameAtMs) }
            let snapshot = (state.frames, state.firstFrameAtMs, state.lastFrameAtMs)
            state.frames = 0
            state.firstFrameAtMs = nil
            state.lastFrameAtMs = nil
            return snapshot
        }
        guard pending.frames > 0,
              self.liveMode == "auto",
              !self.isMicMuted,
              self.handshakeBuffer.isReady() else { return }
        let fallbackNowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let startedAtMs = pending.firstFrameAtMs ?? fallbackNowMs
        let endedAtMs = max(startedAtMs, pending.lastFrameAtMs ?? startedAtMs)
        if pending.frames == 1 {
            sessionConnection.noteConfirmedSpeechFrame(durationMs: 20, nowMs: endedAtMs)
            return
        }
        let stepMs = (endedAtMs - startedAtMs) / Double(pending.frames - 1)
        for index in 0..<pending.frames {
            let frameMs = index == pending.frames - 1
                ? endedAtMs
                : (startedAtMs + Double(index) * stepMs)
            sessionConnection.noteConfirmedSpeechFrame(durationMs: 20, nowMs: frameMs)
        }
    }

    private func handleTranscriptCleared() {
        var clearedTurnIds = Set(turnTargetLangById.keys)
        clearedTurnIds.formUnion(playbackProgressTracker.pendingTurnIds)
        if !clearedTurnIds.isEmpty {
            InboundAudioFastPath.blockTurns(Array(clearedTurnIds), gate: inboundAudioGate)
            for turnId in clearedTurnIds {
                markTurnCompletedOrRejected(turnId, explicit: true)
            }
        }
        playbackProgressTask?.cancel()
        playbackProgressTask = nil
        playbackProgressTracker.reset()
        activePlaybackTargetLang = nil
        turnTargetLangById.removeAll(keepingCapacity: false)
        if liveMode == "auto",
           isPlayingLiveAudio || audioEngine.hasPendingLivePlayback || !clearedTurnIds.isEmpty || liveState == .translating {
            audioEngine.flushLivePlayback()
            isPlayingLiveAudio = false
            ws.send(.cancelPlayback(turnId: nil))
        }
        if liveMode == "auto",
           liveState == .translating,
           !isPlayingLiveAudio,
           !turnBuffer.hasAnyOutput,
           activeTurns.isEmpty {
            updateLiveState(isMicMuted ? .muted : .listening)
        }
    }

    private func scheduleAutoLiveCaptureHealRetryIfNeeded() {
        guard captureHealRetryTask == nil,
              isAutoLiveActive,
              !isAutoLivePausedForOffline,
              !sessionConnection.isInterrupted,
              !isMicMuted,
              !audioEngine.isCapturing else { return }
        let epoch = sessionGeneration
        if captureHealRetryGeneration != epoch {
            captureHealRetryGeneration = epoch
            captureHealRetryCount = 0
        }
        guard captureHealRetryCount < 2 else { return }
        captureHealRetryCount += 1
        captureHealRetryTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(1.0))
            } catch {
                return
            }
            guard !Task.isCancelled, let self, self.sessionGeneration == epoch else { return }
            self.captureHealRetryTask = nil
            guard self.isAutoLiveActive,
                  !self.isAutoLivePausedForOffline,
                  !self.sessionConnection.isInterrupted,
                  !self.isMicMuted else { return }
            self.sessionConnection.healAutoLiveCaptureIfNeeded()
            if self.audioEngine.isCapturing {
                // Capture started/healed: reset the bounded budget for future episodes.
                self.captureHealRetryCount = 0
            } else {
                self.scheduleAutoLiveCaptureHealRetryIfNeeded()
            }
        }
    }

    private func isTurnCompleteEmpty(turnId: Int) -> Bool {
        let snapshot: LiveTurnSnapshot?
        if turnId > 0 {
            snapshot = turnBuffer.getTurn(turnId)
        } else if let defaultTurn = turnBuffer.getTurn(0) {
            snapshot = defaultTurn
        } else {
            let active = turnBuffer.getActiveTurns()
            snapshot = active.count == 1 ? active.first : nil
        }
        guard let snapshot else { return true }
        let original = (snapshot.input + (snapshot.provisionalInput ?? ""))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let translated = snapshot.output.trimmingCharacters(in: .whitespacesAndNewlines)
        return original.isEmpty && translated.isEmpty
    }

    private func handleServerFrame(_ frame: ServerLiveFrame, audioFastEnqueued: Bool = false) {
        guard liveMode != nil else { return }
        // Application-layer pong frames prove only the socket is alive; they must not mask
        // an upstream translation stall or flicker the reconnect watchdog banner.
        if case .pong = frame {
            guard liveState != .idle else { return }
            sessionConnection.noteSocketInbound()
            return
        }
        if liveState == .idle {
            // A terminal recovery snapshot may already have cleared a wedged
            // connecting/reconnecting state; still surface fatal server errors.
            if case .error(let message, let fatal) = frame {
                errorMessage = message
                if fatal {
                    stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "error")
                }
            }
            return
        }
        switch frame {
        case .ready, .inputTranscript, .outputTranscript, .audio, .bargeIn:
            // Genuine speech/translation-progress frames reset the translation-stall clock.
            sessionConnection.noteServerFrameReceived()
            pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
        case .turnComplete(_, let turnId, _, _, _, _, _, _, _, _, _, _, _, _, _):
            if isTurnCompleteEmpty(turnId: turnId) {
                // Empty turnComplete is control traffic only and must not reset the
                // deaf-ASR/unanswered-speech watchdog clock.
                sessionConnection.noteControlFrameReceived()
            } else {
                sessionConnection.noteServerFrameReceived()
                pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
            }
        case .guardrailEvent:
            // A guardrail verdict is control traffic; never mask a translation stall.
            sessionConnection.noteControlFrameReceived()
        case .pong, .health, .devTelemetry, .devConfigAck, .gatheringSpeaker, .turnProgress, .error, .unknown:
            // Socket/control traffic proves only socket liveness; never mask an upstream stall.
            sessionConnection.noteSocketInbound()
        }

        switch frame {
        case .ready(let model, let liveModel, _, let sttRegion, let engine, let engineSubMode, _, _, _, _, _, _, let liveStt):
            // Record readiness immediately so any async reconnect/disconnect callback
            // captured before this `.ready` is dropped when its MainActor task runs.
            readyEventSeq.withLock { $0 &+= 1 }
            lastReadySocketAttemptID = ws.currentSocketAttemptID
            diagnostics.sessionModel = model
            if let liveStt {
                diagnostics.sttBackend = liveStt.rawValue
            } else if model.hasPrefix("gemini-transcribe-live-1+") {
                diagnostics.sttBackend = LiveSttBackend.geminiTranscribeLive1.rawValue
            } else if model.hasPrefix("soniox-stt-rt-v6+") {
                diagnostics.sttBackend = LiveSttBackend.sonioxSttRtV6.rawValue
            } else {
                diagnostics.sttBackend = nil
            }
            diagnostics.sttRegion = sttRegion
            diagnostics.activeEngine = engine ?? liveModel?.rawValue
            diagnostics.engineSubMode = engineSubMode
            diagnostics.reconnectAttempts = 0
            let activeEngine = diagnostics.activeEngine ?? ""
            diagnostics.agentTextActive = activeEngine == "soniox_sts_v6"
                || activeEngine == "soniox_gemini_polish"
                || activeEngine == "soniox-direct"
                || activeEngine == "gemini_live_translate"
            syncAudioConfig()
            inboundAudioGate.withLock { state in
                state.blockedTurnIds.removeAll(keepingCapacity: true)
                state.turnTargetLang.removeAll(keepingCapacity: true)
                state.turnTargetOrder.removeAll(keepingCapacity: true)
            }
            clearCompletedOrRejectedTurnIds()
            guardrailRejectedReasonByTurnId.removeAll(keepingCapacity: true)
            cancelOfflineRetryTask()
            if isAutoLivePausedForOffline {
                let blockedByInterruption = sessionConnection.isInterrupted
                    || sessionConnection.capturePausedByInterruption
                if blockedByInterruption {
                    // Phone-call interruption owns capture/mute; clear the offline pause flag
                    // so interruption-end/route healing can resume once the call ends.
                    isAutoLivePausedForOffline = false
                } else if isMicMuted {
                    // Respect the user's mute choice: never unmute or start capture here.
                    audioEngine.setMuted(true)
                    isAutoLivePausedForOffline = false
                } else if audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) {
                    isAutoLivePausedForOffline = false
                    audioEngine.setMuted(false)
                    audioEngine.startCapture(clearManualBuffer: false)
                    noteCaptureStartedIfNeeded()
                } else {
                    // Socket is `.ready` (no longer offline); clear the offline pause flag
                    // and schedule bounded capture healing so a transient audio-route busy
                    // conflict recovers automatically instead of deadlocking capture heal.
                    isAutoLivePausedForOffline = false
                    errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to resume."
                    scheduleAutoLiveCaptureHealRetryIfNeeded()
                }
            } else if liveMode == "auto",
                      !isMicMuted,
                      !isInterrupted,
                      !capturePausedByInterruption,
                      !audioEngine.isCaptureRequestedOrActive {
                // Capture stopped silently (async activation failure or route/VPIO rollback)
                // while Auto Live stayed active. Heal it so "Listening" is never dead capture.
                _ = audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField)
                if audioRoute.isSessionActive {
                    audioEngine.startCapture(clearManualBuffer: false)
                    noteCaptureStartedIfNeeded()
                }
            }
            refreshInboundAudioGate()
            if liveMode == "auto" {
                updateLiveState(isMicMuted ? .muted : .listening)
                handshakeBuffer.markReadyAndDrainPayloads(
                    deliverControl: {},
                    sendAudioBase64: { [weak self] chunks in
                        guard let self else { return }
                        for chunk in chunks {
                            self.ws.send(.audio(base64Pcm: chunk))
                        }
                    },
                    sendAudioPCM16: { [weak self] chunks in
                        guard let self else { return }
                        for chunk in chunks {
                            self.ws.sendAudioPCM16(chunk)
                        }
                    }
                )
                syncCarPlaySurfaces(immediate: true)
            } else if liveMode == "manual" {
                handshakeBuffer.markReadyAndDrainPayloads(
                    deliverControl: { [weak self] in
                        self?.ws.send(.activityStart)
                    },
                    sendAudioBase64: { [weak self] chunks in
                        guard let self else { return }
                        for chunk in chunks {
                            self.ws.send(.audio(base64Pcm: chunk))
                        }
                    },
                    sendAudioPCM16: { [weak self] chunks in
                        guard let self else { return }
                        for chunk in chunks {
                            self.ws.sendAudioPCM16(chunk)
                        }
                    }
                )
            }
            if liveMode != nil {
                ws.send(
                    .ambientUpdate(
                        ambientNoisy: diagnostics.isAmbientNoisy,
                        aecActive: diagnostics.aecActive,
                        outputIsolated: sessionConnection.isIsolatedEarbudRoute
                    )
                )
                lastSentAecActiveToServer = diagnostics.aecActive
                let handshakeBaselineMs = connectAttemptStartedAtUptimeMs > 0
                    ? connectAttemptStartedAtUptimeMs
                    : sessionStartedAtUptimeMs
                let handshakeMs = handshakeBaselineMs > 0
                    ? Int(max(0, telemetryNowMs() - handshakeBaselineMs).rounded())
                    : -1
                lastSessionReadyHandshakeMsForTesting = handshakeMs
                if let serverSid = ws.currentSessionId, !serverSid.isEmpty {
                    sessionTelemetrySid = serverSid
                }
                KhuuUsageTelemetry.logSessionReady(
                    mode: liveMode ?? "unknown",
                    handshakeMs: handshakeMs,
                    sttRegion: sttRegion ?? "unknown",
                    engine: diagnostics.activeEngine ?? "unknown",
                    vpio: audioEngine.isVoiceProcessingActive,
                    aecSent: true,
                    sid: sessionTelemetrySid
                )
            }

        case .inputTranscript(
            let text, let turnId, let sourceLang, let targetLang, let provisional,
            let avgConf, let spans, let wpm, _,
            let spkId, let spkLabel, let spkColor, let spkVoice,
            let turnSeq, let segmentId
        ):
            if turnId > 0 && isTurnCompletedOrRejected(turnId) { return }
            let hasInputMeta =
                avgConf != nil ||
                spans != nil ||
                wpm != nil ||
                spkId != nil ||
                spkLabel != nil ||
                spkColor != nil ||
                spkVoice != nil
            if text.isEmpty && !provisional && !hasInputMeta { return }
            if !text.isEmpty {
                noteTurnTelemetryInput(turnId: turnId, atMs: telemetryNowMs())
            }
            if !provisional && !text.isEmpty {
                lastTurnCommitMonotonicMs = ProcessInfo.processInfo.systemUptime * 1000.0
            }
            if provisional {
                turnBuffer.setProvisionalInput(
                    turnId: turnId,
                    text: text,
                    sourceLang: sourceLang,
                    targetLang: targetLang
                )
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   isPlayingLiveAudio || audioEngine.hasPendingLivePlayback {
                    audioEngine.notifyProvisionalUserSpeechFromServer()
                }
            } else if !text.isEmpty {
                turnBuffer.appendInput(
                    text: text,
                    turnId: turnId,
                    sourceLang: sourceLang,
                    targetLang: targetLang
                )
            }
            if hasInputMeta {
                turnBuffer.setInputMetadata(
                    turnId: turnId,
                    meta: LiveTurnInputMetadata(
                        avgConfidence: avgConf,
                        uncertainSpans: spans,
                        speakingRateWpm: wpm,
                        speakerId: spkId,
                        speakerLabel: spkLabel,
                        speakerColorIndex: spkColor,
                        speakerVoiceStatus: spkVoice
                    )
                )
            }
            if turnSeq != nil || segmentId != nil {
                turnBuffer.setTurnIdentity(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId)
            }
            if let wpm { diagnostics.speakingRateWpm = wpm }
            activeTurns = turnBuffer.getActiveTurns()
            if isAutoLiveActive {
                syncCarPlaySurfaces(immediate: false)
            }

        case .outputTranscript(
            let text, let turnId, let sourceLang, let targetLang,
            let turnSeq, let segmentId, let replaceText
        ):
            let existingSnapshot = turnBuffer.getTurn(turnId)
            let sourceForGuardrail = existingSnapshot?.input ?? ""
            let replacementIsClean: Bool = {
                guard let replaceText else { return false }
                let trimmedReplacement = replaceText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedReplacement.isEmpty else { return false }
                let replacementDeloop = LiveTranscriptLogic.deloopTranscript(
                    trimmedReplacement,
                    sourceText: sourceForGuardrail
                )
                if replacementDeloop.hadLoop || replacementDeloop.droppedEntirely { return false }
                let reason = TranslationGuardrail.evaluate(
                    sourceText: sourceForGuardrail,
                    outputText: trimmedReplacement,
                    targetLang: targetLang?.rawValue ?? existingSnapshot?.targetLang?.rawValue ?? ""
                ).reason
                return reason != .repetitionLoop
            }()
            if isTurnCompletedOrRejected(turnId) {
                guard replaceText != nil,
                      replacementIsClean,
                      !isTurnExplicitlyBlocked(turnId) else { return }
            }
            if !text.isEmpty || replaceText?.isEmpty == false {
                noteTurnTelemetryOutput(turnId: turnId, atMs: telemetryNowMs())
            }
            // If a REST fallback is already in flight, let the late WS stream win and cancel it.
            // Otherwise keep the manual fallback timer and hard-deadline watchdog armed so
            // partial output alone can never leave the turn stuck.
            if liveMode == "manual" && (isManualFallbackInFlight || pendingManualFallback != nil) {
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
                pendingManualFallback = nil
            }
            if settings.autoPlayAudio,
               !isInterrupted,
               !(diagnostics.aecActive || sessionConnection.isIsolatedEarbudRoute) {
                audioEngine.setModelResponding(true, turnId: turnId)
            } else if settings.autoPlayAudio,
                      !isInterrupted,
                      (!text.isEmpty || replaceText?.isEmpty == false) {
                audioEngine.noteModelProgress()
            }
            let engineId = diagnostics.activeEngine ?? ""
            let isFinalToken = engineId == "soniox_sts_v6"
                || engineId == "soniox_gemini_polish"
                || engineId == "soniox-direct"
                || engineId.isEmpty
            if let replaceText, !replaceText.isEmpty {
                // Backend polish replaced directText with the exact spoken text; atomically
                // resync the buffered caption + playback-progress echo text.
                let updated = turnBuffer.replaceOutput(
                    text: replaceText,
                    turnId: turnId,
                    sourceLang: sourceLang,
                    targetLang: targetLang
                )
                if turnSeq != nil || segmentId != nil {
                    turnBuffer.setTurnIdentity(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId)
                }
                playbackProgressTracker.updateText(turnId: turnId, text: updated.output)
                activeTurns = turnBuffer.getActiveTurns()
            } else {
                let updated = turnBuffer.appendOutput(
                    text: text,
                    turnId: turnId,
                    sourceLang: sourceLang,
                    targetLang: targetLang,
                    isFinal: isFinalToken
                )
                if turnSeq != nil || segmentId != nil {
                    turnBuffer.setTurnIdentity(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId)
                }
                playbackProgressTracker.updateText(turnId: turnId, text: updated.output)
                if isFinalToken {
                    activeTurns = turnBuffer.getActiveTurns()
                } else {
                    scheduleVolatileCaptionFlush()
                }
            }
            applyRepetitionLoopDefenseIfNeeded(
                turnId: turnId,
                targetLang: targetLang,
                isFinal: isFinalToken
            )
            if diagnostics.firstAudioLatencyMs == nil {
                if let committedAt = lastTurnCommitMonotonicMs {
                    let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                    diagnostics.firstAudioLatencyMs = max(0, nowMs - committedAt)
                }
            }
            if liveMode == "auto" && !isMicMuted && (liveState != .speaking || !isVoiceDetected) {
                updateLiveState(.translating)
            }
            if isAutoLiveActive {
                syncCarPlaySurfaces(immediate: false)
            }

        case .audio(let base64Pcm24k, let turnId, let targetLang):
            if isTurnCompletedOrRejected(turnId) { return }
            if !base64Pcm24k.isEmpty {
                noteTurnTelemetryAudio(turnId: turnId, atMs: telemetryNowMs())
            }
            if settings.autoPlayAudio && !base64Pcm24k.isEmpty && !isInterrupted {
                let blocked = inboundAudioGate.withLock { $0.blockedTurnIds.contains(turnId) }
                if !blocked {
                    if !audioFastEnqueued {
                        audioEngine.setModelResponding(true, turnId: turnId)
                    }
                    let resolvedTarget = targetLang ?? turnBuffer.getTurn(turnId)?.targetLang
                    noteLivePlaybackChunk(turnId: turnId, base64Pcm24k: base64Pcm24k, targetLang: resolvedTarget)
                    if !audioFastEnqueued {
                        let bus = resolveDualRouteBus(for: resolvedTarget)
                        audioEngine.enqueueLivePCM24k(base64: base64Pcm24k, turnId: turnId, bus: bus)
                    }
                }
            }

        case .turnProgress(let turnId):
            audioEngine.noteModelProgress()
            turnBuffer.touchTurn(turnId)

        case .turnComplete(
            let empty, let turnId, let sourceLang, let targetLang, _,
            let avgConf, let spans, _, let spkId, let spkLabel, let spkColor, let spkVoice, let telemetry,
            let turnSeq, let segmentId
        ):
            let wasExplicitlyRejected = turnId > 0 && isTurnCompletedOrRejected(turnId)
            let rejectedDropReason = guardrailRejectedReasonByTurnId.removeValue(forKey: turnId)
            markTurnCompletedOrRejected(turnId)
            turnTargetLangById.removeValue(forKey: turnId)
            beginTurnTelemetryIfNeeded(turnId: turnId)
            lastTurnCommitMonotonicMs = nil
            let loneAutoBufferedTurn = liveMode == "auto"
                && turnId == 0
                && turnBuffer.getActiveTurns().count == 1
            let completed = turnBuffer.completeTurnOrDrain(
                turnId: turnId,
                drainWhenMissing: liveMode == "manual" || loneAutoBufferedTurn
            )
            let progressTurnId = turnId > 0 ? turnId : completed.turnId
            if turnId == 0, completed.turnId > 0 {
                // A missing-ID completion drained a real buffered turn; fence that turn id
                // so late frames cannot resurrect it as a ghost turn.
                markTurnCompletedOrRejected(completed.turnId)
                turnTargetLangById.removeValue(forKey: completed.turnId)
            }
            // Populate final playback-progress text BEFORE completing the stream so the
            // terminal `audioEnded: true` update carries the full output caption.
            playbackProgressTracker.updateText(turnId: progressTurnId, text: completed.output)
            let hadRecordedLiveAudio = progressTurnId > 0
                && playbackProgressTracker.pendingTurnIds.contains(progressTurnId)
            if let terminalUpdate = playbackProgressTracker.markStreamCompleted(
                turnId: progressTurnId,
                nowMs: ProcessInfo.processInfo.systemUptime * 1000.0
            ) {
                sendPlaybackProgressUpdates([terminalUpdate])
            } else if hadRecordedLiveAudio {
                // Audio chunks (JSON or binary TTS) were already recorded for this turn:
                // the engine's audioQueue may still be scheduling them asynchronously.
                // Never force-finalize with playedMs=0 ahead of playback; let the
                // tracker's bounded streamCompletedPlaybackGraceMs finalize unplayed turns.
                ensurePlaybackProgressLoopRunning(emitImmediateTick: false)
            } else if !isPlayingLiveAudio && !audioEngine.hasPendingLivePlayback,
                      let forcedUpdate = playbackProgressTracker.forceFinalize(turnId: progressTurnId) {
                // No active/queued playback can ever drain this turn: always close the
                // backend agent_text segment with a terminal audioEnded update.
                sendPlaybackProgressUpdates([forcedUpdate])
            }
            audioEngine.notifyTurnCompleted(turnId: progressTurnId)
            transcriptStage.cancelVolatileCaptionFlush()
            let capturedPcm = audioEngine.takeCapturedTurnPCM24k(turnId: progressTurnId)
            if let telemetry {
                diagnostics.latestTurnTelemetry = telemetry
                if let count = telemetry.guardrailRejectCount {
                    diagnostics.guardrailRejectCount = max(diagnostics.guardrailRejectCount, count)
                }
            }
            activeTurns = turnBuffer.getActiveTurns()

            let cleanIn = completed.input.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanOut = completed.output.trimmingCharacters(in: .whitespacesAndNewlines)
            var didAppendTurn = false
            var logSrcRaw = sourceLang?.rawValue ?? completed.sourceLang?.rawValue ?? "unknown"
            var logTgtRaw = targetLang?.rawValue ?? completed.targetLang?.rawValue ?? "unknown"
            if !empty && !wasExplicitlyRejected && !cleanOut.isEmpty {
                didAppendTurn = true
                let resolvedLangs = LiveTurnLanguageResolver.resolveLanguages(
                    input: cleanIn,
                    output: cleanOut,
                    hintSource: sourceLang ?? completed.sourceLang,
                    hintTarget: targetLang ?? completed.targetLang,
                    partner: partnerLangCode,
                    speaker: liveMode == "manual" ? activeManualSpeaker : nil
                )
                let src = resolvedLangs.source
                let tgt = resolvedLangs.target
                logSrcRaw = src.rawValue
                logTgtRaw = tgt.rawValue
                // When the completion frame names a different speaker, keep its
                // speaker tuple self-contained instead of inheriting stale label,
                // color, or voice status from the old buffered speaker.
                let completionSpeakerChanged = spkId != nil && spkId != completed.speakerId
                let resolvedSpeakerId = spkId ?? completed.speakerId
                let resolvedSpeakerLabel = completionSpeakerChanged
                    ? spkLabel
                    : (spkLabel ?? completed.speakerLabel)
                let resolvedSpeakerColor = completionSpeakerChanged
                    ? spkColor
                    : (spkColor ?? completed.speakerColorIndex)
                let resolvedSpeakerVoice = completionSpeakerChanged
                    ? spkVoice
                    : (spkVoice ?? completed.speakerVoiceStatus)
                let newTurn = ConversationTurn(
                    speaker: src,
                    sourceLang: src,
                    targetLang: tgt,
                    originalText: cleanIn,
                    translatedText: cleanOut,
                    phonetic: "",
                    alternatives: [],
                    tone: settings.defaultTone,
                    uncertainSpans: spans ?? completed.uncertainSpans,
                    avgConfidence: avgConf ?? completed.avgConfidence,
                    speakerId: resolvedSpeakerId,
                    speakerLabel: resolvedSpeakerLabel,
                    speakerColorIndex: resolvedSpeakerColor,
                    speakerVoiceStatus: resolvedSpeakerVoice,
                    isGatheringTurn: settings.gatheringMode ? true : nil,
                    turnSeq: turnSeq ?? completed.turnSeq,
                    segmentId: segmentId ?? completed.segmentId
                )
                let isNewTurn = appendTurn(newTurn)
                if isNewTurn {
                    holdFinalizedTurnBriefly()
                    enqueueBackgroundPhoneticEnrich(for: newTurn)
                    haptics?.play(.translationReceived)
                }
                if let capturedPcm, !capturedPcm.isEmpty, !cleanOut.isEmpty {
                    transcriptStage.cacheCapturedTurnAudio(
                        pcm: capturedPcm,
                        sourceLang: src,
                        targetLang: tgt,
                        translatedText: cleanOut
                    )
                }
            }

            let timing = consumeTurnTelemetryTiming(turnId: turnId)
            let turnNowMs = telemetryNowMs()
            let underruns = max(0, diagnostics.playbackUnderrunCount - timing.startUnderruns)
            emitTurnTelemetry(
                mode: liveMode ?? "unknown",
                turnId: turnId,
                src: logSrcRaw,
                tgt: logTgtRaw,
                inChars: cleanIn.count,
                outChars: cleanOut.count,
                empty: empty || !didAppendTurn,
                fallback: false,
                timing: timing,
                nowMs: turnNowMs,
                underruns: underruns,
                dropReason: telemetry?.dropReason ?? rejectedDropReason
            )
            if didAppendTurn {
                sessionTurnCount += 1
            }
            if empty || !didAppendTurn {
                sessionEmptyTurnCount += 1
            }

            if liveMode == "manual" {
                let expectedGen = sessionGeneration
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
                manualCompletionDeadlineTask?.cancel()
                manualCompletionDeadlineTask = nil
                if !didAppendTurn,
                   !isManualFallbackInFlight,
                   let speaker = activeManualSpeaker,
                   let wav = audioEngine.exportManualCaptureWavBase64() {
                    activeManualFallbackTask = Task { [weak self] in
                        await self?.runManualVoiceTurnFallback(speaker: speaker, wavBase64: wav, expectedGen: expectedGen)
                    }
                } else {
                    // Keep the translated TTS audio playing to completion after the turn commits.
                    stopLiveSession(flushPlayback: false, deactivateAudioSession: true, endReason: "manual_turn_complete")
                }
            } else if liveMode == "auto" {
                if isMicMuted {
                    updateLiveState(.muted)
                } else if isPlayingLiveAudio || turnBuffer.hasAnyOutput {
                    updateLiveState(.translating)
                } else {
                    updateLiveState(.listening)
                }
                syncCarPlaySurfaces(immediate: true)
            }

        case .bargeIn(let turnId, _, _):
            audioEngine.flushLivePlayback()
            audioEngine.setForcedHold(ms: 150)
            ws.send(.cancelPlayback(turnId: turnId))
            if let turnId {
                turnTargetLangById.removeValue(forKey: turnId)
            }
            turnBuffer.interruptTurn(turnId)
            if let turnId {
                if let ended = playbackProgressTracker.cancelTurn(
                    turnId: turnId,
                    includeUnstarted: true
                ) {
                    sendPlaybackProgressUpdates([ended])
                }
            } else {
                let endedAll = playbackProgressTracker.cancelAllTurns()
                if !endedAll.isEmpty {
                    sendPlaybackProgressUpdates(endedAll)
                }
            }
            activeTurns = turnBuffer.getActiveTurns()

        case .guardrailEvent(let turnId, let reason, _, let action, let targetLang, _):
            diagnostics.guardrailRejectCount += 1
            diagnostics.lastGuardrailReason = reason
            if action == "fallback" {
                // A rescue with polished/LLM audio for the same turnId. Pre-fallback
                // audio was already turn-scoped-cancelled on the WS fast path BEFORE
                // unblocking the gate so newly arriving rescue chunks cannot be wiped
                // by a late MainActor cancel.
                if let turnId {
                    InboundAudioFastPath.unblockTurns([turnId], gate: inboundAudioGate)
                    completedOrRejectedTurnIds.removeAll { $0 == turnId }
                    explicitlyBlockedTurnIds.removeAll { $0 == turnId }
                    guardrailRejectedReasonByTurnId.removeValue(forKey: turnId)
                    if let targetLang {
                        turnTargetLangById[turnId] = targetLang
                    }
                    if reason == "repetition_loop",
                       let snapshot = turnBuffer.getTurn(turnId),
                       !snapshot.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        let deloop = LiveTranscriptLogic.deloopTranscript(
                            snapshot.output,
                            sourceText: snapshot.input
                        )
                        let cleanedOutput = deloop.droppedEntirely ? "" : deloop.text
                        turnBuffer.replaceOutput(text: cleanedOutput, turnId: turnId)
                        playbackProgressTracker.updateText(turnId: turnId, text: cleanedOutput)
                        activeTurns = turnBuffer.getActiveTurns()
                    }
                }
                // Keep the buffered caption and playback progress so the replacement
                // can land cleanly; do NOT send cancelPlayback or global flush.
            } else if action == "rejected" {
                if let turnId {
                    if guardrailRejectedReasonByTurnId[turnId] == nil,
                       guardrailRejectedReasonByTurnId.count >= Self.maxGuardrailRejectedReasonEntries,
                       let evicted = guardrailRejectedReasonByTurnId.keys.first {
                        guardrailRejectedReasonByTurnId.removeValue(forKey: evicted)
                    }
                    guardrailRejectedReasonByTurnId[turnId] = "guardrail_\(reason)"
                    InboundAudioFastPath.blockTurns([turnId], gate: inboundAudioGate)
                    markTurnCompletedOrRejected(turnId, explicit: true)
                    turnTargetLangById.removeValue(forKey: turnId)
                    // Turn-scoped cancellation keeps sibling simultaneous turns playing.
                    audioEngine.cancelLivePlayback(turnId: turnId)
                    // Always clear modelResponding / echo-shield state for the rejected
                    // turn so half-duplex capture can never wedge.
                    audioEngine.notifyTurnCompleted(turnId: turnId)
                    ws.send(.cancelPlayback(turnId: turnId))
                }
                let resolvedTarget = targetLang ?? turnId.flatMap { turnBuffer.getTurn($0)?.targetLang }
                if turnId == nil {
                    // Broadcast guardrail rejection with no turn id must never wipe an
                    // unrelated latest caption or cancel another turn's playback.
                    let shouldFlushAndCancel = resolvedTarget == nil
                        || resolvedTarget == activePlaybackTargetLang
                    if shouldFlushAndCancel {
                        audioEngine.flushLivePlayback()
                        audioEngine.notifyTurnCompleted()
                        ws.send(.cancelPlayback(turnId: nil))
                    }
                }
                if let resolvedTarget {
                    if activePlaybackTargetLang == resolvedTarget {
                        activePlaybackTargetLang = nil
                    }
                } else {
                    activePlaybackTargetLang = nil
                }
                if let turnId {
                    turnBuffer.interruptTurn(turnId)
                    activeTurns = turnBuffer.getActiveTurns()
                    if let ended = playbackProgressTracker.cancelTurn(
                        turnId: turnId,
                        includeUnstarted: true
                    ) {
                        sendPlaybackProgressUpdates([ended])
                    }
                }
            }

        case .health(let event):
            KhuuUsageTelemetry.logHealthEvent(
                code: event.code.rawValue,
                severity: event.severity,
                sid: sessionTelemetrySid
            )
            sessionConnection.handleHealthEvent(event)
            noteCaptureStartedIfNeeded()

        case .devTelemetry(let telemetry):
            diagnostics.latestTurnTelemetry = telemetry

        case .devConfigAck(let pendingKeys, _):
            diagnostics.pendingServerRestartKeys = pendingKeys

        case .gatheringSpeaker(let profile):
            if let idx = gatheringSpeakers.firstIndex(where: { $0.speakerId == profile.speakerId }) {
                gatheringSpeakers[idx] = profile
            } else {
                gatheringSpeakers.append(profile)
            }

        case .error(let message, let fatal):
            errorMessage = message
            if fatal {
                stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "error")
            }

        case .pong, .unknown:
            break
        }
    }

    internal func evaluateStreamWatchdog(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0) {
        flushPendingConfirmedSpeechIfEligible()
        sessionConnection.evaluateStreamWatchdog(nowMs: nowMs)
        noteCaptureStartedIfNeeded()
    }

    private func scheduleVolatileCaptionFlush() {
        transcriptStage.scheduleVolatileCaptionFlush()
    }

    private func holdFinalizedTurnBriefly() {
        transcriptStage.holdFinalizedTurnBriefly()
    }

    private func handleBinaryAudioFrame(
        turnId: Int,
        targetLang: LanguageCode?,
        pcmByteCount: Int,
        sampleRate: Int,
        fallbackPCM: Data?,
        audioFastEnqueued: Bool
    ) {
        sessionConnection.noteServerFrameReceived()
        pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
        guard !isTurnCompletedOrRejected(turnId) else { return }
        if pcmByteCount > 0 {
            noteTurnTelemetryAudio(turnId: turnId, atMs: telemetryNowMs())
        }
        guard settings.autoPlayAudio, !isInterrupted else { return }
        let blocked = inboundAudioGate.withLock { $0.blockedTurnIds.contains(turnId) }
        guard !blocked else { return }
        if !audioFastEnqueued {
            audioEngine.setModelResponding(true, turnId: turnId)
        }
        let resolvedTarget = targetLang ?? turnBuffer.getTurn(turnId)?.targetLang
        noteLivePlaybackByteCount(
            turnId: turnId,
            byteCount: pcmByteCount,
            sampleRate: sampleRate,
            targetLang: resolvedTarget
        )
        if !audioFastEnqueued, let fallbackPCM, !fallbackPCM.isEmpty {
            let bus = resolveDualRouteBus(for: resolvedTarget)
            audioEngine.enqueueLivePCM24k(pcm16LE: fallbackPCM, turnId: turnId, bus: bus)
        }
    }

    private func noteLivePlaybackChunk(turnId: Int, base64Pcm24k: String, targetLang: LanguageCode?) {
        // Decode byte count from Base64 length without allocating/decoding PCM on the MainActor.
        let clean = base64Pcm24k.trimmingCharacters(in: .whitespacesAndNewlines)
        let padding: Int
        if clean.hasSuffix("==") {
            padding = 2
        } else if clean.hasSuffix("=") {
            padding = 1
        } else {
            padding = 0
        }
        let byteCount = max(0, (clean.utf8.count / 4) * 3 - padding)
        noteLivePlaybackByteCount(
            turnId: turnId,
            byteCount: byteCount,
            sampleRate: 24_000,
            targetLang: targetLang
        )
    }

    private func noteLivePlaybackByteCount(
        turnId: Int,
        byteCount: Int,
        sampleRate: Int,
        targetLang: LanguageCode?
    ) {
        guard liveMode != nil else { return }
        if let targetLang {
            turnTargetLangById[turnId] = targetLang
            let pending = playbackProgressTracker.pendingTurnIds
            if activePlaybackTargetLang == nil
                || (!isPlayingLiveAudio && pending.count <= 1)
                || pending == [turnId] {
                activePlaybackTargetLang = targetLang
            }
        }
        let safeRate = sampleRate > 0 ? sampleRate : 24_000
        let chunkMs = Int((Double(byteCount / 2) * 1000.0 / Double(safeRate)).rounded())
        let outputText = turnBuffer.getTurn(turnId)?.output
        playbackProgressTracker.recordChunk(
            turnId: turnId,
            chunkMs: max(0, chunkMs),
            nowMs: ProcessInfo.processInfo.systemUptime * 1000.0,
            text: outputText
        )
        ensurePlaybackProgressLoopRunning(emitImmediateTick: false)
    }

    private func sendPlaybackProgressUpdates(_ updates: [LivePlaybackProgressTracker.Update]) {
        for update in updates {
            ws.send(
                .playbackProgress(
                    turnId: update.turnId,
                    playedMs: update.playedMs,
                    durationMs: update.durationMs,
                    text: update.turnId > 0 ? nil : update.text,
                    characterIndex: nil,
                    audioEnded: update.audioEnded
                )
            )
            if update.audioEnded {
                turnTargetLangById.removeValue(forKey: update.turnId)
            } else if let lang = turnTargetLangById[update.turnId] {
                // Highlight the pane for the turn actually being spoken (FIFO head /
                // non-ended progress), not whichever overlapping turn arrived last.
                activePlaybackTargetLang = lang
            }
        }
    }

    private func ensurePlaybackProgressLoopRunning(emitImmediateTick: Bool = true) {
        if emitImmediateTick {
            let immediateUpdates = playbackProgressTracker.tick(
                nowMs: ProcessInfo.processInfo.systemUptime * 1000.0
            )
            if !immediateUpdates.isEmpty {
                sendPlaybackProgressUpdates(immediateUpdates)
            }
        }
        guard playbackProgressTask == nil else { return }
        playbackProgressTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(Self.playbackProgressTickIntervalMs))
                guard !Task.isCancelled, let self else { break }
                let updates = self.playbackProgressTracker.tick(
                    nowMs: ProcessInfo.processInfo.systemUptime * 1000.0
                )
                if updates.isEmpty && !self.playbackProgressTracker.hasPendingTurns {
                    break
                }
                self.sendPlaybackProgressUpdates(updates)
            }
            guard !Task.isCancelled else { return }
            self?.playbackProgressTask = nil
        }
    }

    // MARK: - Repetition-Loop Defense & Ghost Turn Fence

    private func markTurnCompletedOrRejected(_ turnId: Int, explicit: Bool = false) {
        if let idx = completedOrRejectedTurnIds.firstIndex(of: turnId) {
            completedOrRejectedTurnIds.remove(at: idx)
        }
        completedOrRejectedTurnIds.append(turnId)
        if completedOrRejectedTurnIds.count > Self.maxCompletedOrRejectedTurnIds {
            completedOrRejectedTurnIds.removeFirst(
                completedOrRejectedTurnIds.count - Self.maxCompletedOrRejectedTurnIds
            )
        }
        if explicit {
            if let idx = explicitlyBlockedTurnIds.firstIndex(of: turnId) {
                explicitlyBlockedTurnIds.remove(at: idx)
            }
            explicitlyBlockedTurnIds.append(turnId)
            if explicitlyBlockedTurnIds.count > Self.maxCompletedOrRejectedTurnIds {
                explicitlyBlockedTurnIds.removeFirst(
                    explicitlyBlockedTurnIds.count - Self.maxCompletedOrRejectedTurnIds
                )
            }
        }
    }

    private func isTurnCompletedOrRejected(_ turnId: Int) -> Bool {
        completedOrRejectedTurnIds.contains(turnId)
    }

    private func isTurnExplicitlyBlocked(_ turnId: Int) -> Bool {
        explicitlyBlockedTurnIds.contains(turnId)
    }

    private func clearCompletedOrRejectedTurnIds() {
        completedOrRejectedTurnIds.removeAll(keepingCapacity: true)
        explicitlyBlockedTurnIds.removeAll(keepingCapacity: true)
    }

    /// Client-side defense-in-depth against runaway translation loops (e.g. `โอเค โอเค โอเค`).
    /// Stops audio immediately, blocks late chunks for the turn, and repairs or discards captions.
    private func applyRepetitionLoopDefenseIfNeeded(
        turnId: Int,
        targetLang: LanguageCode?,
        isFinal: Bool
    ) {
        guard let snapshot = turnBuffer.getTurn(turnId) else { return }
        let output = snapshot.output
        guard !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let deloop = LiveTranscriptLogic.deloopTranscript(output, sourceText: snapshot.input)
        let guardrailReason = TranslationGuardrail.evaluate(
            sourceText: snapshot.input,
            outputText: output,
            targetLang: targetLang?.rawValue ?? ""
        ).reason
        guard deloop.hadLoop || guardrailReason == .repetitionLoop else { return }

        InboundAudioFastPath.blockTurns([turnId], gate: inboundAudioGate)
        if isFinal || deloop.droppedEntirely {
            markTurnCompletedOrRejected(turnId)
            turnTargetLangById.removeValue(forKey: turnId)
        }
        // Turn-scoped cancel so a repetition loop in one simultaneous turn never
        // flushes a healthy sibling turn's queued/playing audio.
        audioEngine.cancelLivePlayback(turnId: turnId)
        ws.send(.cancelPlayback(turnId: turnId))
        let resolvedTarget = targetLang ?? snapshot.targetLang
        if let resolvedTarget {
            if activePlaybackTargetLang == resolvedTarget {
                activePlaybackTargetLang = nil
            }
        } else {
            activePlaybackTargetLang = nil
        }
        if deloop.droppedEntirely {
            turnBuffer.interruptTurn(turnId)
        } else {
            turnBuffer.replaceOutput(text: deloop.text, turnId: turnId)
            playbackProgressTracker.updateText(turnId: turnId, text: deloop.text)
        }
        if let ended = playbackProgressTracker.cancelTurn(turnId: turnId) {
            sendPlaybackProgressUpdates([ended])
        }
        activeTurns = turnBuffer.getActiveTurns()
    }

    private func handleSocketDisconnected(reason: String?) {
        guard liveMode != nil else { return }
        if liveState == .idle {
            // Recovery snapshot already cleared the wedged connecting/reconnecting state;
            // still tear down the live session and surface the disconnect reason.
            if let reason, !reason.isEmpty {
                errorMessage = reason
            } else if errorMessage == nil {
                errorMessage = "Live connection lost. Tap Live to reconnect."
            }
            stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "disconnect")
            return
        }

        if liveMode == "manual" {
            // While user is still speaking, do NOT submit partial audio or stop the session;
            // reset handshake readiness so finishManualTurn() submits the full WAV via REST fallback.
            if liveState == .speaking {
                handshakeBuffer.reset(mode: "manual")
                return
            }
            // Socket dropped while finishManualTurn() is waiting on the WS grace sleep:
            // hand off to REST fallback immediately instead of sleeping the full delay.
            if !isManualFallbackInFlight, let pending = pendingManualFallback {
                pendingManualFallback = nil
                activeManualFallbackTask?.cancel()
                ws.disconnect()
                activeManualFallbackTask = Task { @MainActor [weak self] in
                    await self?.runManualVoiceTurnFallback(
                        speaker: pending.speaker,
                        wavBase64: pending.wavBase64,
                        expectedGen: pending.expectedGen
                    )
                }
                return
            }
            // finishManualTurn() is draining WAV / waiting for fallback; don't race it.
            if isManualFallbackInFlight || activeManualFallbackTask != nil {
                return
            }
            if !isManualFallbackInFlight, let speaker = activeManualSpeaker {
                let expectedGen = sessionGeneration
                let wav = audioEngine.exportManualCaptureWavBase64()
                if let wav {
                    activeManualFallbackTask?.cancel()
                    activeManualFallbackTask = Task { [weak self] in
                        await self?.runManualVoiceTurnFallback(speaker: speaker, wavBase64: wav, expectedGen: expectedGen)
                    }
                    return
                }
            }
        }
        if liveMode == "auto" {
            let snapshot = ws.currentRecoverySnapshot()
            let isSupervisedAutoRetry = snapshot.phase == .offline
                || (snapshot.phase == .degraded && snapshot.isRetryableDegraded)
            if isSupervisedAutoRetry {
                if !isAutoLivePausedForOffline {
                    pauseAutoLiveForOffline(reason: reason)
                }
                return
            }
        }
        if let reason, !reason.isEmpty, liveState != .idle {
            errorMessage = reason
        } else if liveState != .idle {
            errorMessage = "Live connection lost. Tap Live to reconnect."
        }
        stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "disconnect")
    }

    private func pauseAutoLiveForOffline(reason: String?) {
        isAutoLivePausedForOffline = true
        audioEngine.stopCapture()
        audioEngine.flushLivePlayback()
        isPlayingLiveAudio = false
        activePlaybackTargetLang = nil
        setIdleTimerDisabled(false)
        updateLiveState(.reconnecting)
        // A fresh server session after offline recovery restarts turn ids at 1: clear
        // transient turn/progress state so stale old turns can never collide with new ids.
        turnBuffer.clear()
        activeTurns = []
        transcriptStage.resetTurnSignatures()
        lastTurnCommitMonotonicMs = nil
        wasGateOpenLastFrame = false
        playbackProgressTask?.cancel()
        playbackProgressTask = nil
        playbackProgressTracker.reset()
        pendingConfirmedSpeechFrames.withLock { $0 = PendingConfirmedSpeechFrames() }
        turnTargetLangById.removeAll(keepingCapacity: false)
        audioEngine.clearCapturedTurnAudio()
        clearCompletedOrRejectedTurnIds()
        guardrailRejectedReasonByTurnId.removeAll(keepingCapacity: true)
        if let reason, !reason.isEmpty {
            errorMessage = reason
        } else {
            errorMessage = "You're offline. Waiting for network."
        }
        refreshInboundAudioGate(resetTurnState: true)
        startOfflineRetryLoop()
    }

    /// Bounded periodic retry for the stuck-reconnecting dead-end: when Auto Live was paused
    /// for offline but `NWPathMonitor` is already `.satisfied`, `onBecameOnline` never fires
    /// again. Retrying forces a fresh socket until `.ready` or cancellation by lifecycle.
    private func startOfflineRetryLoop() {
        cancelOfflineRetryTask()
        offlineRetryTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(8))
                } catch {
                    return
                }
                guard !Task.isCancelled, let self else { return }
                guard self.isAutoLivePausedForOffline, self.liveMode == "auto" else { return }
                let canRetry: Bool
                if let monitor = self.networkMonitor {
                    canRetry = monitor.isConnected
                } else {
                    canRetry = true
                }
                guard canRetry else { continue }
                self.ws.updateOptions(self.buildSessionStartOptions(direction: .auto, turnMode: "auto"))
                self.ws.forceReconnect(reason: .networkChanged)
            }
        }
    }

    private func cancelOfflineRetryTask() {
        offlineRetryTask?.cancel()
        offlineRetryTask = nil
    }

    deinit {
        offlineRetryTask?.cancel()
        captureHealRetryTask?.cancel()
    }

    /// Zero-PII classification for manual REST fallback failures: strictly controlled
    /// ASCII enum tokens, never raw error descriptions or server messages.
    internal nonisolated static func manualFallbackErrorReason(for error: Error) -> String {
        if let apiError = error as? KhuuAPIError {
            switch apiError {
            case .unauthorized:
                return "http_401"
            case .httpStatus(let code, _):
                return (400...599).contains(code) ? "http_\(code)" : "http_error"
            case .decodingFailed:
                return "decoding"
            case .responseTooLarge:
                return "response_too_large"
            case .invalidBaseURL:
                return "invalid_url"
            case .transport:
                return "transport"
            }
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .timedOut:
                return "timeout"
            case .notConnectedToInternet,
                 .networkConnectionLost,
                 .cannotConnectToHost,
                 .cannotFindHost,
                 .dnsLookupFailed:
                return "offline"
            default:
                return "url_error"
            }
        }
        return "error"
    }

    private func runManualVoiceTurnFallback(speaker: LanguageCode, wavBase64: String?, expectedGen: UInt64) async {
        guard !isManualFallbackInFlight, sessionGeneration == expectedGen else { return }
        let startedMs = telemetryNowMs()
        pendingManualFallback = nil
        isManualFallbackInFlight = true
        var startedAudioReplay = false
        var didTakeFallbackOwnership = false
        defer {
            isManualFallbackInFlight = false
            if didTakeFallbackOwnership && sessionGeneration == expectedGen {
                stopLiveSession(
                    flushPlayback: !startedAudioReplay,
                    deactivateAudioSession: true,
                    endReason: "fallback"
                )
            }
        }
        guard let wavBase64, !wavBase64.isEmpty else {
            KhuuUsageTelemetry.logManualFallback(
                reason: "no_wav",
                wavBytes: 0,
                ok: false,
                ms: Int(max(0, telemetryNowMs() - startedMs).rounded()),
                sid: sessionTelemetrySid
            )
            errorMessage = "No audio was captured. Hold the button a little longer and try again."
            stopLiveSession(flushPlayback: true, deactivateAudioSession: true, endReason: "no_audio")
            return
        }
        let wavBytes = Data(base64Encoded: wavBase64)?.count ?? 0
        ws.disconnect()
        didTakeFallbackOwnership = true
        sessionFallbackCount += 1
        manualCompletionDeadlineTask?.cancel()
        manualCompletionDeadlineTask = nil

        let target = targetLanguage(for: speaker)
        let gender = speaker == .th ? settings.thSpeakerGender : settings.enSpeakerGender
        do {
            let res = try await api.submitVoiceTurn(
                VoiceTurnRequestDTO(
                    audioBase64: wavBase64,
                    mimeType: "audio/wav",
                    sourceLang: speaker.rawValue,
                    targetLang: target,
                    partnerLanguage: settings.partnerLanguage,
                    tone: settings.defaultTone,
                    speakerGender: gender,
                    enSpeakerName: settings.enSpeakerName,
                    thSpeakerName: settings.thSpeakerName,
                    ambientNoisy: diagnostics.isAmbientNoisy,
                    contextHistory: recentContextMessages(limit: 8),
                    speakerMemory: speakerMemory,
                    includeAudio: settings.autoPlayAudio,
                    proMode: settings.liveModel == .gemini4Helium || settings.liveModel == .gemini4Neon,
                    partnerProfile: settings.partnerProfile,
                    voiceId: activeSavedVoiceId(for: speaker),
                    voiceAutoMatch: settings.voiceAutoMatch
                )
            )
            guard sessionGeneration == expectedGen else {
                KhuuUsageTelemetry.logManualFallback(
                    reason: "superseded",
                    wavBytes: wavBytes,
                    ok: false,
                    ms: Int(max(0, telemetryNowMs() - startedMs).rounded()),
                    sid: sessionTelemetrySid
                )
                return
            }
            let src = res.detectedSourceLang ?? speaker
            let tgt = res.targetLang ?? target
            guard passesGuardrail(sourceText: res.transcript, translation: res.translation, targetLang: tgt) else {
                KhuuUsageTelemetry.logManualFallback(
                    reason: "guardrail",
                    wavBytes: wavBytes,
                    ok: false,
                    ms: Int(max(0, telemetryNowMs() - startedMs).rounded()),
                    sid: sessionTelemetrySid
                )
                errorMessage = guardrailErrorMessage
                return
            }
            let turn = ConversationTurn(
                speaker: src,
                sourceLang: src,
                targetLang: tgt,
                originalText: res.transcript,
                translatedText: res.translation,
                phonetic: res.phonetic,
                alternatives: res.alternatives,
                tone: settings.defaultTone
            )
            appendTurn(turn)
            if res.phonetic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                enqueueBackgroundPhoneticEnrich(for: turn)
            }
            sessionTurnCount += 1
            let nowMs = telemetryNowMs()
            let elapsedMs = Int(max(0, nowMs - startedMs).rounded())
            let fallbackTurnId = turnTelemetryOrder.last ?? -1
            let timing = consumeTurnTelemetryTiming(turnId: fallbackTurnId)
            let underruns = max(0, diagnostics.playbackUnderrunCount - timing.startUnderruns)
            KhuuUsageTelemetry.logManualFallback(
                reason: "rest",
                wavBytes: wavBytes,
                ok: true,
                ms: elapsedMs,
                sid: sessionTelemetrySid
            )
            emitTurnTelemetry(
                mode: liveMode ?? "manual",
                turnId: fallbackTurnId,
                src: src.rawValue,
                tgt: tgt.rawValue,
                inChars: res.transcript.count,
                outChars: res.translation.count,
                empty: false,
                fallback: true,
                timing: timing,
                nowMs: nowMs,
                underruns: underruns,
                fallbackTotalMs: elapsedMs
            )
            haptics?.play(.translationReceived)
            if settings.autoPlayAudio,
               let audioB64 = res.audioBase64,
               let data = Data(base64Encoded: audioB64, options: .ignoreUnknownCharacters),
               !data.isEmpty {
                startedAudioReplay = transcriptStage.playManualFallbackAudio(
                    data: data,
                    turn: turn,
                    translatedText: res.translation
                )
            }
        } catch is CancellationError {
            // A WebSocket output frame won the race and cancelled the fallback task;
            // do not tear down the live session or its buffered TTS.
            KhuuUsageTelemetry.logManualFallback(
                reason: "canceled",
                wavBytes: wavBytes,
                ok: false,
                ms: Int(max(0, telemetryNowMs() - startedMs).rounded()),
                sid: sessionTelemetrySid
            )
            didTakeFallbackOwnership = false
            return
        } catch {
            KhuuUsageTelemetry.logManualFallback(
                reason: Self.manualFallbackErrorReason(for: error),
                wavBytes: wavBytes,
                ok: false,
                ms: Int(max(0, telemetryNowMs() - startedMs).rounded()),
                sid: sessionTelemetrySid
            )
            noteUnauthorizedIfNeeded(error)
            if sessionGeneration == expectedGen {
                errorMessage = error.localizedDescription
            }
        }
    }

    @discardableResult
    private func appendTurn(_ turn: ConversationTurn) -> Bool {
        transcriptStage.appendTurn(turn)
    }

    private func enqueueBackgroundPhoneticEnrich(for turn: ConversationTurn) {
        transcriptStage.enqueueBackgroundPhoneticEnrich(for: turn)
    }

    private func recordLearnedCorrection(heard: String, meant: String, lang: LanguageCode) {
        let h = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        let m = meant.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !h.isEmpty, !m.isEmpty, h != m else { return }
        // Learn only the narrowest changed word/phrase so whole Thai sentences are
        // never inserted into speaker memory vocabulary or Soniox context.terms.
        guard let pair = SpeakerMemoryLogic.extractCorrectionPair(
            originalText: h,
            correctedText: m
        ) else { return }
        speakerMemory = SpeakerMemoryLogic.recordCorrection(
            speakerMemory,
            heard: pair.heard,
            meant: pair.meant,
            lang: lang
        )
        persistSpeakerMemory()
    }

    private func recentContextMessages(limit: Int) -> [ContextMessage] {
        transcriptStage.recentContextMessages(limit: limit)
    }

    private func runOfflineVoiceTurnFallback(speaker: LanguageCode, wavBase64: String?, expectedGen: UInt64) async {
        guard !isManualFallbackInFlight, sessionGeneration == expectedGen else { return }
        isManualFallbackInFlight = true
        manualCompletionDeadlineTask?.cancel()
        manualCompletionDeadlineTask = nil
        var startedOfflineReplay = false
        defer {
            isManualFallbackInFlight = false
            if sessionGeneration == expectedGen {
                stopLiveSession(
                    flushPlayback: !startedOfflineReplay,
                    deactivateAudioSession: true,
                    endReason: "fallback"
                )
            }
        }
        guard let wavBase64, !wavBase64.isEmpty, let wavData = Data(base64Encoded: wavBase64),
              let offlineService else { return }

        let target = targetLanguage(for: speaker)
        guard settings.partnerLanguage != .et,
              OfflineTranslationService.supportsPair(source: speaker, target: target) else {
            errorMessage = offlineEnThOnlyMessage
            return
        }

        do {
            guard let decoded = PCMCodec.decodeWavToFloat32PCM(wavData) else { return }
            let transcript = try await offlineService.transcribeFloat32PCM(
                decoded.samples,
                sampleRate: decoded.sampleRate,
                language: speaker
            )
            guard sessionGeneration == expectedGen else { return }
            let cleanTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanTranscript.isEmpty else { return }
            let translated = try await offlineService.translateText(cleanTranscript, sourceLang: speaker, targetLang: target)
            guard sessionGeneration == expectedGen else { return }
            guard passesGuardrail(sourceText: cleanTranscript, translation: translated, targetLang: target) else {
                errorMessage = guardrailErrorMessage
                return
            }
            let turn = ConversationTurn(
                speaker: speaker,
                sourceLang: speaker,
                targetLang: target,
                originalText: cleanTranscript,
                translatedText: translated,
                phonetic: "",
                alternatives: [],
                tone: settings.defaultTone
            )
            appendTurn(turn)
            haptics?.play(.translationReceived)
            toastCenter?.show(.init(id: "offline-voice", message: "Translated offline (EN↔TH on-device)", tone: .info, placement: .top))
            if settings.autoPlayAudio && !translated.isEmpty {
                startedOfflineReplay = true
                await replayTurn(turn, slow: false)
            }
        } catch is CancellationError {
            return
        } catch {
            if sessionGeneration == expectedGen {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func buildSessionStartOptions(direction: LiveDirection, turnMode: String) -> LiveSessionStartOptions {
        sessionConnection.buildSessionStartOptions(direction: direction, turnMode: turnMode)
    }

    private func telemetryNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private func telemetryDeltaMs(from startMs: Double, to endMs: Double) -> Int {
        guard startMs > 0, endMs > 0, endMs >= startMs else { return -1 }
        return Int((endMs - startMs).rounded())
    }

    private static let maxTrackedTurnTelemetryTurns = 16

    private func beginTurnTelemetryIfNeeded(turnId: Int) {
        guard turnTelemetryById[turnId] == nil else { return }
        turnTelemetryOrder.append(turnId)
        let overflow = turnTelemetryOrder.count - Self.maxTrackedTurnTelemetryTurns
        if overflow > 0 {
            for evicted in turnTelemetryOrder.prefix(overflow) {
                turnTelemetryById.removeValue(forKey: evicted)
            }
            turnTelemetryOrder.removeFirst(overflow)
        }
        turnTelemetryById[turnId] = TurnTelemetryTiming(
            startUnderruns: diagnostics.playbackUnderrunCount
        )
    }

    private func noteTurnTelemetryInput(turnId: Int, atMs: Double) {
        beginTurnTelemetryIfNeeded(turnId: turnId)
        guard var timing = turnTelemetryById[turnId], timing.firstInputAtMs == 0 else { return }
        timing.firstInputAtMs = atMs
        turnTelemetryById[turnId] = timing
    }

    private func noteTurnTelemetryOutput(turnId: Int, atMs: Double) {
        beginTurnTelemetryIfNeeded(turnId: turnId)
        guard var timing = turnTelemetryById[turnId], timing.firstOutputAtMs == 0 else { return }
        timing.firstOutputAtMs = atMs
        turnTelemetryById[turnId] = timing
    }

    private func noteTurnTelemetryAudio(turnId: Int, atMs: Double) {
        beginTurnTelemetryIfNeeded(turnId: turnId)
        guard var timing = turnTelemetryById[turnId], timing.firstAudioAtMs == 0 else { return }
        timing.firstAudioAtMs = atMs
        turnTelemetryById[turnId] = timing
    }

    /// Removes and returns ONLY the timing for `turnId`; overlapping turns keep their own state.
    private func consumeTurnTelemetryTiming(turnId: Int) -> TurnTelemetryTiming {
        if turnId != -1, let timing = turnTelemetryById.removeValue(forKey: turnId) {
            turnTelemetryOrder.removeAll { $0 == turnId }
            return timing
        }
        return TurnTelemetryTiming(startUnderruns: diagnostics.playbackUnderrunCount)
    }

    private func emitTurnTelemetry(
        mode: String,
        turnId: Int,
        src: String,
        tgt: String,
        inChars: Int,
        outChars: Int,
        empty: Bool,
        fallback: Bool,
        timing: TurnTelemetryTiming,
        nowMs: Double,
        underruns: Int,
        fallbackTotalMs: Int? = nil,
        dropReason: String? = nil
    ) {
        let firstOutMs = telemetryDeltaMs(from: timing.firstInputAtMs, to: timing.firstOutputAtMs)
        let firstAudioMs = telemetryDeltaMs(from: timing.firstInputAtMs, to: timing.firstAudioAtMs)
        let mtToAudioMs = telemetryDeltaMs(from: timing.firstOutputAtMs, to: timing.firstAudioAtMs)
        let totalMs: Int
        if timing.firstInputAtMs > 0 {
            totalMs = Int(max(0, nowMs - timing.firstInputAtMs).rounded())
        } else {
            totalMs = fallbackTotalMs ?? -1
        }
        KhuuUsageTelemetry.logTurnComplete(
            mode: mode,
            turnId: turnId,
            src: src,
            tgt: tgt,
            inChars: inChars,
            outChars: outChars,
            empty: empty,
            fallback: fallback,
            firstOutMs: firstOutMs,
            firstAudioMs: firstAudioMs,
            mtToAudioMs: mtToAudioMs,
            totalMs: totalMs,
            underruns: underruns,
            vpio: audioEngine.isVoiceProcessingActive,
            dropReason: dropReason,
            sid: sessionTelemetrySid
        )
        loggedTurnTelemetryForTesting.append(
            TurnTelemetryLogRecord(
                mode: mode,
                turnId: turnId,
                src: src,
                tgt: tgt,
                inChars: inChars,
                outChars: outChars,
                empty: empty,
                fallback: fallback,
                firstOutMs: firstOutMs,
                firstAudioMs: firstAudioMs,
                mtToAudioMs: mtToAudioMs,
                totalMs: totalMs,
                underruns: underruns
            )
        )
        if loggedTurnTelemetryForTesting.count > 64 {
            loggedTurnTelemetryForTesting.removeFirst(loggedTurnTelemetryForTesting.count - 64)
        }
    }

    private func resetSessionTelemetry() {
        sessionTelemetryActive = false
        sessionTelemetrySid = Self.makeLocalTelemetrySid()
        sessionTelemetryGathering = false
        sessionStartedAtUptimeMs = 0
        connectAttemptStartedAtUptimeMs = 0
        sessionTurnCount = 0
        sessionEmptyTurnCount = 0
        sessionFallbackCount = 0
        sessionVpioFlipCount = 0
        lastObservedVpioState = nil
        hasEstablishedVpioBaseline = false
        lastLoggedAecStateKey = nil
        lastSentAecActiveToServer = nil
        guardrailRejectedReasonByTurnId.removeAll(keepingCapacity: true)
        turnTelemetryById.removeAll(keepingCapacity: true)
        turnTelemetryOrder.removeAll(keepingCapacity: true)
        loggedTurnTelemetryForTesting.removeAll(keepingCapacity: true)
    }

    private func beginSessionTelemetry(mode: String) {
        resetSessionTelemetry()
        let nowMs = telemetryNowMs()
        let vpio = audioEngine.isVoiceProcessingActive
        let gathering = settings.gatheringMode && mode == "auto"
        sessionTelemetryActive = true
        sessionTelemetryGathering = gathering
        sessionStartedAtUptimeMs = nowMs
        connectAttemptStartedAtUptimeMs = nowMs
        diagnostics.wsReconnectCount = 0
        lastObservedVpioState = vpio ? true : nil
        hasEstablishedVpioBaseline = vpio
        sessionTelemetrySid = Self.makeLocalTelemetrySid()
        let micMode: String
        switch audioRoute.effectiveMicrophoneMode {
        case .voiceIsolation: micMode = "voice_isolation"
        case .wideSpectrum: micMode = "wide_spectrum"
        case .standard: micMode = "standard"
        @unknown default: micMode = "unknown"
        }
        KhuuUsageTelemetry.logSessionStart(
            mode: mode,
            model: sessionConnection.resolveEffectiveModel().rawValue,
            tts: sessionConnection.resolveEffectiveTts().rawValue,
            profile: audioRoute.effectiveProfile.rawValue,
            isCar: audioRoute.isCarAudioRoute,
            isBluetooth: audioRoute.isBluetoothRoute,
            vpio: vpio,
            gathering: gathering,
            voiceOn: settings.autoPlayAudio,
            sid: sessionTelemetrySid,
            micMode: micMode
        )
    }

    private func noteVpioTelemetryIfNeeded() {
        let vpio = audioEngine.isVoiceProcessingActive
        if !hasEstablishedVpioBaseline {
            lastObservedVpioState = vpio
            if vpio {
                hasEstablishedVpioBaseline = true
            }
            return
        }
        if let previous = lastObservedVpioState, previous != vpio {
            sessionVpioFlipCount += 1
        }
        lastObservedVpioState = vpio
    }

    public func syncAudioConfig() {
        sessionConnection.syncAudioConfig()
        syncNeuralVadEnabledForWatchdog()
        refreshInboundAudioGate()
    }

    private func syncNeuralVadEnabledForWatchdog() {
        let neuralVadEnabled = devSettings.enabled ? devSettings.client.neuralVadEnabled : true
        neuralVadEnabledForWatchdog.withLock { $0 = neuralVadEnabled }
    }

    private func resolveDualRouteBus(for targetLang: LanguageCode?) -> AudioOutputBus {
        if audioRoute.effectiveProfile == .sharedAirPods {
            return SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: targetLang,
                leftEarbudWearer: settings.dualRouteWearer,
                partnerLanguage: partnerLangCode
            )
        }
        guard audioRoute.effectiveProfile == .dualRouteWhisper,
              audioRoute.dualRouteTopology.supportsIndependentSplit else {
            return .defaultBus
        }
        switch settings.dualRouteOutputPolicy {
        case .both:
            return .defaultBus
        case .earbudsOnly:
            return .earbudsOnly
        case .splitByLanguage:
            guard let targetLang else { return .defaultBus }
            let wearerLang: LanguageCode = settings.dualRouteWearer == .thai ? .th : partnerLangCode
            return targetLang == wearerLang ? .earbudsOnly : .speakerOnly
        }
    }

    public func currentCarPlaySnapshot() -> CarPlaySurfaceSnapshot {
        surfaceSync.currentSnapshot()
    }

    public func retryLiveActivityStartIfNeeded() {
        surfaceSync.retryLiveActivityStartIfNeeded()
    }

    private func syncCarPlaySurfaces(immediate: Bool) {
        surfaceSync.syncSurfaces(immediate: immediate)
    }

    private func syncCarPlayAppBridge(snapshot: CarPlaySurfaceSnapshot? = nil) {
        surfaceSync.syncAppBridge(snapshot: snapshot)
    }

    public func trimCachesForMemoryPressure() {
        transcriptStage.trimCachesForMemoryPressure()
    }

    private func startStalePruneLoop() {
        stalePruneTask?.cancel()
        stalePruneTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let self else { return }
                let pruned = self.transcriptStage.pruneStaleTurns()
                if !pruned.isEmpty {
                    for turnId in pruned {
                        self.turnTargetLangById.removeValue(forKey: turnId)
                        if let ended = self.playbackProgressTracker.cancelTurn(
                            turnId: turnId,
                            includeUnstarted: true
                        ) {
                            self.sendPlaybackProgressUpdates([ended])
                        }
                    }
                }
                if self.liveMode == "auto",
                   self.liveState == .translating,
                   !self.isPlayingLiveAudio,
                   !self.turnBuffer.hasAnyOutput,
                   self.activeTurns.isEmpty {
                    self.updateLiveState(self.isMicMuted ? .muted : .listening)
                }
            }
        }
    }

    private func ensureMicPermission() async -> Bool {
        if let micPermissionProvider {
            return await micPermissionProvider()
        }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            return await AVAudioApplication.requestRecordPermission()
        @unknown default:
            return false
        }
    }

    private func setIdleTimerDisabled(_ disabled: Bool) {
        idleTimer.setConversationActive(disabled)
    }

    // MARK: - Inbound Audio Fast-Path Gate

    /// Installs JSON frame + binary TTS callbacks tagged with the current session generation
    /// so any in-flight old-session callback captured before a reconnect/restart is discarded.
    private func installBinaryAudioCallback(expectedSessionGeneration: UInt64) {
        let gate = inboundAudioGate
        let engine = audioEngine
        let epochLock = wsCallbackEpoch
        let continuation = inboundStreamContinuation
        ws.onFrame = { frame in
            let capturedEpoch = epochLock.withLock { $0 }
            let audioFastEnqueued = InboundAudioFastPath.ingest(
                frame: frame,
                gate: gate,
                engine: engine,
                expectedSessionGeneration: expectedSessionGeneration
            )
            continuation.yield(.frame(frame, audioFastEnqueued: audioFastEnqueued, epoch: capturedEpoch))
        }
        ws.onBinaryAudio = { ttsFrame in
            let capturedEpoch = epochLock.withLock { $0 }
            let audioFastEnqueued = InboundAudioFastPath.ingestBinary(
                frame: ttsFrame,
                gate: gate,
                engine: engine,
                expectedSessionGeneration: expectedSessionGeneration
            )
            continuation.yield(
                .binaryAudio(
                    turnId: ttsFrame.turnId,
                    targetLang: ttsFrame.targetLang,
                    pcmByteCount: ttsFrame.pcm16LE.count,
                    sampleRate: ttsFrame.sampleRate,
                    fallbackPCM: audioFastEnqueued ? nil : ttsFrame.pcm16LE,
                    audioFastEnqueued: audioFastEnqueued,
                    epoch: capturedEpoch,
                    sessionGeneration: expectedSessionGeneration
                )
            )
        }
    }

    private func invalidateInboundAudioGateForNewSession() {
        let gen = sessionGeneration
        inboundAudioGate.withLock { state in
            state.sessionGeneration = gen
            state.liveModeActive = false
        }
    }

    private func refreshInboundAudioGate(resetTurnState: Bool = false) {
        let autoPlay = settings.autoPlayAudio
        let interrupted = isInterrupted
        let active = liveMode != nil && !isAutoLivePausedForOffline
        let gen = sessionGeneration
        let profile = audioRoute.effectiveProfile
        let supportsSplit = audioRoute.dualRouteTopology.supportsIndependentSplit
        let policy = settings.dualRouteOutputPolicy
        let wearer = settings.dualRouteWearer
        let partner = partnerLangCode
        inboundAudioGate.withLock { state in
            state.autoPlayAudio = autoPlay
            state.isInterrupted = interrupted
            state.liveModeActive = active
            state.sessionGeneration = gen
            state.effectiveProfile = profile
            state.dualRouteSupportsIndependentSplit = supportsSplit
            state.dualRouteOutputPolicy = policy
            state.dualRouteWearer = wearer
            state.partnerLangCode = partner
            if resetTurnState {
                state.blockedTurnIds.removeAll(keepingCapacity: true)
                state.turnTargetLang.removeAll(keepingCapacity: true)
                state.turnTargetOrder.removeAll(keepingCapacity: true)
            }
        }
    }
}

// MARK: - Inbound Audio Fast Path (nonisolated from server receive loop)

private struct SessionTeardownTelemetry: Sendable {
    let wasActive: Bool
    let mode: String
    let turns: Int
    let emptyTurns: Int
    let fallbacks: Int
    let reconnects: Int
    let underruns: Int
    let vpioFlips: Int
    let gathering: Bool
    let speakers: Int
    let capture: SessionConnectionStore.CaptureTelemetryCounters
}

private struct TurnTelemetryTiming {
    var firstInputAtMs: Double = 0
    var firstOutputAtMs: Double = 0
    var firstAudioAtMs: Double = 0
    var startUnderruns: Int = 0
}

struct TurnTelemetryLogRecord: Equatable, Sendable {
    let mode: String
    let turnId: Int
    let src: String
    let tgt: String
    let inChars: Int
    let outChars: Int
    let empty: Bool
    let fallback: Bool
    let firstOutMs: Int
    let firstAudioMs: Int
    let mtToAudioMs: Int
    let totalMs: Int
    let underruns: Int
}

private struct PendingManualFallback: Sendable {
    let speaker: LanguageCode
    let wavBase64: String
    let expectedGen: UInt64
}

private struct PendingConfirmedSpeechFrames: Sendable {
    var epoch: UInt64 = 0
    var frames: Int = 0
    var firstFrameAtMs: Double? = nil
    var lastFrameAtMs: Double? = nil
    var flushScheduled: Bool = false
}

private enum InboundEvent: Sendable {
    case frame(ServerLiveFrame, audioFastEnqueued: Bool, epoch: UInt64)
    case binaryAudio(
        turnId: Int,
        targetLang: LanguageCode?,
        pcmByteCount: Int,
        sampleRate: Int,
        fallbackPCM: Data?,
        audioFastEnqueued: Bool,
        epoch: UInt64,
        sessionGeneration: UInt64
    )
}

private struct InboundAudioGateState: Sendable {
    var autoPlayAudio: Bool = false
    var isInterrupted: Bool = false
    var liveModeActive: Bool = false
    var sessionGeneration: UInt64 = 0
    var blockedTurnIds: [Int] = []
    var turnTargetLang: [Int: LanguageCode] = [:]
    var turnTargetOrder: [Int] = []
    var effectiveProfile: KhuuAudioProfile = .tabletopSpeakerphone
    var dualRouteSupportsIndependentSplit: Bool = false
    var dualRouteOutputPolicy: DualRouteOutputPolicy = .splitByLanguage
    var dualRouteWearer: DualRouteEarbudWearer = .partner
    var partnerLangCode: LanguageCode = .th
}

private enum InboundAudioFastPath {
    static let maxBlockedTurnIds = 64
    static let maxCachedTurnTargets = 128

    static func ingest(
        frame: ServerLiveFrame,
        gate: KhuuStateLock<InboundAudioGateState>,
        engine: any LiveAudioEngineProviding,
        expectedSessionGeneration: UInt64? = nil
    ) -> Bool {
        switch frame {
        case .ready:
            gate.withLock { state in
                guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                    return
                }
                state.blockedTurnIds.removeAll(keepingCapacity: true)
                state.turnTargetLang.removeAll(keepingCapacity: true)
                state.turnTargetOrder.removeAll(keepingCapacity: true)
            }
            return false

        case .outputTranscript(_, let turnId, _, let targetLang, _, _, _):
            if let targetLang {
                gate.withLock { state in
                    guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                        return
                    }
                    cacheTarget(&state, turnId: turnId, targetLang: targetLang)
                }
            }
            return false

        case .inputTranscript(_, let turnId, _, let targetLang, _, _, _, _, _, _, _, _, _, _, _):
            if let targetLang {
                gate.withLock { state in
                    guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                        return
                    }
                    cacheTarget(&state, turnId: turnId, targetLang: targetLang)
                }
            }
            return false

        case .bargeIn(let turnId, _, _):
            gate.withLock { state in
                guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                    return
                }
                if let turnId {
                    blockTurn(&state, turnId)
                } else {
                    for id in state.turnTargetLang.keys {
                        blockTurn(&state, id)
                    }
                }
            }
            return false

        case .guardrailEvent(let turnId, _, _, let action, _, _):
            // "fallback" rescues the same turnId with polished/LLM audio: cancel any
            // corrupted pre-fallback audio on audioQueue strictly BEFORE unblocking the
            // gate so subsequent rescue chunks arriving on the WS receive thread are
            // never cancelled by a late MainActor dispatch.
            if action == "rejected" {
                gate.withLock { state in
                    guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                        return
                    }
                    if let turnId {
                        blockTurn(&state, turnId)
                    } else {
                        for id in state.turnTargetLang.keys {
                            blockTurn(&state, id)
                        }
                    }
                }
            } else if action == "fallback", let turnId {
                let matchesGen = gate.withLock { state in
                    expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration
                }
                guard matchesGen else { return false }
                engine.cancelLivePlayback(turnId: turnId)
                unblockTurns([turnId], gate: gate)
            }
            return false

        case .turnComplete(
            _, let turnId, _, _, _, _, _, _, _, _, _, _, _, _, _
        ):
            gate.withLock { state in
                guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                    return
                }
                blockTurn(&state, turnId)
            }
            return false

        case .audio(let base64Pcm24k, let turnId, let targetLang):
            let eligible = gate.withLock { state -> Bool in
                guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                    return false
                }
                if let targetLang {
                    cacheTarget(&state, turnId: turnId, targetLang: targetLang)
                }
                return state.liveModeActive
                    && state.autoPlayAudio
                    && !state.isInterrupted
                    && !state.blockedTurnIds.contains(turnId)
                    && (targetLang != nil || state.turnTargetLang[turnId] != nil)
            }
            guard eligible, let pcm = PCMCodec.pcm16Data(fromBase64: base64Pcm24k) else {
                return false
            }
            return gate.withLock { state in
                guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration,
                      state.liveModeActive,
                      state.autoPlayAudio,
                      !state.isInterrupted,
                      !state.blockedTurnIds.contains(turnId),
                      let resolvedTarget = targetLang ?? state.turnTargetLang[turnId] else {
                    return false
                }
                let bus = resolveBus(targetLang: resolvedTarget, state: state)
                engine.setModelResponding(true, turnId: turnId)
                engine.enqueueLivePCM24k(pcm16LE: pcm, turnId: turnId, bus: bus)
                return true
            }

        default:
            return false
        }
    }

    /// Zero-copy KPT1 binary TTS fast path: enqueues raw PCM16LE directly into the engine.
    static func ingestBinary(
        frame: LiveBinaryTtsFrame,
        gate: KhuuStateLock<InboundAudioGateState>,
        engine: any LiveAudioEngineProviding,
        expectedSessionGeneration: UInt64? = nil
    ) -> Bool {
        let turnId = frame.turnId
        return gate.withLock { state in
            guard expectedSessionGeneration == nil || state.sessionGeneration == expectedSessionGeneration else {
                return false
            }
            if let targetLang = frame.targetLang {
                cacheTarget(&state, turnId: turnId, targetLang: targetLang)
            }
            guard state.liveModeActive,
                  state.autoPlayAudio,
                  !state.isInterrupted,
                  !state.blockedTurnIds.contains(turnId),
                  let resolvedTarget = frame.targetLang ?? state.turnTargetLang[turnId] else {
                return false
            }
            let bus = resolveBus(targetLang: resolvedTarget, state: state)
            engine.setModelResponding(true, turnId: turnId)
            engine.enqueueLivePCM24k(pcm16LE: frame.pcm16LE, turnId: turnId, bus: bus)
            return true
        }
    }

    /// Blocks a batch of turn ids from the inbound audio fast path (deduplicated, bounded).
    static func blockTurns(_ turnIds: [Int], gate: KhuuStateLock<InboundAudioGateState>) {
        guard !turnIds.isEmpty else { return }
        gate.withLock { state in
            for turnId in turnIds {
                blockTurn(&state, turnId)
            }
        }
    }

    /// Removes turn ids from the fast-path blocklist (used when a server fallback
    /// guardrail rescue arrives for a turn previously blocked by client defense).
    static func unblockTurns(_ turnIds: [Int], gate: KhuuStateLock<InboundAudioGateState>) {
        guard !turnIds.isEmpty else { return }
        let blocked = Set(turnIds)
        gate.withLock { state in
            state.blockedTurnIds.removeAll { blocked.contains($0) }
        }
    }

    private static func blockTurn(_ state: inout InboundAudioGateState, _ turnId: Int) {
        guard !state.blockedTurnIds.contains(turnId) else { return }
        state.blockedTurnIds.append(turnId)
        if state.blockedTurnIds.count > maxBlockedTurnIds {
            state.blockedTurnIds.removeFirst(state.blockedTurnIds.count - maxBlockedTurnIds)
        }
    }

    private static func cacheTarget(
        _ state: inout InboundAudioGateState,
        turnId: Int,
        targetLang: LanguageCode
    ) {
        if state.turnTargetLang[turnId] == nil {
            state.turnTargetOrder.append(turnId)
        }
        state.turnTargetLang[turnId] = targetLang
        while state.turnTargetOrder.count > maxCachedTurnTargets {
            let evicted = state.turnTargetOrder.removeFirst()
            state.turnTargetLang.removeValue(forKey: evicted)
        }
    }

    private static func resolveBus(
        targetLang: LanguageCode?,
        state: InboundAudioGateState
    ) -> AudioOutputBus {
        if state.effectiveProfile == .sharedAirPods {
            return SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: targetLang,
                leftEarbudWearer: state.dualRouteWearer,
                partnerLanguage: state.partnerLangCode
            )
        }
        guard state.effectiveProfile == .dualRouteWhisper,
              state.dualRouteSupportsIndependentSplit else {
            return .defaultBus
        }
        switch state.dualRouteOutputPolicy {
        case .both:
            return .defaultBus
        case .earbudsOnly:
            return .earbudsOnly
        case .splitByLanguage:
            guard let targetLang else { return .defaultBus }
            let wearerLang: LanguageCode = state.dualRouteWearer == .thai ? .th : state.partnerLangCode
            return targetLang == wearerLang ? .earbudsOnly : .speakerOnly
        }
    }
}
