import SwiftUI

/// Flagship single-partner half-screen pane for Face-to-Face translation (supports 180° across-the-table rotation).
public struct PartnerPaneView: View {
    @Environment(\.colorScheme) private var colorScheme

    public let lang: LanguageCode
    public let partnerLanguage: PartnerLanguage
    public let speakerName: String
    public let partnerName: String
    public let speakerGender: SpeakerGender
    public let isBottomPane: Bool
    public let turns: [ConversationTurn]
    @Binding public var selectedIndexFromEnd: Int
    public let livePreview: LiveTurnSnapshot?
    public let showPhonetics: Bool
    public let isAutoLiveActive: Bool
    public let liveState: LiveStreamState
    public let isPlayingLiveAudio: Bool
    public let isManualActiveForThisPane: Bool
    public let isManualBusyElsewhere: Bool
    public let isManualTranslating: Bool
    public let isYourTurn: Bool
    public let recordingElapsedSeconds: Int
    public let isMicMuted: Bool
    public let isSendingText: Bool
    public let audioLevel: Double
    public let replayingTurnId: String?

    public let onOpenProfile: () -> Void
    public let onChangePartnerLanguage: (PartnerLanguage) -> Void
    public let onSwapSides: () -> Void
    public let onManualTap: () -> Void
    public let onManualPressStart: () -> Void
    public let onManualPressEnd: () -> Void
    public let onCancelManual: () -> Void
    public let onToggleLiveMute: () -> Void
    public let onInterruptLive: () -> Void
    public let onCommitLiveTurn: () -> Void
    public let onSendText: (String) -> Void
    public let onReplay: (ConversationTurn, Bool) -> Void
    public let onSpeakAlternative: (String, LanguageCode) -> Void
    public let onCorrectTurn: (String, String) -> Void

    @State private var showComposer: Bool = false
    @State private var draftText: String = ""
    @State private var editingTurnId: String? = nil
    @State private var editDraft: String = ""
    @State private var pressStartTime: Date? = nil
    @State private var holdTriggered: Bool = false
    @State private var startedDuringThisPress: Bool = false
    @State private var liveDotPulse: Bool = false

    public init(
        lang: LanguageCode,
        partnerLanguage: PartnerLanguage,
        speakerName: String,
        partnerName: String,
        speakerGender: SpeakerGender,
        isBottomPane: Bool,
        turns: [ConversationTurn],
        selectedIndexFromEnd: Binding<Int>,
        livePreview: LiveTurnSnapshot?,
        showPhonetics: Bool,
        isAutoLiveActive: Bool,
        liveState: LiveStreamState,
        isPlayingLiveAudio: Bool,
        isManualActiveForThisPane: Bool,
        isManualBusyElsewhere: Bool,
        isManualTranslating: Bool,
        isYourTurn: Bool,
        recordingElapsedSeconds: Int,
        isMicMuted: Bool,
        isSendingText: Bool,
        audioLevel: Double,
        replayingTurnId: String?,
        onOpenProfile: @escaping () -> Void,
        onChangePartnerLanguage: @escaping (PartnerLanguage) -> Void,
        onSwapSides: @escaping () -> Void,
        onManualTap: @escaping () -> Void,
        onManualPressStart: @escaping () -> Void,
        onManualPressEnd: @escaping () -> Void,
        onCancelManual: @escaping () -> Void,
        onToggleLiveMute: @escaping () -> Void,
        onInterruptLive: @escaping () -> Void,
        onCommitLiveTurn: @escaping () -> Void,
        onSendText: @escaping (String) -> Void,
        onReplay: @escaping (ConversationTurn, Bool) -> Void,
        onSpeakAlternative: @escaping (String, LanguageCode) -> Void,
        onCorrectTurn: @escaping (String, String) -> Void
    ) {
        self.lang = lang
        self.partnerLanguage = partnerLanguage
        self.speakerName = speakerName
        self.partnerName = partnerName
        self.speakerGender = speakerGender
        self.isBottomPane = isBottomPane
        self.turns = turns
        self._selectedIndexFromEnd = selectedIndexFromEnd
        self.livePreview = livePreview
        self.showPhonetics = showPhonetics
        self.isAutoLiveActive = isAutoLiveActive
        self.liveState = liveState
        self.isPlayingLiveAudio = isPlayingLiveAudio
        self.isManualActiveForThisPane = isManualActiveForThisPane
        self.isManualBusyElsewhere = isManualBusyElsewhere
        self.isManualTranslating = isManualTranslating
        self.isYourTurn = isYourTurn
        self.recordingElapsedSeconds = recordingElapsedSeconds
        self.isMicMuted = isMicMuted
        self.isSendingText = isSendingText
        self.audioLevel = audioLevel
        self.replayingTurnId = replayingTurnId
        self.onOpenProfile = onOpenProfile
        self.onChangePartnerLanguage = onChangePartnerLanguage
        self.onSwapSides = onSwapSides
        self.onManualTap = onManualTap
        self.onManualPressStart = onManualPressStart
        self.onManualPressEnd = onManualPressEnd
        self.onCancelManual = onCancelManual
        self.onToggleLiveMute = onToggleLiveMute
        self.onInterruptLive = onInterruptLive
        self.onCommitLiveTurn = onCommitLiveTurn
        self.onSendText = onSendText
        self.onReplay = onReplay
        self.onSpeakAlternative = onSpeakAlternative
        self.onCorrectTurn = onCorrectTurn
    }

