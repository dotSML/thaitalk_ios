import KhuuCore

struct KhuuCarPlayLiveItem: Equatable, Sendable {
    let title: String
    let detail: String
}

enum KhuuCarPlayLiveAction: Equatable, Sendable {
    case start
    case toggleMute
    case replay
    case stop
}

enum KhuuCarPlayButtonStyle: Equatable, Sendable {
    case normal
    case confirm
    case cancel
}

struct KhuuCarPlayButtonSpec: Equatable, Sendable {
    let action: KhuuCarPlayLiveAction
    let title: String
    let style: KhuuCarPlayButtonStyle
}

struct KhuuCarPlayLiveContent: Equatable, Sendable {
    let title: String
    let items: [KhuuCarPlayLiveItem]
    let buttons: [KhuuCarPlayButtonSpec]
}

struct KhuuCarPlayTurnSummary: Equatable, Sendable, Identifiable {
    let id: String
    let translatedText: String
    let originalText: String
    let phoneticText: String
    let directionBadge: String
    let toneLabel: String

    var listTitle: String {
        translatedText.isEmpty ? originalText : translatedText
    }

    var listDetail: String {
        var parts: [String] = []
        if !originalText.isEmpty && originalText != listTitle {
            parts.append(originalText)
        }
        if !phoneticText.isEmpty {
            parts.append(phoneticText)
        }
        if parts.isEmpty {
            parts.append("\(directionBadge) · \(toneLabel)")
        }
        return parts.joined(separator: " · ")
    }
}

/// Pure content mapping from session snapshots to CarPlay template data.
enum KhuuCarPlayContentBuilder {
    static let historyLimit = 20
    private static let translatedMaxLength = 180
    private static let translatedMaxUTF8Bytes = 900
    private static let originalMaxLength = 140
    private static let originalMaxUTF8Bytes = 600
    private static let phoneticMaxLength = 140
    private static let phoneticMaxUTF8Bytes = 420

    static func liveContent(
        snapshot: CarPlaySurfaceSnapshot?,
        isSessionActive: Bool
    ) -> KhuuCarPlayLiveContent {
        guard let snapshot else {
            return KhuuCarPlayLiveContent(
                title: "Khuu Live",
                items: [
                    KhuuCarPlayLiveItem(title: "Khuu Live", detail: "Ready · Start a live session")
                ],
                buttons: [
                    KhuuCarPlayButtonSpec(action: .start, title: "Start Live", style: .confirm)
                ]
            )
        }

        let state = LiveActivityController.makeContentState(from: snapshot)
        let direction = state.directionBadge
        let primary = state.primaryDisplayText
        let secondary = state.secondaryDisplayText
        let items = isSessionActive
            ? activeItems(state: state, direction: direction, primary: primary, secondary: secondary)
            : endedItems(state: state, direction: direction, primary: primary)
        let buttons = liveButtons(snapshot: snapshot, state: state, isSessionActive: isSessionActive)
        return KhuuCarPlayLiveContent(title: "Khuu Live", items: items, buttons: buttons)
    }

    private static func activeItems(
        state: KhuuLiveActivityAttributes.ContentState,
        direction: String,
        primary: String,
        secondary: String
    ) -> [KhuuCarPlayLiveItem] {
        var items: [KhuuCarPlayLiveItem] = []
        if state.hasTranslationContent {
            // Direction/status live in the CPInformationItem title so the full
            // translation wraps in the detail slot instead of being truncated.
            items.append(KhuuCarPlayLiveItem(
                title: "\(direction) · \(state.statusLabel)",
                detail: primary
            ))
            if !secondary.isEmpty {
                items.append(KhuuCarPlayLiveItem(title: "Original", detail: secondary))
            }
            if !state.phoneticText.isEmpty {
                items.append(KhuuCarPlayLiveItem(title: "Pronunciation", detail: state.phoneticText))
            }
        } else {
            items.append(KhuuCarPlayLiveItem(
                title: "\(state.statusLabel) · \(direction)",
                detail: primary
            ))
            items.append(KhuuCarPlayLiveItem(title: "Tone", detail: state.toneLabel))
        }
        return items
    }

    private static func endedItems(
        state: KhuuLiveActivityAttributes.ContentState,
        direction: String,
        primary: String
    ) -> [KhuuCarPlayLiveItem] {
        var items: [KhuuCarPlayLiveItem] = [
            KhuuCarPlayLiveItem(
                title: "Session ended · \(direction)",
                detail: primary
            )
        ]
        if !state.phoneticText.isEmpty {
            items.append(KhuuCarPlayLiveItem(title: "Pronunciation", detail: state.phoneticText))
        }
        return items
    }

    private static func liveButtons(
        snapshot: CarPlaySurfaceSnapshot,
        state: KhuuLiveActivityAttributes.ContentState,
        isSessionActive: Bool
    ) -> [KhuuCarPlayButtonSpec] {
        var buttons: [KhuuCarPlayButtonSpec] = []
        if isSessionActive {
            buttons.append(KhuuCarPlayButtonSpec(
                action: .toggleMute,
                title: snapshot.isMuted ? "Unmute" : "Mute",
                style: .normal
            ))
            if state.hasTranslationContent {
                buttons.append(KhuuCarPlayButtonSpec(action: .replay, title: "Replay", style: .normal))
            }
            buttons.append(KhuuCarPlayButtonSpec(action: .stop, title: "Stop", style: .cancel))
        } else {
            buttons.append(KhuuCarPlayButtonSpec(action: .start, title: "Start Live", style: .confirm))
        }
        return buttons
    }

    static func historySummaries(
        from turns: [ConversationTurn],
        limit: Int = historyLimit
    ) -> [KhuuCarPlayTurnSummary] {
        let safeLimit = max(1, limit)
        var summaries: [KhuuCarPlayTurnSummary] = []
        summaries.reserveCapacity(min(safeLimit, turns.count))
        for turn in turns.reversed() {
            if summaries.count >= safeLimit { break }
            let translated = CarPlaySurfaceSnapshot.sanitize(
                turn.translatedText,
                maxLength: Self.translatedMaxLength,
                maxUTF8Bytes: Self.translatedMaxUTF8Bytes
            )
            let original = CarPlaySurfaceSnapshot.sanitize(
                turn.originalText,
                maxLength: Self.originalMaxLength,
                maxUTF8Bytes: Self.originalMaxUTF8Bytes
            )
            guard !translated.isEmpty || !original.isEmpty else { continue }
            let phonetic = CarPlaySurfaceSnapshot.sanitize(
                turn.phonetic,
                maxLength: Self.phoneticMaxLength,
                maxUTF8Bytes: Self.phoneticMaxUTF8Bytes
            )
            summaries.append(KhuuCarPlayTurnSummary(
                id: turn.id,
                translatedText: translated,
                originalText: original,
                phoneticText: phonetic,
                directionBadge: "\(turn.sourceLang.shortLabel) → \(turn.targetLang.shortLabel)",
                toneLabel: turn.tone.label(for: .en)
            ))
        }
        return summaries
    }
}
