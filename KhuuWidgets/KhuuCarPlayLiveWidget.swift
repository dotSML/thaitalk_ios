import AppIntents
import SwiftUI
import WidgetKit

// MARK: - Timeline Entry & Provider

struct KhuuCarPlayWidgetEntry: TimelineEntry {
    let date: Date
    let payload: KhuuSharedWidgetPayload?
    let isStale: Bool
}

struct KhuuCarPlayWidgetProvider: TimelineProvider, Sendable {
    static func samplePayload(updatedAt: Date = Date()) -> KhuuSharedWidgetPayload {
        KhuuSharedWidgetPayload(
            updatedAt: updatedAt,
            isSessionActive: true,
            state: KhuuLiveActivityAttributes.ContentState(
                status: .listening,
                sourceLangRaw: "en",
                targetLangRaw: "th",
                partnerLangRaw: "en",
                speakerName: "Sten",
                originalText: "Are we almost there?",
                translatedText: "ใกล้ถึงหรือยัง",
                phoneticText: "klâi thǔeng rǔe yang",
                toneLabel: "Couple",
                toneRaw: "couple",
                isGathering: false,
                isCarAudio: true,
                isVoiceOutputEnabled: true,
                isPlayingAudio: false,
                isStreamingPartial: false,
                turnSequence: 1
            ),
            previousTurnTranslated: "",
            previousTurnOriginal: ""
        )
    }

    func placeholder(in context: Context) -> KhuuCarPlayWidgetEntry {
        KhuuCarPlayWidgetEntry(
            date: Date(),
            payload: Self.samplePayload(),
            isStale: false
        )
    }

    func getSnapshot(
        in context: Context,
        completion: @escaping (KhuuCarPlayWidgetEntry) -> Void
    ) {
        if let stored = KhuuSharedWidgetStore.read() {
            completion(
                KhuuCarPlayWidgetEntry(
                    date: Date(),
                    payload: stored,
                    isStale: false
                )
            )
            return
        }
        if context.isPreview {
            completion(placeholder(in: context))
            return
        }
        completion(
            KhuuCarPlayWidgetEntry(
                date: Date(),
                payload: nil,
                isStale: false
            )
        )
    }

    func getTimeline(
        in context: Context,
        completion: @escaping (Timeline<KhuuCarPlayWidgetEntry>) -> Void
    ) {
        let now = Date()
        let payload = KhuuSharedWidgetStore.read()

        if let payload, payload.isSessionActive {
            let staleInterval: TimeInterval = payload.state.status == .muted
                ? KhuuAppGroupConfig.widgetMutedStaleIntervalSeconds
                : KhuuAppGroupConfig.widgetActiveStaleIntervalSeconds
            let staleAt = payload.updatedAt.addingTimeInterval(staleInterval)
            if now >= staleAt {
                let entry = KhuuCarPlayWidgetEntry(
                    date: now,
                    payload: payload,
                    isStale: true
                )
                completion(Timeline(entries: [entry], policy: .never))
            } else {
                let activeEntry = KhuuCarPlayWidgetEntry(
                    date: now,
                    payload: payload,
                    isStale: false
                )
                let staleEntry = KhuuCarPlayWidgetEntry(
                    date: staleAt,
                    payload: payload,
                    isStale: true
                )
                completion(Timeline(entries: [activeEntry, staleEntry], policy: .never))
            }
            return
        }

        let entry = KhuuCarPlayWidgetEntry(
            date: now,
            payload: payload,
            isStale: false
        )
        completion(Timeline(entries: [entry], policy: .never))
    }
}

// MARK: - Widget

struct KhuuCarPlayLiveWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(
            kind: KhuuAppGroupConfig.widgetKind,
            provider: KhuuCarPlayWidgetProvider()
        ) { entry in
            KhuuCarPlayBigWidgetView(entry: entry)
                .widgetURL(URL(string: "khuu://live"))
                .containerBackground(for: .widget) {
                    KhuuCarPalette.canvas
                }
        }
        .configurationDisplayName("Khuu Live")
        .description("Big bilingual live translation card for CarPlay Widgets, StandBy, and Home Screen.")
        .supportedFamilies([.systemSmall, .systemMedium])
        .contentMarginsDisabled()
    }
}

