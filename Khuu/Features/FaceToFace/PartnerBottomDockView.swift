import KhuuCore
import SwiftUI

/// Pure resolution of a push-to-talk drag gesture release or system cancellation.
/// A normal `DragGesture.onEnded` can submit; a `@GestureState` reset or lifecycle
/// resign with `endedNormally == false` must cancel and never submit.
enum PTTGestureOutcome: Sendable, Equatable {
    case finishHold
    case tapLatch
    case secondTap
    case cancel
    case ignore

    static func resolve(
        startedDuringThisPress: Bool,
        holdTriggered: Bool,
        endedNormally: Bool,
        dragCanceled: Bool,
        isLatchedActive: Bool
    ) -> PTTGestureOutcome {
        if dragCanceled { return .cancel }
        if startedDuringThisPress {
            guard endedNormally else { return .cancel }
            return holdTriggered ? .finishHold : .tapLatch
        }
        guard endedNormally, isLatchedActive else { return .ignore }
        return .secondTap
    }
}

/// Bottom dock for one F2F pane: pinned HealthBanner (bottom pane), PTT/hold-to-talk mic bar, Auto Live status bar, and text composer.
public struct PartnerBottomDockView: View {
    private struct MicPresentation: Sendable {
        let isRecordingHere: Bool
        let isConnectingHere: Bool
        let isLiveSpeakingHere: Bool
        let isDisabled: Bool
        let label: String
        let value: String
        let hint: String
    }

    private static let largeBarMinContainerHeight: CGFloat = 820
    private static let largeBarHeight: CGFloat = 64
    private static let compactBarHeight: CGFloat = 52
    private static let readyFlashDuration: Duration = .milliseconds(750)
    private static let holdThresholdDuration: Duration = .milliseconds(350)

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    public let lang: LanguageCode
    public let copy: PaneCopy
    public let isBottomPane: Bool
    public let containerHeight: CGFloat

    public let isAutoLiveActive: Bool
    public let liveState: LiveStreamState
    public let isPlayingLiveAudio: Bool
    public let activePlaybackTargetLang: LanguageCode?
    public let isManualActiveForThisPane: Bool
    public let isManualBusyElsewhere: Bool
    public let isManualTranslating: Bool
    public let isYourTurn: Bool
    public let recordingElapsedSeconds: Int
    public let isMicMuted: Bool
    public let isVoiceDetected: Bool
    public let isSendingText: Bool
    public let audioLevel: Double
    public let audioMeterVM: ConversationViewModel?
    public let audioMeter: AudioMeterStore?
    public let activeHealthBanner: LiveHealthEvent?

    @Binding public var showComposer: Bool
    @Binding public var draftText: String
    @FocusState.Binding public var isComposerFocused: Bool
    public let onNeedsUprightEditing: () -> Void

    public let onManualTap: () -> Void
    public let onManualPressStart: () -> Void
    public let onManualPressEnd: () -> Void
    public let onCancelManual: () -> Void
    public let onToggleLiveMute: () -> Void
    public let onInterruptLive: () -> Void
    public let onCommitLiveTurn: () -> Void
    public let onSendText: (String, @escaping (Bool) -> Void) -> Void
    public let onDismissHealth: () -> Void
    public let onSwitchToPtt: () -> Void

    @GestureState private var isPressingMic: Bool = false
    @State private var holdTriggered: Bool = false
    @State private var startedDuringThisPress: Bool = false
    @State private var endedNormally: Bool = false
    @State private var holdTimerTask: Task<Void, Never>?
    @State private var showReadyFlash: Bool = false
    @State private var readyFlashTask: Task<Void, Never>?

