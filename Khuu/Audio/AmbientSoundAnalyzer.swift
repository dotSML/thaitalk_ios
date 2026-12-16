import AVFAudio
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
    ]

    public static let nonSpeechNoiseLabels: Set<String> = [
        "music",
        "singing",
        "applause",
        "cheering",
        "clapping",
        "dishes_pots_and_pans",
        "cutlery_silverware",
        "traffic_noise_roadway",
        "vehicle",
        "engine",
        "wind",
        "siren",
        "chatter",
        "crowd",
        "laughter",
        "crying_sobbing",
        "dog",
        "bark",
    ]

    private var smoothedSpeech: Double = 0
    private var smoothedNoise: Double = 0
    private var noisyStreakStartMs: Double = 0
    private var quietStreakStartMs: Double = 0
    private var ambientNoisy: Bool = false

    public init() {}

    public mutating func reset() {
        smoothedSpeech = 0
        smoothedNoise = 0
        noisyStreakStartMs = 0
        quietStreakStartMs = 0
        ambientNoisy = false
    }

    public mutating func ingest(
        speechConfidence: Double,
        noiseConfidence: Double,
        noiseFloor: Double = 0.005,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> AmbientSoundSnapshot {
        let clampedSpeech = max(0, min(1, speechConfidence.isFinite ? speechConfidence : 0))
        let clampedNoise = max(0, min(1, noiseConfidence.isFinite ? noiseConfidence : 0))

        smoothedSpeech = smoothedSpeech * 0.55 + clampedSpeech * 0.45
        smoothedNoise = smoothedNoise * 0.55 + clampedNoise * 0.45

        let isProcessorSpeech = smoothedSpeech >= 0.58 && smoothedSpeech > (smoothedNoise + 0.12)
        let isRejectedNoise = smoothedNoise >= 0.62 && smoothedSpeech < 0.35

        let noisySample = smoothedNoise >= 0.48 || noiseFloor >= 0.018
        let quietSample = smoothedNoise < 0.30 && noiseFloor < 0.012

        if noisySample {
            quietStreakStartMs = 0
            if noisyStreakStartMs == 0 {
                noisyStreakStartMs = nowMs
            } else if !ambientNoisy && (nowMs - noisyStreakStartMs) >= 2_500 {
                ambientNoisy = true
            }
        } else if quietSample {
            noisyStreakStartMs = 0
            if quietStreakStartMs == 0 {
                quietStreakStartMs = nowMs
            } else if ambientNoisy && (nowMs - quietStreakStartMs) >= 4_000 {
                ambientNoisy = false
            }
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

/// Real-time on-device SoundAnalysis classifier feeding neural speech/noise cues to LiveAudioEngine.
public final class AmbientSoundAnalyzer: NSObject, SNResultsObserving, @unchecked Sendable {
    private struct State {
        var enabled: Bool = true
        var tracker = AmbientSoundTracker()
        var latest: AmbientSoundSnapshot = .neutral
        var latestNoiseFloor: Double = 0.005
        var lastResultAtMs: Double = 0
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())
    private let queue = DispatchQueue(label: "ee.personal.khuu.sound-analysis", qos: .utility)
    private var streamAnalyzer: SNAudioStreamAnalyzer?
    private var configuredFormat: AVAudioFormat?
    private var analysisFramePosition: AVAudioFramePosition = 0

    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?

    public override init() {
        super.init()
    }

    public func setEnabled(_ enabled: Bool) {
        lock.withLock { state in
            state.enabled = enabled
            if !enabled {
                state.tracker.reset()
                state.latest = .neutral
            }
        }
    }

    public func updateNoiseFloor(_ floor: Double) {
        lock.withLock { $0.latestNoiseFloor = floor }
    }

    public func currentSnapshot(nowMs: Double = Date().timeIntervalSince1970 * 1000) -> AmbientSoundSnapshot {
        lock.withLock { state in
            guard state.enabled else { return .neutral }
            // Expire stale speech/noise classification after 1.5s without analyzer frames
            if state.lastResultAtMs > 0 && (nowMs - state.lastResultAtMs) > 1_500 {
                return AmbientSoundSnapshot(
                    speechConfidence: 0,
                    rejectedNoiseConfidence: 0,
                    isProcessorSpeech: false,
                    isRejectedNoise: false,
                    isAmbientNoisy: state.latest.isAmbientNoisy
                )
            }
            return state.latest
        }
    }

    public func configure(format: AVAudioFormat) {
        queue.async { [weak self] in
            guard let self else { return }
            self.configuredFormat = format
            self.analysisFramePosition = 0
            let analyzer = SNAudioStreamAnalyzer(format: format)
            do {
                let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
                request.windowDuration = CMTime(seconds: 0.75, preferredTimescale: 1_000)
                request.overlapFactor = 0.5
                try analyzer.add(request, withObserver: self)
                self.streamAnalyzer = analyzer
            } catch {
                self.streamAnalyzer = nil
            }
        }
    }

    public func reset() {
        lock.withLock { state in
            state.tracker.reset()
            state.latest = .neutral
            state.lastResultAtMs = 0
        }
        queue.async { [weak self] in
            self?.streamAnalyzer?.removeAllRequests()
            self?.streamAnalyzer = nil
            self?.configuredFormat = nil
            self?.analysisFramePosition = 0
        }
    }

    /// Clones a mono PCM buffer off the audio thread and submits it asynchronously for classification.
    public func submitBuffer(_ buffer: AVAudioPCMBuffer) {
        let enabled = lock.withLock { $0.enabled }
        guard enabled, buffer.frameLength > 0, let channelPtr = buffer.floatChannelData?[0] else { return }
        let frameCount = buffer.frameLength
        let format = buffer.format
        guard let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount),
              let dst = copy.floatChannelData?[0] else { return }
        copy.frameLength = frameCount
        dst.update(from: channelPtr, count: Int(frameCount))

        queue.async { [weak self] in
            guard let self, let analyzer = self.streamAnalyzer else { return }
            if let cfg = self.configuredFormat,
               cfg.sampleRate != copy.format.sampleRate || cfg.channelCount != copy.format.channelCount {
                return
            }
            analyzer.analyze(copy, atAudioFramePosition: self.analysisFramePosition)
            self.analysisFramePosition += AVAudioFramePosition(frameCount)
        }
    }

    // MARK: - SNResultsObserving

    public func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let classificationResult = result as? SNClassificationResult else { return }

        var maxSpeech: Double = 0
        var maxNoise: Double = 0

        for item in classificationResult.classifications {
            if AmbientSoundTracker.speechLabels.contains(item.identifier) {
                maxSpeech = max(maxSpeech, item.confidence)
            } else if AmbientSoundTracker.nonSpeechNoiseLabels.contains(item.identifier) {
                maxNoise = max(maxNoise, item.confidence)
            }
        }

        let nowMs = Date().timeIntervalSince1970 * 1000
        let (prevNoisy, nextSnapshot) = lock.withLock { state -> (Bool, AmbientSoundSnapshot) in
            let prev = state.latest.isAmbientNoisy
            let snap = state.tracker.ingest(
                speechConfidence: maxSpeech,
                noiseConfidence: maxNoise,
                noiseFloor: state.latestNoiseFloor,
                nowMs: nowMs
            )
            state.latest = snap
            state.lastResultAtMs = nowMs
            return (prev, snap)
        }

        if prevNoisy != nextSnapshot.isAmbientNoisy {
            onAmbientNoisyChanged?(nextSnapshot.isAmbientNoisy)
        }
    }

    public func request(_ request: SNRequest, didFailWithError error: Error) {
        // Gracefully degrade to RMS-only gating if SoundAnalysis model fails on Simulator.
    }
}
