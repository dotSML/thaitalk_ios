import Foundation
import Observation
import UIKit
import os

public enum AppScreenMode: Sendable, Equatable {
    case faceToFace
    case gathering
    case walkie
}

public enum AppRootSheet: String, Identifiable, Sendable {
    case serverSetup
    case liveSettings
    case devSettings

    public var id: String { rawValue }
}

private final class AppLifecycleTokenBag: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: [NSObjectProtocol]())

    func add(_ token: NSObjectProtocol) {
        lock.withLockUnchecked { $0.append(token) }
    }

    deinit {
        let tokens = lock.withLockUnchecked { list -> [NSObjectProtocol] in
            let copy = list
            list.removeAll()
            return copy
        }
        for token in tokens {
            NotificationCenter.default.removeObserver(token)
        }
    }
}

/// Composition root owning shared services, ViewModels, unified audio-route ownership, and navigation/deep-link state.
@MainActor
@Observable
public final class AppContainer {
    public let keychain: KeychainStore
    public let persistence: LocalPersistence
    public let api: KhuuAPIClient
    public let audioRoute: AudioRouteController
    public let sharedAudioEngine: LiveAudioEngine
    public let haptics: HapticsController
    public let liveActivity: LiveActivityController
    public let carPlayWidgetSync: CarPlayWidgetSyncController
    public let networkMonitor: NetworkMonitor
    public let offlineService: OfflineTranslationService
    public let nearbyDiscovery: NearbyWalkieDiscovery
    public let toastCenter: ToastCenter
    public let conversationVM: ConversationViewModel
    public let walkieVM: WalkieViewModel

    public var screenMode: AppScreenMode = .faceToFace {
        didSet {
            walkieVM.isWalkieVisible = (screenMode == .walkie)
        }
    }
    public var activeSheet: AppRootSheet? = nil
    private var pendingSheet: AppRootSheet? = nil
    public var showServerSetupSheet: Bool {
        get { activeSheet == .serverSetup || pendingSheet == .serverSetup }
        set { requestSheet(.serverSetup, presented: newValue) }
    }
    public var showLiveSettingsSheet: Bool {
        get { activeSheet == .liveSettings || pendingSheet == .liveSettings }
        set { requestSheet(.liveSettings, presented: newValue) }
    }
    public var showDevSettingsSheet: Bool {
        get { activeSheet == .devSettings || pendingSheet == .devSettings }
        set { requestSheet(.devSettings, presented: newValue) }
    }

    private func requestSheet(_ sheet: AppRootSheet, presented: Bool) {
        if presented {
            if activeSheet == nil {
                activeSheet = sheet
            } else if activeSheet != sheet {
                pendingSheet = sheet
            }
        } else {
            if pendingSheet == sheet { pendingSheet = nil }
            if activeSheet == sheet { activeSheet = nil }
        }
    }

    public func sheetDidDismiss() {
        activeSheet = nil
        guard let next = pendingSheet else { return }
        pendingSheet = nil
        Task { @MainActor [weak self] in
            guard let self, self.activeSheet == nil else { return }
            self.activeSheet = next
        }
    }

    private let lifecycleTokens = AppLifecycleTokenBag()
    private var hasStartedLaunch = false
    private var isAppLaunched = false
    private var pendingIntentAction: AppIntentLaunchCoordinator.PendingAction?

    public init() {
        let keychain = KeychainStore()
        let persistence = LocalPersistence()
        let api = KhuuAPIClient(keychain: keychain)
        let audioRoute = AudioRouteController()
        let sharedAudioEngine = LiveAudioEngine()
        let haptics = HapticsController()
        let liveActivity = LiveActivityController()
        let carPlayWidgetSync = CarPlayWidgetSyncController()
        let networkMonitor = NetworkMonitor()
        let offlineService = OfflineTranslationService()
        let deviceId = persistence.loadOrCreateDeviceId(keychain: keychain)
        let nearbyDiscovery = NearbyWalkieDiscovery(deviceId: deviceId)
        let toastCenter = ToastCenter()

        let liveWS = LiveWebSocketClient(keychain: keychain)
        let walkieWS = WalkieWebSocketClient(keychain: keychain)

        self.keychain = keychain
        self.persistence = persistence
        self.api = api
        self.audioRoute = audioRoute
        self.sharedAudioEngine = sharedAudioEngine
        self.haptics = haptics
        self.liveActivity = liveActivity
        self.carPlayWidgetSync = carPlayWidgetSync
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
            liveActivity: liveActivity,
            carPlayWidgetSync: carPlayWidgetSync,
            networkMonitor: networkMonitor,
            offlineService: offlineService,
            toastCenter: toastCenter,
            wireAudioRouteCallbacks: false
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
        walkieVM.isWalkieVisible = (screenMode == .walkie)
        conversationVM.onServerSettingsChanged = { [weak self] in
            self?.walkieVM.handleServerSettingsChanged()
        }
        conversationVM.onUnauthorized = { [weak self] in
            self?.showServerSetupSheet = true
        }
        walkieVM.onUnauthorized = { [weak self] in
            self?.conversationVM.handleUnauthorized()
        }

        wireSystemIntegrations()
    }

