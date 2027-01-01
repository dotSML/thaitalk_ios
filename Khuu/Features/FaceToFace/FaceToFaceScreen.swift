import KhuuCore
import SwiftUI

/// Primary Face-to-Face dual-pane screen (across-the-table 180° top rotation + side-by-side horizontal split).
public struct FaceToFaceScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled

    @Bindable public var vm: ConversationViewModel
    public let walkieRoomPaired: Bool
    public let onOpenWalkie: () -> Void
    public let onOpenTranslate: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onOpenServerSettings: () -> Void
    public let onOpenDevSettings: () -> Void

    @State private var composerDrafts: [LanguageCode: String] = [:]
    @State private var paneStates = FaceToFacePaneStateStore()
    @State private var showClearConfirm = false

    public init(
        vm: ConversationViewModel,
        walkieRoomPaired: Bool = false,
        onOpenWalkie: @escaping () -> Void,
        onOpenTranslate: @escaping () -> Void = {},
        onOpenLiveSettings: @escaping () -> Void,
        onOpenServerSettings: @escaping () -> Void,
        onOpenDevSettings: @escaping () -> Void = {}
    ) {
        self.vm = vm
        self.walkieRoomPaired = walkieRoomPaired
        self.onOpenWalkie = onOpenWalkie
        self.onOpenTranslate = onOpenTranslate
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onOpenServerSettings = onOpenServerSettings
        self.onOpenDevSettings = onOpenDevSettings
    }

    /// Show the orange Reconnecting banner only during actual socket reconnects.
    /// Brief turn stalls (`isStreamStalled`) while the WebSocket is still connected must not show it.
    internal static func shouldShowReconnectingBanner(liveState: LiveStreamState, isStreamStalled: Bool) -> Bool {
        liveState == .reconnecting
    }

    private var topLang: LanguageCode {
        vm.panesSwapped ? vm.partnerLangCode : .th
    }

    private var bottomLang: LanguageCode {
        vm.panesSwapped ? .th : vm.partnerLangCode
    }

    private var isManualBusy: Bool {
        vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker != nil
    }

    private var effectiveModelSupportsToneAndMemory: Bool {
        vm.settings.effectiveLiveModel(capabilities: vm.sessionConnection.capabilities).supportsToneAndMemory
    }

    private var engineSummary: String {
        vm.settings.engineSummary(capabilities: vm.sessionConnection.capabilities)
    }

    public var body: some View {
        let resolvedActiveTurns = resolveActiveTurnsOnce()
        GeometryReader { geo in
            let spineWidth = CenterControlSpineView.verticalWidth
            let useHorizontalSplit = vm.sideBySide
            let topShouldRotate = !useHorizontalSplit && !voiceOverEnabled
            let paneWidth: CGFloat = useHorizontalSplit
                ? max(0, (geo.size.width - spineWidth) / 2)
                : geo.size.width
            let layout: AnyLayout = useHorizontalSplit
                ? AnyLayout(HStackLayout(spacing: 0))
                : AnyLayout(VStackLayout(spacing: 0))

            layout {
                // Same child structure/identity regardless of layout so Side-by-Side
                // toggling preserves pane @State (drafts, profile card, fix editor).
                paneView(
                    for: topLang,
                    isBottomPane: false,
                    isHorizontalSplit: useHorizontalSplit,
                    containerHeight: geo.size.height,
                    isTopPaneRotated: topShouldRotate,
                    resolvedActiveTurns: resolvedActiveTurns
                )
                .frame(width: paneWidth)
                .id(topLang)
                .rotationEffect(.degrees(topShouldRotate ? 180 : 0))
                .background {
                    if !useHorizontalSplit {
                        KhuuTheme.paneBackground(for: topLang, colorScheme)
                            .ignoresSafeArea(edges: .top)
                    }
                }

                centerSpine(isVertical: useHorizontalSplit)

                paneView(
                    for: bottomLang,
                    isBottomPane: true,
                    isHorizontalSplit: useHorizontalSplit,
                    containerHeight: geo.size.height,
                    isTopPaneRotated: false,
                    resolvedActiveTurns: resolvedActiveTurns
                )
                .frame(width: paneWidth)
                .id(bottomLang)
            }
            .overlay(alignment: .top) {
                voiceIsolationWarningOverlay
            }
            .overlay(alignment: .center) {
                if Self.shouldShowReconnectingBanner(liveState: vm.sessionConnection.liveState, isStreamStalled: vm.sessionConnection.isStreamStalled) {
                    let reconnectText = PaneCopy.make(pane: bottomLang, partner: vm.settings.partnerLanguage).reconnecting
                    Text(reconnectText)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(KhuuTheme.warningFill(colorScheme), in: Capsule())
                        .accessibilityLabel(reconnectText)
                        .allowsHitTesting(false)
                }
            }
            .overlay(alignment: useHorizontalSplit ? Alignment.bottomLeading : Alignment.bottom) {
                diagnosticsHudOverlay(useHorizontalSplit: useHorizontalSplit, paneWidth: paneWidth)
            }
        }
        .background(KhuuTheme.canvasBackground(colorScheme))
        .onChange(of: vm.settings.partnerLanguage) { oldValue, _ in
            let oldLang: LanguageCode = oldValue == .et ? .et : .en
            var state = paneStates[oldLang]
            let shouldUnmute = cancelAutoPausedFix(in: &state)
            state.showComposer = false
            state.showProfileCard = false
            paneStates[oldLang] = state
            composerDrafts[oldLang] = nil
            if shouldUnmute {
                vm.toggleMute()
            }
        }
        .confirmationDialog(clearConversationTitle, isPresented: $showClearConfirm, titleVisibility: .visible) {
            Button(clearConversationTitle, role: .destructive) {
                vm.clearConversation()
            }
        }
        .onDisappear {
            cleanUpPaneStatesOnDisappear()
        }
    }

    private func cleanUpPaneStatesOnDisappear() {
        var shouldUnmute = false
        for lang in [LanguageCode.th, vm.partnerLangCode] {
            var state = paneStates[lang]
            guard state.hasActiveFix else { continue }
            if cancelAutoPausedFix(in: &state) {
                shouldUnmute = true
            }
            paneStates[lang] = state
        }
        if shouldUnmute {
            vm.toggleMute()
        }
    }

    private func cancelAutoPausedFix(in state: inout FaceToFacePaneState) -> Bool {
        let shouldUnmute = state.autoPausedForFix && vm.sessionConnection.isAutoLiveActive && vm.sessionConnection.isMicMuted
        state.autoPausedForFix = false
        state.cancelFix()
        return shouldUnmute
    }

    @ViewBuilder
    private var voiceIsolationWarningOverlay: some View {
        if vm.sessionConnection.shouldShowVoiceIsolationWarning {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.footnote.weight(.bold))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Voice Isolation is on")
                        .font(.footnote.weight(.bold))
                    Text(SessionConnectionStore.tabletopVoiceIsolationWarningMessage)
                        .font(.caption)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 4)
                Button {
                    vm.dismissVoiceIsolationWarning()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss Voice Isolation warning")
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(KhuuTheme.warningFill(colorScheme), in: RoundedRectangle(cornerRadius: 14))
            .padding(.horizontal, 12)
            .padding(.top, 8)
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder
    private func diagnosticsHudOverlay(useHorizontalSplit: Bool, paneWidth: CGFloat) -> some View {
        if vm.sessionConnection.devSettings.enabled && vm.sessionConnection.devSettings.showHud {
            if useHorizontalSplit {
                // Keep the HUD inside the leading pane so it never covers the center spine.
                LiveDiagnosticsHudView(
                    vm: vm,
                    onOpenDevSettings: onOpenDevSettings
                )
                .frame(maxWidth: max(0, paneWidth - 16))
                .padding(.leading, 8)
                .padding(.bottom, 72)
            } else {
                LiveDiagnosticsHudView(
                    vm: vm,
                    onOpenDevSettings: onOpenDevSettings
                )
                .frame(maxWidth: 720)
                .padding(.horizontal, 14)
                .padding(.bottom, 76)
            }
        }
    }

    private func centerSpine(isVertical: Bool) -> some View {
        // Notice: audio meter state is read only inside `LiveAudioBarsView` / `AudioMeterBarsLeaf` leaves so 20–60 Hz updates never re-render this screen.
        CenterControlSpineView(
            mainLang: bottomLang,
            partnerLang: vm.settings.partnerLanguage,
            tone: vm.settings.defaultTone,
            autoPlayAudio: vm.settings.autoPlayAudio,
            engineSummary: engineSummary,
            liveState: vm.sessionConnection.liveState,
            isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
            isManualBusy: isManualBusy,
            isMicMuted: vm.sessionConnection.isMicMuted,
            audioMeterVM: vm,
            audioMeter: vm.audioMeter,
            sideBySide: vm.sideBySide,
            isVertical: isVertical,
            gatheringMode: vm.settings.gatheringMode,
            walkieRoomPaired: walkieRoomPaired,
            hasTurns: !vm.transcriptStage.turns.isEmpty,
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
            onOpenTranslate: onOpenTranslate,
            onOpenServerSettings: onOpenServerSettings,
            onClearTurns: { showClearConfirm = true },
            keepScreenAwake: vm.settings.keepScreenAwake,
            onToggleKeepScreenAwake: { vm.toggleKeepScreenAwake() },
            supportsToneAndMemory: effectiveModelSupportsToneAndMemory
        )
    }

    private var clearConversationTitle: String {
        SpineCopy.make(
            mainLang: bottomLang,
            tone: vm.settings.defaultTone,
            engineSummary: engineSummary,
            isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
            isLiveMuted: vm.sessionConnection.isMicMuted,
            voiceEnabled: vm.settings.autoPlayAudio
        ).clearAria
    }

    private func paneView(
        for lang: LanguageCode,
        isBottomPane: Bool,
        isHorizontalSplit: Bool,
        containerHeight: CGFloat,
        isTopPaneRotated: Bool,
        resolvedActiveTurns: [LiveTurnSnapshot]
    ) -> some View {
        let isThai = lang == .th
        let name = isThai ? vm.settings.thSpeakerName : vm.settings.enSpeakerName
        let partner = isThai ? vm.settings.enSpeakerName : vm.settings.thSpeakerName
        let gender = isThai ? vm.settings.thSpeakerGender : vm.settings.enSpeakerGender
        let preview = pickLivePreview(for: lang, resolvedActiveTurns: resolvedActiveTurns)
        let isManualHere = vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker == lang
        let isManualTranslatingHere = isManualHere && vm.sessionConnection.liveState == .translating
        let paneStateBinding = Binding<FaceToFacePaneState>(
            get: { paneStates[lang] },
            set: { paneStates[lang] = $0 }
        )

        return PartnerPaneView(
            lang: lang,
            partnerLanguage: vm.settings.partnerLanguage,
            speakerName: name,
            partnerName: partner,
            speakerGender: gender,
            isBottomPane: isBottomPane,
            isHorizontalSplit: isHorizontalSplit,
            isTopPaneRotated: isTopPaneRotated,
            panesSwapped: vm.panesSwapped,
            containerHeight: containerHeight,
            turns: vm.transcriptStage.turns,
            selectedIndexFromEnd: $vm.viewingTurnIndexFromEnd,
            paneState: paneStateBinding,
            livePreview: preview,
            showPhonetics: vm.settings.showPhonetics,
            isAutoLiveActive: vm.sessionConnection.isAutoLiveActive,
            liveState: vm.sessionConnection.liveState,
            isPlayingLiveAudio: vm.isPlayingLiveAudio,
            activePlaybackTargetLang: vm.activePlaybackTargetLang,
            isManualActiveForThisPane: isManualHere,
            isManualBusyElsewhere: vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker != nil && vm.sessionConnection.activeManualSpeaker != lang,
            isManualTranslating: isManualTranslatingHere,
            isYourTurn: vm.isYourTurn(for: lang),
            recordingElapsedSeconds: vm.transcriptStage.recordingElapsedSeconds,
            isMicMuted: vm.sessionConnection.isMicMuted,
            isSendingText: vm.transcriptStage.isSendingText,
            audioMeterVM: vm,
            audioMeter: vm.audioMeter,
            replayingTurnId: vm.transcriptStage.replayingTurnId,
            replayingSlow: vm.transcriptStage.replayingSlow,
            activeHealthBanner: isBottomPane ? vm.sessionConnection.activeHealthBanner : nil,
            settings: $vm.settings,
            speakerMemory: $vm.speakerMemory,
            draftText: Binding(
                get: { composerDrafts[lang] ?? "" },
                set: { composerDrafts[lang] = $0 }
            ),
            onNeedsUprightEditing: {
                if isTopPaneRotated {
                    vm.togglePanesSwapped()
                }
            },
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
                if vm.sessionConnection.liveMode == "manual" && vm.sessionConnection.activeManualSpeaker == lang {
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
            onSendText: { text, completion in
                Task { @MainActor in
                    let succeeded = await vm.sendTextTurn(text: text, speaker: lang)
                    completion(succeeded)
                }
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
            onRequestClearConversation: {
                showClearConfirm = true
            },
            uncertainConfidenceThreshold: vm.sessionConnection.devSettings.enabled ? vm.sessionConnection.devSettings.client.uncertainConfidenceThreshold : 0.75,
            checkingMeaningTurnId: vm.transcriptStage.checkingMeaningTurnId,
            onCheckMeaning: { turn in
                Task { @MainActor in
                    _ = await vm.backTranslateTurn(turn)
                }
            },
            onEnsurePhonetic: { turn in
                vm.ensurePhonetic(for: turn)
            },
            supportsToneAndMemory: effectiveModelSupportsToneAndMemory
        )
    }

    private func resolveActiveTurnsOnce() -> [LiveTurnSnapshot] {
        let activeTurns = vm.transcriptStage.activeTurns
        guard !activeTurns.isEmpty else { return [] }
        let activeManualSpeaker = vm.sessionConnection.liveMode == "manual"
            ? vm.sessionConnection.activeManualSpeaker
            : nil
        let partnerLang = vm.partnerLangCode
        return activeTurns.map {
            LiveTurnLanguageResolver.resolve(
                $0,
                partnerLang: partnerLang,
                activeManualSpeaker: activeManualSpeaker
            )
        }
    }

    private func pickLivePreview(
        for lang: LanguageCode,
        resolvedActiveTurns: [LiveTurnSnapshot]
    ) -> LiveTurnSnapshot? {
        let resolved = resolvedActiveTurns
        if vm.transcriptStage.isHoldingFinalizedTurn, vm.activePlaybackTargetLang != lang {
            let hasNewSpeech = resolved.contains { turn in
                guard turn.sourceLang == lang || turn.targetLang == lang else { return false }
                let input = turn.input.trimmingCharacters(in: .whitespacesAndNewlines)
                let provisional = (turn.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let output = turn.output.trimmingCharacters(in: .whitespacesAndNewlines)
                return !input.isEmpty || !provisional.isEmpty || !output.isEmpty
            }
            if !hasNewSpeech { return nil }
        }
        if let activeTarget = vm.activePlaybackTargetLang, activeTarget == lang,
           let playing = resolved.last(where: { $0.targetLang == lang && !$0.output.isEmpty }) {
            return playing
        }
        if let incoming = resolved.last(where: { $0.targetLang == lang && !$0.output.isEmpty }) {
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
