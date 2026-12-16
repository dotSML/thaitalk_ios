import SwiftUI

/// Walkie-Talkie bottom composer dock: hold-to-talk + tap-latch mic, cancel while recording, timer, rose halo, and collapsible keyboard.
public struct WalkieComposerDockView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var walkieVM: WalkieViewModel
    public let speakerMemory: SpeakerMemory
    public let copy: WalkieCopy

    @State private var showKeyboard: Bool = false
    @State private var draftText: String = ""
    @State private var pressStartTime: Date? = nil
    @State private var holdTriggered: Bool = false
    @State private var startedDuringThisPress: Bool = false
    @FocusState private var isComposerFocused: Bool

    public init(walkieVM: WalkieViewModel, speakerMemory: SpeakerMemory, copy: WalkieCopy) {
        self.walkieVM = walkieVM
        self.speakerMemory = speakerMemory
        self.copy = copy
    }

    private var accentFill: Color { KhuuTheme.accentFill(for: walkieVM.myLang, colorScheme) }

    public var body: some View {
        VStack(spacing: 8) {
            if showKeyboard && !walkieVM.isRecordingVoice {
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
                        .padding(.horizontal, 12)
                        .frame(height: 46)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))

                    Button(action: submitText) {
                        Group {
                            if walkieVM.isSending {
                                ProgressView().controlSize(.mini).tint(.white)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.subheadline.weight(.bold))
                            }
                        }
                        .foregroundStyle(.white)
                        .frame(width: 46, height: 46)
                        .background(accentFill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || walkieVM.isSending)
                    .accessibilityLabel(copy.sendBtn)
                }
            } else {
                HStack(spacing: 10) {
                    // Leading: Cancel while recording, else Auto-Voice toggle
                    if walkieVM.isRecordingVoice {
                        Button {
                            walkieVM.cancelVoiceRecording()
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
                            walkieVM.voiceAutoPlay.toggle()
                            walkieVM.savePreferences()
                        } label: {
                            Image(systemName: walkieVM.voiceAutoPlay ? "speaker.wave.2.fill" : "speaker.slash.fill")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(walkieVM.voiceAutoPlay ? accentFill : KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 48, height: 52)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(walkieVM.voiceAutoPlay ? copy.voiceAutoOn : copy.voiceAutoOff)
                        .accessibilityAddTraits(walkieVM.voiceAutoPlay ? .isSelected : [])
                    }

                    // Center: Hold-to-Talk / Tap-latch PTT button
                    pttBar

                    // Trailing: Keyboard toggle
                    if !walkieVM.isRecordingVoice {
                        Button {
                            showKeyboard = true
                            isComposerFocused = true
                        } label: {
                            Image(systemName: "keyboard")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                .frame(width: 48, height: 52)
                                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(walkieVM.isSending)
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
        .sensoryFeedback(.start, trigger: walkieVM.isRecordingVoice)
    }

    private var pttBar: some View {
        let isRec = walkieVM.isRecordingVoice
        let isSending = walkieVM.isSending

        return ZStack {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(isRec ? Tw.rose600 : accentFill)
            if isRec {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(Tw.rose500.opacity(0.28), lineWidth: 4)
                    .padding(-2)
            }

            HStack(spacing: 10) {
                if isSending {
                    ProgressView().controlSize(.small).tint(.white)
                    Text(copy.translatingVoice)
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white)
                        .thaiText(lineSpacing: 2)
                } else if isRec {
                    AudioBarsView(
                        level: walkieVM.audioLevel,
                        color: .white,
                        active: true,
                        voiceDetected: walkieVM.isVoiceDetected,
                        barHeight: 16
                    )
                    Text(holdTriggered ? copy.releaseToSend : copy.tapToSend)
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(.white)
                        .thaiText(lineSpacing: 2)
                    if let started = walkieVM.recordingStartedAt {
                        Text(timerInterval: started...Date.distantFuture, countsDown: false)
                            .font(.caption.monospacedDigit().weight(.bold))
                            .foregroundStyle(.white.opacity(0.85))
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
            .padding(.horizontal, 12)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 52)
        .opacity(isSending ? 0.65 : 1.0)
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { _ in
                    guard !isSending else { return }
                    if pressStartTime == nil {
                        pressStartTime = Date()
                        holdTriggered = false
                        if !walkieVM.isRecordingVoice {
                            startedDuringThisPress = true
                            Task { await walkieVM.startVoiceRecording() }
                        } else {
                            startedDuringThisPress = false
                        }
                    } else if startedDuringThisPress, !holdTriggered, let t0 = pressStartTime,
                              Date().timeIntervalSince(t0) >= 0.5 {
                        holdTriggered = true
                    }
                }
                .onEnded { _ in
                    defer {
                        pressStartTime = nil
                        holdTriggered = false
                        startedDuringThisPress = false
                    }
                    guard !isSending else { return }
                    if startedDuringThisPress {
                        if let t0 = pressStartTime, Date().timeIntervalSince(t0) >= 0.5 {
                            Task { await walkieVM.finishVoiceRecording(speakerMemory: speakerMemory) }
                        }
                    } else if walkieVM.isRecordingVoice {
                        Task { await walkieVM.finishVoiceRecording(speakerMemory: speakerMemory) }
                    }
                }
        )
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityAddTraits(isRec ? .isSelected : [])
        .accessibilityLabel(isRec ? copy.tapToSend : copy.holdOrTapToTalk)
        .accessibilityAction {
            guard !isSending else { return }
            if walkieVM.isRecordingVoice {
                Task { await walkieVM.finishVoiceRecording(speakerMemory: speakerMemory) }
            } else {
                Task { await walkieVM.startVoiceRecording() }
            }
        }
    }

    private func submitText() {
        let clean = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !walkieVM.isSending else { return }
        Task {
            let sent = await walkieVM.sendTextMessage(clean, speakerMemory: speakerMemory)
            if sent {
                draftText = ""
            }
        }
    }
}
