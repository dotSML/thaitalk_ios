import Foundation
import Testing
@testable import KhuuCore

@Suite("PCMCodec property and golden fixtures")
struct PCMCodecPropertyTests {
    private static let encodeSeed: UInt64 = 0x5043_4D31_0000_0001
    private static let pcmSeed: UInt64 = 0x5043_4D31_0000_0002
    private static let wavSeed: UInt64 = 0x5043_4D31_0000_0003
    private static let fadeSeed: UInt64 = 0x5043_4D31_0000_0004
    private static let filterSeed: UInt64 = 0x5043_4D31_0000_0005

    private static func appendInt16LE(_ value: Int16, to data: inout Data) {
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
    }

    @Test("Float32 -> PCM16/base64 encode keeps length, metrics, determinism, and decode tolerance")
    func encodeFloatRoundTripProperties() {
        let seed = Self.encodeSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<1_000 {
            let count = rng.int(in: 0...48)
            var samples: [Float] = []
            samples.reserveCapacity(count)
            for _ in 0..<count {
                switch rng.nextInt(20) {
                case 0: samples.append(.nan)
                case 1: samples.append(.infinity)
                case 2: samples.append(-.infinity)
                case 3: samples.append(rng.double(in: -4.0...4.0) > 0 ? 1.5 : -1.5)
                default: samples.append(Float(rng.double(in: -1.0...1.0)))
                }
            }

            let metrics = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)
            let again = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)

            var expectedPeak: Float = 0
            var expectedClipped = 0
            var expectedSumSq = 0.0
            for raw in samples {
                let value = raw.isFinite ? raw : 0
                let magnitude = abs(value)
                if magnitude > expectedPeak { expectedPeak = magnitude }
                if magnitude >= 0.98 { expectedClipped += 1 }
                expectedSumSq += Double(value) * Double(value)
            }
            let expectedRMS = samples.isEmpty ? 0 : Float(sqrt(expectedSumSq / Double(samples.count)))

            var problems: [String] = []
            if metrics.pcm16Data.count != samples.count * 2 {
                problems.append("byteCount=\(metrics.pcm16Data.count) expected=\(samples.count * 2)")
            }
            if Data(base64Encoded: metrics.base64) != metrics.pcm16Data {
                problems.append("base64 does not round-trip to pcm16Data")
            }
            if metrics.peak != expectedPeak {
                problems.append("peak=\(metrics.peak) expected=\(expectedPeak)")
            }
            if metrics.clippedSamples != expectedClipped {
                problems.append("clipped=\(metrics.clippedSamples) expected=\(expectedClipped)")
            }
            if !metrics.rms.isFinite || abs(metrics.rms - expectedRMS) > 1e-6 {
                problems.append("rms=\(metrics.rms) expected=\(expectedRMS)")
            }
            if metrics.base64 != again.base64 || metrics.pcm16Data != again.pcm16Data
                || metrics.peak != again.peak || metrics.clippedSamples != again.clippedSamples
                || metrics.rms != again.rms
            {
                problems.append("encode is not deterministic")
            }

