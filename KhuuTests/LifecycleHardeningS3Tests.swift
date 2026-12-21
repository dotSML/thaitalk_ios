import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

// MARK: - Deterministic Fakes

private final class S3FakeAPI: KhuuAPIProviding, @unchecked Sendable {
    private struct State {
        var translateHandler: (@Sendable (TranslateRequestDTO) async throws -> TranslateResponseDTO)?
        var ttsHandler: (@Sendable (TTSRequestDTO) async throws -> Data)?
        var ttsRequests: [TTSRequestDTO] = []
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    func setTranslateHandler(_ handler: @escaping @Sendable (TranslateRequestDTO) async throws -> TranslateResponseDTO) {
        lock.withLockUnchecked { $0.translateHandler = handler }
    }

    func setTTSHandler(_ handler: @escaping @Sendable (TTSRequestDTO) async throws -> Data) {
        lock.withLockUnchecked { $0.ttsHandler = handler }
    }

    var ttsRequests: [TTSRequestDTO] { lock.withLockUnchecked { $0.ttsRequests } }

    func currentBaseURLString() -> String { "https://khuu.test" }
    func currentAPIToken() -> String { "test-token" }
    func checkHealth(baseURLOverride: String?) async throws -> HealthResponseDTO { HealthResponseDTO(ok: true) }

    func fetchLiveCapabilities(baseURLOverride: String?, tokenOverride: String?) async throws -> LiveCapabilities {
        LiveCapabilities(
            providers: LiveCapabilitiesProviders(),
            defaultModel: .gemini4Helium,
            models: [],
            defaultTts: .gemini38Tts,
            ttsBackends: []
        )
    }

    func translateText(_ request: TranslateRequestDTO, walkieToken: String?) async throws -> TranslateResponseDTO {
        let handler = lock.withLockUnchecked { $0.translateHandler }
        if let handler { return try await handler(request) }
        return TranslateResponseDTO(translation: "translated:\(request.text)", phonetic: "", alternatives: [])
    }

    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        VoiceTurnResponseDTO(transcript: "Hello", translation: "สวัสดี", phonetic: "", alternatives: [])
    }

    func fetchTTSAudio(_ request: TTSRequestDTO, walkieToken: String?) async throws -> (data: Data, mimeType: String?) {
        let handler = lock.withLockUnchecked { state -> (@Sendable (TTSRequestDTO) async throws -> Data)? in
            state.ttsRequests.append(request)
            return state.ttsHandler
        }
        if let handler { return (try await handler(request), "audio/wav") }
        return (Data([0x52, 0x49, 0x46, 0x46]), "audio/wav")
    }

    func fetchTTS(_ request: TTSRequestDTO, walkieToken: String?) async throws -> Data {
        try await fetchTTSAudio(request, walkieToken: walkieToken).data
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
        WalkieRoomResponseDTO(room: WalkieRoom(roomCode: roomCode, name: "Room", creatorUid: "u1"), slot: .partner)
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

private final class S3FakeLiveWebSocket: LiveWebSocketProviding, @unchecked Sendable {
    private struct State {
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
        var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)?
        var sentFrames: [ClientLiveFrame] = []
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

    func connect(options: LiveSessionStartOptions) {}
    func disconnect() {}
    func updateOptions(_ options: LiveSessionStartOptions) {}
    func reconnectNowIfWaiting() {}
    func forceReconnect() {}
    func send(_ frame: ClientLiveFrame) {
        lock.withLockUnchecked { $0.sentFrames.append(frame) }
    }
    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        WebSocketRecoverySnapshot(phase: .idle)
    }
}

private final class S3FakeLiveAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private struct State {
        var playedWavCount: Int = 0
        var stopReplayCount: Int = 0
        var startCaptureCount: Int = 0
        var stopCaptureCount: Int = 0
        var flushLivePlaybackCount: Int = 0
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
    var hasPendingLivePlayback: Bool { false }

    var playedWavCount: Int { lock.withLockUnchecked { $0.playedWavCount } }
    var stopReplayCount: Int { lock.withLockUnchecked { $0.stopReplayCount } }
    var startCaptureCount: Int { lock.withLockUnchecked { $0.startCaptureCount } }
    var stopCaptureCount: Int { lock.withLockUnchecked { $0.stopCaptureCount } }
    var flushLivePlaybackCount: Int { lock.withLockUnchecked { $0.flushLivePlaybackCount } }
    var isMuted: Bool { lock.withLockUnchecked { $0.isMuted } }

