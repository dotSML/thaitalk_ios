import Foundation

public protocol WalkieMessageIdentifiable {
    var id: String { get }
    var clientCreatedAtMs: Double { get }
}

public struct WalkieMessageRecord: Sendable, Equatable, WalkieMessageIdentifiable {
    public var id: String
    public var clientCreatedAtMs: Double
    public var text: String

    public init(id: String, clientCreatedAtMs: Double, text: String = "") {
        self.id = id
        self.clientCreatedAtMs = clientCreatedAtMs
        self.text = text
    }
}

extension WalkieMessage: WalkieMessageIdentifiable {}

public struct WalkieDeepLink: Sendable, Equatable {
    public var openWalkie: Bool
    public var roomCode: String?

    public init(openWalkie: Bool, roomCode: String?) {
        self.openWalkie = openWalkie
        self.roomCode = roomCode
    }
}

public struct WalkieSlotParams: Sendable, Equatable {
    public var myUid: String
    public var myDeviceId: String
    public var creatorUid: String
    public var partnerUid: String
    public var creatorDeviceId: String?
    public var partnerDeviceId: String?
    public var savedSlotHint: String?

    public init(
        myUid: String,
        myDeviceId: String,
        creatorUid: String,
        partnerUid: String,
        creatorDeviceId: String? = nil,
        partnerDeviceId: String? = nil,
        savedSlotHint: String? = nil
    ) {
        self.myUid = myUid
        self.myDeviceId = myDeviceId
        self.creatorUid = creatorUid
        self.partnerUid = partnerUid
        self.creatorDeviceId = creatorDeviceId
        self.partnerDeviceId = partnerDeviceId
        self.savedSlotHint = savedSlotHint
    }
}

/// Mirrors `backend/server/shared/utils/walkieLogic.ts` helpers.
/// `parseWalkieDeepLink` intentionally retains legacy `?mode=walkie&room=` parsing
/// for pre-native http(s) QR links; native share links use `khuu://walkie?room=`.
public enum WalkieLogic {
    private static let roomCodeRegex = try! NSRegularExpression(pattern: "^[A-Z0-9]{6}$")
    private static let deviceIdRegex = try! NSRegularExpression(pattern: "^dev_[a-z0-9]{10}$")
    private static let creatorSlot = "creator"
    private static let partnerSlot = "partner"

    private static func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    private static func filteredRoomCode(_ raw: String) -> String {
        let upper = raw.uppercased()
        return String(upper.unicodeScalars.filter { scalar in
            (scalar.value >= 0x41 && scalar.value <= 0x5A) || (scalar.value >= 0x30 && scalar.value <= 0x39)
        })
    }

    public static func normalizeRoomCode(_ raw: String) -> String {
        String(filteredRoomCode(raw).prefix(6))
    }

    public static func isValidRoomCode(_ code: String) -> Bool {
        matches(roomCodeRegex, code)
    }

