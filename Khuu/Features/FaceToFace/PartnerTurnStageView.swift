import KhuuCore
import SwiftUI
import UIKit

/// Center turn stage displaying live streaming captions, committed translations, phonetics, uncertain spans, and inline Fix editor.
public struct PartnerTurnStageView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var hSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let lang: LanguageCode
    public let copy: PaneCopy
    public let isBottomPane: Bool
    public let isHorizontalSplit: Bool
    public let isRotated: Bool
    public let panesSwapped: Bool
    public let containerHeight: CGFloat

    public let displayedTurn: ConversationTurn?
    public let previousTurnSubtitle: String?
    public let livePreview: LiveTurnSnapshot?
    public let showPhonetics: Bool
    public let isAutoLiveActive: Bool
    public let isManualActiveForThisPane: Bool
    public let isManualTranslating: Bool
    public let isYourTurn: Bool
    public let confidenceThreshold: Double

    @Binding public var editingTurnId: String?
    @Binding public var editDraft: String
    public let isSavingFix: Bool
    @FocusState.Binding public var isFixFocused: Bool

    public let onBeginFix: (ConversationTurn) -> Void
    public let onCancelFix: () -> Void
    public let onSaveFix: () -> Void
    public let onSpeakAlternative: (String, LanguageCode) -> Void
    public let onSwapSides: () -> Void
    public let partnerLanguage: PartnerLanguage
    public let onReplay: ((ConversationTurn, Bool) -> Void)?

    @State private var maxLiveLen: Int = 0

    public init(
        lang: LanguageCode,
        copy: PaneCopy,
        isBottomPane: Bool,
        isHorizontalSplit: Bool,
        isRotated: Bool = false,
        panesSwapped: Bool,
        containerHeight: CGFloat,
        displayedTurn: ConversationTurn?,
        previousTurnSubtitle: String?,
        livePreview: LiveTurnSnapshot?,
        showPhonetics: Bool,
        isAutoLiveActive: Bool,
        isManualActiveForThisPane: Bool,
        isManualTranslating: Bool,
        isYourTurn: Bool,
        confidenceThreshold: Double = UncertainTextSegmenter.defaultConfidenceThreshold,
        editingTurnId: Binding<String?>,
        editDraft: Binding<String>,
        isSavingFix: Bool,
        isFixFocused: FocusState<Bool>.Binding,
        onBeginFix: @escaping (ConversationTurn) -> Void,
        onCancelFix: @escaping () -> Void,
        onSaveFix: @escaping () -> Void,
        onSpeakAlternative: @escaping (String, LanguageCode) -> Void,
        onSwapSides: @escaping () -> Void,
        partnerLanguage: PartnerLanguage = .en,
        onReplay: ((ConversationTurn, Bool) -> Void)? = nil
    ) {
        self.lang = lang
        self.copy = copy
        self.isBottomPane = isBottomPane
        self.isHorizontalSplit = isHorizontalSplit
        self.isRotated = isRotated
        self.panesSwapped = panesSwapped
        self.containerHeight = containerHeight
        self.displayedTurn = displayedTurn
        self.previousTurnSubtitle = previousTurnSubtitle
        self.livePreview = livePreview
        self.showPhonetics = showPhonetics
        self.isAutoLiveActive = isAutoLiveActive
        self.isManualActiveForThisPane = isManualActiveForThisPane
        self.isManualTranslating = isManualTranslating
        self.isYourTurn = isYourTurn
        self.confidenceThreshold = confidenceThreshold
        self._editingTurnId = editingTurnId
        self._editDraft = editDraft
        self.isSavingFix = isSavingFix
        self._isFixFocused = isFixFocused
        self.onBeginFix = onBeginFix
        self.onCancelFix = onCancelFix
        self.onSaveFix = onSaveFix
        self.onSpeakAlternative = onSpeakAlternative
        self.onSwapSides = onSwapSides
        self.partnerLanguage = partnerLanguage
        self.onReplay = onReplay
    }

    private static let thaiLongLengthThreshold = 95
    private static let thaiMediumLengthThreshold = 50
    private static let latinLongLengthThreshold = 125
    private static let latinMediumLengthThreshold = 70
    private static let longTextRegularFontSize: CGFloat = 24
    private static let longTextCompactFontSize: CGFloat = 18
    private static let mediumTextRegularFontSize: CGFloat = 30
    private static let mediumTextCompactFontSize: CGFloat = 20
    private static let defaultTextRegularFontSize: CGFloat = 36
    private static let defaultTextCompactFontSize: CGFloat = 24

    private struct LiveStageText {
        let isIncoming: Bool
        let committed: String
        let provisional: String
        let primaryText: String
        let secondaryText: String
    }

    private var accentText: Color { KhuuTheme.accentText(for: lang, colorScheme) }
    private var accentFill: Color { KhuuTheme.accentFill(for: lang, colorScheme) }

    /// Computes length strictly for the side shown as primary in THIS pane (prevents input/output cross-contamination).
    private var currentPaneLivePrimaryLength: Int {
        guard let live = livePreview else { return 0 }
        let isIncoming = live.targetLang == lang
        if isIncoming {
            return (live.committedText + live.volatileTailText)
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .count
        }
        let cIn = live.input.trimmingCharacters(in: .whitespacesAndNewlines).count
        let pIn = (live.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines).count
        return cIn + pIn
    }

    public var body: some View {
        GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    VStack(spacing: lang == .th ? 10 : 8) {
                        Color.clear.frame(height: 1).id("stage-top")

                        if let live = livePreview {
                            liveStageContent(live)
                        } else if isManualActiveForThisPane && isManualTranslating {
                            VStack(spacing: 10) {
                                ProgressView().controlSize(.regular).tint(accentFill)
                                Text(copy.translating)
                                    .font(.title3.weight(.semibold))
                                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                                    .multilineTextAlignment(.center)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .thaiText(for: lang, lineSpacing: 4, relativeTo: .title3)
                            }
                            .padding(.vertical, 24)
                        } else if let turn = displayedTurn {
                            turnStageContent(turn)
                        } else {
                            emptyStageContent
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: max(0, geo.size.height - 16), alignment: .center)
                    .padding(.vertical, 8)
                }
                .clipped()
                .onChange(of: displayedTurn?.id) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
                        proxy.scrollTo("stage-top", anchor: .top)
                    }
                }
                .onChange(of: livePreview?.id) { _, _ in
                    maxLiveLen = currentPaneLivePrimaryLength
                }
                .onChange(of: livePreview?.targetLang) { _, _ in
                    maxLiveLen = currentPaneLivePrimaryLength
                }
                .onChange(of: currentPaneLivePrimaryLength) { _, newLen in
                    if newLen > maxLiveLen {
                        maxLiveLen = newLen
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    // MARK: - Live Preview

    private func liveStageText(for live: LiveTurnSnapshot) -> LiveStageText {
        let isIncoming = live.targetLang == lang
        let committedIn = live.input.trimmingCharacters(in: .whitespacesAndNewlines)
        let provIn = (live.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let combinedIn: String
        if committedIn.isEmpty {
            combinedIn = provIn
        } else if provIn.isEmpty {
            combinedIn = committedIn
        } else if live.sourceLang == .th {
            combinedIn = committedIn + provIn
        } else {
            combinedIn = committedIn + " " + provIn
        }
        // Flicker-free captions: finalized tokens stay byte-for-byte immutable in
        // `committedText`; only the debounced speculative `volatileTailText` changes.
        let liveOutCommitted = live.committedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveOutVolatile = live.volatileTailText.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveOutCombined = (live.committedText + live.volatileTailText)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let committed: String
        let provisional: String
        let primaryText: String
        let rawSecondary: String
        if isIncoming {
            committed = liveOutCommitted
            provisional = liveOutVolatile
            primaryText = liveOutCombined
            rawSecondary = combinedIn
        } else {
            committed = committedIn
            provisional = provIn
            primaryText = combinedIn
            rawSecondary = liveOutCombined
        }
        let secondaryText = rawSecondary == primaryText ? "" : rawSecondary
        return LiveStageText(
            isIncoming: isIncoming,
            committed: committed,
            provisional: provisional,
            primaryText: primaryText,
            secondaryText: secondaryText
        )
    }

    @ViewBuilder
    private func liveStageContent(_ live: LiveTurnSnapshot) -> some View {
        let stage = liveStageText(for: live)
        let isIncoming = stage.isIncoming
        let committed = stage.committed
        let provisional = stage.provisional
        let secondaryText = stage.secondaryText
        let hasPrimary = !committed.isEmpty || !provisional.isEmpty
        let emphasizesSourceWhileTranslating = isIncoming && !hasPrimary && !secondaryText.isEmpty
        let fullLen = max(maxLiveLen, committed.count + provisional.count)
        let size = displaySize(forLength: fullLen)
        let dotColor = isIncoming ? Tw.emerald500 : (lang == .th ? KhuuTheme.sunsetAccent(colorScheme) : Tw.teal500)

        if hasPrimary {
            HStack(alignment: .lastTextBaseline, spacing: 6) {
                UncertainTextView(
                    text: committed,
                    provisionalText: provisional,
                    spans: isIncoming ? nil : live.uncertainSpans,
                    font: KhuuFont.display(lang, size: size),
                    primaryColor: KhuuTheme.primaryText(colorScheme),
                    secondaryColor: KhuuTheme.secondaryText(colorScheme),
                    confidenceThreshold: confidenceThreshold
                )
                .multilineTextAlignment(.center)
                .lineSpacing(KhuuFont.lineSpacing(lang, size: size, relativeTo: .title2))
                .if(lang == .th) {
                    $0.typesettingLanguage(.init(languageCode: .thai)).tracking(0)
                }
                .layoutPriority(1)

                PulsingDot(color: dotColor, size: 10)
                    .fixedSize()
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 6)
        } else {
            HStack(spacing: 8) {
                PulsingDot(color: dotColor, size: 10)
                    .fixedSize()
                Text(isIncoming ? copy.translating : copy.hearingYou)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .thaiText(for: lang, lineSpacing: 4, relativeTo: .title3)
            }
            .padding(.top, 20)
            .padding(.bottom, secondaryText.isEmpty ? 20 : 8)
        }

        if !secondaryText.isEmpty {
            Text(secondaryText)
                .font(emphasizesSourceWhileTranslating ? Font.title3.weight(.medium) : Font.subheadline)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .thaiTextIfNeeded(
                    secondaryText,
                    lineSpacing: emphasizesSourceWhileTranslating ? 4 : 3,
                    relativeTo: emphasizesSourceWhileTranslating ? Font.TextStyle.title3 : Font.TextStyle.subheadline
                )
                .padding(.horizontal, 8)
        }
    }

    // MARK: - Committed Turn

    @ViewBuilder
    private func turnStageContent(_ turn: ConversationTurn) -> some View {
        let resolved = PaneTurnText.resolve(turn: turn, lang: lang, showPhonetics: showPhonetics)
        let isIncoming = resolved.isIncoming
        let primaryText = resolved.primary
        let secondaryText = resolved.secondary
        let size = displaySize(forLength: primaryText.count)
        let canFix = !isIncoming && !TurnTextFormatting.isSpokenPlaceholder(turn.originalText)

        subtitleView

        if editingTurnId == turn.id {
            fixEditorCard()
        } else {
            UncertainTextView(
                text: primaryText,
                spans: isIncoming ? nil : turn.uncertainSpans,
                font: KhuuFont.display(lang, size: size),
                primaryColor: KhuuTheme.primaryText(colorScheme),
                secondaryColor: KhuuTheme.secondaryText(colorScheme),
                confidenceThreshold: confidenceThreshold,
                onTapUncertain: canFix ? { onBeginFix(turn) } : nil
            )
            .multilineTextAlignment(.center)
            .lineSpacing(KhuuFont.lineSpacing(lang, size: size, relativeTo: .title2))
            .if(lang == .th) {
                $0.typesettingLanguage(.init(languageCode: .thai)).tracking(0)
            }
            .if(onReplay != nil && !primaryText.isEmpty) { view in
                view
                    .accessibilityAction(named: Text(replayAria(for: turn))) {
                        replayTurn(turn, slow: false)
                    }
                    .accessibilityAction(named: Text(KhuuAccessibility.slowReplayLabel(copy: copy, targetLang: turn.targetLang))) {
                        replayTurn(turn, slow: true)
                    }
            }
            .if(canFix) { view in
                view
                    .accessibilityAction(named: Text(copy.fixWord)) { onBeginFix(turn) }
                    .accessibilityHint(copy.a11yFixHint)
            }
            .selectableText(!isRotated)
            .padding(.horizontal, 4)

            copyButton(primaryText: primaryText)

            noisySpanFixButton(turn: turn, canFix: canFix)

            phoneticText(resolved.phonetic)

            if !secondaryText.isEmpty, !TurnTextFormatting.isSpokenPlaceholder(secondaryText) {
                Text(secondaryText)
                    .font(.subheadline)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .thaiTextIfNeeded(secondaryText, lineSpacing: 3, relativeTo: .subheadline)
                    .selectableText(!isRotated)
            }

            backTranslationCard(turn)

            alternativesFlow(turn, isIncoming: isIncoming)
        }
    }

    @ViewBuilder
    private var subtitleView: some View {
        if let prev = previousTurnSubtitle,
           !TurnTextFormatting.isSpokenPlaceholder(prev),
           (containerHeight >= 820 || isHorizontalSplit) {
            Text(prev)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme).opacity(0.85))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .truncationMode(.tail)
                .thaiTextIfNeeded(prev, lineSpacing: 2, relativeTo: .caption)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
        }
    }

    @ViewBuilder
    private func copyButton(primaryText: String) -> some View {
        if isRotated, !primaryText.isEmpty {
            Button {
                UIPasteboard.general.string = primaryText
            } label: {
                Label(copy.copyTurnLabel, systemImage: "doc.on.doc")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(accentText)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.copyTurnAria)
        }
    }

    @ViewBuilder
    private func noisySpanFixButton(turn: ConversationTurn, canFix: Bool) -> some View {
        if canFix, let spans = turn.uncertainSpans, !spans.isEmpty {
            Button {
                onBeginFix(turn)
            } label: {
                Text(copy.noisyAudioTapToEdit)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(colorScheme == .dark ? Tw.amber200 : Tw.amber800)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(colorScheme == .dark ? Tw.amber950.opacity(0.6) : Tw.amber50, in: Capsule())
                    .overlay(Capsule().stroke(colorScheme == .dark ? Tw.amber800 : Tw.amber200, lineWidth: 1))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.noisyAudioTapToEdit)
            .accessibilityHint(copy.fixAria)
        }
    }

    @ViewBuilder
    private func phoneticText(_ phonetic: String) -> some View {
        if !phonetic.isEmpty {
            Text(phonetic)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(KhuuTheme.phoneticText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .thaiTextIfNeeded(phonetic, lineSpacing: 2, relativeTo: .subheadline)
                .selectableText(!isRotated)
        }
    }

    @ViewBuilder
    private func backTranslationCard(_ turn: ConversationTurn) -> some View {
        if let back = turn.backTranslation?.trimmingCharacters(in: .whitespacesAndNewlines), !back.isEmpty {
            Text("↩ \(back)")
                .font(.caption.weight(.semibold))
                .foregroundStyle(colorScheme == .dark ? Tw.emerald200 : Tw.emerald800)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .thaiTextIfNeeded(back, lineSpacing: 2, relativeTo: .caption)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    Tw.emerald500.opacity(0.13),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Tw.emerald500.opacity(0.28), lineWidth: 1)
                )
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(copy.backTranslationCheckAria): \(back)")
                .padding(.horizontal, 4)
        }
    }

    @ViewBuilder
    private func alternativesFlow(_ turn: ConversationTurn, isIncoming: Bool) -> some View {
        if isIncoming, !turn.alternatives.isEmpty {
            FlowLayout(spacing: 8) {
                ForEach(turn.alternatives, id: \.self) { alt in
                    Button {
                        onSpeakAlternative(alt, turn.targetLang)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "speaker.wave.1.fill")
                                .font(.caption2)
                            Text(alt)
                                .font(.caption.weight(.medium))
                                .fixedSize(horizontal: false, vertical: true)
                                .thaiTextIfNeeded(alt, lineSpacing: 2, relativeTo: .caption)
                        }
                        .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .background(KhuuTheme.surfaceBackground(colorScheme).opacity(0.85), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copy.listenAltAria(alt))
                    .accessibilityHint(copy.a11yReplayHint)
                }
            }
            .padding(.top, 4)
        }
    }

    private func fixEditorCard() -> some View {
        let saveDisabled = isSavingFix || editDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(spacing: 10) {
            TextField(copy.fixPlaceholder, text: $editDraft, axis: .vertical)
                .font(.title3.weight(.semibold))
                .focused($isFixFocused)
                .accessibilityLabel(copy.fixWord)
                .accessibilityHint(copy.fixPlaceholder)
                .onAppear { isFixFocused = true }
                .padding(12)
                .background(KhuuTheme.surfaceBackground(colorScheme), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(accentFill.opacity(0.5), lineWidth: 1.5)
                )

            HStack(spacing: 8) {
                Button(action: onCancelFix) {
                    HStack(spacing: 4) {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                        Text(copy.cancelFix)
                            .font(.caption.weight(.bold))
                    }
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                    .opacity(isSavingFix ? 0.45 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(isSavingFix)
                .accessibilityLabel(copy.cancelFix)

                Button(action: onSaveFix) {
                    HStack(spacing: 5) {
                        if isSavingFix {
                            ProgressView().controlSize(.mini).tint(.white)
                        } else {
                            Image(systemName: "checkmark")
                                .font(.caption2.weight(.bold))
                        }
                        Text(copy.saveFix)
                            .font(.caption.weight(.bold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 44)
                    .background(accentFill, in: Capsule())
                    .opacity(saveDisabled ? 0.45 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(saveDisabled)
                .accessibilityLabel(copy.saveFix)
            }
        }
        .padding(.horizontal, 6)
    }

    // MARK: - Empty State

    @ViewBuilder
    private var emptyStageContent: some View {
        VStack(spacing: 8) {
            Text(isAutoLiveActive ? copy.autoReadyHeadline : copy.readyHeadline)
                .font(.title3.weight(.bold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .thaiText(for: lang, lineSpacing: 4, relativeTo: .title3)

            Text(isAutoLiveActive ? copy.autoReadySub : copy.readySub(panesSwapped))
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .thaiText(for: lang, lineSpacing: 3, relativeTo: .caption)

            if isBottomPane && !isHorizontalSplit && containerHeight >= 720 && !isAutoLiveActive {
                Button(action: onSwapSides) {
                    Text(copy.seatHelper)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(accentText)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .thaiText(for: lang, lineSpacing: 2, relativeTo: .caption2)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(accentFill.opacity(0.10), in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(copy.a11ySwapSidesHint)
                .padding(.top, 4)
            }
        }
        .padding(.vertical, 20)
    }

    // MARK: - Helpers

    private func replayAria(for turn: ConversationTurn) -> String {
        KhuuAccessibility.replayLabel(for: turn, partnerLanguage: partnerLanguage)
    }

    private func replayTurn(_ turn: ConversationTurn, slow: Bool) {
        onReplay?(turn, slow)
    }

    private func displaySize(forLength len: Int) -> CGFloat {
        let isRegular = hSizeClass == .regular
        if lang == .th {
            if len > Self.thaiLongLengthThreshold {
                return isRegular ? Self.longTextRegularFontSize : Self.longTextCompactFontSize
            }
            if len > Self.thaiMediumLengthThreshold {
                return isRegular ? Self.mediumTextRegularFontSize : Self.mediumTextCompactFontSize
            }
            return isRegular ? Self.defaultTextRegularFontSize : Self.defaultTextCompactFontSize
        } else {
            if len > Self.latinLongLengthThreshold {
                return isRegular ? Self.longTextRegularFontSize : Self.longTextCompactFontSize
            }
            if len > Self.latinMediumLengthThreshold {
                return isRegular ? Self.mediumTextRegularFontSize : Self.mediumTextCompactFontSize
            }
            return isRegular ? Self.defaultTextRegularFontSize : Self.defaultTextCompactFontSize
        }
    }
}

/// Pane-relative text for a committed turn. Mirrors `resolvePaneContent` in `src/utils/faceToFaceLogic.ts`.
public struct PaneTurnText: Equatable, Sendable {
    public let isIncoming: Bool
    public let primary: String
    public let secondary: String
    public let phonetic: String

    public static func isTargetSide(of turn: ConversationTurn, for lang: LanguageCode) -> Bool {
        lang == .th ? turn.targetLang == .th : turn.targetLang != .th
    }

    public static func resolve(turn: ConversationTurn, lang: LanguageCode, showPhonetics: Bool) -> PaneTurnText {
        let incoming = isTargetSide(of: turn, for: lang)
        let phonetic = (showPhonetics && lang != .th)
            ? turn.phonetic.trimmingCharacters(in: .whitespacesAndNewlines)
            : ""
        return PaneTurnText(
            isIncoming: incoming,
            primary: incoming ? turn.translatedText : turn.originalText,
            secondary: incoming ? turn.originalText : turn.translatedText,
            phonetic: phonetic
        )
    }
}

private extension View {
    @ViewBuilder
    func selectableText(_ enabled: Bool) -> some View {
        if enabled {
            textSelection(.enabled)
        } else {
            self
        }
    }
}
