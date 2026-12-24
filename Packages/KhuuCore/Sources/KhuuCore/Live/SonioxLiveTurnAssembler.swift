import Foundation

public struct SonioxStreamToken: Sendable, Equatable {
    public var text: String
    public var isFinal: Bool
    public var translationStatus: String?
    public var language: String?
    public var sourceLanguage: String?
    public var speaker: String?
    public var confidence: Double?
    public var startMs: Double?
    public var endMs: Double?

    public init(
        text: String,
        isFinal: Bool = false,
        translationStatus: String? = nil,
        language: String? = nil,
        sourceLanguage: String? = nil,
        speaker: String? = nil,
        confidence: Double? = nil,
        startMs: Double? = nil,
        endMs: Double? = nil
    ) {
        self.text = text
        self.isFinal = isFinal
        self.translationStatus = translationStatus
        self.language = language
        self.sourceLanguage = sourceLanguage
        self.speaker = speaker
        self.confidence = confidence
        self.startMs = startMs
        self.endMs = endMs
    }
}

public struct SonioxStreamMessage: Sendable, Equatable {
    public var tokens: [SonioxStreamToken]?
    public var errorMessage: String?
    public var errorCode: Int?
    public var finalAudioProcMs: Double?
    public var totalAudioProcMs: Double?

    public init(
        tokens: [SonioxStreamToken]? = nil,
        errorMessage: String? = nil,
        errorCode: Int? = nil,
        finalAudioProcMs: Double? = nil,
        totalAudioProcMs: Double? = nil
    ) {
        self.tokens = tokens
        self.errorMessage = errorMessage
        self.errorCode = errorCode
        self.finalAudioProcMs = finalAudioProcMs
        self.totalAudioProcMs = totalAudioProcMs
    }
}

public enum SonioxTurnMode: String, CaseIterable, Sendable, Equatable {
    case auto
    case manual
}

public struct CompletedSonioxTurn: Sendable, Equatable {
    public var text: String
    public var unemittedInputDelta: String?
    public var detectedLangHint: String?
    public var fallbackTranslation: String?
    public var reason: String
}

public struct SonioxAdditionalCompletedTurn: Sendable, Equatable {
    public var inputDelta: String
    public var completedTurn: CompletedSonioxTurn
    public var activeSpeechText: String?
    public var activeSpeechLangHint: String?
    public var activeSpeechSpeaker: String?
}

public struct SonioxAssembleResult: Sendable, Equatable {
    public var inputDelta: String = ""
    /// `nil` means property absent, `""` means provisional retraction, non-empty is provisional text.
    public var provisionalText: String?
    public var postCompleteInputDelta: String?
    public var postCompleteLangHint: String?
    public var postCompleteSpeaker: String?
    public var completedTurn: CompletedSonioxTurn?
    public var additionalCompletedTurns: [SonioxAdditionalCompletedTurn] = []
    public var receivedFinalizeAck: Bool = false
    public var hasActiveSpeechTokens: Bool = false
    public var activeSpeechText: String?
    public var activeSpeechLangHint: String?
    public var activeSpeechSpeaker: String?
    public var error: String?
    public var finalAudioProcMs: Double?
    public var totalAudioProcMs: Double?
}

/// Insertion-order-preserving weight map matching JS object key ordering for deterministic tie-breaks.
struct OrderedWeights: Equatable {
    private(set) var keys: [String] = []
    private(set) var values: [String: Double] = [:]

    mutating func add(_ key: String, _ value: Double) {
        if values[key] == nil { keys.append(key) }
        values[key, default: 0] += value
    }

    mutating func clear() {
        keys.removeAll()
        values.removeAll()
    }

    func dominantKey() -> String? {
        var bestKey: String?
        var bestWeight = 0.0
        for key in keys {
            let weight = values[key] ?? 0
            if weight > bestWeight {
                bestWeight = weight
                bestKey = key
            }
        }
        return bestKey
    }
}

