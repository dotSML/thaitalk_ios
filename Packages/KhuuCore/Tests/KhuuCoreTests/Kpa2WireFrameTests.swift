import Foundation
import Testing
@testable import KhuuCore

@Suite("KPA2 binary audio wire frames")
struct Kpa2WireFrameTests {
    private func hexString(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    private func dataFromHex(_ hex: String) -> Data {
        var bytes: [UInt8] = []
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            bytes.append(UInt8(hex[index..<next], radix: 16) ?? 0)
            index = next
        }
        return Data(bytes)
    }

    private func goldenTelemetry() -> Kpa2FrameTelemetry {
        Kpa2FrameTelemetry(
            sileroSpeechProb: 0.75,
            levelerGainDb: 9.25,
            isPlaybackActive: true,
            isVpioConverged: true,
            isImpulseClamped: false
        )
    }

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

    @Test("KPA2 constants and telemetry flag helpers match the wire contract")
    func constants() {
        #expect(LiveBinaryAudioFrame.kpa2MagicBytes == [0x4B, 0x50, 0x41, 0x32])
        #expect(LiveBinaryAudioFrame.kpa2MagicString == "KPA2")
        #expect(LiveBinaryAudioFrame.kpa2Version == 2)
        #expect(LiveBinaryAudioFrame.supportedVersions == [1, 2])
        #expect(Kpa2FrameTelemetry.flagPlaybackActive == 1 << 0)
        #expect(Kpa2FrameTelemetry.flagVpioConverged == 1 << 1)
        #expect(Kpa2FrameTelemetry.flagImpulseClamped == 1 << 2)
        #expect(Kpa2FrameTelemetry.validFlagsMask == 0x07)
        #expect(Kpa2FrameTelemetry.minLevelerGainDb == -32.0)
        #expect(Kpa2FrameTelemetry.maxLevelerGainDb == 31.75)
    }

