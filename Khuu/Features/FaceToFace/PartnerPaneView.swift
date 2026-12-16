import SwiftUI

/// Single partner half-screen pane for Face-to-Face translation (supports 180-degree rotation).
public struct PartnerPaneView: View {
    @Environment(\.colorScheme) private var colorScheme

    public let lang: LanguageCode
    public let speakerName: String
    public let speakerGender: SpeakerGender
    public let turns: [ConversationTurn]
    public let livePreview: LiveTurnSnapshot?
    public let showPhonetics: Bool
    public let isAutoLiveActive: Bool
    public let isManualActiveForThisPane: Bool
    public let isManualBusyElsewhere: Bool
    public let isMicMuted: Bool
    public let isSendingText: Bool
    public let audioLevel: Double
    public let replayingTurnId: String?

    public let onOpenProfile: () -> Void
    public let onManualTap: () -> Void
    public let onManualPressStart: () -> Void
    public let onManualPressEnd: () -> Void
    public let onSendText: (String) -> Void
    public let onReplay: (ConversationTurn, Bool) -> Void
    public let onCorrectTurn: (String, String) -> Void

    @State private var selectedIndexFromEnd: Int = 0
    @State private var showComposer: Bool = false
    @State private var draftText: String = ""
    @State private var editingTurnId: String? = nil
    @State private var editDraft: String = ""
    @State private var pressStartTime: Date? = nil
    @State private var holdTriggered: Bool = false
    @State private var startedDuringThisPress: Bool = false

    public init(
        lang: LanguageCode,
        speakerName: String,
        speakerGender: SpeakerGender,
        turns: [ConversationTurn],
        livePreview: LiveTurnSnapshot?,
        showPhonetics: Bool,
        isAutoLiveActive: Bool,
        isManualActiveForThisPane: Bool,
        isManualBusyElsewhere: Bool,
        isMicMuted: Bool,
        isSendingText: Bool,
        audioLevel: Double,
        replayingTurnId: String?,
        onOpenProfile: @escaping () -> Void,
        onManualTap: @escaping () -> Void,
        onManualPressStart: @escaping () -> Void,
        onManualPressEnd: @escaping () -> Void,
        onSendText: @escaping (String) -> Void,
        onReplay: @escaping (ConversationTurn, Bool) -> Void,
        onCorrectTurn: @escaping (String, String) -> Void
    ) {
        self.lang = lang
        self.speakerName = speakerName
        self.speakerGender = speakerGender
        self.turns = turns
        self.livePreview = livePreview
        self.showPhonetics = showPhonetics
        self.isAutoLiveActive = isAutoLiveActive
        self.isManualActiveForThisPane = isManualActiveForThisPane
        self.isManualBusyElsewhere = isManualBusyElsewhere
        self.isMicMuted = isMicMuted
        self.isSendingText = isSendingText
        self.audioLevel = audioLevel
        self.replayingTurnId = replayingTurnId
        self.onOpenProfile = onOpenProfile
        self.onManualTap = onManualTap
        self.onManualPressStart = onManualPressStart
        self.onManualPressEnd = onManualPressEnd
        self.onSendText = onSendText
        self.onReplay = onReplay
        self.onCorrectTurn = onCorrectTurn
    }

    private var accent: Color { KhuuTheme.accent(for: lang) }

    private var displayedTurn: ConversationTurn? {
        guard !turns.isEmpty else { return nil }
        let clampedOffset = max(0, min(turns.count - 1, selectedIndexFromEnd))
        return turns[turns.count - 1 - clampedOffset]
    }

    private var displayPositionLabel: String {
        guard !turns.isEmpty else { return "" }
        let clampedOffset = max(0, min(turns.count - 1, selectedIndexFromEnd))
        let oneBased = turns.count - clampedOffset
        return "\(oneBased)/\(turns.count)"
    }

