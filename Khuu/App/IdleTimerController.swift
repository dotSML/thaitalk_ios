import UIKit

/// Single owner of `UIApplication.shared.isIdleTimerDisabled`.
///
/// Aggregates scene lifecycle, the user's `keepScreenAwake` preference, active
/// conversation sessions, and Walkie push-to-talk recording so competing writers
/// cannot clobber each other's idle-timer state.
@MainActor
public final class IdleTimerController {
    public private(set) var isIdleTimerDisabled: Bool = false

    private let apply: @MainActor (Bool) -> Void

    private var isSceneActive: Bool = true
    private var keepScreenAwake: Bool = false
    private var isConversationActive: Bool = false
    private var isWalkieRecording: Bool = false
    private var lastApplied: Bool = false

    public init(
        apply: (@MainActor (Bool) -> Void)? = nil
    ) {
        self.apply = apply ?? { UIApplication.shared.isIdleTimerDisabled = $0 }
    }

    public func setSceneActive(_ active: Bool) {
        isSceneActive = active
        recompute()
    }

    public func setKeepScreenAwake(_ enabled: Bool) {
        keepScreenAwake = enabled
        recompute()
    }

    public func setConversationActive(_ active: Bool) {
        isConversationActive = active
        recompute()
    }

    public func setWalkieRecording(_ recording: Bool) {
        isWalkieRecording = recording
        recompute()
    }

    private func recompute() {
        let desired = isSceneActive && (keepScreenAwake || isConversationActive || isWalkieRecording)
        isIdleTimerDisabled = desired
        guard lastApplied != desired else { return }
        lastApplied = desired
        apply(desired)
    }
}
