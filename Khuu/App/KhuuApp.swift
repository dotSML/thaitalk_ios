import SwiftUI

@main
public struct KhuuApp: App {
    @State private var container = AppContainer()

    public init() {}

    public var body: some Scene {
        WindowGroup {
            RootContentView(container: container)
                .preferredColorScheme(container.conversationVM.settings.darkMode ? .dark : nil)
                .task {
                    await container.onAppLaunch()
                }
                .onOpenURL { url in
                    container.handleDeepLink(url)
                }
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
                    onOpenProfiles: { container.showProfilesSheet = true }
                )
            case .gathering:
                GatheringScreen(
                    vm: container.conversationVM,
                    onExitGathering: { container.returnToFaceToFace() },
                    onOpenLiveSettings: { container.showLiveSettingsSheet = true },
                    onOpenServerSettings: { container.showServerSetupSheet = true }
                )
            case .walkie:
                if container.walkieVM.room != nil {
                    WalkieRoomView(
                        walkieVM: container.walkieVM,
                        speakerMemory: container.conversationVM.speakerMemory,
                        showPhonetics: container.conversationVM.settings.showPhonetics,
                        onBack: { container.returnToFaceToFace() }
                    )
                } else {
                    WalkiePairingView(
                        walkieVM: container.walkieVM,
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
        .sheet(isPresented: $container.showServerSetupSheet) {
            ServerConnectionSheet(vm: container.conversationVM)
        }
        .sheet(isPresented: $container.showLiveSettingsSheet) {
            LiveSettingsSheet(vm: container.conversationVM)
        }
        .sheet(isPresented: $container.showProfilesSheet) {
            PartnerProfileSheet(vm: container.conversationVM)
        }
    }
}
