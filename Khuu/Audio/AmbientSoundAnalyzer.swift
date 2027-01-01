import AVFAudio
import CoreMedia
import Foundation
import SoundAnalysis
import os

public struct AmbientSoundSnapshot: Sendable, Equatable {
    public let speechConfidence: Double
    public let rejectedNoiseConfidence: Double
    public let isProcessorSpeech: Bool
    public let isRejectedNoise: Bool
    public let isAmbientNoisy: Bool

    public static let neutral = AmbientSoundSnapshot(
        speechConfidence: 0,
        rejectedNoiseConfidence: 0,
        isProcessorSpeech: false,
        isRejectedNoise: false,
        isAmbientNoisy: false
    )
}

/// Pure EMA + hysteresis state machine converting SoundAnalysis probabilities into VAD/ambient flags.
public struct AmbientSoundTracker: Sendable {
    public static let speechLabels: Set<String> = [
        "speech",
        "conversation",
        "whispering",
        "narration_monologue",
        "male_speech_man_speaking",
        "female_speech_woman_speaking",
        "child_speech_kid_speaking",
        "babbling",
    ]

    /// Only unmistakable non-human steady mechanical/ambient noise. Speech-adjacent labels
    /// (crowd, laughter, singing, crying, dishes, cutlery, dog) are intentionally excluded so
    /// real tabletop conversation and dining rooms are never classified as rejected noise.
    public static let nonSpeechNoiseLabels: Set<String> = [
        "music",
        "applause",
        "cheering",
        "clapping",
        "traffic_noise_roadway",
        "vehicle",
        "engine",
        "wind",
        "siren",
    ]

    private static let speechSmoothingRetainFactor = 0.55
    private static let speechSmoothingNewFactor = 0.45
    private static let processorSpeechConfidenceThreshold = 0.58
    private static let processorSpeechNoiseMargin = 0.12
    private static let rejectedNoiseConfidenceThreshold = 0.62
    private static let rejectedNoiseMaxSpeechConfidence = 0.35
    private static let noisyNoiseConfidenceThreshold = 0.48
    private static let noisyNoiseFloorThreshold = 0.018
    private static let quietNoiseConfidenceCeiling = 0.36
    private static let quietNoiseFloorCeiling = 0.014
    private static let hysteresisDurationMs: Double = 2_500

    private var smoothedSpeech: Double = 0
    private var smoothedNoise: Double = 0
    private var noisyStreakStartMs: Double? = nil
    private var quietStreakStartMs: Double? = nil
    private var ambientNoisy: Bool = false

    public init() {}

    /// Reduces raw SoundAnalysis label confidences to the speech/noise maxima used by the tracker.
    static func classificationConfidences(
        _ classifications: [(identifier: String, confidence: Double)]
    ) -> (speech: Double, noise: Double) {
        var maxSpeech = 0.0
        var maxNoise = 0.0
        for item in classifications {
            let confidence = item.confidence.isFinite ? max(0, min(1, item.confidence)) : 0
            if speechLabels.contains(item.identifier) {
                maxSpeech = max(maxSpeech, confidence)
            } else if nonSpeechNoiseLabels.contains(item.identifier) {
                maxNoise = max(maxNoise, confidence)
            }
        }
        return (maxSpeech, maxNoise)
    }

    public mutating func reset() {
        smoothedSpeech = 0
        smoothedNoise = 0
        noisyStreakStartMs = nil
        quietStreakStartMs = nil
        ambientNoisy = false
    }

