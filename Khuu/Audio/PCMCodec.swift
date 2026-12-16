import Accelerate
import Foundation

public struct PCM16EncodeMetrics: Sendable, Equatable {
    public let base64: String
    public let peak: Float
    public let clippedSamples: Int
    public let rms: Float
}

public struct DecodedWavPCM: Sendable, Equatable {
    public let samples: [Float]
    public let sampleRate: Double
    public let channels: Int
}

/// 2nd-order Butterworth high-pass biquad filter (default 65 Hz) matching Khuu's web DSP chain.
/// Uses Double-precision DF-II-T state to avoid quantization drift at low cutoff-to-sample-rate ratios.
public struct ButterworthHighPassFilter: Sendable {
    private var b0: Double = 1
    private var b1: Double = 0
    private var b2: Double = 0
    private var a1: Double = 0
    private var a2: Double = 0
    private var z1: Double = 0
    private var z2: Double = 0
    public private(set) var cutoffHz: Double
    public private(set) var sampleRate: Double

    public init(cutoffHz: Double = 65.0, sampleRate: Double = 16_000.0) {
        self.cutoffHz = cutoffHz
        self.sampleRate = sampleRate
        configure(cutoffHz: cutoffHz, sampleRate: sampleRate)
    }

    public mutating func configure(cutoffHz: Double, sampleRate: Double) {
        self.cutoffHz = cutoffHz
        self.sampleRate = max(1_000.0, sampleRate)
        if cutoffHz <= 0 {
            b0 = 1; b1 = 0; b2 = 0; a1 = 0; a2 = 0
            return
        }
        let nyquist = self.sampleRate * 0.48
        let freq = max(1.0, min(nyquist, cutoffHz))
        let w0 = (2.0 * Double.pi * freq) / self.sampleRate
        let cosW0 = cos(w0)
        let sinW0 = sin(w0)
        let q = 0.7071067811865476
        let alpha = sinW0 / (2.0 * q)
        let a0 = 1.0 + alpha

        let rawB1 = -(1.0 + cosW0)
        let rawB0 = (1.0 + cosW0) * 0.5
        b0 = rawB0 / a0
        b1 = rawB1 / a0
        b2 = rawB0 / a0
        a1 = (-2.0 * cosW0) / a0
        a2 = (1.0 - alpha) / a0
    }

    public mutating func reset() {
        z1 = 0
        z2 = 0
    }

    public mutating func processInPlace(_ samples: inout [Float]) {
        guard cutoffHz > 0 else { return }
        for i in samples.indices {
            let x = Double(samples[i])
            let y = b0 * x + z1
            z1 = b1 * x - a1 * y + z2
            z2 = b2 * x - a2 * y
            samples[i] = Float(y)
        }
    }
}

/// Accelerate/vDSP-backed PCM16 / Float32 / RIFF-WAVE utilities matching `src/utils/audioCodec.ts`.
public enum PCMCodec {
    private static let cachedSilence160: String = Data(count: 160 * 2).base64EncodedString()
    private static let cachedSilence320: String = Data(count: 320 * 2).base64EncodedString()
    private static let cachedSilence480: String = Data(count: 480 * 2).base64EncodedString()

    public static func computeRMS(_ samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var rms: Float = 0
        vDSP_rmsqv(samples, 1, &rms, vDSP_Length(samples.count))
        return rms.isFinite ? rms : 0
    }

