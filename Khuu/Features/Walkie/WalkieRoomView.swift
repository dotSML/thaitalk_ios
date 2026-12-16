import SwiftUI

/// Polished live 2-Phone Walkie-Talkie room view with presence, crisp chat bubbles, audio replay, and voice bar.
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
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(KhuuTheme.deepTeal)
                    .frame(width: 34, height: 34)
                    .background(KhuuTheme.teal.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
                            .foregroundStyle(KhuuTheme.deepSapphire)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(KhuuTheme.sapphire.opacity(0.12), in: Capsule())
                    }
                }
                partnerPresenceRow
            }

            Spacer()

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                Task { await walkieVM.toggleVoiceAutoPlay() }
            } label: {
                Image(systemName: walkieVM.voiceAutoPlay ? "speaker.wave.2.fill" : "speaker.slash.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(walkieVM.voiceAutoPlay ? KhuuTheme.deepTeal : KhuuTheme.amber)
                    .frame(width: 36, height: 36)
                    .background(
                        walkieVM.voiceAutoPlay ? KhuuTheme.teal.opacity(0.12) : KhuuTheme.amber.opacity(0.15),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
            }
            .buttonStyle(.plain)

            Button {
                showShareSheet = true
            } label: {
                Image(systemName: "qrcode")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(KhuuTheme.deepSapphire)
                    .frame(width: 36, height: 36)
                    .background(KhuuTheme.sapphire.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            } else {
                Text("Waiting for partner to join…")
                    .font(.caption2)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }
        }
    }

    private var messagesFeed: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    if let error = walkieVM.errorMessage {
                        HStack {
                            Text(error).font(.caption.weight(.semibold)).foregroundStyle(KhuuTheme.dangerRed)
                            Spacer()
                            Button("Dismiss") { walkieVM.dismissError() }.font(.caption.bold())
                        }
                        .padding(10)
                        .background(KhuuTheme.dangerRed.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                    }

                    if walkieVM.messages.isEmpty {
                        VStack(spacing: 10) {
                            Image(systemName: "iphone.radiowaves.left.and.right")
                                .font(.system(size: 38))
                                .foregroundStyle(KhuuTheme.teal.opacity(0.7))
                            Text("Share QR or code with your partner")
                                .font(.headline.weight(.bold))
                            Text("Hold or tap the voice bar below to send translated messages in real time.")
                                .font(.caption)
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .multilineTextAlignment(.center)
                        }
                        .padding(.top, 56)
                        .padding(.horizontal, 24)
                    }

                    ForEach(walkieVM.messages) { msg in
                        messageBubble(msg)
                            .id(msg.id)
                    }
                }
                .padding(14)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .onChange(of: walkieVM.messages.last?.id) { _, last in
                if let last {
                    withAnimation { proxy.scrollTo(last, anchor: .bottom) }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func messageBubble(_ msg: WalkieMessage) -> some View {
        let isMine = msg.senderSlot == walkieVM.mySlot
        let accent = isMine ? KhuuTheme.deepSapphire : KhuuTheme.deepTeal
        let isPlaying = walkieVM.replayingMessageId == msg.id

        return HStack {
            if isMine { Spacer(minLength: 38) }

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(msg.senderName)
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(accent)
                    Text("\(msg.sourceLang.shortLabel) → \(msg.targetLang.shortLabel)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    Spacer(minLength: 8)
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await walkieVM.replayMessage(msg, slow: false) }
                    } label: {
                        Image(systemName: isPlaying ? "speaker.wave.3.fill" : "speaker.wave.2.fill")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(isPlaying ? .white : accent)
                            .frame(width: 28, height: 24)
                            .background(isPlaying ? accent : accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await walkieVM.replayMessage(msg, slow: true) }
                    } label: {
                        Image(systemName: "tortoise.fill")
                            .font(.caption2)
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .frame(width: 26, height: 24)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    if isMine {
                        Button {
                            editDraft = msg.originalText
                            editingMessage = msg
                        } label: {
                            Image(systemName: "pencil")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 26, height: 24)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }

                Text(isMine ? msg.originalText : msg.translatedText)
                    .font(.body.weight(.bold))
                    .lineSpacing(3)
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))

                if showPhonetics && !msg.phonetic.isEmpty {
                    Text(msg.phonetic)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(KhuuTheme.teal)
                }

                Text(isMine ? msg.translatedText : msg.originalText)
                    .font(.footnote)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }
            .padding(13)
            .background(
                isMine
                    ? KhuuTheme.sapphire.opacity(colorScheme == .dark ? 0.16 : 0.08)
                    : KhuuTheme.surfaceBackground(colorScheme),
                in: RoundedRectangle(cornerRadius: 18, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(accent.opacity(isMine ? 0.30 : 0.22), lineWidth: 1)
            )

            if !isMine { Spacer(minLength: 38) }
        }
    }

    private var composerDock: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                TextField(
                    walkieVM.myLang == .th ? "พิมพ์ข้อความ..." : "Type a message...",
                    text: $draftText
                )
                .font(.body)
                .padding(.horizontal, 14)
                .frame(height: 46)
                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .submitLabel(.send)
                .onSubmit(submitText)

                Button(action: submitText) {
                    Group {
                        if walkieVM.isSending && !walkieVM.isRecordingVoice {
                            ProgressView().tint(.white)
                        } else {
                            Image(systemName: "paperplane.fill")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(.white)
                        }
                    }
                    .frame(width: 46, height: 46)
                    .background(KhuuTheme.deepSapphire, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || walkieVM.isSending)
                .opacity(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0.45 : 1.0)
            }

            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                if walkieVM.isRecordingVoice {
                    Task { await walkieVM.finishVoiceRecording(speakerMemory: speakerMemory) }
                } else {
                    Task { await walkieVM.startVoiceRecording() }
                }
            } label: {
                HStack(spacing: 10) {
                    if walkieVM.isRecordingVoice {
                        AudioBarsView(level: walkieVM.audioLevel, color: .white, active: true)
                        Image(systemName: "stop.fill")
                            .font(.caption.weight(.bold))
                        Text("Tap to Send Voice")
                            .font(.body.weight(.bold))
                    } else {
                        Image(systemName: "mic.fill")
                            .font(.body.weight(.semibold))
                        Text(walkieVM.myLang == .th ? "แตะเพื่อพูดส่งข้อความ" : "Tap to Record Voice")
                            .font(.body.weight(.bold))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(
                    walkieVM.isRecordingVoice ? KhuuTheme.coupleRose : KhuuTheme.deepTeal,
                    in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                )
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
        Task {
            let sent = await walkieVM.sendTextMessage(clean, speakerMemory: speakerMemory)
            if sent {
                draftText = ""
            }
        }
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