    public init(
        lang: LanguageCode,
        copy: PaneCopy,
        isBottomPane: Bool,
        containerHeight: CGFloat,
        isAutoLiveActive: Bool,
        liveState: LiveStreamState,
        isPlayingLiveAudio: Bool,
        activePlaybackTargetLang: LanguageCode? = nil,
        isManualActiveForThisPane: Bool,
        isManualBusyElsewhere: Bool,
        isManualTranslating: Bool,
        isYourTurn: Bool,
        recordingElapsedSeconds: Int,
        isMicMuted: Bool,
        isVoiceDetected: Bool,
        isSendingText: Bool,
        audioLevel: Double = 0,
        audioMeterVM: ConversationViewModel? = nil,
        audioMeter: AudioMeterStore? = nil,
        activeHealthBanner: LiveHealthEvent?,
        showComposer: Binding<Bool>,
        draftText: Binding<String>,
        isComposerFocused: FocusState<Bool>.Binding,
        onNeedsUprightEditing: @escaping () -> Void = {},
        onManualTap: @escaping () -> Void,
        onManualPressStart: @escaping () -> Void,
        onManualPressEnd: @escaping () -> Void,
        onCancelManual: @escaping () -> Void,
        onToggleLiveMute: @escaping () -> Void,
        onInterruptLive: @escaping () -> Void,
        onCommitLiveTurn: @escaping () -> Void,
        onSendText: @escaping (String, @escaping (Bool) -> Void) -> Void,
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
        self.activePlaybackTargetLang = activePlaybackTargetLang
        self.isManualActiveForThisPane = isManualActiveForThisPane
        self.isManualBusyElsewhere = isManualBusyElsewhere
        self.isManualTranslating = isManualTranslating
        self.isYourTurn = isYourTurn
        self.recordingElapsedSeconds = recordingElapsedSeconds
        self.isMicMuted = isMicMuted
        self.isVoiceDetected = isVoiceDetected
        self.isSendingText = isSendingText
        self.audioLevel = audioLevel
        self.audioMeterVM = audioMeterVM
        self.audioMeter = audioMeter ?? audioMeterVM?.audioMeter
        self.activeHealthBanner = activeHealthBanner
        self._showComposer = showComposer
        self._draftText = draftText
        self._isComposerFocused = isComposerFocused
        self.onNeedsUprightEditing = onNeedsUprightEditing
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
        if containerHeight >= Self.largeBarMinContainerHeight || hSizeClass == .regular {
            return Self.largeBarHeight
        }
        return Self.compactBarHeight
    }

    private var isAwaitingConnection: Bool {
        liveState == .connecting || liveState == .reconnecting
    }

    private var isActivePlaybackInThisPane: Bool {
        KhuuAccessibility.isActivePlaybackInPane(
            isPlayingLiveAudio: isPlayingLiveAudio,
            activePlaybackTargetLang: activePlaybackTargetLang,
            paneLang: lang
        )
    }

    @ViewBuilder
    private func meterBars(color: Color, active: Bool) -> some View {
        if let meter = audioMeter {
            AudioMeterBarsLeaf(meter: meter, color: color, active: active, barHeight: 16)
        } else if let vm = audioMeterVM {
            LiveAudioBarsView(vm: vm, color: color, active: active, barHeight: 16)
        } else {
            AudioBarsView(level: audioLevel, color: color, active: active, voiceDetected: isVoiceDetected, barHeight: 16)
        }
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
            guard oldVal == .speaking,
                  newVal == .listening,
                  isAutoLiveActive,
                  !reduceMotion,
                  !showReadyFlash,
                  readyFlashTask == nil else { return }
            readyFlashTask = Task { @MainActor in
                // Defer the @State flash mutations out of the SwiftUI update pass so rapid
                // liveState transitions can never mutate state multiple times per frame.
                await Task.yield()
                guard !Task.isCancelled else { return }
                showReadyFlash = true
                try? await Task.sleep(for: Self.readyFlashDuration)
                guard !Task.isCancelled else { return }
                showReadyFlash = false
                readyFlashTask = nil
            }
        }
        .onChange(of: isPressingMic) { wasPressing, nowPressing in
            if wasPressing && !nowPressing {
                // @GestureState resets on both normal release and system cancellation.
                // Normal release is resolved synchronously in DragGesture.onEnded.
                if !endedNormally {
                    resolveMicPress(endedNormally: false)
                }
                endedNormally = false
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            guard newPhase != .active else { return }
            cancelActivePressOnResign()
            if newPhase == .background,
               isManualActiveForThisPane,
               liveState == .speaking {
                // Tap-latched manual recordings must cancel cleanly when the app
                // backgrounds instead of ticking on for the 60 s cap.
                resetHoldGesture()
                onCancelManual()
            }
        }
        .onDisappear {
            endedNormally = false
            resetHoldGesture()
            readyFlashTask?.cancel()
            readyFlashTask = nil
            showReadyFlash = false
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    // MARK: - Auto Live Dock Bar

    @ViewBuilder
    private var autoLiveBar: some View {
        if isAwaitingConnection {
            autoLiveConnectingBar
        } else if isMicMuted {
            autoLiveMutedBar
        } else if isPlayingLiveAudio {
            autoLivePlaybackBar
        } else {
            autoLiveIdleBar
        }
    }

    private var autoLiveConnectingBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small).tint(KhuuTheme.warningText(colorScheme))
                    .accessibilityHidden(true)
                Text(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(colorScheme == .dark ? Tw.amber300 : Tw.amber800)
                    .thaiText(for: lang, lineSpacing: 3, relativeTo: .subheadline)
                    .truncatingLabel(minimumScale: 0.75)
                    .padding(.vertical, 2)
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: barHeight)
            .background(Tw.amber500.opacity(0.12), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Tw.amber500.opacity(0.35), lineWidth: 1))
            .accessibilityElement(children: .combine)
            .accessibilityLabel(liveState == .reconnecting ? copy.reconnecting : copy.connecting)
            .accessibilityAddTraits(.updatesFrequently)

