import KhuuCore
import Foundation
import XCTest
import os
@testable import Khuu

// MARK: - Deterministic Protocol Fakes

private final class FakeKhuuAPI: KhuuAPIProviding, @unchecked Sendable {
    private struct State {
        var translateHandler: (@Sendable (TranslateRequestDTO) async throws -> TranslateResponseDTO)?
        var voiceTurnHandler: (@Sendable (VoiceTurnRequestDTO) async throws -> VoiceTurnResponseDTO)?
        var ttsHandler: (@Sendable (TTSRequestDTO) async throws -> Data)?
        var voiceTurnCalls: Int = 0
        var voiceTurnRequests: [VoiceTurnRequestDTO] = []
        var ttsRequests: [TTSRequestDTO] = []
        var phoneticHandler: (@Sendable (String, PartnerLanguage) async -> String)?
        var phoneticRequests: [(thaiText: String, partnerLanguage: PartnerLanguage)] = []
        var savedVoicesResponse = SavedVoicesResponseDTO(voices: SavedVoicesStateDTO(), sonioxConfigured: true)
        var enrollVoiceResponse: EnrollVoiceResponseDTO? = nil
        var deleteVoiceResponse: DeleteVoiceResponseDTO? = nil
        var savedVoicesFetchCount: Int = 0
        var enrollVoiceRequests: [EnrollVoiceRequestDTO] = []
        var deletedVoiceSlots: [SavedVoiceSlot] = []
        var savedVoicesError: Error? = nil
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    func setTranslateHandler(_ h: @escaping @Sendable (TranslateRequestDTO) async throws -> TranslateResponseDTO) {
        lock.withLockUnchecked { $0.translateHandler = h }
    }

    func setVoiceTurnHandler(_ h: @escaping @Sendable (VoiceTurnRequestDTO) async throws -> VoiceTurnResponseDTO) {
        lock.withLockUnchecked { $0.voiceTurnHandler = h }
    }

    func setTTSHandler(_ h: @escaping @Sendable (TTSRequestDTO) async throws -> Data) {
        lock.withLockUnchecked { $0.ttsHandler = h }
    }

    var voiceTurnCallCount: Int { lock.withLockUnchecked { $0.voiceTurnCalls } }
    var voiceTurnRequests: [VoiceTurnRequestDTO] { lock.withLockUnchecked { $0.voiceTurnRequests } }
    var ttsRequests: [TTSRequestDTO] { lock.withLockUnchecked { $0.ttsRequests } }
    var phoneticRequests: [(thaiText: String, partnerLanguage: PartnerLanguage)] {
        lock.withLockUnchecked { $0.phoneticRequests }
    }
    var savedVoicesFetchCount: Int { lock.withLockUnchecked { $0.savedVoicesFetchCount } }
    var enrollVoiceRequests: [EnrollVoiceRequestDTO] { lock.withLockUnchecked { $0.enrollVoiceRequests } }
    var deletedVoiceSlots: [SavedVoiceSlot] { lock.withLockUnchecked { $0.deletedVoiceSlots } }

    func setSavedVoicesResponse(_ response: SavedVoicesResponseDTO) {
        lock.withLockUnchecked { $0.savedVoicesResponse = response }
    }

    func setEnrollVoiceResponse(_ response: EnrollVoiceResponseDTO?) {
        lock.withLockUnchecked { $0.enrollVoiceResponse = response }
    }

    func setDeleteVoiceResponse(_ response: DeleteVoiceResponseDTO?) {
        lock.withLockUnchecked { $0.deleteVoiceResponse = response }
    }

    func setSavedVoicesError(_ error: Error?) {
        lock.withLockUnchecked { $0.savedVoicesError = error }
    }

    func setPhoneticHandler(_ h: @escaping @Sendable (String, PartnerLanguage) async -> String) {
        lock.withLockUnchecked { $0.phoneticHandler = h }
    }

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
        let handler = lock.withLockUnchecked { state -> (@Sendable (TranslateRequestDTO) async throws -> TranslateResponseDTO)? in
            return state.translateHandler
        }
        if let handler { return try await handler(request) }
        return TranslateResponseDTO(translation: "translated:\(request.text)", phonetic: "", alternatives: [])
    }

    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        let handler = lock.withLockUnchecked { state -> (@Sendable (VoiceTurnRequestDTO) async throws -> VoiceTurnResponseDTO)? in
            state.voiceTurnCalls += 1
            state.voiceTurnRequests.append(request)
            return state.voiceTurnHandler
        }
        if let handler { return try await handler(request) }
        return VoiceTurnResponseDTO(
            transcript: "Hello",
            translation: "สวัสดี",
            phonetic: "sa-wat-di",
            alternatives: [],
            detectedSourceLang: .en,
            targetLang: .th
        )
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

    func enrichThaiPhonetics(thaiText: String, partnerLanguage: PartnerLanguage, walkieToken: String?) async -> String {
        let handler = lock.withLockUnchecked { state -> (@Sendable (String, PartnerLanguage) async -> String)? in
            state.phoneticRequests.append((thaiText: thaiText, partnerLanguage: partnerLanguage))
            return state.phoneticHandler
        }
        if let handler { return await handler(thaiText, partnerLanguage) }
        return ""
    }

    func fetchSavedVoices() async throws -> SavedVoicesResponseDTO {
        let snapshot = lock.withLockUnchecked { state -> (SavedVoicesResponseDTO, Error?) in
            state.savedVoicesFetchCount += 1
            return (state.savedVoicesResponse, state.savedVoicesError)
        }
        if let error = snapshot.1 { throw error }
        return snapshot.0
    }

    func enrollSavedVoice(_ request: EnrollVoiceRequestDTO) async throws -> EnrollVoiceResponseDTO {
        let snapshot = lock.withLockUnchecked { state -> (EnrollVoiceResponseDTO?, Error?) in
            state.enrollVoiceRequests.append(request)
            return (state.enrollVoiceResponse, state.savedVoicesError)
        }
        if let error = snapshot.1 { throw error }
        if let response = snapshot.0 { return response }
        let record = SavedVoiceRecordDTO(
            slot: request.slot,
            voiceId: "voice-\(request.slot.rawValue)",
            name: request.name ?? "Saved Voice",
            createdAt: "2026-12-23T00:00:00Z"
        )
        let voices: SavedVoicesStateDTO
        switch request.slot {
        case .partner:
            voices = SavedVoicesStateDTO(partner: record)
        case .th:
            voices = SavedVoicesStateDTO(th: record)
        }
        return EnrollVoiceResponseDTO(voice: record, voices: voices)
    }

    func deleteSavedVoice(slot: SavedVoiceSlot) async throws -> DeleteVoiceResponseDTO {
        let snapshot = lock.withLockUnchecked { state -> (DeleteVoiceResponseDTO?, Error?) in
            state.deletedVoiceSlots.append(slot)
            return (state.deleteVoiceResponse, state.savedVoicesError)
        }
        if let error = snapshot.1 { throw error }
        return snapshot.0 ?? DeleteVoiceResponseDTO(deleted: true, voices: SavedVoicesStateDTO())
    }

    func createWalkieRoom(deviceId: String, displayName: String, roomName: String, lang: LanguageCode, uiLocale: LanguageCode, gender: SpeakerGender, tone: ToneRegister, partnerLanguage: PartnerLanguage) async throws -> WalkieRoomResponseDTO {
        WalkieRoomResponseDTO(room: WalkieRoom(roomCode: "KH7M4P", name: "Room", creatorUid: deviceId), slot: .creator)
    }
    func joinWalkieRoom(roomCode: String, deviceId: String, memberToken: String?, displayName: String, lang: LanguageCode, uiLocale: LanguageCode, gender: SpeakerGender) async throws -> WalkieRoomResponseDTO {
        WalkieRoomResponseDTO(room: WalkieRoom(roomCode: roomCode, name: "Room", creatorUid: deviceId), slot: .partner)
    }
    func updateWalkieRoom(roomCode: String, memberToken: String, name: String?, tone: ToneRegister?, partnerLanguage: PartnerLanguage?) async throws -> WalkieRoom {
        WalkieRoom(roomCode: roomCode, name: name ?? "Room", creatorUid: "u1")
    }
    func updateWalkieMember(roomCode: String, memberToken: String, displayName: String?, lang: LanguageCode?, uiLocale: LanguageCode?, gender: SpeakerGender?, status: WalkieMemberStatus?, voiceAutoPlay: Bool?) async throws -> WalkieRoomMember {
        WalkieRoomMember(slot: .creator, uid: "u1", deviceId: "d1", displayName: displayName ?? "You")
    }
    func postWalkieMessage(roomCode: String, memberToken: String, senderName: String, sourceLang: LanguageCode, targetLang: LanguageCode, originalText: String, translatedText: String, phonetic: String, tone: ToneRegister, inputMode: String, id: String?) async throws -> WalkieMessage {
        WalkieMessage(id: id ?? "msg-1", senderUid: "u1", senderSlot: .creator, senderName: senderName, sourceLang: sourceLang, targetLang: targetLang, originalText: originalText, translatedText: translatedText)
    }
    func correctWalkieMessage(roomCode: String, messageId: String, memberToken: String, originalText: String, translatedText: String, phonetic: String) async throws -> WalkieMessage {
        WalkieMessage(id: messageId, senderUid: "u1", senderSlot: .creator, senderName: "You", sourceLang: .en, targetLang: .th, originalText: originalText, translatedText: translatedText)
    }
    func clearWalkieMessages(roomCode: String, memberToken: String) async throws {}
}

private final class FakeLiveWebSocket: LiveWebSocketProviding, @unchecked Sendable {
    private struct State {
        var onFrame: (@Sendable (ServerLiveFrame) -> Void)?
        var onBinaryAudio: (@Sendable (LiveBinaryTtsFrame) -> Void)?
        var onRttMeasured: (@Sendable (Double) -> Void)?
        var onDisconnected: (@Sendable (String?) -> Void)?
        var onReconnecting: (@Sendable (Int) -> Void)?
        var onRecoveryStateChange: (@Sendable (WebSocketRecoverySnapshot) -> Void)?
        var recoverySnapshot = WebSocketRecoverySnapshot(phase: .idle)
        var optionsProvider: (@Sendable () -> LiveSessionStartOptions?)?
        var connectedOptions: [LiveSessionStartOptions] = []
        var updatedOptions: [LiveSessionStartOptions] = []
        var sentFrames: [ClientLiveFrame] = []
        var forceReconnectCount: Int = 0
        var forceReconnectReasons: [LiveReconnectReason] = []
        var probeLivenessCount: Int = 0
        var reconnectNowIfWaitingCount: Int = 0
        var emitLifecycleRecoverySnapshots: Bool = false
        var currentSessionId: String? = nil
        var socketAttemptID: UInt64 = 0
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var onFrame: (@Sendable (ServerLiveFrame) -> Void)? {
        get { lock.withLockUnchecked { $0.onFrame } }
        set { lock.withLockUnchecked { $0.onFrame = newValue } }
    }
    var onBinaryAudio: (@Sendable (LiveBinaryTtsFrame) -> Void)? {
        get { lock.withLockUnchecked { $0.onBinaryAudio } }
        set { lock.withLockUnchecked { $0.onBinaryAudio = newValue } }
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

    var connectedOptions: [LiveSessionStartOptions] { lock.withLockUnchecked { $0.connectedOptions } }
    var updatedOptions: [LiveSessionStartOptions] { lock.withLockUnchecked { $0.updatedOptions } }
    var sentFrames: [ClientLiveFrame] { lock.withLockUnchecked { $0.sentFrames } }
    var forceReconnectCount: Int { lock.withLockUnchecked { $0.forceReconnectCount } }
    var forceReconnectReasons: [LiveReconnectReason] { lock.withLockUnchecked { $0.forceReconnectReasons } }
    var probeLivenessCount: Int { lock.withLockUnchecked { $0.probeLivenessCount } }
    var reconnectNowIfWaitingCount: Int { lock.withLockUnchecked { $0.reconnectNowIfWaitingCount } }
    var emitLifecycleRecoverySnapshots: Bool {
        get { lock.withLockUnchecked { $0.emitLifecycleRecoverySnapshots } }
        set { lock.withLockUnchecked { $0.emitLifecycleRecoverySnapshots = newValue } }
    }
    var currentSessionId: String? {
        get { lock.withLockUnchecked { $0.currentSessionId } }
        set { lock.withLockUnchecked { $0.currentSessionId = newValue } }
    }
    var currentSocketAttemptID: UInt64 {
        get { lock.withLockUnchecked { $0.socketAttemptID } }
        set { lock.withLockUnchecked { $0.socketAttemptID = newValue } }
    }

    func setRecoverySnapshot(_ snapshot: WebSocketRecoverySnapshot) {
        lock.withLockUnchecked { $0.recoverySnapshot = snapshot }
    }

    func emitRecoverySnapshot(_ snapshot: WebSocketRecoverySnapshot) {
        let callback = lock.withLockUnchecked { state -> (@Sendable (WebSocketRecoverySnapshot) -> Void)? in
            state.recoverySnapshot = snapshot
            return state.onRecoveryStateChange
        }
        callback?(snapshot)
    }

    func currentRecoverySnapshot() -> WebSocketRecoverySnapshot {
        lock.withLockUnchecked { $0.recoverySnapshot }
    }

    func connect(options: LiveSessionStartOptions) {
        let cb = lock.withLockUnchecked { state -> (@Sendable (WebSocketRecoverySnapshot) -> Void)? in
            state.connectedOptions.append(options)
            guard state.emitLifecycleRecoverySnapshots else { return nil }
            state.recoverySnapshot = WebSocketRecoverySnapshot(phase: .connecting, attempt: 0)
            return state.onRecoveryStateChange
        }
        cb?(WebSocketRecoverySnapshot(phase: .connecting, attempt: 0))
    }
    func disconnect() {
        let cb = lock.withLockUnchecked { state -> (@Sendable (WebSocketRecoverySnapshot) -> Void)? in
            guard state.emitLifecycleRecoverySnapshots else { return nil }
            state.recoverySnapshot = WebSocketRecoverySnapshot(phase: .idle, attempt: 0)
            return state.onRecoveryStateChange
        }
        cb?(WebSocketRecoverySnapshot(phase: .idle, attempt: 0))
    }
    func updateOptions(_ options: LiveSessionStartOptions) {
        lock.withLockUnchecked { $0.updatedOptions.append(options) }
    }
    func reconnectNowIfWaiting() {
        lock.withLockUnchecked { $0.reconnectNowIfWaitingCount += 1 }
    }
    func forceReconnect() {
        lock.withLockUnchecked { $0.forceReconnectCount += 1 }
    }
    func forceReconnect(reason: LiveReconnectReason) {
        lock.withLockUnchecked {
            $0.forceReconnectCount += 1
            $0.forceReconnectReasons.append(reason)
        }
    }
    func probeLiveness() {
        lock.withLockUnchecked { $0.probeLivenessCount += 1 }
    }
    func send(_ frame: ClientLiveFrame) {
        lock.withLockUnchecked { $0.sentFrames.append(frame) }
    }
}

private struct RecordedPCM16Enqueue: Equatable {
    let turnId: Int
    let pcmByteCount: Int
    let bus: AudioOutputBus
}

private final class FakeLiveAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    private struct State {
        var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
        var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
        var onEngineError: (@Sendable (String) -> Void)?
        var onMutedSpeechDetected: (@Sendable () -> Void)?
        var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?
        var stateChangeListener: (@Sendable () -> Void)?
        var manualWavBase64: String? = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA="
        var playedWavCount: Int = 0
        var stopAllCount: Int = 0
        var startCaptureCount: Int = 0
        var isMuted: Bool = false
        var voiceProcessingActive: Bool = true
        var capturing: Bool = true
        var configs: [AudioCaptureConfig] = []
        var enqueuedPCM16: [RecordedPCM16Enqueue] = []
        var enqueueBase64Count: Int = 0
        var stopCaptureCount: Int = 0
        var modelRespondingTrueCount: Int = 0
        var modelRespondingTurnIds: [Int] = []
        var noteModelProgressCount: Int = 0
        var flushPlaybackCount: Int = 0
        var cancelLivePlaybackTurnIds: [Int] = []
        var notifyTurnCompletedTurnIds: [Int] = []
        var notifyTurnCompletedCount: Int = 0
        var clearCapturedTurnAudioCount: Int = 0
        var hasPendingLivePlayback: Bool = false
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)? {
        get { lock.withLockUnchecked { $0.onCaptureFrame } }
        set { lock.withLockUnchecked { $0.onCaptureFrame = newValue } }
    }
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)? {
        get { lock.withLockUnchecked { $0.onPlaybackStateChanged } }
        set { lock.withLockUnchecked { $0.onPlaybackStateChanged = newValue } }
    }
    var onEngineError: (@Sendable (String) -> Void)? {
        get { lock.withLockUnchecked { $0.onEngineError } }
        set { lock.withLockUnchecked { $0.onEngineError = newValue } }
    }
    var onMutedSpeechDetected: (@Sendable () -> Void)? {
        get { lock.withLockUnchecked { $0.onMutedSpeechDetected } }
        set { lock.withLockUnchecked { $0.onMutedSpeechDetected = newValue } }
    }
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? {
        get { lock.withLockUnchecked { $0.onAmbientNoisyChanged } }
        set { lock.withLockUnchecked { $0.onAmbientNoisyChanged = newValue } }
    }
    var isVoiceProcessingActive: Bool { lock.withLockUnchecked { $0.voiceProcessingActive } }
    var isCapturing: Bool { lock.withLockUnchecked { $0.capturing } }
    var isDualRouteChannelMapApplied: Bool { false }

    var playedWavCount: Int { lock.withLockUnchecked { $0.playedWavCount } }
    var stopAllCount: Int { lock.withLockUnchecked { $0.stopAllCount } }
    var startCaptureCount: Int { lock.withLockUnchecked { $0.startCaptureCount } }
    var isMuted: Bool { lock.withLockUnchecked { $0.isMuted } }
    var configs: [AudioCaptureConfig] { lock.withLockUnchecked { $0.configs } }
    var lastConfig: AudioCaptureConfig? { configs.last }
    var enqueuedPCM16: [RecordedPCM16Enqueue] { lock.withLockUnchecked { $0.enqueuedPCM16 } }
    var enqueueBase64Count: Int { lock.withLockUnchecked { $0.enqueueBase64Count } }
    var stopCaptureCount: Int { lock.withLockUnchecked { $0.stopCaptureCount } }
    var modelRespondingTrueCount: Int { lock.withLockUnchecked { $0.modelRespondingTrueCount } }
    var modelRespondingTurnIds: [Int] { lock.withLockUnchecked { $0.modelRespondingTurnIds } }
    var noteModelProgressCount: Int { lock.withLockUnchecked { $0.noteModelProgressCount } }
    var flushPlaybackCount: Int { lock.withLockUnchecked { $0.flushPlaybackCount } }
    var cancelLivePlaybackTurnIds: [Int] { lock.withLockUnchecked { $0.cancelLivePlaybackTurnIds } }
    var notifyTurnCompletedTurnIds: [Int] { lock.withLockUnchecked { $0.notifyTurnCompletedTurnIds } }
    var notifyTurnCompletedCount: Int { lock.withLockUnchecked { $0.notifyTurnCompletedCount } }
    var clearCapturedTurnAudioCount: Int { lock.withLockUnchecked { $0.clearCapturedTurnAudioCount } }
    var hasPendingLivePlayback: Bool { lock.withLockUnchecked { $0.hasPendingLivePlayback } }

    func setManualWavBase64(_ value: String?) {
        lock.withLockUnchecked { $0.manualWavBase64 = value }
    }

    func setVoiceProcessingActive(_ value: Bool) {
        lock.withLockUnchecked { $0.voiceProcessingActive = value }
    }

    func setHasPendingLivePlayback(_ value: Bool) {
        lock.withLockUnchecked { $0.hasPendingLivePlayback = value }
    }

    func setCapturing(_ value: Bool) {
        lock.withLockUnchecked { $0.capturing = value }
    }

    func updateConfig(_ config: AudioCaptureConfig) {
        lock.withLockUnchecked { $0.configs.append(config) }
    }
    func setMuted(_ muted: Bool) { lock.withLockUnchecked { $0.isMuted = muted } }
    func setStateChangeListener(_ listener: (@Sendable () -> Void)?) {
        lock.withLockUnchecked { $0.stateChangeListener = listener }
    }
    func emitStateChangeForTesting() {
        let listener = lock.withLockUnchecked { $0.stateChangeListener }
        listener?()
    }
    func setModelResponding(_ responding: Bool) {
        if responding {
            lock.withLockUnchecked { $0.modelRespondingTrueCount += 1 }
        }
    }
    func setModelResponding(_ responding: Bool, turnId: Int) {
        if responding {
            lock.withLockUnchecked {
                $0.modelRespondingTrueCount += 1
                $0.modelRespondingTurnIds.append(turnId)
            }
        }
    }
    func noteModelProgress() { lock.withLockUnchecked { $0.noteModelProgressCount += 1 } }
    func setForcedHold(ms: Double) {}
    func notifyTurnCompleted() {
        lock.withLockUnchecked { $0.notifyTurnCompletedCount += 1 }
    }
    func notifyTurnCompleted(turnId: Int) {
        lock.withLockUnchecked { $0.notifyTurnCompletedTurnIds.append(turnId) }
    }
    func hasRecentSpeechActivity(windowMs: Double) -> Bool { false }
    func clearManualCaptureBuffer() {}
    func exportManualCaptureWavBase64() -> String? { lock.withLockUnchecked { $0.manualWavBase64 } }
    func stopCaptureAndExportManualWavBase64() async -> String? { lock.withLockUnchecked { $0.manualWavBase64 } }
    func takeCapturedTurnPCM24k(turnId: Int) -> Data? { nil }
    func startCapture(clearManualBuffer: Bool) {
        lock.withLockUnchecked { $0.startCaptureCount += 1 }
    }
    func stopCapture() {
        lock.withLockUnchecked { $0.stopCaptureCount += 1 }
    }
    func stopAll() { lock.withLockUnchecked { $0.stopAllCount += 1 } }
    func startMicModeProbe() async throws {}
    func stopMicModeProbe() {}
    func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {
        lock.withLockUnchecked { $0.enqueueBase64Count += 1 }
    }
    func enqueueLivePCM24k(pcm16LE: Data, turnId: Int, bus: AudioOutputBus) {
        lock.withLockUnchecked {
            $0.enqueuedPCM16.append(
                RecordedPCM16Enqueue(turnId: turnId, pcmByteCount: pcm16LE.count, bus: bus)
            )
        }
    }
    func flushLivePlayback() { lock.withLockUnchecked { $0.flushPlaybackCount += 1 } }
    func cancelLivePlayback(turnId: Int) {
        lock.withLockUnchecked { $0.cancelLivePlaybackTurnIds.append(turnId) }
    }
    func clearCapturedTurnAudio() { lock.withLockUnchecked { $0.clearCapturedTurnAudioCount += 1 } }
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?) {
        lock.withLockUnchecked { $0.playedWavCount += 1 }
        onComplete?()
    }
    func stopReplay() {}
}

// MARK: - ConversationViewModel Unit Tests

@MainActor
final class ConversationViewModelTests: XCTestCase {
    @MainActor
    private struct Env {
        let vm: ConversationViewModel
        let api: FakeKhuuAPI
        let ws: FakeLiveWebSocket
        let engine: FakeLiveAudioEngine
        let route: AudioRouteController
        let keychain: KeychainStore
        let defaults: UserDefaults
        let suiteName: String
        let storageDirectory: URL

