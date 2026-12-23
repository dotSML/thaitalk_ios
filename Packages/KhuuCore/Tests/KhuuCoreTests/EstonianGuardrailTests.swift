import Foundation
import Testing
@testable import KhuuCore

@Suite("Estonian translation guardrail parity")
struct EstonianGuardrailTests {
    @Test("Rejects Estonian meta-commentary phrases absent from source")
    func rejectsEstonianMetaCommentary() {
        let cases: [(source: String, output: String)] = [
            ("สวัสดีครับ", "Tõlge: Tere hommikust!"),
            ("Hello", "See sõna tähendab tervitust."),
            ("Hello", "Eesti keeles tähendab see tervitust."),
            ("Hello", "Tere! See väljend tähendab tervitust."),
            ("Hello", "See võib tõlkida kui tere."),
            ("Hello", "Sõna-sõnalt tähendab see tervitust."),
            ("Hello", "Märkus: tere"),
        ]
        for (source, output) in cases {
            let result = TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: output,
                targetLang: .et
            )
            #expect(!result.ok, "Expected reject for: \(output)")
            #expect(result.reason == .metaCommentary, "\(output): \(result)")
        }

        // Phrases already present in the source are not flagged.
        let echoed = TranslationGuardrail.evaluate(
            sourceText: "Märkus: tere",
            outputText: "Märkus: tere",
            targetLang: .et
        )
        #expect(echoed.ok, "\(echoed)")
    }

    @Test("Allows ordinary Estonian tähendab and eesti keeles sentences")
    func allowsOrdinaryEstonianTähendabAndEestiKeeles() {
        let cases: [(source: String, output: String)] = [
            ("หมายความว่าอะไร", "Mida see tähendab?"),
            ("Mis see tähendab?", "See tähendab, et homme sajab vihma."),
            ("คุณพูดภาษาเอสโตเนียได้ไหม", "Kas sa räägid eesti keeles?"),
            ("Kas sa räägid eesti keeles?", "Ma ei räägi eesti keeles."),
        ]
        for (source, output) in cases {
            let result = TranslationGuardrail.evaluate(
                sourceText: source,
                outputText: output,
                targetLang: .et
            )
            #expect(result.ok, "\(output): \(result)")
        }
    }

    @Test("Allows Estonian tähendab only in literal language questions")
    func allowsLiteralEstonianQuestion() {
        let literal = TranslationGuardrail.evaluate(
            sourceText: "What is the meaning of this word?",
            outputText: "Mida see tähendab?",
            targetLang: .et
        )
        #expect(literal.ok, "\(literal)")

        // A literal gloss of a Thai question about a word is allowed only when
        // the output remains a short question.
        let gloss = TranslationGuardrail.evaluate(
            sourceText: "คำนี้หมายความว่าอะไร",
            outputText: "Mida see sõna tähendab?",
            targetLang: .et
        )
        #expect(gloss.ok, "\(gloss)")
    }

    @Test("Detects unspaced repetition loops containing Estonian diacritics")
    func detectsEstonianDiacriticLoop() {
        let repeated = TranslationGuardrail.evaluate(
            sourceText: "Thank you for coming today.",
            outputText: "nägemistnägemistnägemist",
            targetLang: .et
        )
        #expect(repeated.reason == .repetitionLoop, "\(repeated)")

        let natural = TranslationGuardrail.evaluate(
            sourceText: "Thank you for coming today.",
            outputText: "Täna on väljas väga ilus ilm.",
            targetLang: .et
        )
        #expect(natural.ok, "\(natural)")
    }

    @Test("Accepts legitimate TH to ET expansion within calibrated ceilings")
    func acceptsLegitimateThaiToEstonianExpansion() {
        // 14 Thai scalars -> 39 Estonian scalars (ratio 2.79 > old 2.5 generic ceiling).
        let mediumSource = "ฝนตกหนักมากเลย"
        let mediumOutput = "Praegu sajab väljas väga tugevat vihma."
        let medium = TranslationGuardrail.evaluate(
            sourceText: mediumSource,
            outputText: mediumOutput,
            targetLang: .et
        )
        #expect(medium.ok, "\(medium)")

        // 45 Thai scalars -> 100 Estonian scalars (ratio 2.22 > old 2.0 long ceiling).
        let longSource = "ฝนตกหนักมากเลยตอนนี้ฉันเลยต้องอยู่บ้านทั้งวัน"
        let longOutput = "Praegu sajab väljas nii tugevat vihma, et ma pean täna terve päeva kodus olema ega saa kuhugi minna."
        let long = TranslationGuardrail.evaluate(
            sourceText: longSource,
            outputText: longOutput,
            targetLang: .et
        )
        #expect(long.ok, "\(long)")
    }
}
