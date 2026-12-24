import KhuuCore
import SwiftUI

private let pttHoldThresholdMilliseconds: Int64 = 500
private let pttDragCancelThreshold: CGFloat = -60

/// Walkie-Talkie bottom composer dock: hold-to-talk + tap-latch mic, slide-up cancel, timer, rose halo, and collapsible keyboard.
public struct WalkieComposerDockView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @Bindable public var walkieVM: WalkieViewModel
    public let speakerMemory: SpeakerMemory
    public let copy: WalkieCopy

    @State private var showKeyboard: Bool = false
    @State private var draftText: String = ""
    @GestureState private var isPressingPTT: Bool = false
    @State private var holdTriggered: Bool = false
    @State private var dragCancelActive: Bool = false
    @State private var startedDuringThisPress: Bool = false
    @State private var endedNormally: Bool = false
    @State private var holdTimerTask: Task<Void, Never>?
    @FocusState private var isComposerFocused: Bool

    public init(walkieVM: WalkieViewModel, speakerMemory: SpeakerMemory, copy: WalkieCopy) {
        self.walkieVM = walkieVM
        self.speakerMemory = speakerMemory
        self.copy = copy
    }

    private var roomStore: WalkieRoomStore { walkieVM.roomStore }
    private var voiceStore: WalkieVoiceStore { walkieVM.voiceStore }
    private var accentFill: Color { KhuuTheme.accentFill(for: roomStore.myLang, colorScheme) }

    public var body: some View {
        VStack(spacing: 8) {
            if showKeyboard && !voiceStore.isRecordingVoice {
                HStack(spacing: 8) {
                    Button {
                        showKeyboard = false
                        isComposerFocused = false
                    } label: {
                        Image(systemName: "mic.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(accentFill)
                            .frame(width: 46, height: 46)
                            .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.closeKeyboardAria)

                    TextField(copy.typePlaceholder, text: $draftText)
                        .font(.body)
                        .focused($isComposerFocused)
                        .submitLabel(.send)
                        .onSubmit { submitText() }
                        .onAppear { isComposerFocused = true }
                        .padding(.horizontal, 12)
                        .frame(height: 46)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))

                    let canSend = !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !voiceStore.isSending
                    Button(action: submitText) {
                        Group {
                            if voiceStore.isSending {
                                ProgressView().controlSize(.mini).tint(.white)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.subheadline.weight(.bold))
                            }
                        }
                        .foregroundStyle(.white)
                        .frame(width: 46, height: 46)
                        .background(accentFill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .opacity(canSend ? 1.0 : 0.45)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .accessibilityLabel(copy.sendBtn)
                }
            } else {
                HStack(spacing: 10) {
                    // Leading: Cancel while recording, else Auto-Voice toggle synced to server
                    if voiceStore.isRecordingVoice {
                        Button {
                            resetGestureState()
                            voiceStore.cancelVoiceRecording()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 48, height: 52)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.cancelBtn)
                    } else {
                        Button {
                            Task { await voiceStore.toggleVoiceAutoPlay() }
                        } label: {
                            Image(systemName: voiceStore.voiceAutoPlay ? "speaker.wave.2.fill" : "speaker.slash.fill")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(voiceStore.voiceAutoPlay ? accentFill : KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 48, height: 52)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(voiceStore.voiceAutoPlay ? copy.voiceAutoOn : copy.voiceAutoOff)
                        .accessibilityAddTraits(voiceStore.voiceAutoPlay ? .isSelected : [])
                    }

                    // Center: Hold-to-Talk / Tap-latch PTT button
                    pttBar

                    // Trailing: Keyboard toggle
                    if !voiceStore.isRecordingVoice {
                        Button {
                            showKeyboard = true
                        } label: {
                            Image(systemName: "keyboard")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 48, height: 52)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                                .opacity(voiceStore.isSending ? 0.45 : 1.0)
                        }
                        .buttonStyle(.plain)
                        .disabled(voiceStore.isSending)
                        .accessibilityLabel(copy.openKeyboardAria)
                    }
                }
            }
        }
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
        .onChange(of: isPressingPTT) { wasPressing, nowPressing in
            // System gesture interruption (e.g. notification pull-down, incoming call):
            // @GestureState resets cleanly to false even if DragGesture.onEnded never fires.
            // Normal release is resolved synchronously in DragGesture.onEnded.
            if wasPressing && !nowPressing {
                if !endedNormally {
                    resolvePress(endedNormally: false)
                }
                endedNormally = false
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            guard newPhase != .active else { return }
            cancelActivePressOnResign()
        }
        .onDisappear {
            endedNormally = false
            resetGestureState()
        }
    }

    @ViewBuilder
    private func pttBarContent(isRec: Bool, isSending: Bool) -> some View {
        if isSending {
            ProgressView().controlSize(.small).tint(.white)
            Text(copy.translatingVoice)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(.white)
                .thaiText(lineSpacing: 2)
        } else if isRec {
            if dragCancelActive {
                Image(systemName: "xmark.circle.fill")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.white)
                Text(copy.releaseToCancel)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.white)
                    .thaiText(lineSpacing: 2)
            } else {
                WalkieLiveAudioBarsView(voiceStore: voiceStore, barHeight: 16)
                Text(holdTriggered ? copy.releaseToSend : copy.tapToSend)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(.white)
                    .thaiText(lineSpacing: 2)
                if let started = voiceStore.recordingStartedAt {
                    Text(timerInterval: started...Date.distantFuture, countsDown: false)
                        .font(.caption.monospacedDigit().weight(.bold))
                        .foregroundStyle(.white.opacity(0.85))
                }
            }
        } else {
            Image(systemName: "mic.fill")
                .font(.body.weight(.semibold))
                .foregroundStyle(.white)
            Text(copy.holdOrTapToTalk)
                .font(.body.weight(.bold))
                .foregroundStyle(.white)
                .thaiText(lineSpacing: 2)
        }
    }

    private var pttBar: some View {
        let isRec = voiceStore.isRecordingVoice
        let isSending = voiceStore.isSending

        return HStack(spacing: 10) {
            pttBarContent(isRec: isRec, isSending: isSending)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity)
        .frame(minHeight: 52)
        .background(
            dragCancelActive ? Tw.slate600 : (isRec ? Tw.rose600 : accentFill),
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay {
            if isRec && !dragCancelActive {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(Tw.rose500.opacity(0.28), lineWidth: 4)
                    .padding(-2)
            }
        }
        .opacity(isSending ? 0.65 : 1.0)
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .gesture(
            DragGesture(minimumDistance: 0)
                .updating($isPressingPTT) { _, state, _ in
                    state = true
                }
                .onChanged { value in
                    if endedNormally { endedNormally = false }
                    guard !isSending else { return }
                    if !startedDuringThisPress && holdTimerTask == nil && !holdTriggered && !dragCancelActive {
                        if !voiceStore.isRecordingVoice {
                            startedDuringThisPress = true
                            Task { await voiceStore.startVoiceRecording(speakerMemoryForCap: speakerMemory) }
                            holdTimerTask = Task {
                                try? await Task.sleep(for: .milliseconds(pttHoldThresholdMilliseconds))
                                guard !Task.isCancelled else { return }
                                holdTriggered = true
                            }
                        }
                    }
                    if voiceStore.isRecordingVoice || startedDuringThisPress {
                        dragCancelActive = value.translation.height < pttDragCancelThreshold
                    }
                }
                .onEnded { _ in
                    endedNormally = true
                    resolvePress(endedNormally: true)
                }
        )
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityAddTraits(isRec ? .isSelected : [])
        .accessibilityLabel(isRec ? copy.tapToSend : copy.holdOrTapToTalk)
        .accessibilityAction {
            guard !isSending else { return }
            if voiceStore.isRecordingVoice {
                Task { await voiceStore.finishVoiceRecording(speakerMemory: speakerMemory) }
            } else {
                Task { await voiceStore.startVoiceRecording(speakerMemoryForCap: speakerMemory) }
            }
        }
    }

    private func resolvePress(endedNormally: Bool) {
        let outcome = PTTGestureOutcome.resolve(
            startedDuringThisPress: startedDuringThisPress,
            holdTriggered: holdTriggered,
            endedNormally: endedNormally,
            dragCanceled: dragCancelActive,
            isLatchedActive: voiceStore.isRecordingVoice
        )
        resetGestureState()

        switch outcome {
        case .finishHold, .secondTap:
            guard !voiceStore.isSending else { return }
            Task { await voiceStore.finishVoiceRecording(speakerMemory: speakerMemory) }
        case .cancel:
            voiceStore.cancelVoiceRecording()
        case .tapLatch, .ignore:
            // If released < 500ms, stay latched in recording mode (tap-to-talk).
            break
        }
    }

    private func cancelActivePressOnResign() {
        guard isPressingPTT, startedDuringThisPress, !endedNormally else { return }
        resolvePress(endedNormally: false)
    }

    private func resetGestureState() {
        holdTimerTask?.cancel()
        holdTimerTask = nil
        holdTriggered = false
        dragCancelActive = false
        startedDuringThisPress = false
    }

    private func submitText() {
        let clean = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !voiceStore.isSending else { return }
        Task {
            let sent = await roomStore.sendTextMessage(clean, speakerMemory: speakerMemory)
            // Only clear if the user hasn't started typing a different draft while awaiting send.
            if sent && draftText.trimmingCharacters(in: .whitespacesAndNewlines) == clean {
                draftText = ""
            }
        }
    }
}

/// Leaf view isolating 20 Hz audio meter observation directly on `WalkieVoiceStore`
/// so PTT meter updates never re-render the entire Walkie composer dock.
private struct WalkieLiveAudioBarsView: View {
    let voiceStore: WalkieVoiceStore
    let barHeight: CGFloat

    var body: some View {
        AudioBarsView(
            level: voiceStore.audioLevel,
            color: .white,
            active: true,
            voiceDetected: voiceStore.isVoiceDetected,
            barHeight: barHeight
        )
    }
}