private enum AssemblerText {
    static let whitespaceRun = try! NSRegularExpression(pattern: "\\s+")
    static let nonWhitespace = try! NSRegularExpression(pattern: "\\S")
    static let alnum = try! NSRegularExpression(pattern: "[\\p{L}\\p{N}]")

    static func contains(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    static func collapseWhitespaceTrim(_ text: String) -> String {
        let collapsed = whitespaceRun.stringByReplacingMatches(
            in: text,
            range: NSRange(location: 0, length: (text as NSString).length),
            withTemplate: " "
        )
        return collapsed.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func utf16Length(_ text: String) -> Int { text.utf16.count }

    static func trimmed(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func utf16Suffix(_ text: String, _ count: Int) -> String {
        let units = Array(text.utf16)
        guard units.count > count else { return text }
        return String(decoding: units.suffix(count), as: UTF16.self)
    }

    static func trimStart(_ text: String) -> String {
        let scalars = text.unicodeScalars
        guard let first = scalars.firstIndex(where: { !CharacterSet.whitespacesAndNewlines.contains($0) }) else {
            return ""
        }
        return String(scalars[first...])
    }
}

/// Stateful per-session assembler converted from Soniox Realtime v6 token frames into
/// incremental finalized input deltas, bounded provisional text, and completed turns.
/// Mirrors `SonioxLiveTurnAssembler` in `backend/server/shared/utils/sonioxLiveLogic.ts`.
public final class SonioxLiveTurnAssembler {
    public static let provisionalMaxTokens = 15
    public static let provisionalMaxChars = 120

    private enum TurnConfiguration: Equatable {
        case manual
        case auto(splitOnSpeakerChange: Bool)
    }

    private enum PendingFlushState: Equatable {
        case none
        case pending
    }

    private enum ProvisionalEmissionState: Equatable {
        case none
        case emitted(String)
    }

    private var configuration: TurnConfiguration
    private var finalizedOriginal = ""
    private var provisionalOriginal = ""
    private var finalizedTranslation = ""
    private var provisionalTranslation = ""
    private var provisionalTokenTexts: [String] = []
    private var langWeights = OrderedWeights()
    private var provisionalLangWeights = OrderedWeights()
    private var activeFinalizedSpeaker: String?
    private var lastEmittedProvisional: ProvisionalEmissionState = .none
    private var pendingFlush: PendingFlushState = .none

    /// Typed mode parsed from the legacy string initializer. Unknown strings preserve
    /// historical behavior and are treated as `.manual`.
    public var mode: SonioxTurnMode {
        switch configuration {
        case .manual: return .manual
        case .auto: return .auto
        }
    }

    public init(
        turnMode: String,
        partnerLang: PartnerLanguage = .en,
        splitOnSpeakerChange: Bool = false
    ) {
        let parsedMode = SonioxTurnMode(rawValue: turnMode) ?? .manual
        self.configuration = parsedMode == .auto
            ? .auto(splitOnSpeakerChange: splitOnSpeakerChange)
            : .manual
    }

    public convenience init(
        turnMode: SonioxTurnMode,
        partnerLang: PartnerLanguage = .en,
        splitOnSpeakerChange: Bool = false
    ) {
        self.init(
            turnMode: turnMode.rawValue,
            partnerLang: partnerLang,
            splitOnSpeakerChange: splitOnSpeakerChange
        )
    }

    public func setSplitOnSpeakerChange(_ enabled: Bool) {
        switch configuration {
        case .manual:
            configuration = .manual
        case .auto:
            configuration = .auto(splitOnSpeakerChange: enabled)
        }
    }

    public func markPendingFlush() {
        pendingFlush = .pending
    }

    public func hasPendingText() -> Bool {
        hasFinalizedText() || hasProvisionalText()
    }

    public func hasFinalizedText() -> Bool {
        !AssemblerText.trimmed(finalizedOriginal).isEmpty
    }

    public func hasProvisionalText() -> Bool {
        !AssemblerText.trimmed(provisionalOriginal).isEmpty
    }

    public func clearProvisional() {
        provisionalOriginal = ""
        provisionalTranslation = ""
        provisionalTokenTexts = []
        provisionalLangWeights.clear()
        lastEmittedProvisional = .none
    }

    public func resetTurn() {
        finalizedOriginal = ""
        provisionalOriginal = ""
        finalizedTranslation = ""
        provisionalTranslation = ""
        provisionalTokenTexts = []
        langWeights.clear()
        provisionalLangWeights.clear()
        activeFinalizedSpeaker = nil
        lastEmittedProvisional = .none
        pendingFlush = .none
    }

    private func pickDominantLangHint(finalizedOnly: Bool = false) -> String? {
        if let best = langWeights.dominantKey() { return best }
        if finalizedOnly { return nil }
        return provisionalLangWeights.dominantKey()
    }

    private func buildBoundedProvisionalText(_ tokenTexts: [String]) -> String? {
        guard !tokenTexts.isEmpty else { return nil }
        let tail = tokenTexts.suffix(Self.provisionalMaxTokens)
        let joined = AssemblerText.collapseWhitespaceTrim(tail.joined())
        if joined.isEmpty { return nil }
        if AssemblerText.utf16Length(joined) <= Self.provisionalMaxChars {
            return joined
        }
        return AssemblerText.trimStart(
            AssemblerText.utf16Suffix(joined, Self.provisionalMaxChars)
        )
    }

    private func buildCompletedTurn(reason: String, includeProvisional: Bool) -> CompletedSonioxTurn? {
        let unemittedInputDelta: String? =
            includeProvisional && !provisionalOriginal.isEmpty ? provisionalOriginal : nil
        let rawOriginal = includeProvisional ? finalizedOriginal + provisionalOriginal : finalizedOriginal
        let text = AssemblerText.collapseWhitespaceTrim(rawOriginal)
        let rawTranslation = includeProvisional ? finalizedTranslation + provisionalTranslation : finalizedTranslation
        let fallbackTranslationRaw = AssemblerText.collapseWhitespaceTrim(rawTranslation)
        let fallbackTranslation = fallbackTranslationRaw.isEmpty ? nil : fallbackTranslationRaw
        let detectedLangHint = pickDominantLangHint(finalizedOnly: !includeProvisional)

        resetTurn()
        if text.isEmpty { return nil }

        return CompletedSonioxTurn(
            text: text,
            unemittedInputDelta: unemittedInputDelta,
            detectedLangHint: detectedLangHint,
            fallbackTranslation: fallbackTranslation,
            reason: reason
        )
    }

    private struct PushMessageState {
        var inputDelta = ""
        var postCompleteInputDelta = ""
        var nextProvisionalOriginal = ""
        var nextProvisionalTranslation = ""
        var nextProvisionalTokenTexts: [String] = []
        var nextProvisionalLangWeights = OrderedWeights()
        var msgOriginalText = ""
        var msgLangWeights = OrderedWeights()
        var msgSpeakerWeights = OrderedWeights()
        var sawFinalizeAck = false
        var hasActiveSpeechTokens = false
        var sawProvisionalInSegment = false
        var sawAnySpeechTokenInSegment = false
        var completedTurn: CompletedSonioxTurn?
        var additionalCompletedTurns: [SonioxAdditionalCompletedTurn] = []
        var boundaryActiveSpeechText: String?
        var boundaryActiveSpeechLangHint: String?
        var boundaryActiveSpeechSpeaker: String?
        var boundaryHasActiveSpeechTokens = false
    }

    private func streamErrorMessage(_ msg: SonioxStreamMessage) -> String? {
        guard (msg.errorMessage?.isEmpty == false) || msg.errorCode != nil else { return nil }
        if let message = msg.errorMessage, !message.isEmpty {
            return message
        }
        return "Soniox stream error (\(msg.errorCode.map(String.init) ?? "unknown"))."
    }

    private func retractProvisionalForEmptyTokens(_ msg: SonioxStreamMessage) -> Bool {
        guard msg.tokens != nil && pendingFlush == .none else { return false }
        provisionalOriginal = ""
        provisionalTranslation = ""
        provisionalTokenTexts = []
        provisionalLangWeights.clear()
        if case .emitted = lastEmittedProvisional {
            lastEmittedProvisional = .none
            return true
        }
        return false
    }

    private var hasEmittedProvisional: Bool {
        if case .emitted = lastEmittedProvisional { return true }
        return false
    }

    private func completeAtBoundary(
        reason: String,
        includeProvisional: Bool,
        state: inout PushMessageState
    ) {
        if state.sawProvisionalInSegment || state.sawAnySpeechTokenInSegment {
            provisionalOriginal = state.nextProvisionalOriginal
            provisionalTranslation = state.nextProvisionalTranslation
            provisionalTokenTexts = state.nextProvisionalTokenTexts
            provisionalLangWeights = state.nextProvisionalLangWeights
        }
        let segHasSpeech = state.hasActiveSpeechTokens
        var segActiveText: String? = nil
        if segHasSpeech {
            let candidate = AssemblerText.trimmed(finalizedOriginal + provisionalOriginal)
            let msgTrim = AssemblerText.trimmed(state.msgOriginalText)
            if !candidate.isEmpty { segActiveText = candidate }
            else if !msgTrim.isEmpty { segActiveText = msgTrim }
        }
        let segLangHint: String? = segHasSpeech
            ? (pickDominantLangHint() ?? state.msgLangWeights.dominantKey())
            : nil
        let segSpeaker: String? = segHasSpeech
            ? (activeFinalizedSpeaker ?? state.msgSpeakerWeights.dominantKey())
            : nil

        let built = buildCompletedTurn(reason: reason, includeProvisional: includeProvisional)
        if let built {
            if state.completedTurn == nil {
                state.completedTurn = built
                if segHasSpeech {
                    state.boundaryHasActiveSpeechTokens = true
                    state.boundaryActiveSpeechText = segActiveText
                    state.boundaryActiveSpeechLangHint = segLangHint
                    state.boundaryActiveSpeechSpeaker = segSpeaker
                }
            } else {
                state.additionalCompletedTurns.append(
                    SonioxAdditionalCompletedTurn(
                        inputDelta: state.postCompleteInputDelta,
                        completedTurn: built,
                        activeSpeechText: segActiveText,
                        activeSpeechLangHint: segLangHint,
                        activeSpeechSpeaker: segSpeaker
                    )
                )
                state.postCompleteInputDelta = ""
            }
        }
        state.nextProvisionalOriginal = ""
        state.nextProvisionalTranslation = ""
        state.nextProvisionalTokenTexts = []
        state.nextProvisionalLangWeights = OrderedWeights()
        state.msgOriginalText = ""
        state.msgLangWeights = OrderedWeights()
        state.msgSpeakerWeights = OrderedWeights()
        state.hasActiveSpeechTokens = false
        state.sawProvisionalInSegment = false
        state.sawAnySpeechTokenInSegment = false
    }

    private func processToken(_ tok: SonioxStreamToken, state: inout PushMessageState) {
        let text = tok.text
        if text.isEmpty { return }

        if text == "<end>" {
            if case .auto = configuration {
                completeAtBoundary(reason: "endpoint", includeProvisional: false, state: &state)
            }
            return
        }
        if text == "<fin>" {
            state.sawFinalizeAck = true
            if pendingFlush == .pending {
                completeAtBoundary(reason: "finalize", includeProvisional: true, state: &state)
            }
            return
        }

        if tok.translationStatus == "translation" {
            if tok.isFinal {
                finalizedTranslation += text
            } else {
                state.sawProvisionalInSegment = true
                state.nextProvisionalTranslation += text
            }
            return
        }

        let speaker: String? = {
            guard let raw = tok.speaker else { return nil }
            let trimmed = AssemblerText.trimmed(raw)
            return trimmed.isEmpty ? nil : trimmed
        }()
        let isFinalSpeechWithSpeaker = tok.isFinal && speaker != nil && AssemblerText.contains(AssemblerText.alnum, text)

        let shouldSplitOnSpeakerChange: Bool = {
            if case .auto(let split) = configuration { return split }
            return false
        }()
        if shouldSplitOnSpeakerChange &&
            isFinalSpeechWithSpeaker &&
            activeFinalizedSpeaker != nil &&
            activeFinalizedSpeaker != speaker &&
            !AssemblerText.trimmed(finalizedOriginal).isEmpty {
            completeAtBoundary(reason: "speaker_change", includeProvisional: false, state: &state)
        }

        if !AssemblerText.trimmed(text).isEmpty {
            state.hasActiveSpeechTokens = true
        }
        state.msgOriginalText += text

        let rawLang = tok.language ?? tok.sourceLanguage ?? ""
        let langCode = String(AssemblerText.trimmed(rawLang).lowercased().prefix(2))
        let textTrimmedLen = AssemblerText.utf16Length(AssemblerText.trimmed(text))
        let weight = Double(textTrimmedLen > 0 ? textTrimmedLen : 1)
        if !langCode.isEmpty {
            state.msgLangWeights.add(langCode, weight)
        }
        if let speaker, AssemblerText.contains(AssemblerText.alnum, text) {
            state.msgSpeakerWeights.add(speaker, weight)
        }

        if tok.isFinal {
            state.sawAnySpeechTokenInSegment = true
            let hadNonWhitespaceBefore = AssemblerText.contains(AssemblerText.nonWhitespace, finalizedOriginal)
            finalizedOriginal += text
            if isFinalSpeechWithSpeaker, let speaker {
                activeFinalizedSpeaker = speaker
            }
            if hadNonWhitespaceBefore || AssemblerText.contains(AssemblerText.nonWhitespace, text) {
                if state.completedTurn != nil {
                    state.postCompleteInputDelta += text
                } else {
                    state.inputDelta += text
                }
            }
            if !langCode.isEmpty {
                langWeights.add(langCode, weight)
            }
        } else {
            state.sawProvisionalInSegment = true
            state.nextProvisionalOriginal += text
            state.nextProvisionalTokenTexts.append(text)
            if !langCode.isEmpty {
                state.nextProvisionalLangWeights.add(langCode, max(1, Double(textTrimmedLen) * 0.25))
            }
        }
    }

    private func completePushMessage(
        state: PushMessageState,
        hadEmittedProvisional: Bool,
        result: inout SonioxAssembleResult
    ) {
        if state.sawProvisionalInSegment || state.sawAnySpeechTokenInSegment || !state.sawFinalizeAck {
            provisionalOriginal = state.nextProvisionalOriginal
            provisionalTranslation = state.nextProvisionalTranslation
            provisionalTokenTexts = state.nextProvisionalTokenTexts
            provisionalLangWeights = state.nextProvisionalLangWeights
        }

        let cumulativeOriginal = finalizedOriginal + provisionalOriginal
        var postActiveSpeechText: String?
        if state.hasActiveSpeechTokens {
            let trimmed = AssemblerText.trimmed(cumulativeOriginal)
            if !trimmed.isEmpty {
                postActiveSpeechText = trimmed
            } else {
                let msgTrim = AssemblerText.trimmed(state.msgOriginalText)
                postActiveSpeechText = msgTrim.isEmpty ? nil : msgTrim
            }
        }
        let postActiveSpeechLangHint: String? = state.hasActiveSpeechTokens
            ? (pickDominantLangHint() ?? state.msgLangWeights.dominantKey())
            : nil
        let postActiveSpeechSpeaker: String? = state.hasActiveSpeechTokens
            ? (activeFinalizedSpeaker ?? state.msgSpeakerWeights.dominantKey())
            : nil

        let activeSpeechText = state.boundaryActiveSpeechText ?? postActiveSpeechText
        let activeSpeechLangHint = state.boundaryActiveSpeechLangHint ?? postActiveSpeechLangHint
        let activeSpeechSpeaker = state.boundaryActiveSpeechSpeaker ?? postActiveSpeechSpeaker
        let effectiveHasActiveSpeechTokens =
            state.boundaryHasActiveSpeechTokens || state.hasActiveSpeechTokens
        let provisionalText = buildBoundedProvisionalText(provisionalTokenTexts)
        let provisionalRetracted =
            provisionalText == nil &&
            state.completedTurn == nil &&
            state.inputDelta.isEmpty &&
            !state.sawFinalizeAck &&
            hadEmittedProvisional

        if let provisionalText {
            lastEmittedProvisional = .emitted(provisionalText)
        } else if state.completedTurn != nil || !state.inputDelta.isEmpty || provisionalRetracted {
            lastEmittedProvisional = .none
        }

        result.inputDelta = state.inputDelta
        if let provisionalText {
            result.provisionalText = provisionalText
        } else if provisionalRetracted {
            result.provisionalText = ""
        }
        if !state.postCompleteInputDelta.isEmpty {
            result.postCompleteInputDelta = state.postCompleteInputDelta
            result.postCompleteLangHint = postActiveSpeechLangHint
            result.postCompleteSpeaker = postActiveSpeechSpeaker
        }
        result.completedTurn = state.completedTurn
        result.additionalCompletedTurns = state.additionalCompletedTurns
        result.receivedFinalizeAck = state.sawFinalizeAck
        result.hasActiveSpeechTokens = effectiveHasActiveSpeechTokens
        result.activeSpeechText = activeSpeechText
        result.activeSpeechLangHint = activeSpeechLangHint
        result.activeSpeechSpeaker = activeSpeechSpeaker
    }

    public func pushMessage(_ msg: SonioxStreamMessage) -> SonioxAssembleResult {
        var result = SonioxAssembleResult()
        if let v = msg.finalAudioProcMs, v.isFinite { result.finalAudioProcMs = v }
        if let v = msg.totalAudioProcMs, v.isFinite { result.totalAudioProcMs = v }

        if let error = streamErrorMessage(msg) {
            result.error = error
            return result
        }

        let tokens = msg.tokens ?? []
        if tokens.isEmpty {
            if retractProvisionalForEmptyTokens(msg) {
                result.provisionalText = ""
            }
            return result
        }

        let hadEmittedProvisional = hasEmittedProvisional
        var state = PushMessageState()
        for tok in tokens {
            processToken(tok, state: &state)
        }
        completePushMessage(state: state, hadEmittedProvisional: hadEmittedProvisional, result: &result)
        return result
    }

    public func flushFinalizedNow() -> CompletedSonioxTurn? {
        let text = AssemblerText.collapseWhitespaceTrim(finalizedOriginal)
        let rawFallback = AssemblerText.collapseWhitespaceTrim(finalizedTranslation)
        let fallbackTranslation = rawFallback.isEmpty ? nil : rawFallback
        let detectedLangHint = pickDominantLangHint(finalizedOnly: true)

        finalizedOriginal = ""
        finalizedTranslation = ""
        langWeights.clear()
        activeFinalizedSpeaker = nil
        pendingFlush = .none

        if text.isEmpty { return nil }
        return CompletedSonioxTurn(
            text: text,
            unemittedInputDelta: nil,
            detectedLangHint: detectedLangHint,
            fallbackTranslation: fallbackTranslation,
            reason: "timeout"
        )
    }

    public func forceFlushNow() -> CompletedSonioxTurn? {
        buildCompletedTurn(reason: "timeout", includeProvisional: true)
    }
}
