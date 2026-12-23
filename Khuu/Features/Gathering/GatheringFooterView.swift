import KhuuCore
import SwiftUI

/// Bottom control bar for Gathering mode: pinned health banner, privacy notice, action chips, hero Start/Stop + Mute, and manual Tap-to-Speak fallback.
public struct GatheringFooterView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Bindable public var vm: ConversationViewModel
    public let copy: PaneCopy
    public let spineCopy: SpineCopy?

    public init(vm: ConversationViewModel, copy: PaneCopy, spineCopy: SpineCopy? = nil) {
        self.vm = vm
        self.copy = copy
        self.spineCopy = spineCopy
    }

    private var voiceEnabled: Bool {
        vm.settings.autoPlayAudio
    }

    private var voiceToggleForeground: Color {
        if voiceEnabled {
            return KhuuTheme.primaryText(colorScheme)
        }
        return colorScheme == .dark ? Tw.amber300 : Tw.amber800
    }

    private var voiceToggleBackground: Color {
        voiceEnabled ? KhuuTheme.elevatedSurface(colorScheme) : Tw.amber500.opacity(0.16)
    }

    private var voiceToggleBorder: Color {
        voiceEnabled ? KhuuTheme.subtleBorder(colorScheme) : Tw.amber500.opacity(0.4)
    }

    private var voiceToggleAccessibilityLabel: String {
        spineCopy?.voiceAria ?? (voiceEnabled ? copy.voiceOn : copy.textOnly)
    }

    private var isManualBusy: Bool {
        vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker != nil
    }

    private var canCommitLiveTurn: Bool {
        KhuuAccessibility.canCommitLiveTurn(
            isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
            isMicMuted: vm.sessionConnection.isMicMuted,
            liveState: vm.sessionConnection.liveState
        )
    }

    private var canShowMuteToggle: Bool {
        KhuuAccessibility.canShowMuteToggle(
            isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
            liveState: vm.sessionConnection.liveState
        )
    }

    public var body: some View {
        VStack(spacing: 8) {
            if let banner = vm.sessionConnection.activeHealthBanner {
                HealthBannerView(
                    event: banner,
                    copy: copy,
                    onSwitchToPtt: { vm.switchToPushToTalk() },
                    onDismiss: { vm.dismissHealthBanner() }
                )
            }

            if vm.settings.voiceCloningEnabled && voiceEnabled {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.shield.fill")
                        .font(.caption2)
                        .foregroundStyle(KhuuTheme.successText(colorScheme))
                        .accessibilityHidden(true)
                    Text(copy.gathering.ephemeralVoicesNotice)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .thaiTextIfNeeded(copy.gathering.ephemeralVoicesNotice, lineSpacing: 2, relativeTo: .caption2)
                }
            } else if !voiceEnabled {
                HStack(spacing: 5) {
                    Image(systemName: "speaker.slash.fill")
                        .font(.caption2)
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .accessibilityHidden(true)
                    Text(copy.textOnly)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .thaiTextIfNeeded(copy.textOnly, lineSpacing: 2, relativeTo: .caption2)
                }
            }

            if vm.sessionConnection.isAutoLiveActive && (vm.isPlayingLiveAudio || canCommitLiveTurn) {
                HStack(spacing: 8) {
                    if vm.isPlayingLiveAudio {
                        Button {
                            vm.interruptLivePlayback()
                        } label: {
                            Label(copy.replyNow, systemImage: "hand.raised.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 44)
                                .background(KhuuTheme.successFill(colorScheme), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.replyNow)
                        .accessibilityHint(copy.a11yInterruptHint)
                    }
                    if canCommitLiveTurn {
                        Button {
                            vm.commitLiveTurn()
                        } label: {
                            Label(copy.translateNow, systemImage: "arrow.right.circle.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(colorScheme == .dark ? Tw.violet300 : Tw.violet800)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 44)
                                .background(Tw.violet600.opacity(0.14), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copy.translateNow)
                        .accessibilityHint(copy.a11yCommitLiveHint)
                    }
                }
            }

            HStack(spacing: 10) {
                Button {
                    vm.toggleAutoLive()
                } label: {
                    HStack(spacing: 9) {
                        if vm.sessionConnection.isAutoLiveActive {
                            if vm.sessionConnection.liveState == .connecting || vm.sessionConnection.liveState == .reconnecting {
                                PulsingDot(color: .white, size: 7)
                            } else {
                                AudioMeterBarsLeaf(
                                    meter: vm.audioMeter,
                                    color: .white,
                                    active: !vm.sessionConnection.isMicMuted,
                                    barHeight: 16
                                )
                            }
                            Text(activeStopButtonTitle)
                                .font(.subheadline.weight(.bold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)
                                .thaiTextIfNeeded(activeStopButtonTitle, lineSpacing: 2, relativeTo: .subheadline)
                        } else {
                            Image(systemName: "dot.radiowaves.left.and.right")
                                .font(.body.weight(.bold))
                            Text(copy.gathering.startGathering)
                                .font(.body.weight(.bold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)
                                .thaiTextIfNeeded(copy.gathering.startGathering, lineSpacing: 2, relativeTo: .body)
                        }
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 52)
                    .background(
                        vm.sessionConnection.isAutoLiveActive ? Tw.rose600 : Tw.violet600,
                        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isManualBusy && !vm.sessionConnection.isAutoLiveActive)
                .opacity((isManualBusy && !vm.sessionConnection.isAutoLiveActive) ? 0.45 : 1.0)
                .sensoryFeedback(.impact(weight: .medium), trigger: vm.sessionConnection.isAutoLiveActive) { _, _ in vm.settings.hapticsEnabled }
                .accessibilityLabel(vm.sessionConnection.isAutoLiveActive ? copy.gathering.stopGathering : copy.gathering.startGathering)
                .accessibilityValue(
                    vm.sessionConnection.isAutoLiveActive
                        ? (
                            vm.sessionConnection.liveState == .connecting
                                || vm.sessionConnection.liveState == .reconnecting
                                ? copy.connecting
                                : copy.a11yValueActive
                        )
                        : copy.a11yValueInactive
                )
                .accessibilityHint(copy.a11yGatheringLiveHint)
                .accessibilityAddTraits(vm.sessionConnection.isAutoLiveActive ? .isSelected : [])

                if canShowMuteToggle {
                    Button {
                        vm.toggleMute()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: vm.sessionConnection.isMicMuted ? "mic.slash.fill" : "mic.fill")
                                .font(.subheadline.weight(.semibold))
                            Text(vm.sessionConnection.isMicMuted ? copy.gathering.resumeMic : copy.gathering.pauseMic)
                                .font(.caption.weight(.bold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.75)
                                .thaiTextIfNeeded(
                                    vm.sessionConnection.isMicMuted ? copy.gathering.resumeMic : copy.gathering.pauseMic,
                                    lineSpacing: 2,
                                    relativeTo: .caption
                                )
                        }
                        .foregroundStyle(vm.sessionConnection.isMicMuted ? (colorScheme == .dark ? Tw.amber300 : Tw.amber800) : KhuuTheme.primaryText(colorScheme))
                        .padding(.horizontal, 12)
                        .frame(minHeight: 52)
                        .background(
                            vm.sessionConnection.isMicMuted ? Tw.amber500.opacity(0.16) : KhuuTheme.elevatedSurface(colorScheme),
                            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(vm.sessionConnection.isMicMuted ? Tw.amber500.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .sensoryFeedback(.selection, trigger: vm.sessionConnection.isMicMuted) { _, _ in vm.settings.hapticsEnabled }
                    .accessibilityLabel(vm.sessionConnection.isMicMuted ? copy.a11yResumeMicLabel : copy.a11yPauseMicLabel)
                    .accessibilityValue(vm.sessionConnection.isMicMuted ? copy.a11yValueMuted : copy.a11yValueUnmuted)
                    .accessibilityHint(vm.sessionConnection.isMicMuted ? copy.a11yResumeMicHint : copy.a11yPauseMicHint)
                    .accessibilityAddTraits(vm.sessionConnection.isMicMuted ? .isSelected : [])
                }

                voiceToggleButton
            }

            if !vm.sessionConnection.isAutoLiveActive {
                HStack(spacing: 8) {
                    manualButton(
                        lang: vm.partnerLangCode,
                        title: copy.gathering.manualRoomSpeak,
                        idleColor: Tw.violet600
                    )
                    manualButton(
                        lang: .th,
                        title: copy.gathering.manualThaiSpeak,
                        idleColor: KhuuTheme.accentFill(for: .th, colorScheme)
                    )
                }
            }
        }
        .frame(maxWidth: 720)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(KhuuTheme.surfaceBackground(colorScheme))
        .overlay(alignment: .top) {
            Rectangle().fill(KhuuTheme.subtleBorder(colorScheme)).frame(height: 1)
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: vm.sessionConnection.isAutoLiveActive)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: vm.sessionConnection.isMicMuted)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: voiceEnabled)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    @ViewBuilder
    private var voiceToggleButton: some View {
        let voiceLabel = voiceEnabled ? copy.voiceOn : copy.textOnly
        let iconName = voiceEnabled ? "speaker.wave.2.fill" : "speaker.slash.fill"

        Button {
            vm.toggleVoiceOutput()
        } label: {
            if canShowMuteToggle {
                Image(systemName: iconName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(voiceToggleForeground)
                    .frame(width: 52, height: 52)
                    .background(voiceToggleBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(voiceToggleBorder, lineWidth: 1)
                    )
            } else {
                HStack(spacing: 5) {
                    Image(systemName: iconName)
                        .font(.subheadline.weight(.semibold))
                    Text(voiceLabel)
                        .font(.caption.weight(.bold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                        .thaiTextIfNeeded(voiceLabel, lineSpacing: 2, relativeTo: .caption)
                }
                .foregroundStyle(voiceToggleForeground)
                .padding(.horizontal, 12)
                .frame(minHeight: 52)
                .background(voiceToggleBackground, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(voiceToggleBorder, lineWidth: 1)
                )
            }
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.selection, trigger: voiceEnabled) { _, _ in vm.settings.hapticsEnabled }
        .accessibilityLabel(voiceToggleAccessibilityLabel)
        .accessibilityValue(voiceEnabled ? copy.a11yValueActive : copy.a11yValueMuted)
        .accessibilityAddTraits(voiceEnabled ? .isSelected : [])
    }

    private var activeStopButtonTitle: String {
        switch vm.sessionConnection.liveState {
        case .connecting: return copy.connecting
        case .reconnecting: return copy.reconnecting
        default:
            return copy.gathering.stopGathering
        }
    }

    @ViewBuilder
    private func manualButton(lang: LanguageCode, title: String, idleColor: Color) -> some View {
        let isHere = vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker == lang
        let isRecording = isHere && vm.sessionConnection.liveState == .speaking
        let isConnecting = isHere && (vm.sessionConnection.liveState == .connecting || vm.sessionConnection.liveState == .reconnecting)
        let isTranslating = isHere && vm.sessionConnection.liveState == .translating
        let busyElsewhere = vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker != nil && vm.sessionConnection.activeManualSpeaker != lang
        let micLabel: String = isRecording ? copy.doneTranslate : title
        let micValue: String = {
            if isConnecting { return copy.connecting }
            if isTranslating { return copy.translating }
            if isRecording { return copy.a11yValueRecording }
            return copy.a11yValueReady
        }()
        let micHint: String = {
            if isRecording { return copy.a11yCommitLiveHint }
            return copy.a11yManualMicHint
        }()

        HStack(spacing: 6) {
            if isRecording || isConnecting || isTranslating {
                Button {
                    vm.cancelManualTurn()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 44).frame(minHeight: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.cancelRecAria)
            }

            Button {
                if isRecording {
                    vm.finishManualTurn()
                } else {
                    vm.beginManualTurn(for: lang)
                }
            } label: {
                HStack(spacing: 6) {
                    if isTranslating || isConnecting {
                        PulsingDot(color: .white, size: 7)
                        Text(isConnecting ? copy.connecting : copy.translating)
                            .font(.caption.weight(.bold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                            .thaiTextIfNeeded(
                                isConnecting ? copy.connecting : copy.translating,
                                lineSpacing: 2,
                                relativeTo: .caption
                            )
                    } else if isRecording {
                        AudioMeterBarsLeaf(meter: vm.audioMeter, color: .white, active: true, barHeight: 14)
                        Text(copy.doneTranslate)
                            .font(.caption.weight(.bold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                            .thaiTextIfNeeded(copy.doneTranslate, lineSpacing: 2, relativeTo: .caption)
                    } else {
                        Image(systemName: "mic.fill")
                            .font(.caption.weight(.semibold))
                        Text(title)
                            .font(.caption.weight(.bold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                            .thaiTextIfNeeded(title, lineSpacing: 2, relativeTo: .caption)
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(minHeight: 44)
                .background(
                    isRecording ? KhuuTheme.dangerFill(colorScheme) : (isConnecting ? KhuuTheme.warningFill(colorScheme) : idleColor),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(busyElsewhere || isTranslating || isConnecting)
            .opacity((busyElsewhere || isTranslating || isConnecting) ? 0.45 : 1.0)
            .accessibilityLabel(micLabel)
            .accessibilityValue(micValue)
            .accessibilityHint(micHint)
            .accessibilityAddTraits(isRecording ? .isSelected : [])
            .if(isRecording) { view in
                view.accessibilityAction(named: Text(copy.cancelRecAria)) {
                    vm.cancelManualTurn()
                }
            }
        }
    }
}
