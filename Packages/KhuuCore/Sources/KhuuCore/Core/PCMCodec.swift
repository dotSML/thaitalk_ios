import Foundation

public struct PCM16RawEncodeMetrics: Sendable, Equatable {
    public let pcm16: Data
    public let peak: Float
    public let clippedSamples: Int
    public let rms: Float

    public init(
        pcm16: Data,
        peak: Float,
        clippedSamples: Int,
        rms: Float
    ) {
        self.pcm16 = pcm16
        self.peak = peak
        self.clippedSamples = clippedSamples
        self.rms = rms
    }

    /// Convenience tuple matching the raw encode contract `(pcm16, rms, peak)`.
    public var tuple: (pcm16: Data, rms: Double, peak: Double) {
        (pcm16: pcm16, rms: Double(rms), peak: Double(peak))
    }
}

public struct PCM16EncodeMetrics: Sendable, Equatable {
    public let base64: String
    public let pcm16Data: Data
    public let peak: Float
    public let clippedSamples: Int
    public let rms: Float

    public init(
        base64: String,
        pcm16Data: Data = Data(),
        peak: Float,
        clippedSamples: Int,
        rms: Float
    ) {
        self.base64 = base64
        self.pcm16Data = pcm16Data
        self.peak = peak
        self.clippedSamples = clippedSamples
        self.rms = rms
    }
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

    private static let minimumCutoffHz = 40.0
    private static let maximumCutoffHz = 250.0
    private static let minimumSampleRateHz = 1_000.0
    private static let defaultSampleRateHz = 16_000.0
    private static let nyquistHeadroomRatio = 0.48
    private static let butterworthQ = 0.7071067811865476

    public init(cutoffHz: Double = 65.0, sampleRate: Double = 16_000.0) {
        self.cutoffHz = cutoffHz
        self.sampleRate = sampleRate
        configure(cutoffHz: cutoffHz, sampleRate: sampleRate)
    }

    public mutating func configure(cutoffHz: Double, sampleRate: Double) {
        self.sampleRate = sampleRate.isFinite ? max(Self.minimumSampleRateHz, sampleRate) : Self.defaultSampleRateHz
        // Keep the high-pass inside a speech-safe band: below 40 Hz it fails to remove rumble,
        // and above 250 Hz a bad dev setting can strip Thai/English fundamental frequencies.
        let clampedCutoff: Double
        if cutoffHz.isFinite && cutoffHz > 0 {
            clampedCutoff = min(Self.maximumCutoffHz, max(Self.minimumCutoffHz, cutoffHz))
        } else {
            clampedCutoff = Self.minimumCutoffHz
        }
        self.cutoffHz = clampedCutoff
        let nyquist = self.sampleRate * Self.nyquistHeadroomRatio
        let freq = max(1.0, min(nyquist, self.cutoffHz))
        let w0 = (2.0 * Double.pi * freq) / self.sampleRate
        let cosW0 = cos(w0)
        let sinW0 = sin(w0)
        let q = Self.butterworthQ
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
        for i in samples.indices {
            let raw = samples[i]
            let x = raw.isFinite ? Double(raw) : 0.0
            let y = b0 * x + z1
            let nextZ1 = b1 * x - a1 * y + z2
            let nextZ2 = b2 * x - a2 * y
            if y.isFinite && nextZ1.isFinite && nextZ2.isFinite {
                z1 = nextZ1
                z2 = nextZ2
                samples[i] = Float(y)
            } else {
                z1 = 0
                z2 = 0
                samples[i] = 0
            }
        }
    }
}

/// 4th-order Butterworth high-pass filter realized as two cascaded Direct Form II
/// Transposed 2nd-order biquad sections in `Double` precision (default 75 Hz tabletop).
public struct CascadedButterworthHighPassFilter: Sendable {
    public static let defaultCutoffHz = 75.0
    public static let minimumCutoffHz = 40.0
    public static let tabletopMaximumCutoffHz = 85.0
    public static let maximumCutoffHz = 250.0
    public static let defaultSampleRateHz = 16_000.0
    /// Lower-Q section first to avoid intermediate peaking.
    public static let stage1Q = 0.5411961001461970
    public static let stage2Q = 1.3065629648763766

    private static let minimumSampleRateHz = 1_000.0
    private static let nyquistHeadroomRatio = 0.48

