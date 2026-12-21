import Foundation
import Testing
@testable import KhuuCore

@Suite("KPT1 binary TTS frame codec")
struct BinaryTtsFrameTests {
    private func expectDecodeError(
        _ data: Data,
        _ expected: LiveBinaryTtsFrameCodecError
    ) {
        do {
            _ = try LiveBinaryTtsFrame.decode(data)
            Issue.record("Expected decode error \(expected)")
        } catch let error as LiveBinaryTtsFrameCodecError {
            #expect(error == expected)
        } catch {
            Issue.record("Unexpected error type: \(error)")
        }
    }

    private func validFrameData(
        sampleRate: Int = 24_000,
        turnId: Int = 7,
        targetLang: LanguageCode? = .th,
        pcm16LE: Data = Data(repeating: 0x22, count: 640)
    ) throws -> Data {
        try LiveBinaryTtsFrame(
            sampleRate: sampleRate,
            turnId: turnId,
            targetLang: targetLang,
            pcm16LE: pcm16LE
        ).encode()
    }

    @Test("KPT1 constants match the locked wire specification")
    func constants() {
        #expect(LiveBinaryTtsFrame.magicBytes == [0x4B, 0x50, 0x54, 0x31])
        #expect(LiveBinaryTtsFrame.magicString == "KPT1")
        #expect(LiveBinaryTtsFrame.version == 1)
        #expect(LiveBinaryTtsFrame.pcm16FrameType == 1)
        #expect(LiveBinaryTtsFrame.headerByteCount == 20)
        #expect(LiveBinaryTtsFrame.supportedSampleRates == [24_000])
        #expect(LiveBinaryTtsFrame.maxPayloadBytes == 512 * 1024)
        #expect(LiveBinaryTtsFrame.maxFrameBytes == 20 + 512 * 1024)
        #expect(LiveBinaryTtsFrame.queryParameterName == "binaryTts")
        #expect(LiveBinaryTtsFrame.negotiatedQueryValue == "1")
    }

