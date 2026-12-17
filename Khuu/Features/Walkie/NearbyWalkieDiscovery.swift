import KhuuCore
import Foundation
import MultipeerConnectivity
import Observation
import os

public struct DiscoveredWalkieRoom: Identifiable, Sendable, Equatable {
    public var id: String { "\(roomCode)-\(peerKey)" }
    public let roomCode: String
    public let roomName: String
    public let hostName: String
    public let peerDisplayName: String
    public let peerKey: String

    public init(
        roomCode: String,
        roomName: String,
        hostName: String,
        peerDisplayName: String,
        peerKey: String? = nil
    ) {
        self.roomCode = roomCode
        self.roomName = roomName
        self.hostName = hostName
        self.peerDisplayName = peerDisplayName
        self.peerKey = peerKey ?? peerDisplayName
    }
}

private final class NearbyTeardownBox: @unchecked Sendable {
    private struct State {
        var advertiser: MCNearbyServiceAdvertiser?
        var browser: MCNearbyServiceBrowser?
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    func setAdvertiser(_ advertiser: MCNearbyServiceAdvertiser?) {
        let old = lock.withLockUnchecked { state -> MCNearbyServiceAdvertiser? in
            let prev = state.advertiser
            state.advertiser = advertiser
            return prev
        }
        old?.stopAdvertisingPeer()
        old?.delegate = nil
    }

    func setBrowser(_ browser: MCNearbyServiceBrowser?) {
        let old = lock.withLockUnchecked { state -> MCNearbyServiceBrowser? in
            let prev = state.browser
            state.browser = browser
            return prev
        }
        old?.stopBrowsingForPeers()
        old?.delegate = nil
    }

    deinit {
        setAdvertiser(nil)
        setBrowser(nil)
    }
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
    public private(set) var lastError: String? = nil
    public private(set) var localNetworkDenied: Bool = false

    private let myPeerID: MCPeerID
    private let teardownBox = NearbyTeardownBox()
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?
    private var advertiserGeneration: UInt64 = 0
    private var browserGeneration: UInt64 = 0
    private var roomsByPeer: [String: DiscoveredWalkieRoom] = [:]

    // Remember active discovery intent so scenePhase == .active resumes cleanly after background pause.
    private var desiredAdvertising: (roomCode: String, roomName: String, hostName: String)?
    private var desiredBrowsing: Bool = false

    public init(deviceId: String? = nil) {
        let peerName = Self.makeSafePeerDisplayName(deviceId: deviceId ?? UUID().uuidString)
        self.myPeerID = MCPeerID(displayName: peerName)
        super.init()
    }

    /// Generates a unique ASCII peer ID guaranteed to be 1...63 UTF-8 bytes so iOS 16+ devices
    /// never collide on generic `"iPhone"` names or throw `NSInvalidArgumentException` on >63B names.
    nonisolated public static func makeSafePeerDisplayName(deviceId: String) -> String {
        let asciiOnly = deviceId.filter { ch in ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-") }
        let suffix = asciiOnly.isEmpty ? String(UUID().uuidString.prefix(12)) : String(asciiOnly.prefix(48))
        return "khuu-\(suffix)"
    }

    /// Validates strict 6-character ASCII alphanumeric Walkie room codes (`A-Z0-9`).
    nonisolated public static func isValidRoomCode(_ raw: String) -> Bool {
        let upper = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard upper.count == 6 else { return false }
        return upper.allSatisfy { ch in
            ch.isASCII && (ch.isNumber || (ch >= "A" && ch <= "Z"))
        }
    }

    /// Truncates a string on grapheme boundaries to stay strictly within `maxBytes` UTF-8 bytes
    /// (critical for Bonjour TXT discovery records containing 3-byte Thai characters).
    nonisolated public static func truncateUTF8(_ value: String, maxBytes: Int) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard maxBytes > 0, trimmed.utf8.count > maxBytes else { return trimmed }
        var out = ""
        var used = 0
        for ch in trimmed {
            let len = ch.utf8.count
            if used + len > maxBytes { break }
            out.append(ch)
            used += len
        }
        return out
    }

