import KhuuCore
import AVFAudio
import Foundation
import Observation
import UIKit

/// Voice recording, sending, replay, audio-meter, and walkie audio-route state.
/// Keeps high-frequency PTT meter updates and audio engine ownership isolated from
/// room/connection state in `WalkieRoomStore`.
@MainActor
@Observable
public final class WalkieVoiceStore {
    public private(set) var isRecordingVoice: Bool = false
    public private(set) var recordingStartedAt: Date? = nil
    public private(set) var isSending: Bool = false
    public private(set) var replayingMessageId: String? = nil
    public private(set) var replayingSlow: Bool = false
    public private(set) var audioLevel: Double = 0
    public private(set) var isVoiceDetected: Bool = false
    public var voiceAutoPlay: Bool

    @ObservationIgnored internal private(set) var audioRouteDeactivationCount: Int = 0

    @ObservationIgnored private let api: any KhuuAPIProviding
    @ObservationIgnored private let ws: any WalkieWebSocketProviding
    @ObservationIgnored private let audioEngine: any LiveAudioEngineProviding
    @ObservationIgnored private let audioRoute: AudioRouteController
    @ObservationIgnored private let persistence: LocalPersistence
    @ObservationIgnored private let haptics: HapticsController?
    @ObservationIgnored private let micPermissionProvider: (@Sendable () async -> Bool)?
    @ObservationIgnored private let roomStore: WalkieRoomStore
    @ObservationIgnored private var idleTimer: IdleTimerController

    @ObservationIgnored private var audioEngineLease: AudioEngineOwnershipLease?
    @ObservationIgnored private let audioCallbackEpoch = KhuuStateLock<UInt64>(initialState: 0)
    @ObservationIgnored private var preferredAudioProfile: KhuuAudioProfile = .tabletopSpeakerphone
    @ObservationIgnored private var isStartingRecording: Bool = false
    @ObservationIgnored private var recordingGeneration: UInt64 = 0
    @ObservationIgnored private var sendGeneration: UInt64 = 0
    @ObservationIgnored private var activeSendToken: UInt64? = nil
    @ObservationIgnored private var didActivateAudioRouteForWalkie: Bool = false
    @ObservationIgnored internal private(set) var recordingCapTask: Task<Void, Never>?
    /// Test seam for the manual PCM capture cap; production defaults to 60 s.
    @ObservationIgnored internal var recordingCapDurationMs: Int = 60_000
    @ObservationIgnored private var voiceAutoPlaySyncTask: Task<Void, Never>?
    @ObservationIgnored private var lastAutoPlayedMessageId: String? = nil
    @ObservationIgnored private var replayGeneration: UInt64 = 0
    @ObservationIgnored private var wavCache: [String: Data] = [:]
    @ObservationIgnored private var wavCacheOrder: [String] = []
    @ObservationIgnored private var wavCacheBytes: Int = 0
    private static let maxWavCacheBytes = 12 * 1024 * 1024
    private static let maxWavCacheEntries = 16
    private static let meterObservationEpsilon: Double = 0.012
    private static let slowPlaybackRate: Float = 0.72
    private static let normalPlaybackRate: Float = 1.0

    public init(
        api: any KhuuAPIProviding,
        ws: any WalkieWebSocketProviding,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        haptics: HapticsController? = nil,
        micPermissionProvider: (@Sendable () async -> Bool)? = nil,
        roomStore: WalkieRoomStore,
        idleTimer: IdleTimerController? = nil
    ) {
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.persistence = persistence
        self.haptics = haptics
        self.micPermissionProvider = micPermissionProvider
        self.roomStore = roomStore
        self.idleTimer = idleTimer ?? IdleTimerController()
        self.voiceAutoPlay = persistence.loadWalkieAutoPlay()
        if let rawProfile = persistence.loadAudioProfileRaw(),
           let savedProfile = KhuuAudioProfile(rawValue: rawProfile) {
            self.preferredAudioProfile = savedProfile
        }
    }

    // MARK: - Preferences

