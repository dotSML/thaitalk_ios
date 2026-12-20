import KhuuCore
import AVFAudio
import Foundation
import Observation
import UIKit

/// Main @Observable coordinator for Face-to-Face and Gathering live translation sessions.
@MainActor
@Observable
public final class ConversationViewModel {
    public var settings: UserSettings
    public var speakerMemory: SpeakerMemory
    public var turns: [ConversationTurn]
    public var viewingTurnIndexFromEnd: Int = 0
    public var devSettings: DevSettingsState
    public var panesSwapped: Bool
    public var sideBySide: Bool
    public var capabilities: LiveCapabilities?
    public var onServerSettingsChanged: (() -> Void)?
    public var onUnauthorized: (() -> Void)?

    public private(set) var liveState: LiveStreamState = .idle
    public private(set) var liveMode: String? = nil // "auto" or "manual"
    public private(set) var activeManualSpeaker: LanguageCode? = nil
    public private(set) var recordingElapsedSeconds: Int = 0
    public private(set) var isMicMuted: Bool = false
    public private(set) var isPlayingLiveAudio: Bool = false
    public private(set) var replayingTurnId: String? = nil
    public private(set) var replayingSlow: Bool = false
    public private(set) var audioLevel: Double = 0
    public private(set) var isVoiceDetected: Bool = false
    public private(set) var isSendingText: Bool = false
    private var textWorkGeneration: UInt64 = 0
    public private(set) var errorMessage: String? = nil
    public private(set) var activeTurns: [LiveTurnSnapshot] = []
    public private(set) var gatheringSpeakers: [GatheringSpeakerProfile] = []
    public private(set) var diagnostics = LiveDiagnosticsState()
    public private(set) var activeHealthBanner: LiveHealthEvent? = nil
    public private(set) var authUnauthorized: Bool = false
    public private(set) var isHoldingFinalizedTurn: Bool = false
    public private(set) var isStreamStalled: Bool = false
    public private(set) var checkingMeaningTurnId: String? = nil

    public let api: any KhuuAPIProviding
    public let audioRoute: AudioRouteController
    public let keychain: KeychainStore
    private let ws: any LiveWebSocketProviding
    private let audioEngine: any LiveAudioEngineProviding
    private var audioEngineLease: AudioEngineOwnershipLease?
    private let persistence: LocalPersistence
    private let haptics: HapticsController?
    private let liveActivity: LiveActivityController?
    private let carPlayWidgetSync: CarPlayWidgetSyncController?
    private let networkMonitor: NetworkMonitor?
    private let offlineService: OfflineTranslationService?
    private let toastCenter: ToastCenter?
    private let micPermissionProvider: (@Sendable () async -> Bool)?
    private let turnBuffer = LiveTurnBuffer()
    private let handshakeBuffer = ManualHandshakeBuffer()

    // 24-entry true-LRU WAV cache for instant replay & slow mode, also byte-bounded.
    private var ttsCache: [String: Data] = [:]
    private var ttsCacheOrder: [String] = []
    private var ttsCacheBytes: Int = 0
    private static let maxTtsCacheBytes = 16 * 1024 * 1024
    private var activeManualFallbackTask: Task<Void, Never>?
    private var manualCompletionDeadlineTask: Task<Void, Never>?
    private let manualFallbackDelayMs: UInt64
    private let manualHardDeadlineMs: UInt64
    private var isManualFallbackInFlight = false
    private var preferredAudioProfile: KhuuAudioProfile = .tabletopSpeakerphone
    private var lastPersistedSettings: UserSettings?
    private var isInterrupted = false
    private let sessionOptionsSnapshot = KhuuStateLock<LiveSessionStartOptions?>(initialState: nil)
    private var recordingTimerTask: Task<Void, Never>?
    private var stalePruneTask: Task<Void, Never>?
    private var sessionGeneration: UInt64 = 0
    private var replayGeneration: UInt64 = 0
    private var isStartingAutoLive = false
    private var activeSessionSampleRateHz: Int? = nil
    private var pendingDeactivateAfterPlayback = false
    private var wasAutoMutedByInterruption = false
    private var capturePausedByInterruption = false
    private var echoLeakRecoveryTask: Task<Void, Never>?
    private var runtimeEchoLeakUntilUptimeMs: Double = 0
    private var runtimeEchoLeakTriggerCount: Int = 0
    private var lastEchoLeakTriggerUptimeMs: Double = 0
    private var simultaneousEchoHoldUntilUptimeMs: Double = 0
    private var simultaneousEchoRecoveryTask: Task<Void, Never>?
    private var committedTurnCount: Int = 0
    private var turnsRevision: UInt64 = 0
    private var cachedCarPlayHistorySlice: [ConversationTurn] = []
    private var cachedCarPlayHistoryRevision: UInt64 = .max
    private var pendingPhoneticEnrichments: [PendingPhoneticEnrichment] = []
    private var activePhoneticEnrichTask: Task<Void, Never>?
    private var lastFrameDiagnosticsSyncUptimeMs: Double = 0
    private var pendingEchoGateSuppressedMs: Double = 0
    private var lastSharedAirPodsNoticeShown: String?
    private var lastFrameSpeechAtMs: Double = 0
    private var lastMutedToastAtMs: Double = 0
    private var lastConnectionWarningHapticAtMs: Double = 0
    private var lastSpeechGateHapticAtMs: Double = 0
    private var wasGateOpenLastFrame = false
    private var finalizedHoldTask: Task<Void, Never>?
    private var streamWatchdogTask: Task<Void, Never>?
    private var volatileDebounceTask: Task<Void, Never>?
    private var playbackProgressTask: Task<Void, Never>?
    private var carPlaySyncTask: Task<Void, Never>?
    private var lastCarPlaySurfaceSyncMs: Double = 0
    /// Keep CarPlay/Live Activity mirroring within the phone screen's ~150 ms live-text cadence.
    private static let carPlaySurfaceSyncMinIntervalMs: Double = 120
    internal static let streamStallThresholdMs: Double = 6_000
    private var streamWatchdog = LiveStreamWatchdog()
    private var turnSignatures = TurnSignatureRegistry()
    private var lastTurnCommitMonotonicMs: Double? = nil
    private var pendingDeactivateSafetyTask: Task<Void, Never>? = nil
    private var isBackTranslationInFlight = false
    private var playbackProgressTracker = LivePlaybackProgressTracker()
    public private(set) var activePlaybackTargetLang: LanguageCode? = nil

    private struct PendingPhoneticEnrichment {
        let turnId: String
        let thaiText: String
        let partnerLanguage: PartnerLanguage
        let expectedOriginalText: String
        let expectedTranslatedText: String
    }

    private var isRuntimeEchoLeakActive: Bool {
        runtimeEchoLeakUntilUptimeMs > ProcessInfo.processInfo.systemUptime * 1000.0
    }

    /// Simultaneous Speech uses its own fixed 45 s echo-leak cooldown matching the
    /// server's SIMULTANEOUS_ECHO_COOLDOWN_MS (independent of the escalating
    /// full-duplex latch so mid-utterance TTS never resumes out of sync).
    private var isSimultaneousEchoHoldActive: Bool {
        simultaneousEchoHoldUntilUptimeMs > ProcessInfo.processInfo.systemUptime * 1000.0
    }

    /// Earbud/headphone routes whose output is acoustically isolated from the microphone.
    private var isIsolatedEarbudRoute: Bool {
        audioRoute.effectiveProfile == .sharedAirPods
            || audioRoute.effectiveProfile == .headsetEarbuds
            || (audioRoute.effectiveProfile == .dualRouteWhisper && settings.dualRouteOutputPolicy == .earbudsOnly)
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
        micPermissionProvider: (@Sendable () async -> Bool)? = nil
    ) {
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.persistence = persistence
        self.keychain = keychain
        self.haptics = haptics
        self.liveActivity = liveActivity
        self.carPlayWidgetSync = carPlayWidgetSync
        self.networkMonitor = networkMonitor
        self.offlineService = offlineService
        self.toastCenter = toastCenter
        self.manualFallbackDelayMs = manualFallbackDelayMs
        self.manualHardDeadlineMs = manualHardDeadlineMs ?? max(20_000, manualFallbackDelayMs * 2)
        self.micPermissionProvider = micPermissionProvider

        self.settings = persistence.loadSettings()
        self.speakerMemory = persistence.loadSpeakerMemory()
        let loadedTurns = persistence.loadTurns()
        self.turns = loadedTurns
        self.committedTurnCount = loadedTurns.count
        self.devSettings = persistence.loadDevSettings()
        self.panesSwapped = persistence.loadPanesSwapped()
        self.sideBySide = persistence.loadSideBySide()
        self.lastPersistedSettings = self.settings

        if let rawProfile = persistence.loadAudioProfileRaw(),
           let savedProfile = KhuuAudioProfile(rawValue: rawProfile) {
            self.preferredAudioProfile = savedProfile
            audioRoute.setPreferredProfile(savedProfile)
        }

        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
        toastCenter?.hapticsEnabled = settings.hapticsEnabled
        liveActivity?.isEnabled = settings.carPlayLiveActivityEnabled

        wireCallbacks(wireAudioRouteCallbacks: wireAudioRouteCallbacks)
        offlineService?.onSpeakingStateChanged = { [weak self] active in
            self?.audioEngine.setExternalSpeechActive(active)
        }
        syncAudioConfig()
        KhuuCarPlayAppBridge.shared.update(
            snapshot: nil,
            recentTurns: carPlayHistoryTurns(),
            isSessionActive: false,
            turnsRevision: turnsRevision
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

    public var isAutoLiveActive: Bool {
        liveMode == "auto" && liveState != .idle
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
            Task { [weak self] in await self?.startAutoLive() }
        }
    }

    public func applyCapabilities(_ caps: LiveCapabilities) {
        capabilities = caps
        var settingsChanged = false
        if !caps.models.isEmpty {
            let current = caps.models.first(where: { $0.id == settings.liveModel })
            let appleOfflineUnsupported = settings.liveModel == .appleOffline && settings.partnerLanguage == .et
            if appleOfflineUnsupported || (settings.liveModel != .appleOffline && (current == nil || current?.available == false)) {
                settings.liveModel = caps.defaultModel
                settingsChanged = true
            }
        }
        if !caps.ttsBackends.isEmpty {
            let currentTts = caps.ttsBackends.first(where: { $0.id == settings.liveTts })
            if currentTts == nil || currentTts?.available == false {
                settings.liveTts = caps.defaultTts
                settingsChanged = true
            }
        }
        if settingsChanged {
            persistSettings()
        }
    }

    public func refreshCapabilities() async {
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

    public func handleUnauthorized() {
        authUnauthorized = true
        onUnauthorized?()
    }

    private func noteUnauthorizedIfNeeded(_ error: Error) {
        if case KhuuAPIError.unauthorized = error {
            handleUnauthorized()
        }
    }

    /// Reconnects active Auto Live socket after server URL or token changes in Settings.
    public func handleServerSettingsChanged() {
        onServerSettingsChanged?()
        guard isAutoLiveActive else { return }
        ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
        ws.forceReconnect(reason: .serverConfigChanged)
    }

    // MARK: - Persistence & Settings Mutations

    public func persistSettings() {
        let previous = lastPersistedSettings ?? settings
        lastPersistedSettings = settings
        let wasLiveActivityEnabled = liveActivity?.isEnabled ?? false
        persistence.saveSettings(settings)
        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
        toastCenter?.hapticsEnabled = settings.hapticsEnabled
        liveActivity?.isEnabled = settings.carPlayLiveActivityEnabled
        if !settings.carPlayLiveActivityEnabled {
            liveActivity?.end()
        }
        if previous.autoPlayAudio && !settings.autoPlayAudio {
            audioEngine.flushLivePlayback()
            stopReplay()
        }
        syncAudioConfig()
        guard isAutoLiveActive else { return }
        let connectTimeChanged =
            previous.liveModel != settings.liveModel ||
            previous.liveTts != settings.liveTts ||
            previous.liveStt != settings.liveStt ||
            previous.enSpeakerName != settings.enSpeakerName ||
            previous.thSpeakerName != settings.thSpeakerName
        ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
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
            liveActivity?.start(snapshot: currentCarPlaySnapshot())
        }
        syncCarPlaySurfaces(immediate: true)
    }

    public func persistSpeakerMemory() {
        persistence.saveSpeakerMemory(speakerMemory)
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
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
        persistence.saveDevSettings(devSettings)
        syncAudioConfig()
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.send(.devConfigUpdate(effectiveServerDevConfig()))
        }
    }

