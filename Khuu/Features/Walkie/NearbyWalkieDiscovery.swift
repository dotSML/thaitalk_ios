import Foundation
import MultipeerConnectivity
import Observation
import UIKit

public struct DiscoveredWalkieRoom: Identifiable, Sendable, Equatable {
    public var id: String { "\(roomCode)-\(peerDisplayName)" }
    public let roomCode: String
    public let roomName: String
    public let hostName: String
    public let peerDisplayName: String
}

/// Zero-login local peer-to-peer Walkie room discovery using MultipeerConnectivity (BLE / Wi-Fi).
/// Advertising happens on the Share sheet; browsing happens on the Pairing screen for 1-tap room join.
@MainActor
@Observable
public final class NearbyWalkieDiscovery: NSObject {
    public static let serviceType = "khuu-walkie"

    public private(set) var discoveredRooms: [DiscoveredWalkieRoom] = []
    public private(set) var isAdvertising: Bool = false
    public private(set) var isBrowsing: Bool = false

    private let myPeerID: MCPeerID
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?
    private var roomsByPeerName: [String: DiscoveredWalkieRoom] = [:]

    public override init() {
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.myPeerID = MCPeerID(displayName: name.isEmpty ? "Khuu iPhone" : String(name.prefix(40)))
        super.init()
    }

    public func startAdvertising(roomCode: String, roomName: String, hostName: String) {
        stopAdvertising()
        let cleanCode = roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard cleanCode.count == 6 else { return }

        var info: [String: String] = ["code": cleanCode]
        let cleanRoom = String(roomName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(48))
        let cleanHost = String(hostName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32))
        if !cleanRoom.isEmpty { info["name"] = cleanRoom }
        if !cleanHost.isEmpty { info["host"] = cleanHost }

        let adv = MCNearbyServiceAdvertiser(peer: myPeerID, discoveryInfo: info, serviceType: Self.serviceType)
        adv.delegate = self
        adv.startAdvertisingPeer()
        advertiser = adv
        isAdvertising = true
    }

    public func stopAdvertising() {
        advertiser?.stopAdvertisingPeer()
        advertiser?.delegate = nil
        advertiser = nil
        isAdvertising = false
    }

    public func startBrowsing() {
        stopBrowsing()
        roomsByPeerName.removeAll()
        discoveredRooms = []

        let br = MCNearbyServiceBrowser(peer: myPeerID, serviceType: Self.serviceType)
        br.delegate = self
        br.startBrowsingForPeers()
        browser = br
        isBrowsing = true
    }

    public func stopBrowsing() {
        browser?.stopBrowsingForPeers()
        browser?.delegate = nil
        browser = nil
        roomsByPeerName.removeAll()
        discoveredRooms = []
        isBrowsing = false
    }
}

extension NearbyWalkieDiscovery: MCNearbyServiceAdvertiserDelegate {
    public nonisolated func advertiser(
        _ advertiser: MCNearbyServiceAdvertiser,
        didReceiveInvitationFromPeer peerID: MCPeerID,
        withContext context: Data?,
        invitationHandler: @escaping (Bool, MCSession?) -> Void
    ) {
        // Discovery-only: actual room sync runs over the Khuu backend WebSocket.
        invitationHandler(false, nil)
    }

    public nonisolated func advertiser(
        _ advertiser: MCNearbyServiceAdvertiser,
        didNotStartAdvertisingPeer error: Error
    ) {
        Task { @MainActor [weak self] in
            self?.isAdvertising = false
        }
    }
}

extension NearbyWalkieDiscovery: MCNearbyServiceBrowserDelegate {
    public nonisolated func browser(
        _ browser: MCNearbyServiceBrowser,
        foundPeer peerID: MCPeerID,
        withDiscoveryInfo info: [String: String]?
    ) {
        guard let rawCode = info?["code"]?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
              rawCode.count == 6 else {
            return
        }
        let roomName = info?["name"] ?? ""
        let hostName = info?["host"] ?? peerID.displayName
        let peerName = peerID.displayName

        Task { @MainActor [weak self] in
            guard let self else { return }
            self.roomsByPeerName[peerName] = DiscoveredWalkieRoom(
                roomCode: rawCode,
                roomName: roomName,
                hostName: hostName,
                peerDisplayName: peerName
            )
            self.discoveredRooms = Array(self.roomsByPeerName.values).sorted { $0.roomCode < $1.roomCode }
        }
    }

    public nonisolated func browser(
        _ browser: MCNearbyServiceBrowser,
        lostPeer peerID: MCPeerID
    ) {
        let peerName = peerID.displayName
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.roomsByPeerName.removeValue(forKey: peerName)
            self.discoveredRooms = Array(self.roomsByPeerName.values).sorted { $0.roomCode < $1.roomCode }
        }
    }

    public nonisolated func browser(
        _ browser: MCNearbyServiceBrowser,
        didNotStartBrowsingForPeers error: Error
    ) {
        Task { @MainActor [weak self] in
            self?.isBrowsing = false
        }
    }
}
