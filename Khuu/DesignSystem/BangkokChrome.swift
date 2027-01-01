import SwiftUI

/// Reusable Bangkok Sunset UI primitives matching bangkok-client's primitives.css.
public enum BangkokMetrics {
    public static let cardRadius: CGFloat = 20
    public static let fieldRadius: CGFloat = 14
    public static let sheetRadius: CGFloat = 28
    public static let hubDockBottomClearance: CGFloat = 96
}

// MARK: - Brand Mark (mirrors bangkok-client/public/logo.svg)

public struct BangkokBrandMark: View {
    public let size: CGFloat

    public init(size: CGFloat = 28) {
        self.size = size
    }

    public var body: some View {
        Canvas { context, canvasSize in
            let s = min(canvasSize.width, canvasSize.height)
            let scale = s / 512.0
            let bgRect = CGRect(x: 0, y: 0, width: s, height: s)
            let bgPath = Path(roundedRect: bgRect, cornerRadius: 116 * scale, style: .continuous)
            context.fill(bgPath, with: .color(Color(hex: 0x1C1917)))

            let strokeStyle = StrokeStyle(lineWidth: 56 * scale, lineCap: .round)
            let center = CGPoint(x: 256 * scale, y: 256 * scale)
            let radius = 94 * scale

            var topArc = Path()
            topArc.addArc(
                center: center,
                radius: radius,
                startAngle: .degrees(206),
                endAngle: .degrees(334),
                clockwise: false
            )
            context.stroke(topArc, with: .color(Color(hex: 0xF59E0B)), style: strokeStyle)

            var bottomArc = Path()
            bottomArc.addArc(
                center: center,
                radius: radius,
                startAngle: .degrees(26),
                endAngle: .degrees(154),
                clockwise: false
            )
            context.stroke(bottomArc, with: .color(Color(hex: 0xC2410C)), style: strokeStyle)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: - Card & Field Modifiers

private struct BangkokCardModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    let cornerRadius: CGFloat
    let isHighlighted: Bool

    func body(content: Content) -> some View {
        content
            .background(
                KhuuTheme.surfaceBackground(colorScheme),
                in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(
                        isHighlighted
                            ? KhuuTheme.sunsetAccent(colorScheme).opacity(0.55)
                            : KhuuTheme.subtleBorder(colorScheme),
                        lineWidth: isHighlighted ? 1.25 : 1
                    )
            )
            .shadow(
                color: colorScheme == .dark ? .clear : Color(hex: 0x1C1917, alpha: 0.08),
                radius: colorScheme == .dark ? 0 : 14,
                x: 0,
                y: colorScheme == .dark ? 0 : 6
            )
            .shadow(
                color: isHighlighted ? KhuuTheme.sunsetAccentGlow(colorScheme) : .clear,
                radius: isHighlighted ? 6 : 0,
                x: 0,
                y: 0
            )
    }
}

private struct BangkokFieldModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    let isFocused: Bool

    func body(content: Content) -> some View {
        content
            .background(
                isFocused
                    ? KhuuTheme.surfaceBackground(colorScheme)
                    : KhuuTheme.fieldBackground(colorScheme),
                in: RoundedRectangle(cornerRadius: BangkokMetrics.fieldRadius, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: BangkokMetrics.fieldRadius, style: .continuous)
                    .stroke(
                        isFocused
                            ? KhuuTheme.sunsetAccent(colorScheme).opacity(0.55)
                            : KhuuTheme.subtleBorder(colorScheme).opacity(0.5),
                        lineWidth: 1
                    )
            )
    }
}

public extension View {
    func bangkokCard(
        cornerRadius: CGFloat = BangkokMetrics.cardRadius,
        highlighted: Bool = false
    ) -> some View {
        modifier(BangkokCardModifier(cornerRadius: cornerRadius, isHighlighted: highlighted))
    }

