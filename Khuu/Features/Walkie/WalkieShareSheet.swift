import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit

/// Room QR code share sheet, room rename, tone cycle, clear messages, and leave room actions.
public struct WalkieShareSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable public var walkieVM: WalkieViewModel

    @State private var roomNameDraft: String = ""
    @State private var copiedCode: Bool = false
    @State private var showClearConfirm: Bool = false
    @State private var showForgetConfirm: Bool = false

    public init(walkieVM: WalkieViewModel) {
        self.walkieVM = walkieVM
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let room = walkieVM.room {
                    Section("Invite Partner") {
                        VStack(spacing: 12) {
                            if let qrImage = generateQRCode(from: walkieVM.shareURLString) {
                                Image(uiImage: qrImage)
                                    .interpolation(.none)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(width: 190, height: 190)
                                    .padding(10)
                                    .background(Color.white, in: RoundedRectangle(cornerRadius: 14))
                            }

                            Text(room.roomCode)
                                .font(.title2.monospaced().bold())
                                .tracking(4)

                            HStack(spacing: 12) {
                                Button {
                                    UIPasteboard.general.string = room.roomCode
                                    copiedCode = true
                                } label: {
                                    Label(copiedCode ? "Copied!" : "Copy Code", systemImage: "doc.on.doc")
                                }
                                .buttonStyle(.bordered)

                                if let url = URL(string: walkieVM.shareURLString) {
                                    ShareLink(item: url) {
                                        Label("Share Link", systemImage: "square.and.arrow.up")
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(KhuuTheme.teal)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }

                    Section("Room Settings") {
                        HStack {
                            TextField("Room Name", text: $roomNameDraft)
                            Button("Save") {
                                Task { await walkieVM.renameRoom(roomNameDraft) }
                            }
                        }

                        Button {
                            Task { await walkieVM.cycleRoomTone() }
                        } label: {
                            LabeledContent("Tone Register", value: room.tone.label(for: .en))
                        }
                    }

                    Section {
                        Button(role: .destructive) {
                            showClearConfirm = true
                        } label: {
                            Label("Clear All Messages", systemImage: "trash")
                        }
                        .confirmationDialog(
                            "Clear all messages in this room?",
                            isPresented: $showClearConfirm,
                            titleVisibility: .visible
                        ) {
                            Button("Clear All Messages", role: .destructive) {
                                Task {
                                    await walkieVM.clearMessages()
                                    dismiss()
                                }
                            }
                        }

                        Button {
                            walkieVM.leaveRoom(forgetSaved: false)
                            dismiss()
                        } label: {
                            Label("Leave Room", systemImage: "rectangle.portrait.and.arrow.right")
                        }

                        Button(role: .destructive) {
                            showForgetConfirm = true
                        } label: {
                            Label("Forget Saved Room", systemImage: "trash.slash")
                        }
                        .confirmationDialog(
                            "Forget this room and delete its saved access token?",
                            isPresented: $showForgetConfirm,
                            titleVisibility: .visible
                        ) {
                            Button("Forget Room", role: .destructive) {
                                walkieVM.leaveRoom(forgetSaved: true)
                                dismiss()
                            }
                        }
                    }
                }
            }
            .navigationTitle("Room Invite & Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .onAppear {
                roomNameDraft = walkieVM.room?.name ?? ""
            }
        }
    }

    private func generateQRCode(from string: String) -> UIImage? {
        let context = CIContext()
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(string.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cgImage)
    }
}