    public static func encodeFloat32ToInt16Base64WithMetrics(_ samples: [Float]) -> PCM16EncodeMetrics {
        let count = samples.count
        guard count > 0 else {
            return PCM16EncodeMetrics(base64: "", peak: 0, clippedSamples: 0, rms: 0)
        }

        // Sanitize any rare NaN/Inf only if needed; fast path keeps samples untouched.
        var working = samples
        var hasNonFinite = false
        for s in working where !s.isFinite {
            hasNonFinite = true
            break
        }
        if hasNonFinite {
            for i in working.indices where !working[i].isFinite {
                working[i] = 0
            }
        }

        var rms: Float = 0
        var peak: Float = 0
        let n = vDSP_Length(count)
        vDSP_rmsqv(working, 1, &rms, n)
        vDSP_maxmgv(working, 1, &peak, n)

        var clipped = 0
        if peak >= 0.98 {
            for s in working where abs(s) >= 0.98 {
                clipped += 1
            }
        }

        // Clamp [-1, 1], scale to [-32767, 32767] via vDSP, and store little-endian Int16.
        var low: Float = -1.0
        var high: Float = 1.0
        var clippedBuf = [Float](repeating: 0, count: count)
        vDSP_vclip(working, 1, &low, &high, &clippedBuf, 1, n)

        var scale: Float = 32767.0
        var scaledBuf = [Float](repeating: 0, count: count)
        vDSP_vsmul(clippedBuf, 1, &scale, &scaledBuf, 1, n)

        var int16Buf = [Int16](repeating: 0, count: count)
        vDSP_vfixr16(scaledBuf, 1, &int16Buf, 1, n)

        var bytes = Data(count: count * 2)
        bytes.withUnsafeMutableBytes { rawBuf in
            let dst = rawBuf.bindMemory(to: Int16.self)
            for i in 0..<count {
                dst[i] = int16Buf[i].littleEndian
            }
        }

        return PCM16EncodeMetrics(
            base64: bytes.base64EncodedString(),
            peak: peak.isFinite ? peak : 0,
            clippedSamples: clipped,
            rms: rms.isFinite ? rms : 0
        )
    }

    public static func decodeInt16Base64ToFloat32(_ base64: String) -> [Float] {
        guard let data = Data(base64Encoded: base64.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return []
        }
        return decodeInt16DataToFloat32(data)
    }