    private struct Biquad: Sendable {
        private var b0: Double = 1
        private var b1: Double = 0
        private var b2: Double = 0
        private var a1: Double = 0
        private var a2: Double = 0
        private var z1: Double = 0
        private var z2: Double = 0

        mutating func configure(cutoffHz: Double, sampleRate: Double, q: Double) {
            let nyquist = sampleRate * CascadedButterworthHighPassFilter.nyquistHeadroomRatio
            let freq = max(1.0, min(nyquist, cutoffHz))
            let w0 = (2.0 * Double.pi * freq) / sampleRate
            let cosW0 = cos(w0)
            let sinW0 = sin(w0)
            let alpha = sinW0 / (2.0 * q)
            let a0 = 1.0 + alpha
            let halfOnePlusCos = (1.0 + cosW0) * 0.5

            b0 = halfOnePlusCos / a0
            b1 = -(1.0 + cosW0) / a0
            b2 = halfOnePlusCos / a0
            a1 = (-2.0 * cosW0) / a0
            a2 = (1.0 - alpha) / a0
            z1 = 0
            z2 = 0
        }

        mutating func reset() {
            z1 = 0
            z2 = 0
        }

        mutating func process(_ x: Double) -> Double? {
            let y = b0 * x + z1
            let nextZ1 = b1 * x - a1 * y + z2
            let nextZ2 = b2 * x - a2 * y
            guard y.isFinite && nextZ1.isFinite && nextZ2.isFinite else {
                reset()
                return nil
            }
            z1 = nextZ1
            z2 = nextZ2
            return y
        }

        func magnitudeSquared(atAngularFrequency w: Double) -> Double {
            let cosW = cos(w)
            let sinW = sin(w)
            let cos2W = cos(2.0 * w)
            let sin2W = sin(2.0 * w)
            let numRe = b0 + b1 * cosW + b2 * cos2W
            let numIm = -(b1 * sinW + b2 * sin2W)
            let denRe = 1.0 + a1 * cosW + a2 * cos2W
            let denIm = -(a1 * sinW + a2 * sin2W)
            let den = denRe * denRe + denIm * denIm
            guard den.isFinite, den > 0 else { return 0 }
            return (numRe * numRe + numIm * numIm) / den
        }
    }

    private var stage1 = Biquad()
    private var stage2 = Biquad()
    public private(set) var cutoffHz: Double
    public private(set) var sampleRate: Double
    public private(set) var tabletopClamp: Bool

    public init(
        cutoffHz: Double = 75.0,
        sampleRate: Double = 16_000.0,
        tabletopClamp: Bool = true
    ) {
        self.cutoffHz = Self.defaultCutoffHz
        self.sampleRate = Self.defaultSampleRateHz
        self.tabletopClamp = tabletopClamp
        configure(cutoffHz: cutoffHz, sampleRate: sampleRate, tabletopClamp: tabletopClamp)
    }

    public mutating func configure(
        cutoffHz: Double,
        sampleRate: Double,
        tabletopClamp: Bool? = nil
    ) {
        let resolvedTabletopClamp = tabletopClamp ?? self.tabletopClamp
        self.tabletopClamp = resolvedTabletopClamp
        self.sampleRate = sampleRate.isFinite
            ? max(Self.minimumSampleRateHz, sampleRate)
            : Self.defaultSampleRateHz
        let upperBound = resolvedTabletopClamp ? Self.tabletopMaximumCutoffHz : Self.maximumCutoffHz
        let clampedCutoff: Double
        if cutoffHz.isFinite && cutoffHz > 0 {
            clampedCutoff = min(upperBound, max(Self.minimumCutoffHz, cutoffHz))
        } else {
            // Invalid settings fall back to the 75 Hz tabletop default rather than the
            // 40 Hz floor so an invalid config never passes rumble through unattenuated.
            clampedCutoff = Self.defaultCutoffHz
        }
        self.cutoffHz = clampedCutoff
        stage1.configure(cutoffHz: clampedCutoff, sampleRate: self.sampleRate, q: Self.stage1Q)
        stage2.configure(cutoffHz: clampedCutoff, sampleRate: self.sampleRate, q: Self.stage2Q)
    }

    public mutating func reset() {
        stage1.reset()
        stage2.reset()
    }

