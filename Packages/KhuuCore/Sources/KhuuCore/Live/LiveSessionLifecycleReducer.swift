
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
        var effects: [String] = []
        switch event {
        case .start(let nextMode, let nextPartnerLang):
            guard let parsedMode = LiveSessionMode(rawValue: nextMode), parsedMode.isStartable else {
                effects = ["noop"]
                return LifecycleStepResult(snapshot: snapshot(), effects: effects)
            }
            mode = parsedMode
            if let nextPartnerLang { partnerLang = nextPartnerLang }
            buffer.clear()
            committed = []
            pendingPhonetics = []
            latePhoneticsDropped = 0
            effects = ["session_started"]

        case .inputTranscript(let turnId, let text):
            if mode == .idle {
                effects = ["ignore_idle"]
            } else {
                // Never create an empty turn entry from an empty transcript frame.
                if !text.isEmpty || buffer.getTurn(turnId) != nil {
                    buffer.appendInput(text: text, turnId: turnId)
                }
                effects = text.isEmpty ? ["noop"] : ["input_appended"]
            }

        case .interimTranscript(let turnId, let text):
            if mode == .idle {
                effects = ["ignore_idle"]
            } else {
                // Empty interim text clears an existing provisional tail but must not
                // materialize a brand-new empty turn.
                if !text.isEmpty || buffer.getTurn(turnId) != nil {
                    buffer.setProvisionalInput(turnId: turnId, text: text)
                }
                effects = ["interim_updated"]
            }

        case .outputTranscript(let turnId, let text):
            if mode == .idle {
                effects = ["ignore_idle"]
            } else {
                if !text.isEmpty || buffer.getTurn(turnId) != nil {
                    buffer.appendOutput(text: text, turnId: turnId)
                }
                effects = text.isEmpty ? ["noop"] : ["output_appended"]
            }

        case .turnComplete(let turnId, let hintSource, let hintTarget, let speaker):
            if mode == .idle {
                effects = ["ignore_idle"]
            } else {
                let completed = buffer.completeTurnOrDrain(turnId: turnId, drainWhenMissing: false)
                let cleanInput = LiveTranscriptLogic.cleanLiveTranscript(completed.input)
                let cleanOutput = LiveTranscriptLogic.cleanLiveTranscript(completed.output)
                if cleanOutput.isEmpty {
                    effects = ["drop_empty"]
                } else {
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
                    effects = ["commit_turn"]
                    if resolved.target == .th {
                        pendingPhonetics.insert(id)
                        effects.append("start_phonetic")
                    }
                }
            }

        case .phoneticCompleted(let turnId, let phonetic):
            if pendingPhonetics.contains(turnId) {
                pendingPhonetics.remove(turnId)
                if let idx = committed.firstIndex(where: { $0.turnId == turnId }) {
                    committed[idx].phonetic = phonetic
                }
                effects = ["phonetic_applied"]
            } else {
                latePhoneticsDropped += 1
                effects = ["phonetic_dropped"]
            }

        case .becameIdle:
            if mode == .idle {
                effects = ["noop"]
            } else {
                let cancelled = pendingPhonetics.count
                buffer.clear()
                pendingPhonetics.removeAll()
                mode = .idle
                effects = ["clear_interim", "cancel_phonetic:\(cancelled)", "became_idle"]
            }

        case .stop:
            if mode == .idle {
                effects = ["noop"]
            } else {
                let activeCount = buffer.getActiveTurns().count
                let cancelled = pendingPhonetics.count
                buffer.clear()
                pendingPhonetics.removeAll()
                mode = .idle
                effects = ["discard_buffered:\(activeCount)", "cancel_phonetic:\(cancelled)", "stop_live"]
            }
        }
        return LifecycleStepResult(snapshot: snapshot(), effects: effects)
    }
}
