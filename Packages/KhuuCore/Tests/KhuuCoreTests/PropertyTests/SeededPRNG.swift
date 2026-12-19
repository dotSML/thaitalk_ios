import Foundation
import Testing

/// Deterministic SplitMix64 generator for reproducible property sequences.
/// Every property test stores the literal seed in the test and includes it in
/// the failure message, so re-running the same test reproduces the sequence.
struct SeededPRNG: RandomNumberGenerator, Sendable {
    private var state: UInt64
    let seed: UInt64

    init(seed: UInt64) {
        self.seed = seed
        self.state = seed &+ 0x9E37_79B9_7F4A_7C15
    }

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    mutating func nextInt(_ upperBound: Int) -> Int {
        precondition(upperBound > 0, "upperBound must be positive")
        return Int(next() % UInt64(upperBound))
    }

    mutating func int(in range: ClosedRange<Int>) -> Int {
        let span = range.upperBound - range.lowerBound
        return range.lowerBound + Int(next() % UInt64(span + 1))
    }

    mutating func double01() -> Double {
        Double(next() >> 11) * (1.0 / Double(UInt64(1) << 53))
    }

    mutating func double(in range: ClosedRange<Double>) -> Double {
        range.lowerBound + (range.upperBound - range.lowerBound) * double01()
    }

    mutating func bool() -> Bool {
        next() & 1 == 0
    }

    mutating func chance(_ numerator: Int, outOf denominator: Int) -> Bool {
        nextInt(denominator) < numerator
    }

    mutating func pick<T>(_ values: [T]) -> T {
        values[nextInt(values.count)]
    }

    mutating func optional<T>(_ probabilityNumerator: Int, outOf denominator: Int = 2, _ make: () -> T) -> T? {
        chance(probabilityNumerator, outOf: denominator) ? make() : nil
    }

    mutating func shuffled<T>(_ values: [T]) -> [T] {
        var copy = values
        guard copy.count > 1 else { return copy }
        for index in stride(from: copy.count - 1, through: 1, by: -1) {
            let other = nextInt(index + 1)
            if index != other { copy.swapAt(index, other) }
        }
        return copy
    }
}

enum PropGen {
    /// Tokens chosen to exercise Thai combining marks, emoji surrogate pairs,
    /// whitespace trimming, JSON escaping, and markdown-ish tag stripping.
    static let unicodeTokens: [String] = [
        "a", "Z", "hello", " ", "\t", "\n", "0", "42", "-", "_", "\"", "\\", "/", ".",
        "สวัสดี", "ครับ", "น้ำ", "กื้", "😀", "👩‍👩‍👧‍👦", "中", "é", "ñ",
        "\u{200D}", "\u{0E33}", "\u{0E48}", "  ", "\r\n", "<noise>", "!", "?", "(",
    ]

    static let asciiAlphabet = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")

    static func randomTokenString(_ rng: inout SeededPRNG, maxTokens: Int = 8) -> String {
        let count = rng.nextInt(maxTokens + 1)
        var out = ""
        for _ in 0..<count {
            out += rng.pick(unicodeTokens)
        }
        return out
    }

    static func randomText(_ rng: inout SeededPRNG, maxTokens: Int = 8) -> String {
        randomTokenString(&rng, maxTokens: maxTokens)
    }

    static func randomNonEmptyText(_ rng: inout SeededPRNG, maxTokens: Int = 8) -> String {
        for _ in 0..<8 {
            let value = randomTokenString(&rng, maxTokens: maxTokens)
            if !value.isEmpty { return value }
        }
        return "x"
    }

    static func randomASCII(_ rng: inout SeededPRNG, maxLength: Int = 16) -> String {
        let length = rng.nextInt(maxLength + 1)
        var out = ""
        for _ in 0..<length {
            out.append(rng.pick(asciiAlphabet))
        }
        return out
    }

    static func randomRoomCode(_ rng: inout SeededPRNG) -> String {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        var out = ""
        for _ in 0..<6 {
            out.append(rng.pick(alphabet))
        }
        return out
    }

    static func randomFiniteDouble(_ rng: inout SeededPRNG) -> Double {
        // Quarter-step bounded values keep JSON round-trips exact and deterministic.
        Double(rng.int(in: -40_000...40_000)) / 4.0
    }

    static func randomTimestamp(_ rng: inout SeededPRNG) -> Double {
        Double(rng.int(in: 0...1_800_000_000)) * 1000.0
    }

    static func randomOptionalString(_ rng: inout SeededPRNG, maxTokens: Int = 5) -> String? {
        guard rng.bool() else { return nil }
        return randomTokenString(&rng, maxTokens: maxTokens)
    }

    static func preview(_ value: Any, limit: Int = 180) -> String {
        let text = String(reflecting: value)
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "\\r")
            .replacingOccurrences(of: "\t", with: "\\t")
        if text.count <= limit { return text }
        return String(text.prefix(limit)) + "…"
    }
}

enum PropCheck {
    static func message(seed: UInt64, step: Int, _ detail: String) -> String {
        "seed=\(seed) (0x\(String(seed, radix: 16))) step=\(step): \(detail)"
    }

    /// Canonical (sorted-key) JSON text used to compare objects independent of
    /// JSONEncoder key ordering on Linux vs Apple platforms.
    static func canonicalJSON(from data: Data) throws -> String {
        let object = try JSONSerialization.jsonObject(with: data)
        let sorted = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        return String(decoding: sorted, as: UTF8.self)
    }

    static func canonicalJSON<T: Encodable>(_ value: T) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try canonicalJSON(from: encoder.encode(value))
    }

    static func canonicalJSONString(_ json: String) throws -> String {
        try canonicalJSON(from: Data(json.utf8))
    }

    static func expectNoFailure(_ failure: String?) {
        #expect(failure == nil, "\(failure ?? "")")
    }
}
