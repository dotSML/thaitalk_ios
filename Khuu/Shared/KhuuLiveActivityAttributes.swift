import ActivityKit
import AppIntents
import Foundation

/// Compact live status enum shared between the Khuu main app and the CarPlay / Lock Screen Widget Extension.
public enum KhuuActivityLiveStatus: String, Codable, Hashable, Sendable {
    case connecting
    case reconnecting
    case listening
    case speaking
    case translating
    case muted
}

/// ActivityKit attributes compiled into both `Khuu` and `KhuuWidgets` (zero App Groups, Free Apple ID safe).
public struct KhuuLiveActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var status: KhuuActivityLiveStatus
        public var sourceLangRaw: String
        public var targetLangRaw: String
        public var partnerLangRaw: String
        public var speakerName: String
        public var originalText: String
        public var translatedText: String
        public var phoneticText: String
        public var toneLabel: String
        public var toneRaw: String
        public var isGathering: Bool
        public var isCarAudio: Bool
        public var isVoiceOutputEnabled: Bool
        public var isPlayingAudio: Bool
        public var isStreamingPartial: Bool
        public var turnSequence: Int

        public init(
            status: KhuuActivityLiveStatus,
            sourceLangRaw: String,
            targetLangRaw: String,
            partnerLangRaw: String,
            speakerName: String,
            originalText: String,
            translatedText: String,
            phoneticText: String,
            toneLabel: String,
            toneRaw: String,
            isGathering: Bool,
            isCarAudio: Bool,
            isVoiceOutputEnabled: Bool,
            isPlayingAudio: Bool,
            isStreamingPartial: Bool,
            turnSequence: Int
        ) {
            self.status = status
            self.sourceLangRaw = sourceLangRaw
            self.targetLangRaw = targetLangRaw
            self.partnerLangRaw = partnerLangRaw
            self.speakerName = speakerName
            self.originalText = originalText
            self.translatedText = translatedText
            self.phoneticText = phoneticText
            self.toneLabel = toneLabel
            self.toneRaw = toneRaw
            self.isGathering = isGathering
            self.isCarAudio = isCarAudio
            self.isVoiceOutputEnabled = isVoiceOutputEnabled
            self.isPlayingAudio = isPlayingAudio
            self.isStreamingPartial = isStreamingPartial
            self.turnSequence = turnSequence
        }

        public var isMuted: Bool {
            status == .muted
        }

        public var hasTranslationContent: Bool {
            !translatedText.isEmpty || !originalText.isEmpty
        }

        public var directionBadge: String {
            if hasTranslationContent {
                return "\(Self.shortLanguageLabel(sourceLangRaw)) → \(Self.shortLanguageLabel(targetLangRaw))"
            }
            return "\(Self.shortLanguageLabel(partnerLangRaw)) ↔ ไทย"
        }

        /// Ultra-compact badge for Dynamic Island `compactLeading` so text never truncates.
        public var compactDirectionBadge: String {
            if hasTranslationContent {
                return "\(Self.compactAsciiLanguageLabel(sourceLangRaw))→\(Self.compactAsciiLanguageLabel(targetLangRaw))"
            }
            return "\(Self.compactAsciiLanguageLabel(partnerLangRaw))↔TH"
        }

        /// Balanced ASCII direction badge for compact headers (Lock Screen & CarPlay) so Thai
        /// ascenders never inflate single-line header capsules.
        public var asciiDirectionBadge: String {
            if hasTranslationContent {
                return "\(Self.compactAsciiLanguageLabel(sourceLangRaw)) → \(Self.compactAsciiLanguageLabel(targetLangRaw))"
            }
            return "\(Self.compactAsciiLanguageLabel(partnerLangRaw)) ↔ TH"
        }

        /// Tail-fitted primary display text for compact CarPlay and Lock Screen surfaces so
        /// the newest words of a long live utterance stay visible instead of clipping off-screen.
        public func compactPrimaryText(maxChars: Int) -> String {
            Self.tailFit(primaryDisplayText, maxChars: maxChars)
        }

        /// Grapheme-safe tail fitter: returns `text` unchanged when within `maxChars`; otherwise
        /// keeps the trailing slice prefixed with `…`, advancing past a partial leading word for
        /// space-delimited languages while never splitting Swift extended grapheme clusters
        /// (such as stacked Thai vowels and tone marks).
        public static func tailFit(_ text: String, maxChars: Int) -> String {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard maxChars >= 8, trimmed.count > maxChars else { return trimmed }
            let targetBodyCount = max(1, maxChars - 1)
            var slice = String(trimmed.suffix(targetBodyCount))
            // For space-delimited languages (EN/ET), avoid starting mid-word when a clean
            // word break exists near the beginning of the tail slice.
            if let firstSpace = slice.firstIndex(of: " ") {
                let prefixLen = slice.distance(from: slice.startIndex, to: firstSpace)
                if prefixLen > 0 && prefixLen <= max(1, (targetBodyCount * 35) / 100) {
                    let afterSpace = slice.index(after: firstSpace)
                    let candidate = String(slice[afterSpace...]).trimmingCharacters(in: .whitespaces)
                    if !candidate.isEmpty {
                        slice = candidate
                    }
                }
            }
            return "…" + slice
        }

        public var statusLabel: String {
            switch status {
            case .connecting: return "Connecting"
            case .reconnecting: return "Reconnecting"
            case .listening: return isPlayingAudio ? "Speaking" : "Listening"
            case .speaking: return "Hearing"
            case .translating: return isPlayingAudio ? "Speaking" : "Translating"
            case .muted: return "Muted"
            }
        }

        public var toneSystemImage: String {
            switch toneRaw {
            case "couple": return "heart.fill"
            case "polite": return "checkmark.seal.fill"
            default: return "bubble.left.fill"
            }
        }

        public var primaryDisplayText: String {
            if isMuted {
                return translatedText.isEmpty ? "Microphone paused" : translatedText
            }
            if !translatedText.isEmpty {
                return translatedText
            }
            if !originalText.isEmpty {
                return originalText
            }
            switch status {
            case .connecting:
                return "Connecting Khuu Live…"
            case .reconnecting:
                return "Reconnecting…"
            default:
                return "Listening · Just speak"
            }
        }

        public var secondaryDisplayText: String {
            if !originalText.isEmpty && !translatedText.isEmpty {
                if !speakerName.isEmpty {
                    return "\(speakerName): \(originalText)"
                }
                return originalText
            }
            if isMuted {
                return "Tap Resume or Unmute to continue"
            }
            if !hasTranslationContent {
                let partnerName = partnerLangRaw == "et" ? "Estonian" : "English"
                return isCarAudio
                    ? "CarPlay Audio · \(partnerName) ↔ Thai"
                    : "\(partnerName) ↔ Thai · \(isVoiceOutputEnabled ? "Voice On" : "Text Only")"
            }
            return ""
        }

        public static func shortLanguageLabel(_ raw: String) -> String {
            switch raw {
            case "th": return "ไทย"
            case "et": return "ET"
            default: return "EN"
            }
        }

        public static func compactAsciiLanguageLabel(_ raw: String) -> String {
            switch raw {
            case "th": return "TH"
            case "et": return "ET"
            default: return "EN"
            }
        }
    }

    public var sessionId: String
    public var startedAt: Date

    public init(sessionId: String = UUID().uuidString, startedAt: Date = Date()) {
        self.sessionId = sessionId
        self.startedAt = startedAt
    }
}

