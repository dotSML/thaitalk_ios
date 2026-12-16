import SwiftUI

// MARK: - Alert Banner

public struct KhuuAlertBanner: View {
    public enum Tone: Sendable {
        case warning
        case info
        case error
        case success
    }

    public struct Action: Identifiable {
        public let id = UUID()
        public let title: String
        public let handler: () -> Void

        public init(_ title: String, handler: @escaping () -> Void) {
            self.title = title
            self.handler = handler
        }
    }

    @Environment(\.colorScheme) private var colorScheme
    public let tone: Tone
    public let icon: String?
    public let message: String
    public let actions: [Action]
    public let onDismiss: (() -> Void)?

    public init(
        tone: Tone,
        icon: String? = nil,
        message: String,
        actions: [Action] = [],
        onDismiss: (() -> Void)? = nil
    ) {
        self.tone = tone
        self.icon = icon
        self.message = message
        self.actions = actions
        self.onDismiss = onDismiss
    }

    private var defaultIcon: String {
        switch tone {
        case .warning: return "exclamationmark.triangle.fill"
        case .info: return "info.circle.fill"
        case .error: return "xmark.octagon.fill"
        case .success: return "checkmark.circle.fill"
        }
    }

    private var bg: Color {
        switch tone {
        case .warning: return colorScheme == .dark ? Tw.amber950.opacity(0.65) : Tw.amber50.opacity(0.95)
        case .info: return colorScheme == .dark ? KhuuTheme.elevatedSurface(colorScheme) : Tw.slate100
        case .error: return colorScheme == .dark ? Tw.rose950.opacity(0.65) : Tw.rose50
        case .success: return colorScheme == .dark ? Tw.emerald900.opacity(0.45) : Tw.emerald50
        }
    }

    private var border: Color {
        switch tone {
        case .warning: return colorScheme == .dark ? Tw.amber800 : Tw.amber300
        case .info: return KhuuTheme.subtleBorder(colorScheme)
        case .error: return colorScheme == .dark ? Tw.rose800 : Tw.rose200
        case .success: return colorScheme == .dark ? Tw.emerald800 : Tw.emerald200
        }
    }

    private var iconColor: Color {
        switch tone {
        case .warning: return Tw.amber600
        case .info: return Tw.blue600
        case .error: return Tw.rose600
        case .success: return Tw.emerald600
        }
    }

    private var textColor: Color {
        switch tone {
        case .warning: return colorScheme == .dark ? Tw.amber200 : Tw.amber950
        case .info: return KhuuTheme.primaryText(colorScheme)
        case .error: return colorScheme == .dark ? Tw.rose200 : Tw.rose800
        case .success: return colorScheme == .dark ? Tw.emerald200 : Tw.emerald900
        }
    }

    public var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: icon ?? defaultIcon)
                .font(.caption.weight(.bold))
                .foregroundStyle(iconColor)

            Text(message)
                .font(.caption.weight(.medium))
                .foregroundStyle(textColor)
                .thaiText(lineSpacing: 3)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            ForEach(actions) { action in
                Button(action.title) {
                    action.handler()
                }
                .font(.caption2.weight(.bold))
                .foregroundStyle(iconColor)
                .atomicLabel()
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(iconColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .buttonStyle(.plain)
            }

            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(textColor.opacity(0.7))
                        .padding(4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(bg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(border, lineWidth: 1)
        )
    }
}

// MARK: - Pill / Chip

public struct KhuuPill: View {
    public let title: String
    public let foreground: Color
    public let background: Color
    public let border: Color?

    public init(_ title: String, foreground: Color, background: Color, border: Color? = nil) {
        self.title = title
        self.foreground = foreground
        self.background = background
        self.border = border
    }

    public var body: some View {
        Text(title)
            .font(.caption2.weight(.bold))
            .foregroundStyle(foreground)
            .atomicLabel()
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(background, in: Capsule())
            .overlay {
                if let border {
                    Capsule().stroke(border, lineWidth: 1)
                }
            }
    }
}

// MARK: - Sheet Header

public struct KhuuSheetHeader: View {
    @Environment(\.colorScheme) private var colorScheme
    public let icon: String
    public let tint: Color
    public let title: String
    public let subtitle: String

    public init(icon: String, tint: Color, title: String, subtitle: String) {
        self.icon = icon
        self.tint = tint
        self.title = title
        self.subtitle = subtitle
    }

    public var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.title3.weight(.semibold))
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .background(tint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.headline.weight(.bold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .thaiText(lineSpacing: 3)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiText(lineSpacing: 3)
            }
            Spacer()
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Pulsing Dot (Reduced-Motion Safe)

public struct PulsingDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    public let color: Color
    public let size: CGFloat
    public let active: Bool

    @State private var pulse = false

    public init(color: Color, size: CGFloat = 8, active: Bool = true) {
        self.color = color
        self.size = size
        self.active = active
    }

    public var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .scaleEffect(active && !reduceMotion && pulse ? 1.25 : 1.0)
            .opacity(active && !reduceMotion && pulse ? 0.55 : 1.0)
            .onAppear {
                guard active, !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.75).repeatForever(autoreverses: true)) {
                    pulse = true
                }
            }
            .onChange(of: active) { _, nowActive in
                if nowActive && !reduceMotion {
                    withAnimation(.easeInOut(duration: 0.75).repeatForever(autoreverses: true)) {
                        pulse = true
                    }
                } else {
                    pulse = false
                }
            }
    }
}

// MARK: - Centered Wrapping FlowLayout

public struct FlowLayout: Layout {
    public var spacing: CGFloat = 8

    public init(spacing: CGFloat = 8) {
        self.spacing = spacing
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let rows = computeRows(maxWidth: maxWidth, subviews: subviews)
        let totalHeight = rows.reduce(CGFloat(0)) { $0 + $1.height } + CGFloat(max(0, rows.count - 1)) * spacing
        let width = proposal.width ?? rows.map(\.width).max() ?? 0
        return CGSize(width: width, height: totalHeight)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in rows {
            var x = bounds.minX + max(0, (bounds.width - row.width) / 2)
            for item in row.items {
                item.subview.place(
                    at: CGPoint(x: x, y: y + (row.height - item.size.height) / 2),
                    proposal: ProposedViewSize(item.size)
                )
                x += item.size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct RowItem {
        let subview: LayoutSubview
        let size: CGSize
    }

    private struct Row {
        var items: [RowItem] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func computeRows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            let needed = rows[rows.count - 1].items.isEmpty ? size.width : rows[rows.count - 1].width + spacing + size.width
            if needed > maxWidth && !rows[rows.count - 1].items.isEmpty {
                rows.append(Row())
            }
            let idx = rows.count - 1
            if !rows[idx].items.isEmpty {
                rows[idx].width += spacing
            }
            rows[idx].items.append(RowItem(subview: subview, size: size))
            rows[idx].width += size.width
            rows[idx].height = max(rows[idx].height, size.height)
        }
        return rows.filter { !$0.items.isEmpty }
    }
}
