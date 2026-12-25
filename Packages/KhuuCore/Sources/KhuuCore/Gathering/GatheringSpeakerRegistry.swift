import Foundation

public enum GatheringVoices {
    public static let geminiMale = ["Puck", "Charon", "Fenrir", "Orus", "Enceladus", "Iapetus"]
    public static let geminiFemale = ["Kore", "Aoede", "Zephyr", "Leda", "Callirrhoe", "Despina"]
    public static let geminiNeutral = ["Zephyr", "Puck", "Aoede", "Charon", "Kore", "Orus"]
    /// Verified DEFAULT_AMERICAN_SONIOX_* pools mirrored from `sonioxVoiceMatcher.ts`.
    public static let sonioxMale = ["Adrian", "Logan", "Reid", "Bryce", "Shane", "Nathan"]
    public static let sonioxFemale = ["Grace", "Brooke", "Hazel", "Iris", "Nora", "Juliet"]
    public static let sonioxNeutral = ["Grace", "Adrian", "Brooke", "Logan", "Hazel", "Reid"]
    public static let cloneMinSpeechMs = 4500.0
    public static let cloneMaxAudioMs = 12000.0
    public static let maxClonedSpeakers = 6
    public static let speakerColorCount = 6
    public static let speakerFallbackWindowMs = 2_500.0
    public static let ringBufferDefaultMs = 45000.0
}

func jsRound(_ value: Double) -> Double {
    floor(value + 0.5)
}

private func jsRoundInt(_ value: Double) -> Int {
    Int(jsRound(value))
}