    /// Sanitizes untrusted Bonjour TXT fields (control chars, newlines, oversized payloads).
    nonisolated private static func sanitizeTXTField(_ raw: String, maxBytes: Int) -> String {
        var cleaned = ""
        cleaned.reserveCapacity(min(raw.count, maxBytes))
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            let isControl = v < 0x20 || v == 0x7F || (v >= 0x80 && v <= 0x9F)
            if isControl {
                cleaned.append(" ")
            } else {
                cleaned.unicodeScalars.append(scalar)
            }
        }
        let collapsed = cleaned.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        return truncateUTF8(collapsed, maxBytes: maxBytes)
    }

    public func startAdvertising(roomCode: String, roomName: String, hostName: String) {
        let cleanCode = roomCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard Self.isValidRoomCode(cleanCode) else { return }

        desiredAdvertising = (cleanCode, roomName, hostName)
        lastError = nil
        localNetworkDenied = false
        stopAdvertisingInternal(clearDesired: false)

        var info: [String: String] = ["code": cleanCode]
        let cleanRoom = Self.sanitizeTXTField(roomName, maxBytes: 96)
        let cleanHost = Self.sanitizeTXTField(hostName, maxBytes: 64)
        if !cleanRoom.isEmpty { info["name"] = cleanRoom }
        if !cleanHost.isEmpty { info["host"] = cleanHost }

        advertiserGeneration &+= 1
        let adv = MCNearbyServiceAdvertiser(peer: myPeerID, discoveryInfo: info, serviceType: Self.serviceType)
        adv.delegate = self
        advertiser = adv
        teardownBox.setAdvertiser(adv)
        adv.startAdvertisingPeer()
        isAdvertising = true
    }

    public func stopAdvertising() {
        stopAdvertisingInternal(clearDesired: true)
    }

    private func stopAdvertisingInternal(clearDesired: Bool) {
        if clearDesired {
            desiredAdvertising = nil
        }
        advertiserGeneration &+= 1
        advertiser?.stopAdvertisingPeer()
        advertiser?.delegate = nil
        advertiser = nil
        teardownBox.setAdvertiser(nil)
        isAdvertising = false
    }

    public func startBrowsing() {
        desiredBrowsing = true
        lastError = nil
        localNetworkDenied = false
        stopBrowsingInternal(clearDesired: false)

        browserGeneration &+= 1
        let br = MCNearbyServiceBrowser(peer: myPeerID, serviceType: Self.serviceType)
        br.delegate = self
        browser = br
        teardownBox.setBrowser(br)
        br.startBrowsingForPeers()
        isBrowsing = true
    }

    public func stopBrowsing() {
        stopBrowsingInternal(clearDesired: true)
    }

    private func stopBrowsingInternal(clearDesired: Bool) {
        if clearDesired {
            desiredBrowsing = false
        }
        browserGeneration &+= 1
        browser?.stopBrowsingForPeers()
        browser?.delegate = nil
        browser = nil
        teardownBox.setBrowser(nil)
        roomsByPeer.removeAll()
        discoveredRooms = []
        isBrowsing = false
    }

    /// Pauses active Bonjour sessions when entering background while preserving intent to resume.
    public func pauseForBackground() {
        stopAdvertisingInternal(clearDesired: false)
        stopBrowsingInternal(clearDesired: false)
    }

    private func handleDiscoveryError(_ description: String, code: Int?) {
        if code == -72008 || description.lowercased().contains("policy") {
            localNetworkDenied = true
        }
        lastError = description
    }

