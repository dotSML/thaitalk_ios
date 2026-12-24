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
        public let id: String
        public let title: String
        public let hint: String?
        public let handler: () -> Void

        public init(
            id: String? = nil,
            _ title: String,
            hint: String? = nil,
            handler: @escaping () -> Void
        ) {
            self.id = id ?? title
            self.title = title
            self.hint = hint
            self.handler = handler
        }
    }

    @Environment(\.colorScheme) private var colorScheme
    public let tone: Tone
    public let icon: String?
    public let message: String
    public let actions: [Action]
    public let dismissAria: String
    public let onDismiss: (() -> Void)?

    public init(
        tone: Tone,
        icon: String? = nil,
        message: String,
        actions: [Action] = [],
        dismissAria: String = KhuuAccessibilityCopy.dismiss,
        onDismiss: (() -> Void)? = nil
    ) {
        self.tone = tone
        self.icon = icon
        self.message = message
        self.actions = actions
        self.dismissAria = dismissAria
        self.onDismiss = onDismiss
    }

    private struct ToneStyle {
        let icon: String
        let bg: Color
        let border: Color
        let iconColor: Color
        let textColor: Color
    }

    private var toneStyle: ToneStyle {
        switch tone {
        case .warning:
            return ToneStyle(
                icon: "exclamationmark.triangle.fill",
                bg: colorScheme == .dark ? Tw.amber950.opacity(0.65) : Tw.amber50.opacity(0.95),
                border: colorScheme == .dark ? Tw.amber800 : Tw.amber300,
                iconColor: KhuuTheme.warningText(colorScheme),
                textColor: colorScheme == .dark ? Tw.amber200 : Tw.amber950
            )
        case .info:
            return ToneStyle(
                icon: "info.circle.fill",
                bg: colorScheme == .dark ? KhuuTheme.elevatedSurface(colorScheme) : Tw.slate100,
                border: KhuuTheme.subtleBorder(colorScheme),
                iconColor: KhuuTheme.infoText(colorScheme),
                textColor: KhuuTheme.primaryText(colorScheme)
            )
        case .error:
            return ToneStyle(
                icon: "xmark.octagon.fill",
                bg: colorScheme == .dark ? Tw.rose950.opacity(0.65) : Tw.rose50,
                border: colorScheme == .dark ? Tw.rose800 : Tw.rose200,
                iconColor: KhuuTheme.dangerText(colorScheme),
                textColor: colorScheme == .dark ? Tw.rose200 : Tw.rose800
            )
        case .success:
            return ToneStyle(
                icon: "checkmark.circle.fill",
                bg: colorScheme == .dark ? Tw.emerald900.opacity(0.45) : Tw.emerald50,
                border: colorScheme == .dark ? Tw.emerald800 : Tw.emerald200,
                iconColor: KhuuTheme.successText(colorScheme),
                textColor: colorScheme == .dark ? Tw.emerald200 : Tw.emerald900
            )
        }
    }

    public var body: some View {
        let style = toneStyle
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon ?? style.icon)
                .font(.caption.weight(.bold))
                .foregroundStyle(style.iconColor)
                .padding(.top, 2)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 6) {
                Text(message)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(style.textColor)
                    .thaiTextIfNeeded(message, lineSpacing: 3, relativeTo: .caption)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if !actions.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            ForEach(actions) { actionButton($0) }
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(actions) { actionButton($0) }
                        }
                    }
                }
            }

            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(style.textColor.opacity(0.8))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(dismissAria)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(style.bg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(style.border, lineWidth: 1)
        )
    }

    private func actionButton(_ action: Action) -> some View {
        let button = Button(action.title) {
            action.handler()
        }
        .font(.caption2.weight(.bold))
        .foregroundStyle(toneStyle.iconColor)
        .atomicLabel()
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(toneStyle.iconColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .buttonStyle(.plain)
        return button.if(action.hint != nil) { view in
            view.accessibilityHint(action.hint ?? "")
        }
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
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.headline.weight(.bold))
                    .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                    .thaiTextIfNeeded(title, lineSpacing: 3, relativeTo: .headline)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(KhuuTheme.secondaryText(colorScheme))
                    .thaiTextIfNeeded(subtitle, lineSpacing: 3, relativeTo: .caption)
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

    public init(color: Color, size: CGFloat = 8, active: Bool = true) {
        self.color = color
        self.size = size
        self.active = active
    }

    public var body: some View {
        Group {
            if active && !reduceMotion {
                PhaseAnimator([false, true]) { phase in
                    dot
                        .scaleEffect(phase ? 1.25 : 1.0)
                        .opacity(phase ? 0.55 : 1.0)
                } animation: { _ in
                    .easeInOut(duration: 0.75)
                }
            } else {
                dot.scaleEffect(1.0).opacity(1.0)
            }
        }
        .accessibilityHidden(true)
    }

    private var dot: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
    }
}

// MARK: - Wrapping FlowLayout (Width-Clamped & Configurable Alignment)

public struct FlowLayout: Layout {
    public var spacing: CGFloat = 8
    public var alignment: HorizontalAlignment = .center

    public init(spacing: CGFloat = 8, alignment: HorizontalAlignment = .center) {
        self.spacing = spacing
        self.alignment = alignment
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let rows = computeRows(maxWidth: maxWidth, subviews: subviews)
        let totalHeight = rows.reduce(CGFloat(0)) { $0 + $1.height } + CGFloat(max(0, rows.count - 1)) * spacing
        let widestRow = rows.map(\.width).max() ?? 0
        let width: CGFloat
        if let proposedWidth = proposal.width, proposedWidth.isFinite {
            width = proposedWidth
        } else {
            width = widestRow
        }
        return CGSize(width: width, height: totalHeight)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in rows {
            var x: CGFloat
            switch alignment {
            case .leading:
                x = bounds.minX
            case .trailing:
                x = bounds.maxX - row.width
            default:
                x = bounds.minX + max(0, (bounds.width - row.width) / 2)
            }
            for item in row.items {
                item.subview.place(
                    at: CGPoint(x: x, y: y + (row.height - item.size.height) / 2),
                    proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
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
        let childProposal = ProposedViewSize(
            width: maxWidth.isFinite ? max(0, maxWidth) : nil,
            height: nil
        )
        for subview in subviews {
            var size = subview.sizeThatFits(childProposal)
            if maxWidth.isFinite && size.width > maxWidth {
                size.width = maxWidth
            }
            let currentRow = rows[rows.count - 1]
            let needed = currentRow.items.isEmpty ? size.width : currentRow.width + spacing + size.width
            if needed > maxWidth && !currentRow.items.isEmpty {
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

extension View {
    /// Applies `transform` only when `condition` is true.
    /// Prefer this for static conditions; flipping a dynamic condition resets the
    /// `_ConditionalContent` branch identity and can drop animations/state.
    @ViewBuilder
    func `if`<Content: View>(_ condition: Bool, transform: (Self) -> Content) -> some View {
        if condition {
            transform(self)
        } else {
            self
        }
    }
}
