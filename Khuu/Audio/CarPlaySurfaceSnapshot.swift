import KhuuCore
import Foundation

/// Single immutable snapshot driving iOS 26 CarPlay / Lock Screen Live Activities, CarPlay Widgets, and the CarPlay template app bridge.
public struct CarPlaySurfaceSnapshot: Sendable, Equatable, Hashable {
    public let status: LiveStreamState
    public let isMuted: Bool
    public let isPlayingAudio: Bool
    public let sourceLang: LanguageCode
    public let targetLang: LanguageCode
    public let partnerLang: PartnerLanguage
    public let speakerName: String
    public let originalText: String
    public let translatedText: String
    public let phoneticText: String
    public let tone: ToneRegister
    public let isGathering: Bool
    public let isCarAudio: Bool
    public let carPortName: String?
    public let isVoiceOutputEnabled: Bool
    public let isStreamingPartial: Bool
    public let turnSequence: Int

    private struct SanitizeBudget: Sendable {
        let maxLength: Int
        let maxUTF8Bytes: Int
    }

    private static let inputTextBudget = SanitizeBudget(maxLength: 140, maxUTF8Bytes: 600)
    private static let outputTextBudget = SanitizeBudget(maxLength: 180, maxUTF8Bytes: 900)
    private static let phoneticTextBudget = SanitizeBudget(maxLength: 140, maxUTF8Bytes: 420)
    private static let speakerNameBudget = SanitizeBudget(maxLength: 32, maxUTF8Bytes: 96)

    public init(
        status: LiveStreamState,
        isMuted: Bool,
        isPlayingAudio: Bool,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        partnerLang: PartnerLanguage,
        speakerName: String,
        originalText: String,
        translatedText: String,
        phoneticText: String,
        tone: ToneRegister,
        isGathering: Bool,
        isCarAudio: Bool,
        carPortName: String?,
        isVoiceOutputEnabled: Bool,
        isStreamingPartial: Bool,
        turnSequence: Int
    ) {
        self.status = status
        self.isMuted = isMuted
        self.isPlayingAudio = isPlayingAudio
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.partnerLang = partnerLang
        self.speakerName = speakerName
        self.originalText = originalText
        self.translatedText = translatedText
        self.phoneticText = phoneticText
        self.tone = tone
        self.isGathering = isGathering
        self.isCarAudio = isCarAudio
        self.carPortName = carPortName
        self.isVoiceOutputEnabled = isVoiceOutputEnabled
        self.isStreamingPartial = isStreamingPartial
        self.turnSequence = turnSequence
    }

    public var hasTranslationContent: Bool {
        !translatedText.isEmpty || !originalText.isEmpty
    }

    public var directionBadge: String {
        if hasTranslationContent {
            return "\(sourceLang.shortLabel) → \(targetLang.shortLabel)"
        }
        return "\(partnerLang.shortLabel) ↔ ไทย"
    }

    public var statusBadge: String {
        if isMuted || status == .muted {
            return "MUTED"
        }
        switch status {
        case .connecting:
            return "CONNECTING"
        case .reconnecting:
            return "RECONNECTING"
        case .speaking:
            return "HEARING"
        case .translating:
            return isPlayingAudio ? "SPEAKING" : "TRANSLATING"
        case .listening:
            return isPlayingAudio ? "SPEAKING" : "LISTENING"
        case .muted:
            return "MUTED"
        case .idle:
            return "READY"
        }
    }

    public var toneDisplayLabel: String {
        tone.label(for: partnerLang == .et ? .et : .en)
    }

