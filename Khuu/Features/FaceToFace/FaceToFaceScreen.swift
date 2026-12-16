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
    public let onOpenDevSettings: () -> Void

    public init(
        vm: ConversationViewModel,
        walkieRoomPaired: Bool = false,
        onOpenWalkie: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenDevSettings: @escaping () -> Void = {}
    ) {
        self.vm = vm
        self.walkieRoomPaired = walkieRoomPaired
        self.onOpenWalkie = onOpenWalkie
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenDevSettings = onOpenDevSettings
    }

    private var topLang: LanguageCode {
        vm.panesSwapped ? vm.partnerLangCode : .th
    }

    private var bottomLang: LanguageCode {
        vm.panesSwapped ? .th : vm.partnerLangCode
    }

    private var isManualBusy: Bool {
        vm.liveMode == "manual" && vm.activeManualSpeaker != nil
    }

    public var body: some View {
        ZStack(alignment: .bottom) {
            GeometryReader { geo in
                let useHorizontalSplit = vm.sideBySide && (geo.size.width > geo.size.height || hSizeClass == .regular)

                if useHorizontalSplit {
                    HStack(spacing: 0) {
                        paneView(for: topLang, isBottomPane: false, isHorizontalSplit: true, containerHeight: geo.size.height)
                            .id(topLang)
                        centerSpine(isVertical: true)
                        paneView(for: bottomLang, isBottomPane: true, isHorizontalSplit: true, containerHeight: geo.size.height)
                            .id(bottomLang)
                    }
                } else {
                    VStack(spacing: 0) {
                        // Top pane background fills physical top bezel OUTSIDE 180° rotation so it never bleeds over the center spine.
                        paneView(for: topLang, isBottomPane: false, isHorizontalSplit: false, containerHeight: geo.size.height)
                            .id(topLang)
                            .rotationEffect(.degrees(180))
                            .background {
                                KhuuTheme.paneBackground(for: topLang, colorScheme)
                                    .ignoresSafeArea(edges: .top)
                            }

                        centerSpine(isVertical: false)

                        paneView(for: bottomLang, isBottomPane: true, isHorizontalSplit: false, containerHeight: geo.size.height)
                            .id(bottomLang)
                    }
                }
            }
            .background(KhuuTheme.canvasBackground(colorScheme))

            if vm.isStreamStalled || vm.liveState == .reconnecting {
                Text("Reconnecting…")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Tw.amber600.opacity(0.92), in: Capsule())
                    .padding(.top, 10)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .accessibilityLabel("Reconnecting live translation")
            }

            // Position Diagnostics HUD cleanly near bottom-center above the bottom dock so it never blocks the rotated top dock.
            if vm.devSettings.enabled && vm.devSettings.showHud {
                LiveDiagnosticsHudView(
                    diagnostics: vm.diagnostics,
                    audioRoute: vm.audioRoute,
                    onOpenDevSettings: onOpenDevSettings
                )
                .padding(.horizontal, 14)
                .padding(.bottom, 76)
            }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: vm.liveState == .listening) { _, isListening in
            isListening && vm.settings.hapticsEnabled
        }
    }

    private func centerSpine(isVertical: Bool) -> some View {
        // Notice: `vm.audioLevel` is NOT read here — `LiveAudioBarsView` reads it in a leaf view to prevent 20 Hz full-screen re-renders.
        CenterControlSpineView(
            mainLang: bottomLang,
            partnerLang: vm.settings.partnerLanguage,
            tone: vm.settings.defaultTone,
            autoPlayAudio: vm.settings.autoPlayAudio,
            engineSummary: vm.settings.engineSummary(),
            liveState: vm.liveState,
            isAutoLiveActive: vm.isAutoLiveActive,
            isManualBusy: isManualBusy,
            isMicMuted: vm.isMicMuted,
            audioMeterVM: vm,
            sideBySide: vm.sideBySide,
            isVertical: isVertical,
            gatheringMode: vm.settings.gatheringMode,
            walkieRoomPaired: walkieRoomPaired,
            hasTurns: !vm.turns.isEmpty,
            hapticsEnabled: vm.settings.hapticsEnabled,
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

    private func paneView(for lang: LanguageCode, isBottomPane: Bool, isHorizontalSplit: Bool, containerHeight: CGFloat) -> some View {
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
            isHorizontalSplit: isHorizontalSplit,
            panesSwapped: vm.panesSwapped,
            containerHeight: containerHeight,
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
            isVoiceDetected: vm.isVoiceDetected,
            isSendingText: vm.isSendingText,
            audioMeterVM: vm,
            replayingTurnId: vm.replayingTurnId,
            replayingSlow: vm.replayingSlow,
            activeHealthBanner: isBottomPane ? vm.activeHealthBanner : nil,
            settings: $vm.settings,
            speakerMemory: $vm.speakerMemory,
            onChangePartnerLanguage: { vm.setPartnerLanguage($0) },
            onSwapSides: { vm.togglePanesSwapped() },
            onSwapGenders: {
                let prevEn = vm.settings.enSpeakerGender
                vm.settings.enSpeakerGender = vm.settings.thSpeakerGender
                vm.settings.thSpeakerGender = prevEn
                vm.persistSettings()
            },
            onOpenLiveSettings: onOpenLiveSettings,
            onPersistSettings: { vm.persistSettings() },
            onPersistMemory: { vm.persistSpeakerMemory() },
            onManualTap: {
                if vm.liveMode == "manual" && vm.activeManualSpeaker == lang {
                    vm.finishManualTurn()
                }
            },
            onManualPressStart: {
                vm.beginManualTurn(for: lang)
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
                await vm.correctTurn(turnId: id, correctedOriginal: clean)
            },
            onDismissHealth: {
                vm.dismissHealthBanner()
            },
            onSwitchToPtt: {
                vm.switchToPushToTalk()
            },
            uncertainConfidenceThreshold: vm.devSettings.enabled ? vm.devSettings.client.uncertainConfidenceThreshold : 0.75,
            isCheckingMeaning: vm.checkingMeaningTurnId != nil,
            onCheckMeaning: { turn in
                Task { @MainActor in
                    _ = await vm.backTranslateTurn(turn)
                }
            }
        )
    }

    private func pickLivePreview(for lang: LanguageCode) -> LiveTurnSnapshot? {
        if vm.isHoldingFinalizedTurn { return nil }
        let resolved = vm.activeTurns.map {
            LiveTurnLanguageResolver.resolve(
                $0,
                partnerLang: vm.partnerLangCode,
                activeManualSpeaker: vm.liveMode == "manual" ? vm.activeManualSpeaker : nil
            )
        }
        if let incoming = resolved.first(where: { $0.targetLang == lang && !$0.output.isEmpty }) {
            return incoming
        }
        if let speaking = resolved.last(where: { $0.sourceLang == lang }) {
            return speaking
        }
        if let pending = resolved.last(where: { $0.targetLang == lang }) {
            return pending
        }
        return nil
    }
}
