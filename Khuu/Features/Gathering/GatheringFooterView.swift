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
                        .foregroundStyle(Tw.emerald600)
                    Text(copy.gathering.ephemeralVoicesNotice)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .thaiText(lineSpacing: 2)
                }
            }

            if vm.isAutoLiveActive && (vm.isPlayingLiveAudio || (vm.liveState == .listening && !vm.isMicMuted)) {
                HStack(spacing: 8) {
                    if vm.isPlayingLiveAudio {
                        Button {
                            vm.interruptLivePlayback()
                        } label: {
                            Label(copy.replyNow, systemImage: "hand.raised.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(Tw.emerald600, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    if vm.liveState == .listening && !vm.isMicMuted {
                        Button {
                            vm.commitLiveTurn()
                        } label: {
                            Label(copy.translateNow, systemImage: "arrow.right.circle.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(Tw.violet600)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(Tw.violet600.opacity(0.12), in: Capsule())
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
                                AudioBarsView(
                                    level: vm.audioLevel,
                                    color: .white,
                                    active: !vm.isMicMuted,
                                    voiceDetected: vm.isVoiceDetected,
                                    barHeight: 16
                                )
                            }
                            Text(activeButtonTitle)
                                .font(.subheadline.weight(.bold))
                                .lineLimit(1)
                                .thaiText(lineSpacing: 2)
                        } else {
                            Image(systemName: "dot.radiowaves.left.and.right")
                                .font(.body.weight(.bold))
                            Text(copy.gathering.startGathering)
                                .font(.body.weight(.bold))
                                .thaiText(lineSpacing: 2)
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
                .sensoryFeedback(.impact(weight: .medium), trigger: vm.isAutoLiveActive)
                .accessibilityAddTraits(vm.isAutoLiveActive ? .isSelected : [])

                if vm.isAutoLiveActive {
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
                        .foregroundStyle(vm.isMicMuted ? Tw.amber600 : KhuuTheme.primaryText(colorScheme))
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
                    .sensoryFeedback(.selection, trigger: vm.isMicMuted)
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
                        idleColor: Tw.teal600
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
    }

    private var activeButtonTitle: String {
        switch vm.liveState {
        case .connecting: return copy.connecting
        case .reconnecting: return copy.reconnecting
        case .muted: return copy.pausedResume
        case .translating: return copy.translating
        default:
            return vm.isPlayingLiveAudio ? copy.speakingTranslation : copy.gathering.listeningRoomAndThai
        }
    }

    @ViewBuilder
    private func manualButton(lang: LanguageCode, title: String, idleColor: Color) -> some View {
        let isHere = vm.liveMode == "manual" && vm.activeManualSpeaker == lang
        let isRecording = isHere && vm.liveState == .speaking
        let isTranslating = isHere && vm.liveState == .translating
        let busyElsewhere = vm.liveMode == "manual" && vm.activeManualSpeaker != nil && vm.activeManualSpeaker != lang

        HStack(spacing: 6) {
            if isRecording {
                Button {
                    vm.cancelManualTurn()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .frame(width: 38, height: 42)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.cancelRecAria)
            }

            Button {
                if isRecording {
                    vm.finishManualTurn()
                } else {
                    Task { await vm.startManualTurn(for: lang) }
                }
            } label: {
                HStack(spacing: 6) {
                    if isTranslating {
                        ProgressView().controlSize(.mini).tint(.white)
                        Text(copy.translating)
                            .font(.caption.weight(.bold))
                    } else if isRecording {
                        AudioBarsView(level: vm.audioLevel, color: .white, active: true, voiceDetected: vm.isVoiceDetected, barHeight: 14)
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
                .frame(height: 42)
                .background(isRecording ? Tw.rose600 : idleColor, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(busyElsewhere || isTranslating)
            .opacity((busyElsewhere || isTranslating) ? 0.45 : 1.0)
        }
    }
}
