import Foundation

/// Small timing facade that centralizes clock reads while keeping the package's
/// existing `Double` millisecond public API intact.
///
/// Reducer arithmetic intentionally stays in floating-point milliseconds to preserve
/// exact parity with the reference behavior; `Duration` conversions are only used
/// where callers opt into them.
enum KhuuTiming {
    static var monotonicNowMs: Double {
        ProcessInfo.processInfo.systemUptime * 1000
    }

    static var wallClockNowMs: Double {
        Date().timeIntervalSince1970 * 1000
    }

    static func milliseconds(from duration: Duration) -> Double {
        let components = duration.components
        return Double(components.seconds) * 1000.0
            + Double(components.attoseconds) / 1_000_000_000_000_000.0
    }
}
