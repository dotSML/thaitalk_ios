import Foundation
import XCTest
@testable import Khuu

@MainActor
final class IdleTimerControllerTests: XCTestCase {

    private func makeController() -> (IdleTimerController, () -> [Bool]) {
        var applied: [Bool] = []
        let controller = IdleTimerController { value in
            applied.append(value)
        }
        return (controller, { applied })
    }

    func testStartsDisabledAndKeepScreenAwakeDisablesWhileIdleAndDeduplicates() {
        let (controller, applied) = makeController()

        XCTAssertFalse(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [])

        controller.setKeepScreenAwake(true)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true])

        controller.setKeepScreenAwake(true)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true], "Repeated identical state must not re-apply")
    }

    func testEndingConversationOrWalkieDoesNotReenableWhileKeepScreenAwake() {
        let (controller, applied) = makeController()
        controller.setKeepScreenAwake(true)
        XCTAssertEqual(applied(), [true])

        controller.setConversationActive(true)
        XCTAssertEqual(applied(), [true])
        controller.setConversationActive(false)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true], "Ending conversation must not sleep with keepScreenAwake on")

        controller.setWalkieRecording(true)
        XCTAssertEqual(applied(), [true])
        controller.setWalkieRecording(false)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true], "Ending Walkie must not sleep with keepScreenAwake on")
    }

    func testActivityCoordinatesWithKeepScreenAwakeOff() {
        let (controller, applied) = makeController()
        controller.setKeepScreenAwake(false)

        controller.setConversationActive(true)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true])

        controller.setWalkieRecording(true)
        XCTAssertEqual(applied(), [true])

        controller.setConversationActive(false)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true], "Walkie still active keeps screen awake")

        controller.setWalkieRecording(false)
        XCTAssertFalse(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false])

        controller.setWalkieRecording(true)
        XCTAssertEqual(applied(), [true, false, true])
        controller.setConversationActive(true)
        XCTAssertEqual(applied(), [true, false, true])
        controller.setWalkieRecording(false)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false, true], "Conversation still active keeps screen awake")
        controller.setConversationActive(false)
        XCTAssertFalse(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false, true, false])
    }

    func testBackgroundAlwaysForcesFalseAndForegroundRestoresTrue() {
        let (controller, applied) = makeController()
        controller.setKeepScreenAwake(true)
        controller.setConversationActive(true)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true])

        controller.setSceneActive(false)
        XCTAssertFalse(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false])

        // State changes while backgrounded must not re-enable the idle timer.
        controller.setWalkieRecording(true)
        XCTAssertFalse(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false])

        controller.setSceneActive(true)
        XCTAssertTrue(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false, true])

        controller.setWalkieRecording(false)
        controller.setKeepScreenAwake(false)
        controller.setConversationActive(false)
        XCTAssertFalse(controller.isIdleTimerDisabled)
        XCTAssertEqual(applied(), [true, false, true, false])
    }
}
