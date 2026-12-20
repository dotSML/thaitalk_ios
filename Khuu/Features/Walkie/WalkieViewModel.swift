import KhuuCore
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
    public var myGender: SpeakerGender
    public var voiceAutoPlay: Bool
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
                cancelVoiceRecording(sendPresence: false)
                if room != nil || activeMemberToken != nil {
                    ws.sendPresence(.offline)
                    didSendOfflinePresenceForVisibilityLoss = true
                } else {
                    didSendOfflinePresenceForVisibilityLoss = false
                }
            }
        }
    }
    public var onIncomingPartnerMessage: ((WalkieMessage) -> Void)?
    public var onUnauthorized: (() -> Void)?

    public private(set) var isCreatingRoom: Bool = false
    public private(set) var isJoiningRoom: Bool = false
    public var isLoading: Bool { isCreatingRoom || isJoiningRoom }

    public private(set) var isRecordingVoice: Bool = false
    public private(set) var recordingStartedAt: Date? = nil
    public private(set) var isSending: Bool = false
    public private(set) var replayingMessageId: String? = nil
    public private(set) var replayingSlow: Bool = false
    public private(set) var audioLevel: Double = 0
    public private(set) var isVoiceDetected: Bool = false
    public private(set) var connectionState: WalkieWSConnectionState = .disconnected
    public private(set) var errorMessage: String? = nil

    private let api: any KhuuAPIProviding
    private let ws: any WalkieWebSocketProviding
    private let audioEngine: any LiveAudioEngineProviding
    private var audioEngineLease: AudioEngineOwnershipLease?
    private let audioRoute: AudioRouteController
    private let persistence: LocalPersistence
    private var preferredAudioProfile: KhuuAudioProfile = .tabletopSpeakerphone
    private let keychain: KeychainStore
    private let haptics: HapticsController?
    private let networkMonitor: NetworkMonitor?
    private let micPermissionProvider: (@Sendable () async -> Bool)?
    private let deviceId: String

    private var activeMemberToken: String? = nil
    private var roomServerScope: String? = nil
    private var roomSessionId: UInt64 = 0
    private var wsBoundSessionId: UInt64 = 0
    private var replayGeneration: UInt64 = 0
    private var isStartingRecording: Bool = false
    private var recordingGeneration: UInt64 = 0
    private var sendGeneration: UInt64 = 0
    private var activeSendToken: UInt64? = nil
    private var isCyclingTone: Bool = false
    private var didActivateAudioRouteForWalkie: Bool = false
    private var didSendOfflinePresenceForVisibilityLoss: Bool = false
    internal private(set) var audioRouteDeactivationCount: Int = 0
    private var langSyncTask: Task<Void, Never>?
    private var genderSyncTask: Task<Void, Never>?
    private var voiceAutoPlaySyncTask: Task<Void, Never>?
    private var recordingCapTask: Task<Void, Never>?
    private var lastAutoPlayedMessageId: String? = nil
    private var wavCache: [String: Data] = [:]
    private var wavCacheOrder: [String] = []
    private var wavCacheBytes: Int = 0
    private static let maxWavCacheBytes = 12 * 1024 * 1024

    internal static func normalizedServerScope(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return KhuuURLBuilder.normalizeBaseURLString(trimmed, allowBareHost: true) ?? trimmed
    }

    private var currentServerScope: String {
        Self.normalizedServerScope(api.currentBaseURLString())
    }

    private static func tokenKey(roomCode: String, serverScope: String) -> KeychainStore.SecretKey {
        .walkieMemberToken(roomCode: roomCode.uppercased(), serverScope: serverScope)
    }

    public init(
        api: any KhuuAPIProviding,
        ws: any WalkieWebSocketProviding,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        persistence: LocalPersistence,
        keychain: KeychainStore,
        haptics: HapticsController? = nil,
        networkMonitor: NetworkMonitor? = nil,
        micPermissionProvider: (@Sendable () async -> Bool)? = nil
    ) {
        self.api = api
        self.ws = ws
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.persistence = persistence
        self.keychain = keychain
        self.haptics = haptics
        self.networkMonitor = networkMonitor
        self.micPermissionProvider = micPermissionProvider

        let initialServerScope = Self.normalizedServerScope(api.currentBaseURLString())
        self.myName = persistence.loadWalkieMyName()
        self.myLang = persistence.loadWalkieMyLang()
        self.myGender = persistence.loadWalkieMyGender()
        self.voiceAutoPlay = persistence.loadWalkieAutoPlay()
        self.savedRoomCode = persistence.loadSavedWalkieRoom(serverScope: initialServerScope)
        self.deviceId = persistence.loadOrCreateDeviceId(keychain: keychain)
        if let rawProfile = persistence.loadAudioProfileRaw(),
           let savedProfile = KhuuAudioProfile(rawValue: rawProfile) {
            self.preferredAudioProfile = savedProfile
        }

        wireWebSocket()
    }

    public var partnerMember: WalkieRoomMember? {
        guard let mySlot else { return nil }
        let partnerKey = mySlot == .creator ? WalkieMemberSlot.partner.rawValue : WalkieMemberSlot.creator.rawValue
        return members[partnerKey]
    }

    public enum PartnerPresenceKind: Sendable, Equatable {
        case waiting
        case speaking
        case translating
        case online
        case offline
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
            return ageSec <= 150 ? .speaking : .offline
        case .translating:
            return ageSec <= 150 ? .translating : .offline
        case .online:
            return ageSec <= 150 ? .online : .offline
        }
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

    public var shareURLString: String {
        let base = api.currentBaseURLString()
        let code = room?.roomCode ?? ""
        return "\(base)/?mode=walkie&room=\(code)"
    }

    public func savePreferences() {
        persistence.saveWalkieMyName(myName)
        persistence.saveWalkieMyLang(myLang)
        persistence.saveWalkieMyGender(myGender)
        persistence.saveWalkieAutoPlay(voiceAutoPlay)
    }

    @discardableResult
    public func requestNotificationPermission() async -> UNAuthorizationStatus {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else {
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

    private func mapWalkieError(_ error: Error) -> String {
        let copy = WalkieCopy.make(locale: myLang)
        if case let KhuuAPIError.httpStatus(code, msg) = error {
            if code == 404 { return copy.roomNotFoundError }
            if code == 409 { return copy.roomFullError }
            if !msg.isEmpty { return msg }
        }
        return error.localizedDescription
    }

    private func noteUnauthorizedIfNeeded(_ error: Error) {
        if case KhuuAPIError.unauthorized = error {
            onUnauthorized?()
        }
    }

    public func leaveRoom(forgetSaved: Bool = false) {
        let codeToForget = forgetSaved ? room?.roomCode : nil
        teardownRoomSession(forgetCode: codeToForget, disconnectWebSocket: false)
        ws.sendPresence(.offline)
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
            ws.disconnect()
        }
    }

    /// Idempotent room-session teardown: cancels timers/tasks, invalidates in-flight work,
    /// stops capture/replay, releases engine leases/audio activation, clears per-room caches,
    /// resets transient state and (optionally) disconnects the room WebSocket.
    private func teardownRoomSession(forgetCode: String?, disconnectWebSocket: Bool = true) {
        roomSessionId &+= 1
        wsBoundSessionId = 0
        recordingGeneration &+= 1
        sendGeneration &+= 1
        activeSendToken = nil

        let wasStarting = isStartingRecording
        let wasCapturing = isRecordingVoice
        isStartingRecording = false
        isRecordingVoice = false
        recordingStartedAt = nil
        isSending = false
        isCyclingTone = false
        audioLevel = 0
        isVoiceDetected = false
        connectionState = .disconnected

        langSyncTask?.cancel()
        langSyncTask = nil
        genderSyncTask?.cancel()
        genderSyncTask = nil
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
        UIApplication.shared.isIdleTimerDisabled = false
        maybeDeactivateAudioSessionIfIdle()

        clearWavCache()
        lastAutoPlayedMessageId = nil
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
            ws.disconnect()
        }
    }

    @discardableResult
    private func passesWalkieGuardrail(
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
        guard !trimmed.isEmpty, !isSending, let room, let token = activeMemberToken else { return false }
        let expectedSession = roomSessionId

        sendGeneration &+= 1
        let sendToken = sendGeneration
        activeSendToken = sendToken
        isSending = true
        errorMessage = nil
        ws.sendPresence(.translating)
        defer {
            if activeSendToken == sendToken {
                activeSendToken = nil
                isSending = false
                if roomSessionId == expectedSession {
                    sendIdlePresence()
                }
            }
        }

        let target = WalkieMessageStore.targetLanguage(for: myLang, partnerLanguage: room.partnerLanguage)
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
                    proMode: true,
                    partnerProfile: persistence.loadSettings().partnerProfile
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
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession {
                errorMessage = error.localizedDescription
            }
            return false
        }
    }

    public func startVoiceRecording(speakerMemoryForCap: SpeakerMemory = SpeakerMemory()) async {
        guard !isStartingRecording, !isRecordingVoice, !isSending,
              room != nil, activeMemberToken != nil else { return }
        isStartingRecording = true
        let expectedSession = roomSessionId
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
        guard roomSessionId == expectedSession,
              recordingGeneration == expectedRecordingGen,
              isWalkieVisible,
              room != nil,
              activeMemberToken != nil else { return }
        guard granted else {
            errorMessage = "Microphone permission required for voice messages."
            return
        }

        errorMessage = nil
        stopReplay(deactivateAudioRoute: false)
        guard activateWalkieAudioSession(intent: .handheldDirectional) else {
            errorMessage = audioRoute.lastError ?? "Audio session unavailable."
            return
        }

        var cfg = AudioCaptureConfig()
        cfg.turnMode = "manual"
        cfg.hardwareTailMs = audioRoute.outputLatencyMs
        cfg.narrowbandMode = audioRoute.isNarrowbandHardware
        let callbacks = AudioEngineCallbacks(
            onCaptureFrame: { [weak self] event in
                guard event.shouldUpdateUI else { return }
                Task { @MainActor [weak self] in
                    guard let self, self.roomSessionId == expectedSession, self.isRecordingVoice else { return }
                    self.audioLevel = event.levelNormalized
                    self.isVoiceDetected = event.gateOpen && !event.shielded
                }
            },
            onEngineError: { [weak self] msg in
                Task { @MainActor [weak self] in
                    guard let self, self.roomSessionId == expectedSession else { return }
                    self.errorMessage = msg
                }
            }
        )
        audioEngineLease = audioEngine.acquireOwnership(.walkie, callbacks: callbacks)
        audioEngine.updateConfig(cfg)
        audioEngine.setMuted(false)
        audioEngine.startCapture(clearManualBuffer: true)
        UIApplication.shared.isIdleTimerDisabled = true
        haptics?.play(.walkiePTTDown)
        recordingStartedAt = Date()
        isRecordingVoice = true
        ws.sendPresence(.speaking)

        // Automatically finalize at the 60s manual PCM capture buffer cap.
        recordingCapTask?.cancel()
        recordingCapTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(60))
            guard !Task.isCancelled, let self,
                  self.roomSessionId == expectedSession,
                  self.isRecordingVoice else { return }
            await self.finishVoiceRecording(speakerMemory: speakerMemoryForCap)
        }
    }

    public func cancelVoiceRecording() {
        cancelVoiceRecording(sendPresence: true)
    }

    private func cancelVoiceRecording(sendPresence: Bool) {
        recordingGeneration &+= 1
        recordingCapTask?.cancel()
        recordingCapTask = nil
        let wasStarting = isStartingRecording
        isStartingRecording = false
        guard isRecordingVoice else {
            if wasStarting {
                audioEngine.stopCapture()
                audioEngine.clearManualCaptureBuffer()
                releaseAudioEngineOwnership()
                audioLevel = 0
                isVoiceDetected = false
                UIApplication.shared.isIdleTimerDisabled = false
                maybeDeactivateAudioSessionIfIdle()
            }
            return
        }
        isRecordingVoice = false
        recordingStartedAt = nil
        audioLevel = 0
        isVoiceDetected = false
        UIApplication.shared.isIdleTimerDisabled = false
        audioEngine.stopCapture()
        audioEngine.clearManualCaptureBuffer()
        releaseAudioEngineOwnership()
        maybeDeactivateAudioSessionIfIdle()
        if sendPresence {
            sendIdlePresence()
        }
    }

    public func finishVoiceRecording(speakerMemory: SpeakerMemory) async {
        recordingCapTask?.cancel()
        recordingCapTask = nil
        guard isRecordingVoice, let room, let token = activeMemberToken else { return }
        let expectedSession = roomSessionId
        let expectedLease = audioEngineLease
        isRecordingVoice = false
        recordingStartedAt = nil
        audioLevel = 0
        isVoiceDetected = false
        UIApplication.shared.isIdleTimerDisabled = false
        haptics?.play(.walkiePTTUp)

        // Close the async state gap: block overlapping PTT starts / text sends / auto-play
        // BEFORE suspending on the audio queue drain.
        sendGeneration &+= 1
        let sendToken = sendGeneration
        activeSendToken = sendToken
        isSending = true
        errorMessage = nil
        ws.sendPresence(.translating)
        defer {
            if activeSendToken == sendToken {
                activeSendToken = nil
                isSending = false
                if roomSessionId == expectedSession {
                    sendIdlePresence()
                }
            }
        }

        // Drain audioQueue + dspQueue cleanly so the final words are never clipped before WAV export.
        let wavBase64 = await audioEngine.stopCaptureAndExportManualWavBase64()
        if let lease = expectedLease, audioEngineLease == lease {
            audioEngineLease = nil
            audioEngine.releaseOwnership(lease)
        }
        guard roomSessionId == expectedSession else { return }
        maybeDeactivateAudioSessionIfIdle()
        guard let wavBase64 else { return }

        let target = WalkieMessageStore.targetLanguage(for: myLang, partnerLanguage: room.partnerLanguage)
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
                    proMode: true,
                    partnerProfile: persistence.loadSettings().partnerProfile
                ),
                walkieToken: token
            )
            guard roomSessionId == expectedSession else { return }
            guard !res.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                  !res.translation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return
            }
            guard passesWalkieGuardrail(
                sourceText: res.transcript,
                translation: res.translation,
                targetLang: res.targetLang ?? target
            ) else { return }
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
                inputMode: "voice",
                id: WalkieLogic.makeClientMessageId()
            )
            guard roomSessionId == expectedSession else { return }
            upsertMessage(created)
        } catch is CancellationError {
            return
        } catch {
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func senderGender(for message: WalkieMessage) -> SpeakerGender {
        if let member = members[message.senderSlot.rawValue] {
            return member.gender
        }
        if message.senderSlot == mySlot {
            return myGender
        }
        return .neutral
    }

    public func replayMessage(_ message: WalkieMessage, slow: Bool) async {
        let text = message.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let expectedSession = roomSessionId
        let gender = senderGender(for: message)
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

        let walkieToken = activeMemberToken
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
            guard roomSessionId == expectedSession,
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
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession && replayGeneration == expectedReplay {
                replayingMessageId = nil
                replayingSlow = false
                errorMessage = error.localizedDescription
            }
        }
    }

    public func reconnectNowIfNeeded() {
        guard let roomCode = room?.roomCode, let token = activeMemberToken else { return }
        ws.reconnectNowIfNeeded(roomCode: roomCode, memberToken: token)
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
        while wavCacheOrder.count > 16 || (wavCacheBytes > Self.maxWavCacheBytes && !wavCacheOrder.isEmpty) {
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

    public func trimCachesForMemoryPressure() {
        clearWavCache()
    }

    private func clearWalkieNotifications() {
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        UNUserNotificationCenter.current().getPendingNotificationRequests { requests in
            let ids = requests.map(\.identifier).filter { $0.hasPrefix("walkie-") }
            if !ids.isEmpty {
                UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ids)
            }
        }
        UNUserNotificationCenter.current().getDeliveredNotifications { notifications in
            let ids = notifications.map(\.request.identifier).filter { $0.hasPrefix("walkie-") }
            if !ids.isEmpty {
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
            }
        }
    }

    @discardableResult
    public func correctMessage(_ message: WalkieMessage, correctedOriginal: String, speakerMemory: SpeakerMemory) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let room, let token = activeMemberToken else { return false }
        let expectedSession = roomSessionId
        errorMessage = nil
        do {
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: clean,
                    sourceLang: message.sourceLang,
                    targetLang: message.targetLang,
                    partnerLanguage: room.partnerLanguage,
                    tone: message.tone,
                    speakerGender: senderGender(for: message),
                    contextHistory: recentContext(limit: 6),
                    speakerMemory: speakerMemory,
                    proMode: true,
                    partnerProfile: persistence.loadSettings().partnerProfile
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
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession {
                errorMessage = error.localizedDescription
            }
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
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession {
                errorMessage = error.localizedDescription
            }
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
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession {
                errorMessage = error.localizedDescription
            }
            return false
        }
    }

    public func toggleVoiceAutoPlay() async {
        voiceAutoPlay.toggle()
        persistence.saveWalkieAutoPlay(voiceAutoPlay)
        guard let room, let token = activeMemberToken else { return }
        let expectedSession = roomSessionId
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
                guard !Task.isCancelled, self.roomSessionId == expectedSession else { return }
                self.noteUnauthorizedIfNeeded(error)
                self.errorMessage = self.mapWalkieError(error)
            }
        }
        voiceAutoPlaySyncTask = task
        await task.value
    }

    public func handleServerSettingsChanged() {
        let scope = currentServerScope
        if room != nil, roomServerScope != scope {
            teardownRoomSession(forgetCode: nil, disconnectWebSocket: true)
        }
        savedRoomCode = persistence.loadSavedWalkieRoom(serverScope: scope)
        guard let room, let token = activeMemberToken else { return }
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
            noteUnauthorizedIfNeeded(error)
            if roomSessionId == expectedSession {
                errorMessage = error.localizedDescription
            }
            return false
        }
    }

    public func dismissError() {
        errorMessage = nil
    }

    public func stopReplay() {
        stopReplay(deactivateAudioRoute: true)
    }

    private func stopReplay(deactivateAudioRoute: Bool) {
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
        audioEngine.playWavData(wav, playbackRate: slow ? 0.72 : 1.0, bus: bus) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.roomSessionId == expectedSession,
                   self.replayingMessageId == message.id,
                   self.replayGeneration == expectedReplay {
                    self.replayingMessageId = nil
                    self.replayingSlow = false
                    self.maybeDeactivateAudioSessionIfIdle()
                }
            }
        }
    }

    @discardableResult
    private func activateWalkieAudioSession(intent: AudioCaptureIntent) -> Bool {
        let profile = audioRoute.isCarAudioRoute ? audioRoute.activeProfile : preferredAudioProfile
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

    private func sendIdlePresence() {
        guard room != nil || activeMemberToken != nil else { return }
        if isWalkieVisible {
            ws.sendPresence(.online)
        } else {
            ws.sendPresence(.offline)
        }
    }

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
            guard let targetLang else { return .earbudsOnly }
            let wearerLang: LanguageCode = settings.dualRouteWearer == .thai ? .th : (partnerLanguage == .et ? .et : .en)
            return targetLang == wearerLang ? .earbudsOnly : .speakerOnly
        }
    }

    private func resolveDualRouteBus(for targetLang: LanguageCode?) -> AudioOutputBus {
        let settings = persistence.loadSettings()
        let partnerLanguage = room?.partnerLanguage ?? settings.partnerLanguage
        return Self.dualRouteOutputBus(
            for: targetLang,
            effectiveProfile: audioRoute.effectiveProfile,
            topology: audioRoute.dualRouteTopology,
            settings: settings,
            partnerLanguage: partnerLanguage
        )
    }

    private func releaseAudioEngineOwnership() {
        guard let lease = audioEngineLease else { return }
        audioEngineLease = nil
        audioEngine.releaseOwnership(lease)
    }

    /// Best-effort `.offline` presence flush for `UIApplication.willTerminateNotification`.
    public func flushOfflinePresenceForTermination() {
        recordingCapTask?.cancel()
        recordingCapTask = nil
        genderSyncTask?.cancel()
        genderSyncTask = nil
        langSyncTask?.cancel()
        langSyncTask = nil
        voiceAutoPlaySyncTask?.cancel()
        voiceAutoPlaySyncTask = nil
        if isRecordingVoice {
            isRecordingVoice = false
            audioEngine.stopCapture()
        }
        releaseAudioEngineOwnership()
        if room != nil || activeMemberToken != nil {
            ws.sendPresence(.offline)
        }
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

        ws.connect(roomCode: res.room.roomCode, memberToken: token)
    }

    private func wireWebSocket() {
        ws.onEvent = { [weak self] event in
            Task { @MainActor [weak self] in
                guard let self else { return }
                // Ignore stale WebSocket events after leaving/switching rooms.
                guard self.wsBoundSessionId != 0,
                      self.wsBoundSessionId == self.roomSessionId,
                      self.room != nil else { return }
                self.handleWalkieEvent(event, sessionId: self.wsBoundSessionId)
            }
        }
        ws.onStateChange = { [weak self] state in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.room == nil && state != .disconnected {
                    return
                }
                self.connectionState = state
            }
        }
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
                if voiceAutoPlay && isAppActive && isWalkieVisible && !isRecordingVoice && !isStartingRecording && !isSending && lastAutoPlayedMessageId != msg.id {
                    lastAutoPlayedMessageId = msg.id
                    Task { [weak self] in await self?.replayMessage(msg, slow: false) }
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
        let sorted = WalkieMessageStore.upsertMessage(msg, into: messages)
        if sorted != messages {
            messages = sorted
        }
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
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        let content = UNMutableNotificationContent()
        content.title = msg.senderName
        content.body = msg.translatedText.isEmpty ? msg.originalText : msg.translatedText
        content.sound = .default
        let req = UNNotificationRequest(identifier: "walkie-\(msg.id)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }
}
