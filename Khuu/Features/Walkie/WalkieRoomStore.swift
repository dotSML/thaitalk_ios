import KhuuCore
import Foundation
import Observation
import UIKit
import UserNotifications

private let presenceStalenessSeconds: TimeInterval = 150
private let notificationIdentifierPrefix = "walkie-"

/// Room, presence, connection, message-feed, and pairing state for the 2-phone
/// Walkie-Talkie feature. Owns WebSocket event handling and room-scoped credentials.
@MainActor
@Observable
public final class WalkieRoomStore {
    public var room: WalkieRoom? = nil
    public var mySlot: WalkieMemberSlot? = nil
    public var members: [String: WalkieRoomMember] = [:]
    public var messages: [WalkieMessage] = []

    public var myName: String
    public var myLang: LanguageCode
    public var myGender: SpeakerGender
    public var savedRoomCode: String?

    public var isWalkieVisible: Bool = false {
        didSet {
            guard oldValue != isWalkieVisible else { return }
            if isWalkieVisible {
                if didSendOfflinePresenceForVisibilityLoss,
                   room != nil || activeMemberToken != nil {
                    didSendOfflinePresenceForVisibilityLoss = false
                    ws.sendPresence(.online)
                }
            } else {
                voice?.cancelVoiceRecording(sendPresence: false)
                if room != nil || activeMemberToken != nil {
                    ws.sendPresence(.offline)
                    didSendOfflinePresenceForVisibilityLoss = true
                } else {
                    didSendOfflinePresenceForVisibilityLoss = false
                }
            }
        }
    }

    @ObservationIgnored public var onIncomingPartnerMessage: ((WalkieMessage) -> Void)?
    @ObservationIgnored public var onUnauthorized: (() -> Void)?

    public private(set) var isCreatingRoom: Bool = false
    public private(set) var isJoiningRoom: Bool = false
    public var isLoading: Bool { isCreatingRoom || isJoiningRoom }

    public internal(set) var connectionState: WalkieWSConnectionState = .disconnected
    public internal(set) var errorMessage: String? = nil

    @ObservationIgnored private let api: any KhuuAPIProviding
    @ObservationIgnored private let ws: any WalkieWebSocketProviding
    @ObservationIgnored private let persistence: LocalPersistence
    @ObservationIgnored private let keychain: KeychainStore
    @ObservationIgnored private let deviceId: String

    @ObservationIgnored private weak var voice: WalkieVoiceStore?

    @ObservationIgnored var activeMemberToken: String? = nil
    @ObservationIgnored private var roomServerScope: String? = nil
    @ObservationIgnored var roomSessionId: UInt64 = 0
    @ObservationIgnored private var wsBoundSessionId: UInt64 = 0
    @ObservationIgnored private let wsCallbackEpoch = KhuuStateLock<UInt64>(initialState: 0)
    @ObservationIgnored private var isCyclingTone: Bool = false
    @ObservationIgnored private var didSendOfflinePresenceForVisibilityLoss: Bool = false
    @ObservationIgnored private var langSyncTask: Task<Void, Never>?
    @ObservationIgnored private var genderSyncTask: Task<Void, Never>?

    internal static func normalizedServerScope(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return KhuuURLBuilder.normalizeBaseURLString(trimmed, allowBareHost: true) ?? trimmed
    }

    private var currentServerScope: String {
        Self.normalizedServerScope(api.currentBaseURLString())
    }