    public static func decodeInt16DataToFloat32(_ data: Data) -> [Float] {
        let sampleCount = data.count / 2
        guard sampleCount > 0 else { return [] }
        var hostInt16 = [Int16](repeating: 0, count: sampleCount)
        data.withUnsafeBytes { rawBuf in
            let src = rawBuf.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                hostInt16[i] = Int16(littleEndian: src[i])
            }
        }
        var out = [Float](repeating: 0, count: sampleCount)
        vDSP_vflt16(hostInt16, 1, &out, 1, vDSP_Length(sampleCount))
        var inv: Float = 1.0 / 32768.0
        vDSP_vsmul(out, 1, &inv, &out, 1, vDSP_Length(sampleCount))
        return out
    }

    /// Pure in-memory RIFF/WAVE PCM16 / Float32 parser (zero temp-file disk I/O).
    public static func decodeWavToFloat32PCM(_ data: Data) -> DecodedWavPCM? {
        guard data.count >= 44 else { return nil }
        guard String(decoding: data[0..<4], as: UTF8.self) == "RIFF",
              String(decoding: data[8..<12], as: UTF8.self) == "WAVE" else {
            return nil
        }

        var offset = 12
        var audioFormat: UInt16 = 0
        var channels: UInt16 = 0
        var sampleRate: UInt32 = 0
        var bitsPerSample: UInt16 = 0
        var pcmDataSlice: Data?

        while offset + 8 <= data.count {
            let chunkId = String(decoding: data[offset..<(offset + 4)], as: UTF8.self)
            let chunkSize = Int(readUInt32LE(data, at: offset + 4))
            let payloadStart = offset + 8
            let payloadEnd = min(data.count, payloadStart + max(0, chunkSize))

            if chunkId == "fmt ", payloadEnd - payloadStart >= 16 {
                audioFormat = readUInt16LE(data, at: payloadStart)
                channels = readUInt16LE(data, at: payloadStart + 2)
                sampleRate = readUInt32LE(data, at: payloadStart + 4)
                bitsPerSample = readUInt16LE(data, at: payloadStart + 14)
            } else if chunkId == "data", payloadEnd > payloadStart {
                pcmDataSlice = data.subdata(in: payloadStart..<payloadEnd)
            }

            if audioFormat != 0 && pcmDataSlice != nil {
                break
            }
            let paddedSize = chunkSize + (chunkSize % 2)
            let nextOffset = payloadStart + paddedSize
            if nextOffset <= offset { break }
            offset = nextOffset
        }

        guard let payload = pcmDataSlice, sampleRate >= 8000, channels >= 1 else { return nil }

        if audioFormat == 1 && bitsPerSample == 16 {
            let floats = decodeInt16DataToFloat32(payload)
            guard !floats.isEmpty else { return nil }
            return DecodedWavPCM(samples: floats, sampleRate: Double(sampleRate), channels: Int(channels))
        } else if audioFormat == 3 && bitsPerSample == 32 {
            let count = payload.count / 4
            guard count > 0 else { return nil }
            var floats = [Float](repeating: 0, count: count)
            payload.withUnsafeBytes { rawBuf in
                let ptr = rawBuf.bindMemory(to: UInt32.self)
                for i in 0..<count {
                    floats[i] = Float(bitPattern: UInt32(littleEndian: ptr[i]))
                }
            }
            return DecodedWavPCM(samples: floats, sampleRate: Double(sampleRate), channels: Int(channels))
        }

        return nil
    }

    public static func silenceBase64(sampleCount: Int) -> String {
        switch sampleCount {
        case 160: return cachedSilence160
        case 320: return cachedSilence320
        case 480: return cachedSilence480
        default:
            let count = max(1, sampleCount)
            return Data(count: count * 2).base64EncodedString()
        }
    }

    public static func applyFadeOutBase64(
        _ base64: String,
        fadeMs: Double = 15.0,
        sampleRate: Double = 16_000.0
    ) -> String {
        guard var data = Data(base64Encoded: base64) else { return base64 }
        let sampleCount = data.count / 2
        guard sampleCount > 0 else { return base64 }
        let fadeSamples = max(1, min(sampleCount, Int(round((fadeMs / 1000.0) * sampleRate))))
        let startIdx = sampleCount - fadeSamples
        data.withUnsafeMutableBytes { rawBuf in
            let ptr = rawBuf.bindMemory(to: Int16.self)
            for k in 0..<fadeSamples {
                let idx = startIdx + k
                let sample = Double(Int16(littleEndian: ptr[idx]))
                let gain = 0.5 * (1.0 + cos((Double.pi * Double(k + 1)) / Double(fadeSamples)))
                let faded = Int16(max(-32768.0, min(32767.0, round(sample * gain))))
                ptr[idx] = faded.littleEndian
            }
        }
        return data.base64EncodedString()
    }

    public static func wrapPCM16AsWavData(pcmChunksBase64: [String], sampleRate: Int = 16_000) -> Data? {
        var pcm = Data()
        for chunk in pcmChunksBase64 {
            guard let decoded = Data(base64Encoded: chunk) else { continue }
            let evenLen = decoded.count - (decoded.count % 2)
            if evenLen > 0 {
                pcm.append(decoded.prefix(evenLen))
            }
        }
        guard !pcm.isEmpty else { return nil }
        return wrapRawPCM16AsWavData(pcm: pcm, sampleRate: sampleRate)
    }

    public static func wrapRawPCM16AsWavData(pcm: Data, sampleRate: Int = 16_000) -> Data {
        let safeRate = UInt32(max(8000, sampleRate))
        let dataSize = UInt32(pcm.count)
        let riffSize = UInt32(36) + dataSize
        let byteRate = safeRate * 2

        var wav = Data(capacity: 44 + pcm.count)
        wav.append(contentsOf: "RIFF".utf8)
        appendUInt32LE(&wav, riffSize)
        wav.append(contentsOf: "WAVE".utf8)
        wav.append(contentsOf: "fmt ".utf8)
        appendUInt32LE(&wav, 16)
        appendUInt16LE(&wav, 1) // PCM
        appendUInt16LE(&wav, 1) // Mono
        appendUInt32LE(&wav, safeRate)
        appendUInt32LE(&wav, byteRate)
        appendUInt16LE(&wav, 2) // Block align
        appendUInt16LE(&wav, 16) // Bits per sample
        wav.append(contentsOf: "data".utf8)
        appendUInt32LE(&wav, dataSize)
        wav.append(pcm)
        return wav
    }

    private static func readUInt16LE(_ data: Data, at offset: Int) -> UInt16 {
        let b0 = UInt16(data[offset])
        let b1 = UInt16(data[offset + 1]) << 8
        return b0 | b1
    }

    private static func readUInt32LE(_ data: Data, at offset: Int) -> UInt32 {
        let b0 = UInt32(data[offset])
        let b1 = UInt32(data[offset + 1]) << 8
        let b2 = UInt32(data[offset + 2]) << 16
        let b3 = UInt32(data[offset + 3]) << 24
        return b0 | b1 | b2 | b3
    }

    private static func appendUInt16LE(_ data: inout Data, _ value: UInt16) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendUInt32LE(_ data: inout Data, _ value: UInt32) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}
