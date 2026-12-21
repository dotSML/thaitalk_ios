import Synchronization

/// Portable mutex-backed state container replacing Apple-only `OSAllocatedUnfairLock`
/// with `Synchronization.Mutex`, so `KhuuCore` builds and tests on Linux without losing
/// Swift 6 `Sendable` safety.
///
/// The state lives inside an internal reference box owned by the non-copyable `Mutex`.
/// `StateBox` is `@unchecked Sendable` because every access to its value happens while
/// the mutex is held; the box itself never escapes `withLock`.
public final class KhuuStateLock<State>: Sendable {
    private final class StateBox: @unchecked Sendable {
        var value: State

        init(_ value: State) {
            self.value = value
        }
    }

    private let mutex: Mutex<StateBox>

    public init(initialState: State) {
        self.mutex = Mutex(StateBox(initialState))
    }

    @discardableResult
    public func withLock<R>(_ body: (inout State) throws -> R) rethrows -> R {
        try mutex.withLock { box in
            try body(&box.value)
        }
    }
}
