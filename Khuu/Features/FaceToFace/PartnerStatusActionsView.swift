import KhuuCore
import SwiftUI

/// Header strip (speaker pill, EN/ET switch, history stepper, status chips, Listen/Slow/Fix) for one F2F pane.
public struct PartnerStatusActionsView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass

    public let lang: LanguageCode
    public let copy: PaneCopy
    public let partnerLanguage: PartnerLanguage
    public let speakerName: String
    public let partnerName: String
    public let speakerGender: SpeakerGender

    public let turns: [ConversationTurn]
    @Binding public var selectedIndexFromEnd: Int
    public let displayedTurn: ConversationTurn?
    public let livePreview: LiveTurnSnapshot?

    public let isAutoLiveActive: Bool
    public let liveState: LiveStreamState
    public let isPlayingLiveAudio: Bool
    public let isManualActiveForThisPane: Bool
    public let isManualBusyElsewhere: Bool
    public let isManualTranslating: Bool
    public let isYourTurn: Bool
    public let recordingElapsedSeconds: Int
    public let isMicMuted: Bool
    public let isVoiceDetected: Bool
    public let audioMeter: AudioMeterStore?
    public let replayingTurnId: String?
    public let replayingSlow: Bool
    public let editingTurnId: String?
    public let backTranslationText: String?
    public let isCheckingMeaning: Bool

    public let onOpenProfile: () -> Void
    public let onChangePartnerLanguage: (PartnerLanguage) -> Void
    public let onToggleLiveMute: () -> Void
    public let onInterruptLive: () -> Void
    public let onReplay: (ConversationTurn, Bool) -> Void
    public let onBeginFix: (ConversationTurn) -> Void
    public let onCheckMeaning: (() -> Void)?

    public init(
        lang: LanguageCode,
        copy: PaneCopy,
        partnerLanguage: PartnerLanguage,
        speakerName: String,
        partnerName: String,
        speakerGender: SpeakerGender,
        turns: [ConversationTurn],
        selectedIndexFromEnd: Binding<Int>,
        displayedTurn: ConversationTurn?,
        livePreview: LiveTurnSnapshot?,
        isAutoLiveActive: Bool,
        liveState: LiveStreamState,
        isPlayingLiveAudio: Bool,
        isManualActiveForThisPane: Bool,
        isManualBusyElsewhere: Bool,
        isManualTranslating: Bool,
        isYourTurn: Bool,
        recordingElapsedSeconds: Int,
        isMicMuted: Bool,
        isVoiceDetected: Bool = false,
        audioMeter: AudioMeterStore? = nil,
        replayingTurnId: String?,
        replayingSlow: Bool,
        editingTurnId: String?,
        backTranslationText: String? = nil,
        isCheckingMeaning: Bool = false,
        onOpenProfile: @escaping () -> Void,
        onChangePartnerLanguage: @escaping (PartnerLanguage) -> Void,
        onToggleLiveMute: @escaping () -> Void,
        onInterruptLive: @escaping () -> Void,
        onReplay: @escaping (ConversationTurn, Bool) -> Void,
        onBeginFix: @escaping (ConversationTurn) -> Void,
        onCheckMeaning: (() -> Void)? = nil
    ) {
        self.lang = lang
        self.copy = copy
        self.partnerLanguage = partnerLanguage
        self.speakerName = speakerName
        self.partnerName = partnerName
        self.speakerGender = speakerGender
        self.turns = turns
        self._selectedIndexFromEnd = selectedIndexFromEnd
        self.displayedTurn = displayedTurn
        self.livePreview = livePreview
        self.isAutoLiveActive = isAutoLiveActive
        self.liveState = liveState
        self.isPlayingLiveAudio = isPlayingLiveAudio
        self.isManualActiveForThisPane = isManualActiveForThisPane
        self.isManualBusyElsewhere = isManualBusyElsewhere
        self.isManualTranslating = isManualTranslating
        self.isYourTurn = isYourTurn
        self.recordingElapsedSeconds = recordingElapsedSeconds
        self.isMicMuted = isMicMuted
        self.isVoiceDetected = isVoiceDetected
        self.audioMeter = audioMeter
        self.replayingTurnId = replayingTurnId
        self.replayingSlow = replayingSlow
        self.editingTurnId = editingTurnId
        self.backTranslationText = backTranslationText
        self.isCheckingMeaning = isCheckingMeaning
        self.onOpenProfile = onOpenProfile
        self.onChangePartnerLanguage = onChangePartnerLanguage
        self.onToggleLiveMute = onToggleLiveMute
        self.onInterruptLive = onInterruptLive
        self.onReplay = onReplay
        self.onBeginFix = onBeginFix
        self.onCheckMeaning = onCheckMeaning
    }

    private var accentText: Color { KhuuTheme.accentText(for: lang, colorScheme) }
    private var accentFill: Color { KhuuTheme.accentFill(for: lang, colorScheme) }

    // MARK: - Adaptive header tiers

    fileprivate enum HeaderTier: CaseIterable {
        case full
        case iconSecondary
        case iconAll
        case minimal
        case menu

        var showsSlowLabel: Bool { self == .full }
        var showsFixLabel: Bool { self == .full }
        var showsListenLabel: Bool { self == .full || self == .iconSecondary }
        var showsProfileName: Bool { self != .menu }
        var stepperButtonWidth: CGFloat { self == .menu ? 34 : 44 }
        var rowSpacing: CGFloat { self == .menu ? 4 : (self == .full ? 8 : 6) }
        var actionSpacing: CGFloat { self == .full ? 6 : 4 }
        var yieldsLanguageToggleToStepper: Bool { self == .minimal || self == .menu }
    }

    /// 1-based turn position from the end, clamped to the available history.
    nonisolated public static func positionComponents(
        turnCount: Int,
        selectedIndexFromEnd: Int
    ) -> (current: Int, total: Int)? {
        guard turnCount > 0 else { return nil }
        let clampedOffset = max(0, min(turnCount - 1, selectedIndexFromEnd))
        return (turnCount - clampedOffset, turnCount)
    }

    /// Shared stepper caption, e.g. `3/12`. Kept free of spaces so it is a single unbreakable token.
    nonisolated public static func positionLabel(turnCount: Int, selectedIndexFromEnd: Int) -> String {
        guard let parts = positionComponents(turnCount: turnCount, selectedIndexFromEnd: selectedIndexFromEnd) else {
            return ""
        }
        return "\(parts.current)/\(parts.total)"
    }

    private var displayPositionLabel: String {
        Self.positionLabel(turnCount: turns.count, selectedIndexFromEnd: selectedIndexFromEnd)
    }

    private var displayPositionAria: String {
        guard let parts = Self.positionComponents(
            turnCount: turns.count,
            selectedIndexFromEnd: selectedIndexFromEnd
        ) else {
            return displayPositionLabel
        }
        return copy.turnPosition(parts.current, parts.total)
    }

    private var isStepperShown: Bool {
        turns.count > 1 && !isAutoLiveActive && !isManualTranslating
    }

    public var body: some View {
        Group {
            if showsPrimaryStatusOnly {
                livePrimaryHeaderRow
            } else {
                ViewThatFits(in: .horizontal) {
                    headerRow(.full)
                    headerRow(.iconSecondary)
                    headerRow(.iconAll)
                    headerRow(.minimal)
                    compactMenuHeaderRow
                }
            }
        }
        .frame(minHeight: 44)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    /// Lightweight single-row header used while Auto Live or manual translation is active.
    /// No history stepper or turn action chips render in this mode, so running the 5-tier
    /// `ViewThatFits` on every streaming token is pure layout churn (830 UIKit update-cycle stalls).
    private var livePrimaryHeaderRow: some View {
        HStack(spacing: 8) {
            profileButton(showsName: true)

            if lang != .th {
                partnerLanguageSegmentedControl
            }

            Spacer(minLength: 4)

            rightStatusOrActions(.full)
                .layoutPriority(1)
        }
    }

    private func headerRow(_ tier: HeaderTier) -> some View {
        HStack(spacing: tier.rowSpacing) {
            profileButton(showsName: tier.showsProfileName)

            if lang != .th && !(tier.yieldsLanguageToggleToStepper && isStepperShown) {
                partnerLanguageSegmentedControl
            }

            if isYourTurn && !isAutoLiveActive && !isManualActiveForThisPane && hSizeClass == .regular {
                KhuuPill(
                    copy.yourTurn,
                    foreground: accentText,
                    background: accentFill.opacity(0.14),
                    border: accentFill.opacity(0.25)
                )
            }

            Spacer(minLength: 4)

            rightStatusOrActions(tier)
                .layoutPriority(1)
        }
    }

    /// Narrowest fallback: profile collapses to an icon, secondary actions fold into one menu,
    /// and the back-translation pill moves to its own full-width line so the header can never
    /// force a side-by-side pane wider than its share of the split.
    private var compactMenuHeaderRow: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack(spacing: 4) {
                profileButton(showsName: false)
                if lang != .th && !isStepperShown {
                    partnerLanguageSegmentedControl
                }
                Spacer(minLength: 2)
                compactRightStatusOrActions
            }
            if let back = trimmedBackTranslation {
                backTranslationPill(back)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
    }

    private var trimmedBackTranslation: String? {
        guard let back = backTranslationText?.trimmingCharacters(in: .whitespacesAndNewlines), !back.isEmpty else { return nil }
        return back
    }

    private var showsPrimaryStatusOnly: Bool {
        isAutoLiveActive
            || isManualBusyElsewhere
            || (isManualActiveForThisPane && (liveState == .speaking || isManualTranslating || liveState == .connecting || liveState == .reconnecting))
    }

    @ViewBuilder
    private var compactRightStatusOrActions: some View {
        if showsPrimaryStatusOnly {
            rightStatusOrActions(.minimal)
        } else {
            HStack(spacing: 4) {
                if isStepperShown {
                    historyStepper(.menu)
                }
                if let turn = displayedTurn, livePreview == nil, editingTurnId != turn.id {
                    compactTurnActions(turn)
                }
            }
        }
    }

    @ViewBuilder
    private func compactTurnActions(_ turn: ConversationTurn) -> some View {
        let hasContent = !turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let canFix = !PaneTurnText.isTargetSide(of: turn, for: lang) && !TurnTextFormatting.isSpokenPlaceholder(turn.originalText)
        let showsCheckMeaning = onCheckMeaning != nil && hasContent

        if hasContent {
            let isReplaying = replayingTurnId == turn.id
            let listenActive = isReplaying && !replayingSlow
            let targetListenAria = PaneCopy.make(pane: turn.targetLang, partner: partnerLanguage).listenAria
            actionChip(
                active: listenActive,
                prominent: true,
                showsLabel: false,
                label: copy.listen,
                ariaLabel: targetListenAria,
                symbol: listenActive ? "speaker.wave.3.fill" : "speaker.wave.2.fill",
                isBusy: listenActive,
                hint: copy.a11yReplayHint
            ) {
                onReplay(turn, false)
            }
        }

        if hasContent || canFix || showsCheckMeaning {
            Menu {
                if hasContent {
                    Button {
                        onReplay(turn, true)
                    } label: {
                        Label(
                            KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: turn.targetLang),
                            systemImage: "tortoise.fill"
                        )
                    }
                }
                if canFix {
                    Button {
                        onBeginFix(turn)
                    } label: {
                        Label(copy.fixWord, systemImage: "pencil")
                    }
                }
                if showsCheckMeaning, let onCheckMeaning {
                    Button {
                        onCheckMeaning()
                    } label: {
                        Label(copy.checkMeaningLabel, systemImage: "arrow.left.arrow.right")
                    }
                }
            } label: {
                Group {
                    if isCheckingMeaning {
                        ProgressView().controlSize(.mini).tint(accentText)
                    } else {
                        Image(systemName: "ellipsis")
                            .font(.caption.weight(.bold))
                    }
                }
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .frame(width: 44, height: 44)
                .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                )
                .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .accessibilityLabel(copy.moreActionsAria)
            .accessibilityHint(copy.a11yMoreActionsHint)
        }
    }

    private var partnerLanguageSegmentedControl: some View {
        HStack(spacing: 2) {
            ForEach([PartnerLanguage.en, PartnerLanguage.et], id: \.self) { option in
                let selected = partnerLanguage == option
                Button {
                    onChangePartnerLanguage(option)
                } label: {
                    Text(option.shortLabel)
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(
                            selected
                                ? Color.white
                                : KhuuTheme.secondaryText(colorScheme)
                        )
                        .padding(.horizontal, 9)
                        .frame(minWidth: 44, minHeight: 44)
                        .background(
                            selected
                                ? KhuuTheme.accentFill(for: .en, colorScheme)
                                : Color.clear,
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(option.fullLabel)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(2)
        .background(
            colorScheme == .dark ? Tw.slate900 : Color.white,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(colorScheme == .dark ? Tw.slate700 : Tw.blue200, lineWidth: 1)
        )
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(copy.langFull)
    }

    private func profileButton(showsName: Bool) -> some View {
        Button(action: onOpenProfile) {
            Group {
                if showsName {
                    HStack(spacing: 5) {
                        Text(speakerName)
                            .font(.subheadline.weight(.bold))
                            .truncatingLabel(minimumScale: 0.8)
                        if lang == .th || hSizeClass == .regular {
                            Text("·")
                                .foregroundStyle(accentText.opacity(0.65))
                                .atomicLabel()
                                .accessibilityHidden(true)
                            Text(speakerGender.shortLabel(for: lang))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(accentText.opacity(0.85))
                                .truncatingLabel(minimumScale: 0.8)
                        }
                        Image(systemName: "slider.horizontal.3")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(accentText.opacity(0.75))
                            .accessibilityHidden(true)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .frame(minHeight: 44)
                } else {
                    Image(systemName: "slider.horizontal.3")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(accentText)
                        .frame(width: 44, height: 44)
                }
            }
            .foregroundStyle(accentText)
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.profileAria)
        .accessibilityValue(speakerName)
        .accessibilityHint(copy.a11yOpenProfileHint)
    }

    @ViewBuilder
    private func rightStatusOrActions(_ tier: HeaderTier) -> some View {
        if isManualActiveForThisPane && liveState == .speaking {
            VoiceDetectedReader(meter: audioMeter, fallback: isVoiceDetected) { detected in
                HStack(spacing: 6) {
                    if detected {
                        PulsingDot(color: Tw.emerald500, size: 7)
                    } else {
                        Circle().fill(Tw.rose500).frame(width: 7, height: 7).accessibilityHidden(true)
                    }
                    Text("\(formatElapsed(recordingElapsedSeconds)) · \(detected ? copy.voiceLocked : copy.listeningTimer)")
                        .font(.caption.monospacedDigit().weight(.bold))
                        .foregroundStyle(detected ? KhuuTheme.successText(colorScheme) : KhuuTheme.dangerText(colorScheme))
                        .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption)
                        .atomicLabel()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background((detected ? Tw.emerald500 : Tw.rose500).opacity(0.12), in: Capsule())
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(formatElapsed(recordingElapsedSeconds)) · \(detected ? copy.voiceLocked : copy.listeningTimer)")
                .accessibilityAddTraits(.updatesFrequently)
            }
        } else if isManualActiveForThisPane && isManualTranslating {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text(copy.translating)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption)
                    .atomicLabel()
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(copy.translating)
            .accessibilityAddTraits(.updatesFrequently)
        } else if isManualActiveForThisPane && (liveState == .connecting || liveState == .reconnecting) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini).tint(KhuuTheme.warningText(colorScheme))
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.warningText(colorScheme))
                    .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption)
                    .atomicLabel()
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
            .accessibilityAddTraits(.updatesFrequently)
        } else if isManualBusyElsewhere {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.rose500, size: 7)
                Text(copy.partnerSpeaking(partnerName))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption)
                    .truncatingLabel(minimumScale: 0.9)
                    .frame(maxWidth: 160, alignment: .trailing)
            }
        } else if isAutoLiveActive {
            autoLiveChip
        } else {
            HStack(spacing: tier.actionSpacing) {
                if isStepperShown {
                    historyStepper(tier)
                }

                if let turn = displayedTurn, livePreview == nil, editingTurnId != turn.id {
                    let hasContent = !turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    let canFix = !PaneTurnText.isTargetSide(of: turn, for: lang) && !TurnTextFormatting.isSpokenPlaceholder(turn.originalText)

                    if hasContent {
                        let isReplaying = replayingTurnId == turn.id
                        let listenActive = isReplaying && !replayingSlow
                        let slowActive = isReplaying && replayingSlow
                        let targetListenAria = PaneCopy.make(pane: turn.targetLang, partner: partnerLanguage).listenAria

                        actionChip(
                            active: listenActive,
                            prominent: true,
                            showsLabel: tier.showsListenLabel,
                            label: copy.listen,
                            ariaLabel: targetListenAria,
                            symbol: listenActive ? "speaker.wave.3.fill" : "speaker.wave.2.fill",
                            isBusy: listenActive,
                            hint: copy.a11yReplayHint
                        ) {
                            onReplay(turn, false)
                        }

                        actionChip(
                            active: slowActive,
                            prominent: false,
                            showsLabel: tier.showsSlowLabel,
                            label: copy.slow,
                            ariaLabel: KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: turn.targetLang),
                            symbol: "tortoise.fill",
                            isBusy: slowActive,
                            hint: copy.a11yReplaySlowHint
                        ) {
                            onReplay(turn, true)
                        }
                    }

                    if canFix {
                        actionChip(
                            active: false,
                            prominent: false,
                            showsLabel: tier.showsFixLabel,
                            label: copy.fixWord,
                            ariaLabel: copy.fixAria,
                            symbol: "pencil",
                            isBusy: false,
                            hint: copy.a11yFixHint
                        ) {
                            onBeginFix(turn)
                        }
                    }

                    if let onCheckMeaning, !turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        actionChip(
                            active: false,
                            prominent: false,
                            showsLabel: tier.showsListenLabel,
                            label: copy.checkMeaningLabel,
                            ariaLabel: copy.checkMeaningAria,
                            symbol: "arrow.left.arrow.right",
                            isBusy: isCheckingMeaning,
                            hint: copy.a11yCheckMeaningHint
                        ) {
                            onCheckMeaning()
                        }
                    }
                }
                if let back = trimmedBackTranslation {
                    backTranslationPill(back)
                }
            }
        }
    }

    @ViewBuilder
    private var autoLiveChip: some View {
        if liveState == .connecting || liveState == .reconnecting {
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini).tint(KhuuTheme.warningText(colorScheme))
                    .accessibilityHidden(true)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.warningText(colorScheme))
                    .atomicLabel()
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
            .accessibilityAddTraits(.updatesFrequently)
        } else if isMicMuted {
            Button(action: onToggleLiveMute) {
                HStack(spacing: 5) {
                    Image(systemName: "mic.slash.fill")
                        .font(.caption2.weight(.bold))
                    Text(copy.pausedResume)
                        .font(.caption.weight(.semibold))
                        .atomicLabel()
                }
                .foregroundStyle(colorScheme == .dark ? Tw.amber300 : Tw.amber800)
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
                .background(
                    colorScheme == .dark ? Tw.amber950.opacity(0.55) : Tw.amber200.opacity(0.5),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.a11yResumeMicLabel)
            .accessibilityValue(copy.a11yValueMuted)
            .accessibilityHint(copy.a11yResumeMicHint)
            .accessibilityAddTraits(.isSelected)
        } else if isPlayingLiveAudio && livePreview?.targetLang == lang {
            Button(action: onInterruptLive) {
                HStack(spacing: 5) {
                    Image(systemName: "speaker.wave.2.fill")
                        .font(.caption2.weight(.semibold))
                    Text(copy.speakingTranslation)
                        .font(.caption.weight(.semibold))
                        .atomicLabel()
                }
                .foregroundStyle(KhuuTheme.successText(colorScheme))
                .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.speakingTranslation)
            .accessibilityValue(copy.a11yValuePlaying)
            .accessibilityHint(copy.a11yInterruptHint)
            .accessibilityAddTraits(.isSelected)
        } else if livePreview?.sourceLang == lang {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.emerald500, size: 7)
                VoiceDetectedReader(meter: audioMeter, fallback: isVoiceDetected) { detected in
                    Text(detected ? copy.voiceLocked : copy.liveLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.successText(colorScheme))
                        .atomicLabel()
                        .accessibilityLabel(detected ? copy.voiceLocked : copy.liveLabel)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
        } else if livePreview?.targetLang == lang {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.emerald500, size: 7)
                Text(copy.translating)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.successText(colorScheme))
                    .atomicLabel()
                    .accessibilityLabel(copy.translating)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        } else {
            VoiceDetectedReader(meter: audioMeter, fallback: isVoiceDetected) { detected in
                HStack(spacing: 6) {
                    Circle()
                        .fill(detected ? Tw.emerald500 : Tw.emerald500.opacity(0.65))
                        .frame(width: 7, height: 7)
                        .accessibilityHidden(true)
                    Text(detected ? copy.voiceLocked : copy.liveLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.successText(colorScheme))
                        .atomicLabel()
                        .accessibilityLabel(detected ? copy.voiceLocked : copy.liveLabel)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
        }
    }

    private func backTranslationPill(_ back: String) -> some View {
        Text("↩ \(back)")
            .font(.caption2.weight(.bold))
            .foregroundStyle(colorScheme == .dark ? Tw.emerald200 : Tw.emerald800)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .truncationMode(.tail)
            .thaiTextIfNeeded(back, lineSpacing: 2, relativeTo: .caption2)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Tw.emerald500.opacity(0.13), in: Capsule())
            .overlay(Capsule().stroke(Tw.emerald500.opacity(0.28), lineWidth: 1))
            .accessibilityLabel("\(copy.backTranslationCheckAria): \(back)")
    }

    private func actionChip(
        active: Bool,
        prominent: Bool,
        showsLabel: Bool,
        label: String,
        ariaLabel: String,
        symbol: String,
        isBusy: Bool,
        hint: String? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if isBusy {
                    ProgressView().controlSize(.mini).tint(accentText)
                } else {
                    Image(systemName: symbol)
                        .font(.caption.weight(.semibold))
                }
                if showsLabel {
                    Text(label)
                        .font(prominent ? Font.caption.weight(.bold) : Font.caption.weight(.semibold))
                        .atomicLabel()
                        .padding(.vertical, 2)
                }
            }
            .foregroundStyle(
                active ? accentText : (prominent ? KhuuTheme.primaryText(colorScheme) : KhuuTheme.secondaryText(colorScheme))
            )
            .padding(.horizontal, showsLabel ? 10 : 0)
            .frame(minWidth: showsLabel ? 44 : 44, minHeight: 44)
            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(active ? accentFill.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityLabel(ariaLabel)
        .accessibilityAddTraits(active ? .isSelected : [])
        .if(hint != nil) { view in
            view.accessibilityHint(hint ?? "")
        }
    }

    private func historyStepper(_ tier: HeaderTier) -> some View {
        let prevDisabled = selectedIndexFromEnd >= turns.count - 1
        let nextDisabled = selectedIndexFromEnd <= 0
        return HStack(spacing: 0) {
            Button {
                selectedIndexFromEnd = min(turns.count - 1, selectedIndexFromEnd + 1)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.caption.weight(.bold))
                    .frame(width: tier.stepperButtonWidth, height: 44)
                    .contentShape(Rectangle())
                    .opacity(prevDisabled ? 0.35 : 1.0)
            }
            .buttonStyle(.plain)
            .disabled(prevDisabled)
            .accessibilityLabel(copy.prevTurnAria)

            Text(displayPositionLabel)
                .font(.caption2.monospacedDigit().weight(.semibold))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .atomicLabel()
                .accessibilityLabel(displayPositionAria)
                .padding(.horizontal, 2)

            Button {
                selectedIndexFromEnd = max(0, selectedIndexFromEnd - 1)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
                    .frame(width: tier.stepperButtonWidth, height: 44)
                    .contentShape(Rectangle())
                    .opacity(nextDisabled ? 0.35 : 1.0)
            }
            .buttonStyle(.plain)
            .disabled(nextDisabled)
            .accessibilityLabel(copy.nextTurnAria)
        }
        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
        .fixedSize(horizontal: true, vertical: false)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
    }

    private func formatElapsed(_ sec: Int) -> String {
        String(format: "%d:%02d", sec / 60, sec % 60)
    }
}