    private func effectiveServerDevConfig() -> ServerDevConfig? {
        guard devSettings.enabled else { return nil }
        var cfg = devSettings.server
        if devSettings.showHud {
            cfg.emitTurnTelemetry = true
        }
        return cfg.isEmpty ? nil : cfg
    }

    public func cycleTone() {
        settings.defaultTone = settings.defaultTone.next
        persistSettings()
    }

    public func toggleVoiceOutput() {
        settings.autoPlayAudio.toggle()
        if !settings.autoPlayAudio {
            audioEngine.flushLivePlayback()
            stopReplay()
        }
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

    /// User-selected audio profile, even when capture is idle (AVAudioSession is activated lazily).
    public var selectedAudioProfile: KhuuAudioProfile {
        preferredAudioProfile
    }

    public func applyAudioProfile(_ profile: KhuuAudioProfile) {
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

    private var desiredCaptureProfile: KhuuAudioProfile {
        if audioRoute.isCarAudioRoute { return audioRoute.activeProfile }
        return preferredAudioProfile
    }

    public func presentSystemMicrophoneModes() async {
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

    public func stopMicrophoneModeProbe() {
        audioRoute.stopMicrophoneModeProbe()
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
            Task { [weak self] in await self?.startAutoLive() }
        }
    }

    public func clearConversation() {
        turns.removeAll()
        committedTurnCount = 0
        turnsRevision &+= 1
        pendingPhoneticEnrichments.removeAll()
        viewingTurnIndexFromEnd = 0
        gatheringSpeakers.removeAll()
        turnBuffer.clear()
        activeTurns = []
        turnSignatures.reset()
        lastTurnCommitMonotonicMs = nil
        clearTtsCache()
        persistence.saveTurns([])
        if isAutoLiveActive {
            syncCarPlaySurfaces(immediate: true)
        } else {
            syncCarPlayAppBridge(snapshot: nil)
        }
    }

    public func dismissError() {
        errorMessage = nil
    }

    public func dismissHealthBanner() {
        activeHealthBanner = nil
    }

    public func updateGatheringSpeaker(speakerId: String, customName: String?, gender: SpeakerGender?) {
        if let idx = gatheringSpeakers.firstIndex(where: { $0.speakerId == speakerId }) {
            if let customName {
                let trimmed = customName.trimmingCharacters(in: .whitespacesAndNewlines)
                gatheringSpeakers[idx].customName = trimmed.isEmpty ? nil : trimmed
            }
            if let gender {
                gatheringSpeakers[idx].gender = gender
            }
        }
        if isAutoLiveActive {
            ws.send(.gatheringSpeakerUpdate(speakerId: speakerId, customName: customName, gender: gender))
        }
    }

    // MARK: - Unified System Audio Lifecycle Handlers (invoked by AppContainer or AudioRouteController)

    public func handleAudioRouteDidChange() {
        // A route change (e.g. speakerphone -> AirPods/headphones) invalidates a prior
        // echo-leak latch; give acoustic AEC/full-duplex another chance instead of staying
        // half-duplex for the rest of a long session. Simultaneous Speech's 45 s cooldown
        // clears early only when moving to an acoustically isolated earbud route, matching
        // the server (which clears its hold on `outputIsolated: true`).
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
        let desiredRate = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        if isAutoLiveActive, let activeRate = activeSessionSampleRateHz, activeRate != desiredRate {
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
            syncCarPlaySurfaces(immediate: true)
            return
        }
        syncAudioConfig()
        if isAutoLiveActive {
            ws.send(
                .ambientUpdate(
                    ambientNoisy: diagnostics.isAmbientNoisy,
                    aecActive: diagnostics.aecActive,
                    outputIsolated: isIsolatedEarbudRoute
                )
            )
            syncCarPlaySurfaces(immediate: true)
        }
    }

    public func handleAutoCarProfileChanged(connected: Bool, portName: String?) {
        let msg: String
        if connected {
            let label = (portName?.isEmpty == false) ? (portName ?? "CarPlay") : "CarPlay"
            msg = "\(label) connected — switched to Car Audio profile."
        } else {
            msg = "CarPlay disconnected — restored \(audioRoute.activeProfile.displayName)."
        }
        toastCenter?.show(.init(id: "car-audio-route", message: msg, tone: .info, placement: .top))
        if isAutoLiveActive {
            syncCarPlaySurfaces(immediate: true)
        }
    }

    public func handleAudioInterruption(began: Bool, shouldResume: Bool) {
        if began {
            if isAutoLiveActive {
                isInterrupted = true
                ws.send(.cancelPlayback(turnId: nil))
                wasAutoMutedByInterruption = !isMicMuted
                capturePausedByInterruption = true
                isMicMuted = true
                updateLiveState(.muted)
                updateAudioLevel(0)
                updateVoiceDetected(false)
                audioEngine.setMuted(true)
                audioEngine.stopCapture()
                audioEngine.flushLivePlayback()
                syncCarPlaySurfaces(immediate: true)
            } else if liveMode == "manual" {
                stopLiveSession(flushPlayback: true)
            } else {
                stopReplay()
            }
        } else {
            guard isAutoLiveActive else {
                isInterrupted = false
                wasAutoMutedByInterruption = false
                capturePausedByInterruption = false
                return
            }
            isInterrupted = false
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
                    syncCarPlaySurfaces(immediate: true)
                }
            } else {
                // Stay visibly muted rather than showing "Listening" while capture is stopped.
                wasAutoMutedByInterruption = false
                capturePausedByInterruption = true
                isMicMuted = true
                updateLiveState(.muted)
                audioEngine.setMuted(true)
                updateAudioLevel(0)
                updateVoiceDetected(false)
                syncCarPlaySurfaces(immediate: true)
            }
        }
    }

    public func handleMediaServicesReset() {
        resetRuntimeEchoLeakState()
        if isAutoLiveActive {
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
            syncCarPlaySurfaces(immediate: true)
        } else if liveMode == "manual" {
            stopLiveSession(flushPlayback: true)
        } else {
            replayingTurnId = nil
        }
    }

    // MARK: - Live Audio Session Control

    public func toggleAutoLive() {
        if isAutoLiveActive {
            stopLiveSession()
        } else {
            Task { [weak self] in await self?.startAutoLive() }
        }
    }

    public func toggleMute() {
        guard isAutoLiveActive else { return }
        setMicMuted(!isMicMuted)
    }

    public func setMicMuted(_ muted: Bool) {
        guard isAutoLiveActive else { return }
        guard isMicMuted != muted else { return }
        let needsCaptureResume = !muted && capturePausedByInterruption
        if needsCaptureResume {
            guard audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) else {
                errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to resume."
                syncCarPlaySurfaces(immediate: true)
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
            updateAudioLevel(0)
            updateVoiceDetected(false)
        } else {
            if needsCaptureResume {
                audioEngine.startCapture(clearManualBuffer: false)
            }
            updateLiveState(.listening)
        }
        syncCarPlaySurfaces(immediate: true)
    }

