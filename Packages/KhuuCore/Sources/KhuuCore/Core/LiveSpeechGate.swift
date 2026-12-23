import Foundation

public struct LiveSpeechGateConfig: Sendable, Equatable {
    public var idleRmsMin: Double?
    public var idleFloorMult: Double?
    public var playbackRmsMin: Double?
    public var hangoverMs: Double?
    public var playbackHangoverMs: Double?
    public var preRollMs: Double?
    public var minOnsetMs: Double?

    public init(
        idleRmsMin: Double? = nil,
        idleFloorMult: Double? = nil,
        playbackRmsMin: Double? = nil,
        hangoverMs: Double? = nil,
        playbackHangoverMs: Double? = nil,
        preRollMs: Double? = nil,
        minOnsetMs: Double? = nil
    ) {
        self.idleRmsMin = idleRmsMin
        self.idleFloorMult = idleFloorMult
        self.playbackRmsMin = playbackRmsMin
        self.hangoverMs = hangoverMs
        self.playbackHangoverMs = playbackHangoverMs
        self.preRollMs = preRollMs
        self.minOnsetMs = minOnsetMs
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
    /// Simultaneous Speech mode: when playback becomes active mid-utterance, keep an open
    /// gate alive on its clamped playback hangover instead of slamming it shut on a
    /// transient inter-syllable dip.
    public let simultaneousMode: Bool
    public let nowMs: Double
    public let frameDurationMs: Double?
    public let sampleRate: Double
    public let whisperSafe: Bool
    public let aecConfirmedOn: Bool
    public let coalescePreRoll: Bool
    public let applyBoundaryFade: Bool
    public let config: LiveSpeechGateConfig?
    /// Full-duplex live sessions with confirmed hardware AEC: speaker playback is acoustically
    /// cancelled, so it must never close an open gate or raise barge-in thresholds.
    public let fullDuplexAec: Bool

    public init(
        pcmBase64: String,
        silenceBase64: String,
        samplesLength: Int,
        frameRms: Double,
        noiseFloor: Double,
        isProcessorSpeech: Bool = false,
        isRejectedNoise: Bool = false,
        playbackActive: Bool = false,
        simultaneousMode: Bool = false,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000,
        frameDurationMs: Double? = nil,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = true,
        applyBoundaryFade: Bool = true,
        config: LiveSpeechGateConfig? = nil,
        fullDuplexAec: Bool = false
    ) {
        self.pcmBase64 = pcmBase64
        self.silenceBase64 = silenceBase64
        self.samplesLength = samplesLength
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.isProcessorSpeech = isProcessorSpeech
        self.isRejectedNoise = isRejectedNoise
        self.playbackActive = playbackActive
        self.simultaneousMode = simultaneousMode
        self.nowMs = nowMs
        self.frameDurationMs = frameDurationMs
        self.sampleRate = sampleRate
        self.whisperSafe = whisperSafe
        self.aecConfirmedOn = aecConfirmedOn
        self.coalescePreRoll = coalescePreRoll
        self.applyBoundaryFade = applyBoundaryFade
        self.config = config
        self.fullDuplexAec = fullDuplexAec
    }
}

/// Raw PCM16LE input for the zero-copy capture hot path (no Base64 encode/decode).
public struct SpeechGateRawFrameInput: Sendable {
    public let pcm16: Data
    public let silencePCM16: Data
    public let samplesLength: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let isProcessorSpeech: Bool
    public let isRejectedNoise: Bool
    public let playbackActive: Bool
    public let simultaneousMode: Bool
    public let nowMs: Double
    public let frameDurationMs: Double?
    public let sampleRate: Double
    public let whisperSafe: Bool
    public let aecConfirmedOn: Bool
    public let coalescePreRoll: Bool
    public let applyBoundaryFade: Bool
    public let config: LiveSpeechGateConfig?
    /// True when idle-silence pause is suppressing these frames upstream, so buffered
    /// pre-roll frames were never sent as silence and must not create clock debt on onset.
    public let upstreamSilenceSuppressed: Bool
    /// Full-duplex live sessions with confirmed AEC: treat playback as acoustically cancelled
    /// so an open gate is never slammed shut when speaker playback starts mid-sentence.
    public let fullDuplexAec: Bool

