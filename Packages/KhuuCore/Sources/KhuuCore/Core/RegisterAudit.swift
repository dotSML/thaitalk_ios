import Foundation

/// Deterministic Thai register/particle audit issues (mirrored 1:1 with the backend TS helper).
public enum RegisterAuditIssue: String, Codable, Sendable, Equatable {
    case maleFemaleParticle
    case femaleMaleParticle
    case mixedGenderParticles
    case missingPoliteEnding
    case intimateParticleInFormalPreset
    case politeParticleMismatch
}

public struct RegisterAuditFinding: Codable, Sendable, Equatable {
    public let issue: RegisterAuditIssue
    public let token: String
    /// UTF-16 offset of `token` in the original input text.
    public let offset: Int

    public init(issue: RegisterAuditIssue, token: String, offset: Int) {
        self.issue = issue
        self.token = token
        self.offset = offset
    }
}

public struct RegisterAuditInput: Sendable, Equatable {
    public let thaiText: String
    public let speakerGender: SpeakerGender
    public let relationshipPreset: RelationshipPreset?
    public let register: ThaiSpeechRegister
    public let politeParticle: ThaiPoliteParticle

    public init(
        thaiText: String,
        speakerGender: SpeakerGender,
        relationshipPreset: RelationshipPreset?,
        register: ThaiSpeechRegister,
        politeParticle: ThaiPoliteParticle
    ) {
        self.thaiText = thaiText
        self.speakerGender = speakerGender
        self.relationshipPreset = relationshipPreset
        self.register = register
        self.politeParticle = politeParticle
    }
}

/// Foundation-only, locale-free, non-mutating Thai social-register audit.
public enum RegisterAudit {
    private static let maleOnlyParticles = ["ครับ", "นะครับ", "ครับผม"]
    private static let femaleOnlyParticles = ["ค่ะ", "คะ", "นะคะ", "นะค่ะ"]
    private static let intimateParticles = ["จ๊ะ", "จ้า", "อ่ะ", "อะ", "ว่ะ", "มึง", "กู"]
    private static let politeSuffixes = ["ครับ", "นะครับ", "ครับผม", "ค่ะ", "คะ", "นะคะ", "นะค่ะ"]
    private static let minimumNonTrivialThaiScalars = 6
    private static let thaiBlockRange: ClosedRange<UInt32> = 0x0E00...0x0E7F
    private static let thaiConsonantRange: ClosedRange<UInt32> = 0x0E01...0x0E2E
    private static let supplementaryScalarThreshold: UInt32 = 0xFFFF

    private struct Token {
        /// NFC-normalized Thai token text.
        let text: String
        /// UTF-16 offset of the token start in the original input text.
        let offset: Int
    }

    public static func audit(_ input: RegisterAuditInput) -> [RegisterAuditFinding] {
        // Legacy behavior: never flag when no relationship preset is set.
        guard let preset = input.relationshipPreset else { return [] }
        let tokens = tokenize(input.thaiText)
        guard !tokens.isEmpty else { return [] }

        var ordered: [(order: Int, finding: RegisterAuditFinding)] = []
        var nextOrder = 0
        func add(_ issue: RegisterAuditIssue, _ token: Token) {
            ordered.append((
                order: nextOrder,
                finding: RegisterAuditFinding(issue: issue, token: token.text, offset: token.offset)
            ))
            nextOrder += 1
        }

        // 1. Gender mismatch (only for known speaker genders).
        if let (issue, hit) = genderMismatchFinding(speakerGender: input.speakerGender, tokens: tokens) {
            add(issue, hit)
        }

        // 2. Mixed gender particles (all genders): first offending token after the first match.
        if let offending = mixedGenderFinding(tokens) {
            add(.mixedGenderParticles, offending)
        }

        let thaiCount = thaiScalarCount(input.thaiText)
        // Trivial-sentence exemption: short replies / bare particles / numbers are skipped.
        // Parity vectors 4/5/9 require flagging single-run Thai sentences with >= 6 Thai
        // consonants (U+0E01–U+0E2E), so the threshold is scalar-count based.
        let isNonTrivial = thaiCount >= minimumNonTrivialThaiScalars && !tokens.isEmpty
        let lastToken = tokens[tokens.count - 1]

        // 3. Missing polite ending (elder always; service unless casual).
        if requiresPoliteEnding(preset: preset, register: input.register),
           isNonTrivial,
           !matches(lastToken.text, politeSuffixes) {
            add(.missingPoliteEnding, lastToken)
        }

        // 4. Intimate particles in formal presets.
        if let hit = intimateParticleFinding(preset: preset, tokens: tokens) {
            add(.intimateParticleInFormalPreset, hit)
        }

        // 5. Explicit particle mismatch for neutral speakers.
        if input.speakerGender == .neutral,
           isNonTrivial,
           let offending = politeParticleMismatchFinding(
               politeParticle: input.politeParticle,
               lastToken: lastToken
           ) {
            add(.politeParticleMismatch, offending)
        }

        return ordered
            .sorted { lhs, rhs in
                if lhs.finding.offset != rhs.finding.offset {
                    return lhs.finding.offset < rhs.finding.offset
                }
                return lhs.order < rhs.order
            }
            .map(\.finding)
    }

