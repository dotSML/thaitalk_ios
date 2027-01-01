import KhuuCore
import SwiftUI
import Translation
import UIKit

/// Shared process-wide composition-root bootstrapper. Both the SwiftUI app and a cold
/// CarPlay launch (`KhuuCarPlaySceneDelegate`) must initialize the container through here so
/// `KhuuCarPlayAppBridge` and `KhuuLiveActivityActionBus` are wired even when the phone window
/// scene never appears.
@MainActor
enum KhuuAppBootstrap {
    static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }

    private static var sharedContainer: AppContainer?
    private static var launchTask: Task<Void, Never>?

    static func containerIfNeeded(allowingXCTest: Bool = false) -> AppContainer? {
        guard allowingXCTest || !isRunningUnderXCTest else { return nil }
        if let sharedContainer { return sharedContainer }
        let created = AppContainer()
        sharedContainer = created
        return created
    }

    /// Idempotent process-wide launch bootstrap shared by the phone scene and cold CarPlay connect.
    @discardableResult
    static func ensureAppLaunchStarted(allowingXCTest: Bool = false) -> Task<Void, Never>? {
        guard let container = containerIfNeeded(allowingXCTest: allowingXCTest) else { return nil }
        if let launchTask { return launchTask }
        let task = Task { @MainActor in
            await container.onAppLaunch()
        }
        launchTask = task
        return task
    }

    static func awaitAppLaunch() async {
        guard let task = ensureAppLaunchStarted() else { return }
        await task.value
    }
}

private enum PrivacyShield {
    private static let overlayTag = 0x4B485555
    // Bangkok Sunset warm obsidian #0C0A09
    private static let shieldRed: CGFloat = 0.047
    private static let shieldGreen: CGFloat = 0.039
    private static let shieldBlue: CGFloat = 0.035
    private static let shieldAlpha: CGFloat = 1.0
    private static let shieldLabel = "Khuu"
    private static let shieldFontSize: CGFloat = 24

    @MainActor
    static func setProtected(_ isProtected: Bool) {
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
        for window in windows {
            if isProtected {
                guard window.viewWithTag(overlayTag) == nil else { continue }
                let shield = UIView(frame: window.bounds)
                shield.tag = overlayTag
                shield.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                shield.backgroundColor = UIColor(
                    red: shieldRed,
                    green: shieldGreen,
                    blue: shieldBlue,
                    alpha: shieldAlpha
                )
                shield.isAccessibilityElement = true
                shield.accessibilityLabel = shieldLabel
                let label = UILabel()
                label.text = shieldLabel
                label.textColor = .white
                label.font = .systemFont(ofSize: shieldFontSize, weight: .bold)
                label.translatesAutoresizingMaskIntoConstraints = false
                shield.addSubview(label)
                NSLayoutConstraint.activate([
                    label.centerXAnchor.constraint(equalTo: shield.centerXAnchor),
                    label.centerYAnchor.constraint(equalTo: shield.centerYAnchor),
                ])
                window.addSubview(shield)
                window.bringSubviewToFront(shield)
            } else {
                window.viewWithTag(overlayTag)?.removeFromSuperview()
            }
        }
    }
}

@main
public struct KhuuApp: App {
    @UIApplicationDelegateAdaptor(KhuuAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var container: AppContainer?

    public init() {
        // Isolate Simulator unit tests so KhuuTests never boots NWPathMonitor, AVAudioSession, or live HTTP calls.
        _container = State(initialValue: KhuuAppBootstrap.containerIfNeeded())
    }

    public var body: some Scene {
        WindowGroup {
            if let container {
                let offlineService = container.offlineService
                RootContentView(container: container)
                    .preferredColorScheme(container.conversationVM.settings.appearance.colorScheme)
                    .task {
                        await KhuuAppBootstrap.awaitAppLaunch()
                    }
                    .onOpenURL { url in
                        container.handleDeepLink(url)
                    }
                    .onChange(of: scenePhase) { _, newPhase in
                        PrivacyShield.setProtected(newPhase != .active)
                        switch newPhase {
                        case .active:
                            container.handleSceneDidBecomeActive()
                        case .background:
                            container.handleSceneDidEnterBackground()
                        case .inactive:
                            break
                        @unknown default:
                            break
                        }
                    }
                    .onAppear {
                        PrivacyShield.setProtected(scenePhase != .active)
                    }
                    .translationTask(offlineService.translationConfiguration) { session in
                        await offlineService.handleTranslationTaskSession(SendableTranslationSession(session))
                    }
            } else {
                EmptyView()
            }
        }
    }
}

private extension AppearancePref {
    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

private struct RootContentView: View {
    @Bindable var container: AppContainer