    @Test("KPT1 header layout is little-endian and decodes all language codes")
    func headerLayoutAndRoundTrip() throws {
        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0) })
        let frame = try LiveBinaryTtsFrame(
            sampleRate: 24_000,
            turnId: 0x0102_0304,
            targetLang: .th,
            pcm16LE: pcm
        )
        let data = frame.encode()
        #expect(data.count == LiveBinaryTtsFrame.headerByteCount + pcm.count)
        #expect(Array(data[0..<4]) == [0x4B, 0x50, 0x54, 0x31])
        #expect(data[4] == 1)
        #expect(data[5] == 1)
        #expect(data[6] == 2) // th
        #expect(data[7] == 0) // flags
        #expect(Array(data[8..<12]) == [0xC0, 0x5D, 0x00, 0x00]) // 24_000 LE
        #expect(Array(data[12..<16]) == [0x04, 0x03, 0x02, 0x01]) // turnId LE
        #expect(Array(data[16..<20]) == [0x80, 0x02, 0x00, 0x00]) // 640 LE
        #expect(Data(data[20...]) == pcm)
        #expect(try LiveBinaryTtsFrame.decode(data) == frame)

        let cases: [(LanguageCode?, UInt8)] = [(nil, 0), (.en, 1), (.th, 2), (.et, 3)]
        for (lang, code) in cases {
            let encoded = try validFrameData(turnId: 42, targetLang: lang, pcm16LE: Data([1, 2]))
            #expect(encoded[6] == code)
            let decoded = try LiveBinaryTtsFrame.decode(encoded)
            #expect(decoded.targetLang == lang)
            #expect(decoded.turnId == 42)
            #expect(decoded.sampleRate == 24_000)
            #expect(decoded.pcm16LE == Data([1, 2]))
        }
    }

    @Test("durationMs matches 24 kHz sample duration")
    func durationMs() throws {
        let oneSecond = try LiveBinaryTtsFrame(
            turnId: 1,
            targetLang: .th,
            pcm16LE: Data(repeating: 0, count: 24_000 * 2)
        )
        #expect(oneSecond.durationMs == 1_000)
        let twentyMs = try LiveBinaryTtsFrame(
            turnId: 2,
            targetLang: .en,
            pcm16LE: Data(repeating: 0, count: 480 * 2)
        )
        #expect(twentyMs.durationMs == 20)
        let tiny = try LiveBinaryTtsFrame(
            turnId: 3,
            targetLang: nil,
            pcm16LE: Data([0, 0])
        )
        #expect(tiny.durationMs == 0)
    }

    @Test("hasMagicPrefix detects KPT1 fast without matching KPA1 or short buffers")
    func magicPrefix() throws {
        let kpt1 = try validFrameData()
        #expect(LiveBinaryTtsFrame.hasMagicPrefix(kpt1))
        #expect(LiveBinaryTtsFrame.hasMagicPrefix(Data([0x4B, 0x50, 0x54, 0x31])))
        #expect(!LiveBinaryTtsFrame.hasMagicPrefix(Data([0x4B, 0x50, 0x41, 0x31]))) // KPA1
        #expect(!LiveBinaryTtsFrame.hasMagicPrefix(Data([0x4B, 0x50, 0x54])))
        #expect(!LiveBinaryTtsFrame.hasMagicPrefix(Data()))
        #expect(!LiveBinaryTtsFrame.hasMagicPrefix(Data(#"{"type":"ready"}"#.utf8)))
    }

    @Test("readyNegotiatesBinaryTts parses additive ready JSON conservatively")
    func readyNegotiation() {
        let enabled = #"{"type":"ready","model":"soniox","binaryTts":true}"#
        #expect(LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(enabled.utf8)))

        let disabled = #"{"type":"ready","model":"soniox","binaryTts":false}"#
        #expect(!LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(disabled.utf8)))

        let absent = #"{"type":"ready","model":"soniox"}"#
        #expect(!LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(absent.utf8)))

        let nonReady = #"{"type":"pong","binaryTts":true}"#
        #expect(!LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(nonReady.utf8)))

        let malformedBool = #"{"type":"ready","binaryTts":"true"}"#
        #expect(!LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(malformedBool.utf8)))

        let malformed = "not-json"
        #expect(!LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data(malformed.utf8)))
        #expect(!LiveBinaryTtsFrame.readyNegotiatesBinaryTts(from: Data()))
    }

    @Test("decode rejects truncated, invalid magic, version, frame type, lang code, flags, and sample rate")
    func decodeHeaderRejections() throws {
        expectDecodeError(Data(), .truncatedFrame(expected: 20, actual: 0))
        expectDecodeError(Data(repeating: 0, count: 19), .truncatedFrame(expected: 20, actual: 19))

        var badMagic = try validFrameData()
        badMagic[0] = 0x00
        expectDecodeError(badMagic, .invalidMagic)

        var badVersion = try validFrameData()
        badVersion[4] = 2
        expectDecodeError(badVersion, .unsupportedVersion(2))

        var badType = try validFrameData()
        badType[5] = 9
        expectDecodeError(badType, .unsupportedFrameType(9))

        var badLang = try validFrameData()
        badLang[6] = 4
        expectDecodeError(badLang, .invalidTargetLangCode(4))

        var badLangHigh = try validFrameData()
        badLangHigh[6] = 255
        expectDecodeError(badLangHigh, .invalidTargetLangCode(255))

        var badFlags = try validFrameData()
        badFlags[7] = 1
        expectDecodeError(badFlags, .unsupportedFlags(1))

        var badRate = try validFrameData()
        badRate[8] = 0x80
        badRate[9] = 0x3E
        badRate[10] = 0
        badRate[11] = 0
        expectDecodeError(badRate, .unsupportedSampleRate(16_000))
    }

    @Test("decode rejects invalid, odd, oversized, and mismatched payload lengths")
    func decodePayloadRejections() throws {
        // Zero payload length in header.
        var zeroLength = Array(try validFrameData())
        zeroLength[16] = 0
        zeroLength[17] = 0
        zeroLength[18] = 0
        zeroLength[19] = 0
        expectDecodeError(Data(zeroLength), .invalidPayloadLength(0))

        // Odd payload length (3 bytes).
        var oddFrame = Array(try validFrameData(pcm16LE: Data([1, 2])))
        oddFrame[16] = 3
        oddFrame[17] = 0
        oddFrame[18] = 0
        oddFrame[19] = 0
        oddFrame.append(3)
        expectDecodeError(Data(oddFrame), .oddPayloadLength(3))

        // Declared payload larger than protocol max.
        var oversizedDeclared = Array(try validFrameData())
        let tooLarge = UInt32(LiveBinaryTtsFrame.maxPayloadBytes + 2)
        oversizedDeclared[16] = UInt8(truncatingIfNeeded: tooLarge)
        oversizedDeclared[17] = UInt8(truncatingIfNeeded: tooLarge >> 8)
        oversizedDeclared[18] = UInt8(truncatingIfNeeded: tooLarge >> 16)
        oversizedDeclared[19] = UInt8(truncatingIfNeeded: tooLarge >> 24)
        expectDecodeError(
            Data(oversizedDeclared),
            .oversizedPayload(LiveBinaryTtsFrame.maxPayloadBytes + 2, max: LiveBinaryTtsFrame.maxPayloadBytes)
        )

        // Actual frame larger than maxFrameBytes.
        expectDecodeError(
            Data(count: LiveBinaryTtsFrame.maxFrameBytes + 1),
            .oversizedPayload(LiveBinaryTtsFrame.maxPayloadBytes + 1, max: LiveBinaryTtsFrame.maxPayloadBytes)
        )

        // Declared 4-byte payload but only 2 bytes follow.
        var mismatch = Array(try validFrameData(pcm16LE: Data([1, 2])))
        mismatch[16] = 4
        expectDecodeError(Data(mismatch), .payloadLengthMismatch(expected: 4, actual: 2))
    }

    @Test("init validates sample rate, turnId, and payload constraints")
    func initValidation() {
        #expect(throws: LiveBinaryTtsFrameCodecError.unsupportedSampleRate(16_000)) {
            _ = try LiveBinaryTtsFrame(sampleRate: 16_000, turnId: 1, pcm16LE: Data([1, 2]))
        }
        #expect(throws: LiveBinaryTtsFrameCodecError.invalidTurnId(-1)) {
            _ = try LiveBinaryTtsFrame(turnId: -1, pcm16LE: Data([1, 2]))
        }
        #expect(throws: LiveBinaryTtsFrameCodecError.invalidTurnId(Int(UInt32.max) + 1)) {
            _ = try LiveBinaryTtsFrame(turnId: Int(UInt32.max) + 1, pcm16LE: Data([1, 2]))
        }
        #expect(throws: LiveBinaryTtsFrameCodecError.invalidPayloadLength(0)) {
            _ = try LiveBinaryTtsFrame(turnId: 1, pcm16LE: Data())
        }
        #expect(throws: LiveBinaryTtsFrameCodecError.oddPayloadLength(3)) {
            _ = try LiveBinaryTtsFrame(turnId: 1, pcm16LE: Data([1, 2, 3]))
        }
        #expect(throws: LiveBinaryTtsFrameCodecError.oversizedPayload(
            LiveBinaryTtsFrame.maxPayloadBytes + 2,
            max: LiveBinaryTtsFrame.maxPayloadBytes
        )) {
            _ = try LiveBinaryTtsFrame(
                turnId: 1,
                pcm16LE: Data(count: LiveBinaryTtsFrame.maxPayloadBytes + 2)
            )
        }
    }
}