    public init(
        pcm16: Data,
        silencePCM16: Data,
        samplesLength: Int,
        frameRms: Double,
        noiseFloor: Double,
        isProcessorSpeech: Bool = false,
        isRejectedNoise: Bool = false,
        playbackActive: Bool = false,
        simultaneousMode: Bool = false,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000,
        frameDurationMs: Double? = nil,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = true,
        applyBoundaryFade: Bool = true,
        config: LiveSpeechGateConfig? = nil,
        upstreamSilenceSuppressed: Bool = false,
        fullDuplexAec: Bool = false
    ) {
        self.pcm16 = pcm16
        self.silencePCM16 = silencePCM16
        self.samplesLength = samplesLength
        self.frameRms = frameRms
        self.noiseFloor = noiseFloor
        self.isProcessorSpeech = isProcessorSpeech
        self.isRejectedNoise = isRejectedNoise
        self.playbackActive = playbackActive
        self.simultaneousMode = simultaneousMode
        self.nowMs = nowMs
        self.frameDurationMs = frameDurationMs
        self.sampleRate = sampleRate
        self.whisperSafe = whisperSafe
        self.aecConfirmedOn = aecConfirmedOn
        self.coalescePreRoll = coalescePreRoll
        self.applyBoundaryFade = applyBoundaryFade
        self.config = config
        self.upstreamSilenceSuppressed = upstreamSilenceSuppressed
        self.fullDuplexAec = fullDuplexAec
    }
}

public struct SpeechGateFrameResult: Sendable, Equatable {
    public let framesToSend: [String]
    /// Raw PCM16LE frames populated by `evaluateRawFrame(_:)` (no Base64 round-trip).
    public let framesPCM16: [Data]
    public let gateOpen: Bool
    public let hasSpeechInTurn: Bool

    public init(
        framesToSend: [String],
        framesPCM16: [Data] = [],
        gateOpen: Bool,
        hasSpeechInTurn: Bool
    ) {
        self.framesToSend = framesToSend
        self.framesPCM16 = framesPCM16
        self.gateOpen = gateOpen
        self.hasSpeechInTurn = hasSpeechInTurn
    }
}

/// Lossless pre-roll speech gate for hands-free Auto Live, matching `src/utils/liveSpeechGate.ts`.
public final class LiveSpeechGate: Sendable {
    public static let preRollMs: Double = 400
    public static let playbackPreRollMs: Double = 100
    public static let hangoverMs: Double = 1900
    public static let playbackHangoverMs: Double = 700
    public static let softOnsetMs: Double = 40
    public static let playbackOnsetMs: Double = 60
    public static let boundaryFadeMs: Double = 15
    public static let coalesceSingleMaxBytes: Int = 6400

    private struct FramePayload: Sendable, Equatable {
        let pcm16: Data
        let originalBase64: String?
        let isDecodableBase64: Bool

        static func raw(_ data: Data) -> FramePayload {
            FramePayload(pcm16: data, originalBase64: nil, isDecodableBase64: true)
        }

        static func legacy(_ base64: String) -> FramePayload {
            guard let decoded = Data(base64Encoded: base64) else {
                return FramePayload(pcm16: Data(), originalBase64: base64, isDecodableBase64: false)
            }
            let canonical = decoded.base64EncodedString()
            return FramePayload(
                pcm16: decoded,
                originalBase64: canonical == base64 ? nil : base64,
                isDecodableBase64: true
            )
        }

        var base64Representation: String {
            originalBase64 ?? pcm16.base64EncodedString()
        }
    }

    private struct PreRollEntry: Sendable {
        let payload: FramePayload
        let samples: Int
        /// True when an idle silence frame was already sent upstream for this captured audio.
        let sentAsSilence: Bool
    }

