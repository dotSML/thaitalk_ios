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

    @Test("TH to ET short-source ceiling uses srcLen + 34 and gates on sourceLang")
    func thaiToEstonianShortSourceCeiling() {
        let source = "ไปไหนมา" // 7 Thai scalars -> new ceiling max(28, 7+34=41)
        let output = "Tere hommikust, kallis sõber, kuidas elad" // 41 Latin scalars
        #expect(source.unicodeScalars.count == 7)
        #expect(output.unicodeScalars.count == 41)

        let thaiSource = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: output,
            targetLang: .et,
            sourceLang: .th
        )
        #expect(thaiSource.ok, "\(thaiSource)")

        let unknownSource = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: output,
            targetLang: "et"
        )
        #expect(unknownSource.ok, "\(unknownSource)")

        // Explicit non-Thai source keeps the generic 3.5x / +30 short-source ceiling.
        let englishSource = TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: output,
            targetLang: .et,
            sourceLang: .en
        )
        #expect(!englishSource.ok, "\(englishSource)")
        #expect(englishSource.reason == .lengthRatio)
    }

    @Test("English meta patterns are target-gated, note is anchored, and literal language questions pass")
    func englishMetaGatingAndLiteralQuestions() {
        let literalInThai = TranslationGuardrail.evaluate(
            sourceText: "คุณพูดภาษาไทยได้ไหม",
            outputText: "Do you speak in Thai?",
            targetLang: .en,
            sourceLang: .th
        )
        #expect(literalInThai.ok, "\(literalInThai)")

        let literalNuance = TranslationGuardrail.evaluate(
            sourceText: "ความหมายแฝงของเกรงใจคืออะไร",
            outputText: "What is the nuance of kreng jai?",
            targetLang: .en,
            sourceLang: .th
        )
        #expect(literalNuance.ok, "\(literalNuance)")

        // English meta phrases must not reject Thai-target outputs.
        let thaiTargetWithNote = TranslationGuardrail.evaluate(
            sourceText: "Okay",
            outputText: "โอเคนะ note: ครับ",
            targetLang: .th
        )
        #expect(thaiTargetWithNote.ok, "\(thaiTargetWithNote)")

        // `note:` only rejects at the start of an English output, not mid-sentence.
        let midSentenceNote = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "Hello there note: see you",
            targetLang: .en
        )
        #expect(midSentenceNote.ok, "\(midSentenceNote)")

        let leadingNote = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "Note: see you soon",
            targetLang: .en
        )
        #expect(!leadingNote.ok)
        #expect(leadingNote.reason == .metaCommentary)
    }

    @Test("Estonian target rejects Finnish-only leakage absent from source")
    func rejectsFinnishLeakageInEstonian() {
        let leaked = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "Minä olen kyllä täällä.",
            targetLang: .et
        )
        #expect(!leaked.ok, "\(leaked)")
        #expect(leaked.reason == .scriptPurity)

        let multiWord = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "Ma ütlesin, et en ole valmis.",
            targetLang: .et
        )
        #expect(!multiWord.ok, "\(multiWord)")
        #expect(multiWord.reason == .scriptPurity)

        // Ordinary Estonian "ma ei ole" is not a Finnish-only marker.
        let naturalEstonian = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "Ma ei ole täna valmis.",
            targetLang: .et
        )
        #expect(naturalEstonian.ok, "\(naturalEstonian)")

        // Markers present in the source are legitimate source material.
        let echoed = TranslationGuardrail.evaluate(
            sourceText: "Mis tähendab minä?",
            outputText: "See on minä.",
            targetLang: .et
        )
        #expect(echoed.ok, "\(echoed)")
    }
}