    @Test("KPA2 crosses the language boundary on the shared golden byte vector")
    func goldenByteVector() throws {
        let pcm = Data([0x01, 0x02, 0xFE, 0xFF])
        let telemetry = goldenTelemetry()
        let goldenHex = "4b5041320213bf25803e00002a000000040000000102feff"
        let frame = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 42,
            pcm16LE: pcm,
            telemetry: telemetry
        )
        let encoded = frame.encode()
        #expect(encoded.count == 24)
        #expect(hexString(encoded) == goldenHex)
        #expect(encoded[0] == 0x4B)
        #expect(encoded[1] == 0x50)
        #expect(encoded[2] == 0x41)
        #expect(encoded[3] == 0x32)
        #expect(encoded[4] == 2)
        #expect(encoded[5] == 0x13)
        #expect(encoded[6] == 0xBF)
        #expect(encoded[7] == 0x25)
        #expect(frame.protocolVersion == 2)
        #expect(frame.telemetry == telemetry)
        #expect(
            try LiveBinaryAudioFrame.encode(
                pcm16LE: pcm,
                sampleRate: 16_000,
                sequence: 42,
                telemetry: telemetry
            ) == encoded
        )

        let expectedDecoded = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 42,
            pcm16LE: pcm,
            telemetry: Kpa2FrameTelemetry(
                sileroSpeechProb: 191.0 / 255.0,
                levelerGainDb: 9.25,
                isPlaybackActive: true,
                isVpioConverged: true,
                isImpulseClamped: false
            )
        )
        for input in [encoded, dataFromHex(goldenHex)] {
            let decoded = try LiveBinaryAudioFrame.decode(input)
            #expect(decoded.sampleRate == 16_000)
            #expect(decoded.sequence == 42)
            #expect(decoded.pcm16LE == pcm)
            #expect(decoded.protocolVersion == 2)
            #expect(decoded.telemetry?.sileroSpeechProb == 191.0 / 255.0)
            #expect(decoded.telemetry?.levelerGainDb == 9.25)
            #expect(decoded.telemetry?.isPlaybackActive == true)
            #expect(decoded.telemetry?.isVpioConverged == true)
            #expect(decoded.telemetry?.isImpulseClamped == false)
            #expect(decoded == expectedDecoded)
        }
    }

    @Test("KPA2 negative gain, clamping, and JS Math.round boundary quantization match")
    func quantizationAndClamping() throws {
        let pcm = Data([0x01, 0x02])
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(0.75) == 191)
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(0.5 / 255.0) == 1)
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(2.0) == 255)
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(-1.0) == 0)
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(.nan) == 0)
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(.infinity) == 255)
        #expect(Kpa2FrameTelemetry.quantizeSpeechProbability(-.infinity) == 0)

        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(9.25) == 37)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(-2.5) == -10)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(0.125) == 1)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(-0.125) == 0)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(100.0) == 127)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(-100.0) == -128)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(.nan) == 0)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(.infinity) == 127)
        #expect(Kpa2FrameTelemetry.quantizeLevelerGainDb(-.infinity) == -128)

        let negative = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 43,
            pcm16LE: pcm,
            telemetry: Kpa2FrameTelemetry(
                sileroSpeechProb: 0.75,
                levelerGainDb: -2.5,
                isPlaybackActive: true,
                isVpioConverged: true,
                isImpulseClamped: false
            )
        ).encode()
        #expect(Int8(bitPattern: negative[7]) == -10)
        #expect(negative[7] == 0xF6)
        #expect(try LiveBinaryAudioFrame.decode(negative).telemetry?.levelerGainDb == -2.5)

        let clampedLow = try LiveBinaryAudioFrame(
            sampleRate: 8_000,
            sequence: 1,
            pcm16LE: pcm,
            telemetry: Kpa2FrameTelemetry(
                sileroSpeechProb: 2.0,
                levelerGainDb: -100.0,
                isPlaybackActive: false,
                isVpioConverged: false,
                isImpulseClamped: true
            )
        ).encode()
        #expect(clampedLow[5] == 0x14)
        #expect(clampedLow[6] == 255)
        #expect(Int8(bitPattern: clampedLow[7]) == -128)

        let clampedHigh = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 2,
            pcm16LE: pcm,
            telemetry: Kpa2FrameTelemetry(
                sileroSpeechProb: -1.0,
                levelerGainDb: 100.0,
                isPlaybackActive: true,
                isVpioConverged: false,
                isImpulseClamped: false
            )
        ).encode()
        #expect(clampedHigh[5] == 0x11)
        #expect(clampedHigh[6] == 0)
        #expect(Int8(bitPattern: clampedHigh[7]) == 127)
    }

    @Test("KPA2 decode rejects reserved flags, wrong frame type, and magic/version mismatches")
    func rejections() {
        let golden = dataFromHex("4b5041320213bf25803e00002a000000040000000102feff")

        var reservedFlags = golden
        reservedFlags[5] = reservedFlags[5] | 0x08
        expectDecodeError(reservedFlags, .unsupportedFlags(0x0B))

        var badType = golden
        badType[5] = 0x07
        expectDecodeError(badType, .unsupportedFrameType(0x07))

        var wrongVersion = golden
        wrongVersion[4] = 1
        expectDecodeError(wrongVersion, .unsupportedVersion(1))

        var kpa1MagicWithV2 = golden
        kpa1MagicWithV2[3] = 0x31
        expectDecodeError(kpa1MagicWithV2, .unsupportedVersion(2))

        var unknownMagic = golden
        unknownMagic[0] = 0x00
        expectDecodeError(unknownMagic, .invalidMagic)
    }

    @Test("KPA1 frames remain byte-identical and telemetry-free")
    func kpa1BackwardCompatibility() throws {
        let pcm = Data([0x01, 0x02, 0xFE, 0xFF])
        let frame = try LiveBinaryAudioFrame(
            sampleRate: 16_000,
            sequence: 42,
            pcm16LE: pcm
        )
        #expect(frame.telemetry == nil)
        #expect(frame.protocolVersion == 1)
        let encoded = frame.encode()
        #expect(Array(encoded[0..<4]) == [0x4B, 0x50, 0x41, 0x31])
        #expect(encoded[4] == 1)
        #expect(encoded[5] == 1)
        #expect(Array(encoded[6..<8]) == [0x00, 0x00])
        #expect(
            try LiveBinaryAudioFrame.encode(
                pcm16LE: pcm,
                sampleRate: 16_000,
                sequence: 42,
                telemetry: nil
            ) == encoded
        )
        #expect(
            try LiveBinaryAudioFrame.encode(
                pcm16LE: pcm,
                sampleRate: 16_000,
                sequence: 42
            ) == encoded
        )
        let decoded = try LiveBinaryAudioFrame.decode(encoded)
        #expect(decoded == frame)
        #expect(decoded.telemetry == nil)
        #expect(decoded.protocolVersion == 1)
    }

    @Test("supportsKpa2 reads ready capability versions or version >= 2")
    func supportsKpa2() throws {
        #expect(
            LiveBinaryAudioFrame.supportsKpa2(
                inReadyPayload: [
                    "binaryAudioCapability": [
                        "protocol": "kpa1",
                        "version": 1,
                        "versions": [1, 2],
                        "negotiated": true,
                    ]
                ]
            )
        )
        #expect(
            LiveBinaryAudioFrame.supportsKpa2(
                inReadyPayload: [
                    "binaryAudioCapability": ["version": 2]
                ]
            )
        )
        #expect(
            !LiveBinaryAudioFrame.supportsKpa2(
                inReadyPayload: [
                    "binaryAudioCapability": ["versions": [1], "version": 1]
                ]
            )
        )
        #expect(
            !LiveBinaryAudioFrame.supportsKpa2(
                inReadyPayload: [
                    "binaryAudioCapability": ["negotiated": true]
                ]
            )
        )
        #expect(
            !LiveBinaryAudioFrame.supportsKpa2(
                inReadyPayload: ["binaryAudioCapability": "yes"]
            )
        )
        #expect(!LiveBinaryAudioFrame.supportsKpa2(inReadyPayload: [:]))

        let ready = #"{"type":"ready","binaryAudio":true,"binaryAudioCapability":{"protocol":"kpa1","version":1,"versions":[1,2],"negotiated":true}}"#
        let object = try #require(
            JSONSerialization.jsonObject(with: Data(ready.utf8)) as? [String: Any]
        )
        #expect(LiveBinaryAudioFrame.supportsKpa2(inReadyPayload: object))
    }
}
