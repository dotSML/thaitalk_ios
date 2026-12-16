import Foundation

public struct LiveSpeechGateConfig: Sendable, Equatable {
    public var idleRmsMin: Double?
    public var idleFloorMult: Double?
    public var playbackRmsMin: Double?
    public var hangoverMs: Double?
    public var playbackHangoverMs: Double?
    public var preRollMs: Double?

    public init(
        idleRmsMin: Double? = nil,
        idleFloorMult: Double? = nil,
        playbackRmsMin: Double? = nil,
        hangoverMs: Double? = nil,
        playbackHangoverMs: Double? = nil,
        preRollMs: Double? = nil
    ) {
        self.idleRmsMin = idleRmsMin
        self.idleFloorMult = idleFloorMult
        self.playbackRmsMin = playbackRmsMin
        self.hangoverMs = hangoverMs
        self.playbackHangoverMs = playbackHangoverMs
        self.preRollMs = preRollMs
    }
}

public struct SpeechGateFrameInput: Sendable {
    public let pcmBase64: String
    public let silenceBase64: String
    public let samplesLength: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let isProcessorSpeech: Bool
    public let isRejectedNoise: Bool
    public let playbackActive: Bool
    public let nowMs: Double
    public let frameDurationMs: Double?
    public let sampleRate: Double
    public let whisperSafe: Bool
    public let aecConfirmedOn: Bool
    public let coalescePreRoll: Bool
    public let applyBoundaryFade: Bool
    public let config: LiveSpeechGateConfig?

    public init(
        pcmBase64: String,
        silenceBase64: String,
        samplesLength: Int,
        frameRms: Double,
        noiseFloor: Double,
        isProcessorSpeech: Bool = false,
        isRejectedNoise: Bool = false,
        playbackActive: Bool = false,
        nowMs: Double = Date().timeIntervalSince1970 * 1000,
        frameDurationMs: Double? = nil,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = true,
        applyBoundaryFade: Bool = true,
        config: LiveSpeechGateConfig? = nil
    ) {
        self.pcmBase64 = pcmBase64
        self.silenceBase64 = silenceBase64
        self.samplesLength = samplesLength
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.isProcessorSpeech = isProcessorSpeech
        self.isRejectedNoise = isRejectedNoise
        self.playbackActive = playbackActive
        self.nowMs = nowMs
        self.frameDurationMs = frameDurationMs
        self.sampleRate = sampleRate
        self.whisperSafe = whisperSafe
        self.aecConfirmedOn = aecConfirmedOn
        self.coalescePreRoll = coalescePreRoll
        self.applyBoundaryFade = applyBoundaryFade
        self.config = config
    }
}

public struct SpeechGateFrameResult: Sendable, Equatable {
    public let framesToSend: [String]
    public let gateOpen: Bool
    public let hasSpeechInTurn: Bool
}

/// Lossless pre-roll speech gate for hands-free Auto Live, matching `src/utils/liveSpeechGate.ts`.
public final class LiveSpeechGate: @unchecked Sendable {
    public static let preRollMs: Double = 400
    public static let playbackPreRollMs: Double = 100
    public static let hangoverMs: Double = 1900
    public static let playbackHangoverMs: Double = 700
    public static let softOnsetMs: Double = 40
    public static let playbackOnsetMs: Double = 80
    public static let boundaryFadeMs: Double = 15
    public static let coalesceSingleMaxBytes: Int = 6400

    private struct PreRollEntry {
        let pcmBase64: String
        let samples: Int
    }

    private let maxPlaybackPreRollSamples16k = Int(round((16_000.0 * playbackPreRollMs) / 1000.0))
    private var config = LiveSpeechGateConfig()
    private var preRoll: [PreRollEntry] = []
    private var preRollSamples: Int = 0
    private var hangoverRemainingMs: Double = 0
    private var consecutiveSoftMs: Double = 0
    private var gateOpen: Bool = false
    private var hasSpeechInTurn: Bool = false
    private var lastFrameActiveSpeech: Bool = false
    private var lastGateOpenAtMs: Double = 0
    private var wasPlaybackActive: Bool = false

    public init(initialConfig: LiveSpeechGateConfig? = nil) {
        if let initialConfig {
            updateConfig(initialConfig)
        }
    }

    public func updateConfig(_ config: LiveSpeechGateConfig?) {
        var next = LiveSpeechGateConfig()
        if let config {
            if let v = config.idleRmsMin, v.isFinite, v >= 0 { next.idleRmsMin = v }
            if let v = config.idleFloorMult, v.isFinite, v > 0 { next.idleFloorMult = v }
            if let v = config.playbackRmsMin, v.isFinite, v >= 0 { next.playbackRmsMin = v }
            if let v = config.hangoverMs, v.isFinite, v >= 0 { next.hangoverMs = v }
            if let v = config.playbackHangoverMs, v.isFinite, v >= 0 { next.playbackHangoverMs = v }
            if let v = config.preRollMs, v.isFinite, v >= 0 { next.preRollMs = v }
        }
        self.config = next
        if next.preRollMs == 0 {
            preRoll.removeAll()
            preRollSamples = 0
        }
    }

