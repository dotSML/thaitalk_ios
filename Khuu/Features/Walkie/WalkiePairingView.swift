import KhuuCore
import SwiftUI
import UIKit

private let maxNameInputLength = 40

/// Walkie-Talkie room creation, code entry, and QR pairing screen, localized via WalkieCopy.
public struct WalkiePairingView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var walkieVM: WalkieViewModel
    public var nearbyDiscovery: NearbyWalkieDiscovery?
    public let partnerLanguage: PartnerLanguage
    public let defaultTone: ToneRegister
    public let hapticsEnabled: Bool
    public let showsHubDock: Bool
    public let onBack: () -> Void

    @State private var roomCodeInput: String = ""
    @State private var roomNameInput: String = ""
    @State private var showQRScanner: Bool = false

    public init(
        walkieVM: WalkieViewModel,
        nearbyDiscovery: NearbyWalkieDiscovery? = nil,
        partnerLanguage: PartnerLanguage,
        defaultTone: ToneRegister,
        hapticsEnabled: Bool = true,
        showsHubDock: Bool = false,
        onBack: @escaping () -> Void
    ) {
        self.walkieVM = walkieVM
        self.nearbyDiscovery = nearbyDiscovery
        self.partnerLanguage = partnerLanguage
        self.defaultTone = defaultTone
        self.hapticsEnabled = hapticsEnabled
        self.showsHubDock = showsHubDock
        self.onBack = onBack
    }

    private var roomStore: WalkieRoomStore { walkieVM.roomStore }

    private var copy: WalkieCopy {
        WalkieCopy.make(locale: roomStore.myLang)
    }

    private var expectedServerHost: String? {
        roomStore.serverHost
    }

    public var body: some View {
        VStack(spacing: 0) {
            header

            ScrollView {
                VStack(spacing: 16) {
                    heroCard

                    if let nearby = nearbyDiscovery, !nearby.discoveredRooms.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 6) {
                                Image(systemName: "wave.3.left")
                                    .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                                    .accessibilityHidden(true)
                                Text(copy.nearbyHeader)
                                    .font(.caption2.weight(.bold))
                                    .tracking(0.8)
                                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            }
                            ForEach(nearby.discoveredRooms) { item in
                                Button {
                                    roomCodeInput = item.roomCode
                                    Task { await roomStore.joinRoom(code: item.roomCode) }
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "iphone.radiowaves.left.and.right")
                                            .font(.title3.weight(.semibold))
                                            .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                                            .accessibilityHidden(true)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.roomName.isEmpty ? "\(copy.defaultRoomName) \(item.roomCode)" : item.roomName)
                                                .font(.subheadline.weight(.bold))
                                                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                                            Text(copy.nearbyHostedBy(item.hostName, item.roomCode))
                                                .font(.caption)
                                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                        }
                                        Spacer()
                                        Text(copy.nearbyJoinBtn)
                                            .font(.caption.weight(.bold))
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 6)
                                            .background(KhuuTheme.accentFill(for: .th, colorScheme), in: Capsule())
                                    }
                                    .padding(12)
                                    .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .stroke(Tw.teal500.opacity(0.35), lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(roomStore.isLoading)
                                .opacity(roomStore.isLoading ? 0.6 : 1.0)
                            }
                        }
                    } else if nearbyDiscovery?.localNetworkDenied == true {
                        KhuuAlertBanner(
                            tone: .info,
                            icon: "network.slash",
                            message: copy.nearbyPermissionDenied,
                            actions: [
                                .init(copy.openSettingsBtn) {
                                    if let url = URL(string: UIApplication.openSettingsURLString) {
                                        UIApplication.shared.open(url)
                                    }
                                },
                            ]
                        )
                    }

                    if let savedCode = roomStore.savedRoomCode,
                       NearbyWalkieDiscovery.isValidRoomCode(savedCode) {
                        Button {
                            Task { await roomStore.joinRoom(code: savedCode) }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "arrow.uturn.forward.circle.fill")
                                Text(copy.rejoinSavedBtn(savedCode))
                                    .font(.subheadline.weight(.bold))
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 50)
                            .background(KhuuTheme.successFill(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .opacity(roomStore.isLoading ? 0.6 : 1.0)
                        }
                        .buttonStyle(.plain)
                        .disabled(roomStore.isLoading)
                    }

                    identityCard
                    createRoomCard
                    joinRoomCard
                }
                .frame(maxWidth: 540)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .padding(.bottom, showsHubDock ? BangkokMetrics.hubDockBottomClearance : 16)
            }
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .onAppear {
            nearbyDiscovery?.startBrowsing()
        }
        .onDisappear {
            roomStore.savePreferences()
            nearbyDiscovery?.stopBrowsing()
        }
        .sheet(isPresented: $showQRScanner) {
            QRScannerSheet(
                title: copy.scanTitle,
                hint: copy.scanHint,
                invalidMessage: copy.invalidQrMessage,
                cancelTitle: copy.cancelBtn,
                permissionTitle: copy.cameraPermissionTitle,
                permissionBody: copy.cameraPermissionBody,
                openSettingsTitle: copy.openSettingsBtn,
                unavailableTitle: copy.cameraUnavailable,
                expectedServerHost: expectedServerHost,
                hostMismatchWarning: copy.crossServerQrWarning,
                hapticsEnabled: hapticsEnabled
            ) { code in
                roomCodeInput = code
                showQRScanner = false
                Task { await roomStore.joinRoom(code: code) }
            }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Button {
                roomStore.savePreferences()
                onBack()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.left")
                        .font(.subheadline.weight(.bold))
                    Text(copy.backToF2f)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
                .background(KhuuTheme.accentFill(for: .th, colorScheme).opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.backAria)

            Spacer()

            Picker(copy.yourLanguageLabel, selection: Binding(
                get: { roomStore.myLang },
                set: { roomStore.setMyLang($0) }
            )) {
                Text("ไทย").tag(LanguageCode.th)
                Text("EN").tag(LanguageCode.en)
                Text("ET").tag(LanguageCode.et)
            }
            .pickerStyle(.segmented)
            .frame(width: 148)
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private var heroCard: some View {
        VStack(spacing: 10) {
            Image(systemName: "antenna.radiowaves.left.and.right")
                .font(.title2.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 48, height: 48)
                .background(KhuuTheme.accentFill(for: roomStore.myLang, colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .accessibilityHidden(true)

            Text(copy.pairingTitle)
                .font(.title3.weight(.bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiText(lineSpacing: 4)

            Text(copy.pairingSubtitle)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .thaiText(lineSpacing: 3)
        }
        .padding(.vertical, 8)
    }

    private var identityCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(copy.yourLanguageLabel)
                .font(.caption.weight(.bold))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .thaiText(lineSpacing: 2)

            HStack(spacing: 8) {
                ForEach(LanguageCode.allCases) { lang in
                    let selected = roomStore.myLang == lang
                    Button {
                        roomStore.setMyLang(lang)
                    } label: {
                        Text(langLabel(lang))
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 44)
                            .background(
                                selected ? KhuuTheme.accentFill(for: lang, colorScheme) : KhuuTheme.elevatedSurface(colorScheme),
                                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .sensoryFeedback(.selection, trigger: roomStore.myLang) { _, _ in hapticsEnabled }

            VStack(alignment: .leading, spacing: 5) {
                Text(copy.yourNameLabel)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                TextField(copy.yourNamePlaceholder, text: $walkieVM.myName)
                    .font(.body)
                    .onChange(of: roomStore.myName) { _, newValue in
                        if newValue.count > maxNameInputLength {
                            roomStore.myName = String(newValue.prefix(maxNameInputLength))
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(copy.genderLabel)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                Picker(copy.genderLabel, selection: Binding(
                    get: { roomStore.myGender },
                    set: { roomStore.setMyGender($0) }
                )) {
                    ForEach(SpeakerGender.allCases) { gender in
                        Text(gender.symbol)
                            .accessibilityLabel(gender.shortLabel(for: roomStore.myLang))
                            .tag(gender)
                    }
                }
                .pickerStyle(.segmented)
            }
        }
        .padding(16)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    private var createRoomCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(copy.createRoomTitle)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiText(lineSpacing: 3)

            Text(copy.createRoomDesc)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .thaiText(lineSpacing: 3)

            TextField(copy.defaultRoomName, text: $roomNameInput)
                .font(.body)
                .onChange(of: roomNameInput) { _, newValue in
                    if newValue.count > maxNameInputLength {
                        roomNameInput = String(newValue.prefix(maxNameInputLength))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            Button {
                Task {
                    await roomStore.createRoom(
                        roomName: roomNameInput,
                        partnerLanguage: partnerLanguage,
                        tone: defaultTone
                    )
                }
            } label: {
                HStack(spacing: 8) {
                    if roomStore.isCreatingRoom {
                        ProgressView().controlSize(.small).tint(.white)
                        Text(copy.creatingRoom)
                            .font(.body.weight(.bold))
                    } else {
                        Image(systemName: "plus.circle.fill")
                        Text(copy.createRoomBtn)
                            .font(.body.weight(.bold))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 50)
                .background(KhuuTheme.accentFill(for: .th, colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .opacity(roomStore.isLoading ? 0.6 : 1.0)
            }
            .buttonStyle(.plain)
            .disabled(roomStore.isLoading)
        }
        .padding(16)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    private var joinRoomCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(copy.joinRoomTitle)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiText(lineSpacing: 3)

            Text(copy.joinRoomDesc)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .thaiText(lineSpacing: 3)

            HStack(spacing: 10) {
                TextField(copy.roomCodePlaceholder, text: $roomCodeInput)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .font(.title3.monospaced().weight(.bold))
                    .tracking(4)
                    .padding(.horizontal, 14)
                    .frame(height: 50)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .onChange(of: roomCodeInput) { _, newValue in
                        let normalized = Self.filteredRoomCodeInput(newValue)
                        if normalized != newValue {
                            roomCodeInput = normalized
                        }
                    }

                Button {
                    showQRScanner = true
                } label: {
                    VStack(spacing: 2) {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.title3.weight(.semibold))
                        Text(copy.scanBtn)
                            .font(.caption2.weight(.bold))
                    }
                    .foregroundStyle(KhuuTheme.accentText(for: .en, colorScheme))
                    .frame(width: 64, height: 50)
                    .background(Tw.teal600.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.scanTitle)
            }

            let canJoin = NearbyWalkieDiscovery.isValidRoomCode(roomCodeInput) && !roomStore.isLoading
            Button {
                Task { await roomStore.joinRoom(code: roomCodeInput) }
            } label: {
                HStack(spacing: 8) {
                    if roomStore.isJoiningRoom {
                        ProgressView().controlSize(.small).tint(.white)
                        Text(copy.joiningRoom)
                            .font(.body.weight(.bold))
                    } else {
                        Image(systemName: "antenna.radiowaves.left.and.right")
                        Text(copy.joinRoomBtn)
                            .font(.body.weight(.bold))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 50)
                .background(
                    canJoin ? KhuuTheme.accentFill(for: .en, colorScheme) : KhuuTheme.secondaryText(colorScheme).opacity(0.35),
                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(!canJoin)
        }
        .padding(16)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    nonisolated private static func filteredRoomCodeInput(_ raw: String) -> String {
        String(
            raw
                .uppercased()
                .filter { ch in ch.isASCII && (ch.isNumber || (ch >= "A" && ch <= "Z")) }
                .prefix(6)
        )
    }

    private func langLabel(_ lang: LanguageCode) -> String {
        switch lang {
        case .th: return copy.myLangThai
        case .en: return copy.myLangEnglish
        case .et: return copy.myLangEstonian
        }
    }
}