    public var body: some View {
        VStack(spacing: 8) {
            headerBar
            translationStage
            if showComposer {
                textComposerBar
            } else {
                micDockBar
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .onChange(of: turns.count) { _, _ in
            selectedIndexFromEnd = 0
        }
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            Button(action: onOpenProfile) {
                HStack(spacing: 6) {
                    Text(lang.shortLabel)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(accent, in: Capsule())

                    Text(speakerName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .lineLimit(1)

                    Text(speakerGender.symbol)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(accent)
                }
            }
            .buttonStyle(.plain)

            Spacer()

            if turns.count > 1 {
                HStack(spacing: 4) {
                    Button {
                        selectedIndexFromEnd = min(turns.count - 1, selectedIndexFromEnd + 1)
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.caption.weight(.bold))
                            .frame(width: 24, height: 24)
                    }
                    .disabled(selectedIndexFromEnd >= turns.count - 1)

                    Text(displayPositionLabel)
                        .font(.caption2.monospacedDigit().weight(.medium))
                        .foregroundStyle(.secondary)

                    Button {
                        selectedIndexFromEnd = max(0, selectedIndexFromEnd - 1)
                    } label: {
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.bold))
                            .frame(width: 24, height: 24)
                    }
                    .disabled(selectedIndexFromEnd <= 0)
                }
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }
        }
    }

    private var translationStage: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if let live = livePreview {
                    livePreviewCard(live)
                } else if let turn = displayedTurn {
                    completedTurnCard(turn)
                } else {
                    emptyStagePlaceholder
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func livePreviewCard(_ live: LiveTurnSnapshot) -> some View {
        let isSpeakerForThisPane = live.sourceLang == lang
        let isReceiverForThisPane = live.targetLang == lang

        if isReceiverForThisPane && !live.output.isEmpty {
            Text(live.output)
                .font(.title2.weight(.semibold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .frame(maxWidth: .infinity, alignment: .leading)
        } else if isSpeakerForThisPane {
            UncertainTextView(
                text: live.input,
                provisionalText: live.provisionalInput,
                spans: live.uncertainSpans,
                font: .title3.weight(.medium),
                primaryColor: accent,
                secondaryColor: KhuuTheme.secondaryText(colorScheme)
            )
            .frame(maxWidth: .infinity, alignment: .leading)
        } else if !live.output.isEmpty {
            Text(live.output)
                .font(.title3.weight(.medium))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
        } else {
            UncertainTextView(
                text: live.input,
                provisionalText: live.provisionalInput,
                spans: live.uncertainSpans,
                font: .body,
                primaryColor: KhuuTheme.secondaryText(colorScheme),
                secondaryColor: KhuuTheme.secondaryText(colorScheme)
            )
        }
    }

    @ViewBuilder
    private func completedTurnCard(_ turn: ConversationTurn) -> some View {
        let isIncoming = turn.targetLang == lang
        let headline = isIncoming ? turn.translatedText : turn.originalText
        let subtitle = isIncoming ? turn.originalText : turn.translatedText

        if editingTurnId == turn.id {
            VStack(alignment: .leading, spacing: 8) {
                Text(lang == .th ? "แก้คำพูดต้นฉบับ" : "Correct what you said")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(accent)

                TextField("Edit transcript", text: $editDraft, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                    .lineLimit(2...4)

                HStack {
                    Button("Cancel") {
                        editingTurnId = nil
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)

                    Button("Re-translate") {
                        let clean = editDraft
                        editingTurnId = nil
                        onCorrectTurn(turn.id, clean)
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .tint(accent)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if !isIncoming {
                    UncertainTextView(
                        text: headline,
                        spans: turn.uncertainSpans,
                        font: .title2.weight(.semibold),
                        primaryColor: KhuuTheme.primaryText(colorScheme),
                        secondaryColor: KhuuTheme.secondaryText(colorScheme)
                    )
                } else {
                    Text(headline)
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                }

                if showPhonetics && !turn.phonetic.isEmpty {
                    Text(turn.phonetic)
                        .font(.subheadline)
                        .foregroundStyle(accent)
                }

                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.footnote)
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                }

                if isIncoming && !turn.alternatives.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(turn.alternatives.prefix(3), id: \.self) { alt in
                                Text(alt)
                                    .font(.caption)
                                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                            }
                        }
                    }
                }

                HStack(spacing: 12) {
                    if isIncoming {
                        let isPlayingThis = replayingTurnId == turn.id
                        Button {
                            onReplay(turn, false)
                        } label: {
                            Label(
                                isPlayingThis ? "Playing" : (lang == .th ? "ฟัง" : "Replay"),
                                systemImage: isPlayingThis ? "speaker.wave.3.fill" : "speaker.wave.2"
                            )
                            .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .tint(accent)

                        Button {
                            onReplay(turn, true)
                        } label: {
                            Label(lang == .th ? "ช้าๆ" : "Slow", systemImage: "tortoise")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .tint(.secondary)
                    } else {
                        Button {
                            editDraft = turn.originalText
                            editingTurnId = turn.id
                        } label: {
                            Label(lang == .th ? "แก้ไข" : "Fix", systemImage: "pencil")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .tint(.secondary)
                    }
                }
                .padding(.top, 2)
            }
        }
    }

    private var emptyStagePlaceholder: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(lang == .th ? "พร้อมแปลภาษาไทย" : (lang == .et ? "Valmis tõlkimiseks" : "Ready to translate"))
                .font(.headline)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            Text(
                lang == .th
                    ? "แตะไมค์เพื่อพูด หรือเปิด Live ตรงกลาง"
                    : (lang == .et ? "Puuduta mikrofoni või ava keskel Live" : "Tap mic to speak, or start Auto Live in the center")
            )
            .font(.caption)
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme).opacity(0.8))
        }
        .padding(.vertical, 12)
    }

    private var micDockBar: some View {
        HStack(spacing: 10) {
            Button {
                showComposer = true
            } label: {
                Image(systemName: "keyboard")
                    .font(.body.weight(.medium))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .frame(width: 40, height: 40)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Type message")

            Spacer()

            ZStack {
                Capsule(style: .continuous)
                    .fill(isManualActiveForThisPane ? KhuuTheme.dangerRed : accent)
                    .frame(height: 44)
                    .opacity(isManualBusyElsewhere ? 0.45 : 1.0)

                HStack(spacing: 8) {
                    if isManualActiveForThisPane {
                        AudioBarsView(level: audioLevel, color: .white, active: true)
                        Text(lang == .th ? "กำลังฟัง..." : "Listening...")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                    } else {
                        Image(systemName: "mic.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                        Text(
                            lang == .th
                                ? "แตะหรือกดค้างเพื่อพูด"
                                : (lang == .et ? "Räägi" : "Tap or Hold to Speak")
                        )
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                    }
                }
                .padding(.horizontal, 18)
            }
            .frame(maxWidth: 230)
            .contentShape(Capsule())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard !isManualBusyElsewhere else { return }
                        if pressStartTime == nil {
                            pressStartTime = Date()
                            holdTriggered = false
                            if !isManualActiveForThisPane {
                                startedDuringThisPress = true
                                let haptic = UIImpactFeedbackGenerator(style: .medium)
                                haptic.impactOccurred()
                                onManualPressStart()
                            } else {
                                startedDuringThisPress = false
                            }
                        } else if let start = pressStartTime,
                                  !holdTriggered,
                                  Date().timeIntervalSince(start) >= 0.65 {
                            holdTriggered = true
                        }
                    }
                    .onEnded { _ in
                        guard !isManualBusyElsewhere else {
                            pressStartTime = nil
                            holdTriggered = false
                            startedDuringThisPress = false
                            return
                        }
                        let elapsed = pressStartTime.map { Date().timeIntervalSince($0) } ?? 0
                        let didStart = startedDuringThisPress
                        pressStartTime = nil
                        startedDuringThisPress = false
                        if elapsed >= 0.65 || holdTriggered {
                            let haptic = UIImpactFeedbackGenerator(style: .light)
                            haptic.impactOccurred()
                            onManualPressEnd()
                        } else if !didStart {
                            onManualTap()
                        }
                        holdTriggered = false
                    }
            )
            .accessibilityLabel("Speak \(lang.fullLabel)")

            Spacer()

            if isAutoLiveActive {
                AudioBarsView(
                    level: isMicMuted ? 0 : audioLevel,
                    color: isMicMuted ? .secondary : accent,
                    active: !isMicMuted
                )
                .frame(width: 40)
            } else {
                Color.clear.frame(width: 40, height: 40)
            }
        }
    }

    private var textComposerBar: some View {
        HStack(spacing: 8) {
            Button {
                showComposer = false
            } label: {
                Image(systemName: "mic")
                    .font(.body)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .frame(width: 36, height: 36)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Circle())
            }
            .buttonStyle(.plain)

            TextField(
                lang == .th ? "พิมพ์ข้อความภาษาไทย..." : "Type to translate...",
                text: $draftText
            )
            .textFieldStyle(.roundedBorder)
            .submitLabel(.send)
            .onSubmit(submitDraft)

            Button(action: submitDraft) {
                if isSendingText {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2)
                        .foregroundStyle(accent)
                }
            }
            .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSendingText)
        }
    }

    private func submitDraft() {
        let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draftText = ""
        onSendText(text)
    }
}
