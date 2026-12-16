import Foundation
import Observation
import UIKit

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
    public let sharedAudioEngine: LiveAudioEngine
    public let haptics: HapticsController
    public let nowPlaying: NowPlayingSessionController
    public let liveActivity: LiveActivityController
    public let networkMonitor: NetworkMonitor
    public let offlineService: OfflineTranslationService
    public let nearbyDiscovery: NearbyWalkieDiscovery
    public let toastCenter: ToastCenter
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
        let sharedAudioEngine = LiveAudioEngine()
        let haptics = HapticsController()
        let nowPlaying = NowPlayingSessionController()
        let liveActivity = LiveActivityController()
        let networkMonitor = NetworkMonitor()
        let offlineService = OfflineTranslationService()
        let nearbyDiscovery = NearbyWalkieDiscovery()
        let toastCenter = ToastCenter()

        let liveWS = LiveWebSocketClient(keychain: keychain)
        let walkieWS = WalkieWebSocketClient(keychain: keychain)

        self.keychain = keychain
        self.persistence = persistence
        self.api = api
        self.audioRoute = audioRoute
        self.sharedAudioEngine = sharedAudioEngine
        self.haptics = haptics
        self.nowPlaying = nowPlaying
        self.liveActivity = liveActivity
        self.networkMonitor = networkMonitor
        self.offlineService = offlineService
        self.nearbyDiscovery = nearbyDiscovery
        self.toastCenter = toastCenter

        self.conversationVM = ConversationViewModel(
            api: api,
            ws: liveWS,
            audioEngine: sharedAudioEngine,
            audioRoute: audioRoute,
            persistence: persistence,
            keychain: keychain,
            haptics: haptics,
            nowPlaying: nowPlaying,
            liveActivity: liveActivity,
            networkMonitor: networkMonitor,
            offlineService: offlineService,
            toastCenter: toastCenter
        )
        self.walkieVM = WalkieViewModel(
            api: api,
            ws: walkieWS,
            audioEngine: sharedAudioEngine,
            audioRoute: audioRoute,
            persistence: persistence,
            keychain: keychain,
            haptics: haptics,
            networkMonitor: networkMonitor
        )

        if conversationVM.settings.gatheringMode {
            screenMode = .gathering
        }

        wireSystemIntegrations()
    }

    public func onAppLaunch() async {
        liveActivity.cleanupOrphanedActivities()
        audioRoute.syncAutoCarAudioProfileIfNeeded()
        await offlineService.refreshPackStatus()
        await conversationVM.refreshCapabilities()
        if (conversationVM.authUnauthorized || (api.currentAPIToken().isEmpty && conversationVM.capabilities == nil)) && networkMonitor.isConnected {
            showServerSetupSheet = true
        }
        if let pending = AppIntentLaunchCoordinator.shared.consumeQueuedAction() {
            handleAppIntentAction(pending)
        }
    }

    public func openWalkieMode() {
        conversationVM.stopLiveSession()
        sharedAudioEngine.stopAll()
        screenMode = .walkie
    }

    public func returnToFaceToFace() {
        walkieVM.cancelVoiceRecording()
        sharedAudioEngine.stopAll()
        conversationVM.bindAudioEngineCallbacks()
        if screenMode == .gathering {
            conversationVM.setGatheringMode(false)
        }
        screenMode = .faceToFace
    }

    public func handleDeepLink(_ url: URL) {
        if url.scheme?.lowercased() == "khuu", url.host?.lowercased() == "live" {
            if screenMode == .walkie {
                returnToFaceToFace()
            }
            if conversationVM.settings.gatheringMode {
                screenMode = .gathering
            }
            return
        }
        if let code = QRScannerSheet.extractRoomCode(from: url.absoluteString) {
            openWalkieMode()
            Task { await walkieVM.joinRoom(code: code) }
        }
    }

    public func handleSceneDidBecomeActive() {
        haptics.restartEngineIfNeeded()
        audioRoute.refreshRouteSnapshot()
        walkieVM.reconnectNowIfNeeded()
        if conversationVM.isAutoLiveActive || conversationVM.liveMode == "manual" {
            UIApplication.shared.isIdleTimerDisabled = true
        }
        if let pending = AppIntentLaunchCoordinator.shared.consumeQueuedAction() {
            handleAppIntentAction(pending)
        }
    }

    public func handleSceneDidEnterBackground() {
        // Keep active background audio running, but allow display sleep while screen is off/backgrounded
        UIApplication.shared.isIdleTimerDisabled = false
        nearbyDiscovery.stopAdvertising()
        nearbyDiscovery.stopBrowsing()
    }

    private func wireSystemIntegrations() {
        networkMonitor.onBecameOnline = { [weak self] in
            guard let self else { return }
            self.conversationVM.handleNetworkBecameOnline()
            self.walkieVM.reconnectNowIfNeeded()
            Task { await self.conversationVM.refreshCapabilities() }
        }
        networkMonitor.onInterfaceChanged = { [weak self] _ in
            guard let self else { return }
            self.conversationVM.handleNetworkBecameOnline()
            self.walkieVM.reconnectNowIfNeeded()
        }
        AppIntentLaunchCoordinator.shared.onAction = { [weak self] action in
            self?.handleAppIntentAction(action)
        }
        KhuuLiveActivityActionBus.shared.onAction = { [weak self] action in
            guard let self else { return }
            switch action {
            case .toggleMute:
                self.conversationVM.toggleMute()
            case .replayLast:
                self.conversationVM.replayLastIncomingTurn()
            case .stopLive:
                self.conversationVM.stopLiveSession()
            }
        }
    }

    private func handleAppIntentAction(_ action: AppIntentLaunchCoordinator.PendingAction) {
        switch action {
        case .startLive:
            if conversationVM.settings.gatheringMode {
                conversationVM.setGatheringMode(false)
            }
            screenMode = .faceToFace
            if !conversationVM.isAutoLiveActive {
                Task { await conversationVM.startAutoLive() }
            }
        case .startGathering:
            if !conversationVM.settings.gatheringMode {
                conversationVM.setGatheringMode(true)
            }
            screenMode = .gathering
            if !conversationVM.isAutoLiveActive {
                Task { await conversationVM.startAutoLive() }
            }
        case .openWalkie:
            openWalkieMode()
            if walkieVM.room == nil, let saved = walkieVM.savedRoomCode, !saved.isEmpty {
                Task { await walkieVM.joinRoom(code: saved) }
            }
        }
    }
}
