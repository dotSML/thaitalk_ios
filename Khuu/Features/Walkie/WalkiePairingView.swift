import SwiftUI

/// Walkie-Talkie room creation, 6-character code join, QR scanner trigger, and saved room resume.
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
        NavigationStack {
            Form {
                if let error = walkieVM.errorMessage {
                    Section {
                        HStack {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(KhuuTheme.dangerRed)
                            Text(error)
                                .font(.footnote)
                            Spacer()
                            Button("OK") { walkieVM.dismissError() }
                                .font(.caption.bold())
                        }
                    }
                }

                Section("Your Profile on This Phone") {
                    TextField("Your Name", text: $walkieVM.myName)
                        .onChange(of: walkieVM.myName) { _, _ in walkieVM.savePreferences() }

                    Picker("Language You Speak", selection: $walkieVM.myLang) {
                        Text("English (EN)").tag(LanguageCode.en)
                        Text("Estonian (ET)").tag(LanguageCode.et)
                        Text("Thai (ภาษาไทย)").tag(LanguageCode.th)
                    }
                    .onChange(of: walkieVM.myLang) { _, _ in walkieVM.savePreferences() }

                    Picker("Gender / Thai Particle", selection: $walkieVM.myGender) {
                        ForEach(SpeakerGender.allCases) { g in
                            Text(g.shortLabel(for: walkieVM.myLang)).tag(g)
                        }
                    }
                }

                if let saved = walkieVM.savedRoomCode, !saved.isEmpty {
                    Section("Previous Room") {
                        Button {
                            Task { await walkieVM.joinRoom(code: saved) }
                        } label: {
                            HStack {
                                Label("Resume Room \(saved)", systemImage: "arrow.clockwise.circle.fill")
                                    .fontWeight(.semibold)
                                Spacer()
                                if walkieVM.isLoading {
                                    ProgressView().controlSize(.small)
                                }
                            }
                        }
                    }
                }

                Section("Start a New 2-Phone Room") {
                    TextField("Room name (optional)", text: $roomNameInput)
                    Button {
                        Task {
                            await walkieVM.createRoom(
                                roomName: roomNameInput,
                                partnerLanguage: partnerLanguage,
                                tone: defaultTone
                            )
                        }
                    } label: {
                        HStack {
                            Spacer()
                            if walkieVM.isLoading {
                                ProgressView().controlSize(.small)
                            } else {
                                Label("Create Walkie Room", systemImage: "plus.bubble.fill")
                                    .fontWeight(.semibold)
                            }
                            Spacer()
                        }
                    }
                    .tint(KhuuTheme.teal)
                    .disabled(walkieVM.isLoading)
                }

                Section("Join Partner's Room") {
                    HStack {
                        TextField("6-character code", text: $roomCodeInput)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .font(.body.monospaced())

                        Button {
                            showQRScanner = true
                        } label: {
                            Image(systemName: "qrcode.viewfinder")
                                .font(.title3)
                        }
                        .accessibilityLabel("Scan QR code")
                    }

                    Button {
                        Task { await walkieVM.joinRoom(code: roomCodeInput) }
                    } label: {
                        HStack {
                            Spacer()
                            Label("Join Room", systemImage: "antenna.radiowaves.left.and.right")
                                .fontWeight(.semibold)
                            Spacer()
                        }
                    }
                    .disabled(roomCodeInput.trimmingCharacters(in: .whitespacesAndNewlines).count < 6 || walkieVM.isLoading)
                }
            }
            .navigationTitle("2-Phone Walkie")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Face-to-Face", action: onBack)
                }
            }
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheet { scannedCode in
                    showQRScanner = false
                    roomCodeInput = scannedCode
                    Task { await walkieVM.joinRoom(code: scannedCode) }
                }
            }
        }
    }
}
