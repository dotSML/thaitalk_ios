import KhuuCore
import AVFoundation
import Foundation
import Observation
import os

/// Connection, live-session state, capabilities, diagnostics, health banners, and
/// audio-route/echo configuration for the Face-to-Face / Gathering coordinator.
@MainActor
@Observable
public final class SessionConnectionStore {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "SessionConnectionStore")
    public internal(set) var capabilities: LiveCapabilities?
    public internal(set) var devSettings: DevSettingsState
    public internal(set) var liveState: LiveStreamState = .idle
    public internal(set) var liveMode: String? = nil
    public internal(set) var activeManualSpeaker: LanguageCode? = nil
    public internal(set) var isMicMuted: Bool = false
    public internal(set) var errorMessage: String? = nil
    public internal(set) var diagnostics = LiveDiagnosticsState()
    public internal(set) var activeHealthBanner: LiveHealthEvent? = nil
    public internal(set) var authUnauthorized: Bool = false
    public internal(set) var isStreamStalled: Bool = false
    public internal(set) var lastRecoveryPhase: WebSocketRecoveryPhase = .idle
    public internal(set) var lastRecoveryMessage: String? = nil
    public internal(set) var preferredAudioProfile: KhuuAudioProfile
    public internal(set) var voiceIsolationWarningActive: Bool = false
    public internal(set) var voiceIsolationWarningDismissed: Bool = false

    public nonisolated static let tabletopVoiceIsolationWarningMessage =
        "Voice Isolation is on — open Control Center → Mic Mode → Wide Spectrum (or Standard) so the other person across the table is heard."

    struct CaptureTelemetryCounters: Sendable, Equatable {
        var gateClosedMs: Int = 0
        var shieldedMs: Int = 0
        var rejectedNoiseFrames: Int = 0
        var captureFramesIn: Int = 0
        var captureFramesSent: Int = 0
    }

    @ObservationIgnored var onUnauthorized: (() -> Void)?
    @ObservationIgnored var onServerSettingsChanged: (() -> Void)?
    @ObservationIgnored var onAudioConfigSyncedHook: (@MainActor () -> Void)?

    @ObservationIgnored var sessionGeneration: UInt64 = 0
    @ObservationIgnored var activeSessionSampleRateHz: Int? = nil
    @ObservationIgnored var pendingDeactivateAfterPlayback = false
    @ObservationIgnored var isInterrupted = false
    @ObservationIgnored var wasAutoMutedByInterruption = false
    @ObservationIgnored var capturePausedByInterruption = false

    @ObservationIgnored private let api: any KhuuAPIProviding
    @ObservationIgnored private let ws: any LiveWebSocketProviding
    @ObservationIgnored private let audioEngine: any LiveAudioEngineProviding
    @ObservationIgnored private let audioRoute: AudioRouteController
    @ObservationIgnored private let audioMeter: AudioMeterStore
    @ObservationIgnored private let persistence: LocalPersistence
    @ObservationIgnored private let haptics: HapticsController?
    @ObservationIgnored private let toastCenter: ToastCenter?

    @ObservationIgnored private let streamWatchdogLock = KhuuStateLock(initialState: LiveStreamWatchdog())
    @ObservationIgnored private var streamWatchdogTask: Task<Void, Never>?
    @ObservationIgnored private var lastWatchdogCaptureHealAttemptMs: Double = 0
    @ObservationIgnored private var lastNetworkReconnectSignalUptime: Double = 0
    private static let watchdogCaptureHealCooldownMs: Double = 1_500
    private static let networkReconnectCoalesceSeconds: Double = 0.5
    @ObservationIgnored private var lastFrameDiagnosticsSyncUptimeMs: Double = 0
    @ObservationIgnored private var pendingEchoGateSuppressedMs: Double = 0
    @ObservationIgnored private var lastSharedAirPodsNoticeShown: String?
    @ObservationIgnored private var lastDualRouteNoticeShown: String?
    @ObservationIgnored private var runtimeEchoLeakUntilUptimeMs: Double = 0
    @ObservationIgnored private var runtimeEchoLeakTriggerCount: Int = 0
    @ObservationIgnored private var lastEchoLeakTriggerUptimeMs: Double = 0
    @ObservationIgnored private var simultaneousEchoHoldUntilUptimeMs: Double = 0
    @ObservationIgnored private var echoLeakRecoveryTask: Task<Void, Never>?
    @ObservationIgnored private var simultaneousEchoRecoveryTask: Task<Void, Never>?
    @ObservationIgnored private var pendingDeactivateSafetyTask: Task<Void, Never>?
    /// Always-on zero-PII capture counters accumulated even when the Dev HUD is hidden.
    /// Lock-backed so audio-thread capture callbacks can record every 20 ms frame without
    /// hopping to the MainActor (and without getting gated by `shouldUpdateUI`).
    @ObservationIgnored private let captureTelemetryLock = KhuuStateLock(initialState: CaptureTelemetryCounters())
    @ObservationIgnored let sessionOptionsSnapshot = KhuuStateLock<LiveSessionStartOptions?>(initialState: nil)

    @ObservationIgnored private var settingsProvider: @MainActor () -> UserSettings = { UserSettings() }
    @ObservationIgnored private var speakerMemoryProvider: @MainActor () -> SpeakerMemory = { SpeakerMemory() }
    @ObservationIgnored private var recentContextProvider: @MainActor () -> [ContextMessage] = { [] }
    @ObservationIgnored private var audioEngineLeaseProvider: @MainActor () -> Bool = { false }
    @ObservationIgnored private var activeTurnsCountProvider: @MainActor () -> Int = { 0 }
    @ObservationIgnored private var updateSettingsHook: @MainActor (UserSettings) -> Void = { _ in }
    @ObservationIgnored private var persistSettingsHook: @MainActor () -> Void = {}
    @ObservationIgnored private var syncCarPlaySurfacesHook: @MainActor (Bool) -> Void = { _ in }
    @ObservationIgnored private var stopLiveSessionHook: @MainActor (Bool) -> Void = { _ in }
    @ObservationIgnored private var stopReplayHook: @MainActor () -> Void = {}
    @ObservationIgnored private var isPlayingLiveAudioProvider: @MainActor () -> Bool = { false }
    @ObservationIgnored private var hasReplayingTurnProvider: @MainActor () -> Bool = { false }
    @ObservationIgnored private var clearReplayingTurnHook: @MainActor () -> Void = {}
    @ObservationIgnored private var isAutoLivePausedForOfflineProvider: @MainActor () -> Bool = { false }

    static let guardrailErrorMessage = "Translation was withheld because it failed deterministic safety validation."

    public init(
        api: any KhuuAPIProviding,
        ws: any LiveWebSocketProviding,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        audioMeter: AudioMeterStore,
        persistence: LocalPersistence,
        haptics: HapticsController? = nil,
        toastCenter: ToastCenter? = nil,
        devSettings: DevSettingsState,
        preferredAudioProfile: KhuuAudioProfile = .tabletopSpeakerphone
    ) {
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.audioMeter = audioMeter
        self.persistence = persistence
        self.haptics = haptics
        self.toastCenter = toastCenter
        self.devSettings = devSettings
        self.preferredAudioProfile = preferredAudioProfile
    }

    func configure(
        settings: @escaping @MainActor () -> UserSettings,
        speakerMemory: @escaping @MainActor () -> SpeakerMemory,
        recentContext: @escaping @MainActor () -> [ContextMessage],
        hasAudioEngineLease: @escaping @MainActor () -> Bool,
        activeTurnsCount: @escaping @MainActor () -> Int,
        updateSettings: @escaping @MainActor (UserSettings) -> Void,
        persistSettings: @escaping @MainActor () -> Void,
        syncCarPlaySurfaces: @escaping @MainActor (Bool) -> Void,
        stopLiveSession: @escaping @MainActor (Bool) -> Void,
        stopReplay: @escaping @MainActor () -> Void,
        isPlayingLiveAudio: @escaping @MainActor () -> Bool,
        hasReplayingTurn: @escaping @MainActor () -> Bool,
        clearReplayingTurn: @escaping @MainActor () -> Void,
        isAutoLivePausedForOffline: @escaping @MainActor () -> Bool = { false }
    ) {
        settingsProvider = settings
        speakerMemoryProvider = speakerMemory
        recentContextProvider = recentContext
        audioEngineLeaseProvider = hasAudioEngineLease
        activeTurnsCountProvider = activeTurnsCount
        updateSettingsHook = updateSettings
        persistSettingsHook = persistSettings
        syncCarPlaySurfacesHook = syncCarPlaySurfaces
        stopLiveSessionHook = stopLiveSession
        stopReplayHook = stopReplay
        isPlayingLiveAudioProvider = isPlayingLiveAudio
        hasReplayingTurnProvider = hasReplayingTurn
        clearReplayingTurnHook = clearReplayingTurn
        isAutoLivePausedForOfflineProvider = isAutoLivePausedForOffline
    }

    private var settings: UserSettings { settingsProvider() }
    private var speakerMemory: SpeakerMemory { speakerMemoryProvider() }

    public var isAutoLiveActive: Bool {
        liveMode == "auto" && liveState != .idle
    }

    var isAutoLivePausedForOffline: Bool {
        isAutoLivePausedForOfflineProvider()
    }

    public var selectedAudioProfile: KhuuAudioProfile {
        preferredAudioProfile
    }

    var desiredCaptureProfile: KhuuAudioProfile {
        if audioRoute.isCarAudioRoute { return audioRoute.activeProfile }
        return preferredAudioProfile
    }

    var isIsolatedEarbudRoute: Bool {
        audioRoute.effectiveProfile == .sharedAirPods
            || audioRoute.effectiveProfile == .headsetEarbuds
            || (audioRoute.effectiveProfile == .dualRouteWhisper && settings.dualRouteOutputPolicy == .earbudsOnly)
    }

    private var isRuntimeEchoLeakActive: Bool {
        runtimeEchoLeakUntilUptimeMs > ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private var isSimultaneousEchoHoldActive: Bool {
        simultaneousEchoHoldUntilUptimeMs > ProcessInfo.processInfo.systemUptime * 1000.0
    }

    // MARK: - Capabilities, Auth & Errors

    /// Stores server-advertised capabilities without permanently overwriting the user's
    /// chosen `liveModel` / `liveTts` during a transient provider outage. Fallbacks are
    /// resolved session-scoped in `resolveEffectiveModel()` / `resolveEffectiveTts()`.
    func applyCapabilities(_ caps: LiveCapabilities) {
        capabilities = caps
    }

    /// Effective model for the next session/start snapshot, resolved through the shared
    /// `UserSettings.effectiveLiveModel(capabilities:)` helper (availability + Gathering
    /// forced LLM fallback) without permanently overwriting the user's saved choice.
    func resolveEffectiveModel() -> LiveModelId {
        settings.effectiveLiveModel(capabilities: capabilities)
    }

    /// Effective TTS backend for the next session/start snapshot, preserving the user's
    /// saved selection when the provider is transiently unavailable.
    func resolveEffectiveTts() -> LiveTtsBackend {
        let requested = settings.liveTts
        guard let caps = capabilities, !caps.ttsBackends.isEmpty else { return requested }
        if let current = caps.ttsBackends.first(where: { $0.id == requested }), current.available {
            return requested
        }
        return caps.defaultTts
    }

    func refreshCapabilities() async {
        do {
            let caps = try await api.fetchLiveCapabilities()
            applyCapabilities(caps)
            if authUnauthorized {
                authUnauthorized = false
            }
        } catch is CancellationError {
            return
        } catch {
            noteUnauthorizedIfNeeded(error)
            // Do not spam errors before user configures token; keep capability nil
            if !api.currentAPIToken().isEmpty {
                errorMessage = error.localizedDescription
            }
        }
    }

    func handleUnauthorized() {
        authUnauthorized = true
        onUnauthorized?()
    }

    func noteUnauthorizedIfNeeded(_ error: Error) {
        if case KhuuAPIError.unauthorized = error {
            handleUnauthorized()
        }
    }

    func dismissError() {
        errorMessage = nil
    }

    func dismissHealthBanner() {
        activeHealthBanner = nil
    }

    func passesGuardrail(
        sourceText: String,
        translation: String,
        targetLang: LanguageCode,
        sourceLang: LanguageCode? = nil
    ) -> Bool {
        let verdict = TranslationGuardrail.evaluate(
            sourceText: sourceText,
            outputText: translation,
            targetLang: targetLang,
            sourceLang: sourceLang
        )
        guard verdict.ok else {
            diagnostics.guardrailRejectCount += 1
            diagnostics.lastGuardrailReason = verdict.reason?.rawValue
            return false
        }
        return true
    }

    // MARK: - State Transitions

    func updateLiveState(_ newState: LiveStreamState) {
        if liveState != newState {
            liveState = newState
        }
        refreshVoiceIsolationWarning()
    }

    func resetTransientDiagnostics() {
        lastWatchdogCaptureHealAttemptMs = 0
        lastNetworkReconnectSignalUptime = 0
        lastFrameDiagnosticsSyncUptimeMs = 0
        pendingEchoGateSuppressedMs = 0
        diagnostics.aecActive = true
        diagnostics.sampleRateHz = 16_000
        diagnostics.isBluetoothRoute = false
        diagnostics.narrowbandDetected = false
        diagnostics.clippingRatio = 0
        diagnostics.isFullDuplex = false
        diagnostics.rtfShedding = false
        diagnostics.lastHealthEvent = nil
        diagnostics.sessionModel = nil
        diagnostics.sttBackend = nil
        diagnostics.sttRegion = nil
        diagnostics.wsRttMs = nil
        diagnostics.frameRms = 0
        diagnostics.noiseFloor = 0.005
        diagnostics.pendingServerRestartKeys = []
        diagnostics.reconnectAttempts = 0
        diagnostics.playbackUnderrunCount = 0
        diagnostics.speakingRateWpm = nil
        diagnostics.latestTurnTelemetry = nil
        diagnostics.gateOpen = false
        diagnostics.shieldReason = nil
        diagnostics.micLowWarning = false
        diagnostics.speechConfidence = 0
        diagnostics.rejectedNoiseConfidence = 0
        diagnostics.isAmbientNoisy = false
        diagnostics.dualRouteSplitActive = false
        diagnostics.guardrailRejectCount = 0
        diagnostics.echoGateSuppressedMs = 0
        diagnostics.agentTextActive = false
        diagnostics.firstAudioLatencyMs = nil
        diagnostics.captionFlickerRate = 0
        diagnostics.wsReconnectCount = 0
        diagnostics.activeEngine = nil
        diagnostics.engineSubMode = nil
        diagnostics.simultaneousActive = false
        diagnostics.isStreamStalled = false
        diagnostics.lastGuardrailReason = nil
        activeHealthBanner = nil
        captureTelemetryLock.withLock { $0 = CaptureTelemetryCounters() }
        refreshVoiceIsolationWarning()
    }

    func captureTelemetrySnapshot() -> CaptureTelemetryCounters {
        captureTelemetryLock.withLock { $0 }
    }

    /// Nonisolated, lock-protected capture telemetry accumulation safe to call from the
    /// audio render/capture thread for every frame (including `shouldUpdateUI == false`).
    nonisolated func recordCaptureFrameTelemetry(_ event: CaptureFrameEvent) {
        let eventFrames = event.framesPCM16.count + event.framesBase64.count
        let gateClosedDelta = event.gateOpen ? 0 : 20
        let shieldedDelta = event.shielded ? 20 : 0
        let rejectedNoiseDelta = event.rejectedNoiseConfidence >= 0.62 ? 1 : 0
        captureTelemetryLock.withLock { counters in
            counters.captureFramesIn += max(1, eventFrames)
            counters.captureFramesSent += eventFrames
            counters.gateClosedMs += gateClosedDelta
            counters.shieldedMs += shieldedDelta
            counters.rejectedNoiseFrames += rejectedNoiseDelta
        }
    }

    func syncFrameDiagnostics(_ event: CaptureFrameEvent, recordTelemetry: Bool = true) {
        // Always-on zero-PII capture counters: accumulate even when the Dev HUD is off so
        // session_end telemetry remains informative in production. Audio-thread callers
        // record every frame up front and pass `recordTelemetry: false` here so UI frames
        // are not double-counted.
        if recordTelemetry {
            recordCaptureFrameTelemetry(event)
        }
        let hudVisible = devSettings.enabled && devSettings.showHud
        guard hudVisible else {
            // Dev HUD is hidden in normal use. Only propagate the two fields that affect
            // non-HUD behavior, and only when they actually change, so frame telemetry
            // cannot fire continuous @Observable notifications while the HUD is offscreen.
            if diagnostics.isAmbientNoisy != event.isAmbientNoisy {
                diagnostics.isAmbientNoisy = event.isAmbientNoisy
            }
            if diagnostics.sampleRateHz != event.sampleRate {
                diagnostics.sampleRateHz = event.sampleRate
            }
            return
        }
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
        let newShieldReason = event.shielded ? event.shieldReason.rawValue : "open"
        let micLowWarning = event.gateOpen && event.frameRms < 0.0025
        let previousShieldGating = (diagnostics.shieldReason ?? "open") != "open"
        let discreteChanged =
            diagnostics.gateOpen != event.gateOpen ||
            previousShieldGating != event.shielded ||
            (diagnostics.shieldReason ?? "open") != newShieldReason ||
            diagnostics.isAmbientNoisy != event.isAmbientNoisy ||
            diagnostics.sampleRateHz != event.sampleRate ||
            diagnostics.micLowWarning != micLowWarning
        let continuousDue = nowMs - lastFrameDiagnosticsSyncUptimeMs >= 50.0
        if event.shielded {
            pendingEchoGateSuppressedMs += 20
        }
        guard discreteChanged || continuousDue else { return }
        lastFrameDiagnosticsSyncUptimeMs = nowMs
        diagnostics.frameRms = event.frameRms
        diagnostics.noiseFloor = event.noiseFloor
        diagnostics.gateOpen = event.gateOpen
        diagnostics.shieldReason = newShieldReason
        diagnostics.sampleRateHz = event.sampleRate
        diagnostics.clippingRatio = event.clippingRatio
        diagnostics.micLowWarning = micLowWarning
        diagnostics.speechConfidence = event.speechConfidence
        diagnostics.rejectedNoiseConfidence = event.rejectedNoiseConfidence
        diagnostics.isAmbientNoisy = event.isAmbientNoisy
        if pendingEchoGateSuppressedMs > 0 {
            diagnostics.echoGateSuppressedMs += pendingEchoGateSuppressedMs
            pendingEchoGateSuppressedMs = 0
        }
    }

    // MARK: - Server Dev Config & Session Options

    func effectiveServerDevConfig() -> ServerDevConfig? {
        guard devSettings.enabled else { return nil }
        var cfg = devSettings.server
        if devSettings.showHud {
            cfg.emitTurnTelemetry = true
        }
        return cfg.isEmpty ? nil : cfg
    }

    private func resolveEffectiveStt(for model: LiveModelId, gatheringMode: Bool) -> LiveSttBackend {
        let currentSettings = settings
        if gatheringMode { return .sonioxSttRtV6 }
        guard model.supportsSttSelection else { return currentSettings.liveStt }
        guard let caps = capabilities, !caps.sttBackends.isEmpty else { return currentSettings.liveStt }
        if let current = caps.sttBackends.first(where: { $0.id == currentSettings.liveStt }), current.available {
            return currentSettings.liveStt
        }
        if let fallback = caps.sttBackends.first(where: { $0.id == caps.defaultStt && $0.available }) {
            return fallback.id
        }
        return caps.sttBackends.first(where: { $0.available })?.id ?? currentSettings.liveStt
    }

    private static let simultaneousEchoHoldMs = 8_000

    private func savedVoiceId(
        raw: String?,
        enabled: Bool,
        turnMode: String,
        settings: UserSettings
    ) -> String? {
        guard settings.voiceCloningEnabled,
              !settings.gatheringMode,
              turnMode == "auto",
              enabled else { return nil }
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    func buildSessionStartOptions(direction: LiveDirection, turnMode: String) -> LiveSessionStartOptions {
        let currentSettings = settings
        let rate = activeSessionSampleRateHz ?? (audioRoute.isNarrowbandHardware ? 8_000 : 16_000)
        let isGatheringSession = currentSettings.gatheringMode && turnMode == "auto"
        let effectiveModel: LiveModelId
        let effectiveTts: LiveTtsBackend
        let requestedModel: LiveModelId = currentSettings.liveModel
        let resolvedModel = currentSettings.effectiveLiveModel(
            capabilities: capabilities,
            gatheringActive: false
        )
        let resolvedTts = resolveEffectiveTts()
        if isGatheringSession && !resolvedModel.supportsGathering {
            effectiveModel = capabilities?.defaultProModel ?? .sonioxGeminiPolish
            effectiveTts = capabilities?.defaultTts ?? .sonioxTtsRtV2
        } else if requestedModel == .geminiLiveDuplex1 && turnMode == "manual" {
            effectiveModel = capabilities?.defaultModel ?? .sonioxGeminiPolish
            effectiveTts = capabilities?.defaultTts ?? .sonioxTtsRtV2
        } else {
            effectiveModel = resolvedModel
            effectiveTts = resolvedTts
        }
        let effectiveStt = resolveEffectiveStt(for: effectiveModel, gatheringMode: isGatheringSession)
        let savedEnVoiceId = savedVoiceId(
            raw: currentSettings.savedEnVoiceId,
            enabled: currentSettings.useSavedEnVoice,
            turnMode: turnMode,
            settings: currentSettings
        )
        let savedThVoiceId = savedVoiceId(
            raw: currentSettings.savedThVoiceId,
            enabled: currentSettings.useSavedThVoice,
            turnMode: turnMode,
            settings: currentSettings
        )
        let options = LiveSessionStartOptions(
            direction: direction,
            partnerLang: currentSettings.partnerLanguage,
            turnMode: turnMode,
            liveModel: effectiveModel,
            liveTts: effectiveTts,
            liveStt: effectiveStt,
            tone: currentSettings.defaultTone,
            enSpeakerGender: currentSettings.enSpeakerGender,
            thSpeakerGender: currentSettings.thSpeakerGender,
            enSpeakerName: currentSettings.enSpeakerName,
            thSpeakerName: currentSettings.thSpeakerName,
            speakerMemory: speakerMemory,
            recentContext: recentContextProvider(),
            scenePreset: currentSettings.scenePreset,
            sessionGlossary: currentSettings.sessionGlossary,
            pausePacing: currentSettings.pausePacing,
            inputSampleRate: rate,
            ambientNoisy: diagnostics.isAmbientNoisy,
            gatheringMode: isGatheringSession,
            gatheringAutoClone: currentSettings.voiceCloningEnabled,
            textOnly: !currentSettings.autoPlayAudio,
            devConfig: effectiveServerDevConfig(),
            partnerProfile: currentSettings.partnerProfile,
            simultaneousSpeech: currentSettings.simultaneousSpeech && effectiveModel.supportsSimultaneousSpeech,
            binaryAudioEnabled: devSettings.enabled ? devSettings.client.binaryAudioEnabled : true,
            kpa2Enabled: devSettings.enabled ? devSettings.client.kpa2Enabled : true,
            enVoiceId: savedEnVoiceId,
            thVoiceId: savedThVoiceId,
            voiceAutoMatch: currentSettings.voiceAutoMatch
        )
        sessionOptionsSnapshot.withLock { $0 = options }
        return options
    }

    // MARK: - Stream Watchdog

    nonisolated private static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    /// Production watchdog timestamps are monotonic uptime, but existing tests and legacy
    /// callers may inject wall-clock `Date` milliseconds. Translate wall-clock inputs into
    /// the monotonic domain so mixed clocks never synthesize multi-day stalls.
    nonisolated private static func normalizedWatchdogNowMs(_ nowMs: Double) -> Double {
        guard nowMs.isFinite else { return monotonicNowMs() }
        let mono = monotonicNowMs()
        let wall = Date().timeIntervalSince1970 * 1000.0
        if abs(nowMs - wall) < abs(nowMs - mono) {
            return mono + (nowMs - wall)
        }
        return nowMs
    }

    /// Records a valid inbound server frame for both translation-stall tracking and
    /// connected-socket liveness. Malformed frames must never call this.
    func noteServerFrameReceived(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0) {
        let safeNowMs = Self.normalizedWatchdogNowMs(nowMs)
        let wasStalled = streamWatchdogLock.withLock { $0.noteServerFrame(nowMs: safeNowMs) }
        if wasStalled || isStreamStalled {
            isStreamStalled = false
            diagnostics.isStreamStalled = false
        }
    }

    /// Application-layer pongs prove only socket liveness; they refresh the connected
    /// socket liveness clock without masking an upstream translation stall.
    func noteSocketInbound(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0) {
        let safeNowMs = Self.normalizedWatchdogNowMs(nowMs)
        guard ws.currentRecoverySnapshot().phase == .connected else { return }
        _ = streamWatchdogLock.withLock { watchdog in
            watchdog.evaluateSocketLiveness(
                isConnected: true,
                lastInboundAtMs: safeNowMs,
                nowMs: safeNowMs
            )
        }
    }

    /// Control-only frames (guardrail verdicts, empty turnComplete) refresh transport
    /// liveness without clearing translation-stall or deaf-ASR unanswered-speech timers.
    func noteControlFrameReceived(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0) {
        let safeNowMs = Self.normalizedWatchdogNowMs(nowMs)
        streamWatchdogLock.withLock { watchdog in
            _ = watchdog.noteControlFrameReceived(nowMs: safeNowMs)
        }
    }

    /// Records local confirmed speech (e.g. gated/authenticated utterance audio) for the
    /// Auto-mode deaf-ASR watchdog. Safe to call from the capture audio thread.
    nonisolated func noteConfirmedSpeechFrame(
        durationMs: Double = 20,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0
    ) {
        let safeNowMs = Self.normalizedWatchdogNowMs(nowMs)
        streamWatchdogLock.withLock { watchdog in
            watchdog.noteConfirmedSpeechFrame(durationMs: durationMs, nowMs: safeNowMs)
        }
    }

    /// Applies additive client recovery snapshots: clears transient stall/reconnect UI
    /// when the socket is closed or retries are exhausted while preserving active session data.
    func applyRecoverySnapshot(_ snapshot: WebSocketRecoverySnapshot) {
        lastRecoveryPhase = snapshot.phase
        lastRecoveryMessage = snapshot.message
        guard snapshot.shouldClearTransientState || snapshot.isTerminal else { return }
        isStreamStalled = false
        diagnostics.isStreamStalled = false
        diagnostics.reconnectAttempts = 0
        streamWatchdogLock.withLock { $0.reset() }
        if liveState == .connecting || liveState == .reconnecting {
            liveState = .idle
        }
    }

    func evaluateStreamWatchdog(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0) {
        let safeNowMs = Self.normalizedWatchdogNowMs(nowMs)
        let currentLiveMode = liveMode
        let currentLiveState = liveState
        let recoveryPhase = ws.currentRecoverySnapshot().phase
        let isSocketConnected = currentLiveMode != nil && recoveryPhase == .connected
        let activeTurns = activeTurnsCountProvider()
        let voiceDetected = audioMeter.isVoiceDetected
        let decisions = streamWatchdogLock.withLock { watchdog -> (StreamWatchdogDecision, SocketLivenessDecision) in
            let decision = watchdog.evaluate(
                liveMode: currentLiveMode,
                liveState: currentLiveState,
                activeTurnsCount: activeTurns,
                isVoiceDetected: voiceDetected,
                nowMs: safeNowMs
            )
            let socketDecision = watchdog.evaluateSocketLiveness(
                isConnected: isSocketConnected,
                nowMs: safeNowMs
            )
            return (decision, socketDecision)
        }
        let decision = decisions.0
        let socketDecision = decisions.1
        if decision.stallStateChanged {
            isStreamStalled = decision.stalled
            diagnostics.isStreamStalled = decision.stalled
        }
        // Proactively heal dead capture when the watchdog sees unanswered speech or a
        // visibly listening/connecting Auto session whose microphone stopped running,
        // instead of waiting for the full socket forced-reconnect deadline.
        let isAutoReadyState = currentLiveState == .listening || currentLiveState == .connecting
        if isAutoLiveActive, decision.stalled || (isAutoReadyState && !audioEngine.isCaptureRequestedOrActive) {
            healAutoLiveCaptureFromWatchdogIfNeeded()
        }
        if decision.shouldForceReconnect || socketDecision.shouldForceReconnect {
            let reasonTag: String
            if socketDecision.shouldForceReconnect {
                reasonTag = "socket_stale"
            } else if currentLiveState == .translating || activeTurns > 0 {
                reasonTag = "translation_stall"
            } else {
                reasonTag = "unanswered_speech"
            }
            Self.logger.notice(
                "Stream watchdog forcing live WS reconnect (trigger=\(reasonTag, privacy: .public), liveState=\(currentLiveState.rawValue, privacy: .public), activeTurns=\(activeTurns, privacy: .public))"
            )
            ws.forceReconnect(reason: .watchdog)
        }
    }

    private func healAutoLiveCaptureFromWatchdogIfNeeded() {
        guard isAutoLiveActive,
              !isAutoLivePausedForOfflineProvider(),
              !isMicMuted,
              !isInterrupted,
              !capturePausedByInterruption,
              !audioEngine.isCaptureRequestedOrActive else { return }
        let nowMs = Self.monotonicNowMs()
        if lastWatchdogCaptureHealAttemptMs > 0,
           nowMs - lastWatchdogCaptureHealAttemptMs < Self.watchdogCaptureHealCooldownMs {
            return
        }
        lastWatchdogCaptureHealAttemptMs = nowMs
        healAutoLiveCaptureIfNeeded()
    }

    func startStreamWatchdog() {
        streamWatchdogTask?.cancel()
        lastWatchdogCaptureHealAttemptMs = 0
        let baselineMs = Self.monotonicNowMs()
        streamWatchdogLock.withLock { watchdog in
            watchdog.lastServerFrameAtMs = baselineMs
            watchdog.awaitingServerSinceMs = nil
        }
        streamWatchdogTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { return }
                self.evaluateStreamWatchdog()
            }
        }
    }

    func stopStreamWatchdog() {
        streamWatchdogTask?.cancel()
        streamWatchdogTask = nil
    }

    func resetStreamWatchdog() {
        streamWatchdogLock.withLock { $0.reset() }
        isStreamStalled = false
    }

    func markStreamWatchdogBaselineNow() {
        let baselineMs = Self.monotonicNowMs()
        streamWatchdogLock.withLock { watchdog in
            watchdog.reset()
            watchdog.lastServerFrameAtMs = baselineMs
        }
        isStreamStalled = false
    }

    // MARK: - Echo Leak & Full Duplex

    func updateEchoShieldFullDuplex() {
        if let sessionModel = diagnostics.sessionModel, !sessionModel.isEmpty {
            let effectiveAec = !audioEngine.isCapturing || audioEngine.isVoiceProcessingActive
            diagnostics.isFullDuplex = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: liveMode ?? "auto",
                sessionModel: sessionModel,
                aecActive: effectiveAec || isIsolatedEarbudRoute,
                runtimeEchoLeak: isRuntimeEchoLeakActive,
                duplexMode: devSettings.enabled ? devSettings.client.duplexMode : "auto"
            )
        }
        syncAudioConfig()
    }

    func resetRuntimeEchoLeakState(resetSimultaneousHold: Bool = true) {
        echoLeakRecoveryTask?.cancel()
        echoLeakRecoveryTask = nil
        runtimeEchoLeakUntilUptimeMs = 0
        runtimeEchoLeakTriggerCount = 0
        lastEchoLeakTriggerUptimeMs = 0
        if resetSimultaneousHold {
            resetSimultaneousEchoHold()
        }
    }

    private func resetSimultaneousEchoHold() {
        simultaneousEchoRecoveryTask?.cancel()
        simultaneousEchoRecoveryTask = nil
        simultaneousEchoHoldUntilUptimeMs = 0
    }

    private func scheduleEchoLeakRecovery(cooldownMs: Double) {
        echoLeakRecoveryTask?.cancel()
        let expectedGen = sessionGeneration
        echoLeakRecoveryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(cooldownMs)))
            guard !Task.isCancelled, let self else { return }
            self.echoLeakRecoveryTask = nil
            self.performEchoLeakRecoveryIfDue(expectedGen: expectedGen)
        }
    }

    private func performEchoLeakRecoveryIfDue(expectedGen: UInt64) {
        guard liveMode != nil, sessionGeneration == expectedGen else { return }
        guard !isRuntimeEchoLeakActive else { return }
        updateEchoShieldFullDuplex()
        if activeHealthBanner?.code == .echoLeak {
            activeHealthBanner = nil
        }
        ws.send(
            .ambientUpdate(
                ambientNoisy: diagnostics.isAmbientNoisy,
                aecActive: diagnostics.aecActive,
                outputIsolated: isIsolatedEarbudRoute
            )
        )
    }

    internal func echoLeakTimingSnapshotForTesting(
        nowUptimeMs: Double = ProcessInfo.processInfo.systemUptime * 1000.0
    ) -> (cooldownRemainingMs: Double, simultaneousHoldRemainingMs: Double) {
        (
            cooldownRemainingMs: max(0, runtimeEchoLeakUntilUptimeMs - nowUptimeMs),
            simultaneousHoldRemainingMs: max(0, simultaneousEchoHoldUntilUptimeMs - nowUptimeMs)
        )
    }

    /// Test seam: expires echo-leak cooldowns immediately and runs the same recovery path.
    internal func completeEchoLeakRecoveryForTesting() {
        echoLeakRecoveryTask?.cancel()
        echoLeakRecoveryTask = nil
        simultaneousEchoRecoveryTask?.cancel()
        simultaneousEchoRecoveryTask = nil
        runtimeEchoLeakUntilUptimeMs = 0
        simultaneousEchoHoldUntilUptimeMs = 0
        performEchoLeakRecoveryIfDue(expectedGen: sessionGeneration)
    }

    /// Parses the additive backend `asr_stall` detail contract:
    /// space/semicolon-delimited `key=value` tokens containing a positive
    /// `consecutiveStalls=<n>` value (e.g.
    /// `"loudSpeechRunMs=18200 sinceLastAcceptedTokenMs=18400 consecutiveStalls=2"`).
    public nonisolated static func parseConsecutiveStalls(from detail: String?) -> Int {
        guard let detail, !detail.isEmpty else { return 0 }
        for rawToken in detail.split(whereSeparator: { $0.isWhitespace || $0 == ";" }) {
            guard rawToken.hasPrefix("consecutiveStalls=") else { continue }
            let value = rawToken.dropFirst("consecutiveStalls=".count)
            guard !value.isEmpty,
                  value.allSatisfy({ $0.isNumber }),
                  let parsed = Int(value),
                  parsed > 0 else { return 0 }
            return parsed
        }
        return 0
    }

    func handleHealthEvent(_ event: LiveHealthEvent) {
        diagnostics.lastHealthEvent = event
        if event.code == .echoLeak {
            guard handleEchoLeakBranch() else { return }
        } else if event.code == .rtfShedding {
            diagnostics.rtfShedding = true
        }
        if event.code == .asrStall, isAutoLiveActive {
            // Proactively check capture and socket liveness on the first asr_stall
            // frame instead of waiting for repeated stalls before reacting.
            healAutoLiveCaptureIfNeeded()
            if ws.currentRecoverySnapshot().phase == .connected {
                ws.probeLiveness()
            }
            if Self.parseConsecutiveStalls(from: event.detail) >= 2 {
                Self.logger.notice(
                    "Consecutive backend asr_stall escalation forcing live WS reconnect (trigger=asr_stall_escalation)"
                )
                ws.forceReconnect(reason: .watchdog)
            }
        }
        if event.severity == "warn" || event.severity == "error" {
            activeHealthBanner = event
        }
    }

    private func handleEchoLeakBranch() -> Bool {
        // Isolated earbuds / headphones cannot acoustically leak into the microphone:
        // ignore the full-duplex downgrade, simultaneous hold, and stale banner entirely.
        if isIsolatedEarbudRoute {
            return false
        }
        let nowUptimeMs = ProcessInfo.processInfo.systemUptime * 1000.0
        if nowUptimeMs - lastEchoLeakTriggerUptimeMs < 60_000 {
            runtimeEchoLeakTriggerCount = min(4, runtimeEchoLeakTriggerCount + 1)
        } else {
            runtimeEchoLeakTriggerCount = 1
        }
        lastEchoLeakTriggerUptimeMs = nowUptimeMs
        let cooldownMs: Double
        switch runtimeEchoLeakTriggerCount {
        case 1: cooldownMs = 5_000
        case 2: cooldownMs = 10_000
        default: cooldownMs = 18_000
        }
        runtimeEchoLeakUntilUptimeMs = nowUptimeMs + cooldownMs
        simultaneousEchoHoldUntilUptimeMs = nowUptimeMs + Double(Self.simultaneousEchoHoldMs)
        simultaneousEchoRecoveryTask?.cancel()
        let expectedGen = sessionGeneration
        simultaneousEchoRecoveryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Self.simultaneousEchoHoldMs))
            guard !Task.isCancelled, let self else { return }
            self.simultaneousEchoRecoveryTask = nil
            guard self.liveMode != nil, self.sessionGeneration == expectedGen else { return }
            guard !self.isSimultaneousEchoHoldActive else { return }
            self.syncAudioConfig()
        }
        diagnostics.isFullDuplex = false
        syncAudioConfig()
        scheduleEchoLeakRecovery(cooldownMs: cooldownMs)
        return true
    }

    // MARK: - Audio Config & Route Lifecycle

    func applyAudioProfile(_ profile: KhuuAudioProfile) {
        resetRuntimeEchoLeakState(resetSimultaneousHold: false)
        preferredAudioProfile = profile
        persistence.saveAudioProfileRaw(profile.rawValue)
        audioRoute.setPreferredProfile(
            profile,
            intent: liveMode == "manual" ? .handheldDirectional : .tabletopFarField
        )
        if isIsolatedEarbudRoute {
            resetSimultaneousEchoHold()
        }
        syncAudioConfig()
    }

    /// Pure policy deciding whether VPIO (`AUVoiceIO`) should be bypassed for the active/effective
    /// route profile:
    /// - Shared AirPods requires plain stereo A2DP `AURemoteIO` (and must stay bypassed while
    ///   activating or awaiting HFP→A2DP negotiation to prevent VPIO flip-flopping).
    /// - DualRoute Whisper uses `.multiRoute` + `kAudioOutputUnitProperty_ChannelMap`, which
    ///   `AUVoiceIO` rejects (`'dfcm'` -50 / `kAudioUnitErr_PropertyNotInUse` -10850).
    public nonisolated static func shouldBypassVoiceProcessing(
        activeProfile: KhuuAudioProfile,
        effectiveProfile: KhuuAudioProfile,
        isSessionActivating: Bool,
        isSharedAirPodsSessionConfigured: Bool,
        isDualRouteSessionConfigured: Bool = false
    ) -> Bool {
        if effectiveProfile == .sharedAirPods || effectiveProfile == .dualRouteWhisper {
            return true
        }
        if activeProfile == .sharedAirPods && (isSessionActivating || isSharedAirPodsSessionConfigured) {
            return true
        }
        if activeProfile == .dualRouteWhisper && (isSessionActivating || isDualRouteSessionConfigured) {
            return true
        }
        return false
    }

    /// Default VPIO uplink AGC setting by route/mode: disabled for tabletop speakerphone,
    /// DualRoute tabletop mic, Shared AirPods, and Gathering mode to prevent pause noise pumping
    /// and post-owner ducking of softer across-the-table speakers.
    public nonisolated static func defaultVoiceProcessingAGC(
        for profile: KhuuAudioProfile,
        gatheringMode: Bool
    ) -> Bool {
        if gatheringMode { return false }
        switch profile {
        case .tabletopSpeakerphone, .dualRouteWhisper, .sharedAirPods:
            return false
        case .headsetEarbuds, .carAudio:
            return true
        }
    }

    private func applyDevAudioConfig(
        to cfg: inout AudioCaptureConfig,
        sonioxEligible: Bool
    ) {
        let c = devSettings.client
        cfg.aecConfirmedOn = c.echoCancellation
        cfg.voiceProcessingAGC = c.voiceProcessingAGC
        cfg.vpioAdvancedDucking = c.vpioAdvancedDucking
        cfg.neuralVadEnabled = c.neuralVadEnabled
        cfg.ambientSoundAnalysisEnabled = c.ambientSoundAnalysisEnabled
        let cutoff = c.highPassCutoffHz.isFinite ? c.highPassCutoffHz : 75
        cfg.highPassCutoffHz = max(40, min(250, cutoff))
        cfg.sileroVadEnabled = c.sileroVadEnabled
        cfg.sileroComputeUnits = c.sileroComputeUnits == "cpuAndNeuralEngine"
            ? "cpuAndNeuralEngine"
            : "cpuOnly"
        cfg.captureHpfOrder4 = c.captureHpfOrder4
        cfg.upwardLevelerEnabled = c.upwardLevelerEnabled
        cfg.impulseClampEnabled = c.impulseClampEnabled
        cfg.twoTierBargeInEnabled = c.twoTierBargeInEnabled
        cfg.kpa2Enabled = c.kpa2Enabled
        cfg.benchmarkRecordingEnabled = c.benchmarkRecordingEnabled
        switch c.whisperSafeMode {
        case "off": cfg.whisperSafe = false
        case "on": cfg.whisperSafe = true
        default:
            // Keep far-field tabletop speakerphone capture on the soft-voice
            // whisper-safe thresholds; restaurant noise must not flip auto off
            // and jump thresholds 5.5×.
            cfg.whisperSafe = audioRoute.effectiveProfile == .tabletopSpeakerphone
                ? true
                : !diagnostics.isAmbientNoisy
        }
        cfg.outputBusGain = c.outputBusGain
        cfg.allowOverUnityOutputGain = true
        cfg.playbackHighPassCutoffHz = c.playbackHighPassCutoffHz
        cfg.playbackPeakLimiterEnabled = c.playbackPeakLimiterEnabled
        cfg.ttsOnsetRampMs = c.ttsOnsetRampMs
        cfg.vpioColdStartOnsetRampMs = c.vpioColdStartOnsetRampMs
        cfg.playbackFirstBurstCushionMs = c.playbackFirstBurstCushionMs
        cfg.speechGateConfig = LiveSpeechGateConfig(
            idleRmsMin: c.speechGateIdleRmsMin,
            idleFloorMult: c.speechGateIdleFloorMult,
            playbackRmsMin: c.speechGatePlaybackRmsMin,
            hangoverMs: c.speechGateHangoverMs,
            playbackHangoverMs: c.speechGatePlaybackHangoverMs,
            preRollMs: c.speechGatePreRollMs,
            minOnsetMs: c.speechGateMinOnsetMs,
            openStreamDuringAecPlayback: sonioxEligible ? c.openStreamDuringAecPlayback : nil,
            postPlaybackOpenWindowMs: sonioxEligible ? LiveSpeechGate.defaultPostPlaybackOpenWindowMs : nil,
            conversationalHoldMs: sonioxEligible ? c.conversationalHoldMs : nil,
            comfortFloorGain: sonioxEligible ? c.comfortFloorGain : nil,
            comfortFloorCrossfadeMs: sonioxEligible ? LiveSpeechGate.defaultComfortFloorCrossfadeMs : nil
        )
        cfg.echoPostPlaybackGateMs = max(0, min(800, c.echoPostPlaybackGateMs))
        cfg.bargeInFadeOutMs = max(0, min(300, c.bargeInFadeOutMs))
        let widen = audioRoute.requiresEchoWidening
        cfg.echoShieldConfig = AdaptiveEchoShieldConfig(
            decayMinMs: widen ? max(c.echoDecayMinMs, 540) : c.echoDecayMinMs,
            decayMaxMs: widen ? max(c.echoDecayMaxMs, 1180) : c.echoDecayMaxMs
        )
    }

    private func applyDefaultAudioConfig(
        to cfg: inout AudioCaptureConfig,
        sonioxEligible: Bool
    ) {
        cfg.bargeInFadeOutMs = 25
        cfg.aecConfirmedOn = true
        cfg.voiceProcessingAGC = Self.defaultVoiceProcessingAGC(
            for: audioRoute.effectiveProfile,
            gatheringMode: settings.gatheringMode
        )
        cfg.vpioAdvancedDucking = false
        cfg.outputBusGain = 0.88
        cfg.allowOverUnityOutputGain = false
        cfg.playbackHighPassCutoffHz = PlaybackAudioConditioner.defaultHighPassCutoffHz
        cfg.playbackPeakLimiterEnabled = true
        cfg.ttsOnsetRampMs = 20
        cfg.vpioColdStartOnsetRampMs = 200
        cfg.neuralVadEnabled = true
        cfg.ambientSoundAnalysisEnabled = true
        cfg.sileroVadEnabled = true
        cfg.sileroComputeUnits = "cpuOnly"
        cfg.captureHpfOrder4 = true
        cfg.highPassCutoffHz = 75.0
        cfg.upwardLevelerEnabled = true
        cfg.impulseClampEnabled = true
        cfg.twoTierBargeInEnabled = true
        cfg.kpa2Enabled = true
        cfg.benchmarkRecordingEnabled = false
        cfg.whisperSafe = true
        cfg.speechGateConfig = LiveSpeechGateConfig(
            preRollMs: LiveSpeechGate.preRollMs,
            minOnsetMs: LiveSpeechGate.softOnsetMs,
            openStreamDuringAecPlayback: sonioxEligible ? false : nil,
            postPlaybackOpenWindowMs: sonioxEligible ? LiveSpeechGate.defaultPostPlaybackOpenWindowMs : nil,
            conversationalHoldMs: sonioxEligible ? LiveSpeechGate.defaultConversationalHoldMs : nil,
            comfortFloorGain: sonioxEligible ? LiveSpeechGate.defaultComfortFloorGain : nil,
            comfortFloorCrossfadeMs: sonioxEligible ? LiveSpeechGate.defaultComfortFloorCrossfadeMs : nil
        )
        cfg.echoPostPlaybackGateMs = AdaptiveEchoShield.postPlaybackGateDefaultMs
        let widen = audioRoute.requiresEchoWidening
        cfg.echoShieldConfig = AdaptiveEchoShieldConfig(
            decayMinMs: widen ? AdaptiveEchoShield.routeWidenedDecayMinDefaultMs : nil,
            decayMaxMs: widen ? 1180 : AdaptiveEchoShield.decayMaxDefaultMs
        )
    }

    func syncAudioConfig() {
        defer { onAudioConfigSyncedHook?() }
        guard audioEngineLeaseProvider() else { return }
        let currentSettings = settings
        let desiredTabletopMode = devSettings.enabled ? devSettings.client.tabletopSessionMode : "videoChat"
        if audioRoute.tabletopSessionMode != desiredTabletopMode {
            audioRoute.tabletopSessionMode = desiredTabletopMode
            if audioRoute.isSessionDesiredActive,
               audioRoute.activeProfile == .tabletopSpeakerphone {
                _ = audioRoute.ensureActive(
                    profile: .tabletopSpeakerphone,
                    intent: audioRoute.activeCaptureIntent
                )
            }
        }
        var cfg = AudioCaptureConfig()
        cfg.turnMode = liveMode ?? "auto"
        cfg.voiceOutputMuted = !currentSettings.autoPlayAudio
        cfg.hardwareTailMs = audioRoute.outputLatencyMs
        // Lock narrowband mode to active WS session rate so PCM sample rate never drifts mid-session.
        if let activeRate = activeSessionSampleRateHz {
            cfg.narrowbandMode = (activeRate <= 8_000)
        } else {
            cfg.narrowbandMode = audioRoute.isNarrowbandHardware
        }
        cfg.dualRouteTopology = audioRoute.dualRouteTopology
        cfg.dualRouteSplitActive = audioRoute.effectiveProfile == .dualRouteWhisper
            && audioRoute.dualRouteTopology.supportsIndependentSplit
        cfg.stereoEarbudSplitActive = audioRoute.effectiveProfile == .sharedAirPods
            && audioRoute.isSharedAirPodsStereoReady
        cfg.headsetOutputIsolated = isIsolatedEarbudRoute
        let effectiveModel = resolveEffectiveModel()
        let activeEngineId = diagnostics.activeEngine ?? ""
        let sessionModel = diagnostics.sessionModel ?? ""
        let isSonioxActiveEngine =
            activeEngineId == "soniox_sts_v6" ||
            activeEngineId == "soniox_gemini_polish" ||
            activeEngineId == "soniox-direct" ||
            sessionModel.hasPrefix("soniox-stt-rt-v6")
        let isSonioxRequestedModel =
            effectiveModel == .sonioxStsV6 ||
            effectiveModel == .sonioxGeminiPolish ||
            effectiveModel == .sonioxDirect
        let sonioxEligible = isSonioxActiveEngine
            || (activeEngineId.isEmpty && sessionModel.isEmpty && isSonioxRequestedModel)
        cfg.isSonioxIdlePauseEligible = liveMode == "auto" && sonioxEligible
        cfg.idleSilencePauseMs = devSettings.enabled
            ? max(0, devSettings.client.idleSilencePauseMs)
            : 8_000

        if devSettings.enabled {
            applyDevAudioConfig(to: &cfg, sonioxEligible: sonioxEligible)
        } else {
            applyDefaultAudioConfig(to: &cfg, sonioxEligible: sonioxEligible)
        }

        if Self.shouldBypassVoiceProcessing(
            activeProfile: audioRoute.activeProfile,
            effectiveProfile: audioRoute.effectiveProfile,
            isSessionActivating: audioRoute.isSessionActivating,
            isSharedAirPodsSessionConfigured: audioRoute.isSharedAirPodsSessionConfigured,
            isDualRouteSessionConfigured: audioRoute.isDualRouteSessionConfigured
        ) {
            // VoiceProcessingIO collapses Shared AirPods A2DP to mono and rejects DualRoute
            // `.multiRoute` properties (`'dfcm'` -50 / ChannelMap -10850). Use plain AURemoteIO
            // and keep it stable while those profiles activate or negotiate stereo.
            cfg.aecConfirmedOn = false
            cfg.voiceProcessingAGC = false
        }

        let effectiveAec = cfg.aecConfirmedOn && (liveMode == nil || !audioEngine.isCapturing || audioEngine.isVoiceProcessingActive)
        if let sessionModel = diagnostics.sessionModel, !sessionModel.isEmpty {
            diagnostics.isFullDuplex = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: liveMode ?? "auto",
                sessionModel: sessionModel,
                aecActive: effectiveAec || isIsolatedEarbudRoute,
                runtimeEchoLeak: isRuntimeEchoLeakActive,
                duplexMode: devSettings.enabled ? devSettings.client.duplexMode : "auto"
            )
        }
        let effectiveSimultaneous = currentSettings.simultaneousSpeech
            && currentSettings.autoPlayAudio
            && (liveMode ?? "auto") == "auto"
            && effectiveModel.supportsSimultaneousSpeech
            && !isSimultaneousEchoHoldActive
            && (effectiveAec || isIsolatedEarbudRoute)
        if effectiveSimultaneous {
            // Keep full-duplex active while simultaneous mid-utterance output plays
            // even if the longer escalating full-duplex echo latch is still settling.
            diagnostics.isFullDuplex = true
        }
        cfg.fullDuplex = diagnostics.isFullDuplex
        cfg.simultaneousSpeech = effectiveSimultaneous
        cfg.simultaneousSpeakerDuckGain = devSettings.enabled
            ? devSettings.client.simultaneousSpeakerDuckGain
            : 0.62

        diagnostics.aecActive = effectiveAec
        diagnostics.isBluetoothRoute = audioRoute.isBluetoothRoute
        diagnostics.narrowbandDetected = cfg.narrowbandMode
        diagnostics.dualRouteSplitActive = cfg.dualRouteSplitActive || cfg.stereoEarbudSplitActive
        diagnostics.simultaneousActive = effectiveSimultaneous
        audioEngine.updateConfig(cfg)
        refreshVoiceIsolationWarning()
    }

    // MARK: - Tabletop Voice Isolation Warning

    /// Pure predicate for the tabletop/car Auto Live Voice Isolation warning banner.
    public nonisolated static func shouldShowVoiceIsolationWarning(
        liveMode: String?,
        profile: KhuuAudioProfile,
        microphoneMode: AVCaptureDevice.MicrophoneMode,
        dismissed: Bool = false
    ) -> Bool {
        guard !dismissed, liveMode == "auto", microphoneMode == .voiceIsolation else {
            return false
        }
        return profile == .tabletopSpeakerphone || profile == .carAudio
    }

    public var shouldShowVoiceIsolationWarning: Bool {
        // Touch the observable mirror so SwiftUI re-evaluates when refresh runs.
        _ = voiceIsolationWarningActive
        return Self.shouldShowVoiceIsolationWarning(
            liveMode: liveMode,
            profile: audioRoute.effectiveProfile,
            microphoneMode: audioRoute.effectiveMicrophoneMode,
            dismissed: voiceIsolationWarningDismissed
        )
    }

    func dismissVoiceIsolationWarning() {
        voiceIsolationWarningDismissed = true
    }

    func refreshVoiceIsolationWarning() {
        let applicable = Self.shouldShowVoiceIsolationWarning(
            liveMode: liveMode,
            profile: audioRoute.effectiveProfile,
            microphoneMode: audioRoute.effectiveMicrophoneMode
        )
        if voiceIsolationWarningActive != applicable {
            voiceIsolationWarningActive = applicable
        }
        if !applicable, voiceIsolationWarningDismissed {
            voiceIsolationWarningDismissed = false
        }
    }

    func handleAudioRouteDidChange() {
        audioEngine.notifyAudioRouteChanged()
        resetRuntimeEchoLeakState(resetSimultaneousHold: isIsolatedEarbudRoute)
        if audioRoute.activeProfile == .sharedAirPods,
           let notice = audioRoute.fallbackNotice {
            if notice != lastSharedAirPodsNoticeShown {
                lastSharedAirPodsNoticeShown = notice
                toastCenter?.show(.init(id: "shared-airpods-route", message: notice, tone: .warning, placement: .top))
            }
        } else {
            lastSharedAirPodsNoticeShown = nil
        }
        if audioRoute.activeProfile == .dualRouteWhisper,
           let notice = audioRoute.fallbackNotice {
            if notice != lastDualRouteNoticeShown {
                lastDualRouteNoticeShown = notice
                toastCenter?.show(.init(id: "dual-route-whisper-route", message: notice, tone: .warning, placement: .top))
            }
        } else {
            lastDualRouteNoticeShown = nil
        }
        let desiredRate = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        if handleAudioRouteRateChangeIfNeeded(desiredRate: desiredRate) {
            return
        }
        syncAudioConfig()
        healAutoLiveCaptureIfNeeded()
        if isAutoLiveActive {
            ws.send(
                .ambientUpdate(
                    ambientNoisy: diagnostics.isAmbientNoisy,
                    aecActive: diagnostics.aecActive,
                    outputIsolated: isIsolatedEarbudRoute
                )
            )
            syncCarPlaySurfacesHook(true)
        }
    }

    /// Restarts Auto Live capture when hardware activation failed asynchronously or the engine
    /// rolled back capture after a route/VPIO failure, so the UI never shows "Listening" with
    /// dead capture. Never restarts while muted or interrupted.
    func healAutoLiveCaptureIfNeeded() {
        guard isAutoLiveActive,
              !isAutoLivePausedForOfflineProvider(),
              !isMicMuted,
              !isInterrupted,
              !capturePausedByInterruption,
              !audioEngine.isCaptureRequestedOrActive else { return }
        _ = audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField)
        if audioRoute.isSessionActive {
            audioEngine.startCapture(clearManualBuffer: false)
        }
    }

    private func handleAudioRouteRateChangeIfNeeded(desiredRate: Int) -> Bool {
        guard isAutoLiveActive,
              let activeRate = activeSessionSampleRateHz,
              activeRate != desiredRate else { return false }
        // Cleanly reconnect Auto Live when switching between 8 kHz narrowband and 16 kHz wideband
        // so the server's inputSampleRate always matches captured PCM.
        activeSessionSampleRateHz = desiredRate
        syncAudioConfig()
        ws.send(
            .ambientUpdate(
                ambientNoisy: diagnostics.isAmbientNoisy,
                aecActive: diagnostics.aecActive,
                outputIsolated: isIsolatedEarbudRoute
            )
        )
        audioEngine.startCapture(clearManualBuffer: false)
        ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
        ws.forceReconnect(reason: .sampleRateChanged)
        syncCarPlaySurfacesHook(true)
        return true
    }

    func handleAutoCarProfileChanged(connected: Bool, portName: String?) {
        let msg: String
        if connected {
            let label = portName.flatMap { $0.isEmpty ? nil : $0 } ?? "CarPlay"
            msg = "\(label) connected — switched to Car Audio profile."
        } else {
            msg = "CarPlay disconnected — restored \(audioRoute.activeProfile.displayName)."
        }
        toastCenter?.show(.init(id: "car-audio-route", message: msg, tone: .info, placement: .top))
        if isAutoLiveActive {
            syncCarPlaySurfacesHook(true)
        }
    }

    func resetNetworkHandoffCoalescing() {
        lastNetworkReconnectSignalUptime = 0
    }

    /// Coalesces network path transitions (Wi-Fi <-> cellular / offline -> online /
    /// foreground resume) so rapid NWPathMonitor bursts cannot trigger duplicate
    /// reconnect storms, while still waking a socket waiting in reconnect backoff.
    private func triggerAutoLiveNetworkReconnectIfNeeded() {
        let now = ProcessInfo.processInfo.systemUptime
        if lastNetworkReconnectSignalUptime > 0,
           now - lastNetworkReconnectSignalUptime < Self.networkReconnectCoalesceSeconds {
            return
        }
        lastNetworkReconnectSignalUptime = now
        if ws.currentRecoverySnapshot().phase == .reconnecting {
            ws.reconnectNowIfWaiting()
        } else {
            ws.forceReconnect(reason: .networkChanged)
        }
    }

    func handleNetworkBecameOnline() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            // Covers both paused backoff retries and half-open sockets that survived an offline transition.
            triggerAutoLiveNetworkReconnectIfNeeded()
            syncCarPlaySurfacesHook(true)
        }
    }

    func handleNetworkInterfaceChanged() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            triggerAutoLiveNetworkReconnectIfNeeded()
        }
    }

    func handleForegroundNetworkResume() {
        guard isAutoLiveActive else { return }
        ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
        if ws.currentRecoverySnapshot().phase == .connected {
            ws.probeLiveness()
        } else {
            triggerAutoLiveNetworkReconnectIfNeeded()
            syncCarPlaySurfacesHook(true)
        }
        healAutoLiveCaptureIfNeeded()
    }

    func handleAudioInterruption(began: Bool, shouldResume: Bool) {
        if began {
            handleAudioInterruptionBegan()
        } else {
            handleAudioInterruptionEnded(shouldResume: shouldResume)
        }
    }

    private func handleAudioInterruptionBegan() {
        if isAutoLiveActive {
            stopReplayHook()
            ws.send(.cancelPlayback(turnId: nil))
            if !isInterrupted {
                wasAutoMutedByInterruption = !isMicMuted
            }
            isInterrupted = true
            capturePausedByInterruption = true
            isMicMuted = true
            updateLiveState(.muted)
            audioMeter.update(level: 0)
            audioMeter.updateVoiceDetected(false)
            audioEngine.setMuted(true)
            audioEngine.stopCapture()
            audioEngine.flushLivePlayback()
            syncCarPlaySurfacesHook(true)
        } else if liveMode == "manual" {
            stopLiveSessionHook(true)
        } else {
            stopReplayHook()
        }
    }

    private func handleAudioInterruptionEnded(shouldResume: Bool) {
        guard isAutoLiveActive else {
            isInterrupted = false
            wasAutoMutedByInterruption = false
            capturePausedByInterruption = false
            return
        }
        isInterrupted = false
        if isAutoLivePausedForOfflineProvider() {
            // Offline pause owns capture resume: never activate capture or unmute here.
            if shouldResume {
                if wasAutoMutedByInterruption {
                    wasAutoMutedByInterruption = false
                    isMicMuted = false
                }
                capturePausedByInterruption = false
            } else {
                wasAutoMutedByInterruption = false
                capturePausedByInterruption = true
                isMicMuted = true
                updateLiveState(.muted)
                audioEngine.setMuted(true)
                audioMeter.update(level: 0)
                audioMeter.updateVoiceDetected(false)
                syncCarPlaySurfacesHook(true)
            }
            return
        }
        if shouldResume {
            if audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) {
                capturePausedByInterruption = false
                audioEngine.startCapture(clearManualBuffer: false)
                if wasAutoMutedByInterruption {
                    wasAutoMutedByInterruption = false
                    setMicMuted(false)
                }
            } else {
                wasAutoMutedByInterruption = false
                capturePausedByInterruption = true
                isMicMuted = true
                updateLiveState(.muted)
                audioEngine.setMuted(true)
                errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to resume."
                syncCarPlaySurfacesHook(true)
            }
        } else {
            // Stay visibly muted rather than showing "Listening" while capture is stopped.
            wasAutoMutedByInterruption = false
            capturePausedByInterruption = true
            isMicMuted = true
            updateLiveState(.muted)
            audioEngine.setMuted(true)
            audioMeter.update(level: 0)
            audioMeter.updateVoiceDetected(false)
            syncCarPlaySurfacesHook(true)
        }
    }

    func setMicMuted(_ muted: Bool) {
        guard isAutoLiveActive else { return }
        guard isMicMuted != muted else { return }
        let needsCaptureResume = !muted && capturePausedByInterruption
        if needsCaptureResume {
            guard audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) else {
                errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to resume."
                syncCarPlaySurfacesHook(true)
                return
            }
            capturePausedByInterruption = false
        }
        isMicMuted = muted
        wasAutoMutedByInterruption = false
        audioEngine.setMuted(muted)
        audioRoute.setHardwareInputMuted(muted)
        haptics?.play(muted ? .micMuted : .micUnmuted)
        if muted {
            updateLiveState(.muted)
            audioMeter.update(level: 0)
            audioMeter.updateVoiceDetected(false)
        } else {
            let shouldStartCapture = needsCaptureResume
                || (isAutoLiveActive
                    && !isInterrupted
                    && !capturePausedByInterruption
                    && !isAutoLivePausedForOfflineProvider()
                    && !audioEngine.isCapturing)
            if shouldStartCapture {
                _ = audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField)
                audioEngine.startCapture(clearManualBuffer: false)
            }
            updateLiveState(.listening)
        }
        syncCarPlaySurfacesHook(true)
    }

    // MARK: - Microphone Probe & Pending Deactivation

    func presentSystemMicrophoneModes() async {
        let engine = audioEngine
        await audioRoute.presentSystemMicrophoneModes(
            isCaptureAlreadyActive: isAutoLiveActive || liveMode == "manual",
            startProbe: {
                try await engine.startMicModeProbe()
            },
            stopProbe: {
                engine.stopMicModeProbe()
            }
        )
    }

    func stopMicrophoneModeProbe() {
        audioRoute.stopMicrophoneModeProbe()
    }

    private func recoverAutoLiveAfterMediaServicesReset() {
        // Offline pause or an active phone-call interruption owns capture/mute state;
        // defer recovery until that lifecycle resumes the session.
        if isAutoLivePausedForOfflineProvider() || isInterrupted || capturePausedByInterruption {
            syncCarPlaySurfacesHook(true)
            return
        }
        if audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) {
            syncAudioConfig()
            audioEngine.setMuted(isMicMuted)
            audioEngine.startCapture(clearManualBuffer: false)
        } else {
            capturePausedByInterruption = true
            isMicMuted = true
            updateLiveState(.muted)
            audioEngine.setMuted(true)
            errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to resume."
        }
        syncCarPlaySurfacesHook(true)
    }

    func handleMediaServicesReset() {
        resetRuntimeEchoLeakState()
        if isAutoLiveActive {
            recoverAutoLiveAfterMediaServicesReset()
        } else if liveMode == "manual" {
            stopLiveSessionHook(true)
        } else {
            clearReplayingTurnHook()
        }
    }

    func schedulePendingDeactivateSafetyTimer() {
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(20))
            guard !Task.isCancelled, let self,
                  self.pendingDeactivateAfterPlayback,
                  self.liveMode == nil else { return }
            self.pendingDeactivateAfterPlayback = false
            self.pendingDeactivateSafetyTask = nil
            self.audioEngine.stopAll()
            self.audioRoute.deactivate()
        }
    }

    func cancelPendingDeactivateSafetyTimer() {
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = nil
    }

    func maybeDeactivateAfterTrailingPlayback() {
        guard pendingDeactivateAfterPlayback,
              liveMode == nil,
              !isPlayingLiveAudioProvider(),
              !audioEngine.hasPendingLivePlayback,
              !hasReplayingTurnProvider() else { return }
        pendingDeactivateAfterPlayback = false
        cancelPendingDeactivateSafetyTimer()
        audioEngine.stopAll()
        audioRoute.deactivate()
    }

    func markStandalonePlaybackIfNeeded() {
        guard liveMode == nil else { return }
        pendingDeactivateAfterPlayback = true
        schedulePendingDeactivateSafetyTimer()
    }
}
