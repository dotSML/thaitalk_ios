import AVFAudio
import Foundation
import Observation
import os
import UIKit

/// Thread-safe bridge coordinating manual turn audio buffering before WebSocket `ready`.
private final class ManualHandshakeBuffer: @unchecked Sendable {
    private struct State {
        var mode: String? = nil
        var isReady: Bool = false
        var bufferedFrames: [String] = []
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    func reset(mode: String?) {
        lock.withLock { state in
            state.mode = mode
            state.isReady = false
            state.bufferedFrames.removeAll(keepingCapacity: false)
        }
    }

    func markReadyAndDrain() -> [String] {
        lock.withLock { state in
            state.isReady = true
            let frames = state.bufferedFrames
            state.bufferedFrames.removeAll(keepingCapacity: false)
            return frames
        }
    }

    func isReady() -> Bool {
        lock.withLock { $0.isReady }
    }

    /// Returns frames that should be sent immediately over WS (empty when buffered pre-ready).
    func acceptCapturedFrames(_ frames: [String]) -> [String] {
        lock.withLock { state in
            guard state.mode == "manual", !state.isReady else {
                return frames
            }
            for frame in frames where state.bufferedFrames.count < 250 {
                state.bufferedFrames.append(frame)
            }
            return []
        }
    }
}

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
    private let persistence: LocalPersistence
    private let haptics: HapticsController?
    private let nowPlaying: NowPlayingSessionController?
    private let liveActivity: LiveActivityController?
    private let networkMonitor: NetworkMonitor?
    private let offlineService: OfflineTranslationService?
    private let toastCenter: ToastCenter?
    private let micPermissionProvider: (@Sendable () async -> Bool)?
    private let turnBuffer = LiveTurnBuffer()
    private let handshakeBuffer = ManualHandshakeBuffer()

    // 24-entry true-LRU WAV cache for instant replay & slow mode
    private var ttsCache: [String: Data] = [:]
    private var ttsCacheOrder: [String] = []
    private var activeManualFallbackTask: Task<Void, Never>?
    private var isManualFallbackInFlight = false
    private var recordingTimerTask: Task<Void, Never>?
    private var stalePruneTask: Task<Void, Never>?
    private var sessionGeneration: UInt64 = 0
    private var replayGeneration: UInt64 = 0
    private var isStartingAutoLive = false
    private var activeSessionSampleRateHz: Int? = nil
    private var pendingDeactivateAfterPlayback = false
    private var wasAutoMutedByInterruption = false
    private var capturePausedByInterruption = false
    private var runtimeEchoLeak = false
    private var lastFrameSpeechAtMs: Double = 0
    private var lastMutedToastAtMs: Double = 0
    private var wasGateOpenLastFrame = false
    private var finalizedHoldTask: Task<Void, Never>?
    private var streamWatchdogTask: Task<Void, Never>?
    private var volatileDebounceTask: Task<Void, Never>?
    private var playbackProgressTask: Task<Void, Never>?
    private var lastServerFrameAtMs: Double = 0
    private var awaitingServerSinceMs: Double? = nil
    internal static let streamStallThresholdMs: Double = 6_000
    private var seenTurnSignatures: [Int: String] = [:]
    private var livePlaybackTurnId: Int? = nil
    private var livePlaybackStartedAtMs: Double? = nil
    private var livePlaybackDurationMs: Int = 0

    public init(
        api: any KhuuAPIProviding,
        ws: any LiveWebSocketProviding,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        keychain: KeychainStore,
        haptics: HapticsController? = nil,
        nowPlaying: NowPlayingSessionController? = nil,
        liveActivity: LiveActivityController? = nil,
        networkMonitor: NetworkMonitor? = nil,
        offlineService: OfflineTranslationService? = nil,
        toastCenter: ToastCenter? = nil,
        wireAudioRouteCallbacks: Bool = true,
        micPermissionProvider: (@Sendable () async -> Bool)? = nil
    ) {
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.persistence = persistence
        self.keychain = keychain
        self.haptics = haptics
        self.nowPlaying = nowPlaying
        self.liveActivity = liveActivity
        self.networkMonitor = networkMonitor
        self.offlineService = offlineService
        self.toastCenter = toastCenter
        self.micPermissionProvider = micPermissionProvider

        self.settings = persistence.loadSettings()
        self.speakerMemory = persistence.loadSpeakerMemory()
        self.turns = persistence.loadTurns()
        self.devSettings = persistence.loadDevSettings()
        self.panesSwapped = persistence.loadPanesSwapped()
        self.sideBySide = persistence.loadSideBySide()

        if let rawProfile = persistence.loadAudioProfileRaw(),
           let savedProfile = KhuuAudioProfile(rawValue: rawProfile) {
            audioRoute.apply(profile: savedProfile)
        }

        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
        toastCenter?.hapticsEnabled = settings.hapticsEnabled
        nowPlaying?.isEnabled = settings.nowPlayingEnabled
        liveActivity?.isEnabled = settings.carPlayLiveActivityEnabled

        wireCallbacks(wireAudioRouteCallbacks: wireAudioRouteCallbacks)
        audioRoute.syncAutoCarAudioProfileIfNeeded()
    }

    public var partnerLangCode: LanguageCode {
        settings.partnerLanguage == .et ? .et : .en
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
        persistSettings()
        if wasActive {
            stopLiveSession()
            Task { await startAutoLive() }
        }
    }

