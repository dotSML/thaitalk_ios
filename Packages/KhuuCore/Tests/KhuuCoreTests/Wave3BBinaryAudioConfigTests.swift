import Foundation
import Testing
@testable import KhuuCore

@Suite("Wave 3B binary audio and dev config wiring")
struct Wave3BBinaryAudioConfigTests {
    @Test("ClientDevConfig binaryAudioEnabled defaults true for legacy JSON and round-trips explicit false")
    func clientDevConfigBinaryAudioDefaultAndRoundTrip() throws {
        let legacy = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"echoCancellation":false}"#.utf8)
        )
        #expect(legacy.binaryAudioEnabled == true)
        #expect(legacy.echoCancellation == false)

        let missing = try JSONDecoder().decode(ClientDevConfig.self, from: Data(#"{}"#.utf8))
        #expect(missing.binaryAudioEnabled == true)

        var disabled = ClientDevConfig()
        disabled.binaryAudioEnabled = false
        let encoded = try JSONEncoder().encode(disabled)
        let object = try #require(
            JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        )
        #expect(object["binaryAudioEnabled"] as? Bool == false)
        let decoded = try JSONDecoder().decode(ClientDevConfig.self, from: encoded)
        #expect(decoded == disabled)
        #expect(decoded.binaryAudioEnabled == false)

        let explicitTrue = try JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"binaryAudioEnabled":true}"#.utf8)
        )
        #expect(explicitTrue.binaryAudioEnabled == true)

        // Malformed boolean values fall back to the default through decode failure or true.
        let malformed = try? JSONDecoder().decode(
            ClientDevConfig.self,
            from: Data(#"{"binaryAudioEnabled":"no"}"#.utf8)
        )
        #expect(malformed == nil)
    }

    @Test("Raw ready negotiation requires binaryAudio=true and capability.negotiated=true")
    func readyNegotiationParser() {
        let bothTrue = #"{"type":"ready","model":"soniox","binaryAudio":true,"binaryAudioCapability":{"protocol":"kpa1","version":1,"negotiated":true,"sampleRate":16000}}"#
        #expect(LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(bothTrue.utf8)))

        let capabilityMissing = #"{"type":"ready","model":"soniox","binaryAudio":true}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(capabilityMissing.utf8)))

        let binaryFalse = #"{"type":"ready","model":"soniox","binaryAudio":false,"binaryAudioCapability":{"negotiated":true}}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(binaryFalse.utf8)))

        let negotiatedFalse = #"{"type":"ready","model":"soniox","binaryAudio":true,"binaryAudioCapability":{"negotiated":false}}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(negotiatedFalse.utf8)))

        let absent = #"{"type":"ready","model":"soniox"}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(absent.utf8)))

        let nonReady = #"{"type":"pong","binaryAudio":true,"binaryAudioCapability":{"negotiated":true}}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(nonReady.utf8)))

        let malformedType = #"{"type":"ready","binaryAudio":"true","binaryAudioCapability":{"negotiated":true}}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(malformedType.utf8)))

        let malformedCapability = #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":"yes"}"#
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(malformedCapability.utf8)))

        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data("not-json".utf8)))
        #expect(!LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data()))
    }

    @Test("BufferedOutboundFrame accounts for binary payload bytes and emptiness")
    func bufferedOutboundFrameBinaryAccounting() {
        let jsonFallback = #"{"audio":"AQI="}"#
        let binaryPayload = Data([1, 2])
        let frame = BufferedOutboundFrame(
            payload: jsonFallback,
            isAudio: true,
            durationMs: 10,
            sequence: 7,
            binaryPayload: binaryPayload
        )
        #expect(frame.payload == jsonFallback)
        #expect(frame.binaryPayload == binaryPayload)
        #expect(frame.byteCount == binaryPayload.count)
        #expect(frame.byteCount == 2)

        let previousOrder = BufferedOutboundFrame(
            payload: jsonFallback,
            binaryPayload: binaryPayload,
            isAudio: true,
            durationMs: 10,
            sequence: 7
        )
        #expect(previousOrder == frame)

        let explicitBytes = BufferedOutboundFrame(
            payload: jsonFallback,
            isAudio: true,
            byteCount: 99,
            binaryPayload: binaryPayload
        )
        #expect(explicitBytes.byteCount == 99)

        // Empty payload is still queued when a binary payload exists.
        let binaryOnly = BufferedOutboundFrame(
            payload: "",
            isAudio: true,
            binaryPayload: Data([9, 8, 7, 6])
        )
        #expect(binaryOnly.byteCount == 4)
        var buffer = BoundedOutboundRingBuffer(
            maxFrames: 10,
            maxBytes: 100,
            maxDurationMs: 1_000
        )
        buffer.append(binaryOnly)
        #expect(buffer.count == 1)
        #expect(buffer.health().bufferedBytes == 4)
        let drained = buffer.drain()
        #expect(drained.count == 1)
        #expect(drained.first?.binaryPayload == Data([9, 8, 7, 6]))
        #expect(drained.first?.payload == "")
        #expect(buffer.isEmpty)

        // Byte cap eviction and drop counters use binary payload byte counts.
        var bounded = BoundedOutboundRingBuffer(
            maxFrames: 10,
            maxBytes: 5,
            maxDurationMs: 1_000
        )
        let older = BufferedOutboundFrame(
            payload: #"{"audio":"AAAA"}"#,
            isAudio: true,
            byteCount: nil,
            durationMs: 0,
            sequence: 1,
            binaryPayload: Data([1, 2, 3, 4])
        )
        let newer = BufferedOutboundFrame(
            payload: #"{"audio":"AQI="}"#,
            isAudio: true,
            durationMs: 0,
            sequence: 2,
            binaryPayload: Data([5, 6, 7, 8])
        )
        bounded.append(older)
        bounded.append(newer)
        let health = bounded.health()
        #expect(health.bufferedBytes == 4)
        #expect(health.droppedFrames == 1)
        #expect(health.droppedBytes == 4)
        #expect(bounded.drain().map(\.sequence) == [2])

        // Requeueing preserves binary payloads in FIFO order.
        var replay = BoundedOutboundRingBuffer(
            maxFrames: 10,
            maxBytes: 100,
            maxDurationMs: 1_000
        )
        replay.append(newer)
        replay.prepend(contentsOf: [older])
        let replayed = replay.drain()
        #expect(replayed.map(\.sequence) == [1, 2])
        #expect(replayed.map(\.binaryPayload) == [older.binaryPayload, newer.binaryPayload])
    }
}
