import Foundation
import Observation
import UIKit
import os

public enum AppScreenMode: Sendable, Equatable {
    case translate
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
    public let idleTimer = IdleTimerController()
    public let conversationVM: ConversationViewModel
    public let walkieVM: WalkieViewModel

    // Bangkok Text Translate stack (shares Keychain KHUU_API_TOKEN & single LiveAudioEngine lease)
    public let bangkokAPI: BangkokAPIClient
    public let bangkokSettings: BangkokSettingsStore
    public let bangkokPersonalization: BangkokPersonalizationStore
    public let bangkokPromptStore: BangkokPromptStore
    public let bangkokStatsStore: BangkokStatsStore
    public let bangkokSpeech: BangkokSpeechController
    public let bangkokDictation: BangkokDictationController
    public let bangkokTranslateVM: BangkokTranslateViewModel

    /// Narrow observable stores owned by the session/walkie facades. App-level
    /// composition reads these directly so isolated state (connection, transcript,
    /// audio meter, surface sync, room, voice) does not require observing the
    /// coordinating ViewModels.
    public var sessionConnection: SessionConnectionStore { conversationVM.sessionConnection }
    public var transcriptStage: TranscriptStageStore { conversationVM.transcriptStage }
    public var audioMeter: AudioMeterStore { conversationVM.audioMeter }
    public var surfaceSync: SurfaceSyncCoordinator { conversationVM.surfaceSync }
    public var walkieRoom: WalkieRoomStore { walkieVM.roomStore }
    public var walkieVoice: WalkieVoiceStore { walkieVM.voiceStore }

    public var screenMode: AppScreenMode = .translate {
        didSet {
            walkieRoom.isWalkieVisible = (screenMode == .walkie)
            if screenMode == .translate {
                bangkokSettings.startPingPolling()
            } else {
                bangkokSettings.stopPingPolling()
            }
        }
    }
    public var walkieReturnDestination: AppScreenMode = .translate
    public var activeSheet: AppRootSheet? = nil
    private var pendingSheet: AppRootSheet? = nil
    public var showServerSetupSheet: Bool {
        get { isSheetActive(.serverSetup) }
        set { requestSheet(.serverSetup, presented: newValue) }
    }
    public var showLiveSettingsSheet: Bool {
        get { isSheetActive(.liveSettings) }
        set { requestSheet(.liveSettings, presented: newValue) }
    }
    public var showDevSettingsSheet: Bool {
        get { isSheetActive(.devSettings) }
        set { requestSheet(.devSettings, presented: newValue) }
    }