    public static func isClean(_ input: RegisterAuditInput) -> Bool {
        audit(input).isEmpty
    }

    // MARK: - Tokenization & matching

    private static func genderMismatchFinding(
        speakerGender: SpeakerGender,
        tokens: [Token]
    ) -> (RegisterAuditIssue, Token)? {
        switch speakerGender {
        case .male:
            if let hit = tokens.first(where: { matches($0.text, femaleOnlyParticles) }) {
                return (.maleFemaleParticle, hit)
            }
        case .female:
            if let hit = tokens.first(where: { matches($0.text, maleOnlyParticles) }) {
                return (.femaleMaleParticle, hit)
            }
        case .neutral:
            break
        }
        return nil
    }

    private static func mixedGenderFinding(_ tokens: [Token]) -> Token? {
        guard let firstIndex = tokens.firstIndex(where: {
            matches($0.text, maleOnlyParticles) || matches($0.text, femaleOnlyParticles)
        }) else { return nil }
        let firstIsMale = matches(tokens[firstIndex].text, maleOnlyParticles)
        let otherFamily = firstIsMale ? femaleOnlyParticles : maleOnlyParticles
        return tokens[firstIndex...].dropFirst().first(where: { matches($0.text, otherFamily) })
    }

    private static func requiresPoliteEnding(preset: RelationshipPreset, register: ThaiSpeechRegister) -> Bool {
        switch preset {
        case .elder:
            return true
        case .service:
            return register != .casual
        case .partner, .friend:
            return false
        }
    }

    private static func intimateParticleFinding(preset: RelationshipPreset, tokens: [Token]) -> Token? {
        guard preset == .elder || preset == .service else { return nil }
        return tokens.first(where: { matches($0.text, intimateParticles) })
    }

    private static func politeParticleMismatchFinding(
        politeParticle: ThaiPoliteParticle,
        lastToken: Token
    ) -> Token? {
        let otherFamily: [String]?
        switch politeParticle {
        case .khrap: otherFamily = femaleOnlyParticles
        case .kha: otherFamily = maleOnlyParticles
        case .none: otherFamily = nil
        }
        guard let otherFamily, matches(lastToken.text, otherFamily) else { return nil }
        return lastToken
    }

    private static func tokenize(_ text: String) -> [Token] {
        var tokens: [Token] = []
        var current = ""
        var currentStart = 0
        var utf16Offset = 0
        func flushCurrent() {
            guard !current.isEmpty else { return }
            tokens.append(Token(
                text: current.precomposedStringWithCanonicalMapping,
                offset: currentStart
            ))
            current = ""
        }
        for scalar in text.unicodeScalars {
            let width = scalar.value > supplementaryScalarThreshold ? 2 : 1
            if thaiBlockRange.contains(scalar.value) {
                if current.isEmpty { currentStart = utf16Offset }
                current.unicodeScalars.append(scalar)
            } else {
                flushCurrent()
            }
            utf16Offset += width
        }
        flushCurrent()
        return tokens
    }

    /// A token matches a particle set when it ends with an entry as a suffix.
    private static func matches(_ token: String, _ particles: [String]) -> Bool {
        particles.contains { token.hasSuffix($0) }
    }

    private static func thaiScalarCount(_ text: String) -> Int {
        var count = 0
        for scalar in text.unicodeScalars where thaiConsonantRange.contains(scalar.value) {
            count += 1
        }
        return count
    }
}
