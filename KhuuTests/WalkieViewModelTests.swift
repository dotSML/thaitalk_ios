import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

private final class FakeWalkieAPI: KhuuAPIProviding, @unchecked Sendable {
    private struct State {
        var createdPartnerLanguage: PartnerLanguage?
        var updatedRoomPartnerLanguage: PartnerLanguage?
        var sendDelayMs: Int = 0
        var createDelayMs: Int = 0
        var joinDelayMs: Int = 0
        var sendDelayOverrides: [String: Int] = [:]
        var ttsGenders: [SpeakerGender] = []
        var postedMessageIds: [String] = []
        var postedMemberTokens: [String] = []
        var voiceTurnDelayMs: Int = 0
        var voiceSubmitStartedCount: Int = 0
        var voiceSubmitObservedCancellation: Bool = false
        var baseURLString: String = "https://khuu.test"
        var lastJoinMemberToken: String? = nil
        var createMemberToken: String? = "member-tok-1"
        var joinMemberToken: String? = "member-tok-2"
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var createdPartnerLanguage: PartnerLanguage? { lock.withLockUnchecked { $0.createdPartnerLanguage } }
    var updatedRoomPartnerLanguage: PartnerLanguage? { lock.withLockUnchecked { $0.updatedRoomPartnerLanguage } }
    var ttsGenders: [SpeakerGender] { lock.withLockUnchecked { $0.ttsGenders } }
    var postedMessageIds: [String] { lock.withLockUnchecked { $0.postedMessageIds } }
    var postedMemberTokens: [String] { lock.withLockUnchecked { $0.postedMemberTokens } }
    var voiceSubmitStartedCount: Int { lock.withLockUnchecked { $0.voiceSubmitStartedCount } }
    var voiceSubmitObservedCancellation: Bool { lock.withLockUnchecked { $0.voiceSubmitObservedCancellation } }
    var lastJoinMemberToken: String? { lock.withLockUnchecked { $0.lastJoinMemberToken } }

    func setVoiceTurnDelay(ms: Int) {
        lock.withLockUnchecked { $0.voiceTurnDelayMs = ms }
    }

    func setSendDelay(ms: Int, forText text: String? = nil) {
        lock.withLockUnchecked { state in
            if let text {
                state.sendDelayOverrides[text] = ms
            } else {
                state.sendDelayMs = ms
            }
        }
    }
    func setBaseURL(_ url: String) { lock.withLockUnchecked { $0.baseURLString = url } }
    func setCreateMemberToken(_ token: String?) { lock.withLockUnchecked { $0.createMemberToken = token } }
    func setJoinMemberToken(_ token: String?) { lock.withLockUnchecked { $0.joinMemberToken = token } }
    func setCreateDelay(ms: Int) { lock.withLockUnchecked { $0.createDelayMs = ms } }
    func setJoinDelay(ms: Int) { lock.withLockUnchecked { $0.joinDelayMs = ms } }

    func currentBaseURLString() -> String { lock.withLockUnchecked { $0.baseURLString } }
    func currentAPIToken() -> String { "tok" }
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
        let delay = lock.withLockUnchecked { $0.sendDelayOverrides[request.text] ?? $0.sendDelayMs }
        if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
        return TranslateResponseDTO(translation: "tx:\(request.text)", phonetic: "p", alternatives: [])
    }

    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        let delayMs = lock.withLockUnchecked { state -> Int in
            state.voiceSubmitStartedCount += 1
            return state.voiceTurnDelayMs
        }
        if Task.isCancelled {
            lock.withLockUnchecked { $0.voiceSubmitObservedCancellation = true }
            throw CancellationError()
        }
        if delayMs > 0 {
            do {
                try await Task.sleep(for: .milliseconds(delayMs))
            } catch {
                lock.withLockUnchecked { $0.voiceSubmitObservedCancellation = true }
                throw error
            }
        }
        if Task.isCancelled {
            lock.withLockUnchecked { $0.voiceSubmitObservedCancellation = true }
            throw CancellationError()
        }
        return VoiceTurnResponseDTO(transcript: "spoken", translation: "tx", phonetic: "", alternatives: [])
    }

    func fetchTTSAudio(_ request: TTSRequestDTO, walkieToken: String?) async throws -> (data: Data, mimeType: String?) {
        lock.withLockUnchecked { $0.ttsGenders.append(request.voiceGender) }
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
        let delayMs = lock.withLockUnchecked { $0.createDelayMs }
        if delayMs > 0 { try? await Task.sleep(for: .milliseconds(delayMs)) }
        let createToken = lock.withLockUnchecked { state -> String? in
            state.createdPartnerLanguage = partnerLanguage
            return state.createMemberToken
        }
        let room = WalkieRoom(
            roomCode: "KH7M4P",
            name: roomName.isEmpty ? "Room" : roomName,
            creatorUid: deviceId,
            tone: tone,
            partnerLanguage: partnerLanguage
        )
        let creator = WalkieRoomMember(
            slot: .creator,
            uid: deviceId,
            deviceId: deviceId,
            displayName: displayName,
            lang: lang,
            uiLocale: uiLocale,
            gender: gender,
            status: .online,
            lastSeenAtMs: Date().timeIntervalSince1970 * 1000
        )
        return WalkieRoomResponseDTO(
            room: room,
            slot: .creator,
            members: ["creator": creator],
            messages: [],
            memberToken: createToken
        )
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
        let delayMs = lock.withLockUnchecked { $0.joinDelayMs }
        if delayMs > 0 { try? await Task.sleep(for: .milliseconds(delayMs)) }
        let joinToken = lock.withLockUnchecked { state -> String? in
            state.lastJoinMemberToken = memberToken
            return state.joinMemberToken
        }
        let room = WalkieRoom(roomCode: roomCode, name: "Joined", creatorUid: "other")
        return WalkieRoomResponseDTO(room: room, slot: .partner, members: [:], messages: [], memberToken: joinToken)
    }

    func updateWalkieRoom(
        roomCode: String,
        memberToken: String,
        name: String?,
        tone: ToneRegister?,
        partnerLanguage: PartnerLanguage?
    ) async throws -> WalkieRoom {
        if let partnerLanguage {
            lock.withLockUnchecked { $0.updatedRoomPartnerLanguage = partnerLanguage }
        }
        return WalkieRoom(
            roomCode: roomCode,
            name: name ?? "Room",
            creatorUid: "u1",
            tone: tone ?? .couple,
            partnerLanguage: partnerLanguage ?? .en
        )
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
        WalkieRoomMember(
            slot: .creator,
            uid: "u1",
            deviceId: "d1",
            displayName: displayName ?? "You",
            lang: lang ?? .en,
            gender: gender ?? .neutral
        )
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
        lock.withLockUnchecked { state in
            state.postedMessageIds.append(id ?? "")
            state.postedMemberTokens.append(memberToken)
        }
        return WalkieMessage(
            id: id ?? "msg-\(UUID().uuidString)",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: senderName,
            sourceLang: sourceLang,
            targetLang: targetLang,
            originalText: originalText,
            translatedText: translatedText,
            phonetic: phonetic,
            tone: tone,
            inputMode: inputMode,
            clientCreatedAtMs: Date().timeIntervalSince1970 * 1000
        )
    }

    func correctWalkieMessage(roomCode: String, messageId: String, memberToken: String, originalText: String, translatedText: String, phonetic: String) async throws -> WalkieMessage {
        WalkieMessage(id: messageId, senderUid: "u1", senderSlot: .creator, senderName: "You", sourceLang: .en, targetLang: .th, originalText: originalText, translatedText: translatedText, phonetic: phonetic)
    }

    func clearWalkieMessages(roomCode: String, memberToken: String) async throws {}
}

