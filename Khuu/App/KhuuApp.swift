import KhuuCore
import SwiftUI
import Translation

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

    static func containerIfNeeded(allowingXCTest: Bool = false) -> AppContainer? {
        guard allowingXCTest || !isRunningUnderXCTest else { return nil }
        if let sharedContainer { return sharedContainer }
        let created = AppContainer()
        sharedContainer = created
        return created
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
                        await container.onAppLaunch()
                    }
                    .onOpenURL { url in
                        container.handleDeepLink(url)
                    }
                    .onChange(of: scenePhase) { _, newPhase in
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

    var body: some View {
        Group {
            switch container.screenMode {
            case .faceToFace:
                FaceToFaceScreen(
                    vm: container.conversationVM,
                    walkieRoomPaired: container.walkieVM.room != nil || container.walkieVM.savedRoomCode != nil,
                    onOpenWalkie: { container.openWalkieMode() },
                    onOpenLiveSettings: { container.showLiveSettingsSheet = true },
                    onOpenServerSettings: { container.showServerSetupSheet = true },
                    onOpenDevSettings: { container.showDevSettingsSheet = true }
                )
            case .gathering:
                GatheringScreen(
                    vm: container.conversationVM,
                    onExitGathering: { container.returnToFaceToFace() },
                    onOpenLiveSettings: { container.showLiveSettingsSheet = true },
                    onOpenServerSettings: { container.showServerSetupSheet = true },
                    onOpenDevSettings: { container.showDevSettingsSheet = true }
                )
            case .walkie:
                if container.walkieVM.room != nil {
                    WalkieRoomView(
                        walkieVM: container.walkieVM,
                        nearbyDiscovery: container.nearbyDiscovery,
                        speakerMemory: container.conversationVM.speakerMemory,
                        showPhonetics: container.conversationVM.settings.showPhonetics,
                        hapticsEnabled: container.conversationVM.settings.hapticsEnabled,
                        onBack: { container.returnToFaceToFace() }
                    )
                } else {
                    WalkiePairingView(
                        walkieVM: container.walkieVM,
                        nearbyDiscovery: container.nearbyDiscovery,
                        partnerLanguage: container.conversationVM.settings.partnerLanguage,
                        defaultTone: container.conversationVM.settings.defaultTone,
                        hapticsEnabled: container.conversationVM.settings.hapticsEnabled,
                        onBack: { container.returnToFaceToFace() }
                    )
                }
            }
        }
        .onAppear {
            AppOrientationPolicy.apply(sideBySide: locksLandscape, forceUpdate: true)
        }
        .onChange(of: locksLandscape) { _, _ in
            AppOrientationPolicy.apply(sideBySide: locksLandscape)
        }
        .onChange(of: container.conversationVM.settings.gatheringMode) { _, enabled in
            if container.screenMode != .walkie {
                container.screenMode = enabled ? .gathering : .faceToFace
                container.conversationVM.syncAudioConfig()
            }
        }
        .onChange(of: container.conversationVM.authUnauthorized) { _, unauthorized in
            if unauthorized {
                container.showServerSetupSheet = true
            }
        }
        .onChange(of: container.networkMonitor.isConnected) { _, connected in
            let copy = WalkieCopy.make(locale: container.walkieVM.myLang)
            if !connected {
                let onDeviceNotice: String
                switch container.walkieVM.myLang {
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
        .onChange(of: container.conversationVM.errorMessage) { _, msg in
            if let msg {
                container.toastCenter.show(.init(
                    id: "live-error",
                    message: msg,
                    tone: .error,
                    placement: .top,
                    onDismiss: { [weak container] in
                        if container?.conversationVM.errorMessage == msg {
                            container?.conversationVM.dismissError()
                        }
                    }
                ))
            } else {
                container.toastCenter.dismiss(id: "live-error")
            }
        }
        .onChange(of: container.walkieVM.errorMessage) { _, msg in
            if let msg {
                container.toastCenter.show(.init(
                    id: "walkie-error",
                    message: msg,
                    tone: .error,
                    placement: .top,
                    onDismiss: { [weak container] in
                        if container?.walkieVM.errorMessage == msg {
                            container?.walkieVM.dismissError()
                        }
                    }
                ))
            } else {
                container.toastCenter.dismiss(id: "walkie-error")
            }
        }
        .khuuToastHost(container.toastCenter)
        .sheet(isPresented: $container.showServerSetupSheet) {
            ServerConnectionSheet(
                vm: container.conversationVM,
                offlineService: container.offlineService
            )
        }
        .sheet(isPresented: $container.showLiveSettingsSheet) {
            LiveSettingsSheet(
                vm: container.conversationVM,
                offlineService: container.offlineService
            )
        }
        .sheet(isPresented: $container.showDevSettingsSheet) {
            DevSettingsSheet(vm: container.conversationVM)
        }
    }
}
