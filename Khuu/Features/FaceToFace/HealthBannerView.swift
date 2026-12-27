import KhuuCore
import SwiftUI

/// Compact inline health/warning banner matching Khuu's live pipeline health alerts.
public struct HealthBannerView: View {
    public let event: LiveHealthEvent
    public let copy: PaneCopy
    public let onSwitchToPtt: (() -> Void)?
    public let onDismiss: () -> Void

    public init(
        event: LiveHealthEvent,
        copy: PaneCopy,
        onSwitchToPtt: (() -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.event = event
        self.copy = copy
        self.onSwitchToPtt = onSwitchToPtt
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let tone = Self.tone(for: event.severity)
        var actions: [KhuuAlertBanner.Action] = []
        if shouldShowSwitchToPtt, let onSwitchToPtt {
            actions.append(
                .init(
                    id: "switch-ptt",
                    copy.switchToTapToSpeak,
                    hint: copy.a11ySwitchToPttHint,
                    handler: onSwitchToPtt
                )
            )
        }

        return KhuuAlertBanner(
            tone: tone,
            icon: Self.iconName(for: event.severity),
            message: displayMessage,
            actions: actions,
            dismissAria: copy.dismissHealthAria,
            onDismiss: onDismiss
        )
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    private static func tone(for severity: String) -> KhuuAlertBanner.Tone {
        if severity == "error" { return .error }
        if severity == "info" { return .info }
        return .warning
    }

    private static func iconName(for severity: String) -> String {
        if severity == "info" { return "info.circle.fill" }
        return "exclamationmark.triangle.fill"
    }

    private var shouldShowSwitchToPtt: Bool {
        switch event.code {
        case .echoLeak, .aecOff, .narrowbandBt:
            return true
        default:
            return false
        }
    }

    var displayMessage: String {
        if event.code == .asrStall {
            let consecutiveStalls = SessionConnectionStore.parseConsecutiveStalls(from: event.detail)
            let mentionsReconnect = event.message?.localizedCaseInsensitiveContains("reconnect") ?? false
            if consecutiveStalls >= 2 || mentionsReconnect,
               let escalated = event.message?.trimmingCharacters(in: .whitespacesAndNewlines),
               !escalated.isEmpty {
                return escalated
            }
        }
        if let localized = copy.healthBanners[event.code.rawValue], !localized.isEmpty {
            return localized
        }
        if let msg = event.message, !msg.isEmpty { return msg }
        return event.code.rawValue
    }
}