    public func applyCapabilities(_ caps: LiveCapabilities) {
        capabilities = caps
        authUnauthorized = false
        errorMessage = nil
        var settingsChanged = false
        if !caps.models.isEmpty {
            let current = caps.models.first(where: { $0.id == settings.liveModel })
            if settings.liveModel != .appleOffline && (current == nil || current?.available == false) {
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
        } catch is CancellationError {
            return
        } catch {
            if case KhuuAPIError.unauthorized = error {
                authUnauthorized = true
            }
            // Do not spam errors before user configures token; keep capability nil
            if !api.currentAPIToken().isEmpty {
                errorMessage = error.localizedDescription
            }
        }
    }

    /// Reconnects active Auto Live socket after server URL or token changes in Settings.
    public func handleServerSettingsChanged() {
        guard isAutoLiveActive else { return }
        ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
        ws.forceReconnect()
    }

    // MARK: - Persistence & Settings Mutations

    public func persistSettings() {
        let wasLiveActivityEnabled = liveActivity?.isEnabled ?? false
        persistence.saveSettings(settings)
        persistence.savePartnerProfile(settings.partnerProfile)
        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
        toastCenter?.hapticsEnabled = settings.hapticsEnabled
        nowPlaying?.isEnabled = settings.nowPlayingEnabled
        liveActivity?.isEnabled = settings.carPlayLiveActivityEnabled
        if !settings.nowPlayingEnabled {
            nowPlaying?.deactivate()
        }
        if !settings.carPlayLiveActivityEnabled {
            liveActivity?.end()
        }
        syncAudioConfig()
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.send(.toneUpdate(settings.defaultTone))
            ws.send(.genderUpdate(enSpeakerGender: settings.enSpeakerGender, thSpeakerGender: settings.thSpeakerGender))
            ws.send(.voiceOutputUpdate(muted: !settings.autoPlayAudio))
            ws.send(
                .memoryUpdate(
                    speakerMemory: speakerMemory,
                    sessionGlossary: settings.sessionGlossary,
                    scenePreset: settings.scenePreset,
                    pausePacing: settings.pausePacing
                )
            )
            ws.send(.partnerProfile(settings.partnerProfile))
            if !wasLiveActivityEnabled && settings.carPlayLiveActivityEnabled {
                liveActivity?.start(snapshot: currentCarPlaySnapshot())
            }
            syncCarPlaySurfaces(immediate: true)
        }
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
                    pausePacing: settings.pausePacing
                )
            )
        }
    }

    public func persistDevSettings() {
        persistence.saveDevSettings(devSettings)
        syncAudioConfig()
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            if devSettings.enabled {
                ws.send(.devConfigUpdate(devSettings.server.isEmpty ? nil : devSettings.server))
            } else {
                // Explicitly clear server overrides when Dev Mode is disabled mid-session.
                ws.send(.devConfigUpdate(nil))
            }
        }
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

    public func applyAudioProfile(_ profile: KhuuAudioProfile) {
        audioRoute.apply(profile: profile)
        persistence.saveAudioProfileRaw(profile.rawValue)
        syncAudioConfig()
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
        settings.gatheringMode = enabled
        persistSettings()
        if wasActive {
            stopLiveSession()
            Task { await startAutoLive() }
        }
    }

    public func clearConversation() {
        turns.removeAll()
        viewingTurnIndexFromEnd = 0
        gatheringSpeakers.removeAll()
        turnBuffer.clear()
        activeTurns = []
        persistence.saveTurns([])
        if isAutoLiveActive {
            syncCarPlaySurfaces(immediate: true)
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
        let desiredRate = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        if isAutoLiveActive, let activeRate = activeSessionSampleRateHz, activeRate != desiredRate {
            // Cleanly reconnect Auto Live when switching between 8 kHz narrowband and 16 kHz wideband
            // so the server's inputSampleRate always matches captured PCM.
            activeSessionSampleRateHz = desiredRate
            syncAudioConfig()
            audioEngine.startCapture(clearManualBuffer: false)
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.forceReconnect()
            syncCarPlaySurfaces(immediate: true)
            return
        }
        syncAudioConfig()
        if isAutoLiveActive {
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
                wasAutoMutedByInterruption = !isMicMuted
                capturePausedByInterruption = true
                isMicMuted = true
                liveState = .muted
                audioLevel = 0
                isVoiceDetected = false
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
                wasAutoMutedByInterruption = false
                capturePausedByInterruption = false
                return
            }
            if shouldResume {
                capturePausedByInterruption = false
                audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .tabletopFarField)
                audioEngine.startCapture(clearManualBuffer: false)
                haptics?.restartEngineIfNeeded()
                if wasAutoMutedByInterruption {
                    wasAutoMutedByInterruption = false
                    setMicMuted(false)
                }
            } else {
                // Stay visibly muted rather than showing "Listening" while capture is stopped.
                wasAutoMutedByInterruption = false
                capturePausedByInterruption = true
                isMicMuted = true
                liveState = .muted
                audioEngine.setMuted(true)
                audioLevel = 0
                isVoiceDetected = false
                syncCarPlaySurfaces(immediate: true)
            }
        }
    }

    public func handleMediaServicesReset() {
        if isAutoLiveActive {
            audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .tabletopFarField)
            syncAudioConfig()
            audioEngine.setMuted(isMicMuted)
            audioEngine.startCapture(clearManualBuffer: false)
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
            Task { await startAutoLive() }
        }
    }

    public func toggleMute() {
        guard isAutoLiveActive else { return }
        setMicMuted(!isMicMuted)
    }

    public func setMicMuted(_ muted: Bool) {
        guard isAutoLiveActive else { return }
        guard isMicMuted != muted else { return }
        isMicMuted = muted
        wasAutoMutedByInterruption = false
        audioEngine.setMuted(muted)
        audioRoute.setHardwareInputMuted(muted)
        haptics?.play(muted ? .micMuted : .micUnmuted)
        if muted {
            liveState = .muted
            audioLevel = 0
            isVoiceDetected = false
        } else {
            if capturePausedByInterruption {
                capturePausedByInterruption = false
                audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .tabletopFarField)
                audioEngine.startCapture(clearManualBuffer: false)
                haptics?.restartEngineIfNeeded()
            }
            liveState = .listening
        }
        syncCarPlaySurfaces(immediate: true)
    }

    public func handleNetworkBecameOnline() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.reconnectNowIfWaiting()
        }
    }

    public func handleNetworkInterfaceChanged() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.forceReconnect()
        }
    }

    public func replayLastIncomingTurn(slow: Bool = false) {
        guard let last = turns.last else { return }
        Task { await replayTurn(last, slow: slow) }
    }

    public func startAutoLive() async {
        guard !isStartingAutoLive else { return }
        isStartingAutoLive = true
        defer { isStartingAutoLive = false }

        if networkMonitor?.isOnline == false {
            let msg = settings.offlineFallbackEnabled
                ? "Auto Live requires internet. Use Tap-to-Speak or typing for offline EN↔TH translation."
                : "You're offline. Reconnect to start Auto Live."
            errorMessage = msg
            toastCenter?.show(.init(id: "auto-live-offline", message: msg, tone: .warning, placement: .top))
            return
        }

        guard await ensureMicPermission() else {
            errorMessage = "Microphone access is required for live voice translation."
            return
        }

        stopLiveSession(flushPlayback: true, deactivateAudioSession: false)
        sessionGeneration &+= 1
        resetTransientDiagnostics()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        runtimeEchoLeak = false
        isMicMuted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        wasGateOpenLastFrame = false
        pendingDeactivateAfterPlayback = false
        seenTurnSignatures.removeAll()
        lastServerFrameAtMs = Date().timeIntervalSince1970 * 1000
        awaitingServerSinceMs = nil
        isStreamStalled = false
        isHoldingFinalizedTurn = false
        checkingMeaningTurnId = nil
        liveMode = "auto"
        liveState = .connecting
        activeManualSpeaker = nil
        handshakeBuffer.reset(mode: "auto")
        audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .tabletopFarField)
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
            Task { await startManualTurn(for: speaker) }
        @unknown default:
            errorMessage = "Microphone access is required to record voice."
        }
    }

    public func startManualTurn(for speaker: LanguageCode) async {
        if activeManualSpeaker == speaker && liveMode == "manual" && liveState == .speaking {
            finishManualTurn()
            return
        }
        guard await ensureMicPermission() else {
            errorMessage = "Microphone access is required to record voice."
            return
        }
        startManualTurnWithGrantedPermission(for: speaker)
    }

    private func startManualTurnWithGrantedPermission(for speaker: LanguageCode) {
        if liveMode != nil || liveState != .idle {
            stopLiveSession(flushPlayback: false, deactivateAudioSession: false)
        }
        sessionGeneration &+= 1
        resetTransientDiagnostics()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        stopReplay()
        isManualFallbackInFlight = false
        pendingDeactivateAfterPlayback = false

        seenTurnSignatures.removeAll()
        lastServerFrameAtMs = Date().timeIntervalSince1970 * 1000
        awaitingServerSinceMs = nil
        isStreamStalled = false
        isHoldingFinalizedTurn = false
        checkingMeaningTurnId = nil
        liveMode = "manual"
        activeManualSpeaker = speaker
        liveState = .speaking
        recordingElapsedSeconds = 0
        isMicMuted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        wasGateOpenLastFrame = false
        handshakeBuffer.reset(mode: "manual")
        audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .handheldDirectional)
        activeSessionSampleRateHz = audioRoute.isNarrowbandHardware ? 8_000 : 16_000
        syncAudioConfig()

        if networkMonitor?.isOnline == false && settings.offlineFallbackEnabled {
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
        liveState = .translating
        audioLevel = 0
        isVoiceDetected = false
        haptics?.play(.walkiePTTUp)

        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let capturedWav = await self.audioEngine.stopCaptureAndExportManualWavBase64()
            guard !Task.isCancelled, self.sessionGeneration == expectedGen, self.liveMode == "manual" else { return }

            if self.networkMonitor?.isOnline == false && self.settings.offlineFallbackEnabled {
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

            try? await Task.sleep(for: .seconds(12))
            guard !Task.isCancelled, self.sessionGeneration == expectedGen else { return }
            let hasStreamedOutput =
                self.isPlayingLiveAudio ||
                self.turnBuffer.getActiveTurns().contains { !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if self.liveMode == "manual" && self.liveState == .translating && !hasStreamedOutput {
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
            }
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
        if isAutoLiveActive {
            ws.send(.cancelPlayback(turnId: nil))
            liveState = isMicMuted ? .muted : .listening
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
        sessionGeneration &+= 1
        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = nil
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
        playbackProgressTask?.cancel()
        playbackProgressTask = nil
        livePlaybackTurnId = nil
        livePlaybackStartedAtMs = nil
        livePlaybackDurationMs = 0
        isHoldingFinalizedTurn = false
        awaitingServerSinceMs = nil
        isStreamStalled = false
        checkingMeaningTurnId = nil

        handshakeBuffer.reset(mode: nil)
        ws.disconnect()
        if flushPlayback {
            audioEngine.stopAll()
            isPlayingLiveAudio = false
            pendingDeactivateAfterPlayback = false
            if deactivateAudioSession {
                audioRoute.deactivate()
            }
        } else {
            audioEngine.stopCapture()
            if deactivateAudioSession {
                if !isPlayingLiveAudio && replayingTurnId == nil {
                    audioEngine.stopAll()
                    audioRoute.deactivate()
                    pendingDeactivateAfterPlayback = false
                } else {
                    pendingDeactivateAfterPlayback = true
                }
            }
        }
        audioRoute.setHardwareInputMuted(false)
        nowPlaying?.deactivate()
        liveActivity?.end()
        turnBuffer.clear()
        activeTurns = []
        liveMode = nil
        activeManualSpeaker = nil
        activeSessionSampleRateHz = nil
        recordingElapsedSeconds = 0
        liveState = .idle
        isMicMuted = false
        wasAutoMutedByInterruption = false
        capturePausedByInterruption = false
        audioLevel = 0
        isVoiceDetected = false
        wasGateOpenLastFrame = false
        resetTransientDiagnostics()
        setIdleTimerDisabled(false)
    }

    public func switchToPushToTalk() {
        stopLiveSession()
        activeHealthBanner = nil
    }

    private func resetTransientDiagnostics() {
        diagnostics.isFullDuplex = false
        diagnostics.rtfShedding = false
        diagnostics.lastHealthEvent = nil
        diagnostics.sessionModel = nil
        diagnostics.sttRegion = nil
        diagnostics.wsRttMs = nil
        diagnostics.pendingServerRestartKeys = []
        diagnostics.reconnectAttempts = 0
        diagnostics.playbackUnderrunCount = 0
        diagnostics.speakingRateWpm = nil
        diagnostics.latestTurnTelemetry = nil
        diagnostics.gateOpen = false
        diagnostics.shieldReason = nil
        diagnostics.micLowWarning = false
        diagnostics.guardrailRejectCount = 0
        diagnostics.echoGateSuppressedMs = 0
        diagnostics.agentTextActive = false
        diagnostics.firstAudioLatencyMs = nil
        diagnostics.captionFlickerRate = 0
        diagnostics.wsReconnectCount = 0
        diagnostics.activeEngine = nil
        diagnostics.engineSubMode = nil
        diagnostics.isStreamStalled = false
        diagnostics.lastGuardrailReason = nil
        activeHealthBanner = nil
    }

    private func maybeDeactivateAfterTrailingPlayback() {
        guard pendingDeactivateAfterPlayback,
              liveMode == nil,
              !isPlayingLiveAudio,
              replayingTurnId == nil else { return }
        pendingDeactivateAfterPlayback = false
        audioEngine.stopAll()
        audioRoute.deactivate()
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
        checkingMeaningTurnId = turn.id
        defer {
            if checkingMeaningTurnId == turn.id { checkingMeaningTurnId = nil }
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
            let clean = res.translation.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty,
                  passesGuardrail(sourceText: text, translation: clean, targetLang: targetSource) else {
                return nil
            }
            updateBackTranslation(turnId: turn.id, value: clean)
            return clean
        } catch {
            return nil
        }
    }

    private func updateBackTranslation(turnId: String, value: String) {
        guard let idx = turns.firstIndex(where: { $0.id == turnId }) else { return }
        turns[idx].backTranslation = value
        persistence.saveTurns(turns)
    }

    public func sendTextTurn(text: String, speaker: LanguageCode) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let target = targetLanguage(for: speaker)
        isSendingText = true
        errorMessage = nil
        defer { isSendingText = false }

        if networkMonitor?.isOnline == false,
           settings.offlineFallbackEnabled,
           let offlineService,
           OfflineTranslationService.supportsPair(source: speaker, target: target) {
            do {
                let translated = try await offlineService.translateText(trimmed, sourceLang: speaker, targetLang: target)
                guard passesGuardrail(sourceText: trimmed, translation: translated, targetLang: target) else {
                    errorMessage = guardrailErrorMessage
                    return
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
            } catch {
                errorMessage = error.localizedDescription
            }
            return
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
                    proMode: settings.liveModel == .gemini4Hydrogen || settings.liveModel == .gemini4Neon,
                    partnerProfile: settings.partnerProfile
                )
            )

            let resolvedSource = res.detectedSourceLang ?? speaker
            let resolvedTarget = res.targetLang ?? target
            var verifiedTranslation = res.translation
            if !passesGuardrail(sourceText: trimmed, translation: verifiedTranslation, targetLang: resolvedTarget) {
                if settings.offlineFallbackEnabled,
                   let offlineService,
                   let fallback = try? await offlineService.translateText(trimmed, sourceLang: resolvedSource, targetLang: resolvedTarget),
                   passesGuardrail(sourceText: trimmed, translation: fallback, targetLang: resolvedTarget) {
                    verifiedTranslation = fallback
                } else {
                    errorMessage = guardrailErrorMessage
                    return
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
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func correctTurn(turnId: String, correctedOriginal: String) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty,
              let initialIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }

        let oldTurn = turns[initialIdx]
        if oldTurn.originalText.trimmingCharacters(in: .whitespacesAndNewlines) == clean { return true }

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
            persistence.saveTurns(turns)

            recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
            return true
        } catch is CancellationError {
            return false
        } catch {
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

        let voiceGender = turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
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

        if networkMonitor?.isOnline == false, settings.offlineFallbackEnabled, let offlineService {
            offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                Task { @MainActor [weak self] in
                    if self?.replayingTurnId == turn.id {
                        self?.replayingTurnId = nil
                        self?.maybeDeactivateAfterTrailingPlayback()
                    }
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
            guard replayingTurnId == turn.id, replayGeneration == expectedReplayGen else { return }
            if settings.offlineFallbackEnabled, let offlineService {
                offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                    Task { @MainActor [weak self] in
                        if self?.replayingTurnId == turn.id {
                            self?.replayingTurnId = nil
                            self?.maybeDeactivateAfterTrailingPlayback()
                        }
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

        if networkMonitor?.isOnline == false, settings.offlineFallbackEnabled, let offlineService {
            offlineService.speak(trimmed, language: targetLang, slow: false) { [weak self] in
                Task { @MainActor [weak self] in
                    if self?.replayingTurnId == tokenId {
                        self?.replayingTurnId = nil
                        self?.maybeDeactivateAfterTrailingPlayback()
                    }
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
            guard replayingTurnId == tokenId, replayGeneration == expectedReplayGen else { return }
            if settings.offlineFallbackEnabled, let offlineService {
                offlineService.speak(trimmed, language: targetLang, slow: false) { [weak self] in
                    Task { @MainActor [weak self] in
                        if self?.replayingTurnId == tokenId {
                            self?.replayingTurnId = nil
                            self?.maybeDeactivateAfterTrailingPlayback()
                        }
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
        audioEngine.onCaptureFrame = { [weak self] event in
            self?.handleCaptureFrameFromAudioThread(event)
        }
        audioEngine.onPlaybackStateChanged = { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isPlayingLiveAudio = event.isPlaying
                self.diagnostics.playbackUnderrunCount = event.underrunCount
                if self.isAutoLiveActive {
                    self.syncCarPlaySurfaces(immediate: true)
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
                if !event.isPlaying {
                    self.playbackProgressTask?.cancel()
                    self.playbackProgressTask = nil
                    if let activeTurn = self.livePlaybackTurnId {
                        self.ws.send(
                            .playbackProgress(
                                turnId: activeTurn,
                                playedMs: nil,
                                durationMs: nil,
                                text: nil,
                                characterIndex: nil,
                                audioEnded: true
                            )
                        )
                    }
                    self.livePlaybackTurnId = nil
                    self.livePlaybackStartedAtMs = nil
                    self.livePlaybackDurationMs = 0
                    self.maybeDeactivateAfterTrailingPlayback()
                }
            }
        }
        audioEngine.onEngineError = { [weak self] msg in
            Task { @MainActor [weak self] in
                self?.errorMessage = msg
            }
        }
        audioEngine.onMutedSpeechDetected = { [weak self] in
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
        }
        audioEngine.onAmbientNoisyChanged = { [weak self] isNoisy in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.diagnostics.isAmbientNoisy = isNoisy
                if !self.devSettings.enabled || self.devSettings.client.whisperSafeMode == "auto" {
                    self.syncAudioConfig()
                }
                if self.isAutoLiveActive {
                    self.ws.send(.ambientUpdate(ambientNoisy: isNoisy, aecActive: self.diagnostics.aecActive))
                }
            }
        }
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
                self.liveState = .reconnecting
                self.awaitingServerSinceMs = nil
                self.isStreamStalled = false
                self.diagnostics.isStreamStalled = false
                self.diagnostics.reconnectAttempts = attempt
                self.diagnostics.wsReconnectCount += 1
                self.turnBuffer.clear()
                self.activeTurns = []
                self.haptics?.play(.connectionWarning)
                self.syncCarPlaySurfaces(immediate: true)
            }
        }
        ws.onDisconnected = { [weak self] reason in
            Task { @MainActor [weak self] in
                self?.handleSocketDisconnected(reason: reason)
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

        nowPlaying?.onToggleMute = { [weak self] in
            self?.toggleMute()
        }
        nowPlaying?.onSetMuted = { [weak self] muted in
            self?.setMicMuted(muted)
        }
        nowPlaying?.onInterruptOrCommit = { [weak self] in
            guard let self else { return }
            if self.isPlayingLiveAudio {
                self.interruptLivePlayback()
            } else {
                self.commitLiveTurn()
            }
        }
        nowPlaying?.onReplayLast = { [weak self] in
            self?.replayLastIncomingTurn(slow: false)
        }
        nowPlaying?.onSlowReplayLast = { [weak self] in
            self?.replayLastIncomingTurn(slow: true)
        }
        nowPlaying?.onCycleTone = { [weak self] in
            self?.cycleTone()
        }
        nowPlaying?.onStopSession = { [weak self] in
            self?.stopLiveSession()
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
            self.audioLevel = event.levelNormalized
            self.isVoiceDetected = event.gateOpen && !event.shielded
            self.diagnostics.frameRms = event.frameRms
            self.diagnostics.noiseFloor = event.noiseFloor
            self.diagnostics.gateOpen = event.gateOpen
            self.diagnostics.shieldReason = event.shielded ? event.shieldReason.rawValue : "open"
            self.diagnostics.sampleRateHz = event.sampleRate
            self.diagnostics.clippingRatio = event.clippingRatio
            self.diagnostics.micLowWarning = event.gateOpen && event.frameRms < 0.0025
            self.diagnostics.speechConfidence = event.speechConfidence
            self.diagnostics.rejectedNoiseConfidence = event.rejectedNoiseConfidence
            self.diagnostics.isAmbientNoisy = event.isAmbientNoisy
            if event.shielded {
                self.diagnostics.echoGateSuppressedMs += 20
            }

            if event.gateOpen && !self.wasGateOpenLastFrame && self.liveMode == "auto" && !self.isMicMuted {
                self.haptics?.play(.speechGateOpened)
            }
            self.wasGateOpenLastFrame = event.gateOpen

            if event.gateOpen {
                self.lastFrameSpeechAtMs = ProcessInfo.processInfo.systemUptime * 1000.0
                if self.liveMode == "auto" && !self.isMicMuted {
                    self.liveState = .speaking
                }
            } else if self.liveMode == "auto" && !self.isMicMuted && self.liveState == .speaking {
                self.liveState = .listening
            }
        }
    }

    private func handleServerFrame(_ frame: ServerLiveFrame) {
        guard liveMode != nil && liveState != .idle else { return }
        noteServerFrameReceived()

        switch frame {
        case .ready(let model, let liveModel, _, let sttRegion, let engine, let engineSubMode):
            diagnostics.sessionModel = model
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
            let buffered = handshakeBuffer.markReadyAndDrain()
            if liveMode == "auto" {
                liveState = isMicMuted ? .muted : .listening
                syncCarPlaySurfaces(immediate: true)
            } else if liveMode == "manual" {
                ws.send(.activityStart)
                for chunk in buffered {
                    ws.send(.audio(base64Pcm: chunk))
                }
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

        case .outputTranscript(let text, let turnId, let sourceLang, let targetLang, let turnSeq, let segmentId):
            if liveMode == "manual" {
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
            }
            audioEngine.setModelResponding(true)
            let engineId = diagnostics.activeEngine ?? ""
            let isFinalToken = engineId == "soniox_sts_v6"
                || engineId == "soniox_gemini_polish"
                || engineId == "soniox-direct"
                || engineId.isEmpty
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
            if diagnostics.firstAudioLatencyMs == nil {
                diagnostics.firstAudioLatencyMs = max(0, Date().timeIntervalSince1970 * 1000 - lastServerFrameAtMs)
            }
            if liveMode == "auto" && !isMicMuted {
                liveState = .translating
            }
            if isAutoLiveActive {
                syncCarPlaySurfaces(immediate: false)
            }

        case .audio(let base64Pcm24k, let turnId, let targetLang):
            if settings.autoPlayAudio && !base64Pcm24k.isEmpty {
                audioEngine.setModelResponding(true)
                let resolvedTarget = targetLang ?? turnBuffer.getTurn(turnId)?.targetLang
                let bus = resolveDualRouteBus(for: resolvedTarget)
                noteLivePlaybackChunk(turnId: turnId, base64Pcm24k: base64Pcm24k)
                audioEngine.enqueueLivePCM24k(base64: base64Pcm24k, turnId: turnId, bus: bus)
            }

        case .turnProgress(let turnId):
            turnBuffer.touchTurn(turnId)

        case .turnComplete(
            let empty, let turnId, let sourceLang, let targetLang, _,
            let avgConf, let spans, _, let spkId, let spkLabel, let spkColor, let spkVoice, let telemetry,
            let turnSeq, let segmentId
        ):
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
                    if appendTurn(newTurn) {
                        holdFinalizedTurnBriefly()
                    }
                    enqueueBackgroundPhoneticEnrich(for: newTurn)
                    if let capturedPcm, !capturedPcm.isEmpty, !cleanOut.isEmpty {
                        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: capturedPcm, sampleRate: 24_000)
                        let voiceGender = src == .th ? settings.thSpeakerGender : settings.enSpeakerGender
                        let key = ttsCacheKey(targetLang: tgt, tone: settings.defaultTone, voiceGender: voiceGender, text: cleanOut)
                        storeTtsCache(key: key, data: wav)
                    }
                    haptics?.play(.translationReceived)
                }
            }

            if liveMode == "manual" {
                let expectedGen = sessionGeneration
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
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
                liveState = isMicMuted ? .muted : .listening
                syncCarPlaySurfaces(immediate: true)
            }

        case .bargeIn(let turnId, _, _):
            guard devSettings.server.bargeInEnabled == true else { return }
            audioEngine.flushLivePlayback()
            audioEngine.setForcedHold(ms: 150)
            turnBuffer.interruptTurn(turnId)
            activeTurns = turnBuffer.getActiveTurns()

        case .guardrailEvent(let turnId, let reason, _, _, _, _):
            diagnostics.guardrailRejectCount += 1
            diagnostics.lastGuardrailReason = reason
            if let turnId {
                turnBuffer.interruptTurn(turnId)
                activeTurns = turnBuffer.getActiveTurns()
            }

        case .health(let event):
            diagnostics.lastHealthEvent = event
            if event.code == .echoLeak {
                runtimeEchoLeak = true
                diagnostics.isFullDuplex = false
                syncAudioConfig()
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
        lastServerFrameAtMs = nowMs
        if awaitingServerSinceMs != nil {
            awaitingServerSinceMs = nowMs
        }
        if isStreamStalled {
            isStreamStalled = false
            diagnostics.isStreamStalled = false
        }
    }

    internal func evaluateStreamWatchdog(nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        guard liveMode != nil,
              liveState != .idle,
              liveState != .connecting,
              liveState != .reconnecting else {
            awaitingServerSinceMs = nil
            if isStreamStalled {
                isStreamStalled = false
                diagnostics.isStreamStalled = false
            }
            return
        }

        // Only expect server JSON frames while actively translating, holding an in-flight
        // turn, or streaming live Auto speech — never during quiet idle listening.
        let expectingServerResponse =
            liveState == .translating ||
            !activeTurns.isEmpty ||
            (liveMode == "auto" && liveState == .speaking && isVoiceDetected)

        guard expectingServerResponse else {
            awaitingServerSinceMs = nil
            if isStreamStalled {
                isStreamStalled = false
                diagnostics.isStreamStalled = false
            }
            return
        }

        if awaitingServerSinceMs == nil {
            awaitingServerSinceMs = nowMs
        }
        let baselineMs = max(lastServerFrameAtMs, awaitingServerSinceMs ?? nowMs)
        let stalled = (nowMs - baselineMs) > Self.streamStallThresholdMs
        if stalled != isStreamStalled {
            isStreamStalled = stalled
            diagnostics.isStreamStalled = stalled
        }
    }

    private func startStreamWatchdog() {
        streamWatchdogTask?.cancel()
        lastServerFrameAtMs = Date().timeIntervalSince1970 * 1000
        awaitingServerSinceMs = nil
        streamWatchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { return }
                self.evaluateStreamWatchdog()
            }
        }
    }

    private func scheduleVolatileCaptionFlush() {
        volatileDebounceTask?.cancel()
        volatileDebounceTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self else { return }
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

    private func noteLivePlaybackChunk(turnId: Int, base64Pcm24k: String) {
        guard liveMode != nil else { return }
        let byteCount = Data(base64Encoded: base64Pcm24k, options: .ignoreUnknownCharacters)?.count ?? 0
        let chunkMs = Int((Double(byteCount / 2) * 1000.0 / 24_000.0).rounded())
        if livePlaybackTurnId != turnId {
            livePlaybackTurnId = turnId
            livePlaybackStartedAtMs = Date().timeIntervalSince1970 * 1000
            livePlaybackDurationMs = 0
        }
        livePlaybackDurationMs += max(0, chunkMs)
        startPlaybackProgressLoop()
    }

    private func startPlaybackProgressLoop() {
        guard playbackProgressTask == nil else { return }
        playbackProgressTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled, let self, let turnId = self.livePlaybackTurnId else { break }
                let startedAt = self.livePlaybackStartedAtMs ?? Date().timeIntervalSince1970 * 1000
                let elapsed = Int(max(0, Date().timeIntervalSince1970 * 1000 - startedAt))
                let duration = max(self.livePlaybackDurationMs, elapsed)
                self.ws.send(
                    .playbackProgress(
                        turnId: turnId,
                        playedMs: elapsed,
                        durationMs: duration,
                        text: nil,
                        characterIndex: nil,
                        audioEnded: false
                    )
                )
            }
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
        }
        stopLiveSession()
    }

    private func runManualVoiceTurnFallback(speaker: LanguageCode, wavBase64: String?, expectedGen: UInt64) async {
        guard !isManualFallbackInFlight, sessionGeneration == expectedGen else { return }
        isManualFallbackInFlight = true
        var startedAudioReplay = false
        defer {
            isManualFallbackInFlight = false
            if sessionGeneration == expectedGen {
                stopLiveSession(flushPlayback: !startedAudioReplay)
            }
        }
        guard let wavBase64, !wavBase64.isEmpty else { return }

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
                    proMode: settings.liveModel == .gemini4Hydrogen || settings.liveModel == .gemini4Neon,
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
            return
        } catch {
            if sessionGeneration == expectedGen {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func enqueueBackgroundPhoneticEnrich(for turn: ConversationTurn) {
        guard settings.showPhonetics, turn.phonetic.isEmpty else { return }
        let thaiCandidate: String
        if turn.targetLang == .th {
            thaiCandidate = turn.translatedText
        } else if turn.sourceLang == .th {
            thaiCandidate = turn.originalText
        } else {
            return
        }
        guard !thaiCandidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        let turnId = turn.id
        let partnerLang = settings.partnerLanguage
        Task { [weak self] in
            guard let self else { return }
            let phonetic = await self.api.enrichThaiPhonetics(thaiText: thaiCandidate, partnerLanguage: partnerLang)
            guard !phonetic.isEmpty,
                  let idx = self.turns.firstIndex(where: { $0.id == turnId }) else { return }
            self.turns[idx].phonetic = phonetic
            self.persistence.saveTurns(self.turns)
            if self.isAutoLiveActive {
                self.syncCarPlaySurfaces(immediate: true)
            }
        }
    }

    @discardableResult
    private func appendTurn(_ turn: ConversationTurn) -> Bool {
        if let seq = turn.turnSeq {
            let signature = "\(turn.originalText)|\(turn.translatedText)"
            if let existing = seenTurnSignatures[seq], existing == signature {
                return false
            }
            seenTurnSignatures[seq] = signature
        } else if let segmentId = turn.segmentId, !segmentId.isEmpty {
            let signature = "\(segmentId)|\(turn.originalText)|\(turn.translatedText)"
            if seenTurnSignatures[segmentId.hashValue] == signature {
                return false
            }
            seenTurnSignatures[segmentId.hashValue] = signature
        }
        turns.append(turn)
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        return true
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
        guard OfflineTranslationService.supportsPair(source: speaker, target: target) else {
            errorMessage = "Offline voice translation supports English ↔ Thai only."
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
        let rate = activeSessionSampleRateHz ?? (audioRoute.isNarrowbandHardware ? 8_000 : 16_000)
        let isGatheringSession = settings.gatheringMode && turnMode == "auto"
        let effectiveModel: LiveModelId
        let effectiveTts: LiveTtsBackend
        let requestedModel: LiveModelId =
            settings.liveModel == .appleOffline ? .sonioxGeminiPolish : settings.liveModel
        if isGatheringSession && !requestedModel.supportsGathering {
            effectiveModel = capabilities?.defaultProModel ?? .sonioxGeminiPolish
            effectiveTts = capabilities?.defaultTts ?? .sonioxTtsRtV2
        } else {
            effectiveModel = requestedModel
            effectiveTts = settings.liveTts
        }
        return LiveSessionStartOptions(
            direction: direction,
            partnerLang: settings.partnerLanguage,
            turnMode: turnMode,
            liveModel: effectiveModel,
            liveTts: effectiveTts,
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
            devConfig: (devSettings.enabled && !devSettings.server.isEmpty) ? devSettings.server : nil,
            partnerProfile: settings.partnerProfile
        )
    }

    private func syncAudioConfig() {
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
            let widen = audioRoute.requiresEchoWidening
            cfg.echoShieldConfig = AdaptiveEchoShieldConfig(
                decayMinMs: widen ? max(c.echoDecayMinMs, 540) : c.echoDecayMinMs,
                decayMaxMs: widen ? max(c.echoDecayMaxMs, 1180) : c.echoDecayMaxMs
            )
        } else {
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

        let effectiveAec = cfg.aecConfirmedOn && (liveMode == nil || audioEngine.isVoiceProcessingActive)
        if let sessionModel = diagnostics.sessionModel, !sessionModel.isEmpty {
            diagnostics.isFullDuplex = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: liveMode ?? "auto",
                sessionModel: sessionModel,
                aecActive: effectiveAec,
                runtimeEchoLeak: runtimeEchoLeak,
                duplexMode: devSettings.enabled ? devSettings.client.duplexMode : "auto"
            )
        }
        cfg.fullDuplex = diagnostics.isFullDuplex

        diagnostics.aecActive = effectiveAec
        diagnostics.isBluetoothRoute = audioRoute.isBluetoothRoute
        diagnostics.narrowbandDetected = cfg.narrowbandMode
        diagnostics.dualRouteSplitActive = cfg.dualRouteSplitActive
        audioEngine.updateConfig(cfg)
    }

    private func resolveDualRouteBus(for targetLang: LanguageCode?) -> AudioOutputBus {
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
            turns: turns,
            isCarAudio: audioRoute.isCarAudioRoute || audioRoute.effectiveProfile == .carAudio,
            carPortName: audioRoute.carPortName
        )
    }

    private func activateCarPlaySurfaces() {
        let snapshot = currentCarPlaySnapshot()
        nowPlaying?.activate(snapshot: snapshot)
        liveActivity?.start(snapshot: snapshot)
    }

    private func syncCarPlaySurfaces(immediate: Bool) {
        guard isAutoLiveActive else { return }
        let snapshot = currentCarPlaySnapshot()
        nowPlaying?.activate(snapshot: snapshot)
        liveActivity?.update(snapshot: snapshot, immediate: immediate)
    }

    private func playReplayData(
        _ data: Data,
        turnId: String,
        playbackRate: Float = 1.0,
        bus: AudioOutputBus = .defaultBus
    ) {
        audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .tabletopFarField)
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
        if let idx = ttsCacheOrder.firstIndex(of: key) {
            ttsCacheOrder.remove(at: idx)
        }
        ttsCacheOrder.append(key)
        ttsCache[key] = data
        while ttsCacheOrder.count > 24 {
            let evicted = ttsCacheOrder.removeFirst()
            ttsCache.removeValue(forKey: evicted)
        }
    }

    private func startStalePruneLoop() {
        stalePruneTask?.cancel()
        stalePruneTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let self else { return }
                let pruned = self.turnBuffer.pruneStaleTurnIds()
                if !pruned.isEmpty {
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
