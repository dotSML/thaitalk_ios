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

        smoothedSpeech = smoothedSpeech * 0.55 + clampedSpeech * 0.45
        smoothedNoise = smoothedNoise * 0.55 + clampedNoise * 0.45

        let isProcessorSpeech = smoothedSpeech >= 0.58 && smoothedSpeech > (smoothedNoise + 0.12)
        let isRejectedNoise = smoothedNoise >= 0.62 && smoothedSpeech < 0.35

        let noisySample = smoothedNoise >= 0.48 || noiseFloor >= 0.018
        let quietSample = smoothedNoise < 0.36 && noiseFloor < 0.014

        if noisySample {
            quietStreakStartMs = nil
            if let start = noisyStreakStartMs {
                if !ambientNoisy && (nowMs - start) >= 2_500 {
                    ambientNoisy = true
                }
            } else {
                noisyStreakStartMs = nowMs
            }
        } else if quietSample {
            noisyStreakStartMs = nil
            if let start = quietStreakStartMs {
                if ambientNoisy && (nowMs - start) >= 2_500 {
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

    private struct State {
        var enabled: Bool = true
        var generation: UInt64 = 0
        var tracker = AmbientSoundTracker()
        var latest: AmbientSoundSnapshot = .neutral
        var latestNoiseFloor: Double = 0.005
        var lastResultAtMs: Double? = nil
        var inFlightBuffers: Int = 0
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

    public func setEnabled(_ enabled: Bool) {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            state.enabled = enabled
            if !enabled {
                // Keep the observer generation intact so re-enabling receives results again.
                let wasNoisy = state.latest.isAmbientNoisy
                state.tracker.reset()
                state.latest = .neutral
                state.lastResultAtMs = nil
                return wasNoisy ? state.onAmbientNoisyChanged : nil
            }
            return nil
        }
        notifyClear?(false)
    }

    public func updateNoiseFloor(_ floor: Double) {
        guard floor.isFinite else { return }
        lock.withLockUnchecked { $0.latestNoiseFloor = floor }
    }

    public func currentSnapshot(nowMs: Double = ProcessInfo.processInfo.systemUptime * 1000) -> AmbientSoundSnapshot {
        typealias SnapshotResult = (
            snapshot: AmbientSoundSnapshot,
            notifyClear: Bool,
            callback: (@Sendable (Bool) -> Void)?
        )
        let result: SnapshotResult = lock.withLockUnchecked { state -> SnapshotResult in
            guard state.enabled else { return (snapshot: .neutral, notifyClear: false, callback: nil) }
            if let lastAt = state.lastResultAtMs, (nowMs - lastAt) > 1_500 {
                // Stale neural classifier results must never pin ambientNoisy=true forever.
                let wasNoisy = state.latest.isAmbientNoisy
                state.tracker.reset()
                state.latest = .neutral
                state.lastResultAtMs = nil
                return (snapshot: .neutral, notifyClear: wasNoisy, callback: state.onAmbientNoisyChanged)
            }
            return (snapshot: state.latest, notifyClear: false, callback: nil)
        }
        if result.notifyClear {
            result.callback?(false)
        }
        return result.snapshot
    }

    /// Clears ambient noise classification after a transient classifier failure or format mismatch
    /// so `isAmbientNoisy` never sticks at `true` when SoundAnalysis stops delivering results.
    private func resetClassificationStateAndNotifyIfNoisy(generation: UInt64? = nil) {
        typealias ClearResult = (wasNoisy: Bool, callback: (@Sendable (Bool) -> Void)?)
        let clear: ClearResult = lock.withLockUnchecked { state -> ClearResult in
            if let generation, state.generation != generation {
                return (wasNoisy: false, callback: nil)
            }
            let wasNoisy = state.latest.isAmbientNoisy
            state.tracker.reset()
            state.latest = .neutral
            state.lastResultAtMs = nil
            return (wasNoisy: wasNoisy, callback: state.onAmbientNoisyChanged)
        }
        if clear.wasNoisy {
            clear.callback?(false)
        }
    }

    public func configure(format: AVAudioFormat) {
        let box = SendableAudioFormatBox(format: format)
        let generation = lock.withLockUnchecked { state -> UInt64 in
            state.generation &+= 1
            return state.generation
        }
        queue.async { [weak self] in
            guard let self else { return }
            self.streamAnalyzer?.removeAllRequests()
            self.streamAnalyzer = nil
            self.observerProxy = nil
            self.configuredFormat = box.format
            self.analysisFramePosition = 0
            let analyzer = SNAudioStreamAnalyzer(format: box.format)
            let proxy = WeakSoundAnalysisObserver(owner: self, generation: generation)
            do {
                let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
                request.windowDuration = CMTime(seconds: 0.75, preferredTimescale: 1_000)
                request.overlapFactor = 0.5
                try analyzer.add(request, withObserver: proxy)
                self.streamAnalyzer = analyzer
                self.observerProxy = proxy
            } catch {
                self.streamAnalyzer = nil
                self.observerProxy = nil
            }
        }
    }

    /// Clears adaptive classification state without tearing down the configured stream
    /// analyzer, so callers that temporarily stop feeding buffers (e.g. mic mute) can
    /// resume neural VAD immediately on unmute.
    public func resetTracking() {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            let wasNoisy = state.latest.isAmbientNoisy
            state.tracker.reset()
            state.latest = .neutral
            state.lastResultAtMs = nil
            return wasNoisy ? state.onAmbientNoisyChanged : nil
        }
        notifyClear?(false)
    }

    public func reset() {
        let notifyClear: (@Sendable (Bool) -> Void)? = lock.withLockUnchecked { state in
            state.generation &+= 1
            let wasNoisy = state.latest.isAmbientNoisy
            state.tracker.reset()
            state.latest = .neutral
            state.lastResultAtMs = nil
            return wasNoisy ? state.onAmbientNoisyChanged : nil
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

    /// Seamlessly refreshes the stream analyzer on `queue` after ~5 minutes of continuous
    /// audio so `analysisFramePosition` never grows unbounded over long sessions.
    private func refreshStreamAnalyzerOnQueue(format: AVAudioFormat) {
        let generation = lock.withLockUnchecked { $0.generation }
        let analyzer = SNAudioStreamAnalyzer(format: format)
        let proxy = WeakSoundAnalysisObserver(owner: self, generation: generation)
        do {
            let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
            request.windowDuration = CMTime(seconds: 0.75, preferredTimescale: 1_000)
            request.overlapFactor = 0.5
            try analyzer.add(request, withObserver: proxy)
            streamAnalyzer?.removeAllRequests()
            streamAnalyzer = analyzer
            observerProxy = proxy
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
            guard state.enabled, state.inFlightBuffers < Self.maxInFlightBuffers else { return false }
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
            if let cfg = self.configuredFormat,
               cfg.sampleRate != box.buffer.format.sampleRate || cfg.channelCount != box.buffer.format.channelCount {
                self.resetClassificationStateAndNotifyIfNoisy()
                return
            }
            if let cfg = self.configuredFormat,
               self.analysisFramePosition >= Int64(cfg.sampleRate * 300.0) {
                self.refreshStreamAnalyzerOnQueue(format: cfg)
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
            guard state.enabled, state.generation == generation else { return (false, false, false, nil) }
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

    fileprivate func handleClassificationFailure(_ error: Error, generation: UInt64) {
        // Gracefully degrade to RMS-only gating if SoundAnalysis model fails on Simulator,
        // and clear ambientNoisy so a failure cannot leave the flag stuck true forever.
        _ = error
        resetClassificationStateAndNotifyIfNoisy(generation: generation)
    }
}
