import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

/// iOS 26 CarPlay Dashboard (`.small`), Lock Screen, StandBy, and Dynamic Island Live Activity
/// rendering a simplified, glanceable carified version of Khuu's live bilingual UI.
struct KhuuLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: KhuuLiveActivityAttributes.self) { context in
            KhuuLiveActivityEntryView(context: context)
                .widgetURL(URL(string: "khuu://live"))
                .activityBackgroundTint(KhuuCarPalette.canvas)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(context.isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: context.state))
                            .frame(width: 8, height: 8)
                        Text(context.state.directionBadge)
                            .font(KhuuWidgetType.font(for: context.state.directionBadge, size: 12, weight: .bold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                    }
                }

                DynamicIslandExpandedRegion(.trailing) {
                    HStack(spacing: 4) {
                        if context.state.isCarAudio && !context.isStale {
                            Image(systemName: "car.fill")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(KhuuCarPalette.tealBright)
                        }
                        if !context.isStale {
                            Image(systemName: context.state.toneSystemImage)
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(KhuuCarPalette.toneAccent(context.state.toneRaw))
                        }
                        Text(context.isStale ? "Ended" : context.state.statusLabel)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(context.isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: context.state))
                            .lineLimit(1)
                    }
                }

                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        if context.isStale {
                            KhuuStaleBannerContent(compact: true)
                        } else {
                            HStack(alignment: .top, spacing: 8) {
                                RoundedRectangle(cornerRadius: 2, style: .continuous)
                                    .fill(KhuuCarPalette.accent(for: context.state))
                                    .frame(width: 4)
                                    .frame(minHeight: 24)

                                VStack(alignment: .leading, spacing: 2) {
                                    KhuuWidgetText(
                                        context.state.primaryDisplayText,
                                        size: 15,
                                        weight: .bold,
                                        color: .white,
                                        lineLimit: 2
                                    )
                                    if !context.state.phoneticText.isEmpty {
                                        Text(context.state.phoneticText)
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(KhuuCarPalette.tealBright)
                                            .lineLimit(1)
                                    }
                                    if !context.state.secondaryDisplayText.isEmpty {
                                        KhuuWidgetText(
                                            context.state.secondaryDisplayText,
                                            size: 11,
                                            weight: .regular,
                                            color: KhuuCarPalette.mutedText,
                                            lineLimit: 1
                                        )
                                    }
                                }
                                Spacer(minLength: 0)
                            }
                            .fixedSize(horizontal: false, vertical: true)
                        }

                        KhuuLockScreenActionBar(state: context.state, compact: true, isStale: context.isStale)
                    }
                    .padding(.top, 2)
                }
            } compactLeading: {
                HStack(spacing: 3) {
                    Circle()
                        .fill(context.isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: context.state))
                        .frame(width: 6, height: 6)
                    Text(context.state.compactDirectionBadge)
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
            } compactTrailing: {
                Image(systemName: context.isStale ? "pause.circle.fill" : KhuuCarPalette.statusIcon(for: context.state))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(context.isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: context.state))
            } minimal: {
                Image(systemName: context.isStale ? "pause.circle.fill" : KhuuCarPalette.statusIcon(for: context.state))
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(context.isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: context.state))
            }
            .widgetURL(URL(string: "khuu://live"))
            .keylineTint(context.isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: context.state))
        }
        .supplementalActivityFamilies([.small])
    }
}

private struct KhuuLiveActivityEntryView: View {
    @Environment(\.activityFamily) private var activityFamily
    @Environment(\.isLuminanceReduced) private var isLuminanceReduced
    let context: ActivityViewContext<KhuuLiveActivityAttributes>

    var body: some View {
        switch activityFamily {
        case .small:
            CarPlayCompactLiveActivityView(
                state: context.state,
                isStale: context.isStale,
                isLuminanceReduced: isLuminanceReduced
            )
        default:
            LockScreenLiveActivityView(
                state: context.state,
                isStale: context.isStale,
                isLuminanceReduced: isLuminanceReduced
            )
        }
    }
}

/// High-contrast, zero-clutter carified Khuu card for iOS 26 CarPlay Dashboard & Apple Watch Smart Stack.
/// CarPlay sizes the `.small` activity card in landscape (170×78, 240×78, or 240×100 pt), so the layout
/// fills the whole card, scales the translation up when phrases are short, and keeps supporting lines
/// readable instead of clamping them to tiny fixed fonts.
private struct CarPlayCompactLiveActivityView: View {
    let state: KhuuLiveActivityAttributes.ContentState
    let isStale: Bool
    let isLuminanceReduced: Bool

