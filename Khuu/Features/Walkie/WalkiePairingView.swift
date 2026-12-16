import SwiftUI

/// Modern carded 2-Phone Walkie-Talkie pairing screen with zero-login room creation, 6-char code join, and QR scanner.
public struct WalkiePairingView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var walkieVM: WalkieViewModel
    public let partnerLanguage: PartnerLanguage
    public let defaultTone: ToneRegister
    public let onBack: () -> Void

    @State private var roomCodeInput: String = ""
    @State private var roomNameInput: String = ""
    @State private var showQRScanner: Bool = false

    public init(
        walkieVM: WalkieViewModel,
        partnerLanguage: PartnerLanguage,
        defaultTone: ToneRegister,
        onBack: @escaping () -> Void
    ) {
        self.walkieVM = walkieVM
        self.partnerLanguage = partnerLanguage
        self.defaultTone = defaultTone
        self.onBack = onBack
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar

            ScrollView {
                VStack(spacing: 16) {
                    if let error = walkieVM.errorMessage {
                        HStack(spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(KhuuTheme.dangerRed)
                            Text(error)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            Spacer()
                            Button("OK") { walkieVM.dismissError() }
                                .font(.caption.bold())
                                .foregroundStyle(KhuuTheme.dangerRed)
                        }
                        .padding(12)
                        .background(KhuuTheme.dangerRed.opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }

                    if let saved = walkieVM.savedRoomCode, !saved.isEmpty {
                        resumeCard(code: saved)
                    }

                    profileCard
                    createRoomCard
                    joinRoomCard
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .sheet(isPresented: $showQRScanner) {
            QRScannerSheet { scannedCode in
                showQRScanner = false
                roomCodeInput = scannedCode
                Task { await walkieVM.joinRoom(code: scannedCode) }
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Button(action: onBack) {
                HStack(spacing: 5) {
                    Image(systemName: "chevron.left")
                        .font(.subheadline.weight(.bold))
                    Text("Face-to-Face")
                        .font(.subheadline.weight(.semibold))
                }
                .foregroundStyle(KhuuTheme.deepTeal)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(KhuuTheme.teal.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)

            Spacer()

            VStack(spacing: 1) {
                Text("2-Phone Walkie")
                    .font(.headline.weight(.bold))
                Text("Zero-login private rooms")
                    .font(.caption2)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }

            Spacer()
            Color.clear.frame(width: 84, height: 1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private func resumeCard(code: String) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            Task { await walkieVM.joinRoom(code: code) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "arrow.clockwise.circle.fill")
                    .font(.title2)
                    .foregroundStyle(.white)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Resume Previous Room")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white)
                    Text("Code \(code) · Tap to reconnect")
                        .font(.caption)
                        .foregroundStyle(.white.opacity(0.85))
                }
                Spacer()
                if walkieVM.isLoading {
                    ProgressView().tint(.white)
                } else {
                    Image(systemName: "chevron.right")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white.opacity(0.85))
                }
            }
            .padding(16)
            .background(KhuuTheme.deepSapphire, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private var profileCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("YOUR PROFILE ON THIS PHONE")
                .font(.caption2.weight(.bold))
                .tracking(0.8)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

            TextField("Your Name", text: $walkieVM.myName)
                .font(.body.weight(.medium))
                .padding(.horizontal, 12)
                .frame(height: 44)
                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .onChange(of: walkieVM.myName) { _, _ in walkieVM.savePreferences() }

            HStack(spacing: 6) {
                ForEach([LanguageCode.en, .et, .th]) { code in
                    let selected = walkieVM.myLang == code
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        walkieVM.myLang = code
                        walkieVM.savePreferences()
                    } label: {
                        Text(code.fullLabel)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(selected ? .white : KhuuTheme.primaryText(colorScheme))
                            .frame(maxWidth: .infinity)
                            .frame(height: 36)
                            .background(
                                selected ? KhuuTheme.accent(for: code) : KhuuTheme.elevatedSurface(colorScheme),
                                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }

            Picker("Gender & Thai Particle", selection: $walkieVM.myGender) {
                ForEach(SpeakerGender.allCases) { g in
                    Text(g.shortLabel(for: walkieVM.myLang)).tag(g)
                }
            }
            .pickerStyle(.segmented)
        }
        .padding(16)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    private var createRoomCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("START A NEW ROOM")
                .font(.caption2.weight(.bold))
                .tracking(0.8)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

            TextField("Room name (optional, e.g. Bangkok Trip)", text: $roomNameInput)
                .font(.body)
                .padding(.horizontal, 12)
                .frame(height: 44)
                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                Task {
                    await walkieVM.createRoom(
                        roomName: roomNameInput,
                        partnerLanguage: partnerLanguage,
                        tone: defaultTone
                    )
                }
            } label: {
                HStack(spacing: 8) {
                    if walkieVM.isLoading {
                        ProgressView().tint(.white)
                    } else {
                        Image(systemName: "plus.bubble.fill")
                        Text("Create Walkie Room")
                            .font(.body.weight(.bold))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 50)
                .background(KhuuTheme.deepTeal, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(walkieVM.isLoading)
        }
        .padding(16)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    private var joinRoomCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("JOIN PARTNER'S ROOM")
                .font(.caption2.weight(.bold))
                .tracking(0.8)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

            HStack(spacing: 10) {
                TextField("6-CHAR CODE", text: $roomCodeInput)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .font(.title3.monospaced().weight(.bold))
                    .tracking(4)
                    .padding(.horizontal, 14)
                    .frame(height: 50)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .onChange(of: roomCodeInput) { _, newValue in
                        let normalized = String(newValue.uppercased().filter { $0.isLetter || $0.isNumber }.prefix(6))
                        if normalized != newValue {
                            roomCodeInput = normalized
                        }
                    }

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    showQRScanner = true
                } label: {
                    VStack(spacing: 2) {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.title3.weight(.semibold))
                        Text("Scan")
                            .font(.caption2.weight(.bold))
                    }
                    .foregroundStyle(KhuuTheme.deepSapphire)
                    .frame(width: 64, height: 50)
                    .background(KhuuTheme.sapphire.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
            }

            let canJoin = roomCodeInput.count == 6 && !walkieVM.isLoading
            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                Task { await walkieVM.joinRoom(code: roomCodeInput) }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "antenna.radiowaves.left.and.right")
                    Text("Join Room")
                        .font(.body.weight(.bold))
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 50)
                .background(
                    canJoin ? KhuuTheme.deepSapphire : KhuuTheme.secondaryText(colorScheme).opacity(0.35),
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
}
