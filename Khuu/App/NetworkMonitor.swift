import Foundation
import Network
import Observation

/// Observes device network reachability via `NWPathMonitor` for the global offline toast.
@MainActor
@Observable
public final class NetworkMonitor {
    public private(set) var isConnected: Bool = true
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "ee.personal.khuu.network-monitor")

    public init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = (path.status == .satisfied)
            Task { @MainActor [weak self] in
                self?.isConnected = satisfied
            }
        }
        monitor.start(queue: queue)
    }

    deinit {
        monitor.cancel()
    }
}
