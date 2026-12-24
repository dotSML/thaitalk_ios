import SwiftUI
import UIKit

private final class ToastCallbackBox: @unchecked Sendable {
    let action: @MainActor @Sendable () -> Void

    init(_ action: @escaping @MainActor @Sendable () -> Void) {
        self.action = action
    }
}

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
        public var icon: String?
        public var actionTitle: String?
        private var onActionBox: ToastCallbackBox?
        private var onDismissBox: ToastCallbackBox?
        public var onAction: (@MainActor @Sendable () -> Void)? {
            get { onActionBox?.action }
            set { onActionBox = newValue.map { ToastCallbackBox($0) } }
        }
        public var onDismiss: (@MainActor @Sendable () -> Void)? {
            get { onDismissBox?.action }
            set { onDismissBox = newValue.map { ToastCallbackBox($0) } }
        }

        public init(
            id: String,
            message: String,
            tone: Tone = .info,
            placement: Placement = .top,
            persistent: Bool = false,
            icon: String? = nil,
            actionTitle: String? = nil,
            onAction: (@MainActor @Sendable () -> Void)? = nil,
            onDismiss: (@MainActor @Sendable () -> Void)? = nil
        ) {
            self.id = id
            self.message = message
            self.tone = tone
            self.placement = placement
            self.persistent = persistent
            self.icon = icon
            self.actionTitle = actionTitle
            self.onActionBox = onAction.map { ToastCallbackBox($0) }
            self.onDismissBox = onDismiss.map { ToastCallbackBox($0) }
        }

        public static func == (lhs: Item, rhs: Item) -> Bool {
            lhs.id == rhs.id &&
            lhs.message == rhs.message &&
            lhs.tone == rhs.tone &&
            lhs.placement == rhs.placement &&
            lhs.persistent == rhs.persistent &&
            lhs.icon == rhs.icon &&
            lhs.actionTitle == rhs.actionTitle &&
            lhs.onActionBox === rhs.onActionBox &&
            lhs.onDismissBox === rhs.onDismissBox
        }
    }

    public var hapticsEnabled: Bool = true
    public private(set) var items: [Item] = []
    private var dismissTasks: [String: Task<Void, Never>] = [:]
    private let maxPerPlacement = 3
    private static let voiceOverDurationSeconds: Double = 10.0
    private static let actionDurationSeconds: Double = 7.0
    private static let defaultDurationSeconds: Double = 4.0

    public init() {}

    public func show(_ item: Item) {
        dismissTasks[item.id]?.cancel()
        dismissTasks[item.id] = nil

        if let existingIdx = items.firstIndex(where: { $0.id == item.id }) {
            let placementChanged = items[existingIdx].placement != item.placement
            items[existingIdx] = item
            if placementChanged {
                enforceMaxPerPlacement(item.placement, excludingId: item.id)
            }
        } else {
            enforceMaxPerPlacement(item.placement, excludingId: nil)
            items.append(item)
        }

        if hapticsEnabled {
            if item.tone == .error {
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            } else if item.tone == .success {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
        }
        AccessibilityNotification.Announcement(item.message).post()

        if !item.persistent {
            let id = item.id
            let durationSeconds: Double
            if UIAccessibility.isVoiceOverRunning {
                durationSeconds = Self.voiceOverDurationSeconds
            } else if item.actionTitle != nil {
                durationSeconds = Self.actionDurationSeconds
            } else {
                durationSeconds = Self.defaultDurationSeconds
            }
            dismissTasks[id] = Task { [weak self] in
                try? await Task.sleep(for: .seconds(durationSeconds))
                guard !Task.isCancelled else { return }
                self?.dismiss(id: id, notifyDismiss: true)
            }
        }
    }

    public func dismiss(id: String, notifyDismiss: Bool = false) {
        dismissTasks[id]?.cancel()
        dismissTasks[id] = nil
        let removed = items.filter { $0.id == id }
        items.removeAll { $0.id == id }
        if notifyDismiss {
            for item in removed {
                item.onDismiss?()
            }
        }
    }

    private func enforceMaxPerPlacement(_ placement: Placement, excludingId: String?) {
        while true {
            let samePlacement = items.filter { $0.placement == placement }
            let limit = excludingId == nil ? maxPerPlacement : (maxPerPlacement + 1)
            guard samePlacement.count >= limit else { break }
            let candidates = samePlacement.filter { $0.id != excludingId }
            guard let evict = candidates.first(where: { !$0.persistent }) ?? candidates.first else { break }
            dismiss(id: evict.id, notifyDismiss: true)
        }
    }
}

