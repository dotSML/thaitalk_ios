import Foundation

/// Portable mutex-backed state container replacing Apple-only `OSAllocatedUnfairLock`
/// so `KhuuCore` builds and tests on Linux without losing Swift 6 `Sendable` safety.
public final class KhuuStateLock<State>: @unchecked Sendable {
    private let lock = NSLock()
    private var state: State

    public init(initialState: State) {
        self.state = initialState
    }

    @discardableResult
    public func withLock<R>(_ body: (inout State) throws -> R) rethrows -> R {
        lock.lock()
        defer { lock.unlock() }
        return try body(&state)
    }
}
