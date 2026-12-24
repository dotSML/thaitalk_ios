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

    private func setUInt32LE(_ value: UInt32, in bytes: inout [UInt8], at offset: Int) {
        bytes[offset] = UInt8(truncatingIfNeeded: value)
        bytes[offset + 1] = UInt8(truncatingIfNeeded: value >> 8)
        bytes[offset + 2] = UInt8(truncatingIfNeeded: value >> 16)
        bytes[offset + 3] = UInt8(truncatingIfNeeded: value >> 24)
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
        setUInt32LE(0, in: &zeroLength, at: 16)
        expectDecodeError(Data(zeroLength), .invalidPayloadLength(0))

        // Odd payload length (3 bytes).
        var oddFrame = Array(try validFrameData(pcm16LE: Data([1, 2])))
        setUInt32LE(3, in: &oddFrame, at: 16)
        oddFrame.append(3)
        expectDecodeError(Data(oddFrame), .oddPayloadLength(3))

        // Declared payload larger than protocol max.
        var oversizedDeclared = Array(try validFrameData())
        let tooLarge = UInt32(LiveBinaryTtsFrame.maxPayloadBytes + 2)
        setUInt32LE(tooLarge, in: &oversizedDeclared, at: 16)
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
        setUInt32LE(4, in: &mismatch, at: 16)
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

@Suite("KPA1 binary audio frame codec")
struct BinaryAudioFrameTests {
    private func expectDecodeError(
        _ data: Data,
        _ expected: LiveBinaryAudioFrameCodecError
    ) {
        do {
            _ = try LiveBinaryAudioFrame.decode(data)
            Issue.record("Expected decode error \(expected)")
        } catch let error as LiveBinaryAudioFrameCodecError {
            #expect(error == expected)
        } catch {
            Issue.record("Unexpected error type: \(error)")
        }
    }

    private func validFrameData(
        sampleRate: Int = 16_000,
        sequence: UInt32 = 7,
        pcm16LE: Data = Data([0x22, 0x22, 0x23, 0x23])
    ) throws -> Data {
        try LiveBinaryAudioFrame(
            sampleRate: sampleRate,
            sequence: sequence,
            pcm16LE: pcm16LE
        ).encode()
    }

    private func patched(_ data: Data, _ changes: [(Int, UInt8)]) -> Data {
        var bytes = [UInt8](data)
        for (offset, value) in changes {
            bytes[offset] = value
        }
        return Data(bytes)
    }

    private func patchedLength(_ data: Data, _ value: UInt32) -> Data {
        patched(data, [
            (16, UInt8(truncatingIfNeeded: value)),
            (17, UInt8(truncatingIfNeeded: value >> 8)),
            (18, UInt8(truncatingIfNeeded: value >> 16)),
            (19, UInt8(truncatingIfNeeded: value >> 24)),
        ])
    }

    @Test("KPA1 constants match the locked wire specification")
    func constants() {
        #expect(LiveBinaryAudioFrame.magicBytes == [0x4B, 0x50, 0x41, 0x31])
        #expect(LiveBinaryAudioFrame.magicString == "KPA1")
        #expect(LiveBinaryAudioFrame.version == 1)
        #expect(LiveBinaryAudioFrame.pcm16FrameType == 1)
        #expect(LiveBinaryAudioFrame.headerByteCount == 20)
        #expect(LiveBinaryAudioFrame.supportedSampleRates == [8_000, 16_000])
        #expect(LiveBinaryAudioFrame.maxPayloadBytes == 256 * 1024)
        #expect(LiveBinaryAudioFrame.maxFrameBytes == 20 + 256 * 1024)
        #expect(LiveBinaryAudioFrame.queryParameterName == "binaryAudio")
        #expect(LiveBinaryAudioFrame.negotiatedQueryValue == "1")
    }

    @Test("KPA1 header layout is little-endian for both sample rates and round-trips")
    func headerLayoutAndRoundTrip() throws {
        let pcm = Data((0..<640).map { UInt8(truncatingIfNeeded: $0) })
        let frame = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 0x0102_0304,
            pcm16LE: pcm
        )
        let data = frame.encode()
        #expect(data.count == LiveBinaryAudioFrame.headerByteCount + pcm.count)
        #expect(Array(data[0..<4]) == [0x4B, 0x50, 0x41, 0x31])
        #expect(data[4] == 1)
        #expect(data[5] == 1)
        #expect(Array(data[6..<8]) == [0x00, 0x00])
        #expect(Array(data[8..<12]) == [0x80, 0x3E, 0x00, 0x00]) // 16_000 LE
        #expect(Array(data[12..<16]) == [0x04, 0x03, 0x02, 0x01]) // sequence LE
        #expect(Array(data[16..<20]) == [0x80, 0x02, 0x00, 0x00]) // 640 LE
        #expect(Data(data[20...]) == pcm)
        #expect(try LiveBinaryAudioFrame.decode(data) == frame)

        let narrow = try LiveBinaryAudioFrame(
            sampleRate: 8_000,
            sequence: 0xFFFF_FFFE,
            pcm16LE: Data([0x01, 0x02])
        )
        let narrowData = narrow.encode()
        #expect(Array(narrowData[8..<12]) == [0x40, 0x1F, 0x00, 0x00]) // 8_000 LE
        #expect(Array(narrowData[12..<16]) == [0xFE, 0xFF, 0xFF, 0xFF])
        #expect(Array(narrowData[16..<20]) == [0x02, 0x00, 0x00, 0x00])
        let decodedNarrow = try LiveBinaryAudioFrame.decode(narrowData)
        #expect(decodedNarrow == narrow)
        #expect(decodedNarrow.sampleRate == 8_000)
        #expect(decodedNarrow.sequence == 0xFFFF_FFFE)
        #expect(decodedNarrow.pcm16LE == Data([0x01, 0x02]))

        // Static encode helper mirrors the initializer and validation.
        #expect(try LiveBinaryAudioFrame.encode(pcm16LE: Data([1, 2]), sampleRate: 8_000, sequence: 9) ==
            LiveBinaryAudioFrame(sampleRate: 8_000, sequence: 9, pcm16LE: Data([1, 2])).encode())
        #expect(throws: LiveBinaryAudioFrameCodecError.unsupportedSampleRate(24_000)) {
            _ = try LiveBinaryAudioFrame.encode(pcm16LE: Data([1, 2]), sampleRate: 24_000)
        }
    }

    @Test("KPA1 base64 and JSON fallback helpers re-encode the same PCM payload")
    func base64AndJSONHelpers() throws {
        let frame = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 3,
            pcm16LE: Data([1, 2, 3, 4])
        )
        #expect(frame.base64PCM == Data([1, 2, 3, 4]).base64EncodedString())
        if case .audio(let base64Pcm) = frame.clientLiveFrame {
            #expect(base64Pcm == frame.base64PCM)
        } else {
            Issue.record("Expected .audio client frame, got \(frame.clientLiveFrame)")
        }
        #expect(try frame.encodeClientJSON() == #"{"audio":"\#(frame.base64PCM)"}"#)
    }

    @Test("fromBase64PCM accepts trimmed canonical base64 and rejects invalid, odd, and short payloads")
    func fromBase64PCM() throws {
        let trimmed = try LiveBinaryAudioFrame.fromBase64PCM(
            " \nAQI=\t ",
            sampleRate: 8_000,
            sequence: 42
        )
        #expect(trimmed.sampleRate == 8_000)
        #expect(trimmed.sequence == 42)
        #expect(trimmed.pcm16LE == Data([1, 2]))

        let cases: [String] = [
            "",
            "   \n\t",
            "!!!",
            "AQ I=", // embedded whitespace is not stripped
            "AQI",   // missing padding
            "AQ==",  // 1 byte (< 2)
            "AQID",  // 3 bytes (odd)
        ]
        for raw in cases {
            do {
                _ = try LiveBinaryAudioFrame.fromBase64PCM(raw)
                Issue.record("Expected invalidBase64 for \(raw.debugDescription)")
            } catch let error as LiveBinaryAudioFrameCodecError {
                #expect(error == .invalidBase64)
            } catch {
                Issue.record("Unexpected error type: \(error)")
            }
        }

        // Base64 validation precedes constructor sample-rate validation.
        do {
            _ = try LiveBinaryAudioFrame.fromBase64PCM("AQI=", sampleRate: 24_000)
            Issue.record("Expected unsupportedSampleRate")
        } catch let error as LiveBinaryAudioFrameCodecError {
            #expect(error == .unsupportedSampleRate(24_000))
        } catch {
            Issue.record("Unexpected error type: \(error)")
        }
    }

    @Test("decode enforces truncation and actual-size limits before header validation")
    func decodeFrameExtentPrecedence() throws {
        expectDecodeError(Data(), .truncatedFrame(expected: 20, actual: 0))
        expectDecodeError(Data(repeating: 0, count: 19), .truncatedFrame(expected: 20, actual: 19))

        // Actual frame larger than maxFrameBytes wins over invalid magic/version bytes.
        let oversizedActual = Data(count: LiveBinaryAudioFrame.maxFrameBytes + 1)
        expectDecodeError(
            oversizedActual,
            .oversizedPayload(LiveBinaryAudioFrame.maxPayloadBytes + 1, max: LiveBinaryAudioFrame.maxPayloadBytes)
        )

        // Exactly maxFrameBytes is accepted when header/payload are valid.
        let maxFrame = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 123,
            pcm16LE: Data(count: LiveBinaryAudioFrame.maxPayloadBytes)
        )
        #expect(maxFrame.encode().count == LiveBinaryAudioFrame.maxFrameBytes)
        #expect(try LiveBinaryAudioFrame.decode(maxFrame.encode()) == maxFrame)
    }

    @Test("decode error precedence follows header field order and rejects all 11 error cases")
    func decodeHeaderAndPayloadErrorPrecedence() throws {
        // All-zero 20-byte buffer has valid extent but invalid magic.
        expectDecodeError(Data(count: 20), .invalidMagic)

        // Magic wins over version/type/flags/sample rate.
        let prefixOnly = try validFrameData()
        expectDecodeError(
            patched(prefixOnly, [(0, 0x00), (4, 9), (5, 9), (7, 1), (8, 0xFF), (16, 0)]),
            .invalidMagic
        )

        // Version wins over type/flags/sample rate/payload.
        expectDecodeError(
            patched(try validFrameData(), [(4, 2), (5, 9), (7, 1), (8, 0xFF)]),
            .unsupportedVersion(2)
        )

        // Frame type wins over flags/sample rate/payload.
        expectDecodeError(
            patched(try validFrameData(), [(5, 7), (7, 1), (8, 0xFF)]),
            .unsupportedFrameType(7)
        )

        // Flags are little-endian UInt16 (bytes 6 low, 7 high) and win over sample rate.
        expectDecodeError(
            patched(try validFrameData(), [(6, 0x02), (7, 0x01), (8, 0xFF)]),
            .unsupportedFlags(0x0102)
        )
        expectDecodeError(
            patched(try validFrameData(), [(6, 0x00), (7, 0x01), (8, 0xFF)]),
            .unsupportedFlags(0x0100)
        )

        // Sample rate wins over payload length.
        expectDecodeError(
            patched(try validFrameData(), [(8, 0xC0), (9, 0x5D), (10, 0), (11, 0), (16, 0), (17, 0), (18, 0), (19, 0)]),
            .unsupportedSampleRate(24_000)
        )
        expectDecodeError(
            patched(try validFrameData(), [(8, 0xFF), (9, 0xFF), (10, 0xFF), (11, 0xFF)]),
            .unsupportedSampleRate(UInt32.max)
        )

        // Zero declared payload length.
        let headerOnly = patchedLength(
            Data(try validFrameData(pcm16LE: Data([1, 2])).prefix(20)),
            0
        )
        expectDecodeError(headerOnly, .invalidPayloadLength(0))

        // Declared payload > protocol max wins over odd-length check.
        let oddOversizedDeclared = patchedLength(
            Data(try validFrameData(pcm16LE: Data([1, 2])).prefix(20)) + Data([1, 2]),
            UInt32(LiveBinaryAudioFrame.maxPayloadBytes + 1)
        )
        expectDecodeError(
            oddOversizedDeclared,
            .oversizedPayload(LiveBinaryAudioFrame.maxPayloadBytes + 1, max: LiveBinaryAudioFrame.maxPayloadBytes)
        )
        let hugeDeclared = patchedLength(
            Data(try validFrameData(pcm16LE: Data([1, 2])).prefix(20)) + Data([1, 2]),
            UInt32.max
        )
        expectDecodeError(
            hugeDeclared,
            .oversizedPayload(Int(UInt32.max), max: LiveBinaryAudioFrame.maxPayloadBytes)
        )

        // Odd declared payload wins over actual length mismatch.
        let oddDeclared = patchedLength(
            Data(try validFrameData(pcm16LE: Data([1, 2])).prefix(20)),
            3
        )
        expectDecodeError(oddDeclared, .oddPayloadLength(3))
        let oddActual = patchedLength(
            Data(try validFrameData(pcm16LE: Data([1, 2])).prefix(20)) + Data([1, 2, 3]),
            3
        )
        expectDecodeError(oddActual, .oddPayloadLength(3))

        // Even declared length that mismatches remaining bytes.
        let shortRemaining = patchedLength(
            Data(try validFrameData(pcm16LE: Data([1, 2])).prefix(20)) + Data([1, 2]),
            4
        )
        expectDecodeError(shortRemaining, .payloadLengthMismatch(expected: 4, actual: 2))
        let extraRemaining = patchedLength(
            Data(try validFrameData(pcm16LE: Data([0, 0, 0, 0])).prefix(20)) + Data([1, 2, 3, 4]),
            2
        )
        expectDecodeError(extraRemaining, .payloadLengthMismatch(expected: 2, actual: 4))
    }

    @Test("init validates sample rate, empty/odd/oversized payload precedence and clamping")
    func initValidation() throws {
        #expect(throws: LiveBinaryAudioFrameCodecError.unsupportedSampleRate(24_000)) {
            _ = try LiveBinaryAudioFrame(sampleRate: 24_000, pcm16LE: Data([1, 2]))
        }
        #expect(throws: LiveBinaryAudioFrameCodecError.unsupportedSampleRate(0)) {
            _ = try LiveBinaryAudioFrame(sampleRate: -1, pcm16LE: Data([1, 2]))
        }
        #expect(throws: LiveBinaryAudioFrameCodecError.unsupportedSampleRate(UInt32.max)) {
            _ = try LiveBinaryAudioFrame(sampleRate: Int.max, pcm16LE: Data([1, 2]))
        }
        // Sample-rate check precedes empty payload check.
        #expect(throws: LiveBinaryAudioFrameCodecError.unsupportedSampleRate(24_000)) {
            _ = try LiveBinaryAudioFrame(sampleRate: 24_000, pcm16LE: Data())
        }
        #expect(throws: LiveBinaryAudioFrameCodecError.invalidPayloadLength(0)) {
            _ = try LiveBinaryAudioFrame(pcm16LE: Data())
        }
        #expect(throws: LiveBinaryAudioFrameCodecError.oddPayloadLength(3)) {
            _ = try LiveBinaryAudioFrame(pcm16LE: Data([1, 2, 3]))
        }
        // Odd oversized payload reports oddPayloadLength before oversizedPayload.
        #expect(throws: LiveBinaryAudioFrameCodecError.oddPayloadLength(
            LiveBinaryAudioFrame.maxPayloadBytes + 1
        )) {
            _ = try LiveBinaryAudioFrame(
                pcm16LE: Data(count: LiveBinaryAudioFrame.maxPayloadBytes + 1)
            )
        }
        #expect(throws: LiveBinaryAudioFrameCodecError.oversizedPayload(
            LiveBinaryAudioFrame.maxPayloadBytes + 2,
            max: LiveBinaryAudioFrame.maxPayloadBytes
        )) {
            _ = try LiveBinaryAudioFrame(
                pcm16LE: Data(count: LiveBinaryAudioFrame.maxPayloadBytes + 2)
            )
        }
        // Exact max payload is accepted.
        #expect(
            try LiveBinaryAudioFrame(
                pcm16LE: Data(count: LiveBinaryAudioFrame.maxPayloadBytes)
            ).pcm16LE.count == LiveBinaryAudioFrame.maxPayloadBytes
        )
    }

    @Test("readyNegotiatesBinaryAudio tolerates malformed nested negotiation shapes conservatively")
    func readyNegotiationMalformedShapes() {
        let cases: [String] = [
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":null}"#,
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":[]}"#,
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{}}"#,
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"negotiated":null}}"#,
            #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"negotiated":"true"}}"#,
            #"{"type":"ready","binaryAudio":null,"binaryAudioCapability":{"negotiated":true}}"#,
            #"{"binaryAudio":true,"binaryAudioCapability":{"negotiated":true}}"#,
            #"{"type":42,"binaryAudio":true,"binaryAudioCapability":{"negotiated":true}}"#,
            #"[]"#,
            #"not-json"#,
        ]
        for json in cases {
            #expect(
                !LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(json.utf8)),
                "Expected false for \(json)"
            )
        }
        let ok = #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"protocol":"kpa1","negotiated":true,"sampleRate":8000},"extra":{"x":1}}"#
        #expect(LiveBinaryAudioFrame.readyNegotiatesBinaryAudio(from: Data(ok.utf8)))
    }
}