private final class FakeWalkieWS: WalkieWebSocketProviding, @unchecked Sendable {
    private struct State {
        var onEvent: (@Sendable (WalkieServerEvent) -> Void)?
        var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
        var presences: [WalkieMemberStatus] = []
        var connectedRoomCodes: [String] = []
        var connectedMemberTokens: [String] = []
        var disconnectCount: Int = 0
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var onEvent: (@Sendable (WalkieServerEvent) -> Void)? {
        get { lock.withLockUnchecked { $0.onEvent } }
        set { lock.withLockUnchecked { $0.onEvent = newValue } }
    }
    var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)? {
        get { lock.withLockUnchecked { $0.onStateChange } }
        set { lock.withLockUnchecked { $0.onStateChange = newValue } }
    }
    var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)? {
        get { lock.withLockUnchecked { $0.onRecoveryStateChange } }
        set { lock.withLockUnchecked { $0.onRecoveryStateChange = newValue } }
    }

    var presences: [WalkieMemberStatus] { lock.withLockUnchecked { $0.presences } }
    var connectedRoomCodes: [String] { lock.withLockUnchecked { $0.connectedRoomCodes } }
    var connectedMemberTokens: [String] { lock.withLockUnchecked { $0.connectedMemberTokens } }
    var disconnectCount: Int { lock.withLockUnchecked { $0.disconnectCount } }

    func emitRecoverySnapshot(_ snapshot: WebSocketRecoverySnapshot) {
        let callback = lock.withLockUnchecked { $0.onRecoveryStateChange }
        callback?(snapshot)
    }

    func connect(roomCode: String, memberToken: String) {
        lock.withLockUnchecked { state in
            state.connectedRoomCodes.append(roomCode)
            state.connectedMemberTokens.append(memberToken)
        }
    }
    func disconnect() { lock.withLockUnchecked { $0.disconnectCount += 1 } }
    func reconnectNowIfNeeded(roomCode: String?, memberToken: String?) {}
    func forceReconnect() {}
    func sendPresence(_ status: WalkieMemberStatus) { lock.withLockUnchecked { $0.presences.append(status) } }
    func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int) async { sendPresence(status) }
}

private final class StubWalkieAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private struct State {
        var startCaptureCount: Int = 0
        var stopCaptureCount: Int = 0
        var playWavCallCount: Int = 0
        var autoCompletePlayback: Bool = true
        var lastPlaybackRate: Float? = nil
        var lastPlaybackBus: AudioOutputBus? = nil
        var lastPlayWavCompletion: (@Sendable () -> Void)? = nil
        var manualWavBase64: String? = nil
        var stopExportCount: Int = 0
        var lastConfig: AudioCaptureConfig? = nil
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
    var stopCaptureCount: Int { lock.withLockUnchecked { $0.stopCaptureCount } }
    var playWavCallCount: Int { lock.withLockUnchecked { $0.playWavCallCount } }
    var lastPlaybackRate: Float? { lock.withLockUnchecked { $0.lastPlaybackRate } }
    var lastPlaybackBus: AudioOutputBus? { lock.withLockUnchecked { $0.lastPlaybackBus } }
    var lastPlayWavCompletion: (@Sendable () -> Void)? { lock.withLockUnchecked { $0.lastPlayWavCompletion } }
    var stopExportCount: Int { lock.withLockUnchecked { $0.stopExportCount } }
    var lastConfig: AudioCaptureConfig? { lock.withLockUnchecked { $0.lastConfig } }

    func setAutoCompletePlayback(_ enabled: Bool) {
        lock.withLockUnchecked { $0.autoCompletePlayback = enabled }
    }

    func setManualWavBase64(_ value: String?) {
        lock.withLockUnchecked { $0.manualWavBase64 = value }
    }

    func updateConfig(_ config: AudioCaptureConfig) {
        lock.withLockUnchecked { $0.lastConfig = config }
    }
    func setMuted(_ muted: Bool) {}
    func setModelResponding(_ responding: Bool) {}
    func setForcedHold(ms: Double) {}
    func notifyTurnCompleted() {}
    func hasRecentSpeechActivity(windowMs: Double) -> Bool { false }
    func clearManualCaptureBuffer() {}
    func exportManualCaptureWavBase64() -> String? { nil }
    func stopCaptureAndExportManualWavBase64() async -> String? {
        lock.withLockUnchecked { state -> String? in
            state.stopExportCount += 1
            return state.manualWavBase64
        }
    }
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
    func flushLivePlayback() {}
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?) {
        let shouldComplete = lock.withLockUnchecked { state -> Bool in
            state.lastPlaybackRate = playbackRate
            state.lastPlaybackBus = bus
            state.lastPlayWavCompletion = onComplete
            state.playWavCallCount += 1
            return state.autoCompletePlayback
        }
        if shouldComplete {
            onComplete?()
        }
    }
    func stopReplay() {}
}

@MainActor
final class WalkieViewModelTests: XCTestCase {
    @MainActor
    private struct Env {
        let vm: WalkieViewModel
        let api: FakeWalkieAPI
        let ws: FakeWalkieWS
        let engine: StubWalkieAudioEngine
        let route: AudioRouteController
        let persistence: LocalPersistence
        let keychain: KeychainStore
        let defaults: UserDefaults
        let suiteName: String
        let storageDirectory: URL

