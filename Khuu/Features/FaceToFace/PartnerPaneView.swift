import KhuuCore
import SwiftUI

/// One side of the Face-to-Face split screen, composing status header, turn stage, bottom dock, and in-pane profile card.
public struct PartnerPaneView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let lang: LanguageCode
    public let partnerLanguage: PartnerLanguage
    public let copy: PaneCopy
    public let speakerName: String
    public let partnerName: String
    public let speakerGender: SpeakerGender
    public let isBottomPane: Bool
    public let isHorizontalSplit: Bool
    public let isTopPaneRotated: Bool
    public let panesSwapped: Bool
    public let containerHeight: CGFloat

    public let turns: [ConversationTurn]
    @Binding public var selectedIndexFromEnd: Int
    @Binding public var paneState: FaceToFacePaneState
    public let livePreview: LiveTurnSnapshot?
    public let showPhonetics: Bool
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
    public let replayingTurnId: String?
    public let replayingSlow: Bool
    public let activeHealthBanner: LiveHealthEvent?
    public let uncertainConfidenceThreshold: Double
    public let checkingMeaningTurnId: String?
    public let onCheckMeaning: ((ConversationTurn) -> Void)?
    public let onEnsurePhonetic: (ConversationTurn) -> Void

    @Binding public var settings: UserSettings
    @Binding public var speakerMemory: SpeakerMemory
    @Binding public var draftText: String
    public let supportsToneAndMemory: Bool
    public let onNeedsUprightEditing: () -> Void

    public let onChangePartnerLanguage: (PartnerLanguage) -> Void
    public let onSwapSides: () -> Void
    public let onSwapGenders: () -> Void
    public let onOpenLiveSettings: () -> Void
    public let onPersistSettings: () -> Void
    public let onPersistMemory: () -> Void
    public let onManualTap: () -> Void
    public let onManualPressStart: () -> Void
    public let onManualPressEnd: () -> Void
    public let onCancelManual: () -> Void
    public let onToggleLiveMute: () -> Void
    public let onInterruptLive: () -> Void
    public let onCommitLiveTurn: () -> Void
    public let onSendText: (String, @escaping (Bool) -> Void) -> Void
    public let onReplay: (ConversationTurn, Bool) -> Void
    public let onSpeakAlternative: (String, LanguageCode) -> Void
    public let onCorrectTurn: (String, String) async -> Bool
    public let onDismissHealth: () -> Void
    public let onSwitchToPtt: () -> Void
    public let onRequestClearConversation: (() -> Void)?

    @FocusState private var isFixFocused: Bool
    @FocusState private var isComposerFocused: Bool

    public init(
        lang: LanguageCode,
        partnerLanguage: PartnerLanguage,
        speakerName: String,
        partnerName: String,
        speakerGender: SpeakerGender,
        isBottomPane: Bool,
        isHorizontalSplit: Bool,
        isTopPaneRotated: Bool = false,
        panesSwapped: Bool,
        containerHeight: CGFloat,
        turns: [ConversationTurn],
        selectedIndexFromEnd: Binding<Int>,
        paneState: Binding<FaceToFacePaneState>,
        livePreview: LiveTurnSnapshot?,
        showPhonetics: Bool,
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
        isVoiceDetected: Bool = false,
        isSendingText: Bool,
        audioLevel: Double = 0,
        audioMeterVM: ConversationViewModel? = nil,
        audioMeter: AudioMeterStore? = nil,
        replayingTurnId: String?,
        replayingSlow: Bool,
        activeHealthBanner: LiveHealthEvent?,
        settings: Binding<UserSettings>,
        speakerMemory: Binding<SpeakerMemory>,
        draftText: Binding<String>,
        onNeedsUprightEditing: @escaping () -> Void = {},
        onChangePartnerLanguage: @escaping (PartnerLanguage) -> Void,
        onSwapSides: @escaping () -> Void,
        onSwapGenders: @escaping () -> Void,
        onOpenLiveSettings: @escaping () -> Void,
        onPersistSettings: @escaping () -> Void,
        onPersistMemory: @escaping () -> Void,
        onManualTap: @escaping () -> Void,
        onManualPressStart: @escaping () -> Void,
        onManualPressEnd: @escaping () -> Void,
        onCancelManual: @escaping () -> Void,
        onToggleLiveMute: @escaping () -> Void,
        onInterruptLive: @escaping () -> Void,
        onCommitLiveTurn: @escaping () -> Void,
        onSendText: @escaping (String, @escaping (Bool) -> Void) -> Void,
        onReplay: @escaping (ConversationTurn, Bool) -> Void,
        onSpeakAlternative: @escaping (String, LanguageCode) -> Void,
        onCorrectTurn: @escaping (String, String) async -> Bool,
        onDismissHealth: @escaping () -> Void,
        onSwitchToPtt: @escaping () -> Void,
        onRequestClearConversation: (() -> Void)? = nil,
        uncertainConfidenceThreshold: Double = UncertainTextSegmenter.defaultConfidenceThreshold,
        checkingMeaningTurnId: String? = nil,
        onCheckMeaning: ((ConversationTurn) -> Void)? = nil,
        onEnsurePhonetic: @escaping (ConversationTurn) -> Void = { _ in },
        supportsToneAndMemory: Bool = true
    ) {
        self.lang = lang
        self.partnerLanguage = partnerLanguage
        self.copy = PaneCopy.make(pane: lang, partner: partnerLanguage)
        self.speakerName = speakerName
        self.partnerName = partnerName
        self.speakerGender = speakerGender
        self.isBottomPane = isBottomPane
        self.isHorizontalSplit = isHorizontalSplit
        self.isTopPaneRotated = isTopPaneRotated
        self.panesSwapped = panesSwapped
        self.containerHeight = containerHeight
        self.turns = turns
        self._selectedIndexFromEnd = selectedIndexFromEnd
        self._paneState = paneState
        self.livePreview = livePreview
        self.showPhonetics = showPhonetics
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
        self.replayingTurnId = replayingTurnId
        self.replayingSlow = replayingSlow
        self.activeHealthBanner = activeHealthBanner
        self.uncertainConfidenceThreshold = uncertainConfidenceThreshold
        self.checkingMeaningTurnId = checkingMeaningTurnId
        self.onCheckMeaning = onCheckMeaning
        self.onEnsurePhonetic = onEnsurePhonetic
        self._settings = settings
        self._speakerMemory = speakerMemory
        self._draftText = draftText
        self.onNeedsUprightEditing = onNeedsUprightEditing
        self.onChangePartnerLanguage = onChangePartnerLanguage
        self.onSwapSides = onSwapSides
        self.onSwapGenders = onSwapGenders
        self.onOpenLiveSettings = onOpenLiveSettings
        self.onPersistSettings = onPersistSettings
        self.onPersistMemory = onPersistMemory
        self.onManualTap = onManualTap
        self.onManualPressStart = onManualPressStart
        self.onManualPressEnd = onManualPressEnd
        self.onCancelManual = onCancelManual
        self.onToggleLiveMute = onToggleLiveMute
        self.onInterruptLive = onInterruptLive
        self.onCommitLiveTurn = onCommitLiveTurn
        self.onSendText = onSendText
        self.onReplay = onReplay
        self.onSpeakAlternative = onSpeakAlternative
        self.onCorrectTurn = onCorrectTurn
        self.onDismissHealth = onDismissHealth
        self.onSwitchToPtt = onSwitchToPtt
        self.onRequestClearConversation = onRequestClearConversation
        self.supportsToneAndMemory = supportsToneAndMemory
    }

    private var displayedTurn: ConversationTurn? {
        guard !turns.isEmpty else { return nil }
        let clampedOffset = max(0, min(turns.count - 1, selectedIndexFromEnd))
        return turns[turns.count - 1 - clampedOffset]
    }

    private var previousTurnSubtitle: String? {
        guard turns.count >= 2, selectedIndexFromEnd == 0 else { return nil }
        let prev = turns[turns.count - 2]
        let txt = PaneTurnText.isTargetSide(of: prev, for: lang) ? prev.translatedText : prev.originalText
        return txt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : txt
    }

    /// True only when this pane is the one receiving/speaking active playback. When
    /// `activePlaybackTargetLang` is known, the other pane must not also light up green.
    nonisolated static func isReceivingOrSpeaking(
        livePreview: LiveTurnSnapshot?,
        paneLang: LanguageCode,
        isPlayingLiveAudio: Bool,
        activePlaybackTargetLang: LanguageCode?
    ) -> Bool {
        if let activePlaybackTargetLang, activePlaybackTargetLang != paneLang {
            return false
        }
        if let live = livePreview, live.targetLang == paneLang {
            return !live.output.isEmpty || isPlayingLiveAudio
        }
        return isPlayingLiveAudio
    }

    private var borderState: PaneBorderState {
        if isManualActiveForThisPane && liveState == .speaking {
            return .recording
        }
        if isAutoLiveActive {
            if let live = livePreview {
                if Self.isReceivingOrSpeaking(
                    livePreview: live,
                    paneLang: lang,
                    isPlayingLiveAudio: isPlayingLiveAudio,
                    activePlaybackTargetLang: activePlaybackTargetLang
                ) {
                    return .receivingOrSpeaking
                }
                if live.sourceLang == lang {
                    return .autoSpeakingHere
                }
            }
            if Self.isReceivingOrSpeaking(
                livePreview: nil,
                paneLang: lang,
                isPlayingLiveAudio: isPlayingLiveAudio,
                activePlaybackTargetLang: activePlaybackTargetLang
            ) {
                return .receivingOrSpeaking
            }
            return .autoIdle
        }
        if isYourTurn && !isManualBusyElsewhere {
            return .yourTurn
        }
        return .idle
    }

    private var canNavigateHistory: Bool {
        turns.count > 1 && !isAutoLiveActive && !isManualTranslating
    }

    private var canMovePrevious: Bool {
        canNavigateHistory && KhuuAccessibility.canMoveToPreviousTurn(
            selectedIndexFromEnd: selectedIndexFromEnd,
            turnCount: turns.count
        )
    }

    private var canMoveNext: Bool {
        canNavigateHistory && KhuuAccessibility.canMoveToNextTurn(
            selectedIndexFromEnd: selectedIndexFromEnd,
            turnCount: turns.count
        )
    }

    private var replayableTurn: ConversationTurn? {
        guard let turn = displayedTurn,
              paneState.editingTurnId != turn.id,
              !turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        return turn
    }

    private var replayableTurnAria: String {
        guard let turn = replayableTurn else { return copy.listenAria }
        return KhuuAccessibility.replayLabel(for: turn, partnerLanguage: partnerLanguage)
    }

    private var replayableTurnSlowAria: String {
        guard let turn = replayableTurn else { return copy.slowAria }
        return KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: turn.targetLang)
    }

    private func openProfile() {
        onNeedsUprightEditing()
        withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.85)) {
            paneState.showProfileCard.toggle()
        }
    }

    private func requestClearConversation() {
        onRequestClearConversation?()
    }

    private func replayDisplayedTurn(slow: Bool) {
        guard let turn = replayableTurn else { return }
        onReplay(turn, slow)
    }

    private func moveHistory(by delta: Int) {
        guard canNavigateHistory else { return }
        selectedIndexFromEnd = KhuuAccessibility.selectedIndexFromEnd(
            afterMoving: delta,
            from: selectedIndexFromEnd,
            turnCount: turns.count
        )
    }

    private func toggleLiveMuteIfAvailable() {
        guard isAutoLiveActive else { return }
        onToggleLiveMute()
    }

    private var safeEdges: Edge.Set {
        isHorizontalSplit
            ? [.top, .bottom]
            : (isBottomPane ? .bottom : [])
    }

    private var checkMeaningAction: (() -> Void)? {
        guard let onCheckMeaning, let turn = displayedTurn else { return nil }
        return { onCheckMeaning(turn) }
    }

    private var statusActionsView: some View {
        PartnerStatusActionsView(
            lang: lang,
            copy: copy,
            partnerLanguage: partnerLanguage,
            speakerName: speakerName,
            partnerName: partnerName,
            speakerGender: speakerGender,
            turns: turns,
            selectedIndexFromEnd: $selectedIndexFromEnd,
            displayedTurn: displayedTurn,
            livePreview: livePreview,
            isAutoLiveActive: isAutoLiveActive,
            liveState: liveState,
            isPlayingLiveAudio: isPlayingLiveAudio,
            activePlaybackTargetLang: activePlaybackTargetLang,
            isManualActiveForThisPane: isManualActiveForThisPane,
            isManualBusyElsewhere: isManualBusyElsewhere,
            isManualTranslating: isManualTranslating,
            isYourTurn: isYourTurn,
            recordingElapsedSeconds: recordingElapsedSeconds,
            isMicMuted: isMicMuted,
            isVoiceDetected: isVoiceDetected,
            audioMeter: audioMeter,
            replayingTurnId: replayingTurnId,
            replayingSlow: replayingSlow,
            editingTurnId: paneState.editingTurnId,
            isCheckingMeaning: checkingMeaningTurnId != nil && checkingMeaningTurnId == displayedTurn?.id,
            onOpenProfile: openProfile,
            onChangePartnerLanguage: onChangePartnerLanguage,
            onToggleLiveMute: onToggleLiveMute,
            onInterruptLive: onInterruptLive,
            onReplay: onReplay,
            onBeginFix: beginFix,
            onCheckMeaning: checkMeaningAction
        )
    }

    private var turnStageView: some View {
        PartnerTurnStageView(
            lang: lang,
            copy: copy,
            isBottomPane: isBottomPane,
            isHorizontalSplit: isHorizontalSplit,
            isRotated: isTopPaneRotated,
            panesSwapped: panesSwapped,
            containerHeight: containerHeight,
            displayedTurn: displayedTurn,
            previousTurnSubtitle: previousTurnSubtitle,
            livePreview: livePreview,
            showPhonetics: showPhonetics,
            isAutoLiveActive: isAutoLiveActive,
            isManualActiveForThisPane: isManualActiveForThisPane,
            isManualTranslating: isManualTranslating,
            isYourTurn: isYourTurn,
            confidenceThreshold: uncertainConfidenceThreshold,
            editingTurnId: $paneState.editingTurnId,
            editDraft: $paneState.editDraft,
            isSavingFix: paneState.isSavingFix,
            isFixFocused: $isFixFocused,
            onBeginFix: beginFix,
            onCancelFix: cancelFix,
            onSaveFix: saveFix,
            onSpeakAlternative: onSpeakAlternative,
            onSwapSides: onSwapSides,
            partnerLanguage: partnerLanguage,
            onReplay: onReplay
        )
    }

    private var bottomDockView: some View {
        PartnerBottomDockView(
            lang: lang,
            copy: copy,
            isBottomPane: isBottomPane,
            containerHeight: containerHeight,
            isAutoLiveActive: isAutoLiveActive,
            liveState: liveState,
            isPlayingLiveAudio: isPlayingLiveAudio,
            activePlaybackTargetLang: activePlaybackTargetLang,
            isManualActiveForThisPane: isManualActiveForThisPane,
            isManualBusyElsewhere: isManualBusyElsewhere,
            isManualTranslating: isManualTranslating,
            isYourTurn: isYourTurn,
            recordingElapsedSeconds: recordingElapsedSeconds,
            isMicMuted: isMicMuted,
            isVoiceDetected: isVoiceDetected,
            isSendingText: isSendingText,
            audioLevel: audioLevel,
            audioMeterVM: audioMeterVM,
            audioMeter: audioMeter,
            activeHealthBanner: activeHealthBanner,
            showComposer: $paneState.showComposer,
            draftText: $draftText,
            isComposerFocused: $isComposerFocused,
            onNeedsUprightEditing: onNeedsUprightEditing,
            onManualTap: onManualTap,
            onManualPressStart: onManualPressStart,
            onManualPressEnd: onManualPressEnd,
            onCancelManual: onCancelManual,
            onToggleLiveMute: onToggleLiveMute,
            onInterruptLive: onInterruptLive,
            onCommitLiveTurn: onCommitLiveTurn,
            onSendText: onSendText,
            onDismissHealth: onDismissHealth,
            onSwitchToPtt: onSwitchToPtt
        )
    }

    private var paneContent: some View {
        VStack(spacing: hSizeClass == .regular ? 10 : 6) {
            statusActionsView
            turnStageView
            bottomDockView
        }
        .padding(.horizontal, hSizeClass == .regular ? 24 : 16)
        .padding(.top, isBottomPane ? 12 : 14)
        .padding(.bottom, isBottomPane ? 12 : 14)
        .accessibilityHidden(paneState.showProfileCard)
    }

    private var profileCardOverlay: some View {
        PartnerProfileCardView(
            lang: lang,
            copy: copy,
            isBottomPane: isBottomPane,
            isHorizontalSplit: isHorizontalSplit,
            partnerLanguage: partnerLanguage,
            speakerName: lang == .th ? $settings.thSpeakerName : $settings.enSpeakerName,
            speakerGender: lang == .th ? $settings.thSpeakerGender : $settings.enSpeakerGender,
            autoPlayAudio: $settings.autoPlayAudio,
            appearance: $settings.appearance,
            speakerMemory: $speakerMemory,
            partnerProfile: $settings.partnerProfile,
            onChangePartnerLanguage: onChangePartnerLanguage,
            onSwapGenders: onSwapGenders,
            onSwapSides: onSwapSides,
            onOpenLiveSettings: onOpenLiveSettings,
            onPersistSettings: onPersistSettings,
            onPersistMemory: onPersistMemory,
            onClose: {
                closeProfileCard()
            },
            supportsToneAndMemory: supportsToneAndMemory
        )
        .padding(16)
        .transition(reduceMotion ? .opacity : .scale(scale: 0.96).combined(with: .opacity))
    }

    private var paneBackgroundView: some View {
        KhuuTheme.paneBackground(for: lang, colorScheme)
            .ignoresSafeArea(edges: safeEdges)
    }

    private var paneBorderView: some View {
        RoundedRectangle(cornerRadius: 22, style: .continuous)
            .stroke(
                KhuuTheme.turnBorderColor(borderState, lang: lang, colorScheme),
                lineWidth: borderState == .idle ? 0 : 2
            )
            .padding(.horizontal, hSizeClass == .regular ? 12 : 8)
            .padding(.vertical, 6)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: borderState)
    }

    private var paneZStack: some View {
        ZStack {
            paneBackgroundView
            paneBorderView
            paneContent
            if paneState.showProfileCard {
                Color.black.opacity(0.24)
                    .ignoresSafeArea(edges: safeEdges)
                    .onTapGesture {
                        closeProfileCard()
                    }
                    .accessibilityHidden(true)
                profileCardOverlay
            }
        }
    }

    private var accessiblePaneBase: some View {
        paneZStack
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()
            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(copy.sectionAria)
            .accessibilityAction(named: Text(isHorizontalSplit ? copy.swapSidesHorizontal : copy.swapSides)) {
                onSwapSides()
            }
    }

    private var paneWithReplayActions: some View {
        accessiblePaneBase.if(replayableTurn != nil) { view in
            view
                .accessibilityAction(named: Text(replayableTurnAria)) {
                    replayDisplayedTurn(slow: false)
                }
                .accessibilityAction(named: Text(replayableTurnSlowAria)) {
                    replayDisplayedTurn(slow: true)
                }
        }
    }

    private var paneWithPreviousAction: some View {
        paneWithReplayActions.if(canMovePrevious) { view in
            view.accessibilityAction(named: Text(copy.prevTurnAria)) {
                moveHistory(by: 1)
            }
        }
    }

    private var paneWithNextAction: some View {
        paneWithPreviousAction.if(canMoveNext) { view in
            view.accessibilityAction(named: Text(copy.nextTurnAria)) {
                moveHistory(by: -1)
            }
        }
    }

    private var paneWithMicAction: some View {
        paneWithNextAction.if(isAutoLiveActive) { view in
            view.accessibilityAction(
                named: Text(isMicMuted ? copy.a11yResumeMicLabel : copy.a11yPauseMicLabel)
            ) {
                toggleLiveMuteIfAvailable()
            }
        }
    }

    private var paneWithHealthAction: some View {
        paneWithMicAction.if(activeHealthBanner != nil) { view in
            view.accessibilityAction(named: Text(copy.dismissHealthAria)) {
                onDismissHealth()
            }
        }
    }

    private var paneWithClearAction: some View {
        paneWithHealthAction.if(onRequestClearConversation != nil && !turns.isEmpty) { view in
            view.accessibilityAction(named: Text(copy.gathering.clearHistoryAria)) {
                requestClearConversation()
            }
        }
    }

    public var body: some View {
        // When rotated 180° (top pane in vertical split), FaceToFaceScreen applies the top-bezel background
        // outside `.rotationEffect` so the pane never bleeds over CenterControlSpineView.
        paneWithClearAction
            .onChange(of: isAutoLiveActive) { _, active in
                if active { paneState.showComposer = false }
            }
            .onChange(of: selectedIndexFromEnd) { _, _ in
                if paneState.editingTurnId != nil {
                    cancelFix()
                }
            }
            .onChange(of: turns.count) { _, _ in
                cancelFixIfEditedTurnMissing()
            }
            .onChange(of: turns.first?.id) { _, _ in
                cancelFixIfEditedTurnMissing()
            }
            .onChange(of: turns.last?.id) { _, _ in
                cancelFixIfEditedTurnMissing()
            }
            .onAppear {
                if let turn = displayedTurn { onEnsurePhonetic(turn) }
            }
            .onChange(of: displayedTurn?.id) { _, _ in
                if let turn = displayedTurn { onEnsurePhonetic(turn) }
            }
            .onChange(of: showPhonetics) { _, show in
                if show, let turn = displayedTurn { onEnsurePhonetic(turn) }
            }
    }

    // MARK: - Fix Flow

    private func beginFix(_ turn: ConversationTurn) {
        onNeedsUprightEditing()
        if isAutoLiveActive && !isMicMuted {
            onToggleLiveMute()
            paneState.autoPausedForFix = true
        }
        paneState.editDraft = turn.originalText
        paneState.editingTurnId = turn.id
    }

    private func closeProfileCard() {
        withAnimation(reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.88)) {
            paneState.showProfileCard = false
        }
    }

    private func cancelFixIfEditedTurnMissing() {
        guard let id = paneState.editingTurnId else { return }
        if !turns.contains(where: { $0.id == id }) {
            cancelFix()
        }
    }

    private func cancelFix() {
        let wasAutoPaused = paneState.autoPausedForFix
        paneState.cancelFix()
        paneState.autoPausedForFix = false
        isFixFocused = false
        restoreLiveMuteIfAutoPaused(wasAutoPaused)
    }

    private func restoreLiveMuteIfAutoPaused(_ wasAutoPaused: Bool) {
        if wasAutoPaused && isAutoLiveActive && isMicMuted {
            onToggleLiveMute()
        }
    }

    private func saveFix() {
        guard let id = paneState.editingTurnId, !paneState.isSavingFix else { return }
        let clean = paneState.editDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        paneState.isSavingFix = true
        Task {
            let ok = await onCorrectTurn(id, clean)
            paneState.isSavingFix = false
            if ok {
                let wasAutoPaused = paneState.autoPausedForFix
                paneState.cancelFix()
                paneState.autoPausedForFix = false
                isFixFocused = false
                restoreLiveMuteIfAutoPaused(wasAutoPaused)
            }
        }
    }
}
