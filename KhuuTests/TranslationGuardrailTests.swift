import KhuuCore
import XCTest
@testable import Khuu

final class TranslationGuardrailTests: XCTestCase {
    func testPassesCalibratedLegitimateEnThPairs() {
        let cases: [(String, String, LanguageCode)] = [
            ("Hi", "สวัสดีครับ", .th),
            ("Yes.", "ใช่ครับ", .th),
            ("No.", "ไม่ครับ", .th),
            ("Thank you so much", "ขอบคุณมากเลยนะครับ", .th),
            ("Never mind, it's totally fine", "ไม่เป็นไร ไม่มีปัญหาเลยนะ", .th),
            ("Where is the nearest pharmacy?", "ร้านขายยาที่ใกล้ที่สุดอยู่ที่ไหน", .th),
            ("I am allergic to peanuts and shellfish.", "ฉันแพ้ถั่วลิสงและอาหารทะเลมีเปลือก", .th),
            ("Please take me to Suvarnabhumi Airport at 7:30.", "ช่วยพาไปสนามบินสุวรรณภูมิตอนเจ็ดโมงครึ่งด้วยครับ", .th),
            ("Can you pay 500 baht for me?", "ช่วยจ่าย 500 บาทให้หน่อยได้ไหม", .th),
            ("I would like to order pad thai and a glass of water, please.", "ขอสั่งผัดไทยกับน้ำเปล่าหนึ่งแก้วครับ", .th),
            ("สวัสดีครับ", "Hello.", .en),
            ("ไม่เป็นไร", "No problem.", .en),
            ("ขอบคุณมากนะคะ", "Thank you so much.", .en),
            ("ฉันแพ้ถั่วลิสง", "I am allergic to peanuts.", .en),
            ("ช่วยพาไปสนามบินสุวรรณภูมิหน่อยได้ไหมคะ", "Could you please take me to Suvarnabhumi Airport?", .en),
            ("เจอกันที่ Starbucks สาขาสยามตอนทุ่มหนึ่งนะ", "See you at Starbucks Siam branch at 7 PM.", .en),
        ]

        for (source, output, target) in cases {
            let result = TranslationGuardrail.evaluate(sourceText: source, outputText: output, targetLang: target)
            XCTAssertTrue(result.ok, "Expected pass for \(source) -> \(output): \(result)")
        }
    }

    func testRejectsAllThreeNuanceHallucinationPatterns() {
        let cases: [(String, String, LanguageCode)] = [
            (
                "Never mind, it's totally fine",
                "ไม่เป็นไร ไม่มีปัญหาเลยนะ — This phrase carries a warm, reassuring Thai nuance that softens the refusal.",
                .th
            ),
            (
                "Thank you so much",
                "ขอบคุณมากครับ (Note: ครับ is a polite particle used by male speakers in Thai.)",
                .th
            ),
            (
                "Okay",
                "โอเคนะ ความหมายแฝงคือความสุภาพและช่วยเน้นความหมายของคำลงท้ายในภาษาไทย ฟังดูสุภาพและหมายเหตุว่าคำนี้ใช้ในบริบทที่เป็นกันเอง",
                .th
            ),
        ]

        for (source, output, target) in cases {
            let result = TranslationGuardrail.evaluate(sourceText: source, outputText: output, targetLang: target)
            XCTAssertFalse(result.ok, "Expected reject for \(output)")
            XCTAssertNotNil(result.reason)
        }
    }

    func testRejectsChatbotRefusalsPureThaiMetaCommentaryScriptContaminationAndLoops() {
        let rejected: [(String, String, LanguageCode)] = [
            ("Hello", "As an AI, I would be happy to translate this for you: สวัสดีครับ", .th),
            ("Hello", "Here is the translation: สวัสดี", .th),
            ("What does mai pen rai mean?", "\"Mai pen rai\" literally means \"it's nothing\" in Thai.", .en),
            ("Okay", "ได้เลยนะ — คำลงท้ายนี้ช่วยเน้นความหมายและฟังดูสุภาพมากในภาษาไทย", .th),
            ("Please tell them we will arrive at the hotel around eight tonight.", "กรุณาบอกพวกเขาว่าเราจะไปถึงโรงแรมประมาณสองทุ่มคืนนี้ Please note this is a very good Thai nuance phrase that sounds natural and polite to native speakers.", .th),
            ("Hello, how are you doing today?", "Hello สวัสดีครับ how are you doing today?", .en),
            ("Say hello to them for me please.", "ฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดีฝากสวัสดี", .th),
            ("Please repeat after me carefully.", "please repeat after me please repeat after me please repeat after me please repeat after me", .th),
        ]

        for (source, output, target) in rejected {
            let result = TranslationGuardrail.evaluate(sourceText: source, outputText: output, targetLang: target)
            XCTAssertFalse(result.ok, "Expected reject for \(output)")
        }
    }

