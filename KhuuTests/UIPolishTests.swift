import XCTest
@testable import Khuu

final class UIPolishTests: XCTestCase {
    func testPaneCopyAllLanguagesNonEmpty() {
        for lang in LanguageCode.allCases {
            for partner in PartnerLanguage.allCases {
                let copy = PaneCopy.make(pane: lang, partner: partner)
                XCTAssertFalse(copy.yourTurn.isEmpty)
                XCTAssertFalse(copy.tapToSpeak.isEmpty)
                XCTAssertFalse(copy.readyHeadline.isEmpty)
                XCTAssertFalse(copy.gathering.emptyTitle.isEmpty)
                XCTAssertFalse(copy.liveSettings.title.isEmpty)
                XCTAssertTrue(copy.partnerSpeaking("Alex").contains("Alex"))
                XCTAssertTrue(copy.sessionGlossaryCount(3).contains("3"))
            }
        }
    }

    func testWalkieAndSpineCopyAllLanguages() {
        for lang in LanguageCode.allCases {
            let w = WalkieCopy.make(locale: lang)
            XCTAssertFalse(w.pairingTitle.isEmpty)
            XCTAssertFalse(w.roomNotFoundError.isEmpty)
            XCTAssertTrue(w.rejoinSavedBtn("KH7M4P").contains("KH7M4P"))

            let s = SpineCopy.make(
                mainLang: lang,
                tone: .couple,
                engineSummary: "Gemini 4",
                isAutoLiveActive: false,
                isLiveMuted: false,
                voiceEnabled: true,
                isSideBySide: false
            )
            XCTAssertFalse(s.autoLiveIdle.isEmpty)
            XCTAssertFalse(s.tonePrimary.isEmpty)
        }
    }

    @MainActor
    func testToastCenterUpsertAndEviction() {
        let center = ToastCenter()
        center.show(.init(id: "p", message: "Offline", tone: .warning, placement: .bottom, persistent: true))
        center.show(.init(id: "a", message: "One", tone: .info, placement: .bottom))
        center.show(.init(id: "b", message: "Two", tone: .info, placement: .bottom))
        center.show(.init(id: "c", message: "Three", tone: .info, placement: .bottom))

        // Max 3 per placement; persistent "p" should survive and "a" should be evicted
        let ids = center.items.map(\.id)
        XCTAssertEqual(ids.count, 3)
        XCTAssertTrue(ids.contains("p"))
        XCTAssertFalse(ids.contains("a"))
        XCTAssertTrue(ids.contains("c"))

        // Upsert updates in place without increasing count
        center.show(.init(id: "b", message: "Two Updated", tone: .success, placement: .bottom))
        XCTAssertEqual(center.items.count, 3)
        XCTAssertEqual(center.items.first(where: { $0.id == "b" })?.message, "Two Updated")
    }

    func testAppearancePrefMigrationFromLegacyDarkMode() throws {
        let darkJson = #"{"darkMode":true}"#.data(using: .utf8)!
        let darkDecoded = try JSONDecoder().decode(UserSettings.self, from: darkJson)
        XCTAssertEqual(darkDecoded.appearance, .dark)

        let offJson = #"{"darkMode":false}"#.data(using: .utf8)!
        let offDecoded = try JSONDecoder().decode(UserSettings.self, from: offJson)
        XCTAssertEqual(offDecoded.appearance, .system)

        let lightJson = #"{"appearance":"light"}"#.data(using: .utf8)!
        let lightDecoded = try JSONDecoder().decode(UserSettings.self, from: lightJson)
        XCTAssertEqual(lightDecoded.appearance, .light)
    }

