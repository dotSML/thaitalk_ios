import Foundation
import Testing
@testable import KhuuCore

@Suite("Translation guardrail platform determinism")
struct GuardrailPlatformTests {
    @Test("Deterministic compression guard rejects compressible loops on every platform")
    func deterministicCompressionRejection() {
        let source = "Today I woke up early and walked to the station before breakfast while the city was quiet and the air was cool and fresh enough for a long morning walk."
        let repeated = String(repeating: "a,", count: 100)
        let result = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: repeated,
            targetLang: "en"
        )
        #expect(!result.ok)
        #expect(result.reason == .repetitionLoop)

        // Same decision on repeated calls (no platform-gated compression path).
        let second = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: repeated,
            targetLang: "en"
        )
        #expect(second == result)
    }

    @Test("Natural long Thai output passes the deterministic compression ceiling")
    func naturalThaiPassesCompressionCeiling() {
        let source = "Today I woke up very early because I had to take a friend to the airport. After that I stopped to buy coffee at my usual shop before work. At noon I will have lunch with my colleagues at the Thai restaurant across the street. Then in the evening we have plans to see a movie together at the mall near home."
        let thai = "วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้า หลังจากนั้นฉันแวะซื้อกาแฟที่ร้านประจำก่อนไปทำงาน ตอนเที่ยงฉันจะไปกินข้าวกับเพื่อนร่วมงานที่ร้านอาหารไทยใกล้ๆบึก แล้วตอนเย็นเรามีนัดไปดูหนังด้วยกันที่ห้างใกล้บ้าน แต่ถ้าฝนตกหนักเราก็คงต้องเปลี่ยนแผนไปกินข้าวที่บ้านแทน"
        let result = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: thai,
            targetLang: .th
        )
        #expect(result.ok, "\(result)")
    }

    @Test("Tokenizer and script language constraints are deterministic without OS frameworks")
    func deterministicTokenizerAndLanguage() {
        let tokens = TranslationGuardrail.thaiWordTokens("ฉันชอบกินน้ำแข็งใสมากครับ")
        #expect(tokens.count > 1)
        #expect(tokens.joined().contains("ฉัน"))
        #expect(TranslationGuardrail.thaiWordTokens("Tere hommikust") == ["Tere", "hommikust"])
        #expect(TranslationGuardrail.constrainedLanguage(of: "สวัสดีครับ") == .th)
        #expect(TranslationGuardrail.constrainedLanguage(of: "Hello there") == .en)
        #expect(TranslationGuardrail.constrainedLanguage(of: "   ") == nil)
        // Mixed scripts use the deterministic script ratio rather than NL recognizer variance.
        #expect(TranslationGuardrail.constrainedLanguage(of: "Hello สวัสดี") == .th)
        #expect(TranslationGuardrail.constrainedLanguage(of: "   ") == nil)
    }

    @Test("thaiWordTokens handles leading vowels, base-consonant boundaries, marks, and punctuation")
    func thaiWordTokenTransitions() {
        // Base consonants split into separate tokens unless attached to a leading vowel.
        #expect(TranslationGuardrail.thaiWordTokens("กข") == ["ก", "ข"])
        #expect(TranslationGuardrail.thaiWordTokens("เก") == ["เก"])
        #expect(TranslationGuardrail.thaiWordTokens("กเก") == ["ก", "เก"])
        #expect(TranslationGuardrail.thaiWordTokens("เกข") == ["เก", "ข"])
        #expect(TranslationGuardrail.thaiWordTokens("เเก") == ["เเก"])

        // Combining marks stay attached to the current Thai run and split before the next base.
        #expect(TranslationGuardrail.thaiWordTokens("กั") == ["กั"])
        #expect(TranslationGuardrail.thaiWordTokens("กัข") == ["กั", "ข"])
        #expect(TranslationGuardrail.thaiWordTokens("กฯข") == ["กฯ", "ข"])

        // Thai digits/punctuation attach to an active Thai run; otherwise they stay in a raw token.
        #expect(TranslationGuardrail.thaiWordTokens("กข๑") == ["ก", "ข๑"])
        #expect(TranslationGuardrail.thaiWordTokens("๑a") == ["๑a"])
        #expect(TranslationGuardrail.thaiWordTokens("!ก") == ["ก"])
        #expect(TranslationGuardrail.thaiWordTokens("ก ข") == ["ก", "ข"])
        #expect(TranslationGuardrail.thaiWordTokens("Tere, hommikust!") == ["Tere", "hommikust"])
        #expect(TranslationGuardrail.thaiWordTokens("a\u{0E48}") == ["a", "\u{0E48}"])
    }

    @Test("hasRepeatedThaiRun allows whitespace and punctuation separators between repeated chunks")
    func repeatedThaiRunWhitespaceSkipping() {
        let source = String(repeating: "q", count: 40) + " — – - "
        let twoRepeats = "สวัสดี สวัสดี"
        #expect(TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: twoRepeats,
            targetLang: "th"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "มากๆ",
            targetLang: "th"
        ).ok)

        for separator in [" ", "\t", "\n", " \n\t ", ",", ".", ";", ":", "!", "?", "…", "—", "–", "-"] {
            let three = "สวัสดี\(separator)สวัสดี\(separator)สวัสดี"
            let result = TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: three,
                targetLang: "th"
            )
            #expect(result.reason == .repetitionLoop, "separator=\(separator.debugDescription) \(result)")
        }

        for punctuated in ["โอเค, โอเค, โอเค", "โอเค. โอเค. โอเค.", "สวัสดี,สวัสดี,สวัสดี"] {
            let result = TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: punctuated,
                targetLang: "th"
            )
            #expect(result.reason == .repetitionLoop, "output=\(punctuated) \(result)")
        }
    }
}
