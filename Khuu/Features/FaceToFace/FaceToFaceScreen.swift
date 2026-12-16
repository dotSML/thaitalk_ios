import SwiftUI

/// Primary Face-to-Face dual-pane screen (across-the-table 180° top rotation + iPad/landscape side-by-side).
public struct FaceToFaceScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass

    @Bindable public var vm: ConversationViewModel
    public let walkieRoomPaired: Bool
    public let onOpenWalkie: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onOpenProfiles: () -> Void

    public init(
        vm: ConversationViewModel,
        walkieRoomPaired: Bool = false,
        onOpenWalkie: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenProfiles: @escaping () -> Void
    ) {
        self.vm = vm
        self.walkieRoomPaired = walkieRoomPaired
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
                            paneView(for: topLang, isBottomPane: false)
                            Rectangle()
                                .fill(KhuuTheme.subtleBorder(colorScheme))
                                .frame(width: 1)
                            paneView(for: bottomLang, isBottomPane: true)
                        }
                        centerSpine
                    }
                } else {
                    VStack(spacing: 0) {
                        paneView(for: topLang, isBottomPane: false)
                            .rotationEffect(.degrees(180))

                        centerSpine

                        paneView(for: bottomLang, isBottomPane: true)
                    }
                }
            }
            .background(KhuuTheme.canvasBackground(colorScheme))

            // Floating Toast / Health Banner / Diagnostics HUD
            VStack(spacing: 6) {
                if let error = vm.errorMessage {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.subheadline)
                            .foregroundStyle(KhuuTheme.dangerRed)
                        Text(error)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        Button {
                            vm.dismissError()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(.secondary)
                                .padding(6)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(KhuuTheme.dangerRed.opacity(0.35), lineWidth: 1)
                    )
                    .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
                    .padding(.horizontal, 14)
                    .transition(.move(edge: .top).combined(with: .opacity))
                }

                if let banner = vm.activeHealthBanner {
                    HealthBannerView(event: banner, onDismiss: { vm.dismissHealthBanner() })
                        .padding(.horizontal, 14)
                }

                if vm.devSettings.enabled && vm.devSettings.showHud {
                    LiveDiagnosticsHudView(diagnostics: vm.diagnostics, audioRoute: vm.audioRoute)
                        .padding(.horizontal, 14)
                }
            }
            .padding(.top, 8)
            .animation(.spring(response: 0.28, dampingFraction: 0.85), value: vm.errorMessage)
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
            audioLevel: vm.audioLevel,
            sideBySide: vm.sideBySide,
            gatheringMode: vm.settings.gatheringMode,
            walkieRoomPaired: walkieRoomPaired,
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

    private func paneView(for lang: LanguageCode, isBottomPane: Bool) -> some View {
        let isThai = lang == .th
        let name = isThai ? vm.settings.thSpeakerName : vm.settings.enSpeakerName
        let partner = isThai ? vm.settings.enSpeakerName : vm.settings.thSpeakerName
        let gender = isThai ? vm.settings.thSpeakerGender : vm.settings.enSpeakerGender
        let preview = pickLivePreview(for: lang)
        let isManualHere = vm.liveMode == "manual" && vm.activeManualSpeaker == lang
        let isManualTranslatingHere = isManualHere && vm.liveState == .translating

        return PartnerPaneView(
            lang: lang,
            partnerLanguage: vm.settings.partnerLanguage,
            speakerName: name,
            partnerName: partner,
            speakerGender: gender,
            isBottomPane: isBottomPane,
            turns: vm.turns,
            selectedIndexFromEnd: $vm.viewingTurnIndexFromEnd,
            livePreview: preview,
            showPhonetics: vm.settings.showPhonetics,
            isAutoLiveActive: vm.isAutoLiveActive,
            liveState: vm.liveState,
            isPlayingLiveAudio: vm.isPlayingLiveAudio,
            isManualActiveForThisPane: isManualHere,
            isManualBusyElsewhere: vm.liveMode == "manual" && vm.activeManualSpeaker != nil && vm.activeManualSpeaker != lang,
            isManualTranslating: isManualTranslatingHere,
            isYourTurn: vm.isYourTurn(for: lang),
            recordingElapsedSeconds: vm.recordingElapsedSeconds,
            isMicMuted: vm.isMicMuted,
            isSendingText: vm.isSendingText,
            audioLevel: vm.audioLevel,
            replayingTurnId: vm.replayingTurnId,
            onOpenProfile: onOpenProfiles,
            onChangePartnerLanguage: { vm.setPartnerLanguage($0) },
            onSwapSides: { vm.togglePanesSwapped() },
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
            onCancelManual: {
                vm.cancelManualTurn()
            },
            onToggleLiveMute: {
                vm.toggleMute()
            },
            onInterruptLive: {
                vm.interruptLivePlayback()
            },
            onCommitLiveTurn: {
                vm.commitLiveTurn()
            },
            onSendText: { text in
                Task { await vm.sendTextTurn(text: text, speaker: lang) }
            },
            onReplay: { turn, slow in
                Task { await vm.replayTurn(turn, slow: slow) }
            },
            onSpeakAlternative: { alt, targetLang in
                Task { await vm.speakAlternativeText(alt, targetLang: targetLang) }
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