    func updateConfig(_ config: AudioCaptureConfig) {}
    func setMuted(_ muted: Bool) {
        lock.withLockUnchecked { $0.isMuted = muted }
    }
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
    func flushLivePlayback() {
        lock.withLockUnchecked { $0.flushLivePlaybackCount += 1 }
    }
    func playWavData(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        onComplete: (@Sendable () -> Void)?
    ) {
        lock.withLockUnchecked { $0.playedWavCount += 1 }
        onComplete?()
    }
    func stopReplay() {
        lock.withLockUnchecked { $0.stopReplayCount += 1 }
    }
}

// MARK: - Harness

@MainActor
private final class S3LifecycleHarness {
    let api = S3FakeAPI()
    let ws = S3FakeLiveWebSocket()
    let engine = S3FakeLiveAudioEngine()
    let route = AudioRouteController()
    let meter = AudioMeterStore()
    let session: SessionConnectionStore
    let transcript: TranscriptStageStore

    private let syncCarPlayCalls = OSAllocatedUnfairLock(initialState: 0)
    private let stopReplayCalls = OSAllocatedUnfairLock(initialState: 0)
    private let suiteName: String
    private let storageDirectory: URL
    private let defaults: UserDefaults

    init() {
        let suiteName = "ee.personal.khuu.tests.s3lifecycle.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storageDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        self.suiteName = suiteName
        self.defaults = defaults
        self.storageDirectory = storageDirectory
        let persistence = LocalPersistence(defaults: defaults, storageDirectory: storageDirectory)

        route.sessionActivationOverrideForTesting = { _, _ in true }
        let api = self.api
        let ws = self.ws
        let engine = self.engine
        let route = self.route
        let meter = self.meter

        let session = SessionConnectionStore(
            api: api,
            ws: ws,
            audioEngine: engine,
            audioRoute: route,
            audioMeter: meter,
            persistence: persistence,
            haptics: nil,
            toastCenter: nil,
            devSettings: DevSettingsState(),
            preferredAudioProfile: .tabletopSpeakerphone
        )
        self.session = session

        let transcript = TranscriptStageStore(
            persistence: persistence,
            api: api,
            ws: ws,
            offlineService: nil,
            networkMonitor: nil,
            haptics: nil,
            toastCenter: nil,
            audioEngine: engine,
            audioRoute: route,
            sessionConnection: session
        )
        self.transcript = transcript

        let stopReplayCalls = self.stopReplayCalls
        let syncCarPlayCalls = self.syncCarPlayCalls
        session.configure(
            settings: { Self.testSettings },
            speakerMemory: { SpeakerMemory() },
            recentContext: { [] },
            hasAudioEngineLease: { false },
            activeTurnsCount: { 0 },
            updateSettings: { _ in },
            persistSettings: {},
            syncCarPlaySurfaces: { _ in syncCarPlayCalls.withLockUnchecked { $0 += 1 } },
            stopLiveSession: { _ in },
            stopReplay: { stopReplayCalls.withLockUnchecked { $0 += 1 } },
            isPlayingLiveAudio: { false },
            hasReplayingTurn: { false },
            clearReplayingTurn: {}
        )
        transcript.configure(
            settings: { Self.testSettings },
            speakerMemory: { SpeakerMemory() },
            offlineEnThOnlyNotice: { "offline EN-TH only" },
            learnedCorrection: { _, _, _ in },
            syncCarPlaySurfaces: { _ in syncCarPlayCalls.withLockUnchecked { $0 += 1 } },
            syncCarPlayAppBridge: {},
            markStandalonePlayback: {},
            maybeDeactivateAfterTrailingPlayback: {},
            resolveDualRouteBus: { _ in .defaultBus },
            finishManualTurn: {}
        )
    }

    private static var testSettings: UserSettings {
        var settings = UserSettings()
        settings.autoPlayAudio = false
        return settings
    }

    var syncCarPlayCallCount: Int { syncCarPlayCalls.withLockUnchecked { $0 } }
    var stopReplayCallCount: Int { stopReplayCalls.withLockUnchecked { $0 } }

    func cleanup() {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: storageDirectory)
    }
}

// MARK: - Tests

