import Foundation
import XCTest
@testable import Khuu

@MainActor
final class NetworkMonitorTests: XCTestCase {
    func testSameKindAndPrimaryInterfaceDoesNotFireInterfaceChanged() {
        let monitor = NetworkMonitor()
        var interfaceChanges: [NetworkInterfaceKind] = []
        monitor.onInterfaceChanged = { interfaceChanges.append($0) }

        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")
        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")

        XCTAssertTrue(interfaceChanges.isEmpty)
    }

    func testKindChangeWifiToCellularFiresInterfaceChanged() {
        let monitor = NetworkMonitor()
        var interfaceChanges: [NetworkInterfaceKind] = []
        monitor.onInterfaceChanged = { interfaceChanges.append($0) }

        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")
        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .cellular, primaryInterfaceName: "pdp_ip0")

        XCTAssertEqual(interfaceChanges, [.cellular])
    }

    func testPrimaryInterfaceNameChangeFiresInterfaceChanged() {
        let monitor = NetworkMonitor()
        var interfaceChanges: [NetworkInterfaceKind] = []
        monitor.onInterfaceChanged = { interfaceChanges.append($0) }

        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")
        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en1")

        XCTAssertEqual(interfaceChanges, [.wifi])
    }

    func testOfflineToOnlineFiresBecameOnlineAndNotInterfaceChanged() {
        let monitor = NetworkMonitor()
        var becameOnlineCount = 0
        var interfaceChanges: [NetworkInterfaceKind] = []
        monitor.onBecameOnline = { becameOnlineCount += 1 }
        monitor.onInterfaceChanged = { interfaceChanges.append($0) }

        monitor.applyPathSnapshotForTesting(satisfied: false, kind: .offline, primaryInterfaceName: "")
        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")

        XCTAssertEqual(becameOnlineCount, 1)
        XCTAssertTrue(interfaceChanges.isEmpty)
    }

    func testForegroundResumeFiresForegroundResumeAndNeverInterfaceChanged() {
        let monitor = NetworkMonitor()
        var becameOnlineCount = 0
        var interfaceChanges: [NetworkInterfaceKind] = []
        var foregroundResumeCount = 0
        monitor.onBecameOnline = { becameOnlineCount += 1 }
        monitor.onInterfaceChanged = { interfaceChanges.append($0) }
        monitor.onForegroundResume = { foregroundResumeCount += 1 }

        monitor.applyPathSnapshotForTesting(satisfied: true, kind: .wifi, primaryInterfaceName: "en0")
        monitor.simulateForegroundResumeForTesting()

        XCTAssertEqual(foregroundResumeCount, 1)
        XCTAssertTrue(interfaceChanges.isEmpty)
        XCTAssertEqual(becameOnlineCount, 0)
    }
}