    public func onAppLaunch() async {
        guard !hasStartedLaunch else { return }
        hasStartedLaunch = true
        liveActivity.cleanupOrphanedActivities()
        carPlayWidgetSync.markSessionEndedIfIdle()
        audioRoute.refreshRouteSnapshot()
        audioRoute.syncAutoCarAudioProfileIfNeeded()
        await offlineService.refreshPackStatus()
        await conversationVM.refreshCapabilities()
        if (conversationVM.authUnauthorized || (api.currentAPIToken().isEmpty && conversationVM.capabilities == nil)) && networkMonitor.isConnected {
            showServerSetupSheet = true
        }
        isAppLaunched = true
        let pending = pendingIntentAction ?? AppIntentLaunchCoordinator.shared.consumeQueuedAction()
        pendingIntentAction = nil
        if let pending {
            handleAppIntentAction(pending)
        }
    }

    public func openWalkieMode() {
        conversationVM.cancelPendingTextWork()
        conversationVM.stopLiveSession()
        conversationVM.releaseAudioEngineOwnership()
        sharedAudioEngine.stopAll()
        screenMode = .walkie
    }

    public func returnToFaceToFace() {
        let comingFromGathering = (screenMode == .gathering)
        walkieVM.cancelVoiceRecording()
        walkieVM.stopReplay()
        sharedAudioEngine.stopAll()
        conversationVM.bindAudioEngineCallbacks()
        if comingFromGathering {
            if conversationVM.settings.gatheringMode {
                conversationVM.setGatheringMode(false)
            }
            screenMode = .faceToFace
        } else if conversationVM.settings.gatheringMode {
            screenMode = .gathering
        } else {
            screenMode = .faceToFace
        }
        conversationVM.syncAudioConfig()
    }

    public func handleDeepLink(_ url: URL) {
        let scheme = url.scheme?.lowercased()
        let host = url.host?.lowercased()
        if scheme == "khuu" {
            guard host == "live" || host == "walkie" else { return }
            if host == "live" {
                if screenMode == .walkie {
                    returnToFaceToFace()
                }
                screenMode = conversationVM.settings.gatheringMode ? .gathering : .faceToFace
                conversationVM.syncAudioConfig()
                return
            }
            if let code = QRScannerSheet.extractRoomCode(from: url.absoluteString) {
                openWalkieMode()
                Task { await walkieVM.joinRoom(code: code) }
            }
            return
        }
        // Cross-server https invite links are only honored when their host matches the
        // currently configured Khuu server to avoid silently switching rooms/servers.
        guard let currentHost = URL(string: api.currentBaseURLString())?.host?.lowercased(),
              let linkHost = host,
              currentHost == linkHost else { return }
        if let code = QRScannerSheet.extractRoomCode(from: url.absoluteString) {
            openWalkieMode()
            Task { await walkieVM.joinRoom(code: code) }
        }
    }

    public func handleSceneDidBecomeActive() {
        audioRoute.refreshRouteSnapshot()
        audioRoute.syncAutoCarAudioProfileIfNeeded()
        conversationVM.retryLiveActivityStartIfNeeded()
        nearbyDiscovery.resumeIfNeeded()
        walkieVM.isWalkieVisible = (screenMode == .walkie)
        walkieVM.reconnectNowIfNeeded()
        if conversationVM.isAutoLiveActive || conversationVM.liveMode == "manual" || walkieVM.isRecordingVoice {
            UIApplication.shared.isIdleTimerDisabled = true
        }
        if isAppLaunched {
            if let pending = pendingIntentAction ?? AppIntentLaunchCoordinator.shared.consumeQueuedAction() {
                pendingIntentAction = nil
                handleAppIntentAction(pending)
            }
        }
    }

    public func handleSceneDidEnterBackground() {
        // Keep active background audio running, but allow display sleep while screen is off/backgrounded
        UIApplication.shared.isIdleTimerDisabled = false
        walkieVM.isWalkieVisible = false
        nearbyDiscovery.pauseForBackground()
        persistence.flushPendingWrites()
    }

