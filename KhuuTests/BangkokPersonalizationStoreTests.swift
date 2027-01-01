import Foundation
import KhuuCore
import XCTest
@testable import Khuu

@MainActor
final class BangkokPersonalizationStoreTests: XCTestCase {
    func testDeletePartnerFailureRestoresOriginalPartnerAndGlossary() async {
        let api = MockBangkokAPI()
        api.partnersList = [BangkokPartnerProfileDTO(id: 1, name: "Ploy", relationship: "lovers")]
        api.glossaryList = [
            BangkokGlossaryTermDTO(id: 10, termEn: "babe", termTh: "ที่รัก", type: "petname", direction: "both", partnerId: 1)
        ]
        let store = BangkokPersonalizationStore(api: api, saveDebounceDuration: .milliseconds(50))
        await store.refreshAll()
        XCTAssertEqual(store.partners.count, 1)
        XCTAssertEqual(store.glossary.count, 1)

        api.deletePartnerError = BangkokAPIError.httpStatus(500, "Server error")
        let deleted = await store.deletePartner(partnerId: 1)
        XCTAssertFalse(deleted)
        XCTAssertEqual(store.partners.map(\.name), ["Ploy"])
        XCTAssertEqual(store.glossary.map(\.termEn), ["babe"])
    }

    func testFlushPartnerSaveCoalescesMultiplePatches() async {
        let api = MockBangkokAPI()
        api.partnersList = [BangkokPartnerProfileDTO(id: 2, name: "Bow", mood: "neutral")]
        let store = BangkokPersonalizationStore(api: api, saveDebounceDuration: .seconds(5))
        await store.loadPartners()

        store.queuePartnerPatch(partnerId: 2, BangkokPartnerPatch(mood: "casual"))
        store.queuePartnerPatch(partnerId: 2, BangkokPartnerPatch(mood: "flirty", context: "dinner"))
        let ok = await store.flushPartnerSave(partnerId: 2)

        XCTAssertTrue(ok)
        XCTAssertEqual(api.updatePartnerCallCount, 1)
        XCTAssertEqual(store.partners.first?.mood, "flirty")
        XCTAssertEqual(store.partners.first?.context, "dinner")
        XCTAssertEqual(store.partnerSaveStatus(for: 2), .saved)
    }
}
