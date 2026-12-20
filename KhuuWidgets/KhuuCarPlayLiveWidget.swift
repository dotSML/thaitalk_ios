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
            let staleInterval: TimeInterval = payload.state.status == .muted ? 600 : 240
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
    @Environment(\.showsWidgetContainerBackground) private var showsWidgetContainerBackground
    @Environment(\.widgetRenderingMode) private var widgetRenderingMode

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
        guard let payload = entry.payload, payload.isSessionActive else { return "READY" }
        return payload.state.isMuted ? "MUTED" : payload.state.statusLabel.uppercased()
    }

    private var directionBadgeText: String {
        entry.payload?.state.directionBadge ?? "EN → ไทย"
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
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    // MARK: Top Strip (14 pt)

    private var topStrip: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(accentColor)
                .frame(width: 7, height: 7)
                .widgetAccentable()

            Text(statusText)
                .font(.system(size: 10, weight: .heavy))
                .foregroundStyle(accentColor)
                .lineLimit(1)
                .minimumScaleFactor(0.8)

            Spacer(minLength: 4)

            Text(directionBadgeText)
                .font(KhuuWidgetType.font(for: directionBadgeText, size: 10, weight: .bold))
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
        .frame(height: 14)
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

    private func activeHero(state: KhuuLiveActivityAttributes.ContentState) -> some View {
        HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(KhuuCarPalette.accent(for: state))
                .frame(width: 4)
                .frame(maxHeight: .infinity)
                .widgetAccentable()

            heroLadder(state: state)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private func heroLadder(state: KhuuLiveActivityAttributes.ContentState) -> some View {
        ViewThatFits(in: .vertical) {
            // 1. 26 pt bold (2 lines) + phonetic + original
            heroCandidate(
                state: state,
                primarySize: 26,
                primaryLines: 2,
                showPhonetic: true,
                showOriginal: true,
                fixedIdealHeight: true
            )
            // 2. 26 pt bold (2 lines) + phonetic
            heroCandidate(
                state: state,
                primarySize: 26,
                primaryLines: 2,
                showPhonetic: true,
                showOriginal: false,
                fixedIdealHeight: true
            )
            // 3. 26 pt bold (2 lines) alone
            heroCandidate(
                state: state,
                primarySize: 26,
                primaryLines: 2,
                showPhonetic: false,
                showOriginal: false,
                fixedIdealHeight: true
            )
            // 4. 21 pt bold (3 lines) + original
            heroCandidate(
                state: state,
                primarySize: 21,
                primaryLines: 3,
                showPhonetic: false,
                showOriginal: true,
                fixedIdealHeight: true
            )
            // 5. 21 pt bold (3 lines) alone
            heroCandidate(
                state: state,
                primarySize: 21,
                primaryLines: 3,
                showPhonetic: false,
                showOriginal: false,
                fixedIdealHeight: true
            )
            // 6. 16.5 pt bold (4 lines) fallback — no fixedSize so minimumScaleFactor compresses cleanly
            heroCandidate(
                state: state,
                primarySize: 16.5,
                primaryLines: 4,
                showPhonetic: false,
                showOriginal: false,
                fixedIdealHeight: false
            )
        }
    }

    private func heroCandidate(
        state: KhuuLiveActivityAttributes.ContentState,
        primarySize: CGFloat,
        primaryLines: Int,
        showPhonetic: Bool,
        showOriginal: Bool,
        fixedIdealHeight: Bool
    ) -> some View {
        let primaryColor: Color = (state.isMuted && !isTinted)
            ? KhuuCarPalette.amberSoft
            : .white
        let isThaiPrimary = KhuuWidgetType.containsThai(state.primaryDisplayText)
        let originalLineLimit = widgetFamily == .systemMedium ? 2 : 1
        let stack = VStack(alignment: .leading, spacing: 2) {
            KhuuWidgetText(
                state.primaryDisplayText,
                size: primarySize,
                weight: .bold,
                color: primaryColor,
                lineLimit: primaryLines,
                minimumScaleFactor: fixedIdealHeight ? 0.88 : 0.68,
                lineSpacing: isThaiPrimary ? 1 : 0
            )
            .layoutPriority(2)

            if showPhonetic && !state.phoneticText.isEmpty {
                Text(state.phoneticText)
                    .font(KhuuWidgetType.font(for: state.phoneticText, size: 11.5, weight: .semibold))
                    .foregroundStyle(isTinted ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }

            if showOriginal && !state.secondaryDisplayText.isEmpty {
                KhuuWidgetText(
                    state.secondaryDisplayText,
                    size: 10.5,
                    weight: .regular,
                    color: KhuuCarPalette.mutedText,
                    lineLimit: originalLineLimit,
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
        let phrase = lastTranslatedPhrase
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

            if !phrase.isEmpty {
                KhuuWidgetText(
                    phrase,
                    size: 18,
                    weight: .bold,
                    color: entry.isStale ? .white.opacity(0.72) : .white,
                    lineLimit: 2,
                    minimumScaleFactor: 0.75,
                    lineSpacing: KhuuWidgetType.containsThai(phrase) ? 1 : 0
                )
            } else {
                KhuuWidgetText(
                    "Tap Start Live for hands-free translation",
                    size: 14,
                    weight: .medium,
                    color: KhuuCarPalette.mutedText,
                    lineLimit: 3,
                    minimumScaleFactor: 0.78
                )
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    // MARK: Bottom Interactive Bar (28 pt)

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
        HStack(spacing: 6) {
            muteButton(state: state)
            if widgetFamily == .systemMedium {
                replayButton
                stopButton
            } else if state.hasTranslationContent {
                replayButton
            } else {
                stopButton
            }
        }
        .frame(height: 28)
    }

    private func muteButton(state: KhuuLiveActivityAttributes.ContentState) -> some View {
        let isMuted = state.isMuted
        let foreground: Color = isMuted ? .black : .white
        let background: Color = isMuted
            ? KhuuCarPalette.amber
            : Color.white.opacity(showsWidgetContainerBackground ? 0.14 : 0.18)
        return Button(intent: KhuuWidgetToggleMuteIntent()) {
            actionButtonLabel(
                title: isMuted ? "Resume" : "Mute",
                systemImage: isMuted ? "mic.fill" : "mic.slash.fill",
                foreground: foreground,
                background: background
            )
        }
        .buttonStyle(.plain)
    }

    private var replayButton: some View {
        Button(intent: KhuuWidgetReplayLastIntent()) {
            actionButtonLabel(
                title: "Replay",
                systemImage: "speaker.wave.2.fill",
                foreground: .white,
                background: KhuuCarPalette.teal.opacity(0.30)
            )
        }
        .buttonStyle(.plain)
        .widgetAccentable()
    }

    private var stopButton: some View {
        Button(intent: KhuuWidgetStopLiveIntent()) {
            actionButtonLabel(
                title: "Stop",
                systemImage: "stop.fill",
                foreground: .white,
                background: KhuuCarPalette.rose.opacity(0.84)
            )
        }
        .buttonStyle(.plain)
    }

    private var startLiveButton: some View {
        Button(intent: KhuuWidgetStartLiveIntent()) {
            actionButtonLabel(
                title: "Start Live",
                systemImage: "waveform",
                foreground: .white,
                background: KhuuCarPalette.teal
            )
        }
        .buttonStyle(.plain)
        .widgetAccentable()
        .frame(height: 28)
    }

    private func actionButtonLabel(
        title: String,
        systemImage: String,
        foreground: Color,
        background: Color
    ) -> some View {
        Label(title, systemImage: systemImage)
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(foreground)
            .lineLimit(1)
            .minimumScaleFactor(0.78)
            .frame(maxWidth: .infinity)
            .frame(height: 28)
            .background(
                background,
                in: RoundedRectangle(cornerRadius: 9, style: .continuous)
            )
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
