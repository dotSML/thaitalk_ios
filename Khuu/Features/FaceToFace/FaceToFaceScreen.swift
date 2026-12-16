import SwiftUI

/// Primary Face-to-Face dual-pane screen (across-the-table 180° top rotation + iPad/landscape side-by-side).
public struct FaceToFaceScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass

    @Bindable public var vm: ConversationViewModel
    public let onOpenWalkie: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onOpenProfiles: () -> Void

    public init(
        vm: ConversationViewModel,
        onOpenWalkie: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenProfiles: @escaping () -> Void
    ) {
        self.vm = vm
        self.onOpenWalkie = onOpenWalkie
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenProfiles = onOpenProfiles
    }

    private var topLang: LanguageCode {
        vm.panesSwapped ? vm.partnerLangCode : .th
    }

    private var bottomLang: LanguageCode {
        vm.panesSwapped ? .th : vm.partnerLangCode
    }

    public var body: some View {
        ZStack(alignment: .top) {
            GeometryReader { geo in
                let useHorizontalSplit = vm.sideBySide && (geo.size.width > geo.size.height || hSizeClass == .regular)

                if useHorizontalSplit {
                    VStack(spacing: 0) {
                        HStack(spacing: 0) {
                            paneView(for: topLang)
                            Rectangle()
                                .fill(KhuuTheme.subtleBorder(colorScheme))
                                .frame(width: 1)
                            paneView(for: bottomLang)
                        }
                        centerSpine
                    }
                } else {
                    VStack(spacing: 0) {
                        paneView(for: topLang)
                            .rotationEffect(vm.sideBySide ? .zero : .degrees(180))

                        centerSpine

                        paneView(for: bottomLang)
                    }
                }
            }
            .background(KhuuTheme.canvasBackground(colorScheme))

            VStack(spacing: 6) {
                if let error = vm.errorMessage {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .foregroundStyle(KhuuTheme.dangerRed)
                        Text(error)
                            .font(.caption.weight(.medium))
                            .lineLimit(2)
                        Spacer()
                        Button("Dismiss") { vm.dismissError() }
                            .font(.caption.bold())
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(KhuuTheme.dangerRed.opacity(0.4), lineWidth: 1)
                    )
                    .padding(.horizontal, 12)
                }

                if let banner = vm.activeHealthBanner {
                    HealthBannerView(event: banner, onDismiss: { vm.dismissHealthBanner() })
                        .padding(.horizontal, 12)
                }

                if vm.devSettings.enabled && vm.devSettings.showHud {
                    LiveDiagnosticsHudView(diagnostics: vm.diagnostics, audioRoute: vm.audioRoute)
                        .padding(.horizontal, 12)
                }
            }
            .padding(.top, 6)
        }
    }

    private var centerSpine: some View {
        CenterControlSpineView(
            tone: vm.settings.defaultTone,
            autoPlayAudio: vm.settings.autoPlayAudio,
            engineSummary: vm.settings.engineSummary(),
            liveState: vm.liveState,
            isAutoLiveActive: vm.isAutoLiveActive,
            isMicMuted: vm.isMicMuted,
            sideBySide: vm.sideBySide,
            gatheringMode: vm.settings.gatheringMode,
            hasTurns: !vm.turns.isEmpty,
            onCycleTone: { vm.cycleTone() },
            onToggleVoiceOutput: { vm.toggleVoiceOutput() },
            onOpenLiveSettings: onOpenLiveSettings,
            onToggleAutoLive: { vm.toggleAutoLive() },
            onToggleMute: { vm.toggleMute() },
            onSwapSides: { vm.togglePanesSwapped() },
            onToggleLayout: { vm.toggleSideBySide() },
            onToggleGathering: { vm.setGatheringMode(!vm.settings.gatheringMode) },
            onOpenWalkie: onOpenWalkie,
            onOpenServerSettings: onOpenServerSettings,
            onClearTurns: { vm.clearConversation() }
        )
    }

    private func paneView(for lang: LanguageCode) -> some View {
        let isThai = lang == .th
        let name = isThai ? vm.settings.thSpeakerName : vm.settings.enSpeakerName
        let gender = isThai ? vm.settings.thSpeakerGender : vm.settings.enSpeakerGender
        let preview = pickLivePreview(for: lang)

        return PartnerPaneView(
            lang: lang,
            speakerName: name,
            speakerGender: gender,
            turns: vm.turns,
            livePreview: preview,
            showPhonetics: vm.settings.showPhonetics,
            isAutoLiveActive: vm.isAutoLiveActive,
            isManualActiveForThisPane: vm.liveMode == "manual" && vm.activeManualSpeaker == lang,
            isManualBusyElsewhere: vm.liveMode == "manual" && vm.activeManualSpeaker != nil && vm.activeManualSpeaker != lang,
            isMicMuted: vm.isMicMuted,
            isSendingText: vm.isSendingText,
            audioLevel: vm.audioLevel,
            replayingTurnId: vm.replayingTurnId,
            onOpenProfile: onOpenProfiles,
            onManualTap: {
                if vm.liveMode == "manual" && vm.activeManualSpeaker == lang {
                    vm.finishManualTurn()
                }
            },
            onManualPressStart: {
                Task { await vm.startManualTurn(for: lang) }
            },
            onManualPressEnd: {
                vm.finishManualTurn()
            },
            onSendText: { text in
                Task { await vm.sendTextTurn(text: text, speaker: lang) }
            },
            onReplay: { turn, slow in
                Task { await vm.replayTurn(turn, slow: slow) }
            },
            onCorrectTurn: { id, clean in
                Task { await vm.correctTurn(turnId: id, correctedOriginal: clean) }
            }
        )
    }

    private func pickLivePreview(for lang: LanguageCode) -> LiveTurnSnapshot? {
        if let incoming = vm.activeTurns.first(where: { $0.targetLang == lang && !$0.output.isEmpty }) {
            return incoming
        }
        if let speaking = vm.activeTurns.last(where: { $0.sourceLang == lang }) {
            return speaking
        }
        return vm.activeTurns.last
    }
}
