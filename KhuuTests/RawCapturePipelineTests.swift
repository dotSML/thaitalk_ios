import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

// MARK: - Fakes

private final class RawFakeAPI: KhuuAPIProviding, @unchecked Sendable {
    func currentBaseURLString() -> String { "https://khuu.test" }
    func currentAPIToken() -> String { "test-token" }
    func checkHealth(baseURLOverride: String?) async throws -> HealthResponseDTO { HealthResponseDTO(ok: true) }
    func fetchLiveCapabilities(baseURLOverride: String?, tokenOverride: String?) async throws -> LiveCapabilities {
        LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true, anthropic: false),
            defaultModel: .gemini4Helium,
            models: [],
            defaultTts: .gemini38Tts,
            ttsBackends: []
        )
    }
    func translateText(_ request: TranslateRequestDTO, walkieToken: String?) async throws -> TranslateResponseDTO {
        TranslateResponseDTO(translation: "translated:\(request.text)", phonetic: "", alternatives: [])
    }
    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        VoiceTurnResponseDTO(
            transcript: "Hello",
            translation: "สวัสดี",
            phonetic: "",
            alternatives: [],
            detectedSourceLang: .en,
            targetLang: .th
        )
    }
    func fetchTTSAudio(_ request: TTSRequestDTO, walkieToken: String?) async throws -> (data: Data, mimeType: String?) {
        (Data([0x52, 0x49, 0x46, 0x46]), "audio/wav")
    }
    func fetchTTS(_ request: TTSRequestDTO, walkieToken: String?) async throws -> Data {
        Data([0x52, 0x49, 0x46, 0x46])
    }
    func enrichThaiPhonetics(thaiText: String, partnerLanguage: PartnerLanguage, walkieToken: String?) async -> String { "" }
    func createWalkieRoom(
        deviceId: String,
        displayName: String,
        roomName: String,
        lang: LanguageCode,
        uiLocale: LanguageCode,
        gender: SpeakerGender,
        tone: ToneRegister,
        partnerLanguage: PartnerLanguage
    ) async throws -> WalkieRoomResponseDTO {
        WalkieRoomResponseDTO(room: WalkieRoom(roomCode: "KH7M4P", name: "Room", creatorUid: deviceId), slot: .creator)
    }
    func joinWalkieRoom(
        roomCode: String,
        deviceId: String,
        memberToken: String?,
        displayName: String,
        lang: LanguageCode,
        uiLocale: LanguageCode,
        gender: SpeakerGender
    ) async throws -> WalkieRoomResponseDTO {
        WalkieRoomResponseDTO(room: WalkieRoom(roomCode: roomCode, name: "Room", creatorUid: deviceId), slot: .partner)
    }
    func updateWalkieRoom(
        roomCode: String,
        memberToken: String,
        name: String?,
        tone: ToneRegister?,
        partnerLanguage: PartnerLanguage?
    ) async throws -> WalkieRoom {
        WalkieRoom(roomCode: roomCode, name: name ?? "Room", creatorUid: "u1")
    }
    func updateWalkieMember(
        roomCode: String,
        memberToken: String,
        displayName: String?,
        lang: LanguageCode?,
        uiLocale: LanguageCode?,
        gender: SpeakerGender?,
        status: WalkieMemberStatus?,
        voiceAutoPlay: Bool?
    ) async throws -> WalkieRoomMember {
        WalkieRoomMember(slot: .creator, uid: "u1", deviceId: "d1", displayName: displayName ?? "You")
    }
    func postWalkieMessage(
        roomCode: String,
        memberToken: String,
        senderName: String,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        originalText: String,
        translatedText: String,
        phonetic: String,
        tone: ToneRegister,
        inputMode: String,
        id: String?
    ) async throws -> WalkieMessage {
        WalkieMessage(
            id: id ?? "msg-1",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: senderName,
            sourceLang: sourceLang,
            targetLang: targetLang,
            originalText: originalText,
            translatedText: translatedText
        )
    }
    func correctWalkieMessage(
        roomCode: String,
        messageId: String,
        memberToken: String,
        originalText: String,
        translatedText: String,
        phonetic: String
    ) async throws -> WalkieMessage {
        WalkieMessage(
            id: messageId,
            senderUid: "u1",
            senderSlot: .creator,
            senderName: "You",
            sourceLang: .en,
            targetLang: .th,
            originalText: originalText,
            translatedText: translatedText
        )
    }
    func clearWalkieMessages(roomCode: String, memberToken: String) async throws {}
}