    public mutating func ingest(
        speechConfidence: Double,
        noiseConfidence: Double,
        noiseFloor: Double = 0.005,
        nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000
    ) -> AmbientSoundSnapshot {
        let clampedSpeech = max(0, min(1, speechConfidence.isFinite ? speechConfidence : 0))
        let clampedNoise = max(0, min(1, noiseConfidence.isFinite ? noiseConfidence : 0))

        smoothedSpeech = smoothedSpeech * Self.speechSmoothingRetainFactor + clampedSpeech * Self.speechSmoothingNewFactor
        smoothedNoise = smoothedNoise * Self.speechSmoothingRetainFactor + clampedNoise * Self.speechSmoothingNewFactor

        let isProcessorSpeech = smoothedSpeech >= Self.processorSpeechConfidenceThreshold
            && smoothedSpeech > (smoothedNoise + Self.processorSpeechNoiseMargin)
        let isRejectedNoise = smoothedNoise >= Self.rejectedNoiseConfidenceThreshold
            && smoothedSpeech < Self.rejectedNoiseMaxSpeechConfidence

        let noisySample = smoothedNoise >= Self.noisyNoiseConfidenceThreshold
            || noiseFloor >= Self.noisyNoiseFloorThreshold
        let quietSample = smoothedNoise < Self.quietNoiseConfidenceCeiling
            && noiseFloor < Self.quietNoiseFloorCeiling

        if noisySample {
            quietStreakStartMs = nil
            if let start = noisyStreakStartMs {
                if !ambientNoisy && (nowMs - start) >= Self.hysteresisDurationMs {
                    ambientNoisy = true
                }
            } else {
                noisyStreakStartMs = nowMs
            }
        } else if quietSample {
            noisyStreakStartMs = nil
            if let start = quietStreakStartMs {
                if ambientNoisy && (nowMs - start) >= Self.hysteresisDurationMs {
                    ambientNoisy = false
                }
            } else {
                quietStreakStartMs = nowMs
            }
        } else {
            // Deadband between noisy and quiet thresholds: reset both streaks so intermittent blips
            // cannot accumulate stale durations across quiet/deadband gaps.
            noisyStreakStartMs = nil
            quietStreakStartMs = nil
        }

        return AmbientSoundSnapshot(
            speechConfidence: smoothedSpeech,
            rejectedNoiseConfidence: smoothedNoise,
            isProcessorSpeech: isProcessorSpeech,
            isRejectedNoise: isRejectedNoise,
            isAmbientNoisy: ambientNoisy
        )
    }
}

/// Weak observer proxy preventing `SNAudioStreamAnalyzer` from creating a retain cycle with `AmbientSoundAnalyzer`.
private final class WeakSoundAnalysisObserver: NSObject, SNResultsObserving, @unchecked Sendable {
    weak var owner: AmbientSoundAnalyzer?
    let generation: UInt64

    init(owner: AmbientSoundAnalyzer, generation: UInt64) {
        self.owner = owner
        self.generation = generation
    }

    func request(_ request: SNRequest, didProduce result: SNResult) {
        owner?.handleClassificationResult(result, generation: generation)
    }

    func request(_ request: SNRequest, didFailWithError error: Error) {
        owner?.handleClassificationFailure(error, generation: generation)
    }
}

private struct SendablePCMBufferBox: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
}

private struct SendableAudioFormatBox: @unchecked Sendable {
    let format: AVAudioFormat
}

/// Real-time on-device SoundAnalysis classifier feeding neural speech/noise cues to LiveAudioEngine.
public final class AmbientSoundAnalyzer: NSObject, @unchecked Sendable {
    private static let maxInFlightBuffers = 4
    private static let staleResultIntervalMs: Double = 1_500
    private static let lowDutyStaleResultIntervalMs: Double = 25_000
    private static let streamAnalysisWindowSeconds = 0.75
    private static let streamAnalysisWindowPreferredTimescale: Int32 = 1_000
    private static let streamAnalysisOverlapFactor = 0.5
    private static let analyzerRebuildCooldownMs: Double = 5_000
    /// Low-duty cycle used while Silero VAD drives speech gating: analyze 2 s of audio,
    /// then skip 18 s to keep periodic venue-noise classification alive without continuous
    /// SoundAnalysis/CoreML battery and thermal load.
    private static let lowDutyActiveWindowMs: Double = 2_000
    private static let lowDutyCyclePeriodMs: Double = 20_000

