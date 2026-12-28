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

    @Test("Faithful Thai repeats pass including unspaced and embedded forms")
    func faithfulThaiRepetitionParity() {
        func evaluate(
            source: String,
            output: String,
            target: LanguageCode = .th
        ) -> TranslationGuardrailResult {
            TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: output,
                targetLang: target
            )
        }

        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "ครับ ครับ ครับ",
            source: "Yes, yes, yes!"
        ))
        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "ไม่ ไม่ ไม่ ครับ",
            source: "No, no, no!"
        ))
        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "ไม่ไม่ไม่",
            source: "No, no, no!"
        ))
        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "ใช่ใช่ใช่",
            source: "Yes, yes, yes!"
        ))
        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "ครับครับครับ",
            source: "Yes, yes, yes!"
        ))
        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป",
            source: "Wait, wait, wait, I'm coming"
        ))
        #expect(TranslationGuardrail.isFaithfulRepeatedInterjection(
            output: "No, no, no, don't go",
            source: "ไม่ ไม่ ไม่ อย่าไป"
        ))

        #expect(evaluate(source: "Yes, yes, yes!", output: "ครับ ครับ ครับ").ok)
        #expect(evaluate(source: "No, no, no!", output: "ไม่ ไม่ ไม่ ครับ").ok)
        #expect(evaluate(source: "No, no, no!", output: "ไม่ไม่ไม่").ok)
        #expect(evaluate(source: "Yes, yes, yes!", output: "ใช่ใช่ใช่").ok)
        #expect(evaluate(source: "Yes, yes, yes!", output: "ครับครับครับ").ok)
        #expect(evaluate(
            source: "Wait, wait, wait, I'm coming",
            output: "รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป"
        ).ok)
        #expect(evaluate(
            source: "ไม่ ไม่ ไม่ อย่าไป",
            output: "No, no, no, don't go",
            target: .en
        ).ok)
        // More repeats than the source run still reject.
        #expect(evaluate(
            source: "No, no, no!",
            output: "ครับ ครับ ครับ ครับ"
        ).reason == .repetitionLoop)
        #expect(evaluate(
            source: "No, no, no!",
            output: "ไม่ ไม่ ไม่ ครับ ครับ"
        ).reason == .repetitionLoop)
    }

    @Test("Unspaced 2-scalar Thai overlaps pass while ungrounded Thai and Latin loops reject")
    func unspacedThaiLoopThresholds() {
        let longSource = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz"
        func evaluate(
            source: String = "abcdefghijklmnopqrstuvwxyz",
            output: String,
            target: LanguageCode = .th
        ) -> TranslationGuardrailResult {
            TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: output,
                targetLang: target
            )
        }

        // Accidental unspaced 2-scalar triple inside natural Thai prose passes.
        #expect(evaluate(
            source: "The weather is very nice today",
            output: "วันนี้อากาศดีดีดีนะครับ"
        ).ok)
        #expect(evaluate(output: "นะนะนะ").ok)

        for output in [
            "ไม่ไม่ไม่",
            "สวัสดีสวัสดีสวัสดี",
            "ครับครับครับ",
            "นะ นะ นะ",
            "นะนะนะนะ",
            "สวัสดีสวัสดีสวัสดีสวัสดีสวัสดี",
        ] {
            let result = evaluate(source: longSource, output: output)
            #expect(result.reason == .repetitionLoop, "output=\(output) result=\(result)")
        }
        for output in [
            "no no no",
            "no no no no",
            "hello hello hello hello hello",
            "hellohellohello",
        ] {
            let result = evaluate(source: longSource, output: output, target: .en)
            #expect(result.reason == .repetitionLoop, "output=\(output) result=\(result)")
        }
    }

    @Test("Non-consecutive dominant-token loops reject while natural speech and faithful repeats pass")
    func dominantTokenLoopParity() {
        let longSource = "Please tell me what happened at the meeting this afternoon because I was late."
        let thaiSource = "กรุณาบอกฉันว่าเกิดอะไรขึ้นในการประชุมตอนบ่ายนี้เพราะฉันมาสาย"

        for loop in [
            "like, yeah, like, no, like, wait, like, like",
            "like, yeah, like, like, like",
            "แบบว่า นะ แบบว่า คือ แบบว่า ก็ แบบว่า แบบว่า",
        ] {
            #expect(TranslationGuardrail.hasDominantTokenLoop(loop), "loop=\(loop)")
        }

        for natural in [
            "I like coffee and I like tea",
            "I mean, like, I don't know, like, maybe",
            "the cat and the dog and the bird and the fish and the mouse",
        ] {
            #expect(!TranslationGuardrail.hasDominantTokenLoop(natural), "natural=\(natural)")
            let result = TranslationGuardrail.evaluate(
                sourceText: longSource,
                outputText: natural,
                targetLang: "en"
            )
            #expect(result.ok, "natural=\(natural) result=\(result)")
        }

        for loop in [
            "like, yeah, like, no, like, wait, like, like",
            "like, yeah, like, like, like",
        ] {
            let result = TranslationGuardrail.evaluate(
                sourceText: longSource,
                outputText: loop,
                targetLang: "en"
            )
            #expect(result.reason == .repetitionLoop, "loop=\(loop) result=\(result)")
        }

        let thaiLoop = TranslationGuardrail.evaluate(
            sourceText: thaiSource,
            outputText: "แบบว่า นะ แบบว่า คือ แบบว่า ก็ แบบว่า แบบว่า",
            targetLang: .th
        )
        #expect(thaiLoop.reason == .repetitionLoop, "\(thaiLoop)")

        let faithful = TranslationGuardrail.evaluate(
            sourceText: "No, no, no!",
            outputText: "ไม่ ไม่ ไม่!",
            targetLang: .th
        )
        #expect(faithful.ok, "\(faithful)")
    }

    @Test("LiveTranscriptLogic delooping catches dominant-token loops with backend parity")
    func liveTranscriptDominantTokenLoopParity() {
        let interleaved = LiveTranscriptLogic.deloopTranscript(
            "like, yeah, like, no, like, wait, like, like"
        )
        #expect(interleaved == TranscriptDeloopResult(
            text: "like, yeah, no, wait",
            hadLoop: true,
            droppedEntirely: false
        ))

        let shortDense = LiveTranscriptLogic.deloopTranscript(
            "like, yeah, like, like, like"
        )
        #expect(shortDense == TranscriptDeloopResult(
            text: "",
            hadLoop: true,
            droppedEntirely: true
        ))

        let thaiLoop = LiveTranscriptLogic.deloopTranscript(
            "แบบว่า นะ แบบว่า คือ แบบว่า ก็ แบบว่า แบบว่า"
        )
        #expect(thaiLoop == TranscriptDeloopResult(
            text: "แบบว่า นะ คือ ก็",
            hadLoop: true,
            droppedEntirely: false
        ))

        for natural in [
            "I like coffee and I like tea",
            "I mean, like, I don't know, like, maybe",
            "the cat and the dog and the bird and the fish and the mouse",
        ] {
            let result = LiveTranscriptLogic.deloopTranscript(natural)
            #expect(result == TranscriptDeloopResult(
                text: natural,
                hadLoop: false,
                droppedEntirely: false
            ), "natural=\(natural)")
        }

        let faithful = LiveTranscriptLogic.deloopTranscript(
            "ไม่ ไม่ ไม่!",
            sourceText: "No, no, no!"
        )
        #expect(faithful == TranscriptDeloopResult(
            text: "ไม่ ไม่ ไม่!",
            hadLoop: false,
            droppedEntirely: false
        ))

        // Wave 2 audit regressions: pure 2-gram loops, interleaved 2-word loops, and
        // punctuation-glued dominant loops must drop/clean identically across TS & Swift.
        #expect(LiveTranscriptLogic.deloopTranscript(
            "hello world hello world hello world hello world hello world"
        ) == TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true))
        #expect(LiveTranscriptLogic.deloopTranscript(
            "like, yeah, like, yeah, like, like, like"
        ) == TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true))
        #expect(LiveTranscriptLogic.deloopTranscript(
            "like,like,like,like,like, yeah"
        ) == TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true))
        #expect(LiveTranscriptLogic.deloopTranscript(
            "like—like—like—like—yeah"
        ) == TranscriptDeloopResult(text: "", hadLoop: true, droppedEntirely: true))
        #expect(LiveTranscriptLogic.deloopTranscript(
            "like,yeah,like,no,like,wait,like,like"
        ) == TranscriptDeloopResult(
            text: "like, yeah, no, wait",
            hadLoop: true,
            droppedEntirely: false
        ))
    }
}
