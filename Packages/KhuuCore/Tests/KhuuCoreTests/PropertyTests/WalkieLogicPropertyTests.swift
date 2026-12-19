import Foundation
import Testing
@testable import KhuuCore

@Suite("Walkie logic property, state-machine, and golden fixtures")
struct WalkieLogicPropertyTests {
    private static let idSeed: UInt64 = 0x5741_4C4B_0000_0001
    private static let helpersSeed: UInt64 = 0x5741_4C4B_0000_0002
    private static let mergeSeed: UInt64 = 0x5741_4C4B_0000_0003
    private static let reconcileSeed: UInt64 = 0x5741_4C4B_0000_0004
    private static let eventSeed: UInt64 = 0x5741_4C4B_0000_0005

    private static func asciiSuffix(_ nonce: String, maxLength: Int = 16) -> String {
        let filtered = nonce.lowercased().unicodeScalars.filter { scalar in
            let v = scalar.value
            return (0x61...0x7A).contains(v) || (0x30...0x39).contains(v)
        }
        let compact = String(String.UnicodeScalarView(filtered.prefix(maxLength)))
        return compact.isEmpty ? "0000000000000000" : compact
    }

    private static func expectedActionError(_ message: String, fallback: String) -> String {
        let raw = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return fallback }
        if raw.hasPrefix("{") {
            guard let data = raw.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let error = object["error"] as? String
            else { return fallback }
            let trimmed = error.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty || trimmed.range(of: "permission", options: .caseInsensitive) != nil {
                return fallback
            }
            return trimmed
        }
        if raw.range(
            of: "missing or insufficient permissions|permission[- ]denied",
            options: [.regularExpression, .caseInsensitive]
        ) != nil {
            return fallback
        }
        return raw
    }

    private static func mergedRecords(
        remote: [WalkieMessageRecord],
        optimistic: [WalkieMessageRecord]
    ) -> [WalkieMessageRecord] {
        var byId: [String: WalkieMessageRecord] = [:]
        for message in optimistic { byId[message.id] = message }
        for message in remote { byId[message.id] = message }
        return byId.values.sorted { a, b in
            let aMs = a.clientCreatedAtMs.isFinite ? a.clientCreatedAtMs : 0
            let bMs = b.clientCreatedAtMs.isFinite ? b.clientCreatedAtMs : 0
            if aMs != bMs { return aMs < bMs }
            if a.id != b.id { return a.id < b.id }
            return false
        }
    }

    private static func randomRecords(_ rng: inout SeededPRNG, maxCount: Int = 4) -> [WalkieMessageRecord] {
        let count = rng.nextInt(maxCount + 1)
        let pool = rng.shuffled(Array(0..<8))
        return (0..<count).map { index in
            WalkieMessageRecord(
                id: "m\(pool[index])",
                clientCreatedAtMs: Double(rng.int(in: -1...6)),
                text: PropGen.randomText(&rng, maxTokens: 2)
            )
        }
    }

    @Test("ASCII client message ids always satisfy backend charset, length, timestamp, and nonce contract")
    func clientMessageIdProperties() {
        let seed = Self.idSeed
        var rng = SeededPRNG(seed: seed)
        let nonceAlphabet = Array("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
        let specialTimes: [Double] = [0, -1, -1000, 0.5, 1.25, .nan, .infinity, -.infinity]
        var failure: String?

        for step in 0..<800 {
            let nowMs: Double
            if rng.chance(1, outOf: 4) {
                nowMs = rng.pick(specialTimes)
            } else {
                nowMs = Double(rng.int(in: 1...9_000_000_000)) * 1000.0 + Double(rng.int(in: 0...999))
            }
            let nonceLength = rng.int(in: 0...24)
            var nonce = ""
            for _ in 0..<nonceLength {
                nonce.append(rng.pick(nonceAlphabet))
            }
            let id = WalkieLogic.makeClientMessageId(nowMs: nowMs, nonce: nonce)
            let again = WalkieLogic.makeClientMessageId(nowMs: nowMs, nonce: nonce)
            let expectedMs: Int64 = (nowMs.isFinite && nowMs > 0) ? Int64(nowMs) : 0
            let expectedId = "msg_c_\(expectedMs)_\(Self.asciiSuffix(nonce))"

            var problems: [String] = []
            if id != expectedId { problems.append("id=\(id) expected=\(expectedId)") }
            if id != again { problems.append("not deterministic") }
            if id.range(of: "^[a-zA-Z0-9_-]{1,128}$", options: .regularExpression) == nil {
                problems.append("charset contract violated")
            }
            if id.count > 128 { problems.append("length \(id.count) > 128") }
            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "nowMs=\(nowMs) nonce=\(PropGen.preview(nonce)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Walkie pure helpers preserve normalization, URL/deep-link, language, and error invariants")
    func walkieHelperProperties() throws {
        let seed = Self.helpersSeed
        var rng = SeededPRNG(seed: seed)
        let origins = ["https://khuu.sml.ee", "https://khuu.sml.ee///", "http://localhost:3000/", "wss://example.test"]
        let langs = LanguageCode.allCases
        let partners = PartnerLanguage.allCases
        var failure: String?

        for step in 0..<1_000 {
            let raw = PropGen.randomText(&rng, maxTokens: 5)
            let rawRoom = PropGen.randomTokenString(&rng, maxTokens: 3)
            let partner = rng.pick(partners)
            let myLang = rng.pick(langs)
            let text = PropGen.randomTokenString(&rng, maxTokens: 5)
            var problems: [String] = []

            // Room code normalization.
            let normalized = WalkieLogic.normalizeRoomCode(rawRoom)
            if normalized.count > 6 { problems.append("normalize length \(normalized.count)") }
            let normalizedScalarsValid = normalized.unicodeScalars.allSatisfy { scalar in
                let v = scalar.value
                return (0x41...0x5A).contains(v) || (0x30...0x39).contains(v)
            }
            if !normalizedScalarsValid { problems.append("normalize produced non-ASCII-uppercase-alnum") }
            if WalkieLogic.normalizeRoomCode(normalized) != normalized { problems.append("normalize not idempotent") }
            if WalkieLogic.isValidRoomCode(normalized) != (normalized.count == 6) {
                problems.append("isValidRoomCode inconsistent with normalized length")
            }

            // Invite URL + deep link round-trip.
            let origin = rng.pick(origins)
            let invite = WalkieLogic.buildWalkieInviteUrl(origin: origin, roomCode: rawRoom)
            var cleanOrigin = origin
            while cleanOrigin.hasSuffix("/") { cleanOrigin.removeLast() }
            if invite != "\(cleanOrigin)/?mode=walkie&room=\(normalized)" {
                problems.append("invite=\(invite)")
            }
            if let queryStart = invite.firstIndex(of: "?") {
                let parsedInvite = WalkieLogic.parseWalkieDeepLink(String(invite[queryStart...]))
                let expectedCode = normalized.count == 6 ? normalized : nil
                if !parsedInvite.openWalkie || parsedInvite.roomCode != expectedCode {
                    problems.append("parsed invite=\(PropGen.preview(parsedInvite)) expectedCode=\(String(describing: expectedCode))")
                }
            }

            // Direct query parsing with percent encoding.
            let encodedRoom = rawRoom.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? rawRoom
            let parsed = WalkieLogic.parseWalkieDeepLink("?mode=walkie&room=\(encodedRoom)")
            let kept = String(rawRoom.uppercased().unicodeScalars.filter { scalar in
                let v = scalar.value
                return (0x41...0x5A).contains(v) || (0x30...0x39).contains(v)
            })
            let expectedKeptCode = kept.count == 6 ? kept : nil
            if parsed.roomCode != expectedKeptCode {
                problems.append("percent room=\(String(describing: parsed.roomCode)) expected=\(String(describing: expectedKeptCode))")
            }
            if !parsed.openWalkie { problems.append("mode=walkie did not open walkie") }
            if WalkieLogic.parseWalkieDeepLink("") != WalkieDeepLink(openWalkie: false, roomCode: nil) {
                problems.append("empty search opened walkie")
            }
            if let code = parsed.roomCode, !WalkieLogic.isValidRoomCode(code) {
                problems.append("parsed invalid roomCode \(code)")
            }

            // Walkie language pairs always cross languages.
            let pair = WalkieLogic.resolveWalkieLanguages(myLang: myLang, partnerNonThaiLang: partner)
            if pair.sourceLang == pair.targetLang { problems.append("walkie language pair same") }
            if myLang == .th {
                if pair.sourceLang != .th || pair.targetLang != (partner == .et ? .et : .en) {
                    problems.append("th pair=\(pair)")
                }
            } else {
                let source: LanguageCode = myLang == .et ? .et : .en
                if pair.sourceLang != source || pair.targetLang != .th {
                    problems.append("non-th pair=\(pair)")
                }
            }
            let direction = WalkieLogic.resolveWalkieTextDirection(text: text, myLang: myLang, partnerNonThaiLang: partner)
            if direction.sourceLang == direction.targetLang { problems.append("text direction same") }
            if WalkieLogic.resolveWalkieTextDirection(text: text, myLang: myLang, partnerNonThaiLang: partner) != direction {
                problems.append("text direction non-deterministic")
            }
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if direction.sourceLang != pair.sourceLang || direction.targetLang != pair.targetLang {
                    problems.append("empty text direction differs from resolveWalkieLanguages")
                }
            }
            let numericDirection = WalkieLogic.resolveWalkieTextDirection(text: "12345 !!!", myLang: myLang, partnerNonThaiLang: partner)
            if numericDirection.sourceLang != pair.sourceLang || numericDirection.targetLang != pair.targetLang {
                problems.append("non-letter text direction differs from resolveWalkieLanguages")
            }

            // Allowed UID building deduplicates and trims.
            let creatorRaw = rng.chance(1, outOf: 4) ? "" : " \(PropGen.randomASCII(&rng, maxLength: 5)) "
            let partnerRaw = rng.chance(1, outOf: 4) ? creatorRaw : " \(PropGen.randomASCII(&rng, maxLength: 5)) "
            let allowed = WalkieLogic.buildRoomAllowedUids(creatorUid: creatorRaw, partnerUid: partnerRaw)
            if Set(allowed).count != allowed.count { problems.append("allowedUids duplicates") }
            if allowed.contains(where: { $0.isEmpty || $0 != $0.trimmingCharacters(in: .whitespacesAndNewlines) }) {
                problems.append("allowedUids has empty/untrimmed element")
            }
            let c = creatorRaw.trimmingCharacters(in: .whitespacesAndNewlines)
            let p = partnerRaw.trimmingCharacters(in: .whitespacesAndNewlines)
            if c.isEmpty && p.isEmpty {
                if !allowed.isEmpty { problems.append("empty UIDs produced \(allowed)") }
            } else if p.isEmpty || p == c {
                if allowed != [c] { problems.append("dedup UIDs expected [\(c)] got \(allowed)") }
            } else if c.isEmpty {
                if allowed != [p] { problems.append("partner-only UIDs expected [\(p)] got \(allowed)") }
            } else if allowed != [c, p] {
                problems.append("pair UIDs expected [\(c), \(p)] got \(allowed)")
            }

            // Misc simple predicates.
            if WalkieLogic.shouldUseAutoLiveDirectionForWalkie(myLang: myLang, partnerMemberLang: nil) {
                problems.append("nil partner chose auto direction")
            }
            let partnerMatch = rng.bool() ? myLang : rng.pick(langs)
            if WalkieLogic.shouldUseAutoLiveDirectionForWalkie(myLang: myLang, partnerMemberLang: partnerMatch) != (myLang == partnerMatch) {
                problems.append("auto direction mismatch")
            }
            let wasRecording = rng.bool()
            let duration: Double = rng.pick([0, 499, 500, 501, -10, .nan, .infinity, 2500])
            let shouldSend = WalkieLogic.shouldSendWalkieOnRelease(pressDurationMs: duration, wasAlreadyRecordingOnPress: wasRecording)
            if shouldSend != (!wasRecording && duration.isFinite && duration >= 500) {
                problems.append("shouldSendWalkieOnRelease mismatch")
            }
            let deviceId = rng.pick([
                "dev_abcdefghij", "dev_1234567890", "dev_ABCDEFGHIJ", "dev_short", "abc", "",
            ])
            let expectedValidDevice = deviceId.count == 14
                && deviceId.hasPrefix("dev_")
                && deviceId.dropFirst(4).allSatisfy { $0.isASCII && ($0.isLowercase || $0.isNumber) }
            if WalkieLogic.isValidDeviceId(deviceId) != expectedValidDevice {
                problems.append("isValidDeviceId mismatch for \(deviceId)")
            }
            let lastSeen: Double? = rng.pick([nil, 0, .nan, .infinity, 1_000, 100_000])
            let now: Double = Double(rng.int(in: 0...200_000))
            let threshold: Double = Double(rng.int(in: 0...200_000))
            let online = WalkieLogic.isPartnerOnlineRecently(lastSeenMs: lastSeen, nowMs: now, thresholdMs: threshold)
            let expectedOnline: Bool = {
                guard let lastSeen, lastSeen != 0, lastSeen.isFinite else { return false }
                return now - lastSeen <= threshold
            }()
            if online != expectedOnline { problems.append("online predicate mismatch") }

            // Action error formatting.
            let fallback = rng.pick(["Something went wrong.", "Try again.", "Failed"])
            let messageKind = rng.nextInt(6)
            let message: String
            switch messageKind {
            case 0: message = rng.pick(["", "   ", "\n\t"])
            case 1: message = "  \(PropGen.randomASCII(&rng, maxLength: 8))  "
            case 2:
                let error = rng.pick(["", "  ", "permission denied", "Server busy", "  নাম ok "])
                message = "{\"error\":\(String(data: try JSONSerialization.data(withJSONObject: error, options: [.fragmentsAllowed]), encoding: .utf8) ?? "\"\"")}"
            case 3: message = "{not json"
            case 4: message = rng.pick(["missing or insufficient permissions", "Permission-Denied", "PERMISSION denied", "ok"])
            default: message = "{\"other\":\"x\"}"
            }
            let formatted = WalkieLogic.formatWalkieActionError(message: message, fallback: fallback)
            let expectedFormatted = Self.expectedActionError(message, fallback: fallback)
            if formatted != expectedFormatted {
                problems.append("formatWalkieActionError=\(PropGen.preview(formatted)) expected=\(PropGen.preview(expectedFormatted))")
            }
            if formatted.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                problems.append("formatted error is empty")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "raw=\(PropGen.preview(raw)) room=\(PropGen.preview(rawRoom)) text=\(PropGen.preview(text)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Walkie message merge, sort, upsert preserve ordering, dedup, and remote-wins semantics")
    func walkieMergeSortProperties() {
        let seed = Self.mergeSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<800 {
            let remote = Self.randomRecords(&rng)
            let optimistic = Self.randomRecords(&rng)
            let merged = WalkieLogic.mergeWalkieMessages(remoteMessages: remote, optimisticMessages: optimistic)
            let expected = Self.mergedRecords(remote: remote, optimistic: optimistic)
            let shuffledMerged = WalkieLogic.mergeWalkieMessages(
                remoteMessages: rng.shuffled(remote),
                optimisticMessages: rng.shuffled(optimistic)
            )
            var problems: [String] = []
            if merged != expected {
                problems.append("merged=\(PropGen.preview(merged)) expected=\(PropGen.preview(expected))")
            }
            if shuffledMerged != expected {
                problems.append("merge not permutation invariant")
            }
            if WalkieLogic.mergeWalkieMessages(remoteMessages: merged, optimisticMessages: []) != merged {
                problems.append("merge not idempotent")
            }
            let ids = merged.map(\.id)
            if Set(ids).count != ids.count { problems.append("merge produced duplicate ids") }

            // sortedMessages + upsert.
            let messages: [WalkieMessage] = (0..<rng.int(in: 1...8)).map { _ in
                WireSerializationPropertyTests.randomWalkieMessage(&rng)
            }
            // Force some timestamp ties with the same small pool.
            var tied: [WalkieMessage] = []
            for index in 0..<messages.count {
                let base = messages[index]
                tied.append(
                    WalkieMessage(
                        id: "msg\(index)",
                        senderUid: base.senderUid,
                        senderSlot: base.senderSlot,
                        senderName: base.senderName,
                        roomCreatorUid: base.roomCreatorUid,
                        roomPartnerUid: base.roomPartnerUid,
                        allowedUids: base.allowedUids,
                        sourceLang: base.sourceLang,
                        targetLang: base.targetLang,
                        originalText: base.originalText,
                        translatedText: base.translatedText,
                        phonetic: base.phonetic,
                        tone: base.tone,
                        inputMode: base.inputMode,
                        clientCreatedAtMs: Double(rng.int(in: 0...3))
                    )
                )
            }
            let maxCount = rng.int(in: 0...8)
            let sorted = WalkieMessageStore.sortedMessages(tied, maxCount: maxCount)
            let fullySorted = tied.sorted { a, b in
                if a.clientCreatedAtMs != b.clientCreatedAtMs { return a.clientCreatedAtMs < b.clientCreatedAtMs }
                return a.id < b.id
            }
            let expectedSorted = fullySorted.count > maxCount ? Array(fullySorted.suffix(maxCount)) : fullySorted
            if sorted.map(\.id) != expectedSorted.map(\.id) {
                problems.append("sorted ids=\(sorted.map(\.id)) expected=\(expectedSorted.map(\.id))")
            }
            if sorted.count > maxCount { problems.append("maxCount exceeded") }
            let chosen = rng.pick(tied)
            let updated = WalkieMessage(
                id: chosen.id,
                senderUid: chosen.senderUid,
                senderSlot: chosen.senderSlot,
                senderName: chosen.senderName,
                roomCreatorUid: chosen.roomCreatorUid,
                roomPartnerUid: chosen.roomPartnerUid,
                allowedUids: chosen.allowedUids,
                sourceLang: chosen.sourceLang,
                targetLang: chosen.targetLang,
                originalText: "updated",
                translatedText: chosen.translatedText,
                phonetic: chosen.phonetic,
                tone: chosen.tone,
                inputMode: chosen.inputMode,
                clientCreatedAtMs: chosen.clientCreatedAtMs
            )
            let upserted = WalkieMessageStore.upsertMessage(updated, into: tied)
            if upserted.count != tied.count { problems.append("upsert changed count") }
            if Set(upserted.map(\.id)).count != upserted.count { problems.append("upsert produced duplicate id") }
            if let found = upserted.first(where: { $0.id == chosen.id }), found.originalText != "updated" {
                problems.append("upsert did not replace content")
            } else if !upserted.contains(where: { $0.id == chosen.id }) {
                problems.append("upsert lost chosen id")
            }
            if upserted.map(\.clientCreatedAtMs) != upserted.map(\.clientCreatedAtMs).sorted() {
                problems.append("upsert result not timestamp sorted")
            }
            if WalkieMessageStore.upsertMessage(updated, into: upserted) != upserted {
                problems.append("upsert not idempotent")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "remote=\(PropGen.preview(remote)) optimistic=\(PropGen.preview(optimistic)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("WalkieRoomReconciler state machine matches an independent remote/optimistic shadow model")
    func reconcilerModelProperties() {
        let seed = Self.reconcileSeed
        var rng = SeededPRNG(seed: seed)
        let reconciler = WalkieRoomReconciler()
        var remote: [WalkieMessageRecord] = []
        var optimistic: [WalkieMessageRecord] = []
        var slot: String?
        var reconnectCount = 0
        var failure: String?
        let uidPool = ["", "u1", "u2", "u3", "u4"]

        func randomSlotParams() -> WalkieSlotParams {
            WalkieSlotParams(
                myUid: rng.pick(uidPool),
                myDeviceId: rng.pick(["", "d1", "d2", "d3"]),
                creatorUid: rng.pick(uidPool),
                partnerUid: rng.pick(uidPool),
                creatorDeviceId: rng.chance(1, outOf: 2) ? rng.pick(["", "d1", "d2", "d3"]) : nil,
                partnerDeviceId: rng.chance(1, outOf: 2) ? rng.pick(["", "d1", "d2", "d3"]) : nil,
                savedSlotHint: rng.chance(1, outOf: 2) ? rng.pick(["creator", "partner", "bad"]) : nil
            )
        }

        for step in 0..<700 {
            var problems: [String] = []
            let result: WalkieReconcileResult
            switch rng.nextInt(7) {
            case 0:
                let incoming = Self.randomRecords(&rng, maxCount: 3).map { record in
                    WalkieMessageRecord(id: record.id, clientCreatedAtMs: record.clientCreatedAtMs)
                }
                remote = incoming
                optimistic.removeAll()
                result = reconciler.receiveRemoteSnapshot(incoming)
                if result.effects != ["merge_remote"] { problems.append("snapshot effects=\(result.effects)") }
            case 1:
                let record = WalkieMessageRecord(
                    id: "m\(rng.int(in: 0...7))",
                    clientCreatedAtMs: Double(rng.int(in: 0...4)),
                    text: PropGen.randomText(&rng, maxTokens: 2)
                )
                remote.removeAll { $0.id == record.id }
                remote.append(record)
                result = reconciler.receiveRealtime(record)
                if result.effects != ["merge_realtime"] { problems.append("realtime effects=\(result.effects)") }
            case 2:
                let record = WalkieMessageRecord(
                    id: "m\(rng.int(in: 0...7))",
                    clientCreatedAtMs: Double(rng.int(in: 0...4)),
                    text: PropGen.randomText(&rng, maxTokens: 2)
                )
                optimistic.removeAll { $0.id == record.id }
                optimistic.append(record)
                if optimistic.count > WalkieRoomReconciler.maxOptimisticCount {
                    optimistic.removeFirst(optimistic.count - WalkieRoomReconciler.maxOptimisticCount)
                }
                result = reconciler.receiveOptimistic(record)
                if result.effects != ["append_optimistic"] { problems.append("optimistic effects=\(result.effects)") }
            case 3:
                let id = "m\(rng.int(in: 0...8))"
                let before = optimistic.count
                optimistic.removeAll { $0.id == id }
                result = reconciler.acknowledge(id)
                let expectedEffects = before == optimistic.count ? ["noop"] : ["acknowledged"]
                if result.effects != expectedEffects {
                    problems.append("ack effects=\(result.effects) expected=\(expectedEffects)")
                }
            case 4:
                let snapshot = Self.randomRecords(&rng, maxCount: 3)
                let params = randomSlotParams()
                remote = snapshot
                optimistic.removeAll()
                slot = WalkieLogic.resolveMyWalkieSlot(params)
                reconnectCount += 1
                result = reconciler.reconnect(snapshot: snapshot, slotParams: params)
                var expectedEffects = ["reconnect"]
                expectedEffects.append(slot.map { "slot_\($0)" } ?? "slot_unresolved")
                if result.effects != expectedEffects {
                    problems.append("reconnect effects=\(result.effects) expected=\(expectedEffects)")
                }
            case 5:
                remote = []
                optimistic = []
                slot = nil
                reconnectCount = 0
                result = reconciler.reset()
                if result.effects != ["reset"] { problems.append("reset effects=\(result.effects)") }
            default:
                // Non-mutating read path via an optimistic upsert of an existing id.
                let id = rng.chance(1, outOf: 2) ? "m\(rng.int(in: 0...7))" : "new-\(rng.int(in: 0...3))"
                let record = WalkieMessageRecord(
                    id: id,
                    clientCreatedAtMs: Double(rng.int(in: 0...4)),
                    text: PropGen.randomText(&rng, maxTokens: 2)
                )
                optimistic.removeAll { $0.id == record.id }
                optimistic.append(record)
                if optimistic.count > WalkieRoomReconciler.maxOptimisticCount {
                    optimistic.removeFirst(optimistic.count - WalkieRoomReconciler.maxOptimisticCount)
                }
                result = reconciler.receiveOptimistic(record)
            }

            let expectedMessages = Self.mergedRecords(remote: remote, optimistic: optimistic)
            if result.messages != expectedMessages {
                problems.append("result messages=\(PropGen.preview(result.messages)) expected=\(PropGen.preview(expectedMessages))")
            }
            if reconciler.messages != expectedMessages {
                problems.append("reconciler.messages mismatch")
            }
            if result.slot != slot || reconciler.currentSlot != slot {
                problems.append("slot=\(String(describing: result.slot)) expected=\(String(describing: slot))")
            }
            if reconciler.reconnectCount != reconnectCount {
                problems.append("reconnectCount=\(reconciler.reconnectCount) expected=\(reconnectCount)")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(seed: seed, step: step, problems.joined(separator: "; "))
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    private static func firstNonEmpty(_ candidates: String?...) -> String? {
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }

    @Test("WalkieServerEvent decodes 500 seeded frame payloads to exact event values")
    func walkieServerEventProperties() throws {
        let seed = Self.eventSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<500 {
            var payload: [String: Any]
            let expected: WalkieServerEvent
            switch step % 10 {
            case 0:
                payload = ["type": "snapshot"]
                let includeRoom = rng.chance(3, outOf: 4)
                let room = WireSerializationPropertyTests.randomWalkieRoom(&rng)
                if includeRoom { payload["room"] = try WireSerializationPropertyTests.jsonObject(room) }
                let slotRaw: String? = rng.chance(3, outOf: 4) ? rng.pick(["creator", "partner", "bogus"]) : nil
                if let slotRaw { payload["slot"] = slotRaw }
                let members: [String: WalkieRoomMember]? = rng.chance(1, outOf: 2)
                    ? ["m0": WireSerializationPropertyTests.randomWalkieMember(&rng)]
                    : nil
                if let members { payload["members"] = try WireSerializationPropertyTests.jsonObject(members) }
                let messages: [WalkieMessage]? = rng.chance(1, outOf: 2)
                    ? [WireSerializationPropertyTests.randomWalkieMessage(&rng)]
                    : nil
                if let messages { payload["messages"] = try WireSerializationPropertyTests.jsonObject(messages) }
                if includeRoom, let slotRaw, let decodedSlot = WalkieMemberSlot(rawValue: slotRaw) {
                    expected = .snapshot(
                        room: room,
                        slot: decodedSlot,
                        members: members ?? [:],
                        messages: messages ?? []
                    )
                } else {
                    expected = .unknown("snapshot")
                }
            case 1:
                payload = ["type": "roomUpdated"]
                if rng.chance(3, outOf: 4) {
                    let room = WireSerializationPropertyTests.randomWalkieRoom(&rng)
                    payload["room"] = try WireSerializationPropertyTests.jsonObject(room)
                    expected = .roomUpdated(room)
                } else {
                    expected = .unknown("roomUpdated")
                }
            case 2:
                payload = ["type": "memberUpdated"]
                if rng.chance(3, outOf: 4) {
                    let member = WireSerializationPropertyTests.randomWalkieMember(&rng)
                    payload["member"] = try WireSerializationPropertyTests.jsonObject(member)
                    expected = .memberUpdated(member)
                } else {
                    expected = .unknown("memberUpdated")
                }
            case 3:
                payload = ["type": "messageCreated"]
                if rng.chance(3, outOf: 4) {
                    let message = WireSerializationPropertyTests.randomWalkieMessage(&rng)
                    payload["message"] = try WireSerializationPropertyTests.jsonObject(message)
                    let room: WalkieRoom? = rng.chance(1, outOf: 2)
                        ? WireSerializationPropertyTests.randomWalkieRoom(&rng)
                        : nil
                    if let room { payload["room"] = try WireSerializationPropertyTests.jsonObject(room) }
                    expected = .messageCreated(message: message, room: room)
                } else {
                    expected = .unknown("messageCreated")
                }
            case 4:
                payload = ["type": "messageUpdated"]
                if rng.chance(3, outOf: 4) {
                    let message = WireSerializationPropertyTests.randomWalkieMessage(&rng)
                    payload["message"] = try WireSerializationPropertyTests.jsonObject(message)
                    expected = .messageUpdated(message)
                } else {
                    expected = .unknown("messageUpdated")
                }
            case 5:
                payload = ["type": "messagesCleared"]
                expected = .messagesCleared
            case 6:
                payload = ["type": "pong"]
                expected = .pong
            case 7:
                payload = ["type": "error"]
                let errorRaw: String? = rng.chance(2, outOf: 3) ? rng.pick(["", "   ", "boom", "  busy  "]) : nil
                if let errorRaw { payload["error"] = errorRaw }
                let messageRaw: String? = rng.chance(2, outOf: 3) ? rng.pick(["", "  ", "fallback"]) : nil
                if let messageRaw { payload["message"] = messageRaw }
                expected = .error(Self.firstNonEmpty(errorRaw, messageRaw) ?? "Walkie connection error.")
            case 8:
                let type = "future_\(rng.int(in: 0...99))"
                payload = ["type": type, "extra": rng.int(in: 0...10)]
                expected = .unknown(type)
            default:
                payload = ["type": "snapshot"]
                expected = .unknown("snapshot")
            }

            let data = try JSONSerialization.data(withJSONObject: payload)
            do {
                let decoded = try WalkieServerEvent.decode(from: data)
                if decoded != expected {
                    failure = PropCheck.message(
                        seed: seed,
                        step: step,
                        "payload=\(String(decoding: data, as: UTF8.self)) decoded=\(PropGen.preview(decoded)) expected=\(PropGen.preview(expected))"
                    )
                    break
                }
            } catch {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "decode threw \(error) payload=\(String(decoding: data, as: UTF8.self))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Golden Walkie event, DTO, URL, and formatting fixtures")
    func goldenWalkieFixtures() throws {
        let roomJSON = #"{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1","tone":"couple","partnerLanguage":"en"}"#
        let badSlotDTO = try JSONDecoder().decode(
            WalkieRoomResponseDTO.self,
            from: Data(#"{"room":\#(roomJSON),"slot":"bogus"}"#.utf8)
        )
        #expect(badSlotDTO.slot == .partner)
        #expect(badSlotDTO.members.isEmpty)
        #expect(badSlotDTO.messages.isEmpty)
        #expect(badSlotDTO.memberToken == nil)

        let messageJSON = #"{"id":"m1","senderUid":"u1","senderSlot":"creator","senderName":"Alex","sourceLang":"en","targetLang":"th","originalText":"Hi","translatedText":"สวัสดี","tone":"couple","clientCreatedAtMs":1000}"#
        let created = try WalkieServerEvent.decode(
            from: Data(#"{"type":"messageCreated","message":\#(messageJSON),"room":\#(roomJSON)}"#.utf8)
        )
        guard case .messageCreated(let message, let room) = created else {
            Issue.record("Expected messageCreated")
            return
        }
        #expect(message.id == "m1")
        #expect(message.translatedText == "สวัสดี")
        #expect(room?.roomCode == "KH7M4P")

        #expect(try WalkieServerEvent.decode(from: Data(#"{"type":"pong"}"#.utf8)) == .pong)
        #expect(try WalkieServerEvent.decode(from: Data(#"{"type":"messagesCleared"}"#.utf8)) == .messagesCleared)
        #expect(
            try WalkieServerEvent.decode(from: Data(#"{"type":"error","message":"  offline  "}"#.utf8))
                == .error("offline")
        )
        #expect(
            try WalkieServerEvent.decode(from: Data(#"{"type":"futureEvent"}"#.utf8))
                == .unknown("futureEvent")
        )
        #expect(
            try WalkieServerEvent.decode(from: Data(#"{"type":"snapshot"}"#.utf8))
                == .unknown("snapshot")
        )

        #expect(WalkieLogic.normalizeRoomCode(" ab-12cd ") == "AB12CD")
        #expect(WalkieLogic.isValidRoomCode("AB12CD"))
        #expect(!WalkieLogic.isValidRoomCode("ab12cd"))
        #expect(
            WalkieLogic.buildWalkieInviteUrl(origin: "https://khuu.sml.ee///", roomCode: "ab-12cd")
                == "https://khuu.sml.ee/?mode=walkie&room=AB12CD"
        )
        #expect(
            WalkieLogic.parseWalkieDeepLink("?mode=walkie&room=ab-12cd")
                == WalkieDeepLink(openWalkie: true, roomCode: "AB12CD")
        )
        #expect(
            WalkieLogic.parseWalkieDeepLink("?room=short")
                == WalkieDeepLink(openWalkie: false, roomCode: nil)
        )
        #expect(
            WalkieLogic.parseWalkieDeepLink("mode=walkie&room=KH7M4P")
                == WalkieDeepLink(openWalkie: true, roomCode: "KH7M4P")
        )
        #expect(WalkieLogic.resolveWalkieLanguages(myLang: .th, partnerNonThaiLang: .et) == (.th, .et))
        #expect(WalkieLogic.resolveWalkieLanguages(myLang: .en, partnerNonThaiLang: .et) == (.en, .th))
        #expect(WalkieLogic.resolveWalkieLanguages(myLang: .et, partnerNonThaiLang: .en) == (.et, .th))

        #expect(WalkieLogic.formatWalkieActionError(message: "  Server busy  ", fallback: "Fallback") == "Server busy")
        #expect(WalkieLogic.formatWalkieActionError(message: #"{"error":"  Room full  "}"#, fallback: "Fallback") == "Room full")
        #expect(WalkieLogic.formatWalkieActionError(message: #"{"error":"permission denied"}"#, fallback: "Fallback") == "Fallback")
        #expect(WalkieLogic.formatWalkieActionError(message: "missing or insufficient permissions", fallback: "Fallback") == "Fallback")
        #expect(WalkieLogic.formatWalkieActionError(message: "   ", fallback: "Fallback") == "Fallback")

        #expect(WalkieLogic.makeClientMessageId(nowMs: 1_765_860_025_000, nonce: "AB-12cd_34-EF56") == "msg_c_1765860025000_ab12cd34ef56")
        #expect(WalkieLogic.shouldSendWalkieOnRelease(pressDurationMs: 500, wasAlreadyRecordingOnPress: false))
        #expect(!WalkieLogic.shouldSendWalkieOnRelease(pressDurationMs: 499, wasAlreadyRecordingOnPress: false))
        #expect(!WalkieLogic.shouldSendWalkieOnRelease(pressDurationMs: 1000, wasAlreadyRecordingOnPress: true))
    }
}