    private struct State {
        var enabled: Bool = true
        var backgroundSuspended: Bool = false
        var needsAnalyzerRebuild: Bool = false
        var lastRebuildAttemptAtMs: Double = 0
        var generation: UInt64 = 0
        var tracker = AmbientSoundTracker()
        var latest: AmbientSoundSnapshot = .neutral
        var latestNoiseFloor: Double = 0.005
        var lastResultAtMs: Double? = nil
        var inFlightBuffers: Int = 0
        var lowDutyMode: Bool = false
        var lowDutyWindowAnchorMs: Double? = nil
        var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? = nil
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())
    private let queue = DispatchQueue(label: "ee.personal.khuu.sound-analysis", qos: .utility)
    private var streamAnalyzer: SNAudioStreamAnalyzer?
    private var observerProxy: WeakSoundAnalysisObserver?
    private var configuredFormat: AVAudioFormat?
    private var analysisFramePosition: AVAudioFramePosition = 0

    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? {
        get { lock.withLockUnchecked { $0.onAmbientNoisyChanged } }
        set { lock.withLockUnchecked { $0.onAmbientNoisyChanged = newValue } }
    }

    public override init() {
        super.init()
    }

    deinit {
        streamAnalyzer?.removeAllRequests()
    }

    private static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    /// Resets tracker/latest/result state under the caller's lock and returns the noise-change
    /// callback only when the previous snapshot reported `isAmbientNoisy`.
    private static func clearClassificationStateLocked(_ state: inout State) -> (@Sendable (Bool) -> Void)? {
        let wasNoisy = state.latest.isAmbientNoisy
        state.tracker.reset()
        state.latest = .neutral
        state.lastResultAtMs = nil
        return wasNoisy ? state.onAmbientNoisyChanged : nil
    }