    private func wireSystemIntegrations() {
        // Unified AudioRouteController ownership: forward route/interruption/media-reset to whichever mode owns audio.
        audioRoute.onRouteDidChange = { [weak self] in
            guard let self else { return }
            if self.screenMode == .walkie {
                self.walkieVM.handleAudioRouteDidChange()
            } else {
                self.conversationVM.handleAudioRouteDidChange()
            }
        }
        audioRoute.onAutoCarProfileChanged = { [weak self] connected, portName in
            self?.conversationVM.handleAutoCarProfileChanged(connected: connected, portName: portName)
        }
        audioRoute.onHardwareMuteChanged = { [weak self] muted in
            guard let self else { return }
            if self.screenMode != .walkie {
                self.conversationVM.setMicMuted(muted)
            }
        }
        audioRoute.onInterruptionChanged = { [weak self] began, shouldResume in
            guard let self else { return }
            if self.screenMode == .walkie {
                self.walkieVM.handleAudioInterruption(began: began, shouldResume: shouldResume)
            } else {
                self.conversationVM.handleAudioInterruption(began: began, shouldResume: shouldResume)
            }
        }
        audioRoute.onMediaServicesReset = { [weak self] in
            guard let self else { return }
            self.sharedAudioEngine.stopAll()
            self.haptics.invalidateEngine()
            if self.screenMode == .walkie {
                self.walkieVM.handleMediaServicesReset()
            } else {
                self.conversationVM.handleMediaServicesReset()
            }
        }

        // Network recovery & interface transition wiring
        networkMonitor.onBecameOnline = { [weak self] in
            guard let self else { return }
            self.conversationVM.handleNetworkBecameOnline()
            self.walkieVM.handleNetworkInterfaceChanged()
            Task { await self.conversationVM.refreshCapabilities() }
        }
        networkMonitor.onInterfaceChanged = { [weak self] _ in
            guard let self else { return }
            self.conversationVM.handleNetworkInterfaceChanged()
            self.walkieVM.handleNetworkInterfaceChanged()
        }

        // Only toast genuinely new incoming Walkie messages while outside Walkie screen (never on snapshot loads).
        walkieVM.onIncomingPartnerMessage = { [weak self] msg in
            guard let self, self.screenMode != .walkie else { return }
            let copy = WalkieCopy.make(locale: self.walkieVM.myLang)
            let sender = msg.senderName.isEmpty ? copy.partnerFallback : msg.senderName
            self.toastCenter.show(.init(
                id: "walkie-incoming-\(msg.id)",
                message: "\(sender): \(msg.translatedText)",
                tone: .info,
                placement: .top,
                actionTitle: copy.notifIncomingOpen,
                onAction: { [weak self] in self?.openWalkieMode() }
            ))
        }

        AppIntentLaunchCoordinator.shared.onAction = { [weak self] action in
            guard let self else { return }
            guard self.isAppLaunched else {
                self.pendingIntentAction = action
                return
            }
            self.handleAppIntentAction(action)
        }
        KhuuLiveActivityActionBus.shared.onAction = { [weak self] action in
            guard let self, self.screenMode != .walkie else { return false }
            switch action {
            case .startLive:
                guard !self.conversationVM.isAutoLiveActive else { return false }
                Task { @MainActor [weak self] in
                    await self?.conversationVM.startAutoLive()
                }
            case .toggleMute:
                guard self.conversationVM.isAutoLiveActive else { return false }
                self.conversationVM.toggleMute()
            case .replayLast:
                guard self.conversationVM.liveMode != nil else { return false }
                self.conversationVM.replayLastIncomingTurn()
            case .stopLive:
                guard self.conversationVM.liveMode != nil else { return false }
                self.conversationVM.stopLiveSession()
            }
            return true
        }
        KhuuLiveActivityActionBus.shared.onStartLiveAsync = { [weak self] in
            guard let self else { return false }
            if self.screenMode == .walkie {
                self.returnToFaceToFace()
            }
            self.audioRoute.refreshRouteSnapshot()
            self.audioRoute.syncAutoCarAudioProfileIfNeeded()
            if !self.conversationVM.isAutoLiveActive {
                await self.conversationVM.startAutoLive()
            }
            return self.conversationVM.isAutoLiveActive
        }
        KhuuLiveActivityActionBus.shared.onUnhandledWidgetAction = { [weak self] _ in
            guard let self, self.conversationVM.liveMode == nil else { return }
            self.carPlayWidgetSync.markSessionEnded(
                lastSnapshot: nil,
                previousTurn: self.conversationVM.turns.last
            )
        }

        lifecycleTokens.add(
            NotificationCenter.default.addObserver(
                forName: UIApplication.willTerminateNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.walkieVM.flushOfflinePresenceForTermination()
                    self?.offlineService.cancelPendingWork()
                    self?.persistence.flushPendingWrites()
                    self?.liveActivity.endForAppTermination()
                    self?.carPlayWidgetSync.markSessionEndedForAppTermination()
                }
            }
        )

        lifecycleTokens.add(
            NotificationCenter.default.addObserver(
                forName: UIApplication.didReceiveMemoryWarningNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.conversationVM.trimCachesForMemoryPressure()
                    self?.walkieVM.trimCachesForMemoryPressure()
                }
            }
        )
    }

    private func handleAppIntentAction(_ action: AppIntentLaunchCoordinator.PendingAction) {
        switch action {
        case .startLive:
            if screenMode == .walkie {
                returnToFaceToFace()
            }
            if conversationVM.settings.gatheringMode {
                conversationVM.setGatheringMode(false)
            }
            screenMode = .faceToFace
            if !conversationVM.isAutoLiveActive {
                Task { await conversationVM.startAutoLive() }
            }
        case .startGathering:
            if screenMode == .walkie {
                returnToFaceToFace()
            }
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