    public static func parseWalkieDeepLink(_ search: String) -> WalkieDeepLink {
        var params: [String: String] = [:]
        let trimmedSearch = search.hasPrefix("?") ? String(search.dropFirst()) : search
        for pair in trimmedSearch.split(separator: "&", omittingEmptySubsequences: false) {
            let text = String(pair)
            if text.isEmpty { continue }
            let parts = text.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let key = decodeQueryComponent(String(parts[0]))
            let value = parts.count > 1 ? decodeQueryComponent(String(parts[1])) : ""
            if params[key] == nil { params[key] = value }
        }
        let mode = (params["mode"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let rawRoom = params["room"] ?? ""
        let strippedRoom = normalizeRoomCodeKeepingLength(rawRoom)
        let validRoom = strippedRoom.count == 6 && isValidRoomCode(strippedRoom) ? strippedRoom : nil
        return WalkieDeepLink(openWalkie: mode == "walkie" || validRoom != nil, roomCode: validRoom)
    }

    private static func normalizeRoomCodeKeepingLength(_ raw: String) -> String {
        filteredRoomCode(raw)
    }

    private static func decodeQueryComponent(_ raw: String) -> String {
        let plusFixed = raw.replacingOccurrences(of: "+", with: " ")
        return plusFixed.removingPercentEncoding ?? plusFixed
    }

    /// Legacy web-invite URL generator retained for compatibility with pre-native
    /// links; native pairing uses `khuu://walkie?room=XXXXXX` (`WalkieRoomStore`).
    public static func buildWalkieInviteUrl(origin: String, roomCode: String) -> String {
        var cleanOrigin = origin
        while cleanOrigin.hasSuffix("/") { cleanOrigin.removeLast() }
        let cleanCode = normalizeRoomCode(roomCode)
        let encoded = cleanCode.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? cleanCode
        return "\(cleanOrigin)/?mode=walkie&room=\(encoded)"
    }

    public static func resolveWalkieLanguages(
        myLang: LanguageCode,
        partnerNonThaiLang: PartnerLanguage
    ) -> (sourceLang: LanguageCode, targetLang: LanguageCode) {
        if myLang == .th {
            return (.th, partnerNonThaiLang == .et ? .et : .en)
        }
        return (myLang == .et ? .et : .en, .th)
    }

    public static func resolveWalkieTextDirection(
        text: String,
        myLang: LanguageCode,
        partnerNonThaiLang: PartnerLanguage
    ) -> (sourceLang: LanguageCode, targetLang: LanguageCode) {
        let nonThai: PartnerLanguage = partnerNonThaiLang == .et ? .et : .en
        let nonThaiLanguageCode = LanguageCode(rawValue: nonThai.rawValue) ?? .en
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !clean.isEmpty && LiveTurnLanguageResolver.hasLetters(clean) {
            let detected = LiveTurnLanguageResolver.detectPrimaryLanguage(clean, partner: nonThaiLanguageCode)
            if detected == .th {
                return (.th, nonThaiLanguageCode)
            }
            let source: LanguageCode = (myLang == .en || myLang == .et) ? myLang : nonThaiLanguageCode
            return (source, .th)
        }
        return resolveWalkieLanguages(myLang: myLang, partnerNonThaiLang: nonThai)
    }

    public static func shouldUseAutoLiveDirectionForWalkie(
        myLang: LanguageCode,
        partnerMemberLang: LanguageCode? = nil
    ) -> Bool {
        guard let partnerMemberLang else { return false }
        return myLang == partnerMemberLang
    }

    public static func shouldSendWalkieOnRelease(
        pressDurationMs: Double,
        wasAlreadyRecordingOnPress: Bool
    ) -> Bool {
        if wasAlreadyRecordingOnPress { return false }
        return pressDurationMs.isFinite && pressDurationMs >= 500
    }

    public static func isPartnerOnlineRecently(
        lastSeenMs: Double?,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        thresholdMs: Double = 150_000
    ) -> Bool {
        guard let lastSeenMs, lastSeenMs != 0, lastSeenMs.isFinite else { return false }
        return nowMs - lastSeenMs <= thresholdMs
    }

    public static func isValidDeviceId(_ id: String) -> Bool {
        matches(deviceIdRegex, id)
    }

    public static func buildRoomAllowedUids(creatorUid: String, partnerUid: String) -> [String] {
        let cleanCreator = creatorUid.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPartner = partnerUid.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanCreator.isEmpty && cleanPartner.isEmpty { return [] }
        if cleanPartner.isEmpty || cleanPartner == cleanCreator { return [cleanCreator] }
        if cleanCreator.isEmpty { return [cleanPartner] }
        return [cleanCreator, cleanPartner]
    }

    public static func resolveMyWalkieSlot(_ params: WalkieSlotParams) -> String? {
        let myUid = params.myUid
        let myDeviceId = params.myDeviceId
        let creatorUid = params.creatorUid
        let partnerUid = params.partnerUid
        let creatorDeviceId = params.creatorDeviceId ?? ""
        let partnerDeviceId = params.partnerDeviceId ?? ""
        let savedSlotHint = params.savedSlotHint

        if myUid.isEmpty { return nil }
        if !partnerUid.isEmpty && partnerUid != creatorUid {
            if myUid == creatorUid { return creatorSlot }
            if myUid == partnerUid { return partnerSlot }
            return nil
        }
        if myUid != creatorUid && myUid != partnerUid { return nil }
        if !partnerDeviceId.isEmpty && myDeviceId == partnerDeviceId { return partnerSlot }
        if !creatorDeviceId.isEmpty && myDeviceId == creatorDeviceId { return creatorSlot }
        if savedSlotHint == partnerSlot && partnerUid == myUid { return partnerSlot }
        if savedSlotHint == creatorSlot && creatorUid == myUid && (creatorDeviceId.isEmpty || myDeviceId == creatorDeviceId) {
            return creatorSlot
        }
        if !creatorDeviceId.isEmpty && !partnerDeviceId.isEmpty &&
            myDeviceId != creatorDeviceId && myDeviceId != partnerDeviceId {
            return nil
        }
        return myUid == creatorUid ? creatorSlot : partnerSlot
    }

    /// Client-generated message id matching the backend `/^[a-zA-Z0-9_-]{1,128}$/` contract,
    /// so a retried POST and the `messageCreated` broadcast reconcile to the same message.
    public static func makeClientMessageId(
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        nonce: String = UUID().uuidString
    ) -> String {
        let safeMs: Int64
        if nowMs.isFinite && nowMs > 0 {
            // Guard the Double -> Int64 conversion against values at/above 2^63 and
            // other out-of-range finite doubles that would otherwise trap.
            safeMs = nowMs >= Double(Int64.max) ? Int64.max : Int64(nowMs)
        } else {
            safeMs = 0
        }
        let compactNonce = nonce
            .lowercased()
            .filter { scalar in
                scalar.isASCII && (scalar.isLetter || scalar.isNumber)
            }
            .prefix(16)
        let suffix = compactNonce.isEmpty ? "0000000000000000" : String(compactNonce)
        return "msg_c_\(safeMs)_\(suffix)"
    }

    public static func mergeWalkieMessages<T: WalkieMessageIdentifiable>(
        remoteMessages: [T],
        optimisticMessages: [T]
    ) -> [T] {
        var byId: [String: T] = [:]
        for msg in optimisticMessages { byId[msg.id] = msg }
        for msg in remoteMessages { byId[msg.id] = msg }
        return byId.values.sorted { a, b in
            let aMs = a.clientCreatedAtMs.isFinite ? a.clientCreatedAtMs : 0
            let bMs = b.clientCreatedAtMs.isFinite ? b.clientCreatedAtMs : 0
            if aMs != bMs { return aMs < bMs }
            if a.id != b.id { return a.id < b.id }
            return false
        }
    }

    public static func formatWalkieActionError(message: String, fallback: String) -> String {
        let raw = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return fallback }
        if raw.hasPrefix("{") {
            guard let data = raw.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let error = obj["error"] as? String,
                  !error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return fallback
            }
            let trimmed = error.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.range(of: "permission", options: .caseInsensitive) != nil { return fallback }
            return trimmed
        }
        if raw.range(of: "missing or insufficient permissions|permission[- ]denied", options: [.regularExpression, .caseInsensitive]) != nil {
            return fallback
        }
        return raw
    }
}