    public func setEnabled(_ enabled: Bool) {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            state.enabled = enabled
            guard !enabled else { return nil }
            state.lowDutyWindowAnchorMs = nil
            // Keep the observer generation intact so re-enabling receives results again.
            return Self.clearClassificationStateLocked(&state)
        }
        notifyClear?(false)
    }

    /// Enables the 2 s / 20 s low-duty SoundAnalysis cycle used while Silero VAD is active.
    /// Disabling restores the original continuous per-buffer analysis behavior.
    public func setLowDutyMode(_ enabled: Bool) {
        lock.withLockUnchecked { state in
            guard state.lowDutyMode != enabled else { return }
            state.lowDutyMode = enabled
            state.lowDutyWindowAnchorMs = nil
        }
    }

    public func setAmbientLowDutyMode(_ enabled: Bool) {
        setLowDutyMode(enabled)
    }

    public var isLowDutyMode: Bool {
        lock.withLockUnchecked { $0.lowDutyMode }
    }

    internal var isLowDutyModeForTesting: Bool {
        isLowDutyMode
    }

    internal var lowDutyMode: Bool {
        get { lock.withLockUnchecked { $0.lowDutyMode } }
        set { setLowDutyMode(newValue) }
    }

    private static func shouldAdmitLowDutyBufferLocked(
        _ state: inout State,
        nowMs: Double
    ) -> Bool {
        let safeNow = nowMs.isFinite ? nowMs : Self.monotonicNowMs()
        if let anchor = state.lowDutyWindowAnchorMs, anchor.isFinite {
            let elapsed = safeNow - anchor
            if elapsed >= 0 && elapsed < Self.lowDutyCyclePeriodMs {
                let phase = elapsed.truncatingRemainder(dividingBy: Self.lowDutyCyclePeriodMs)
                return phase < Self.lowDutyActiveWindowMs
            }
        }
        // First buffer after enabling (or after a full idle cycle): open a fresh 2 s window.
        state.lowDutyWindowAnchorMs = safeNow
        return true
    }

    /// Suspends SoundAnalysis / CoreML Metal GPU submissions while the app is backgrounded
    /// (background audio continues with RMS/VPIO gating, avoiding
    /// `kIOGPUCommandBufferCallbackErrorBackgroundExecutionNotPermitted`), and lazily
    /// rebuilds the `SNAudioStreamAnalyzer` upon returning to the foreground if needed.
    public func setBackgroundSuspended(_ suspended: Bool) {
        let (changed, shouldRebuild, notifyClear): (Bool, Bool, (@Sendable (Bool) -> Void)?) = lock.withLockUnchecked { state in
            guard state.backgroundSuspended != suspended else {
                return (false, false, nil)
            }
            state.backgroundSuspended = suspended
            if suspended {
                return (true, false, Self.clearClassificationStateLocked(&state))
            }
            let rebuild = state.enabled && state.needsAnalyzerRebuild
            return (true, rebuild, nil)
        }
        guard changed else { return }
        notifyClear?(false)
        if shouldRebuild {
            queue.async { [weak self] in
                self?.rebuildStreamAnalyzerIfNeededOnQueue(ignoreCooldown: true)
            }
        }
    }

    internal var isBackgroundSuspendedForTesting: Bool {
        lock.withLockUnchecked { $0.backgroundSuspended }
    }

    internal var needsAnalyzerRebuildForTesting: Bool {
        lock.withLockUnchecked { $0.needsAnalyzerRebuild }
    }

    internal func simulateClassificationFailureForTesting() {
        let generation = lock.withLockUnchecked { $0.generation }
        handleClassificationFailure(
            NSError(domain: "KhuuSoundAnalysisTest", code: 1),
            generation: generation
        )
    }

    internal func drainQueueForTesting() {
        queue.sync {}
    }

    public func updateNoiseFloor(_ floor: Double) {
        guard floor.isFinite else { return }
        lock.withLockUnchecked { $0.latestNoiseFloor = floor }
    }

    public func currentSnapshot(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000) -> AmbientSoundSnapshot {
        typealias SnapshotResult = (
            snapshot: AmbientSoundSnapshot,
            callback: (@Sendable (Bool) -> Void)?
        )
        let result: SnapshotResult = lock.withLockUnchecked { state -> SnapshotResult in
            guard state.enabled, !state.backgroundSuspended else { return (snapshot: .neutral, callback: nil) }
            let staleInterval = state.lowDutyMode
                ? Self.lowDutyStaleResultIntervalMs
                : Self.staleResultIntervalMs
            if let lastAt = state.lastResultAtMs, (nowMs - lastAt) > staleInterval {
                // Stale neural classifier results must never pin ambientNoisy=true forever.
                return (snapshot: .neutral, callback: Self.clearClassificationStateLocked(&state))
            }
            return (snapshot: state.latest, callback: nil)
        }
        result.callback?(false)
        return result.snapshot
    }

    /// Clears ambient noise classification after a transient classifier failure or format mismatch
    /// so `isAmbientNoisy` never sticks at `true` when SoundAnalysis stops delivering results.
    private func resetClassificationStateAndNotifyIfNoisy(generation: UInt64? = nil) {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            if let generation, state.generation != generation {
                return nil
            }
            return Self.clearClassificationStateLocked(&state)
        }
        notifyClear?(false)
    }

    private func makeStreamAnalyzer(
        format: AVAudioFormat,
        generation: UInt64
    ) throws -> (analyzer: SNAudioStreamAnalyzer, proxy: WeakSoundAnalysisObserver) {
        let analyzer = SNAudioStreamAnalyzer(format: format)
        let proxy = WeakSoundAnalysisObserver(owner: self, generation: generation)
        let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
        request.windowDuration = CMTime(
            seconds: Self.streamAnalysisWindowSeconds,
            preferredTimescale: Self.streamAnalysisWindowPreferredTimescale
        )
        request.overlapFactor = .init(Self.streamAnalysisOverlapFactor)
        try analyzer.add(request, withObserver: proxy)
        return (analyzer, proxy)
    }

    public func configure(format: AVAudioFormat) {
        let box = SendableAudioFormatBox(format: format)
        let generation = lock.withLockUnchecked { state -> UInt64 in
            state.generation &+= 1
            state.needsAnalyzerRebuild = false
            return state.generation
        }
        queue.async { [weak self] in
            guard let self else { return }
            self.streamAnalyzer?.removeAllRequests()
            self.streamAnalyzer = nil
            self.observerProxy = nil
            self.configuredFormat = box.format
            self.analysisFramePosition = 0
            let isSuspended = self.lock.withLockUnchecked { state -> Bool in
                guard state.generation == generation else { return true }
                if state.backgroundSuspended {
                    state.needsAnalyzerRebuild = true
                    return true
                }
                return false
            }
            guard !isSuspended else { return }
            do {
                let stream = try self.makeStreamAnalyzer(format: box.format, generation: generation)
                self.streamAnalyzer = stream.analyzer
                self.observerProxy = stream.proxy
            } catch {
                self.streamAnalyzer = nil
                self.observerProxy = nil
                self.lock.withLockUnchecked { state in
                    if state.generation == generation {
                        state.needsAnalyzerRebuild = true
                    }
                }
            }
        }
    }

    /// Clears adaptive classification state without tearing down the configured stream
    /// analyzer, so callers that temporarily stop feeding buffers (e.g. mic mute) can
    /// resume neural VAD immediately on unmute.
    public func resetTracking() {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            Self.clearClassificationStateLocked(&state)
        }
        notifyClear?(false)
    }

    public func reset() {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            state.generation &+= 1
            state.needsAnalyzerRebuild = false
            state.lowDutyMode = false
            state.lowDutyWindowAnchorMs = nil
            return Self.clearClassificationStateLocked(&state)
        }
        notifyClear?(false)
        queue.async { [weak self] in
            self?.streamAnalyzer?.removeAllRequests()
            self?.streamAnalyzer = nil
            self?.observerProxy = nil
            self?.configuredFormat = nil
            self?.analysisFramePosition = 0
        }
    }

    private func rebuildStreamAnalyzerIfNeededOnQueue(ignoreCooldown: Bool) {
        guard let format = configuredFormat else { return }
        let nowMs = Self.monotonicNowMs()
        let generation: UInt64? = lock.withLockUnchecked { state in
            guard state.enabled, !state.backgroundSuspended else { return nil }
            let needsRebuild = state.needsAnalyzerRebuild || self.streamAnalyzer == nil
            guard needsRebuild else { return nil }
            if !ignoreCooldown,
               state.lastRebuildAttemptAtMs > 0,
               (nowMs - state.lastRebuildAttemptAtMs) < Self.analyzerRebuildCooldownMs {
                return nil
            }
            state.lastRebuildAttemptAtMs = nowMs
            state.needsAnalyzerRebuild = false
            return state.generation
        }
        guard let generation else { return }
        do {
            let stream = try makeStreamAnalyzer(format: format, generation: generation)
            streamAnalyzer?.removeAllRequests()
            streamAnalyzer = stream.analyzer
            observerProxy = stream.proxy
            analysisFramePosition = 0
        } catch {
            lock.withLockUnchecked { state in
                if state.generation == generation {
                    state.needsAnalyzerRebuild = true
                }
            }
        }
    }

    /// Seamlessly refreshes the stream analyzer on `queue` after ~5 minutes of continuous
    /// audio so `analysisFramePosition` never grows unbounded over long sessions.
    private func refreshStreamAnalyzerOnQueue(format: AVAudioFormat) {
        let generation: UInt64? = lock.withLockUnchecked { state in
            guard state.enabled, !state.backgroundSuspended else { return nil }
            return state.generation
        }
        guard let generation else { return }
        do {
            let stream = try makeStreamAnalyzer(format: format, generation: generation)
            streamAnalyzer?.removeAllRequests()
            streamAnalyzer = stream.analyzer
            observerProxy = stream.proxy
            analysisFramePosition = 0
        } catch {
            // Keep the existing analyzer alive; reset the frame counter window and retry later.
            analysisFramePosition = 0
        }
    }

    /// Clones a mono PCM buffer off the audio thread and submits it asynchronously for classification.
    public func submitBuffer(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0, let channelPtr = buffer.floatChannelData?[0] else { return }
        let accepted = lock.withLockUnchecked { state -> Bool in
            guard state.enabled,
                  !state.backgroundSuspended,
                  state.inFlightBuffers < Self.maxInFlightBuffers else { return false }
            if state.lowDutyMode {
                let nowMs = Self.monotonicNowMs()
                guard Self.shouldAdmitLowDutyBufferLocked(&state, nowMs: nowMs) else {
                    return false
                }
            }
            state.inFlightBuffers += 1
            return true
        }
        guard accepted else { return }

        let frameCount = buffer.frameLength
        let format = buffer.format
        guard let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount),
              let dst = copy.floatChannelData?[0] else {
            lock.withLockUnchecked { $0.inFlightBuffers = max(0, $0.inFlightBuffers - 1) }
            return
        }
        copy.frameLength = frameCount
        dst.update(from: channelPtr, count: Int(frameCount))

        let box = SendablePCMBufferBox(buffer: copy)
        queue.async { [weak self] in
            guard let self else { return }
            defer {
                self.lock.withLockUnchecked { $0.inFlightBuffers = max(0, $0.inFlightBuffers - 1) }
            }
            // Re-check background suspension on `queue` immediately before touching CoreML/Metal
            // to close the race where a buffer was enqueued right as the app entered background.
            let canRun = self.lock.withLockUnchecked { $0.enabled && !$0.backgroundSuspended }
            guard canRun else { return }
            if let cfg = self.configuredFormat,
               cfg.sampleRate != box.buffer.format.sampleRate || cfg.channelCount != box.buffer.format.channelCount {
                self.resetClassificationStateAndNotifyIfNoisy()
                return
            }
            self.rebuildStreamAnalyzerIfNeededOnQueue(ignoreCooldown: false)
            if let cfg = self.configuredFormat,
               self.analysisFramePosition >= Int64(cfg.sampleRate * 300.0) {
                self.refreshStreamAnalyzerOnQueue(format: cfg)
            }
            guard self.lock.withLockUnchecked({ $0.enabled && !$0.backgroundSuspended }) else {
                return
            }
            guard let analyzer = self.streamAnalyzer else {
                self.resetClassificationStateAndNotifyIfNoisy()
                return
            }
            analyzer.analyze(box.buffer, atAudioFramePosition: self.analysisFramePosition)
            self.analysisFramePosition += AVAudioFramePosition(frameCount)
        }
    }

    // MARK: - Internal Classification Callbacks

    fileprivate func handleClassificationResult(_ result: SNResult, generation: UInt64) {
        guard let classificationResult = result as? SNClassificationResult else { return }

        let (finalSpeech, finalNoise) = AmbientSoundTracker.classificationConfidences(
            classificationResult.classifications.map {
                (identifier: $0.identifier, confidence: Double($0.confidence))
            }
        )
        let nowMs = Self.monotonicNowMs()
        let (isCurrent, changed, isNoisy, callback) = lock.withLockUnchecked { state -> (Bool, Bool, Bool, (@Sendable (Bool) -> Void)?) in
            guard state.enabled, !state.backgroundSuspended, state.generation == generation else {
                return (false, false, false, nil)
            }
            let prev = state.latest.isAmbientNoisy
            let snap = state.tracker.ingest(
                speechConfidence: finalSpeech,
                noiseConfidence: finalNoise,
                noiseFloor: state.latestNoiseFloor,
                nowMs: nowMs
            )
            state.latest = snap
            state.lastResultAtMs = nowMs
            return (true, prev != snap.isAmbientNoisy, snap.isAmbientNoisy, state.onAmbientNoisyChanged)
        }
        guard isCurrent else { return }

        if changed {
            callback?(isNoisy)
        }
    }

    fileprivate func handleClassificationFailure(_: Error, generation: UInt64) {
        // Gracefully degrade to RMS-only gating if SoundAnalysis fails (e.g. Simulator or a
        // race at background transition), clear ambientNoisy so it cannot stick true, and mark
        // the stream analyzer for lazy rebuild once back in the foreground.
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            guard state.generation == generation else { return nil }
            state.needsAnalyzerRebuild = true
            return Self.clearClassificationStateLocked(&state)
        }
        notifyClear?(false)
    }
}
