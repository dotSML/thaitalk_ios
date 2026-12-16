import AVFAudio
import Foundation
import Observation
import UIKit
import UserNotifications

/// Self-hosted 2-phone Walkie-Talkie ViewModel powered by `/api/walkie/*` and `/ws/walkie`.
@MainActor
@Observable
public final class WalkieViewModel {
    public var room: WalkieRoom? = nil
    public var mySlot: WalkieMemberSlot? = nil
    public var members: [String: WalkieRoomMember] = [:]
    public var messages: [WalkieMessage] = []

    public var myName: String
    public var myLang: LanguageCode
    public var myGender: SpeakerGender = .neutral
    public var voiceAutoPlay: Bool
    public var savedRoomCode: String?

    public var isWalkieVisible: Bool = false
    public var onIncomingPartnerMessage: ((WalkieMessage) -> Void)?

    public private(set) var isLoading: Bool = false
    public private(set) var isRecordingVoice: Bool = false
    public private(set) var recordingStartedAt: Date? = nil
    public private(set) var isSending: Bool = false
    public private(set) var replayingMessageId: String? = nil
    public private(set) var audioLevel: Double = 0
    public private(set) var isVoiceDetected: Bool = false
    public private(set) var connectionState: WalkieWSConnectionState = .disconnected
    public private(set) var errorMessage: String? = nil

    private let api: KhuuAPIClient
    private let ws: WalkieWebSocketClient
    private let audioEngine: LiveAudioEngine
    private let audioRoute: AudioRouteController
    private let persistence: LocalPersistence
    private let keychain: KeychainStore
    private let haptics: HapticsController?
    private let networkMonitor: NetworkMonitor?
    private let deviceId: String

    private var activeMemberToken: String? = nil
    private var lastAutoPlayedMessageId: String? = nil
    private var wavCache: [String: Data] = [:]
    private var wavCacheOrder: [String] = []

    public init(
        api: KhuuAPIClient,
        ws: WalkieWebSocketClient,
        audioEngine: LiveAudioEngine,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        keychain: KeychainStore,
        haptics: HapticsController? = nil,
        networkMonitor: NetworkMonitor? = nil
    ) {
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.persistence = persistence
        self.keychain = keychain
        self.haptics = haptics
        self.networkMonitor = networkMonitor

        self.myName = persistence.loadWalkieMyName()
        self.myLang = persistence.loadWalkieMyLang()
        self.voiceAutoPlay = persistence.loadWalkieAutoPlay()
        self.savedRoomCode = persistence.loadSavedWalkieRoom()
        self.deviceId = persistence.loadOrCreateDeviceId(keychain: keychain)

        wireWebSocket()
    }

    public var partnerMember: WalkieRoomMember? {
        guard let mySlot else { return nil }
        let partnerKey = mySlot == .creator ? WalkieMemberSlot.partner.rawValue : WalkieMemberSlot.creator.rawValue
        return members[partnerKey]
    }

    public var myMember: WalkieRoomMember? {
        guard let mySlot else { return nil }
        return members[mySlot.rawValue]
    }

    public enum PartnerPresenceKind: Sendable, Equatable {
        case waiting
        case speaking
        case translating
        case online
        case offline
    }

    public func partnerPresence(at now: Date = .now) -> PartnerPresenceKind {
        guard let partner = partnerMember else { return .waiting }
        switch partner.status {
        case .speaking: return .speaking
        case .translating: return .translating
        case .offline: return .offline
        case .online:
            let ageSec = now.timeIntervalSince1970 - (partner.lastSeenAtMs / 1000.0)
            return ageSec <= 150 ? .online : .offline
        }
    }

    public func setMyLang(_ lang: LanguageCode) {
        myLang = lang
        savePreferences()
        guard let room, let token = activeMemberToken else { return }
        Task {
            try? await api.updateWalkieMember(
                roomCode: room.roomCode,
                memberToken: token,
                lang: lang,
                uiLocale: lang
            )
        }
    }

