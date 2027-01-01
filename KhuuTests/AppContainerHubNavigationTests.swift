import Foundation
import KhuuCore
import XCTest
@testable import Khuu

@MainActor
final class AppContainerHubNavigationTests: XCTestCase {
    func testColdLaunchStartsOnTranslateHubAndSwitchesCleanly() {
        let container = AppContainer()
        XCTAssertEqual(container.screenMode, .translate)

        container.openLiveMode()
        XCTAssertEqual(container.screenMode, container.conversationVM.settings.gatheringMode ? .gathering : .faceToFace)

        container.openTranslateMode()
        XCTAssertEqual(container.screenMode, .translate)

        container.openWalkieMode(from: .translate)
        XCTAssertEqual(container.screenMode, .walkie)
        XCTAssertEqual(container.walkieReturnDestination, .translate)

        container.returnFromWalkie()
        XCTAssertEqual(container.screenMode, .translate)
    }

    func testWalkieEnteredFromLiveReturnsToLive() {
        let container = AppContainer()
        container.conversationVM.settings.gatheringMode = false
        container.openLiveMode()
        XCTAssertEqual(container.screenMode, .faceToFace)

        container.openWalkieMode(from: .faceToFace)
        XCTAssertEqual(container.screenMode, .walkie)
        XCTAssertEqual(container.walkieReturnDestination, .faceToFace)

        container.returnFromWalkie()
        XCTAssertEqual(container.screenMode, .faceToFace)
    }

    func testTranslateDeepLinkOpensTranslateAndPrefillsText() {
        let container = AppContainer()
        container.openLiveMode()
        let url = URL(string: "khuu://translate?text=Sawadee%20khrap")!
        container.handleDeepLink(url)
        XCTAssertEqual(container.screenMode, .translate)
        XCTAssertEqual(container.bangkokTranslateVM.inputText, "Sawadee khrap")
    }
}
