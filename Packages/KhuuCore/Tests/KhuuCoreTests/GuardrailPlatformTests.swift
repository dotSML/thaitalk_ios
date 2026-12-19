import Foundation
import Testing
@testable import KhuuCore

@Suite("Translation guardrail platform determinism")
struct GuardrailPlatformTests {
    @Test("Deterministic compression guard rejects compressible loops on every platform")
    func deterministicCompressionRejection() {
        let repeated = String(repeating: "a,", count: 100)
        let result = TranslationGuardrail.evaluate(
            sourceText: "Today I woke up early and walked to the station before breakfast while the city was quiet and the air was cool and fresh enough for a long morning walk.",
            outputText: repeated,
            targetLang: "en"
        )
        #expect(!result.ok)
        #expect(result.reason == .repetitionLoop)

        // Same decision on repeated calls (no platform-gated compression path).
        let second = TranslationGuardrail.evaluate(
            sourceText: "Today I woke up early and walked to the station before breakfast while the city was quiet and the air was cool and fresh enough for a long morning walk.",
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
    }
}
