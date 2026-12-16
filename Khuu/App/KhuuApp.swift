import SwiftUI
import Translation

@main
public struct KhuuApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var container = AppContainer()

    public init() {}

    public var body: some Scene {
        WindowGroup {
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
                        onBack: { container.returnToFaceToFace() }
                    )
                } else {
                    WalkiePairingView(
                        walkieVM: container.walkieVM,
                        nearbyDiscovery: container.nearbyDiscovery,
                        partnerLanguage: container.conversationVM.settings.partnerLanguage,
                        defaultTone: container.conversationVM.settings.defaultTone,
                        onBack: { container.returnToFaceToFace() }
                    )
                }
            }
        }
        .onChange(of: container.conversationVM.settings.gatheringMode) { _, enabled in
            if container.screenMode != .walkie {
                container.screenMode = enabled ? .gathering : .faceToFace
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
                let offlineMsg = container.conversationVM.settings.offlineFallbackEnabled
                    ? "\(copy.offlineTitle) — On-device EN↔TH active"
                    : "\(copy.offlineTitle) — \(copy.offlineBody)"
                container.toastCenter.show(.init(
                    id: "offline",
                    message: offlineMsg,
                    tone: .warning,
                    placement: .bottom,
                    persistent: true
                ))
            } else {
                container.toastCenter.dismiss(id: "offline")
            }
        }
        .onChange(of: container.conversationVM.errorMessage) { _, msg in
            if let msg {
                container.toastCenter.show(.init(id: "live-error", message: msg, tone: .error, placement: .top))
            } else {
                container.toastCenter.dismiss(id: "live-error")
            }
        }
        .onChange(of: container.walkieVM.errorMessage) { _, msg in
            if let msg {
                container.toastCenter.show(.init(id: "walkie-error", message: msg, tone: .error, placement: .top))
            } else {
                container.toastCenter.dismiss(id: "walkie-error")
            }
        }
        .onChange(of: container.walkieVM.messages.last?.id) { _, lastId in
            guard container.screenMode != .walkie,
                  let lastId,
                  let msg = container.walkieVM.messages.first(where: { $0.id == lastId }),
                  msg.senderSlot != container.walkieVM.mySlot else { return }
            let copy = WalkieCopy.make(locale: container.walkieVM.myLang)
            let sender = msg.senderName.isEmpty ? copy.partnerFallback : msg.senderName
            container.toastCenter.show(.init(
                id: "walkie-incoming-\(lastId)",
                message: "\(sender): \(msg.translatedText)",
                tone: .info,
                placement: .top,
                actionTitle: copy.notifIncomingOpen,
                onAction: { container.openWalkieMode() }
            ))
        }
        .khuuToastHost(container.toastCenter)
        .sheet(isPresented: $container.showServerSetupSheet) {
            ServerConnectionSheet(
                vm: container.conversationVM,
                offlineService: container.offlineService
            )
        }
        .sheet(isPresented: $container.showLiveSettingsSheet) {
            LiveSettingsSheet(vm: container.conversationVM)
        }
        .sheet(isPresented: $container.showDevSettingsSheet) {
            DevSettingsSheet(vm: container.conversationVM)
        }
    }
}