    public func reset() {
        preRoll.removeAll()
        preRollSamples = 0
        hangoverRemainingMs = 0
        consecutiveSoftMs = 0
        gateOpen = false
        hasSpeechInTurn = false
        lastFrameActiveSpeech = false
        lastGateOpenAtMs = 0
        wasPlaybackActive = false
    }

    public func onShielded() {
        preRoll.removeAll()
        preRollSamples = 0
        hangoverRemainingMs = 0
        consecutiveSoftMs = 0
        gateOpen = false
        lastFrameActiveSpeech = false
        wasPlaybackActive = false
    }

    public func onTurnCompleted() {
        hasSpeechInTurn = lastFrameActiveSpeech
    }

    public var isGateOpen: Bool { gateOpen }
    public var hasSentSpeechSinceTurnReset: Bool { hasSpeechInTurn }

    public func hasRecentSpeechActivity(nowMs: Double = Date().timeIntervalSince1970 * 1000, windowMs: Double = 5000) -> Bool {
        if hasSpeechInTurn || gateOpen { return true }
        return lastGateOpenAtMs > 0 && (nowMs - lastGateOpenAtMs) <= windowMs
    }

    public static func coalescePcm16Base64Chunks(
        _ chunks: [String],
        maxSingleFrameBytes: Int = coalesceSingleMaxBytes
    ) -> [String] {
        guard chunks.count > 1 else { return chunks }
        var decoded: [Data] = []
        var totalBytes = 0

        for chunk in chunks where !chunk.isEmpty {
            guard let data = Data(base64Encoded: chunk) else { return chunks }
            let evenLen = data.count - (data.count % 2)
            if evenLen < 2 { return chunks }
            decoded.append(evenLen == data.count ? data : data.prefix(evenLen))
            totalBytes += evenLen
        }

        guard decoded.count > 1, totalBytes >= 2 else { return chunks }
        var combined = Data(capacity: totalBytes)
        for part in decoded {
            combined.append(part)
        }

        if totalBytes <= maxSingleFrameBytes {
            return [combined.base64EncodedString()]
        }

        let splitBytes = (totalBytes / 4) * 2
        if splitBytes < 2 || splitBytes >= totalBytes {
            return [combined.base64EncodedString()]
        }
        return [
            combined.prefix(splitBytes).base64EncodedString(),
            combined.suffix(totalBytes - splitBytes).base64EncodedString(),
        ]
    }