    private var isRunningUnderTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }

    private static func tokenKey(roomCode: String, serverScope: String) -> KeychainStore.SecretKey {
        .walkieMemberToken(roomCode: roomCode.uppercased(), serverScope: serverScope)
    }

    public init(
        api: any KhuuAPIProviding,
        ws: any WalkieWebSocketProviding,
        persistence: LocalPersistence,
        keychain: KeychainStore
    ) {
        self.api = api
        self.ws = ws
        self.persistence = persistence
        self.keychain = keychain

        let initialServerScope = Self.normalizedServerScope(api.currentBaseURLString())
        self.myName = persistence.loadWalkieMyName()
        self.myLang = persistence.loadWalkieMyLang()
        self.myGender = persistence.loadWalkieMyGender()
        self.savedRoomCode = persistence.loadSavedWalkieRoom(serverScope: initialServerScope)
        self.deviceId = persistence.loadOrCreateDeviceId(keychain: keychain)

        wireWebSocket()
    }

    func attach(voiceStore: WalkieVoiceStore) {
        self.voice = voiceStore
    }

    public enum PartnerPresenceKind: Sendable, Equatable {
        case waiting
        case speaking
        case translating
        case online
        case offline
    }

    public var partnerMember: WalkieRoomMember? {
        guard let mySlot else { return nil }
        let partnerKey = mySlot == .creator ? WalkieMemberSlot.partner.rawValue : WalkieMemberSlot.creator.rawValue
        return members[partnerKey]
    }

    /// Computes partner presence with staleness protection for `.online`, `.speaking`, AND `.translating`.
    public func partnerPresence(at now: Date = .now) -> PartnerPresenceKind {
        guard let partner = partnerMember else { return .waiting }
        let latestMs = max(partner.lastSeenAtMs, partner.updatedAtMs)
        let ageSec = latestMs > 0 ? (now.timeIntervalSince1970 - (latestMs / 1000.0)) : Double.infinity

        switch partner.status {
        case .offline:
            return .offline
        case .speaking:
            return ageSec <= presenceStalenessSeconds ? .speaking : .offline
        case .translating:
            return ageSec <= presenceStalenessSeconds ? .translating : .offline
        case .online:
            return ageSec <= presenceStalenessSeconds ? .online : .offline
        }
    }

    /// Native `khuu://walkie?room=XXXXXX` pairing deep link. Returns an empty string
    /// when no valid 6-character room code is active so QR/share links are never generated empty.
    public var shareURLString: String {
        Self.nativePairingURLString(roomCode: room?.roomCode)
    }

    public static func nativePairingURLString(roomCode: String?) -> String {
        guard let raw = roomCode?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return ""
        }
        let normalized = raw.uppercased()
        guard NearbyWalkieDiscovery.isValidRoomCode(normalized) else { return "" }
        var components = URLComponents()
        components.scheme = "khuu"
        components.host = "walkie"
        components.queryItems = [URLQueryItem(name: "room", value: normalized)]
        return components.string ?? "khuu://walkie?room=\(normalized)"
    }

    /// Host of the configured Khuu backend, used to validate legacy http(s) QR invites.
    public var serverHost: String? {
        let raw = api.currentBaseURLString().trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = KhuuURLBuilder.normalizeBaseURLString(raw, allowBareHost: true) ?? raw
        guard let comps = URLComponents(string: normalized),
              let host = comps.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        return host
    }

    public func setMyGender(_ gender: SpeakerGender) {
        guard myGender != gender else { return }
        myGender = gender
        savePreferences()
        guard let room, let token = activeMemberToken else { return }
        let expectedSession = roomSessionId
        let roomCode = room.roomCode
        genderSyncTask?.cancel()
        genderSyncTask = Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await self.api.updateWalkieMember(
                    roomCode: roomCode,
                    memberToken: token,
                    displayName: nil,
                    lang: nil,
                    uiLocale: nil,
                    gender: gender,
                    status: nil,
                    voiceAutoPlay: nil
                )
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, self.roomSessionId == expectedSession else { return }
                self.noteUnauthorizedIfNeeded(error)
                self.errorMessage = self.mapWalkieError(error)
            }
        }
    }

    public func setMyLang(_ lang: LanguageCode) {
        myLang = lang
        savePreferences()
        guard let room, let token = activeMemberToken else { return }
        let expectedSession = roomSessionId
        let roomCode = room.roomCode
        let derivedPartnerLang: PartnerLanguage? = (lang == .et) ? .et : (lang == .en ? .en : nil)
        let shouldUpdateRoomPartnerLang = (derivedPartnerLang != nil && derivedPartnerLang != room.partnerLanguage)

        langSyncTask?.cancel()
        langSyncTask = Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await self.api.updateWalkieMember(
                    roomCode: roomCode,
                    memberToken: token,
                    displayName: nil,
                    lang: lang,
                    uiLocale: lang,
                    gender: nil,
                    status: nil,
                    voiceAutoPlay: nil
                )
                guard !Task.isCancelled, self.roomSessionId == expectedSession else { return }
                if shouldUpdateRoomPartnerLang, let nextPartnerLang = derivedPartnerLang {
                    do {
                        let updated = try await self.api.updateWalkieRoom(
                            roomCode: roomCode,
                            memberToken: token,
                            name: nil,
                            tone: nil,
                            partnerLanguage: nextPartnerLang
                        )
                        guard !Task.isCancelled, self.roomSessionId == expectedSession else { return }
                        self.room = updated
                    } catch is CancellationError {
                        return
                    } catch {
                        guard !Task.isCancelled, self.roomSessionId == expectedSession else { return }
                        self.noteUnauthorizedIfNeeded(error)
                        self.errorMessage = self.mapWalkieError(error)
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, self.roomSessionId == expectedSession else { return }
                self.noteUnauthorizedIfNeeded(error)
                self.errorMessage = self.mapWalkieError(error)
            }
        }
    }

    public func savePreferences() {
        persistence.saveWalkieMyName(myName)
        persistence.saveWalkieMyLang(myLang)
        persistence.saveWalkieMyGender(myGender)
        voice?.saveAutoPlayPreference()
    }

    @discardableResult
    public func requestNotificationPermission() async -> UNAuthorizationStatus {
        guard !isRunningUnderTests else {
            return .notDetermined
        }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus
    }

    public func createRoom(roomName: String = "", partnerLanguage: PartnerLanguage = .en, tone: ToneRegister = .couple) async {
        guard !isLoading else { return }
        savePreferences()
        isCreatingRoom = true
        errorMessage = nil
        defer { isCreatingRoom = false }

        // Derive room partnerLanguage from creator's own non-Thai language (.en / .et).
        let resolvedPartnerLang: PartnerLanguage
        switch myLang {
        case .et: resolvedPartnerLang = .et
        case .en: resolvedPartnerLang = .en
        case .th: resolvedPartnerLang = partnerLanguage
        }
        let serverScope = currentServerScope

        let requestSession = roomSessionId
        do {
            let res = try await api.createWalkieRoom(
                deviceId: deviceId,
                displayName: myName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "You" : myName,
                roomName: roomName,
                lang: myLang,
                uiLocale: myLang,
                gender: myGender,
                tone: tone,
                partnerLanguage: resolvedPartnerLang
            )
            guard currentServerScope == serverScope, roomSessionId == requestSession else { return }
            applyRoomResponse(res, serverScope: serverScope)
            Task { [weak self] in _ = await self?.requestNotificationPermission() }
        } catch is CancellationError {
            return
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = mapWalkieError(error)
        }
    }

    public func joinRoom(code rawCode: String) async {
        guard !isLoading else { return }
        let code = rawCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let copy = WalkieCopy.make(locale: myLang)
        guard NearbyWalkieDiscovery.isValidRoomCode(code) else {
            errorMessage = copy.invalidCodeError
            return
        }
        savePreferences()
        isJoiningRoom = true
        errorMessage = nil
        defer { isJoiningRoom = false }

        let serverScope = currentServerScope
        let requestSession = roomSessionId
        let tokenKey = Self.tokenKey(roomCode: code, serverScope: serverScope)

        do {
            let storedToken = keychain.readString(for: tokenKey)
            let res = try await api.joinWalkieRoom(
                roomCode: code,
                deviceId: deviceId,
                memberToken: storedToken,
                displayName: myName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Partner" : myName,
                lang: myLang,
                uiLocale: myLang,
                gender: myGender
            )
            guard currentServerScope == serverScope, roomSessionId == requestSession else { return }
            applyRoomResponse(res, serverScope: serverScope)
            Task { [weak self] in _ = await self?.requestNotificationPermission() }
        } catch is CancellationError {
            return
        } catch {
            if case let KhuuAPIError.httpStatus(status, _) = error, status == 404 {
                if savedRoomCode == code, currentServerScope == serverScope {
                    savedRoomCode = nil
                    persistence.saveWalkieRoom(nil, serverScope: serverScope)
                }
                keychain.delete(for: tokenKey)
            }
            noteUnauthorizedIfNeeded(error)
            errorMessage = mapWalkieError(error)
        }
    }

    internal func mapWalkieError(_ error: Error) -> String {
        let copy = WalkieCopy.make(locale: myLang)
        if case let KhuuAPIError.httpStatus(code, msg) = error {
            if code == 404 { return copy.roomNotFoundError }
            if code == 409 { return copy.roomFullError }
            if !msg.isEmpty { return msg }
        }
        return error.localizedDescription
    }

    internal func noteUnauthorizedIfNeeded(_ error: Error) {
        if case KhuuAPIError.unauthorized = error {
            onUnauthorized?()
        }
    }

    public func leaveRoom(forgetSaved: Bool = false) {
        let codeToForget = forgetSaved ? room?.roomCode : nil
        teardownRoomSession(forgetCode: codeToForget, disconnectWebSocket: false)
        ws.sendPresence(.offline)
        wsCallbackEpoch.withLock { $0 &+= 1 }
        ws.disconnect()
    }

    /// Gracefully flushes `.offline` presence over WebSocket briefly before disconnecting.
    public func leaveRoomAsync(forgetSaved: Bool = false) async {
        let codeToForget = forgetSaved ? room?.roomCode : nil
        teardownRoomSession(forgetCode: codeToForget, disconnectWebSocket: false)
        let sessionAfterReset = roomSessionId
        await ws.sendPresenceAndWait(.offline, timeoutMs: 250)
        // Only disconnect if the user didn't already enter a new room during the brief flush.
        if roomSessionId == sessionAfterReset {
            wsCallbackEpoch.withLock { $0 &+= 1 }
            ws.disconnect()
        }
    }

    /// Idempotent room-session teardown: cancels timers/tasks, invalidates in-flight work,
    /// stops capture/replay, releases engine leases/audio activation, clears per-room caches,
    /// resets transient state and (optionally) disconnects the room WebSocket.
    private func teardownRoomSession(forgetCode: String?, disconnectWebSocket: Bool = true) {
        roomSessionId &+= 1
        wsBoundSessionId = 0
        isCyclingTone = false
        connectionState = .disconnected

        langSyncTask?.cancel()
        langSyncTask = nil
        genderSyncTask?.cancel()
        genderSyncTask = nil

        voice?.resetForRoomTeardown()

        clearWalkieNotifications()
        didSendOfflinePresenceForVisibilityLoss = false

        let scope = roomServerScope ?? currentServerScope
        if let code = forgetCode {
            keychain.delete(for: Self.tokenKey(roomCode: code, serverScope: scope))
            persistence.saveWalkieRoom(nil, serverScope: scope)
            savedRoomCode = nil
        }
        room = nil
        mySlot = nil
        members = [:]
        messages = []
        activeMemberToken = nil
        roomServerScope = nil

        if disconnectWebSocket {
            wsCallbackEpoch.withLock { $0 &+= 1 }
            ws.disconnect()
        }
    }

    @discardableResult
    internal func passesWalkieGuardrail(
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
            errorMessage = "Translation was withheld because it failed deterministic safety validation."
            return false
        }
        return true
    }

    @discardableResult
    public func sendTextMessage(_ text: String, speakerMemory: SpeakerMemory) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let voice else { return false }
        guard !trimmed.isEmpty, !voice.isSending, let room, let token = activeMemberToken else { return false }
        let expectedSession = roomSessionId

        let sendToken = voice.beginSend()
        defer {
            voice.endSend(token: sendToken, expectedSession: expectedSession)
        }

        let target = WalkieMessageStore.targetLanguage(for: myLang, partnerLanguage: room.partnerLanguage)
        do {
            let translated = try await api.translateText(
                makeTranslateRequest(
                    text: trimmed,
                    sourceLang: myLang,
                    targetLang: target,
                    partnerLanguage: room.partnerLanguage,
                    tone: room.tone,
                    speakerGender: myGender,
                    speakerMemory: speakerMemory
                ),
                walkieToken: token
            )
            guard roomSessionId == expectedSession else { return false }
            if translated.isNoop { return false }
            guard passesWalkieGuardrail(
                sourceText: trimmed,
                translation: translated.translation,
                targetLang: translated.targetLang ?? target
            ) else { return false }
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
                inputMode: "text",
                id: WalkieLogic.makeClientMessageId()
            )
            guard roomSessionId == expectedSession else { return false }
            upsertMessage(created)
            return true
        } catch is CancellationError {
            return false
        } catch {
            handleOperationFailure(error, expectedSession: expectedSession)
            return false
        }
    }

    internal func senderGender(for message: WalkieMessage) -> SpeakerGender {
        if let member = members[message.senderSlot.rawValue] {
            return member.gender
        }
        if message.senderSlot == mySlot {
            return myGender
        }
        return .neutral
    }

    @discardableResult
    public func correctMessage(_ message: WalkieMessage, correctedOriginal: String, speakerMemory: SpeakerMemory) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let room, let token = activeMemberToken else { return false }
        let expectedSession = roomSessionId
        errorMessage = nil
        do {
            let res = try await api.translateText(
                makeTranslateRequest(
                    text: clean,
                    sourceLang: message.sourceLang,
                    targetLang: message.targetLang,
                    partnerLanguage: room.partnerLanguage,
                    tone: message.tone,
                    speakerGender: senderGender(for: message),
                    speakerMemory: speakerMemory
                ),
                walkieToken: token
            )
            guard roomSessionId == expectedSession else { return false }
            if res.isNoop { return false }
            guard passesWalkieGuardrail(
                sourceText: clean,
                translation: res.translation,
                targetLang: message.targetLang
            ) else { return false }
            let updated = try await api.correctWalkieMessage(
                roomCode: room.roomCode,
                messageId: message.id,
                memberToken: token,
                originalText: clean,
                translatedText: res.translation,
                phonetic: res.phonetic
            )
            guard roomSessionId == expectedSession else { return false }
            upsertMessage(updated)
            return true
        } catch is CancellationError {
            return false
        } catch {
            handleOperationFailure(error, expectedSession: expectedSession)
            return false
        }
    }

    public func cycleRoomTone() async {
        guard !isCyclingTone, let room, let token = activeMemberToken else { return }
        let expectedSession = roomSessionId
        isCyclingTone = true
        defer { isCyclingTone = false }
        do {
            let updated = try await api.updateWalkieRoom(
                roomCode: room.roomCode,
                memberToken: token,
                name: nil,
                tone: room.tone.next,
                partnerLanguage: nil
            )
            guard roomSessionId == expectedSession else { return }
            self.room = updated
        } catch is CancellationError {
            return
        } catch {
            handleOperationFailure(error, expectedSession: expectedSession)
        }
    }

    @discardableResult
    public func renameRoom(_ newName: String) async -> Bool {
        guard let room, let token = activeMemberToken else { return false }
        let expectedSession = roomSessionId
        do {
            let updated = try await api.updateWalkieRoom(
                roomCode: room.roomCode,
                memberToken: token,
                name: newName,
                tone: nil,
                partnerLanguage: nil
            )
            guard roomSessionId == expectedSession else { return false }
            self.room = updated
            return true
        } catch is CancellationError {
            return false
        } catch {
            handleOperationFailure(error, expectedSession: expectedSession)
            return false
        }
    }

    public func handleServerSettingsChanged() {
        let scope = currentServerScope
        if room != nil, roomServerScope != scope {
            teardownRoomSession(forgetCode: nil, disconnectWebSocket: true)
        }
        savedRoomCode = persistence.loadSavedWalkieRoom(serverScope: scope)
        guard let room, let token = activeMemberToken else { return }
        wsCallbackEpoch.withLock { $0 &+= 1 }
        ws.connect(roomCode: room.roomCode, memberToken: token)
    }

    @discardableResult
    public func clearMessages() async -> Bool {
        guard let room, let token = activeMemberToken else { return false }
        let expectedSession = roomSessionId
        do {
            try await api.clearWalkieMessages(roomCode: room.roomCode, memberToken: token)
            guard roomSessionId == expectedSession else { return false }
            messages.removeAll()
            return true
        } catch is CancellationError {
            return false
        } catch {
            handleOperationFailure(error, expectedSession: expectedSession)
            return false
        }
    }

    public func dismissError() {
        errorMessage = nil
    }

    public func reconnectNowIfNeeded() {
        guard let roomCode = room?.roomCode, let token = activeMemberToken else { return }
        ws.reconnectNowIfNeeded(roomCode: roomCode, memberToken: token)
    }

    internal func sendIdlePresence() {
        guard room != nil || activeMemberToken != nil else { return }
        if isWalkieVisible {
            ws.sendPresence(.online)
        } else {
            ws.sendPresence(.offline)
        }
    }

    /// Best-effort `.offline` presence flush for `UIApplication.willTerminateNotification`.
    public func flushOfflinePresenceForTermination() {
        genderSyncTask?.cancel()
        genderSyncTask = nil
        langSyncTask?.cancel()
        langSyncTask = nil
        voice?.flushForTermination()
        if room != nil || activeMemberToken != nil {
            ws.sendPresence(.offline)
        }
    }

    public func handleNetworkInterfaceChanged() {
        if room != nil {
            ws.forceReconnect()
        }
    }

    // MARK: - Internal Helpers

    private func handleOperationFailure(_ error: Error, expectedSession: UInt64) {
        noteUnauthorizedIfNeeded(error)
        if roomSessionId == expectedSession {
            errorMessage = error.localizedDescription
        }
    }

    private func makeTranslateRequest(
        text: String,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        partnerLanguage: PartnerLanguage,
        tone: ToneRegister,
        speakerGender: SpeakerGender,
        speakerMemory: SpeakerMemory
    ) -> TranslateRequestDTO {
        TranslateRequestDTO(
            text: text,
            sourceLang: sourceLang,
            targetLang: targetLang,
            partnerLanguage: partnerLanguage,
            tone: tone,
            speakerGender: speakerGender,
            contextHistory: recentContext(limit: 6),
            speakerMemory: speakerMemory,
            proMode: true,
            partnerProfile: persistence.loadSettings().partnerProfile
        )
    }

    private func applyRoomResponse(_ res: WalkieRoomResponseDTO, serverScope: String) {
        let key = Self.tokenKey(roomCode: res.room.roomCode, serverScope: serverScope)
        let token = res.memberToken?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        // Never apply a new room on top of capture/lease/send state left over from the old room.
        teardownRoomSession(forgetCode: nil, disconnectWebSocket: true)

        guard !token.isEmpty else {
            errorMessage = "The server did not return a room credential. Please rejoin the room."
            return
        }

        wsBoundSessionId = roomSessionId
        errorMessage = nil
        room = res.room
        roomServerScope = serverScope
        mySlot = res.slot
        members = res.members
        messages = WalkieMessageStore.sortedMessages(res.messages)
        savedRoomCode = res.room.roomCode
        persistence.saveWalkieRoom(res.room.roomCode, serverScope: serverScope)

        activeMemberToken = token
        do {
            try keychain.saveString(token, for: key)
        } catch {
            errorMessage = "Connected, but the room credential could not be saved securely. You may need to rejoin after relaunch."
        }

        wsCallbackEpoch.withLock { $0 &+= 1 }
        ws.connect(roomCode: res.room.roomCode, memberToken: token)
    }

    private func wireWebSocket() {
        let epochLock = wsCallbackEpoch
        ws.onEvent = { [weak self] event in
            let capturedEpoch = epochLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch else { return }
                // Ignore stale WebSocket events after leaving/switching rooms.
                guard self.wsBoundSessionId != 0,
                      self.wsBoundSessionId == self.roomSessionId,
                      self.room != nil else { return }
                self.handleWalkieEvent(event, sessionId: self.wsBoundSessionId)
            }
        }
        ws.onStateChange = { [weak self] state in
            let capturedEpoch = epochLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch else { return }
                if self.room == nil && state != .disconnected {
                    return
                }
                self.connectionState = state
            }
        }
        ws.onRecoveryStateChange = { [weak self] snapshot in
            let capturedEpoch = epochLock.withLock { $0 }
            Task { @MainActor [weak self] in
                guard let self,
                      self.wsCallbackEpoch.withLock({ $0 }) == capturedEpoch else { return }
                self.applyRecoverySnapshot(snapshot)
            }
        }
    }

    /// Clears transient room-operation/socket spinners and voice send state when the
    /// client reports a closed/idle or terminal recovery snapshot. Active room data,
    /// messages, membership, and room credentials are intentionally preserved.
    internal func applyRecoverySnapshot(_ snapshot: WebSocketRecoverySnapshot) {
        guard snapshot.shouldClearTransientState || snapshot.isTerminal else { return }
        isCreatingRoom = false
        isJoiningRoom = false
        if room == nil || snapshot.isTerminal {
            connectionState = .disconnected
        }
        voice?.clearTransientRecoveryState()
    }

    private func handleWalkieEvent(_ event: WalkieServerEvent, sessionId: UInt64) {
        guard roomSessionId == sessionId else { return }
        switch event {
        case .snapshot(let r, let slot, let m, let msgs):
            room = r
            mySlot = slot
            members = m
            messages = WalkieMessageStore.sortedMessages(msgs)
        case .roomUpdated(let r):
            guard room?.roomCode == r.roomCode else { return }
            room = r
        case .memberUpdated(let member):
            members[member.slot.rawValue] = member
        case .messageCreated(let msg, let updatedRoom):
            if let updatedRoom, room?.roomCode == updatedRoom.roomCode {
                room = updatedRoom
            }
            let isNew = !messages.contains(where: { $0.id == msg.id })
            upsertMessage(msg)
            if isNew, msg.senderSlot != mySlot {
                // Suppress foreground local notifications when already viewing the active Walkie room.
                let isAppActive = UIApplication.shared.applicationState == .active
                if !isAppActive {
                    scheduleLocalNotification(for: msg)
                } else if !isWalkieVisible {
                    onIncomingPartnerMessage?(msg)
                }

                // Auto-play only when the app is active, Walkie is visible, and user is not
                // recording/sending PTT (prevents locked-pocket loudspeaker playback).
                voice?.autoPlayIncomingMessageIfNeeded(msg, isAppActive: isAppActive)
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

    internal func upsertMessage(_ msg: WalkieMessage) {
        let sorted = WalkieMessageStore.upsertMessage(msg, into: messages)
        if sorted != messages {
            messages = sorted
        }
    }

    internal func recentContext(limit: Int) -> [ContextMessage] {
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
        guard !isRunningUnderTests else { return }
        let content = UNMutableNotificationContent()
        content.title = msg.senderName
        content.body = msg.translatedText.isEmpty ? msg.originalText : msg.translatedText
        content.sound = .default
        let req = UNNotificationRequest(identifier: "\(notificationIdentifierPrefix)\(msg.id)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    private func clearWalkieNotifications() {
        guard !isRunningUnderTests else { return }
        UNUserNotificationCenter.current().getPendingNotificationRequests { requests in
            let ids = requests.map(\.identifier).filter { $0.hasPrefix(notificationIdentifierPrefix) }
            if !ids.isEmpty {
                UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ids)
            }
        }
        UNUserNotificationCenter.current().getDeliveredNotifications { notifications in
            let ids = notifications.map(\.request.identifier).filter { $0.hasPrefix(notificationIdentifierPrefix) }
            if !ids.isEmpty {
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
            }
        }
    }
}
