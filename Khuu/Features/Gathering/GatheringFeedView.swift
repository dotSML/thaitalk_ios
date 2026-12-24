import KhuuCore
import SwiftUI

/// Two-sided transcript feed for Gathering mode (left-aligned room guests, right-aligned Thai speaker).
public struct GatheringFeedView: View {
    private static let listenAriaByLanguage: [LanguageCode: String] = Dictionary(
        uniqueKeysWithValues: LanguageCode.allCases.map { lang in
            (lang, PaneCopy.make(pane: lang, partner: .en).listenAria)
        }
    )

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable public var vm: ConversationViewModel
    public let copy: PaneCopy
    public let onRequestClearConversation: (() -> Void)?

    private struct ScrollMetrics: Equatable {
        let contentHeight: Int
        let isNearBottom: Bool
    }

    @State private var editingTurnId: String? = nil
    @State private var fixDraft: String = ""
    @State private var isSavingFix: Bool = false
    @State private var autoPausedForFix: Bool = false
    @State private var isNearBottom: Bool = true
    @State private var latestNearBottom: Bool = true
    @State private var isUserScrolling: Bool = false
    @FocusState private var isFixFocused: Bool

    public init(
        vm: ConversationViewModel,
        copy: PaneCopy,
        onRequestClearConversation: (() -> Void)? = nil
    ) {
        self.vm = vm
        self.copy = copy
        self.onRequestClearConversation = onRequestClearConversation
    }