    /// Rebinds this store to the app-wide idle-timer coordinator. WalkieVoiceStore is
    /// constructed inside WalkieViewModel, so AppContainer shares its controller here.
    internal func adoptIdleTimer(_ controller: IdleTimerController) {
        guard idleTimer !== controller else { return }
        idleTimer = controller
        if isRecordingVoice {
            idleTimer.setWalkieRecording(true)
        }
    }

    public func saveAutoPlayPreference() {
        persistence.saveWalkieAutoPlay(voiceAutoPlay)
    }

    public func toggleVoiceAutoPlay() async {
        voiceAutoPlay.toggle()
        persistence.saveWalkieAutoPlay(voiceAutoPlay)
        guard let room = roomStore.room, let token = roomStore.activeMemberToken else { return }
        let expectedSession = roomStore.roomSessionId
        let desired = voiceAutoPlay
        let roomCode = room.roomCode
        voiceAutoPlaySyncTask?.cancel()
        let task = Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await self.api.updateWalkieMember(
                    roomCode: roomCode,
                    memberToken: token,
                    displayName: nil,
                    lang: nil,
                    uiLocale: nil,
                    gender: nil,
                    status: nil,
                    voiceAutoPlay: desired
                )
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, self.roomStore.roomSessionId == expectedSession else { return }
                self.roomStore.noteUnauthorizedIfNeeded(error)
                self.roomStore.errorMessage = self.roomStore.mapWalkieError(error)
            }
        }
        voiceAutoPlaySyncTask = task
        await task.value
    }

    // MARK: - Audio Meter

    /// Thresholded meter update matching the 0.012 observation epsilon used by the
    /// session audio meter so tiny RMS jitter never causes redundant SwiftUI work.
    internal func updateMeter(level: Double, voiceDetected: Bool) {
        let safeValue = level.isFinite ? level : 0
        if safeValue == 0 {
            if audioLevel != 0 { audioLevel = 0 }
        } else if abs(audioLevel - safeValue) >= Self.meterObservationEpsilon {
            audioLevel = safeValue
        }
        if isVoiceDetected != voiceDetected {
            isVoiceDetected = voiceDetected
        }
    }

    internal func resetMeter() {
        if audioLevel != 0 { audioLevel = 0 }
        if isVoiceDetected { isVoiceDetected = false }
    }

    /// Invalidates callbacks leased to the current recording so late engine-thread callbacks
    /// from a previous room / recording / ownership lease are deterministically ignored.
    @discardableResult
    private func advanceAudioCallbackEpoch() -> UInt64 {
        audioCallbackEpoch.withLock { epoch in
            epoch &+= 1
            return epoch
        }
    }

    private func isCurrentAudioCallbackEpoch(_ epoch: UInt64) -> Bool {
        audioCallbackEpoch.withLock { $0 } == epoch
    }

    // MARK: - Send Lifecycle

    internal func beginSend() -> UInt64 {
        sendGeneration &+= 1
        let sendToken = sendGeneration
        activeSendToken = sendToken
        isSending = true
        roomStore.errorMessage = nil
        ws.sendPresence(.translating)
        return sendToken
    }

    internal func endSend(token: UInt64, expectedSession: UInt64) {
        guard activeSendToken == token else { return }
        activeSendToken = nil
        isSending = false
        if roomStore.roomSessionId == expectedSession {
            roomStore.sendIdlePresence()
        }
    }

    // MARK: - Recording

    public func startVoiceRecording(speakerMemoryForCap: SpeakerMemory = SpeakerMemory()) async {
        guard !isStartingRecording, !isRecordingVoice, !isSending,
              roomStore.room != nil, roomStore.activeMemberToken != nil else { return }
        isStartingRecording = true
        let expectedSession = roomStore.roomSessionId
        let expectedRecordingGen = recordingGeneration
        defer {
            if recordingGeneration == expectedRecordingGen {
                isStartingRecording = false
            }
        }

        let granted: Bool
        if let micPermissionProvider {
            granted = await micPermissionProvider()
        } else {
            switch AVAudioApplication.shared.recordPermission {
            case .granted: granted = true
            case .undetermined: granted = await AVAudioApplication.requestRecordPermission()
            default: granted = false
            }
        }
        guard roomStore.roomSessionId == expectedSession,
              recordingGeneration == expectedRecordingGen,
              roomStore.isWalkieVisible,
              roomStore.room != nil,
              roomStore.activeMemberToken != nil else { return }
        guard granted else {
            roomStore.errorMessage = "Microphone permission required for voice messages."
            return
        }

        roomStore.errorMessage = nil
        stopReplay(deactivateAudioRoute: false)
        guard activateWalkieAudioSession(intent: .handheldDirectional) else {
            roomStore.errorMessage = audioRoute.lastError ?? "Audio session unavailable."
            return
        }

        let cfg = makeManualCaptureConfig()
        let expectedEpoch = advanceAudioCallbackEpoch()
        let callbacks = AudioEngineCallbacks(
            onCaptureFrame: { [weak self] event in
                guard event.shouldUpdateUI else { return }
                Task { @MainActor [weak self] in
                    guard let self,
                          self.isCurrentAudioCallbackEpoch(expectedEpoch),
                          self.roomStore.roomSessionId == expectedSession,
                          self.isRecordingVoice else { return }
                    self.updateMeter(
                        level: event.levelNormalized,
                        voiceDetected: event.gateOpen && !event.shielded
                    )
                }
            },
            onEngineError: { [weak self] msg in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.isCurrentAudioCallbackEpoch(expectedEpoch),
                          self.roomStore.roomSessionId == expectedSession else { return }
                    self.roomStore.errorMessage = msg
                    if self.isRecordingVoice || self.isStartingRecording {
                        self.cancelVoiceRecording(sendPresence: true)
                    }
                }
            }
        )
        audioEngineLease = audioEngine.acquireOwnership(.walkie, callbacks: callbacks)
        audioEngine.updateConfig(cfg)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        idleTimer.setWalkieRecording(true)
        haptics?.play(.walkiePTTDown)
        recordingStartedAt = Date()
        isRecordingVoice = true
        ws.sendPresence(.speaking)

        // Automatically finalize at the manual PCM capture buffer cap.
        let capDurationMs = recordingCapDurationMs
        recordingCapTask?.cancel()
        recordingCapTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(capDurationMs))
            guard !Task.isCancelled, let self,
                  self.roomStore.roomSessionId == expectedSession,
                  self.isRecordingVoice else { return }
            // Clear the reference first and never cancel the task currently running the upload.
            self.recordingCapTask = nil
            await self.finishVoiceRecordingInternal(speakerMemory: speakerMemoryForCap, cancelCapTask: false)
        }
    }

    public func cancelVoiceRecording() {
        cancelVoiceRecording(sendPresence: true)
    }

    internal func cancelVoiceRecording(sendPresence: Bool) {
        recordingGeneration &+= 1
        _ = advanceAudioCallbackEpoch()
        recordingCapTask?.cancel()
        recordingCapTask = nil
        let wasStarting = isStartingRecording
        isStartingRecording = false
        guard isRecordingVoice else {
            if wasStarting {
                audioEngine.stopCapture()
                audioEngine.clearManualCaptureBuffer()
                releaseAudioEngineOwnership()
                resetMeter()
                idleTimer.setWalkieRecording(false)
                maybeDeactivateAudioSessionIfIdle()
            }
            return
        }
        isRecordingVoice = false
        recordingStartedAt = nil
        resetMeter()
        idleTimer.setWalkieRecording(false)
        audioEngine.stopCapture()
        audioEngine.clearManualCaptureBuffer()
        releaseAudioEngineOwnership()
        maybeDeactivateAudioSessionIfIdle()
        if sendPresence {
            roomStore.sendIdlePresence()
        }
    }

    public func finishVoiceRecording(speakerMemory: SpeakerMemory) async {
        await finishVoiceRecordingInternal(speakerMemory: speakerMemory, cancelCapTask: true)
    }

    internal func finishVoiceRecordingInternal(speakerMemory: SpeakerMemory, cancelCapTask: Bool) async {
        if cancelCapTask {
            recordingCapTask?.cancel()
            recordingCapTask = nil
        }
        // Hold release while the first-use permission prompt is still in flight must abort the
        // awaited start instead of launching an orphan recording once permission resolves.
        if isStartingRecording && !isRecordingVoice {
            recordingGeneration &+= 1
            _ = advanceAudioCallbackEpoch()
            isStartingRecording = false
            recordingCapTask?.cancel()
            recordingCapTask = nil
            return
        }
        guard isRecordingVoice, let room = roomStore.room, let token = roomStore.activeMemberToken else { return }
        let expectedSession = roomStore.roomSessionId
        let expectedLease = audioEngineLease
        _ = advanceAudioCallbackEpoch()
        isRecordingVoice = false
        recordingStartedAt = nil
        resetMeter()
        idleTimer.setWalkieRecording(false)
        haptics?.play(.walkiePTTUp)

        // Close the async state gap: block overlapping PTT starts / text sends / auto-play
        // BEFORE suspending on the audio queue drain.
        let sendToken = beginSend()
        defer {
            endSend(token: sendToken, expectedSession: expectedSession)
        }

        // Drain audioQueue + dspQueue cleanly so the final words are never clipped before WAV export.
        let wavBase64 = await audioEngine.stopCaptureAndExportManualWavBase64()
        // Abort stale finish continuations if the room changed or a newer recording started
        // while the export was in flight; never release a newer recording's ownership lease.
        guard roomStore.roomSessionId == expectedSession,
              !isRecordingVoice,
              !isStartingRecording else { return }
        if let lease = expectedLease, audioEngineLease == lease {
            audioEngineLease = nil
            audioEngine.releaseOwnership(lease)
        }
        maybeDeactivateAudioSessionIfIdle()
        guard let wavBase64 else {
            if roomStore.roomSessionId == expectedSession {
                roomStore.errorMessage = "No audio was captured. Hold to talk and try again."
            }
            return
        }

        let target = WalkieMessageStore.targetLanguage(for: roomStore.myLang, partnerLanguage: room.partnerLanguage)
        do {
            let res = try await api.submitVoiceTurn(
                VoiceTurnRequestDTO(
                    audioBase64: wavBase64,
                    mimeType: "audio/wav",
                    sourceLang: roomStore.myLang.rawValue,
                    targetLang: target,
                    partnerLanguage: room.partnerLanguage,
                    tone: room.tone,
                    speakerGender: roomStore.myGender,
                    enSpeakerName: roomStore.myLang == .th ? (roomStore.partnerMember?.displayName ?? "Partner") : roomStore.myName,
                    thSpeakerName: roomStore.myLang == .th ? roomStore.myName : (roomStore.partnerMember?.displayName ?? "Partner"),
                    ambientNoisy: false,
                    contextHistory: roomStore.recentContext(limit: 6),
                    speakerMemory: speakerMemory,
                    includeAudio: false,
                    proMode: true,
                    partnerProfile: persistence.loadSettings().partnerProfile
                ),
                walkieToken: token
            )
            guard roomStore.roomSessionId == expectedSession else { return }
            guard !res.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                  !res.translation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return
            }
            guard roomStore.passesWalkieGuardrail(
                sourceText: res.transcript,
                translation: res.translation,
                targetLang: res.targetLang ?? target
            ) else { return }
            let created = try await api.postWalkieMessage(
                roomCode: room.roomCode,
                memberToken: token,
                senderName: roomStore.myName,
                sourceLang: res.detectedSourceLang ?? roomStore.myLang,
                targetLang: res.targetLang ?? target,
                originalText: res.transcript,
                translatedText: res.translation,
                phonetic: res.phonetic,
                tone: room.tone,
                inputMode: "voice",
                id: WalkieLogic.makeClientMessageId()
            )
            guard roomStore.roomSessionId == expectedSession else { return }
            roomStore.upsertMessage(created)
        } catch is CancellationError {
            return
        } catch {
            roomStore.noteUnauthorizedIfNeeded(error)
            if roomStore.roomSessionId == expectedSession {
                roomStore.errorMessage = error.localizedDescription
            }
        }
    }

    // MARK: - Replay

    public func replayMessage(_ message: WalkieMessage, slow: Bool) async {
        let text = message.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let expectedSession = roomStore.roomSessionId
        let gender = roomStore.senderGender(for: message)
        let cacheKey = "\(message.targetLang.rawValue)|\(message.tone.rawValue)|\(gender.rawValue)|\(text)"
        let bus = resolveDualRouteBus(for: message.targetLang)

        replayGeneration &+= 1
        let expectedReplay = replayGeneration
        replayingMessageId = message.id
        replayingSlow = slow

        if let cached = fetchWavCache(key: cacheKey) {
            playReplayWav(
                cached,
                message: message,
                slow: slow,
                expectedSession: expectedSession,
                expectedReplay: expectedReplay,
                bus: bus
            )
            return
        }

        let walkieToken = roomStore.activeMemberToken
        do {
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: text,
                    targetLang: message.targetLang,
                    tone: message.tone,
                    voiceGender: gender,
                    slow: false
                ),
                walkieToken: walkieToken
            )
            guard roomStore.roomSessionId == expectedSession,
                  replayingMessageId == message.id,
                  replayGeneration == expectedReplay else {
                return
            }
            storeWavCache(key: cacheKey, data: wav)
            playReplayWav(
                wav,
                message: message,
                slow: slow,
                expectedSession: expectedSession,
                expectedReplay: expectedReplay,
                bus: bus
            )
        } catch is CancellationError {
            if replayingMessageId == message.id && replayGeneration == expectedReplay {
                replayingMessageId = nil
                replayingSlow = false
            }
        } catch {
            roomStore.noteUnauthorizedIfNeeded(error)
            if roomStore.roomSessionId == expectedSession && replayGeneration == expectedReplay {
                replayingMessageId = nil
                replayingSlow = false
                roomStore.errorMessage = error.localizedDescription
            }
        }
    }

    public func stopReplay() {
        stopReplay(deactivateAudioRoute: true)
    }

    internal func stopReplay(deactivateAudioRoute: Bool) {
        replayGeneration &+= 1
        audioEngine.stopReplay()
        replayingMessageId = nil
        replayingSlow = false
        if deactivateAudioRoute {
            maybeDeactivateAudioSessionIfIdle()
        }
    }

    private func playReplayWav(
        _ wav: Data,
        message: WalkieMessage,
        slow: Bool,
        expectedSession: UInt64,
        expectedReplay: UInt64,
        bus: AudioOutputBus
    ) {
        activateWalkieAudioSession(intent: .tabletopFarField)
        audioEngine.updateConfig(makeWalkieEngineConfig(turnMode: "manual"))
        let effectiveBus = resolveDualRouteBus(for: message.targetLang)
        audioEngine.playWavData(
            wav,
            playbackRate: slow ? Self.slowPlaybackRate : Self.normalPlaybackRate,
            bus: effectiveBus
        ) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.roomStore.roomSessionId == expectedSession,
                   self.replayingMessageId == message.id,
                   self.replayGeneration == expectedReplay {
                    self.replayingMessageId = nil
                    self.replayingSlow = false
                    self.maybeDeactivateAudioSessionIfIdle()
                }
            }
        }
    }

    internal func autoPlayIncomingMessageIfNeeded(_ msg: WalkieMessage, isAppActive: Bool) {
        guard voiceAutoPlay, isAppActive, roomStore.isWalkieVisible,
              !isRecordingVoice, !isStartingRecording, !isSending,
              lastAutoPlayedMessageId != msg.id else { return }
        lastAutoPlayedMessageId = msg.id
        let expectedSession = roomStore.roomSessionId
        Task { @MainActor [weak self] in
            guard let self, self.roomStore.roomSessionId == expectedSession else { return }
            await self.replayMessage(msg, slow: false)
        }
    }

    // MARK: - Cache & Lifecycle

    public func trimCachesForMemoryPressure() {
        clearWavCache()
    }

    internal func resetForRoomTeardown() {
        recordingGeneration &+= 1
        _ = advanceAudioCallbackEpoch()
        sendGeneration &+= 1
        activeSendToken = nil

        let wasStarting = isStartingRecording
        let wasCapturing = isRecordingVoice
        isStartingRecording = false
        isRecordingVoice = false
        recordingStartedAt = nil
        isSending = false
        resetMeter()

        voiceAutoPlaySyncTask?.cancel()
        voiceAutoPlaySyncTask = nil
        recordingCapTask?.cancel()
        recordingCapTask = nil

        if wasCapturing || wasStarting {
            audioEngine.stopCapture()
        }
        audioEngine.clearManualCaptureBuffer()
        releaseAudioEngineOwnership()
        stopReplay(deactivateAudioRoute: false)
        idleTimer.setWalkieRecording(false)
        maybeDeactivateAudioSessionIfIdle()

        clearWavCache()
        lastAutoPlayedMessageId = nil
    }

    /// Clears only in-flight send/finish UI state after a terminal socket failure.
    /// Active capture/replay and room-owned data stay untouched.
    internal func clearTransientRecoveryState() {
        guard isSending || activeSendToken != nil else { return }
        sendGeneration &+= 1
        activeSendToken = nil
        isSending = false
    }

    internal func flushForTermination() {
        _ = advanceAudioCallbackEpoch()
        recordingCapTask?.cancel()
        recordingCapTask = nil
        voiceAutoPlaySyncTask?.cancel()
        voiceAutoPlaySyncTask = nil
        if isRecordingVoice {
            isRecordingVoice = false
            audioEngine.stopCapture()
        }
        releaseAudioEngineOwnership()
    }

    private func fetchWavCache(key: String) -> Data? {
        guard let data = wavCache[key] else { return nil }
        if let idx = wavCacheOrder.firstIndex(of: key) {
            wavCacheOrder.remove(at: idx)
            wavCacheOrder.append(key)
        }
        return data
    }

    private func storeWavCache(key: String, data: Data) {
        if let previous = wavCache[key] {
            wavCacheBytes = max(0, wavCacheBytes - previous.count)
        }
        if let idx = wavCacheOrder.firstIndex(of: key) {
            wavCacheOrder.remove(at: idx)
        }
        wavCacheOrder.append(key)
        wavCache[key] = data
        wavCacheBytes += data.count
        while wavCacheOrder.count > Self.maxWavCacheEntries || (wavCacheBytes > Self.maxWavCacheBytes && !wavCacheOrder.isEmpty) {
            let evicted = wavCacheOrder.removeFirst()
            if let removed = wavCache.removeValue(forKey: evicted) {
                wavCacheBytes = max(0, wavCacheBytes - removed.count)
            }
        }
    }

    private func clearWavCache() {
        wavCache.removeAll(keepingCapacity: false)
        wavCacheOrder.removeAll(keepingCapacity: false)
        wavCacheBytes = 0
    }

    // MARK: - Audio Route Ownership

    private func resolvedPreferredAudioProfile() -> KhuuAudioProfile {
        let resolved = persistence.loadAudioProfileRaw().flatMap(KhuuAudioProfile.init(rawValue:)) ?? preferredAudioProfile
        preferredAudioProfile = resolved
        return resolved
    }

    @discardableResult
    private func activateWalkieAudioSession(intent: AudioCaptureIntent) -> Bool {
        let profile = audioRoute.isCarAudioRoute ? audioRoute.activeProfile : resolvedPreferredAudioProfile()
        let active = audioRoute.ensureActive(profile: profile, intent: intent)
        if active {
            didActivateAudioRouteForWalkie = true
        }
        return active
    }

    private func maybeDeactivateAudioSessionIfIdle() {
        guard didActivateAudioRouteForWalkie,
              !isRecordingVoice,
              !isStartingRecording,
              audioEngineLease == nil,
              replayingMessageId == nil else { return }
        didActivateAudioRouteForWalkie = false
        audioRoute.deactivate()
        audioRouteDeactivationCount &+= 1
    }

    private func releaseAudioEngineOwnership() {
        _ = advanceAudioCallbackEpoch()
        guard let lease = audioEngineLease else { return }
        audioEngineLease = nil
        audioEngine.releaseOwnership(lease)
    }

    private func makeManualCaptureConfig() -> AudioCaptureConfig {
        makeWalkieEngineConfig(turnMode: "manual")
    }

    internal func makeManualCaptureConfigForTesting() -> AudioCaptureConfig {
        makeManualCaptureConfig()
    }

    private func makeWalkieEngineConfig(turnMode: String) -> AudioCaptureConfig {
        let settings = persistence.loadSettings()
        var cfg = AudioCaptureConfig()
        cfg.turnMode = turnMode
        cfg.dualRouteTopology = audioRoute.dualRouteTopology
        cfg.dualRouteSplitActive = audioRoute.effectiveProfile == .dualRouteWhisper
            && audioRoute.dualRouteTopology.supportsIndependentSplit
        cfg.stereoEarbudSplitActive = audioRoute.effectiveProfile == .sharedAirPods
            && audioRoute.isSharedAirPodsStereoReady
        cfg.headsetOutputIsolated = audioRoute.effectiveProfile == .sharedAirPods
            || audioRoute.effectiveProfile == .headsetEarbuds
            || (audioRoute.effectiveProfile == .dualRouteWhisper && settings.dualRouteOutputPolicy == .earbudsOnly)
        if SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: audioRoute.activeProfile,
            effectiveProfile: audioRoute.effectiveProfile,
            isSessionActivating: audioRoute.isSessionActivating,
            isSharedAirPodsSessionConfigured: audioRoute.isSharedAirPodsSessionConfigured,
            isDualRouteSessionConfigured: audioRoute.isDualRouteSessionConfigured
        ) {
            cfg.aecConfirmedOn = false
            cfg.voiceProcessingAGC = false
        } else {
            cfg.aecConfirmedOn = true
            cfg.voiceProcessingAGC = SessionConnectionStore.defaultVoiceProcessingAGC(
                for: audioRoute.effectiveProfile,
                gatheringMode: false
            )
        }
        cfg.hardwareTailMs = audioRoute.outputLatencyMs
        cfg.narrowbandMode = audioRoute.isNarrowbandHardware
        return cfg
    }

    public func handleAudioRouteDidChange() {
        // Keep Walkie capture/replay config intact during PTT; never let Face-to-Face reset turnMode to "auto".
        if isRecordingVoice || replayingMessageId != nil {
            audioEngine.updateConfig(makeWalkieEngineConfig(turnMode: "manual"))
        }
    }

    public func handleAudioInterruption(began: Bool, shouldResume: Bool) {
        _ = shouldResume
        if began {
            cancelVoiceRecording()
            stopReplay()
        }
    }

    public func handleMediaServicesReset() {
        cancelVoiceRecording()
        stopReplay()
    }

    // MARK: - Dual-Route Resolution

    internal static func dualRouteOutputBus(
        for targetLang: LanguageCode?,
        effectiveProfile: KhuuAudioProfile,
        topology: DualRouteChannelTopology,
        settings: UserSettings,
        partnerLanguage: PartnerLanguage
    ) -> AudioOutputBus {
        if effectiveProfile == .sharedAirPods {
            return SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: targetLang,
                leftEarbudWearer: settings.dualRouteWearer,
                partnerLanguage: partnerLanguage == .et ? .et : .en
            )
        }
        guard effectiveProfile == .dualRouteWhisper,
              topology.supportsIndependentSplit else {
            return .defaultBus
        }
        switch settings.dualRouteOutputPolicy {
        case .both:
            return .defaultBus
        case .earbudsOnly:
            return .earbudsOnly
        case .splitByLanguage:
            guard let targetLang else { return .defaultBus }
            let wearerLang: LanguageCode = settings.dualRouteWearer == .thai ? .th : (partnerLanguage == .et ? .et : .en)
            return targetLang == wearerLang ? .earbudsOnly : .speakerOnly
        }
    }

    private func resolveDualRouteBus(for targetLang: LanguageCode?) -> AudioOutputBus {
        let settings = persistence.loadSettings()
        let partnerLanguage = roomStore.room?.partnerLanguage ?? settings.partnerLanguage
        return Self.dualRouteOutputBus(
            for: targetLang,
            effectiveProfile: audioRoute.effectiveProfile,
            topology: audioRoute.dualRouteTopology,
            settings: settings,
            partnerLanguage: partnerLanguage
        )
    }
}