    public mutating func processInPlace(_ samples: inout [Float]) {
        for i in samples.indices {
            let raw = samples[i]
            let x = raw.isFinite ? Double(raw) : 0.0
            guard let y1 = stage1.process(x) else {
                stage2.reset()
                samples[i] = 0
                continue
            }
            guard let y2 = stage2.process(y1) else {
                stage1.reset()
                samples[i] = 0
                continue
            }
            let out = Float(y2)
            if out.isFinite {
                samples[i] = out
            } else {
                stage1.reset()
                stage2.reset()
                samples[i] = 0
            }
        }
    }

    /// Exact analytical `20 * log10(|H1(e^{jw}) * H2(e^{jw})|)` for the configured biquads.
    public func magnitudeResponseDb(atFrequencyHz frequencyHz: Double) -> Double {
        guard frequencyHz.isFinite, sampleRate > 0 else { return -.infinity }
        let w = (2.0 * Double.pi * abs(frequencyHz)) / sampleRate
        let magSq = stage1.magnitudeSquared(atAngularFrequency: w)
            * stage2.magnitudeSquared(atAngularFrequency: w)
        guard magSq.isFinite, magSq > 0 else { return -.infinity }
        return 10.0 * log10(magSq)
    }
}

/// Pure PCM16 / Float32 / RIFF-WAVE utilities matching `src/utils/audioCodec.ts`.
public enum PCMCodec {
    private static let clipThreshold: Float = 0.98
    private static let pcm16ClampMin = -32768.0
    private static let pcm16ClampMax = 32767.0
    private static let pcm16FloatClampMin: Float = -32768.0
    private static let pcm16FloatClampMax: Float = 32767.0
    private static let pcm16FloatFullScale: Float = 32768.0
    private static let defaultFadeMs = 15.0
    private static let defaultSampleRate = 16_000.0
    private static let minimumWavSampleRate = 8_000
    private static let wavHeaderSize = 44
    private static let wavRiffHeaderRemainder = 36
    private static let wavFmtChunkSize: UInt32 = 16
    private static let minimumFmtChunkBytes = 16
    private static let pcm16BitsPerSample: UInt16 = 16

    private struct ParsedWavChunks {
        let formatTag: UInt16
        let channels: Int
        let sampleRate: Double
        let bitsPerSample: Int
        let pcmData: Data?
        let seenFmt: Bool
        let seenData: Bool
    }

    private static func parseWavChunks(_ rawBuf: UnsafeRawBufferPointer) -> ParsedWavChunks? {
        guard let base = rawBuf.baseAddress else { return nil }

        func readUInt16LE(_ offset: Int) -> UInt16 {
            UInt16(littleEndian: rawBuf.loadUnaligned(fromByteOffset: offset, as: UInt16.self))
        }
        func readUInt32LE(_ offset: Int) -> UInt32 {
            UInt32(littleEndian: rawBuf.loadUnaligned(fromByteOffset: offset, as: UInt32.self))
        }

        var formatTag: UInt16 = 0
        var channels = 0
        var sampleRate = 0.0
        var bitsPerSample = 0
        var seenFmt = false
        var seenData = false
        var pcmData: Data?
        var offset = 12

        while offset + 8 <= rawBuf.count {
            let id0 = rawBuf[offset]
            let id1 = rawBuf[offset + 1]
            let id2 = rawBuf[offset + 2]
            let id3 = rawBuf[offset + 3]
            let chunkSizeU32 = readUInt32LE(offset + 4)
            let bodyStart = offset + 8
            let remaining = rawBuf.count - bodyStart
            let chunkSize = Int(min(UInt64(chunkSizeU32), UInt64(remaining)))
            let bodyEnd = bodyStart + chunkSize

            if id0 == 0x66 && id1 == 0x6D && id2 == 0x74 && id3 == 0x20 {
                // "fmt "
                guard bodyStart + minimumFmtChunkBytes <= bodyEnd else { return nil }
                formatTag = readUInt16LE(bodyStart)
                channels = Int(readUInt16LE(bodyStart + 2))
                let rawRate = readUInt32LE(bodyStart + 4)
                sampleRate = rawRate > 0 ? max(Double(minimumWavSampleRate), Double(rawRate)) : 0
                bitsPerSample = Int(readUInt16LE(bodyStart + 14))
                seenFmt = true
            } else if id0 == 0x64 && id1 == 0x61 && id2 == 0x74 && id3 == 0x61 {
                // "data"
                if bodyEnd > bodyStart {
                    pcmData = Data(bytes: base.advanced(by: bodyStart), count: bodyEnd - bodyStart)
                } else {
                    pcmData = Data()
                }
                seenData = true
            }

            if seenFmt && seenData {
                break
            }

            let paddedRaw = UInt64(chunkSizeU32) + UInt64(chunkSizeU32 & 1)
            if paddedRaw > UInt64(remaining) {
                break
            }
            offset = bodyStart + Int(paddedRaw)
        }

        return ParsedWavChunks(
            formatTag: formatTag,
            channels: channels,
            sampleRate: sampleRate,
            bitsPerSample: bitsPerSample,
            pcmData: pcmData,
            seenFmt: seenFmt,
            seenData: seenData
        )
    }

