import SwiftUI

/// Live 2-phone Walkie-Talkie room view with partner presence, voice/text messaging, replay, and corrections.
public struct WalkieRoomView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var walkieVM: WalkieViewModel
    public let speakerMemory: SpeakerMemory
    public let showPhonetics: Bool
    public let onBack: () -> Void

    @State private var draftText: String = ""
    @State private var showShareSheet: Bool = false
    @State private var editingMessage: WalkieMessage? = nil
    @State private var editDraft: String = ""

    public init(
        walkieVM: WalkieViewModel,
        speakerMemory: SpeakerMemory,
        showPhonetics: Bool,
        onBack: @escaping () -> Void
    ) {
        self.walkieVM = walkieVM
        self.speakerMemory = speakerMemory
        self.showPhonetics = showPhonetics
        self.onBack = onBack
    }

    public var body: some View {
        VStack(spacing: 0) {
            roomHeader
            messagesFeed
            composerDock
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .sheet(isPresented: $showShareSheet) {
            WalkieShareSheet(walkieVM: walkieVM)
        }
        .sheet(item: $editingMessage) { msg in
            NavigationStack {
                Form {
                    Section("Correct Your Message") {
                        TextField("Edit original text", text: $editDraft, axis: .vertical)
                            .lineLimit(2...5)
                    }
                }
                .navigationTitle("Fix Transcript")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { editingMessage = nil }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            let clean = editDraft
                            editingMessage = nil
                            Task { await walkieVM.correctMessage(msg, correctedOriginal: clean, speakerMemory: speakerMemory) }
                        }
                    }
                }
            }
            .presentationDetents([.medium])
        }
    }

    private var roomHeader: some View {
        HStack(spacing: 10) {
            Button(action: onBack) {
                Image(systemName: "chevron.left")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(KhuuTheme.teal)
            }
            .buttonStyle(.plain)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(walkieVM.room?.name.isEmpty == false ? (walkieVM.room?.name ?? "") : "Room \(walkieVM.room?.roomCode ?? "")")
                        .font(.subheadline.weight(.bold))
                        .lineLimit(1)
                    if let code = walkieVM.room?.roomCode {
                        Text(code)
                            .font(.caption2.monospaced().bold())
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                    }
                }
                partnerPresenceRow
            }

            Spacer()

            Button {
                Task { await walkieVM.toggleVoiceAutoPlay() }
            } label: {
                Image(systemName: walkieVM.voiceAutoPlay ? "speaker.wave.2.fill" : "speaker.slash")
                    .font(.body)
                    .foregroundStyle(walkieVM.voiceAutoPlay ? KhuuTheme.teal : .secondary)
                    .frame(width: 34, height: 34)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Circle())
            }
            .buttonStyle(.plain)

            Button {
                showShareSheet = true
            } label: {
                Image(systemName: "qrcode")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(KhuuTheme.sapphire)
                    .frame(width: 34, height: 34)
                    .background(KhuuTheme.sapphire.opacity(0.14), in: Circle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .bottom) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private var partnerPresenceRow: some View {
        HStack(spacing: 5) {
            let status = walkieVM.partnerMember?.status ?? .offline
            Circle()
                .fill(presenceColor(status))
                .frame(width: 7, height: 7)
            if let partner = walkieVM.partnerMember {
                Text("\(partner.displayName) · \(status.rawValue)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else {
                Text("Waiting for partner to join…")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var messagesFeed: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 10) {
                    if let error = walkieVM.errorMessage {
                        HStack {
                            Text(error).font(.caption).foregroundStyle(KhuuTheme.dangerRed)
                            Spacer()
                            Button("Dismiss") { walkieVM.dismissError() }.font(.caption.bold())
                        }
                        .padding(10)
                        .background(KhuuTheme.dangerRed.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                    }

                    if walkieVM.messages.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "antenna.radiowaves.left.and.right")
                                .font(.largeTitle)
                                .foregroundStyle(KhuuTheme.teal.opacity(0.6))
                            Text("Share QR or room code with your partner")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.secondary)
                        }
                        .padding(.top, 48)
                    }

                    ForEach(walkieVM.messages) { msg in
                        messageBubble(msg)
                            .id(msg.id)
                    }
                }
                .padding(14)
            }
            .onChange(of: walkieVM.messages.count) { _, _ in
                if let last = walkieVM.messages.last?.id {
                    withAnimation { proxy.scrollTo(last, anchor: .bottom) }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func messageBubble(_ msg: WalkieMessage) -> some View {
        let isMine = msg.senderSlot == walkieVM.mySlot
        let accent = isMine ? KhuuTheme.sapphire : KhuuTheme.teal

        return HStack {
            if isMine { Spacer(minLength: 36) }

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(msg.senderName)
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(accent)
                    Text("\(msg.sourceLang.shortLabel) → \(msg.targetLang.shortLabel)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                Text(isMine ? msg.originalText : msg.translatedText)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))

                if showPhonetics && !msg.phonetic.isEmpty {
                    Text(msg.phonetic)
                        .font(.caption)
                        .foregroundStyle(accent)
                }

                Text(isMine ? msg.translatedText : msg.originalText)
                    .font(.footnote)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

                HStack(spacing: 10) {
                    Button {
                        Task { await walkieVM.replayMessage(msg, slow: false) }
                    } label: {
                        Label(
                            walkieVM.replayingMessageId == msg.id ? "Playing" : "Play",
                            systemImage: "speaker.wave.2"
                        )
                        .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(accent)

                    Button {
                        Task { await walkieVM.replayMessage(msg, slow: true) }
                    } label: {
                        Image(systemName: "tortoise")
                            .font(.caption2)
                    }
                    .buttonStyle(.bordered)
                    .tint(.secondary)

                    if isMine {
                        Button {
                            editDraft = msg.originalText
                            editingMessage = msg
                        } label: {
                            Label("Fix", systemImage: "pencil")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .tint(.secondary)
                    }
                }
            }
            .padding(12)
            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(accent.opacity(0.25), lineWidth: 1)
            )

            if !isMine { Spacer(minLength: 36) }
        }
    }

    private var composerDock: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                TextField(
                    walkieVM.myLang == .th ? "พิมพ์ข้อความ..." : "Type a message...",
                    text: $draftText
                )
                .textFieldStyle(.roundedBorder)
                .submitLabel(.send)
                .onSubmit(submitText)

                Button(action: submitText) {
                    if walkieVM.isSending && !walkieVM.isRecordingVoice {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                            .foregroundStyle(KhuuTheme.sapphire)
                    }
                }
                .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || walkieVM.isSending)
            }

            Button {
                if walkieVM.isRecordingVoice {
                    Task { await walkieVM.finishVoiceRecording(speakerMemory: speakerMemory) }
                } else {
                    Task { await walkieVM.startVoiceRecording() }
                }
            } label: {
                HStack(spacing: 8) {
                    if walkieVM.isRecordingVoice {
                        AudioBarsView(level: walkieVM.audioLevel, color: .white, active: true)
                        Text("Tap to Send Voice")
                            .font(.headline)
                    } else {
                        Image(systemName: "mic.fill")
                        Text(walkieVM.myLang == .th ? "แตะเพื่อพูดส่งข้อความ" : "Tap to Record Voice")
                            .font(.headline)
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 48)
                .background(walkieVM.isRecordingVoice ? KhuuTheme.dangerRed : KhuuTheme.teal, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(walkieVM.isSending && !walkieVM.isRecordingVoice)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
    }

    private func submitText() {
        let clean = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        draftText = ""
        Task { await walkieVM.sendTextMessage(clean, speakerMemory: speakerMemory) }
    }

    private func presenceColor(_ status: WalkieMemberStatus) -> Color {
        switch status {
        case .online: return KhuuTheme.emerald
        case .speaking: return KhuuTheme.teal
        case .translating: return KhuuTheme.amber
        case .offline: return .secondary
        }
    }
}
