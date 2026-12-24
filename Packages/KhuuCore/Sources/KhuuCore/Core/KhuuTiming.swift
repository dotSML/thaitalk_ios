import Foundation

/// Small timing facade that centralizes clock reads while keeping the package's
/// existing `Double` millisecond public API intact.
///
/// Reducer arithmetic intentionally stays in floating-point milliseconds to preserve
/// exact parity with the reference behavior; `Duration` conversions are only used
/// where callers opt into them.
enum KhuuTiming {
    private static let millisecondsPerSecond = 1000.0
    private static let attosecondsPerMillisecond = 1_000_000_000_000_000.0

    static var monotonicNowMs: Double {
        ProcessInfo.processInfo.systemUptime * millisecondsPerSecond
    }

    static var wallClockNowMs: Double {
        Date().timeIntervalSince1970 * millisecondsPerSecond
    }

    static func milliseconds(from duration: Duration) -> Double {
        let components = duration.components
        return Double(components.seconds) * millisecondsPerSecond
            + Double(components.attoseconds) / attosecondsPerMillisecond
    }
}
