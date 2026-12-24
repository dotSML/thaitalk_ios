
public struct CommittedLiveTurn: Sendable, Equatable {
    public var turnId: Int
    public var originalText: String
    public var translatedText: String
    public var sourceLang: LanguageCode
    public var targetLang: LanguageCode
    public var phonetic: String?

    public init(
        turnId: Int,
        originalText: String,
        translatedText: String,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        phonetic: String? = nil
    ) {
        self.turnId = turnId
        self.originalText = originalText
        self.translatedText = translatedText
        self.sourceLang = sourceLang
        self.targetLang = targetLang
        self.phonetic = phonetic
    }
}

public struct LifecycleBufferedTurn: Sendable, Equatable {
    public var turnId: Int
    public var input: String
    public var provisionalInput: String?
    public var output: String
}

public enum LiveSessionMode: String, CaseIterable, Codable, Sendable, Equatable {
    case idle
    case auto
    case manual

    /// Only `auto` and `manual` are valid live session start modes.
    public var isStartable: Bool {
        self == .auto || self == .manual
    }
}

public struct LifecycleSnapshot: Sendable, Equatable {
    public var mode: String
    public var buffered: [LifecycleBufferedTurn]
    public var committed: [CommittedLiveTurn]
    public var pendingPhonetics: [Int]
    public var latePhoneticsDropped: Int

    /// Typed facade over the legacy `mode` string while keeping wire compatibility.
    public var typedMode: LiveSessionMode {
        LiveSessionMode(rawValue: mode) ?? .idle
    }
}

public struct LifecycleStepResult: Sendable, Equatable {
    public var snapshot: LifecycleSnapshot
    public var effects: [String]
}

public enum LiveSessionLifecycleEvent: Sendable, Equatable {
    /// `partnerLang` optionally overrides the reducer's configured partner language
    /// (defaults to the `LiveSessionLifecycleReducer(partnerLang:)` value, `.en`).
    case start(mode: String, partnerLang: PartnerLanguage? = nil)
    case inputTranscript(turnId: Int, text: String)
    case interimTranscript(turnId: Int, text: String)
    case outputTranscript(turnId: Int, text: String)
    case turnComplete(turnId: Int?, sourceLang: LanguageCode?, targetLang: LanguageCode?, speaker: String?)
    case phoneticCompleted(turnId: Int, phonetic: String)
    case becameIdle
    case stop
}

/// Reducer for Live-to-Idle / Stop transitions while interim transcripts or phonetic
/// enrichment sublines are still active or in flight.
public final class LiveSessionLifecycleReducer {
    private let buffer = LiveTurnBuffer()
    private var mode: LiveSessionMode = .idle
    private var partnerLang: PartnerLanguage
    private var committed: [CommittedLiveTurn] = []
    private var pendingPhonetics: Set<Int> = []
    private var latePhoneticsDropped = 0

    /// Defaults to English for backward compatibility with older session callers
    /// that predate explicit partner language plumbing.
    public init(partnerLang: PartnerLanguage = .en) {
        self.partnerLang = partnerLang
    }

    /// Typed bridge over the string-based `start(mode:)` event case.
    @discardableResult
    public func apply(mode: LiveSessionMode, partnerLang: PartnerLanguage? = nil) -> LifecycleStepResult {
        apply(.start(mode: mode.rawValue, partnerLang: partnerLang))
    }

    public func snapshot() -> LifecycleSnapshot {
        let buffered = buffer.getActiveTurns().map { turn in
            LifecycleBufferedTurn(
                turnId: turn.turnId,
                input: turn.input,
                provisionalInput: turn.provisionalInput,
                output: turn.output
            )
        }
        return LifecycleSnapshot(
            mode: mode.rawValue,
            buffered: buffered,
            committed: committed,
            pendingPhonetics: pendingPhonetics.sorted(),
            latePhoneticsDropped: latePhoneticsDropped
        )
    }

    @discardableResult
    public func apply(_ event: LiveSessionLifecycleEvent) -> LifecycleStepResult {
        let effects = applyEvent(event)
        return LifecycleStepResult(snapshot: snapshot(), effects: effects)
    }

    private func applyEvent(_ event: LiveSessionLifecycleEvent) -> [String] {
        switch event {
        case .start(let nextMode, let nextPartnerLang):
            return handleStart(mode: nextMode, partnerLang: nextPartnerLang)
        case .inputTranscript(let turnId, let text):
            return handleInputTranscript(turnId: turnId, text: text)
        case .interimTranscript(let turnId, let text):
            return handleInterimTranscript(turnId: turnId, text: text)
        case .outputTranscript(let turnId, let text):
            return handleOutputTranscript(turnId: turnId, text: text)
        case .turnComplete(let turnId, let hintSource, let hintTarget, let speaker):
            return handleTurnComplete(
                turnId: turnId,
                hintSource: hintSource,
                hintTarget: hintTarget,
                speaker: speaker
            )
        case .phoneticCompleted(let turnId, let phonetic):
            return handlePhoneticCompleted(turnId: turnId, phonetic: phonetic)
        case .becameIdle:
            return handleBecameIdle()
        case .stop:
            return handleStop()
        }
    }