    func testQRScannerExtractRoomCode() {
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "KH7M4P"), "KH7M4P")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?mode=walkie&room=ab12cd"), "AB12CD")
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://example.com/not-a-room"))
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "TOO_LONG_CODE"))
    }

    func testDevSettingCatalogModifiedCount() {
        let client = ClientDevConfig()
        var server = ServerDevConfig()
        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 0)
        server.sonioxRegion = "eu"
        XCTAssertEqual(DevSettingCatalog.modifiedCount(client: client, server: server), 1)
    }

    // MARK: - Face-to-Face pane header / turn stage regressions

    private func turn(source: LanguageCode, target: LanguageCode, original: String, translated: String, phonetic: String = "") -> ConversationTurn {
        ConversationTurn(
            speaker: source,
            sourceLang: source,
            targetLang: target,
            originalText: original,
            translatedText: translated,
            phonetic: phonetic
        )
    }

    func testStepperPositionLabelIsSingleUnbreakableToken() {
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 0, selectedIndexFromEnd: 0), "")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 1, selectedIndexFromEnd: 0), "1/1")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 24, selectedIndexFromEnd: 12), "12/24")
        // Out-of-range offsets clamp instead of producing 0/N or negative positions.
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 5, selectedIndexFromEnd: 99), "1/5")
        XCTAssertEqual(PartnerStatusActionsView.positionLabel(turnCount: 5, selectedIndexFromEnd: -3), "5/5")
        XCTAssertFalse(PartnerStatusActionsView.positionLabel(turnCount: 24, selectedIndexFromEnd: 0).contains(" "))
    }

    func testPaneTurnTextThaiUtteranceAppearsInBothPanesWithPhoneticOnPartnerPane() {
        let t = turn(source: .th, target: .en, original: "สวัสดีนะ", translated: "Hello", phonetic: "sà-wàt-dee ná")

        let thai = PaneTurnText.resolve(turn: t, lang: .th, showPhonetics: true)
        XCTAssertFalse(thai.isIncoming)
        XCTAssertEqual(thai.primary, "สวัสดีนะ")
        XCTAssertEqual(thai.secondary, "Hello")
        XCTAssertEqual(thai.phonetic, "", "Romanisation is a reading aid for the non-Thai pane only (web parity)")

        let en = PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: true)
        XCTAssertTrue(en.isIncoming)
        XCTAssertEqual(en.primary, "Hello")
        XCTAssertEqual(en.secondary, "สวัสดีนะ")
        XCTAssertEqual(en.phonetic, "sà-wàt-dee ná")
    }

    func testPaneTurnTextPhoneticSurvivesLiveToIdleAndRespectsSetting() {
        // Live commit creates the turn with an empty phonetic; background enrichment fills it later.
        var t = turn(source: .th, target: .en, original: "สวัสดีนะ", translated: "Hello")
        XCTAssertEqual(PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: true).phonetic, "")
        t.phonetic = "  sà-wàt-dee ná \n"
        // Idle review reads the stored turn, so the enriched value is shown (trimmed).
        XCTAssertEqual(PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: true).phonetic, "sà-wàt-dee ná")
        XCTAssertEqual(PaneTurnText.resolve(turn: t, lang: .en, showPhonetics: false).phonetic, "")
    }

    func testPaneTurnTextTreatsAnyNonThaiTargetAsPartnerPane() {
        // Turn translated to English, but the user has since flipped the partner pane to Estonian.
        let t = turn(source: .th, target: .en, original: "ขอบคุณ", translated: "Thanks", phonetic: "kɔ̀ɔp-kun")
        let et = PaneTurnText.resolve(turn: t, lang: .et, showPhonetics: true)
        XCTAssertTrue(et.isIncoming)
        XCTAssertEqual(et.primary, "Thanks")
        XCTAssertEqual(et.phonetic, "kɔ̀ɔp-kun")

        let speaker = turn(source: .en, target: .th, original: "Thank you", translated: "ขอบคุณ")
        XCTAssertFalse(PaneTurnText.resolve(turn: speaker, lang: .et, showPhonetics: true).isIncoming)
        XCTAssertTrue(PaneTurnText.resolve(turn: speaker, lang: .th, showPhonetics: true).isIncoming)
    }

    func testLiveTurnLanguageResolverAssignsListenerAndSpeakerPanes() {
        // Stream has not labelled the turn yet: Thai speech with an English translation arriving.
        let unlabeled = LiveTurnSnapshot(turnId: 1, input: "สวัสดีนะ", output: "Hello")
        let r = LiveTurnLanguageResolver.resolve(unlabeled, partnerLang: .en)
        XCTAssertEqual(r.sourceLang, .th)
        XCTAssertEqual(r.targetLang, .en, "English pane must be the listener and show the output, not Thai input")

        let en = LiveTurnLanguageResolver.resolve(LiveTurnSnapshot(turnId: 2, input: "Hello there"), partnerLang: .en)
        XCTAssertEqual(en.sourceLang, .en)
        XCTAssertEqual(en.targetLang, .th)

        let outputOnly = LiveTurnLanguageResolver.resolve(LiveTurnSnapshot(turnId: 3, output: "สวัสดี"), partnerLang: .et)
        XCTAssertEqual(outputOnly.sourceLang, .et)
        XCTAssertEqual(outputOnly.targetLang, .th)

        let manual = LiveTurnLanguageResolver.resolve(LiveTurnSnapshot(turnId: 4, input: "สวัสดี"), partnerLang: .en, activeManualSpeaker: .en)
        XCTAssertEqual(manual.sourceLang, .en)
    }
}