    private func isSheetActive(_ sheet: AppRootSheet) -> Bool {
        activeSheet == sheet || pendingSheet == sheet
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
            wireAudioRouteCallbacks: false,
            idleTimer: idleTimer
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
        // Share the app-wide idle-timer coordinator with the Walkie voice store,
        // which is constructed inside WalkieViewModel.
        self.walkieVM.voiceStore.adoptIdleTimer(idleTimer)

        // Initialize Bangkok Text Translate stack sharing Keychain + LiveAudioEngine
        let bangkokAPI = BangkokAPIClient(keychain: keychain)
        let bangkokSettings = BangkokSettingsStore(api: bangkokAPI)
        let bangkokPersonalization = BangkokPersonalizationStore(api: bangkokAPI)
        let bangkokPromptStore = BangkokPromptStore(api: bangkokAPI)
        let bangkokStatsStore = BangkokStatsStore(api: bangkokAPI)
        let bangkokSpeech = BangkokSpeechController()
        let bangkokDictation = BangkokDictationController(audioEngine: sharedAudioEngine, audioRoute: audioRoute)
        let bangkokTranslateVM = BangkokTranslateViewModel(
            api: bangkokAPI,
            settingsStore: bangkokSettings,
            personalizationStore: bangkokPersonalization,
            promptStore: bangkokPromptStore,
            statsStore: bangkokStatsStore,
            speech: bangkokSpeech,
            dictation: bangkokDictation
        )
        self.bangkokAPI = bangkokAPI
        self.bangkokSettings = bangkokSettings
        self.bangkokPersonalization = bangkokPersonalization
        self.bangkokPromptStore = bangkokPromptStore
        self.bangkokStatsStore = bangkokStatsStore
        self.bangkokSpeech = bangkokSpeech
        self.bangkokDictation = bangkokDictation
        self.bangkokTranslateVM = bangkokTranslateVM

        walkieRoom.isWalkieVisible = (screenMode == .walkie)
        sessionConnection.onServerSettingsChanged = { [weak self] in
            self?.walkieRoom.handleServerSettingsChanged()
            self?.bangkokTranslateVM.handleCredentialsChanged()
        }
        sessionConnection.onUnauthorized = { [weak self] in
            self?.showServerSetupSheet = true
        }
        walkieRoom.onUnauthorized = { [weak self] in
            self?.sessionConnection.handleUnauthorized()
        }
        bangkokSettings.onUnauthorized = { [weak self] in
            self?.showServerSetupSheet = true
        }
        bangkokPersonalization.onUnauthorized = { [weak self] in
            self?.showServerSetupSheet = true
        }
        bangkokPromptStore.onUnauthorized = { [weak self] in
            self?.showServerSetupSheet = true
        }
        bangkokTranslateVM.onUnauthorized = { [weak self] in
            self?.showServerSetupSheet = true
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
        if screenMode == .translate {
            bangkokSettings.startPingPolling()
        }
        await offlineService.refreshPackStatus()
        async let khuuCapsTask: Void = sessionConnection.refreshCapabilities()
        async let bangkokAuthTask: Void = bangkokSettings.refreshAuthAndSettings()
        _ = await (khuuCapsTask, bangkokAuthTask)

        if !api.currentAPIToken().isEmpty && !bangkokSettings.authUnauthorized {
            async let p: Void = bangkokPersonalization.refreshAll()
            async let h: Void = bangkokTranslateVM.fetchHistory()
            _ = await (p, h)
            if bangkokSettings.isAdmin {
                await bangkokPromptStore.load()
            }
        }

        if (sessionConnection.authUnauthorized
            || bangkokSettings.authUnauthorized
            || (api.currentAPIToken().isEmpty && sessionConnection.capabilities == nil))
            && networkMonitor.isConnected {
            showServerSetupSheet = true
        }
        isAppLaunched = true
        let pending = pendingIntentAction ?? AppIntentLaunchCoordinator.shared.consumeQueuedAction()
        pendingIntentAction = nil
        if let pending {
            handleAppIntentAction(pending)
        }
    }

    public func openTranslateMode() {
        conversationVM.cancelPendingTextWork()
        conversationVM.stopLiveSession()
        conversationVM.releaseAudioEngineOwnership()
        walkieVoice.cancelVoiceRecording()
        walkieVoice.stopReplay()
        sharedAudioEngine.stopAll()
        screenMode = .translate
        Task { await bangkokSettings.checkPing() }
    }

    public func openLiveMode() {
        bangkokTranslateVM.stopActiveAudio()
        walkieVoice.cancelVoiceRecording()
        walkieVoice.stopReplay()
        sharedAudioEngine.stopAll()
        conversationVM.bindAudioEngineCallbacks()
        screenMode = conversationVM.settings.gatheringMode ? .gathering : .faceToFace
        sessionConnection.syncAudioConfig()
    }

    public func openWalkieMode() {
        openWalkieMode(from: nil)
    }

    public func openWalkieMode(from source: AppScreenMode?) {
        if let source, source != .walkie {
            walkieReturnDestination = source
        } else if screenMode != .walkie {
            walkieReturnDestination = screenMode
        }
        bangkokTranslateVM.stopActiveAudio()
        conversationVM.cancelPendingTextWork()
        conversationVM.stopLiveSession()
        conversationVM.releaseAudioEngineOwnership()
        sharedAudioEngine.stopAll()
        screenMode = .walkie
    }

    public func returnFromWalkie() {
        if walkieReturnDestination == .translate {
            openTranslateMode()
        } else {
            returnToFaceToFace()
        }
    }

    public func returnToFaceToFace() {
        let comingFromGathering = (screenMode == .gathering)
        bangkokTranslateVM.stopActiveAudio()
        walkieVoice.cancelVoiceRecording()
        walkieVoice.stopReplay()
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
        sessionConnection.syncAudioConfig()
    }

    public func handleDeepLink(_ url: URL) {
        let scheme = url.scheme?.lowercased()
        let host = url.host?.lowercased()
        if scheme == "khuu" {
            guard host == "live" || host == "walkie" || host == "translate" else { return }
            if host == "translate" {
                openTranslateMode()
                if let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
                   let text = items.first(where: { $0.name == "text" })?.value {
                    bangkokTranslateVM.applyPrefilledText(text)
                }
                return
            }
            if host == "live" {
                openLiveMode()
                return
            }
            openWalkieRoom(from: url)
            return
        }
        // Cross-server https invite links are only honored when their host matches the
        // currently configured Khuu server to avoid silently switching rooms/servers.
        guard let currentHost = URL(string: api.currentBaseURLString())?.host?.lowercased(),
              let linkHost = host,
              currentHost == linkHost else { return }
        openWalkieRoom(from: url)
    }

    private func openWalkieRoom(from url: URL) {
        guard let code = QRScannerSheet.extractRoomCode(from: url.absoluteString) else { return }
        openWalkieMode()
        Task { await walkieRoom.joinRoom(code: code) }
    }

    public func handleSceneDidBecomeActive() {
        sharedAudioEngine.setBackgroundSuspended(false)
        audioRoute.refreshRouteSnapshot()
        audioRoute.syncAutoCarAudioProfileIfNeeded()
        surfaceSync.retryLiveActivityStartIfNeeded()
        nearbyDiscovery.resumeIfNeeded()
        walkieRoom.isWalkieVisible = (screenMode == .walkie)
        walkieRoom.reconnectNowIfNeeded()
        if screenMode == .translate {
            bangkokSettings.startPingPolling()
        }
        idleTimer.setSceneActive(true)
        if sessionConnection.isAutoLiveActive,
           !sessionConnection.isAutoLivePausedForOffline,
           !sessionConnection.isInterrupted,
           !sessionConnection.capturePausedByInterruption,
           !sessionConnection.isMicMuted {
            sessionConnection.healAutoLiveCaptureIfNeeded()
        }
        if isAppLaunched {
            if let pending = pendingIntentAction ?? AppIntentLaunchCoordinator.shared.consumeQueuedAction() {
                pendingIntentAction = nil
                handleAppIntentAction(pending)
            }
        }
    }

    public func handleSceneDidEnterBackground() {
        // Keep active background audio running, pause GPU-backed SoundAnalysis, and allow display sleep.
        sharedAudioEngine.setBackgroundSuspended(true)
        idleTimer.setSceneActive(false)
        bangkokTranslateVM.stopActiveAudio()
        bangkokSettings.stopPingPolling()
        Task { @MainActor [weak self] in
            await self?.bangkokSettings.flushPendingSave()
            await self?.bangkokPersonalization.flushAllPendingSaves()
        }
        conversationVM.handleAppDidEnterBackground()
        walkieRoom.isWalkieVisible = false
        nearbyDiscovery.pauseForBackground()
        surfaceSync.flushForBackground()
        persistence.flushPendingWrites()
    }

    private func wireSystemIntegrations() {
        wireAudioRouteIntegrations()
        wireNetworkIntegrations()
        wireWalkieAndIntentIntegrations()
        wireLifecycleObservers()
    }

    private func wireAudioRouteIntegrations() {
        // Unified AudioRouteController ownership: forward route/interruption/media-reset to whichever mode owns audio.
        audioRoute.onRouteDidChange = { [weak self] in
            guard let self else { return }
            if self.screenMode == .walkie {
                self.walkieVoice.handleAudioRouteDidChange()
            } else {
                self.sessionConnection.handleAudioRouteDidChange()
            }
        }
        audioRoute.onAutoCarProfileChanged = { [weak self] connected, portName in
            self?.sessionConnection.handleAutoCarProfileChanged(connected: connected, portName: portName)
        }
        audioRoute.onHardwareMuteChanged = { [weak self] muted in
            guard let self else { return }
            if self.screenMode != .walkie {
                self.sessionConnection.setMicMuted(muted)
            }
        }
        audioRoute.onInterruptionChanged = { [weak self] began, shouldResume in
            guard let self else { return }
            if self.screenMode == .walkie {
                self.walkieVoice.handleAudioInterruption(began: began, shouldResume: shouldResume)
            } else {
                self.conversationVM.handleAudioInterruption(began: began, shouldResume: shouldResume)
            }
        }
        audioRoute.onMediaServicesReset = { [weak self] in
            guard let self else { return }
            self.sharedAudioEngine.stopAll()
            self.haptics.invalidateEngine()
            if self.screenMode == .walkie {
                self.walkieVoice.handleMediaServicesReset()
            } else {
                self.sessionConnection.handleMediaServicesReset()
            }
        }
    }

    private func wireNetworkIntegrations() {
        // Network recovery & interface transition wiring
        networkMonitor.onBecameOnline = { [weak self] in
            guard let self else { return }
            self.conversationVM.handleNetworkBecameOnline()
            self.walkieRoom.handleNetworkInterfaceChanged()
            Task { await self.sessionConnection.refreshCapabilities() }
        }
        networkMonitor.onBecameOffline = { [weak self] in
            guard let self else { return }
            self.conversationVM.handleNetworkBecameOffline()
        }
        networkMonitor.onInterfaceChanged = { [weak self] _ in
            guard let self else { return }
            self.sessionConnection.handleNetworkInterfaceChanged()
            self.walkieRoom.handleNetworkInterfaceChanged()
        }
        networkMonitor.onForegroundResume = { [weak self] in
            guard let self else { return }
            self.sessionConnection.handleForegroundNetworkResume()
            self.walkieRoom.handleNetworkInterfaceChanged()
        }
    }

    private func wireWalkieAndIntentIntegrations() {
        // Only toast genuinely new incoming Walkie messages while outside Walkie screen (never on snapshot loads).
        walkieRoom.onIncomingPartnerMessage = { [weak self] msg in
            guard let self, self.screenMode != .walkie else { return }
            let copy = WalkieCopy.make(locale: self.walkieRoom.myLang)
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
            guard let self else { return false }
            switch action {
            case .startLive:
                guard !self.sessionConnection.isAutoLiveActive else { return false }
                self.prepareForExternalStartLive()
                Task { @MainActor [weak self] in
                    await self?.conversationVM.startAutoLive()
                }
            case .toggleMute:
                guard self.screenMode != .walkie, self.sessionConnection.isAutoLiveActive else { return false }
                self.conversationVM.toggleMute()
            case .replayLast:
                guard self.screenMode != .walkie, self.sessionConnection.liveMode != nil else { return false }
                self.conversationVM.replayLastIncomingTurn()
            case .stopLive:
                guard self.screenMode != .walkie, self.sessionConnection.liveMode != nil else { return false }
                self.conversationVM.stopLiveSession()
            }
            return true
        }
        KhuuLiveActivityActionBus.shared.onStartLiveAsync = { [weak self] in
            guard let self else { return false }
            self.prepareForExternalStartLive()
            if !self.sessionConnection.isAutoLiveActive {
                await self.conversationVM.startAutoLive()
            }
            return self.sessionConnection.isAutoLiveActive
        }
        KhuuLiveActivityActionBus.shared.onUnhandledWidgetAction = { [weak self] _ in
            guard let self, self.sessionConnection.liveMode == nil else { return }
            self.carPlayWidgetSync.markSessionEnded(
                lastSnapshot: nil,
                previousTurn: self.transcriptStage.turns.last
            )
        }
    }

    private func wireLifecycleObservers() {
        lifecycleTokens.add(
            NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.sharedAudioEngine.setBackgroundSuspended(true)
                }
            }
        )