private struct KhuuToastHostModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var center: ToastCenter

    private func toastTransition(edge: Edge, reduceMotion: Bool) -> AnyTransition {
        reduceMotion ? .opacity : .move(edge: edge).combined(with: .opacity)
    }

    private func toastAnimation(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.85)
    }

    func body(content: Content) -> some View {
        let persistentTop = center.items.filter { $0.persistent && $0.placement == .top }
        let transientTop = center.items.filter { !$0.persistent && $0.placement == .top }
        let bottomItems = center.items.filter { $0.placement == .bottom }

        content
            // Persistent status banners and transient top toasts share one unified top safe-area
            // inset container so multi-line persistent banners never overlap transient toasts/docks.
            .safeAreaInset(edge: .top, spacing: 0) {
                if !persistentTop.isEmpty || !transientTop.isEmpty {
                    VStack(spacing: 6) {
                        ForEach(persistentTop) { item in
                            toastCard(item)
                                .transition(toastTransition(edge: .top, reduceMotion: reduceMotion))
                        }
                        ForEach(transientTop) { item in
                            toastCard(item)
                                .transition(toastTransition(edge: .top, reduceMotion: reduceMotion))
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.top, 4)
                    .padding(.bottom, 4)
                    .animation(
                        toastAnimation(reduceMotion: reduceMotion),
                        value: persistentTop + transientTop
                    )
                }
            }
            .overlay(alignment: .bottom) {
                toastStack(items: bottomItems, placement: .bottom)
                    .padding(.bottom, 12)
            }
    }

    @ViewBuilder
    private func toastStack(items filtered: [ToastCenter.Item], placement: ToastCenter.Placement) -> some View {
        VStack(spacing: 6) {
            ForEach(filtered) { item in
                toastCard(item)
                    .transition(
                        toastTransition(
                            edge: placement == .top ? .top : .bottom,
                            reduceMotion: reduceMotion
                        )
                    )
            }
        }
        .padding(.horizontal, 14)
        .animation(
            toastAnimation(reduceMotion: reduceMotion),
            value: filtered
        )
    }

    private func toastCard(_ item: ToastCenter.Item) -> some View {
        let accent: Color = {
            switch item.tone {
            case .error: return KhuuTheme.dangerText(colorScheme)
            case .warning: return KhuuTheme.warningText(colorScheme)
            case .success: return KhuuTheme.successText(colorScheme)
            case .info: return KhuuTheme.infoText(colorScheme)
            }
        }()
        let icon: String = {
            if let custom = item.icon { return custom }
            switch item.tone {
            case .error, .warning: return "exclamationmark.triangle.fill"
            case .success: return "checkmark.circle.fill"
            case .info: return "info.circle.fill"
            }
        }()

        return HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.subheadline)
                .foregroundStyle(accent)
                .accessibilityHidden(true)

            Text(item.message)
                .font(.caption.weight(.semibold))
                .foregroundStyle(KhuuTheme.primaryText(colorScheme))
                .thaiTextIfNeeded(item.message, lineSpacing: 3, relativeTo: .caption)
                .lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            if let actionTitle = item.actionTitle, let onAction = item.onAction {
                Button {
                    // Dismiss before invoking action so action-triggered transitions/toasts aren't clobbered.
                    center.dismiss(id: item.id, notifyDismiss: false)
                    onAction()
                } label: {
                    Text(actionTitle)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(accent.opacity(0.14), in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if !item.persistent {
                Button {
                    center.dismiss(id: item.id, notifyDismiss: true)
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(.secondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(KhuuAccessibilityCopy.dismiss)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, item.persistent ? 8 : 10)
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
