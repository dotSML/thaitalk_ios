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
    public let replayingTurnId: String?
    public let replayingSlow: Bool

    @Binding public var editingTurnId: String?
    @Binding public var editDraft: String
    public let isSavingFix: Bool
    @FocusState.Binding public var isFixFocused: Bool

    public let onOpenProfile: () -> Void
    public let onChangePartnerLanguage: (PartnerLanguage) -> Void
    public let onToggleLiveMute: () -> Void
    public let onInterruptLive: () -> Void
    public let onReplay: (ConversationTurn, Bool) -> Void
    public let onBeginFix: (ConversationTurn) -> Void
    public let onCancelFix: () -> Void
    public let onSaveFix: () -> Void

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
        isVoiceDetected: Bool,
        replayingTurnId: String?,
        replayingSlow: Bool,
        editingTurnId: Binding<String?>,
        editDraft: Binding<String>,
        isSavingFix: Bool,
        isFixFocused: FocusState<Bool>.Binding,
        onOpenProfile: @escaping () -> Void,
        onChangePartnerLanguage: @escaping (PartnerLanguage) -> Void,
        onToggleLiveMute: @escaping () -> Void,
        onInterruptLive: @escaping () -> Void,
        onReplay: @escaping (ConversationTurn, Bool) -> Void,
        onBeginFix: @escaping (ConversationTurn) -> Void,
        onCancelFix: @escaping () -> Void,
        onSaveFix: @escaping () -> Void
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
        self.replayingTurnId = replayingTurnId
        self.replayingSlow = replayingSlow
        self._editingTurnId = editingTurnId
        self._editDraft = editDraft
        self.isSavingFix = isSavingFix
        self._isFixFocused = isFixFocused
        self.onOpenProfile = onOpenProfile
        self.onChangePartnerLanguage = onChangePartnerLanguage
        self.onToggleLiveMute = onToggleLiveMute
        self.onInterruptLive = onInterruptLive
        self.onReplay = onReplay
        self.onBeginFix = onBeginFix
        self.onCancelFix = onCancelFix
        self.onSaveFix = onSaveFix
    }

    private var accentText: Color { KhuuTheme.accentText(for: lang, colorScheme) }
    private var accentFill: Color { KhuuTheme.accentFill(for: lang, colorScheme) }

    // MARK: - Adaptive header tiers

    /// Header density tiers, tried in order by `ViewThatFits` until one fits the pane width.
    /// Mirrors the web strip (`PartnerStatusActions.tsx` / `PartnerPane.tsx`): labels collapse to
    /// icons first (web hides Slow/Fix text below `sm`), then the EN/ET switch yields to the
    /// history stepper. All strings stay in `PaneCopy`; collapsed controls keep accessibility labels.
    fileprivate enum HeaderTier: CaseIterable {
        case full
        case iconSecondary
        case iconAll
        case minimal

        var showsSlowLabel: Bool { self == .full }
        var showsFixLabel: Bool { self == .full }
        var showsListenLabel: Bool { self == .full || self == .iconSecondary }
        var stepperButtonWidth: CGFloat { self == .full ? 34 : 30 }
        var rowSpacing: CGFloat { self == .full ? 8 : 6 }
        var actionSpacing: CGFloat { self == .full ? 6 : 4 }
        /// Web: `showHistoryStepper ? 'hidden sm:inline-flex'` for the EN/ET switch.
        var yieldsLanguageToggleToStepper: Bool { self == .minimal }
    }

    /// Shared stepper caption, e.g. `3/12`. Kept free of spaces so it is a single unbreakable token.
    public static func positionLabel(turnCount: Int, selectedIndexFromEnd: Int) -> String {
        guard turnCount > 0 else { return "" }
        let clampedOffset = max(0, min(turnCount - 1, selectedIndexFromEnd))
        return "\(turnCount - clampedOffset)/\(turnCount)"
    }

    private var displayPositionLabel: String {
        Self.positionLabel(turnCount: turns.count, selectedIndexFromEnd: selectedIndexFromEnd)
    }

    private var isStepperShown: Bool {
        turns.count > 1 && !isAutoLiveActive && !isManualTranslating
    }

    public var body: some View {
        ViewThatFits(in: .horizontal) {
            headerRow(.full)
            headerRow(.iconSecondary)
            headerRow(.iconAll)
            headerRow(.minimal)
        }
        .frame(minHeight: 40)
    }

    private func headerRow(_ tier: HeaderTier) -> some View {
        HStack(spacing: tier.rowSpacing) {
            profileButton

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

            // Controls keep their ideal width; the profile pill is the only flexible element.
            rightStatusOrActions(tier)
                .layoutPriority(1)
        }
    }

    /// PWA-parity compact EN / ET segmented pill (`bg-white dark:bg-slate-900 border-blue-200 dark:border-slate-700`).
    private var partnerLanguageSegmentedControl: some View {
        HStack(spacing: 2) {
            ForEach([PartnerLanguage.en, PartnerLanguage.et], id: \.self) { option in
                let selected = partnerLanguage == option
                Button {
                    onChangePartnerLanguage(option)
                } label: {
                    Text(option == .en ? "EN" : "ET")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(
                            selected
                                ? Color.white
                                : KhuuTheme.secondaryText(colorScheme)
                        )
                        .padding(.horizontal, 9)
                        .frame(height: 26)
                        .background(
                            selected
                                ? (colorScheme == .dark ? Tw.blue600 : Tw.blue700)
                                : Color.clear,
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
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
        .accessibilityLabel("Partner Language")
    }

    private var profileButton: some View {
        Button(action: onOpenProfile) {
            HStack(spacing: 5) {
                Text(speakerName)
                    .font(.subheadline.weight(.bold))
                    .truncatingLabel(minimumScale: 0.8)
                if lang == .th || hSizeClass == .regular {
                    Text("·")
                        .foregroundStyle(accentText.opacity(0.65))
                        .atomicLabel()
                    Text(speakerGender.shortLabel(for: lang))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(accentText.opacity(0.8))
                        .truncatingLabel(minimumScale: 0.8)
                }
                Image(systemName: "slider.horizontal.3")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(accentText.opacity(0.7))
            }
            .foregroundStyle(accentText)
            .padding(.horizontal, 8)
            // Thai stacked vowels/tone marks need real vertical room inside the button.
            .padding(.vertical, 2)
            .frame(minHeight: 38)
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.profileAria)
    }

    @ViewBuilder
    private func rightStatusOrActions(_ tier: HeaderTier) -> some View {
        if isManualActiveForThisPane && liveState == .speaking {
            HStack(spacing: 6) {
                if isVoiceDetected {
                    PulsingDot(color: Tw.emerald500, size: 7)
                } else {
                    Circle().fill(Tw.rose500).frame(width: 7, height: 7)
                }
                Text("\(formatElapsed(recordingElapsedSeconds)) · \(isVoiceDetected ? copy.voiceLocked : copy.listeningTimer)")
                    .font(.caption.monospacedDigit().weight(.bold))
                    .foregroundStyle(isVoiceDetected ? Tw.emerald600 : Tw.rose600)
                    .thaiText(lineSpacing: 2)
                    .atomicLabel()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background((isVoiceDetected ? Tw.emerald500 : Tw.rose500).opacity(0.12), in: Capsule())
        } else if isManualActiveForThisPane && isManualTranslating {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text(copy.translating)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiText(lineSpacing: 2)
                    .atomicLabel()
            }
        } else if isManualActiveForThisPane && (liveState == .connecting || liveState == .reconnecting) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini).tint(Tw.amber600)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Tw.amber600)
                    .thaiText(lineSpacing: 2)
                    .atomicLabel()
            }
        } else if isManualBusyElsewhere {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.rose500, size: 7)
                Text(copy.partnerSpeaking(partnerName))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiText(lineSpacing: 2)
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
                    let canFix = !PaneTurnText.isTargetSide(of: turn, for: lang) && !isSpokenPlaceholder(turn.originalText)

                    if hasContent {
                        let isReplaying = replayingTurnId == turn.id
                        let listenActive = isReplaying && !replayingSlow
                        let slowActive = isReplaying && replayingSlow

                        actionChip(
                            active: listenActive,
                            prominent: true,
                            showsLabel: tier.showsListenLabel,
                            label: copy.listen,
                            ariaLabel: copy.listenAria,
                            symbol: listenActive ? "speaker.wave.3.fill" : "speaker.wave.2.fill",
                            isBusy: listenActive
                        ) {
                            onReplay(turn, false)
                        }

                        actionChip(
                            active: slowActive,
                            prominent: false,
                            showsLabel: tier.showsSlowLabel,
                            label: copy.slow,
                            ariaLabel: copy.slowAria,
                            symbol: "tortoise.fill",
                            isBusy: slowActive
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
                            isBusy: false
                        ) {
                            onBeginFix(turn)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var autoLiveChip: some View {
        if liveState == .connecting || liveState == .reconnecting {
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini).tint(colorScheme == .dark ? Tw.amber400 : Tw.amber600)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colorScheme == .dark ? Tw.amber400 : Tw.amber600)
                    .atomicLabel()
            }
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
                .frame(minHeight: 34)
                .background(
                    colorScheme == .dark ? Tw.amber950.opacity(0.55) : Tw.amber200.opacity(0.5),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            }
            .buttonStyle(.plain)
        } else if isPlayingLiveAudio && livePreview?.targetLang == lang {
            Button(action: onInterruptLive) {
                HStack(spacing: 5) {
                    Image(systemName: "speaker.wave.2.fill")
                        .font(.caption2.weight(.semibold))
                    Text(copy.speakingTranslation)
                        .font(.caption.weight(.semibold))
                        .atomicLabel()
                }
                .foregroundStyle(colorScheme == .dark ? Tw.emerald400 : Tw.emerald600)
                .frame(minHeight: 34)
            }
            .buttonStyle(.plain)
        } else if livePreview?.sourceLang == lang {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.emerald500, size: 7)
                Text(isVoiceDetected ? copy.voiceLocked : copy.liveLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colorScheme == .dark ? Tw.emerald400 : Tw.emerald600)
                    .atomicLabel()
            }
        } else if livePreview?.targetLang == lang {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.emerald500, size: 7)
                Text(copy.translating)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colorScheme == .dark ? Tw.emerald400 : Tw.emerald600)
                    .atomicLabel()
            }
        } else {
            HStack(spacing: 6) {
                Circle()
                    .fill(isVoiceDetected ? Tw.emerald500 : Tw.emerald500.opacity(0.65))
                    .frame(width: 7, height: 7)
                Text(isVoiceDetected ? copy.voiceLocked : copy.liveLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(colorScheme == .dark ? Tw.emerald400 : Tw.emerald600)
                    .atomicLabel()
            }
        }
    }

    /// One header action (Listen / Slow / Fix). The title is atomic (never wraps, hyphenates, or
    /// splits Thai marks); when the tier drops the title the control collapses to an icon button
    /// that keeps `ariaLabel` for VoiceOver.
    private func actionChip(
        active: Bool,
        prominent: Bool,
        showsLabel: Bool,
        label: String,
        ariaLabel: String,
        symbol: String,
        isBusy: Bool,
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
            .frame(minWidth: showsLabel ? 0 : 38, minHeight: 38)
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
    }

    private func historyStepper(_ tier: HeaderTier) -> some View {
        HStack(spacing: 0) {
            Button {
                selectedIndexFromEnd = min(turns.count - 1, selectedIndexFromEnd + 1)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.caption.weight(.bold))
                    .frame(width: tier.stepperButtonWidth, height: 38)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(selectedIndexFromEnd >= turns.count - 1)
            .accessibilityLabel(copy.prevTurnAria)

            // `n/total` must stay on one line in both the upright and the 180°-rotated pane.
            Text(displayPositionLabel)
                .font(.caption2.monospacedDigit().weight(.semibold))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .atomicLabel()
                .padding(.horizontal, 2)

            Button {
                selectedIndexFromEnd = max(0, selectedIndexFromEnd - 1)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
                    .frame(width: tier.stepperButtonWidth, height: 38)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(selectedIndexFromEnd <= 0)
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

    private func isSpokenPlaceholder(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed == "(Spoken turn)" || trimmed == "(พูด)"
    }

    private func formatElapsed(_ sec: Int) -> String {
        String(format: "%d:%02d", sec / 60, sec % 60)
    }
}