    private var isThai: Bool { lang == .th }
    private var accent: Color { KhuuTheme.accent(for: lang) }
    private var brightAccent: Color { KhuuTheme.brightAccent(for: lang) }

    private var displayedTurn: ConversationTurn? {
        guard !turns.isEmpty else { return nil }
        let clampedOffset = max(0, min(turns.count - 1, selectedIndexFromEnd))
        return turns[turns.count - 1 - clampedOffset]
    }

    private var previousTurnSubtitle: String? {
        guard turns.count >= 2, selectedIndexFromEnd == 0 else { return nil }
        let prev = turns[turns.count - 2]
        let txt = prev.targetLang == lang ? prev.translatedText : prev.originalText
        return txt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : txt
    }

    private var displayPositionLabel: String {
        guard !turns.isEmpty else { return "" }
        let clampedOffset = max(0, min(turns.count - 1, selectedIndexFromEnd))
        return "\(turns.count - clampedOffset)/\(turns.count)"
    }

    private var isAutoSpeakingHere: Bool {
        guard isAutoLiveActive, let live = livePreview else { return false }
        return live.sourceLang == lang && live.output.isEmpty
    }

    private var isAutoReceivingHere: Bool {
        guard isAutoLiveActive, let live = livePreview else { return false }
        return live.targetLang == lang
    }

    private var turnBorderColor: Color? {
        if isManualActiveForThisPane {
            return KhuuTheme.coupleRose
        }
        if isAutoLiveActive {
            if isAutoReceivingHere || isPlayingLiveAudio {
                return KhuuTheme.emerald
            }
            if isAutoSpeakingHere {
                return brightAccent
            }
            return brightAccent.opacity(colorScheme == .dark ? 0.30 : 0.25)
        }
        if isYourTurn {
            return brightAccent.opacity(colorScheme == .dark ? 0.55 : 0.45)
        }
        return nil
    }

