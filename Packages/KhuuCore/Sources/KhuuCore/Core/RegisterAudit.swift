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
        switch input.speakerGender {
        case .male:
            if let hit = tokens.first(where: { matches($0.text, femaleOnlyParticles) }) {
                add(.maleFemaleParticle, hit)
            }
        case .female:
            if let hit = tokens.first(where: { matches($0.text, maleOnlyParticles) }) {
                add(.femaleMaleParticle, hit)
            }
        case .neutral:
            break
        }

        // 2. Mixed gender particles (all genders): first offending token after the first match.
        if let firstIndex = tokens.firstIndex(where: {
            matches($0.text, maleOnlyParticles) || matches($0.text, femaleOnlyParticles)
        }) {
            let firstIsMale = matches(tokens[firstIndex].text, maleOnlyParticles)
            let otherFamily = firstIsMale ? femaleOnlyParticles : maleOnlyParticles
            if let offending = tokens[firstIndex...].dropFirst().first(where: { matches($0.text, otherFamily) }) {
                add(.mixedGenderParticles, offending)
            }
        }

        let thaiCount = thaiScalarCount(input.thaiText)
        // Trivial-sentence exemption: short replies / bare particles / numbers are skipped.
        // Parity vectors 4/5/9 require flagging single-run Thai sentences with >= 6 Thai
        // consonants/vowels (U+0E01–U+0E2E), so the threshold is scalar-count based.
        let isNonTrivial = thaiCount >= 6 && !tokens.isEmpty
        let lastToken = tokens[tokens.count - 1]

        // 3. Missing polite ending (elder always; service unless casual).
        let requiresPoliteEnding: Bool
        switch preset {
        case .elder:
            requiresPoliteEnding = true
        case .service:
            requiresPoliteEnding = input.register != .casual
        case .partner, .friend:
            requiresPoliteEnding = false
        }
        if requiresPoliteEnding, isNonTrivial, !matches(lastToken.text, politeSuffixes) {
            add(.missingPoliteEnding, lastToken)
        }

        // 4. Intimate particles in formal presets.
        if preset == .elder || preset == .service {
            if let hit = tokens.first(where: { matches($0.text, intimateParticles) }) {
                add(.intimateParticleInFormalPreset, hit)
            }
        }

        // 5. Explicit particle mismatch for neutral speakers.
        if input.speakerGender == .neutral, isNonTrivial {
            let otherFamily: [String]?
            switch input.politeParticle {
            case .khrap: otherFamily = femaleOnlyParticles
            case .kha: otherFamily = maleOnlyParticles
            case .none: otherFamily = nil
            }
            if let otherFamily, matches(lastToken.text, otherFamily) {
                add(.politeParticleMismatch, lastToken)
            }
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

    private static func tokenize(_ text: String) -> [Token] {
        var tokens: [Token] = []
        var current = ""
        var currentStart = 0
        var utf16Offset = 0
        for scalar in text.unicodeScalars {
            let width = scalar.value > 0xFFFF ? 2 : 1
            if scalar.value >= 0x0E00 && scalar.value <= 0x0E7F {
                if current.isEmpty { currentStart = utf16Offset }
                current.unicodeScalars.append(scalar)
            } else if !current.isEmpty {
                tokens.append(Token(
                    text: current.precomposedStringWithCanonicalMapping,
                    offset: currentStart
                ))
                current = ""
            }
            utf16Offset += width
        }
        if !current.isEmpty {
            tokens.append(Token(
                text: current.precomposedStringWithCanonicalMapping,
                offset: currentStart
            ))
        }
        return tokens
    }

    /// A token matches a particle set when it equals an entry or ends with it as a suffix.
    private static func matches(_ token: String, _ particles: [String]) -> Bool {
        particles.contains { token == $0 || token.hasSuffix($0) }
    }

    private static func thaiScalarCount(_ text: String) -> Int {
        var count = 0
        for scalar in text.unicodeScalars where scalar.value >= 0x0E01 && scalar.value <= 0x0E2E {
            count += 1
        }
        return count
    }
}
