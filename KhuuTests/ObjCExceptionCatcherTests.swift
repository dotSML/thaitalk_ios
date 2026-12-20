import Foundation
import XCTest
@testable import Khuu

private enum ObjCExceptionTestError: Error, Equatable {
    case sentinel
}

/// Non-Sendable reference type mutated inside a non-escaping `KhuuObjCException.perform`
/// closure to verify `NS_NOESCAPE` under Swift 6 strict concurrency.
private final class NonSendableCounter {
    var count = 0
}

/// Thread-safe result box for bridging background-queue outcomes back to the async test.
private final class TestResultBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T?

    func store(_ newValue: T) {
        lock.lock()
        value = newValue
        lock.unlock()
    }

    func load() -> T? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

final class ObjCExceptionCatcherTests: XCTestCase {
    func testObjCExceptionCatcherConvertsNSExceptionToNSError() {
        let exceptionName = "com.apple.coreaudio.avfaudio"
        let reason = "required condition is false: IsFormatSampleRateAndChannelCountValid(format)"

        XCTAssertThrowsError(
            try KhuuObjCException.perform {
                NSException(
                    name: .init(exceptionName),
                    reason: reason,
                    userInfo: nil
                ).raise()
            }
        ) { error in
            let nsError = error as NSError
            XCTAssertEqual(nsError.domain, exceptionName)
            XCTAssertEqual(nsError.code, -1)
            XCTAssertEqual(nsError.localizedDescription, reason)
            XCTAssertEqual(nsError.userInfo[NSLocalizedDescriptionKey] as? String, reason)
            XCTAssertEqual(nsError.userInfo["KhuuObjCExceptionName"] as? String, exceptionName)
        }
    }

    func testObjCExceptionCatcherPropagatesSwiftErrorsAndReturnValues() throws {
        let intValue = try KhuuObjCException.perform { 42 }
        XCTAssertEqual(intValue, 42)

        let stringValue = try KhuuObjCException.perform { "Khuu" }
        XCTAssertEqual(stringValue, "Khuu")

        let tupleValue = try KhuuObjCException.perform { (count: 3, label: "ok") }
        XCTAssertEqual(tupleValue.count, 3)
        XCTAssertEqual(tupleValue.label, "ok")

        XCTAssertThrowsError(
            try KhuuObjCException.perform { () -> Int in
                throw ObjCExceptionTestError.sentinel
            }
        ) { error in
            XCTAssertEqual(error as? ObjCExceptionTestError, .sentinel)
        }
    }

    func testObjCExceptionCatcherWorksOffMainActorUnderSwift6StrictConcurrency() async {
        let queue = DispatchQueue(label: "ee.personal.khuu.tests.objc-exception-catcher")
        let resultBox = TestResultBox<Result<Int, Error>>()

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async {
                // `NonSendableCounter` is a local non-Sendable variable mutated inside the
                // non-escaping `perform` block; `NS_NOESCAPE` lets Swift 6 accept this.
                var counter = NonSendableCounter()
                let outcome: Result<Int, Error>
                do {
                    let value = try KhuuObjCException.perform {
                        counter = NonSendableCounter()
                        counter.count += 1
                        return counter.count
                    }
                    outcome = .success(value)
                } catch {
                    outcome = .failure(error)
                }
                resultBox.store(outcome)
                continuation.resume()
            }
        }

        switch resultBox.load() {
        case .success(let value):
            XCTAssertEqual(value, 1)
        case .failure(let error):
            XCTFail("Unexpected Swift error: \(error)")
        case .none:
            XCTFail("Background queue did not store a result")
        }
    }
}