    public var body: some View {
        // Build duplicate-safe speaker lookup once per body evaluation.
        let speakerMap = Dictionary(
            vm.transcriptStage.gatheringSpeakers.map { ($0.speakerId, $0) },
            uniquingKeysWith: { _, latest in latest }
        )

        GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 12) {
                        if vm.transcriptStage.turns.isEmpty && vm.transcriptStage.activeTurns.isEmpty {
                            emptyStateCard(minHeight: max(240, geo.size.height * 0.72))
                        }

                        ForEach(vm.transcriptStage.turns) { turn in
                            turnCard(turn, speakerMap: speakerMap)
                                .id(turn.id)
                                .transition(
                                    reduceMotion
                                        ? .opacity
                                        : .opacity.combined(with: .move(edge: .bottom))
                                )
                        }

                        ForEach(vm.transcriptStage.activeTurns) { live in
                            let resolved = LiveTurnLanguageResolver.resolve(
                                live,
                                partnerLang: vm.partnerLangCode,
                                activeManualSpeaker: vm.sessionConnection.liveMode == "manual" ? vm.sessionConnection.activeManualSpeaker : nil
                            )
                            liveTurnCard(resolved, speakerMap: speakerMap)
                                .id("live-\(live.id)")
                        }

                        Color.clear.frame(height: 1).id("gathering-bottom")
                    }
                    .frame(maxWidth: 720)
                    .frame(maxWidth: .infinity)
                    .padding(14)
                }
                .defaultScrollAnchor(.bottom)
                .onScrollPhaseChange { oldPhase, newPhase in
                    let userActive = newPhase == .interacting || newPhase == .decelerating
                    isUserScrolling = userActive
                    if newPhase == .idle && (oldPhase == .interacting || oldPhase == .decelerating) {
                        isNearBottom = latestNearBottom
                    }
                }
                .onScrollGeometryChange(for: ScrollMetrics.self) { geo in
                    let bottomExtent = geo.contentSize.height + geo.contentInsets.bottom
                    let distance = bottomExtent - geo.visibleRect.maxY
                    // Quantize metrics so sub-pixel scroll deltas do not trigger constant SwiftUI updates.
                    return ScrollMetrics(
                        contentHeight: Int(geo.contentSize.height.rounded()),
                        isNearBottom: distance <= 100
                    )
                } action: { oldMetrics, newMetrics in
                    latestNearBottom = newMetrics.isNearBottom
                    if newMetrics.isNearBottom {
                        isNearBottom = true
                    } else if isUserScrolling {
                        isNearBottom = false
                    }
                    if !isUserScrolling && isNearBottom && newMetrics.contentHeight > oldMetrics.contentHeight {
                        scrollToBottom(proxy: proxy, animated: false)
                    }
                }
                .animation(reduceMotion ? nil : .snappy, value: vm.transcriptStage.turns.count)
                .onChange(of: vm.transcriptStage.turns.last?.id) { _, _ in
                    if !isUserScrolling && isNearBottom {
                        scrollToBottom(proxy: proxy, animated: !reduceMotion)
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if !isNearBottom && (!vm.transcriptStage.turns.isEmpty || !vm.transcriptStage.activeTurns.isEmpty) {
                        Button {
                            isNearBottom = true
                            scrollToBottom(proxy: proxy, animated: !reduceMotion)
                        } label: {
                            Image(systemName: "arrow.down")
                                .font(.subheadline.weight(.bold))
                                .foregroundStyle(.white)
                                .frame(width: 44, height: 44)
                                .background(Tw.violet600, in: Circle())
                                .shadow(color: .black.opacity(0.22), radius: 6, y: 3)
                        }
                        .buttonStyle(.plain)
                        .padding(.trailing, 16)
                        .padding(.bottom, 12)
                        .accessibilityLabel(copy.gathering.scrollToLatestLabel)
                        .transition(reduceMotion ? .opacity : .scale.combined(with: .opacity))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .onChange(of: vm.transcriptStage.turns.first?.id) { _, _ in
            cancelFixIfEditedTurnMissing()
        }
        .onChange(of: vm.transcriptStage.turns.last?.id) { _, _ in
            cancelFixIfEditedTurnMissing()
        }
        .onDisappear {
            if editingTurnId != nil || autoPausedForFix {
                cancelFix()
            }
        }
    }

    private func scrollToBottom(proxy: ScrollViewProxy, animated: Bool) {
        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) {
                proxy.scrollTo("gathering-bottom", anchor: .bottom)
            }
        } else {
            proxy.scrollTo("gathering-bottom", anchor: .bottom)
        }
    }

    // MARK: - Empty State

    private func emptyStateCard(minHeight: CGFloat) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "person.3.fill")
                .font(.title2.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 56, height: 56)
                .background(Tw.violet600, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .accessibilityHidden(true)

            Text(copy.gathering.emptyTitle)
                .font(.headline.weight(.bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .thaiTextIfNeeded(copy.gathering.emptyTitle, lineSpacing: 3, relativeTo: .headline)

            let emptyHintText: String = {
                if !vm.settings.autoPlayAudio { return copy.gathering.emptyHintTextOnly }
                if vm.settings.voiceAutoMatch || vm.settings.voiceCloningEnabled {
                    return copy.gathering.emptyHint
                }
                return copy.gathering.emptyHintNoVoiceMatch
            }()
            Text(emptyHintText)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
                .thaiTextIfNeeded(emptyHintText, lineSpacing: 3, relativeTo: .caption)
        }
        .padding(24)
        .frame(maxWidth: 460)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
        .frame(minHeight: minHeight)
    }

    // MARK: - Committed Turn Card

    private var uncertaintyThreshold: Double {
        vm.sessionConnection.devSettings.enabled
            ? vm.sessionConnection.devSettings.client.uncertainConfidenceThreshold
            : UncertainTextSegmenter.defaultConfidenceThreshold
    }

    @ViewBuilder
    private func turnCard(_ turn: ConversationTurn, speakerMap: [String: GatheringSpeakerProfile]) -> some View {
        let isRoom = turn.targetLang == .th
        if isRoom {
            roomTurnCard(turn, speakerMap: speakerMap)
        } else {
            thaiTurnCard(turn)
        }
    }

    private func roomTurnHeader(
        _ turn: ConversationTurn,
        label: String,
        speakerColor: Color,
        speakerInk: Color,
        colorIndex: Int,
        voiceStatus: GatheringSpeakerVoiceStatus,
        voiceStatusLabel: String,
        voiceStatusColor: Color,
        voiceOutputEnabled: Bool
    ) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 5) {
                Circle()
                    .fill(
                        voiceOutputEnabled
                            ? (voiceStatus == .cloned
                                ? Tw.emerald500
                                : (voiceStatus == .failed ? KhuuTheme.dangerText(colorScheme) : speakerColor))
                            : speakerColor
                    )
                    .frame(width: 7, height: 7)
                    .accessibilityHidden(true)
                Text(label)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(speakerInk)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(KhuuTheme.speakerTint(index: colorIndex, colorScheme), in: Capsule())
            .overlay(Capsule().stroke(speakerColor.opacity(0.3), lineWidth: 1))

            if voiceOutputEnabled {
                Text(voiceStatusLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(voiceStatusColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }

            Spacer()

            replayAndFixButtons(for: turn)
        }
    }

    private func roomTurnBody(_ turn: ConversationTurn) -> some View {
        Text(turn.translatedText)
            .font(KhuuFont.display(.th, size: 22))
            .lineSpacing(KhuuFont.lineSpacing(.th, size: 22, relativeTo: .title2))
            .typesettingLanguage(.init(languageCode: .thai))
            .tracking(0)
            .fixedSize(horizontal: false, vertical: true)
            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            .textSelection(.enabled)
            .turnAccessibilityActions(
                for: turn,
                copy: copy,
                partnerLanguage: vm.settings.partnerLanguage,
                canFix: canFix(turn),
                canClear: onRequestClearConversation != nil,
                onReplay: { replay(turn, slow: false) },
                onReplaySlow: { replay(turn, slow: true) },
                onFix: { beginFix(turn) },
                onClear: { requestClearConversation() }
            )
    }

    @ViewBuilder
    private func roomTurnPhonetic(_ turn: ConversationTurn) -> some View {
        if vm.settings.showPhonetics, !turn.phonetic.isEmpty {
            Text(turn.phonetic)
                .font(.caption.weight(.medium))
                .foregroundStyle(KhuuTheme.phoneticText(colorScheme))
                .fixedSize(horizontal: false, vertical: true)
                .thaiTextIfNeeded(turn.phonetic, lineSpacing: 2, relativeTo: .caption)
                .textSelection(.enabled)
        }
    }

    @ViewBuilder
    private func roomTurnOriginal(_ turn: ConversationTurn) -> some View {
        if !turn.originalText.isEmpty {
            UncertainTextView(
                text: turn.originalText,
                spans: turn.uncertainSpans,
                font: .subheadline,
                primaryColor: KhuuTheme.secondaryText(colorScheme),
                secondaryColor: KhuuTheme.secondaryText(colorScheme),
                confidenceThreshold: uncertaintyThreshold,
                onTapUncertain: TurnTextFormatting.isSpokenPlaceholder(turn.originalText) ? nil : { beginFix(turn) }
            )
            .textSelection(.enabled)
        }
    }

    private func roomTurnCard(_ turn: ConversationTurn, speakerMap: [String: GatheringSpeakerProfile]) -> some View {
        let liveProfile = turn.speakerId.flatMap { speakerMap[$0] }
        let colorIndex = liveProfile?.colorIndex ?? turn.speakerColorIndex ?? 0
        let speakerColor = KhuuTheme.speakerColor(index: colorIndex)
        let speakerInk = KhuuTheme.speakerInk(index: colorIndex, colorScheme)
        let label = liveProfile?.displayName ?? turn.speakerLabel ?? copy.gathering.roomSpeakerFallback
        let voiceStatus = liveProfile?.voiceStatus ?? .preset
        let voiceOutputEnabled = vm.settings.autoPlayAudio
        let voiceStatusLabel: String
        let voiceStatusColor: Color
        switch voiceStatus {
        case .cloned:
            voiceStatusLabel = copy.gathering.voiceStatusCloned
            voiceStatusColor = KhuuTheme.successText(colorScheme)
        case .cloning:
            voiceStatusLabel = copy.gathering.matchingVoice
            voiceStatusColor = KhuuTheme.violetText(colorScheme)
        case .preset:
            voiceStatusLabel = copy.gathering.distinctVoice
            voiceStatusColor = KhuuTheme.secondaryText(colorScheme)
        case .failed:
            voiceStatusLabel = copy.gathering.voiceFailed
            voiceStatusColor = KhuuTheme.dangerText(colorScheme)
        }

        return VStack(alignment: .leading, spacing: 8) {
            roomTurnHeader(
                turn,
                label: label,
                speakerColor: speakerColor,
                speakerInk: speakerInk,
                colorIndex: colorIndex,
                voiceStatus: voiceStatus,
                voiceStatusLabel: voiceStatusLabel,
                voiceStatusColor: voiceStatusColor,
                voiceOutputEnabled: voiceOutputEnabled
            )

            if editingTurnId == turn.id {
                inlineFixEditor(turn: turn, accent: speakerColor)
            } else {
                roomTurnBody(turn)
                roomTurnPhonetic(turn)
                roomTurnOriginal(turn)
            }
        }
        .padding(14)
        .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
        )
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: 16, bottomTrailingRadius: 0, topTrailingRadius: 0)
                .fill(speakerColor)
                .frame(width: 4)
        }
        .containerRelativeFrame(.horizontal) { w, _ in min(w * 0.88, 620) }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func thaiTurnHeader(_ turn: ConversationTurn, thaiName: String) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 5) {
                Circle().fill(Tw.teal500).frame(width: 7, height: 7).accessibilityHidden(true)
                Text(thaiName)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(KhuuTheme.accentText(for: .th, colorScheme))
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Tw.teal600.opacity(colorScheme == .dark ? 0.22 : 0.12), in: Capsule())

            Spacer()

            replayAndFixButtons(for: turn)
        }
    }

    private func thaiTurnBody(_ turn: ConversationTurn) -> some View {
        Text(turn.translatedText)
            .font(.title3.weight(.bold))
            .fixedSize(horizontal: false, vertical: true)
            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            .textSelection(.enabled)
            .turnAccessibilityActions(
                for: turn,
                copy: copy,
                partnerLanguage: vm.settings.partnerLanguage,
                canFix: canFix(turn),
                canClear: onRequestClearConversation != nil,
                onReplay: { replay(turn, slow: false) },
                onReplaySlow: { replay(turn, slow: true) },
                onFix: { beginFix(turn) },
                onClear: { requestClearConversation() }
            )
    }

    @ViewBuilder
    private func thaiTurnOriginal(_ turn: ConversationTurn) -> some View {
        if !turn.originalText.isEmpty {
            UncertainTextView(
                text: turn.originalText,
                spans: turn.uncertainSpans,
                font: KhuuFont.body(.th, size: 15, weight: .medium),
                primaryColor: KhuuTheme.accentText(for: .th, colorScheme),
                secondaryColor: KhuuTheme.secondaryText(colorScheme),
                confidenceThreshold: uncertaintyThreshold,
                onTapUncertain: TurnTextFormatting.isSpokenPlaceholder(turn.originalText) ? nil : { beginFix(turn) }
            )
            .thaiText(lineSpacing: 5, relativeTo: .body)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
    }

    @ViewBuilder
    private func thaiTurnPhonetic(_ turn: ConversationTurn) -> some View {
        if vm.settings.showPhonetics, !turn.phonetic.isEmpty {
            Text(turn.phonetic)
                .font(.caption.weight(.medium))
                .foregroundStyle(KhuuTheme.phoneticText(colorScheme))
                .fixedSize(horizontal: false, vertical: true)
                .thaiTextIfNeeded(turn.phonetic, lineSpacing: 2, relativeTo: .caption)
                .textSelection(.enabled)
        }
    }

    private func thaiTurnCard(_ turn: ConversationTurn) -> some View {
        let thaiBg = colorScheme == .dark ? Tw.teal950.opacity(0.45) : Tw.teal50
        let thaiBorder = colorScheme == .dark ? Tw.teal800 : Tw.teal200
        let thaiName = vm.settings.thSpeakerName.isEmpty ? copy.gathering.thaiSpeakerFallback : vm.settings.thSpeakerName

        return VStack(alignment: .leading, spacing: 8) {
            thaiTurnHeader(turn, thaiName: thaiName)

            if editingTurnId == turn.id {
                inlineFixEditor(turn: turn, accent: KhuuTheme.accentFill(for: .th, colorScheme))
            } else {
                thaiTurnBody(turn)
                thaiTurnOriginal(turn)
                thaiTurnPhonetic(turn)
            }
        }
        .padding(14)
        .background(thaiBg, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(thaiBorder, lineWidth: 1)
        )
        .containerRelativeFrame(.horizontal) { w, _ in min(w * 0.88, 620) }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    // MARK: - Live Streaming Card

    private func liveTurnCard(_ live: LiveTurnSnapshot, speakerMap: [String: GatheringSpeakerProfile]) -> some View {
        let isRoom = live.targetLang == .th
        let liveProfile = live.speakerId.flatMap { speakerMap[$0] }
        let colorIndex = liveProfile?.colorIndex ?? live.speakerColorIndex ?? 0
        let speakerColor = isRoom ? KhuuTheme.speakerColor(index: colorIndex) : Tw.teal600
        let label = isRoom
            ? (liveProfile?.displayName ?? live.speakerLabel ?? copy.gathering.roomSpeakerFallback)
            : (vm.settings.thSpeakerName.isEmpty ? copy.gathering.thaiSpeakerFallback : vm.settings.thSpeakerName)

        let hasCommittedOrProvisionalInput = !live.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !(live.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                PulsingDot(color: isRoom ? Tw.violet600 : Tw.teal600, size: 7)
                Text(label)
                    .font(.caption.weight(.bold))
                    .foregroundStyle(isRoom ? KhuuTheme.speakerInk(index: colorIndex, colorScheme) : KhuuTheme.accentText(for: .th, colorScheme))
                Spacer()
                Text(copy.liveLabel)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(KhuuTheme.successText(colorScheme))
            }

            if !live.output.isEmpty {
                HStack(alignment: .lastTextBaseline, spacing: 6) {
                    UncertainTextView(
                        text: live.committedText,
                        provisionalText: live.volatileTailText,
                        spans: nil,
                        font: live.targetLang == .th ? KhuuFont.display(.th, size: 22) : .title3.weight(.bold),
                        primaryColor: KhuuTheme.primaryText(colorScheme),
                        secondaryColor: KhuuTheme.secondaryText(colorScheme)
                    )
                    .if(live.targetLang == .th) {
                        $0.lineSpacing(KhuuFont.lineSpacing(.th, size: 22, relativeTo: .title2))
                            .typesettingLanguage(.init(languageCode: .thai))
                            .tracking(0)
                    }
                    PulsingDot(color: Tw.emerald500, size: 6)
                }
            } else {
                HStack(spacing: 8) {
                    PulsingDot(color: speakerColor, size: 7)
                    Text(copy.translating)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .fixedSize(horizontal: false, vertical: true)
                        .thaiTextIfNeeded(copy.translating, lineSpacing: 3, relativeTo: .subheadline)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(copy.translating)
                .accessibilityAddTraits(.updatesFrequently)
            }

            if hasCommittedOrProvisionalInput {
                UncertainTextView(
                    text: live.input,
                    provisionalText: live.provisionalInput,
                    spans: live.uncertainSpans,
                    font: live.sourceLang == .th ? KhuuFont.body(.th, size: 13) : .caption,
                    primaryColor: KhuuTheme.secondaryText(colorScheme),
                    secondaryColor: KhuuTheme.secondaryText(colorScheme)
                )
                .if(live.sourceLang == .th) { $0.thaiText(lineSpacing: 3, relativeTo: .body) }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .background(
            (isRoom ? Tw.violet600 : Tw.teal600).opacity(colorScheme == .dark ? 0.14 : 0.06),
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke((isRoom ? Tw.violet500 : Tw.teal500).opacity(0.35), lineWidth: 1.5)
        )
        .containerRelativeFrame(.horizontal) { w, _ in min(w * 0.88, 620) }
        .frame(maxWidth: .infinity, alignment: isRoom ? .leading : .trailing)
        .accessibilityAddTraits(.updatesFrequently)
        .if(vm.isPlayingLiveAudio) { view in
            view.accessibilityAction(named: Text(copy.replyNow)) {
                vm.interruptLivePlayback()
            }
        }
    }

    // MARK: - Actions & Fix

    private func circularActionIcon(
        _ systemName: String,
        font: Font,
        foreground: Color
    ) -> some View {
        Image(systemName: systemName)
            .font(font)
            .foregroundStyle(foreground)
            .frame(width: 44, height: 44)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: Circle())
    }

    private func replayAndFixButtons(for turn: ConversationTurn) -> some View {
        let isReplaying = vm.transcriptStage.replayingTurnId == turn.id
        let targetListenAria = Self.listenAriaByLanguage[turn.targetLang]
            ?? PaneCopy.make(pane: turn.targetLang, partner: vm.settings.partnerLanguage).listenAria
        return HStack(spacing: 4) {
            Button {
                Task { await vm.replayTurn(turn, slow: false) }
            } label: {
                circularActionIcon(
                    isReplaying && !vm.transcriptStage.replayingSlow ? "speaker.wave.3.fill" : "speaker.wave.2.fill",
                    font: .caption,
                    foreground: isReplaying && !vm.transcriptStage.replayingSlow ? KhuuTheme.violetText(colorScheme) : KhuuTheme.secondaryText(colorScheme)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(targetListenAria)
            .accessibilityHint(copy.a11yReplayHint)
            .accessibilityAddTraits(isReplaying && !vm.transcriptStage.replayingSlow ? .isSelected : [])

            Button {
                Task { await vm.replayTurn(turn, slow: true) }
            } label: {
                circularActionIcon(
                    "tortoise.fill",
                    font: .caption2,
                    foreground: isReplaying && vm.transcriptStage.replayingSlow ? KhuuTheme.violetText(colorScheme) : KhuuTheme.secondaryText(colorScheme)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: turn.targetLang))
            .accessibilityHint(copy.a11yReplaySlowHint)
            .accessibilityAddTraits(vm.transcriptStage.replayingSlow && isReplaying ? .isSelected : [])

            if !turn.originalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               !TurnTextFormatting.isSpokenPlaceholder(turn.originalText) {
                Button {
                    beginFix(turn)
                } label: {
                    circularActionIcon(
                        "pencil",
                        font: .caption2.weight(.bold),
                        foreground: KhuuTheme.secondaryText(colorScheme)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.fixWord)
                .accessibilityHint(copy.fixAria)
            }
        }
    }

    private func inlineFixEditor(turn: ConversationTurn, accent: Color) -> some View {
        let saveDisabled = isSavingFix || fixDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: 8) {
            TextField(copy.fixPlaceholder, text: $fixDraft, axis: .vertical)
                .font(.subheadline.weight(.medium))
                .focused($isFixFocused)
                .accessibilityLabel(copy.fixWord)
                .accessibilityHint(copy.fixPlaceholder)
                .onAppear { isFixFocused = true }
                .padding(10)
                .background(KhuuTheme.elevatedSurface(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            HStack(spacing: 8) {
                Button(action: cancelFix) {
                    Text(copy.cancelFix)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                        .opacity(isSavingFix ? 0.45 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(isSavingFix)
                .accessibilityLabel(copy.cancelFix)

                Button {
                    saveFix(turnId: turn.id)
                } label: {
                    HStack(spacing: 4) {
                        if isSavingFix { ProgressView().controlSize(.mini).tint(.white) }
                        Text(copy.saveFix)
                            .font(.caption.weight(.bold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(accent, in: Capsule())
                    .opacity(saveDisabled ? 0.45 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(saveDisabled)
                .accessibilityLabel(copy.saveFix)
            }
        }
    }

    private func canFix(_ turn: ConversationTurn) -> Bool {
        !turn.originalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !TurnTextFormatting.isSpokenPlaceholder(turn.originalText)
    }

    private func replay(_ turn: ConversationTurn, slow: Bool) {
        Task { await vm.replayTurn(turn, slow: slow) }
    }

    private func requestClearConversation() {
        onRequestClearConversation?()
    }

    private func beginFix(_ turn: ConversationTurn) {
        guard !TurnTextFormatting.isSpokenPlaceholder(turn.originalText) else { return }
        if vm.sessionConnection.isAutoLiveActive && !vm.sessionConnection.isMicMuted {
            vm.toggleMute()
            autoPausedForFix = true
        }
        fixDraft = turn.originalText
        editingTurnId = turn.id
    }

    private func cancelFixIfEditedTurnMissing() {
        guard let id = editingTurnId else { return }
        if !vm.transcriptStage.turns.contains(where: { $0.id == id }) {
            cancelFix()
        }
    }

    private func restoreMuteIfAutoPaused() {
        if autoPausedForFix {
            autoPausedForFix = false
            if vm.sessionConnection.isAutoLiveActive && vm.sessionConnection.isMicMuted {
                vm.toggleMute()
            }
        }
    }

    private func cancelFix() {
        editingTurnId = nil
        fixDraft = ""
        isFixFocused = false
        restoreMuteIfAutoPaused()
    }

    private func saveFix(turnId: String) {
        let clean = fixDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !isSavingFix else { return }
        isSavingFix = true
        Task {
            let ok = await vm.correctTurn(turnId: turnId, correctedOriginal: clean)
            isSavingFix = false
            if ok {
                editingTurnId = nil
                fixDraft = ""
                isFixFocused = false
                restoreMuteIfAutoPaused()
            }
        }
    }
}


private extension View {
    func turnAccessibilityActions(
        for turn: ConversationTurn,
        copy: PaneCopy,
        partnerLanguage: PartnerLanguage,
        canFix: Bool,
        canClear: Bool,
        onReplay: @escaping () -> Void,
        onReplaySlow: @escaping () -> Void,
        onFix: @escaping () -> Void,
        onClear: @escaping () -> Void
    ) -> some View {
        self
            .accessibilityAction(named: Text(KhuuAccessibility.replayLabel(for: turn, partnerLanguage: partnerLanguage))) {
                onReplay()
            }
            .accessibilityAction(named: Text(KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: turn.targetLang))) {
                onReplaySlow()
            }
            .if(canFix) { view in
                view.accessibilityAction(named: Text(copy.fixAria)) { onFix() }
            }
            .if(canClear) { view in
                view.accessibilityAction(named: Text(copy.gathering.clearHistoryAria)) { onClear() }
            }
    }
}
