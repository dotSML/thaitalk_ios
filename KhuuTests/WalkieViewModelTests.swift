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
        var ttsGenders: [SpeakerGender] = []
        var postedMessageIds: [String] = []
        var baseURLString: String = "https://khuu.test"
        var lastJoinMemberToken: String? = nil
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var createdPartnerLanguage: PartnerLanguage? { lock.withLockUnchecked { $0.createdPartnerLanguage } }
    var updatedRoomPartnerLanguage: PartnerLanguage? { lock.withLockUnchecked { $0.updatedRoomPartnerLanguage } }
    var ttsGenders: [SpeakerGender] { lock.withLockUnchecked { $0.ttsGenders } }
    var postedMessageIds: [String] { lock.withLockUnchecked { $0.postedMessageIds } }
    var lastJoinMemberToken: String? { lock.withLockUnchecked { $0.lastJoinMemberToken } }

    func setSendDelay(ms: Int) { lock.withLockUnchecked { $0.sendDelayMs = ms } }
    func setBaseURL(_ url: String) { lock.withLockUnchecked { $0.baseURLString = url } }

    func currentBaseURLString() -> String { lock.withLockUnchecked { $0.baseURLString } }
    func currentAPIToken() -> String { "tok" }
    func checkHealth(baseURLOverride: String?) async throws -> HealthResponseDTO { HealthResponseDTO(ok: true) }
    func fetchLiveCapabilities(baseURLOverride: String?, tokenOverride: String?) async throws -> LiveCapabilities {
        LiveCapabilities(
            providers: LiveCapabilitiesProviders(),
            defaultModel: .gemini4Hydrogen,
            models: [],
            defaultTts: .gemini38Tts,
            ttsBackends: []
        )
    }

    func translateText(_ request: TranslateRequestDTO, walkieToken: String?) async throws -> TranslateResponseDTO {
        let delay = lock.withLockUnchecked { $0.sendDelayMs }
        if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
        return TranslateResponseDTO(translation: "tx:\(request.text)", phonetic: "p", alternatives: [])
    }

    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        VoiceTurnResponseDTO(transcript: "spoken", translation: "tx", phonetic: "", alternatives: [])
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
        lock.withLockUnchecked { $0.createdPartnerLanguage = partnerLanguage }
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
            memberToken: "member-tok-1"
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
        lock.withLockUnchecked { $0.lastJoinMemberToken = memberToken }
        let room = WalkieRoom(roomCode: roomCode, name: "Joined", creatorUid: "other")
        return WalkieRoomResponseDTO(room: room, slot: .partner, members: [:], messages: [], memberToken: "member-tok-2")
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
        lock.withLockUnchecked { $0.postedMessageIds.append(id ?? "") }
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
        var presences: [WalkieMemberStatus] = []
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

    var presences: [WalkieMemberStatus] { lock.withLockUnchecked { $0.presences } }

    func connect(roomCode: String, memberToken: String) {}
    func disconnect() {}
    func reconnectNowIfNeeded(roomCode: String?, memberToken: String?) {}
    func forceReconnect() {}
    func sendPresence(_ status: WalkieMemberStatus) { lock.withLockUnchecked { $0.presences.append(status) } }
    func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int) async { sendPresence(status) }
}

private final class StubWalkieAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private struct State {
        var startCaptureCount: Int = 0
        var autoCompletePlayback: Bool = true
        var lastPlaybackRate: Float? = nil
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
    var lastPlaybackRate: Float? { lock.withLockUnchecked { $0.lastPlaybackRate } }

    func setAutoCompletePlayback(_ enabled: Bool) {
        lock.withLockUnchecked { $0.autoCompletePlayback = enabled }
    }

    func updateConfig(_ config: AudioCaptureConfig) {}
    func setMuted(_ muted: Bool) {}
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
    func stopCapture() {}
    func stopAll() {}
    func startMicModeProbe() async throws {}
    func stopMicModeProbe() {}
    func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {}
    func flushLivePlayback() {}
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?) {
        let shouldComplete = lock.withLockUnchecked { state -> Bool in
            state.lastPlaybackRate = playbackRate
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

        let vm = WalkieViewModel(
            api: api,
            ws: ws,
            audioEngine: engine,
            audioRoute: route,
            persistence: persistence,
            keychain: keychain,
            micPermissionProvider: micPermissionProvider ?? { true }
        )
        return Env(vm: vm, api: api, ws: ws, engine: engine, persistence: persistence, keychain: keychain, defaults: defaults, suiteName: suiteName, storageDirectory: storageDirectory)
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
        try? await Task.sleep(for: .milliseconds(15))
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
        let late = WalkieMessage(
            id: "m2",
            senderUid: "u2",
            senderSlot: .partner,
            senderName: "May",
            sourceLang: .th,
            targetLang: .en,
            originalText: "2",
            translatedText: "two",
            clientCreatedAtMs: 2000
        )
        let early = WalkieMessage(
            id: "m1",
            senderUid: "u1",
            senderSlot: .creator,
            senderName: "Alex",
            sourceLang: .en,
            targetLang: .th,
            originalText: "1",
            translatedText: "หนึ่ง",
            clientCreatedAtMs: 1000
        )
        env.ws.onEvent?(.messageCreated(message: late, room: nil))
        env.ws.onEvent?(.messageCreated(message: early, room: nil))
        env.ws.onEvent?(.messageCreated(message: late, room: nil))
        try? await Task.sleep(for: .milliseconds(40))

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
        try? await Task.sleep(for: .milliseconds(60))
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
        let partnerMsg = WalkieMessage(
            id: "m-partner",
            senderUid: "p1",
            senderSlot: .partner,
            senderName: "Laur",
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hi",
            translatedText: "สวัสดีครับ",
            clientCreatedAtMs: 1000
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
        while gate.withLock({ $0 == nil }) {
            try? await Task.sleep(for: .milliseconds(5))
        }
        vm.cancelVoiceRecording()
        gate.withLock { continuation in
            continuation?.resume(returning: true)
            continuation = nil
        }
        await startTask.value
        try? await Task.sleep(for: .milliseconds(20))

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
        let msg = WalkieMessage(
            id: "m-slow",
            senderUid: "p1",
            senderSlot: .partner,
            senderName: "May",
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hi",
            translatedText: "สวัสดี",
            clientCreatedAtMs: 1000
        )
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
}