    public static func computeRMS(_ samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSq: Double = 0
        for s in samples {
            let d = s.isFinite ? Double(s) : 0.0
            sumSq += d * d
        }
        return Float(sqrt(sumSq / Double(samples.count)))
    }

    /// Raw PCM16LE encode + metrics (no Base64 allocation). Hot path for live capture.
    public static func encodeFloat32ToInt16DataWithMetrics(_ samples: [Float]) -> PCM16RawEncodeMetrics {
        var bytes = Data(count: samples.count * 2)
        var peak: Float = 0
        var clipped = 0
        var sumSq: Double = 0

        bytes.withUnsafeMutableBytes { rawBuf in
            for i in 0..<samples.count {
                let raw = samples[i].isFinite ? samples[i] : 0
                let absVal = abs(raw)
                if absVal > peak { peak = absVal }
                if absVal >= clipThreshold { clipped += 1 }
                sumSq += Double(raw) * Double(raw)
                let clamped = max(-1.0, min(1.0, raw))
                let scaled: Int16 = clamped < 0
                    ? Int16(max(pcm16FloatClampMin, min(pcm16FloatClampMax, round(clamped * pcm16FloatFullScale))))
                    : Int16(max(pcm16FloatClampMin, min(pcm16FloatClampMax, round(clamped * pcm16FloatClampMax))))
                rawBuf.storeBytes(of: scaled.littleEndian, toByteOffset: i * 2, as: Int16.self)
            }
        }

        let rms = samples.isEmpty ? 0 : Float(sqrt(sumSq / Double(samples.count)))
        return PCM16RawEncodeMetrics(
            pcm16: bytes,
            peak: peak,
            clippedSamples: clipped,
            rms: rms
        )
    }

    public static func encodeFloat32ToInt16Base64WithMetrics(_ samples: [Float]) -> PCM16EncodeMetrics {
        let raw = encodeFloat32ToInt16DataWithMetrics(samples)
        return PCM16EncodeMetrics(
            base64: raw.pcm16.base64EncodedString(),
            pcm16Data: raw.pcm16,
            peak: raw.peak,
            clippedSamples: raw.clippedSamples,
            rms: raw.rms
        )
    }