            let decoded = PCMCodec.decodeInt16Base64ToFloat32(metrics.base64)
            if decoded.count != samples.count {
                problems.append("decodedCount=\(decoded.count) expected=\(samples.count)")
            } else {
                // Positive samples scale by 32767 on encode and 1/32768 on decode,
                // so worst-case error is one LSB plus the 1/32768 full-scale ratio.
                let tolerance = Float(2.0 / 32768.0) + 1e-6
                for index in decoded.indices {
                    let raw = samples[index]
                    let expected = raw.isFinite ? max(-1.0, min(1.0, raw)) : 0
                    if !decoded[index].isFinite || abs(decoded[index] - expected) > tolerance {
                        problems.append("sample[\(index)] decoded=\(decoded[index]) input=\(raw) expected≈\(expected)")
                        break
                    }
                }
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "count=\(count) samples=\(PropGen.preview(samples)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("PCM16 -> Float32 -> PCM16 stays within one 1/32768 LSB and ignores odd trailing bytes")
    func pcm16DecodeEncodeProperties() {
        let seed = Self.pcmSeed
        var rng = SeededPRNG(seed: seed)
        let tolerance = Float(1.0 / 32768.0) + 1e-7
        var failure: String?

        for step in 0..<1_000 {
            let count = rng.int(in: 0...64)
            var pcm = Data()
            var original: [Int16] = []
            original.reserveCapacity(count)
            for _ in 0..<count {
                let value: Int16
                switch rng.nextInt(16) {
                case 0: value = Int16.min
                case 1: value = Int16.max
                case 2: value = 0
                case 3: value = -1
                default: value = Int16(clamping: rng.int(in: -32768...32767))
                }
                original.append(value)
                Self.appendInt16LE(value, to: &pcm)
            }
            if rng.bool() {
                pcm.append(UInt8(rng.nextInt(256))) // odd trailing byte must be ignored
            }

            let decoded = PCMCodec.decodeInt16DataToFloat32(pcm)
            let reencoded = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(decoded)
            let decodedAgain = PCMCodec.decodeInt16Base64ToFloat32(reencoded.base64)

            var problems: [String] = []
            if decoded.count != count {
                problems.append("decodedCount=\(decoded.count) expected=\(count)")
            }
            if reencoded.pcm16Data.count != count * 2 {
                problems.append("reencodedBytes=\(reencoded.pcm16Data.count) expected=\(count * 2)")
            }
            if decodedAgain.count != count {
                problems.append("decodedAgainCount=\(decodedAgain.count)")
            } else {
                for index in 0..<count {
                    if !decoded[index].isFinite || !decodedAgain[index].isFinite {
                        problems.append("nonfinite at \(index)")
                        break
                    }
                    if abs(decoded[index] - decodedAgain[index]) > tolerance {
                        problems.append(
                            "index=\(index) original=\(original[index]) first=\(decoded[index]) second=\(decodedAgain[index])"
                        )
                        break
                    }
                }
                for index in decoded.indices {
                    let expected = Float(original[index]) / 32768.0
                    if decoded[index] != expected {
                        problems.append("decode mismatch index=\(index): \(decoded[index]) != \(expected)")
                        break
                    }
                }
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "count=\(count) original=\(PropGen.preview(original)): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("WAV wrap/decode round-trips arbitrary PCM and base64 chunk lists")
    func wavRoundTripProperties() {
        let seed = Self.wavSeed
        var rng = SeededPRNG(seed: seed)
        let rates = [8000, 11025, 16000, 22050, 24000, 44100, 48000, 1, -5, 7999]
        var failure: String?

        for step in 0..<800 {
            let sampleRate = rng.pick(rates)
            let evenBytes = rng.nextInt(80) * 2
            var pcm = Data(count: evenBytes)
            for index in 0..<evenBytes {
                pcm[index] = UInt8(rng.nextInt(256))
            }
            let oddSuffix = rng.bool()
            var inputPCM = pcm
            if oddSuffix { inputPCM.append(0xAB) }
            let expectedPCM = pcm // odd trailing byte is dropped by the WAV wrapper

            let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: inputPCM, sampleRate: sampleRate)
            let expectedRate = max(8000, sampleRate)

            var problems: [String] = []
            if wav.count != 44 + expectedPCM.count {
                problems.append("wavBytes=\(wav.count) expected=\(44 + expectedPCM.count)")
            }
            if String(decoding: wav.prefix(4), as: UTF8.self) != "RIFF"
                || String(decoding: wav.subdata(in: 8..<12), as: UTF8.self) != "WAVE"
                || String(decoding: wav.subdata(in: 36..<40), as: UTF8.self) != "data"
            {
                problems.append("missing RIFF/WAVE/data markers")
            }
            if wav.count >= 44 {
                let riffSize = UInt32(littleEndian: wav.subdata(in: 4..<8).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
                let dataSize = UInt32(littleEndian: wav.subdata(in: 40..<44).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
                let headerRate = UInt32(littleEndian: wav.subdata(in: 24..<28).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
                if riffSize != UInt32(36 + expectedPCM.count) { problems.append("riffSize=\(riffSize)") }
                if dataSize != UInt32(expectedPCM.count) { problems.append("dataSize=\(dataSize)") }
                if headerRate != UInt32(expectedRate) { problems.append("headerRate=\(headerRate) expected=\(expectedRate)") }
            }

            if expectedPCM.isEmpty {
                if PCMCodec.decodeWavToFloat32PCM(wav) != nil {
                    problems.append("empty PCM WAV should not decode to samples")
                }
            } else if let decoded = PCMCodec.decodeWavToFloat32PCM(wav) {
                let expectedSamples = PCMCodec.decodeInt16DataToFloat32(expectedPCM)
                if decoded.samples != expectedSamples {
                    problems.append("decoded samples differ from direct PCM16 decode")
                }
                if decoded.sampleRate != Double(expectedRate) {
                    problems.append("decodedRate=\(decoded.sampleRate) expected=\(expectedRate)")
                }
                if decoded.channels != 1 {
                    problems.append("decodedChannels=\(decoded.channels)")
                }
            } else {
                problems.append("valid WAV failed to decode")
            }

            // Base64 chunk wrapper: splits, odd chunks, empty chunks, and invalid chunks.
            var orderedChunks: [String] = []
            var expectedChunkPCM = Data()
            var offset = 0
            while offset < expectedPCM.count {
                let take = min(expectedPCM.count - offset, rng.int(in: 1...7))
                var piece = expectedPCM.subdata(in: offset..<(offset + take))
                offset += take
                if rng.chance(1, outOf: 4) && piece.count > 1 {
                    piece = piece.prefix(piece.count - 1) // odd-length chunk gets truncated to even
                }
                expectedChunkPCM.append(piece.prefix(piece.count - (piece.count % 2)))
                orderedChunks.append(piece.base64EncodedString())
                if rng.chance(1, outOf: 5) { orderedChunks.append("") }
                if rng.chance(1, outOf: 6) { orderedChunks.append("!!!not-base64!!!") }
            }
            if rng.chance(1, outOf: 3) { orderedChunks.append("@@@") }

            if expectedChunkPCM.isEmpty {
                if PCMCodec.wrapPCM16AsWavData(pcmChunksBase64: ["", "!!!"]) != nil {
                    problems.append("invalid-only chunks should return nil")
                }
            } else if let chunked = PCMCodec.wrapPCM16AsWavData(pcmChunksBase64: orderedChunks, sampleRate: sampleRate),
                      let decoded = PCMCodec.decodeWavToFloat32PCM(chunked) {
                let expectedSamples = PCMCodec.decodeInt16DataToFloat32(expectedChunkPCM)
                if decoded.samples != expectedSamples {
                    problems.append("chunked WAV samples differ from expected concatenation")
                }
            } else {
                problems.append("chunked WAV failed to wrap/decode")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "rate=\(sampleRate) bytes=\(evenBytes) odd=\(oddSuffix): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Golden PCM16 encode and WAV fixtures are byte-stable")
    func goldenPCMFixtures() throws {
        let samples: [Float] = [-1.0, -0.5, 0.0, 0.5, 1.0]
        let metrics = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)
        #expect(metrics.base64 == "AIAAwAAAAED/fw==")
        #expect(metrics.pcm16Data == Data([0x00, 0x80, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x40, 0xFF, 0x7F]))
        #expect(metrics.peak == 1.0)
        #expect(metrics.clippedSamples == 2)
        #expect(abs(metrics.rms - Float(sqrt(0.5))) < 1e-6)

        let decoded = PCMCodec.decodeInt16Base64ToFloat32(metrics.base64)
        #expect(decoded.count == 5)
        #expect(decoded[0] == -1.0)
        #expect(decoded[1] == -0.5)
        #expect(decoded[2] == 0.0)
        #expect(decoded[3] == 0.5)
        #expect(abs(decoded[4] - Float(32767.0 / 32768.0)) < 1e-7)

        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: Data([0x01, 0x00, 0xFF, 0xFF]), sampleRate: 16_000)
        #expect(wav.base64EncodedString() == "UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAABAP//")
        let parsed = try #require(PCMCodec.decodeWavToFloat32PCM(wav))
        #expect(parsed.sampleRate == 16_000)
        #expect(parsed.channels == 1)
        #expect(parsed.samples.count == 2)
        #expect(parsed.samples[0] == Float(1.0 / 32768.0))
        #expect(parsed.samples[1] == Float(-1.0 / 32768.0))

        // Golden rejection cases: truncated/corrupt headers never trap.
        #expect(PCMCodec.decodeWavToFloat32PCM(Data()) == nil)
        #expect(PCMCodec.decodeWavToFloat32PCM(Data(wav.prefix(43))) == nil)
        var wrongFormat = wav
        wrongFormat[20] = 3
        #expect(PCMCodec.decodeWavToFloat32PCM(wrongFormat) == nil)

        let silence = Data(base64Encoded: PCMCodec.silenceBase64(sampleCount: 4))
        #expect(silence == Data(count: 8))
        #expect(Data(base64Encoded: PCMCodec.silenceBase64(sampleCount: 0)) == Data(count: 2))
    }

    @Test("Fade-out matches its gain formula, preserves unfaded prefix, and ends at zero")
    func fadeOutProperties() {
        let seed = Self.fadeSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<700 {
            let sampleCount = rng.int(in: 0...48)
            var data = Data()
            var original: [Int16] = []
            original.reserveCapacity(sampleCount)
            for _ in 0..<sampleCount {
                let sample = Int16(clamping: rng.int(in: -32768...32767))
                original.append(sample)
                Self.appendInt16LE(sample, to: &data)
            }
            let inputBase64 = data.base64EncodedString()

            let fadeCandidates: [Double] = [-5, 0, 0.25, 1, 7.5, 15, 50, .nan, .infinity]
            let rateCandidates: [Double] = [-1, 0, 8000, 16000, 48000, .nan, .infinity]
            let fadeMs = rng.pick(fadeCandidates)
            let sampleRate = rng.pick(rateCandidates)
            let outputBase64 = PCMCodec.applyFadeOutBase64(inputBase64, fadeMs: fadeMs, sampleRate: sampleRate)

            var problems: [String] = []
            guard let outputData = Data(base64Encoded: outputBase64) else {
                failure = PropCheck.message(seed: seed, step: step, "fade output is not base64")
                break
            }
            if sampleCount == 0 {
                if outputBase64 != inputBase64 {
                    problems.append("empty PCM should be returned unchanged")
                }
            } else {
                let safeFadeMs = (fadeMs.isFinite && fadeMs > 0) ? fadeMs : 15.0
                let safeRate = (sampleRate.isFinite && sampleRate > 0) ? sampleRate : 16_000.0
                let fadeSamples = max(1, min(sampleCount, Int(jsRound((safeFadeMs / 1000.0) * safeRate))))
                if outputData.count != sampleCount * 2 {
                    problems.append("fade changed byte count \(data.count) -> \(outputData.count)")
                }
                let unfadedCount = sampleCount - fadeSamples
                for index in 0..<unfadedCount {
                    let offset = index * 2
                    let outputSample = Int16(littleEndian: outputData.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: Int16.self) })
                    if outputSample != original[index] {
                        problems.append("unfaded sample[\(index)] changed \(original[index]) -> \(outputSample)")
                        break
                    }
                }
                if problems.isEmpty {
                    for k in 0..<fadeSamples {
                        let index = unfadedCount + k
                        let offset = index * 2
                        let outputSample = Int16(littleEndian: outputData.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: Int16.self) })
                        let gain = 0.5 * (1.0 + cos((Double.pi * Double(k + 1)) / Double(fadeSamples)))
                        let expected = Int16(max(-32768.0, min(32767.0, jsRound(Double(original[index]) * gain))))
                        if outputSample != expected {
                            problems.append("faded sample[\(index)] = \(outputSample), expected \(expected)")
                            break
                        }
                    }
                }
                // The last sample always receives gain 0.
                let lastOffset = (sampleCount - 1) * 2
                let lastSample = Int16(littleEndian: outputData.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: lastOffset, as: Int16.self) })
                if lastSample != 0 {
                    problems.append("last sample expected 0, got \(lastSample)")
                }
            }
            if PCMCodec.applyFadeOutBase64("!!!invalid!!!", fadeMs: fadeMs, sampleRate: sampleRate) != "!!!invalid!!!" {
                problems.append("invalid base64 should pass through unchanged")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "count=\(sampleCount) fadeMs=\(fadeMs) rate=\(sampleRate): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)

        // Golden fade fixture: one-sample fade zeroes only the last sample.
        let goldenInput = Data(base64Encoded: "AEAAQABAAEA=")!
        let goldenOutput = PCMCodec.applyFadeOutBase64(goldenInput.base64EncodedString(), fadeMs: 1, sampleRate: 1000)
        #expect(goldenOutput == "AEAAQABAAAA=")
    }

    @Test("RMS safety and high-pass filter chunk-splitting invariance hold across seeded inputs")
    func rmsAndFilterProperties() {
        let seed = Self.filterSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<700 {
            let count = rng.int(in: 0...128)
            var samples: [Float] = []
            samples.reserveCapacity(count)
            for _ in 0..<count {
                if rng.chance(1, outOf: 12) {
                    samples.append(rng.pick([.nan, .infinity, -.infinity]))
                } else {
                    samples.append(Float(rng.double(in: -1.5...1.5)))
                }
            }
            let rms = PCMCodec.computeRMS(samples)
            let shuffled = rng.shuffled(samples)
            let rmsShuffled = PCMCodec.computeRMS(shuffled)
            let scale = Float(rng.double(in: 0.1...2.0))
            let rmsScaled = PCMCodec.computeRMS(samples.map { $0 * scale })

            var problems: [String] = []
            if !rms.isFinite || rms < 0 {
                problems.append("rms=\(rms) not finite/nonnegative")
            }
            if count == 0 && rms != 0 {
                problems.append("empty rms=\(rms)")
            }
            let finiteMax = samples.filter(\.isFinite).map { abs($0) }.max() ?? 0
            if rms > finiteMax + 1e-5 {
                problems.append("rms=\(rms) exceeds peak finite \(finiteMax)")
            }
            if abs(rms - rmsShuffled) > 1e-5 {
                problems.append("rms not permutation invariant: \(rms) vs \(rmsShuffled)")
            }
            if abs(rmsScaled - rms * scale) > 1e-4 * max(1, rms * scale) {
                problems.append("rms not scale linear: \(rmsScaled) vs \(rms * scale)")
            }

            // High-pass filter: arbitrary chunk splits must equal one-shot processing and be finite.
            let cutoff = rng.pick([-10.0, 0.0, 20.0, 65.0, 4000.0, 20_000.0, .nan])
            let rate = rng.pick([-100.0, 0.0, 4000.0, 8000.0, 16000.0, 48000.0, .nan])
            var wholeFilter = ButterworthHighPassFilter(cutoffHz: cutoff, sampleRate: rate)
            var splitFilter = ButterworthHighPassFilter(cutoffHz: cutoff, sampleRate: rate)
            var whole = samples
            wholeFilter.processInPlace(&whole)
            var split: [Float] = []
            var index = 0
            var emptyChunk: [Float] = []
            splitFilter.processInPlace(&emptyChunk)
            while index < samples.count {
                let take = min(samples.count - index, max(1, rng.int(in: 0...17)))
                var chunk = Array(samples[index..<(index + take)])
                splitFilter.processInPlace(&chunk)
                split.append(contentsOf: chunk)
                index += take
            }
            if split.count != whole.count || zip(split, whole).contains(where: { $0 != $1 }) {
                problems.append("filter chunked output differs from one-shot output")
            }
            if whole.contains(where: { !$0.isFinite }) {
                problems.append("filter produced nonfinite output")
            }
            // Reset is idempotent and returns a clean-state response.
            wholeFilter.reset()
            wholeFilter.reset()
            var retried = samples
            wholeFilter.processInPlace(&retried)
            if retried != whole {
                problems.append("filter reset did not restore initial state")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "count=\(count) cutoff=\(cutoff) rate=\(rate): \(problems.joined(separator: "; "))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    private func patchUInt16LE(_ data: Data, at offset: Int, _ value: UInt16) -> Data {
        var out = data
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { out.replaceSubrange(offset..<(offset + 2), with: $0) }
        return out
    }

    private func patchUInt32LE(_ data: Data, at offset: Int, _ value: UInt32) -> Data {
        var out = data
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { out.replaceSubrange(offset..<(offset + 4), with: $0) }
        return out
    }

    @Test("WAV decoder characterizes malformed chunk sizes, ordering, padding, and field validation")
    func malformedWAVChunkCharacterization() throws {
        let payload = Data([0x01, 0x00, 0xFF, 0xFF])
        let valid = PCMCodec.wrapRawPCM16AsWavData(pcm: payload, sampleRate: 16_000)

        // Declared data size larger than remaining bytes clamps to available bytes.
        let oversizedDeclared = patchUInt32LE(valid, at: 40, 1_000)
        #expect(oversizedDeclared.count == 48)
        let clamped = try #require(PCMCodec.decodeWavToFloat32PCM(oversizedDeclared))
        #expect(clamped.sampleRate == 16_000)
        #expect(clamped.channels == 1)
        #expect(clamped.samples == PCMCodec.decodeInt16DataToFloat32(payload))

        // Truncated data body also clamps (3 bytes -> 1 decoded sample).
        var truncatedBody = Data(valid.prefix(44))
        truncatedBody.append(contentsOf: [0x01, 0x00, 0xFF])
        truncatedBody = patchUInt32LE(truncatedBody, at: 40, 3)
        let clampedOdd = try #require(PCMCodec.decodeWavToFloat32PCM(truncatedBody))
        #expect(clampedOdd.samples == PCMCodec.decodeInt16DataToFloat32(Data([0x01, 0x00])))

        // fmt chunk before data and data chunk before fmt both decode.
        var reordered = Data()
        reordered.append(contentsOf: "RIFF".utf8)
        reordered.append(contentsOf: [0, 0, 0, 0])
        reordered.append(contentsOf: "WAVE".utf8)
        reordered.append(contentsOf: "data".utf8)
        reordered.append(contentsOf: [4, 0, 0, 0])
        reordered.append(payload)
        let fmtBody: [UInt8] = [
            1, 0,             // PCM
            1, 0,             // mono
            0x80, 0x3E, 0, 0, // 16_000
            0, 0x7D, 0, 0,    // byte rate
            2, 0,             // block align
            16, 0,            // bits
        ]
        reordered.append(contentsOf: "fmt ".utf8)
        reordered.append(contentsOf: [16, 0, 0, 0])
        reordered.append(contentsOf: fmtBody)
        let dataFirst = try #require(PCMCodec.decodeWavToFloat32PCM(reordered))
        #expect(dataFirst.samples == PCMCodec.decodeInt16DataToFloat32(payload))

        // Odd-sized unknown chunk with a pad byte is skipped correctly.
        var padded = Data()
        padded.append(contentsOf: "RIFF".utf8)
        padded.append(contentsOf: [0, 0, 0, 0])
        padded.append(contentsOf: "WAVE".utf8)
        padded.append(contentsOf: "JUNK".utf8)
        padded.append(contentsOf: [3, 0, 0, 0])
        padded.append(contentsOf: [0xAA, 0xBB, 0xCC, 0x00]) // 3 body bytes + pad
        padded.append(contentsOf: valid.dropFirst(12))
        let withOddChunk = try #require(PCMCodec.decodeWavToFloat32PCM(padded))
        #expect(withOddChunk.samples == PCMCodec.decodeInt16DataToFloat32(payload))

        // Unsupported formatTag, channels, bitsPerSample, and zero sampleRate reject.
        #expect(PCMCodec.decodeWavToFloat32PCM(patchUInt16LE(valid, at: 20, 3)) == nil)
        #expect(PCMCodec.decodeWavToFloat32PCM(patchUInt16LE(valid, at: 22, 0)) == nil)
        #expect(PCMCodec.decodeWavToFloat32PCM(patchUInt16LE(valid, at: 22, 9)) == nil)
        #expect(PCMCodec.decodeWavToFloat32PCM(patchUInt16LE(valid, at: 34, 8)) == nil)
        #expect(PCMCodec.decodeWavToFloat32PCM(patchUInt16LE(valid, at: 34, 24)) == nil)
        #expect(PCMCodec.decodeWavToFloat32PCM(patchUInt32LE(valid, at: 24, 0)) == nil)

        // Low sample rate floors at 8 kHz.
        let lowRate = try #require(PCMCodec.decodeWavToFloat32PCM(patchUInt32LE(valid, at: 24, 4_000)))
        #expect(lowRate.sampleRate == 8_000)

        // Stereo requires at least two decoded samples (4 payload bytes -> 2 samples).
        let stereo = try #require(PCMCodec.decodeWavToFloat32PCM(patchUInt16LE(valid, at: 22, 2)))
        #expect(stereo.channels == 2)
        #expect(stereo.samples.count == 2)
        var oneSampleStereo = Data(valid.prefix(46))
        oneSampleStereo = patchUInt16LE(oneSampleStereo, at: 22, 2)
        oneSampleStereo = patchUInt32LE(oneSampleStereo, at: 40, 2)
        #expect(PCMCodec.decodeWavToFloat32PCM(oneSampleStereo) == nil)

        // HANDS-OFF latent bug: data-before-fmt with a truncated declared fmt chunk
        // (declared 100, only 16 bytes present) still clamps and accepts.
        var truncatedFmt = reordered
        truncatedFmt = patchUInt32LE(truncatedFmt, at: 28, 100)
        let acceptedTruncatedFmt = PCMCodec.decodeWavToFloat32PCM(truncatedFmt)
        #expect(acceptedTruncatedFmt != nil)
        #expect(acceptedTruncatedFmt?.samples == PCMCodec.decodeInt16DataToFloat32(payload))
    }

    @Test("ButterworthHighPassFilter reconfiguration clamps, preserves state, and survives nonfinite input")
    func highPassFilterReconfigureAndNonfinite() {
        var filter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
        #expect(filter.cutoffHz == 65)
        #expect(filter.sampleRate == 16_000)

        // Cutoff and sample-rate clamping matrix.
        filter.configure(cutoffHz: 5, sampleRate: 500)
        #expect(filter.cutoffHz == 40)
        #expect(filter.sampleRate == 1_000)
        filter.configure(cutoffHz: 5_000, sampleRate: 44_100)
        #expect(filter.cutoffHz == 250)
        #expect(filter.sampleRate == 44_100)
        filter.configure(cutoffHz: .nan, sampleRate: .nan)
        #expect(filter.cutoffHz == 40)
        #expect(filter.sampleRate == 16_000)
        filter.configure(cutoffHz: -10, sampleRate: .infinity)
        #expect(filter.cutoffHz == 40)
        #expect(filter.sampleRate == 16_000)
        filter.configure(cutoffHz: 40, sampleRate: 8_000)
        #expect(filter.cutoffHz == 40)
        filter.configure(cutoffHz: 250, sampleRate: 48_000)
        #expect(filter.cutoffHz == 250)

        // configure() updates coefficients without resetting delay state (the first
        // zero-input output is z1 and must match the unchanged-config baseline).
        var stateful = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
        var impulse: [Float] = [1.0]
        stateful.processInPlace(&impulse)
        var baseline = stateful
        var baselineZero: [Float] = [0.0]
        baseline.processInPlace(&baselineZero)
        let expectedCarried = baselineZero[0]
        #expect(expectedCarried != 0)

        var carried = stateful
        carried.configure(cutoffHz: 200, sampleRate: 8_000)
        var afterConfigure: [Float] = [0.0]
        carried.processInPlace(&afterConfigure)
        #expect(afterConfigure[0] == expectedCarried)
        carried.reset()
        var afterReset: [Float] = [0.0]
        carried.processInPlace(&afterReset)
        #expect(afterReset[0] == 0)

        // Reconfigured + reset filter matches a fresh filter with clamped parameters.
        var reconfigured = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
        var warmup: [Float] = [1.0, -1.0, 0.5]
        reconfigured.processInPlace(&warmup)
        reconfigured.configure(cutoffHz: 5_000, sampleRate: .nan)
        #expect(reconfigured.cutoffHz == 250)
        #expect(reconfigured.sampleRate == 16_000)
        reconfigured.reset()
        var probe: [Float] = [0.25, -0.5, 0.75, 0.0, 1.0]
        var freshProbe = probe
        var fresh = ButterworthHighPassFilter(cutoffHz: 250, sampleRate: 16_000)
        reconfigured.processInPlace(&probe)
        fresh.processInPlace(&freshProbe)
        #expect(probe == freshProbe)

        // Nonfinite inputs are converted to zero without poisoning state.
        var nonfiniteFilter = ButterworthHighPassFilter()
        var nonfinite: [Float] = [.nan, .infinity, -.infinity]
        nonfiniteFilter.processInPlace(&nonfinite)
        #expect(nonfinite == [0, 0, 0])
        var afterNonfinite: [Float] = [0.5]
        var freshScalar: [Float] = [0.5]
        nonfiniteFilter.processInPlace(&afterNonfinite)
        var freshFilter = ButterworthHighPassFilter()
        freshFilter.processInPlace(&freshScalar)
        #expect(afterNonfinite == freshScalar)

        // Nonfinite frames mid-stream keep finite output and continue processing.
        var stream = ButterworthHighPassFilter()
        var head: [Float] = [1.0, 0.0]
        stream.processInPlace(&head)
        var mixed: [Float] = [.nan, 0.5, .infinity, -0.25]
        stream.processInPlace(&mixed)
        #expect(mixed.allSatisfy { $0.isFinite })
    }

    @Test("coalescePCM16Chunks locks max-byte, odd truncation, and split boundaries")
    func coalesceChunkBoundaries() {
        // Exact maxChunkBytes joins; maxChunkBytes - 1 splits.
        let two = [Data([1, 2, 3, 4]), Data([5, 6, 7, 8])]
        #expect(PCMCodec.coalescePCM16Chunks(two, maxChunkBytes: 8) == [Data([1, 2, 3, 4, 5, 6, 7, 8])])
        #expect(
            PCMCodec.coalescePCM16Chunks(two, maxChunkBytes: 7)
                == [Data([1, 2, 3, 4]), Data([5, 6, 7, 8])]
        )

        // Odd chunk bytes are truncated before coalescing.
        let odd = [Data([1, 2, 3]), Data([4, 5, 6, 7])]
        #expect(PCMCodec.coalescePCM16Chunks(odd) == [Data([1, 2, 4, 5, 6, 7])])
        // Total 6 splits with the raw (total/4)*2 formula -> 2 + 4 bytes.
        #expect(
            PCMCodec.coalescePCM16Chunks(odd, maxChunkBytes: 5)
                == [Data([1, 2]), Data([4, 5, 6, 7])]
        )
        // Total 10 with max 9 splits -> 4 + 6 bytes.
        let ten = [Data([1, 2, 3, 4]), Data([5, 6, 7, 8]), Data([9, 10])]
        #expect(
            PCMCodec.coalescePCM16Chunks(ten, maxChunkBytes: 9)
                == [Data([1, 2, 3, 4]), Data([5, 6, 7, 8, 9, 10])]
        )

        // A <2-byte chunk rejects the whole coalesce operation (original array returned).
        let singleton = [Data([1]), Data([2, 3])]
        #expect(PCMCodec.coalescePCM16Chunks(singleton) == singleton)
        let emptyOnly = [Data(), Data()]
        #expect(PCMCodec.coalescePCM16Chunks(emptyOnly) == emptyOnly)
        let singleInput = [Data([1, 2, 3])]
        #expect(PCMCodec.coalescePCM16Chunks(singleInput) == singleInput)

        // Empty chunks are ignored when at least two non-empty even chunks exist.
        let mixedEmpty = [Data(), Data([1, 2]), Data(), Data([3, 4])]
        #expect(PCMCodec.coalescePCM16Chunks(mixedEmpty) == [Data([1, 2, 3, 4])])
    }
}
