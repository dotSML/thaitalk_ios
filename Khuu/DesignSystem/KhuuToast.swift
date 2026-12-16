import SwiftUI
import UIKit

@MainActor
@Observable
public final class ToastCenter {
    public enum Tone: String, Sendable, Equatable {
        case error
        case warning
        case success
        case info
    }

    public enum Placement: String, Sendable, Equatable {
        case top
        case bottom
    }

    public struct Item: Identifiable, Equatable, Sendable {
        public let id: String
        public var message: String
        public var tone: Tone
        public var placement: Placement
        public var persistent: Bool
        public var actionTitle: String?
        public var onAction: (@MainActor @Sendable () -> Void)?

        public init(
            id: String,
            message: String,
            tone: Tone = .info,
            placement: Placement = .top,
            persistent: Bool = false,
            actionTitle: String? = nil,
            onAction: (@MainActor @Sendable () -> Void)? = nil
        ) {
            self.id = id
            self.message = message
            self.tone = tone
            self.placement = placement
            self.persistent = persistent
            self.actionTitle = actionTitle
            self.onAction = onAction
        }

        public static func == (lhs: Item, rhs: Item) -> Bool {
            lhs.id == rhs.id &&
            lhs.message == rhs.message &&
            lhs.tone == rhs.tone &&
            lhs.placement == rhs.placement &&
            lhs.persistent == rhs.persistent &&
            lhs.actionTitle == rhs.actionTitle
        }
    }

    public private(set) var items: [Item] = []
    private var dismissTasks: [String: Task<Void, Never>] = [:]
    private let maxPerPlacement = 3

    public init() {}

    public func show(_ item: Item) {
        dismissTasks[item.id]?.cancel()
        dismissTasks[item.id] = nil

        if let existingIdx = items.firstIndex(where: { $0.id == item.id }) {
            items[existingIdx] = item
        } else {
            // Enforce max 3 per placement, evicting oldest non-persistent first.
            let samePlacement = items.filter { $0.placement == item.placement }
            if samePlacement.count >= maxPerPlacement {
                if let evict = samePlacement.first(where: { !$0.persistent }) ?? samePlacement.first {
                    dismiss(id: evict.id)
                }
            }
            items.append(item)
        }

        if item.tone == .error {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        } else if item.tone == .success {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
        AccessibilityNotification.Announcement(item.message).post()

        if !item.persistent {
            let id = item.id
            dismissTasks[id] = Task { [weak self] in
                try? await Task.sleep(for: .seconds(4))
                guard !Task.isCancelled else { return }
                self?.dismiss(id: id)
            }
        }
    }

    public func dismiss(id: String) {
        dismissTasks[id]?.cancel()
        dismissTasks[id] = nil
        items.removeAll { $0.id == id }
    }
}

private struct KhuuToastHostModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var center: ToastCenter

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                toastStack(for: .top)
                    .padding(.top, 8)
            }
            .overlay(alignment: .bottom) {
                toastStack(for: .bottom)
                    .padding(.bottom, 12)
            }
            .animation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.85), value: center.items)
    }

    @ViewBuilder
    private func toastStack(for placement: ToastCenter.Placement) -> some View {
        let filtered = center.items.filter { $0.placement == placement }
        if !filtered.isEmpty {
            VStack(spacing: 6) {
                ForEach(filtered) { item in
                    toastCard(item)
                        .transition(
                            reduceMotion
                                ? .opacity
                                : .move(edge: placement == .top ? .top : .bottom).combined(with: .opacity)
                        )
                }
            }
            .padding(.horizontal, 14)
        }
    }

    private func toastCard(_ item: ToastCenter.Item) -> some View {
        let accent: Color = {
            switch item.tone {
            case .error: return Tw.rose600
            case .warning: return Tw.amber600
            case .success: return Tw.emerald600
            case .info: return Tw.blue600
            }
        }()
        let icon: String = {
            switch item.tone {
            case .error: return "exclamationmark.triangle.fill"
            case .warning: return "wifi.exclamationmark"
            case .success: return "checkmark.circle.fill"
            case .info: return "info.circle.fill"
            }
        }()

        return HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.subheadline)
                .foregroundStyle(accent)

            Text(item.message)
                .font(.caption.weight(.semibold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiText(lineSpacing: 3)
                .lineLimit(3)

            Spacer(minLength: 4)

            if let actionTitle = item.actionTitle, let onAction = item.onAction {
                Button {
                    onAction()
                    center.dismiss(id: item.id)
                } label: {
                    Text(actionTitle)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(accent.opacity(0.14), in: Capsule())
                }
                .buttonStyle(.plain)
            }

            if !item.persistent {
                Button {
                    center.dismiss(id: item.id)
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(.secondary)
                        .padding(6)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(accent.opacity(0.35), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.12), radius: 10, x: 0, y: 4)
        .frame(maxWidth: 560)
    }
}

public extension View {
    func khuuToastHost(_ center: ToastCenter) -> some View {
        modifier(KhuuToastHostModifier(center: center))
    }
}