// MARK: - Big Adaptive Widget View

private struct KhuuCarPlayBigWidgetView: View {
    let entry: KhuuCarPlayWidgetEntry

    @Environment(\.widgetFamily) private var widgetFamily
    @Environment(\.widgetContentMargins) private var contentMargins
    @Environment(\.widgetRenderingMode) private var widgetRenderingMode

    private var horizontalPadding: CGFloat {
        max(13, min(16, contentMargins.leading))
    }

    private var verticalPadding: CGFloat {
        max(11, min(14, contentMargins.top))
    }

    private var isTinted: Bool {
        widgetRenderingMode != .fullColor
    }

    private var isActive: Bool {
        guard let payload = entry.payload else { return false }
        return payload.isSessionActive && !entry.isStale
    }

    private var accentColor: Color {
        guard isActive, let state = entry.payload?.state else {
            return KhuuCarPalette.mutedText
        }
        return KhuuCarPalette.accent(for: state)
    }

    private var statusText: String {
        if entry.isStale { return "ENDED" }
        guard let payload = entry.payload else { return "READY" }
        guard payload.isSessionActive else { return "ENDED" }
        return payload.state.isMuted ? "MUTED" : payload.state.statusLabel.uppercased()
    }

    private var directionBadgeText: String {
        guard let state = entry.payload?.state else {
            return widgetFamily == .systemSmall ? "EN↔TH" : "EN ↔ TH"
        }
        return widgetFamily == .systemSmall
            ? state.compactDirectionBadge
            : state.asciiDirectionBadge
    }

    private var lastTranslatedPhrase: String {
        guard let payload = entry.payload else { return "" }
        if !payload.state.translatedText.isEmpty {
            return payload.state.translatedText
        }
        if !payload.previousTurnTranslated.isEmpty {
            return payload.previousTurnTranslated
        }
        return ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            topStrip

            heroArea
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)

