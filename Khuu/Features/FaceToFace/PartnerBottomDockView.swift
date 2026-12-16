import SwiftUI

/// Bottom dock for one F2F pane: pinned HealthBanner (bottom pane), PTT/hold-to-talk mic bar, Auto Live status bar, and text composer.
public struct PartnerBottomDockView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let lang: LanguageCode
    public let copy: PaneCopy
    public let isBottomPane: Bool
    public let containerHeight: CGFloat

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
    public let isSendingText: Bool
    public let audioLevel: Double
    public let activeHealthBanner: LiveHealthEvent?

    @Binding public var showComposer: Bool
    @Binding public var draftText: String
    @FocusState.Binding public var isComposerFocused: Bool

    public let onManualTap: () -> Void
    public let onManualPressStart: () -> Void
    public let onManualPressEnd: () -> Void
    public let onCancelManual: () -> Void
    public let onToggleLiveMute: () -> Void
    public let onInterruptLive: () -> Void
    public let onCommitLiveTurn: () -> Void
    public let onSendText: (String) -> Void
    public let onDismissHealth: () -> Void
    public let onSwitchToPtt: () -> Void

    @State private var pressStartTime: Date? = nil
    @State private var holdTriggered: Bool = false
    @State private var startedDuringThisPress: Bool = false
    @State private var showReadyFlash: Bool = false

    public init(
        lang: LanguageCode,
        copy: PaneCopy,
        isBottomPane: Bool,
        containerHeight: CGFloat,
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
        isSendingText: Bool,
        audioLevel: Double,
        activeHealthBanner: LiveHealthEvent?,
        showComposer: Binding<Bool>,
        draftText: Binding<String>,
        isComposerFocused: FocusState<Bool>.Binding,
        onManualTap: @escaping () -> Void,
        onManualPressStart: @escaping () -> Void,
        onManualPressEnd: @escaping () -> Void,
        onCancelManual: @escaping () -> Void,
        onToggleLiveMute: @escaping () -> Void,
        onInterruptLive: @escaping () -> Void,
        onCommitLiveTurn: @escaping () -> Void,
        onSendText: @escaping (String) -> Void,
        onDismissHealth: @escaping () -> Void,
        onSwitchToPtt: @escaping () -> Void
    ) {
        self.lang = lang
        self.copy = copy
        self.isBottomPane = isBottomPane
        self.containerHeight = containerHeight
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
        self.isSendingText = isSendingText
        self.audioLevel = audioLevel
        self.activeHealthBanner = activeHealthBanner
        self._showComposer = showComposer
        self._draftText = draftText
        self._isComposerFocused = isComposerFocused
        self.onManualTap = onManualTap
        self.onManualPressStart = onManualPressStart
        self.onManualPressEnd = onManualPressEnd
        self.onCancelManual = onCancelManual
        self.onToggleLiveMute = onToggleLiveMute
        self.onInterruptLive = onInterruptLive
        self.onCommitLiveTurn = onCommitLiveTurn
        self.onSendText = onSendText
        self.onDismissHealth = onDismissHealth
        self.onSwitchToPtt = onSwitchToPtt
    }

    private var accentFill: Color { KhuuTheme.accentFill(for: lang, colorScheme) }
    private var barHeight: CGFloat {
        if containerHeight >= 920 || hSizeClass == .regular { return 64 }
        return 52
    }

    public var body: some View {
        VStack(spacing: 8) {
            if isBottomPane, !showComposer, let banner = activeHealthBanner {
                HealthBannerView(
                    event: banner,
                    copy: copy,
                    onSwitchToPtt: onSwitchToPtt,
                    onDismiss: onDismissHealth
                )
            }

            if isAutoLiveActive {
                autoLiveBar
            } else if showComposer {
                textComposerBar
            } else {
                manualMicRow
            }
        }
        .onChange(of: liveState) { oldVal, newVal in
            if oldVal == .speaking && newVal == .listening && isAutoLiveActive && !reduceMotion {
                showReadyFlash = true
                Task {
                    try? await Task.sleep(for: .milliseconds(750))
                    showReadyFlash = false
                }
            }
        }
    }

    // MARK: - Auto Live Dock Bar

    @ViewBuilder
    private var autoLiveBar: some View {
        if liveState == .connecting || liveState == .reconnecting {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small).tint(Tw.amber600)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(Tw.amber600)
                    .thaiText(lineSpacing: 3)
                    .truncatingLabel(minimumScale: 0.75)
                    .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
            }
            .frame(maxWidth: .infinity)
            .frame(height: barHeight)
            .background(Tw.amber500.opacity(0.12), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Tw.amber500.opacity(0.35), lineWidth: 1))
        } else if isMicMuted {
            Button(action: onToggleLiveMute) {
                HStack(spacing: 8) {
                    Image(systemName: "mic.slash.fill").font(.subheadline.weight(.bold))
                    Text(copy.pausedResume).font(.subheadline.weight(.bold)).thaiText(lineSpacing: 3)
                    .truncatingLabel(minimumScale: 0.75)
                    .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                }
                .foregroundStyle(Tw.amber600)
                .frame(maxWidth: .infinity)
                .frame(height: barHeight)
                .background(Tw.amber500.opacity(0.14), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Tw.amber500.opacity(0.35), lineWidth: 1))
            }
            .buttonStyle(.plain)
        } else if isPlayingLiveAudio {
            Button(action: onInterruptLive) {
                HStack(spacing: 8) {
                    Image(systemName: "hand.raised.fill").font(.subheadline.weight(.bold))
                    Text(copy.replyNow).font(.subheadline.weight(.bold)).thaiText(lineSpacing: 3)
                    .truncatingLabel(minimumScale: 0.75)
                    .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: barHeight)
                .background(Tw.emerald600, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            .buttonStyle(.plain)
        } else {
            let idleBg = colorScheme == .dark ? Color(hex: 0x0F241F) : Tw.emerald50
            let idleBorder = showReadyFlash
                ? Tw.emerald400
                : (colorScheme == .dark ? Tw.emerald800 : Tw.emerald300)
            let idleText = colorScheme == .dark ? Tw.emerald200 : Tw.emerald900

            Button(action: onCommitLiveTurn) {
                HStack(spacing: 10) {
                    AudioBarsView(
                        level: audioLevel,
                        color: colorScheme == .dark ? Tw.emerald300 : Tw.emerald600,
                        active: true,
                        voiceDetected: isVoiceDetected,
                        barHeight: 16
                    )
                    Text(liveState == .speaking ? copy.translateNow : copy.autoListening)
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(idleText)
                        .thaiText(lineSpacing: 3)
                        .truncatingLabel(minimumScale: 0.75)
                        .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                }
                .frame(maxWidth: .infinity)
                .frame(height: barHeight)
                .background(idleBg, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(idleBorder, lineWidth: showReadyFlash ? 2.5 : 1)
                )
            }
            .buttonStyle(.plain)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: showReadyFlash)
        }
    }

    // MARK: - Manual Mic + Keyboard Row

    private var manualMicRow: some View {
        let isRecordingHere = isManualActiveForThisPane && liveState == .speaking
        let isConnectingHere = isManualActiveForThisPane && (liveState == .connecting || liveState == .reconnecting)
        let isLiveSpeakingHere = isManualActiveForThisPane && isPlayingLiveAudio

        return HStack(spacing: 10) {
            if isRecordingHere {
                Button(action: onCancelManual) {
                    Image(systemName: "xmark")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 48, height: barHeight)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.cancelRecAria)
            }

            // Hold-to-talk / Tap-to-speak mic bar (VoiceOver accessible via accessibilityAction)
            let micBg: Color = {
                if isRecordingHere { return Tw.rose600 }
                if isLiveSpeakingHere { return Tw.emerald600 }
                if isConnectingHere { return Tw.amber600 }
                return accentFill
            }()

            let ringColor: Color = {
                if isRecordingHere { return Tw.rose300 }
                if isYourTurn { return lang == .th ? Tw.teal300 : Tw.blue300 }
                return .clear
            }()

            ZStack {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(micBg)
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(ringColor, lineWidth: (isRecordingHere || isYourTurn) ? 2 : 0)

                HStack(spacing: 9) {
                    if isManualTranslating || isConnectingHere {
                        ProgressView().controlSize(.small).tint(.white)
                        Text(isConnectingHere ? copy.connecting : copy.translating)
                            .font(.body.weight(.bold))
                            .foregroundStyle(.white)
                            .thaiText(lineSpacing: 3)
                            .truncatingLabel(minimumScale: 0.75)
                            .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                    } else if isRecordingHere {
                        AudioBarsView(level: audioLevel, color: .white, active: true, voiceDetected: isVoiceDetected, barHeight: 16)
                        Text(holdTriggered ? copy.finishTranslate : copy.doneTranslate)
                            .font(.body.weight(.bold))
                            .foregroundStyle(.white)
                            .thaiText(lineSpacing: 3)
                            .truncatingLabel(minimumScale: 0.75)
                            .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                    } else if isLiveSpeakingHere {
                        Image(systemName: "hand.raised.fill")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.white)
                        Text(copy.replyNow)
                            .font(.body.weight(.bold))
                            .foregroundStyle(.white)
                            .thaiText(lineSpacing: 3)
                            .truncatingLabel(minimumScale: 0.75)
                            .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                    } else {
                        Image(systemName: "mic.fill")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(.white)
                        Text(isYourTurn ? copy.yourTurnReply : copy.tapToSpeak)
                            .font(.body.weight(.bold))
                            .foregroundStyle(.white)
                            .thaiText(lineSpacing: 3)
                            .truncatingLabel(minimumScale: 0.75)
                            .padding(.vertical, 2) // Thai stacked vowels / tone marks need headroom
                    }
                }
                .padding(.horizontal, 14)
            }
            .frame(maxWidth: .infinity)
            .frame(height: barHeight)
            .opacity((isManualBusyElsewhere || isManualTranslating) ? 0.45 : 1.0)
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard !isManualBusyElsewhere && !isManualTranslating else { return }
                        if pressStartTime == nil {
                            pressStartTime = Date()
                            holdTriggered = false
                            if isLiveSpeakingHere {
                                onInterruptLive()
                                startedDuringThisPress = true
                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                onManualPressStart()
                            } else if !isManualActiveForThisPane {
                                startedDuringThisPress = true
                                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                onManualPressStart()
                            } else {
                                startedDuringThisPress = false
                            }
                        } else if startedDuringThisPress, !holdTriggered, let t0 = pressStartTime,
                                  Date().timeIntervalSince(t0) >= 0.35 {
                            holdTriggered = true
                        }
                    }
                    .onEnded { _ in
                        defer {
                            pressStartTime = nil
                            holdTriggered = false
                            startedDuringThisPress = false
                        }
                        guard !isManualBusyElsewhere && !isManualTranslating else { return }
                        if startedDuringThisPress {
                            if let t0 = pressStartTime, Date().timeIntervalSince(t0) >= 0.35 {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onManualPressEnd()
                            }
                        } else if isRecordingHere {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onManualTap()
                        }
                    }
            )
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(isRecordingHere ? copy.doneTranslate : (isYourTurn ? copy.yourTurnReply : copy.tapToSpeak))
            .accessibilityAction {
                guard !isManualBusyElsewhere && !isManualTranslating else { return }
                if isRecordingHere {
                    onManualTap()
                } else {
                    onManualPressStart()
                }
            }

            if !isRecordingHere {
                Button {
                    showComposer = true
                    isComposerFocused = true
                } label: {
                    Image(systemName: "keyboard")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 48, height: barHeight)
                        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
                .disabled(isManualBusyElsewhere || isManualTranslating)
                .accessibilityLabel(copy.openKeyboardAria)
            }
        }
    }

    // MARK: - Text Composer

    private var textComposerBar: some View {
        HStack(spacing: 8) {
            Button {
                showComposer = false
                isComposerFocused = false
            } label: {
                Image(systemName: "mic.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(accentFill)
                    .frame(width: 46, height: 48)
                    .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.closeKeyboardAria)

            TextField(copy.typePlaceholder, text: $draftText)
                .font(.body)
                .focused($isComposerFocused)
                .submitLabel(.send)
                .onSubmit { sendDraft() }
                .padding(.horizontal, 14)
                .frame(height: 48)
                .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(isComposerFocused ? accentFill : Tw.slate300, lineWidth: isComposerFocused ? 1.5 : 1)
                )
                .accessibilityLabel(copy.typeAria)

            Button(action: sendDraft) {
                Group {
                    if isSendingText {
                        ProgressView().controlSize(.mini).tint(.white)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.subheadline.weight(.bold))
                    }
                }
                .foregroundStyle(.white)
                .frame(width: 48, height: 48)
                .background(accentFill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSendingText)
            .accessibilityLabel(copy.sendAria)
        }
    }

    private func sendDraft() {
        let clean = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !isSendingText else { return }
        draftText = ""
        onSendText(clean)
    }
}