    var body: some View {
        let baseAccent = isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: state)
        let accent = isLuminanceReduced ? baseAccent.opacity(0.65) : baseAccent

        GeometryReader { proxy in
            let size = proxy.size
            let isWide = size.width >= 215
            let isTall = size.height >= 92
            let horizontalPad: CGFloat = isWide ? 10 : 8
            let verticalPad: CGFloat = 3
            let headerFontSize: CGFloat = isWide ? 11 : 10.5
            let headerHeight: CGFloat = (headerFontSize * 1.7).rounded(.up)
            let sectionSpacing: CGFloat = 1
            let barWidth: CGFloat = isWide ? 4 : 3
            let barSpacing: CGFloat = isWide ? 8 : 6
            let textWidth = max(0, size.width - (horizontalPad * 2) - barWidth - barSpacing)
            let heroHeight = max(0, size.height - (verticalPad * 2) - headerHeight - sectionSpacing)

            VStack(alignment: .leading, spacing: sectionSpacing) {
                compactHeader(
                    accent: accent,
                    fontSize: headerFontSize,
                    showContextIcons: isWide
                )
                .frame(height: headerHeight)

                if isStale {
                    KhuuStaleBannerContent(compact: true)
                        .frame(maxHeight: .infinity, alignment: .leading)
                } else {
                    HStack(alignment: .top, spacing: barSpacing) {
                        RoundedRectangle(cornerRadius: 2, style: .continuous)
                            .fill(accent)
                            .frame(width: barWidth, height: heroHeight)

                        compactHero(isWide: isWide, isTall: isTall)
                            .frame(width: textWidth, height: heroHeight, alignment: .topLeading)
                    }
                    .frame(width: size.width - (horizontalPad * 2), height: heroHeight, alignment: .topLeading)
                }
            }
            .padding(.horizontal, horizontalPad)
            .padding(.vertical, verticalPad)
            .frame(width: size.width, height: size.height, alignment: .topLeading)
        }
    }

    private func compactHeader(accent: Color, fontSize: CGFloat, showContextIcons: Bool) -> some View {
        let statusText = isStale ? "SESSION ENDED" : state.statusLabel.uppercased()
        return HStack(spacing: 4) {
            Circle()
                .fill(accent)
                .frame(width: 7, height: 7)

            Text(statusText)
                .font(KhuuWidgetType.font(for: statusText, size: fontSize, weight: .heavy))
                .foregroundStyle(accent)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .layoutPriority(2)

            Spacer(minLength: 2)

            if !isStale {
                if showContextIcons {
                    if state.isCarAudio {
                        Image(systemName: "car.fill")
                            .font(.system(size: fontSize + 1, weight: .bold))
                            .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                    } else if state.isGathering {
                        Image(systemName: "person.3.fill")
                            .font(.system(size: fontSize + 1, weight: .bold))
                            .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.violetBright)
                    }
                }

                Image(systemName: state.toneSystemImage)
                    .font(.system(size: fontSize + 1, weight: .bold))
                    .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.toneAccent(state.toneRaw))
            }

            Text(state.directionBadge)
                .font(KhuuWidgetType.font(for: state.directionBadge, size: fontSize, weight: .bold))
                .foregroundStyle(.white.opacity(isLuminanceReduced ? 0.78 : 0.94))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .background(Color.white.opacity(isLuminanceReduced ? 0.06 : 0.12), in: Capsule())
                .layoutPriority(1)
        }
    }

    private struct CompactHeroSpec {
        let heroFont: CGFloat
        let heroLines: Int
        let showPhonetic: Bool
        let showSecondary: Bool
    }

    private func resolveCompactHeroSpec(isWide: Bool, isTall: Bool) -> CompactHeroSpec {
        let count = state.primaryDisplayText.count
        let hasPhonetic = !state.phoneticText.isEmpty
        let hasSecondary = !state.secondaryDisplayText.isEmpty
        if count <= 28 {
            return CompactHeroSpec(
                heroFont: isTall ? 22 : (isWide ? 20 : 19),
                heroLines: isTall ? 3 : 2,
                showPhonetic: isTall && hasPhonetic,
                showSecondary: hasSecondary
            )
        }
        if count <= 64 {
            return CompactHeroSpec(
                heroFont: isTall ? 19 : 17,
                heroLines: isTall ? 3 : 2,
                showPhonetic: false,
                showSecondary: hasSecondary && (isTall || count <= 44)
            )
        }
        return CompactHeroSpec(
            heroFont: isTall ? 17 : 15,
            heroLines: isTall ? 3 : 2,
            showPhonetic: false,
            showSecondary: hasSecondary && isTall && count <= 90
        )
    }

    private func compactHero(isWide: Bool, isTall: Bool) -> some View {
        let spec = resolveCompactHeroSpec(isWide: isWide, isTall: isTall)
        return compactHeroText(
            primarySize: spec.heroFont,
            primaryLines: spec.heroLines,
            showPhonetic: spec.showPhonetic,
            showSecondary: spec.showSecondary,
            fixedIdealHeight: true
        )
    }

    private func compactHeroText(
        primarySize: CGFloat,
        primaryLines: Int,
        showPhonetic: Bool,
        showSecondary: Bool,
        fixedIdealHeight: Bool
    ) -> some View {
        let primaryColor: Color = (state.isMuted && !isLuminanceReduced)
            ? KhuuCarPalette.amberSoft
            : .white.opacity(isLuminanceReduced ? 0.85 : 1.0)
        let supportingSize = min(13, max(11, (primarySize * 0.48).rounded()))
        let textStack = VStack(alignment: .leading, spacing: 1) {
            KhuuWidgetText(
                state.primaryDisplayText,
                size: primarySize,
                weight: .bold,
                color: primaryColor,
                lineLimit: primaryLines,
                minimumScaleFactor: 0.72,
                lineSpacing: 0
            )
            .layoutPriority(2)

            if showPhonetic && !state.phoneticText.isEmpty {
                Text(state.phoneticText)
                    .font(KhuuWidgetType.font(for: state.phoneticText, size: supportingSize, weight: .semibold))
                    .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }

            if showSecondary && !state.secondaryDisplayText.isEmpty {
                Text(state.secondaryDisplayText)
                    .font(KhuuWidgetType.font(for: state.secondaryDisplayText, size: supportingSize, weight: .regular))
                    .foregroundStyle(KhuuCarPalette.mutedText)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        return Group {
            if fixedIdealHeight {
                textStack.fixedSize(horizontal: false, vertical: true)
            } else {
                textStack
            }
        }
    }
}

/// Full Lock Screen / StandBy Live Activity view with bilingual Khuu card and in-process background controls.
private struct LockScreenLiveActivityView: View {
    let state: KhuuLiveActivityAttributes.ContentState
    let isStale: Bool
    let isLuminanceReduced: Bool

    var body: some View {
        let baseAccent = isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: state)
        let accent = isLuminanceReduced ? baseAccent.opacity(0.65) : baseAccent

        VStack(alignment: .leading, spacing: 10) {
            // Header strip
            HStack(spacing: 6) {
                HStack(spacing: 5) {
                    Circle()
                        .fill(accent)
                        .frame(width: 8, height: 8)
                    Text("Khuu")
                        .font(.caption.weight(.heavy))
                        .foregroundStyle(.white.opacity(isLuminanceReduced ? 0.8 : 1.0))
                    Text("·")
                        .foregroundStyle(KhuuCarPalette.mutedText)
                    Text(isStale ? "Session Ended" : state.statusLabel)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(accent)
                }

                Spacer(minLength: 6)

                if state.isCarAudio && !isStale {
                    Label("CarPlay", systemImage: "car.fill")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            (isLuminanceReduced ? Color.white.opacity(0.08) : KhuuCarPalette.teal.opacity(0.22)),
                            in: Capsule()
                        )
                }

                HStack(spacing: 4) {
                    if !isStale {
                        Image(systemName: state.toneSystemImage)
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.toneAccent(state.toneRaw))
                    }
                    Text(state.directionBadge)
                        .font(KhuuWidgetType.font(for: state.directionBadge, size: 11, weight: .bold))
                        .foregroundStyle(.white.opacity(isLuminanceReduced ? 0.78 : 1.0))
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Color.white.opacity(isLuminanceReduced ? 0.06 : 0.11), in: Capsule())
            }

            if isStale {
                KhuuStaleBannerContent(compact: false)
            } else {
                // Bilingual translation card
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 3, style: .continuous)
                        .fill(accent)
                        .frame(width: 5)

                    VStack(alignment: .leading, spacing: 4) {
                        KhuuWidgetText(
                            state.primaryDisplayText,
                            size: 17,
                            weight: .bold,
                            color: (state.isMuted && !isLuminanceReduced) ? KhuuCarPalette.amberSoft : .white.opacity(isLuminanceReduced ? 0.85 : 1.0),
                            lineLimit: 3,
                            minimumScaleFactor: 0.85
                        )

                        if !state.phoneticText.isEmpty {
                            Text(state.phoneticText)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                                .lineLimit(2)
                        }

                        if !state.secondaryDisplayText.isEmpty {
                            KhuuWidgetText(
                                state.secondaryDisplayText,
                                size: 12,
                                weight: .regular,
                                color: KhuuCarPalette.mutedText,
                                lineLimit: 2
                            )
                        }
                    }
                    Spacer(minLength: 0)
                }
                .fixedSize(horizontal: false, vertical: true)
            }

            if !isLuminanceReduced {
                KhuuLockScreenActionBar(state: state, compact: false, isStale: isStale)
            }
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 13)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct KhuuStaleBannerContent: View {
    let compact: Bool

    private var titleFont: Font {
        compact ? Font.system(size: 13, weight: .semibold) : Font.subheadline.weight(.semibold)
    }

    private var subtitleFont: Font {
        compact ? Font.system(size: 11) : Font.caption2
    }

    var body: some View {
        HStack(spacing: compact ? 6 : 8) {
            Image(systemName: "waveform.slash")
                .font(compact ? Font.system(size: 13, weight: .semibold) : Font.subheadline)
                .foregroundStyle(KhuuCarPalette.mutedText)
            VStack(alignment: .leading, spacing: 1) {
                Text("Live session inactive")
                    .font(titleFont)
                    .foregroundStyle(.white.opacity(0.85))
                    .lineLimit(1)
                    .minimumScaleFactor(compact ? 0.75 : 1)
                Text(compact ? "Tap to reopen or stop" : "Tap to reopen Khuu or Stop to dismiss")
                    .font(subtitleFont)
                    .foregroundStyle(KhuuCarPalette.mutedText)
                    .lineLimit(1)
                    .minimumScaleFactor(compact ? 0.75 : 1)
            }
            Spacer(minLength: 0)
        }
    }
}

