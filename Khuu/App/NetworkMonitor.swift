import Foundation
import Network
import Observation

public enum NetworkInterfaceKind: String, Sendable, Equatable {
    case wifi
    case cellular
    case wired
    case other
    case offline
}

/// Observes device network reachability via `NWPathMonitor` for offline UI and instant WebSocket recovery.
@MainActor
@Observable
public final class NetworkMonitor {
    public private(set) var isConnected: Bool = true
    public private(set) var interfaceKind: NetworkInterfaceKind = .wifi
    public private(set) var isExpensive: Bool = false
    public private(set) var isConstrained: Bool = false

    public var isOnline: Bool { isConnected }
    public var onBecameOnline: (() -> Void)?
    public var onInterfaceChanged: ((NetworkInterfaceKind) -> Void)?

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "ee.personal.khuu.network-monitor")
    private var hasReceivedInitialPath = false

    public init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = (path.status == .satisfied)
            let kind: NetworkInterfaceKind
            if !satisfied {
                kind = .offline
            } else if path.usesInterfaceType(.wifi) {
                kind = .wifi
            } else if path.usesInterfaceType(.cellular) {
                kind = .cellular
            } else if path.usesInterfaceType(.wiredEthernet) {
                kind = .wired
            } else {
                kind = .other
            }
            let expensive = path.isExpensive
            let constrained = path.isConstrained

            Task { @MainActor [weak self] in
                guard let self else { return }
                let wasConnected = self.isConnected
                let prevKind = self.interfaceKind
                let isFirstPath = !self.hasReceivedInitialPath
                self.hasReceivedInitialPath = true
                self.isConnected = satisfied
                self.interfaceKind = kind
                self.isExpensive = expensive
                self.isConstrained = constrained

                // Establish baseline on first NWPathMonitor delivery without firing a spurious reconnect storm.
                guard !isFirstPath else { return }

                if !wasConnected && satisfied {
                    self.onBecameOnline?()
                } else if satisfied && prevKind != kind {
                    self.onInterfaceChanged?(kind)
                }
            }
        }
        monitor.start(queue: queue)
    }

    deinit {
        monitor.cancel()
    }
}