    /// Resumes any Bonjour advertising/browsing paused when the app backgrounded.
    public func resumeIfNeeded() {
        if let adv = desiredAdvertising, !isAdvertising {
            startAdvertising(roomCode: adv.roomCode, roomName: adv.roomName, hostName: adv.hostName)
        }
        if desiredBrowsing && !isBrowsing {
            startBrowsing()
        }
    }

    private func handleDiscoveryError(_ error: Error) {
        let nsErr = error as NSError
        handleDiscoveryError(error.localizedDescription, code: nsErr.code)
    }
}

private struct SendablePeerIDBox: @unchecked Sendable {
    let peerID: MCPeerID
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
        let advId = ObjectIdentifier(advertiser)
        let message = error.localizedDescription
        let nsCode = (error as NSError).code
        Task { @MainActor [weak self] in
            guard let self, let current = self.advertiser, ObjectIdentifier(current) == advId else { return }
            self.isAdvertising = false
            self.handleDiscoveryError(message, code: nsCode)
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
              Self.isValidRoomCode(rawCode) else {
            return
        }
        let roomName = Self.sanitizeTXTField(info?["name"] ?? "", maxBytes: 96)
        let cleanPeerDisplayName = Self.sanitizeTXTField(peerID.displayName, maxBytes: 64)
        let cleanPeerFallback = cleanPeerDisplayName.isEmpty ? "peer" : cleanPeerDisplayName
        let hostName = Self.sanitizeTXTField(info?["host"] ?? cleanPeerFallback, maxBytes: 64)
        let peerName = cleanPeerFallback
        let peerBox = SendablePeerIDBox(peerID: peerID)
        let browserId = ObjectIdentifier(browser)

        Task { @MainActor [weak self] in
            guard let self, let current = self.browser, ObjectIdentifier(current) == browserId else { return }
            let key = "\(rawCode)|\(peerName)"
            if self.roomsByPeer[key] == nil && self.roomsByPeer.count >= 16 {
                return
            }
            self.roomsByPeer[key] = DiscoveredWalkieRoom(
                roomCode: rawCode,
                roomName: roomName,
                hostName: hostName,
                peerDisplayName: peerName,
                peerKey: key
            )
            self.discoveredRooms = Array(self.roomsByPeer.values).sorted {
                if $0.roomCode != $1.roomCode { return $0.roomCode < $1.roomCode }
                return $0.peerKey < $1.peerKey
            }
        }
    }

    public nonisolated func browser(
        _ browser: MCNearbyServiceBrowser,
        lostPeer peerID: MCPeerID
    ) {
        let peerName = Self.sanitizeTXTField(peerID.displayName, maxBytes: 64)
        let browserId = ObjectIdentifier(browser)
        Task { @MainActor [weak self] in
            guard let self, let current = self.browser, ObjectIdentifier(current) == browserId else { return }
            let matchingKeys = self.roomsByPeer.compactMap { key, value -> String? in
                value.peerDisplayName == peerName ? key : nil
            }
            if peerName.isEmpty {
                // Fall back to a single matching entry when hostile display names sanitize empty.
                if let onlyKey = self.roomsByPeer.keys.first {
                    self.roomsByPeer.removeValue(forKey: onlyKey)
                }
            } else {
                for key in matchingKeys {
                    self.roomsByPeer.removeValue(forKey: key)
                }
            }
            self.discoveredRooms = Array(self.roomsByPeer.values).sorted {
                if $0.roomCode != $1.roomCode { return $0.roomCode < $1.roomCode }
                return $0.peerKey < $1.peerKey
            }
        }
    }

    public nonisolated func browser(
        _ browser: MCNearbyServiceBrowser,
        didNotStartBrowsingForPeers error: Error
    ) {
        let browserId = ObjectIdentifier(browser)
        let message = error.localizedDescription
        let nsCode = (error as NSError).code
        Task { @MainActor [weak self] in
            guard let self, let current = self.browser, ObjectIdentifier(current) == browserId else { return }
            self.isBrowsing = false
            self.handleDiscoveryError(message, code: nsCode)
        }
    }
}
