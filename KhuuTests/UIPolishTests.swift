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
}