    /// Builds a sanitized, UTF-8 byte-bounded snapshot from current ConversationViewModel state
    /// so encoded ActivityKit payloads always remain safely under Apple's 4,096-byte limit.
    public static func build(
        liveState: LiveStreamState,
        isMicMuted: Bool,
        isPlayingLiveAudio: Bool,
        settings: UserSettings,
        activeTurns: [LiveTurnSnapshot],
        turns: [ConversationTurn],
        committedTurnCount: Int? = nil,
        isCarAudio: Bool,
        carPortName: String?
    ) -> CarPlaySurfaceSnapshot {
        let partnerCode: LanguageCode = settings.partnerLanguage == .et ? .et : .en
        let baseTurnCount = max(turns.count, committedTurnCount ?? turns.count)

        // Prefer active streaming turn when it already carries recognized or translated text.
        let resolvedActive = activeTurns
            .map { LiveTurnLanguageResolver.resolve($0, partnerLang: partnerCode, activeManualSpeaker: nil) }
            .last {
                let combinedInput = ($0.input + ($0.provisionalInput ?? "")).trimmingCharacters(in: .whitespacesAndNewlines)
                return !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !combinedInput.isEmpty
            }

        let effectiveStatus: LiveStreamState = isMicMuted ? .muted : liveState

        if let active = resolvedActive {
            return makeActiveTurnSnapshot(
                active,
                partnerCode: partnerCode,
                effectiveStatus: effectiveStatus,
                isMicMuted: isMicMuted,
                isPlayingLiveAudio: isPlayingLiveAudio,
                settings: settings,
                baseTurnCount: baseTurnCount,
                isCarAudio: isCarAudio,
                carPortName: carPortName
            )
        }

        if let latest = turns.last {
            return makeLatestTurnSnapshot(
                latest,
                effectiveStatus: effectiveStatus,
                isMicMuted: isMicMuted,
                isPlayingLiveAudio: isPlayingLiveAudio,
                settings: settings,
                baseTurnCount: baseTurnCount,
                isCarAudio: isCarAudio,
                carPortName: carPortName
            )
        }

        return makeEmptySnapshot(
            partnerCode: partnerCode,
            effectiveStatus: effectiveStatus,
            isMicMuted: isMicMuted,
            isPlayingLiveAudio: isPlayingLiveAudio,
            settings: settings,
            isCarAudio: isCarAudio,
            carPortName: carPortName
        )
    }

    private static func makeActiveTurnSnapshot(
        _ active: LiveTurnSnapshot,
        partnerCode: LanguageCode,
        effectiveStatus: LiveStreamState,
        isMicMuted: Bool,
        isPlayingLiveAudio: Bool,
        settings: UserSettings,
        baseTurnCount: Int,
        isCarAudio: Bool,
        carPortName: String?
    ) -> CarPlaySurfaceSnapshot {
        let cleanIn = sanitize(active.input + (active.provisionalInput ?? ""), budget: Self.inputTextBudget)
        let cleanOut = sanitize(active.output, budget: Self.outputTextBudget)
        let src = active.sourceLang ?? partnerCode
        let tgt = active.targetLang ?? (src == .th ? partnerCode : .th)
        let speaker = resolveSpeakerName(
            sourceLang: src,
            speakerLabel: active.speakerLabel,
            settings: settings
        )
        return CarPlaySurfaceSnapshot(
            status: effectiveStatus,
            isMuted: isMicMuted,
            isPlayingAudio: isPlayingLiveAudio,
            sourceLang: src,
            targetLang: tgt,
            partnerLang: settings.partnerLanguage,
            speakerName: speaker,
            originalText: cleanIn,
            translatedText: cleanOut,
            phoneticText: "",
            tone: settings.defaultTone,
            isGathering: settings.gatheringMode,
            isCarAudio: isCarAudio,
            carPortName: carPortName,
            isVoiceOutputEnabled: settings.autoPlayAudio,
            isStreamingPartial: true,
            turnSequence: baseTurnCount + 1
        )
    }