        lifecycleTokens.add(
            NotificationCenter.default.addObserver(
                forName: UIApplication.willEnterForegroundNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.sharedAudioEngine.setBackgroundSuspended(false)
                }
            }
        )

        lifecycleTokens.add(
            NotificationCenter.default.addObserver(
                forName: UIApplication.willTerminateNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.walkieRoom.flushOfflinePresenceForTermination()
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
                    self?.transcriptStage.trimCachesForMemoryPressure()
                    self?.walkieVoice.trimCachesForMemoryPressure()
                }
            }
        )
    }

    /// Shared preparation for external "Start Live" actions (Siri, Widget, CarPlay):
    /// exits Walkie and Gathering back to Face-to-Face Live and refreshes the audio route
    /// before `startAutoLive()` runs.
    func prepareForExternalStartLive() {
        if screenMode == .walkie {
            returnToFaceToFace()
        }
        if conversationVM.settings.gatheringMode {
            conversationVM.setGatheringMode(false)
        }
        screenMode = .faceToFace
        audioRoute.refreshRouteSnapshot()
        audioRoute.syncAutoCarAudioProfileIfNeeded()
    }

    private func handleAppIntentAction(_ action: AppIntentLaunchCoordinator.PendingAction) {
        switch action {
        case .openTranslate(let prefillText):
            openTranslateMode()
            if let prefillText, !prefillText.isEmpty {
                bangkokTranslateVM.applyPrefilledText(prefillText)
            }
        case .startLive:
            prepareForExternalStartLive()
            if !sessionConnection.isAutoLiveActive {
                Task { await conversationVM.startAutoLive() }
            }
        case .startGathering:
            bangkokTranslateVM.stopActiveAudio()
            if screenMode == .walkie {
                returnToFaceToFace()
            }
            if !conversationVM.settings.gatheringMode {
                conversationVM.setGatheringMode(true)
            }
            screenMode = .gathering
            if !sessionConnection.isAutoLiveActive {
                Task { await conversationVM.startAutoLive() }
            }
        case .openWalkie:
            openWalkieMode()
            if walkieRoom.room == nil, let saved = walkieRoom.savedRoomCode, !saved.isEmpty {
                Task { await walkieRoom.joinRoom(code: saved) }
            }
        }
    }
}