    public func handleNetworkBecameOnline() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            // Covers both paused backoff retries and half-open sockets that survived an offline transition.
            ws.forceReconnect(reason: .networkChanged)
            syncCarPlaySurfaces(immediate: true)
        }
    }

    public func handleNetworkInterfaceChanged() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.forceReconnect(reason: .networkChanged)
        }
    }

    public func replayLastIncomingTurn(slow: Bool = false) {
        guard let last = turns.last else { return }
        Task { [weak self] in await self?.replayTurn(last, slow: slow) }
    }

    public func startAutoLive() async {
        guard !isStartingAutoLive else { return }
        isStartingAutoLive = true
        defer { isStartingAutoLive = false }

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
            guard !Task.isCancelled, sessionGeneration == startGen else { return }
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

        guard await ensureMicPermission() else {
            errorMessage = "Microphone access is required for live voice translation."
            return
        }
        guard sessionGeneration == startGen else { return }

        stopLiveSession(flushPlayback: true, deactivateAudioSession: false)
        sessionGeneration &+= 1
        resetTransientDiagnostics()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        resetRuntimeEchoLeakState()
        isMicMuted = false
        isInterrupted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        wasGateOpenLastFrame = false
        pendingDeactivateAfterPlayback = false
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = nil
        turnSignatures.reset()
        gatheringSpeakers.removeAll()
        lastTurnCommitMonotonicMs = nil
        streamWatchdog.reset()
        streamWatchdog.lastServerFrameAtMs = Date().timeIntervalSince1970 * 1000
        isStreamStalled = false
        isHoldingFinalizedTurn = false
        checkingMeaningTurnId = nil
        liveMode = "auto"
        updateLiveState(.connecting)
        activeManualSpeaker = nil
        handshakeBuffer.reset(mode: "auto")
        guard audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField) else {
            errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to retry."
            liveMode = nil
            updateLiveState(.idle)
            handshakeBuffer.reset(mode: nil)
            return
        }
        audioRoute.setHardwareInputMuted(false)
        activeSessionSampleRateHz = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        syncAudioConfig()

        let options = buildSessionStartOptions(direction: .auto, turnMode: "auto")
        ws.connect(options: options)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        setIdleTimerDisabled(true)
        startStalePruneLoop()
        startStreamWatchdog()
        activateCarPlaySurfaces()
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
            Task { [weak self] in await self?.startManualTurn(for: speaker) }
        @unknown default:
            errorMessage = "Microphone access is required to record voice."
        }
    }

    public func startManualTurn(for speaker: LanguageCode) async {
        if activeManualSpeaker == speaker && liveMode == "manual" && liveState == .speaking {
            finishManualTurn()
            return
        }
        let startGen = sessionGeneration
        guard await ensureMicPermission() else {
            errorMessage = "Microphone access is required to record voice."
            return
        }
        guard sessionGeneration == startGen else { return }
        startManualTurnWithGrantedPermission(for: speaker)
    }

    private func startManualTurnWithGrantedPermission(for speaker: LanguageCode) {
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
            stopLiveSession(flushPlayback: false, deactivateAudioSession: false)
        }
        sessionGeneration &+= 1
        resetTransientDiagnostics()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        resetRuntimeEchoLeakState()
        stopReplay()
        isManualFallbackInFlight = false
        pendingDeactivateAfterPlayback = false
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = nil

        turnSignatures.reset()
        gatheringSpeakers.removeAll()
        lastTurnCommitMonotonicMs = nil
        streamWatchdog.reset()
        streamWatchdog.lastServerFrameAtMs = Date().timeIntervalSince1970 * 1000
        isStreamStalled = false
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
        guard audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .handheldDirectional) else {
            errorMessage = audioRoute.lastError ?? "Audio session unavailable. Tap to retry."
            liveMode = nil
            activeManualSpeaker = nil
            updateLiveState(.idle)
            handshakeBuffer.reset(mode: nil)
            return
        }
        activeSessionSampleRateHz = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        syncAudioConfig()

        if useLocalTurn {
            audioEngine.setMuted(false)
            audioEngine.startCapture(clearManualBuffer: true)
            setIdleTimerDisabled(true)
            startRecordingTimer()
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

        let options = buildSessionStartOptions(direction: direction, turnMode: "manual")
        ws.connect(options: options)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        setIdleTimerDisabled(true)
        startRecordingTimer()
        startStreamWatchdog()
        haptics?.play(.walkiePTTDown)
    }

    public func finishManualTurn() {
        guard liveMode == "manual", liveState == .speaking, let speaker = activeManualSpeaker else { return }
        let expectedGen = sessionGeneration
        recordingTimerTask?.cancel()
        recordingTimerTask = nil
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
            self.stopLiveSession(flushPlayback: true)
        }

        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let capturedWav = await self.audioEngine.stopCaptureAndExportManualWavBase64()
            guard !Task.isCancelled, self.sessionGeneration == expectedGen, self.liveMode == "manual" else { return }
            guard let capturedWav, !capturedWav.isEmpty else {
                self.errorMessage = "No audio was captured. Hold the button a little longer and try again."
                self.stopLiveSession(flushPlayback: true)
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
        guard liveMode == "manual" else { return }
        stopLiveSession()
    }

    public func interruptLivePlayback() {
        audioEngine.flushLivePlayback()
        stopReplay()
        haptics?.play(.bargeInInterrupt)
        if let ended = playbackProgressTracker.cancelTurn(turnId: nil) {
            sendPlaybackProgressUpdates([ended])
        }
        if isAutoLiveActive {
            ws.send(.cancelPlayback(turnId: nil))
            updateLiveState(isMicMuted ? .muted : .listening)
            syncCarPlaySurfaces(immediate: true)
        }
    }

    public func commitLiveTurn() {
        guard isAutoLiveActive else { return }
        ws.send(.activityEnd)
    }

    public func stopLiveSession(flushPlayback: Bool = true) {
        stopLiveSession(flushPlayback: flushPlayback, deactivateAudioSession: true)
    }

    private func stopLiveSession(flushPlayback: Bool, deactivateAudioSession: Bool) {
        let hasPendingOrActiveLivePlayback = isPlayingLiveAudio
            || playbackProgressTracker.hasPendingTurns
            || audioEngine.hasPendingLivePlayback
            || replayingTurnId != nil
        sessionGeneration &+= 1
        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = nil
        manualCompletionDeadlineTask?.cancel()
        manualCompletionDeadlineTask = nil
        isManualFallbackInFlight = false
        recordingTimerTask?.cancel()
        recordingTimerTask = nil
        stalePruneTask?.cancel()
        stalePruneTask = nil
        finalizedHoldTask?.cancel()
        finalizedHoldTask = nil
        streamWatchdogTask?.cancel()
        streamWatchdogTask = nil
        volatileDebounceTask?.cancel()
        volatileDebounceTask = nil
        carPlaySyncTask?.cancel()
        carPlaySyncTask = nil
        playbackProgressTask?.cancel()
        playbackProgressTask = nil
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = nil
        resetRuntimeEchoLeakState()
        playbackProgressTracker.reset()
        activePlaybackTargetLang = nil
        isHoldingFinalizedTurn = false
        streamWatchdog.reset()
        isStreamStalled = false
        checkingMeaningTurnId = nil

        handshakeBuffer.reset(mode: nil)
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
                    schedulePendingDeactivateSafetyTimer()
                }
            }
        }
        if isMicMuted {
            audioRoute.setHardwareInputMuted(false)
        }
        liveActivity?.end()
        carPlayWidgetSync?.markSessionEnded(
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
        setIdleTimerDisabled(false)
        syncCarPlayAppBridge(snapshot: nil)
    }

    public func switchToPushToTalk() {
        stopLiveSession()
        activeHealthBanner = nil
    }

    private func resetTransientDiagnostics() {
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
    }

    private func schedulePendingDeactivateSafetyTimer() {
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = Task { [weak self] in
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

    private func updateLiveState(_ newState: LiveStreamState) {
        if liveState != newState {
            liveState = newState
        }
    }

    private func updateVoiceDetected(_ value: Bool) {
        if isVoiceDetected != value {
            isVoiceDetected = value
        }
    }

    private func updateAudioLevel(_ value: Double) {
        let safeValue = value.isFinite ? value : 0
        if safeValue == 0 {
            if audioLevel != 0 { audioLevel = 0 }
        } else if abs(audioLevel - safeValue) >= 0.012 {
            audioLevel = safeValue
        }
    }

    private func resetRuntimeEchoLeakState(resetSimultaneousHold: Bool = true) {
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

    private func updateEchoShieldFullDuplex() {
        if let sessionModel = diagnostics.sessionModel, !sessionModel.isEmpty {
            let effectiveAec = audioEngine.isVoiceProcessingActive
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

    private func scheduleEchoLeakRecovery(cooldownMs: Double) {
        echoLeakRecoveryTask?.cancel()
        let expectedGen = sessionGeneration
        echoLeakRecoveryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(cooldownMs)))
            guard !Task.isCancelled, let self else { return }
            self.echoLeakRecoveryTask = nil
            guard self.liveMode != nil, self.sessionGeneration == expectedGen else { return }
            guard !self.isRuntimeEchoLeakActive else { return }
            self.updateEchoShieldFullDuplex()
            self.ws.send(
                .ambientUpdate(
                    ambientNoisy: self.diagnostics.isAmbientNoisy,
                    aecActive: self.diagnostics.aecActive,
                    outputIsolated: self.isIsolatedEarbudRoute
                )
            )
        }
    }

    private func syncFrameDiagnostics(_ event: CaptureFrameEvent) {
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
        let hudVisible = devSettings.enabled && devSettings.showHud
        let minIntervalMs = hudVisible ? 50.0 : 250.0
        let continuousDue = nowMs - lastFrameDiagnosticsSyncUptimeMs >= minIntervalMs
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

    private func maybeDeactivateAfterTrailingPlayback() {
        guard pendingDeactivateAfterPlayback,
              liveMode == nil,
              !isPlayingLiveAudio,
              !audioEngine.hasPendingLivePlayback,
              replayingTurnId == nil else { return }
        pendingDeactivateAfterPlayback = false
        pendingDeactivateSafetyTask?.cancel()
        pendingDeactivateSafetyTask = nil
        audioEngine.stopAll()
        audioRoute.deactivate()
    }

    private func markStandalonePlaybackIfNeeded() {
        guard liveMode == nil else { return }
        pendingDeactivateAfterPlayback = true
        schedulePendingDeactivateSafetyTimer()
    }

    private func startRecordingTimer() {
        recordingTimerTask?.cancel()
        recordingTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { return }
                if self.liveMode == "manual" && self.liveState == .speaking {
                    self.recordingElapsedSeconds += 1
                    if self.recordingElapsedSeconds >= 60 {
                        self.finishManualTurn()
                        return
                    }
                } else {
                    return
                }
            }
        }
    }

    // MARK: - Text Translation, Corrections & Replay

    @discardableResult
    private func passesGuardrail(
        sourceText: String,
        translation: String,
        targetLang: LanguageCode
    ) -> Bool {
        let verdict = TranslationGuardrail.evaluate(
            sourceText: sourceText,
            outputText: translation,
            targetLang: targetLang
        )
        guard verdict.ok else {
            diagnostics.guardrailRejectCount += 1
            diagnostics.lastGuardrailReason = verdict.reason?.rawValue
            return false
        }
        return true
    }

    private var guardrailErrorMessage: String {
        "Translation was withheld because it failed deterministic safety validation."
    }

    /// One-tap back-translation ("Check Meaning") using Apple's on-device
    /// TranslationSession first and schema-locked Gemini 3.5 Flash-Lite fallback.
    public func backTranslateTurn(_ turn: ConversationTurn) async -> String? {
        let text = turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let targetSource = turn.sourceLang
        let fromLang = turn.targetLang
        guard fromLang != targetSource else { return nil }
        guard !isBackTranslationInFlight else { return nil }
        isBackTranslationInFlight = true
        defer { isBackTranslationInFlight = false }
        checkingMeaningTurnId = turn.id
        defer {
            if checkingMeaningTurnId == turn.id { checkingMeaningTurnId = nil }
        }

        if settings.liveModel == .appleOffline && settings.partnerLanguage == .et {
            errorMessage = offlineEnThOnlyMessage
            return nil
        }
        if let offlineService,
           OfflineTranslationService.supportsPair(source: fromLang, target: targetSource) {
            if let verified = try? await offlineService.backTranslate(text, from: fromLang, to: targetSource),
               !verified.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               passesGuardrail(sourceText: text, translation: verified, targetLang: targetSource) {
                updateBackTranslation(turnId: turn.id, value: verified)
                return verified
            }
        }
        if settings.liveModel == .appleOffline {
            if !OfflineTranslationService.supportsPair(source: fromLang, target: targetSource) {
                errorMessage = offlineEnThOnlyMessage
            }
            // Never silently stream text to cloud models when Apple Offline is selected.
            return nil
        }

        do {
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: text,
                    sourceLang: fromLang,
                    targetLang: targetSource,
                    partnerLanguage: settings.partnerLanguage,
                    tone: turn.tone,
                    speakerGender: turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender,
                    contextHistory: recentContextMessages(limit: 3),
                    speakerMemory: speakerMemory,
                    proMode: false,
                    partnerProfile: settings.partnerProfile
                )
            )
            if res.isNoop { return nil }
            let clean = res.translation.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty,
                  passesGuardrail(sourceText: text, translation: clean, targetLang: targetSource) else {
                return nil
            }
            updateBackTranslation(turnId: turn.id, value: clean)
            return clean
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    private func updateBackTranslation(turnId: String, value: String) {
        guard let idx = turns.firstIndex(where: { $0.id == turnId }) else { return }
        turns[idx].backTranslation = value
        turnsRevision &+= 1
        persistence.saveTurns(turns)
    }

    /// Cancels in-flight text translation/TTS work when switching into Walkie mode.
    public func cancelPendingTextWork() {
        textWorkGeneration &+= 1
        stopReplay()
    }

    @discardableResult
    public func sendTextTurn(text: String, speaker: LanguageCode) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        guard !isSendingText else { return false }

        let target = targetLanguage(for: speaker)
        let expectedTextGen = textWorkGeneration
        isSendingText = true
        errorMessage = nil
        defer { isSendingText = false }

        let wantsOfflineTranslation = settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)
        if wantsOfflineTranslation {
            if settings.partnerLanguage == .et
                || !OfflineTranslationService.supportsPair(source: speaker, target: target) {
                errorMessage = offlineEnThOnlyMessage
                return false
            }
            guard let offlineService else {
                errorMessage = "Offline translation is unavailable on this device."
                return false
            }
            do {
                let translated = try await offlineService.translateText(trimmed, sourceLang: speaker, targetLang: target)
                guard expectedTextGen == textWorkGeneration else { return false }
                guard passesGuardrail(sourceText: trimmed, translation: translated, targetLang: target) else {
                    errorMessage = guardrailErrorMessage
                    return false
                }
                let turn = ConversationTurn(
                    speaker: speaker,
                    sourceLang: speaker,
                    targetLang: target,
                    originalText: trimmed,
                    translatedText: translated,
                    phonetic: "",
                    alternatives: [],
                    tone: settings.defaultTone
                )
                appendTurn(turn)
                haptics?.play(.translationReceived)
                toastCenter?.show(.init(id: "offline-tx", message: "Translated offline (EN↔TH on-device)", tone: .info, placement: .top))
                if settings.autoPlayAudio && !translated.isEmpty {
                    await replayTurn(turn, slow: false)
                }
                return true
            } catch is CancellationError {
                return false
            } catch {
                errorMessage = error.localizedDescription
                return false
            }
        }

        do {
            let gender = speaker == .th ? settings.thSpeakerGender : settings.enSpeakerGender
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: trimmed,
                    sourceLang: speaker,
                    targetLang: target,
                    partnerLanguage: settings.partnerLanguage,
                    tone: settings.defaultTone,
                    speakerGender: gender,
                    contextHistory: recentContextMessages(limit: 8),
                    speakerMemory: speakerMemory,
                    proMode: settings.liveModel == .gemini4Helium || settings.liveModel == .gemini4Neon,
                    partnerProfile: settings.partnerProfile
                )
            )

            guard expectedTextGen == textWorkGeneration else { return false }
            if res.isNoop { return false }
            let resolvedSource = res.detectedSourceLang ?? speaker
            let resolvedTarget = res.targetLang ?? target
            var verifiedTranslation = res.translation
            if !passesGuardrail(sourceText: trimmed, translation: verifiedTranslation, targetLang: resolvedTarget) {
                let offlineFallbackAllowed = settings.offlineFallbackEnabled
                    && settings.partnerLanguage != .et
                    && OfflineTranslationService.supportsPair(source: resolvedSource, target: resolvedTarget)
                if offlineFallbackAllowed,
                   let offlineService,
                   let fallback = try? await offlineService.translateText(trimmed, sourceLang: resolvedSource, targetLang: resolvedTarget),
                   expectedTextGen == textWorkGeneration,
                   passesGuardrail(sourceText: trimmed, translation: fallback, targetLang: resolvedTarget) {
                    verifiedTranslation = fallback
                } else {
                    if expectedTextGen != textWorkGeneration { return false }
                    let offlineBlockedByEstonian = settings.offlineFallbackEnabled
                        && (settings.partnerLanguage == .et
                            || !OfflineTranslationService.supportsPair(source: resolvedSource, target: resolvedTarget))
                    errorMessage = offlineBlockedByEstonian ? offlineEnThOnlyMessage : guardrailErrorMessage
                    return false
                }
            }
            let turn = ConversationTurn(
                speaker: resolvedSource,
                sourceLang: resolvedSource,
                targetLang: resolvedTarget,
                originalText: trimmed,
                translatedText: verifiedTranslation,
                phonetic: res.phonetic,
                alternatives: res.alternatives,
                tone: settings.defaultTone
            )
            appendTurn(turn)

            if isAutoLiveActive {
                ws.send(.contextSeed(recentContextMessages(limit: 6)))
            }
            if settings.autoPlayAudio && !verifiedTranslation.isEmpty {
                await replayTurn(turn, slow: false)
            }
            return true
        } catch is CancellationError {
            return false
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func correctTurn(turnId: String, correctedOriginal: String) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty,
              let initialIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }

        let oldTurn = turns[initialIdx]
        if oldTurn.originalText.trimmingCharacters(in: .whitespacesAndNewlines) == clean { return true }

        if settings.liveModel == .appleOffline {
            guard settings.partnerLanguage != .et,
                  let offlineService,
                  OfflineTranslationService.supportsPair(source: oldTurn.sourceLang, target: oldTurn.targetLang) else {
                errorMessage = offlineEnThOnlyMessage
                return false
            }
            do {
                let translated = try await offlineService.translateText(
                    clean,
                    sourceLang: oldTurn.sourceLang,
                    targetLang: oldTurn.targetLang
                )
                guard passesGuardrail(sourceText: clean, translation: translated, targetLang: oldTurn.targetLang) else {
                    errorMessage = guardrailErrorMessage
                    return false
                }
                guard let updatedIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }
                turns[updatedIdx].originalText = clean
                turns[updatedIdx].translatedText = translated
                turns[updatedIdx].phonetic = ""
                turns[updatedIdx].alternatives = []
                turns[updatedIdx].uncertainSpans = nil
                turnsRevision &+= 1
                persistence.saveTurns(turns)
                recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
                return true
            } catch {
                errorMessage = error.localizedDescription
                return false
            }
        }

        do {
            let gender = oldTurn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: clean,
                    sourceLang: oldTurn.sourceLang,
                    targetLang: oldTurn.targetLang,
                    partnerLanguage: settings.partnerLanguage,
                    tone: oldTurn.tone,
                    speakerGender: gender,
                    contextHistory: recentContextMessages(limit: 8),
                    speakerMemory: speakerMemory,
                    proMode: true,
                    partnerProfile: settings.partnerProfile
                )
            )
            if res.isNoop { return false }
            guard passesGuardrail(sourceText: clean, translation: res.translation, targetLang: oldTurn.targetLang) else {
                errorMessage = guardrailErrorMessage
                return false
            }
            // Re-lookup turn index AFTER await to prevent out-of-bounds crash if turns were cleared/evicted.
            guard let updatedIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }
            turns[updatedIdx].originalText = clean
            turns[updatedIdx].translatedText = res.translation
            turns[updatedIdx].phonetic = res.phonetic
            turns[updatedIdx].alternatives = res.alternatives
            turns[updatedIdx].uncertainSpans = nil
            turnsRevision &+= 1
            persistence.saveTurns(turns)

            recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
            return true
        } catch is CancellationError {
            return false
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = error.localizedDescription
            return false
        }
    }

    private func ttsCacheKey(
        targetLang: LanguageCode,
        tone: ToneRegister,
        voiceGender: SpeakerGender,
        text: String
    ) -> String {
        "\(targetLang.rawValue)|\(tone.rawValue)|\(voiceGender.rawValue)|\(text)"
    }

    public func replayTurn(_ turn: ConversationTurn, slow: Bool) async {
        let text = turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if settings.liveModel == .appleOffline, offlineService == nil {
            errorMessage = "Apple On-Device Offline voice is unavailable on this device."
            return
        }

        let diarizedGender = turn.speakerId.flatMap { speakerId in
            gatheringSpeakers.first(where: { $0.speakerId == speakerId })?.gender
        }
        let voiceGender = diarizedGender
            ?? (turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender)
        let cacheKey = ttsCacheKey(targetLang: turn.targetLang, tone: turn.tone, voiceGender: voiceGender, text: text)
        replayGeneration &+= 1
        let expectedReplayGen = replayGeneration
        replayingTurnId = turn.id
        replayingSlow = slow

        let bus = resolveDualRouteBus(for: turn.targetLang)

        if let cachedNorm = fetchTtsCache(key: cacheKey) {
            playReplayData(cachedNorm, turnId: turn.id, playbackRate: slow ? 0.72 : 1.0, bus: bus)
            return
        }

        if let offlineService,
           (settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)) {
            markStandalonePlaybackIfNeeded()
            audioRoute.ensureActive(profile: desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
            offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.replayingTurnId == turn.id, self.replayGeneration == expectedReplayGen else { return }
                    self.replayingTurnId = nil
                    self.maybeDeactivateAfterTrailingPlayback()
                }
            }
            return
        }

        do {
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: text,
                    targetLang: turn.targetLang,
                    tone: turn.tone,
                    voiceGender: voiceGender,
                    slow: false
                )
            )
            storeTtsCache(key: cacheKey, data: wav)
            guard replayingTurnId == turn.id, replayGeneration == expectedReplayGen else { return }
            playReplayData(wav, turnId: turn.id, playbackRate: slow ? 0.72 : 1.0, bus: bus)
        } catch is CancellationError {
            if replayingTurnId == turn.id && replayGeneration == expectedReplayGen {
                replayingTurnId = nil
            }
        } catch {
            noteUnauthorizedIfNeeded(error)
            guard replayingTurnId == turn.id, replayGeneration == expectedReplayGen else { return }
            if settings.offlineFallbackEnabled, let offlineService {
                markStandalonePlaybackIfNeeded()
                audioRoute.ensureActive(profile: desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
                offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                    Task { @MainActor [weak self] in
                        guard let self, self.replayingTurnId == turn.id, self.replayGeneration == expectedReplayGen else { return }
                        self.replayingTurnId = nil
                        self.maybeDeactivateAfterTrailingPlayback()
                    }
                }
                return
            }
            replayingTurnId = nil
            errorMessage = error.localizedDescription
        }
    }

    public func speakAlternativeText(_ text: String, targetLang: LanguageCode) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        if settings.liveModel == .appleOffline, offlineService == nil {
            errorMessage = "Apple On-Device Offline voice is unavailable on this device."
            return
        }
        let voiceGender = targetLang == .th ? settings.enSpeakerGender : settings.thSpeakerGender
        let cacheKey = ttsCacheKey(targetLang: targetLang, tone: settings.defaultTone, voiceGender: voiceGender, text: trimmed)
        let tokenId = "alt-\(trimmed.hashValue)"
        replayGeneration &+= 1
        let expectedReplayGen = replayGeneration
        replayingTurnId = tokenId
        replayingSlow = false

        let bus = resolveDualRouteBus(for: targetLang)
        if let cached = fetchTtsCache(key: cacheKey) {
            playReplayData(cached, turnId: tokenId, bus: bus)
            return
        }

        if let offlineService,
           (settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)) {
            markStandalonePlaybackIfNeeded()
            audioRoute.ensureActive(profile: desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
            offlineService.speak(trimmed, language: targetLang, slow: false) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.replayingTurnId == tokenId, self.replayGeneration == expectedReplayGen else { return }
                    self.replayingTurnId = nil
                    self.maybeDeactivateAfterTrailingPlayback()
                }
            }
            return
        }

        do {
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: trimmed,
                    targetLang: targetLang,
                    tone: settings.defaultTone,
                    voiceGender: voiceGender,
                    slow: false
                )
            )
            storeTtsCache(key: cacheKey, data: wav)
            guard replayingTurnId == tokenId, replayGeneration == expectedReplayGen else { return }
            playReplayData(wav, turnId: tokenId, bus: bus)
        } catch is CancellationError {
            if replayingTurnId == tokenId && replayGeneration == expectedReplayGen {
                replayingTurnId = nil
            }
        } catch {
            noteUnauthorizedIfNeeded(error)
            guard replayingTurnId == tokenId, replayGeneration == expectedReplayGen else { return }
            if settings.offlineFallbackEnabled, let offlineService {
                markStandalonePlaybackIfNeeded()
                audioRoute.ensureActive(profile: desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
                offlineService.speak(trimmed, language: targetLang, slow: false) { [weak self] in
                    Task { @MainActor [weak self] in
                        guard let self, self.replayingTurnId == tokenId, self.replayGeneration == expectedReplayGen else { return }
                        self.replayingTurnId = nil
                        self.maybeDeactivateAfterTrailingPlayback()
                    }
                }
                return
            }
            replayingTurnId = nil
            errorMessage = error.localizedDescription
        }
    }

    public func stopReplay() {
        replayGeneration &+= 1
        audioEngine.stopReplay()
        offlineService?.stopSpeaking()
        replayingTurnId = nil
        maybeDeactivateAfterTrailingPlayback()
    }

    public func bindAudioEngineCallbacks() {
        let callbacks = AudioEngineCallbacks(
            onCaptureFrame: { [weak self] event in
                self?.handleCaptureFrameFromAudioThread(event)
            },
            onPlaybackStateChanged: { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isPlayingLiveAudio = event.isPlaying
                self.diagnostics.playbackUnderrunCount = event.underrunCount
                if self.isAutoLiveActive {
                    self.syncCarPlaySurfaces(immediate: false)
                }
                if self.isAutoLiveActive || self.liveMode == "manual" {
                    let shouldNotifyServer = event.isSpeakerAudible || !event.isPlaying
                    if shouldNotifyServer {
                        self.ws.send(
                            .playbackState(
                                state: event.isSpeakerAudible ? "started" : "ended",
                                turnId: nil,
                                remainingMs: event.remainingMs,
                                hardwareTailMs: event.hardwareTailMs,
                                startsInMs: nil
                            )
                        )
                    }
                }
                let playbackNowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if event.isPlaying {
                    let updates = self.playbackProgressTracker.setPlaybackActive(true, nowMs: playbackNowMs)
                    self.sendPlaybackProgressUpdates(updates)
                    if self.playbackProgressTracker.hasPendingTurns {
                        self.startPlaybackProgressLoop()
                    }
                } else {
                    self.playbackProgressTask?.cancel()
                    self.playbackProgressTask = nil
                    let endedUpdates = self.playbackProgressTracker.setPlaybackActive(false, nowMs: playbackNowMs)
                    self.sendPlaybackProgressUpdates(endedUpdates)
                    self.activePlaybackTargetLang = nil
                    self.maybeDeactivateAfterTrailingPlayback()
                }
            }
            },
            onEngineError: { [weak self] msg in
                Task { @MainActor [weak self] in
                    self?.errorMessage = msg
                }
            },
            onMutedSpeechDetected: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.isAutoLiveActive, self.isMicMuted else { return }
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
                    guard let self else { return }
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
                                outputIsolated: self.isIsolatedEarbudRoute
                            )
                        )
                    }
                }
            },
            onStateChanged: { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.audioEngineLease != nil, self.liveMode != nil else { return }
                    self.syncAudioConfig()
                }
            }
        )
        audioEngineLease = audioEngine.acquireOwnership(.conversation, callbacks: callbacks)
    }

    /// Releases the shared engine callback slots so another screen can take ownership safely.
    public func releaseAudioEngineOwnership() {
        guard let lease = audioEngineLease else { return }
        audioEngineLease = nil
        audioEngine.releaseOwnership(lease)
    }

    // MARK: - Internal Wiring & Event Handlers

    private func wireCallbacks(wireAudioRouteCallbacks: Bool) {
        ws.onFrame = { [weak self] frame in
            Task { @MainActor [weak self] in
                self?.handleServerFrame(frame)
            }
        }
        ws.onRttMeasured = { [weak self] rttMs in
            Task { @MainActor [weak self] in
                guard let self, self.liveMode != nil else { return }
                self.diagnostics.wsRttMs = rttMs
            }
        }
        ws.onReconnecting = { [weak self] attempt in
            Task { @MainActor [weak self] in
                guard let self, self.isAutoLiveActive else { return }
                updateLiveState(.reconnecting)
                self.streamWatchdog.reset()
                self.isStreamStalled = false
                self.diagnostics.isStreamStalled = false
                self.diagnostics.reconnectAttempts = attempt
                self.diagnostics.wsReconnectCount += 1
                self.turnBuffer.clear()
                self.activeTurns = []
                self.turnSignatures.reset()
                self.lastTurnCommitMonotonicMs = nil
                self.wasGateOpenLastFrame = false
                // A new server bridge restarts turn ids at 1 and sends a fresh `ready`:
                // re-arm pre-ready buffering, drop stale playback-progress tracking and
                // old captured TTS audio keyed by reused turn ids, and clear the old
                // session's echo-leak latch.
                self.handshakeBuffer.reset(mode: "auto")
                self.playbackProgressTask?.cancel()
                self.playbackProgressTask = nil
                self.playbackProgressTracker.reset()
                self.activePlaybackTargetLang = nil
                self.audioEngine.clearCapturedTurnAudio()
                self.resetRuntimeEchoLeakState()
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if attempt == 1, nowMs - self.lastConnectionWarningHapticAtMs >= 20_000 {
                    self.lastConnectionWarningHapticAtMs = nowMs
                    self.haptics?.play(.connectionWarning)
                }
                self.syncCarPlaySurfaces(immediate: true)
            }
        }
        ws.onDisconnected = { [weak self] reason in
            Task { @MainActor [weak self] in
                self?.handleSocketDisconnected(reason: reason)
            }
        }
        ws.optionsProvider = { [sessionOptionsSnapshot] in
            sessionOptionsSnapshot.withLock { state in
                let snapshot = state
                return snapshot
            }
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

    private nonisolated func handleCaptureFrameFromAudioThread(_ event: CaptureFrameEvent) {
        let toSend = handshakeBuffer.acceptCapturedFrames(event.framesBase64)
        for chunk in toSend {
            ws.send(.audio(base64Pcm: chunk))
        }
        guard event.shouldUpdateUI else { return }
        Task { @MainActor [weak self] in
            guard let self, self.liveMode != nil else { return }
            self.updateAudioLevel(event.levelNormalized)
            self.updateVoiceDetected(event.gateOpen && !event.shielded)
            self.syncFrameDiagnostics(event)

            if event.gateOpen && !self.wasGateOpenLastFrame && self.liveMode == "auto" && !self.isMicMuted,
               (self.liveState == .listening || self.liveState == .speaking) {
                let nowMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if nowMs - self.lastSpeechGateHapticAtMs >= 900 {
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

    private func handleServerFrame(_ frame: ServerLiveFrame) {
        guard liveMode != nil && liveState != .idle else { return }
        // Application-layer pong frames prove only the socket is alive; they must not mask
        // an upstream translation stall or flicker the reconnect watchdog banner.
        if case .pong = frame { return }
        noteServerFrameReceived()

        switch frame {
        case .ready(let model, let liveModel, _, let sttRegion, let engine, let engineSubMode, _, _, _, _, _, _, let liveStt):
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
            if liveMode == "auto" {
                updateLiveState(isMicMuted ? .muted : .listening)
                handshakeBuffer.markReadyAndDrain(
                    deliverControl: {},
                    sendAudio: { [weak self] chunks in
                        guard let self else { return }
                        for chunk in chunks {
                            self.ws.send(.audio(base64Pcm: chunk))
                        }
                    }
                )
                syncCarPlaySurfaces(immediate: true)
            } else if liveMode == "manual" {
                handshakeBuffer.markReadyAndDrain(
                    deliverControl: { [weak self] in
                        self?.ws.send(.activityStart)
                    },
                    sendAudio: { [weak self] chunks in
                        guard let self else { return }
                        for chunk in chunks {
                            self.ws.send(.audio(base64Pcm: chunk))
                        }
                    }
                )
            }
            if liveMode != nil {
                ws.send(
                    .ambientUpdate(
                        ambientNoisy: diagnostics.isAmbientNoisy,
                        aecActive: diagnostics.aecActive,
                        outputIsolated: isIsolatedEarbudRoute
                    )
                )
            }

        case .inputTranscript(
            let text, let turnId, let sourceLang, let targetLang, let provisional,
            let avgConf, let spans, let wpm, _,
            let spkId, let spkLabel, let spkColor, let spkVoice,
            let turnSeq, let segmentId
        ):
            let hasInputMeta =
                avgConf != nil ||
                spans != nil ||
                wpm != nil ||
                spkId != nil ||
                spkLabel != nil ||
                spkColor != nil ||
                spkVoice != nil
            if text.isEmpty && !provisional && !hasInputMeta { return }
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
            // If a REST fallback is already in flight, let the late WS stream win and cancel it.
            // Otherwise keep the manual fallback timer and hard-deadline watchdog armed so
            // partial output alone can never leave the turn stuck.
            if liveMode == "manual" && isManualFallbackInFlight {
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
            }
            audioEngine.setModelResponding(true)
            let engineId = diagnostics.activeEngine ?? ""
            let isFinalToken = engineId == "soniox_sts_v6"
                || engineId == "soniox_gemini_polish"
                || engineId == "soniox-direct"
                || engineId.isEmpty
            if let replaceText, !replaceText.isEmpty {
                // Backend polish replaced directText with the exact spoken text; atomically
                // resync the buffered caption + playback-progress echo text.
                turnBuffer.replaceOutput(
                    text: replaceText,
                    turnId: turnId,
                    sourceLang: sourceLang,
                    targetLang: targetLang
                )
                if turnSeq != nil || segmentId != nil {
                    turnBuffer.setTurnIdentity(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId)
                }
                playbackProgressTracker.updateText(turnId: turnId, text: replaceText)
                activeTurns = turnBuffer.getActiveTurns()
            } else {
                turnBuffer.appendOutput(
                    text: text,
                    turnId: turnId,
                    sourceLang: sourceLang,
                    targetLang: targetLang,
                    isFinal: isFinalToken
                )
                if turnSeq != nil || segmentId != nil {
                    turnBuffer.setTurnIdentity(turnId: turnId, turnSeq: turnSeq, segmentId: segmentId)
                }
                if isFinalToken {
                    activeTurns = turnBuffer.getActiveTurns()
                } else {
                    scheduleVolatileCaptionFlush()
                }
            }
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
            if settings.autoPlayAudio && !base64Pcm24k.isEmpty && !isInterrupted {
                audioEngine.setModelResponding(true)
                let resolvedTarget = targetLang ?? turnBuffer.getTurn(turnId)?.targetLang
                let bus = resolveDualRouteBus(for: resolvedTarget)
                noteLivePlaybackChunk(turnId: turnId, base64Pcm24k: base64Pcm24k, targetLang: resolvedTarget)
                audioEngine.enqueueLivePCM24k(base64: base64Pcm24k, turnId: turnId, bus: bus)
            }

        case .turnProgress(let turnId):
            audioEngine.noteModelProgress()
            turnBuffer.touchTurn(turnId)

        case .turnComplete(
            let empty, let turnId, let sourceLang, let targetLang, _,
            let avgConf, let spans, _, let spkId, let spkLabel, let spkColor, let spkVoice, let telemetry,
            let turnSeq, let segmentId
        ):
            lastTurnCommitMonotonicMs = nil
            if let terminalUpdate = playbackProgressTracker.markStreamCompleted(turnId: turnId) {
                sendPlaybackProgressUpdates([terminalUpdate])
            }
            audioEngine.notifyTurnCompleted()
            volatileDebounceTask?.cancel()
            volatileDebounceTask = nil
            let capturedPcm = audioEngine.takeCapturedTurnPCM24k(turnId: turnId)
            if let telemetry {
                diagnostics.latestTurnTelemetry = telemetry
                if let count = telemetry.guardrailRejectCount {
                    diagnostics.guardrailRejectCount = max(diagnostics.guardrailRejectCount, count)
                }
            }

            let completed = turnBuffer.completeTurnOrDrain(
                turnId: turnId,
                drainWhenMissing: liveMode == "manual"
            )
            playbackProgressTracker.updateText(turnId: turnId, text: completed.output)
            activeTurns = turnBuffer.getActiveTurns()

            if !empty {
                let cleanIn = completed.input.trimmingCharacters(in: .whitespacesAndNewlines)
                let cleanOut = completed.output.trimmingCharacters(in: .whitespacesAndNewlines)
                if !cleanIn.isEmpty || !cleanOut.isEmpty {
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
                        speakerId: spkId ?? completed.speakerId,
                        speakerLabel: spkLabel ?? completed.speakerLabel,
                        speakerColorIndex: spkColor ?? completed.speakerColorIndex,
                        speakerVoiceStatus: spkVoice ?? completed.speakerVoiceStatus,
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
                        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: capturedPcm, sampleRate: 24_000)
                        let voiceGender = src == .th ? settings.thSpeakerGender : settings.enSpeakerGender
                        let key = ttsCacheKey(targetLang: tgt, tone: settings.defaultTone, voiceGender: voiceGender, text: cleanOut)
                        storeTtsCache(key: key, data: wav)
                    }
                }
            }

            if liveMode == "manual" {
                let expectedGen = sessionGeneration
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
                manualCompletionDeadlineTask?.cancel()
                manualCompletionDeadlineTask = nil
                if completed.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   completed.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   !isManualFallbackInFlight,
                   let speaker = activeManualSpeaker,
                   let wav = audioEngine.exportManualCaptureWavBase64() {
                    activeManualFallbackTask = Task { [weak self] in
                        await self?.runManualVoiceTurnFallback(speaker: speaker, wavBase64: wav, expectedGen: expectedGen)
                    }
                } else {
                    // Keep the translated TTS audio playing to completion after the turn commits.
                    stopLiveSession(flushPlayback: false)
                }
            } else if liveMode == "auto" {
                updateLiveState(isMicMuted ? .muted : .listening)
                syncCarPlaySurfaces(immediate: true)
            }

        case .bargeIn(let turnId, _, _):
            audioEngine.flushLivePlayback()
            audioEngine.setForcedHold(ms: 150)
            turnBuffer.interruptTurn(turnId)
            if let ended = playbackProgressTracker.cancelTurn(turnId: turnId) {
                sendPlaybackProgressUpdates([ended])
            }
            activeTurns = turnBuffer.getActiveTurns()

        case .guardrailEvent(let turnId, let reason, _, let action, _, _):
            diagnostics.guardrailRejectCount += 1
            diagnostics.lastGuardrailReason = reason
            if let turnId {
                turnBuffer.interruptTurn(turnId)
                activeTurns = turnBuffer.getActiveTurns()
                if action == "rejected", let ended = playbackProgressTracker.cancelTurn(turnId: turnId) {
                    sendPlaybackProgressUpdates([ended])
                }
            }

        case .health(let event):
            diagnostics.lastHealthEvent = event
            if event.code == .echoLeak {
                let nowUptimeMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if nowUptimeMs - lastEchoLeakTriggerUptimeMs < 120_000 {
                    runtimeEchoLeakTriggerCount = min(4, runtimeEchoLeakTriggerCount + 1)
                } else {
                    runtimeEchoLeakTriggerCount = 1
                }
                lastEchoLeakTriggerUptimeMs = nowUptimeMs
                let cooldownMs: Double
                switch runtimeEchoLeakTriggerCount {
                case 1: cooldownMs = 45_000
                case 2: cooldownMs = 90_000
                default: cooldownMs = 150_000
                }
                runtimeEchoLeakUntilUptimeMs = nowUptimeMs + cooldownMs
                simultaneousEchoHoldUntilUptimeMs = nowUptimeMs + 45_000
                simultaneousEchoRecoveryTask?.cancel()
                let expectedGen = sessionGeneration
                simultaneousEchoRecoveryTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(45_000))
                    guard !Task.isCancelled, let self else { return }
                    self.simultaneousEchoRecoveryTask = nil
                    guard self.liveMode != nil, self.sessionGeneration == expectedGen else { return }
                    guard !self.isSimultaneousEchoHoldActive else { return }
                    self.syncAudioConfig()
                }
                diagnostics.isFullDuplex = false
                syncAudioConfig()
                scheduleEchoLeakRecovery(cooldownMs: cooldownMs)
            } else if event.code == .rtfShedding {
                diagnostics.rtfShedding = true
            }
            if event.severity == "warn" || event.severity == "error" {
                activeHealthBanner = event
            }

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
                stopLiveSession()
            }

        case .pong, .unknown:
            break
        }
    }

    private func noteServerFrameReceived(nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        let safeNowMs = nowMs.isFinite ? nowMs : Date().timeIntervalSince1970 * 1000
        let wasStalled = streamWatchdog.noteServerFrame(nowMs: safeNowMs)
        if wasStalled || isStreamStalled {
            isStreamStalled = false
            diagnostics.isStreamStalled = false
        }
    }

    internal func evaluateStreamWatchdog(nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        let decision = streamWatchdog.evaluate(
            liveMode: liveMode,
            liveState: liveState,
            activeTurnsCount: activeTurns.count,
            isVoiceDetected: isVoiceDetected,
            nowMs: nowMs
        )
        if decision.stallStateChanged {
            isStreamStalled = decision.stalled
            diagnostics.isStreamStalled = decision.stalled
        }
        if decision.shouldForceReconnect {
            ws.forceReconnect(reason: .watchdog)
        }
    }

    private func startStreamWatchdog() {
        streamWatchdogTask?.cancel()
        streamWatchdog.lastServerFrameAtMs = Date().timeIntervalSince1970 * 1000
        streamWatchdog.awaitingServerSinceMs = nil
        streamWatchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { return }
                self.evaluateStreamWatchdog()
            }
        }
    }

    private func scheduleVolatileCaptionFlush() {
        guard volatileDebounceTask == nil else { return }
        volatileDebounceTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self else { return }
            self.volatileDebounceTask = nil
            self.activeTurns = self.turnBuffer.getActiveTurns()
            if self.isAutoLiveActive {
                self.syncCarPlaySurfaces(immediate: false)
            }
        }
    }

    private func holdFinalizedTurnBriefly() {
        finalizedHoldTask?.cancel()
        isHoldingFinalizedTurn = true
        finalizedHoldTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1200))
            guard !Task.isCancelled, let self else { return }
            self.isHoldingFinalizedTurn = false
        }
    }

    private func noteLivePlaybackChunk(turnId: Int, base64Pcm24k: String, targetLang: LanguageCode?) {
        guard liveMode != nil else { return }
        if let targetLang {
            activePlaybackTargetLang = targetLang
        }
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
        let chunkMs = Int((Double(byteCount / 2) * 1000.0 / 24_000.0).rounded())
        let outputText = turnBuffer.getTurn(turnId)?.output
        playbackProgressTracker.recordChunk(
            turnId: turnId,
            chunkMs: max(0, chunkMs),
            nowMs: ProcessInfo.processInfo.systemUptime * 1000.0,
            text: outputText
        )
        startPlaybackProgressLoop()
    }

    private func sendPlaybackProgressUpdates(_ updates: [LivePlaybackProgressTracker.Update]) {
        for update in updates {
            ws.send(
                .playbackProgress(
                    turnId: update.turnId,
                    playedMs: update.playedMs,
                    durationMs: update.durationMs,
                    text: update.text,
                    characterIndex: nil,
                    audioEnded: update.audioEnded
                )
            )
        }
    }

    private func startPlaybackProgressLoop() {
        guard playbackProgressTask == nil else { return }
        playbackProgressTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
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

    private func handleSocketDisconnected(reason: String?) {
        guard liveMode != nil && liveState != .idle else { return }

        if liveMode == "manual" {
            // While user is still speaking, do NOT submit partial audio or stop the session;
            // reset handshake readiness so finishManualTurn() submits the full WAV via REST fallback.
            if liveState == .speaking {
                handshakeBuffer.reset(mode: "manual")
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
        if let reason, !reason.isEmpty, liveState != .idle {
            errorMessage = reason
        } else if liveState != .idle {
            errorMessage = "Live connection lost. Tap Live to reconnect."
        }
        stopLiveSession()
    }

    private func runManualVoiceTurnFallback(speaker: LanguageCode, wavBase64: String?, expectedGen: UInt64) async {
        guard !isManualFallbackInFlight, sessionGeneration == expectedGen else { return }
        isManualFallbackInFlight = true
        var startedAudioReplay = false
        var didTakeFallbackOwnership = false
        defer {
            isManualFallbackInFlight = false
            if didTakeFallbackOwnership && sessionGeneration == expectedGen {
                stopLiveSession(flushPlayback: !startedAudioReplay)
            }
        }
        guard let wavBase64, !wavBase64.isEmpty else {
            errorMessage = "No audio was captured. Hold the button a little longer and try again."
            stopLiveSession(flushPlayback: true)
            return
        }
        ws.disconnect()
        didTakeFallbackOwnership = true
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
                    partnerProfile: settings.partnerProfile
                )
            )
            guard sessionGeneration == expectedGen else { return }
            let src = res.detectedSourceLang ?? speaker
            let tgt = res.targetLang ?? target
            guard passesGuardrail(sourceText: res.transcript, translation: res.translation, targetLang: tgt) else {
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
            haptics?.play(.translationReceived)
            if settings.autoPlayAudio,
               let audioB64 = res.audioBase64,
               let data = Data(base64Encoded: audioB64, options: .ignoreUnknownCharacters),
               !data.isEmpty {
                let voiceGender = src == .th ? settings.thSpeakerGender : settings.enSpeakerGender
                let key = ttsCacheKey(targetLang: tgt, tone: settings.defaultTone, voiceGender: voiceGender, text: res.translation)
                storeTtsCache(key: key, data: data)
                replayGeneration &+= 1
                replayingTurnId = turn.id
                replayingSlow = false
                startedAudioReplay = true
                playReplayData(data, turnId: turn.id, bus: resolveDualRouteBus(for: tgt))
            }
        } catch is CancellationError {
            // A WebSocket output frame won the race and cancelled the fallback task;
            // do not tear down the live session or its buffered TTS.
            didTakeFallbackOwnership = false
            return
        } catch {
            noteUnauthorizedIfNeeded(error)
            if sessionGeneration == expectedGen {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func enqueueBackgroundPhoneticEnrich(for turn: ConversationTurn) {
        guard settings.liveModel != .appleOffline,
              settings.showPhonetics, turn.phonetic.isEmpty else { return }
        let thaiCandidate: String
        if turn.targetLang == .th {
            thaiCandidate = turn.translatedText
        } else if turn.sourceLang == .th {
            thaiCandidate = turn.originalText
        } else {
            return
        }
        guard !thaiCandidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        pendingPhoneticEnrichments.append(
            PendingPhoneticEnrichment(
                turnId: turn.id,
                thaiText: thaiCandidate,
                partnerLanguage: settings.partnerLanguage,
                expectedOriginalText: turn.originalText,
                expectedTranslatedText: turn.translatedText
            )
        )
        if pendingPhoneticEnrichments.count > 2 {
            pendingPhoneticEnrichments.removeFirst(pendingPhoneticEnrichments.count - 2)
        }
        startNextPhoneticEnrichIfNeeded()
    }

    private func startNextPhoneticEnrichIfNeeded() {
        guard activePhoneticEnrichTask == nil, !pendingPhoneticEnrichments.isEmpty else { return }
        let item = pendingPhoneticEnrichments.removeFirst()
        activePhoneticEnrichTask = Task { [weak self] in
            guard let self else { return }
            let phonetic = await self.api.enrichThaiPhonetics(
                thaiText: item.thaiText,
                partnerLanguage: item.partnerLanguage
            )
            if !phonetic.isEmpty,
               let idx = self.turns.firstIndex(where: { $0.id == item.turnId }),
               self.turns[idx].originalText == item.expectedOriginalText,
               self.turns[idx].translatedText == item.expectedTranslatedText,
               self.turns[idx].phonetic.isEmpty {
                // Do not let an in-flight phonetic enrichment overwrite a newer user correction/edit.
                self.turns[idx].phonetic = phonetic
                self.turnsRevision &+= 1
                self.persistence.saveTurns(self.turns)
                if self.isAutoLiveActive {
                    // Never force an immediate ActivityKit push mid-stream from a late phonetic
                    // response; only flush immediately when no active turn is streaming.
                    self.syncCarPlaySurfaces(immediate: self.activeTurns.isEmpty)
                } else {
                    self.syncCarPlayAppBridge(snapshot: nil)
                }
            }
            self.activePhoneticEnrichTask = nil
            self.startNextPhoneticEnrichIfNeeded()
        }
    }

    private func registerTurnSignature(key: String, signature: String) -> Bool {
        turnSignatures.register(key: key, signature: signature)
    }

    @discardableResult
    private func appendTurn(_ turn: ConversationTurn) -> Bool {
        if let seq = turn.turnSeq {
            let signature = "\(turn.originalText)|\(turn.translatedText)"
            if !registerTurnSignature(key: "seq:\(seq)", signature: signature) {
                return false
            }
        } else if let segmentId = turn.segmentId, !segmentId.isEmpty {
            let signature = "\(segmentId)|\(turn.originalText)|\(turn.translatedText)"
            if !registerTurnSignature(key: "seg:\(segmentId)", signature: signature) {
                return false
            }
        }
        turns.append(turn)
        committedTurnCount += 1
        turnsRevision &+= 1
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        syncCarPlayAppBridge()
        return true
    }

    private func carPlayHistoryTurns() -> [ConversationTurn] {
        if cachedCarPlayHistoryRevision != turnsRevision {
            cachedCarPlayHistorySlice = Array(turns.suffix(KhuuCarPlayContentBuilder.historyLimit))
            cachedCarPlayHistoryRevision = turnsRevision
        }
        return cachedCarPlayHistorySlice
    }

    private func recordLearnedCorrection(heard: String, meant: String, lang: LanguageCode) {
        let h = heard.trimmingCharacters(in: .whitespacesAndNewlines)
        let m = meant.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !h.isEmpty, !m.isEmpty, h != m else { return }
        speakerMemory.corrections.removeAll { $0.heard == h && $0.lang == lang }
        speakerMemory.corrections.insert(LearnedCorrection(heard: h, meant: m, lang: lang), at: 0)
        if speakerMemory.corrections.count > 60 {
            speakerMemory.corrections = Array(speakerMemory.corrections.prefix(60))
        }
        persistSpeakerMemory()
    }

    private func recentContextMessages(limit: Int) -> [ContextMessage] {
        turns.suffix(limit).map {
            ContextMessage(
                speaker: $0.sourceLang,
                originalText: $0.originalText,
                translatedText: $0.translatedText,
                speakerLabel: $0.speakerLabel
            )
        }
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
                stopLiveSession(flushPlayback: !startedOfflineReplay)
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

    private func resolveEffectiveStt(for model: LiveModelId, gatheringMode: Bool) -> LiveSttBackend {
        guard model.supportsSttSelection else { return settings.liveStt }
        if gatheringMode { return .sonioxSttRtV6 }
        guard let caps = capabilities, !caps.sttBackends.isEmpty else { return settings.liveStt }
        if let current = caps.sttBackends.first(where: { $0.id == settings.liveStt }), current.available {
            return settings.liveStt
        }
        if let fallback = caps.sttBackends.first(where: { $0.id == caps.defaultStt && $0.available }) {
            return fallback.id
        }
        return caps.sttBackends.first(where: { $0.available })?.id ?? settings.liveStt
    }

    private func buildSessionStartOptions(direction: LiveDirection, turnMode: String) -> LiveSessionStartOptions {
        let rate = activeSessionSampleRateHz ?? (audioRoute.isNarrowbandHardware ? 8_000 : 16_000)
        let isGatheringSession = settings.gatheringMode && turnMode == "auto"
        let effectiveModel: LiveModelId
        let effectiveTts: LiveTtsBackend
        let requestedModel: LiveModelId = settings.liveModel
        if isGatheringSession && !requestedModel.supportsGathering {
            effectiveModel = capabilities?.defaultProModel ?? .sonioxGeminiPolish
            effectiveTts = capabilities?.defaultTts ?? .sonioxTtsRtV2
        } else if requestedModel == .geminiLiveDuplex1 && turnMode == "manual" {
            effectiveModel = capabilities?.defaultModel ?? .sonioxGeminiPolish
            effectiveTts = capabilities?.defaultTts ?? .sonioxTtsRtV2
        } else {
            effectiveModel = requestedModel
            effectiveTts = settings.liveTts
        }
        let effectiveStt = resolveEffectiveStt(for: effectiveModel, gatheringMode: isGatheringSession)
        let options = LiveSessionStartOptions(
            direction: direction,
            partnerLang: settings.partnerLanguage,
            turnMode: turnMode,
            liveModel: effectiveModel,
            liveTts: effectiveTts,
            liveStt: effectiveStt,
            tone: settings.defaultTone,
            enSpeakerGender: settings.enSpeakerGender,
            thSpeakerGender: settings.thSpeakerGender,
            enSpeakerName: settings.enSpeakerName,
            thSpeakerName: settings.thSpeakerName,
            speakerMemory: speakerMemory,
            recentContext: recentContextMessages(limit: 8),
            scenePreset: settings.scenePreset,
            sessionGlossary: settings.sessionGlossary,
            pausePacing: settings.pausePacing,
            inputSampleRate: rate,
            ambientNoisy: diagnostics.isAmbientNoisy,
            gatheringMode: isGatheringSession,
            gatheringAutoClone: settings.gatheringAutoClone,
            textOnly: !settings.autoPlayAudio,
            devConfig: effectiveServerDevConfig(),
            partnerProfile: settings.partnerProfile,
            simultaneousSpeech: settings.simultaneousSpeech && settings.liveModel.supportsSimultaneousSpeech
        )
        sessionOptionsSnapshot.withLock { $0 = options }
        return options
    }

    public func syncAudioConfig() {
        guard audioEngineLease != nil else { return }
        var cfg = AudioCaptureConfig()
        cfg.turnMode = liveMode ?? "auto"
        cfg.voiceOutputMuted = !settings.autoPlayAudio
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
        cfg.headsetOutputIsolated = isIsolatedEarbudRoute
        let activeEngineId = diagnostics.activeEngine ?? ""
        let sessionModel = diagnostics.sessionModel ?? ""
        let isSonioxActiveEngine =
            activeEngineId == "soniox_sts_v6" ||
            activeEngineId == "soniox_gemini_polish" ||
            activeEngineId == "soniox-direct" ||
            sessionModel.hasPrefix("soniox-stt-rt-v6")
        let isSonioxRequestedModel =
            settings.liveModel == .sonioxStsV6 ||
            settings.liveModel == .sonioxGeminiPolish ||
            settings.liveModel == .sonioxDirect
        let sonioxEligible = isSonioxActiveEngine
            || (activeEngineId.isEmpty && sessionModel.isEmpty && isSonioxRequestedModel)
        cfg.isSonioxIdlePauseEligible = liveMode == "auto" && sonioxEligible
        cfg.idleSilencePauseMs = devSettings.enabled
            ? max(0, devSettings.client.idleSilencePauseMs)
            : 15_000

        if devSettings.enabled {
            let c = devSettings.client
            cfg.aecConfirmedOn = c.echoCancellation
            cfg.voiceProcessingAGC = c.voiceProcessingAGC
            cfg.neuralVadEnabled = c.neuralVadEnabled
            cfg.ambientSoundAnalysisEnabled = c.ambientSoundAnalysisEnabled
            cfg.highPassCutoffHz = c.highPassCutoffHz
            switch c.whisperSafeMode {
            case "off": cfg.whisperSafe = false
            case "on": cfg.whisperSafe = true
            default: cfg.whisperSafe = !diagnostics.isAmbientNoisy
            }
            cfg.outputBusGain = c.outputBusGain
            cfg.ttsOnsetRampMs = c.ttsOnsetRampMs
            cfg.playbackFirstBurstCushionMs = c.playbackFirstBurstCushionMs
            cfg.speechGateConfig = LiveSpeechGateConfig(
                idleRmsMin: c.speechGateIdleRmsMin,
                idleFloorMult: c.speechGateIdleFloorMult,
                playbackRmsMin: c.speechGatePlaybackRmsMin,
                hangoverMs: c.speechGateHangoverMs,
                playbackHangoverMs: c.speechGatePlaybackHangoverMs,
                preRollMs: c.speechGatePreRollMs,
                minOnsetMs: c.speechGateMinOnsetMs
            )
            cfg.echoPostPlaybackGateMs = max(0, min(800, c.echoPostPlaybackGateMs))
            cfg.bargeInFadeOutMs = max(0, min(300, c.bargeInFadeOutMs))
            let widen = audioRoute.requiresEchoWidening
            cfg.echoShieldConfig = AdaptiveEchoShieldConfig(
                decayMinMs: widen ? max(c.echoDecayMinMs, 540) : c.echoDecayMinMs,
                decayMaxMs: widen ? max(c.echoDecayMaxMs, 1180) : c.echoDecayMaxMs
            )
        } else {
            cfg.bargeInFadeOutMs = 25
            cfg.aecConfirmedOn = true
            cfg.voiceProcessingAGC = true
            cfg.neuralVadEnabled = true
            cfg.ambientSoundAnalysisEnabled = true
            cfg.whisperSafe = true
            cfg.speechGateConfig = LiveSpeechGateConfig(
                preRollMs: LiveSpeechGate.preRollMs,
                minOnsetMs: LiveSpeechGate.softOnsetMs
            )
            cfg.echoPostPlaybackGateMs = AdaptiveEchoShield.postPlaybackGateDefaultMs
            let widen = audioRoute.requiresEchoWidening
            cfg.echoShieldConfig = AdaptiveEchoShieldConfig(
                decayMinMs: widen ? 540 : AdaptiveEchoShield.decayMinDefaultMs,
                decayMaxMs: widen ? 1180 : AdaptiveEchoShield.decayMaxDefaultMs
            )
        }

        if audioRoute.effectiveProfile == .sharedAirPods {
            // VoiceProcessingIO runs the I/O in voice-chat mode and can collapse output to mono.
            // The earbuds are in-ear so AEC isn't needed; use plain stereo I/O for the L/R pan.
            cfg.aecConfirmedOn = false
            cfg.voiceProcessingAGC = false
        }

        let effectiveAec = cfg.aecConfirmedOn && (liveMode == nil || audioEngine.isVoiceProcessingActive)
        if let sessionModel = diagnostics.sessionModel, !sessionModel.isEmpty {
            diagnostics.isFullDuplex = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: liveMode ?? "auto",
                sessionModel: sessionModel,
                aecActive: effectiveAec || isIsolatedEarbudRoute,
                runtimeEchoLeak: isRuntimeEchoLeakActive,
                duplexMode: devSettings.enabled ? devSettings.client.duplexMode : "auto"
            )
        }
        let effectiveSimultaneous = settings.simultaneousSpeech
            && settings.autoPlayAudio
            && (liveMode ?? "auto") == "auto"
            && settings.liveModel.supportsSimultaneousSpeech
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
            guard let targetLang else { return .earbudsOnly }
            let wearerLang: LanguageCode = settings.dualRouteWearer == .thai ? .th : partnerLangCode
            return targetLang == wearerLang ? .earbudsOnly : .speakerOnly
        }
    }

    public func currentCarPlaySnapshot() -> CarPlaySurfaceSnapshot {
        CarPlaySurfaceSnapshot.build(
            liveState: liveState,
            isMicMuted: isMicMuted,
            isPlayingLiveAudio: isPlayingLiveAudio,
            settings: settings,
            activeTurns: activeTurns,
            turns: carPlayHistoryTurns(),
            committedTurnCount: committedTurnCount,
            isCarAudio: audioRoute.isCarAudioRoute || audioRoute.effectiveProfile == .carAudio,
            carPortName: audioRoute.carPortName
        )
    }

    public func retryLiveActivityStartIfNeeded() {
        guard isAutoLiveActive else { return }
        liveActivity?.retryStartIfNeeded(snapshot: currentCarPlaySnapshot())
    }

    private func previousCompletedTurn(excludingCurrent snapshot: CarPlaySurfaceSnapshot) -> ConversationTurn? {
        if snapshot.isStreamingPartial {
            return turns.last
        }
        return turns.count >= 2 ? turns[turns.count - 2] : nil
    }

    private func activateCarPlaySurfaces() {
        carPlaySyncTask?.cancel()
        carPlaySyncTask = nil
        lastCarPlaySurfaceSyncMs = ProcessInfo.processInfo.systemUptime * 1000
        let snapshot = currentCarPlaySnapshot()
        liveActivity?.start(snapshot: snapshot)
        carPlayWidgetSync?.sync(
            snapshot: snapshot,
            previousTurn: previousCompletedTurn(excludingCurrent: snapshot),
            isSessionActive: true,
            immediate: true
        )
        syncCarPlayAppBridge(snapshot: snapshot)
    }

    private func performCarPlaySurfaceSync(immediate: Bool) {
        let snapshot = currentCarPlaySnapshot()
        liveActivity?.update(snapshot: snapshot, immediate: immediate)
        carPlayWidgetSync?.sync(
            snapshot: snapshot,
            previousTurn: previousCompletedTurn(excludingCurrent: snapshot),
            isSessionActive: true,
            immediate: immediate
        )
        syncCarPlayAppBridge(snapshot: snapshot)
    }

    private func syncCarPlaySurfaces(immediate: Bool) {
        guard isAutoLiveActive else { return }
        let nowMs = ProcessInfo.processInfo.systemUptime * 1000
        if !immediate && nowMs - lastCarPlaySurfaceSyncMs < Self.carPlaySurfaceSyncMinIntervalMs {
            // Coalesce rapid streaming partial transcript updates so CarPlay/
            // LiveActivity snapshot construction cannot backlog the MainActor in long sessions,
            // while still tracking the phone screen text closely during a live turn.
            if carPlaySyncTask == nil {
                let delayMs = max(20, Int(Self.carPlaySurfaceSyncMinIntervalMs - (nowMs - lastCarPlaySurfaceSyncMs)))
                carPlaySyncTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(delayMs))
                    guard !Task.isCancelled, let self, self.isAutoLiveActive else { return }
                    self.carPlaySyncTask = nil
                    self.lastCarPlaySurfaceSyncMs = ProcessInfo.processInfo.systemUptime * 1000
                    self.performCarPlaySurfaceSync(immediate: false)
                }
            }
            return
        }
        carPlaySyncTask?.cancel()
        carPlaySyncTask = nil
        lastCarPlaySurfaceSyncMs = nowMs
        performCarPlaySurfaceSync(immediate: immediate)
    }

    private func syncCarPlayAppBridge(snapshot: CarPlaySurfaceSnapshot? = nil) {
        let active = isAutoLiveActive
        let resolvedSnapshot = snapshot ?? (active ? currentCarPlaySnapshot() : nil)
        KhuuCarPlayAppBridge.shared.update(
            snapshot: resolvedSnapshot,
            recentTurns: carPlayHistoryTurns(),
            isSessionActive: active,
            turnsRevision: turnsRevision
        )
    }

    private func playReplayData(
        _ data: Data,
        turnId: String,
        playbackRate: Float = 1.0,
        bus: AudioOutputBus = .defaultBus
    ) {
        markStandalonePlaybackIfNeeded()
        audioRoute.ensureActive(profile: desiredCaptureProfile, intent: .tabletopFarField)
        audioEngine.playWavData(data, playbackRate: playbackRate, bus: bus) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.replayingTurnId == turnId {
                    self.replayingTurnId = nil
                }
                self.maybeDeactivateAfterTrailingPlayback()
            }
        }
    }

    private func fetchTtsCache(key: String) -> Data? {
        guard let data = ttsCache[key] else { return nil }
        // True LRU: move recently hit entry to the tail so it isn't evicted prematurely.
        if let idx = ttsCacheOrder.firstIndex(of: key) {
            ttsCacheOrder.remove(at: idx)
            ttsCacheOrder.append(key)
        }
        return data
    }

    private func storeTtsCache(key: String, data: Data) {
        if let previous = ttsCache[key] {
            ttsCacheBytes = max(0, ttsCacheBytes - previous.count)
        }
        if let idx = ttsCacheOrder.firstIndex(of: key) {
            ttsCacheOrder.remove(at: idx)
        }
        ttsCacheOrder.append(key)
        ttsCache[key] = data
        ttsCacheBytes += data.count
        while ttsCacheOrder.count > 24 || (ttsCacheBytes > Self.maxTtsCacheBytes && !ttsCacheOrder.isEmpty) {
            let evicted = ttsCacheOrder.removeFirst()
            if let removed = ttsCache.removeValue(forKey: evicted) {
                ttsCacheBytes = max(0, ttsCacheBytes - removed.count)
            }
        }
    }

    private func clearTtsCache() {
        ttsCache.removeAll(keepingCapacity: false)
        ttsCacheOrder.removeAll(keepingCapacity: false)
        ttsCacheBytes = 0
    }

    public func trimCachesForMemoryPressure() {
        clearTtsCache()
    }

    private func startStalePruneLoop() {
        stalePruneTask?.cancel()
        stalePruneTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let self else { return }
                let pruned = self.turnBuffer.pruneStaleTurnIds()
                if !pruned.isEmpty {
                    for turnId in pruned {
                        if let ended = self.playbackProgressTracker.cancelTurn(turnId: turnId) {
                            self.sendPlaybackProgressUpdates([ended])
                        }
                    }
                    self.activeTurns = self.turnBuffer.getActiveTurns()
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
        UIApplication.shared.isIdleTimerDisabled = disabled
    }
}