    private static func makeLatestTurnSnapshot(
        _ latest: ConversationTurn,
        effectiveStatus: LiveStreamState,
        isMicMuted: Bool,
        isPlayingLiveAudio: Bool,
        settings: UserSettings,
        baseTurnCount: Int,
        isCarAudio: Bool,
        carPortName: String?
    ) -> CarPlaySurfaceSnapshot {
        let speaker = resolveSpeakerName(
            sourceLang: latest.sourceLang,
            speakerLabel: latest.speakerLabel,
            settings: settings
        )
        return CarPlaySurfaceSnapshot(
            status: effectiveStatus,
            isMuted: isMicMuted,
            isPlayingAudio: isPlayingLiveAudio,
            sourceLang: latest.sourceLang,
            targetLang: latest.targetLang,
            partnerLang: settings.partnerLanguage,
            speakerName: speaker,
            originalText: sanitize(latest.originalText, budget: Self.inputTextBudget),
            translatedText: sanitize(latest.translatedText, budget: Self.outputTextBudget),
            phoneticText: settings.showPhonetics
                ? sanitize(latest.phonetic, budget: Self.phoneticTextBudget)
                : "",
            tone: settings.defaultTone,
            isGathering: settings.gatheringMode,
            isCarAudio: isCarAudio,
            carPortName: carPortName,
            isVoiceOutputEnabled: settings.autoPlayAudio,
            isStreamingPartial: false,
            turnSequence: baseTurnCount
        )
    }

    private static func makeEmptySnapshot(
        partnerCode: LanguageCode,
        effectiveStatus: LiveStreamState,
        isMicMuted: Bool,
        isPlayingLiveAudio: Bool,
        settings: UserSettings,
        isCarAudio: Bool,
        carPortName: String?
    ) -> CarPlaySurfaceSnapshot {
        CarPlaySurfaceSnapshot(
            status: effectiveStatus,
            isMuted: isMicMuted,
            isPlayingAudio: isPlayingLiveAudio,
            sourceLang: partnerCode,
            targetLang: .th,
            partnerLang: settings.partnerLanguage,
            speakerName: sanitize(settings.enSpeakerName, budget: Self.speakerNameBudget),
            originalText: "",
            translatedText: "",
            phoneticText: "",
            tone: settings.defaultTone,
            isGathering: settings.gatheringMode,
            isCarAudio: isCarAudio,
            carPortName: carPortName,
            isVoiceOutputEnabled: settings.autoPlayAudio,
            isStreamingPartial: false,
            turnSequence: 0
        )
    }

    /// Collapses whitespace and truncates cleanly on grapheme boundaries respecting both character count
    /// and an optional UTF-8 byte budget (important for multi-byte stacked Thai combining marks).
    public static func sanitize(_ text: String, maxLength: Int, maxUTF8Bytes: Int? = nil) -> String {
        let collapsed = text
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let byteBudget = maxUTF8Bytes ?? Int.max
        let needsTruncation = (maxLength > 1 && collapsed.count > maxLength) || collapsed.utf8.count > byteBudget
        guard needsTruncation else {
            return collapsed
        }

        let ellipsis = "…"
        let ellipsisBytes = ellipsis.utf8.count // 3 bytes
        let maxCharsBeforeEllipsis = max(0, maxLength - 1)
        let maxBytesBeforeEllipsis = max(0, byteBudget - ellipsisBytes)

        var result = ""
        result.reserveCapacity(min(collapsed.utf8.count, byteBudget))
        var charCount = 0
        var byteCount = 0

        for ch in collapsed {
            let chBytes = ch.utf8.count
            if charCount + 1 > maxCharsBeforeEllipsis || byteCount + chBytes > maxBytesBeforeEllipsis {
                break
            }
            result.append(ch)
            charCount += 1
            byteCount += chBytes
        }

        if byteBudget >= ellipsisBytes {
            return result + ellipsis
        }
        return result
    }

    private static func sanitize(_ text: String, budget: SanitizeBudget) -> String {
        sanitize(text, maxLength: budget.maxLength, maxUTF8Bytes: budget.maxUTF8Bytes)
    }

    private static func resolveSpeakerName(
        sourceLang: LanguageCode,
        speakerLabel: String?,
        settings: UserSettings
    ) -> String {
        if let label = speakerLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return sanitize(label, budget: Self.speakerNameBudget)
        }
        let fallback = sourceLang == .th ? settings.thSpeakerName : settings.enSpeakerName
        return sanitize(fallback, budget: Self.speakerNameBudget)
    }
}
