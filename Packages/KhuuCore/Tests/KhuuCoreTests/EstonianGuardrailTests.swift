import Foundation
import Testing
@testable import KhuuCore

@Suite("Estonian translation guardrail parity")
struct EstonianGuardrailTests {
    private func evaluate(
        source: String,
        output: String,
        targetLang: LanguageCode,
        sourceLang: LanguageCode? = nil
    ) -> TranslationGuardrailResult {
        TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: output,
            targetLang: targetLang,
            sourceLang: sourceLang
        )
    }

    @Test("Rejects Estonian meta-commentary phrases absent from source")
    func rejectsEstonianMetaCommentary() {
        let englishSource = "Hello there, this is a longer spoken sentence."
        let cases: [(source: String, output: String)] = [
            ("สวัสดีครับ", "Tõlge: Tere hommikust!"),
            (englishSource, "See sõna tähendab tervitust."),
            (englishSource, "Eesti keeles tähendab see tervitust."),
            (englishSource, "Tere! See väljend tähendab tervitust."),
            (englishSource, "See võib tõlkida kui tere."),
            (englishSource, "Sõna-sõnalt tähendab see tervitust."),
            (englishSource, "Märkus: tere"),
        ]
        for (source, output) in cases {
            let result = evaluate(
                source: source,
                output: output,
                targetLang: .et
            )
            #expect(!result.ok, "Expected reject for: \(output)")
            #expect(result.reason == .metaCommentary, "\(output): \(result)")
        }

        // Phrases already present in the source are not flagged.
        let echoed = evaluate(
            source: "Märkus: tere",
            output: "Märkus: tere",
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
            let result = evaluate(
                source: source,
                output: output,
                targetLang: .et
            )
            #expect(result.ok, "\(output): \(result)")
        }
    }

    @Test("Allows Estonian tähendab only in literal language questions")
    func allowsLiteralEstonianQuestion() {
        let literal = evaluate(
            source: "What is the meaning of this word?",
            output: "Mida see tähendab?",
            targetLang: .et
        )
        #expect(literal.ok, "\(literal)")

        // A literal gloss of a Thai question about a word is allowed only when
        // the output remains a short question.
        let gloss = evaluate(
            source: "คำนี้หมายความว่าอะไร",
            output: "Mida see sõna tähendab?",
            targetLang: .et
        )
        #expect(gloss.ok, "\(gloss)")
    }

    @Test("Detects unspaced repetition loops containing Estonian diacritics")
    func detectsEstonianDiacriticLoop() {
        let repeated = evaluate(
            source: "Thank you for coming today.",
            output: "nägemistnägemistnägemist",
            targetLang: .et
        )
        #expect(repeated.reason == .repetitionLoop, "\(repeated)")

        let natural = evaluate(
            source: "Thank you for coming today.",
            output: "Täna on väljas väga ilus ilm.",
            targetLang: .et
        )
        #expect(natural.ok, "\(natural)")
    }

    @Test("Accepts legitimate TH to ET expansion within calibrated ceilings")
    func acceptsLegitimateThaiToEstonianExpansion() {
        // 14 Thai scalars -> 39 Estonian scalars (ratio 2.79 > old 2.5 generic ceiling).
        let mediumSource = "ฝนตกหนักมากเลย"
        let mediumOutput = "Praegu sajab väljas väga tugevat vihma."
        let medium = evaluate(
            source: mediumSource,
            output: mediumOutput,
            targetLang: .et
        )
        #expect(medium.ok, "\(medium)")

        // 45 Thai scalars -> 100 Estonian scalars (ratio 2.22 > old 2.0 long ceiling).
        let longSource = "ฝนตกหนักมากเลยตอนนี้ฉันเลยต้องอยู่บ้านทั้งวัน"
        let longOutput = "Praegu sajab väljas nii tugevat vihma, et ma pean täna terve päeva kodus olema ega saa kuhugi minna."
        let long = evaluate(
            source: longSource,
            output: longOutput,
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

        let thaiSource = evaluate(
            source: source,
            output: output,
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
        let englishSource = evaluate(
            source: source,
            output: output,
            targetLang: .et,
            sourceLang: .en
        )
        #expect(!englishSource.ok, "\(englishSource)")
        #expect(englishSource.reason == .lengthRatio)
    }

    @Test("English meta patterns are target-gated, note is anchored, and literal language questions pass")
    func englishMetaGatingAndLiteralQuestions() {
        let literalInThai = evaluate(
            source: "คุณพูดภาษาไทยได้ไหม",
            output: "Do you speak in Thai?",
            targetLang: .en,
            sourceLang: .th
        )
        #expect(literalInThai.ok, "\(literalInThai)")

        let literalNuance = evaluate(
            source: "ความหมายแฝงของเกรงใจคืออะไร",
            output: "What is the nuance of kreng jai?",
            targetLang: .en,
            sourceLang: .th
        )
        #expect(literalNuance.ok, "\(literalNuance)")

        // English meta phrases must not reject Thai-target outputs.
        let thaiTargetWithNote = evaluate(
            source: "Okay",
            output: "โอเคนะ note: ครับ",
            targetLang: .th
        )
        #expect(thaiTargetWithNote.ok, "\(thaiTargetWithNote)")

        // `note:` only rejects at the start of an English output, not mid-sentence.
        let midSentenceNote = evaluate(
            source: "Hello",
            output: "Hello there note: see you",
            targetLang: .en
        )
        #expect(midSentenceNote.ok, "\(midSentenceNote)")

        let leadingNote = evaluate(
            source: "Hello",
            output: "Note: see you soon",
            targetLang: .en
        )
        #expect(!leadingNote.ok)
        #expect(leadingNote.reason == .metaCommentary)
    }

    @Test("Estonian target rejects Finnish-only leakage absent from source")
    func rejectsFinnishLeakageInEstonian() {
        let leaked = evaluate(
            source: "Hello",
            output: "Minä olen kyllä täällä.",
            targetLang: .et
        )
        #expect(!leaked.ok, "\(leaked)")
        #expect(leaked.reason == .scriptPurity)

        let multiWord = evaluate(
            source: "Hello",
            output: "Ma ütlesin, et en ole valmis.",
            targetLang: .et
        )
        #expect(!multiWord.ok, "\(multiWord)")
        #expect(multiWord.reason == .scriptPurity)

        // Ordinary Estonian "ma ei ole" is not a Finnish-only marker.
        let naturalEstonian = evaluate(
            source: "Hello",
            output: "Ma ei ole täna valmis.",
            targetLang: .et
        )
        #expect(naturalEstonian.ok, "\(naturalEstonian)")

        // Markers present in the source are legitimate source material.
        let echoed = evaluate(
            source: "Mis tähendab minä?",
            output: "See on minä.",
            targetLang: .et
        )
        #expect(echoed.ok, "\(echoed)")
    }

    // MARK: - Wave 2 boundary characterization

    private func scalarPrefix(_ text: String, _ count: Int) -> String {
        String(String.UnicodeScalarView(text.unicodeScalars.prefix(count)))
    }

    /// Deterministic vowel-free Latin text so accidental English/Estonian meta
    /// words or Finnish-only markers can never appear in generated outputs.
    private func latinExact(_ count: Int) -> String {
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15
        let pool = Array("bcdfgjklmnpqrstvwxz".unicodeScalars)
        var out = ""
        var run = 0
        while out.unicodeScalars.count < count {
            let remaining = count - out.unicodeScalars.count
            if run == 5 && remaining >= 2 {
                out.append(" ")
                run = 0
                continue
            }
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            let index = Int((state >> 33) % UInt64(pool.count))
            out.unicodeScalars.append(pool[index])
            run += 1
        }
        return out
    }

    private static let thaiPool: [Unicode.Scalar] = (0x0E01...0x0E5B).compactMap {
        Unicode.Scalar($0)
    }

    private func thaiExact(_ count: Int) -> String {
        var out = ""
        for index in 0..<count {
            out.unicodeScalars.append(Self.thaiPool[index % Self.thaiPool.count])
        }
        return out
    }

    private func repeats(_ text: String, _ count: Int) -> String {
        Array(repeating: text, count: count).joined()
    }

    @Test("Length ratio boundaries at srcLen 12/13 and 40/41 across targets and sourceLang")
    func lengthRatioBoundaries() {
        // srcLen 12: short-source ceiling max(3.5*len, len+30) == 42 for non-Thai->ET.
        let src12 = String(repeating: "q", count: 12)
        #expect(src12.unicodeScalars.count == 12)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src12,
            outputText: latinExact(42),
            targetLang: "en"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src12,
            outputText: latinExact(43),
            targetLang: "en"
        ).reason == .lengthRatio)

        // srcLen 12: nil sourceLang with non-Thai source uses the generic +30/3.5x ceiling.
        #expect(TranslationGuardrail.evaluate(
            sourceText: src12,
            outputText: latinExact(42),
            targetLang: "et"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src12,
            outputText: latinExact(43),
            targetLang: "et"
        ).reason == .lengthRatio)
        // Explicit Thai sourceLang uses the Thai->ET ceiling max(4*12, 12+34) == 48.
        #expect(TranslationGuardrail.evaluate(
            sourceText: src12,
            outputText: latinExact(48),
            targetLang: "et",
            sourceLang: .th
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src12,
            outputText: latinExact(49),
            targetLang: "et",
            sourceLang: .th
        ).reason == .lengthRatio)
        // Explicit non-Thai sourceLang keeps the generic +30/3.5x ceiling.
        for lang in [LanguageCode.en, .et] {
            #expect(TranslationGuardrail.evaluate(
                sourceText: src12,
                outputText: latinExact(42),
                targetLang: "et",
                sourceLang: lang
            ).ok)
            #expect(TranslationGuardrail.evaluate(
                sourceText: src12,
                outputText: latinExact(43),
                targetLang: "et",
                sourceLang: lang
            ).reason == .lengthRatio)
        }

        // srcLen 13: medium rules, strict greater-than ratio.
        let src13 = String(repeating: "q", count: 13)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(32),
            targetLang: "en"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(33),
            targetLang: "en"
        ).reason == .lengthRatio)
        // target th medium ceiling 2.2 (28.6 -> 28 accepted, 29 rejected).
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: thaiExact(28),
            targetLang: "th"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: thaiExact(29),
            targetLang: "th"
        ).reason == .lengthRatio)
        // Nil sourceLang with non-Thai source uses the generic 2.5 medium ceiling.
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(32),
            targetLang: "et"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(33),
            targetLang: "et"
        ).reason == .lengthRatio)
        // Explicit Thai source uses Thai->ET medium ceiling 3.0 (39 accepted, 40 rejected).
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(39),
            targetLang: "et",
            sourceLang: .th
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(40),
            targetLang: "et",
            sourceLang: .th
        ).reason == .lengthRatio)
        // Explicit non-Thai source uses 2.5 (32 accepted, 33 rejected).
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(32),
            targetLang: "et",
            sourceLang: .en
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src13,
            outputText: latinExact(33),
            targetLang: "et",
            sourceLang: .en
        ).reason == .lengthRatio)

        // srcLen 40 stays in the medium band; 41 switches to long ceilings.
        let src40 = String(repeating: "q", count: 40)
        let src41 = String(repeating: "q", count: 41)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(100),
            targetLang: "en"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(101),
            targetLang: "en"
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: thaiExact(88),
            targetLang: "th"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: thaiExact(89),
            targetLang: "th"
        ).reason == .lengthRatio)
        // Nil sourceLang with non-Thai source uses generic medium 2.5 (100/101).
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(100),
            targetLang: "et"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(101),
            targetLang: "et"
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(120),
            targetLang: "et",
            sourceLang: .th
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(121),
            targetLang: "et",
            sourceLang: .th
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(100),
            targetLang: "et",
            sourceLang: .en
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src40,
            outputText: latinExact(101),
            targetLang: "et",
            sourceLang: .en
        ).reason == .lengthRatio)

        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(82),
            targetLang: "en"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(83),
            targetLang: "en"
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: thaiExact(73),
            targetLang: "th"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: thaiExact(74),
            targetLang: "th"
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(82),
            targetLang: "et"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(83),
            targetLang: "et"
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(98),
            targetLang: "et",
            sourceLang: .th
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(99),
            targetLang: "et",
            sourceLang: .th
        ).reason == .lengthRatio)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(82),
            targetLang: "et",
            sourceLang: .en
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: src41,
            outputText: latinExact(83),
            targetLang: "et",
            sourceLang: .en
        ).reason == .lengthRatio)
    }

    @Test("Script purity thresholds and source-verbatim Latin stripping")
    func scriptPurityBoundariesAndStripping() {
        let source40 = String(repeating: "q", count: 40)

        // Thai target: >25 scalars and latin share > 0.35. 9/26=0.346 passes, 10/26=0.385 rejects.
        let latin9 = "abcdefghi"
        let latin10 = "abcdefghij"
        #expect(TranslationGuardrail.evaluate(
            sourceText: source40,
            outputText: thaiExact(17) + latin9,
            targetLang: "th"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source40,
            outputText: thaiExact(16) + latin10,
            targetLang: "th"
        ).reason == .scriptPurity)

        // Source-verbatim Latin tokens are stripped before measuring purity.
        let mixed = thaiExact(17) + " " + latin10
        #expect(TranslationGuardrail.evaluate(
            sourceText: String(repeating: "q", count: 10),
            outputText: mixed,
            targetLang: "th"
        ).reason == .scriptPurity)
        #expect(TranslationGuardrail.evaluate(
            sourceText: latin10,
            outputText: mixed,
            targetLang: "th"
        ).ok)

        // en/et targets: Thai share > 0.20. Exact 2/10=0.20 passes, 3/10=0.30 rejects.
        for target in ["en", "et"] {
            // Target et with default sourceLang uses Thai->ET length ceilings.
            let exact = "abcdefgh" + thaiExact(2)
            let over = "abcdefg" + thaiExact(3)
            #expect(TranslationGuardrail.evaluate(
                sourceText: "abcdefghij",
                outputText: exact,
                targetLang: target
            ).ok, "\(target): \(exact)")
            #expect(TranslationGuardrail.evaluate(
                sourceText: "abcdefghij",
                outputText: over,
                targetLang: target
            ).reason == .scriptPurity, "\(target)")
        }

        // <=25 scalar Thai outputs skip the Latin purity check entirely.
        let shortThaiMixed = scalarPrefix(thaiExact(9), 9) + "abcdefghijklmnop"
        #expect(shortThaiMixed.unicodeScalars.count == 25)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source40,
            outputText: shortThaiMixed,
            targetLang: "th"
        ).ok)
    }

    @Test("Parenthetical and dash gloss boundaries and source bypasses")
    func glossBoundariesAndBypasses() {
        let source = "abcdefghijklmnopqrst"
        // 3/9 = 0.333 rejects; 3/10 = 0.3 exactly passes.
        #expect(TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "Hello!(a)",
            targetLang: "en"
        ).reason == .parentheticalGloss)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "Hello!!(a)",
            targetLang: "en"
        ).ok)

        // Source containing "(" bypasses the parenthetical gloss check.
        let parenSource = "Hello (a) world"
        #expect(TranslationGuardrail.evaluate(
            sourceText: parenSource,
            outputText: "Hi (abc)",
            targetLang: "en"
        ).ok)

        // Dash trailing length 2/6 = 0.333 rejects; 3/10 = 0.3 exactly passes.
        #expect(TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "abcd—x",
            targetLang: "en"
        ).reason == .parentheticalGloss)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source,
            outputText: "abcdefg—xy",
            targetLang: "en"
        ).ok)

        // Source containing any dash marker bypasses the dash gloss check.
        for dashSource in ["Hello - world", "Hello—world", "Hello–world"] {
            #expect(TranslationGuardrail.evaluate(
                sourceText: dashSource,
                outputText: "abcd—x",
                targetLang: "en"
            ).ok, "\(dashSource)")
        }
        // Colon-style parenthetical inside source still bypasses the dash check only
        // when a dash marker itself is present.
        #expect(TranslationGuardrail.evaluate(
            sourceText: "Hello (world)",
            outputText: "abcd—x",
            targetLang: "en"
        ).reason == .parentheticalGloss)
    }

    @Test("Literal-question allowances and length thresholds for en, th, and et meta phrases")
    func literalQuestionThresholds() {
        // English: requires source language question, trailing ?, and matched phrase absent from source.
        let thaiQuestionSource = "คำนี้หมายความว่าอะไร"
        #expect(TranslationGuardrail.evaluate(
            sourceText: thaiQuestionSource,
            outputText: "What is the nuance?",
            targetLang: "en"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: thaiQuestionSource,
            outputText: "What is the nuance.",
            targetLang: "en"
        ).reason == .metaCommentary)
        #expect(TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "What is the nuance?",
            targetLang: "en"
        ).reason == .metaCommentary)

        // Thai: source length 33 gives shortEnough = max(Int(33*1.8), 60) = 60.
        let thaiMetaSourcePrefix = "คำนี้หมายความว่าอะไร"
        var thaiSource33 = thaiMetaSourcePrefix
        thaiSource33 += thaiExact(33 - thaiSource33.unicodeScalars.count)
        #expect(thaiSource33.unicodeScalars.count == 33)

        func thaiMetaOutput(_ length: Int) -> String {
            let meta = "คำลงท้าย"
            let ending = "อะไร?"
            let filler = length - meta.unicodeScalars.count - ending.unicodeScalars.count
            return meta + thaiExact(filler) + ending
        }
        let output60 = thaiMetaOutput(60)
        let output61 = thaiMetaOutput(61)
        #expect(output60.unicodeScalars.count == 60)
        #expect(output61.unicodeScalars.count == 61)
        #expect(TranslationGuardrail.evaluate(
            sourceText: thaiSource33,
            outputText: output60,
            targetLang: "th"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: thaiSource33,
            outputText: output61,
            targetLang: "th"
        ).reason == .metaCommentary)

        // Two distinct Thai meta phrases reject even when the output is a question.
        let twoThaiMeta = "คำลงท้ายและความหมายแฝงอะไร?"
        #expect(TranslationGuardrail.evaluate(
            sourceText: thaiSource33,
            outputText: twoThaiMeta,
            targetLang: "th"
        ).reason == .metaCommentary)
        // Non-question rejection.
        #expect(TranslationGuardrail.evaluate(
            sourceText: thaiSource33,
            outputText: "คำลงท้ายนี้ชัดเจน",
            targetLang: "th"
        ).reason == .metaCommentary)

        // Estonian: source length 40 gives shortEnough = max(Int(40*2.5), 80) = 100.
        let etSource40 = "what is the meaning of this word or nots"
        #expect(etSource40.unicodeScalars.count == 40)
        let etMeta = "See sõna tähendab"
        func etMetaOutput(_ length: Int) -> String {
            let ending = "?"
            let fillerCount = length - etMeta.unicodeScalars.count - ending.unicodeScalars.count
            return etMeta + latinExact(fillerCount) + ending
        }
        let et100 = etMetaOutput(100)
        let et101 = etMetaOutput(101)
        #expect(et100.unicodeScalars.count == 100)
        #expect(et101.unicodeScalars.count == 101)
        #expect(TranslationGuardrail.evaluate(
            sourceText: etSource40,
            outputText: et100,
            targetLang: "et",
            sourceLang: .th
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: etSource40,
            outputText: et101,
            targetLang: "et",
            sourceLang: .th
        ).reason == .metaCommentary)

        // Two Estonian meta phrases reject; no trailing question rejects too.
        #expect(TranslationGuardrail.evaluate(
            sourceText: etSource40,
            outputText: "See sõna tähendab tere ja see väljend tähendab tere?",
            targetLang: "et"
        ).reason == .metaCommentary)
        #expect(TranslationGuardrail.evaluate(
            sourceText: etSource40,
            outputText: "See sõna tähendab tere.",
            targetLang: "et"
        ).reason == .metaCommentary)
    }

    @Test("Compression thresholds require >80 bytes and use 2.4 (en/et) vs 3.3 (th) ceilings")
    func compressionThresholdBoundaries() {
        // Use distinct tokens sharing a long prefix so compression is exercised without
        // tripping the 1..8-word n-gram repetition guard.
        let tokenPrefix = "abcdefghijklmnopqr" // 18 scalars
        func fourTokens(lastSuffix: String) -> String {
            [
                tokenPrefix + "0",
                tokenPrefix + "1",
                tokenPrefix + "2",
                tokenPrefix + "3" + lastSuffix,
            ].joined(separator: " ")
        }
        let base79 = fourTokens(lastSuffix: "")
        let base80 = fourTokens(lastSuffix: "z")
        let base81 = fourTokens(lastSuffix: "zz")
        let base179 = (0..<9).map { tokenPrefix + String($0) }.joined(separator: " ")
        #expect(base79.unicodeScalars.count == 79)
        #expect(base80.unicodeScalars.count == 80)
        #expect(base81.unicodeScalars.count == 81)
        #expect(base179.unicodeScalars.count == 179)
        let source100 = String(repeating: "q", count: 100)

        // <=80 UTF-8 bytes skip the compression check.
        #expect(TranslationGuardrail.evaluate(
            sourceText: source100,
            outputText: base79,
            targetLang: "en"
        ).ok)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source100,
            outputText: base80,
            targetLang: "en"
        ).ok)
        // >80 bytes runs compression; 81 bytes stays under the 2.4 ceiling here.
        #expect(TranslationGuardrail.evaluate(
            sourceText: source100,
            outputText: base81,
            targetLang: "en"
        ).ok)
        // 179 bytes compresses past the 2.4 ceiling and rejects.
        #expect(TranslationGuardrail.evaluate(
            sourceText: source100,
            outputText: base179,
            targetLang: "en"
        ).reason == .repetitionLoop)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source100,
            outputText: base179,
            targetLang: "et"
        ).reason == .repetitionLoop)

        // Thai ceiling 3.3: slash separators avoid the repeated Thai run guard
        // and leave a single whitespace token so only compression can flag the loop.
        let thaiToken = "กขคงจฉชซ" // 8 scalars = 24 UTF-8 bytes
        let source140 = thaiExact(140)
        let fiveRepeats = Array(repeating: thaiToken, count: 5).joined(separator: "/")
        let tenRepeats = Array(repeating: thaiToken, count: 10).joined(separator: "/")
        #expect(fiveRepeats.utf8.count == 5 * 24 + 4)
        #expect(tenRepeats.utf8.count == 10 * 24 + 9)
        #expect(TranslationGuardrail.evaluate(
            sourceText: source140,
            outputText: fiveRepeats,
            targetLang: "th"
        ).ok)
        let compressed = TranslationGuardrail.evaluate(
            sourceText: source140,
            outputText: tenRepeats,
            targetLang: "th"
        )
        #expect(compressed.reason == .repetitionLoop, "\(compressed)")
    }
}