private func stripControlCharsSingleLine(_ text: String, maxChars: Int) -> String {
    var out = ""
    for scalar in text.unicodeScalars {
        let cp = scalar.value
        if cp <= 0x1F || (cp >= 0x7F && cp <= 0x9F) {
            if cp == 0x09 || cp == 0x0A || cp == 0x0D {
                out.unicodeScalars.append(" ")
            }
            continue
        }
        out.unicodeScalars.append(scalar)
    }
    let collapsed = out.replacingOccurrences(of: " {2,}", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    let units = Array(collapsed.utf16)
    if units.count <= maxChars { return collapsed }
    return String(decoding: units.prefix(maxChars), as: UTF16.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func computeMedian(_ values: [Double]) -> Double {
    let sorted = values.sorted()
    let mid = sorted.count / 2
    if sorted.count % 2 == 1 { return sorted[mid] }
    return (sorted[mid - 1] + sorted[mid]) / 2
}

private enum SpeakerSampleRateDefaults {
    static let lowHz = 8_000
    static let standardHz = 16_000
}

public enum SpeakerPitchEstimator {
    private static let pitchMinHz = 75.0
    private static let pitchMaxHz = 340.0
    private static let voicedRmsMin = 0.012
    private static let frameSeconds = 0.03
    private static let hopSeconds = 0.015
    private static let maxFrames = 240
    private static let yinAbsoluteThreshold = 0.15
    private static let yinFallbackThreshold = 0.25
    private static let boundarySkipThreshold = 0.05

    private static func decodePcm16Samples(_ pcm16: Data, sampleCount: Int) -> [Int16] {
        var out = [Int16](repeating: 0, count: sampleCount)
        pcm16.withUnsafeBytes { raw in
            for i in 0..<sampleCount {
                let value = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                out[i] = Int16(littleEndian: value)
            }
        }
        return out
    }

    private static func normalizeFrame(
        samples: [Int16],
        start: Int,
        frameSamples: Int,
        frame: inout [Double]
    ) -> Double {
        var mean = 0.0
        for i in 0..<frameSamples {
            let sample = Double(samples[start + i]) / 32768.0
            frame[i] = sample
            mean += sample
        }
        mean /= Double(frameSamples)

        var energy = 0.0
        for i in 0..<frameSamples {
            let centered = frame[i] - mean
            frame[i] = centered
            energy += centered * centered
        }
        return sqrt(energy / Double(frameSamples))
    }

    private static func computeCmndf(
        frame: [Double],
        cmndf: inout [Double],
        maxLag: Int,
        windowSize: Int
    ) {
        cmndf[0] = 1
        var runningSum = 0.0
        for tau in 1...maxLag {
            var diff = 0.0
            for j in 0..<windowSize {
                let delta = frame[j] - frame[j + tau]
                diff += delta * delta
            }
            runningSum += diff
            cmndf[tau] = runningSum > 0 ? (diff * Double(tau)) / runningSum : 1
        }
    }

    private static func selectBestTau(
        cmndf: [Double],
        minLag: Int,
        maxLag: Int
    ) -> Int {
        var bestTau = -1
        for tau in minLag...maxLag {
            if cmndf[tau] < yinAbsoluteThreshold {
                var localMin = tau
                while localMin + 1 <= maxLag && cmndf[localMin + 1] < cmndf[localMin] {
                    localMin += 1
                }
                bestTau = localMin
                break
            }
        }
        if bestTau == -1 {
            var globalMinTau = minLag
            var globalMinVal = cmndf[minLag]
            for tau in (minLag + 1)...maxLag {
                let val = cmndf[tau]
                if val < globalMinVal {
                    globalMinVal = val
                    globalMinTau = tau
                }
            }
            if globalMinVal < yinFallbackThreshold {
                bestTau = globalMinTau
            }
        }
        return bestTau
    }

    private static func shouldSkipBoundaryLag(
        bestTau: Int,
        minLag: Int,
        maxLag: Int,
        cmndf: [Double]
    ) -> Bool {
        if bestTau == maxLag && cmndf[maxLag] < cmndf[maxLag - 1] && cmndf[maxLag] >= boundarySkipThreshold {
            return true
        }
        if bestTau == minLag && cmndf[minLag] < cmndf[minLag + 1] && cmndf[minLag] >= boundarySkipThreshold {
            return true
        }
        return false
    }

    private static func refinedPitchHz(
        sampleRate: Double,
        bestTau: Int,
        minLag: Int,
        maxLag: Int,
        cmndf: [Double]
    ) -> Double? {
        var refinedTau = Double(bestTau)
        if bestTau > minLag && bestTau < maxLag {
            let s0 = cmndf[bestTau - 1]
            let s1 = cmndf[bestTau]
            let s2 = cmndf[bestTau + 1]
            let denom = 2 * (2 * s1 - s2 - s0)
            if abs(denom) > 1e-12 {
                let shift = max(-0.5, min(0.5, (s0 - s2) / denom))
                refinedTau = Double(bestTau) + shift
            }
        }
        let f0 = sampleRate / refinedTau
        if f0.isFinite && f0 >= pitchMinHz && f0 <= pitchMaxHz {
            return f0
        }
        return nil
    }

    public static func estimateSpeakerPitchHz(
        pcm16: Data,
        sampleRate: Double
    ) -> Double? {
        if !sampleRate.isFinite || sampleRate < 4000 { return nil }
        let totalSamples = pcm16.count / 2
        let frameSamples = jsRoundInt(sampleRate * frameSeconds)
        if frameSamples < 32 || totalSamples < frameSamples { return nil }

        let minLag = max(2, Int(floor(sampleRate / pitchMaxHz)))
        let maxLag = Int(floor(sampleRate / pitchMinHz))
        let windowSize = frameSamples - maxLag - 1
        if maxLag <= minLag || windowSize < 16 { return nil }

        let baseHop = max(1, jsRoundInt(sampleRate * hopSeconds))
        let maxStart = totalSamples - frameSamples
        let estFrames = maxStart / baseHop + 1
        let hop = estFrames > maxFrames
            ? max(baseHop, Int(ceil(Double(maxStart) / Double(maxFrames))))
            : baseHop

        let samples = decodePcm16Samples(pcm16, sampleCount: totalSamples)
        var frame = [Double](repeating: 0, count: frameSamples)
        var cmndf = [Double](repeating: 0, count: maxLag + 1)
        var voicedF0s: [Double] = []

        var start = 0
        while start <= maxStart {
            let rms = normalizeFrame(
                samples: samples,
                start: start,
                frameSamples: frameSamples,
                frame: &frame
            )
            if rms >= voicedRmsMin {
                computeCmndf(frame: frame, cmndf: &cmndf, maxLag: maxLag, windowSize: windowSize)
                let bestTau = selectBestTau(cmndf: cmndf, minLag: minLag, maxLag: maxLag)
                if bestTau >= minLag,
                   !shouldSkipBoundaryLag(bestTau: bestTau, minLag: minLag, maxLag: maxLag, cmndf: cmndf),
                   let f0 = refinedPitchHz(
                       sampleRate: sampleRate,
                       bestTau: bestTau,
                       minLag: minLag,
                       maxLag: maxLag,
                       cmndf: cmndf
                   ) {
                    voicedF0s.append(f0)
                }
            }
            start += hop
        }

        if voicedF0s.isEmpty { return nil }
        return jsRound(computeMedian(voicedF0s) * 10) / 10
    }
}

public func inferGenderFromPitchHz(_ pitchHz: Double?) -> SpeakerGender {
    guard let pitchHz, pitchHz.isFinite, pitchHz > 0 else { return .neutral }
    if pitchHz < 162 { return .male }
    if pitchHz >= 178 { return .female }
    return .neutral
}

public struct SpeakerPcmRingBufferOptions: Sendable {
    public var maxDurationMs: Double
    public var sampleRate: Int

    public init(maxDurationMs: Double = GatheringVoices.ringBufferDefaultMs, sampleRate: Int = 16_000) {
        self.maxDurationMs = maxDurationMs
        self.sampleRate = sampleRate
    }
}

private struct PcmRingChunk {
    var startMs: Double
    var endMs: Double
    var pcm: Data
    var playbackActive: Bool
}

public final class SpeakerPcmRingBuffer {
    private let maxDurationMsValue: Double
    private let sampleRateValue: Int
    private var chunks: [PcmRingChunk] = []
    public private(set) var totalAudioMs: Double = 0

    public init(options: SpeakerPcmRingBufferOptions = SpeakerPcmRingBufferOptions()) {
        if options.maxDurationMs.isFinite && options.maxDurationMs > 0 {
            maxDurationMsValue = options.maxDurationMs
        } else {
            maxDurationMsValue = GatheringVoices.ringBufferDefaultMs
        }
        sampleRateValue = options.sampleRate == SpeakerSampleRateDefaults.lowHz
            ? SpeakerSampleRateDefaults.lowHz
            : SpeakerSampleRateDefaults.standardHz
    }

    public var sampleRate: Int { sampleRateValue }
    public var maxDurationMs: Double { maxDurationMsValue }
    public var chunkCount: Int { chunks.count }

    public func pushPcm(_ pcm: Data, playbackActive: Bool = false) {
        let evenBytes = pcm.count - (pcm.count % 2)
        if evenBytes <= 0 { return }
        let copied = pcm.subdata(in: 0..<evenBytes)
        let chunkDurationMs = (Double(evenBytes) / 2 / Double(sampleRateValue)) * 1000
        let startMs = totalAudioMs
        let endMs = startMs + chunkDurationMs
        totalAudioMs = endMs
        chunks.append(PcmRingChunk(startMs: startMs, endMs: endMs, pcm: copied, playbackActive: playbackActive))

        let cutoffMs = max(0, totalAudioMs - maxDurationMsValue)
        while let first = chunks.first, first.endMs <= cutoffMs {
            chunks.removeFirst()
        }
        if let head = chunks.first, head.startMs < cutoffMs {
            let trimMs = cutoffMs - head.startMs
            let trimSamples = Int(floor((trimMs / 1000) * Double(sampleRateValue)))
            let trimBytes = min(head.pcm.count, trimSamples * 2)
            if trimBytes >= head.pcm.count {
                chunks.removeFirst()
            } else if trimBytes > 0 {
                chunks[0].startMs = head.startMs + (Double(trimSamples) / Double(sampleRateValue)) * 1000
                chunks[0].pcm = head.pcm.subdata(in: trimBytes..<head.pcm.count)
            }
        }
    }

    public func extractCleanRange(startMs: Double, endMs: Double) -> (pcm: Data, durationMs: Double) {
        if !startMs.isFinite || !endMs.isFinite || endMs <= startMs {
            return (Data(), 0)
        }
        var pcm = Data()
        for chunk in chunks {
            if chunk.playbackActive { continue }
            if chunk.endMs <= startMs || chunk.startMs >= endMs { continue }
            let ovStart = max(chunk.startMs, startMs)
            let ovEnd = min(chunk.endMs, endMs)
            let chunkSamples = chunk.pcm.count / 2
            let startSample = max(0, Int(floor(((ovStart - chunk.startMs) / 1000) * Double(sampleRateValue))))
            let endSample = min(chunkSamples, Int(ceil(((ovEnd - chunk.startMs) / 1000) * Double(sampleRateValue))))
            if endSample > startSample {
                pcm.append(chunk.pcm.subdata(in: (startSample * 2)..<(endSample * 2)))
            }
        }
        let durationMs = (Double(pcm.count) / 2 / Double(sampleRateValue)) * 1000
        return (pcm, durationMs)
    }

    public func clear() {
        chunks.removeAll()
        totalAudioMs = 0
    }
}

public struct GatheringSpeakerRegistryOptions {
    public var maxClonedSpeakers: Int
    public var cloneMinSpeechMs: Double
    public var now: () -> Double

    public init(
        maxClonedSpeakers: Int = GatheringVoices.maxClonedSpeakers,
        cloneMinSpeechMs: Double = GatheringVoices.cloneMinSpeechMs,
        now: @escaping () -> Double = { Date().timeIntervalSince1970 * 1000 }
    ) {
        self.maxClonedSpeakers = maxClonedSpeakers
        self.cloneMinSpeechMs = cloneMinSpeechMs
        self.now = now
    }
}

public struct RecordSpeakerSpeechResult: Sendable, Equatable {
    public var profile: GatheringSpeakerProfile
    public var changed: Bool
    public var readyForClone: Bool
    public var enrollmentPcmBytes: Int
}

public struct GatheringSpeakerUpdate: Sendable, Equatable {
    public var customName: String?
    public var gender: SpeakerGender?

    public init(customName: String? = nil, gender: SpeakerGender? = nil) {
        self.customName = customName
        self.gender = gender
    }
}

private struct SpeakerEnrollmentState {
    var sampleRate: Double?
    var chunks: [Data] = []
    var bytes: Int = 0
    var durationMs: Double = 0
}

private enum SpeakerVoiceLifecycle {
    case preset(SpeakerEnrollmentState)
    case cloning(SpeakerEnrollmentState)
    case cloned(voiceId: String)
    case failed

    var status: GatheringSpeakerVoiceStatus {
        switch self {
        case .preset: return .preset
        case .cloning: return .cloning
        case .cloned: return .cloned
        case .failed: return .failed
        }
    }

    var clonedVoiceId: String? {
        if case .cloned(let voiceId) = self { return voiceId }
        return nil
    }

    var isActiveClone: Bool {
        switch self {
        case .cloning, .cloned: return true
        case .preset, .failed: return false
        }
    }
}

private struct InternalSpeakerState {
    var speakerId: String
    var ordinal: Int
    var defaultLabel: String
    var label: String
    var customName: String?
    var gender: SpeakerGender
    var genderLockedByUser: Bool = false
    var estimatedPitchHz: Double?
    var pitchSamplesHz: [Double] = []
    var geminiVoiceName: String
    var sonioxVoiceName: String
    var voice: SpeakerVoiceLifecycle
    var colorIndex: Int
    var speechDurationMs: Double = 0
}

/// Mirrors `GatheringSpeakerRegistry` in `backend/server/shared/utils/gatheringLogic.ts`.
public final class GatheringSpeakerRegistry {
    private static let pitchHistoryLimit = 16
    private static let pitchChangeThresholdHz = 5.0

    private let maxClonedSpeakers: Int
    private var cloneMinSpeechMs: Double
    private let now: () -> Double
    private var speakers: [String: InternalSpeakerState] = [:]
    private var speakerOrder: [String] = []
    private var nextOrdinal = 0
    private var lastRoomSpeakerId: String?
    private var lastRoomSpeakerAtMs: Double = 0

    public init(options: GatheringSpeakerRegistryOptions = GatheringSpeakerRegistryOptions()) {
        if options.maxClonedSpeakers >= 0 {
            maxClonedSpeakers = options.maxClonedSpeakers
        } else {
            maxClonedSpeakers = GatheringVoices.maxClonedSpeakers
        }
        if options.cloneMinSpeechMs.isFinite && options.cloneMinSpeechMs > 0 {
            cloneMinSpeechMs = jsRound(options.cloneMinSpeechMs)
        } else {
            cloneMinSpeechMs = GatheringVoices.cloneMinSpeechMs
        }
        now = options.now
    }

    public func setCloneMinSpeechMs(_ ms: Double) {
        if ms.isFinite && ms > 0 {
            cloneMinSpeechMs = max(500, jsRound(ms))
        }
    }

    private func normalizeSpeakerId(_ raw: String) -> String {
        let clean = stripControlCharsSingleLine(raw, maxChars: 24)
        return clean.isEmpty ? "1" : clean
    }

    private func toProfile(_ entry: InternalSpeakerState) -> GatheringSpeakerProfile {
        GatheringSpeakerProfile(
            speakerId: entry.speakerId,
            label: entry.label,
            customName: entry.customName,
            gender: entry.gender,
            estimatedPitchHz: entry.estimatedPitchHz,
            geminiVoiceName: entry.geminiVoiceName,
            sonioxVoiceName: entry.sonioxVoiceName,
            clonedVoiceId: entry.voice.clonedVoiceId,
            voiceStatus: entry.voice.status,
            colorIndex: entry.colorIndex,
            speechDurationMs: jsRound(entry.speechDurationMs)
        )
    }

    private func geminiPool(for gender: SpeakerGender) -> [String] {
        switch gender {
        case .male: return GatheringVoices.geminiMale
        case .female: return GatheringVoices.geminiFemale
        case .neutral: return GatheringVoices.geminiNeutral
        }
    }

    private func sonioxPool(for gender: SpeakerGender) -> [String] {
        switch gender {
        case .male: return GatheringVoices.sonioxMale
        case .female: return GatheringVoices.sonioxFemale
        case .neutral: return GatheringVoices.sonioxNeutral
        }
    }

    private func pickDistinctVoice(
        pool: [String],
        currentVoice: String?,
        excludeSpeakerId: String,
        getUsedVoice: (InternalSpeakerState) -> String,
        ordinal: Int
    ) -> String {
        if let currentVoice, pool.contains(currentVoice) { return currentVoice }
        var counts: [String: Int] = [:]
        for voice in pool { counts[voice] = 0 }
        for id in speakerOrder {
            guard let state = speakers[id], id != excludeSpeakerId else { continue }
            let used = getUsedVoice(state)
            if counts[used] != nil { counts[used, default: 0] += 1 }
        }
        for voice in pool where (counts[voice] ?? 0) == 0 {
            return voice
        }
        var bestVoice = pool[(ordinal - 1) % pool.count]
        var bestCount = counts[bestVoice] ?? Int.max
        for voice in pool {
            let count = counts[voice] ?? 0
            if count < bestCount {
                bestCount = count
                bestVoice = voice
            }
        }
        return bestVoice
    }

    private func countActiveClones(excludeSpeakerId: String? = nil) -> Int {
        var count = 0
        for id in speakerOrder {
            if let excludeSpeakerId, id == excludeSpeakerId { continue }
            guard let state = speakers[id] else { continue }
            if state.voice.isActiveClone { count += 1 }
        }
        return count
    }

    private func getOrCreateInternal(_ rawSpeakerId: String) -> (entry: InternalSpeakerState, created: Bool) {
        let speakerId = normalizeSpeakerId(rawSpeakerId)
        if let existing = speakers[speakerId] {
            return (existing, false)
        }
        nextOrdinal += 1
        let ordinal = nextOrdinal
        let defaultLabel = "Speaker \(ordinal)"
        let geminiVoiceName = pickDistinctVoice(
            pool: geminiPool(for: .neutral),
            currentVoice: nil,
            excludeSpeakerId: speakerId,
            getUsedVoice: { $0.geminiVoiceName },
            ordinal: ordinal
        )
        let sonioxVoiceName = pickDistinctVoice(
            pool: sonioxPool(for: .neutral),
            currentVoice: nil,
            excludeSpeakerId: speakerId,
            getUsedVoice: { $0.sonioxVoiceName },
            ordinal: ordinal
        )
        let entry = InternalSpeakerState(
            speakerId: speakerId,
            ordinal: ordinal,
            defaultLabel: defaultLabel,
            label: defaultLabel,
            customName: nil,
            gender: .neutral,
            estimatedPitchHz: nil,
            pitchSamplesHz: [],
            geminiVoiceName: geminiVoiceName,
            sonioxVoiceName: sonioxVoiceName,
            voice: .preset(SpeakerEnrollmentState()),
            colorIndex: (ordinal - 1) % GatheringVoices.speakerColorCount,
            speechDurationMs: 0
        )
        speakers[speakerId] = entry
        speakerOrder.append(speakerId)
        return (entry, true)
    }

    public func ensureSpeaker(_ speakerId: String) -> GatheringSpeakerProfile {
        toProfile(getOrCreateInternal(speakerId).entry)
    }

    public func getProfile(_ speakerId: String) -> GatheringSpeakerProfile? {
        let normalized = normalizeSpeakerId(speakerId)
        guard let entry = speakers[normalized] else { return nil }
        return toProfile(entry)
    }

    public func getAllProfiles() -> [GatheringSpeakerProfile] {
        speakerOrder.compactMap { speakers[$0].map(toProfile) }
    }

    private func resolveEffectiveNowMs(_ nowMs: Double?) -> Double {
        if let nowMs, nowMs.isFinite { return nowMs }
        return now()
    }

    private func appendEnrollmentAudio(
        entry: inout InternalSpeakerState,
        pcm: Data,
        evenBytes: Int,
        validSampleRate: Double
    ) {
        let chunkDurationMs = (Double(evenBytes) / 2 / validSampleRate) * 1000
        entry.speechDurationMs += chunkDurationMs

        if case .preset(var enrollment) = entry.voice {
            if let prevRate = enrollment.sampleRate, prevRate != validSampleRate {
                enrollment.chunks = []
                enrollment.bytes = 0
                enrollment.durationMs = 0
            }
            enrollment.sampleRate = validSampleRate
            let maxEnrollmentBytes = Int(floor((GatheringVoices.cloneMaxAudioMs / 1000) * validSampleRate)) * 2
            let remainingBytes = maxEnrollmentBytes - enrollment.bytes
            if remainingBytes >= 2 {
                let takeBytes = min(evenBytes, remainingBytes - (remainingBytes % 2))
                if takeBytes > 0 {
                    enrollment.chunks.append(pcm.subdata(in: 0..<takeBytes))
                    enrollment.bytes += takeBytes
                    enrollment.durationMs =
                        (Double(enrollment.bytes) / 2 / validSampleRate) * 1000
                }
            }
            entry.voice = .preset(enrollment)
        }
    }

    private func updatePitchAndGender(
        entry: inout InternalSpeakerState,
        pcm: Data,
        validSampleRate: Double,
        changed: inout Bool
    ) {
        guard let estimatedPitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
            pcm16: pcm,
            sampleRate: validSampleRate
        ) else { return }
        entry.pitchSamplesHz.append(estimatedPitch)
        if entry.pitchSamplesHz.count > Self.pitchHistoryLimit {
            entry.pitchSamplesHz.removeFirst()
        }
        let prevPitch = entry.estimatedPitchHz
        let nextPitch = jsRound(computeMedian(entry.pitchSamplesHz) * 10) / 10
        entry.estimatedPitchHz = nextPitch
        if prevPitch == nil || abs(nextPitch - (prevPitch ?? 0)) >= Self.pitchChangeThresholdHz {
            changed = true
        }
        if !entry.genderLockedByUser {
            let inferred = inferGenderFromPitchHz(nextPitch)
            if inferred != entry.gender {
                entry.gender = inferred
                reassignVoices(entry: &entry, gender: inferred)
                changed = true
            }
        }
    }

    private func reassignVoices(entry: inout InternalSpeakerState, gender: SpeakerGender) {
        entry.geminiVoiceName = pickDistinctVoice(
            pool: geminiPool(for: gender),
            currentVoice: entry.geminiVoiceName,
            excludeSpeakerId: entry.speakerId,
            getUsedVoice: { $0.geminiVoiceName },
            ordinal: entry.ordinal
        )
        entry.sonioxVoiceName = pickDistinctVoice(
            pool: sonioxPool(for: gender),
            currentVoice: entry.sonioxVoiceName,
            excludeSpeakerId: entry.speakerId,
            getUsedVoice: { $0.sonioxVoiceName },
            ordinal: entry.ordinal
        )
    }

    private func cloneReadiness(
        for entry: InternalSpeakerState
    ) -> (readyForClone: Bool, enrollmentBytes: Int) {
        if case .preset(let enrollment) = entry.voice,
           enrollment.durationMs >= cloneMinSpeechMs,
           countActiveClones() < maxClonedSpeakers {
            let enrollmentBytes = enrollment.chunks.reduce(0) { $0 + $1.count }
            return (true, enrollmentBytes)
        }
        return (false, 0)
    }

    public func recordSpeakerSpeech(
        speakerId: String,
        pcm: Data,
        sampleRate: Double,
        nowMs: Double? = nil,
        hasExplicitSpeakerTag: Bool = true
    ) -> RecordSpeakerSpeechResult {
        let createdPair = getOrCreateInternal(speakerId)
        var entry = createdPair.entry
        if hasExplicitSpeakerTag {
            lastRoomSpeakerId = entry.speakerId
            lastRoomSpeakerAtMs = resolveEffectiveNowMs(nowMs)
        }

        var changed = createdPair.created
        let validSampleRate = (sampleRate.isFinite && sampleRate >= 4000)
            ? sampleRate
            : Double(SpeakerSampleRateDefaults.standardHz)
        let evenBytes = pcm.count - (pcm.count % 2)

        if evenBytes > 0 {
            appendEnrollmentAudio(
                entry: &entry,
                pcm: pcm,
                evenBytes: evenBytes,
                validSampleRate: validSampleRate
            )
            updatePitchAndGender(
                entry: &entry,
                pcm: pcm,
                validSampleRate: validSampleRate,
                changed: &changed
            )
        }

        speakers[entry.speakerId] = entry
        let readiness = cloneReadiness(for: entry)
        return RecordSpeakerSpeechResult(
            profile: toProfile(entry),
            changed: changed,
            readyForClone: readiness.readyForClone,
            enrollmentPcmBytes: readiness.enrollmentBytes
        )
    }

    public func applyUserUpdate(_ speakerId: String, update: GatheringSpeakerUpdate) -> GatheringSpeakerProfile {
        let pair = getOrCreateInternal(speakerId)
        var entry = pair.entry
        if let rawName = update.customName {
            let cleaned = stripControlCharsSingleLine(rawName, maxChars: 32)
            if !cleaned.isEmpty {
                entry.customName = cleaned
                entry.label = cleaned
            } else {
                entry.customName = nil
                entry.label = entry.defaultLabel
            }
        }
        if let gender = update.gender {
            entry.genderLockedByUser = true
            if gender != entry.gender {
                entry.gender = gender
                reassignVoices(entry: &entry, gender: gender)
            }
        }
        speakers[entry.speakerId] = entry
        return toProfile(entry)
    }

    public func markCloning(_ speakerId: String) -> Bool {
        let normalized = normalizeSpeakerId(speakerId)
        guard var entry = speakers[normalized] else { return false }
        if entry.voice.isActiveClone { return false }
        if countActiveClones() >= maxClonedSpeakers { return false }
        switch entry.voice {
        case .preset(let enrollment):
            entry.voice = .cloning(enrollment)
        case .failed:
            entry.voice = .cloning(SpeakerEnrollmentState())
        case .cloning, .cloned:
            return false
        }
        speakers[normalized] = entry
        return true
    }

    public func markCloned(_ speakerId: String, clonedVoiceId: String) -> Bool {
        let normalized = normalizeSpeakerId(speakerId)
        let cleanVoiceId = clonedVoiceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var entry = speakers[normalized], !cleanVoiceId.isEmpty else { return false }
        if countActiveClones(excludeSpeakerId: entry.speakerId) >= maxClonedSpeakers { return false }
        entry.voice = .cloned(voiceId: cleanVoiceId)
        speakers[normalized] = entry
        return true
    }

    public func markCloneFailed(_ speakerId: String) -> Bool {
        let normalized = normalizeSpeakerId(speakerId)
        guard var entry = speakers[normalized] else { return false }
        entry.voice = .failed
        speakers[normalized] = entry
        return true
    }

    public func resolveEffectiveSpeakerId(rawSpeaker: String? = nil, nowMs: Double? = nil) -> String {
        let effectiveNow = resolveEffectiveNowMs(nowMs)
        let cleaned = stripControlCharsSingleLine(rawSpeaker ?? "", maxChars: 24)
        if !cleaned.isEmpty {
            lastRoomSpeakerId = cleaned
            lastRoomSpeakerAtMs = effectiveNow
            return cleaned
        }
        if let last = lastRoomSpeakerId,
           effectiveNow >= lastRoomSpeakerAtMs,
           effectiveNow - lastRoomSpeakerAtMs <= GatheringVoices.speakerFallbackWindowMs {
            return last
        }
        return "1"
    }

    public func reset() {
        speakers.removeAll()
        speakerOrder.removeAll()
        nextOrdinal = 0
        lastRoomSpeakerId = nil
        lastRoomSpeakerAtMs = 0
    }
}
