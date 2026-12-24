import KhuuCore
import SwiftUI
import UIKit
import XCTest
@testable import Khuu

// MARK: - Minimal Offline Fakes (no network, no audio hardware)

private final class LayoutTestAPI: KhuuAPIProviding, @unchecked Sendable {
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
        TranslateResponseDTO(translation: "translated:\(request.text)", phonetic: "", alternatives: [])
    }

    func submitVoiceTurn(_ request: VoiceTurnRequestDTO, walkieToken: String?) async throws -> VoiceTurnResponseDTO {
        VoiceTurnResponseDTO(transcript: "Hello", translation: "สวัสดี", phonetic: "", alternatives: [])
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
        WalkieRoomResponseDTO(
            room: WalkieRoom(roomCode: "KH7M4P", name: "Room", creatorUid: deviceId),
            slot: .creator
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
        WalkieRoomResponseDTO(
            room: WalkieRoom(roomCode: roomCode, name: "Room", creatorUid: deviceId),
            slot: .partner
        )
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

private final class LayoutTestWS: WalkieWebSocketProviding, @unchecked Sendable {
    var onEvent: (@Sendable (WalkieServerEvent) -> Void)?
    var onStateChange: (@Sendable (WalkieWSConnectionState) -> Void)?

    func connect(roomCode: String, memberToken: String) {}
    func disconnect() {}
    func reconnectNowIfNeeded(roomCode: String?, memberToken: String?) {}
    func forceReconnect() {}
    func sendPresence(_ status: WalkieMemberStatus) {}
    func sendPresenceAndWait(_ status: WalkieMemberStatus, timeoutMs: Int) async {}
}

private final class LayoutTestAudioEngine: LiveAudioEngineProviding, @unchecked Sendable {
    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    var onEngineError: (@Sendable (String) -> Void)?
    var onMutedSpeechDetected: (@Sendable () -> Void)?
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?

    var isVoiceProcessingActive: Bool { true }
    var isDualRouteChannelMapApplied: Bool { false }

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
    func startCapture(clearManualBuffer: Bool) {}
    func stopCapture() {}
    func stopAll() {}
    func startMicModeProbe() async throws {}
    func stopMicModeProbe() {}
    func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {}
    func flushLivePlayback() {}
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?) {
        onComplete?()
    }
    func stopReplay() {}
}

// MARK: - SwiftUI Test Hosts

@MainActor
private struct PartnerDockTestHost: View {
    let containerHeight: CGFloat
    let isAutoLiveActive: Bool
    let liveState: LiveStreamState
    let activeHealthBanner: LiveHealthEvent?

    @State private var showComposer: Bool
    @State private var draftText: String
    @FocusState private var isComposerFocused: Bool

    init(
        containerHeight: CGFloat,
        isAutoLiveActive: Bool,
        liveState: LiveStreamState = .idle,
        showsComposer: Bool = false,
        draftText: String = "",
        activeHealthBanner: LiveHealthEvent? = nil
    ) {
        self.containerHeight = containerHeight
        self.isAutoLiveActive = isAutoLiveActive
        self.liveState = liveState
        self.activeHealthBanner = activeHealthBanner
        self._showComposer = State(initialValue: showsComposer)
        self._draftText = State(initialValue: draftText)
    }

    var body: some View {
        PartnerBottomDockView(
            lang: .en,
            copy: PaneCopy.make(pane: .en, partner: .en),
            isBottomPane: true,
            containerHeight: containerHeight,
            isAutoLiveActive: isAutoLiveActive,
            liveState: liveState,
            isPlayingLiveAudio: false,
            activePlaybackTargetLang: nil,
            isManualActiveForThisPane: false,
            isManualBusyElsewhere: false,
            isManualTranslating: false,
            isYourTurn: false,
            recordingElapsedSeconds: 0,
            isMicMuted: false,
            isVoiceDetected: false,
            isSendingText: false,
            activeHealthBanner: activeHealthBanner,
            showComposer: $showComposer,
            draftText: $draftText,
            isComposerFocused: $isComposerFocused,
            onManualTap: {},
            onManualPressStart: {},
            onManualPressEnd: {},
            onCancelManual: {},
            onToggleLiveMute: {},
            onInterruptLive: {},
            onCommitLiveTurn: {},
            onSendText: { _, _ in },
            onDismissHealth: {},
            onSwitchToPtt: {}
        )
    }
}

@MainActor
private struct WalkieDockTestHost: View {
    let walkieVM: WalkieViewModel
    let copy: WalkieCopy

    var body: some View {
        WalkieComposerDockView(
            walkieVM: walkieVM,
            speakerMemory: SpeakerMemory(),
            copy: copy
        )
    }
}

// MARK: - Layout Regression Tests

@MainActor
final class PartnerBottomDockLayoutTests: XCTestCase {
    private let proposedSize = CGSize(width: 393, height: 420)

    private func measuredSize<V: View>(of view: V) -> CGSize {
        let controller = UIHostingController(rootView: view)
        controller.view.frame = CGRect(origin: .zero, size: proposedSize)
        controller.view.layoutIfNeeded()
        return controller.sizeThatFits(in: proposedSize)
    }

    func testPartnerBottomDockManualTapToSpeakCompactBarIsNotGreedyAt780() {
        let size = measuredSize(
            of: PartnerDockTestHost(containerHeight: 780, isAutoLiveActive: false)
        )
        XCTAssertGreaterThanOrEqual(size.height, 52, "Tap-to-Speak bar must respect compact barHeight; got \(size)")
        XCTAssertLessThanOrEqual(size.height, 68, "Tap-to-Speak bar must not expand to fill the tall proposal; got \(size)")
    }

    func testPartnerBottomDockManualTapToSpeakTallBarIsNotGreedyAt852() {
        let size = measuredSize(
            of: PartnerDockTestHost(containerHeight: 852, isAutoLiveActive: false)
        )
        XCTAssertGreaterThanOrEqual(size.height, 64, "Tap-to-Speak bar must respect tall barHeight; got \(size)")
        XCTAssertLessThanOrEqual(size.height, 80, "Tap-to-Speak bar must not expand to fill the tall proposal; got \(size)")
    }

    func testPartnerBottomDockAutoLiveIdleStaysCompactAt852() {
        let size = measuredSize(
            of: PartnerDockTestHost(containerHeight: 852, isAutoLiveActive: true)
        )
        XCTAssertLessThanOrEqual(size.height, 80, "Auto Live idle dock must stay compact; got \(size)")
    }

    func testWalkieComposerDockIsNotGreedy() {
        let suiteName = "ee.personal.khuu.tests.docklayout.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storageDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-\(suiteName)", isDirectory: true)
        let keychain = KeychainStore.inMemory(service: suiteName)
        defer {
            defaults.removePersistentDomain(forName: suiteName)
            try? FileManager.default.removeItem(at: storageDirectory)
        }

        let persistence = LocalPersistence(defaults: defaults, storageDirectory: storageDirectory)
        let route = AudioRouteController()
        route.sessionActivationOverrideForTesting = { _, _ in true }
        let vm = WalkieViewModel(
            api: LayoutTestAPI(),
            ws: LayoutTestWS(),
            audioEngine: LayoutTestAudioEngine(),
            audioRoute: route,
            persistence: persistence,
            keychain: keychain,
            micPermissionProvider: { true }
        )

        let size = measuredSize(
            of: WalkieDockTestHost(walkieVM: vm, copy: WalkieCopy.make(locale: .en))
        )
        XCTAssertGreaterThanOrEqual(size.height, 52, "Walkie composer dock must not collapse; got \(size)")
        XCTAssertLessThanOrEqual(size.height, 96, "Walkie composer dock must not expand to fill the tall proposal; got \(size)")
    }
}