    public var shareURLString: String {
        let base = api.currentBaseURLString()
        let code = room?.roomCode ?? ""
        return "\(base)/?mode=walkie&room=\(code)"
    }

    public func savePreferences() {
        persistence.saveWalkieMyName(myName)
        persistence.saveWalkieMyLang(myLang)
        persistence.saveWalkieAutoPlay(voiceAutoPlay)
    }

    public func requestNotificationPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    public func createRoom(roomName: String = "", partnerLanguage: PartnerLanguage = .en, tone: ToneRegister = .couple) async {
        savePreferences()
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }

        do {
            let res = try await api.createWalkieRoom(
                deviceId: deviceId,
                displayName: myName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "You" : myName,
                roomName: roomName,
                lang: myLang,
                uiLocale: myLang,
                gender: myGender,
                tone: tone,
                partnerLanguage: partnerLanguage
            )
            applyRoomResponse(res)
            requestNotificationPermission()
        } catch {
            errorMessage = mapWalkieError(error)
        }
    }

    public func joinRoom(code rawCode: String) async {
        let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let copy = WalkieCopy.make(locale: myLang)
        guard code.count == 6 else {
            errorMessage = copy.invalidCodeError
            return
        }
        savePreferences()
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }

        do {
            let storedToken = keychain.readString(for: .walkieMemberToken(roomCode: code))
            let res = try await api.joinWalkieRoom(
                roomCode: code,
                deviceId: deviceId,
                memberToken: storedToken,
                displayName: myName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Partner" : myName,
                lang: myLang,
                uiLocale: myLang,
                gender: myGender
            )
            applyRoomResponse(res)
            requestNotificationPermission()
        } catch {
            errorMessage = mapWalkieError(error)
        }
    }

    private func mapWalkieError(_ error: Error) -> String {
        let copy = WalkieCopy.make(locale: myLang)
        if case let KhuuAPIError.httpStatus(code, msg) = error {
            if code == 404 { return copy.roomNotFoundError }
            if code == 409 { return copy.roomFullError }
            if !msg.isEmpty { return msg }
        }
        return error.localizedDescription
    }

    public func leaveRoom(forgetSaved: Bool = false) {
        if isRecordingVoice {
            isRecordingVoice = false
            audioEngine.stopCapture()
        }
        ws.sendPresence(.offline)
        ws.disconnect()
        if forgetSaved, let code = room?.roomCode {
            keychain.delete(for: .walkieMemberToken(roomCode: code))
            persistence.saveWalkieRoom(nil)
            savedRoomCode = nil
        }
        room = nil
        mySlot = nil
        members = [:]
        messages = []
        activeMemberToken = nil
    }

    @discardableResult
    public func sendTextMessage(_ text: String, speakerMemory: SpeakerMemory) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let room, let token = activeMemberToken else { return false }

        isSending = true
        errorMessage = nil
        ws.sendPresence(.translating)
        defer {
            isSending = false
            ws.sendPresence(.online)
        }

        let target = targetLanguage(for: myLang, partnerLanguage: room.partnerLanguage)
        do {
            let translated = try await api.translateText(
                TranslateRequestDTO(
                    text: trimmed,
                    sourceLang: myLang,
                    targetLang: target,
                    partnerLanguage: room.partnerLanguage,
                    tone: room.tone,
                    speakerGender: myGender,
                    contextHistory: recentContext(limit: 6),
                    speakerMemory: speakerMemory,
                    proMode: true
                ),
                walkieToken: token
            )
            let created = try await api.postWalkieMessage(
                roomCode: room.roomCode,
                memberToken: token,
                senderName: myName,
                sourceLang: translated.detectedSourceLang ?? myLang,
                targetLang: translated.targetLang ?? target,
                originalText: trimmed,
                translatedText: translated.translation,
                phonetic: translated.phonetic,
                tone: room.tone,
                inputMode: "text"
            )
            upsertMessage(created)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func startVoiceRecording() async {
        guard room != nil, activeMemberToken != nil else { return }
        let granted: Bool
        switch AVAudioApplication.shared.recordPermission {
        case .granted: granted = true
        case .undetermined: granted = await AVAudioApplication.requestRecordPermission()
        default: granted = false
        }
        guard granted else {
            errorMessage = "Microphone permission required for voice messages."
            return
        }

        errorMessage = nil
        audioEngine.stopReplay()
        replayingMessageId = nil
        audioRoute.apply(profile: audioRoute.activeProfile, intent: .handheldDirectional)

        var cfg = AudioCaptureConfig()
        cfg.turnMode = "manual"
        cfg.hardwareTailMs = audioRoute.outputLatencyMs
        cfg.narrowbandMode = audioRoute.isNarrowbandHardware
        audioEngine.updateConfig(cfg)
        audioEngine.onPlaybackStateChanged = nil
        audioEngine.onMutedSpeechDetected = nil
        audioEngine.onAmbientNoisyChanged = nil
        audioEngine.onCaptureFrame = { [weak self] event in
            Task { @MainActor [weak self] in
                self?.audioLevel = event.levelNormalized
                self?.isVoiceDetected = event.gateOpen && !event.shielded
            }
        }
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        UIApplication.shared.isIdleTimerDisabled = true
        haptics?.play(.walkiePTTDown)
        recordingStartedAt = Date()
        isRecordingVoice = true
        ws.sendPresence(.speaking)
    }

    public func cancelVoiceRecording() {
        guard isRecordingVoice else { return }
        isRecordingVoice = false
        recordingStartedAt = nil
        audioLevel = 0
        isVoiceDetected = false
        UIApplication.shared.isIdleTimerDisabled = false
        audioEngine.stopCapture()
        _ = audioEngine.exportManualCaptureWavBase64()
        ws.sendPresence(.online)
    }

    public func finishVoiceRecording(speakerMemory: SpeakerMemory) async {
        guard isRecordingVoice, let room, let token = activeMemberToken else { return }
        isRecordingVoice = false
        recordingStartedAt = nil
        audioLevel = 0
        isVoiceDetected = false
        UIApplication.shared.isIdleTimerDisabled = false
        audioEngine.stopCapture()
        haptics?.play(.walkiePTTUp)

        guard let wavBase64 = audioEngine.exportManualCaptureWavBase64() else {
            ws.sendPresence(.online)
            return
        }

        isSending = true
        errorMessage = nil
        ws.sendPresence(.translating)
        defer {
            isSending = false
            ws.sendPresence(.online)
        }

        let target = targetLanguage(for: myLang, partnerLanguage: room.partnerLanguage)
        do {
            let res = try await api.submitVoiceTurn(
                VoiceTurnRequestDTO(
                    audioBase64: wavBase64,
                    mimeType: "audio/wav",
                    sourceLang: myLang.rawValue,
                    targetLang: target,
                    partnerLanguage: room.partnerLanguage,
                    tone: room.tone,
                    speakerGender: myGender,
                    enSpeakerName: myLang == .th ? (partnerMember?.displayName ?? "Partner") : myName,
                    thSpeakerName: myLang == .th ? myName : (partnerMember?.displayName ?? "Partner"),
                    ambientNoisy: false,
                    contextHistory: recentContext(limit: 6),
                    speakerMemory: speakerMemory,
                    includeAudio: false,
                    proMode: true
                ),
                walkieToken: token
            )
            guard !res.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                  !res.translation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return
            }
            let created = try await api.postWalkieMessage(
                roomCode: room.roomCode,
                memberToken: token,
                senderName: myName,
                sourceLang: res.detectedSourceLang ?? myLang,
                targetLang: res.targetLang ?? target,
                originalText: res.transcript,
                translatedText: res.translation,
                phonetic: res.phonetic,
                tone: room.tone,
                inputMode: "voice"
            )
            upsertMessage(created)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func replayMessage(_ message: WalkieMessage, slow: Bool) async {
        let text = message.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let normKey = "\(message.targetLang.rawValue)|\(message.tone.rawValue)|norm|\(text)"
        replayingMessageId = message.id

        if let cached = wavCache[normKey] {
            audioEngine.playWavData(cached, playbackRate: slow ? 0.72 : 1.0) { [weak self] in
                Task { @MainActor [weak self] in
                    if self?.replayingMessageId == message.id {
                        self?.replayingMessageId = nil
                    }
                }
            }
            return
        }

        do {
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: text,
                    targetLang: message.targetLang,
                    tone: message.tone,
                    voiceGender: myGender,
                    slow: false
                ),
                walkieToken: activeMemberToken
            )
            storeWavCache(key: normKey, data: wav)
            audioEngine.playWavData(wav, playbackRate: slow ? 0.72 : 1.0) { [weak self] in
                Task { @MainActor [weak self] in
                    if self?.replayingMessageId == message.id {
                        self?.replayingMessageId = nil
                    }
                }
            }
        } catch {
            replayingMessageId = nil
            errorMessage = error.localizedDescription
        }
    }

    public func reconnectNowIfNeeded() {
        guard let roomCode = room?.roomCode, let token = activeMemberToken else { return }
        ws.reconnectNowIfNeeded(roomCode: roomCode, memberToken: token)
    }

    private func storeWavCache(key: String, data: Data) {
        if wavCache[key] == nil {
            wavCacheOrder.append(key)
        }
        wavCache[key] = data
        while wavCacheOrder.count > 16 {
            let evicted = wavCacheOrder.removeFirst()
            wavCache.removeValue(forKey: evicted)
        }
    }

    @discardableResult
    public func correctMessage(_ message: WalkieMessage, correctedOriginal: String, speakerMemory: SpeakerMemory) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let room, let token = activeMemberToken else { return false }
        do {
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: clean,
                    sourceLang: message.sourceLang,
                    targetLang: message.targetLang,
                    partnerLanguage: room.partnerLanguage,
                    tone: message.tone,
                    speakerGender: myGender,
                    contextHistory: recentContext(limit: 6),
                    speakerMemory: speakerMemory,
                    proMode: true
                ),
                walkieToken: token
            )
            let updated = try await api.correctWalkieMessage(
                roomCode: room.roomCode,
                messageId: message.id,
                memberToken: token,
                originalText: clean,
                translatedText: res.translation,
                phonetic: res.phonetic
            )
            upsertMessage(updated)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func cycleRoomTone() async {
        guard let room, let token = activeMemberToken else { return }
        do {
            let updated = try await api.updateWalkieRoom(
                roomCode: room.roomCode,
                memberToken: token,
                tone: room.tone.next
            )
            self.room = updated
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func renameRoom(_ newName: String) async {
        guard let room, let token = activeMemberToken else { return }
        do {
            let updated = try await api.updateWalkieRoom(
                roomCode: room.roomCode,
                memberToken: token,
                name: newName
            )
            self.room = updated
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func toggleVoiceAutoPlay() async {
        voiceAutoPlay.toggle()
        persistence.saveWalkieAutoPlay(voiceAutoPlay)
        guard let room, let token = activeMemberToken else { return }
        _ = try? await api.updateWalkieMember(
            roomCode: room.roomCode,
            memberToken: token,
            voiceAutoPlay: voiceAutoPlay
        )
    }

    public func clearMessages() async {
        guard let room, let token = activeMemberToken else { return }
        do {
            try await api.clearWalkieMessages(roomCode: room.roomCode, memberToken: token)
            messages.removeAll()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func dismissError() {
        errorMessage = nil
    }

    public func stopReplay() {
        audioEngine.stopReplay()
        replayingMessageId = nil
    }

    public func handleAudioRouteDidChange() {
        // Keep Walkie capture config intact during PTT; never let Face-to-Face reset turnMode to "auto".
        if isRecordingVoice {
            var cfg = AudioCaptureConfig()
            cfg.turnMode = "manual"
            cfg.hardwareTailMs = audioRoute.outputLatencyMs
            cfg.narrowbandMode = audioRoute.isNarrowbandHardware
            audioEngine.updateConfig(cfg)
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

    public func handleNetworkInterfaceChanged() {
        if room != nil {
            ws.forceReconnect()
        }
    }

    // MARK: - Internal Helpers

    private func applyRoomResponse(_ res: WalkieRoomResponseDTO) {
        room = res.room
        mySlot = res.slot
        members = res.members
        messages = res.messages
        savedRoomCode = res.room.roomCode
        persistence.saveWalkieRoom(res.room.roomCode)

        if let token = res.memberToken, !token.isEmpty {
            activeMemberToken = token
            try? keychain.saveString(token, for: .walkieMemberToken(roomCode: res.room.roomCode))
        } else {
            activeMemberToken = keychain.readString(for: .walkieMemberToken(roomCode: res.room.roomCode))
        }

        if let token = activeMemberToken {
            ws.connect(roomCode: res.room.roomCode, memberToken: token)
        }
    }

    private func wireWebSocket() {
        ws.onEvent = { [weak self] event in
            Task { @MainActor [weak self] in
                self?.handleWalkieEvent(event)
            }
        }
        ws.onStateChange = { [weak self] state in
            Task { @MainActor [weak self] in
                self?.connectionState = state
            }
        }
    }

    private func handleWalkieEvent(_ event: WalkieServerEvent) {
        switch event {
        case .snapshot(let r, let slot, let m, let msgs):
            room = r
            mySlot = slot
            members = m
            messages = msgs
        case .roomUpdated(let r):
            room = r
        case .memberUpdated(let member):
            members[member.slot.rawValue] = member
        case .messageCreated(let msg, let updatedRoom):
            if let updatedRoom { room = updatedRoom }
            let isNew = !messages.contains(where: { $0.id == msg.id })
            upsertMessage(msg)
            if isNew, msg.senderSlot != mySlot {
                scheduleLocalNotification(for: msg)
                if voiceAutoPlay && lastAutoPlayedMessageId != msg.id {
                    lastAutoPlayedMessageId = msg.id
                    Task { await replayMessage(msg, slow: false) }
                }
            }
        case .messageUpdated(let msg):
            upsertMessage(msg)
        case .messagesCleared:
            messages.removeAll()
        case .error(let err):
            errorMessage = err
        case .pong, .unknown:
            break
        }
    }

    private func upsertMessage(_ msg: WalkieMessage) {
        if let idx = messages.firstIndex(where: { $0.id == msg.id }) {
            messages[idx] = msg
        } else {
            messages.append(msg)
        }
    }

    private func targetLanguage(for source: LanguageCode, partnerLanguage: PartnerLanguage) -> LanguageCode {
        source == .th ? (partnerLanguage == .et ? .et : .en) : .th
    }

    private func recentContext(limit: Int) -> [ContextMessage] {
        messages.suffix(limit).map {
            ContextMessage(
                speaker: $0.sourceLang,
                originalText: $0.originalText,
                translatedText: $0.translatedText,
                speakerLabel: $0.senderName
            )
        }
    }

    private func scheduleLocalNotification(for msg: WalkieMessage) {
        let content = UNMutableNotificationContent()
        content.title = msg.senderName
        content.body = msg.translatedText.isEmpty ? msg.originalText : msg.translatedText
        content.sound = .default
        let req = UNNotificationRequest(identifier: "walkie-\(msg.id)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }
}