    private func handleStart(mode nextMode: String, partnerLang nextPartnerLang: PartnerLanguage?) -> [String] {
        guard let parsedMode = LiveSessionMode(rawValue: nextMode), parsedMode.isStartable else {
            return ["noop"]
        }
        mode = parsedMode
        if let nextPartnerLang { partnerLang = nextPartnerLang }
        buffer.clear()
        committed = []
        pendingPhonetics = []
        latePhoneticsDropped = 0
        return ["session_started"]
    }

    private func handleInputTranscript(turnId: Int, text: String) -> [String] {
        guard mode != .idle else { return ["ignore_idle"] }
        // Never create an empty turn entry from an empty transcript frame.
        if !text.isEmpty || buffer.getTurn(turnId) != nil {
            buffer.appendInput(text: text, turnId: turnId)
        }
        return text.isEmpty ? ["noop"] : ["input_appended"]
    }

    private func handleInterimTranscript(turnId: Int, text: String) -> [String] {
        guard mode != .idle else { return ["ignore_idle"] }
        // Empty interim text clears an existing provisional tail but must not
        // materialize a brand-new empty turn.
        if !text.isEmpty || buffer.getTurn(turnId) != nil {
            buffer.setProvisionalInput(turnId: turnId, text: text)
        }
        return ["interim_updated"]
    }

    private func handleOutputTranscript(turnId: Int, text: String) -> [String] {
        guard mode != .idle else { return ["ignore_idle"] }
        if !text.isEmpty || buffer.getTurn(turnId) != nil {
            buffer.appendOutput(text: text, turnId: turnId)
        }
        return text.isEmpty ? ["noop"] : ["output_appended"]
    }

    private func handleTurnComplete(
        turnId: Int?,
        hintSource: LanguageCode?,
        hintTarget: LanguageCode?,
        speaker: String?
    ) -> [String] {
        guard mode != .idle else { return ["ignore_idle"] }
        let completed = buffer.completeTurnOrDrain(turnId: turnId, drainWhenMissing: false)
        let cleanInput = LiveTranscriptLogic.cleanLiveTranscript(completed.input)
        let cleanOutput = LiveTranscriptLogic.cleanLiveTranscript(completed.output)
        guard !cleanOutput.isEmpty else { return ["drop_empty"] }

        let speakerCode = speaker.flatMap(LanguageCode.init(rawValue:))
        let partnerCode: LanguageCode = partnerLang == .et ? .et : .en
        let resolved = LiveTurnLanguageResolver.resolveLanguages(
            input: cleanInput,
            output: cleanOutput,
            hintSource: hintSource ?? completed.sourceLang,
            hintTarget: hintTarget ?? completed.targetLang,
            partner: partnerCode,
            speaker: speakerCode
        )
        let originalText = cleanInput.isEmpty ? "(Spoken turn)" : cleanInput
        // Use the completed snapshot's turn id (which may come from a drained
        // buffered turn when the event omitted turnId) instead of collapsing
        // to 0 and colliding phonetic callbacks across turns.
        let id = completed.turnId
        committed.append(
            CommittedLiveTurn(
                turnId: id,
                originalText: originalText,
                translatedText: cleanOutput,
                sourceLang: resolved.source,
                targetLang: resolved.target
            )
        )
        var effects = ["commit_turn"]
        if resolved.target == .th {
            pendingPhonetics.insert(id)
            effects.append("start_phonetic")
        }
        return effects
    }

    private func handlePhoneticCompleted(turnId: Int, phonetic: String) -> [String] {
        if pendingPhonetics.contains(turnId) {
            pendingPhonetics.remove(turnId)
            if let idx = committed.firstIndex(where: { $0.turnId == turnId }) {
                committed[idx].phonetic = phonetic
            }
            return ["phonetic_applied"]
        }
        latePhoneticsDropped += 1
        return ["phonetic_dropped"]
    }

    private func handleBecameIdle() -> [String] {
        guard mode != .idle else { return ["noop"] }
        let cancelled = pendingPhonetics.count
        buffer.clear()
        pendingPhonetics.removeAll()
        mode = .idle
        return ["clear_interim", "cancel_phonetic:\(cancelled)", "became_idle"]
    }

    private func handleStop() -> [String] {
        guard mode != .idle else { return ["noop"] }
        let activeCount = buffer.getActiveTurns().count
        let cancelled = pendingPhonetics.count
        buffer.clear()
        pendingPhonetics.removeAll()
        mode = .idle
        return ["discard_buffered:\(activeCount)", "cancel_phonetic:\(cancelled)", "stop_live"]
    }
}