@MainActor
final class LifecycleHardeningS3Tests: XCTestCase {
    private func waitUntil(
        timeoutMs: Int = 1_000,
        _ condition: () -> Bool
    ) async -> Bool {
        var waited = 0
        while !condition() && waited < timeoutMs {
            try? await Task.sleep(for: .milliseconds(10))
            waited += 10
        }
        return condition()
    }

    // MARK: - Issue 3: PTT gesture outcomes

    func testPTTGestureCancellationNeverSubmits() {
        let cancelledHold = PTTGestureOutcome.resolve(
            startedDuringThisPress: true,
            holdTriggered: true,
            endedNormally: false,
            dragCanceled: false,
            isLatchedActive: false
        )
        XCTAssertEqual(cancelledHold, .cancel)

        let cancelledEarlyPress = PTTGestureOutcome.resolve(
            startedDuringThisPress: true,
            holdTriggered: false,
            endedNormally: false,
            dragCanceled: false,
            isLatchedActive: true
        )
        XCTAssertEqual(cancelledEarlyPress, .cancel)

        let draggedCancel = PTTGestureOutcome.resolve(
            startedDuringThisPress: true,
            holdTriggered: true,
            endedNormally: true,
            dragCanceled: true,
            isLatchedActive: false
        )
        XCTAssertEqual(draggedCancel, .cancel)
    }

    func testPTTGestureNormalReleaseSubmitsLatchesOrSecondTaps() {
        XCTAssertEqual(
            PTTGestureOutcome.resolve(
                startedDuringThisPress: true,
                holdTriggered: true,
                endedNormally: true,
                dragCanceled: false,
                isLatchedActive: false
            ),
            .finishHold
        )
        XCTAssertEqual(
            PTTGestureOutcome.resolve(
                startedDuringThisPress: true,
                holdTriggered: false,
                endedNormally: true,
                dragCanceled: false,
                isLatchedActive: false
            ),
            .tapLatch
        )
        XCTAssertEqual(
            PTTGestureOutcome.resolve(
                startedDuringThisPress: false,
                holdTriggered: false,
                endedNormally: true,
                dragCanceled: false,
                isLatchedActive: true
            ),
            .secondTap
        )
        XCTAssertEqual(
            PTTGestureOutcome.resolve(
                startedDuringThisPress: false,
                holdTriggered: false,
                endedNormally: true,
                dragCanceled: false,
                isLatchedActive: false
            ),
            .ignore
        )
        XCTAssertEqual(
            PTTGestureOutcome.resolve(
                startedDuringThisPress: false,
                holdTriggered: false,
                endedNormally: false,
                dragCanceled: false,
                isLatchedActive: true
            ),
            .ignore
        )
    }

    // MARK: - Issue 8: Interruption replay/mute intent

    func testAutoLiveInterruptionStopsReplayAndDuplicateBeganPreservesUnmuteIntent() {
        let env = S3LifecycleHarness()
        defer { env.cleanup() }
        let session = env.session

        session.liveMode = "auto"
        session.liveState = .listening
        session.isMicMuted = false

        session.handleAudioInterruption(began: true, shouldResume: false)
        XCTAssertEqual(env.stopReplayCallCount, 1)
        XCTAssertTrue(session.isInterrupted)
        XCTAssertTrue(session.wasAutoMutedByInterruption)
        XCTAssertTrue(session.isMicMuted)
        XCTAssertEqual(session.liveState, .muted)
        XCTAssertTrue(env.engine.isMuted)
        XCTAssertEqual(env.engine.stopCaptureCount, 1)
        XCTAssertEqual(env.engine.flushLivePlaybackCount, 1)

        // Duplicate .began while already interrupted must not overwrite saved unmute intent.
        session.handleAudioInterruption(began: true, shouldResume: false)
        XCTAssertEqual(env.stopReplayCallCount, 2)
        XCTAssertTrue(session.wasAutoMutedByInterruption)
        XCTAssertTrue(session.isMicMuted)

        session.handleAudioInterruption(began: false, shouldResume: true)
        XCTAssertFalse(session.isInterrupted)
        XCTAssertFalse(session.isMicMuted)
        XCTAssertFalse(session.wasAutoMutedByInterruption)
        XCTAssertFalse(env.engine.isMuted)
        XCTAssertEqual(env.engine.startCaptureCount, 1)
        XCTAssertEqual(session.liveState, .listening)
    }