// MARK: - In-Process Action Bus & Live Activity Intents (Zero App Groups)

public enum KhuuLiveActivityAction: String, Sendable, Equatable {
    case toggleMute
    case replayLast
    case stopLive
    case startLive
}

/// Executes `LiveActivityIntent` actions directly inside the running Khuu main app process
/// (kept alive during active sessions via `UIBackgroundModes: audio`) without requiring App Groups.
@MainActor
public final class KhuuLiveActivityActionBus {
    public static let shared = KhuuLiveActivityActionBus()
    /// Returns `true` only when an active in-process live session actually handled the action.
    public var onAction: ((KhuuLiveActivityAction) -> Bool)?
    /// Installed by `LiveActivityController` so unhandled intents are cleaned up on the
    /// controller's serialized ActivityKit command chain with generation checks.
    public var onUnhandledAction: (@MainActor (KhuuLiveActivityAction) async -> Void)?
    /// Async handler for `.startLive` so `KhuuWidgetStartLiveIntent` awaits `AVAudioSession`
    /// activation inside `startAutoLive()` before `perform()` returns to iOS.
    public var onStartLiveAsync: (@MainActor () async -> Bool)?
    /// Secondary cleanup hook invoked when a stale widget intent runs with no active live session.
    public var onUnhandledWidgetAction: (@MainActor (KhuuLiveActivityAction) -> Void)?

    private init() {}

    @discardableResult
    public func dispatch(_ action: KhuuLiveActivityAction) -> Bool {
        guard let onAction else { return false }
        return onAction(action)
    }

    /// Routes a Live Activity intent through the in-process handler. Unhandled mute/replay
    /// actions (and all stop actions) request orphan cleanup through the serialized hook
    /// instead of ending every activity directly.
    public func handleIntentAction(_ action: KhuuLiveActivityAction) async {
        let handled = dispatch(action)
        if handled && action != .stopLive {
            return
        }
        await performUnhandledAction(action)
    }

    /// Routes an `AudioPlaybackIntent` from the big CarPlay Widget. `.startLive` awaits the
    /// full async session startup (including `AVAudioSession` activation); other actions
    /// dispatch synchronously and clean up stale widgets/Live Activities when unhandled.
    public func handleWidgetAudioAction(_ action: KhuuLiveActivityAction) async {
        if action == .startLive, let onStartLiveAsync {
            _ = await onStartLiveAsync()
            return
        }
        let handled = dispatch(action)
        if !handled {
            onUnhandledWidgetAction?(action)
        }
        if handled && action != .stopLive {
            return
        }
        await performUnhandledAction(action)
    }

    private func performUnhandledAction(_ action: KhuuLiveActivityAction) async {
        if let onUnhandledAction {
            await onUnhandledAction(action)
        } else {
            await Self.endOrphanedActivities()
        }
    }

    /// Fallback used only when no controller hook is registered: end non-active orphaned
    /// activities so a freshly created active Live Activity is never torn down.
    public static func endOrphanedActivities() async {
        for activity in Activity<KhuuLiveActivityAttributes>.activities {
            switch activity.activityState {
            case .active:
                continue
            case .stale, .ended, .dismissed, .pending:
                await activity.end(nil, dismissalPolicy: .immediate)
            @unknown default:
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
    }
}

public struct ToggleKhuuLiveMuteIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "Toggle Khuu Mic Mute"
    public static let description = IntentDescription("Mutes or unmutes the live Khuu interpreter microphone.")

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleIntentAction(.toggleMute)
        return .result()
    }
}

public struct ReplayKhuuLastTurnIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "Replay Last Khuu Translation"
    public static let description = IntentDescription("Replays the most recent translated phrase aloud.")

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleIntentAction(.replayLast)
        return .result()
    }
}

public struct StopKhuuLiveSessionIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "Stop Khuu Live"
    public static let description = IntentDescription("Ends the active Khuu live translation session.")

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        await KhuuLiveActivityActionBus.shared.handleIntentAction(.stopLive)
        return .result()
    }
}