public struct WalkieReconcileResult: Sendable, Equatable {
    public var messages: [WalkieMessageRecord]
    public var slot: String?
    public var effects: [String]
}

/// Deterministic state machine for reconnecting Walkie rooms with out-of-order / duplicate
/// remote frames and pending optimistic messages.
public final class WalkieRoomReconciler {
    /// Upper bound on pending optimistic messages retained between server snapshots.
    public static let maxOptimisticCount = 32

    private var remote: [WalkieMessageRecord] = []
    private var optimistic: [WalkieMessageRecord] = []
    private var slot: String?
    public private(set) var reconnectCount = 0

    public init() {}

    public var messages: [WalkieMessageRecord] {
        WalkieLogic.mergeWalkieMessages(remoteMessages: remote, optimisticMessages: optimistic)
    }

    public var currentSlot: String? { slot }

    public var optimisticCount: Int { optimistic.count }

    private func currentMessages() -> [WalkieMessageRecord] { messages }

    private func boundOptimistic() {
        if optimistic.count > Self.maxOptimisticCount {
            optimistic.removeFirst(optimistic.count - Self.maxOptimisticCount)
        }
    }

    public func receiveRemoteSnapshot(_ incoming: [WalkieMessageRecord]) -> WalkieReconcileResult {
        remote = incoming
        // A server snapshot is authoritative: optimistic copies present in the snapshot
        // are confirmed by `remote`, and absent optimistic entries are dropped instead of
        // surviving indefinitely as ghost rows.
        optimistic.removeAll()
        return WalkieReconcileResult(messages: currentMessages(), slot: slot, effects: ["merge_remote"])
    }

    public func receiveRealtime(_ message: WalkieMessageRecord) -> WalkieReconcileResult {
        remote.removeAll { $0.id == message.id }
        remote.append(message)
        return WalkieReconcileResult(messages: currentMessages(), slot: slot, effects: ["merge_realtime"])
    }

    public func receiveOptimistic(_ message: WalkieMessageRecord) -> WalkieReconcileResult {
        optimistic.removeAll { $0.id == message.id }
        optimistic.append(message)
        boundOptimistic()
        return WalkieReconcileResult(messages: currentMessages(), slot: slot, effects: ["append_optimistic"])
    }

    public func acknowledge(_ id: String) -> WalkieReconcileResult {
        let before = optimistic.count
        optimistic.removeAll { $0.id == id }
        return WalkieReconcileResult(
            messages: currentMessages(),
            slot: slot,
            effects: before == optimistic.count ? ["noop"] : ["acknowledged"]
        )
    }

    public func reconnect(
        snapshot: [WalkieMessageRecord],
        slotParams: WalkieSlotParams
    ) -> WalkieReconcileResult {
        remote = snapshot
        optimistic.removeAll()
        slot = WalkieLogic.resolveMyWalkieSlot(slotParams)
        reconnectCount += 1
        var effects = ["reconnect"]
        if let slot { effects.append("slot_\(slot)") } else { effects.append("slot_unresolved") }
        return WalkieReconcileResult(messages: currentMessages(), slot: slot, effects: effects)
    }

    public func reset() -> WalkieReconcileResult {
        remote = []
        optimistic = []
        slot = nil
        reconnectCount = 0
        return WalkieReconcileResult(messages: [], slot: nil, effects: ["reset"])
    }
}
