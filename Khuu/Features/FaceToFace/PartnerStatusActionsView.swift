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

    private var displayPositionLabel: String {
        guard !turns.isEmpty else { return "" }
        let clampedOffset = max(0, min(turns.count - 1, selectedIndexFromEnd))
        return "\(turns.count - clampedOffset)/\(turns.count)"
    }

    private var isStepperShown: Bool {
        turns.count > 1 && !isAutoLiveActive && !isManualTranslating
    }

    public var body: some View {
        HStack(spacing: 8) {
            Button(action: onOpenProfile) {
                HStack(spacing: 6) {
                    Text(speakerName)
                        .font(.subheadline.weight(.bold))
                        .lineLimit(1)
                    Text("·")
                        .foregroundStyle(.secondary)
                    Text(speakerGender.shortLabel(for: lang))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                }
                .foregroundStyle(accentText)
                .padding(.horizontal, 12)
                .frame(minHeight: 38)
                .background(
                    accentFill.opacity(colorScheme == .dark ? 0.18 : 0.10),
                    in: Capsule()
                )
                .overlay(
                    Capsule().stroke(accentFill.opacity(0.24), lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.profileAria)

            if lang != .th && !(hSizeClass == .compact && isStepperShown) {
                Picker("Partner Language", selection: Binding(
                    get: { partnerLanguage },
                    set: { onChangePartnerLanguage($0) }
                )) {
                    Text("EN").tag(PartnerLanguage.en)
                    Text("ET").tag(PartnerLanguage.et)
                }
                .pickerStyle(.segmented)
                .frame(width: 84)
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

            rightStatusOrActions
        }
        .frame(minHeight: 40)
    }

    @ViewBuilder
    private var rightStatusOrActions: some View {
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
            }
        } else if isManualActiveForThisPane && (liveState == .connecting || liveState == .reconnecting) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini).tint(Tw.amber600)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Tw.amber600)
                    .thaiText(lineSpacing: 2)
            }
        } else if isManualBusyElsewhere {
            HStack(spacing: 6) {
                PulsingDot(color: Tw.rose500, size: 7)
                Text(copy.partnerSpeaking(partnerName))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .lineLimit(1)
                    .thaiText(lineSpacing: 2)
            }
        } else if isAutoLiveActive {
            autoLiveChip
        } else {
            HStack(spacing: 6) {
                if isStepperShown {
                    historyStepper
                }

                if let turn = displayedTurn, livePreview == nil, editingTurnId != turn.id {
                    let hasContent = !turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    let canFix = turn.sourceLang == lang && !isSpokenPlaceholder(turn.originalText)

                    if hasContent {
                        let isReplaying = replayingTurnId == turn.id
                        Button {
                            onReplay(turn, false)
                        } label: {
                            HStack(spacing: 5) {
                                if isReplaying && !replayingSlow {
                                    ProgressView().controlSize(.mini).tint(accentText)
                                } else {
                                    Image(systemName: isReplaying && !replayingSlow ? "speaker.wave.3.fill" : "speaker.wave.2.fill")
                                        .font(.caption.weight(.semibold))
                                }
                                Text(copy.listen)
                                    .font(.caption.weight(.bold))
                            }
                            .foregroundStyle(isReplaying && !replayingSlow ? accentText : KhuuTheme.primaryText(colorScheme))
                            .padding(.horizontal, 11)
                            .frame(minHeight: 38)
                            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(isReplaying && !replayingSlow ? accentFill.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.listenAria)

                        Button {
                            onReplay(turn, true)
                        } label: {
                            HStack(spacing: 4) {
                                if isReplaying && replayingSlow {
                                    ProgressView().controlSize(.mini).tint(accentText)
                                }
                                Text(copy.slow)
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(isReplaying && replayingSlow ? accentText : KhuuTheme.secondaryText(colorScheme))
                            .padding(.horizontal, 10)
                            .frame(minHeight: 38)
                            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(isReplaying && replayingSlow ? accentFill.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.slowAria)
                    }

                    if canFix {
                        Button {
                            onBeginFix(turn)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "pencil")
                                    .font(.caption2.weight(.bold))
                                Text(copy.fixWord)
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                            .padding(.horizontal, 10)
                            .frame(minHeight: 38)
                            .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.fixAria)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var autoLiveChip: some View {
        if liveState == .connecting || liveState == .reconnecting {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini).tint(Tw.amber600)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Tw.amber600)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Tw.amber500.opacity(0.14), in: Capsule())
        } else if isMicMuted {
            Button(action: onToggleLiveMute) {
                HStack(spacing: 5) {
                    Image(systemName: "mic.slash.fill")
                        .font(.caption2.weight(.bold))
                    Text(copy.pausedResume)
                        .font(.caption.weight(.bold))
                }
                .foregroundStyle(Tw.amber600)
                .padding(.horizontal, 10)
                .frame(minHeight: 36)
                .background(Tw.amber500.opacity(0.15), in: Capsule())
            }
            .buttonStyle(.plain)
        } else if isPlayingLiveAudio && livePreview?.targetLang == lang {
            Button(action: onInterruptLive) {
                HStack(spacing: 5) {
                    Image(systemName: "speaker.wave.2.fill")
                        .font(.caption2.weight(.bold))
                    Text(copy.speakingTranslation)
                        .font(.caption.weight(.bold))
                }
                .foregroundStyle(Tw.emerald600)
                .padding(.horizontal, 10)
                .frame(minHeight: 36)
                .background(Tw.emerald500.opacity(0.14), in: Capsule())
            }
            .buttonStyle(.plain)
        } else if livePreview?.sourceLang == lang {
            HStack(spacing: 5) {
                PulsingDot(color: isVoiceDetected ? Tw.emerald500 : accentFill, size: 7)
                Text(isVoiceDetected ? copy.voiceLocked : copy.hearingYou)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(accentText)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(accentFill.opacity(0.12), in: Capsule())
        } else {
            HStack(spacing: 5) {
                Circle().fill(Tw.emerald500).frame(width: 6, height: 6)
                Text(copy.liveLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Tw.emerald600)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Tw.emerald500.opacity(0.10), in: Capsule())
        }
    }

    private var historyStepper: some View {
        HStack(spacing: 0) {
            Button {
                selectedIndexFromEnd = min(turns.count - 1, selectedIndexFromEnd + 1)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.caption.weight(.bold))
                    .frame(width: 36, height: 38)
            }
            .disabled(selectedIndexFromEnd >= turns.count - 1)
            .accessibilityLabel(copy.prevTurnAria)

            Text(displayPositionLabel)
                .font(.caption2.monospacedDigit().weight(.semibold))
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .padding(.horizontal, 2)

            Button {
                selectedIndexFromEnd = max(0, selectedIndexFromEnd - 1)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
                    .frame(width: 36, height: 38)
            }
            .disabled(selectedIndexFromEnd <= 0)
            .accessibilityLabel(copy.nextTurnAria)
        }
        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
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
