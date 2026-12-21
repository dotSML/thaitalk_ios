import KhuuCore
import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit

/// Room QR code share sheet, room rename, tone cycle, clear messages, and leave/forget room actions.
public struct WalkieShareSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var walkieVM: WalkieViewModel
    public var nearbyDiscovery: NearbyWalkieDiscovery?
    @Environment(\.colorScheme) private var colorScheme
    public var hapticsEnabled: Bool

    @State private var roomNameDraft: String = ""
    @State private var cachedQRURL: String = ""
    @State private var cachedQRImage: UIImage? = nil
    @State private var copiedCode: Bool = false
    @State private var showClearConfirm: Bool = false
    @State private var showForgetConfirm: Bool = false
    @State private var isSavingName: Bool = false
    @State private var isCyclingTone: Bool = false
    @State private var isClearingMessages: Bool = false
    @State private var broadcastNearby: Bool = false

    public init(walkieVM: WalkieViewModel, nearbyDiscovery: NearbyWalkieDiscovery? = nil, hapticsEnabled: Bool = true) {
        self.walkieVM = walkieVM
        self.nearbyDiscovery = nearbyDiscovery
        self.hapticsEnabled = hapticsEnabled
    }

    private var roomStore: WalkieRoomStore { walkieVM.roomStore }

    private var copy: WalkieCopy {
        WalkieCopy.make(locale: roomStore.myLang)
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let error = roomStore.errorMessage {
                    Section {
                        KhuuAlertBanner(tone: .error, message: error) {
                            roomStore.dismissError()
                        }
                    }
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }

                if let room = roomStore.room {
                    Section(copy.roomCodeLabel) {
                        VStack(spacing: 12) {
                            if let qrImage = cachedQRImage {
                                Image(uiImage: qrImage)
                                    .interpolation(.none)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(width: 190, height: 190)
                                    .padding(10)
                                    .background(Color.white, in: RoundedRectangle(cornerRadius: 14))
                                    .accessibilityLabel("\(copy.roomCodeLabel): \(room.roomCode)")
                            }

                            Text(room.roomCode)
                                .font(.title2.monospaced().bold())
                                .tracking(4)

                            if let nearbyDiscovery {
                                Toggle(copy.nearbyBroadcasting, isOn: Binding(
                                    get: { broadcastNearby },
                                    set: { enabled in
                                        broadcastNearby = enabled
                                        if enabled {
                                            nearbyDiscovery.startAdvertising(
                                                roomCode: room.roomCode,
                                                roomName: room.name,
                                                hostName: roomStore.myName
                                            )
                                        } else {
                                            nearbyDiscovery.stopAdvertising()
                                        }
                                    }
                                ))
                                .font(.caption2.weight(.semibold))
                            }

                            if nearbyDiscovery?.isAdvertising == true {
                                Label(copy.nearbyBroadcasting, systemImage: "wave.3.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 4)
                                    .background(Tw.teal500.opacity(0.12), in: Capsule())
                            } else if nearbyDiscovery?.localNetworkDenied == true {
                                VStack(spacing: 6) {
                                    Text(copy.nearbyPermissionDenied)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .multilineTextAlignment(.center)
                                    Button(copy.openSettingsBtn) {
                                        if let url = URL(string: UIApplication.openSettingsURLString) {
                                            UIApplication.shared.open(url)
                                        }
                                    }
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
                                    .buttonStyle(.plain)
                                }
                            }

                            Text(copy.scanOnceHint)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .thaiText(lineSpacing: 3)

                            HStack(spacing: 12) {
                                Button {
                                    UIPasteboard.general.string = room.roomCode
                                    copiedCode = true
                                    Task {
                                        try? await Task.sleep(for: .seconds(1.8))
                                        copiedCode = false
                                    }
                                } label: {
                                    Label(copiedCode ? copy.copied : copy.copyCode, systemImage: copiedCode ? "checkmark" : "doc.on.doc")
                                }
                                .buttonStyle(.bordered)
                                .sensoryFeedback(.success, trigger: copiedCode) { _, _ in hapticsEnabled }

                                if let url = URL(string: roomStore.shareURLString) {
                                    ShareLink(item: url) {
                                        Label(copy.shareLink, systemImage: "square.and.arrow.up")
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(KhuuTheme.tealFill(colorScheme))
                                }
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }

                    Section(copy.roomSettingsTitle) {
                        HStack {
                            TextField(copy.roomNameLabel, text: $roomNameDraft)
                            Button {
                                guard !isSavingName else { return }
                                isSavingName = true
                                Task {
                                    let saved = await roomStore.renameRoom(roomNameDraft)
                                    isSavingName = false
                                    if saved, let updatedRoom = roomStore.room, broadcastNearby {
                                        nearbyDiscovery?.startAdvertising(
                                            roomCode: updatedRoom.roomCode,
                                            roomName: updatedRoom.name,
                                            hostName: roomStore.myName
                                        )
                                    }
                                }
                            } label: {
                                if isSavingName {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Text(copy.saveName)
                                }
                            }
                            .disabled(isSavingName || roomNameDraft.trimmingCharacters(in: .whitespacesAndNewlines) == (room.name.trimmingCharacters(in: .whitespacesAndNewlines)))
                        }

                        Button {
                            guard !isCyclingTone else { return }
                            isCyclingTone = true
                            Task {
                                await roomStore.cycleRoomTone()
                                isCyclingTone = false
                            }
                        } label: {
                            HStack {
                                Label(room.tone.label(for: roomStore.myLang), systemImage: KhuuTheme.toneIconName(room.tone))
                                    .foregroundStyle(KhuuTheme.toneColor(room.tone))
                                Spacer()
                                if isCyclingTone {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .disabled(isCyclingTone)
                    }

                    Section {
                        Button(role: .destructive) {
                            showClearConfirm = true
                        } label: {
                            Label(copy.clearMessagesBtn, systemImage: "trash")
                        }
                        .disabled(isClearingMessages)
                        .confirmationDialog(copy.clearMessagesConfirm, isPresented: $showClearConfirm, titleVisibility: .visible) {
                            Button(copy.clearMessagesBtn, role: .destructive) {
                                guard !isClearingMessages else { return }
                                isClearingMessages = true
                                Task {
                                    let ok = await roomStore.clearMessages()
                                    isClearingMessages = false
                                    if ok {
                                        dismiss()
                                    }
                                }
                            }
                        }

                        Button {
                            Task {
                                await roomStore.leaveRoomAsync(forgetSaved: false)
                                dismiss()
                            }
                        } label: {
                            Label(copy.switchRoomBtn, systemImage: "rectangle.portrait.and.arrow.right")
                        }

                        Button(role: .destructive) {
                            showForgetConfirm = true
                        } label: {
                            Label(copy.forgetRoomBtn, systemImage: "trash.slash")
                        }
                        .confirmationDialog(copy.forgetRoomConfirm, isPresented: $showForgetConfirm, titleVisibility: .visible) {
                            Button(copy.forgetRoomBtn, role: .destructive) {
                                Task {
                                    await roomStore.leaveRoomAsync(forgetSaved: true)
                                    dismiss()
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(copy.roomSettingsTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(copy.closeBtn) { dismiss() }
                }
            }
            .onAppear {
                roomNameDraft = roomStore.room?.name ?? ""
                refreshCachedQR(for: roomStore.shareURLString)
                broadcastNearby = false
            }
            .onChange(of: roomStore.shareURLString) { _, newURL in
                refreshCachedQR(for: newURL)
            }
            .onDisappear {
                broadcastNearby = false
                nearbyDiscovery?.stopAdvertising()
            }
        }
    }

    private func refreshCachedQR(for string: String) {
        guard !string.isEmpty, string != cachedQRURL || cachedQRImage == nil else { return }
        cachedQRURL = string
        cachedQRImage = QRCodeRenderer.generate(from: string)
    }
}

@MainActor
private enum QRCodeRenderer {
    private static let sharedCIContext = CIContext()

    static func generate(from string: String) -> UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(string.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cgImage = sharedCIContext.createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cgImage)
    }
}