    private var locksLandscape: Bool {
        container.screenMode == .faceToFace && container.conversationVM.sideBySide
    }

    private var showsHubDock: Bool {
        container.screenMode == .translate
            || (container.screenMode == .walkie && container.walkieRoom.room == nil)
    }

    private var selectedHubTab: BangkokHubTab {
        switch container.screenMode {
        case .translate: return .translate
        case .faceToFace, .gathering: return .live
        case .walkie: return .walkie
        }
    }

    private var bangkokCopy: BangkokCopy {
        BangkokCopy.make(locale: container.bangkokSettings.settings.locale)
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            Group {
                switch container.screenMode {
                case .translate:
                    TextTranslateScreen(
                        vm: container.bangkokTranslateVM,
                        appearance: container.conversationVM.settings.appearance,
                        onToggleAppearance: {
                            container.conversationVM.settings.appearance =
                                container.conversationVM.settings.appearance == .dark ? .light : .dark
                            container.conversationVM.persistSettings()
                        },
                        onOpenServerSettings: { container.showServerSetupSheet = true },
                        onOpenLiveSettings: { container.showLiveSettingsSheet = true },
                        toastCenter: container.toastCenter
                    )
                case .faceToFace:
                    FaceToFaceScreen(
                        vm: container.conversationVM,
                        walkieRoomPaired: container.walkieRoom.room != nil || container.walkieRoom.savedRoomCode != nil,
                        onOpenWalkie: { container.openWalkieMode(from: .faceToFace) },
                        onOpenTranslate: { container.openTranslateMode() },
                        onOpenLiveSettings: { container.showLiveSettingsSheet = true },
                        onOpenServerSettings: { container.showServerSetupSheet = true },
                        onOpenDevSettings: { container.showDevSettingsSheet = true }
                    )
                case .gathering:
                    GatheringScreen(
                        vm: container.conversationVM,
                        onExitGathering: { container.returnToFaceToFace() },
                        onOpenTranslate: { container.openTranslateMode() },
                        onOpenLiveSettings: { container.showLiveSettingsSheet = true },
                        onOpenServerSettings: { container.showServerSetupSheet = true },
                        onOpenDevSettings: { container.showDevSettingsSheet = true }
                    )
                case .walkie:
                    if container.walkieRoom.room != nil {
                        WalkieRoomView(
                            walkieVM: container.walkieVM,
                            nearbyDiscovery: container.nearbyDiscovery,
                            speakerMemory: container.conversationVM.speakerMemory,
                            showPhonetics: container.conversationVM.settings.showPhonetics,
                            hapticsEnabled: container.conversationVM.settings.hapticsEnabled,
                            onBack: { container.returnFromWalkie() }
                        )
                    } else {
                        WalkiePairingView(
                            walkieVM: container.walkieVM,
                            nearbyDiscovery: container.nearbyDiscovery,
                            partnerLanguage: container.conversationVM.settings.partnerLanguage,
                            defaultTone: container.conversationVM.settings.defaultTone,
                            hapticsEnabled: container.conversationVM.settings.hapticsEnabled,
                            showsHubDock: showsHubDock,
                            onBack: { container.returnFromWalkie() }
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if showsHubDock {
                BangkokHubTabDock(
                    selectedTab: selectedHubTab,
                    walkieRoomPaired: container.walkieRoom.room != nil || container.walkieRoom.savedRoomCode != nil,
                    translateTitle: bangkokCopy.tabTranslate,
                    liveTitle: bangkokCopy.tabLive,
                    walkieTitle: bangkokCopy.tabWalkie,
                    navAccessibilityLabel: bangkokCopy.primaryNavLabel,
                    onSelectTab: { tab in
                        switch tab {
                        case .translate:
                            container.openTranslateMode()
                        case .live:
                            container.openLiveMode()
                        case .walkie:
                            container.openWalkieMode(from: .translate)
                        }
                    }
                )
            }
        }
        .onAppear {
            AppOrientationPolicy.apply(sideBySide: locksLandscape, forceUpdate: true)
        }
        .onChange(of: locksLandscape) { _, _ in
            AppOrientationPolicy.apply(sideBySide: locksLandscape)
        }
        .onChange(of: container.conversationVM.settings.gatheringMode) { _, enabled in
            if container.screenMode == .faceToFace || container.screenMode == .gathering {
                container.screenMode = enabled ? .gathering : .faceToFace
                container.sessionConnection.syncAudioConfig()
            }
        }
        .onChange(of: container.sessionConnection.authUnauthorized) { _, unauthorized in
            if unauthorized {
                container.showServerSetupSheet = true
            }
        }
        .onChange(of: container.networkMonitor.isConnected) { _, connected in
            syncOfflineToast(connected: connected)
        }
        .onChange(of: container.sessionConnection.errorMessage) { _, msg in
            syncErrorToast(
                id: "live-error",
                message: msg,
                onDismiss: { [weak container] in
                    if container?.sessionConnection.errorMessage == msg {
                        container?.sessionConnection.dismissError()
                    }
                }
            )
        }
        .onChange(of: container.walkieRoom.errorMessage) { _, msg in
            syncErrorToast(
                id: "walkie-error",
                message: msg,
                onDismiss: { [weak container] in
                    if container?.walkieRoom.errorMessage == msg {
                        container?.walkieRoom.dismissError()
                    }
                }
            )
        }
        .khuuToastHost(container.toastCenter)
        .sheet(item: $container.activeSheet, onDismiss: { container.sheetDidDismiss() }) { sheet in
            switch sheet {
            case .serverSetup:
                ServerConnectionSheet(
                    vm: container.conversationVM,
                    offlineService: container.offlineService,
                    bangkokAPI: container.bangkokAPI,
                    onBangkokCredentialsSaved: {
                        container.bangkokTranslateVM.handleCredentialsChanged()
                    }
                )
            case .liveSettings:
                LiveSettingsSheet(
                    vm: container.conversationVM,
                    offlineService: container.offlineService
                )
            case .devSettings:
                DevSettingsSheet(vm: container.conversationVM)
            }
        }
    }

    @MainActor
    private func syncOfflineToast(connected: Bool) {
        let copy = WalkieCopy.make(locale: container.walkieRoom.myLang)
        if !connected {
            let onDeviceNotice: String
            switch container.walkieRoom.myLang {
            case .th: onDeviceNotice = "แปลออฟไลน์ในเครื่อง EN↔TH พร้อมใช้งาน"
            case .et: onDeviceNotice = "Seadmesisene EN↔TH tõlge aktiivne"
            case .en: onDeviceNotice = "On-device EN↔TH active"
            }
            let offlineMsg = container.conversationVM.settings.offlineFallbackEnabled
                ? "\(copy.offlineTitle) — \(onDeviceNotice)"
                : "\(copy.offlineTitle) — \(copy.offlineBody)"
            container.toastCenter.show(.init(
                id: "offline",
                message: offlineMsg,
                tone: .warning,
                placement: .top,
                persistent: true,
                icon: "wifi.slash"
            ))
        } else {
            container.toastCenter.dismiss(id: "offline")
        }
    }

    @MainActor
    private func syncErrorToast(
        id: String,
        message: String?,
        onDismiss: @escaping @MainActor @Sendable () -> Void
    ) {
        if let message {
            container.toastCenter.show(.init(
                id: id,
                message: message,
                tone: .error,
                placement: .top,
                onDismiss: onDismiss
            ))
        } else {
            container.toastCenter.dismiss(id: id)
        }
    }
}
