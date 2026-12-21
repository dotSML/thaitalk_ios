import Foundation
import KhuuCore

/// Localized fallback strings used by shared design-system controls that are not tied
/// to a pane language. Keys can be translated in `Pane.xcstrings` in Wave 3.
public enum KhuuAccessibilityCopy {
    public static var dismiss: String {
        KhuuCopyLookup.value("pane.a11y.dismiss", fallback: "Dismiss", table: "Pane")
    }
}

/// Pure accessibility-state helpers shared by Face-to-Face and Gathering views.
/// Kept free of SwiftUI state so unit tests can verify clamping, playback routing,
/// and control availability without rendering views.
public enum KhuuAccessibility {
    public static func replayLabel(
        for turn: ConversationTurn,
        partnerLanguage: PartnerLanguage
    ) -> String {
        PaneCopy.make(pane: turn.targetLang, partner: partnerLanguage).listenAria
    }

    public static func slowReplayLabel(copy: PaneCopy, targetLang: LanguageCode) -> String {
        "\(copy.slowAria) (\(targetLang.fullLabel))"
    }

    public static func clampedSelectedIndexFromEnd(_ value: Int, turnCount: Int) -> Int {
        guard turnCount > 0 else { return 0 }
        return max(0, min(turnCount - 1, value))
    }

    public static func selectedIndexFromEnd(
        afterMoving delta: Int,
        from current: Int,
        turnCount: Int
    ) -> Int {
        clampedSelectedIndexFromEnd(current + delta, turnCount: turnCount)
    }

    public static func canMoveToPreviousTurn(selectedIndexFromEnd: Int, turnCount: Int) -> Bool {
        turnCount > 1 && selectedIndexFromEnd < turnCount - 1
    }

    public static func canMoveToNextTurn(selectedIndexFromEnd: Int, turnCount: Int) -> Bool {
        turnCount > 1 && selectedIndexFromEnd > 0
    }

    public static func isActivePlaybackInPane(
        isPlayingLiveAudio: Bool,
        activePlaybackTargetLang: LanguageCode?,
        paneLang: LanguageCode
    ) -> Bool {
        guard isPlayingLiveAudio else { return false }
        guard let activePlaybackTargetLang else { return true }
        return activePlaybackTargetLang == paneLang
    }

    public static func canShowMuteToggle(isAutoLiveActive: Bool, liveState: LiveStreamState) -> Bool {
        isAutoLiveActive && liveState != .connecting && liveState != .reconnecting
    }

    public static func canCommitLiveTurn(
        isAutoLiveActive: Bool,
        isMicMuted: Bool,
        liveState: LiveStreamState
    ) -> Bool {
        isAutoLiveActive
            && !isMicMuted
            && (liveState == .listening || liveState == .speaking)
    }
}
