import KhuuCore
import SwiftUI

/// Bottom control bar for Gathering mode: pinned health banner, privacy notice, action chips, hero Start/Stop + Mute, and manual Tap-to-Speak fallback.
public struct GatheringFooterView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Bindable public var vm: ConversationViewModel
    public let copy: PaneCopy

    public init(vm: ConversationViewModel, copy: PaneCopy) {
        self.vm = vm
        self.copy = copy
    }

    private var isManualBusy: Bool {
        vm.liveMode == "manual" && vm.activeManualSpeaker != nil
    }

    private var canCommitLiveTurn: Bool {
        vm.isAutoLiveActive && !vm.isMicMuted && (vm.liveState == .listening || vm.liveState == .speaking)
    }

    private var canShowMuteToggle: Bool {
        vm.isAutoLiveActive && vm.liveState != .connecting && vm.liveState != .reconnecting
    }

    public var body: some View {
        VStack(spacing: 8) {
            if let banner = vm.activeHealthBanner {
                HealthBannerView(
                    event: banner,
                    copy: copy,
                    onSwitchToPtt: { vm.switchToPushToTalk() },
                    onDismiss: { vm.dismissHealthBanner() }
                )
            }

            if vm.settings.gatheringAutoClone {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.shield.fill")
                        .font(.caption2)
                        .foregroundStyle(KhuuTheme.successText(colorScheme))
                        .accessibilityHidden(true)
                    Text(copy.gathering.ephemeralVoicesNotice)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .thaiTextIfNeeded(copy.gathering.ephemeralVoicesNotice, lineSpacing: 2)
                }
            }

            if vm.isAutoLiveActive && (vm.isPlayingLiveAudio || canCommitLiveTurn) {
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
                    }
                }
            }

            HStack(spacing: 10) {
                Button {
                    vm.toggleAutoLive()
                } label: {
                    HStack(spacing: 9) {
                        if vm.isAutoLiveActive {
                            if vm.liveState == .connecting || vm.liveState == .reconnecting {
                                ProgressView().controlSize(.small).tint(.white)
                            } else {
                                LiveAudioBarsView(
                                    vm: vm,
                                    color: .white,
                                    active: !vm.isMicMuted,
                                    barHeight: 16
                                )
                            }
                            Text(activeStopButtonTitle)
                                .font(.subheadline.weight(.bold))
                                .lineLimit(1)
                                .thaiTextIfNeeded(activeStopButtonTitle, lineSpacing: 2)
                        } else {
                            Image(systemName: "dot.radiowaves.left.and.right")
                                .font(.body.weight(.bold))
                            Text(copy.gathering.startGathering)
                                .font(.body.weight(.bold))
                                .thaiTextIfNeeded(copy.gathering.startGathering, lineSpacing: 2)
                        }
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity)
                    .frame(height: 52)
                    .background(
                        vm.isAutoLiveActive ? Tw.rose600 : Tw.violet600,
                        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isManualBusy && !vm.isAutoLiveActive)
                .opacity((isManualBusy && !vm.isAutoLiveActive) ? 0.45 : 1.0)
                .sensoryFeedback(.impact(weight: .medium), trigger: vm.isAutoLiveActive) { _, _ in vm.settings.hapticsEnabled }
                .accessibilityLabel(vm.isAutoLiveActive ? copy.gathering.stopGathering : copy.gathering.startGathering)
                .accessibilityAddTraits(vm.isAutoLiveActive ? .isSelected : [])

                if canShowMuteToggle {
                    Button {
                        vm.toggleMute()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: vm.isMicMuted ? "mic.slash.fill" : "mic.fill")
                                .font(.subheadline.weight(.semibold))
                            Text(vm.isMicMuted ? copy.gathering.resumeMic : copy.gathering.pauseMic)
                                .font(.caption.weight(.bold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(vm.isMicMuted ? (colorScheme == .dark ? Tw.amber300 : Tw.amber800) : KhuuTheme.primaryText(colorScheme))
                        .padding(.horizontal, 12)
                        .frame(height: 52)
                        .background(
                            vm.isMicMuted ? Tw.amber500.opacity(0.16) : KhuuTheme.elevatedSurface(colorScheme),
                            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(vm.isMicMuted ? Tw.amber500.opacity(0.4) : KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .sensoryFeedback(.selection, trigger: vm.isMicMuted) { _, _ in vm.settings.hapticsEnabled }
                    .accessibilityLabel(vm.isMicMuted ? copy.gathering.resumeMic : copy.gathering.pauseMic)
                    .accessibilityAddTraits(vm.isMicMuted ? .isSelected : [])
                }
            }

            if !vm.isAutoLiveActive {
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
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    private var activeStopButtonTitle: String {
        switch vm.liveState {
        case .connecting: return copy.connecting
        case .reconnecting: return copy.reconnecting
        default:
            return copy.gathering.stopGathering
        }
    }

    @ViewBuilder
    private func manualButton(lang: LanguageCode, title: String, idleColor: Color) -> some View {
        let isHere = vm.liveMode == "manual" && vm.activeManualSpeaker == lang
        let isRecording = isHere && vm.liveState == .speaking
        let isConnecting = isHere && (vm.liveState == .connecting || vm.liveState == .reconnecting)
        let isTranslating = isHere && vm.liveState == .translating
        let busyElsewhere = vm.liveMode == "manual" && vm.activeManualSpeaker != nil && vm.activeManualSpeaker != lang

        HStack(spacing: 6) {
            if isRecording || isConnecting || isTranslating {
                Button {
                    vm.cancelManualTurn()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 44, height: 44)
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
                        ProgressView().controlSize(.mini).tint(.white)
                        Text(isConnecting ? copy.connecting : copy.translating)
                            .font(.caption.weight(.bold))
                    } else if isRecording {
                        LiveAudioBarsView(vm: vm, color: .white, active: true, barHeight: 14)
                        Text(copy.doneTranslate)
                            .font(.caption.weight(.bold))
                    } else {
                        Image(systemName: "mic.fill")
                            .font(.caption.weight(.semibold))
                        Text(title)
                            .font(.caption.weight(.bold))
                            .lineLimit(1)
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 44)
                .background(
                    isRecording ? KhuuTheme.dangerFill(colorScheme) : (isConnecting ? KhuuTheme.warningFill(colorScheme) : idleColor),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(busyElsewhere || isTranslating || isConnecting)
            .opacity((busyElsewhere || isTranslating || isConnecting) ? 0.45 : 1.0)
        }
    }
}
