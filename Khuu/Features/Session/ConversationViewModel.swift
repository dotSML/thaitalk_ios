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

    public let api: KhuuAPIClient
    public let audioRoute: AudioRouteController
    public let keychain: KeychainStore
    private let ws: LiveWebSocketClient
    private let audioEngine: LiveAudioEngine
    private let persistence: LocalPersistence
    private let haptics: HapticsController?
    private let nowPlaying: NowPlayingSessionController?
    private let liveActivity: LiveActivityController?
    private let networkMonitor: NetworkMonitor?
    private let offlineService: OfflineTranslationService?
    private let toastCenter: ToastCenter?
    private let turnBuffer = LiveTurnBuffer()
    private let handshakeBuffer = ManualHandshakeBuffer()

    // 24-entry LRU WAV cache for instant replay & slow mode
    private var ttsCache: [String: Data] = [:]
    private var ttsCacheOrder: [String] = []
    private var activeManualFallbackTask: Task<Void, Never>?
    private var recordingTimerTask: Task<Void, Never>?
    private var stalePruneTask: Task<Void, Never>?
    private var runtimeEchoLeak = false
    private var lastFrameSpeechAtMs: Double = 0
    private var lastMutedToastAtMs: Double = 0
    private var wasGateOpenLastFrame = false

    public init(
        api: KhuuAPIClient,
        ws: LiveWebSocketClient,
        audioEngine: LiveAudioEngine,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        keychain: KeychainStore,
        haptics: HapticsController? = nil,
        nowPlaying: NowPlayingSessionController? = nil,
        liveActivity: LiveActivityController? = nil,
        networkMonitor: NetworkMonitor? = nil,
        offlineService: OfflineTranslationService? = nil,
        toastCenter: ToastCenter? = nil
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
        nowPlaying?.isEnabled = settings.nowPlayingEnabled
        liveActivity?.isEnabled = settings.carPlayLiveActivityEnabled

        wireCallbacks()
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
        settings.partnerLanguage = lang
        persistSettings()
    }

    public func refreshCapabilities() async {
        do {
            let caps = try await api.fetchLiveCapabilities()
            capabilities = caps
            authUnauthorized = false
            errorMessage = nil
            // Keep selected model aligned with available providers
            if let current = caps.models.first(where: { $0.id == settings.liveModel }), !current.available {
                settings.liveModel = caps.defaultModel
                persistSettings()
            }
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

    // MARK: - Persistence & Settings Mutations

    public func persistSettings() {
        persistence.saveSettings(settings)
        audioRoute.autoSwitchForCarAudio = settings.autoCarAudioProfile
        haptics?.isEnabled = settings.hapticsEnabled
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
            syncCarPlaySurfaces(immediate: true)
        }
    }

    public func persistSpeakerMemory() {
        persistence.saveSpeakerMemory(speakerMemory)
        if isAutoLiveActive {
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
        if isAutoLiveActive && devSettings.enabled {
            ws.send(.devConfigUpdate(devSettings.server.isEmpty ? nil : devSettings.server))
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
            audioEngine.stopReplay()
            replayingTurnId = nil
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
        if enabled && !settings.liveModel.supportsGathering {
            settings.liveModel = .gemini4Hydrogen
            settings.liveTts = .gemini38Tts
        }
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
        audioEngine.setMuted(muted)
        audioRoute.setHardwareInputMuted(muted)
        haptics?.play(muted ? .micMuted : .micUnmuted)
        if muted {
            liveState = .muted
            audioLevel = 0
            isVoiceDetected = false
        } else {
            liveState = .listening
        }
        syncCarPlaySurfaces(immediate: true)
    }

    public func handleNetworkBecameOnline() {
        if isAutoLiveActive {
            ws.reconnectNowIfWaiting()
        }
    }

    public func replayLastIncomingTurn(slow: Bool = false) {
        guard let last = turns.last else { return }
        Task { await replayTurn(last, slow: slow) }
    }

    public func startAutoLive() async {
        guard await ensureMicPermission() else {
            errorMessage = "Microphone access is required for live voice translation."
            return
        }

        stopLiveSession()
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        runtimeEchoLeak = false
        isMicMuted = false
        wasGateOpenLastFrame = false
        liveMode = "auto"
        liveState = .connecting
        activeManualSpeaker = nil
        handshakeBuffer.reset(mode: "auto")
        audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .tabletopFarField)
        audioRoute.setHardwareInputMuted(false)
        syncAudioConfig()

        let options = buildSessionStartOptions(direction: .auto, turnMode: "auto")
        ws.connect(options: options)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        setIdleTimerDisabled(true)
        startStalePruneLoop()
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
            stopLiveSession(flushPlayback: false)
        }
        bindAudioEngineCallbacks()
        viewingTurnIndexFromEnd = 0
        errorMessage = nil
        audioEngine.stopReplay()
        replayingTurnId = nil

        liveMode = "manual"
        activeManualSpeaker = speaker
        liveState = .speaking
        recordingElapsedSeconds = 0
        isMicMuted = false
        wasGateOpenLastFrame = false
        handshakeBuffer.reset(mode: "manual")
        audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .handheldDirectional)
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
        haptics?.play(.walkiePTTDown)
    }

    public func finishManualTurn() {
        guard liveMode == "manual", let speaker = activeManualSpeaker else { return }
        recordingTimerTask?.cancel()
        recordingTimerTask = nil
        liveState = .translating
        audioLevel = 0
        isVoiceDetected = false
        audioEngine.stopCapture()
        haptics?.play(.walkiePTTUp)

        let capturedWav = audioEngine.exportManualCaptureWavBase64()
        if networkMonitor?.isOnline == false && settings.offlineFallbackEnabled {
            ws.disconnect()
            activeManualFallbackTask?.cancel()
            activeManualFallbackTask = Task { [weak self] in
                await self?.runOfflineVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav)
            }
            return
        }

        if !handshakeBuffer.isReady() {
            // Short utterance finished before WS handshake completed — run REST voice-turn immediately
            ws.disconnect()
            activeManualFallbackTask?.cancel()
            activeManualFallbackTask = Task { [weak self] in
                await self?.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav)
            }
            return
        }

        // Manual mode sends only `activityEnd` (matching web `useLiveVoiceSession`); sending
        // `audioStreamEnd` immediately after would trigger a duplicate finalize on the bridge.
        ws.send(.activityEnd)

        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(12))
            guard !Task.isCancelled, let self else { return }
            let hasStreamedOutput =
                self.isPlayingLiveAudio ||
                self.turnBuffer.getActiveTurns().contains { !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if self.liveMode == "manual" && self.liveState == .translating && !hasStreamedOutput {
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav)
            }
        }
    }

    public func cancelManualTurn() {
        guard liveMode == "manual" else { return }
        stopLiveSession()
    }

    public func interruptLivePlayback() {
        audioEngine.flushLivePlayback()
        audioEngine.stopReplay()
        offlineService?.stopSpeaking()
        replayingTurnId = nil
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
        activeManualFallbackTask?.cancel()
        activeManualFallbackTask = nil
        recordingTimerTask?.cancel()
        recordingTimerTask = nil
        stalePruneTask?.cancel()
        stalePruneTask = nil

        handshakeBuffer.reset(mode: nil)
        ws.disconnect()
        audioEngine.stopCapture()
        if flushPlayback {
            audioEngine.flushLivePlayback()
            isPlayingLiveAudio = false
        }
        audioRoute.setHardwareInputMuted(false)
        nowPlaying?.deactivate()
        liveActivity?.end()
        turnBuffer.clear()
        activeTurns = []
        liveMode = nil
        activeManualSpeaker = nil
        recordingElapsedSeconds = 0
        liveState = .idle
        isMicMuted = false
        audioLevel = 0
        isVoiceDetected = false
        wasGateOpenLastFrame = false
        setIdleTimerDisabled(false)
    }

    public func switchToPushToTalk() {
        stopLiveSession()
        activeHealthBanner = nil
    }

    private func startRecordingTimer() {
        recordingTimerTask?.cancel()
        recordingTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { return }
                if self.liveMode == "manual" && self.liveState == .speaking {
                    self.recordingElapsedSeconds += 1
                } else {
                    return
                }
            }
        }
    }

    // MARK: - Text Translation, Corrections & Replay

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
                    proMode: settings.liveModel == .gemini4Hydrogen || settings.liveModel == .gemini4Neon
                )
            )

            let resolvedSource = res.detectedSourceLang ?? speaker
            let resolvedTarget = res.targetLang ?? target
            let turn = ConversationTurn(
                speaker: resolvedSource,
                sourceLang: resolvedSource,
                targetLang: resolvedTarget,
                originalText: trimmed,
                translatedText: res.translation,
                phonetic: res.phonetic,
                alternatives: res.alternatives,
                tone: settings.defaultTone
            )
            appendTurn(turn)

            if isAutoLiveActive {
                ws.send(.contextSeed(recentContextMessages(limit: 6)))
            }
            if settings.autoPlayAudio && !res.translation.isEmpty {
                await replayTurn(turn, slow: false)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func correctTurn(turnId: String, correctedOriginal: String) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty,
              let idx = turns.firstIndex(where: { $0.id == turnId }) else { return false }

        let oldTurn = turns[idx]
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
                    proMode: true
                )
            )
            turns[idx].originalText = clean
            turns[idx].translatedText = res.translation
            turns[idx].phonetic = res.phonetic
            turns[idx].alternatives = res.alternatives
            turns[idx].uncertainSpans = nil
            persistence.saveTurns(turns)

            recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func replayTurn(_ turn: ConversationTurn, slow: Bool) async {
        let text = turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }

        let normKey = "\(turn.targetLang.rawValue)|\(turn.tone.rawValue)|norm|\(text)"
        let slowKey = "\(turn.targetLang.rawValue)|\(turn.tone.rawValue)|slow|\(text)"
        replayingTurnId = turn.id
        replayingSlow = slow

        let bus = resolveDualRouteBus(for: turn.targetLang)

        if let cachedNorm = ttsCache[normKey] {
            playReplayData(cachedNorm, turnId: turn.id, playbackRate: slow ? 0.72 : 1.0, bus: bus)
            return
        }
        if slow, let cachedSlow = ttsCache[slowKey] {
            playReplayData(cachedSlow, turnId: turn.id, playbackRate: 1.0, bus: bus)
            return
        }

        if networkMonitor?.isOnline == false, settings.offlineFallbackEnabled, let offlineService {
            offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                Task { @MainActor [weak self] in
                    if self?.replayingTurnId == turn.id {
                        self?.replayingTurnId = nil
                    }
                }
            }
            return
        }

        do {
            let voiceGender = turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: text,
                    targetLang: turn.targetLang,
                    tone: turn.tone,
                    voiceGender: voiceGender,
                    slow: false
                )
            )
            storeTtsCache(key: normKey, data: wav)
            playReplayData(wav, turnId: turn.id, playbackRate: slow ? 0.72 : 1.0, bus: bus)
        } catch {
            if settings.offlineFallbackEnabled, let offlineService {
                offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                    Task { @MainActor [weak self] in
                        if self?.replayingTurnId == turn.id {
                            self?.replayingTurnId = nil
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
        let cacheKey = "\(targetLang.rawValue)|\(settings.defaultTone.rawValue)|norm|\(trimmed)"
        let tokenId = "alt-\(trimmed.hashValue)"
        replayingTurnId = tokenId

        if let cached = ttsCache[cacheKey] {
            playReplayData(cached, turnId: tokenId, bus: resolveDualRouteBus(for: targetLang))
            return
        }
        do {
            let voiceGender = targetLang == .th ? settings.enSpeakerGender : settings.thSpeakerGender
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
            playReplayData(wav, turnId: tokenId, bus: resolveDualRouteBus(for: targetLang))
        } catch {
            replayingTurnId = nil
            errorMessage = error.localizedDescription
        }
    }

    public func stopReplay() {
        audioEngine.stopReplay()
        offlineService?.stopSpeaking()
        replayingTurnId = nil
    }

    public func bindAudioEngineCallbacks() {
        audioEngine.onCaptureFrame = { [weak self] event in
            self?.handleCaptureFrameFromAudioThread(event)
        }
        audioEngine.onPlaybackStateChanged = { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isPlayingLiveAudio = event.isPlaying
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
                let nowMs = Date().timeIntervalSince1970 * 1000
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
                if self.isAutoLiveActive {
                    self.ws.send(.ambientUpdate(ambientNoisy: isNoisy, aecActive: self.diagnostics.aecActive))
                }
            }
        }
    }

    // MARK: - Internal Wiring & Event Handlers

    private func wireCallbacks() {
        ws.onFrame = { [weak self] frame in
            Task { @MainActor [weak self] in
                self?.handleServerFrame(frame)
            }
        }
        ws.onRttMeasured = { [weak self] rttMs in
            Task { @MainActor [weak self] in
                self?.diagnostics.wsRttMs = rttMs
            }
        }
        ws.onReconnecting = { [weak self] attempt in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.liveState = .reconnecting
                self.diagnostics.reconnectAttempts = attempt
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

        audioRoute.onRouteDidChange = { [weak self] in
            guard let self else { return }
            self.syncAudioConfig()
            if self.isAutoLiveActive {
                self.syncCarPlaySurfaces(immediate: true)
            }
        }
        audioRoute.onAutoCarProfileChanged = { [weak self] connected, portName in
            guard let self else { return }
            let msg: String
            if connected {
                let label = (portName?.isEmpty == false) ? (portName ?? "CarPlay") : "CarPlay"
                msg = "\(label) connected — switched to Car Audio profile."
            } else {
                msg = "CarPlay disconnected — restored \(self.audioRoute.activeProfile.displayName)."
            }
            self.toastCenter?.show(.init(id: "car-audio-route", message: msg, tone: .info, placement: .top))
            if self.isAutoLiveActive {
                self.syncCarPlaySurfaces(immediate: true)
            }
        }
        audioRoute.onHardwareMuteChanged = { [weak self] muted in
            self?.setMicMuted(muted)
        }
        audioRoute.onInterruptionChanged = { [weak self] began, shouldResume in
            guard let self else { return }
            if began {
                self.audioEngine.stopCapture()
                self.audioEngine.flushLivePlayback()
            } else if shouldResume && self.isAutoLiveActive {
                self.audioEngine.startCapture(clearManualBuffer: false)
                self.haptics?.restartEngineIfNeeded()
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
    }

    private nonisolated func handleCaptureFrameFromAudioThread(_ event: CaptureFrameEvent) {
        let toSend = handshakeBuffer.acceptCapturedFrames(event.framesBase64)
        for chunk in toSend {
            ws.send(.audio(base64Pcm: chunk))
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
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

            if event.gateOpen && !self.wasGateOpenLastFrame && self.liveMode == "auto" && !self.isMicMuted {
                self.haptics?.play(.speechGateOpened)
            }
            self.wasGateOpenLastFrame = event.gateOpen

            if event.gateOpen {
                self.lastFrameSpeechAtMs = Date().timeIntervalSince1970 * 1000
                if self.liveMode == "auto" && !self.isMicMuted {
                    self.liveState = .speaking
                }
            } else if self.liveMode == "auto" && !self.isMicMuted && self.liveState == .speaking {
                self.liveState = .listening
            }
        }
    }

    private func handleServerFrame(_ frame: ServerLiveFrame) {
        switch frame {
        case .ready(let model, _, _, let sttRegion):
            diagnostics.sessionModel = model
            diagnostics.sttRegion = sttRegion
            diagnostics.reconnectAttempts = 0
            diagnostics.isFullDuplex = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: liveMode ?? "auto",
                sessionModel: model,
                aecActive: diagnostics.aecActive,
                runtimeEchoLeak: runtimeEchoLeak,
                duplexMode: devSettings.enabled ? devSettings.client.duplexMode : "auto"
            )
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
            let spkId, let spkLabel, let spkColor, let spkVoice
        ):
            // Note: `echoFiltered == true` means the server ALREADY ran echo filtering on this
            // transcript (so the client must accept it rather than dropping it).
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
            if let wpm { diagnostics.speakingRateWpm = wpm }
            activeTurns = turnBuffer.getActiveTurns()
            if isAutoLiveActive {
                syncCarPlaySurfaces(immediate: false)
            }

        case .outputTranscript(let text, let turnId, let sourceLang, let targetLang):
            if liveMode == "manual" {
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
            }
            audioEngine.setModelResponding(true)
            turnBuffer.appendOutput(
                text: text,
                turnId: turnId,
                sourceLang: sourceLang,
                targetLang: targetLang
            )
            activeTurns = turnBuffer.getActiveTurns()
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
                audioEngine.enqueueLivePCM24k(base64: base64Pcm24k, turnId: turnId, bus: bus)
            }

        case .turnProgress(let turnId):
            turnBuffer.touchTurn(turnId)

        case .turnComplete(
            let empty, let turnId, let sourceLang, let targetLang, _,
            let avgConf, let spans, _, let spkId, let spkLabel, let spkColor, let spkVoice, let telemetry
        ):
            audioEngine.notifyTurnCompleted()
            let capturedPcm = audioEngine.takeCapturedTurnPCM24k(turnId: turnId)
            if let telemetry { diagnostics.latestTurnTelemetry = telemetry }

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
                        isGatheringTurn: settings.gatheringMode ? true : nil
                    )
                    appendTurn(newTurn)
                    enqueueBackgroundPhoneticEnrich(for: newTurn)
                    if let capturedPcm, !capturedPcm.isEmpty, !cleanOut.isEmpty {
                        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: capturedPcm, sampleRate: 24_000)
                        let normKey = "\(tgt.rawValue)|\(settings.defaultTone.rawValue)|norm|\(cleanOut)"
                        storeTtsCache(key: normKey, data: wav)
                    }
                    haptics?.play(.translationReceived)
                }
            }

            if liveMode == "manual" {
                activeManualFallbackTask?.cancel()
                activeManualFallbackTask = nil
                if completed.input.isEmpty && completed.output.isEmpty,
                   let speaker = activeManualSpeaker,
                   let wav = audioEngine.exportManualCaptureWavBase64() {
                    Task { await runManualVoiceTurnFallback(speaker: speaker, wavBase64: wav) }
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

    private func handleSocketDisconnected(reason: String?) {
        if liveMode == "manual", let speaker = activeManualSpeaker {
            let wav = audioEngine.exportManualCaptureWavBase64()
            if let wav {
                Task { await runManualVoiceTurnFallback(speaker: speaker, wavBase64: wav) }
                return
            }
        }
        if let reason, !reason.isEmpty, liveState != .idle {
            errorMessage = reason
        }
        stopLiveSession()
    }

    private func runManualVoiceTurnFallback(speaker: LanguageCode, wavBase64: String?) async {
        defer { stopLiveSession() }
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
                    ambientNoisy: false,
                    contextHistory: recentContextMessages(limit: 8),
                    speakerMemory: speakerMemory,
                    includeAudio: settings.autoPlayAudio,
                    proMode: settings.liveModel == .gemini4Hydrogen || settings.liveModel == .gemini4Neon
                )
            )
            let src = res.detectedSourceLang ?? speaker
            let tgt = res.targetLang ?? target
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
            if settings.autoPlayAudio, let audioB64 = res.audioBase64, let data = Data(base64Encoded: audioB64) {
                playReplayData(data, turnId: turn.id)
            }
        } catch {
            errorMessage = error.localizedDescription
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

    private func appendTurn(_ turn: ConversationTurn) {
        turns.append(turn)
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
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

    private func runOfflineVoiceTurnFallback(speaker: LanguageCode, wavBase64: String?) async {
        defer { stopLiveSession() }
        guard let wavBase64, !wavBase64.isEmpty, let wavData = Data(base64Encoded: wavBase64),
              let offlineService else { return }

        let target = targetLanguage(for: speaker)
        guard OfflineTranslationService.supportsPair(source: speaker, target: target) else {
            errorMessage = "Offline voice translation supports English ↔ Thai only."
            return
        }

        do {
            guard let decoded = PCMCodec.decodeWavToFloat32PCM(wavData) else { return }
            let pcm16 = wavData.dropFirst(44)
            let transcript = try await offlineService.transcribePCM16(
                Data(pcm16),
                sampleRate: decoded.sampleRate,
                language: speaker
            )
            let cleanTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanTranscript.isEmpty else { return }
            let translated = try await offlineService.translateText(cleanTranscript, sourceLang: speaker, targetLang: target)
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
                await replayTurn(turn, slow: false)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func buildSessionStartOptions(direction: LiveDirection, turnMode: String) -> LiveSessionStartOptions {
        let isNarrowband = audioRoute.isNarrowbandHardware
        return LiveSessionStartOptions(
            direction: direction,
            partnerLang: settings.partnerLanguage,
            turnMode: turnMode,
            liveModel: settings.liveModel,
            liveTts: settings.liveTts,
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
            inputSampleRate: isNarrowband ? 8_000 : 16_000,
            ambientNoisy: diagnostics.isAmbientNoisy,
            gatheringMode: settings.gatheringMode && turnMode == "auto",
            gatheringAutoClone: settings.gatheringAutoClone,
            textOnly: !settings.autoPlayAudio,
            devConfig: (devSettings.enabled && !devSettings.server.isEmpty) ? devSettings.server : nil
        )
    }

    private func syncAudioConfig() {
        var cfg = AudioCaptureConfig()
        cfg.turnMode = liveMode ?? "auto"
        cfg.fullDuplex = diagnostics.isFullDuplex
        cfg.voiceOutputMuted = !settings.autoPlayAudio
        cfg.hardwareTailMs = audioRoute.outputLatencyMs
        cfg.narrowbandMode = audioRoute.isNarrowbandHardware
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
            cfg.whisperSafe = c.whisperSafeMode != "off"
            cfg.outputBusGain = c.outputBusGain
            cfg.ttsOnsetRampMs = c.ttsOnsetRampMs
            cfg.playbackFirstBurstCushionMs = c.playbackFirstBurstCushionMs
            cfg.speechGateConfig = LiveSpeechGateConfig(
                idleRmsMin: c.speechGateIdleRmsMin,
                idleFloorMult: c.speechGateIdleFloorMult,
                playbackRmsMin: c.speechGatePlaybackRmsMin,
                hangoverMs: c.speechGateHangoverMs,
                playbackHangoverMs: c.speechGatePlaybackHangoverMs,
                preRollMs: c.speechGatePreRollMs
            )
            cfg.echoShieldConfig = AdaptiveEchoShieldConfig(
                decayMinMs: c.echoDecayMinMs,
                decayMaxMs: c.echoDecayMaxMs
            )
        } else {
            cfg.aecConfirmedOn = true
            cfg.voiceProcessingAGC = true
            cfg.neuralVadEnabled = true
            cfg.ambientSoundAnalysisEnabled = true
            cfg.whisperSafe = true
        }

        diagnostics.aecActive = cfg.aecConfirmedOn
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
        audioEngine.playWavData(data, playbackRate: playbackRate, bus: bus) { [weak self] in
            Task { @MainActor [weak self] in
                if self?.replayingTurnId == turnId {
                    self?.replayingTurnId = nil
                }
            }
        }
    }

    private func storeTtsCache(key: String, data: Data) {
        if ttsCache[key] == nil {
            ttsCacheOrder.append(key)
        }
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
