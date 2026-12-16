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
private struct CarPlayCompactLiveActivityView: View {
    let state: KhuuLiveActivityAttributes.ContentState
    let isStale: Bool
    let isLuminanceReduced: Bool

    var body: some View {
        let baseAccent = isStale ? KhuuCarPalette.mutedText : KhuuCarPalette.accent(for: state)
        let accent = isLuminanceReduced ? baseAccent.opacity(0.65) : baseAccent

        VStack(alignment: .leading, spacing: 5) {
            // Top bar: live status dot + status + direction + car/tone badges
            HStack(spacing: 5) {
                Circle()
                    .fill(accent)
                    .frame(width: 7, height: 7)

                Text((isStale ? "SESSION ENDED" : state.statusLabel.uppercased()))
                    .font(.system(size: 10, weight: .heavy))
                    .foregroundStyle(accent)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if !isStale {
                    if state.isCarAudio {
                        Image(systemName: "car.fill")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                    } else if state.isGathering {
                        Image(systemName: "person.3.fill")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.violetBright)
                    }

                    Image(systemName: state.toneSystemImage)
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.toneAccent(state.toneRaw))
                }

                Text(state.directionBadge)
                    .font(KhuuWidgetType.font(for: state.directionBadge, size: 10, weight: .bold))
                    .foregroundStyle(.white.opacity(isLuminanceReduced ? 0.72 : 0.92))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.white.opacity(isLuminanceReduced ? 0.06 : 0.12), in: Capsule())
                    .lineLimit(1)
            }

            if isStale {
                KhuuStaleBannerContent(compact: true)
            } else {
                // Hero bilingual stage with Khuu pane color bar (no `.fixedSize` so CarPlay `.small` never clips vertically)
                HStack(alignment: .top, spacing: 8) {
                    RoundedRectangle(cornerRadius: 2.5, style: .continuous)
                        .fill(accent)
                        .frame(width: 4)

                    VStack(alignment: .leading, spacing: 2) {
                        KhuuWidgetText(
                            state.primaryDisplayText,
                            size: 15,
                            weight: .bold,
                            color: (state.isMuted && !isLuminanceReduced) ? KhuuCarPalette.amberSoft : .white.opacity(isLuminanceReduced ? 0.85 : 1.0),
                            lineLimit: state.phoneticText.isEmpty ? 3 : 2,
                            minimumScaleFactor: 0.8
                        )

                        if !state.phoneticText.isEmpty {
                            Text(state.phoneticText)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(isLuminanceReduced ? KhuuCarPalette.mutedText : KhuuCarPalette.tealBright)
                                .lineLimit(1)
                        }

                        if !state.secondaryDisplayText.isEmpty {
                            KhuuWidgetText(
                                state.secondaryDisplayText,
                                size: 11,
                                weight: .regular,
                                color: KhuuCarPalette.mutedText,
                                lineLimit: 1
                            )
                        }
                    }
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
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

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "waveform.slash")
                .font(compact ? .caption : .subheadline)
                .foregroundStyle(KhuuCarPalette.mutedText)
            VStack(alignment: .leading, spacing: 2) {
                Text("Live session inactive")
                    .font((compact ? Font.caption : Font.subheadline).weight(.semibold))
                    .foregroundStyle(.white.opacity(0.85))
                Text("Tap to reopen Khuu or Stop to dismiss")
                    .font(.caption2)
                    .foregroundStyle(KhuuCarPalette.mutedText)
                    .lineLimit(1)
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

    init(
        _ text: String,
        size: CGFloat,
        weight: Font.Weight,
        color: Color,
        lineLimit: Int,
        minimumScaleFactor: CGFloat = 0.9
    ) {
        self.text = text
        self.size = size
        self.weight = weight
        self.color = color
        self.lineLimit = lineLimit
        self.minimumScaleFactor = minimumScaleFactor
    }

    var body: some View {
        let isThai = KhuuWidgetType.containsThai(text)
        let base = Text(text)
            .font(KhuuWidgetType.font(for: text, size: size, weight: weight))
            .foregroundStyle(color)
            .lineSpacing(isThai ? 4 : 1)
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
        return .custom(name, size: size, relativeTo: .body)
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