            bottomBar
        }
        .padding(.horizontal, horizontalPadding)
        .padding(.vertical, verticalPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    // MARK: Top Strip

    private var topStrip: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(accentColor)
                .frame(width: 7, height: 7)
                .widgetAccentable()

            Text(statusText)
                .font(.system(size: 10.5, weight: .heavy))
                .foregroundStyle(accentColor)
                .lineLimit(1)
                .minimumScaleFactor(0.8)

            Spacer(minLength: 4)

            Text(directionBadgeText)
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(.white.opacity(0.94))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                    Color.white.opacity(isTinted ? 0.14 : 0.12),
                    in: Capsule()
                )
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Hero

    @ViewBuilder
    private var heroArea: some View {
        if isActive, let state = entry.payload?.state {
            activeHero(state: state)
        } else {
            idleHero
        }
    }

    @ViewBuilder
    private func activeHero(state: KhuuLiveActivityAttributes.ContentState) -> some View {
        if widgetFamily == .systemMedium {
            heroLadder(state: state)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .padding(.leading, 10)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(KhuuCarPalette.accent(for: state))
                        .frame(width: 3.5)
                        .widgetAccentable()
                }
        } else {
            heroLadder(state: state)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }

    private func heroLadder(state: KhuuLiveActivityAttributes.ContentState) -> some View {
        ViewThatFits(in: .vertical) {
            if widgetFamily == .systemSmall {
                // Unbounded `primaryLines: nil` on fixed-height candidates ensures ViewThatFits
                // steps down to smaller typography instead of truncating early at 2 lines.
                heroCandidate(
                    state: state,
                    primarySize: 20,
                    primaryLines: nil,
                    showPhonetic: false,
                    showSecondary: true,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                heroCandidate(
                    state: state,
                    primarySize: 20,
                    primaryLines: nil,
                    showPhonetic: false,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                heroCandidate(
                    state: state,
                    primarySize: 17.5,
                    primaryLines: nil,
                    showPhonetic: false,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                heroCandidate(
                    state: state,
                    primarySize: 15.5,
                    primaryLines: nil,
                    showPhonetic: false,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                // Final fallback MUST NOT apply fixedSize(vertical: true) so minimumScaleFactor compresses cleanly.
                heroCandidate(
                    state: state,
                    primarySize: 13.5,
                    primaryLines: 5,
                    showPhonetic: false,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: false,
                    minimumScaleFactor: 0.74
                )
            } else {
                heroCandidate(
                    state: state,
                    primarySize: 24,
                    primaryLines: nil,
                    showPhonetic: true,
                    showSecondary: true,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                heroCandidate(
                    state: state,
                    primarySize: 22,
                    primaryLines: nil,
                    showPhonetic: true,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                heroCandidate(
                    state: state,
                    primarySize: 20,
                    primaryLines: nil,
                    showPhonetic: false,
                    showSecondary: true,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                heroCandidate(
                    state: state,
                    primarySize: 18,
                    primaryLines: nil,
                    showPhonetic: false,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: true,
                    minimumScaleFactor: 0.88
                )
                // Final fallback MUST NOT apply fixedSize(vertical: true) so minimumScaleFactor compresses cleanly.
                heroCandidate(
                    state: state,
                    primarySize: 15,
                    primaryLines: 4,
                    showPhonetic: false,
                    showSecondary: false,
                    secondarySize: 11,
                    fixedIdealHeight: false,
                    minimumScaleFactor: 0.76
                )
            }
        }
    }

    private func heroCandidate(
        state: KhuuLiveActivityAttributes.ContentState,
        primarySize: CGFloat,
        primaryLines: Int?,
        showPhonetic: Bool,
        showSecondary: Bool,
        secondarySize: CGFloat,
        fixedIdealHeight: Bool,
        minimumScaleFactor: CGFloat
    ) -> some View {
        let primaryText = state.compactPrimaryText(maxChars: widgetFamily == .systemSmall ? 88 : 150)
        let primaryColor: Color = (state.isMuted && !isTinted) ? KhuuCarPalette.amberSoft : .white
        let isThai = KhuuWidgetType.containsThai(primaryText)
        let stack = VStack(alignment: .leading, spacing: 2) {
            KhuuWidgetText(
                primaryText,
                size: primarySize,
                weight: .bold,
                color: primaryColor,
                lineLimit: primaryLines,
                minimumScaleFactor: minimumScaleFactor,
                lineSpacing: isThai ? 1 : 0
            )
            .layoutPriority(2)

            if showPhonetic && !state.phoneticText.isEmpty {
                Text(state.phoneticText)
                    .font(KhuuWidgetType.font(for: state.phoneticText, size: 11.5, weight: .semibold))
                    .foregroundStyle(isTinted ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }

            if showSecondary && !state.secondaryDisplayText.isEmpty {
                KhuuWidgetText(
                    state.secondaryDisplayText,
                    size: secondarySize,
                    weight: .regular,
                    color: KhuuCarPalette.mutedText,
                    lineLimit: 1,
                    minimumScaleFactor: 0.8,
                    lineSpacing: 0
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        return Group {
            if fixedIdealHeight {
                stack.fixedSize(horizontal: false, vertical: true)
            } else {
                stack
            }
        }
    }

    private var idleHero: some View {
        let fittedPhrase = KhuuLiveActivityAttributes.ContentState.tailFit(lastTranslatedPhrase, maxChars: 72)
        let isEndedSession = entry.isStale || (entry.payload.map { !$0.isSessionActive } ?? false)
        let titleColor: Color = entry.isStale
            ? KhuuCarPalette.mutedText
            : KhuuCarPalette.tealBright.opacity(0.9)
        return VStack(alignment: .leading, spacing: 4) {
            KhuuWidgetText(
                "Khuu Live",
                size: 12,
                weight: .heavy,
                color: titleColor,
                lineLimit: 1,
                minimumScaleFactor: 0.85,
                lineSpacing: 0
            )

            if !fittedPhrase.isEmpty {
                KhuuWidgetText(
                    fittedPhrase,
                    size: 18,
                    weight: .bold,
                    color: entry.isStale ? .white.opacity(0.72) : .white,
                    lineLimit: 2,
                    minimumScaleFactor: 0.75,
                    lineSpacing: KhuuWidgetType.containsThai(fittedPhrase) ? 1 : 0
                )
            } else {
                KhuuWidgetText(
                    isEndedSession ? "Session ended · Tap to start again" : "Tap Start Live to translate",
                    size: 14,
                    weight: .medium,
                    color: KhuuCarPalette.mutedText,
                    lineLimit: 2,
                    minimumScaleFactor: 0.78
                )
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    // MARK: Bottom Interactive Bar

    @ViewBuilder
    private var bottomBar: some View {
        if isActive, let state = entry.payload?.state {
            activeActionBar(state: state)
        } else {
            startLiveButton
        }
    }

    @ViewBuilder
    private func activeActionBar(state: KhuuLiveActivityAttributes.ContentState) -> some View {
        if widgetFamily == .systemSmall {
            HStack(spacing: 6) {
                muteButton(state: state, iconOnly: true, height: 32)
                if state.hasTranslationContent {
                    replayButton(iconOnly: true, height: 32)
                }
                stopButton(iconOnly: true, height: 32)
            }
            .frame(height: 32)
        } else {
            HStack(spacing: 6) {
                muteButton(state: state, iconOnly: false, height: 34)
                if state.hasTranslationContent {
                    replayButton(iconOnly: false, height: 34)
                }
                stopButton(iconOnly: false, height: 34)
            }
            .frame(height: 34)
        }
    }

    private func muteButton(
        state: KhuuLiveActivityAttributes.ContentState,
        iconOnly: Bool,
        height: CGFloat
    ) -> some View {
        let isMuted = state.isMuted
        let title = isMuted ? "Resume" : "Mute"
        let foreground: Color = isMuted ? KhuuCarPalette.canvas : .white
        return Button(intent: KhuuWidgetToggleMuteIntent()) {
            capsuleActionLabel(
                title: title,
                systemImage: isMuted ? "mic.fill" : "mic.slash.fill",
                iconColor: foreground,
                labelColor: foreground,
                background: isMuted ? KhuuCarPalette.amber : Color.white.opacity(0.13),
                borderColor: nil,
                iconOnly: iconOnly,
                height: height
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(title))
    }

    private func replayButton(iconOnly: Bool, height: CGFloat) -> some View {
        Button(intent: KhuuWidgetReplayLastIntent()) {
            capsuleActionLabel(
                title: "Replay",
                systemImage: "speaker.wave.2.fill",
                iconColor: KhuuCarPalette.tealBright,
                labelColor: .white,
                background: Color.white.opacity(0.13),
                borderColor: nil,
                iconOnly: iconOnly,
                height: height
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Replay"))
        .widgetAccentable()
    }

    private func stopButton(iconOnly: Bool, height: CGFloat) -> some View {
        Button(intent: KhuuWidgetStopLiveIntent()) {
            capsuleActionLabel(
                title: "Stop",
                systemImage: "stop.fill",
                iconColor: KhuuCarPalette.roseBright,
                labelColor: .white,
                background: KhuuCarPalette.rose.opacity(0.26),
                borderColor: KhuuCarPalette.roseBright.opacity(0.45),
                iconOnly: iconOnly,
                height: height
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Stop"))
    }

    private var startLiveButton: some View {
        Button(intent: KhuuWidgetStartLiveIntent()) {
            HStack(spacing: 5) {
                Image(systemName: "waveform")
                    .font(.system(size: 12, weight: .bold))
                Text("Start Live")
                    .font(.system(size: 12, weight: .bold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .frame(height: 34)
            .background(KhuuCarPalette.teal, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Start Live"))
        .widgetAccentable()
        .frame(height: 34)
    }

    private func capsuleActionLabel(
        title: String,
        systemImage: String,
        iconColor: Color,
        labelColor: Color,
        background: Color,
        borderColor: Color?,
        iconOnly: Bool,
        height: CGFloat
    ) -> some View {
        HStack(spacing: 5) {
            Image(systemName: systemImage)
                .font(.system(size: iconOnly ? 13 : 12, weight: .bold))
                .foregroundStyle(iconColor)
            if !iconOnly {
                Text(title)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(labelColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: height)
        .background(background, in: Capsule())
        .overlay {
            if let borderColor {
                Capsule()
                    .stroke(borderColor, lineWidth: 1)
            }
        }
        .contentShape(Capsule())
    }
}

// MARK: - Previews

private enum KhuuCarPlayPreviewData {
    static func payload(
        translatedText: String = "ใกล้ถึงหรือยัง",
        originalText: String = "Are we almost there?",
        phoneticText: String = "klâi thǔeng rǔe yang",
        status: KhuuActivityLiveStatus = .listening,
        isSessionActive: Bool = true
    ) -> KhuuSharedWidgetPayload {
        KhuuSharedWidgetPayload(
            updatedAt: Date(),
            isSessionActive: isSessionActive,
            state: KhuuLiveActivityAttributes.ContentState(
                status: status,
                sourceLangRaw: "en",
                targetLangRaw: "th",
                partnerLangRaw: "en",
                speakerName: "Sten",
                originalText: originalText,
                translatedText: translatedText,
                phoneticText: phoneticText,
                toneLabel: "Couple",
                toneRaw: "couple",
                isGathering: false,
                isCarAudio: true,
                isVoiceOutputEnabled: true,
                isPlayingAudio: false,
                isStreamingPartial: false,
                turnSequence: 1
            ),
            previousTurnTranslated: "",
            previousTurnOriginal: ""
        )
    }
}

#Preview("CarPlay Active — Short Thai", as: .systemSmall) {
    KhuuCarPlayLiveWidget()
} timeline: {
    KhuuCarPlayWidgetEntry(
        date: .now,
        payload: KhuuCarPlayPreviewData.payload(),
        isStale: false
    )
}

#Preview("CarPlay Active — Long Thai", as: .systemSmall) {
    KhuuCarPlayLiveWidget()
} timeline: {
    KhuuCarPlayWidgetEntry(
        date: .now,
        payload: KhuuCarPlayPreviewData.payload(
            translatedText: "เรากำลังจะไปถึงร้านอาหารใกล้แม่น้ำเจ้าพระยาในอีกประมาณสิบห้านาที",
            originalText: "We are almost at the restaurant near the Chao Phraya River in about fifteen minutes.",
            phoneticText: ""
        ),
        isStale: false
    )
}

#Preview("CarPlay Muted", as: .systemSmall) {
    KhuuCarPlayLiveWidget()
} timeline: {
    KhuuCarPlayWidgetEntry(
        date: .now,
        payload: KhuuCarPlayPreviewData.payload(status: .muted),
        isStale: false
    )
}

#Preview("CarPlay Idle", as: .systemSmall) {
    KhuuCarPlayLiveWidget()
} timeline: {
    KhuuCarPlayWidgetEntry(
        date: .now,
        payload: KhuuCarPlayPreviewData.payload(isSessionActive: false),
        isStale: false
    )
}

#Preview("Home Screen — Medium", as: .systemMedium) {
    KhuuCarPlayLiveWidget()
} timeline: {
    KhuuCarPlayWidgetEntry(
        date: .now,
        payload: KhuuCarPlayPreviewData.payload(),
        isStale: false
    )
}