/// Interactive background controls on iPhone Lock Screen & Dynamic Island (not rendered on CarPlay `.small`).
private struct KhuuLockScreenActionBar: View {
    let state: KhuuLiveActivityAttributes.ContentState
    let compact: Bool
    let isStale: Bool

    var body: some View {
        HStack(spacing: 8) {
            if !isStale {
                Button(intent: ToggleKhuuLiveMuteIntent()) {
                    Label(
                        state.isMuted ? "Resume" : "Mute",
                        systemImage: state.isMuted ? "mic.fill" : "mic.slash.fill"
                    )
                    .font((compact ? Font.caption2 : Font.caption).weight(.bold))
                    .foregroundStyle(state.isMuted ? Color.black : .white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, compact ? 6 : 8)
                    .background(
                        state.isMuted ? KhuuCarPalette.amber : Color.white.opacity(0.14),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
                }
                .buttonStyle(.plain)

                if state.hasTranslationContent {
                    Button(intent: ReplayKhuuLastTurnIntent()) {
                        Label("Replay", systemImage: "speaker.wave.2.fill")
                            .font((compact ? Font.caption2 : Font.caption).weight(.bold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, compact ? 6 : 8)
                            .background(
                                KhuuCarPalette.teal.opacity(0.28),
                                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }

            Button(intent: StopKhuuLiveSessionIntent()) {
                Label(isStale ? "Dismiss" : "Stop", systemImage: isStale ? "xmark" : "stop.fill")
                    .font((compact ? Font.caption2 : Font.caption).weight(.bold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: isStale ? .infinity : nil)
                    .padding(.horizontal, compact ? 10 : 14)
                    .padding(.vertical, compact ? 6 : 8)
                    .background(
                        (isStale ? Color.white.opacity(0.18) : KhuuCarPalette.rose.opacity(0.85)),
                        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                    )
            }
            .buttonStyle(.plain)
        }
    }
}

/// Thai-aware text renderer for `KhuuWidgets` using bundled `NotoSansThai` + `.typesettingLanguage(.thai)`
/// so upper vowels and tone marks never clip on CarPlay Dashboard or Lock Screen.
private struct KhuuWidgetText: View {
    let text: String
    let size: CGFloat
    let weight: Font.Weight
    let color: Color
    let lineLimit: Int
    let minimumScaleFactor: CGFloat
    let lineSpacing: CGFloat?

    init(
        _ text: String,
        size: CGFloat,
        weight: Font.Weight,
        color: Color,
        lineLimit: Int,
        minimumScaleFactor: CGFloat = 0.9,
        lineSpacing: CGFloat? = nil
    ) {
        self.text = text
        self.size = size
        self.weight = weight
        self.color = color
        self.lineLimit = lineLimit
        self.minimumScaleFactor = minimumScaleFactor
        self.lineSpacing = lineSpacing
    }

    var body: some View {
        let isThai = KhuuWidgetType.containsThai(text)
        let resolvedLineSpacing = lineSpacing ?? (isThai ? 4 : 1)
        let base = Text(text)
            .font(KhuuWidgetType.font(for: text, size: size, weight: weight))
            .foregroundStyle(color)
            .lineSpacing(resolvedLineSpacing)
            .lineLimit(lineLimit)
            .minimumScaleFactor(minimumScaleFactor)
        if isThai {
            base.typesettingLanguage(.init(languageCode: .thai))
        } else {
            base
        }
    }
}

private enum KhuuWidgetType {
    static func containsThai(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0x0E00 && $0.value <= 0x0E7F }
    }

    static func font(for text: String, size: CGFloat, weight: Font.Weight) -> Font {
        guard containsThai(text) else {
            return .system(size: size, weight: weight)
        }
        let name: String
        switch weight {
        case .bold, .heavy, .black:
            name = "NotoSansThai-Bold"
        case .semibold:
            name = "NotoSansThai-SemiBold"
        case .medium:
            name = "NotoSansThai-Medium"
        default:
            name = "NotoSansThai-Regular"
        }
        return .custom(name, fixedSize: size)
    }
}

private enum KhuuCarPalette {
    static let canvas = Color(red: 0.043, green: 0.067, blue: 0.090)       // #0B1117
    static let teal = Color(red: 0.078, green: 0.722, blue: 0.651)         // #14B8A6
    static let tealBright = Color(red: 0.369, green: 0.918, blue: 0.831)   // #5EEAD4
    static let sapphire = Color(red: 0.231, green: 0.510, blue: 0.965)     // #3B82F6
    static let emerald = Color(red: 0.063, green: 0.725, blue: 0.506)      // #10B981
    static let amber = Color(red: 0.961, green: 0.620, blue: 0.043)        // #F59E0B
    static let amberSoft = Color(red: 0.992, green: 0.902, blue: 0.541)    // #FDE68A
    static let rose = Color(red: 0.882, green: 0.114, blue: 0.282)         // #E11D48
    static let roseBright = Color(red: 0.984, green: 0.443, blue: 0.522)   // #FB7185
    static let violetBright = Color(red: 0.655, green: 0.545, blue: 0.980) // #A78BFA
    static let mutedText = Color(red: 0.580, green: 0.639, blue: 0.722)    // #94A3B8

    static func accent(for state: KhuuLiveActivityAttributes.ContentState) -> Color {
        if state.isMuted {
            return amber
        }
        if state.status == .reconnecting {
            return roseBright
        }
        if state.isPlayingAudio {
            return emerald
        }
        if state.hasTranslationContent {
            return state.targetLangRaw == "th" ? teal : sapphire
        }
        return teal
    }

    static func toneAccent(_ toneRaw: String) -> Color {
        switch toneRaw {
        case "couple": return roseBright
        case "polite": return tealBright
        default: return mutedText
        }
    }

    static func statusIcon(for state: KhuuLiveActivityAttributes.ContentState) -> String {
        if state.isMuted { return "mic.slash.fill" }
        if state.status == .reconnecting { return "wifi.exclamationmark" }
        if state.isPlayingAudio { return "speaker.wave.2.fill" }
        return "waveform"
    }
}
