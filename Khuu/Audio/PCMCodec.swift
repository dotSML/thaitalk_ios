import Foundation

public struct PCM16EncodeMetrics: Sendable, Equatable {
    public let base64: String
    public let peak: Float
    public let clippedSamples: Int
    public let rms: Float
}

/// 2nd-order Butterworth high-pass biquad filter (default 65 Hz) matching Khuu's web DSP chain.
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

/// Pure PCM16 / Float32 / RIFF-WAVE utilities matching `src/utils/audioCodec.ts`.
public enum PCMCodec {
    public static func computeRMS(_ samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSq: Double = 0
        for s in samples {
            let d = Double(s)
            sumSq += d * d
        }
        return Float(sqrt(sumSq / Double(samples.count)))
    }

    public static func encodeFloat32ToInt16Base64WithMetrics(_ samples: [Float]) -> PCM16EncodeMetrics {
        var bytes = Data(count: samples.count * 2)
        var peak: Float = 0
        var clipped = 0
        var sumSq: Double = 0

        bytes.withUnsafeMutableBytes { rawBuf in
            let int16Ptr = rawBuf.bindMemory(to: Int16.self)
            for i in 0..<samples.count {
                let raw = samples[i].isFinite ? samples[i] : 0
                let absVal = abs(raw)
                if absVal > peak { peak = absVal }
                if absVal >= 0.98 { clipped += 1 }
                sumSq += Double(raw) * Double(raw)
                let clamped = max(-1.0, min(1.0, raw))
                let scaled: Int16 = clamped < 0
                    ? Int16(max(-32768.0, min(32767.0, round(clamped * 32768.0))))
                    : Int16(max(-32768.0, min(32767.0, round(clamped * 32767.0))))
                int16Ptr[i] = scaled.littleEndian
            }
        }

        let rms = samples.isEmpty ? 0 : Float(sqrt(sumSq / Double(samples.count)))
        return PCM16EncodeMetrics(
            base64: bytes.base64EncodedString(),
            peak: peak,
            clippedSamples: clipped,
            rms: rms
        )
    }

    public static func decodeInt16DataToFloat32(_ data: Data) -> [Float] {
        let sampleCount = data.count / 2
        guard sampleCount > 0 else { return [] }
        var out = [Float](repeating: 0, count: sampleCount)
        data.withUnsafeBytes { rawBuf in
            let int16Ptr = rawBuf.bindMemory(to: Int16.self)
            let inv: Float = 1.0 / 32768.0
            for i in 0..<sampleCount {
                out[i] = Float(Int16(littleEndian: int16Ptr[i])) * inv
            }
        }
        return out
    }

    public static func decodeInt16Base64ToFloat32(_ base64: String) -> [Float] {
        guard let data = Data(base64Encoded: base64.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return []
        }
        return decodeInt16DataToFloat32(data)
    }

    public static func decodeWavToFloat32PCM(
        _ wavData: Data
    ) -> (samples: [Float], sampleRate: Double, channels: Int)? {
        guard wavData.count >= 44,
              wavData[0] == 0x52, wavData[1] == 0x49, wavData[2] == 0x46, wavData[3] == 0x46, // "RIFF"
              wavData[8] == 0x57, wavData[9] == 0x41, wavData[10] == 0x56, wavData[11] == 0x45 // "WAVE"
        else { return nil }

        func readUInt16LE(_ offset: Int) -> UInt16 {
            UInt16(wavData[offset]) | (UInt16(wavData[offset + 1]) << 8)
        }
        func readUInt32LE(_ offset: Int) -> UInt32 {
            UInt32(wavData[offset])
                | (UInt32(wavData[offset + 1]) << 8)
                | (UInt32(wavData[offset + 2]) << 16)
                | (UInt32(wavData[offset + 3]) << 24)
        }

        var channels = 1
        var sampleRate = 24_000.0
        var bitsPerSample = 16
        var offset = 12
        var pcmSlice: Data?

        while offset + 8 <= wavData.count {
            let id0 = wavData[offset], id1 = wavData[offset + 1], id2 = wavData[offset + 2], id3 = wavData[offset + 3]
            let chunkSize = Int(readUInt32LE(offset + 4))
            let bodyStart = offset + 8
            let bodyEnd = min(wavData.count, bodyStart + chunkSize)
            if id0 == 0x66 && id1 == 0x6D && id2 == 0x74 && id3 == 0x20 && bodyStart + 16 <= bodyEnd {
                // "fmt "
                channels = max(1, Int(readUInt16LE(bodyStart + 2)))
                sampleRate = max(8_000.0, Double(readUInt32LE(bodyStart + 4)))
                bitsPerSample = Int(readUInt16LE(bodyStart + 14))
            } else if id0 == 0x64 && id1 == 0x61 && id2 == 0x74 && id3 == 0x61 {
                // "data"
                pcmSlice = wavData.subdata(in: bodyStart..<bodyEnd)
                break
            }
            offset = bodyStart + chunkSize + (chunkSize % 2)
        }

        guard let pcm = pcmSlice, bitsPerSample == 16 else { return nil }
        let samples = decodeInt16DataToFloat32(pcm)
        guard !samples.isEmpty else { return nil }
        return (samples: samples, sampleRate: sampleRate, channels: channels)
    }

    public static func silenceBase64(sampleCount: Int) -> String {
        let count = max(1, sampleCount)
        return Data(count: count * 2).base64EncodedString()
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

    private static func appendUInt16LE(_ data: inout Data, _ value: UInt16) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendUInt32LE(_ data: inout Data, _ value: UInt32) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}