    public static func decodeInt16DataToFloat32(_ data: Data) -> [Float] {
        let sampleCount = data.count / 2
        guard sampleCount > 0 else { return [] }
        var out = [Float](repeating: 0, count: sampleCount)
        data.withUnsafeBytes { rawBuf in
            let inv: Float = 1.0 / pcm16FloatFullScale
            for i in 0..<sampleCount {
                let rawSample = rawBuf.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                out[i] = Float(Int16(littleEndian: rawSample)) * inv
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

    /// Strict base64 -> non-empty, even-byte PCM16LE fallback conversion used by
    /// negotiated binary audio frame helpers (`LiveBinaryAudioFrame`).
    public static func pcm16Data(fromBase64 base64: String) -> Data? {
        let trimmed = base64.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = Data(base64Encoded: trimmed),
              data.count >= 2,
              data.count % 2 == 0 else {
            return nil
        }
        return data
    }

    /// Strict PCM16LE -> base64 JSON v1 fallback conversion.
    public static func base64PCM16(fromPCM16Data data: Data) -> String? {
        guard data.count >= 2, data.count % 2 == 0 else { return nil }
        return data.base64EncodedString()
    }

    public static func decodeWavToFloat32PCM(
        _ wavData: Data
    ) -> (samples: [Float], sampleRate: Double, channels: Int)? {
        wavData.withUnsafeBytes { rawBuf -> (samples: [Float], sampleRate: Double, channels: Int)? in
            guard rawBuf.count >= wavHeaderSize, rawBuf.baseAddress != nil else { return nil }
            guard rawBuf[0] == 0x52, rawBuf[1] == 0x49, rawBuf[2] == 0x46, rawBuf[3] == 0x46, // "RIFF"
                  rawBuf[8] == 0x57, rawBuf[9] == 0x41, rawBuf[10] == 0x56, rawBuf[11] == 0x45 // "WAVE"
            else { return nil }
            guard let parsed = parseWavChunks(rawBuf) else { return nil }

            guard parsed.seenFmt,
                  parsed.seenData,
                  parsed.formatTag == 1,
                  (1...8).contains(parsed.channels),
                  parsed.sampleRate > 0,
                  parsed.bitsPerSample == Int(pcm16BitsPerSample),
                  let pcm = parsed.pcmData else {
                return nil
            }
            let samples = decodeInt16DataToFloat32(pcm)
            guard samples.count >= parsed.channels else { return nil }
            return (samples: samples, sampleRate: parsed.sampleRate, channels: parsed.channels)
        }
    }

    /// Raw zeroed PCM16LE frame (`frameCount` samples = `frameCount * 2` bytes, minimum 1 sample).
    public static func silencePCM16Data(frameCount: Int) -> Data {
        let count = max(1, frameCount)
        return Data(count: count * 2)
    }

    public static func silenceBase64(sampleCount: Int) -> String {
        silencePCM16Data(frameCount: sampleCount).base64EncodedString()
    }

    /// Applies the cosine boundary fade-out directly on raw PCM16LE data.
    public static func applyFadeOutPCM16(
        _ pcm16: Data,
        fadeMs: Double = 15.0,
        sampleRate: Double = 16_000.0
    ) -> Data {
        let sampleCount = pcm16.count / 2
        guard sampleCount > 0 else { return pcm16 }
        let safeFadeMs = (fadeMs.isFinite && fadeMs > 0) ? fadeMs : defaultFadeMs
        let safeSampleRate = (sampleRate.isFinite && sampleRate > 0) ? sampleRate : defaultSampleRate
        let fadeSamples = max(1, min(sampleCount, Int(jsRound((safeFadeMs / 1000.0) * safeSampleRate))))
        var data = Data(pcm16.prefix(sampleCount * 2))
        let startIdx = sampleCount - fadeSamples
        data.withUnsafeMutableBytes { rawBuf in
            for k in 0..<fadeSamples {
                let idx = startIdx + k
                let byteOffset = idx * 2
                let rawSample = rawBuf.loadUnaligned(fromByteOffset: byteOffset, as: Int16.self)
                let sample = Double(Int16(littleEndian: rawSample))
                let gain = 0.5 * (1.0 + cos((Double.pi * Double(k + 1)) / Double(fadeSamples)))
                let faded = Int16(max(pcm16ClampMin, min(pcm16ClampMax, jsRound(sample * gain))))
                rawBuf.storeBytes(of: faded.littleEndian, toByteOffset: byteOffset, as: Int16.self)
            }
        }
        return data
    }

    public static func applyFadeOutBase64(
        _ base64: String,
        fadeMs: Double = 15.0,
        sampleRate: Double = 16_000.0
    ) -> String {
        guard let decoded = Data(base64Encoded: base64), decoded.count / 2 > 0 else { return base64 }
        return applyFadeOutPCM16(decoded, fadeMs: fadeMs, sampleRate: sampleRate).base64EncodedString()
    }

    /// Linearly scales every Int16LE sample by a finite clamped gain `>= 0`.
    public static func scalePCM16(_ pcm16: Data, gain: Double) -> Data {
        let sampleCount = pcm16.count / 2
        guard sampleCount > 0 else { return Data() }
        let safeGain = gain.isFinite ? max(0.0, gain) : 0.0
        if safeGain == 0.0 {
            return Data(count: sampleCount * 2)
        }
        var out = Data(count: sampleCount * 2)
        pcm16.withUnsafeBytes { src in
            out.withUnsafeMutableBytes { dst in
                for i in 0..<sampleCount {
                    let raw = src.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                    let sample = Double(Int16(littleEndian: raw))
                    let scaled = jsRound(sample * safeGain)
                    let clamped = max(pcm16ClampMin, min(pcm16ClampMax, scaled))
                    let outSample = Int16(clamped)
                    dst.storeBytes(of: outSample.littleEndian, toByteOffset: i * 2, as: Int16.self)
                }
            }
        }
        return out
    }

    /// Applies a raised-cosine gain crossfade from `startGain` to `endGain` over
    /// `rampTotalSamples` starting at `rampOffsetSamples`, returning the advanced offset.
    /// Samples at or after `rampTotalSamples` hold `endGain`.
    public static func applyGainRampPCM16(
        _ pcm16: Data,
        startGain: Double,
        endGain: Double,
        rampTotalSamples: Int,
        rampOffsetSamples: Int
    ) -> (data: Data, nextOffsetSamples: Int) {
        let sampleCount = pcm16.count / 2
        let safeStart = startGain.isFinite ? max(0.0, startGain) : 0.0
        let safeEnd = endGain.isFinite ? max(0.0, endGain) : 0.0
        let total = max(0, rampTotalSamples)
        let initialOffset = max(0, rampOffsetSamples)
        let nextOffset: Int = total > 0 ? min(total, initialOffset + sampleCount) : 0
        guard sampleCount > 0 else { return (Data(), nextOffset) }

        var out = Data(count: sampleCount * 2)
        var offset = initialOffset
        pcm16.withUnsafeBytes { src in
            out.withUnsafeMutableBytes { dst in
                for i in 0..<sampleCount {
                    let gain: Double
                    if total <= 0 || offset >= total {
                        gain = safeEnd
                    } else {
                        let progress = Double(offset) / Double(total)
                        let weight = 0.5 * (1.0 - cos(Double.pi * progress))
                        gain = safeStart + (safeEnd - safeStart) * weight
                    }
                    let raw = src.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                    let sample = Double(Int16(littleEndian: raw))
                    let scaled = jsRound(sample * gain)
                    let clamped = max(pcm16ClampMin, min(pcm16ClampMax, scaled))
                    let outSample = Int16(clamped)
                    dst.storeBytes(of: outSample.littleEndian, toByteOffset: i * 2, as: Int16.self)
                    if total > 0 && offset < total {
                        offset += 1
                    }
                }
            }
        }
        return (out, nextOffset)
    }

    /// Losslessly coalesces raw PCM16LE chunks into one (or two balanced) sample-aligned frames.
    public static func coalescePCM16Chunks(
        _ chunks: [Data],
        maxChunkBytes: Int = 6_400
    ) -> [Data] {
        guard chunks.count > 1 else { return chunks }
        var decoded: [Data] = []
        var totalBytes = 0

        for chunk in chunks where !chunk.isEmpty {
            let evenLen = chunk.count - (chunk.count % 2)
            if evenLen < 2 { return chunks }
            decoded.append(evenLen == chunk.count ? chunk : Data(chunk.prefix(evenLen)))
            totalBytes += evenLen
        }

        guard decoded.count > 1, totalBytes >= 2 else { return chunks }
        var combined = Data(capacity: totalBytes)
        for part in decoded {
            combined.append(part)
        }
        if totalBytes <= maxChunkBytes {
            return [combined]
        }
        let splitBytes = (totalBytes / 4) * 2
        if splitBytes < 2 || splitBytes >= totalBytes {
            return [combined]
        }
        return [
            combined.subdata(in: 0..<splitBytes),
            combined.subdata(in: splitBytes..<totalBytes),
        ]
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
        let safeRate = UInt32(max(minimumWavSampleRate, sampleRate))
        let evenPCM = pcm.count % 2 == 0 ? pcm : pcm.prefix(pcm.count - 1)
        let dataSize = UInt32(evenPCM.count)
        let riffSize = UInt32(wavRiffHeaderRemainder) + dataSize
        let byteRate = safeRate * 2

        var wav = Data(capacity: wavHeaderSize + evenPCM.count)
        wav.append(contentsOf: "RIFF".utf8)
        appendUInt32LE(&wav, riffSize)
        wav.append(contentsOf: "WAVE".utf8)
        wav.append(contentsOf: "fmt ".utf8)
        appendUInt32LE(&wav, wavFmtChunkSize)
        appendUInt16LE(&wav, 1) // PCM
        appendUInt16LE(&wav, 1) // Mono
        appendUInt32LE(&wav, safeRate)
        appendUInt32LE(&wav, byteRate)
        appendUInt16LE(&wav, 2) // Block align
        appendUInt16LE(&wav, pcm16BitsPerSample) // Bits per sample
        wav.append(contentsOf: "data".utf8)
        appendUInt32LE(&wav, dataSize)
        wav.append(evenPCM)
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