    func testAutoLiveInterruptionPreservesUserMuteIntent() {
        let env = S3LifecycleHarness()
        defer { env.cleanup() }
        let session = env.session

        session.liveMode = "auto"
        session.liveState = .listening
        session.isMicMuted = true

        session.handleAudioInterruption(began: true, shouldResume: false)
        XCTAssertEqual(env.stopReplayCallCount, 1)
        XCTAssertFalse(session.wasAutoMutedByInterruption)
        XCTAssertTrue(session.isMicMuted)

        session.handleAudioInterruption(began: false, shouldResume: true)
        XCTAssertFalse(session.isInterrupted)
        XCTAssertTrue(session.isMicMuted)
        XCTAssertEqual(session.liveState, .muted)
        XCTAssertTrue(env.engine.isMuted)
    }

    // MARK: - Issue 9: clearTranscript cancels in-flight work

    func testClearTranscriptCancelsInFlightSendTextTurn() async {
        let env = S3LifecycleHarness()
        defer { env.cleanup() }
        let transcript = env.transcript
        let generationBefore = transcript.textWorkGeneration

        env.api.setTranslateHandler { _ in
            try? await Task.sleep(for: .milliseconds(90))
            return TranslateResponseDTO(
                translation: "สวัสดี",
                phonetic: "",
                alternatives: [],
                detectedSourceLang: .en,
                targetLang: .th
            )
        }

        let sendTask = Task { @MainActor in
            await transcript.sendTextTurn(text: "Hello", speaker: .en)
        }
        try? await Task.sleep(for: .milliseconds(20))
        transcript.clearTranscript()

        let succeeded = await sendTask.value
        XCTAssertFalse(succeeded)
        XCTAssertTrue(transcript.turns.isEmpty)
        XCTAssertEqual(transcript.textWorkGeneration, generationBefore + 1)
        XCTAssertFalse(transcript.isSendingText)
    }

    func testClearTranscriptCancelsInFlightReplayAndResetsReplayState() async {
        let env = S3LifecycleHarness()
        defer { env.cleanup() }
        let transcript = env.transcript

        env.api.setTTSHandler { _ in
            try? await Task.sleep(for: .milliseconds(90))
            return Data([0x52, 0x49, 0x46, 0x46])
        }

        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            tone: .couple
        )
        transcript.holdFinalizedTurnBriefly()
        transcript.checkingMeaningTurnId = turn.id

        let replayTask = Task { @MainActor in
            await transcript.replayTurn(turn, slow: true)
        }
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(transcript.replayingTurnId, turn.id)
        XCTAssertTrue(transcript.replayingSlow)

        transcript.clearTranscript()
        await replayTask.value

        XCTAssertEqual(env.engine.playedWavCount, 0)
        XCTAssertGreaterThanOrEqual(env.engine.stopReplayCount, 1)
        XCTAssertNil(transcript.replayingTurnId)
        XCTAssertFalse(transcript.replayingSlow)
        XCTAssertNil(transcript.checkingMeaningTurnId)
        XCTAssertFalse(transcript.isHoldingFinalizedTurn)
        XCTAssertTrue(transcript.turns.isEmpty)
    }

    func testVolatileCaptionFlushDedupesUnchangedTurnsAndCarPlaySync() async {
        let env = S3LifecycleHarness()
        defer { env.cleanup() }
        let transcript = env.transcript
        env.session.liveMode = "auto"
        env.session.liveState = .listening

        transcript.turnBuffer.appendOutput(text: "Hi", turnId: 1)
        transcript.scheduleVolatileCaptionFlush()
        let flushed = await waitUntil { transcript.activeTurns.count == 1 }
        XCTAssertTrue(flushed)
        XCTAssertEqual(env.syncCarPlayCallCount, 1)

        // Same snapshot on the next debounce: skip activeTurns assignment and CarPlay sync.
        transcript.scheduleVolatileCaptionFlush()
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(env.syncCarPlayCallCount, 1)
        XCTAssertEqual(transcript.activeTurns.count, 1)

        // A changed volatile tail must still flush and notify.
        transcript.turnBuffer.appendOutput(text: "!", turnId: 1, isFinal: false)
        transcript.scheduleVolatileCaptionFlush()
        let reflushed = await waitUntil { env.syncCarPlayCallCount == 2 }
        XCTAssertTrue(reflushed)
        XCTAssertEqual(transcript.activeTurns.first?.volatileTailText, "!")
    }
}
