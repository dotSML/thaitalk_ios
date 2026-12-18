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
        onSwapSides: @escaping () -> Void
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
                                    .thaiText(for: lang, lineSpacing: 4)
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
    }

    // MARK: - Live Preview

    @ViewBuilder
    private func liveStageContent(_ live: LiveTurnSnapshot) -> some View {
        let isIncoming = live.targetLang == lang
        let committedIn = live.input.trimmingCharacters(in: .whitespacesAndNewlines)
        let provIn = (live.provisionalInput ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let combinedIn: String = {
            if committedIn.isEmpty { return provIn }
            if provIn.isEmpty { return committedIn }
            return live.sourceLang == .th ? committedIn + provIn : committedIn + " " + provIn
        }()
        // Flicker-free captions: finalized tokens stay byte-for-byte immutable in
        // `committedText`; only the debounced speculative `volatileTailText` changes.
        let liveOutCommitted = live.committedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveOutVolatile = live.volatileTailText.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveOutCombined = (live.committedText + live.volatileTailText)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let committed = isIncoming ? liveOutCommitted : committedIn
        let provisional = isIncoming ? liveOutVolatile : provIn
        let primaryText = isIncoming ? liveOutCombined : combinedIn
        let rawSecondary = isIncoming ? combinedIn : liveOutCombined
        let secondaryText = rawSecondary == primaryText ? "" : rawSecondary
        let fullLen = max(maxLiveLen, committed.count + provisional.count)
        let size = displaySize(forLength: fullLen)
        let dotColor = isIncoming ? Tw.emerald500 : (lang == .th ? Tw.teal500 : Tw.blue500)

        if !committed.isEmpty || !provisional.isEmpty {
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
                .lineSpacing(KhuuFont.lineSpacing(lang, size: size))
                .if(lang == .th) { $0.typesettingLanguage(.init(languageCode: .thai)) }
                .layoutPriority(1)

                PulsingDot(color: dotColor, size: 10)
                    .fixedSize()
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 6)
        } else {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small).tint(dotColor)
                Text(isIncoming ? copy.translating : copy.hearingYou)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiText(for: lang, lineSpacing: 4)
            }
            .padding(.vertical, 20)
        }

        if !secondaryText.isEmpty {
            Text(secondaryText)
                .font(.subheadline)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .thaiTextIfNeeded(secondaryText, lineSpacing: 3)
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
        let canFix = !isIncoming && !isSpokenPlaceholder(turn.originalText)

        if let prev = previousTurnSubtitle,
           !isSpokenPlaceholder(prev),
           (containerHeight >= 820 || isHorizontalSplit) {
            Text(prev)
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme).opacity(0.85))
                .lineLimit(1)
                .padding(.horizontal, 12)
        }

        if editingTurnId == turn.id {
            fixEditorCard(turn)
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
            .lineSpacing(KhuuFont.lineSpacing(lang, size: size))
            .if(lang == .th) { $0.typesettingLanguage(.init(languageCode: .thai)) }
            .selectableText(!isRotated)
            .padding(.horizontal, 4)

            if isRotated, !primaryText.isEmpty {
                Button {
                    UIPasteboard.general.string = primaryText
                } label: {
                    Label(copy.copyTurnLabel, systemImage: "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(accentText)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copy.copyTurnAria)
            }

            if canFix, let spans = turn.uncertainSpans, !spans.isEmpty {
                Button {
                    onBeginFix(turn)
                } label: {
                    Text(copy.noisyAudioTapToEdit)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(colorScheme == .dark ? Tw.amber200 : Tw.amber800)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(colorScheme == .dark ? Tw.amber950.opacity(0.6) : Tw.amber50, in: Capsule())
                        .overlay(Capsule().stroke(colorScheme == .dark ? Tw.amber800 : Tw.amber200, lineWidth: 1))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if !resolved.phonetic.isEmpty {
                Text(resolved.phonetic)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(KhuuTheme.phoneticText(colorScheme))
                    .multilineTextAlignment(.center)
                    .selectableText(!isRotated)
            }

            if !secondaryText.isEmpty, !isSpokenPlaceholder(secondaryText) {
                Text(secondaryText)
                    .font(.subheadline)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .multilineTextAlignment(.center)
                    .thaiTextIfNeeded(secondaryText, lineSpacing: 3)
                    .selectableText(!isRotated)
            }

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
                                    .thaiTextIfNeeded(alt, lineSpacing: 2)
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
                    }
                }
                .padding(.top, 4)
            }
        }
    }

    private func fixEditorCard(_ turn: ConversationTurn) -> some View {
        let saveDisabled = isSavingFix || editDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(spacing: 10) {
            TextField(copy.fixPlaceholder, text: $editDraft, axis: .vertical)
                .font(.title3.weight(.semibold))
                .focused($isFixFocused)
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
                .thaiText(for: lang, lineSpacing: 4)

            Text(isAutoLiveActive ? copy.autoReadySub : copy.readySub(panesSwapped))
                .font(.caption)
                .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 16)
                .thaiText(for: lang, lineSpacing: 3)

            if isBottomPane && !isHorizontalSplit && containerHeight >= 720 && !isAutoLiveActive {
                Button(action: onSwapSides) {
                    Text(copy.seatHelper)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(accentText)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(accentFill.opacity(0.10), in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
        }
        .padding(.vertical, 20)
    }

    // MARK: - Helpers

    private func displaySize(forLength len: Int) -> CGFloat {
        let isRegular = hSizeClass == .regular
        if lang == .th {
            if len > 95 { return isRegular ? 24 : 18 }
            if len > 50 { return isRegular ? 30 : 20 }
            return isRegular ? 36 : 24
        } else {
            if len > 125 { return isRegular ? 24 : 18 }
            if len > 70 { return isRegular ? 30 : 20 }
            return isRegular ? 36 : 24
        }
    }

    private func isSpokenPlaceholder(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed == "(Spoken turn)" || trimmed == "(พูด)"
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
    func `if`<Content: View>(_ condition: Bool, transform: (Self) -> Content) -> some View {
        if condition {
            transform(self)
        } else {
            self
        }
    }

    @ViewBuilder
    func selectableText(_ enabled: Bool) -> some View {
        if enabled {
            textSelection(.enabled)
        } else {
            self
        }
    }
}
