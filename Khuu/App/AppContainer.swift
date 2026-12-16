import Foundation
import Observation

public enum AppScreenMode: Sendable, Equatable {
    case faceToFace
    case gathering
    case walkie
}

/// Composition root owning shared services, ViewModels, and navigation/deep-link state.
@MainActor
@Observable
public final class AppContainer {
    public let keychain: KeychainStore
    public let persistence: LocalPersistence
    public let api: KhuuAPIClient
    public let audioRoute: AudioRouteController
    public let toastCenter: ToastCenter
    public let networkMonitor: NetworkMonitor
    public let conversationVM: ConversationViewModel
    public let walkieVM: WalkieViewModel

    public var screenMode: AppScreenMode = .faceToFace
    public var showServerSetupSheet: Bool = false
    public var showLiveSettingsSheet: Bool = false
    public var showDevSettingsSheet: Bool = false

    public init() {
        let keychain = KeychainStore()
        let persistence = LocalPersistence()
        let api = KhuuAPIClient(keychain: keychain)
        let audioRoute = AudioRouteController()

        let liveWS = LiveWebSocketClient(keychain: keychain)
        let faceToFaceAudio = LiveAudioEngine()
        let walkieWS = WalkieWebSocketClient(keychain: keychain)
        let walkieAudio = LiveAudioEngine()

        self.keychain = keychain
        self.persistence = persistence
        self.api = api
        self.audioRoute = audioRoute
        self.toastCenter = ToastCenter()
        self.networkMonitor = NetworkMonitor()
        self.conversationVM = ConversationViewModel(
            api: api,
            ws: liveWS,
            audioEngine: faceToFaceAudio,
            audioRoute: audioRoute,
            persistence: persistence,
            keychain: keychain
        )
        self.walkieVM = WalkieViewModel(
            api: api,
            ws: walkieWS,
            audioEngine: walkieAudio,
            audioRoute: audioRoute,
            persistence: persistence,
            keychain: keychain
        )

        if conversationVM.settings.gatheringMode {
            screenMode = .gathering
        }
    }

    public func onAppLaunch() async {
        await conversationVM.refreshCapabilities()
        if conversationVM.authUnauthorized || (api.currentAPIToken().isEmpty && conversationVM.capabilities == nil) {
            showServerSetupSheet = true
        }
    }

    public func openWalkieMode() {
        conversationVM.stopLiveSession()
        screenMode = .walkie
    }

    public func returnToFaceToFace() {
        if screenMode == .gathering {
            conversationVM.setGatheringMode(false)
        }
        screenMode = .faceToFace
    }

    public func handleDeepLink(_ url: URL) {
        if let code = QRScannerSheet.extractRoomCode(from: url.absoluteString) {
            openWalkieMode()
            Task { await walkieVM.joinRoom(code: code) }
        }
    }
}