        func cleanup() {
            vm.stopLiveSession()
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storageDirectory)
        }
    }

    private func makeEnv(
        manualFallbackDelayMs: UInt64 = 12_000,
        manualHardDeadlineMs: UInt64? = nil,
        micPermissionProvider: (@Sendable () async -> Bool)? = nil
    ) -> Env {
        let suiteName = "ee.personal.khuu.tests.conv.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storageDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        let keychain = KeychainStore.inMemory(service: suiteName)
        let api = FakeKhuuAPI()
        let ws = FakeLiveWebSocket()
        let engine = FakeLiveAudioEngine()
        let route = AudioRouteController()
        // Headless CI Simulators cannot reliably activate AVAudioSession hardware.
        route.sessionActivationOverrideForTesting = { _, _ in true }

        let vm = ConversationViewModel(
            api: api,
            ws: ws,
            audioEngine: engine,
            audioRoute: route,
            persistence: LocalPersistence(defaults: defaults, storageDirectory: storageDirectory),
            keychain: keychain,
            wireAudioRouteCallbacks: false,
            manualFallbackDelayMs: manualFallbackDelayMs,
            manualHardDeadlineMs: manualHardDeadlineMs,
            micPermissionProvider: micPermissionProvider ?? { true }
        )
        vm.settings.autoPlayAudio = false
        return Env(vm: vm, api: api, ws: ws, engine: engine, route: route, keychain: keychain, defaults: defaults, suiteName: suiteName, storageDirectory: storageDirectory)
    }

    /// Bounded main-actor polling helper for async state transitions. Replaces
    /// fixed 15–50ms wall-clock sleeps so CI load cannot flake passing tests.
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

    @discardableResult
    private func assertWaitUntil(
        timeoutMs: Int = 2_000,
        pollMs: Int = 10,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ condition: () -> Bool
    ) async -> Bool {
        let met = await waitUntil(timeoutMs: timeoutMs, pollMs: pollMs, condition)
        XCTAssertTrue(met, file: file, line: line)
        return met
    }

    func testCorrectTurnReLooksUpIndexAfterAwaitAndDoesNotCrashWhenCleared() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.sendTextTurn(text: "Hello", speaker: .en)
        XCTAssertEqual(vm.turns.count, 1)
        let turnId = vm.turns[0].id

        let handlerStarted = OSAllocatedUnfairLock<Bool>(initialState: false)
        env.api.setTranslateHandler { _ in
            handlerStarted.withLockUnchecked { $0 = true }
            try? await Task.sleep(for: .milliseconds(60))
            return TranslateResponseDTO(translation: "สวัสดีครับ", phonetic: "", alternatives: [])
        }

        let correctTask = Task { @MainActor in
            await vm.correctTurn(turnId: turnId, correctedOriginal: "Hello there")
        }
        let enteredHandler = await waitUntil(timeoutMs: 1_000) {
            handlerStarted.withLockUnchecked { $0 }
        }
        XCTAssertTrue(enteredHandler, "correctTurn must enter the translation handler")
        vm.clearConversation()

        let result = await correctTask.value
        XCTAssertFalse(result)
        XCTAssertTrue(vm.turns.isEmpty)
    }

    func testAutoLiveLifecycleInterruptionAndDiagnosticsReset() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.liveState, .connecting)

        // Connectivity returning forces a fresh socket (covers half-open sockets after offline).
        vm.handleNetworkBecameOnline()
        XCTAssertEqual(env.ws.forceReconnectCount, 1)

        env.ws.onFrame?(readyFrame())
        let becameListening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(becameListening, "ready frame must transition to .listening")
        XCTAssertEqual(vm.diagnostics.sessionModel, "soniox-helium")
        XCTAssertTrue(vm.diagnostics.isFullDuplex)

        // Interruption began -> visibly muted; ended with shouldResume=false -> stays visibly muted
        vm.handleAudioInterruption(began: true, shouldResume: false)
        XCTAssertTrue(vm.isMicMuted)
        XCTAssertEqual(vm.liveState, .muted)

        vm.handleAudioInterruption(began: false, shouldResume: false)
        XCTAssertTrue(vm.isMicMuted)
        XCTAssertEqual(vm.liveState, .muted)

        vm.stopLiveSession()
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertNil(vm.diagnostics.sessionModel)
        XCTAssertFalse(vm.diagnostics.isFullDuplex)
        XCTAssertGreaterThan(env.engine.stopAllCount, 0)
    }

    func testManualTurnDoesNotPrematurelySubmitOnWSDisconnectWhileSpeakingAndSubmitsOnceOnFinish() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(vm.liveState, .speaking)

        // WS disconnects while user is STILL speaking — must NOT prematurely call REST or stop recording
        env.ws.onDisconnected?("Socket closed")
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(vm.liveState, .speaking)
        XCTAssertEqual(env.api.voiceTurnCallCount, 0)

        // Now user finishes speaking -> submits full WAV via REST fallback exactly once
        vm.finishManualTurn()
        let submitted = await waitUntil { env.api.voiceTurnCallCount == 1 }
        XCTAssertTrue(submitted, "finishManualTurn must submit via REST fallback")
        XCTAssertEqual(vm.turns.count, 1)
        XCTAssertEqual(vm.turns[0].translatedText, "สวัสดี")
    }

    func testReplayTurnGuardsAgainstStaleResponseAndScopesCacheKeyByGender() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            tone: .couple
        )

        let ttsStarted = OSAllocatedUnfairLock<Bool>(initialState: false)
        env.api.setTTSHandler { _ in
            ttsStarted.withLockUnchecked { $0 = true }
            try? await Task.sleep(for: .milliseconds(60))
            return Data([0x52, 0x49, 0x46, 0x46])
        }

        // Start replay and immediately cancel before TTS fetch returns -> must NOT play stale audio
        let replayTask = Task { @MainActor in
            await vm.replayTurn(turn, slow: false)
        }
        let enteredTts = await waitUntil(timeoutMs: 1_000) {
            ttsStarted.withLockUnchecked { $0 }
        }
        XCTAssertTrue(enteredTts, "replayTurn must start the TTS request")
        vm.stopReplay()
        await replayTask.value
        XCTAssertEqual(env.engine.playedWavCount, 0)

        // Now replay with male voice -> caches under male gender
        env.api.setTTSHandler { _ in Data([0x52, 0x49, 0x46, 0x46]) }
        vm.settings.enSpeakerGender = .male
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.engine.playedWavCount, 1)
        let requestsAfterMale = env.api.ttsRequests.count

        // Replaying with SAME gender hits cache (no extra API call)
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, requestsAfterMale)

        // Switching gender MUST miss cache and fetch with the new gender
        vm.settings.enSpeakerGender = .female
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, requestsAfterMale + 1)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceGender, .female)
    }

    func testReadyFrameDerivesSttBackendDiagnosticsFromSessionModelString() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "gemini-transcribe-live-1+gemini-live-1", liveModel: .geminiLive1, liveTts: nil, sttRegion: nil))
        let parsedFirst = await waitUntil {
            vm.diagnostics.sttBackend == "gemini-transcribe-live-1"
        }
        XCTAssertTrue(parsedFirst, "ready model prefix must derive STT backend")
        XCTAssertNil(vm.diagnostics.sttRegion)

        env.ws.onFrame?(readyFrame(model: "gemini-live-duplex-1", liveModel: .geminiLiveDuplex1, liveTts: nil, sttRegion: nil))
        let clearedStt = await waitUntil { vm.diagnostics.sttBackend == nil }
        XCTAssertTrue(clearedStt, "duplex ready must clear stale STT backend")

        // Explicit ready.liveStt wins over a stale/default Soniox model prefix.
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", sttRegion: nil, liveStt: .geminiTranscribeLive1))
        let explicitStt = await waitUntil {
            vm.diagnostics.sttBackend == "gemini-transcribe-live-1"
        }
        XCTAssertTrue(explicitStt, "explicit ready.liveStt must override model prefix")
        XCTAssertEqual(vm.diagnostics.sttBackend, "gemini-transcribe-live-1")
    }

    func testStartAutoLivePassesSelectedGeminiSttAndForcesSonioxInGathering() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.capabilities = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true, anthropic: false, openrouter: false, apple: true),
            defaultModel: .sonioxGeminiPolish,
            models: [
                LiveCapabilitiesModel(
                    id: .geminiLive1,
                    provider: .gemini,
                    pipeline: .geminiLiveNative,
                    available: true,
                    supportsGathering: false,
                    supportsTtsSelection: false,
                    supportsSttSelection: true
                )
            ],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: [LiveCapabilitiesTtsBackend(id: .sonioxTtsRtV2, provider: "soniox", available: true)],
            defaultStt: .geminiTranscribeLive1,
            sttBackends: [
                LiveCapabilitiesSttBackend(id: .sonioxSttRtV6, provider: "soniox", available: true, supportsDiarization: true, supportsConfidence: true),
                LiveCapabilitiesSttBackend(id: .geminiTranscribeLive1, provider: "gemini", available: true, supportsDiarization: false, supportsConfidence: false)
            ]
        )
        vm.settings.liveModel = .geminiLive1
        vm.settings.liveStt = .geminiTranscribeLive1
        await vm.startAutoLive()
        XCTAssertEqual(env.ws.connectedOptions.last?.liveStt, .geminiTranscribeLive1)

        vm.stopLiveSession()
        vm.settings.gatheringMode = true
        vm.settings.liveModel = .gemini4Helium
        await vm.startAutoLive()
        XCTAssertEqual(env.ws.connectedOptions.last?.liveStt, .sonioxSttRtV6)
        XCTAssertEqual(env.ws.connectedOptions.last?.gatheringMode, true)
        // Saved non-Gathering preference is preserved.
        XCTAssertEqual(vm.settings.liveStt, .geminiTranscribeLive1)
    }

    func testGatheringAutoLiveWithVoiceOffSendsTextOnlyStartOptions() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.settings.gatheringMode = true
        vm.settings.autoPlayAudio = false
        await vm.startAutoLive()

        XCTAssertEqual(env.ws.connectedOptions.last?.gatheringMode, true)
        XCTAssertEqual(env.ws.connectedOptions.last?.textOnly, true)
    }

    func testGatheringToggleVoiceOutputFlushesAndSendsVoiceOutputWithoutReconnect() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.settings.gatheringMode = true
        vm.settings.autoPlayAudio = true
        vm.persistSettings()
        await vm.startAutoLive()
        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
        let reconnectCountBefore = env.ws.forceReconnectCount
        let flushCountBefore = env.engine.flushPlaybackCount

        vm.toggleVoiceOutput()
        XCTAssertFalse(vm.settings.autoPlayAudio)
        XCTAssertEqual(env.engine.flushPlaybackCount, flushCountBefore + 1)

        vm.toggleVoiceOutput()
        XCTAssertTrue(vm.settings.autoPlayAudio)
        XCTAssertEqual(env.engine.flushPlaybackCount, flushCountBefore + 1)
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
        XCTAssertEqual(env.ws.forceReconnectCount, reconnectCountBefore)

        let mutedFrames: [Bool] = env.ws.sentFrames.compactMap { frame in
            if case .voiceOutputUpdate(let muted) = frame { return muted }
            return nil
        }
        XCTAssertEqual(mutedFrames, [true, false])
    }

    func testPersistDevSettingsDisabledClearsServerOverridesAndGatheringPreservesTwoPersonModel() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.settings.liveModel = .geminiLive1
        vm.setGatheringMode(true)
        // User's 2-person model is preserved in settings while Gathering connects with an LLM translator!
        XCTAssertEqual(vm.settings.liveModel, .geminiLive1)
        await vm.startAutoLive()
        XCTAssertEqual(env.ws.connectedOptions.last?.liveModel, .sonioxGeminiPolish)

        // Disabling devSettings while live sends explicit devConfigUpdate(nil) -> {"devConfig":{}}
        vm.devSettings.enabled = false
        vm.persistDevSettings()
        let sentDevClear = env.ws.sentFrames.contains { frame in
            if case .devConfigUpdate(let cfg) = frame {
                return cfg == nil
            }
            return false
        }
        XCTAssertTrue(sentDevClear)
    }

    func testGuardrailQuarantinesHttpNuanceHallucinationWithoutCommitOrTTS() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        env.api.setTranslateHandler { _ in
            TranslateResponseDTO(
                translation: "ไม่เป็นไรนะ — This phrase carries a warm Thai nuance that softens the refusal.",
                phonetic: "",
                alternatives: [],
                detectedSourceLang: .en,
                targetLang: .th
            )
        }

        await vm.sendTextTurn(text: "Never mind, it's totally fine", speaker: .en)

        XCTAssertTrue(vm.turns.isEmpty)
        XCTAssertEqual(vm.diagnostics.guardrailRejectCount, 1)
        XCTAssertEqual(vm.diagnostics.lastGuardrailReason, TranslationGuardrailReason.lengthRatio.rawValue)
        XCTAssertEqual(env.engine.playedWavCount, 0)
        XCTAssertNotNil(vm.errorMessage)
    }

    func testVolatileOutputDebouncedAndGuardrailEventReconciled() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "gemini-live-translate", liveModel: .geminiLiveTranslate, liveTts: .sonioxTtsRtV2, engine: "gemini_live_translate", engineSubMode: "expressive_s2s"))
        let readyParsed = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(readyParsed, "ready must enter .listening")
        env.ws.onFrame?(inputTranscriptFrame(text: "Hello"))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        await Task.yield()
        XCTAssertTrue(
            (vm.activeTurns.first?.volatileTailText ?? "").isEmpty,
            "Speculative tail must debounce before UI flush"
        )
        let flushedVolatile = await waitUntil {
            vm.activeTurns.first?.volatileTailText == "สวัสดี"
        }
        XCTAssertTrue(flushedVolatile, "Speculative tail must flush after debounce")
        XCTAssertEqual(vm.activeTurns.first?.committedText, "")
        XCTAssertEqual(vm.activeTurns.first?.volatileTailText, "สวัสดี")

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        let committedTurn = await waitUntil { vm.turns.count == 1 }
        XCTAssertTrue(committedTurn, "turnComplete must commit the turn")
        XCTAssertEqual(vm.turns.first?.translatedText, "สวัสดี")
        XCTAssertEqual(vm.turns.first?.turnSeq, 1)

        // Duplicate turn_seq/turnComplete on reconnect must not duplicate the committed turn.
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        await Task.yield()
        XCTAssertEqual(vm.turns.count, 1)

        env.ws.onFrame?(.guardrailEvent(
            turnId: 2,
            reason: "meta_commentary",
            detail: "meta phrase: nuance",
            action: "fallback",
            targetLang: .th,
            atMs: 100
        ))
        let guardrailHandled = await waitUntil { vm.diagnostics.guardrailRejectCount == 1 }
        XCTAssertTrue(guardrailHandled, "guardrailEvent must update diagnostics")
        XCTAssertEqual(vm.diagnostics.guardrailRejectCount, 1)
        XCTAssertEqual(vm.diagnostics.lastGuardrailReason, "meta_commentary")
    }

    func testAppIntentLaunchCoordinatorAndQuickTranslateGenderResolution() {
        let coord = AppIntentLaunchCoordinator.shared
        let prevHandler = coord.onAction
        defer {
            coord.onAction = prevHandler
            _ = coord.consumeQueuedAction()
        }

        coord.onAction = nil
        coord.trigger(.startGathering)
        XCTAssertEqual(coord.consumeQueuedAction(), .startGathering)
        XCTAssertNil(coord.consumeQueuedAction())

        var settings = UserSettings()
        settings.enSpeakerGender = .male
        settings.thSpeakerGender = .female
        XCTAssertEqual(
            QuickTranslateTextIntent.resolvedSpeakerGender(phrase: "สวัสดี", sourceLang: nil, settings: settings),
            .female
        )
        XCTAssertEqual(
            QuickTranslateTextIntent.resolvedSpeakerGender(phrase: "Good morning", sourceLang: nil, settings: settings),
            .male
        )
        XCTAssertEqual(
            QuickTranslateTextIntent.resolvedSpeakerGender(phrase: "123", sourceLang: .th, settings: settings),
            .female
        )
    }

    func testIdleListeningDoesNotTriggerStreamStallWhileActiveTranslatingStallClearsOnFrame() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening, "ready must enter .listening")
        XCTAssertEqual(vm.liveState, .listening)

        let nowMs = Date().timeIntervalSince1970 * 1000
        // Even 20 seconds into quiet idle listening, the stream must NEVER be marked stalled.
        vm.evaluateStreamWatchdog(nowMs: nowMs + 20_000)
        XCTAssertFalse(vm.isStreamStalled)
        XCTAssertFalse(vm.diagnostics.isStreamStalled)

        // When a turn begins translating, stall clock starts at that moment (not from 20s ago).
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        let translating = await waitUntil { vm.liveState == .translating }
        XCTAssertTrue(translating, "outputTranscript must enter .translating")
        XCTAssertEqual(vm.liveState, .translating)

        let turnStartMs = Date().timeIntervalSince1970 * 1000
        vm.evaluateStreamWatchdog(nowMs: turnStartMs)
        vm.evaluateStreamWatchdog(nowMs: turnStartMs + 3_500)
        XCTAssertFalse(vm.isStreamStalled)

        // Genuine mid-turn stall beyond threshold flips isStreamStalled = true.
        vm.evaluateStreamWatchdog(nowMs: turnStartMs + ConversationViewModel.streamStallThresholdMs + 500)
        XCTAssertTrue(vm.isStreamStalled)
        XCTAssertTrue(vm.diagnostics.isStreamStalled)

        // Pong only proves socket liveness; it must NOT mask an upstream translation stall.
        env.ws.onFrame?(.pong)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(vm.isStreamStalled)
        XCTAssertTrue(vm.diagnostics.isStreamStalled)

        // A genuine translation-progress frame clears the stall flag immediately.
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดีครับ"))
        let clearedStall = await waitUntil { !vm.isStreamStalled && !vm.diagnostics.isStreamStalled }
        XCTAssertTrue(clearedStall, "genuine progress frame must clear stream stall")
        XCTAssertFalse(vm.isStreamStalled)
        XCTAssertFalse(vm.diagnostics.isStreamStalled)
    }

    func testRecoverySnapshotClearsWedgedConnectingStateAndStalledFlags() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.liveState, .connecting)

        vm.isStreamStalled = true
        var diagnostics = vm.diagnostics
        diagnostics.isStreamStalled = true
        diagnostics.reconnectAttempts = 3
        vm.diagnostics = diagnostics

        // Reconnecting snapshot keeps transient connecting state intact.
        env.ws.emitRecoverySnapshot(
            WebSocketRecoverySnapshot(phase: .reconnecting, attempt: 2, maxAttempts: 5)
        )
        let sawReconnecting = await waitUntil {
            vm.sessionConnection.lastRecoveryPhase == .reconnecting
        }
        XCTAssertTrue(sawReconnecting, "reconnecting snapshot must be recorded")
        XCTAssertEqual(vm.liveState, .connecting)
        XCTAssertTrue(vm.isStreamStalled)
        XCTAssertEqual(vm.sessionConnection.lastRecoveryPhase, .reconnecting)

        // Terminal exhaustion clears stalled/reconnect spinner state and wedged connecting.
        env.ws.emitRecoverySnapshot(
            WebSocketRecoverySnapshot(
                phase: .degraded,
                attempt: 5,
                maxAttempts: 5,
                message: "Connection lost. Unable to reconnect."
            )
        )
        let degradedCleared = await waitUntil {
            vm.liveState == .idle && !vm.isStreamStalled && !vm.diagnostics.isStreamStalled
        }
        XCTAssertTrue(degradedCleared, "degraded snapshot must clear wedged connecting/stalled state")
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertFalse(vm.isStreamStalled)
        XCTAssertFalse(vm.diagnostics.isStreamStalled)
        XCTAssertEqual(vm.diagnostics.reconnectAttempts, 0)
        XCTAssertEqual(vm.sessionConnection.lastRecoveryPhase, .degraded)
        XCTAssertEqual(
            vm.sessionConnection.lastRecoveryMessage,
            "Connection lost. Unable to reconnect."
        )

        // Disconnect after the snapshot still tears down the active session with the reason.
        env.ws.onDisconnected?("Connection lost. Unable to reconnect.")
        let tornDown = await waitUntil {
            vm.liveMode == nil && vm.errorMessage == "Connection lost. Unable to reconnect."
        }
        XCTAssertTrue(tornDown, "disconnect must tear down the active session with the reason")
        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(vm.errorMessage, "Connection lost. Unable to reconnect.")
    }

    func testSocketLivenessWatchdogForcesReconnectOnlyWhenRecoveryPhaseConnected() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        let before = env.ws.forceReconnectCount
        let nowMs = Date().timeIntervalSince1970 * 1000

        // Default fake snapshot is idle: never force reconnect while not negotiated/connected.
        vm.evaluateStreamWatchdog(nowMs: nowMs + 120_000)
        XCTAssertEqual(env.ws.forceReconnectCount, before)

        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(phase: .connected))
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        let readyParsed = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(readyParsed, "ready must enter .listening")
        XCTAssertEqual(vm.liveState, .listening)

        let readyMs = Date().timeIntervalSince1970 * 1000
        vm.evaluateStreamWatchdog(nowMs: readyMs + 36_000)
        XCTAssertGreaterThan(env.ws.forceReconnectCount, before)

        // A fresh valid inbound frame refreshes socket liveness again.
        let afterForce = env.ws.forceReconnectCount
        env.ws.onFrame?(.pong)
        await Task.yield()
        await Task.yield()
        let pongMs = Date().timeIntervalSince1970 * 1000
        vm.evaluateStreamWatchdog(nowMs: pongMs + 1_000)
        XCTAssertEqual(env.ws.forceReconnectCount, afterForce)
    }

    func testStartOptionsBinaryAudioFollowsDevSettingDefaultingEnabled() throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        let defaultOptions = vm.sessionConnection.buildSessionStartOptions(
            direction: .auto,
            turnMode: "auto"
        )
        XCTAssertTrue(defaultOptions.binaryAudioEnabled)
        let defaultURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: defaultOptions
            )
        )
        XCTAssertTrue((defaultURL.query ?? "").contains("binaryAudio=1"))

        vm.devSettings.enabled = true
        vm.devSettings.client.binaryAudioEnabled = false
        let disabledOptions = vm.sessionConnection.buildSessionStartOptions(
            direction: .auto,
            turnMode: "auto"
        )
        XCTAssertFalse(disabledOptions.binaryAudioEnabled)
        let disabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: disabledOptions
            )
        )
        XCTAssertFalse((disabledURL.query ?? "").contains("binaryAudio="))

        // Disabling dev settings falls back to the enabled-by-default production behavior.
        vm.devSettings.enabled = false
        let reenabled = vm.sessionConnection.buildSessionStartOptions(
            direction: .auto,
            turnMode: "auto"
        )
        XCTAssertTrue(reenabled.binaryAudioEnabled)
    }

    private func readyFrame(
        model: String = "soniox-helium",
        liveModel: LiveModelId? = .gemini4Helium,
        liveTts: LiveTtsBackend? = .gemini38Tts,
        sttRegion: String? = "eu",
        engine: String? = nil,
        engineSubMode: String? = nil,
        appliedDevConfig: ServerDevConfig? = nil,
        liveStt: LiveSttBackend? = nil
    ) -> ServerLiveFrame {
        .ready(
            model: model,
            liveModel: liveModel,
            liveTts: liveTts,
            sttRegion: sttRegion,
            engine: engine,
            engineSubMode: engineSubMode,
            appliedDevConfig: appliedDevConfig,
            liveStt: liveStt
        )
    }

    private func outputTranscriptFrame(
        text: String,
        turnId: Int = 1,
        sourceLang: LanguageCode? = .en,
        targetLang: LanguageCode? = .th,
        turnSeq: Int? = 1,
        segmentId: String? = "seg-1",
        replaceText: String? = nil
    ) -> ServerLiveFrame {
        .outputTranscript(
            text: text,
            turnId: turnId,
            sourceLang: sourceLang,
            targetLang: targetLang,
            turnSeq: turnSeq,
            segmentId: segmentId,
            replaceText: replaceText
        )
    }

    private func inputTranscriptFrame(
        text: String,
        turnId: Int = 1,
        sourceLang: LanguageCode? = .en,
        targetLang: LanguageCode? = .th,
        provisional: Bool = false,
        avgConfidence: Double? = nil,
        uncertainSpans: [UncertainSpan]? = nil,
        speakingRateWpm: Double? = nil,
        echoFiltered: Bool = false,
        speakerId: String? = nil,
        speakerLabel: String? = nil,
        speakerColorIndex: Int? = nil,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus? = nil,
        turnSeq: Int? = 1,
        segmentId: String? = "seg-1"
    ) -> ServerLiveFrame {
        .inputTranscript(
            text: text,
            turnId: turnId,
            sourceLang: sourceLang,
            targetLang: targetLang,
            provisional: provisional,
            avgConfidence: avgConfidence,
            uncertainSpans: uncertainSpans,
            speakingRateWpm: speakingRateWpm,
            echoFiltered: echoFiltered,
            speakerId: speakerId,
            speakerLabel: speakerLabel,
            speakerColorIndex: speakerColorIndex,
            speakerVoiceStatus: speakerVoiceStatus,
            turnSeq: turnSeq,
            segmentId: segmentId
        )
    }

    private func turnCompleteFrame(
        empty: Bool = false,
        turnId: Int,
        sourceLang: LanguageCode? = .en,
        targetLang: LanguageCode? = .th,
        echoFiltered: Bool = false,
        avgConfidence: Double? = nil,
        uncertainSpans: [UncertainSpan]? = nil,
        speakingRateWpm: Double? = nil,
        speakerId: String? = nil,
        speakerLabel: String? = nil,
        speakerColorIndex: Int? = nil,
        speakerVoiceStatus: GatheringSpeakerVoiceStatus? = nil,
        telemetry: LiveTurnTelemetry? = nil,
        turnSeq: Int? = nil,
        segmentId: String? = nil
    ) -> ServerLiveFrame {
        .turnComplete(
            empty: empty,
            turnId: turnId,
            sourceLang: sourceLang,
            targetLang: targetLang,
            echoFiltered: echoFiltered,
            avgConfidence: avgConfidence,
            uncertainSpans: uncertainSpans,
            speakingRateWpm: speakingRateWpm,
            speakerId: speakerId,
            speakerLabel: speakerLabel,
            speakerColorIndex: speakerColorIndex,
            speakerVoiceStatus: speakerVoiceStatus,
            telemetry: telemetry,
            turnSeq: turnSeq,
            segmentId: segmentId
        )
    }

    private func makeCaptureEvent(
        frames: [String] = [],
        sampleRate: Int = 16_000,
        frameRms: Double = 0.1,
        noiseFloor: Double = 0.003,
        gateOpen: Bool = true,
        shielded: Bool = false,
        shieldReason: EchoShieldReason = .open,
        peak: Float = 0.3,
        clippedSamples: Int = 0,
        clippingRatio: Double = 0,
        levelNormalized: Double = 0.4,
        speechConfidence: Double = 0.9,
        rejectedNoiseConfidence: Double = 0.05,
        isAmbientNoisy: Bool = false,
        shouldUpdateUI: Bool = false,
        framesPCM16: [Data] = [],
        isActiveSpeech: Bool? = nil
    ) -> CaptureFrameEvent {
        CaptureFrameEvent(
            framesBase64: frames,
            sampleRate: sampleRate,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            gateOpen: gateOpen,
            shielded: shielded,
            shieldReason: shieldReason,
            peak: peak,
            clippedSamples: clippedSamples,
            clippingRatio: clippingRatio,
            levelNormalized: levelNormalized,
            speechConfidence: speechConfidence,
            rejectedNoiseConfidence: rejectedNoiseConfidence,
            isAmbientNoisy: isAmbientNoisy,
            shouldUpdateUI: shouldUpdateUI,
            framesPCM16: framesPCM16,
            isActiveSpeech: isActiveSpeech
        )
    }

    func testPreReadyManualSpeechDrainsCoalescedFramesAfterActivityStart() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")

        // 250 x 20ms = 5s of pre-ready speech (160,000 bytes) exceeds the client's 8-frame window.
        let frameData = Data(repeating: 0x11, count: 640)
        let frameBase64 = frameData.base64EncodedString()
        for _ in 0..<250 {
            env.engine.onCaptureFrame?(makeCaptureEvent(frames: [frameBase64]))
        }
        XCTAssertFalse(env.ws.sentFrames.contains { frame in
            if case .audio = frame { return true }
            return false
        }, "Pre-ready speech must be buffered until .ready")

        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(20))

        let frames = env.ws.sentFrames
        guard case .activityStart? = frames.first else {
            return XCTFail("Expected activityStart before drained pre-ready audio")
        }
        var audioChunkCount = 0
        var totalBytes = 0
        for frame in frames.dropFirst() {
            if case .audio(let b64) = frame {
                let data = Data(base64Encoded: b64) ?? Data()
                XCTAssertLessThanOrEqual(data.count, 6400)
                XCTAssertEqual(data.count % 2, 0)
                totalBytes += data.count
                audioChunkCount += 1
            }
        }
        XCTAssertEqual(totalBytes, 250 * 640)
        XCTAssertGreaterThan(audioChunkCount, 0)
        XCTAssertLessThanOrEqual(audioChunkCount, 25)
    }

    func testManualTurnCompleteKeepsBufferedLivePlaybackAliveUntilFinished() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startManualTurn(for: .en)
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", engine: "soniox_gemini_polish", engineSubMode: "register_polished"))
        let readyParsed = await waitUntil { vm.diagnostics.sessionModel != nil }
        XCTAssertTrue(readyParsed, "manual ready must be processed")
        env.ws.onFrame?(outputTranscriptFrame(text: "Hello"))
        let sawOutput = await waitUntil {
            env.engine.noteModelProgressCount > 0 || env.engine.modelRespondingTrueCount > 0
        }
        XCTAssertTrue(sawOutput, "outputTranscript must be processed by the view model")
        let pcm = Data(repeating: 0x22, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        let queuedAudio = await waitUntil { env.engine.enqueuedPCM16.count == 1 }
        XCTAssertTrue(queuedAudio, "audio frame must enqueue live playback")
        // Mirror real LiveAudioEngine.hasPendingLivePlayback while TTS sits buffered before playing.
        env.engine.setHasPendingLivePlayback(true)
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        let idleAfterComplete = await waitUntil { vm.liveState == .idle }
        XCTAssertTrue(idleAfterComplete, "turnComplete must transition to idle")

        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(env.engine.stopAllCount, 0, "Queued live TTS must not be torn down on turnComplete")

        env.engine.setHasPendingLivePlayback(false)
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 0
        ))
        let stoppedAfterPlayback = await waitUntil { env.engine.stopAllCount == 1 }
        XCTAssertTrue(stoppedAfterPlayback, "playback end must release queued live session")
        XCTAssertEqual(env.engine.stopAllCount, 1)
    }

    func testCancelledMicPermissionAwaitNeverStartsCovertCapture() async {
        let gate = OSAllocatedUnfairLock<CheckedContinuation<Bool, Never>?>(initialState: nil)
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                gate.withLock { $0 = continuation }
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        let startTask = Task { @MainActor in
            await vm.startManualTurn(for: .en)
        }
        let permissionPending = await waitUntil(timeoutMs: 2_000) {
            gate.withLock { $0 != nil }
        }
        XCTAssertTrue(permissionPending, "startManualTurn must await mic permission")
        vm.stopLiveSession()
        gate.withLock { continuation in
            continuation?.resume(returning: true)
            continuation = nil
        }
        await startTask.value
        let settledIdle = await waitUntil {
            vm.liveMode == nil && vm.liveState == .idle
        }
        XCTAssertTrue(settledIdle, "cancelled permission start must settle idle")

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
    }

    func testManualFallbackCancellationPreservesLiveSessionAndBufferedTTS() async {
        let env = makeEnv(manualFallbackDelayMs: 20)
        defer { env.cleanup() }
        let vm = env.vm

        env.api.setVoiceTurnHandler { _ in
            try await Task.sleep(for: .milliseconds(200))
            return VoiceTurnResponseDTO(
                transcript: "Hello",
                translation: "สวัสดี",
                phonetic: "",
                alternatives: [],
                detectedSourceLang: .en,
                targetLang: .th
            )
        }

        await vm.startManualTurn(for: .en)
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", engine: "soniox_gemini_polish", engineSubMode: "register_polished"))
        let readyParsed = await waitUntil { vm.diagnostics.sessionModel != nil }
        XCTAssertTrue(readyParsed, "manual ready must be processed")
        vm.finishManualTurn()
        let fallbackStarted = await waitUntil { env.api.voiceTurnCallCount == 1 }
        XCTAssertTrue(fallbackStarted, "manual fallback must start after its delay")
        XCTAssertEqual(env.api.voiceTurnCallCount, 1)
        XCTAssertEqual(vm.liveMode, "manual")

        // A late WS output frame cancels the REST fallback; its CancellationError must
        // not tear down the live session or its buffered TTS.
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        let outputHandled = await waitUntil {
            vm.liveMode == "manual" && env.engine.stopAllCount == 0
        }
        XCTAssertTrue(outputHandled, "late output must not tear down manual live session")
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(env.engine.stopAllCount, 0)

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        let committed = await waitUntil { vm.turns.last?.translatedText == "สวัสดี" }
        XCTAssertTrue(committed, "turnComplete must commit the translated turn")
        XCTAssertEqual(vm.turns.last?.translatedText, "สวัสดี")
    }

    func testManualPartialOutputWithoutTurnCompleteStillHitsHardDeadline() async {
        let env = makeEnv(manualFallbackDelayMs: 80, manualHardDeadlineMs: 180)
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", engine: "soniox_gemini_polish", engineSubMode: "register_polished"))
        let readyParsed = await waitUntil { vm.diagnostics.sessionModel != nil }
        XCTAssertTrue(readyParsed, "manual ready must be processed")
        vm.finishManualTurn()
        let sentActivityEnd = await waitUntil {
            env.ws.sentFrames.contains {
                if case .activityEnd = $0 { return true }
                return false
            }
        }
        XCTAssertTrue(sentActivityEnd, "finishManualTurn must send activityEnd before streaming partial output")

        // Partial output arrives before the fallback timer fires, suppressing REST fallback,
        // but without incoming audio/TTS playback or turnComplete. It must still hit the hard deadline.
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        let hitHardDeadline = await waitUntil(timeoutMs: 2_000) {
            vm.liveMode == nil && vm.liveState == .idle && vm.errorMessage != nil
        }
        XCTAssertTrue(hitHardDeadline, "partial output without turnComplete must hit hard deadline")

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertNotNil(vm.errorMessage)
    }

    func testApplyCapabilitiesDoesNotClearAuthOrErrorState() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.handleUnauthorized()
        XCTAssertTrue(vm.authUnauthorized)

        let caps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true, anthropic: false),
            defaultModel: .sonioxDirect,
            models: [
                LiveCapabilitiesModel(
                    id: .sonioxDirect,
                    provider: .soniox,
                    pipeline: .sonioxDirect,
                    available: true,
                    supportsGathering: false,
                    supportsTtsSelection: true
                ),
            ],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: [
                LiveCapabilitiesTtsBackend(id: .sonioxTtsRtV2, provider: "soniox", available: true),
            ]
        )
        vm.applyCapabilities(caps)
        XCTAssertTrue(vm.authUnauthorized)
    }

    func testStreamingVolatileCaptionsFlushPeriodicallyBeforeTurnComplete() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "gemini-live-translate", liveModel: .geminiLiveTranslate, liveTts: .sonioxTtsRtV2, engine: "gemini_live_translate", engineSubMode: "expressive_s2s"))
        try? await Task.sleep(for: .milliseconds(20))
        for token in ["Hel", "lo ", "wor", "ld"] {
            env.ws.onFrame?(outputTranscriptFrame(text: token))
            try? await Task.sleep(for: .milliseconds(30))
        }
        let flushedFullTail = await waitUntil {
            vm.activeTurns.first?.volatileTailText == "Hello world"
        }
        XCTAssertTrue(flushedFullTail, "periodic volatile flush must deliver full speculative tail")
        XCTAssertEqual(vm.activeTurns.first?.volatileTailText, "Hello world")
        XCTAssertEqual(vm.turns.count, 0)
    }

    func testCrossModeReturnToFaceToFaceRestoresGatheringScreen() {
        let container = AppContainer()
        container.conversationVM.settings.gatheringMode = true
        container.openWalkieMode()
        XCTAssertEqual(container.screenMode, .walkie)
        container.returnToFaceToFace()
        XCTAssertEqual(container.screenMode, .gathering)
        XCTAssertTrue(container.conversationVM.settings.gatheringMode)
    }

    func testEstonianPartnerOfflineFallbackSurfacesLocalizedEnThNotice() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.settings.partnerLanguage = .et
        vm.settings.liveModel = .appleOffline
        await vm.startManualTurn(for: .th)
        XCTAssertNil(vm.liveMode)
        let notice = PaneCopy.make(pane: vm.panesSwapped ? .et : .th, partner: .et).offlineEnThOnlyNotice
        XCTAssertEqual(vm.errorMessage, notice)
    }

    func testApplyCapabilitiesFallsBackWhenSelectedModelMissingFromOlderServer() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.settings.liveModel = .sonioxStsV6
        vm.settings.liveTts = .sonioxTtsRtV2

        let olderServerCaps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true, anthropic: false),
            defaultModel: .sonioxDirect,
            models: [
                LiveCapabilitiesModel(
                    id: .sonioxDirect,
                    provider: .soniox,
                    pipeline: .sonioxDirect,
                    available: true,
                    supportsGathering: false,
                    supportsTtsSelection: true
                ),
                LiveCapabilitiesModel(
                    id: .gemini4Helium,
                    provider: .gemini,
                    pipeline: .llmTts,
                    available: true,
                    supportsGathering: true,
                    supportsTtsSelection: true
                ),
            ],
            defaultTts: .sonioxTtsRtV2,
            ttsBackends: [
                LiveCapabilitiesTtsBackend(id: .sonioxTtsRtV2, provider: "soniox", available: true),
            ]
        )

        vm.applyCapabilities(olderServerCaps)
        // Capability fallback is session-scoped: the user's persisted choice is preserved
        // across transient provider outages instead of being permanently overwritten.
        XCTAssertEqual(vm.settings.liveModel, .sonioxStsV6)
        XCTAssertEqual(vm.settings.liveTts, .sonioxTtsRtV2)
        let options = vm.sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto")
        XCTAssertEqual(options.liveModel, .sonioxDirect)
        XCTAssertEqual(options.liveTts, .sonioxTtsRtV2)
    }

    func testEffectiveModelDrivesSimultaneousSpeechWhenRequestedModelMissing() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.liveModel = .sonioxStsV6
        vm.settings.simultaneousSpeech = true
        vm.settings.autoPlayAudio = true
        let caps = LiveCapabilities(
            providers: LiveCapabilitiesProviders(soniox: true, gemini: true, anthropic: false),
            defaultModel: .gemini4Helium,
            models: [
                LiveCapabilitiesModel(
                    id: .gemini4Helium,
                    provider: .gemini,
                    pipeline: .llmTts,
                    available: true,
                    supportsGathering: true,
                    supportsTtsSelection: true
                ),
            ],
            defaultTts: .gemini38Tts,
            ttsBackends: [
                LiveCapabilitiesTtsBackend(id: .gemini38Tts, provider: "gemini", available: true),
            ]
        )
        vm.applyCapabilities(caps)
        vm.syncAudioConfig()
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, false)
        let options = vm.sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto")
        XCTAssertEqual(options.liveModel, .gemini4Helium)
        XCTAssertEqual(options.simultaneousSpeech, false)
    }

    func testFinishManualTurnWithMissingWavStopsSessionAndSurfacesError() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(vm.liveState, .speaking)

        env.engine.setManualWavBase64(nil)
        vm.finishManualTurn()
        let stoppedWithError = await waitUntil {
            vm.liveMode == nil && vm.liveState == .idle && vm.errorMessage != nil
        }
        XCTAssertTrue(stoppedWithError, "missing WAV must stop the manual session with an error")

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertNotNil(vm.errorMessage)
    }

    func testSendTextTurnReturnsFalseAndDoesNotAppendOnFailure() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        env.api.setTranslateHandler { _ in
            throw KhuuAPIError.transport("offline")
        }
        let succeeded = await vm.sendTextTurn(text: "Keep this draft", speaker: .en)
        XCTAssertFalse(succeeded)
        XCTAssertTrue(vm.turns.isEmpty)
        XCTAssertNotNil(vm.errorMessage)
    }

    func testSendTextUnauthorizedTriggersAuthRecoveryHook() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        let flagged = OSAllocatedUnfairLock(initialState: false)
        vm.onUnauthorized = { flagged.withLock { $0 = true } }

        env.api.setTranslateHandler { _ in
            throw KhuuAPIError.unauthorized("token rejected")
        }
        let succeeded = await vm.sendTextTurn(text: "Hello", speaker: .en)
        XCTAssertFalse(succeeded)
        XCTAssertTrue(vm.authUnauthorized)
        XCTAssertTrue(flagged.withLock { $0 })
    }

    func testStartAutoLiveAbortsCleanlyWhenAudioSessionInactive() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.route.sessionActivationOverrideForTesting = { _, _ in false }

        await vm.startAutoLive()

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertNotNil(vm.errorMessage)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
        XCTAssertTrue(env.ws.connectedOptions.isEmpty)
    }

    private func memoryUpdateSimultaneousValues(in frames: [ClientLiveFrame]) -> [Bool] {
        frames.compactMap { frame in
            if case .memoryUpdate(_, _, _, _, let simultaneousSpeech) = frame {
                return simultaneousSpeech
            }
            return nil
        }
    }

    private func ambientUpdateOutputIsolatedValues(in frames: [ClientLiveFrame]) -> [Bool] {
        frames.compactMap { frame in
            if case .ambientUpdate(_, _, let outputIsolated) = frame {
                return outputIsolated
            }
            return nil
        }
    }

    private func ambientUpdateAecValues(in frames: [ClientLiveFrame]) -> [Bool] {
        frames.compactMap { frame in
            if case .ambientUpdate(_, let aecActive, _) = frame {
                return aecActive
            }
            return nil
        }
    }

    func testSimultaneousSpeechMidSessionToggleSendsMemoryUpdateWithoutReconnect() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        vm.settings.liveModel = .sonioxStsV6
        vm.settings.liveTts = .sonioxTtsRtV2
        vm.settings.liveStt = .sonioxSttRtV6
        vm.persistSettings()

        await vm.startAutoLive()
        XCTAssertEqual(env.ws.connectedOptions.last?.simultaneousSpeech, false)
        XCTAssertEqual(env.ws.forceReconnectCount, 0)

        vm.settings.simultaneousSpeech = true
        vm.persistSettings()

        XCTAssertEqual(env.ws.forceReconnectCount, 0, "Toggling Simultaneous Speech must hot-apply without reconnect")
        XCTAssertEqual(memoryUpdateSimultaneousValues(in: env.ws.sentFrames), [true])
        XCTAssertEqual(env.ws.updatedOptions.last?.simultaneousSpeech, true)
        XCTAssertTrue(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, true)

        vm.settings.simultaneousSpeech = false
        vm.persistSettings()

        XCTAssertEqual(env.ws.forceReconnectCount, 0)
        XCTAssertEqual(memoryUpdateSimultaneousValues(in: env.ws.sentFrames), [true, false])
        XCTAssertFalse(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, false)
    }

    func testSharedAirPodsAndHeadsetStayFullDuplexAndSimultaneousWithVpioBypassed() async {
        for profile in [KhuuAudioProfile.sharedAirPods, .headsetEarbuds] {
            let env = makeEnv()
            env.engine.setVoiceProcessingActive(false)
            let vm = env.vm
            vm.settings.autoPlayAudio = true
            vm.settings.liveModel = .sonioxStsV6
            vm.settings.liveTts = .sonioxTtsRtV2
            vm.settings.simultaneousSpeech = true

            vm.applyAudioProfile(profile)
            await vm.startAutoLive()
            XCTAssertEqual(env.route.effectiveProfile, profile)
            env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
            try? await Task.sleep(for: .milliseconds(30))

            XCTAssertFalse(vm.diagnostics.aecActive, "VPIO is bypassed on \(profile.rawValue)")
            XCTAssertTrue(vm.diagnostics.isFullDuplex, "\(profile.rawValue) must stay full-duplex without VPIO")
            XCTAssertTrue(vm.diagnostics.simultaneousActive, "\(profile.rawValue) must support simultaneous speech")
            guard let cfg = env.engine.lastConfig else {
                XCTFail("Expected audio config for \(profile.rawValue)")
                env.cleanup()
                continue
            }
            XCTAssertTrue(cfg.headsetOutputIsolated)
            XCTAssertTrue(cfg.fullDuplex)
            XCTAssertTrue(cfg.simultaneousSpeech)
            // No active earbud-buffer precondition: modelResponding can flip true before PCM arrives.
            XCTAssertTrue(
                LiveAudioEngine.isEarbudOnlyPlaybackMode(
                    config: cfg,
                    activeSpeakerAudibleBuffers: 0,
                    activeEarbudBuffers: 0
                )
            )
            env.cleanup()
        }

        var speakerCfg = AudioCaptureConfig()
        speakerCfg.headsetOutputIsolated = false
        XCTAssertFalse(
            LiveAudioEngine.isEarbudOnlyPlaybackMode(
                config: speakerCfg,
                activeSpeakerAudibleBuffers: 0,
                activeEarbudBuffers: 0
            )
        )
        var dualRouteCfg = AudioCaptureConfig()
        dualRouteCfg.dualRouteSplitActive = true
        XCTAssertTrue(
            LiveAudioEngine.isEarbudOnlyPlaybackMode(
                config: dualRouteCfg,
                activeSpeakerAudibleBuffers: 0,
                activeEarbudBuffers: 0
            )
        )
        XCTAssertFalse(
            LiveAudioEngine.isEarbudOnlyPlaybackMode(
                config: dualRouteCfg,
                activeSpeakerAudibleBuffers: 1,
                activeEarbudBuffers: 1
            )
        )
    }

    func testEchoLeakHealthStepsDownSimultaneousAndRouteChangeRecovers() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        vm.settings.liveModel = .sonioxStsV6
        vm.settings.liveTts = .sonioxTtsRtV2
        vm.settings.simultaneousSpeech = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(vm.diagnostics.isFullDuplex)
        XCTAssertTrue(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, true)

        env.ws.onFrame?(.health(LiveHealthEvent(code: .echoLeak, severity: "warn", message: "echo leak")))
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertFalse(vm.diagnostics.isFullDuplex)
        XCTAssertFalse(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, false)

        // A non-isolated route change clears the full-duplex latch but keeps the server-aligned
        // 45 s simultaneous cooldown active until it expires.
        vm.handleAudioRouteDidChange()
        XCTAssertTrue(vm.diagnostics.isFullDuplex)
        XCTAssertFalse(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, false)

        // Switching to Shared AirPods marks ambient updates as output-isolated and
        // immediately clears the simultaneous cooldown (server clears on outputIsolated=true).
        vm.settings.partnerLanguage = .en
        env.route.setPreferredProfile(.sharedAirPods)
        vm.handleAudioRouteDidChange()
        XCTAssertTrue(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, true)
        let lastAmbientOutputIsolated = ambientUpdateOutputIsolatedValues(in: env.ws.sentFrames).last
        XCTAssertEqual(lastAmbientOutputIsolated, Optional(true))
        XCTAssertEqual(env.engine.lastConfig?.headsetOutputIsolated, true)
    }

    func testLiveStartOptionsAndWebSocketURLSerializeSimultaneousSpeech() throws {
        let simultaneousOptions = LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .en,
            turnMode: "auto",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            tone: .couple,
            enSpeakerGender: .male,
            thSpeakerGender: .female,
            enSpeakerName: "You",
            thSpeakerName: "Partner",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .everyday,
            sessionGlossary: "",
            pausePacing: .normal,
            simultaneousSpeech: true
        )
        let url = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: simultaneousOptions
            )
        )
        XCTAssertTrue((url.query ?? "").contains("simultaneous=1"))

        let defaultOptions = LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .en,
            turnMode: "auto",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            tone: .couple,
            enSpeakerGender: .male,
            thSpeakerGender: .female,
            enSpeakerName: "You",
            thSpeakerName: "Partner",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .everyday,
            sessionGlossary: "",
            pausePacing: .normal
        )
        let defaultURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(
                baseURLString: "https://khuu.test",
                options: defaultOptions
            )
        )
        XCTAssertFalse((defaultURL.query ?? "").contains("simultaneous="))
    }

    func testPaneCopyProvidesSimultaneousSpeechCopyForAllLocales() {
        let en = PaneCopy.make(pane: .en, partner: .en).liveSettings
        let et = PaneCopy.make(pane: .et, partner: .et).liveSettings
        let th = PaneCopy.make(pane: .th, partner: .en).liveSettings
        XCTAssertEqual(en.simultaneousSpeechLabel, "Simultaneous Speech")
        XCTAssertEqual(et.simultaneousSpeechLabel, "Sünkroonkõne")
        XCTAssertEqual(th.simultaneousSpeechLabel, "พูดแปลพร้อมผู้พูด")
        XCTAssertTrue(en.simultaneousSpeechHint.contains("Soniox"))
        XCTAssertTrue(et.simultaneousSpeechHint.contains("Soniox"))
        XCTAssertTrue(th.simultaneousSpeechHint.contains("Soniox"))
        XCTAssertFalse(en.simultaneousSonioxOnlyNotice.isEmpty)
        XCTAssertFalse(et.simultaneousSonioxOnlyNotice.isEmpty)
        XCTAssertFalse(th.simultaneousSonioxOnlyNotice.isEmpty)
    }

    func testOutputTranscriptPreservesSpeakingStateWhileMicGateRemainsOpen() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        vm.settings.liveModel = .sonioxStsV6
        vm.settings.liveTts = .sonioxTtsRtV2
        vm.settings.simultaneousSpeech = true
        vm.persistSettings()

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "simultaneous"))
        let readyParsed = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(readyParsed, "ready must enter .listening")

        let frameBase64 = Data(repeating: 0x11, count: 640).base64EncodedString()
        func sendGateFrame(open: Bool) {
            env.engine.onCaptureFrame?(makeCaptureEvent(frames: [frameBase64], gateOpen: open, shouldUpdateUI: true))
        }

        sendGateFrame(open: true)
        let openedSpeaking = await waitUntil { vm.liveState == .speaking }
        XCTAssertTrue(openedSpeaking, "open mic gate must enter .speaking")
        XCTAssertEqual(vm.liveState, .speaking)

        // Simultaneous mid-utterance output must not drop the active speaker's .speaking state.
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnSeq: 57, segmentId: "seg-57"))
        await Task.yield()
        XCTAssertEqual(vm.liveState, .speaking)

        // Closing the mic gate with parted output transitions to .translating.
        sendGateFrame(open: false)
        let closedTranslating = await waitUntil { vm.liveState == .translating }
        XCTAssertTrue(closedTranslating, "closing mic gate with parted output must enter .translating")
        XCTAssertEqual(vm.liveState, .translating)
    }

    func testTurnCompleteSendsTerminalPlaybackProgressWhenClauseAlreadyDrained() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "simultaneous"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        let pcm = Data(repeating: 0x22, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(20))

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 20,
            hardwareTailMs: 120
        ))
        try? await Task.sleep(for: .milliseconds(20))
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        try? await Task.sleep(for: .milliseconds(20))

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        let sentTerminalProgress = await waitUntil {
            env.ws.sentFrames.contains { frame in
                if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                    return turnId == 1 && audioEnded
                }
                return false
            }
        }
        XCTAssertTrue(sentTerminalProgress, "turnComplete must send terminal audioEnded playback progress")

        let endedForTurn = env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                return turnId == 1 && audioEnded
            }
            return false
        }
        XCTAssertTrue(endedForTurn, "turnComplete must emit terminal audioEnded progress after drained clause")
    }

    func testAudioMeterStoreThresholdsAndReset() {
        let meter = AudioMeterStore()
        XCTAssertEqual(meter.audioLevel, 0)

        meter.update(level: 0.5)
        XCTAssertEqual(meter.audioLevel, 0.5, accuracy: 0.0001)
        // Jitter below the 0.012 epsilon must not churn observers.
        meter.update(level: 0.505)
        XCTAssertEqual(meter.audioLevel, 0.5, accuracy: 0.0001)
        meter.update(level: 0.52)
        XCTAssertEqual(meter.audioLevel, 0.52, accuracy: 0.0001)
        meter.update(level: .nan)
        XCTAssertEqual(meter.audioLevel, 0)

        meter.updateVoiceDetected(true)
        XCTAssertTrue(meter.isVoiceDetected)
        meter.reset()
        XCTAssertEqual(meter.audioLevel, 0)
        XCTAssertFalse(meter.isVoiceDetected)
    }

    func testStoreFacadeForwardsSessionTranscriptAndAudioState() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.audioMeter.update(level: 0.4)
        vm.audioMeter.updateVoiceDetected(true)
        XCTAssertEqual(vm.audioLevel, 0.4, accuracy: 0.0001)
        XCTAssertTrue(vm.isVoiceDetected)
        XCTAssertEqual(vm.sessionConnection.liveState, vm.liveState)
        XCTAssertEqual(vm.transcriptStage.turns, vm.turns)

        await vm.startAutoLive()
        XCTAssertEqual(vm.sessionConnection.liveMode, "auto")
        XCTAssertEqual(vm.sessionConnection.liveState, .connecting)
        vm.sessionConnection.updateLiveState(.listening)
        XCTAssertEqual(vm.liveState, .listening)
        vm.stopLiveSession()
        XCTAssertEqual(vm.sessionConnection.liveState, .idle)

        await vm.sendTextTurn(text: "Hello", speaker: .en)
        XCTAssertEqual(vm.transcriptStage.turns.count, vm.turns.count)
        XCTAssertEqual(vm.transcriptStage.turns.count, 1)
    }

    func testSurfaceSyncCoordinatorSnapshotAndHistoryCache() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.sendTextTurn(text: "Hello", speaker: .en)
        let snapshot = vm.currentCarPlaySnapshot()
        XCTAssertEqual(snapshot, vm.surfaceSync.currentSnapshot())
        XCTAssertEqual(vm.surfaceSync.carPlayHistoryTurns(), vm.transcriptStage.turns)
        vm.retryLiveActivityStartIfNeeded()
    }

    // MARK: - Sprint 3 Issue 1: Inbound audio fast path & gate

    func testInboundAudioFastPathEnqueuesRawPCMAndPreservesProgress() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        let firstReady = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(firstReady, "first ready must enter .listening")

        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0) })
        let base64 = pcm.base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: base64, turnId: 7, targetLang: .th))
        env.ws.onFrame?(.audio(base64Pcm24k: base64, turnId: 7, targetLang: nil))
        let enqueuedBoth = await waitUntil {
            env.engine.enqueuedPCM16.count == 2 && vm.activePlaybackTargetLang == .th
        }
        XCTAssertTrue(enqueuedBoth, "both inbound audio frames must enqueue raw PCM and track target language")

        XCTAssertEqual(env.engine.enqueuedPCM16.count, 2)
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [7, 7])
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.pcmByteCount), [640, 640])
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.bus), [.defaultBus, .defaultBus])
        XCTAssertEqual(env.engine.enqueueBase64Count, 0, "Eligible .audio chunks must not round-trip through base64 enqueue")
        XCTAssertGreaterThanOrEqual(env.engine.modelRespondingTrueCount, 2)
        XCTAssertEqual(vm.activePlaybackTargetLang, .th)
    }

    func testInboundAudioFastPathGateBlocksAfterBargeInAndInterruption() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))

        let pcm = Data(repeating: 0x11, count: 320)
        let base64 = pcm.base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: base64, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1])

        // Barge-in for turn 1 closes the gate synchronously in receive order.
        env.ws.onFrame?(.bargeIn(turnId: 1, sourceLang: .en, text: nil))
        env.ws.onFrame?(.audio(base64Pcm24k: base64, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.count, 1, "Audio after barge-in for the same turn must not enqueue")
        XCTAssertEqual(env.engine.enqueueBase64Count, 0, "Blocked audio must not fall back to MainActor enqueue either")

        // A fresh turn still fast-enqueues in order.
        env.ws.onFrame?(outputTranscriptFrame(text: "Hi", turnId: 2, turnSeq: 2, segmentId: "s2"))
        env.ws.onFrame?(.audio(base64Pcm24k: base64, turnId: 2, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1, 2])

        // Interruption closes the gate before later chunks arrive.
        vm.handleAudioInterruption(began: true, shouldResume: false)
        env.ws.onFrame?(.audio(base64Pcm24k: base64, turnId: 3, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1, 2])
        XCTAssertEqual(env.engine.enqueueBase64Count, 0)
    }

    // MARK: - Sprint 3 Issue 2: Immediate manual fallback on dead/dropped WS

    func testManualFinishWithDeadSocketSnapshotSkipsGraceDelayAndFallsBackImmediately() async {
        let env = makeEnv(manualFallbackDelayMs: 5_000)
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", engine: "soniox_gemini_polish"))
        let readyParsed = await waitUntil { vm.diagnostics.sessionModel != nil }
        XCTAssertTrue(readyParsed, "manual ready frame must be processed before finishing")

        env.ws.setRecoverySnapshot(
            WebSocketRecoverySnapshot(phase: .reconnecting, attempt: 2, maxAttempts: 5)
        )
        vm.finishManualTurn()
        let fellBackImmediately = await waitUntil(timeoutMs: 1_000) {
            env.api.voiceTurnCallCount == 1
        }
        XCTAssertTrue(
            fellBackImmediately,
            "Dead socket must skip the 12 s grace sleep and fall back within 1 s"
        )
        XCTAssertEqual(env.api.voiceTurnCallCount, 1)
        XCTAssertEqual(vm.turns.last?.translatedText, "สวัสดี")
    }

    func testManualSocketDisconnectDuringWaitTriggersImmediateFallbackOnce() async {
        let env = makeEnv(manualFallbackDelayMs: 5_000)
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", engine: "soniox_gemini_polish"))
        let readyParsed = await waitUntil { vm.diagnostics.sessionModel != nil }
        XCTAssertTrue(readyParsed, "manual ready frame must be processed before finishing")

        vm.finishManualTurn()
        let sentActivityEnd = await waitUntil {
            env.ws.sentFrames.contains {
                if case .activityEnd = $0 { return true }
                return false
            }
        }
        XCTAssertTrue(sentActivityEnd, "finishManualTurn must arm pending fallback and send activityEnd before disconnect")
        XCTAssertEqual(env.api.voiceTurnCallCount, 0)
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(vm.liveState, .translating)

        env.ws.onDisconnected?("Socket dropped")
        let fellBack = await waitUntil { env.api.voiceTurnCallCount == 1 }
        XCTAssertTrue(fellBack, "socket disconnect must trigger immediate fallback")
        XCTAssertEqual(vm.turns.last?.translatedText, "สวัสดี")

        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(env.api.voiceTurnCallCount, 1, "Fallback must run exactly once after disconnect handoff")
    }

    // MARK: - Sprint 3 Issue 4: Auto Live offline pause & resume

    func testAutoLiveOfflineSnapshotPausesCaptureAndResumesOnReady() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        let listeningBeforeOffline = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listeningBeforeOffline, "ready must enter .listening before offline pause")
        XCTAssertEqual(vm.liveState, .listening)
        let stopAllBefore = env.engine.stopAllCount
        let startCaptureBefore = env.engine.startCaptureCount

        let offline = WebSocketRecoverySnapshot(
            phase: .offline,
            attempt: 5,
            maxAttempts: 5,
            message: "You're offline. Waiting for network."
        )
        env.ws.emitRecoverySnapshot(offline)
        env.ws.onDisconnected?("You're offline. Waiting for network.")
        let pausedOffline = await waitUntil { vm.liveState == .reconnecting }
        XCTAssertTrue(pausedOffline, "offline snapshot must move live session to .reconnecting")

        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.liveState, .reconnecting)
        XCTAssertTrue(vm.isAutoLiveActive)
        XCTAssertEqual(env.engine.stopAllCount, stopAllBefore, "Offline pause must not fully tear down the live session")
        XCTAssertEqual(env.engine.stopCaptureCount, 1)
        XCTAssertEqual(vm.errorMessage, "You're offline. Waiting for network.")

        let forceBefore = env.ws.forceReconnectCount
        vm.handleNetworkBecameOnline()
        XCTAssertEqual(env.ws.forceReconnectCount, forceBefore + 1)
        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(phase: .connected, attempt: 0))

        env.ws.onFrame?(readyFrame())
        let resumed = await waitUntil {
            vm.liveState == .listening && env.engine.startCaptureCount == startCaptureBefore + 1
        }
        XCTAssertTrue(resumed, "ready after reconnect must resume capture and .listening")

        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.liveState, .listening)
        XCTAssertEqual(env.engine.startCaptureCount, startCaptureBefore + 1)
        XCTAssertFalse(env.engine.isMuted)
        XCTAssertTrue(vm.isAutoLiveActive)
    }

    func testAutoLiveExplicitStopWhilePausedForOfflineTearsDown() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.emitRecoverySnapshot(
            WebSocketRecoverySnapshot(
                phase: .offline,
                attempt: 5,
                maxAttempts: 5,
                message: "You're offline. Waiting for network."
            )
        )
        env.ws.onDisconnected?("You're offline. Waiting for network.")
        let paused = await waitUntil { vm.liveState == .reconnecting }
        XCTAssertTrue(paused, "offline disconnect must enter .reconnecting")
        XCTAssertEqual(vm.liveState, .reconnecting)
        XCTAssertEqual(vm.liveMode, "auto")
        let stopAllBefore = env.engine.stopAllCount

        vm.stopLiveSession()
        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertFalse(vm.isAutoLiveActive)
        XCTAssertGreaterThan(env.engine.stopAllCount, stopAllBefore)
    }

    // MARK: - Sprint 15: Foreground liveness probe

    func testForegroundResumeProbesConnectedSocketInsteadOfReconnecting() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(phase: .connected, attempt: 0))
        let forceBefore = env.ws.forceReconnectCount
        let probeBefore = env.ws.probeLivenessCount
        let updatedBefore = env.ws.updatedOptions.count

        vm.sessionConnection.handleForegroundNetworkResume()

        XCTAssertEqual(env.ws.probeLivenessCount, probeBefore + 1)
        XCTAssertEqual(env.ws.forceReconnectCount, forceBefore)
        XCTAssertEqual(env.ws.forceReconnectReasons, [])
        XCTAssertEqual(env.ws.updatedOptions.count, updatedBefore + 1)
    }

    func testForegroundResumeForceReconnectsWhenPausedOrOffline() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(
            phase: .offline,
            attempt: 5,
            maxAttempts: 5,
            message: "You're offline. Waiting for network."
        ))
        let forceBefore = env.ws.forceReconnectCount
        let probeBefore = env.ws.probeLivenessCount

        vm.sessionConnection.handleForegroundNetworkResume()

        XCTAssertEqual(env.ws.forceReconnectCount, forceBefore + 1)
        XCTAssertEqual(env.ws.forceReconnectReasons.last, .networkChanged)
        XCTAssertEqual(env.ws.probeLivenessCount, probeBefore)
    }

    // MARK: - Capture self-healing on ready and route changes

    func testReadyRestartsStoppedAutoLiveCaptureUnlessMutedOrInterrupted() async {
        // Dead capture while Auto Live is visibly active: .ready must heal it.
        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.engine.setCapturing(false)
            let startBefore = env.engine.startCaptureCount

            env.ws.onFrame?(readyFrame())
            let listened = await waitUntil { vm.liveState == .listening }
            XCTAssertTrue(listened, ".ready must still enter .listening")
            XCTAssertEqual(
                env.engine.startCaptureCount,
                startBefore + 1,
                ".ready must restart capture when Auto Live is active and capture stopped"
            )
        }

        // Muted Auto Live must not restart capture on .ready.
        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame())
            let listened = await waitUntil { vm.liveState == .listening }
            XCTAssertTrue(listened)
            vm.setMicMuted(true)
            env.engine.setCapturing(false)
            let startBefore = env.engine.startCaptureCount

            env.ws.onFrame?(readyFrame())
            try? await Task.sleep(for: .milliseconds(30))
            XCTAssertEqual(
                env.engine.startCaptureCount,
                startBefore,
                "Muted Auto Live must not restart capture on .ready"
            )
        }

        // Interrupted Auto Live must not restart capture on .ready.
        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame())
            let listened = await waitUntil { vm.liveState == .listening }
            XCTAssertTrue(listened)
            vm.handleAudioInterruption(began: true, shouldResume: true)
            env.engine.setCapturing(false)
            let startBefore = env.engine.startCaptureCount

            env.ws.onFrame?(readyFrame())
            try? await Task.sleep(for: .milliseconds(30))
            XCTAssertEqual(
                env.engine.startCaptureCount,
                startBefore,
                "Interrupted Auto Live must not restart capture on .ready"
            )
        }
    }

    func testAudioRouteChangeRestartsStoppedAutoLiveCaptureUnlessMutedOrInterrupted() async {
        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame())
            let listened = await waitUntil { vm.liveState == .listening }
            XCTAssertTrue(listened)
            env.engine.setCapturing(false)
            let startBefore = env.engine.startCaptureCount

            vm.handleAudioRouteDidChange()
            XCTAssertEqual(
                env.engine.startCaptureCount,
                startBefore + 1,
                "Route change must restart capture when Auto Live is active and capture stopped"
            )
        }

        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame())
            let listened = await waitUntil { vm.liveState == .listening }
            XCTAssertTrue(listened)
            vm.setMicMuted(true)
            env.engine.setCapturing(false)
            let startBefore = env.engine.startCaptureCount

            vm.handleAudioRouteDidChange()
            XCTAssertEqual(
                env.engine.startCaptureCount,
                startBefore,
                "Muted Auto Live must not restart capture on route change"
            )
        }

        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame())
            let listened = await waitUntil { vm.liveState == .listening }
            XCTAssertTrue(listened)
            vm.handleAudioInterruption(began: true, shouldResume: true)
            env.engine.setCapturing(false)
            let startBefore = env.engine.startCaptureCount

            vm.handleAudioRouteDidChange()
            XCTAssertEqual(
                env.engine.startCaptureCount,
                startBefore,
                "Interrupted Auto Live must not restart capture on route change"
            )
        }
    }

    // MARK: - Sprint 3 Issue 7: Double-tap Stop Live & scheduled restart race

    func testDoubleTapToggleAutoLiveStopsWithoutImmediateRestart() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(env.ws.connectedOptions.count, 1)

        vm.toggleAutoLive() // stop
        vm.toggleAutoLive() // immediate second tap hits the 0.6 s post-stop cooldown
        try? await Task.sleep(for: .milliseconds(100))

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
    }

    func testScheduledLanguageRestartDoesNotResurrectAfterStopAdvancesGeneration() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        XCTAssertEqual(env.ws.connectedOptions.count, 1)

        vm.setPartnerLanguage(.et)
        vm.stopLiveSession()
        try? await Task.sleep(for: .milliseconds(100))

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
    }


    // MARK: - Sprint 4: First-use mic permission pending start guard

    func testHoldReleaseDuringPendingMicPermissionAbortsOrphanManualTurn() async {
        let (permissionRequests, permissionGate) = AsyncStream<CheckedContinuation<Bool, Never>>.makeStream()
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                _ = permissionGate.yield(continuation)
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        let startTask = Task { @MainActor in
            await vm.startManualTurn(for: .en)
        }
        var iterator = permissionRequests.makeAsyncIterator()
        let pending = await iterator.next()
        XCTAssertNotNil(pending)

        // User releases hold while the OS permission dialog is still pending.
        vm.finishManualTurn()
        pending?.resume(returning: true)
        await startTask.value

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
        XCTAssertTrue(env.ws.connectedOptions.isEmpty)
        XCTAssertTrue(env.ws.sentFrames.isEmpty)
    }

    func testCancelDuringPendingMicPermissionAbortsOrphanManualTurn() async {
        let (permissionRequests, permissionGate) = AsyncStream<CheckedContinuation<Bool, Never>>.makeStream()
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                _ = permissionGate.yield(continuation)
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        let startTask = Task { @MainActor in
            await vm.startManualTurn(for: .en)
        }
        var iterator = permissionRequests.makeAsyncIterator()
        let pending = await iterator.next()
        XCTAssertNotNil(pending)

        vm.cancelManualTurn()
        pending?.resume(returning: true)
        await startTask.value

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
        XCTAssertTrue(env.ws.connectedOptions.isEmpty)
    }

    func testPendingMicPermissionGrantedStartsManualTurnNormally() async {
        let (permissionRequests, permissionGate) = AsyncStream<CheckedContinuation<Bool, Never>>.makeStream()
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                _ = permissionGate.yield(continuation)
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        let startTask = Task { @MainActor in
            await vm.startManualTurn(for: .en)
        }
        var iterator = permissionRequests.makeAsyncIterator()
        let pending = await iterator.next()
        pending?.resume(returning: true)
        await startTask.value

        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(vm.liveState, .speaking)
        XCTAssertEqual(env.engine.startCaptureCount, 1)
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
    }

    // MARK: - Hotfix: Auto Live ws.disconnect() recovery snapshot race & wedged-idle guard

    func testStartAutoLiveSurvivesDisconnectRecoverySnapshotAndReceivesReady() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.ws.emitLifecycleRecoverySnapshots = true

        await vm.startAutoLive()
        // Drain queued MainActor tasks from ws.disconnect() (.idle) and ws.connect() (.connecting).
        await Task.yield()
        let connecting = await waitUntil {
            vm.liveState == .connecting && env.ws.connectedOptions.count == 1
        }
        XCTAssertTrue(connecting, "startAutoLive must settle into .connecting without wedging idle")

        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.liveState, .connecting)
        XCTAssertTrue(vm.isAutoLiveActive)
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
        XCTAssertEqual(vm.sessionConnection.lastRecoveryPhase, .connecting)

        env.ws.onFrame?(
            readyFrame(model: "soniox-stt-rt-v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, sttRegion: "global", engine: "soniox_sts_v6")
        )
        let readyAfterDisconnect = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(readyAfterDisconnect, "ready must transition to .listening after recovery snapshot race")

        XCTAssertEqual(vm.liveState, .listening)
        XCTAssertTrue(vm.isAutoLiveActive)
    }

    func testStartAutoLiveRecoversFromWedgedIdleLiveModeInsteadOfDeadlocking() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.ws.emitLifecycleRecoverySnapshots = true

        // Simulate a stale wedged state where liveMode is still set while liveState is .idle.
        vm.liveMode = "auto"
        vm.liveState = .idle
        XCTAssertFalse(vm.isAutoLiveActive)

        await vm.startAutoLive()
        await Task.yield()
        let recovered = await waitUntil { vm.liveState == .connecting && vm.isAutoLiveActive }
        XCTAssertTrue(recovered, "wedged idle liveMode must recover to .connecting")

        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.liveState, .connecting)
        XCTAssertTrue(vm.isAutoLiveActive)
        XCTAssertEqual(env.ws.connectedOptions.count, 1)
    }


    // MARK: - Sprint 5: KPT1 binary TTS downlink

    func testBinaryTtsCallbackEnqueuesRawPCMWithoutBase64AndTracksProgress() async throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening, "ready must enter .listening")
        XCTAssertEqual(vm.liveState, .listening)

        // 960 bytes @ 24 kHz = 480 samples = exactly 20 ms.
        let pcm = Data(repeating: 0x33, count: 960)
        let frame = try LiveBinaryTtsFrame(
            sampleRate: 24_000,
            turnId: 5,
            targetLang: .th,
            pcm16LE: pcm
        )
        env.ws.onBinaryAudio?(frame)
        let enqueued = await waitUntil {
            env.engine.enqueuedPCM16.count == 1 && vm.activePlaybackTargetLang == .th
        }
        XCTAssertTrue(enqueued, "binary TTS frame must enqueue raw PCM and track target language")

        XCTAssertEqual(env.engine.enqueuedPCM16.count, 1)
        XCTAssertEqual(env.engine.enqueuedPCM16.first?.turnId, 5)
        XCTAssertEqual(env.engine.enqueuedPCM16.first?.pcmByteCount, 960)
        XCTAssertEqual(env.engine.enqueuedPCM16.first?.bus, .defaultBus)
        XCTAssertEqual(env.engine.enqueueBase64Count, 0, "KPT1 must not round-trip through Base64 enqueue")
        XCTAssertFalse(env.ws.sentFrames.contains { sent in
            if case .audio = sent { return true }
            return false
        }, "KPT1 binary TTS must not emit legacy Base64 .audio frames")
        XCTAssertEqual(vm.activePlaybackTargetLang, .th)

        // Fallback path: targetLang unknown and uncached -> MainActor enqueues raw fallback (never dropped).
        let fallbackPCM = Data(repeating: 0x44, count: 640)
        let unknownLangFrame = try LiveBinaryTtsFrame(
            sampleRate: 24_000,
            turnId: 8,
            targetLang: nil,
            pcm16LE: fallbackPCM
        )
        env.ws.onBinaryAudio?(unknownLangFrame)
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(env.engine.enqueuedPCM16.count, 2)
        XCTAssertEqual(env.engine.enqueuedPCM16.last?.turnId, 8)
        XCTAssertEqual(env.engine.enqueuedPCM16.last?.pcmByteCount, 640)
        XCTAssertEqual(env.engine.enqueueBase64Count, 0)

        // Playback progress duration matches the raw 24 kHz binary byte count.
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 20,
            hardwareTailMs: 120
        ))
        try? await Task.sleep(for: .milliseconds(20))
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        try? await Task.sleep(for: .milliseconds(20))

        let progressFrames = env.ws.sentFrames.compactMap { sent -> (turnId: Int, durationMs: Int, playedMs: Int)? in
            if case .playbackProgress(let turnId, let playedMs, let durationMs, _, _, _) = sent,
               let turnId, let playedMs, let durationMs {
                return (turnId, durationMs, playedMs)
            }
            return nil
        }
        XCTAssertTrue(
            progressFrames.contains { $0.turnId == 5 && $0.durationMs == 20 },
            "Expected 20 ms duration for 960-byte KPT1 chunk, got \(progressFrames)"
        )
    }

    func testBinaryTtsRespectsBargeInAndTurnCompleteGateClosure() async throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))

        let pcm = Data(repeating: 0x11, count: 320)
        let frame1 = try LiveBinaryTtsFrame(turnId: 1, targetLang: .th, pcm16LE: pcm)
        env.ws.onBinaryAudio?(frame1)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1])

        // Barge-in closes the fast-path gate synchronously for turn 1.
        env.ws.onFrame?(.bargeIn(turnId: 1, sourceLang: .en, text: nil))
        env.ws.onBinaryAudio?(frame1)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1])

        // A fresh turn still fast-enqueues.
        let frame2 = try LiveBinaryTtsFrame(turnId: 2, targetLang: .th, pcm16LE: pcm)
        env.ws.onBinaryAudio?(frame2)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1, 2])

        // turnComplete closes the gate for turn 2 so trailing KPT1 chunks are dropped.
        env.ws.onFrame?(turnCompleteFrame(turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        env.ws.onBinaryAudio?(frame2)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.map(\.turnId), [1, 2])
    }

    func testBinaryTtsStaleEpochFrameAfterTeardownIsDropped() async throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))

        let frame = try LiveBinaryTtsFrame(
            turnId: 9,
            targetLang: .th,
            pcm16LE: Data(repeating: 0x55, count: 640)
        )
        // Yield event under the current epoch, then advance the epoch before MainActor consumes it.
        env.ws.onBinaryAudio?(frame)
        vm.stopLiveSession()
        try? await Task.sleep(for: .milliseconds(40))

        XCTAssertEqual(env.engine.enqueuedPCM16.count, 1, "Only the pre-teardown fast enqueue may run")
        XCTAssertNil(vm.activePlaybackTargetLang)
        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertFalse(env.ws.sentFrames.contains { sent in
            if case .playbackProgress = sent { return true }
            return false
        }, "Stale-epoch binary TTS must not emit playback progress")
    }

    func testStaleAudioEngineCallbacksAfterTeardownCannotClobberNewSession() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))

        let staleError = env.engine.onEngineError
        let stalePlayback = env.engine.onPlaybackStateChanged
        let staleAmbient = env.engine.onAmbientNoisyChanged
        let staleMuted = env.engine.onMutedSpeechDetected

        vm.stopLiveSession()
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        vm.errorMessage = nil
        vm.diagnostics.isAmbientNoisy = false

        staleError?("stale capture failure")
        stalePlayback?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 10,
            hardwareTailMs: 0
        ))
        staleAmbient?(true)
        staleMuted?()
        try? await Task.sleep(for: .milliseconds(40))

        XCTAssertNil(vm.errorMessage, "Stale engine error callback must not clobber the new session")
        XCTAssertFalse(vm.isPlayingLiveAudio, "Stale playback callback must not clobber the new session")
        XCTAssertFalse(vm.diagnostics.isAmbientNoisy, "Stale ambient callback must not clobber the new session")
    }


    // MARK: - Sprint 5 long-session anti-degradation

    func testEchoLeakIgnoredOnIsolatedEarbudRoutes() async {
        for profile in [KhuuAudioProfile.sharedAirPods, .headsetEarbuds] {
            let env = makeEnv()
            defer { env.cleanup() }
            env.engine.setVoiceProcessingActive(false)
            let vm = env.vm
            vm.settings.autoPlayAudio = true
            vm.settings.liveModel = .sonioxStsV6
            vm.settings.liveTts = .sonioxTtsRtV2
            vm.settings.simultaneousSpeech = true
            vm.applyAudioProfile(profile)
            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
            try? await Task.sleep(for: .milliseconds(30))
            XCTAssertTrue(vm.diagnostics.isFullDuplex, "\(profile.rawValue)")
            XCTAssertTrue(vm.diagnostics.simultaneousActive, "\(profile.rawValue)")

            env.ws.onFrame?(.health(LiveHealthEvent(
                code: .echoLeak,
                severity: "warn",
                message: "echo leak"
            )))
            try? await Task.sleep(for: .milliseconds(30))

            XCTAssertTrue(vm.diagnostics.isFullDuplex, "\(profile.rawValue) must ignore echoLeak duplex downgrade")
            XCTAssertTrue(vm.diagnostics.simultaneousActive, "\(profile.rawValue) must ignore echoLeak simultaneous hold")
            XCTAssertNil(vm.activeHealthBanner, "\(profile.rawValue) must not show echoLeak banner")
            XCTAssertEqual(vm.diagnostics.lastHealthEvent?.code, .echoLeak)
            XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, true)
        }
    }

    func testEchoLeakOnSpeakerphoneUsesBoundedCooldownAndAutoClearsBanner() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        vm.settings.liveModel = .sonioxStsV6
        vm.settings.liveTts = .sonioxTtsRtV2
        vm.settings.simultaneousSpeech = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(vm.diagnostics.isFullDuplex)
        XCTAssertTrue(vm.diagnostics.simultaneousActive)

        env.ws.onFrame?(.health(LiveHealthEvent(code: .echoLeak, severity: "warn", message: "echo leak 1")))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(vm.diagnostics.isFullDuplex)
        XCTAssertFalse(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(vm.activeHealthBanner?.code, .echoLeak)
        let timing1 = vm.sessionConnection.echoLeakTimingSnapshotForTesting()
        XCTAssertGreaterThan(timing1.cooldownRemainingMs, 3_500)
        XCTAssertLessThanOrEqual(timing1.cooldownRemainingMs, 5_000)
        XCTAssertGreaterThan(timing1.simultaneousHoldRemainingMs, 6_500)
        XCTAssertLessThanOrEqual(timing1.simultaneousHoldRemainingMs, 8_000)

        env.ws.onFrame?(.health(LiveHealthEvent(code: .echoLeak, severity: "warn", message: "echo leak 2")))
        try? await Task.sleep(for: .milliseconds(30))
        let timing2 = vm.sessionConnection.echoLeakTimingSnapshotForTesting()
        XCTAssertGreaterThan(timing2.cooldownRemainingMs, 8_500)
        XCTAssertLessThanOrEqual(timing2.cooldownRemainingMs, 10_000)
        XCTAssertLessThanOrEqual(timing2.simultaneousHoldRemainingMs, 8_000)

        env.ws.onFrame?(.health(LiveHealthEvent(code: .echoLeak, severity: "warn", message: "echo leak 3")))
        try? await Task.sleep(for: .milliseconds(30))
        let timing3 = vm.sessionConnection.echoLeakTimingSnapshotForTesting()
        XCTAssertGreaterThan(timing3.cooldownRemainingMs, 16_500)
        XCTAssertLessThanOrEqual(timing3.cooldownRemainingMs, 18_000)
        XCTAssertLessThanOrEqual(timing3.simultaneousHoldRemainingMs, 8_000)

        // Completing the bounded cooldown restores full-duplex and auto-clears the stale banner.
        vm.sessionConnection.completeEchoLeakRecoveryForTesting()
        XCTAssertNil(vm.activeHealthBanner, "Recovered echoLeak banner must auto-clear")
        XCTAssertTrue(vm.diagnostics.isFullDuplex)
        XCTAssertTrue(vm.diagnostics.simultaneousActive)
        XCTAssertEqual(env.engine.lastConfig?.simultaneousSpeech, true)
    }


    // MARK: - Sprint 6 manual turn defensive safety

    func testManualTurnEmptyTurnCompleteAfterStreamedInputRunsRestFallbackAndPreservesTurn() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts", engine: "soniox_gemini_polish"))
        let readyParsed = await waitUntil { vm.diagnostics.sessionModel != nil }
        XCTAssertTrue(readyParsed, "manual ready must be processed")
        env.ws.onFrame?(inputTranscriptFrame(text: "Where is the station?"))
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertTrue(vm.turns.isEmpty)

        // Server emitted turnComplete(empty: true) after streaming inputTranscript
        // (binary-audio activityEnd bug). Must NOT silently wipe the user's turn:
        // submit the captured WAV through the REST fallback and commit the translation.
        env.ws.onFrame?(turnCompleteFrame(empty: true, turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        let reconciled = await waitUntil {
            env.api.voiceTurnCallCount == 1 && vm.turns.count == 1
        }
        XCTAssertTrue(reconciled, "empty turnComplete must reconcile via REST fallback")

        XCTAssertEqual(env.api.voiceTurnCallCount, 1)
        XCTAssertEqual(vm.turns.count, 1)
        XCTAssertEqual(vm.turns.last?.originalText, "Hello")
        XCTAssertEqual(vm.turns.last?.translatedText, "สวัสดี")
    }


    // MARK: - Sprint 7 diagnostics churn

    func testSyncFrameDiagnosticsSkipsHudOnlyChurnWhenDevHudHiddenAndRestoresWhenVisible() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        XCTAssertFalse(vm.devSettings.enabled)
        XCTAssertFalse(vm.devSettings.showHud)

        vm.diagnostics.frameRms = 0.123
        vm.diagnostics.noiseFloor = 0.005
        vm.diagnostics.gateOpen = true
        vm.diagnostics.shieldReason = "open"
        vm.diagnostics.echoGateSuppressedMs = 42
        vm.diagnostics.isAmbientNoisy = false
        vm.diagnostics.sampleRateHz = 16_000
        vm.diagnostics.clippingRatio = 0.01
        vm.diagnostics.speechConfidence = 0.2
        vm.diagnostics.rejectedNoiseConfidence = 0.3
        vm.diagnostics.micLowWarning = false

        let event = makeCaptureEvent(sampleRate: 24_000, frameRms: 0.9, noiseFloor: 0.02, gateOpen: false, shielded: true, shieldReason: .activePlayback, peak: 0.9, clippedSamples: 100, clippingRatio: 0.5, levelNormalized: 0.9, speechConfidence: 0.1, rejectedNoiseConfidence: 0.9, isAmbientNoisy: true)

        vm.sessionConnection.syncFrameDiagnostics(event)
        XCTAssertTrue(vm.diagnostics.isAmbientNoisy)
        XCTAssertEqual(vm.diagnostics.sampleRateHz, 24_000)
        XCTAssertEqual(vm.diagnostics.frameRms, 0.123, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.noiseFloor, 0.005, accuracy: 0.0001)
        XCTAssertTrue(vm.diagnostics.gateOpen)
        XCTAssertEqual(vm.diagnostics.shieldReason, "open")
        XCTAssertEqual(vm.diagnostics.echoGateSuppressedMs, 42, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.clippingRatio, 0.01, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.speechConfidence, 0.2, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.rejectedNoiseConfidence, 0.3, accuracy: 0.0001)
        XCTAssertFalse(vm.diagnostics.micLowWarning)

        // Repeated identical hidden-HUD frames must remain a no-op for HUD-only fields.
        vm.diagnostics.frameRms = 0.456
        vm.sessionConnection.syncFrameDiagnostics(event)
        XCTAssertEqual(vm.diagnostics.frameRms, 0.456, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.echoGateSuppressedMs, 42, accuracy: 0.0001)

        // With Dev HUD enabled + shown, the full 20Hz diagnostics sync updates every field.
        vm.devSettings.enabled = true
        vm.devSettings.showHud = true
        vm.diagnostics.echoGateSuppressedMs = 0
        vm.sessionConnection.syncFrameDiagnostics(event)
        XCTAssertEqual(vm.diagnostics.frameRms, 0.9, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.noiseFloor, 0.02, accuracy: 0.0001)
        XCTAssertFalse(vm.diagnostics.gateOpen)
        XCTAssertEqual(vm.diagnostics.shieldReason, EchoShieldReason.activePlayback.rawValue)
        XCTAssertEqual(vm.diagnostics.sampleRateHz, 24_000)
        XCTAssertEqual(vm.diagnostics.clippingRatio, 0.5, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.speechConfidence, 0.1, accuracy: 0.0001)
        XCTAssertEqual(vm.diagnostics.rejectedNoiseConfidence, 0.9, accuracy: 0.0001)
        XCTAssertTrue(vm.diagnostics.isAmbientNoisy)
        XCTAssertEqual(vm.diagnostics.echoGateSuppressedMs, 20, accuracy: 0.0001)
    }


    // MARK: - Sprint 8 AEC resync

    func testLiveAecResyncPushesAmbientUpdateWhenVpioTurnsActiveAfterReady() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setVoiceProcessingActive(false)

        await vm.startAutoLive()
        XCTAssertEqual(vm.liveMode, "auto")
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertFalse(vm.diagnostics.aecActive, "VPIO not ready at .ready must report AEC inactive")
        XCTAssertEqual(ambientUpdateAecValues(in: env.ws.sentFrames).last, false)
        let sentBefore = env.ws.sentFrames.count

        // Capture tap installation later flips VPIO active and fires onStateChanged.
        // The ViewModel must immediately resync .ambientUpdate(aecActive: true) to the server.
        env.engine.setVoiceProcessingActive(true)
        env.engine.emitStateChangeForTesting()
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertTrue(vm.diagnostics.aecActive)
        let newFrames = Array(env.ws.sentFrames.dropFirst(sentBefore))
        XCTAssertEqual(
            ambientUpdateAecValues(in: newFrames).last,
            true,
            "VPIO turning active after .ready must re-send ambientUpdate with aecActive: true"
        )
    }

    func testRapidStopStartResyncsAecAfterLateVpioSpinUp() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setVoiceProcessingActive(true)

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(ambientUpdateAecValues(in: env.ws.sentFrames).last, true)

        // Stop and restart quickly; engine teardown cleared VPIO and tap installation is late.
        vm.stopLiveSession()
        env.engine.setVoiceProcessingActive(false)
        env.engine.setCapturing(true)

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertFalse(vm.diagnostics.aecActive, "Restart .ready before VPIO spin-up must report AEC inactive")
        XCTAssertEqual(ambientUpdateAecValues(in: env.ws.sentFrames).last, false)
        let sentBefore = env.ws.sentFrames.count

        // Capture tap installed late: VPIO becomes active ~300 ms after .ready.
        env.engine.setVoiceProcessingActive(true)
        env.engine.emitStateChangeForTesting()
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertTrue(vm.diagnostics.aecActive)
        let newFrames = Array(env.ws.sentFrames.dropFirst(sentBefore))
        XCTAssertEqual(
            ambientUpdateAecValues(in: newFrames).last,
            true,
            "Late VPIO spin-up after rapid restart must resync ambientUpdate(aecActive: true)"
        )
    }

    // MARK: - Sprint 16 startup AEC flap

    func testLiveReadyBeforeCaptureBootKeepsAecActiveWithoutStartupFlap() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setCapturing(false)
        env.engine.setVoiceProcessingActive(false)

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertTrue(
            vm.diagnostics.aecActive,
            "Pre-capture boot window must keep AEC assumed active until the tap is installed"
        )
        XCTAssertEqual(ambientUpdateAecValues(in: env.ws.sentFrames).last, true)
        XCTAssertFalse(
            ambientUpdateAecValues(in: env.ws.sentFrames).contains(false),
            "Startup must not emit a spurious ambientUpdate(aecActive: false)"
        )
    }

    func testLiveCaptureStartWithVpioUnavailableFlipsAecInactiveAndNotifiesServer() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setCapturing(false)
        env.engine.setVoiceProcessingActive(false)

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "direct_s2s"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(vm.diagnostics.aecActive)
        let sentBefore = env.ws.sentFrames.count

        env.engine.setCapturing(true)
        env.engine.emitStateChangeForTesting()
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertFalse(
            vm.diagnostics.aecActive,
            "Once capture is running, missing VPIO must report AEC inactive"
        )
        let newFrames = Array(env.ws.sentFrames.dropFirst(sentBefore))
        XCTAssertEqual(
            ambientUpdateAecValues(in: newFrames).last,
            false,
            "VPIO failure after capture starts must notify the server immediately"
        )
    }

    func testOutputTranscriptWithActiveAecRefreshesModelProgress() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(vm.diagnostics.aecActive)
        let beforeProgress = env.engine.noteModelProgressCount

        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertEqual(env.engine.noteModelProgressCount, beforeProgress + 1)
        XCTAssertEqual(env.engine.modelRespondingTrueCount, 0)
    }


    // MARK: - Sprint 9 modelResponding gating

    func testOutputTranscriptSkipsModelRespondingWhenAutoPlayIsDisabled() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setVoiceProcessingActive(false)
        vm.settings.autoPlayAudio = false

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(vm.diagnostics.aecActive)
        XCTAssertFalse(vm.sessionConnection.isIsolatedEarbudRoute)

        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.modelRespondingTrueCount,
            0,
            "Text-only mode must not arm a phantom 2.5s modelResponding deadline"
        )
    }

    func testOutputTranscriptSkipsModelRespondingWithHardwareAecButAudioChunksStillArmIt() async throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        // Default fake engine reports VPIO active and route is non-isolated speakerphone,
        // so syncAudioConfig marks hardware AEC active.
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(vm.diagnostics.aecActive)
        XCTAssertFalse(vm.sessionConnection.isIsolatedEarbudRoute)

        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.modelRespondingTrueCount,
            0,
            "Hardware VPIO AEC makes early text-only modelResponding shielding redundant"
        )

        // Real speaker audio still arms modelResponding immediately so echo shielding stays intact.
        let pcm = Data(repeating: 0x22, count: 320).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        let afterJsonAudio = env.engine.modelRespondingTrueCount
        XCTAssertGreaterThan(afterJsonAudio, 0, "JSON .audio chunk must arm modelResponding")

        // Binary TTS chunks also arm modelResponding.
        let binaryFrame = try LiveBinaryTtsFrame(
            turnId: 2,
            targetLang: .th,
            pcm16LE: Data(repeating: 0x33, count: 320)
        )
        env.ws.onBinaryAudio?(binaryFrame)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertGreaterThan(
            env.engine.modelRespondingTrueCount,
            afterJsonAudio,
            "Binary KPT1 TTS chunk must arm modelResponding"
        )
    }

    func testOutputTranscriptArmsModelRespondingOnNonAecSpeakerphoneAndAudioStillArmsIt() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setVoiceProcessingActive(false)
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertFalse(vm.diagnostics.aecActive)
        XCTAssertFalse(vm.sessionConnection.isIsolatedEarbudRoute)

        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.modelRespondingTrueCount,
            1,
            "Non-AEC speakerphone keeps early pre-audio shielding on output text"
        )

        let afterTranscript = env.engine.modelRespondingTrueCount
        let pcm = Data(repeating: 0x44, count: 320).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertGreaterThan(
            env.engine.modelRespondingTrueCount,
            afterTranscript,
            "Actual .audio chunk must also arm modelResponding"
        )
    }

    func testOverlappingTurnsPreservePerTurnTelemetryTimings() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = false

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "simultaneous"))
        try? await Task.sleep(for: .milliseconds(30))

        // Turn 1: input -> output -> audio.
        env.ws.onFrame?(inputTranscriptFrame(text: "Hello"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        try? await Task.sleep(for: .milliseconds(20))
        let pcm = Data(repeating: 0x22, count: 320).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(20))

        // Turn 2 starts input BEFORE turn 1 completes (overlapping turns previously clobbered scalar timing).
        env.ws.onFrame?(inputTranscriptFrame(text: "How are you", turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(vm.trackedTurnTelemetryCountForTesting, 2)

        // Turn 1 completes while turn 2 timing is live.
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(
            vm.trackedTurnTelemetryCountForTesting,
            1,
            "Completing turn 1 must only remove turn 1 timing, never turn 2"
        )

        // Turn 2 receives output and audio after turn 1 completed, then completes.
        env.ws.onFrame?(outputTranscriptFrame(text: "สบายดีไหม", turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 2, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(turnCompleteFrame(turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(vm.trackedTurnTelemetryCountForTesting, 0)

        let records = vm.loggedTurnTelemetryForTesting
        let turn1 = records.first { $0.turnId == 1 }
        let turn2 = records.first { $0.turnId == 2 }
        XCTAssertNotNil(turn1, "Turn 1 must log telemetry")
        XCTAssertNotNil(turn2, "Turn 2 must log telemetry")
        for record in [turn1, turn2].compactMap({ $0 }) {
            XCTAssertGreaterThanOrEqual(record.firstOutMs, 0, "turn \(record.turnId) firstOutMs must not be -1")
            XCTAssertGreaterThanOrEqual(record.firstAudioMs, 0, "turn \(record.turnId) firstAudioMs must not be -1")
            XCTAssertGreaterThanOrEqual(record.mtToAudioMs, 0, "turn \(record.turnId) mtToAudioMs must not be -1")
            XCTAssertGreaterThanOrEqual(record.totalMs, 0, "turn \(record.turnId) totalMs must not be -1")
        }
    }

    func testPerTurnUnderrunsAreLoggedAsDeltaNotCumulative() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = false

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "simultaneous"))
        try? await Task.sleep(for: .milliseconds(30))

        // Turn 1 starts at cumulative underrun count 0.
        env.ws.onFrame?(inputTranscriptFrame(text: "Hello"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        try? await Task.sleep(for: .milliseconds(20))
        // Playback engine reports cumulative underrun count 1 during turn 1.
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 20,
            hardwareTailMs: 0,
            underrunCount: 1
        ))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        try? await Task.sleep(for: .milliseconds(20))

        // Turn 2 starts with cumulative count still 1 (no new underrun during turn 2).
        env.ws.onFrame?(inputTranscriptFrame(text: "How are you", turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(outputTranscriptFrame(text: "สบายดีไหม", turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(turnCompleteFrame(turnId: 2, turnSeq: 2, segmentId: "seg-2"))
        try? await Task.sleep(for: .milliseconds(20))

        let records = vm.loggedTurnTelemetryForTesting
        XCTAssertEqual(
            records.first { $0.turnId == 1 }?.underruns,
            1,
            "Turn 1 must log the single underrun that occurred during it"
        )
        XCTAssertEqual(
            records.first { $0.turnId == 2 }?.underruns,
            0,
            "Cumulative diagnostic must not stick as underruns=1 on later turns"
        )
    }

    func testReconnectReadyPreservesCumulativeWsReconnectCountAndResetsForFreshSession() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        XCTAssertEqual(vm.liveMode, "auto")
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 0)
        let initialConnectBaseline = vm.connectAttemptStartedAtUptimeMsForTesting
        XCTAssertGreaterThan(initialConnectBaseline, 0)

        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 0)
        XCTAssertGreaterThanOrEqual(vm.lastSessionReadyHandshakeMsForTesting ?? -1, 0)

        // Reconnect #1 followed by ready: per-attempt counter resets, cumulative count persists.
        env.ws.onReconnecting?(1)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.diagnostics.reconnectAttempts, 1)
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 1)
        XCTAssertGreaterThan(
            vm.connectAttemptStartedAtUptimeMsForTesting,
            initialConnectBaseline,
            "Reconnect must rebase the handshake baseline to the new connect attempt"
        )

        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            vm.diagnostics.reconnectAttempts,
            0,
            "ready must reset the per-attempt reconnectAttempts counter"
        )
        XCTAssertEqual(
            vm.diagnostics.wsReconnectCount,
            1,
            "Cumulative wsReconnectCount must survive ready for session_end telemetry"
        )
        XCTAssertGreaterThanOrEqual(vm.lastSessionReadyHandshakeMsForTesting ?? -1, 0)

        // Reconnect #2 followed by ready: cumulative count continues to accumulate.
        env.ws.onReconnecting?(2)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 2)
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.diagnostics.reconnectAttempts, 0)
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 2)

        // Ending the session and starting a fresh one must start reconnect telemetry from 0.
        vm.stopLiveSession()
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 0)
        await vm.startAutoLive()
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 0)
        XCTAssertGreaterThan(vm.connectAttemptStartedAtUptimeMsForTesting, 0)
    }

    // MARK: - Sprint 18: Speaker Accent Replay & Thai Phonetic Refresh

    func testReplayTurnForwardsSourceLangAndSeparatesCacheEntriesBySourceLang() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        // Same targetLang/tone/gender/text but different sourceLang must not share cache entries.
        let enToTh = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            tone: .couple
        )
        let etToTh = ConversationTurn(
            speaker: .et,
            sourceLang: .et,
            targetLang: .th,
            originalText: "Tere",
            translatedText: "สวัสดี",
            tone: .couple
        )
        let thToEn = ConversationTurn(
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: "สวัสดี",
            translatedText: "Hello",
            tone: .couple
        )

        await vm.replayTurn(enToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 1)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .en)
        XCTAssertEqual(env.api.ttsRequests.last?.targetLang, .th)

        // Exact repeat hits the cache.
        await vm.replayTurn(enToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 1)

        // ET -> TH with identical translated text must miss the en cache entry.
        await vm.replayTurn(etToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 2)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .et)

        // TH -> EN forwards .th as sourceLang.
        await vm.replayTurn(thToEn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 3)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .th)
        XCTAssertEqual(env.api.ttsRequests.last?.targetLang, .en)
    }

    func testSpeakAlternativeTextForwardsPartnerLanguageAsSourceLang() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.settings.partnerLanguage = .en
        await vm.speakAlternativeText("สวัสดี", targetLang: .th)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .en)
        XCTAssertEqual(env.api.ttsRequests.last?.targetLang, .th)

        vm.settings.partnerLanguage = .et
        await vm.speakAlternativeText("สวัสดีครับ", targetLang: .th)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .et)

        await vm.speakAlternativeText("Hello", targetLang: .en)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .th)
    }

    func testSetPartnerLanguageEtClearsStalePhoneticsAndReEnrichesNewestFirst() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        let turns = (0..<4).map { idx in
            ConversationTurn(
                speaker: .en,
                sourceLang: .en,
                targetLang: .th,
                originalText: "Hello \(idx)",
                translatedText: "สวัสดี \(idx)",
                phonetic: "sa-wat-di-\(idx)",
                tone: .couple
            )
        }
        for turn in turns {
            XCTAssertTrue(vm.transcriptStage.appendTurn(turn))
        }

        env.api.setPhoneticHandler { thaiText, partnerLanguage in
            "\(partnerLanguage.rawValue)-phonetic:\(thaiText)"
        }

        vm.setPartnerLanguage(.et)

        // Stale EN phonetics must be cleared synchronously before any network response.
        let clearedImmediately = vm.turns.allSatisfy { $0.phonetic.isEmpty }
        XCTAssertTrue(clearedImmediately)

        // Wait for the background enrichment of the 4 recent turns.
        await waitUntil { env.api.phoneticRequests.count >= 4 }
        XCTAssertEqual(env.api.phoneticRequests.count, 4)
        XCTAssertTrue(env.api.phoneticRequests.allSatisfy { $0.partnerLanguage == .et })
        // Newest visible turn enriches first.
        XCTAssertEqual(env.api.phoneticRequests.first?.thaiText, "สวัสดี 3")
        XCTAssertEqual(env.api.phoneticRequests.last?.thaiText, "สวัสดี 0")

        await waitUntil { vm.turns.allSatisfy { $0.phonetic.hasPrefix("et-phonetic:") } }
        XCTAssertTrue(vm.turns.allSatisfy { $0.phonetic.hasPrefix("et-phonetic:") })
    }

    func testEnablingShowPhoneticsBackfillsMissingPhonetics() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        vm.setPartnerLanguage(.et)
        vm.settings.showPhonetics = false
        vm.persistSettings()

        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Thank you",
            translatedText: "ขอบคุณ",
            phonetic: "",
            tone: .couple
        )
        XCTAssertTrue(vm.transcriptStage.appendTurn(turn))

        env.api.setPhoneticHandler { thaiText, partnerLanguage in
            "\(partnerLanguage.rawValue)-phonetic:\(thaiText)"
        }

        vm.settings.showPhonetics = true
        vm.persistSettings()

        await waitUntil { vm.turns.first?.phonetic.hasPrefix("et-phonetic:") == true }
        XCTAssertEqual(env.api.phoneticRequests.count, 1)
        XCTAssertEqual(env.api.phoneticRequests.first?.partnerLanguage, .et)
        XCTAssertEqual(vm.turns.first?.phonetic, "et-phonetic:ขอบคุณ")
    }

    // MARK: - Check Meaning & On-Demand History Phonetics

    func testCorrectTurnClearsStaleBackTranslationAndReEnrichesPhonetic() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        let turnId = "turn-correct-1"
        let turn = ConversationTurn(
            id: turnId,
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            phonetic: "stale-phonetic",
            alternatives: ["alt"],
            tone: .couple,
            backTranslation: "stale-back"
        )
        XCTAssertTrue(vm.transcriptStage.appendTurn(turn))
        vm.transcriptStage.checkingMeaningTurnId = turnId
        vm.settings.showPhonetics = true

        env.api.setTranslateHandler { _ in
            TranslateResponseDTO(translation: "สวัสดีครับ", phonetic: "", alternatives: [])
        }
        env.api.setPhoneticHandler { thaiText, partnerLanguage in
            "\(partnerLanguage.rawValue)-phonetic:\(thaiText)"
        }

        let corrected = await vm.correctTurn(turnId: turnId, correctedOriginal: "Hello there")
        XCTAssertTrue(corrected)
        XCTAssertEqual(vm.turns.first?.originalText, "Hello there")
        XCTAssertEqual(vm.turns.first?.translatedText, "สวัสดีครับ")
        XCTAssertNil(vm.turns.first?.backTranslation)
        XCTAssertNil(vm.transcriptStage.checkingMeaningTurnId)

        await waitUntil { vm.turns.first?.phonetic == "en-phonetic:สวัสดีครับ" }
        XCTAssertEqual(env.api.phoneticRequests.count, 1)
        XCTAssertEqual(env.api.phoneticRequests.first?.thaiText, "สวัสดีครับ")
        XCTAssertEqual(env.api.phoneticRequests.first?.partnerLanguage, .en)
        XCTAssertEqual(vm.turns.first?.phonetic, "en-phonetic:สวัสดีครับ")
    }

    func testSetPartnerLanguageClearsBackTranslationsAndDropsInFlightCheckMeaning() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.showPhonetics = false

        let turn = ConversationTurn(
            id: "turn-back-1",
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดีครับ",
            phonetic: "sa-wat-di",
            tone: .couple,
            backTranslation: "stale-back"
        )
        XCTAssertTrue(vm.transcriptStage.appendTurn(turn))

        let gate = OSAllocatedUnfairLock<CheckedContinuation<String, Never>?>(initialState: nil)
        env.api.setTranslateHandler { _ in
            let translation = await withCheckedContinuation { (continuation: CheckedContinuation<String, Never>) in
                gate.withLock { $0 = continuation }
            }
            return TranslateResponseDTO(translation: translation, phonetic: "", alternatives: [])
        }

        let checkTask = Task { @MainActor in
            await vm.backTranslateTurn(turn)
        }
        while gate.withLock({ $0 == nil }) {
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(vm.transcriptStage.checkingMeaningTurnId, turn.id)

        vm.setPartnerLanguage(.et)

        XCTAssertNil(vm.turns.first?.backTranslation)
        XCTAssertNil(vm.transcriptStage.checkingMeaningTurnId)

        gate.withLock { continuation in
            continuation?.resume(returning: "Hello")
            continuation = nil
        }
        let result = await checkTask.value
        XCTAssertNil(result)
        XCTAssertNil(vm.turns.first?.backTranslation)
    }

    func testEnsurePhoneticPrioritizesHistoryTurnDedupesAndSkipsPopulated() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.showPhonetics = true

        var turns: [ConversationTurn] = []
        for idx in 0..<6 {
            let turn = ConversationTurn(
                id: "turn-\(idx)",
                speaker: .en,
                sourceLang: .en,
                targetLang: .th,
                originalText: "Hello \(idx)",
                translatedText: "สวัสดี \(idx)",
                phonetic: idx == 5 ? "already-present" : "",
                tone: .couple
            )
            XCTAssertTrue(vm.transcriptStage.appendTurn(turn))
            turns.append(turn)
        }

        let gate = OSAllocatedUnfairLock<CheckedContinuation<String, Never>?>(initialState: nil)
        env.api.setPhoneticHandler { thaiText, partnerLanguage in
            if thaiText == "สวัสดี 4" {
                return await withCheckedContinuation { (continuation: CheckedContinuation<String, Never>) in
                    gate.withLock { $0 = continuation }
                }
            }
            return "\(partnerLanguage.rawValue)-phonetic:\(thaiText)"
        }

        // Occupy the active slot with turn 4, then queue turns 3 and history turn 0.
        vm.ensurePhonetic(for: turns[4])
        while gate.withLock({ $0 == nil }) {
            try? await Task.sleep(for: .milliseconds(5))
        }
        vm.ensurePhonetic(for: turns[3])
        vm.ensurePhonetic(for: turns[0])
        vm.ensurePhonetic(for: turns[0]) // duplicate of queued history turn
        vm.ensurePhonetic(for: turns[4]) // duplicate of in-flight turn
        vm.ensurePhonetic(for: turns[5]) // already populated -> no-op

        gate.withLock { continuation in
            continuation?.resume(returning: "en-phonetic:สวัสดี 4")
            continuation = nil
        }

        await waitUntil { vm.turns.filter { !$0.phonetic.isEmpty }.count >= 4 }
        // brief settle so no extra request could slip through
        try? await Task.sleep(for: .milliseconds(20))

        let requestedTexts = env.api.phoneticRequests.map(\.thaiText)
        XCTAssertEqual(requestedTexts, ["สวัสดี 4", "สวัสดี 0", "สวัสดี 3"])
        XCTAssertEqual(vm.turns[0].phonetic, "en-phonetic:สวัสดี 0")
        XCTAssertEqual(vm.turns[3].phonetic, "en-phonetic:สวัสดี 3")
        XCTAssertEqual(vm.turns[4].phonetic, "en-phonetic:สวัสดี 4")
        XCTAssertEqual(vm.turns[5].phonetic, "already-present")
        XCTAssertTrue(vm.turns[1].phonetic.isEmpty)
        XCTAssertTrue(vm.turns[2].phonetic.isEmpty)
    }

    // MARK: - Sprint 20: Persistent Saved Voices

    func testRefreshSavedVoicesSyncsTrimmedIdsIntoPersistedSettings() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        env.api.setSavedVoicesResponse(
            SavedVoicesResponseDTO(
                voices: SavedVoicesStateDTO(
                    partner: SavedVoiceRecordDTO(
                        slot: .partner,
                        voiceId: "  v_me_123  ",
                        name: "Me",
                        createdAt: "2026-12-23T00:00:00Z"
                    ),
                    th: SavedVoiceRecordDTO(
                        slot: .th,
                        voiceId: "v_partner_456",
                        name: "Partner",
                        createdAt: "2026-12-23T00:00:00Z"
                    )
                ),
                sonioxConfigured: true
            )
        )

        await vm.refreshSavedVoices()

        XCTAssertEqual(env.api.savedVoicesFetchCount, 1)
        XCTAssertEqual(vm.savedVoicesState.partner?.voiceId, "  v_me_123  ")
        XCTAssertEqual(vm.savedVoicesState.th?.voiceId, "v_partner_456")
        XCTAssertEqual(vm.settings.savedEnVoiceId, "v_me_123")
        XCTAssertEqual(vm.settings.savedThVoiceId, "v_partner_456")
        XCTAssertTrue(vm.sonioxVoiceCloningAvailable)
        XCTAssertNil(vm.savedVoiceErrorMessage)
        XCTAssertFalse(vm.isRefreshingSavedVoices)

        let persisted = LocalPersistence(defaults: env.defaults, storageDirectory: env.storageDirectory).loadSettings()
        XCTAssertEqual(persisted.savedEnVoiceId, "v_me_123")
        XCTAssertEqual(persisted.savedThVoiceId, "v_partner_456")

        env.api.setSavedVoicesResponse(
            SavedVoicesResponseDTO(voices: SavedVoicesStateDTO(), sonioxConfigured: false)
        )
        await vm.refreshSavedVoices()
        XCTAssertFalse(vm.sonioxVoiceCloningAvailable)
        XCTAssertNil(vm.settings.savedEnVoiceId)
        XCTAssertNil(vm.settings.savedThVoiceId)
    }

    func testEnrollSavedVoiceUpdatesSettingsAndEnablesToggle() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.useSavedEnVoice = false
        vm.settings.useSavedThVoice = false

        let wav = Data([0x52, 0x49, 0x46, 0x46, 0x01, 0x02])
        let ok = await vm.enrollSavedVoice(slot: .partner, wavData: wav, name: "My Voice")

        XCTAssertTrue(ok)
        XCTAssertEqual(env.api.enrollVoiceRequests.count, 1)
        let request = env.api.enrollVoiceRequests.last
        XCTAssertEqual(request?.slot, .partner)
        XCTAssertEqual(request?.audioBase64, wav.base64EncodedString())
        XCTAssertEqual(request?.mimeType, "audio/wav")
        XCTAssertEqual(request?.sampleRate, 16_000)
        XCTAssertEqual(request?.name, "My Voice")
        XCTAssertEqual(vm.savedVoicesState.partner?.voiceId, "voice-partner")
        XCTAssertEqual(vm.settings.savedEnVoiceId, "voice-partner")
        XCTAssertTrue(vm.settings.useSavedEnVoice)
        XCTAssertNil(vm.enrollingVoiceSlot)
        XCTAssertNil(vm.savedVoiceErrorMessage)

        let persisted = LocalPersistence(defaults: env.defaults, storageDirectory: env.storageDirectory).loadSettings()
        XCTAssertEqual(persisted.savedEnVoiceId, "voice-partner")
        XCTAssertTrue(persisted.useSavedEnVoice)

        // Enrolling the Thai-slot partner voice enables the TH toggle as well.
        let okTh = await vm.enrollSavedVoice(slot: .th, wavData: wav)
        XCTAssertTrue(okTh)
        XCTAssertEqual(vm.settings.savedThVoiceId, "voice-th")
        XCTAssertTrue(vm.settings.useSavedThVoice)
    }

    func testDeleteSavedVoiceClearsSavedIdsAndPersists() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.savedEnVoiceId = "v_old_en"
        vm.settings.savedThVoiceId = "v_old_th"
        vm.persistSettings()
        env.api.setDeleteVoiceResponse(
            DeleteVoiceResponseDTO(deleted: true, voices: SavedVoicesStateDTO())
        )

        let ok = await vm.deleteSavedVoice(slot: .partner)

        XCTAssertTrue(ok)
        XCTAssertEqual(env.api.deletedVoiceSlots, [.partner])
        XCTAssertNil(vm.settings.savedEnVoiceId)
        XCTAssertNil(vm.settings.savedThVoiceId)
        XCTAssertNil(vm.deletingVoiceSlot)
        XCTAssertNil(vm.savedVoicesState.partner)
        XCTAssertNil(vm.savedVoicesState.th)
        let persisted = LocalPersistence(defaults: env.defaults, storageDirectory: env.storageDirectory).loadSettings()
        XCTAssertNil(persisted.savedEnVoiceId)
        XCTAssertNil(persisted.savedThVoiceId)
    }

    func testReplayTurnAndSpeakAlternativeForwardSavedVoiceIdAndIsolateCache() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.savedEnVoiceId = "v_me"
        vm.settings.savedThVoiceId = "v_partner"
        vm.settings.useSavedEnVoice = true
        vm.settings.useSavedThVoice = true
        vm.settings.voiceCloningEnabled = true

        let enToTh = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            tone: .couple
        )
        await vm.replayTurn(enToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 1)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceId, "v_me")
        XCTAssertEqual(env.api.ttsRequests.last?.voiceAutoMatch, true)

        // Same turn hits the cloned-voice cache entry.
        await vm.replayTurn(enToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 1)

        // Toggling off must miss the cloned-voice cache entry and omit voiceId.
        vm.settings.useSavedEnVoice = false
        await vm.replayTurn(enToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 2)
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)

        // Toggling back on must reuse the earlier cloned-voice cache entry (no 3rd request).
        vm.settings.useSavedEnVoice = true
        await vm.replayTurn(enToTh, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 2)
        XCTAssertEqual(env.api.ttsRequests.first?.voiceId, "v_me")
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)

        // TH source respects useSavedThVoice independently.
        vm.settings.useSavedThVoice = false
        let thToEn = ConversationTurn(
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: "สวัสดี",
            translatedText: "Hello",
            tone: .couple
        )
        await vm.replayTurn(thToEn, slow: false)
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)
        vm.settings.useSavedThVoice = true
        await vm.replayTurn(thToEn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceId, "v_partner")

        // Diarized Gathering guest turns must never inherit the 1:1 saved voice.
        let gatheringTurn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hi guest",
            translatedText: "สวัสดีแขก",
            tone: .couple,
            speakerId: "guest-1"
        )
        await vm.replayTurn(gatheringTurn, slow: false)
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)

        // speakAlternativeText forwards the active saved voice id and separates cache keys.
        vm.settings.partnerLanguage = .en
        let beforeAlt = env.api.ttsRequests.count
        await vm.speakAlternativeText("สวัสดีค่ะ", targetLang: .th)
        XCTAssertEqual(env.api.ttsRequests.count, beforeAlt + 1)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceId, "v_me")
        await vm.speakAlternativeText("สวัสดีค่ะ", targetLang: .th)
        XCTAssertEqual(env.api.ttsRequests.count, beforeAlt + 1)
        vm.settings.useSavedEnVoice = false
        await vm.speakAlternativeText("สวัสดีค่ะ", targetLang: .th)
        XCTAssertEqual(env.api.ttsRequests.count, beforeAlt + 2)
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)
    }

    // MARK: - Sprint 23: Smart Voice Matching + Opt-In Cloning

    func testSessionConnectionOptionsGateSavedVoicesAndForwardVoiceFlags() throws {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.savedEnVoiceId = "v_me"
        vm.settings.savedThVoiceId = "v_partner"
        vm.settings.useSavedEnVoice = true
        vm.settings.useSavedThVoice = true

        // Cloning OFF (default): saved voice IDs are withheld and autoClone=0 even though
        // useSaved*Voice toggles and saved IDs exist. Auto-match defaults ON.
        vm.settings.voiceCloningEnabled = false
        vm.settings.voiceAutoMatch = true
        let gated = vm.sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto")
        XCTAssertNil(gated.enVoiceId)
        XCTAssertNil(gated.thVoiceId)
        XCTAssertFalse(gated.gatheringAutoClone)
        XCTAssertTrue(gated.voiceAutoMatch)
        let gatedURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(baseURLString: "https://khuu.test", options: gated)
        )
        let gatedQuery = gatedURL.query ?? ""
        XCTAssertTrue(gatedQuery.contains("voiceMatch=1"))
        XCTAssertTrue(gatedQuery.contains("autoClone=0"))
        XCTAssertFalse(gatedQuery.contains("enVoiceId="))
        XCTAssertFalse(gatedQuery.contains("thVoiceId="))

        // Cloning ON + auto-match OFF: saved IDs are sent, autoClone=1, voiceMatch=0.
        vm.settings.voiceCloningEnabled = true
        vm.settings.voiceAutoMatch = false
        let enabled = vm.sessionConnection.buildSessionStartOptions(direction: .auto, turnMode: "auto")
        XCTAssertEqual(enabled.enVoiceId, "v_me")
        XCTAssertEqual(enabled.thVoiceId, "v_partner")
        XCTAssertTrue(enabled.gatheringAutoClone)
        XCTAssertFalse(enabled.voiceAutoMatch)
        let enabledURL = try XCTUnwrap(
            LiveWebSocketClient.buildWebSocketURL(baseURLString: "https://khuu.test", options: enabled)
        )
        let enabledQuery = enabledURL.query ?? ""
        XCTAssertTrue(enabledQuery.contains("voiceMatch=0"))
        XCTAssertTrue(enabledQuery.contains("autoClone=1"))
        XCTAssertTrue(enabledQuery.contains("enVoiceId=v_me"))
        XCTAssertTrue(enabledQuery.contains("thVoiceId=v_partner"))
    }

    func testReplayTTSGatesClonedVoiceAndIsolatesCacheByVoiceFlags() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.savedEnVoiceId = "v_me"
        vm.settings.useSavedEnVoice = true
        vm.settings.voiceAutoMatch = true
        vm.settings.voiceCloningEnabled = false

        let turn = ConversationTurn(
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            tone: .couple
        )

        // Cloning OFF: activeSavedVoiceId returns nil even when useSavedEnVoice is true.
        XCTAssertNil(vm.activeSavedVoiceId(for: .en))
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 1)
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceAutoMatch, true)
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .en)

        // Same flags hit cache.
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 1)

        // Toggling auto-match OFF must invalidate cache and send sourceLang=nil (default American).
        vm.settings.voiceAutoMatch = false
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 2)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceAutoMatch, false)
        XCTAssertNil(env.api.ttsRequests.last?.sourceLang)
        XCTAssertNil(env.api.ttsRequests.last?.voiceId)

        // Enabling cloning (auto-match still OFF) invalidates cache again, sends voiceId and sourceLang.
        vm.settings.voiceCloningEnabled = true
        XCTAssertEqual(vm.activeSavedVoiceId(for: .en), "v_me")
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 3)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceAutoMatch, false)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceId, "v_me")
        XCTAssertEqual(env.api.ttsRequests.last?.sourceLang, .en)

        // Repeat with identical flags hits cache.
        await vm.replayTurn(turn, slow: false)
        XCTAssertEqual(env.api.ttsRequests.count, 3)

        // Alternative phrasing uses the same gating and flag forwarding.
        let beforeAlt = env.api.ttsRequests.count
        vm.settings.partnerLanguage = .en
        await vm.speakAlternativeText("สวัสดีค่ะ", targetLang: .th)
        XCTAssertEqual(env.api.ttsRequests.count, beforeAlt + 1)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceAutoMatch, false)
        XCTAssertEqual(env.api.ttsRequests.last?.voiceId, "v_me")
    }

    func testManualVoiceTurnPassesVoiceAutoMatchAndWithholdsClonedVoiceWhenDisabled() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.savedEnVoiceId = "v_me"
        vm.settings.useSavedEnVoice = true
        vm.settings.voiceCloningEnabled = false
        vm.settings.voiceAutoMatch = false

        await vm.startManualTurn(for: .en)
        env.ws.onDisconnected?("Socket closed")
        await Task.yield()
        vm.finishManualTurn()
        let submitted = await waitUntil { env.api.voiceTurnCallCount >= 1 }
        XCTAssertTrue(submitted, "manual fallback must submit after disconnect")
        XCTAssertEqual(env.api.voiceTurnCallCount, 1)
        XCTAssertNil(env.api.voiceTurnRequests.last?.voiceId)
        XCTAssertEqual(env.api.voiceTurnRequests.last?.voiceAutoMatch, false)
        await waitUntil { vm.liveState == .idle }

        // Enabling cloning + auto-match forwards both on the next manual fallback turn.
        vm.settings.voiceCloningEnabled = true
        vm.settings.voiceAutoMatch = true
        await vm.startManualTurn(for: .en)
        env.ws.onDisconnected?("Socket closed")
        await Task.yield()
        vm.finishManualTurn()
        let submittedSecond = await waitUntil { env.api.voiceTurnCallCount >= 2 }
        XCTAssertTrue(submittedSecond, "second manual fallback must submit after disconnect")
        XCTAssertEqual(env.api.voiceTurnCallCount, 2)
        XCTAssertEqual(env.api.voiceTurnRequests.last?.voiceId, "v_me")
        XCTAssertEqual(env.api.voiceTurnRequests.last?.voiceAutoMatch, true)
    }


    // MARK: - Sprint 25 core/net stability fixes

    func testCommitLiveTurnSendsAudioStreamEndInsteadOfActivityEnd() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening, "ready must enter .listening before commitLiveTurn")

        vm.commitLiveTurn()
        let streamEnded = env.ws.sentFrames.contains { frame in
            if case .audioStreamEnd = frame { return true }
            return false
        }
        let legacyActivityEnd = env.ws.sentFrames.contains { frame in
            if case .activityEnd = frame { return true }
            return false
        }
        XCTAssertTrue(streamEnded)
        XCTAssertFalse(legacyActivityEnd)
    }

    func testManualTurnStartFlushesPendingLivePlaybackBeforeRawCapture() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setHasPendingLivePlayback(true)

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(env.engine.flushPlaybackCount, 1)
    }

    func testReconnectFlushesPlaybackAndClearsCapturedTurnAudio() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(20))

        env.ws.onReconnecting?(1)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertGreaterThanOrEqual(env.engine.flushPlaybackCount, 1)
        XCTAssertEqual(env.engine.clearCapturedTurnAudioCount, 1)
        let health = vm.handshakeBufferHealthForTesting
        XCTAssertEqual(health.mode, "auto-reconnect")
        XCTAssertEqual(health.maxBufferedFrames, 75)
        XCTAssertEqual(health.maxBufferedBytes, 54_000)
    }

    func testStopSessionFlushesTerminalPlaybackProgressForPendingTurns() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(20))
        let pcm = Data(repeating: 0x22, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))

        vm.stopLiveSession()
        let terminal = env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                return turnId == 1 && audioEnded
            }
            return false
        }
        XCTAssertTrue(terminal, "stopLiveSession must close pending playback turns before disconnect")
    }

    func testTurnCompleteForceFinalizesPlaybackWhenPlaybackNeverStarted() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2", liveModel: .sonioxStsV6, liveTts: .sonioxTtsRtV2, engine: "soniox_sts_v6", engineSubMode: "simultaneous"))
        try? await Task.sleep(for: .milliseconds(20))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", segmentId: "s1"))
        let pcm = Data(repeating: 0x33, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        let terminalArrived = await waitUntil(timeoutMs: 2_500) {
            env.ws.sentFrames.contains { frame in
                if case .playbackProgress(let turnId, _, _, let text, _, let audioEnded) = frame {
                    return turnId == 1 && audioEnded && text == nil
                }
                return false
            }
        }
        XCTAssertTrue(
            terminalArrived,
            "Expected bounded streamCompleted grace to emit terminal audioEnded for recorded-but-unplayed chunks"
        )
    }

    func testAudioFastPathDoesNotDuplicateSetModelResponding() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(20))
        let pcm = Data(repeating: 0x44, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 3, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(env.engine.modelRespondingTrueCount, 1)
    }

    func testTypedTextEnqueuesPhoneticEnrichmentWhenServerPhoneticEmpty() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.showPhonetics = true
        env.api.setTranslateHandler { _ in
            TranslateResponseDTO(translation: "สวัสดีครับ", phonetic: "", alternatives: [])
        }
        env.api.setPhoneticHandler { thaiText, partnerLanguage in
            "ph:\(partnerLanguage.rawValue):\(thaiText)"
        }
        let ok = await vm.sendTextTurn(text: "Hello", speaker: .en)
        XCTAssertTrue(ok)
        await waitUntil { !env.api.phoneticRequests.isEmpty }
        XCTAssertEqual(env.api.phoneticRequests.first?.thaiText, "สวัสดีครับ")
        XCTAssertEqual(env.api.phoneticRequests.first?.partnerLanguage, .en)
    }

    func testManualRestFallbackEnqueuesPhoneticEnrichmentWhenEmpty() async {
        let env = makeEnv(manualFallbackDelayMs: 10)
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.showPhonetics = true
        env.api.setVoiceTurnHandler { _ in
            VoiceTurnResponseDTO(
                transcript: "Hello",
                translation: "สวัสดี",
                phonetic: "",
                alternatives: [],
                detectedSourceLang: .en,
                targetLang: .th
            )
        }
        env.api.setPhoneticHandler { thaiText, partnerLanguage in
            "ph:\(partnerLanguage.rawValue):\(thaiText)"
        }
        await vm.startManualTurn(for: .en)
        vm.finishManualTurn()
        await waitUntil { env.api.voiceTurnCallCount >= 1 && !env.api.phoneticRequests.isEmpty }
        XCTAssertEqual(env.api.voiceTurnCallCount, 1)
        XCTAssertEqual(env.api.phoneticRequests.first?.thaiText, "สวัสดี")
    }

    func testLearnedCorrectionUsesNarrowPairInsteadOfWholeThaiSentence() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        let turn = ConversationTurn(
            id: "turn-corr-th",
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: "วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพอยกันไหมเธอ",
            translatedText: "Are we going to dinner near Thonglor with Poy tonight?",
            tone: .couple
        )
        XCTAssertTrue(vm.transcriptStage.appendTurn(turn))
        env.api.setTranslateHandler { _ in
            TranslateResponseDTO(translation: "Dinner near Thonglor with Ploy?", phonetic: "", alternatives: [])
        }
        let ok = await vm.correctTurn(
            turnId: turn.id,
            correctedOriginal: "วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพลอยกันไหมเธอ"
        )
        XCTAssertTrue(ok)
        XCTAssertEqual(vm.speakerMemory.corrections.first?.heard, "พอย")
        XCTAssertEqual(vm.speakerMemory.corrections.first?.meant, "พลอย")
        XCTAssertTrue(vm.speakerMemory.vocabulary.contains("พลอย"))
        XCTAssertFalse(vm.speakerMemory.vocabulary.contains { $0.unicodeScalars.count > 16 })
    }

    func testCorrectTurnDuringAutoLiveSendsMemoryUpdateAndContextSeedWithCorrectedText() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening)

        let misheard = "วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพอยกันไหมเธอ"
        let corrected = "วันนี้ตอนเย็นเราไปกินข้าวแถวทองหล่อกับพลอยกันไหมเธอ"
        let turn = ConversationTurn(
            id: "turn-corr-live",
            speaker: .th,
            sourceLang: .th,
            targetLang: .en,
            originalText: misheard,
            translatedText: "Are we going to dinner near Thonglor with Poy tonight?",
            tone: .couple
        )
        XCTAssertTrue(vm.transcriptStage.appendTurn(turn))
        env.api.setTranslateHandler { _ in
            TranslateResponseDTO(
                translation: "Dinner near Thonglor with Ploy?",
                phonetic: "",
                alternatives: []
            )
        }

        let beforeCount = env.ws.sentFrames.count
        let ok = await vm.correctTurn(turnId: turn.id, correctedOriginal: corrected)
        XCTAssertTrue(ok)

        let frames = Array(env.ws.sentFrames.dropFirst(beforeCount))
        let memoryUpdates = frames.compactMap { frame -> SpeakerMemory? in
            if case .memoryUpdate(let memory, _, _, _, _) = frame { return memory }
            return nil
        }
        XCTAssertFalse(memoryUpdates.isEmpty, "correctTurn must send .memoryUpdate")
        XCTAssertTrue(
            memoryUpdates.contains { memory in
                memory.corrections.contains { $0.heard == "พอย" && $0.meant == "พลอย" }
            },
            "memoryUpdate must carry the learned correction"
        )

        let contextSeeds = frames.compactMap { frame -> [ContextMessage]? in
            if case .contextSeed(let turns) = frame { return turns }
            return nil
        }
        XCTAssertEqual(contextSeeds.count, 1, "correctTurn must send exactly one .contextSeed")
        let seededTurns = contextSeeds.first ?? []
        XCTAssertEqual(seededTurns.first?.originalText, corrected)
        XCTAssertEqual(seededTurns.first?.translatedText, "Dinner near Thonglor with Ploy?")
        XCTAssertFalse(
            seededTurns.contains { $0.originalText.contains("พอย") },
            "contextSeed must not retain the misheard original text"
        )
    }

    func testClearConversationDuringAutoLiveSendsEmptyContextSeed() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening)

        let turn = ConversationTurn(
            id: "turn-clear-live",
            speaker: .en,
            sourceLang: .en,
            targetLang: .th,
            originalText: "Hello",
            translatedText: "สวัสดี",
            tone: .couple
        )
        XCTAssertTrue(vm.transcriptStage.appendTurn(turn))

        let beforeCount = env.ws.sentFrames.count
        vm.clearConversation()
        XCTAssertTrue(vm.turns.isEmpty)

        let frames = Array(env.ws.sentFrames.dropFirst(beforeCount))
        let emptyContextSeeds = frames.filter { frame in
            if case .contextSeed(let turns) = frame { return turns.isEmpty }
            return false
        }
        XCTAssertEqual(emptyContextSeeds.count, 1, "clearConversation must send .contextSeed([])")
    }

    func testTelemetrySidUsesServerReadySidAndCaptureCountersWorkWhenHudHidden() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        XCTAssertEqual(vm.sessionTelemetrySidForTesting.count, 8)
        XCTAssertNotNil(vm.sessionTelemetrySidForTesting.range(of: #"^[0-9a-f]{8}$"#, options: .regularExpression))

        env.ws.currentSessionId = "deadbeef"
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.sessionTelemetrySidForTesting, "deadbeef")

        // Capture counters accumulate even with the Dev HUD disabled.
        vm.devSettings.enabled = false
        let event = makeCaptureEvent(frameRms: 0.001, noiseFloor: 0.005, gateOpen: false, shielded: true, shieldReason: .activePlayback, peak: 0.01, levelNormalized: 0, speechConfidence: 0, rejectedNoiseConfidence: 0.8, isAmbientNoisy: true, shouldUpdateUI: true, framesPCM16: [Data([0x01, 0x02])])
        vm.sessionConnection.syncFrameDiagnostics(event)
        let counters = vm.sessionConnection.captureTelemetrySnapshot()
        XCTAssertEqual(counters.gateClosedMs, 20)
        XCTAssertEqual(counters.shieldedMs, 20)
        XCTAssertEqual(counters.rejectedNoiseFrames, 1)
        XCTAssertEqual(counters.captureFramesIn, 1)
        XCTAssertEqual(counters.captureFramesSent, 1)
    }

    func testNetworkOfflineEventPausesAutoLiveCleanly() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(vm.liveState, .listening)

        vm.handleNetworkBecameOffline()
        XCTAssertEqual(vm.liveState, .reconnecting)
        XCTAssertGreaterThanOrEqual(env.engine.stopCaptureCount, 1)
    }

    func testDevAudioConfigClampsCutoffUsesThirtySecondIdlePauseAndKeepsTabletopWhisperSafe() {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.devSettings.enabled = true
        vm.devSettings.client.highPassCutoffHz = 999
        vm.devSettings.client.whisperSafeMode = "auto"
        vm.diagnostics.isAmbientNoisy = true
        vm.syncAudioConfig()

        XCTAssertEqual(env.engine.lastConfig?.highPassCutoffHz, 250)
        XCTAssertEqual(env.engine.lastConfig?.whisperSafe, true)
        XCTAssertEqual(env.engine.lastConfig?.idleSilencePauseMs ?? 0, 8_000, accuracy: 0.001)

        vm.devSettings.client.highPassCutoffHz = 10
        vm.syncAudioConfig()
        XCTAssertEqual(env.engine.lastConfig?.highPassCutoffHz, 40)

        vm.devSettings.enabled = false
        vm.syncAudioConfig()
        XCTAssertEqual(env.engine.lastConfig?.idleSilencePauseMs ?? 0, 8_000, accuracy: 0.001)
        XCTAssertEqual(env.engine.lastConfig?.outputBusGain ?? 0, 0.88, accuracy: 0.001)
        XCTAssertEqual(env.engine.lastConfig?.playbackHighPassCutoffHz ?? 0, 160, accuracy: 0.001)
        XCTAssertEqual(env.engine.lastConfig?.playbackPeakLimiterEnabled, true)
        XCTAssertEqual(env.engine.lastConfig?.vpioColdStartOnsetRampMs ?? 0, 200, accuracy: 0.001)
        XCTAssertEqual(env.engine.lastConfig?.speechGateConfig.openStreamDuringAecPlayback, false)
        XCTAssertEqual(env.engine.lastConfig?.speechGateConfig.conversationalHoldMs ?? 0, 0, accuracy: 0.001)
        XCTAssertEqual(env.engine.lastConfig?.speechGateConfig.comfortFloorGain ?? 0, 0.0, accuracy: 0.001)
        XCTAssertEqual(env.engine.lastConfig?.whisperSafe, true)
    }

    // MARK: - Guardrail, Barge-In, Repetition Loop & Playback Progress Hardening

    func testGuardrailFallbackPreservesBufferedCaptionAndAudioWhileRejectedFlushesAndBlocks() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "direct_s2s"
        ))
        let ready = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(ready)

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", segmentId: "s1"))
        let pcm = Data(repeating: 0x22, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        let queued = await waitUntil {
            env.engine.enqueuedPCM16.contains(where: { $0.turnId == 1 })
                && vm.activePlaybackTargetLang == .th
        }
        XCTAssertTrue(queued)
        XCTAssertEqual(vm.activeTurns.first?.output, "สวัสดี")

        // Mark playback as started so the tracker has an open turn to cancel later.
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 20,
            hardwareTailMs: 120
        ))
        let playbackStarted = await waitUntil { vm.isPlayingLiveAudio }
        XCTAssertTrue(playbackStarted)

        env.ws.onFrame?(.guardrailEvent(
            turnId: 1,
            reason: "meta_commentary",
            detail: nil,
            action: "fallback",
            targetLang: .th,
            atMs: 100
        ))
        let fallbackHandled = await waitUntil { vm.diagnostics.guardrailRejectCount == 1 }
        XCTAssertTrue(fallbackHandled)
        XCTAssertEqual(
            vm.activeTurns.first?.output,
            "สวัสดี",
            "fallback guardrail must preserve the rescued caption"
        )
        XCTAssertEqual(env.engine.flushPlaybackCount, 0, "fallback must not flush rescue audio")
        XCTAssertEqual(vm.activePlaybackTargetLang, .th)
        let endedBeforeReject = env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                return turnId == 1 && audioEnded
            }
            return false
        }
        XCTAssertFalse(endedBeforeReject, "fallback must not cancel playback progress")

        // The rescued turnId remains eligible on the inbound fast path.
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        let rescuedChunkQueued = await waitUntil {
            env.engine.enqueuedPCM16.filter { $0.turnId == 1 }.count == 2
        }
        XCTAssertTrue(rescuedChunkQueued, "fallback guardrail must not block rescued audio")

        env.ws.onFrame?(.guardrailEvent(
            turnId: 1,
            reason: "meta_commentary",
            detail: nil,
            action: "rejected",
            targetLang: .th,
            atMs: 120
        ))
        let rejectedHandled = await waitUntil {
            env.engine.notifyTurnCompletedTurnIds.contains(1)
        }
        XCTAssertTrue(rejectedHandled)
        XCTAssertTrue(
            env.engine.cancelLivePlaybackTurnIds.contains(1),
            "Rejected guardrail must cancel only the rejected turn's playback"
        )
        XCTAssertEqual(
            env.engine.flushPlaybackCount,
            0,
            "Rejected guardrail must not globally flush sibling turns"
        )
        XCTAssertNil(vm.activePlaybackTargetLang)
        XCTAssertTrue(vm.activeTurns.allSatisfy { $0.output.isEmpty }, "rejected guardrail must clear captions immediately")
        let endedAfterReject = env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                return turnId == 1 && audioEnded
            }
            return false
        }
        XCTAssertTrue(endedAfterReject, "rejected guardrail must close playback progress")

        let enqueuedCountAfterReject = env.engine.enqueuedPCM16.count
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        env.ws.onFrame?(outputTranscriptFrame(text: "Ghost", segmentId: "s1"))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(env.engine.enqueuedPCM16.count, enqueuedCountAfterReject)
        XCTAssertTrue(vm.activeTurns.allSatisfy { $0.output.isEmpty })
    }

    func testInterruptLivePlaybackBlocksTurnsClearsCaptionsAndSendsTerminalProgress() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello",
            turnId: 2,
            sourceLang: .th,
            targetLang: .en,
            turnSeq: 2,
            segmentId: "s2"
        ))
        let pcm = Data(repeating: 0x33, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 2, targetLang: .en))
        let queuedBoth = await waitUntil {
            env.engine.enqueuedPCM16.count == 2 && vm.activePlaybackTargetLang == .en
        }
        XCTAssertTrue(queuedBoth)
        XCTAssertEqual(vm.activeTurns.map(\.turnId), [1, 2])

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 40,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        // Open turn 1 intentionally holds the FIFO head until turnComplete, so only turn 1
        // progress starts while turn 2 remains queued.
        let progressStarted = await waitUntil(timeoutMs: 1_500) {
            env.ws.sentFrames.contains { frame in
                if case .playbackProgress(let turnId, _, let durationMs, _, _, let audioEnded) = frame {
                    return turnId == 1 && (durationMs ?? 0) > 0 && !audioEnded
                }
                return false
            }
        }
        XCTAssertTrue(progressStarted, "Turn 1 progress must start while turn 2 is queued")

        let flushBefore = env.engine.flushPlaybackCount
        vm.interruptLivePlayback()
        XCTAssertEqual(env.engine.flushPlaybackCount, flushBefore + 1)
        XCTAssertNil(vm.activePlaybackTargetLang)
        XCTAssertTrue(vm.activeTurns.allSatisfy { $0.output.isEmpty }, "Barge-in must clear runaway captions immediately")
        XCTAssertTrue(env.ws.sentFrames.contains { frame in
            if case .cancelPlayback = frame { return true }
            return false
        })

        let endedTurnIds: Set<Int> = Set(env.ws.sentFrames.compactMap { frame -> Int? in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame,
               audioEnded,
               let turnId {
                return turnId
            }
            return nil
        })
        XCTAssertTrue(endedTurnIds.contains(1), "interrupt must send terminal progress for turn 1")
        XCTAssertTrue(endedTurnIds.contains(2), "interrupt must send terminal progress for turn 2")

        let enqueuedAfterInterrupt = env.engine.enqueuedPCM16.count
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 2, targetLang: .en))
        env.ws.onFrame?(outputTranscriptFrame(text: "Ghost one", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Ghost two",
            turnId: 2,
            sourceLang: .th,
            targetLang: .en,
            turnSeq: 2,
            segmentId: "s2"
        ))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1",
            replaceText: "Clean replace one"
        ))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "",
            turnId: 2,
            sourceLang: .th,
            targetLang: .en,
            turnSeq: 2,
            segmentId: "s2",
            replaceText: "Clean replace two"
        ))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.enqueuedPCM16.count,
            enqueuedAfterInterrupt,
            "Late audio for interrupted turns must be blocked"
        )
        XCTAssertTrue(
            vm.activeTurns.allSatisfy { $0.output.isEmpty },
            "Late outputTranscript and replaceText frames for interrupted turns must be blocked"
        )
    }

    func testOutputTranscriptRepetitionLoopFlushesAudioCancelsPlaybackAndCleansCaption() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "direct_s2s"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(
            text: "โอเค โอเค โอเค โอเค",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1"
        ))
        let canceledTurn = await waitUntil { env.engine.cancelLivePlaybackTurnIds.contains(1) }
        XCTAssertTrue(canceledTurn)
        XCTAssertEqual(env.engine.flushPlaybackCount, 0, "repetition defense must be turn-scoped")
        XCTAssertTrue(env.ws.sentFrames.contains { frame in
            if case .cancelPlayback(let turnId) = frame { return turnId == 1 }
            return false
        })
        XCTAssertTrue(
            vm.activeTurns.allSatisfy { !$0.output.contains("โอเค") },
            "Dropped repetition loop must be cleared from captions"
        )

        let enqueuedBefore = env.engine.enqueuedPCM16.count
        let pcm = Data(repeating: 0x55, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.enqueuedPCM16.count,
            enqueuedBefore,
            "Loop-rejected turn audio must be blocked"
        )

        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello ขอบคุณขอบคุณขอบคุณ",
            turnId: 2,
            turnSeq: 2,
            segmentId: "s2"
        ))
        let repaired = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 2 && $0.output == "Hello" }
        }
        XCTAssertTrue(repaired, "Trailing repetition tail must be trimmed to the valid prefix")
        let canceledTurn2 = await waitUntil { env.engine.cancelLivePlaybackTurnIds.contains(2) }
        XCTAssertTrue(canceledTurn2)
        XCTAssertTrue(env.ws.sentFrames.contains { frame in
            if case .cancelPlayback(let turnId) = frame { return turnId == 2 }
            return false
        })
    }

    func testLateOutputTranscriptAndAudioAfterTurnCompleteCannotResurrectGhostTurn() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "direct_s2s"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        let committed = await waitUntil { vm.turns.count == 1 && vm.activeTurns.isEmpty }
        XCTAssertTrue(committed)

        env.ws.onFrame?(outputTranscriptFrame(text: "Ghost", turnId: 1, turnSeq: 1, segmentId: "s1"))
        let pcm = Data(repeating: 0x66, count: 640).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(vm.turns.count, 1)
        XCTAssertEqual(vm.turns.first?.translatedText, "สวัสดี")
        XCTAssertTrue(vm.activeTurns.isEmpty, "Late output after turnComplete must not resurrect a ghost turn")
        XCTAssertTrue(env.engine.enqueuedPCM16.isEmpty, "Late audio after turnComplete must stay blocked")

        env.ws.onFrame?(outputTranscriptFrame(text: "สบายดีไหม", turnId: 2, turnSeq: 2, segmentId: "s2"))
        let nextTurn = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 2 && $0.output == "สบายดีไหม" }
        }
        XCTAssertTrue(nextTurn)
    }

    func testLateInputTranscriptAfterTurnCompleteCannotCreateOrphanedLiveTurn() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(inputTranscriptFrame(text: "Hello", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        let committed = await waitUntil { vm.turns.count == 1 && vm.activeTurns.isEmpty }
        XCTAssertTrue(committed)

        // Late input frames for the already-completed turn must be dropped rather than
        // creating a stuck orphaned live card that no future turnComplete will drain.
        env.ws.onFrame?(inputTranscriptFrame(text: "Late tail", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(inputTranscriptFrame(
            text: "late provisional",
            turnId: 1,
            provisional: true,
            turnSeq: 1,
            segmentId: "s1"
        ))
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(vm.turns.count, 1)
        XCTAssertTrue(
            vm.activeTurns.isEmpty,
            "Late inputTranscript for completed turnId > 0 must not create an orphaned live card"
        )

        // Legacy default turnId 0 must never be blocked by the completed-turn guard.
        env.ws.onFrame?(inputTranscriptFrame(text: "Legacy", turnId: 0, turnSeq: nil, segmentId: nil))
        let legacyVisible = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 0 && $0.input == "Legacy" }
        }
        XCTAssertTrue(legacyVisible, "Legacy turnId 0 inputTranscript must still be accepted")
    }

    func testTurnCompleteSpeakerChangeDoesNotMixStaleSpeakerTuple() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        // Buffered turn carries Speaker 1 metadata, but completion reports Speaker 2.
        env.ws.onFrame?(inputTranscriptFrame(
            text: "Hello",
            turnId: 1,
            speakerId: "spk_1",
            speakerLabel: "Speaker 1",
            speakerColorIndex: 1,
            speakerVoiceStatus: .preset,
            turnSeq: 1,
            segmentId: "s1"
        ))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(turnCompleteFrame(
            turnId: 1,
            speakerId: "spk_2",
            turnSeq: 1,
            segmentId: "s1"
        ))
        _ = await assertWaitUntil { vm.turns.count == 1 }
        let first = vm.turns[0]
        XCTAssertEqual(first.speakerId, "spk_2")
        XCTAssertNil(
            first.speakerLabel,
            "Changed completion speaker must not inherit stale speakerLabel from the old speaker"
        )
        XCTAssertNil(
            first.speakerColorIndex,
            "Changed completion speaker must not inherit stale speakerColorIndex from the old speaker"
        )
        XCTAssertNil(
            first.speakerVoiceStatus,
            "Changed completion speaker must not inherit stale speakerVoiceStatus from the old speaker"
        )

        // A completion frame with a new speaker tuple uses only fields from that frame;
        // omitted fields must not fall back to the old buffered tuple.
        env.ws.onFrame?(inputTranscriptFrame(
            text: "Second",
            turnId: 2,
            speakerId: "spk_2",
            speakerLabel: "Old label",
            speakerColorIndex: 4,
            speakerVoiceStatus: .failed,
            turnSeq: 2,
            segmentId: "s2"
        ))
        env.ws.onFrame?(outputTranscriptFrame(text: "สอง", turnId: 2, turnSeq: 2, segmentId: "s2"))
        env.ws.onFrame?(turnCompleteFrame(
            turnId: 2,
            speakerId: "spk_3",
            speakerLabel: "Speaker 3",
            speakerColorIndex: 3,
            turnSeq: 2,
            segmentId: "s2"
        ))
        let secondCommitted = await waitUntil { vm.turns.count == 2 }
        XCTAssertTrue(secondCommitted)
        let second = vm.turns[1]
        XCTAssertEqual(second.speakerId, "spk_3")
        XCTAssertEqual(second.speakerLabel, "Speaker 3")
        XCTAssertEqual(second.speakerColorIndex, 3)
        XCTAssertNil(second.speakerVoiceStatus)
    }

    func testTurnCompleteKeepsTranslatingWhileLivePlaybackOrOutputActive() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 20,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        _ = await assertWaitUntil { vm.turns.count == 1 }
        XCTAssertEqual(
            vm.liveState,
            .translating,
            "Active playback must keep auto live in .translating after turnComplete"
        )

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { !vm.isPlayingLiveAudio }

        env.ws.onFrame?(outputTranscriptFrame(text: "สบายดีไหม", turnId: 2, turnSeq: 2, segmentId: "s2"))
        env.ws.onFrame?(turnCompleteFrame(turnId: 2, turnSeq: 2, segmentId: "s2"))
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening, "turnComplete with no playback/output must return to .listening")
    }

    func testPlaybackProgressTicksImmediatelyAndEndsBeforePlaybackStateWithTurnId() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true
        XCTAssertEqual(ConversationViewModel.playbackProgressTickIntervalMs, 100)

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        // 38,400 bytes @ 24 kHz PCM16 = 800 ms so slow CI can never drain before turnComplete.
        let pcm = Data(repeating: 0x77, count: 38_400).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        _ = await assertWaitUntil {
            vm.activePlaybackTargetLang == .th && env.engine.enqueuedPCM16.count == 1
        }

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 800,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        let immediateProgress = env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, let playedMs, let durationMs, let text, _, let audioEnded) = frame {
                return turnId == 1
                    && (playedMs ?? -1) < (durationMs ?? 0)
                    && durationMs == 800
                    && text == nil
                    && !audioEnded
            }
            return false
        }
        XCTAssertTrue(immediateProgress, "Playback start must emit an immediate progress tick with nil text for turnId > 0")

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        _ = await assertWaitUntil { vm.turns.count == 1 }

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { !vm.isPlayingLiveAudio }

        let frames = env.ws.sentFrames
        let endedIndex = frames.lastIndex { frame in
            if case .playbackState(let state, let turnId, _, _, _) = frame {
                return state == "ended" && turnId == 1
            }
            return false
        }
        XCTAssertNotNil(endedIndex, "Ended playbackState must include the single active turnId")
        let progressIndex = frames.lastIndex { frame in
            if case .playbackProgress(let turnId, _, _, let text, _, let audioEnded) = frame {
                return turnId == 1 && text == nil && audioEnded
            }
            return false
        }
        XCTAssertNotNil(progressIndex)
        if let endedIndex, let progressIndex {
            XCTAssertLessThan(
                progressIndex,
                endedIndex,
                "Terminal playback_progress must be sent before ended playbackState"
            )
        }
    }

    func testStandaloneHistoryReplayDoesNotSendLivePlaybackStateFrames() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        vm.replayingTurnId = "turn-history"
        env.engine.setHasPendingLivePlayback(false)
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 500,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { !vm.isPlayingLiveAudio }
        try? await Task.sleep(for: .milliseconds(20))

        let playbackStates = env.ws.sentFrames.compactMap { frame -> String? in
            if case .playbackState(let state, _, _, _, _) = frame { return state }
            return nil
        }
        XCTAssertTrue(
            playbackStates.isEmpty,
            "Standalone history WAV replay must not send live playbackState frames, got \(playbackStates)"
        )

        vm.replayingTurnId = nil
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 100,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        XCTAssertTrue(env.ws.sentFrames.contains { frame in
            if case .playbackState(let state, _, _, _, _) = frame { return state == "started" }
            return false
        })
    }

    func testGuardrailEventWithNilTurnIdPreservesUnrelatedCaptionAndProgress() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello",
            turnId: 2,
            sourceLang: .th,
            targetLang: .en,
            turnSeq: 2,
            segmentId: "s2"
        ))
        let pcm = Data(repeating: 0x33, count: 12_000).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        _ = await assertWaitUntil {
            vm.activePlaybackTargetLang == .th && env.engine.enqueuedPCM16.contains { $0.turnId == 1 }
        }
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 500,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        let progressStarted = await waitUntil(timeoutMs: 1_500) {
            env.ws.sentFrames.contains { frame in
                if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                    return turnId == 1 && !audioEnded
                }
                return false
            }
        }
        XCTAssertTrue(progressStarted)

        let flushBefore = env.engine.flushPlaybackCount
        env.ws.onFrame?(.guardrailEvent(
            turnId: nil,
            reason: "meta_commentary",
            detail: nil,
            action: "rejected",
            targetLang: .en,
            atMs: 100
        ))
        _ = await assertWaitUntil { vm.diagnostics.guardrailRejectCount == 1 }
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(
            env.engine.flushPlaybackCount,
            flushBefore,
            "Unrelated nil-turn guardrail rejection must not flush the active target's audio"
        )
        XCTAssertEqual(vm.activePlaybackTargetLang, .th)
        XCTAssertTrue(vm.activeTurns.contains { $0.turnId == 1 && $0.output == "สวัสดี" })
        XCTAssertTrue(vm.activeTurns.contains { $0.turnId == 2 && $0.output == "Hello" })
        XCTAssertFalse(env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame,
               turnId == 1,
               audioEnded {
                return true
            }
            return false
        })

        // Nil target flushes audio, but still must not wipe captions or cancel playback progress.
        env.ws.onFrame?(.guardrailEvent(
            turnId: nil,
            reason: "meta_commentary",
            detail: nil,
            action: "rejected",
            targetLang: nil,
            atMs: 120
        ))
        _ = await assertWaitUntil { vm.diagnostics.guardrailRejectCount == 2 }
        let flushed = await waitUntil { env.engine.flushPlaybackCount == flushBefore + 1 }
        XCTAssertTrue(flushed)
        XCTAssertTrue(vm.activeTurns.contains { $0.turnId == 1 && $0.output == "สวัสดี" })
        XCTAssertTrue(vm.activeTurns.contains { $0.turnId == 2 && $0.output == "Hello" })
        XCTAssertFalse(env.ws.sentFrames.contains { frame in
            if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame,
               turnId == 1,
               audioEnded {
                return true
            }
            return false
        })
    }

    func testOverlappingSimultaneousTurnsSyncActivePlaybackTargetToAudibleHead() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello",
            turnId: 2,
            sourceLang: .th,
            targetLang: .en,
            turnSeq: 2,
            segmentId: "s2"
        ))
        let pcmA = Data(repeating: 0x33, count: 2_400).base64EncodedString() // 50ms
        let pcmB = Data(repeating: 0x44, count: 38_400).base64EncodedString() // 800ms
        env.ws.onFrame?(.audio(base64Pcm24k: pcmA, turnId: 1, targetLang: .th))
        env.ws.onFrame?(.audio(base64Pcm24k: pcmB, turnId: 2, targetLang: .en))
        _ = await assertWaitUntil {
            env.engine.enqueuedPCM16.count == 2 && vm.activePlaybackTargetLang == .en
        }

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 850,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        let headHighlighted = await waitUntil(timeoutMs: 1_500) {
            vm.activePlaybackTargetLang == .th
                && env.ws.sentFrames.contains { frame in
                    if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                        return turnId == 1 && !audioEnded
                    }
                    return false
                }
        }
        XCTAssertTrue(headHighlighted, "Audible head turn 1 must highlight the Thai pane while turn 2 queues")

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        let nextHighlighted = await waitUntil(timeoutMs: 2_000) {
            vm.activePlaybackTargetLang == .en
                && env.ws.sentFrames.contains { frame in
                    if case .playbackProgress(let turnId, _, _, _, _, let audioEnded) = frame {
                        return turnId == 2 && !audioEnded
                    }
                    return false
                }
        }
        XCTAssertTrue(nextHighlighted, "Audible queued turn 2 must highlight the English pane once it starts")
    }

    func testNonFinalPartialLoopAllowsCleanReplaceTextAndFaithfulInterjectionPasses() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "gemini-live-translate",
            liveModel: .geminiLiveTranslate,
            liveTts: .sonioxTtsRtV2,
            engine: "gemini_live_translate",
            engineSubMode: "expressive_s2s"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        // Non-final partial trailing loop: repaired text is not permanently blacklisted.
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello ขอบคุณขอบคุณขอบคุณ",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1"
        ))
        let repaired = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 1 && $0.output == "Hello" }
        }
        XCTAssertTrue(repaired, "Non-final trailing repetition tail must be trimmed to the valid prefix")
        env.ws.onFrame?(outputTranscriptFrame(
            text: "",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1",
            replaceText: "Clean replacement"
        ))
        let replaced = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 1 && $0.output == "Clean replacement" }
        }
        XCTAssertTrue(replaced, "Non-final partial loop repair must allow a clean replaceText replacement")

        // Dropped whole-utterance loop is fenced, but a clean server replacement may still land.
        env.ws.onFrame?(outputTranscriptFrame(
            text: "โอเค โอเค โอเค โอเค",
            turnId: 3,
            turnSeq: 3,
            segmentId: "s3"
        ))
        let dropped = await waitUntil {
            !vm.activeTurns.contains { $0.turnId == 3 && !$0.output.isEmpty }
        }
        XCTAssertTrue(dropped, "Dropped repetition loop must be cleared from captions")
        env.ws.onFrame?(outputTranscriptFrame(
            text: "",
            turnId: 3,
            turnSeq: 3,
            segmentId: "s3",
            replaceText: "Recovered clean"
        ))
        let recovered = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 3 && $0.output == "Recovered clean" }
        }
        XCTAssertTrue(recovered, "Clean replaceText must land over a loop-fenced turn")

        // Faithful repeated interjection must not trigger repetition-loop defense.
        let flushBeforeFaithful = env.engine.flushPlaybackCount
        env.ws.onFrame?(inputTranscriptFrame(
            text: "No, no, no!",
            turnId: 2,
            sourceLang: .en,
            targetLang: .th,
            turnSeq: 2,
            segmentId: "s2"
        ))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "ไม่ ไม่ ไม่ ครับ",
            turnId: 2,
            sourceLang: .en,
            targetLang: .th,
            turnSeq: 2,
            segmentId: "s2"
        ))
        let faithful = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 2 && $0.output == "ไม่ ไม่ ไม่ ครับ" }
        }
        XCTAssertTrue(faithful)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.flushPlaybackCount,
            flushBeforeFaithful,
            "Faithful repeated interjection must not flush audio or cancel playback"
        )
        XCTAssertFalse(env.ws.sentFrames.contains { frame in
            if case .cancelPlayback(let turnId) = frame { return turnId == 2 }
            return false
        })
    }

    // MARK: - Telemetry & Guardrail Regression Fixes

    func testGuardrailRejectedTurnCompleteDoesNotAppendBlankTranslationAndLogsEmpty() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "direct_s2s"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(inputTranscriptFrame(text: "Hello", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        _ = await assertWaitUntil {
            vm.activeTurns.contains { $0.turnId == 1 && $0.output == "สวัสดี" }
        }

        env.ws.onFrame?(.guardrailEvent(
            turnId: 1,
            reason: "meta_commentary",
            detail: nil,
            action: "rejected",
            targetLang: .th,
            atMs: 100
        ))
        _ = await assertWaitUntil { vm.diagnostics.guardrailRejectCount == 1 }
        _ = await assertWaitUntil { vm.activeTurns.allSatisfy { $0.output.isEmpty } }
        XCTAssertTrue(
            vm.activeTurns.contains { $0.turnId == 1 && $0.input == "Hello" },
            "Rejected guardrail clears output while leaving buffered input intact"
        )

        env.ws.onFrame?(turnCompleteFrame(empty: false, turnId: 1, turnSeq: 1, segmentId: "s1"))
        let logged = await waitUntil {
            vm.loggedTurnTelemetryForTesting.contains { $0.turnId == 1 }
        }
        XCTAssertTrue(logged, "Rejected turnComplete must still emit telemetry")
        XCTAssertTrue(
            vm.turns.isEmpty,
            "Guardrail-rejected turn must never append a blank-translation history card"
        )
        let record = vm.loggedTurnTelemetryForTesting.first { $0.turnId == 1 }
        XCTAssertEqual(record?.empty, true, "Rejected turn must log empty=true")
    }

    func testTurnCompleteWithNonEmptyInputAndEmptyOutputDoesNotAppendBlankTranslation() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(inputTranscriptFrame(text: "Hello", turnId: 1, turnSeq: 1, segmentId: "s1"))
        _ = await assertWaitUntil {
            vm.activeTurns.contains { $0.turnId == 1 && $0.input == "Hello" }
        }

        env.ws.onFrame?(turnCompleteFrame(empty: false, turnId: 1, turnSeq: 1, segmentId: "s1"))
        let logged = await waitUntil {
            vm.loggedTurnTelemetryForTesting.contains { $0.turnId == 1 }
        }
        XCTAssertTrue(logged)
        XCTAssertTrue(
            vm.turns.isEmpty,
            "Turn with non-empty input and empty output must not append a blank translation card"
        )
        let record = vm.loggedTurnTelemetryForTesting.first { $0.turnId == 1 }
        XCTAssertEqual(record?.inChars, 5)
        XCTAssertEqual(record?.outChars, 0)
        XCTAssertEqual(record?.empty, true)
    }

    func testAudioThreadCaptureTelemetryCountsBothNonUIAndUIFramesWithoutDoubleCounting() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        let frameBase64 = Data(repeating: 0x11, count: 640).base64EncodedString()
        let nonUIFrame = makeCaptureEvent(
            frames: [frameBase64],
            sampleRate: 24_000,
            gateOpen: false,
            shielded: true,
            shieldReason: .activePlayback,
            rejectedNoiseConfidence: 0.8,
            shouldUpdateUI: false
        )
        let uiFrame = makeCaptureEvent(
            frames: [frameBase64],
            sampleRate: 24_000,
            gateOpen: false,
            shielded: true,
            shieldReason: .activePlayback,
            rejectedNoiseConfidence: 0.8,
            shouldUpdateUI: true
        )
        env.engine.onCaptureFrame?(nonUIFrame)
        env.engine.onCaptureFrame?(uiFrame)
        let uiProcessed = await waitUntil { vm.diagnostics.sampleRateHz == 24_000 }
        XCTAssertTrue(uiProcessed, "UI-throttled frame must still reach MainActor diagnostics")

        let counters = vm.sessionConnection.captureTelemetrySnapshot()
        XCTAssertEqual(counters.captureFramesIn, 2)
        XCTAssertEqual(counters.captureFramesSent, 2)
        XCTAssertEqual(counters.gateClosedMs, 40)
        XCTAssertEqual(counters.shieldedMs, 40)
        XCTAssertEqual(counters.rejectedNoiseFrames, 2)
    }

    func testStartupVpioSpinUpDoesNotCountFlipButMidSessionFlipsDo() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setVoiceProcessingActive(false)

        await vm.startAutoLive()
        XCTAssertEqual(vm.sessionVpioFlipCountForTesting, 0)

        // Startup false -> true is VPIO baseline establishment, not a mid-session flip.
        env.engine.setVoiceProcessingActive(true)
        env.engine.emitStateChangeForTesting()
        _ = await assertWaitUntil { vm.diagnostics.aecActive }
        XCTAssertEqual(
            vm.sessionVpioFlipCountForTesting,
            0,
            "Startup VPIO spin-up must not be logged as a flip"
        )

        // Mid-session true -> false -> true flips are real and must be counted.
        env.engine.setVoiceProcessingActive(false)
        env.engine.emitStateChangeForTesting()
        _ = await assertWaitUntil { !vm.diagnostics.aecActive }
        XCTAssertEqual(vm.sessionVpioFlipCountForTesting, 1)

        env.engine.setVoiceProcessingActive(true)
        env.engine.emitStateChangeForTesting()
        _ = await assertWaitUntil { vm.diagnostics.aecActive }
        XCTAssertEqual(vm.sessionVpioFlipCountForTesting, 2)
    }

    func testManualFallbackErrorReasonMapsAPIAndURLErrorsToZeroPIITokens() {
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.unauthorized(nil)),
            "http_401"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.unauthorized("token rejected")),
            "http_401"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.httpStatus(422, "bad body")),
            "http_422"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.httpStatus(429, "rate limited")),
            "http_429"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.httpStatus(503, "unavailable")),
            "http_503"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.httpStatus(399, "odd")),
            "http_error"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.httpStatus(600, "odd")),
            "http_error"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.decodingFailed),
            "decoding"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.responseTooLarge(1024)),
            "response_too_large"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.invalidBaseURL),
            "invalid_url"
        )
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: KhuuAPIError.transport("opaque detail")),
            "transport"
        )

        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.timedOut)), "timeout")
        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.notConnectedToInternet)), "offline")
        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.networkConnectionLost)), "offline")
        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.cannotConnectToHost)), "offline")
        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.cannotFindHost)), "offline")
        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.dnsLookupFailed)), "offline")
        XCTAssertEqual(ConversationViewModel.manualFallbackErrorReason(for: URLError(.badURL)), "url_error")
        XCTAssertEqual(
            ConversationViewModel.manualFallbackErrorReason(for: NSError(domain: "test", code: 1)),
            "error"
        )
    }

    // MARK: - Wave 2: Supervised Auto Live recovery & self-healing

    func testRetryableDegradedSnapshotKeepsSupervisedAutoLiveWhileNonRetryableTearsDown() async {
        // Retryable degraded: Auto Live stays alive in supervised reconnecting state.
        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.onFrame?(readyFrame())
            _ = await assertWaitUntil { vm.liveState == .listening }

            let retryable = WebSocketRecoverySnapshot(
                phase: .degraded,
                attempt: 5,
                maxAttempts: 5,
                message: "Connection lost. Retrying.",
                isRetryableDegraded: true
            )
            env.ws.emitRecoverySnapshot(retryable)
            let supervised = await waitUntil {
                vm.liveState == .reconnecting
                    && vm.sessionConnection.lastRecoveryPhase == .degraded
            }
            XCTAssertTrue(supervised, "retryable degraded must keep Auto Live supervised in .reconnecting")
            XCTAssertEqual(vm.liveMode, "auto")
            XCTAssertTrue(vm.isAutoLiveActive)
            XCTAssertEqual(vm.sessionConnection.lastRecoveryMessage, "Connection lost. Retrying.")
            XCTAssertFalse(vm.isStreamStalled)

            env.ws.onDisconnected?("Connection lost. Retrying.")
            let paused = await waitUntil {
                vm.liveState == .reconnecting && vm.errorMessage == "Connection lost. Retrying."
            }
            XCTAssertTrue(paused, "retryable degraded disconnect must enter offline pause")
            XCTAssertEqual(vm.liveMode, "auto", "retryable degraded disconnect must not tear down Auto Live")
            XCTAssertTrue(vm.isAutoLiveActive)
            XCTAssertGreaterThanOrEqual(env.engine.flushPlaybackCount, 1, "offline pause must flush stale playback")
        }

        // Non-retryable degraded: existing terminal teardown semantics stay unchanged.
        do {
            let env = makeEnv()
            defer { env.cleanup() }
            let vm = env.vm

            await vm.startAutoLive()
            env.ws.emitRecoverySnapshot(
                WebSocketRecoverySnapshot(
                    phase: .degraded,
                    attempt: 5,
                    maxAttempts: 5,
                    message: "Connection lost. Unable to reconnect."
                )
            )
            let cleared = await waitUntil { vm.liveState == .idle }
            XCTAssertTrue(cleared, "non-retryable degraded must clear liveState to .idle")
            XCTAssertEqual(vm.sessionConnection.lastRecoveryPhase, .degraded)

            env.ws.onDisconnected?("Connection lost. Unable to reconnect.")
            let tornDown = await waitUntil {
                vm.liveMode == nil && vm.liveState == .idle
                    && vm.errorMessage == "Connection lost. Unable to reconnect."
            }
            XCTAssertTrue(tornDown, "non-retryable degraded disconnect must tear down the session")
        }
    }

    func testSocketOnlyFramesDoNotResetTranslationStallTracking() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(phase: .connected))
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี"))
        _ = await assertWaitUntil { vm.liveState == .translating }

        let base = ProcessInfo.processInfo.systemUptime * 1000.0
        vm.evaluateStreamWatchdog(nowMs: base)
        vm.evaluateStreamWatchdog(nowMs: base + ConversationViewModel.streamStallThresholdMs + 500)
        XCTAssertTrue(vm.isStreamStalled)
        XCTAssertTrue(vm.diagnostics.isStreamStalled)

        env.ws.onFrame?(.health(LiveHealthEvent(
            code: .asrStall,
            severity: "warn",
            message: "slow",
            detail: "consecutiveStalls=1"
        )))
        env.ws.onFrame?(.devTelemetry(LiveTurnTelemetry(turnId: 1)))
        env.ws.onFrame?(.turnProgress(turnId: 1))
        try? await Task.sleep(for: .milliseconds(50))

        XCTAssertTrue(vm.isStreamStalled, ".health/.devTelemetry/.turnProgress must not reset translation stall")
        XCTAssertTrue(vm.diagnostics.isStreamStalled)

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดีครับ"))
        let cleared = await waitUntil { !vm.isStreamStalled && !vm.diagnostics.isStreamStalled }
        XCTAssertTrue(cleared, "genuine outputTranscript must clear translation stall")
    }

    func testPlaybackEndAfterTurnCompleteReconcilesTranslatingToListening() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 20,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        _ = await assertWaitUntil { vm.turns.count == 1 }
        XCTAssertEqual(vm.liveState, .translating)

        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening, "playback end after turnComplete must reconcile stuck .translating")
    }

    func testAsrStallConsecutiveStallsTriggersWatchdogForceReconnect() async {
        XCTAssertEqual(
            SessionConnectionStore.parseConsecutiveStalls(
                from: "loudSpeechRunMs=18200 sinceLastAcceptedTokenMs=18400 consecutiveStalls=2"
            ),
            2
        )
        XCTAssertEqual(
            SessionConnectionStore.parseConsecutiveStalls(from: "foo=1;consecutiveStalls=3"),
            3
        )
        XCTAssertEqual(SessionConnectionStore.parseConsecutiveStalls(from: "consecutiveStalls=1"), 1)
        XCTAssertEqual(SessionConnectionStore.parseConsecutiveStalls(from: "foo=1"), 0)
        XCTAssertEqual(SessionConnectionStore.parseConsecutiveStalls(from: "consecutiveStalls=0"), 0)
        XCTAssertEqual(SessionConnectionStore.parseConsecutiveStalls(from: nil), 0)

        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        await vm.startAutoLive()
        let before = env.ws.forceReconnectCount

        env.ws.onFrame?(.health(LiveHealthEvent(
            code: .asrStall,
            severity: "warn",
            message: "Reconnecting to recover translation.",
            detail: "loudSpeechRunMs=18200 sinceLastAcceptedTokenMs=18400 consecutiveStalls=2"
        )))
        let forced = await waitUntil { env.ws.forceReconnectReasons.contains(.watchdog) }
        XCTAssertTrue(forced, "consecutiveStalls >= 2 must force a watchdog reconnect")
        XCTAssertEqual(env.ws.forceReconnectCount, before + 1)

        env.ws.onFrame?(.health(LiveHealthEvent(
            code: .asrStall,
            severity: "warn",
            message: "catching up",
            detail: "consecutiveStalls=1"
        )))
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(env.ws.forceReconnectCount, before + 1, "single asr_stall must not force reconnect")
    }

    func testPlaybackProgressOmitsTextForPositiveTurnId() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        let pcm = Data(repeating: 0x77, count: 9_600).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        _ = await assertWaitUntil {
            vm.activePlaybackTargetLang == .th && env.engine.enqueuedPCM16.count == 1
        }
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 200,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }

        let gotProgress = await waitUntil(timeoutMs: 1_500) {
            env.ws.sentFrames.contains { frame in
                if case .playbackProgress(let turnId, _, _, _, _, _) = frame {
                    return turnId == 1
                }
                return false
            }
        }
        XCTAssertTrue(gotProgress, "expected a playback_progress frame for turn 1")

        env.ws.onFrame?(turnCompleteFrame(turnId: 1, turnSeq: 1, segmentId: "s1"))
        _ = await assertWaitUntil { vm.turns.count == 1 }
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { !vm.isPlayingLiveAudio }
        let terminalArrived = await waitUntil {
            env.ws.sentFrames.contains { frame in
                if case .playbackProgress(let turnId, _, _, let text, _, let audioEnded) = frame {
                    return turnId == 1 && audioEnded && text == nil
                }
                return false
            }
        }
        XCTAssertTrue(terminalArrived, "terminal playback_progress must omit text for turnId > 0")

        let progressFrames = env.ws.sentFrames.compactMap { frame -> (turnId: Int?, text: String?, ended: Bool)? in
            if case .playbackProgress(let turnId, _, _, let text, _, let audioEnded) = frame {
                return (turnId, text, audioEnded)
            }
            return nil
        }
        XCTAssertFalse(progressFrames.isEmpty)
        for frame in progressFrames where (frame.turnId ?? 0) > 0 {
            XCTAssertNil(frame.text, "playback_progress for turnId > 0 must omit redundant full-transcript text")
        }
    }

    func testPauseAutoLiveForOfflineClearsTransientTurnAndProgressState() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        // Guardrail rejection populates completed/rejected + guardrail reason maps.
        env.ws.onFrame?(.guardrailEvent(
            turnId: 9,
            reason: "meta_commentary",
            detail: nil,
            action: "rejected",
            targetLang: .th,
            atMs: 100
        ))
        _ = await assertWaitUntil { vm.diagnostics.guardrailRejectCount == 1 }

        // Populate active turn, target-language map, pending playback progress, and hold state.
        env.ws.onFrame?(inputTranscriptFrame(text: "Hello", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        let pcm = Data(repeating: 0x33, count: 19_200).base64EncodedString()
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 400,
            hardwareTailMs: 120
        ))
        env.engine.onCaptureFrame?(makeCaptureEvent(gateOpen: true, shouldUpdateUI: true))

        let populated = await waitUntil {
            let snapshot = vm.transientSessionStateSnapshotForTesting
            return snapshot.activeTurnsCount == 1
                && snapshot.turnTargetLangById[1] == .th
                && snapshot.pendingPlaybackProgressTurnIds == [1]
                && snapshot.isPlaybackProgressTaskRunning
                && snapshot.completedOrRejectedTurnIds == [9]
                && snapshot.guardrailRejectedReasonByTurnId == [9: "guardrail_meta_commentary"]
                && snapshot.lastTurnCommitMonotonicMs != nil
                && snapshot.wasGateOpenLastFrame
                && vm.isPlayingLiveAudio
        }
        XCTAssertTrue(populated, "precondition: transient state must be populated before offline pause")
        if !populated { return }

        let flushBefore = env.engine.flushPlaybackCount
        let clearCapturedBefore = env.engine.clearCapturedTurnAudioCount
        let stopCaptureBefore = env.engine.stopCaptureCount

        env.ws.emitRecoverySnapshot(WebSocketRecoverySnapshot(phase: .offline, message: "Offline"))
        env.ws.onDisconnected?("Offline")
        let paused = await waitUntil {
            vm.liveState == .reconnecting
                && vm.errorMessage == "Offline"
                && vm.transientSessionStateSnapshotForTesting.activeTurnsCount == 0
        }
        XCTAssertTrue(paused, "supervised offline disconnect must pause Auto Live and clear active turns")

        let snapshot = vm.transientSessionStateSnapshotForTesting
        XCTAssertEqual(snapshot.activeTurnsCount, 0)
        XCTAssertTrue(snapshot.pendingPlaybackProgressTurnIds.isEmpty)
        XCTAssertFalse(snapshot.isPlaybackProgressTaskRunning)
        XCTAssertTrue(snapshot.turnTargetLangById.isEmpty)
        XCTAssertTrue(snapshot.completedOrRejectedTurnIds.isEmpty)
        XCTAssertTrue(snapshot.guardrailRejectedReasonByTurnId.isEmpty)
        XCTAssertEqual(snapshot.pendingConfirmedSpeechFrames, 0)
        XCTAssertFalse(snapshot.pendingConfirmedSpeechFlushScheduled)
        XCTAssertNil(snapshot.lastTurnCommitMonotonicMs)
        XCTAssertFalse(snapshot.wasGateOpenLastFrame)
        XCTAssertFalse(vm.isPlayingLiveAudio)
        XCTAssertNil(vm.activePlaybackTargetLang)
        XCTAssertGreaterThanOrEqual(env.engine.flushPlaybackCount, flushBefore + 1)
        XCTAssertGreaterThanOrEqual(env.engine.clearCapturedTurnAudioCount, clearCapturedBefore + 1)
        XCTAssertGreaterThanOrEqual(env.engine.stopCaptureCount, stopCaptureBefore + 1)

        // A cancelled/reset progress loop must not emit stale playback_progress frames.
        let sentCountAfterPause = env.ws.sentFrames.count
        try? await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(env.ws.sentFrames.count, sentCountAfterPause)
    }

    func testEngineErrorSchedulesCaptureHealRetryWhenAutoLiveCaptureIsDead() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }
        env.engine.setCapturing(false)
        let before = env.engine.startCaptureCount

        env.engine.onEngineError?("capture pipeline failed")
        let healed = await waitUntil(timeoutMs: 2_500) {
            env.engine.startCaptureCount > before
        }
        XCTAssertTrue(healed, "onEngineError with dead capture must schedule delayed capture heal")
        XCTAssertNotNil(vm.errorMessage)
    }

    // MARK: - Live session race hardening regression tests

    func testStaleOnReconnectingAfterReadyDoesNotResetHandshakeBuffer() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.currentSocketAttemptID = 7
        env.ws.onFrame?(readyFrame())
        let listening = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(listening, "ready must enter .listening")
        let readyHealth = vm.handshakeBufferHealthForTesting
        XCTAssertTrue(readyHealth.isReady)
        XCTAssertEqual(readyHealth.mode, "auto")

        // A late reconnect callback for the already-ready socket attempt must be
        // dropped instead of resetting handshakeBuffer to auto-reconnect / isReady=false.
        env.ws.onReconnecting?(1)
        try? await Task.sleep(for: .milliseconds(50))

        let healthAfter = vm.handshakeBufferHealthForTesting
        XCTAssertTrue(healthAfter.isReady, "stale onReconnecting must not clear readiness")
        XCTAssertEqual(healthAfter.mode, "auto", "stale onReconnecting must not reset handshake mode")
        XCTAssertEqual(vm.liveState, .listening)
        XCTAssertEqual(vm.diagnostics.wsReconnectCount, 0)
        XCTAssertEqual(env.engine.flushPlaybackCount, 0)
    }

    func testSimultaneousGuardrailFallbackUnblocksTurnAudioWithoutFlushingSibling() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "gemini-live-translate",
            liveModel: .geminiLiveTranslate,
            liveTts: .sonioxTtsRtV2,
            engine: "gemini_live_translate",
            engineSubMode: "expressive_s2s"
        ))
        let ready = await waitUntil { vm.liveState == .listening }
        XCTAssertTrue(ready)

        let pcm = Data(repeating: 0x33, count: 640).base64EncodedString()
        // Sibling turn 2 is actively queued/playing.
        env.ws.onFrame?(outputTranscriptFrame(
            text: "สวัสดี",
            turnId: 2,
            sourceLang: .en,
            targetLang: .th,
            turnSeq: 2,
            segmentId: "s2"
        ))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 2, targetLang: .th))
        let siblingQueued = await waitUntil {
            vm.activePlaybackTargetLang == .th
                && env.engine.enqueuedPCM16.contains { $0.turnId == 2 }
        }
        XCTAssertTrue(siblingQueued)

        // Turn 1 gets audio queued, then triggers client repetition defense (blocked).
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1"
        ))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        let turn1Queued = await waitUntil {
            env.engine.enqueuedPCM16.contains { $0.turnId == 1 }
        }
        XCTAssertTrue(turn1Queued)
        env.ws.onFrame?(outputTranscriptFrame(
            text: "",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1",
            replaceText: "Hello ขอบคุณขอบคุณขอบคุณ"
        ))
        let repetitionHandled = await waitUntil {
            env.ws.sentFrames.contains { frame in
                if case .cancelPlayback(let turnId) = frame { return turnId == 1 }
                return false
            }
        }
        XCTAssertTrue(repetitionHandled, "repetition defense must block/cancel turn 1")

        let enqueuedWhileBlocked = env.engine.enqueuedPCM16.count
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(
            env.engine.enqueuedPCM16.count,
            enqueuedWhileBlocked,
            "Repetition-blocked turn 1 audio must be gated before fallback"
        )

        let flushBeforeFallback = env.engine.flushPlaybackCount
        env.ws.onFrame?(.guardrailEvent(
            turnId: 1,
            reason: "meta_commentary",
            detail: nil,
            action: "fallback",
            targetLang: .th,
            atMs: 100
        ))
        let fallbackHandled = await waitUntil { vm.diagnostics.guardrailRejectCount == 1 }
        XCTAssertTrue(fallbackHandled)
        XCTAssertEqual(
            env.engine.flushPlaybackCount,
            flushBeforeFallback,
            "fallback must not globally flush a sibling turn's audio"
        )
        XCTAssertTrue(
            vm.activeTurns.contains { $0.turnId == 2 && $0.output == "สวัสดี" },
            "fallback must preserve the sibling turn caption"
        )

        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        let rescuedQueued = await waitUntil {
            env.engine.enqueuedPCM16.filter { $0.turnId == 1 }.count >= 2
        }
        XCTAssertTrue(rescuedQueued, "fallback guardrail must unblock rescued turn audio")
    }

    func testGuardrailEventRejectedNotifiesTurnCompletionAndRoutesToControlLiveness() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(phase: .connected))
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(
            text: "สวัสดี",
            turnId: 1,
            turnSeq: 1,
            segmentId: "s1"
        ))
        _ = await assertWaitUntil { vm.liveState == .translating }
        let baseMs = ProcessInfo.processInfo.systemUptime * 1000.0
        vm.evaluateStreamWatchdog(nowMs: baseMs)
        vm.evaluateStreamWatchdog(nowMs: baseMs + ConversationViewModel.streamStallThresholdMs + 500)
        XCTAssertTrue(vm.isStreamStalled)

        env.ws.onFrame?(.guardrailEvent(
            turnId: 1,
            reason: "meta_commentary",
            detail: nil,
            action: "rejected",
            targetLang: .th,
            atMs: 100
        ))
        let rejectedHandled = await waitUntil { vm.diagnostics.guardrailRejectCount == 1 }
        XCTAssertTrue(rejectedHandled)
        XCTAssertTrue(
            env.engine.notifyTurnCompletedTurnIds.contains(1),
            "rejected guardrail must clear turn-scoped modelResponding"
        )
        XCTAssertTrue(
            env.engine.cancelLivePlaybackTurnIds.contains(1),
            "rejected guardrail must cancel only that turn's live playback"
        )
        XCTAssertTrue(
            vm.isStreamStalled,
            "guardrailEvent must route to control-liveness and not reset translation stall"
        )

        // Empty turnComplete with no buffered original/translated text is control traffic too.
        env.ws.onFrame?(turnCompleteFrame(empty: true, turnId: 2))
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertTrue(
            vm.isStreamStalled,
            "empty turnComplete must not reset translation-stall watchdog"
        )
    }

    func testCaptureHealRetryCountResetsAfterSuccessfulCaptureHeal() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.engine.setCapturing(false)
        env.engine.onEngineError?("capture pipeline failed")
        let scheduled = await waitUntil { vm.captureHealRetryCountForTesting == 1 }
        XCTAssertTrue(scheduled, "dead capture must schedule a bounded capture heal retry")

        env.engine.setCapturing(true)
        env.engine.emitStateChangeForTesting()
        let reset = await waitUntil { vm.captureHealRetryCountForTesting == 0 }
        XCTAssertTrue(reset, "successful capture start/heal must reset the retry budget")
    }

    func testToggleAutoLiveCancelsInFlightStartup() async {
        let gate = OSAllocatedUnfairLock<CheckedContinuation<Bool, Never>?>(initialState: nil)
        let env = makeEnv(micPermissionProvider: {
            await withCheckedContinuation { continuation in
                gate.withLock { $0 = continuation }
            }
        })
        defer { env.cleanup() }
        let vm = env.vm

        vm.toggleAutoLive()
        let pendingPermission = await waitUntil(timeoutMs: 2_000) {
            gate.withLock { $0 != nil }
        }
        XCTAssertTrue(pendingPermission, "toggleAutoLive must await async permission startup")

        // Second tap while startup is in flight cancels it and transitions to idle.
        vm.toggleAutoLive()
        gate.withLock { continuation in
            continuation?.resume(returning: true)
            continuation = nil
        }
        try? await Task.sleep(for: .milliseconds(100))

        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertTrue(env.ws.connectedOptions.isEmpty)
        XCTAssertEqual(env.engine.startCaptureCount, 0)
    }

    func testManualCaptureStartFailureRollsBackUIWithFeedback() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        env.engine.setCapturing(false)

        await vm.startManualTurn(for: .en)
        let rolledBack = await waitUntil(timeoutMs: 1_500) {
            vm.liveMode == nil && vm.liveState == .idle
        }
        XCTAssertTrue(rolledBack, "failed manual capture start must roll back to idle")
        XCTAssertNotNil(vm.errorMessage, "failed manual capture start must surface user feedback")
        XCTAssertEqual(vm.recordingElapsedSeconds, 0)
        XCTAssertGreaterThanOrEqual(env.engine.stopAllCount, 1)
    }

    func testManualLatchCleansUpOnBackgrounding() async {
        let env = makeEnv(manualFallbackDelayMs: 5_000)
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startManualTurn(for: .en)
        XCTAssertEqual(vm.liveMode, "manual")
        XCTAssertEqual(vm.liveState, .speaking)

        vm.handleAppDidEnterBackground()
        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(vm.recordingElapsedSeconds, 0)
        XCTAssertGreaterThanOrEqual(env.engine.stopAllCount, 1)
        XCTAssertEqual(env.api.voiceTurnCallCount, 0)

        try? await Task.sleep(for: .milliseconds(1_100))
        XCTAssertNil(vm.liveMode)
        XCTAssertEqual(vm.liveState, .idle)
        XCTAssertEqual(vm.recordingElapsedSeconds, 0)
    }

    func testSimultaneousPlaybackEndDoesNotEmitTurnlessEndedPlaybackState() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "simultaneous"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        let pcm = Data(repeating: 0x33, count: 640).base64EncodedString()
        env.ws.onFrame?(outputTranscriptFrame(text: "สวัสดี", turnId: 1, turnSeq: 1, segmentId: "s1"))
        env.ws.onFrame?(outputTranscriptFrame(
            text: "Hello",
            turnId: 2,
            sourceLang: .th,
            targetLang: .en,
            turnSeq: 2,
            segmentId: "s2"
        ))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 1, targetLang: .th))
        env.ws.onFrame?(.audio(base64Pcm24k: pcm, turnId: 2, targetLang: .en))
        _ = await assertWaitUntil {
            env.engine.enqueuedPCM16.contains { $0.turnId == 1 }
                && env.engine.enqueuedPCM16.contains { $0.turnId == 2 }
        }
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: true,
            isSpeakerAudible: true,
            remainingMs: 40,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { vm.isPlayingLiveAudio }
        env.engine.onPlaybackStateChanged?(PlaybackStateEvent(
            isPlaying: false,
            isSpeakerAudible: false,
            remainingMs: 0,
            hardwareTailMs: 120
        ))
        _ = await assertWaitUntil { !vm.isPlayingLiveAudio }
        try? await Task.sleep(for: .milliseconds(30))

        XCTAssertFalse(
            env.ws.sentFrames.contains { frame in
                if case .playbackState(let state, let turnId, _, _, _) = frame {
                    return state == "ended" && turnId == nil
                }
                return false
            },
            "Multiple pending turns must rely on per-turn playback_progress, never turn-less ended playbackState"
        )
    }

    // MARK: - Watchdog false-positive and guardrail fallback caption repair

    func testWatchdogConfirmedSpeechFrameRejectsHangoverHumAndNoiseButAcceptsSpeech() {
        let hangoverNeuralOn = makeCaptureEvent(
            frameRms: 0.05,
            gateOpen: true,
            isActiveSpeech: false
        )
        XCTAssertFalse(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(
                hangoverNeuralOn,
                neuralVadEnabled: true
            ),
            "Gate hangover frames (gateOpen true, isActiveSpeech false) must not arm the watchdog"
        )
        let hangoverNeuralOff = makeCaptureEvent(
            frameRms: 0.05,
            gateOpen: true,
            isActiveSpeech: false
        )
        XCTAssertFalse(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(
                hangoverNeuralOff,
                neuralVadEnabled: false
            )
        )

        let hum = makeCaptureEvent(
            frameRms: 0.002,
            noiseFloor: 0.003,
            gateOpen: true,
            speechConfidence: 0.1,
            isActiveSpeech: true
        )
        XCTAssertFalse(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(hum, neuralVadEnabled: true),
            "0.002 room hum below the 0.008 RMS floor must not arm the watchdog"
        )
        XCTAssertFalse(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(hum, neuralVadEnabled: false)
        )

        let rejectedNoise = makeCaptureEvent(
            frameRms: 0.02,
            noiseFloor: 0.003,
            gateOpen: true,
            speechConfidence: 0.2,
            rejectedNoiseConfidence: 0.8,
            isActiveSpeech: true
        )
        XCTAssertFalse(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(rejectedNoise, neuralVadEnabled: true),
            "SoundAnalysis-rejected noise must not arm the watchdog when neural VAD is enabled"
        )

        let realSpeech = makeCaptureEvent(
            frameRms: 0.015,
            noiseFloor: 0.003,
            gateOpen: true,
            speechConfidence: 0.2,
            rejectedNoiseConfidence: 0.1,
            isActiveSpeech: true
        )
        XCTAssertTrue(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(realSpeech, neuralVadEnabled: true)
        )
        XCTAssertTrue(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(realSpeech, neuralVadEnabled: false)
        )

        let softSpeech = makeCaptureEvent(
            frameRms: 0.004,
            noiseFloor: 0.003,
            gateOpen: true,
            speechConfidence: 0.6,
            rejectedNoiseConfidence: 0.1,
            isActiveSpeech: true
        )
        XCTAssertTrue(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(softSpeech, neuralVadEnabled: true),
            "Soft neural-VAD-confirmed speech must still arm the watchdog"
        )
        XCTAssertFalse(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(softSpeech, neuralVadEnabled: false),
            "Soft 0.004 RMS needs neural VAD confirmation to pass the watchdog RMS gate"
        )

        // Loud ambient room (noiseFloor 0.045): floor-derived threshold must be capped at 0.026
        // so real 0.030 RMS speech still arms the watchdog even with low neural confidence.
        let noisyRoomSpeech = makeCaptureEvent(
            frameRms: 0.030,
            noiseFloor: 0.045,
            gateOpen: true,
            speechConfidence: 0.2,
            rejectedNoiseConfidence: 0.1,
            isActiveSpeech: true
        )
        XCTAssertTrue(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(noisyRoomSpeech, neuralVadEnabled: true)
        )
        XCTAssertTrue(
            ConversationViewModel.isWatchdogConfirmedSpeechFrame(noisyRoomSpeech, neuralVadEnabled: false)
        )
    }

    func testNonEmptyTurnCompleteClearsQueuedConfirmedSpeechFramesForPostTurnWatchdog() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm

        await vm.startAutoLive()
        env.ws.setRecoverySnapshot(WebSocketRecoverySnapshot(phase: .connected))
        env.ws.onFrame?(readyFrame())
        _ = await assertWaitUntil { vm.liveState == .listening }

        env.ws.onFrame?(outputTranscriptFrame(text: "Hello", turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        _ = await assertWaitUntil {
            vm.activeTurns.contains { $0.turnId == 1 && $0.output == "Hello" }
        }

        // Queue a non-empty turnComplete, then synchronously enqueue 1,200ms of active
        // speech frames behind it so the pending flush task is armed before turnComplete runs.
        env.ws.onFrame?(turnCompleteFrame(empty: false, turnId: 1, turnSeq: 1, segmentId: "seg-1"))
        for _ in 0..<60 {
            env.engine.onCaptureFrame?(makeCaptureEvent(
                frameRms: 0.02,
                noiseFloor: 0.003,
                gateOpen: true,
                speechConfidence: 0.9,
                rejectedNoiseConfidence: 0.05,
                isActiveSpeech: true
            ))
        }
        XCTAssertGreaterThan(
            vm.transientSessionStateSnapshotForTesting.pendingConfirmedSpeechFrames,
            0,
            "Capture frames must be queued before the inbound turnComplete is processed"
        )

        let settled = await waitUntil {
            vm.turns.count == 1
                && vm.liveState == .listening
                && vm.transientSessionStateSnapshotForTesting.pendingConfirmedSpeechFrames == 0
        }
        XCTAssertTrue(settled, "Non-empty turnComplete must clear queued confirmed-speech frames")
        XCTAssertEqual(vm.transientSessionStateSnapshotForTesting.pendingConfirmedSpeechFrames, 0)
        XCTAssertFalse(vm.transientSessionStateSnapshotForTesting.pendingConfirmedSpeechFlushScheduled)

        // Post-turn hangover frames keep gateOpen true but are not active speech.
        for _ in 0..<80 {
            env.engine.onCaptureFrame?(makeCaptureEvent(
                frameRms: 0.0008,
                noiseFloor: 0.003,
                gateOpen: true,
                speechConfidence: 0.05,
                rejectedNoiseConfidence: 0.05,
                isActiveSpeech: false
            ))
        }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(vm.transientSessionStateSnapshotForTesting.pendingConfirmedSpeechFrames, 0)

        let baseMs = ProcessInfo.processInfo.systemUptime * 1000.0
        vm.evaluateStreamWatchdog(nowMs: baseMs + 12_500)
        XCTAssertFalse(vm.isStreamStalled, "Post-turn hangover must not arm a 12s deaf-ASR stall")
        XCTAssertFalse(
            env.ws.forceReconnectReasons.contains(.watchdog),
            "Post-turn hangover must not trigger a false watchdog reconnect"
        )
    }

    func testGuardrailFallbackRepetitionLoopClearsCaptionsAndKeepsTurnAliveForRescue() async {
        let env = makeEnv()
        defer { env.cleanup() }
        let vm = env.vm
        vm.settings.autoPlayAudio = true

        await vm.startAutoLive()
        env.ws.onFrame?(readyFrame(
            model: "soniox-stt-rt-v6+soniox_sts_v6+soniox-tts-rt-v2",
            liveModel: .sonioxStsV6,
            liveTts: .sonioxTtsRtV2,
            engine: "soniox_sts_v6",
            engineSubMode: "direct_s2s"
        ))
        _ = await assertWaitUntil { vm.liveState == .listening }

        // Seed corrupted output directly in the live turn buffer so the fallback handler
        // is tested independently of client-side outputTranscript repetition defense.
        let buffer = vm.transcriptStage.turnBuffer
        buffer.appendInput(text: "Hello", turnId: 1, sourceLang: .en, targetLang: .th)
        buffer.replaceOutput(text: "Hello ขอบคุณขอบคุณขอบคุณ", turnId: 1)
        vm.activeTurns = buffer.getActiveTurns()
        XCTAssertEqual(vm.activeTurns.first { $0.turnId == 1 }?.output, "Hello ขอบคุณขอบคุณขอบคุณ")

        env.ws.onFrame?(.guardrailEvent(
            turnId: 1,
            reason: "repetition_loop",
            detail: nil,
            action: "fallback",
            targetLang: .th,
            atMs: 100
        ))
        let cleaned = await waitUntil {
            vm.diagnostics.guardrailRejectCount == 1
                && vm.activeTurns.contains { $0.turnId == 1 && $0.output == "Hello" }
        }
        XCTAssertTrue(cleaned, "Fallback repetition_loop must immediately deloop the buffered caption")
        XCTAssertEqual(
            vm.activeTurns.first { $0.turnId == 1 }?.input,
            "Hello",
            "Delooping output must preserve the buffered source input"
        )
        XCTAssertFalse(
            vm.transientSessionStateSnapshotForTesting.completedOrRejectedTurnIds.contains(1),
            "Fallback must keep the turn slot open for the rescued replaceText"
        )

        // Whole-utterance repetition loop is cleared entirely while the turn stays alive.
        buffer.appendInput(text: "Okay", turnId: 2, sourceLang: .en, targetLang: .th)
        buffer.replaceOutput(text: "โอเค โอเค โอเค โอเค", turnId: 2)
        vm.activeTurns = buffer.getActiveTurns()
        env.ws.onFrame?(.guardrailEvent(
            turnId: 2,
            reason: "repetition_loop",
            detail: nil,
            action: "fallback",
            targetLang: .th,
            atMs: 120
        ))
        let dropped = await waitUntil {
            vm.diagnostics.guardrailRejectCount == 2
                && vm.activeTurns.contains { $0.turnId == 2 && $0.output.isEmpty && $0.input == "Okay" }
        }
        XCTAssertTrue(dropped, "Whole-utterance repetition loop must clear corrupted output")

        env.ws.onFrame?(outputTranscriptFrame(
            text: "",
            turnId: 1,
            sourceLang: .en,
            targetLang: .th,
            turnSeq: 1,
            segmentId: "seg-1",
            replaceText: "สวัสดี"
        ))
        let rescued = await waitUntil {
            vm.activeTurns.contains { $0.turnId == 1 && $0.output == "สวัสดี" }
        }
        XCTAssertTrue(rescued, "Rescued replaceText must land on the kept-open turn")
        XCTAssertFalse(
            vm.transientSessionStateSnapshotForTesting.completedOrRejectedTurnIds.contains(1)
        )
    }

}