    public var body: some View {
        ZStack {
            KhuuTheme.paneBackground(for: lang, colorScheme)

            if let borderColor = turnBorderColor {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: isManualActiveForThisPane ? 2.5 : 1.75)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .animation(.easeInOut(duration: 0.22), value: borderColor)
            }

            VStack(spacing: 6) {
                headerStrip
                centeredStage
                bottomDock
            }
            .padding(.horizontal, 18)
            .padding(.top, 12)
            .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onChange(of: turns.count) { _, _ in
            withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                selectedIndexFromEnd = 0
            }
        }
        .onChange(of: isAutoLiveActive) { _, active in
            if active { showComposer = false }
        }
    }

    // MARK: - Header Strip

    private var headerStrip: some View {
        HStack(spacing: 8) {
            Button(action: onOpenProfile) {
                HStack(spacing: 6) {
                    Text(speakerName)
                        .font(.subheadline.weight(.bold))
                        .lineLimit(1)
                    Text("· \(speakerGender.symbol)")
                        .font(.caption.weight(.semibold))
                        .opacity(0.8)
                    Image(systemName: "slider.horizontal.3")
                        .font(.caption2.weight(.semibold))
                        .opacity(0.65)
                }
                .foregroundStyle(isThai ? KhuuTheme.deepTeal : KhuuTheme.deepSapphire)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    (isThai ? KhuuTheme.teal : KhuuTheme.sapphire).opacity(colorScheme == .dark ? 0.18 : 0.10),
                    in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                )
            }
            .buttonStyle(.plain)

            // 1-Tap EN | ET switcher on the non-Thai partner header
            if !isThai {
                HStack(spacing: 2) {
                    ForEach(PartnerLanguage.allCases) { option in
                        let selected = partnerLanguage == option
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onChangePartnerLanguage(option)
                        } label: {
                            Text(option.shortLabel)
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(selected ? .white : KhuuTheme.secondaryText(colorScheme))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(
                                    selected ? KhuuTheme.deepSapphire : Color.clear,
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(2)
                .background(
                    KhuuTheme.surfaceBackground(colorScheme),
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                )
            }

            Spacer(minLength: 4)

            headerTrailingActions
        }
        .frame(minHeight: 34)
    }

    @ViewBuilder
    private var headerTrailingActions: some View {
        if isManualActiveForThisPane && !isManualTranslating {
            HStack(spacing: 5) {
                Circle()
                    .fill(KhuuTheme.coupleRose)
                    .frame(width: 7, height: 7)
                Text(formatDuration(recordingElapsedSeconds))
                    .font(.caption.monospacedDigit().weight(.bold))
                    .foregroundStyle(KhuuTheme.coupleRose)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(KhuuTheme.coupleRose.opacity(0.12), in: Capsule())
        } else if isManualTranslating || isSendingText {
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini)
                Text(isThai ? "กำลังแปล..." : "Translating...")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }
        } else {
            HStack(spacing: 6) {
                if turns.count > 1 && !isAutoLiveActive {
                    HStack(spacing: 2) {
                        Button {
                            selectedIndexFromEnd = min(turns.count - 1, selectedIndexFromEnd + 1)
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.caption2.weight(.bold))
                                .frame(width: 24, height: 26)
                        }
                        .disabled(selectedIndexFromEnd >= turns.count - 1)

                        Text(displayPositionLabel)
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))

                        Button {
                            selectedIndexFromEnd = max(0, selectedIndexFromEnd - 1)
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.bold))
                                .frame(width: 24, height: 26)
                        }
                        .disabled(selectedIndexFromEnd <= 0)
                    }
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .padding(.horizontal, 4)
                    .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                    )
                }

                if let turn = displayedTurn, livePreview == nil, editingTurnId != turn.id {
                    let isIncoming = turn.targetLang == lang
                    if isIncoming {
                        let playing = replayingTurnId == turn.id
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onReplay(turn, false)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: playing ? "speaker.wave.3.fill" : "speaker.wave.2.fill")
                                    .font(.caption.weight(.semibold))
                                Text(isThai ? "ฟัง" : "Listen")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(playing ? .white : accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(
                                playing ? accent : accent.opacity(0.12),
                                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onReplay(turn, true)
                        } label: {
                            Image(systemName: "tortoise.fill")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 30, height: 28)
                                .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                                        .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Play slowly")
                    } else {
                        Button {
                            editDraft = turn.originalText
                            editingTurnId = turn.id
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "pencil")
                                    .font(.caption2.weight(.semibold))
                                Text(isThai ? "แก้ไข" : "Fix")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    // MARK: - Vertically Centered Dynamic Typography Stage

    private var centeredStage: some View {
        GeometryReader { geo in
            ScrollView(showsIndicators: false) {
                VStack(spacing: 10) {
                    Spacer(minLength: 4)

                    if let live = livePreview {
                        livePreviewStage(live)
                    } else if let turn = displayedTurn {
                        completedTurnStage(turn)
                    } else {
                        emptyStage
                    }

                    Spacer(minLength: 4)
                }
                .frame(maxWidth: .infinity, minHeight: geo.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func dynamicHeadlineFont(for text: String) -> Font {
        let len = text.count
        if len > 110 {
            return .system(size: 19, weight: .semibold, design: .rounded)
        } else if len > 55 {
            return .system(size: 24, weight: .bold, design: .rounded)
        } else {
            return .system(size: 30, weight: .bold, design: .rounded)
        }
    }

    @ViewBuilder
    private func livePreviewStage(_ live: LiveTurnSnapshot) -> some View {
        let isReceiver = live.targetLang == lang
        let isSpeaker = live.sourceLang == lang

        VStack(spacing: 8) {
            if isReceiver && !live.output.isEmpty {
                Text(live.output)
                    .font(dynamicHeadlineFont(for: live.output))
                    .lineSpacing(isThai ? 6 : 2)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            } else if isSpeaker {
                UncertainTextView(
                    text: live.input,
                    provisionalText: live.provisionalInput,
                    spans: live.uncertainSpans,
                    font: dynamicHeadlineFont(for: live.input + (live.provisionalInput ?? "")),
                    primaryColor: KhuuTheme.primaryText(colorScheme),
                    secondaryColor: KhuuTheme.secondaryText(colorScheme)
                )
                .lineSpacing(isThai ? 6 : 2)
                .multilineTextAlignment(.center)
            } else if !live.output.isEmpty {
                Text(live.output)
                    .font(dynamicHeadlineFont(for: live.output))
                    .lineSpacing(isThai ? 6 : 2)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(isReceiver ? (isThai ? "กำลังแปล..." : "Translating...") : (isThai ? "กำลังฟังคุณ..." : "Hearing you..."))
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                }
            }

            HStack(spacing: 6) {
                Circle()
                    .fill(isReceiver ? KhuuTheme.emerald : brightAccent)
                    .frame(width: 7, height: 7)
                    .scaleEffect(liveDotPulse ? 1.25 : 0.85)
                    .opacity(liveDotPulse ? 1.0 : 0.45)
                Text(isReceiver ? (isThai ? "แปลสด" : "Live translation") : (isThai ? "กำลังฟัง" : "Listening"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            }
            .onAppear {
                withAnimation(.easeInOut(duration: 0.75).repeatForever(autoreverses: true)) {
                    liveDotPulse = true
                }
            }
        }
        .padding(.horizontal, 4)
    }

    @ViewBuilder
    private func completedTurnStage(_ turn: ConversationTurn) -> some View {
        let isIncoming = turn.targetLang == lang
        let headline = isIncoming ? turn.translatedText : turn.originalText
        let subtitle = isIncoming ? turn.originalText : turn.translatedText

        if editingTurnId == turn.id {
            VStack(spacing: 10) {
                Text(isThai ? "แก้คำพูดต้นฉบับ" : "Correct what you said")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(accent)

                TextField("Edit transcript", text: $editDraft, axis: .vertical)
                    .font(.body.weight(.medium))
                    .padding(12)
                    .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(accent.opacity(0.45), lineWidth: 1.5)
                    )
                    .lineLimit(2...4)

                HStack(spacing: 10) {
                    Button {
                        editingTurnId = nil
                    } label: {
                        Text("Cancel")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .padding(.horizontal, 16)
                            .padding(.vertical, 9)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        let clean = editDraft
                        editingTurnId = nil
                        onCorrectTurn(turn.id, clean)
                    } label: {
                        Text("Save & Re-translate")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 9)
                            .background(accent, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(12)
            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
            )
        } else {
            VStack(spacing: 8) {
                if let prev = previousTurnSubtitle {
                    Text(prev)
                        .font(.caption)
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme).opacity(0.65))
                        .lineLimit(1)
                        .padding(.horizontal, 12)
                }

                if !isIncoming {
                    UncertainTextView(
                        text: headline,
                        spans: turn.uncertainSpans,
                        font: dynamicHeadlineFont(for: headline),
                        primaryColor: KhuuTheme.primaryText(colorScheme),
                        secondaryColor: KhuuTheme.secondaryText(colorScheme)
                    )
                    .lineSpacing(isThai ? 6 : 2)
                    .multilineTextAlignment(.center)
                } else {
                    Text(headline)
                        .font(dynamicHeadlineFont(for: headline))
                        .lineSpacing(isThai ? 6 : 2)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .textSelection(.enabled)
                }

                if showPhonetics && !turn.phonetic.isEmpty {
                    Text(turn.phonetic)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(KhuuTheme.teal)
                        .multilineTextAlignment(.center)
                }

                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.footnote)
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .multilineTextAlignment(.center)
                        .lineLimit(3)
                }

                if isIncoming && !turn.alternatives.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(turn.alternatives.prefix(3), id: \.self) { alt in
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    onSpeakAlternative(alt, turn.targetLang)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "speaker.wave.1")
                                            .font(.caption2)
                                            .opacity(0.65)
                                        Text(alt)
                                            .font(.caption.weight(.medium))
                                    }
                                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 4)
                    }
                    .padding(.top, 2)
                }
            }
            .padding(.horizontal, 4)
        }
    }

    private var emptyStage: some View {
        VStack(spacing: 6) {
            Text(
                isAutoLiveActive
                    ? (isThai ? "กำลังฟังอยู่ พูดได้เลย" : (lang == .et ? "Kuulan — räägi julgelt" : "Listening — just speak"))
                    : (isThai ? "พร้อมแปลภาษาไทย" : (lang == .et ? "Valmis tõlkimiseks" : "Ready to translate"))
            )
            .font(.system(size: 23, weight: .bold, design: .rounded))
            .foregroundStyle(KhuuTheme.primaryText(colorScheme).opacity(0.9))
            .multilineTextAlignment(.center)

            Text(
                isAutoLiveActive
                    ? (isThai ? "พูดภาษาไทยหรือ\(partnerLanguage.fullLabel)สลับกันได้ทันที" : "Speak naturally in \(partnerLanguage.fullLabel) or Thai")
                    : (isThai ? "แตะปุ่มด้านล่างเพื่อพูด หรือเปิด Live ตรงกลาง" : (lang == .et ? "Puuduta mikrofoni või ava keskel Live" : "Tap below to speak, or start Live in the center"))
            )
            .font(.footnote)
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            .multilineTextAlignment(.center)

            if isBottomPane && !isAutoLiveActive {
                Button(action: onSwapSides) {
                    Label(isThai ? "สลับฝั่งหน้าจอ" : "Swap sides", systemImage: "arrow.up.arrow.down")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(KhuuTheme.elevatedSurface(colorScheme).opacity(0.8), in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
        }
        .padding(.horizontal, 8)
    }

    // MARK: - Full-Width Tactile Bottom Dock

    @ViewBuilder
    private var bottomDock: some View {
        if showComposer {
            HStack(spacing: 8) {
                TextField(
                    isThai ? "พิมพ์ข้อความภาษาไทย..." : (lang == .et ? "Kirjuta eesti keeles..." : "Type to translate..."),
                    text: $draftText
                )
                .font(.body)
                .padding(.horizontal, 14)
                .frame(height: 50)
                .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(accent.opacity(0.45), lineWidth: 1.5)
                )
                .submitLabel(.send)
                .onSubmit(submitDraft)

                Button(action: submitDraft) {
                    Group {
                        if isSendingText {
                            ProgressView().tint(.white)
                        } else {
                            Image(systemName: "paperplane.fill")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(.white)
                        }
                    }
                    .frame(width: 50, height: 50)
                    .background(accent, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSendingText)
                .opacity(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0.45 : 1.0)

                Button {
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                        showComposer = false
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 50, height: 50)
                        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
            }
        } else {
            HStack(spacing: 10) {
                if isAutoLiveActive {
                    autoLiveStatusBar
                } else {
                    manualMicBar
                }

                // Right companion square: Cancel (while recording/translating) OR Keyboard (idle)
                if isManualActiveForThisPane || isManualTranslating {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onCancelManual()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.body.weight(.bold))
                            .foregroundStyle(KhuuTheme.coupleRose)
                            .frame(width: 54, height: 54)
                            .background(KhuuTheme.coupleRose.opacity(0.12), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 18, style: .continuous)
                                    .stroke(KhuuTheme.coupleRose.opacity(0.35), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Cancel recording")
                } else {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                            showComposer = true
                        }
                    } label: {
                        Image(systemName: "keyboard")
                            .font(.body.weight(.medium))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme).opacity(0.8))
                            .frame(width: 54, height: 54)
                            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 18, style: .continuous)
                                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(isManualBusyElsewhere)
                    .opacity(isManualBusyElsewhere ? 0.45 : 1.0)
                    .accessibilityLabel("Type message")
                }
            }
        }
    }

    @ViewBuilder
    private var autoLiveStatusBar: some View {
        if liveState == .connecting || liveState == .reconnecting {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small).tint(KhuuTheme.amber)
                Text(liveState == .reconnecting ? (isThai ? "กำลังเชื่อมต่อใหม่..." : "Reconnecting...") : (isThai ? "กำลังเชื่อมต่อ..." : "Connecting..."))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(KhuuTheme.amber)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(KhuuTheme.amber.opacity(0.45), lineWidth: 1.5)
            )
        } else if isMicMuted {
            Button(action: onToggleLiveMute) {
                HStack(spacing: 8) {
                    Image(systemName: "mic.slash.fill")
                    Text(isThai ? "พักไมค์อยู่ · แตะเพื่อฟังต่อ" : "Paused · Tap to Resume")
                        .font(.subheadline.weight(.bold))
                }
                .foregroundStyle(KhuuTheme.amber)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(KhuuTheme.amber.opacity(0.14), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(KhuuTheme.amber.opacity(0.4), lineWidth: 1.5)
                )
            }
            .buttonStyle(.plain)
        } else if isPlayingLiveAudio {
            Button(action: onInterruptLive) {
                HStack {
                    HStack(spacing: 8) {
                        Image(systemName: "speaker.wave.2.fill")
                        Text(isThai ? "กำลังพูดคำแปล" : "Speaking translation")
                            .font(.subheadline.weight(.bold))
                            .lineLimit(1)
                    }
                    Spacer()
                    Text(isThai ? "ตอบเลย" : "Reply Now")
                        .font(.caption.weight(.bold))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.22), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(KhuuTheme.emerald, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
            .buttonStyle(.plain)
        } else if isAutoSpeakingHere {
            Button(action: onCommitLiveTurn) {
                HStack {
                    HStack(spacing: 10) {
                        AudioBarsView(level: audioLevel, color: .white, active: true)
                        Text(isThai ? "กำลังฟังคุณ" : "Hearing you")
                            .font(.subheadline.weight(.bold))
                            .lineLimit(1)
                    }
                    Spacer()
                    Text(isThai ? "แปลเลย" : "Translate Now")
                        .font(.caption.weight(.bold))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.22), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(accent, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
            .buttonStyle(.plain)
        } else if isAutoReceivingHere {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small).tint(KhuuTheme.emerald)
                Text(isThai ? "\(partnerName) กำลังพูด..." : "\(partnerName) is speaking...")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(KhuuTheme.emerald)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(KhuuTheme.emerald.opacity(0.45), lineWidth: 1.5)
            )
        } else {
            HStack(spacing: 10) {
                AudioBarsView(level: audioLevel, color: KhuuTheme.emerald, active: true)
                Text(isThai ? "เปิด Live อยู่ · พูดได้เลย" : "Live listening · Just speak")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(KhuuTheme.emerald)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(KhuuTheme.emerald.opacity(colorScheme == .dark ? 0.16 : 0.09), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(KhuuTheme.emerald.opacity(0.35), lineWidth: 1)
            )
        }
    }

    private var manualMicBar: some View {
        let isRecordingHere = isManualActiveForThisPane && !isManualTranslating
        let bgColor: Color = {
            if isRecordingHere { return KhuuTheme.coupleRose }
            if isManualBusyElsewhere { return KhuuTheme.surfaceBackground(colorScheme) }
            return accent
        }()

        return ZStack {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(bgColor)
                .frame(height: 54)
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(
                            isRecordingHere
                                ? KhuuTheme.coupleRose.opacity(0.35)
                                : (isManualBusyElsewhere ? KhuuTheme.subtleBorder(colorScheme) : (isYourTurn ? brightAccent.opacity(0.45) : Color.clear)),
                            lineWidth: isRecordingHere || isYourTurn ? 2 : 1
                        )
                )
                .shadow(
                    color: isManualBusyElsewhere ? .clear : bgColor.opacity(colorScheme == .dark ? 0.25 : 0.22),
                    radius: 8,
                    x: 0,
                    y: 3
                )

            HStack(spacing: 10) {
                if isRecordingHere {
                    AudioBarsView(level: audioLevel, color: .white, active: true)
                    Image(systemName: "stop.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                    Text(isThai ? "เสร็จแล้ว · แปลเลย" : "Done · Translate")
                        .font(.body.weight(.bold))
                        .foregroundStyle(.white)
                } else if isManualTranslating {
                    ProgressView().tint(.white)
                    Text(isThai ? "กำลังแปล..." : "Translating...")
                        .font(.body.weight(.bold))
                        .foregroundStyle(.white)
                } else if isManualBusyElsewhere {
                    Image(systemName: "stop.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.coupleRose)
                    Text(isThai ? "จบและแปลเลย" : "Finish & Translate")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                } else {
                    Image(systemName: "mic.fill")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                    Text(
                        isYourTurn
                            ? (isThai ? "ตาคุณตอบ · แตะเพื่อพูด" : (lang == .et ? "Sinu kord · Räägi" : "Your turn · Tap to reply"))
                            : (isThai ? "แตะหรือกดค้างเพื่อพูด" : (lang == .et ? "Puuduta või hoia" : "Tap or Hold to Speak"))
                    )
                    .font(.body.weight(.bold))
                    .foregroundStyle(.white)
                }
            }
            .padding(.horizontal, 14)
        }
        .frame(maxWidth: .infinity)
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    guard !isManualTranslating else { return }
                    if isManualBusyElsewhere { return }
                    if pressStartTime == nil {
                        pressStartTime = Date()
                        holdTriggered = false
                        if !isManualActiveForThisPane {
                            startedDuringThisPress = true
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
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
                    guard !isManualTranslating else {
                        pressStartTime = nil
                        holdTriggered = false
                        startedDuringThisPress = false
                        return
                    }
                    if isManualBusyElsewhere {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onManualPressEnd()
                        return
                    }
                    let elapsed = pressStartTime.map { Date().timeIntervalSince($0) } ?? 0
                    let didStart = startedDuringThisPress
                    pressStartTime = nil
                    startedDuringThisPress = false
                    if elapsed >= 0.65 || holdTriggered {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onManualPressEnd()
                    } else if !didStart {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onManualTap()
                    }
                    holdTriggered = false
                }
        )
        .accessibilityLabel("Speak \(lang.fullLabel)")
    }

    private func submitDraft() {
        let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draftText = ""
        showComposer = false
        onSendText(text)
    }

    private func formatDuration(_ sec: Int) -> String {
        let mins = sec / 60
        let rem = sec % 60
        return String(format: "%d:%02d", mins, rem)
    }
}