        func cleanup() {
            vm.leaveRoom(forgetSaved: true)
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storageDirectory)
            keychain.delete(for: .deviceId)
            keychain.delete(for: .walkieMemberToken(roomCode: "KH7M4P", serverScope: WalkieViewModel.normalizedServerScope("https://khuu.test")))
        }
    }

    private func makeEnv(
        micPermissionProvider: (@Sendable () async -> Bool)? = nil
    ) -> Env {
        let suiteName = "ee.personal.khuu.tests.walkie.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storageDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        let keychain = KeychainStore.inMemory(service: suiteName)
        let persistence = LocalPersistence(defaults: defaults, storageDirectory: storageDirectory)
        let api = FakeWalkieAPI()
        let ws = FakeWalkieWS()
        let engine = StubWalkieAudioEngine()
        let route = AudioRouteController()
        // Headless CI Simulators cannot reliably activate AVAudioSession hardware.
        route.sessionActivationOverrideForTesting = { _, _ in true }

        let vm = WalkieViewModel(
            api: api,
            ws: ws,
            audioEngine: engine,
            audioRoute: route,
            persistence: persistence,
            keychain: keychain,
            micPermissionProvider: micPermissionProvider ?? { true }
        )
        return Env(vm: vm, api: api, ws: ws, engine: engine, route: route, persistence: persistence, keychain: keychain, defaults: defaults, suiteName: suiteName, storageDirectory: storageDirectory)
    }

    private func makeActiveRoomEnv() async -> Env {
        let env = makeEnv()
        await env.vm.createRoom()
        env.vm.isWalkieVisible = true
        return env
    }

    private func makeWalkieMessage(
        id: String,
        senderUid: String = "p1",
        senderSlot: WalkieMemberSlot = .partner,
        senderName: String = "May",
        sourceLang: LanguageCode = .en,
        targetLang: LanguageCode = .th,
        originalText: String = "Hi",
        translatedText: String = "สวัสดี",
        clientCreatedAtMs: Double = 1000
    ) -> WalkieMessage {
        WalkieMessage(
            id: id,
            senderUid: senderUid,
            senderSlot: senderSlot,
            senderName: senderName,
            sourceLang: sourceLang,
            targetLang: targetLang,
            originalText: originalText,
            translatedText: translatedText,
            clientCreatedAtMs: clientCreatedAtMs
        )
    }

    /// Bounded main-actor polling helper with an explicit deadline so async
    /// transitions never hang or flake on tight wall-clock spin budgets.
    @discardableResult
    private func waitUntil(
        timeoutMs: Int = 2_000,
        pollMs: Int = 10,
        _ condition: () -> Bool
    ) async -> Bool {
        let deadline = ContinuousClock.now + .milliseconds(timeoutMs)
        while !condition() {
            if ContinuousClock.now >= deadline { return false }
            try? await Task.sleep(for: .milliseconds(pollMs))
        }
        return true
    }

    func testRecoverySnapshotClearsTransientRoomAndVoiceStateOnTerminalFailure() async {
        let env = makeEnv()
        defer { env.cleanup() }

        await env.vm.createRoom(roomName: "Room", partnerLanguage: .en)
        let roomCode = env.vm.room?.roomCode
        XCTAssertNotNil(roomCode)
        env.ws.onStateChange?(.connected)
        let connected = await waitUntil { env.vm.connectionState == .connected }
        XCTAssertTrue(connected, "connected state callback must apply")
        XCTAssertEqual(env.vm.connectionState, .connected)

        let sendToken = env.vm.voiceStore.beginSend()
        XCTAssertTrue(env.vm.isSending)

        env.ws.emitRecoverySnapshot(
            WebSocketRecoverySnapshot(
                phase: .degraded,
                attempt: 8,
                maxAttempts: 8,
                message: "Unable to reconnect."
            )
        )
        let disconnected = await waitUntil { env.vm.connectionState == .disconnected && !env.vm.isSending }
        XCTAssertTrue(disconnected, "degraded snapshot must clear room voice/send state")
        XCTAssertEqual(env.vm.connectionState, .disconnected)
        XCTAssertFalse(env.vm.isSending)
        XCTAssertEqual(env.vm.room?.roomCode, roomCode)

        // A stale send completion after recovery cannot clear a newer send state.
        env.vm.voiceStore.endSend(
            token: sendToken,
            expectedSession: env.vm.roomStore.roomSessionId
        )
        XCTAssertFalse(env.vm.isSending)
    }

    func testRecoverySnapshotClearsWedgedCreateAndJoinSpinners() async {
        let env = makeEnv()
        defer { env.cleanup() }

        env.api.setCreateDelay(ms: 150)
        let createTask = Task { @MainActor in
            await env.vm.createRoom(roomName: "Room", partnerLanguage: .en)
        }
        let creating = await waitUntil { env.vm.isCreatingRoom }
        XCTAssertTrue(creating, "createRoom must mark isCreatingRoom")
        env.ws.emitRecoverySnapshot(
            WebSocketRecoverySnapshot(phase: .degraded, attempt: 8, maxAttempts: 8)
        )
        let createCleared = await waitUntil { !env.vm.isCreatingRoom }
        XCTAssertTrue(createCleared, "degraded snapshot must clear wedged create spinner")
        XCTAssertFalse(env.vm.isCreatingRoom)
        await createTask.value
        XCTAssertNotNil(env.vm.room)

        env.api.setJoinDelay(ms: 150)
        let joinTask = Task { @MainActor in
            await env.vm.joinRoom(code: "KH7M4P")
        }
        let joining = await waitUntil { env.vm.isJoiningRoom }
        XCTAssertTrue(joining, "joinRoom must mark isJoiningRoom")
        env.ws.emitRecoverySnapshot(
            WebSocketRecoverySnapshot(phase: .idle)
        )
        let joinCleared = await waitUntil { !env.vm.isJoiningRoom }
        XCTAssertTrue(joinCleared, "terminal snapshot must clear wedged join spinner")
        XCTAssertFalse(env.vm.isJoiningRoom)
        await joinTask.value
    }

    func testRoomSessionIdPreventsStaleWSEventsAndSlowRESTFromResurrectingLeftRoom() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom(roomName: "Trip", partnerLanguage: .en, tone: .couple)
        XCTAssertEqual(vm.room?.roomCode, "KH7M4P")

        env.api.setSendDelay(ms: 80)
        let sendTask = Task { @MainActor in
            await vm.sendTextMessage("Don't leak me", speakerMemory: SpeakerMemory())
        }
        let sending = await waitUntil { vm.isSending }
        XCTAssertTrue(sending, "sendTextMessage must enter sending state")
        vm.leaveRoom()
        XCTAssertNil(vm.room)

        // Stale WS snapshot arriving after leaveRoom MUST NOT resurrect room
        env.ws.onEvent?(.snapshot(
            room: WalkieRoom(roomCode: "KH7M4P", name: "Zombie", creatorUid: "u1"),
            slot: .creator,
            members: [:],
            messages: []
        ))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertNil(vm.room)

        // Slow REST send completing after leaveRoom returns false and leaves messages empty
        let ok = await sendTask.value
        XCTAssertFalse(ok)
        XCTAssertTrue(vm.messages.isEmpty)
    }

    func testSendTextMessageSendsClientGeneratedIdempotentMessageId() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom()
        let sent = await vm.sendTextMessage("Hello", speakerMemory: SpeakerMemory())
        XCTAssertTrue(sent)
        XCTAssertEqual(env.api.postedMessageIds.count, 1)
        let postedId = env.api.postedMessageIds[0]
        XCTAssertTrue(postedId.hasPrefix("msg_c_"))
        XCTAssertNotNil(postedId.range(of: "^[a-zA-Z0-9_-]{1,128}$", options: .regularExpression))
        XCTAssertEqual(vm.messages.last?.id, postedId)
    }

    func testMessagesSortByClientCreatedAtMsAndDeduplicate() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom()
        let late = makeWalkieMessage(
            id: "m2",
            senderUid: "u2",
            sourceLang: .th,
            targetLang: .en,
            originalText: "2",
            translatedText: "two",
            clientCreatedAtMs: 2000
        )
        let early = makeWalkieMessage(
            id: "m1",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: "Alex",
            originalText: "1",
            translatedText: "หนึ่ง"
        )
        env.ws.onEvent?(.messageCreated(message: late, room: nil))
        env.ws.onEvent?(.messageCreated(message: early, room: nil))
        env.ws.onEvent?(.messageCreated(message: late, room: nil))
        let ordered = await waitUntil { vm.messages.count == 2 }
        XCTAssertTrue(ordered, "messageCreated events must be merged and ordered")
        XCTAssertEqual(vm.messages.map(\.id), ["m1", "m2"])
    }

    func testPartnerPresenceAppliesStalenessTimeoutToSpeakingTranslatingAndOnline() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom()
        let now = Date(timeIntervalSince1970: 10_000)

        // Stale speaking (> 150s old) degrades to .offline instead of sticking "Speaking..." forever
        vm.members["partner"] = WalkieRoomMember(
            slot: .partner,
            uid: "p1",
            deviceId: "dp1",
            displayName: "May",
            status: .speaking,
            lastSeenAtMs: (10_000 - 200) * 1000,
            updatedAtMs: (10_000 - 200) * 1000
        )
        XCTAssertEqual(vm.partnerPresence(at: now), .offline)

        // Fresh translating (< 150s old) reports .translating
        if var partner = vm.members["partner"] {
            partner.status = .translating
            partner.updatedAtMs = (10_000 - 10) * 1000
            vm.members["partner"] = partner
        }
        XCTAssertEqual(vm.partnerPresence(at: now), .translating)

        // Fresh online reports .online
        if var partner = vm.members["partner"] {
            partner.status = .online
            vm.members["partner"] = partner
        }
        XCTAssertEqual(vm.partnerPresence(at: now), .online)
    }

    func testCreateRoomDerivesPartnerLanguageFromMyLangAndSyncsOnChange() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.myLang = .et
        await vm.createRoom(roomName: "Tallinn", partnerLanguage: .en, tone: .couple)
        XCTAssertEqual(env.api.createdPartnerLanguage, .et)

        vm.setMyLang(.en)
        let synced = await waitUntil { env.api.updatedRoomPartnerLanguage == .en }
        XCTAssertTrue(synced, "language change must sync partner language to backend")
        XCTAssertEqual(env.api.updatedRoomPartnerLanguage, .en)
    }

    func testGenderPersistenceAndSenderGenderTTSReplay() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        let persistence = env.persistence

        vm.setMyGender(.female)
        XCTAssertEqual(persistence.loadWalkieMyGender(), .female)

        await vm.createRoom()
        vm.members["partner"] = WalkieRoomMember(
            slot: .partner,
            uid: "p1",
            deviceId: "dp1",
            displayName: "Laur",
            gender: .male,
            status: .online
        )
        let partnerMsg = makeWalkieMessage(
            id: "m-partner",
            senderName: "Laur",
            translatedText: "สวัสดีครับ"
        )
        await vm.replayMessage(partnerMsg, slow: false)
        // Replay must use the partner sender's gender (.male), NOT myGender (.female)!
        XCTAssertEqual(env.api.ttsGenders.last, .male)
    }

    func testNearbyWalkieDiscoverySafePeerNameUTF8TruncationAndRoomValidation() {
        let peer = NearbyWalkieDiscovery.makeSafePeerDisplayName(deviceId: String(repeating: "dev_1234567890", count: 10))
        XCTAssertTrue(peer.hasPrefix("khuu-"))
        XCTAssertLessThanOrEqual(peer.utf8.count, 63)
        XCTAssertTrue(peer.allSatisfy(\.isASCII))

        // Thai text truncation respects exact UTF-8 byte budget without splitting grapheme clusters
        let thai = String(repeating: "กื้", count: 20) // 180 UTF-8 bytes
        let truncated = NearbyWalkieDiscovery.truncateUTF8(thai, maxBytes: 64)
        XCTAssertLessThanOrEqual(truncated.utf8.count, 64)
        XCTAssertFalse(truncated.isEmpty)

        XCTAssertTrue(NearbyWalkieDiscovery.isValidRoomCode("KH7M4P"))
        XCTAssertFalse(NearbyWalkieDiscovery.isValidRoomCode("../../"))
        XCTAssertFalse(NearbyWalkieDiscovery.isValidRoomCode("กขคงจฉ"))
    }

    func testLocalPersistenceAndKeychainStoreIsolatedRoundTrip() throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let persistence = env.persistence
        let keychain = env.keychain

        var s = UserSettings()
        s.partnerLanguage = .et
        s.enSpeakerName = "Laur"
        persistence.saveSettings(s)
        XCTAssertEqual(persistence.loadSettings().partnerLanguage, .et)
        XCTAssertEqual(persistence.loadSettings().enSpeakerName, "Laur")

        persistence.saveWalkieMyGender(.male)
        XCTAssertEqual(persistence.loadWalkieMyGender(), .male)

        // Atomic Keychain save + overwrite + read + delete on isolated service
        try keychain.saveString("first-secret", for: .backendAPIToken)
        XCTAssertEqual(keychain.readString(for: .backendAPIToken), "first-secret")
        try keychain.saveString("updated-secret", for: .backendAPIToken)
        XCTAssertEqual(keychain.readString(for: .backendAPIToken), "updated-secret")
        keychain.delete(for: .backendAPIToken)
        XCTAssertNil(keychain.readString(for: .backendAPIToken))
    }

    func testLocalPersistenceMigratesLegacyMemoryToProtectedFileAndCapsVocabulary() throws {
        let suiteName = "ee.personal.khuu.tests.persistence.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storage = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        defer {
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storage)
        }

        let legacy = SpeakerMemory(vocabulary: (0..<240).map { "word-\($0)" }, corrections: [])
        let legacyData = try JSONEncoder().encode(legacy)
        defaults.set(legacyData, forKey: "khuu_speaker_memory_v1")

        let persistence = LocalPersistence(defaults: defaults, storageDirectory: storage)
        let migrated = persistence.loadSpeakerMemory()
        XCTAssertEqual(migrated.vocabulary.count, 200)
        XCTAssertEqual(migrated.vocabulary.first, "word-40")
        XCTAssertNil(defaults.data(forKey: "khuu_speaker_memory_v1"))

        let fileURL = storage.appendingPathComponent("speaker-memory.json")
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))
        let diskData = try Data(contentsOf: fileURL)
        let decoded = try JSONDecoder().decode(SpeakerMemory.self, from: diskData)
        XCTAssertEqual(decoded.vocabulary, migrated.vocabulary)
    }

    func testCancelledMicPermissionAwaitNeverStartsCaptureOrSends() async {
        let gate = OSAllocatedUnfairLock<CheckedContinuation<Bool, Never>?>(initialState: nil)
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                gate.withLock { $0 = continuation }
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom()
        vm.isWalkieVisible = true
        let startTask = Task { @MainActor in
            await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        }
        let permissionPending = await waitUntil(timeoutMs: 2_000) {
            gate.withLock { $0 != nil }
        }
        XCTAssertTrue(permissionPending, "startVoiceRecording must await mic permission")
        vm.cancelVoiceRecording()
        gate.withLock { continuation in
            continuation?.resume(returning: true)
            continuation = nil
        }
        await startTask.value
        let settled = await waitUntil { !vm.isRecordingVoice && !vm.isSending }
        XCTAssertTrue(settled, "cancelled permission start must settle without capture")

        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertFalse(vm.isSending)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
        XCTAssertTrue(env.ws.presences.isEmpty)
    }

    func testReplaySlowStateAndStopReplayReset() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom()
        env.engine.setAutoCompletePlayback(false)
        let msg = makeWalkieMessage(id: "m-slow")
        await vm.replayMessage(msg, slow: true)
        XCTAssertEqual(vm.replayingMessageId, msg.id)
        XCTAssertTrue(vm.replayingSlow)
        XCTAssertEqual(env.engine.lastPlaybackRate ?? 0, 0.72, accuracy: 0.001)

        vm.stopReplay()
        XCTAssertNil(vm.replayingMessageId)
        XCTAssertFalse(vm.replayingSlow)
    }

    func testWalkieTokenAndSavedRoomAreScopedToConfiguredServer() async throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom(roomName: "Trip")
        XCTAssertEqual(vm.room?.roomCode, "KH7M4P")
        let originalScope = WalkieViewModel.normalizedServerScope("https://khuu.test")
        let originalKey = KeychainStore.SecretKey.walkieMemberToken(roomCode: "KH7M4P", serverScope: originalScope)
        XCTAssertEqual(env.keychain.readString(for: originalKey), "member-tok-1")

        // Server change must not keep the old room active or offer its saved room on the new server.
        env.api.setBaseURL("https://other.test")
        vm.handleServerSettingsChanged()
        XCTAssertNil(vm.room)
        XCTAssertNil(vm.savedRoomCode)

        // Switching back restores only that server's saved room and scoped token.
        env.api.setBaseURL("https://khuu.test")
        vm.handleServerSettingsChanged()
        XCTAssertEqual(vm.savedRoomCode, "KH7M4P")

        // Joining the same room code on another server must not send the first server's token.
        env.api.setBaseURL("https://other.test")
        vm.handleServerSettingsChanged()
        await vm.joinRoom(code: "KH7M4P")
        XCTAssertNil(env.api.lastJoinMemberToken)
        let otherScope = WalkieViewModel.normalizedServerScope("https://other.test")
        let otherKey = KeychainStore.SecretKey.walkieMemberToken(roomCode: "KH7M4P", serverScope: otherScope)
        XCTAssertEqual(env.keychain.readString(for: otherKey), "member-tok-2")
        XCTAssertEqual(env.keychain.readString(for: originalKey), "member-tok-1")
    }

    func testRoomSwitchMidSendResetsSessionAndOldCleanupDoesNotClobberNewSend() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.api.setSendDelay(ms: 120, forText: "old")
        env.api.setSendDelay(ms: 180, forText: "fresh")

        let oldTask = Task { @MainActor in
            await vm.sendTextMessage("old", speakerMemory: SpeakerMemory())
        }
        let oldSendStarted = await waitUntil { vm.isSending }
        XCTAssertTrue(oldSendStarted, "old room send must enter sending state")
        XCTAssertTrue(vm.isSending)

        // Deep-link/join switch while the old room has an in-flight send.
        await vm.joinRoom(code: "NEW666")
        XCTAssertEqual(vm.room?.roomCode, "NEW666")
        XCTAssertFalse(vm.isSending)
        XCTAssertEqual(env.ws.connectedRoomCodes.last, "NEW666")
        XCTAssertEqual(env.ws.connectedMemberTokens.last, "member-tok-2")
        XCTAssertGreaterThanOrEqual(env.ws.disconnectCount, 1)

        let newTask = Task { @MainActor in
            await vm.sendTextMessage("fresh", speakerMemory: SpeakerMemory())
        }
        let newSendStarted = await waitUntil { vm.isSending }
        XCTAssertTrue(newSendStarted, "new room send must enter sending state")
        XCTAssertTrue(vm.isSending)

        let oldSent = await oldTask.value
        XCTAssertFalse(oldSent)
        // Old send cleanup is token-scoped and must not clear the new room's in-flight send.
        XCTAssertTrue(vm.isSending)
        XCTAssertTrue(vm.messages.isEmpty)

        let newSent = await newTask.value
        XCTAssertTrue(newSent)
        XCTAssertFalse(vm.isSending)
        XCTAssertEqual(vm.messages.map(\.originalText), ["fresh"])
        XCTAssertEqual(env.api.postedMessageIds.count, 1)
        XCTAssertEqual(env.api.postedMemberTokens, ["member-tok-2"])
        XCTAssertEqual(vm.room?.roomCode, "NEW666")
    }

    func testRoomSwitchMidRecordingStopsCaptureAndNewRoomStartsClean() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        XCTAssertNotNil(vm.recordingStartedAt)
        XCTAssertEqual(env.engine.startCaptureCount, 1)

        await vm.joinRoom(code: "NEW666")

        XCTAssertEqual(vm.room?.roomCode, "NEW666")
        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertFalse(vm.isSending)
        XCTAssertNil(vm.recordingStartedAt)
        XCTAssertEqual(vm.audioLevel, 0)
        XCTAssertFalse(vm.isVoiceDetected)
        XCTAssertEqual(vm.connectionState, .disconnected)
        XCTAssertEqual(env.engine.stopCaptureCount, 1)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
        XCTAssertGreaterThanOrEqual(env.ws.disconnectCount, 1)
        XCTAssertEqual(env.ws.connectedRoomCodes.last, "NEW666")
        XCTAssertEqual(env.ws.connectedMemberTokens.last, "member-tok-2")

        // New room starts clean: a fresh PTT must not be blocked by leaked recording flags.
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        XCTAssertEqual(env.engine.startCaptureCount, 2)
        vm.cancelVoiceRecording()
        XCTAssertFalse(vm.isRecordingVoice)
    }

    func testRoomResponseWithoutMemberTokenSurfacesErrorAndDoesNotMarkRoomUsable() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        env.api.setJoinMemberToken(nil)
        await vm.joinRoom(code: "BADTKN")
        XCTAssertNil(vm.room)
        XCTAssertNil(vm.savedRoomCode)
        XCTAssertNotNil(vm.errorMessage)
        XCTAssertTrue(env.ws.connectedRoomCodes.isEmpty)

        env.api.setCreateMemberToken("   ")
        await vm.createRoom()
        XCTAssertNil(vm.room)
        XCTAssertNil(vm.savedRoomCode)
        XCTAssertNotNil(vm.errorMessage)
        XCTAssertTrue(env.ws.connectedRoomCodes.isEmpty)
    }

    func testLeavingWalkieVisibilityCancelsPTTAndSendsOfflinePresence() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        XCTAssertEqual(env.ws.presences.map(\.rawValue), ["speaking"])

        vm.isWalkieVisible = false // background or switching away from Walkie
        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertEqual(env.engine.stopCaptureCount, 1)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
        XCTAssertEqual(env.ws.presences.map(\.rawValue), ["speaking", "offline"])

        vm.isWalkieVisible = true
        XCTAssertEqual(env.ws.presences.map(\.rawValue), ["speaking", "offline", "online"])

        vm.isWalkieVisible = false
        XCTAssertEqual(env.ws.presences.last?.rawValue, "offline")
    }

    func testPTTFinishAndCancelDeactivateAudioSession() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 0)
        vm.cancelVoiceRecording()
        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
        XCTAssertEqual(env.engine.stopCaptureCount, 1)
        XCTAssertEqual(env.ws.presences.last?.rawValue, "online")

        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        await vm.finishVoiceRecording(speakerMemory: SpeakerMemory())
        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertFalse(vm.isSending)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 2)
        XCTAssertEqual(env.ws.presences.last?.rawValue, "online")
    }

    func testReplayDeactivatesAudioRouteWithoutBreakingActiveCapture() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        let msg = makeWalkieMessage(id: "m-replay")

        await vm.replayMessage(msg, slow: false)
        let routeDeactivated = await waitUntil { vm.audioRouteDeactivationCount > 0 }
        XCTAssertTrue(routeDeactivated, "replay completion must deactivate audio route")
        XCTAssertEqual(env.engine.playWavCallCount, 1)
        XCTAssertEqual(env.engine.lastPlaybackBus, AudioOutputBus.defaultBus)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)

        env.engine.setAutoCompletePlayback(false)
        await vm.replayMessage(msg, slow: true)
        XCTAssertNotNil(vm.replayingMessageId)
        XCTAssertEqual(env.engine.playWavCallCount, 2)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
        vm.stopReplay()
        XCTAssertNil(vm.replayingMessageId)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 2)

        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        let deactivationsBeforeStopReplay = vm.audioRouteDeactivationCount
        vm.stopReplay()
        // Stopping replay must not deactivate an active PTT capture.
        XCTAssertEqual(vm.audioRouteDeactivationCount, deactivationsBeforeStopReplay)
        XCTAssertTrue(vm.isRecordingVoice)
        vm.cancelVoiceRecording()
        XCTAssertEqual(vm.audioRouteDeactivationCount, deactivationsBeforeStopReplay + 1)
    }

    func testDualRouteOutputBusResolutionMatchesLiveRouting() {
        var settings = UserSettings()
        let splitTopology = DualRouteChannelTopology(
            primarySpeakerChannels: [0],
            secondaryEarbudChannels: [1],
            totalOutputChannels: 2
        )

        settings.dualRouteOutputPolicy = .splitByLanguage
        settings.dualRouteWearer = .partner
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .earbudsOnly
        )
        assertDualRouteBus(
            targetLang: .th,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .speakerOnly
        )
        assertDualRouteBus(
            targetLang: .et,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .et,
            expected: .earbudsOnly
        )

        settings.dualRouteWearer = .thai
        assertDualRouteBus(
            targetLang: .th,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .earbudsOnly
        )
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .speakerOnly
        )

        settings.dualRouteOutputPolicy = .both
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .defaultBus
        )

        settings.dualRouteOutputPolicy = .earbudsOnly
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .earbudsOnly
        )

        settings.dualRouteOutputPolicy = .splitByLanguage
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .tabletopSpeakerphone,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .defaultBus
        )
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .dualRouteWhisper,
            topology: DualRouteChannelTopology(),
            settings: settings,
            partnerLanguage: .en,
            expected: .defaultBus
        )

        settings.dualRouteWearer = .partner
        assertDualRouteBus(
            targetLang: .en,
            effectiveProfile: .sharedAirPods,
            topology: DualRouteChannelTopology(),
            settings: settings,
            partnerLanguage: .en,
            expected: .earbudsOnly
        )
        assertDualRouteBus(
            targetLang: .th,
            effectiveProfile: .sharedAirPods,
            topology: DualRouteChannelTopology(),
            settings: settings,
            partnerLanguage: .en,
            expected: .speakerOnly
        )
        settings.dualRouteWearer = .thai
        assertDualRouteBus(
            targetLang: .th,
            effectiveProfile: .sharedAirPods,
            topology: DualRouteChannelTopology(),
            settings: settings,
            partnerLanguage: .en,
            expected: .earbudsOnly
        )
    }

    private func assertDualRouteBus(
        targetLang: LanguageCode?,
        effectiveProfile: KhuuAudioProfile,
        topology: DualRouteChannelTopology,
        settings: UserSettings,
        partnerLanguage: PartnerLanguage,
        expected: AudioOutputBus,
        line: UInt = #line
    ) {
        XCTAssertEqual(
            WalkieViewModel.dualRouteOutputBus(
                for: targetLang,
                effectiveProfile: effectiveProfile,
                topology: topology,
                settings: settings,
                partnerLanguage: partnerLanguage
            ),
            expected,
            line: line
        )
    }

    func testShareURLStringUsesNativeKhuuDeepLinkAndRoundTripsThroughQRParser() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        // No active room -> no share link is generated.
        XCTAssertEqual(vm.shareURLString, "")
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: vm.shareURLString))

        await vm.createRoom(roomName: "Trip")
        XCTAssertEqual(vm.room?.roomCode, "KH7M4P")
        XCTAssertEqual(vm.shareURLString, "khuu://walkie?room=KH7M4P")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: vm.shareURLString), "KH7M4P")
        XCTAssertNil(QRScannerSheet.extractServerHost(from: vm.shareURLString))
        XCTAssertFalse(vm.shareURLString.contains("mode=walkie"))
        XCTAssertEqual(vm.roomStore.shareURLString, vm.shareURLString)
        XCTAssertEqual(vm.roomStore.room?.roomCode, vm.room?.roomCode)
        XCTAssertEqual(WalkieViewModel.nativePairingURLString(roomCode: " ab12cd "), "khuu://walkie?room=AB12CD")
        XCTAssertEqual(WalkieViewModel.nativePairingURLString(roomCode: nil), "")
        XCTAssertEqual(WalkieViewModel.nativePairingURLString(roomCode: "../../"), "")
    }

    func testQRScannerRoomCodeParsingAcceptsNativeLegacyAndBareCodesAndRejectsInvalid() {
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "khuu://walkie?room=kh7m4p"), "KH7M4P")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "khuu://walkie?room=XY789Z"), "XY789Z")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?mode=walkie&room=ab12cd"), "AB12CD")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "http://khuu.local:8080/?mode=walkie&room=XY789Z"), "XY789Z")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "  kh7m4p \n"), "KH7M4P")

        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "khuu://live?room=KH7M4P"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "khuu://walkie?room=KH7M4"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "khuu://walkie?room=KH7M4%2F"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "khuu://walkie"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?room=KH7M4P"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?mode=walkie&room=../../"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "javascript:alert(1)?room=KH7M4P"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "TOO_LONG_CODE"))
    }

    func testServerHostTracksConfiguredBaseURLAndValidatesLegacyQRHosts() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        XCTAssertEqual(vm.serverHost, "khuu.test")
        XCTAssertEqual(vm.roomStore.serverHost, "khuu.test")

        env.api.setBaseURL("https://other.test:8443/proxy")
        XCTAssertEqual(vm.serverHost, "other.test")
        XCTAssertEqual(
            QRScannerSheet.extractServerHost(from: "https://other.test:8443/?mode=walkie&room=AB12CD"),
            vm.serverHost
        )

        env.api.setBaseURL("khuu.sml.ee")
        XCTAssertEqual(vm.serverHost, "khuu.sml.ee")

        env.api.setBaseURL("")
        XCTAssertNil(vm.serverHost)
        env.api.setBaseURL("https://khuu.test")
    }

    func testFacadeForwardsPreferencesAndExposesNarrowStores() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.myName = "Alex"
        vm.myLang = .et
        vm.myGender = .female
        vm.voiceAutoPlay = true
        XCTAssertEqual(vm.roomStore.myName, "Alex")
        XCTAssertEqual(vm.roomStore.myLang, .et)
        XCTAssertEqual(vm.roomStore.myGender, .female)
        XCTAssertTrue(vm.voiceStore.voiceAutoPlay)

        vm.savePreferences()
        XCTAssertEqual(env.persistence.loadWalkieMyName(), "Alex")
        XCTAssertEqual(env.persistence.loadWalkieMyLang(), .et)
        XCTAssertEqual(env.persistence.loadWalkieMyGender(), .female)
        XCTAssertTrue(env.persistence.loadWalkieAutoPlay())

        XCTAssertEqual(vm.isRecordingVoice, vm.voiceStore.isRecordingVoice)
        XCTAssertEqual(vm.isSending, vm.voiceStore.isSending)
        XCTAssertEqual(vm.audioLevel, vm.voiceStore.audioLevel)
        XCTAssertEqual(vm.isVoiceDetected, vm.voiceStore.isVoiceDetected)
        XCTAssertEqual(vm.connectionState, vm.roomStore.connectionState)
        XCTAssertEqual(vm.errorMessage, vm.roomStore.errorMessage)
    }

    func testVoiceStoreMeterThresholdsAndResetForwardThroughFacade() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.voiceStore.updateMeter(level: 0.006, voiceDetected: true)
        XCTAssertEqual(vm.audioLevel, 0, accuracy: 0.0001)
        XCTAssertTrue(vm.isVoiceDetected)

        vm.voiceStore.updateMeter(level: 0.5, voiceDetected: false)
        XCTAssertEqual(vm.audioLevel, 0.5, accuracy: 0.0001)
        XCTAssertFalse(vm.isVoiceDetected)

        vm.voiceStore.updateMeter(level: 0.505, voiceDetected: false)
        XCTAssertEqual(vm.audioLevel, 0.5, accuracy: 0.0001)

        vm.voiceStore.updateMeter(level: .nan, voiceDetected: true)
        XCTAssertEqual(vm.audioLevel, 0, accuracy: 0.0001)
        XCTAssertTrue(vm.isVoiceDetected)

        vm.voiceStore.updateMeter(level: 0.4, voiceDetected: true)
        vm.voiceStore.resetMeter()
        XCTAssertEqual(vm.audioLevel, 0, accuracy: 0.0001)
        XCTAssertFalse(vm.isVoiceDetected)
    }

    // MARK: - Sprint 3 Lifecycle Hardening (Issues 5 & 6)

    func testRecordingCapFinishesAndUploadsWithoutCancellingOwnTask() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        XCTAssertEqual(vm.voiceStore.recordingCapDurationMs, 60_000)
        vm.voiceStore.recordingCapDurationMs = 50
        env.engine.setManualWavBase64("UklGRg==")
        env.api.setVoiceTurnDelay(ms: 120)

        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)

        let uploaded = await waitUntil(timeoutMs: 3_000) { !vm.messages.isEmpty }
        XCTAssertTrue(uploaded, "recording cap must finish and upload a message")

        XCTAssertEqual(vm.messages.count, 1)
        XCTAssertEqual(env.api.voiceSubmitStartedCount, 1)
        XCTAssertFalse(
            env.api.voiceSubmitObservedCancellation,
            "Cap task must not cancel the Task running its own upload"
        )
        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertNil(vm.recordingStartedAt)
        XCTAssertFalse(vm.isSending)
        XCTAssertNil(vm.voiceStore.recordingCapTask)
    }

    func testManualFinishCancelsRecordingCapTask() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.voiceStore.recordingCapDurationMs = 5_000
        env.engine.setManualWavBase64("UklGRg==")

        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        let capTask = vm.voiceStore.recordingCapTask
        XCTAssertNotNil(capTask)

        await vm.finishVoiceRecording(speakerMemory: SpeakerMemory())

        XCTAssertTrue(capTask?.isCancelled ?? false)
        XCTAssertNil(vm.voiceStore.recordingCapTask)
        XCTAssertEqual(env.api.voiceSubmitStartedCount, 1)
        XCTAssertEqual(vm.messages.count, 1)
    }

    func testEngineErrorDuringRecordingCancelsPTTAndSurfacesError() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        let errorHandler = env.engine.onEngineError
        XCTAssertNotNil(errorHandler)

        errorHandler?("Microphone failure")
        let cancelled = await waitUntil { !vm.isRecordingVoice }
        XCTAssertTrue(cancelled, "microphone failure must end recording")

        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertNil(vm.recordingStartedAt)
        XCTAssertFalse(vm.isSending)
        XCTAssertNil(vm.voiceStore.recordingCapTask)
        XCTAssertEqual(vm.audioLevel, 0, accuracy: 0.0001)
        XCTAssertFalse(vm.isVoiceDetected)
        XCTAssertEqual(vm.errorMessage, "Microphone failure")
        XCTAssertEqual(env.engine.stopCaptureCount, 1)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
        XCTAssertEqual(env.ws.presences.last?.rawValue, "online")
    }

    func testFinishWithNilCapturedAudioSurfacesErrorAndResetsSending() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setManualWavBase64(nil)
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)

        await vm.finishVoiceRecording(speakerMemory: SpeakerMemory())

        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertFalse(vm.isSending)
        XCTAssertEqual(vm.errorMessage, "No audio was captured. Hold to talk and try again.")
        XCTAssertEqual(env.api.voiceSubmitStartedCount, 0)
        XCTAssertEqual(env.engine.stopExportCount, 1)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
    }

    // MARK: - Sprint 4: First-use mic permission pending recording guard

    func testFinishDuringPendingMicPermissionAbortsOrphanWalkieRecording() async {
        let (permissionRequests, permissionGate) = AsyncStream<CheckedContinuation<Bool, Never>>.makeStream()
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                _ = permissionGate.yield(continuation)
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        await vm.createRoom()
        vm.isWalkieVisible = true
        let startTask = Task { @MainActor in
            await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        }
        var iterator = permissionRequests.makeAsyncIterator()
        let pending = await iterator.next()
        XCTAssertNotNil(pending)

        // Hold release arrives while the first-use permission prompt is still pending.
        await vm.finishVoiceRecording(speakerMemory: SpeakerMemory())
        pending?.resume(returning: true)
        await startTask.value

        XCTAssertFalse(vm.isRecordingVoice)
        XCTAssertFalse(vm.isSending)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
        XCTAssertTrue(env.ws.presences.isEmpty)
    }

    // MARK: - Sprint 5: Stale Audio Callback Epochs

    private func makeCaptureFrameEvent(levelNormalized: Double) -> CaptureFrameEvent {
        CaptureFrameEvent(
            framesBase64: [],
            sampleRate: 24_000,
            frameRms: max(0.01, levelNormalized),
            noiseFloor: 0.01,
            gateOpen: true,
            shielded: false,
            shieldReason: .open,
            peak: Float(levelNormalized),
            clippedSamples: 0,
            clippingRatio: 0,
            levelNormalized: levelNormalized,
            speechConfidence: 0.9,
            rejectedNoiseConfidence: 0.02,
            isAmbientNoisy: false
        )
    }

    func testStaleAudioCallbacksFromPriorRecordingCannotCorruptActiveRecording() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        let staleFrameHandler = env.engine.onCaptureFrame
        let staleErrorHandler = env.engine.onEngineError
        XCTAssertNotNil(staleFrameHandler)
        XCTAssertNotNil(staleErrorHandler)

        vm.cancelVoiceRecording()
        XCTAssertFalse(vm.isRecordingVoice)

        // Start a second recording in the same room/session: only the epoch changes.
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        XCTAssertEqual(env.engine.startCaptureCount, 2)
        let stopCountBeforeStale = env.engine.stopCaptureCount

        staleFrameHandler?(makeCaptureFrameEvent(levelNormalized: 0.85))
        staleErrorHandler?("Stale microphone failure from previous lease")
        try? await Task.sleep(for: .milliseconds(40))

        XCTAssertTrue(vm.isRecordingVoice, "Stale lease error must not cancel the active PTT")
        XCTAssertNil(vm.errorMessage)
        XCTAssertEqual(vm.audioLevel, 0, accuracy: 0.0001)
        XCTAssertFalse(vm.isVoiceDetected)
        XCTAssertEqual(env.engine.stopCaptureCount, stopCountBeforeStale)

        // Fresh callbacks bound to the active recording epoch still update the meter.
        env.engine.onCaptureFrame?(makeCaptureFrameEvent(levelNormalized: 0.7))
        let meterUpdated = await waitUntil {
            abs(vm.audioLevel - 0.7) < 0.001 && vm.isVoiceDetected
        }
        XCTAssertTrue(meterUpdated, "fresh capture frame must update the audio meter")
        XCTAssertEqual(vm.audioLevel, 0.7, accuracy: 0.001)
        XCTAssertTrue(vm.isVoiceDetected)

        vm.cancelVoiceRecording()
        XCTAssertFalse(vm.isRecordingVoice)
    }

    func testStaleAudioErrorFromPreviousRoomCannotSurfaceInNewRoom() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        let staleErrorHandler = env.engine.onEngineError
        XCTAssertNotNil(staleErrorHandler)

        await vm.joinRoom(code: "NEW666")
        XCTAssertEqual(vm.room?.roomCode, "NEW666")
        XCTAssertFalse(vm.isRecordingVoice)

        await vm.startVoiceRecording(speakerMemoryForCap: SpeakerMemory())
        XCTAssertTrue(vm.isRecordingVoice)
        let stopCountBeforeStale = env.engine.stopCaptureCount

        staleErrorHandler?("Stale error from old room")
        try? await Task.sleep(for: .milliseconds(40))

        XCTAssertTrue(vm.isRecordingVoice)
        XCTAssertNil(vm.errorMessage)
        XCTAssertEqual(env.engine.stopCaptureCount, stopCountBeforeStale)
        vm.cancelVoiceRecording()
    }

    func testStaleReplayCompletionCannotClearNewerReplayState() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setAutoCompletePlayback(false)
        let msg = makeWalkieMessage(id: "m-replay-stale")

        await vm.replayMessage(msg, slow: true)
        XCTAssertEqual(vm.replayingMessageId, msg.id)
        XCTAssertTrue(vm.replayingSlow)
        let staleCompletion = env.engine.lastPlayWavCompletion
        XCTAssertNotNil(staleCompletion)

        // Supersede with a second replay of the same message (new replay generation).
        await vm.replayMessage(msg, slow: false)
        XCTAssertEqual(vm.replayingMessageId, msg.id)
        XCTAssertFalse(vm.replayingSlow)
        let activeCompletion = env.engine.lastPlayWavCompletion
        XCTAssertNotNil(activeCompletion)
        XCTAssertEqual(env.engine.playWavCallCount, 2)

        staleCompletion?()
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.replayingMessageId, msg.id, "Stale completion must not clear newer replay")
        XCTAssertFalse(vm.replayingSlow)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 0)

        activeCompletion?()
        let cleared = await waitUntil { vm.replayingMessageId == nil }
        XCTAssertTrue(cleared, "active replay completion must clear replay state")
        XCTAssertNil(vm.replayingMessageId)
        XCTAssertEqual(vm.audioRouteDeactivationCount, 1)
    }

    func testStopReplayInvalidatesPendingWavCompletionBeforeNextReplay() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setAutoCompletePlayback(false)
        let first = makeWalkieMessage(
            id: "m-first",
            originalText: "One",
            translatedText: "หนึ่ง"
        )
        let second = makeWalkieMessage(
            id: "m-second",
            originalText: "Two",
            translatedText: "สอง",
            clientCreatedAtMs: 2000
        )

        await vm.replayMessage(first, slow: false)
        let staleCompletion = env.engine.lastPlayWavCompletion
        XCTAssertNotNil(staleCompletion)
        vm.stopReplay()
        XCTAssertNil(vm.replayingMessageId)

        await vm.replayMessage(second, slow: true)
        XCTAssertEqual(vm.replayingMessageId, second.id)
        let activeCompletion = env.engine.lastPlayWavCompletion
        XCTAssertNotNil(activeCompletion)

        staleCompletion?()
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.replayingMessageId, second.id)
        XCTAssertTrue(vm.replayingSlow)

        activeCompletion?()
        let cleared = await waitUntil { vm.replayingMessageId == nil }
        XCTAssertTrue(cleared, "active replay completion must clear replay state")
        XCTAssertNil(vm.replayingMessageId)
        XCTAssertFalse(vm.replayingSlow)
    }

    func testWalkieReloadsAudioProfileAndConfiguresSharedAirPodsAndDualRouteBypass() async {
        let env = await makeActiveRoomEnv()
        defer { env.cleanup() }
        let vm = env.vm

        var settings = UserSettings()
        settings.dualRouteOutputPolicy = .splitByLanguage
        let splitTopology = DualRouteChannelTopology(
            primarySpeakerChannels: [0],
            secondaryEarbudChannels: [1],
            totalOutputChannels: 2
        )
        // Untagged targetLang under DualRoute splitByLanguage must fall back to defaultBus (both), never earbudsOnly.
        assertDualRouteBus(
            targetLang: nil,
            effectiveProfile: .dualRouteWhisper,
            topology: splitTopology,
            settings: settings,
            partnerLanguage: .en,
            expected: .defaultBus
        )

        // Saving Shared AirPods after WalkieViewModel init must be picked up live on replay/capture
        // and bypass VPIO (`aecConfirmedOn == false`) with isolated earbud output.
        env.persistence.saveAudioProfileRaw(KhuuAudioProfile.sharedAirPods.rawValue)
        let msg = makeWalkieMessage(
            id: "m-shared-airpods",
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี"
        )
        await vm.replayMessage(msg, slow: false)
        XCTAssertEqual(env.route.effectiveProfile, .sharedAirPods)
        XCTAssertEqual(env.engine.lastConfig?.aecConfirmedOn, false)
        XCTAssertEqual(env.engine.lastConfig?.voiceProcessingAGC, false)
        XCTAssertEqual(env.engine.lastConfig?.headsetOutputIsolated, true)
        XCTAssertEqual(env.engine.lastPlaybackBus, .speakerOnly)

        // DualRoute Whisper likewise bypasses VPIO on manual capture config.
        env.persistence.saveAudioProfileRaw(KhuuAudioProfile.dualRouteWhisper.rawValue)
        _ = env.route.ensureActive(profile: .dualRouteWhisper, intent: .handheldDirectional)
        let dualCfg = vm.voiceStore.makeManualCaptureConfigForTesting()
        XCTAssertFalse(dualCfg.aecConfirmedOn)
        XCTAssertFalse(dualCfg.voiceProcessingAGC)
    }

}