    func testAllowsSourceBrandNamesNumbersAndShortReplies() {
        let brand = TranslationGuardrail.evaluate(
            sourceText: "Meet me at Starbucks Siam at 7:30 and bring 500 baht please.",
            outputText: "เจอกันที่ Starbucks Siam ตอน 7:30 นะ ช่วยเอาเงิน 500 บาทมาด้วยครับ",
            targetLang: .th
        )
        XCTAssertTrue(brand.ok)

        let hi = TranslationGuardrail.evaluate(sourceText: "Hi", outputText: "สวัสดีครับ", targetLang: .th)
        XCTAssertTrue(hi.ok)
    }

    func testThaiTokenizerAndLanguageConstraintsHandleUnspacedThai() {
        let tokens = TranslationGuardrail.thaiWordTokens("ฉันชอบกินน้ำแข็งใสมากครับ")
        XCTAssertGreaterThan(tokens.count, 1)
        XCTAssertEqual(TranslationGuardrail.constrainedLanguage(of: "สวัสดีครับ"), .th)
        XCTAssertEqual(TranslationGuardrail.constrainedLanguage(of: "Hello there"), .en)
    }

    func testWordBoundedMetaPatternsAllowNaturalThailandCarriesCulturalAndPoliteQuestions() {
        let legitimate: [(String, String, LanguageCode)] = [
            ("ฉันอาศัยอยู่ในประเทศไทย", "I live in Thailand.", .en),
            ("เขาถือกระเป๋าใบใหญ่", "He carries a big bag.", .en),
            ("เจอกันที่ศูนย์วัฒนธรรมแห่งประเทศไทย", "Meet at the Thailand Cultural Centre.", .en),
            ("สถานีอยู่ที่ไหน", "สถานีอยู่ที่ไหนครับ", .th),
            ("คุณกินข้าวหรือยัง", "คุณกินข้าวหรือยังคะ", .th),
            ("What is the nuance of kreng jai?", "ความหมายแฝงของเกรงใจคืออะไรครับ", .th),
        ]
        for (source, output, target) in legitimate {
            let result = TranslationGuardrail.evaluate(sourceText: source, outputText: output, targetLang: target)
            XCTAssertTrue(result.ok, "Expected pass for \(output): \(result)")
        }
    }

    func testEstonianTargetRejectsThaiScriptLeakAndLongThaiPassesCompressionCeiling() {
        let leak = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "Tere สวัสดี",
            targetLang: .et
        )
        XCTAssertFalse(leak.ok)
        XCTAssertEqual(leak.reason, .scriptPurity)

        let longSource = "Today I woke up very early because I had to take a friend to the airport. After that I stopped to buy coffee at my usual shop before work. At noon I will have lunch with my colleagues at the Thai restaurant across the street. Then in the evening we have plans to see a movie together at the mall near home."
        let naturalThai = "วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้า หลังจากนั้นฉันแวะซื้อกาแฟที่ร้านประจำก่อนไปทำงาน ตอนเที่ยงฉันจะไปกินข้าวกับเพื่อนร่วมงานที่ร้านอาหารไทยใกล้ๆบึก แล้วตอนเย็นเรามีนัดไปดูหนังด้วยกันที่ห้างใกล้บ้าน แต่ถ้าฝนตกหนักเราก็คงต้องเปลี่ยนแผนไปกินข้าวที่บ้านแทน"
        let pass = TranslationGuardrail.evaluate(
            sourceText: longSource,
            outputText: naturalThai,
            targetLang: .th
        )
        XCTAssertTrue(pass.ok, "Natural 4-sentence Thai must pass calibrated zlib ceiling: \(pass)")
    }
}
