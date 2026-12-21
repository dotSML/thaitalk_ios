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
        let tone: KhuuAlertBanner.Tone = event.severity == "error" ? .error : (event.severity == "info" ? .info : .warning)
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
            icon: event.severity == "info" ? "info.circle.fill" : "exclamationmark.triangle.fill",
            message: displayMessage,
            actions: actions,
            dismissAria: copy.dismissHealthAria,
            onDismiss: onDismiss
        )
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
    }

    private var shouldShowSwitchToPtt: Bool {
        switch event.code {
        case .echoLeak, .aecOff, .narrowbandBt:
            return true
        default:
            return false
        }
    }

    private var displayMessage: String {
        if let localized = copy.healthBanners[event.code.rawValue], !localized.isEmpty {
            return localized
        }
        if let msg = event.message, !msg.isEmpty { return msg }
        return event.code.rawValue
    }
}