private final class RawFakeWebSocket: LiveWebSocketProviding, @unchecked Sendable {
    private struct State {
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
        var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)?
        var recoverySnapshot = WebSocketRecoverySnapshot(phase: .idle)
        var sentFrames: [ClientLiveFrame] = []
        var sentPCM16: [Data] = []
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var onFrame: (@Sendable (ServerLiveFrame) -> Void)? {
        get { lock.withLockUnchecked { $0.onFrame } }
        set { lock.withLockUnchecked { $0.onFrame = newValue } }
    }
    var onRttMeasured: (@Sendable (Double) -> Void)? {
        get { lock.withLockUnchecked { $0.onRttMeasured } }
        set { lock.withLockUnchecked { $0.onRttMeasured = newValue } }
    }
    var onDisconnected: (@Sendable (String?) -> Void)? {
        get { lock.withLockUnchecked { $0.onDisconnected } }
        set { lock.withLockUnchecked { $0.onDisconnected = newValue } }
    }
    var onReconnecting: (@Sendable (Int) -> Void)? {
        get { lock.withLockUnchecked { $0.onReconnecting } }
        set { lock.withLockUnchecked { $0.onReconnecting = newValue } }
    }
    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { lock.withLockUnchecked { $0.onRecoveryStateChange } }
        set { lock.withLockUnchecked { $0.onRecoveryStateChange = newValue } }
    }
    var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)? {
        get { lock.withLockUnchecked { $0.optionsProvider } }
        set { lock.withLockUnchecked { $0.optionsProvider = newValue } }
    }
    var sentFrames: [ClientLiveFrame] { lock.withLockUnchecked { $0.sentFrames } }
    var sentPCM16: [Data] { lock.withLockUnchecked { $0.sentPCM16 } }

    func connect(options: LiveSessionStartOptions) {}
    func disconnect() {}
    func updateOptions(_ options: LiveSessionStartOptions) {}
    func reconnectNowIfWaiting() {}
    func forceReconnect() {}
    func send(_ frame: ClientLiveFrame) {
        lock.withLockUnchecked { $0.sentFrames.append(frame) }
    }
    func sendAudioPCM16(_ pcm16LE: Data) {
        lock.withLockUnchecked { $0.sentPCM16.append(pcm16LE) }
    }
    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        lock.withLockUnchecked { $0.recoverySnapshot }
    }
    func outboundBufferHealth() -> OutboundBufferHealth { .empty }
}

private final class RawFakeAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private struct State {
        var startCaptureCount: Int = 0
        var stopCaptureCount: Int = 0
        var isMuted: Bool = false
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    var onEngineError: (@Sendable (String) -> Void)?
    var onMutedSpeechDetected: (@Sendable () -> Void)?
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?
    var isVoiceProcessingActive: Bool { true }
    var isDualRouteChannelMapApplied: Bool { false }
    var startCaptureCount: Int { lock.withLockUnchecked { $0.startCaptureCount } }

    func updateConfig(_ config: AudioCaptureConfig) {}
    func setMuted(_ muted: Bool) { lock.withLockUnchecked { $0.isMuted = muted } }
    func setModelResponding(_ responding: Bool) {}
    func setForcedHold(ms: Double) {}
    func notifyTurnCompleted() {}
    func hasRecentSpeechActivity(windowMs: Double) -> Bool { false }
    func clearManualCaptureBuffer() {}
    func exportManualCaptureWavBase64() -> String? { nil }
    func stopCaptureAndExportManualWavBase64() async -> String? { nil }
    func takeCapturedTurnPCM24k(turnId: Int) -> Data? { nil }
    func startCapture(clearManualBuffer: Bool) {
        lock.withLockUnchecked { $0.startCaptureCount += 1 }
    }
    func stopCapture() {
        lock.withLockUnchecked { $0.stopCaptureCount += 1 }
    }
    func stopAll() {}
    func startMicModeProbe() async throws {}
    func stopMicModeProbe() {}
    func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {}
    func enqueueLivePCM24k(pcm16LE: Data, turnId: Int, bus: AudioOutputBus) {}
    func flushLivePlayback() {}
    func playWavData(_ data: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?) {
        onComplete?()
    }
    func stopReplay() {}
}

