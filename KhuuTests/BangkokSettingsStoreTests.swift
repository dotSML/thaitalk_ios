import Foundation
import KhuuCore
import XCTest
@testable import Khuu

@MainActor
final class BangkokSettingsStoreTests: XCTestCase {
    func testHydrationFailureBlocksBlindPut() async {
        let api = MockBangkokAPI()
        api.fetchSettingsError = BangkokAPIError.httpStatus(503, "Offline")
        let defaults = UserDefaults(suiteName: "bangkok-settings-tests-\(UUID().uuidString)")!
        let store = BangkokSettingsStore(api: api, defaults: defaults)

        await store.refreshAuthAndSettings()
        XCTAssertEqual(store.hydrationState, .failed)
        XCTAssertTrue(store.persistenceWarning)

        store.update { $0.mood = "formal" }
        await store.flushPendingSave()
        XCTAssertEqual(api.updateSettingsCallCount, 0)
    }

    func testHydratedSavePreservesUnknownWebKeys() async {
        let api = MockBangkokAPI()
        api.settingsPayload = [
            "locale": .string("en"),
            "talkRoomName": .string("secret-garden"),
            "liveTranslationProvider": .string("realtime"),
        ]
        let defaults = UserDefaults(suiteName: "bangkok-settings-tests-\(UUID().uuidString)")!
        let store = BangkokSettingsStore(api: api, defaults: defaults)

        await store.refreshAuthAndSettings()
        XCTAssertEqual(store.hydrationState, .loaded)
        XCTAssertTrue(store.isAdmin)

        store.setDirection(.thToEn)
        await store.flushPendingSave()
        XCTAssertEqual(api.updateSettingsCallCount, 1)
        XCTAssertEqual(api.lastUpdatedSettings?["talkRoomName"], .string("secret-garden"))
        XCTAssertEqual(api.lastUpdatedSettings?["liveTranslationProvider"], .string("realtime"))
        XCTAssertEqual(api.lastUpdatedSettings?["direction"], .string("th-en"))
    }
}