    func bangkokField(focused: Bool = false) -> some View {
        modifier(BangkokFieldModifier(isFocused: focused))
    }
}

// MARK: - Buttons

public struct BangkokPrimaryButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(KhuuTheme.sunsetAccentInk(colorScheme))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .padding(.horizontal, 20)
            .background(KhuuTheme.sunsetAccent(colorScheme), in: Capsule())
            .shadow(
                color: isEnabled
                    ? KhuuTheme.sunsetAccent(colorScheme).opacity(colorScheme == .dark ? 0.30 : 0.35)
                    : .clear,
                radius: 12,
                x: 0,
                y: 6
            )
            .opacity(isEnabled ? 1.0 : 0.42)
            .scaleEffect(configuration.isPressed && !reduceMotion && isEnabled ? 0.96 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

public struct BangkokSecondaryButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(KhuuTheme.primaryText(colorScheme))
            .padding(.vertical, 9)
            .padding(.horizontal, 16)
            .background(KhuuTheme.elevatedSurface(colorScheme), in: Capsule())
            .overlay(Capsule().stroke(KhuuTheme.subtleBorder(colorScheme), lineWidth: 1))
            .opacity(isEnabled ? 1.0 : 0.5)
            .scaleEffect(configuration.isPressed && !reduceMotion && isEnabled ? 0.96 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

public struct BangkokDangerButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.vertical, 9)
            .padding(.horizontal, 16)
            .background(KhuuTheme.dangerFill(colorScheme), in: Capsule())
            .opacity(isEnabled ? 1.0 : 0.42)
            .scaleEffect(configuration.isPressed && !reduceMotion && isEnabled ? 0.96 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

// MARK: - Chip, Eyebrow, Status Dot & Progress Line

public struct BangkokChip: View {
    @Environment(\.colorScheme) private var colorScheme
    public let title: String
    public let isActive: Bool
    public let leadingSystemImage: String?
    public let action: () -> Void

    public init(
        _ title: String,
        isActive: Bool = false,
        leadingSystemImage: String? = nil,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.isActive = isActive
        self.leadingSystemImage = leadingSystemImage
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let leadingSystemImage {
                    Image(systemName: leadingSystemImage)
                        .font(.caption.weight(.semibold))
                }
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(1)
                    .thaiTextIfNeeded(title, lineSpacing: 2, relativeTo: .footnote)
            }
            .foregroundStyle(isActive ? KhuuTheme.sunsetAccentText(colorScheme) : KhuuTheme.secondaryText(colorScheme))
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .frame(minHeight: 36)
            .background(
                isActive ? KhuuTheme.sunsetAccentGlow(colorScheme) : KhuuTheme.surfaceBackground(colorScheme),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    isActive
                        ? KhuuTheme.sunsetAccent(colorScheme).opacity(0.45)
                        : KhuuTheme.subtleBorder(colorScheme),
                    lineWidth: 1
                )
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .frame(minHeight: 44)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }
}

public struct BangkokEyebrow: View {
    @Environment(\.colorScheme) private var colorScheme
    public let title: String

    public init(_ title: String) {
        self.title = title
    }

    public var body: some View {
        Text(title.uppercased())
            .font(.system(size: 11, weight: .semibold))
            .tracking(0.9)
            .foregroundStyle(KhuuTheme.mutedText(colorScheme))
    }
}

public struct BangkokStatusDot: View {
    @Environment(\.colorScheme) private var colorScheme
    public let online: Bool?
    public let label: String

    public init(online: Bool?, label: String = "") {
        self.online = online
        self.label = label
    }

    public var body: some View {
        Group {
            if let online {
                let dotColor = online ? KhuuTheme.successText(colorScheme) : KhuuTheme.dangerText(colorScheme)
                Circle()
                    .fill(dotColor)
                    .frame(width: 8, height: 8)
                    .shadow(color: dotColor.opacity(0.55), radius: 4)
            } else {
                PulsingDot(color: KhuuTheme.mutedText(colorScheme), size: 8)
            }
        }
        .accessibilityLabel(label)
    }
}

public struct BangkokIndeterminateProgressLine: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase: CGFloat = -0.35

    public init() {}

    public var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Rectangle()
                    .fill(KhuuTheme.sunsetAccent(colorScheme).opacity(0.14))

                if reduceMotion {
                    Rectangle()
                        .fill(KhuuTheme.sunsetAccent(colorScheme).opacity(0.55))
                } else {
                    Rectangle()
                        .fill(KhuuTheme.sunsetAccent(colorScheme))
                        .frame(width: geo.size.width * 0.35)
                        .offset(x: geo.size.width * phase)
                        .onAppear {
                            withAnimation(.easeInOut(duration: 1.15).repeatForever(autoreverses: false)) {
                                phase = 1.0
                            }
                        }
                }
            }
        }
        .frame(height: 2)
        .clipped()
        .accessibilityHidden(true)
    }
}