// MARK: - Tests

@MainActor
final class RawCapturePipelineTests: XCTestCase {
    @MainActor
    private struct Env {
        let vm: ConversationViewModel
        let ws: RawFakeWebSocket
        let engine: RawFakeAudioEngine
        let defaults: UserDefaults
        let suiteName: String
        let storageDirectory: URL

        func cleanup() {
            vm.stopLiveSession()
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storageDirectory)
        }
    }

    private func makeEnv() -> Env {
        let suiteName = "ee.personal.khuu.tests.rawcapture.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storageDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        let keychain = KeychainStore.inMemory(service: suiteName)
        let api = RawFakeAPI()
        let ws = RawFakeWebSocket()
        let engine = RawFakeAudioEngine()
        let route = AudioRouteController()
        route.sessionActivationOverrideForTesting = { _, _ in true }
        let vm = ConversationViewModel(
            api: api,
            ws: ws,
            audioEngine: engine,
            audioRoute: route,
            persistence: LocalPersistence(defaults: defaults, storageDirectory: storageDirectory),
            keychain: keychain,
            wireAudioRouteCallbacks: false,
            micPermissionProvider: { true }
        )
        vm.settings.autoPlayAudio = false
        return Env(
            vm: vm,
            ws: ws,
            engine: engine,
            defaults: defaults,
            suiteName: suiteName,
            storageDirectory: storageDirectory
        )
    }

    private func makeRawEvent(_ chunks: [Data], shouldUpdateUI: Bool = false) -> CaptureFrameEvent {
        CaptureFrameEvent(
            framesBase64: [],
            sampleRate: 16_000,
            frameRms: 0.1,
            noiseFloor: 0.003,
            gateOpen: true,
            shielded: false,
            shieldReason: .open,
            peak: 0.3,
            clippedSamples: 0,
            clippingRatio: 0,
            levelNormalized: 0.4,
            speechConfidence: 0.9,
            rejectedNoiseConfidence: 0.05,
            isAmbientNoisy: false,
            shouldUpdateUI: shouldUpdateUI,
            framesPCM16: chunks
        )
    }

    private func makeLegacyEvent(_ frames: [String], shouldUpdateUI: Bool = false) -> CaptureFrameEvent {
        CaptureFrameEvent(
            framesBase64: frames,
            sampleRate: 16_000,
            frameRms: 0.1,
            noiseFloor: 0.003,
            gateOpen: true,
            shielded: false,
            shieldReason: .open,
            peak: 0.3,
            clippedSamples: 0,
            clippingRatio: 0,
            levelNormalized: 0.4,
            speechConfidence: 0.9,
            rejectedNoiseConfidence: 0.05,
            isAmbientNoisy: false,
            shouldUpdateUI: shouldUpdateUI
        )
    }

    private func readyFrame() -> ServerLiveFrame {
        .ready(
            model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts",
            liveModel: .gemini4Helium,
            liveTts: .gemini38Tts,
            sttRegion: "eu",
            engine: "soniox_gemini_polish"
        )
    }

    private func audioFrameCount(in frames: [ClientLiveFrame]) -> Int {
        frames.reduce(0) { count, frame in
            if case .audio = frame { return count + 1 }
            return count
        }
    }

    func testConversationViewModelRoutesRawPCM16FramesThroughSendAudioPCM16WithZeroBase64() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")

        let chunkA = Data(repeating: 0x11, count: 640)
        let chunkB = Data(repeating: 0x22, count: 640)
        // Pre-ready: raw frames are buffered (no WS send yet, no Base64 encode).
        env.engine.onCaptureFrame?(makeRawEvent([chunkA]))
        env.engine.onCaptureFrame?(makeRawEvent([chunkB]))
        XCTAssertTrue(env.ws.sentPCM16.isEmpty)
        XCTAssertEqual(audioFrameCount(in: env.ws.sentFrames), 0)

        // Ready drains coalesced raw PCM16 straight into sendAudioPCM16.
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(40))

        XCTAssertTrue(env.ws.sentFrames.contains { frame in
            if case .activityStart = frame { return true }
            return false
        })
        XCTAssertEqual(env.ws.sentPCM16.count, 1)
        XCTAssertEqual(env.ws.sentPCM16[0], chunkA + chunkB)
        XCTAssertEqual(audioFrameCount(in: env.ws.sentFrames), 0, "Raw path must not emit Base64 .audio frames")

        // Post-ready: live raw frame is forwarded immediately with zero Base64 frames.
        let liveChunk = Data(repeating: 0x33, count: 320)
        env.engine.onCaptureFrame?(makeRawEvent([liveChunk]))
        XCTAssertEqual(env.ws.sentPCM16.count, 2)
        XCTAssertEqual(env.ws.sentPCM16[1], liveChunk)
        XCTAssertEqual(audioFrameCount(in: env.ws.sentFrames), 0)
    }

    func testConversationViewModelKeepsLegacyFramesBase64FallbackWorking() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        let chunkA = Data(repeating: 0x44, count: 640)
        let chunkB = Data(repeating: 0x55, count: 320)

        // Pre-ready legacy Base64 buffering drains through send(.audio(base64Pcm:)).
        env.engine.onCaptureFrame?(makeLegacyEvent([chunkA.base64EncodedString()]))
        env.engine.onCaptureFrame?(makeLegacyEvent([chunkB.base64EncodedString()]))
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(40))

        XCTAssertTrue(env.ws.sentPCM16.isEmpty, "Legacy Base64 events must not use the raw PCM16 path")
        let audioFrames = env.ws.sentFrames.compactMap { frame -> String? in
            if case .audio(let b64) = frame { return b64 }
            return nil
        }
        XCTAssertEqual(audioFrames.count, 1)
        XCTAssertEqual(Data(base64Encoded: audioFrames[0]), chunkA + chunkB)

        // Post-ready legacy frame also forwards directly as a Base64 .audio frame.
        let liveChunk = Data(repeating: 0x66, count: 160)
        env.engine.onCaptureFrame?(makeLegacyEvent([liveChunk.base64EncodedString()]))
        let audioAfter = env.ws.sentFrames.compactMap { frame -> String? in
            if case .audio(let b64) = frame { return b64 }
            return nil
        }
        XCTAssertEqual(audioAfter.count, 2)
        XCTAssertEqual(Data(base64Encoded: audioAfter[1]), liveChunk)
        XCTAssertTrue(env.ws.sentPCM16.isEmpty)
    }

    func testCaptureStartFailureRollbackClearsCapturingAndAdvancesGeneration() {
        let engine = LiveAudioEngine()
        let errors = OSAllocatedUnfairLock<[String]>(initialState: [])
        let stateChanges = OSAllocatedUnfairLock<Int>(initialState: 0)
        engine.onEngineError = { message in
            errors.withLock { $0.append(message) }
        }
        engine.setStateChangeListener {
            stateChanges.withLock { $0 += 1 }
        }

        let result = engine.simulateCaptureStartFailureForTesting(errorMessage: "Audio capture failed: boom")

        XCTAssertFalse(result.isCapturing, "Failed capture start must roll back isCapturing")
        XCTAssertTrue(result.generationAdvanced, "Rollback must advance captureGeneration to cancel stale tap callbacks")
        XCTAssertEqual(errors.withLock { $0 }, ["Audio capture failed: boom"])
        XCTAssertGreaterThanOrEqual(stateChanges.withLock { $0 }, 1)
    }
}