    public func evaluateFrame(_ input: SpeechGateFrameInput) -> SpeechGateFrameResult {
        func pickNonNeg(_ a: Double?, _ b: Double?) -> Double? {
            if let a, a.isFinite, a >= 0 { return a }
            if let b, b.isFinite, b >= 0 { return b }
            return nil
        }
        func pickPos(_ a: Double?, _ b: Double?) -> Double? {
            if let a, a.isFinite, a > 0 { return a }
            if let b, b.isFinite, b > 0 { return b }
            return nil
        }

        let overrideIdleRmsMin = pickNonNeg(input.config?.idleRmsMin, config.idleRmsMin)
        let overrideIdleFloorMult = pickPos(input.config?.idleFloorMult, config.idleFloorMult)
        let overridePlaybackRmsMin = pickNonNeg(input.config?.playbackRmsMin, config.playbackRmsMin)
        let effectiveHangoverMs = pickNonNeg(input.config?.hangoverMs, config.hangoverMs) ?? Self.hangoverMs
        let effectivePlaybackHangoverMs =
            pickNonNeg(input.config?.playbackHangoverMs, config.playbackHangoverMs) ?? Self.playbackHangoverMs
        let effectivePreRollMs = pickNonNeg(input.config?.preRollMs, config.preRollMs) ?? Self.preRollMs

        let safeSampleRate = (input.sampleRate.isFinite && input.sampleRate > 0) ? input.sampleRate : 16_000.0
        let safeSamples = max(80, input.samplesLength > 0 ? input.samplesLength : 320)
        let hasExplicitDuration = input.frameDurationMs.map { $0.isFinite && $0 > 0 } ?? false
        let onsetStepMs = hasExplicitDuration ? (input.frameDurationMs ?? 20.0) : 20.0
        let hangoverStepMs = hasExplicitDuration
            ? (input.frameDurationMs ?? 20.0)
            : (Double(safeSamples) / safeSampleRate) * 1000.0

        let minFloor = (input.whisperSafe || overrideIdleRmsMin != nil) ? 0.0002 : 0.0015
        let safeFloor = input.noiseFloor.isFinite ? max(minFloor, input.noiseFloor) : 0.004

        let playbackRmsMin = overridePlaybackRmsMin ?? (input.whisperSafe && input.aecConfirmedOn ? 0.004 : 0.022)
        let playbackFloorMult = (input.whisperSafe && input.aecConfirmedOn) ? 1.8 : 3.5
        let idleRmsMin = overrideIdleRmsMin ?? (input.whisperSafe ? 0.0015 : 0.0055)
        let idleFloorMult = overrideIdleFloorMult ?? (input.whisperSafe ? 1.35 : 1.65)

        let activeThreshold = input.playbackActive
            ? max(playbackRmsMin, safeFloor * playbackFloorMult)
            : max(idleRmsMin, safeFloor * idleFloorMult)

        let preRollScale = safeSampleRate / 16_000.0
        let maxIdlePreRollSamples = Int(round(((16_000.0 * effectivePreRollMs) / 1000.0) * preRollScale))
        let maxPlaybackPreRollSamples = min(
            maxIdlePreRollSamples,
            Int(round(Double(maxPlaybackPreRollSamples16k) * preRollScale))
        )

        let wasOpenAtStart = gateOpen

        if input.playbackActive && !wasPlaybackActive {
            consecutiveSoftMs = 0
            while !preRoll.isEmpty && preRollSamples > maxPlaybackPreRollSamples {
                let removed = preRoll.removeFirst()
                preRollSamples = max(0, preRollSamples - removed.samples)
            }
            if gateOpen {
                let isLoudBargeIn = !input.isRejectedNoise && input.frameRms >= activeThreshold
                if isLoudBargeIn {
                    hangoverRemainingMs = min(hangoverRemainingMs, effectivePlaybackHangoverMs)
                } else {
                    hangoverRemainingMs = 0
                    gateOpen = false
                }
            }
        }
        wasPlaybackActive = input.playbackActive

        if input.isRejectedNoise {
            consecutiveSoftMs = 0
        } else if input.frameRms >= activeThreshold {
            consecutiveSoftMs = min(500.0, consecutiveSoftMs + onsetStepMs)
        } else {
            consecutiveSoftMs = 0
        }

        let activeSpeechDetected: Bool
        if input.playbackActive {
            activeSpeechDetected = gateOpen
                ? (!input.isRejectedNoise && input.frameRms >= activeThreshold)
                : (consecutiveSoftMs >= Self.playbackOnsetMs)
        } else {
            activeSpeechDetected = input.isProcessorSpeech || consecutiveSoftMs >= Self.softOnsetMs
        }

        if activeSpeechDetected {
            let wasClosed = !gateOpen
            gateOpen = true
            hasSpeechInTurn = true
            lastFrameActiveSpeech = true
            lastGateOpenAtMs = input.nowMs
            hangoverRemainingMs = input.playbackActive ? effectivePlaybackHangoverMs : effectiveHangoverMs

            if wasClosed && !preRoll.isEmpty {
                var flushed = preRoll.map(\.pcmBase64)
                preRoll.removeAll()
                preRollSamples = 0
                flushed.append(input.pcmBase64)
                return SpeechGateFrameResult(
                    framesToSend: input.coalescePreRoll ? Self.coalescePcm16Base64Chunks(flushed) : flushed,
                    gateOpen: true,
                    hasSpeechInTurn: true
                )
            }

            return SpeechGateFrameResult(
                framesToSend: [input.pcmBase64],
                gateOpen: true,
                hasSpeechInTurn: true
            )
        }

        lastFrameActiveSpeech = false

        if hangoverRemainingMs > 0 {
            hangoverRemainingMs = max(0, hangoverRemainingMs - hangoverStepMs)
            if hangoverRemainingMs > 0 {
                gateOpen = true
                lastGateOpenAtMs = input.nowMs
                return SpeechGateFrameResult(
                    framesToSend: [input.pcmBase64],
                    gateOpen: true,
                    hasSpeechInTurn: hasSpeechInTurn
                )
            }
        }

        let preRollLimitSamples = input.playbackActive ? maxPlaybackPreRollSamples : maxIdlePreRollSamples
        gateOpen = false
        if preRollLimitSamples <= 0 {
            preRoll.removeAll()
            preRollSamples = 0
        } else {
            preRoll.append(PreRollEntry(pcmBase64: input.pcmBase64, samples: safeSamples))
            preRollSamples += safeSamples
            while preRoll.count > 1 {
                let oldest = preRoll[0]
                if preRollSamples - oldest.samples < preRollLimitSamples {
                    break
                }
                let removed = preRoll.removeFirst()
                preRollSamples -= removed.samples
            }
        }

        if wasOpenAtStart && input.applyBoundaryFade {
            let faded = PCMCodec.applyFadeOutBase64(
                input.pcmBase64,
                fadeMs: Self.boundaryFadeMs,
                sampleRate: safeSampleRate
            )
            return SpeechGateFrameResult(
                framesToSend: [faded],
                gateOpen: false,
                hasSpeechInTurn: hasSpeechInTurn
            )
        }

        return SpeechGateFrameResult(
            framesToSend: [input.silenceBase64],
            gateOpen: false,
            hasSpeechInTurn: hasSpeechInTurn
        )
    }
}