            Button(action: onSwitchToPtt) {
                cancelBarIcon
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.cancelTitle)
            .accessibilityHint(copy.a11yCancelLiveHint)
        }
    }

    private var autoLiveMutedBar: some View {
        Button(action: onToggleLiveMute) {
            HStack(spacing: 8) {
                Image(systemName: "mic.slash.fill")
                    .font(.subheadline.weight(.bold))
                    .accessibilityHidden(true)
                Text(copy.pausedResume)
                    .font(.subheadline.weight(.bold))
                    .thaiText(for: lang, lineSpacing: 3, relativeTo: .subheadline)
                    .truncatingLabel(minimumScale: 0.75)
                    .padding(.vertical, 2)
            }
            .foregroundStyle(colorScheme == .dark ? Tw.amber300 : Tw.amber800)
            .frame(maxWidth: .infinity)
            .frame(minHeight: barHeight)
            .background(Tw.amber500.opacity(0.14), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Tw.amber500.opacity(0.35), lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.a11yResumeMicLabel)
        .accessibilityValue(copy.a11yValueMuted)
        .accessibilityHint(copy.a11yResumeMicHint)
        .accessibilityAddTraits(.isSelected)
    }

    private var autoLivePlaybackBar: some View {
        Button(action: onInterruptLive) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill")
                    .font(.subheadline.weight(.bold))
                    .accessibilityHidden(true)
                Text(copy.replyNow)
                    .font(.subheadline.weight(.bold))
                    .thaiText(for: lang, lineSpacing: 3, relativeTo: .subheadline)
                    .truncatingLabel(minimumScale: 0.75)
                    .padding(.vertical, 2)
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .frame(minHeight: barHeight)
            .background(KhuuTheme.successFill(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy.replyNow)
        .accessibilityHint(copy.a11yInterruptHint)
    }

    @ViewBuilder
    private var autoLiveIdleBar: some View {
        let idleBg = colorScheme == .dark ? Color(hex: 0x0F241F) : Tw.emerald50
        let idleBorder = showReadyFlash
            ? Tw.emerald400
            : (colorScheme == .dark ? Tw.emerald800 : Tw.emerald300)
        let idleText = colorScheme == .dark ? Tw.emerald200 : Tw.emerald900

        let barBody = HStack(spacing: 10) {
            meterBars(color: colorScheme == .dark ? Tw.emerald300 : Tw.emerald600, active: true)
            Text(liveState == .speaking ? copy.translateNow : copy.autoListening)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(idleText)
                .thaiText(for: lang, lineSpacing: 3, relativeTo: .subheadline)
                .truncatingLabel(minimumScale: 0.75)
                .padding(.vertical, 2)
        }
        .frame(maxWidth: .infinity)
        .frame(minHeight: barHeight)
        .background(idleBg, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(idleBorder, lineWidth: showReadyFlash ? 2.5 : 1)
        )

        if liveState == .speaking {
            Button(action: onCommitLiveTurn) {
                barBody
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.translateNow)
            .accessibilityValue(copy.a11yValueActive)
            .accessibilityHint(copy.a11yCommitLiveHint)
            .accessibilityAddTraits(.isSelected)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: showReadyFlash)
        } else {
            barBody
                .accessibilityElement(children: .combine)
                .accessibilityLabel(copy.autoListening)
                .accessibilityValue(copy.a11yValueReady)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: showReadyFlash)
        }
    }

    private var cancelBarIcon: some View {
        Image(systemName: "xmark")
            .font(.subheadline.weight(.bold))
            .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
            .frame(width: 48).frame(minHeight: barHeight)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: - Manual Mic + Keyboard Row

    private func micPresentation() -> MicPresentation {
        let isRecordingHere = isManualActiveForThisPane && liveState == .speaking
        let isConnectingHere = isManualActiveForThisPane && isAwaitingConnection
        let isLiveSpeakingHere = isActivePlaybackInThisPane && !isRecordingHere && !isManualBusyElsewhere
        let micDisabled = isManualBusyElsewhere || isManualTranslating
        let micLabel: String = {
            if isRecordingHere { return copy.doneTranslate }
            if isLiveSpeakingHere { return copy.replyNow }
            return isYourTurn ? copy.yourTurnReply : copy.tapToSpeak
        }()
        let micValue: String = {
            if isConnectingHere { return copy.connecting }
            if isManualTranslating { return copy.translating }
            if isRecordingHere { return copy.a11yValueRecording }
            if isLiveSpeakingHere { return copy.a11yValuePlaying }
            return copy.a11yValueReady
        }()
        let micHint: String = {
            if isRecordingHere { return copy.a11yCommitLiveHint }
            if isLiveSpeakingHere { return copy.a11yInterruptHint }
            return copy.a11yManualMicHint
        }()
        return MicPresentation(
            isRecordingHere: isRecordingHere,
            isConnectingHere: isConnectingHere,
            isLiveSpeakingHere: isLiveSpeakingHere,
            isDisabled: micDisabled,
            label: micLabel,
            value: micValue,
            hint: micHint
        )
    }

    private var manualMicRow: some View {
        let mic = micPresentation()
        return HStack(spacing: 10) {
            if mic.isRecordingHere || mic.isConnectingHere || isManualTranslating {
                Button(action: {
                    resetHoldGesture()
                    onCancelManual()
                }) {
                    cancelBarIcon
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.cancelRecAria)
            }

            let micBg: Color = {
                if mic.isRecordingHere { return KhuuTheme.dangerFill(colorScheme) }
                if mic.isLiveSpeakingHere { return KhuuTheme.successFill(colorScheme) }
                if mic.isConnectingHere { return KhuuTheme.warningFill(colorScheme) }
                return accentFill
            }()

            let ringColor: Color = {
                if mic.isRecordingHere { return Tw.rose300 }
                if isYourTurn { return lang == .th ? KhuuTheme.sunsetAccent(colorScheme).opacity(0.65) : Tw.teal300 }
                return .clear
            }()

            HStack(spacing: 9) {
                if isManualTranslating || mic.isConnectingHere {
                    ProgressView().controlSize(.small).tint(.white)
                    Text(mic.isConnectingHere ? copy.connecting : copy.translating)
                        .font(.body.weight(.bold))
                        .foregroundStyle(.white)
                        .thaiText(for: lang, lineSpacing: 3, relativeTo: .body)
                        .truncatingLabel(minimumScale: 0.75)
                        .padding(.vertical, 2)
                } else if mic.isRecordingHere {
                    meterBars(color: .white, active: true)
                    Text(holdTriggered ? copy.finishTranslate : copy.doneTranslate)
                        .font(.body.weight(.bold))
                        .foregroundStyle(.white)
                        .thaiText(for: lang, lineSpacing: 3, relativeTo: .body)
                        .truncatingLabel(minimumScale: 0.75)
                        .padding(.vertical, 2)
                } else if mic.isLiveSpeakingHere {
                    Image(systemName: "hand.raised.fill")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white)
                    Text(copy.replyNow)
                        .font(.body.weight(.bold))
                        .foregroundStyle(.white)
                        .thaiText(for: lang, lineSpacing: 3, relativeTo: .body)
                        .truncatingLabel(minimumScale: 0.75)
                        .padding(.vertical, 2)
                } else {
                    Image(systemName: "mic.fill")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                    Text(isYourTurn ? copy.yourTurnReply : copy.tapToSpeak)
                        .font(.body.weight(.bold))
                        .foregroundStyle(.white)
                        .thaiText(for: lang, lineSpacing: 3, relativeTo: .body)
                        .truncatingLabel(minimumScale: 0.75)
                        .padding(.vertical, 2)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .frame(minHeight: barHeight)
            .background(micBg, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(ringColor, lineWidth: (mic.isRecordingHere || isYourTurn) ? 2 : 0)
            )
            .opacity(mic.isDisabled ? 0.45 : 1.0)
            .scaleEffect(isPressingMic && !mic.isDisabled ? 0.985 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isPressingMic)
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($isPressingMic) { _, state, _ in
                        state = true
                    }
                    .onChanged { _ in
                        if endedNormally { endedNormally = false }
                        guard !mic.isDisabled && !mic.isConnectingHere else { return }
                        if !startedDuringThisPress && holdTimerTask == nil && !holdTriggered {
                            if mic.isLiveSpeakingHere {
                                startedDuringThisPress = true
                                onInterruptLive()
                                onManualPressStart()
                                startHoldTimer()
                            } else if !isManualActiveForThisPane {
                                startedDuringThisPress = true
                                onManualPressStart()
                                startHoldTimer()
                            }
                        }
                    }
                    .onEnded { _ in
                        endedNormally = true
                        resolveMicPress(endedNormally: true)
                    }
            )
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(mic.label)
            .accessibilityValue(mic.value)
            .accessibilityHint(mic.hint)
            .accessibilityAddTraits(isYourTurn ? .isSelected : [])
            .accessibilityAction {
                guard !mic.isDisabled && !mic.isConnectingHere else { return }
                if mic.isRecordingHere {
                    onManualTap()
                } else {
                    if mic.isLiveSpeakingHere {
                        onInterruptLive()
                    }
                    onManualPressStart()
                }
            }
            .if(mic.isRecordingHere || mic.isConnectingHere) { view in
                view.accessibilityAction(named: Text(copy.cancelRecAria)) {
                    guard !mic.isDisabled else { return }
                    resetHoldGesture()
                    onCancelManual()
                }
            }
            .if(mic.isLiveSpeakingHere) { view in
                view.accessibilityAction(named: Text(copy.replyNow)) {
                    guard !mic.isDisabled else { return }
                    onInterruptLive()
                }
            }

            if !mic.isRecordingHere && !mic.isConnectingHere {
                Button {
                    onNeedsUprightEditing()
                    showComposer = true
                } label: {
                    Image(systemName: "keyboard")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 48).frame(minHeight: barHeight)
                        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                        .opacity(mic.isDisabled ? 0.45 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(mic.isDisabled)
                .accessibilityLabel(copy.openKeyboardAria)
                .accessibilityHint(copy.a11yOpenKeyboardHint)
            }
        }
    }

    private func startHoldTimer() {
        holdTimerTask?.cancel()
        holdTimerTask = Task {
            try? await Task.sleep(for: Self.holdThresholdDuration)
            guard !Task.isCancelled else { return }
            holdTriggered = true
        }
    }

    private func resolveMicPress(endedNormally: Bool) {
        let outcome = PTTGestureOutcome.resolve(
            startedDuringThisPress: startedDuringThisPress,
            holdTriggered: holdTriggered,
            endedNormally: endedNormally,
            dragCanceled: false,
            isLatchedActive: isManualActiveForThisPane && liveState == .speaking
        )
        resetHoldGesture()

        switch outcome {
        case .finishHold:
            guard !isManualBusyElsewhere && !isManualTranslating else { return }
            onManualPressEnd()
        case .secondTap:
            guard !isManualBusyElsewhere && !isManualTranslating else { return }
            onManualTap()
        case .cancel:
            onCancelManual()
        case .tapLatch, .ignore:
            break
        }
    }

    private func cancelActivePressOnResign() {
        guard isPressingMic, startedDuringThisPress, !endedNormally else { return }
        resolveMicPress(endedNormally: false)
    }

    private func resetHoldGesture() {
        holdTimerTask?.cancel()
        holdTimerTask = nil
        holdTriggered = false
        startedDuringThisPress = false
    }

    // MARK: - Text Composer

    private var textComposerBar: some View {
        let sendDisabled = draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSendingText
        return HStack(spacing: 8) {
            Button {
                showComposer = false
                isComposerFocused = false
            } label: {
                Image(systemName: "mic.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(accentFill)
                    .frame(width: 46).frame(minHeight: 48)
                    .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.closeKeyboardAria)
            .accessibilityHint(copy.a11yCloseKeyboardHint)

            TextField(copy.typePlaceholder, text: $draftText)
                .font(.body)
                .focused($isComposerFocused)
                .submitLabel(.send)
                .onSubmit { sendDraft() }
                .onAppear { isComposerFocused = true }
                .padding(.horizontal, 14)
                .padding(.vertical, 4)
                .frame(minHeight: 48)
                .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(isComposerFocused ? accentFill : KhuuTheme.controlBorder(colorScheme), lineWidth: isComposerFocused ? 1.5 : 1)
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
                .frame(width: 48).frame(minHeight: 48)
                .background(accentFill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .opacity(sendDisabled ? 0.45 : 1.0)
            }
            .buttonStyle(.plain)
            .disabled(sendDisabled)
            .accessibilityLabel(copy.sendAria)
        }
    }

    private func sendDraft() {
        let clean = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !isSendingText else { return }
        let draftBinding = $draftText
        let draftAtSend = draftText
        onSendText(clean) { succeeded in
            guard succeeded, draftBinding.wrappedValue == draftAtSend else { return }
            draftBinding.wrappedValue = ""
        }
    }
}
