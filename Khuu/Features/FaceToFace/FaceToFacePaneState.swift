import KhuuCore
import Observation

/// Ephemeral UI state for one Face-to-Face pane. Held outside the SwiftUI view tree so
/// swapping the rotated top pane (which re-identifies the pane views) cannot discard an
/// in-progress fix, composer draft, or profile card.
public struct FaceToFacePaneState: Equatable, Sendable {
    public var showProfileCard: Bool = false
    public var showComposer: Bool = false
    public var editingTurnId: String? = nil
    public var editDraft: String = ""
    public var isSavingFix: Bool = false
    public var autoPausedForFix: Bool = false

    public init() {}

    public var hasActiveFix: Bool {
        editingTurnId != nil || autoPausedForFix
    }

    public mutating func cancelFix() {
        editingTurnId = nil
        editDraft = ""
        isSavingFix = false
    }
}

/// Per-language store for `FaceToFacePaneState` owned by `FaceToFaceScreen`.
@MainActor
@Observable
public final class FaceToFacePaneStateStore {
    public var states: [LanguageCode: FaceToFacePaneState] = [:]

    public init() {}

    public subscript(lang: LanguageCode) -> FaceToFacePaneState {
        get { states[lang] ?? FaceToFacePaneState() }
        set {
            if newValue == FaceToFacePaneState() {
                states.removeValue(forKey: lang)
            } else {
                states[lang] = newValue
            }
        }
    }

    public func reset() {
        states.removeAll()
    }
}