    private enum GatePhase: Equatable, Sendable {
        case idle
        case open(hangoverRemainingMs: Double)
        case closedAfterSpeech

        var isOpen: Bool {
            if case .open = self { return true }
            return false
        }

        var hasSpeechInTurn: Bool {
            switch self {
            case .idle: return false
            case .open, .closedAfterSpeech: return true
            }
        }

        var lastFrameActiveSpeech: Bool { isOpen }

        var hangoverRemainingMs: Double {
            if case .open(let remaining) = self { return remaining }
            return 0
        }
    }

    private struct State: Sendable {
        var config = LiveSpeechGateConfig()
        var preRoll: [PreRollEntry] = []
        var preRollSamples: Int = 0
        /// Samples of pre-roll audio already sent on speech onset ahead of wall-clock time.
        /// Repaid by suppressing an equal amount of subsequent idle silence so the upstream
        /// audio clock never drifts ahead of real time (which would accumulate STT lag).
        var pendingSilenceSkipSamples: Int = 0
        var phase: GatePhase = .idle
        var consecutiveSoftMs: Double = 0
        var lastGateOpenAtMs: Double = 0
        var wasPlaybackActive: Bool = false
    }

    private let maxPlaybackPreRollSamples16k = Int(round((16_000.0 * playbackPreRollMs) / 1000.0))
    private let lock = KhuuStateLock(initialState: State())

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
            if let v = config.minOnsetMs, v.isFinite, v >= 0 { next.minOnsetMs = v }
        }
        let resolved = next
        lock.withLock { state in
            state.config = resolved
            if resolved.preRollMs == 0 {
                state.preRoll.removeAll()
                state.preRollSamples = 0
            }
        }
    }

    public func reset() {
        lock.withLock { state in
            state.preRoll.removeAll()
            state.preRollSamples = 0
            state.pendingSilenceSkipSamples = 0
            state.phase = .idle
            state.consecutiveSoftMs = 0
            state.lastGateOpenAtMs = 0
            state.wasPlaybackActive = false
        }
    }

    public func onShielded() {
        lock.withLock { state in
            state.preRoll.removeAll()
            state.preRollSamples = 0
            // Debts from a flushed pre-roll must not skip silence frames after the
            // shield reset boundary (the upstream clock restarts cleanly here).
            state.pendingSilenceSkipSamples = 0
            state.consecutiveSoftMs = 0
            let hadSpeech = state.phase.hasSpeechInTurn
            state.phase = hadSpeech ? .closedAfterSpeech : .idle
            state.wasPlaybackActive = false
        }
    }

    /// Closes the gate and clears buffered pre-roll on a shielded frame while repaying any
    /// existing pre-roll audio-clock debt by suppressing an equal number of shielded silence
    /// frames. Returns `true` when the caller should skip emitting `[silence]` for this frame.
    public func consumeShieldedFrame(samples: Int) -> Bool {
        lock.withLock { state in
            state.preRoll.removeAll()
            state.preRollSamples = 0
            state.consecutiveSoftMs = 0
            let hadSpeech = state.phase.hasSpeechInTurn
            state.phase = hadSpeech ? .closedAfterSpeech : .idle
            state.wasPlaybackActive = false
            if state.pendingSilenceSkipSamples > 0 {
                state.pendingSilenceSkipSamples = max(
                    0,
                    state.pendingSilenceSkipSamples - max(1, samples)
                )
                return true
            }
            return false
        }
    }

    public func onTurnCompleted() {
        lock.withLock { state in
            // turnComplete during an open gate or hangover preserves speech for the
            // ongoing turn; once the gate is fully closed, the next turn starts clean.
            if !state.phase.isOpen {
                state.phase = .idle
            }
        }
    }

    public var isGateOpen: Bool {
        lock.withLock { $0.phase.isOpen }
    }

    public var hasSentSpeechSinceTurnReset: Bool {
        lock.withLock { $0.phase.hasSpeechInTurn }
    }

    public func hasRecentSpeechActivity(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000, windowMs: Double = 5000) -> Bool {
        lock.withLock { state in
            if state.phase.hasSpeechInTurn || state.phase.isOpen { return true }
            guard state.lastGateOpenAtMs > 0 else { return false }
            return (nowMs - state.lastGateOpenAtMs) <= windowMs
        }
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
            decoded.append(evenLen == data.count ? data : Data(data.prefix(evenLen)))
            totalBytes += evenLen
        }

        guard decoded.count > 1, totalBytes >= 2 else { return chunks }
        let coalesced = PCMCodec.coalescePCM16Chunks(decoded, maxChunkBytes: maxSingleFrameBytes)
        return coalesced.map { $0.base64EncodedString() }
    }

    private enum EvalAction {
        case direct(frames: [FramePayload], gateOpen: Bool, hasSpeechInTurn: Bool)
        case coalescePreRoll([FramePayload])
        case boundaryFade(payload: FramePayload, sampleRate: Double, hasSpeechInTurn: Bool)
    }

    private struct RawGateOutcome {
        let frames: [FramePayload]
        let gateOpen: Bool
        let hasSpeechInTurn: Bool
    }

    private static func coalescePayloads(_ payloads: [FramePayload]) -> [FramePayload] {
        // Preserve legacy passthrough behavior for invalid/non-canonical Base64 inputs.
        if payloads.contains(where: { !$0.isDecodableBase64 }) {
            return payloads
        }
        let raw = payloads.map(\.pcm16)
        let coalesced = PCMCodec.coalescePCM16Chunks(raw, maxChunkBytes: Self.coalesceSingleMaxBytes)
        if coalesced.count == raw.count, zip(coalesced, raw).allSatisfy({ $0 == $1 }) {
            return payloads
        }
        return coalesced.map(FramePayload.raw)
    }

    /// Base64 compatibility wrapper. Decodes once, evaluates on the raw PCM16 engine, and
    /// re-encodes outputs so existing callers/tests observe identical results.
    public func evaluateFrame(_ input: SpeechGateFrameInput) -> SpeechGateFrameResult {
        let pcmPayload = FramePayload.legacy(input.pcmBase64)
        let silencePayload = FramePayload.legacy(input.silenceBase64)
        let rawInput = SpeechGateRawFrameInput(
            pcm16: pcmPayload.pcm16,
            silencePCM16: silencePayload.pcm16,
            samplesLength: input.samplesLength,
            frameRms: input.frameRms,
            noiseFloor: input.noiseFloor,
            isProcessorSpeech: input.isProcessorSpeech,
            isRejectedNoise: input.isRejectedNoise,
            playbackActive: input.playbackActive,
            simultaneousMode: input.simultaneousMode,
            nowMs: input.nowMs,
            frameDurationMs: input.frameDurationMs,
            sampleRate: input.sampleRate,
            whisperSafe: input.whisperSafe,
            aecConfirmedOn: input.aecConfirmedOn,
            coalescePreRoll: input.coalescePreRoll,
            applyBoundaryFade: input.applyBoundaryFade,
            config: input.config,
            fullDuplexAec: input.fullDuplexAec
        )
        let outcome = evaluatePayloads(
            rawInput,
            pcmPayload: pcmPayload,
            silencePayload: silencePayload
        )
        return SpeechGateFrameResult(
            framesToSend: outcome.frames.map(\.base64Representation),
            framesPCM16: [],
            gateOpen: outcome.gateOpen,
            hasSpeechInTurn: outcome.hasSpeechInTurn
        )
    }

    /// Zero-copy raw PCM16LE path: no Base64 decode/encode allocations.
    public func evaluateRawFrame(_ input: SpeechGateRawFrameInput) -> SpeechGateFrameResult {
        let outcome = evaluatePayloads(
            input,
            pcmPayload: .raw(input.pcm16),
            silencePayload: .raw(input.silencePCM16)
        )
        return SpeechGateFrameResult(
            framesToSend: [],
            framesPCM16: outcome.frames.map(\.pcm16),
            gateOpen: outcome.gateOpen,
            hasSpeechInTurn: outcome.hasSpeechInTurn
        )
    }

    private func evaluatePayloads(
        _ input: SpeechGateRawFrameInput,
        pcmPayload: FramePayload,
        silencePayload: FramePayload
    ) -> RawGateOutcome {
        let pickNonNeg: @Sendable (Double?, Double?) -> Double? = { a, b in
            if let a, a.isFinite, a >= 0 { return a }
            if let b, b.isFinite, b >= 0 { return b }
            return nil
        }
        let pickPos: @Sendable (Double?, Double?) -> Double? = { a, b in
            if let a, a.isFinite, a > 0 { return a }
            if let b, b.isFinite, b > 0 { return b }
            return nil
        }

        let action: EvalAction = lock.withLock { state in
            let overrideIdleRmsMin = pickNonNeg(input.config?.idleRmsMin, state.config.idleRmsMin)
            let overrideIdleFloorMult = pickPos(input.config?.idleFloorMult, state.config.idleFloorMult)
            let overridePlaybackRmsMin = pickNonNeg(input.config?.playbackRmsMin, state.config.playbackRmsMin)
            let effectiveHangoverMs = pickNonNeg(input.config?.hangoverMs, state.config.hangoverMs) ?? Self.hangoverMs
            let effectivePlaybackHangoverMs =
                pickNonNeg(input.config?.playbackHangoverMs, state.config.playbackHangoverMs) ?? Self.playbackHangoverMs
            let effectivePreRollMs = pickNonNeg(input.config?.preRollMs, state.config.preRollMs) ?? Self.preRollMs
            let effectiveMinOnsetMs = pickNonNeg(input.config?.minOnsetMs, state.config.minOnsetMs) ?? Self.softOnsetMs

            let safeNowMs = input.nowMs.isFinite ? input.nowMs : KhuuTiming.monotonicNowMs
            let frameRms = input.frameRms.isFinite ? input.frameRms : 0.0
            let safeSampleRate = (input.sampleRate.isFinite && input.sampleRate > 0) ? input.sampleRate : 16_000.0
            let safeSamples = max(80, input.samplesLength > 0 ? input.samplesLength : 320)
            let hasExplicitDuration = input.frameDurationMs.map { $0.isFinite && $0 > 0 } ?? false
            // Derive the fallback step from the actual frame sample span so non-16k
            // capture (8k narrowband BT / 24k) accumulates onset and hangover time
            // with the same real-time duration as explicit frame durations.
            let computedFrameDurationMs = (Double(safeSamples) / safeSampleRate) * 1000.0
            let frameStepMs = hasExplicitDuration
                ? (input.frameDurationMs ?? computedFrameDurationMs)
                : computedFrameDurationMs
            let onsetStepMs = frameStepMs
            let hangoverStepMs = frameStepMs

            let minFloor = (input.whisperSafe || overrideIdleRmsMin != nil) ? 0.0002 : 0.0015
            let safeFloor = input.noiseFloor.isFinite ? max(minFloor, input.noiseFloor) : 0.004

            let playbackRmsMin = overridePlaybackRmsMin ?? (input.whisperSafe && input.aecConfirmedOn ? 0.0030 : 0.022)
            let playbackFloorMult = (input.whisperSafe && input.aecConfirmedOn) ? 1.65 : 3.5
            let idleRmsMin = overrideIdleRmsMin ?? (input.whisperSafe ? 0.0010 : 0.0055)
            let idleFloorMult = overrideIdleFloorMult ?? (input.whisperSafe ? 1.35 : 1.65)

            // Full-duplex live sessions with confirmed hardware AEC acoustically cancel speaker
            // playback, so gating uses the gentle idle threshold and never clamps/closes an open gate.
            let effectivePlaybackActive = input.playbackActive && !input.fullDuplexAec
            let effectiveActiveThreshold = effectivePlaybackActive
                ? max(playbackRmsMin, safeFloor * playbackFloorMult)
                : max(idleRmsMin, safeFloor * idleFloorMult)

            let preRollScale = safeSampleRate / 16_000.0
            let maxIdlePreRollSamples = Int(round(((16_000.0 * effectivePreRollMs) / 1000.0) * preRollScale))
            let maxPlaybackPreRollSamples = min(
                maxIdlePreRollSamples,
                Int(round(Double(maxPlaybackPreRollSamples16k) * preRollScale))
            )

            let wasOpenAtStart = state.phase.isOpen

            if effectivePlaybackActive && !state.wasPlaybackActive {
                state.consecutiveSoftMs = 0
                while !state.preRoll.isEmpty && state.preRollSamples > maxPlaybackPreRollSamples {
                    let removed = state.preRoll.removeFirst()
                    state.preRollSamples = max(0, state.preRollSamples - removed.samples)
                }
                if case .open(let hangoverRemainingMs) = state.phase {
                    if input.simultaneousMode {
                        // Mid-utterance simultaneous playback start: clamp hangover smoothly
                        // instead of closing on a transient inter-syllable dip.
                        state.phase = .open(
                            hangoverRemainingMs: min(hangoverRemainingMs, effectivePlaybackHangoverMs)
                        )
                    } else {
                        let isLoudBargeIn = frameRms >= effectiveActiveThreshold
                        if isLoudBargeIn {
                            state.phase = .open(
                                hangoverRemainingMs: min(hangoverRemainingMs, effectivePlaybackHangoverMs)
                            )
                        } else {
                            state.phase = .closedAfterSpeech
                        }
                    }
                }
            }
            state.wasPlaybackActive = input.playbackActive

            // isRejectedNoise is advisory only: never hard-reset soft onset or veto speech between
            // 1.0x and 1.45x threshold. It only adds a small 20 ms onset cushion so real Thai speech
            // in a café/restaurant can never be permanently blocked.
            let rejectedNoiseOnsetPenaltyMs: Double = input.isRejectedNoise ? 20.0 : 0.0
            if frameRms >= effectiveActiveThreshold {
                state.consecutiveSoftMs = min(500.0, state.consecutiveSoftMs + onsetStepMs)
            } else {
                state.consecutiveSoftMs = 0
            }

            let activeSpeechDetected: Bool
            if effectivePlaybackActive {
                let playbackOnsetMs = Self.playbackOnsetMs + rejectedNoiseOnsetPenaltyMs
                activeSpeechDetected = state.phase.isOpen
                    ? (frameRms >= effectiveActiveThreshold)
                    : (state.consecutiveSoftMs >= playbackOnsetMs)
            } else {
                let effectiveOnsetMs = effectiveMinOnsetMs + rejectedNoiseOnsetPenaltyMs
                activeSpeechDetected = input.isProcessorSpeech
                    || state.consecutiveSoftMs >= effectiveOnsetMs
            }

            if activeSpeechDetected {
                let wasClosed = !state.phase.isOpen
                state.phase = .open(
                    hangoverRemainingMs: effectivePlaybackActive ? effectivePlaybackHangoverMs : effectiveHangoverMs
                )
                state.lastGateOpenAtMs = safeNowMs

                if wasClosed && !state.preRoll.isEmpty {
                    var flushed = state.preRoll.map(\.payload)
                    // Only frames whose time was already represented by upstream silence add to
                    // the audio-clock debt. Frames captured during debt repayment were never sent.
                    for entry in state.preRoll where entry.sentAsSilence {
                        state.pendingSilenceSkipSamples += entry.samples
                    }
                    // Defensively bound pre-roll debt to one pre-roll window so repeated
                    // rapid speech/shield transitions can never accumulate unbounded drift.
                    state.pendingSilenceSkipSamples = min(
                        state.pendingSilenceSkipSamples,
                        max(0, maxIdlePreRollSamples)
                    )
                    state.preRoll.removeAll()
                    state.preRollSamples = 0
                    flushed.append(pcmPayload)
                    if input.coalescePreRoll {
                        return .coalescePreRoll(flushed)
                    }
                    return .direct(
                        frames: flushed,
                        gateOpen: true,
                        hasSpeechInTurn: true
                    )
                }

                return .direct(
                    frames: [pcmPayload],
                    gateOpen: true,
                    hasSpeechInTurn: true
                )
            }

            if case .open(var hangoverRemainingMs) = state.phase, hangoverRemainingMs > 0 {
                hangoverRemainingMs = max(0, hangoverRemainingMs - hangoverStepMs)
                if hangoverRemainingMs > 0 {
                    state.phase = .open(hangoverRemainingMs: hangoverRemainingMs)
                    state.lastGateOpenAtMs = safeNowMs
                    return .direct(
                        frames: [pcmPayload],
                        gateOpen: true,
                        hasSpeechInTurn: state.phase.hasSpeechInTurn
                    )
                }
            }

            // Only clear active-frame speech after hangover frames have been emitted:
            // a turnComplete arriving during hangover must preserve hasSpeechInTurn
            // instead of treating emitted hangover audio as silence.
            let preRollLimitSamples = effectivePlaybackActive ? maxPlaybackPreRollSamples : maxIdlePreRollSamples
            state.phase = state.phase.hasSpeechInTurn ? .closedAfterSpeech : .idle
            let willApplyBoundaryFade = wasOpenAtStart && input.applyBoundaryFade

            if willApplyBoundaryFade {
                return .boundaryFade(
                    payload: pcmPayload,
                    sampleRate: safeSampleRate,
                    hasSpeechInTurn: state.phase.hasSpeechInTurn
                )
            }

            // Repay pre-roll audio sent ahead of real time by skipping idle silence frames.
            // Skipping a whole frame can undershoot by at most one frame (<20 ms), which is safe.
            let skipIdleSilence = state.pendingSilenceSkipSamples > 0
            if skipIdleSilence {
                state.pendingSilenceSkipSamples = max(0, state.pendingSilenceSkipSamples - safeSamples)
            }

            if preRollLimitSamples <= 0 {
                state.preRoll.removeAll()
                state.preRollSamples = 0
            } else {
                state.preRoll.append(
                    PreRollEntry(
                        payload: pcmPayload,
                        samples: safeSamples,
                        sentAsSilence: !skipIdleSilence && !input.upstreamSilenceSuppressed
                    )
                )
                state.preRollSamples += safeSamples
                while state.preRoll.count > 1 {
                    let oldest = state.preRoll[0]
                    if state.preRollSamples - oldest.samples < preRollLimitSamples {
                        break
                    }
                    let removed = state.preRoll.removeFirst()
                    state.preRollSamples -= removed.samples
                }
            }

            if skipIdleSilence {
                return .direct(
                    frames: [],
                    gateOpen: false,
                    hasSpeechInTurn: state.phase.hasSpeechInTurn
                )
            }

            return .direct(
                frames: [silencePayload],
                gateOpen: false,
                hasSpeechInTurn: state.phase.hasSpeechInTurn
            )
        }

        switch action {
        case .direct(let frames, let gateOpen, let hasSpeechInTurn):
            return RawGateOutcome(frames: frames, gateOpen: gateOpen, hasSpeechInTurn: hasSpeechInTurn)
        case .coalescePreRoll(let flushed):
            return RawGateOutcome(
                frames: Self.coalescePayloads(flushed),
                gateOpen: true,
                hasSpeechInTurn: true
            )
        case .boundaryFade(let payload, let sampleRate, let hasSpeechInTurn):
            let faded: FramePayload
            if payload.isDecodableBase64 {
                faded = .raw(
                    PCMCodec.applyFadeOutPCM16(
                        payload.pcm16,
                        fadeMs: Self.boundaryFadeMs,
                        sampleRate: sampleRate
                    )
                )
            } else {
                faded = payload
            }
            return RawGateOutcome(
                frames: [faded],
                gateOpen: false,
                hasSpeechInTurn: hasSpeechInTurn
            )
        }
    }
}
