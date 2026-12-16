import AVFAudio
import AudioToolbox
import Foundation
import os

public enum AudioOutputBus: String, Sendable, Equatable {
    case defaultBus
    case speakerOnly
    case earbudsOnly
}

public struct CaptureFrameEvent: Sendable {
    public let framesBase64: [String]
    public let sampleRate: Int
    public let frameRms: Double
    public let noiseFloor: Double
    public let gateOpen: Bool
    public let shielded: Bool
    public let shieldReason: EchoShieldReason
    public let peak: Float
    public let clippedSamples: Int
    public let clippingRatio: Double
    public let levelNormalized: Double
    public let speechConfidence: Double
    public let rejectedNoiseConfidence: Double
    public let isAmbientNoisy: Bool
}

public struct PlaybackStateEvent: Sendable {
    public let isPlaying: Bool
    public let isSpeakerAudible: Bool
    public let remainingMs: Int
    public let hardwareTailMs: Int
}

public struct AudioCaptureConfig: Sendable {
    public var turnMode: String = "auto" // "auto" or "manual"
    public var fullDuplex: Bool = false
    public var voiceOutputMuted: Bool = false
    public var whisperSafe: Bool = true
    public var aecConfirmedOn: Bool = true
    public var voiceProcessingAGC: Bool = true
    public var neuralVadEnabled: Bool = true
    public var ambientSoundAnalysisEnabled: Bool = true
    public var highPassCutoffHz: Double = 65.0
    public var outputBusGain: Double = 1.1
    public var ttsOnsetRampMs: Double = 200.0
    public var playbackFirstBurstCushionMs: Double = 110.0
    public var speechGateConfig: LiveSpeechGateConfig = LiveSpeechGateConfig()
    public var echoShieldConfig: AdaptiveEchoShieldConfig = AdaptiveEchoShieldConfig()
    public var narrowbandMode: Bool = false
    public var hardwareTailMs: Int = 120
    public var dualRouteSplitActive: Bool = false
    public var dualRouteTopology: DualRouteChannelTopology = DualRouteChannelTopology()

    public init() {}
}

/// Single shared `AVAudioEngine` combining VPIO hardware AEC/AGC/ducking capture,
/// Accelerate/vDSP preprocessing, SoundAnalysis neural VAD, DualRoute bus splitting,
/// and `AVAudioUnitTimePitch` zero-disk replay.
public final class LiveAudioEngine: @unchecked Sendable {
    private struct PlaybackLaneState {
        var pendingChunks: [Data] = []
        var pendingSamples: Int = 0
        var turnActive: Bool = false
        var rampSamplesApplied: Int = 0
        var activeBuffers: Int = 0
    }

    private struct EngineState {
        var config = AudioCaptureConfig()
        var isRunning = false
        var isCapturing = false
        var isMicModeProbeActive = false
        var isMuted = false
        var noiseFloor: Double = 0.005
        var modelResponding = false
        var modelRespondingAtMs: Double = 0
        var speakerLane = PlaybackLaneState()
        var earbudLane = PlaybackLaneState()
        var isExternalPlaying = false
        var playbackEndedAtMs: Double = 0
        var externalPlaybackEndedAtMs: Double = 0
        var forcedHoldUntilMs: Double = 0
        var captureSampleRate: Int = 16_000
        var pendingCaptureSamples: [Float] = []
        var manualCapturePCM = Data()
        var capturedTurnPCM24k: [Int: Data] = [:]
        var capturedTurnOrder: [Int] = []
        var totalSamplesWindow: Int = 0
        var clippedSamplesWindow: Int = 0
        var highPassFilter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
    }

    private let stateLock = OSAllocatedUnfairLock(uncheckedState: EngineState())
    private let audioQueue = DispatchQueue(label: "ee.personal.khuu.audio-engine", qos: .userInteractive)
    private let speechGate = LiveSpeechGate()
    private let echoShield = AdaptiveEchoShield()
    private let ambientAnalyzer = AmbientSoundAnalyzer()

    private var engine: AVAudioEngine?
    private var stereoSplitMixer: AVAudioMixerNode?
    private var speakerPlayerNode: AVAudioPlayerNode?
    private var earbudPlayerNode: AVAudioPlayerNode?
    private var replayPlayerNode: AVAudioPlayerNode?
    private var replayTimePitchNode: AVAudioUnitTimePitch?
    private var captureConverter: AVAudioConverter?
    private var captureTargetFormat: AVAudioFormat?
    private var livePlaybackFormat: AVAudioFormat?
    private var speakerFlushWorkItem: DispatchWorkItem?
    private var earbudFlushWorkItem: DispatchWorkItem?
    private var configChangeToken: NSObjectProtocol?
    private var configReconfigureWorkItem: DispatchWorkItem?

    public var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
    public var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    public var onEngineError: (@Sendable (String) -> Void)?
    public var onMutedSpeechDetected: (@Sendable () -> Void)?
    public var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?

    public init() {
        ambientAnalyzer.onAmbientNoisyChanged = { [weak self] isNoisy in
            self?.onAmbientNoisyChanged?(isNoisy)
        }
    }

    deinit {
        if let token = configChangeToken {
            NotificationCenter.default.removeObserver(token)
        }
    }

    public func updateConfig(_ config: AudioCaptureConfig) {
        let (cutoffChanged, splitChanged, agcChanged, aecChanged) = stateLock.withLockUnchecked { state -> (Bool, Bool, Bool, Bool) in
            let cutoff = abs(state.config.highPassCutoffHz - config.highPassCutoffHz) > 0.1
            let split = state.config.dualRouteSplitActive != config.dualRouteSplitActive
                || state.config.dualRouteTopology != config.dualRouteTopology
            let agc = state.config.voiceProcessingAGC != config.voiceProcessingAGC
            let aec = state.config.aecConfirmedOn != config.aecConfirmedOn
            state.config = config
            if cutoff {
                state.highPassFilter.configure(
                    cutoffHz: config.highPassCutoffHz,
                    sampleRate: Double(state.captureSampleRate)
                )
            }
            return (cutoff, split, agc, aec)
        }
        _ = cutoffChanged
        speechGate.updateConfig(config.speechGateConfig)
        echoShield.updateConfig(config.echoShieldConfig)
        ambientAnalyzer.setEnabled(config.ambientSoundAnalysisEnabled)

        audioQueue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            engine.mainMixerNode.outputVolume = Float(max(0.2, min(1.5, config.outputBusGain)))
            if agcChanged && engine.inputNode.isVoiceProcessingEnabled {
                engine.inputNode.isVoiceProcessingAGCEnabled = config.voiceProcessingAGC
            }
            if splitChanged || aecChanged {
                self.applyRoutingAndChannelMapOnQueue()
            }
        }
    }

    public func setMuted(_ muted: Bool) {
        stateLock.withLockUnchecked { $0.isMuted = muted }
        audioQueue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            if engine.inputNode.isVoiceProcessingEnabled {
                engine.inputNode.isVoiceProcessingInputMuted = muted
            }
        }
    }

    public func setModelResponding(_ responding: Bool) {
        let nowMs = Date().timeIntervalSince1970 * 1000
        stateLock.withLockUnchecked { state in
            state.modelResponding = responding
            if responding {
                state.modelRespondingAtMs = nowMs
            }
        }
    }

    public func setForcedHold(ms: Double) {
        let until = Date().timeIntervalSince1970 * 1000 + max(0, ms)
        stateLock.withLockUnchecked { $0.forcedHoldUntilMs = max($0.forcedHoldUntilMs, until) }
    }

    public func notifyTurnCompleted() {
        speechGate.onTurnCompleted()
        stateLock.withLockUnchecked { $0.modelResponding = false }
    }

    public func hasRecentSpeechActivity(windowMs: Double = 5000) -> Bool {
        speechGate.hasRecentSpeechActivity(windowMs: windowMs)
    }

    public func clearManualCaptureBuffer() {
        stateLock.withLockUnchecked { $0.manualCapturePCM.removeAll(keepingCapacity: false) }
    }

    public func exportManualCaptureWavBase64() -> String? {
        let (pcm, rate) = stateLock.withLockUnchecked { ($0.manualCapturePCM, $0.captureSampleRate) }
        guard pcm.count >= 640 else { return nil }
        return PCMCodec.wrapRawPCM16AsWavData(pcm: pcm, sampleRate: rate).base64EncodedString()
    }

    /// Pops accumulated 24 kHz live TTS PCM16 bytes for instant zero-network local replay / slow mode.
    public func takeCapturedTurnPCM24k(turnId: Int) -> Data? {
        stateLock.withLockUnchecked { state in
            state.capturedTurnOrder.removeAll { $0 == turnId }
            return state.capturedTurnPCM24k.removeValue(forKey: turnId)
        }
    }

    /// Starts the shared `AVAudioEngine` with VPIO hardware AEC and begins microphone capture.
    public func startCapture(clearManualBuffer: Bool = true) {
        audioQueue.async { [weak self] in
            self?.startCaptureOnQueue(clearManualBuffer: clearManualBuffer)
        }
    }

    /// Stops microphone capture tap while keeping playback capable.
    public func stopCapture() {
        audioQueue.async { [weak self] in
            self?.stopCaptureOnQueue()
        }
    }

    /// Stops the entire engine (capture + playback) and resets buffered turn audio.
    public func stopAll() {
        audioQueue.async { [weak self] in
            self?.stopAllOnQueue()
        }
    }

    /// Starts a lightweight non-isolated VPIO input tap on the shared engine so iOS can present
    /// `AVCaptureDevice.showSystemUserInterface(.microphoneModes)` while no live session is active.
    public func startMicModeProbe() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            audioQueue.async { [weak self] in
                guard let self else {
                    continuation.resume(returning: ())
                    return
                }
                do {
                    try self.startMicModeProbeOnQueue()
                    continuation.resume(returning: ())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Removes the temporary mic-mode probe tap if no live capture is running.
    public func stopMicModeProbe() {
        audioQueue.async { [weak self] in
            self?.stopMicModeProbeOnQueue()
        }
    }

    /// Enqueues a 24 kHz Int16 mono PCM base64 chunk onto either speaker, earbuds, or default bus.
    public func enqueueLivePCM24k(base64: String, turnId: Int = 0, bus: AudioOutputBus = .defaultBus) {
        guard let raw = Data(base64Encoded: base64), raw.count >= 2 else { return }
        audioQueue.async { [weak self] in
            self?.enqueueLivePCM24kOnQueue(raw, turnId: turnId, bus: bus)
        }
    }

    /// Flushes in-flight live streaming playback immediately (barge-in / mute / turn cancel).
    public func flushLivePlayback() {
        audioQueue.async { [weak self] in
            self?.flushLivePlaybackOnQueue()
        }
    }

    /// Plays a one-shot WAV buffer (replay / slow mode / Walkie message) in memory with optional pitch-preserved speed.
    public func playWavData(
        _ wavData: Data,
        playbackRate: Float = 1.0,
        bus: AudioOutputBus = .defaultBus,
        onComplete: (@Sendable () -> Void)? = nil
    ) {
        audioQueue.async { [weak self] in
            self?.playWavDataOnQueue(wavData, playbackRate: playbackRate, bus: bus, onComplete: onComplete)
        }
    }

    public func stopReplay() {
        audioQueue.async { [weak self] in
            self?.stopReplayOnQueue()
        }
    }

    // MARK: - Internal Queue Implementation

    private func ensureEnginePreparedOnQueue() throws -> AVAudioEngine {
        if let existing = engine {
            if !existing.isRunning {
                try existing.start()
            }
            return existing
        }

        let newEngine = AVAudioEngine()
        let inputNode = newEngine.inputNode
        let (aecEnabled, agcEnabled, isMuted) = stateLock.withLockUnchecked { state in
            (state.config.aecConfirmedOn, state.config.voiceProcessingAGC, state.isMuted)
        }

        if aecEnabled {
            do {
                try inputNode.setVoiceProcessingEnabled(true)
                inputNode.isVoiceProcessingAGCEnabled = agcEnabled
                inputNode.isVoiceProcessingInputMuted = isMuted
                let ducking = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                    enableAdvancedDucking: true,
                    duckingLevel: .default
                )
                inputNode.voiceProcessingOtherAudioDuckingConfiguration = ducking
                _ = inputNode.setMutedSpeechActivityEventListener { [weak self] event in
                    if event == .started {
                        self?.onMutedSpeechDetected?()
                    }
                }
            } catch {
                // Simulator or non-VPIO route may decline VPIO; continue without crashing.
                stateLock.withLockUnchecked { $0.config.aecConfirmedOn = false }
            }
        }

        let splitMixer = AVAudioMixerNode()
        let spkNode = AVAudioPlayerNode()
        let earNode = AVAudioPlayerNode()
        let repNode = AVAudioPlayerNode()
        let pitchNode = AVAudioUnitTimePitch()

        newEngine.attach(splitMixer)
        newEngine.attach(spkNode)
        newEngine.attach(earNode)
        newEngine.attach(repNode)
        newEngine.attach(pitchNode)

        guard let liveMono24k = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24_000,
            channels: 1,
            interleaved: false
        ), let stereo24k = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24_000,
            channels: 2,
            interleaved: false
        ) else {
            throw NSError(domain: "KhuuAudio", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to build 24 kHz audio formats"])
        }

        let mainMixer = newEngine.mainMixerNode
        newEngine.connect(spkNode, to: splitMixer, format: liveMono24k)
        newEngine.connect(earNode, to: splitMixer, format: liveMono24k)
        newEngine.connect(repNode, to: pitchNode, format: liveMono24k)
        newEngine.connect(pitchNode, to: splitMixer, format: liveMono24k)
        newEngine.connect(splitMixer, to: mainMixer, format: stereo24k)

        let gain = stateLock.withLockUnchecked { $0.config.outputBusGain }
        mainMixer.outputVolume = Float(max(0.2, min(1.5, gain)))

        engine = newEngine
        stereoSplitMixer = splitMixer
        speakerPlayerNode = spkNode
        earbudPlayerNode = earNode
        replayPlayerNode = repNode
        replayTimePitchNode = pitchNode
        livePlaybackFormat = liveMono24k

        applyRoutingAndChannelMapOnQueue()

        newEngine.prepare()
        try newEngine.start()

        installConfigChangeObserver(for: newEngine)
        stateLock.withLockUnchecked { $0.isRunning = true }
        return newEngine
    }

    private func applyRoutingAndChannelMapOnQueue() {
        guard let eng = engine,
              let spkNode = speakerPlayerNode,
              let earNode = earbudPlayerNode,
              let repNode = replayPlayerNode else { return }

        let (splitActive, topology) = stateLock.withLockUnchecked {
            ($0.config.dualRouteSplitActive, $0.config.dualRouteTopology)
        }

        if splitActive && topology.supportsIndependentSplit {
            spkNode.pan = -1.0 // Ch 0 -> built-in speaker
            earNode.pan = 1.0  // Ch 1 -> earbuds
            repNode.pan = 0.0
            if let audioUnit = eng.outputNode.audioUnit {
                var channelMap = DualRouteChannelTopology.buildSplitChannelMap(for: topology)
                if !channelMap.isEmpty {
                    let mapSize = UInt32(channelMap.count * MemoryLayout<Int32>.size)
                    AudioUnitSetProperty(
                        audioUnit,
                        kAudioOutputUnitProperty_ChannelMap,
                        kAudioUnitScope_Global,
                        1,
                        &channelMap,
                        mapSize
                    )
                }
            }
        } else {
            spkNode.pan = 0.0
            earNode.pan = 0.0
            repNode.pan = 0.0
            if let audioUnit = eng.outputNode.audioUnit {
                let hwChannels = max(1, Int(eng.outputNode.outputFormat(forBus: 0).channelCount))
                var identity = (0..<hwChannels).map { Int32($0 < 2 ? $0 : -1) }
                let mapSize = UInt32(identity.count * MemoryLayout<Int32>.size)
                AudioUnitSetProperty(
                    audioUnit,
                    kAudioOutputUnitProperty_ChannelMap,
                    kAudioUnitScope_Global,
                    1,
                    &identity,
                    mapSize
                )
            }
        }
    }

    private func installConfigChangeObserver(for eng: AVAudioEngine) {
        if let oldToken = configChangeToken {
            NotificationCenter.default.removeObserver(oldToken)
            configChangeToken = nil
        }
        configChangeToken = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: eng,
            queue: nil
        ) { [weak self] _ in
            self?.scheduleConfigRecovery()
        }
    }

    private func scheduleConfigRecovery() {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.configReconfigureWorkItem?.cancel()
            let item = DispatchWorkItem { [weak self] in
                self?.recoverAfterConfigurationChangeOnQueue()
            }
            self.configReconfigureWorkItem = item
            self.audioQueue.asyncAfter(deadline: .now() + .milliseconds(80), execute: item)
        }
    }

    private func recoverAfterConfigurationChangeOnQueue() {
        guard let eng = engine else { return }
        let wasCapturing = stateLock.withLockUnchecked { $0.isCapturing }
        if !eng.isRunning {
            try? eng.start()
        }
        applyRoutingAndChannelMapOnQueue()
        if wasCapturing {
            startCaptureOnQueue(clearManualBuffer: false)
        }
    }

    private func startCaptureOnQueue(clearManualBuffer: Bool) {
        do {
            let eng = try ensureEnginePreparedOnQueue()
            let inputNode = eng.inputNode
            inputNode.removeTap(onBus: 0)

            let hwFormat = inputNode.outputFormat(forBus: 0)
            guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
                onEngineError?("Microphone input format unavailable")
                return
            }

            let targetRate: Double = stateLock.withLockUnchecked { $0.config.narrowbandMode ? 8_000.0 : 16_000.0 }
            guard let targetFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32,
                sampleRate: targetRate,
                channels: 1,
                interleaved: false
            ), let converter = AVAudioConverter(from: hwFormat, to: targetFormat) else {
                onEngineError?("Unable to initialize PCM resampler")
                return
            }

            captureConverter = converter
            captureTargetFormat = targetFormat
            speechGate.reset()
            echoShield.reset()
            ambientAnalyzer.reset()
            ambientAnalyzer.configure(format: targetFormat)

            stateLock.withLockUnchecked { state in
                state.isCapturing = true
                state.isMicModeProbeActive = false
                state.captureSampleRate = Int(targetRate)
                state.pendingCaptureSamples.removeAll(keepingCapacity: true)
                state.totalSamplesWindow = 0
                state.clippedSamplesWindow = 0
                if clearManualBuffer {
                    state.manualCapturePCM.removeAll(keepingCapacity: false)
                }
                state.highPassFilter.configure(cutoffHz: state.config.highPassCutoffHz, sampleRate: targetRate)
                state.highPassFilter.reset()
            }

            let tapFrames = AVAudioFrameCount(max(256, min(4096, Int(hwFormat.sampleRate * 0.02))))
            inputNode.installTap(onBus: 0, bufferSize: tapFrames, format: hwFormat) { [weak self] buffer, _ in
                self?.handleInputTapBuffer(buffer)
            }
        } catch {
            onEngineError?("Audio capture failed: \(error.localizedDescription)")
        }
    }

    private func startMicModeProbeOnQueue() throws {
        let alreadyCapturing = stateLock.withLockUnchecked { $0.isCapturing }
        if alreadyCapturing { return }

        let eng = try ensureEnginePreparedOnQueue()
        let inputNode = eng.inputNode
        inputNode.removeTap(onBus: 0)

        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            throw NSError(
                domain: "KhuuAudio",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Microphone input format unavailable"]
            )
        }
        // Installed from non-MainActor LiveAudioEngine so Swift 6 does not assert MainActor on CoreAudio's IO thread.
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { _, _ in }
        stateLock.withLockUnchecked { $0.isMicModeProbeActive = true }
    }

    private func stopMicModeProbeOnQueue() {
        let shouldRemove = stateLock.withLockUnchecked { state -> Bool in
            guard state.isMicModeProbeActive else { return false }
            state.isMicModeProbeActive = false
            return !state.isCapturing
        }
        if shouldRemove {
            engine?.inputNode.removeTap(onBus: 0)
        }
    }

    private func stopCaptureOnQueue() {
        engine?.inputNode.removeTap(onBus: 0)
        ambientAnalyzer.reset()
        stateLock.withLockUnchecked { state in
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
        }
    }

    private func stopAllOnQueue() {
        configReconfigureWorkItem?.cancel()
        configReconfigureWorkItem = nil
        speakerFlushWorkItem?.cancel()
        speakerFlushWorkItem = nil
        earbudFlushWorkItem?.cancel()
        earbudFlushWorkItem = nil
        if let token = configChangeToken {
            NotificationCenter.default.removeObserver(token)
            configChangeToken = nil
        }

        engine?.inputNode.removeTap(onBus: 0)
        speakerPlayerNode?.stop()
        earbudPlayerNode?.stop()
        replayPlayerNode?.stop()
        engine?.stop()
        ambientAnalyzer.reset()

        engine = nil
        stereoSplitMixer = nil
        speakerPlayerNode = nil
        earbudPlayerNode = nil
        replayPlayerNode = nil
        replayTimePitchNode = nil
        captureConverter = nil
        captureTargetFormat = nil
        stateLock.withLockUnchecked { state in
            state.isRunning = false
            state.isCapturing = false
            state.isMicModeProbeActive = false
            state.speakerLane = PlaybackLaneState()
            state.earbudLane = PlaybackLaneState()
            state.isExternalPlaying = false
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.capturedTurnPCM24k.removeAll(keepingCapacity: false)
            state.capturedTurnOrder.removeAll(keepingCapacity: false)
        }
    }

    private func handleInputTapBuffer(_ inputBuffer: AVAudioPCMBuffer) {
        guard let converter = captureConverter, let targetFormat = captureTargetFormat else { return }

        let ratio = targetFormat.sampleRate / max(1.0, inputBuffer.format.sampleRate)
        let capacity = AVAudioFrameCount(max(64, Int(ceil(Double(inputBuffer.frameLength) * ratio)) + 32))
        guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }

        let supplied = OSAllocatedUnfairLock(initialState: false)
        var convertError: NSError?
        let status = converter.convert(to: outputBuffer, error: &convertError) { _, outStatus in
            let alreadySupplied = supplied.withLock { flag -> Bool in
                if flag { return true }
                flag = true
                return false
            }
            if alreadySupplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            outStatus.pointee = .haveData
            return inputBuffer
        }

        guard status != .error, convertError == nil, outputBuffer.frameLength > 0,
              let channelPtr = outputBuffer.floatChannelData?[0] else { return }

        let count = Int(outputBuffer.frameLength)
        var samples = Array(UnsafeBufferPointer(start: channelPtr, count: count))
        let (isMuted, soundAnalysisOn) = stateLock.withLockUnchecked { state -> (Bool, Bool) in
            if state.isMuted { return (true, false) }
            state.highPassFilter.processInPlace(&samples)
            state.pendingCaptureSamples.append(contentsOf: samples)
            return (false, state.config.ambientSoundAnalysisEnabled)
        }
        if isMuted { return }

        if soundAnalysisOn {
            ambientAnalyzer.submitBuffer(outputBuffer)
        }

        processQueuedCaptureFrames()
    }

    private func processQueuedCaptureFrames() {
        while true {
            let extracted: ([Float], Int, AudioCaptureConfig, Double, Bool, Double, Int, Int, Bool, Double, Double, Double)? =
                stateLock.withLockUnchecked { state in
                    let frameSize = max(160, (state.captureSampleRate * 20) / 1000)
                    guard state.pendingCaptureSamples.count >= frameSize else { return nil }
                    let slice = Array(state.pendingCaptureSamples.prefix(frameSize))
                    state.pendingCaptureSamples.removeFirst(frameSize)
                    return (
                        slice,
                        state.captureSampleRate,
                        state.config,
                        state.noiseFloor,
                        state.modelResponding,
                        state.modelRespondingAtMs,
                        state.speakerLane.activeBuffers,
                        state.earbudLane.activeBuffers,
                        state.isExternalPlaying,
                        state.playbackEndedAtMs,
                        state.externalPlaybackEndedAtMs,
                        state.forcedHoldUntilMs
                    )
                }

            guard let (
                frame,
                sampleRate,
                config,
                currentFloor,
                modelResponding,
                modelRespondingAtMs,
                activeSpeakerBuffers,
                activeEarbudBuffers,
                isExternalPlaying,
                playbackEndedAtMs,
                externalPlaybackEndedAtMs,
                forcedHoldUntilMs
            ) = extracted else {
                break
            }

            let nowMs = Date().timeIntervalSince1970 * 1000
            let encoded = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(frame)
            let frameRms = Double(encoded.rms)
            let silence = PCMCodec.silenceBase64(sampleCount: frame.count)

            let (updatedFloor, clippingRatio) = stateLock.withLockUnchecked { state -> (Double, Double) in
                if frameRms < state.noiseFloor * 1.8 {
                    state.noiseFloor = max(0.0004, min(0.06, state.noiseFloor * 0.96 + frameRms * 0.04))
                } else {
                    state.noiseFloor = max(0.0004, min(0.06, state.noiseFloor * 0.996 + frameRms * 0.004))
                }
                state.totalSamplesWindow = min(16_000 * 5, state.totalSamplesWindow + frame.count)
                state.clippedSamplesWindow = max(0, (state.clippedSamplesWindow * 95) / 100 + encoded.clippedSamples)
                let ratio = Double(state.clippedSamplesWindow) / Double(max(1, state.totalSamplesWindow))

                if config.turnMode == "manual", let rawPcm = Data(base64Encoded: encoded.base64) {
                    let maxBytes = sampleRate * 2 * 60
                    if state.manualCapturePCM.count + rawPcm.count <= maxBytes {
                        state.manualCapturePCM.append(rawPcm)
                    }
                }
                return (state.noiseFloor, ratio)
            }

            ambientAnalyzer.updateNoiseFloor(updatedFloor)
            let ambientSnap = config.ambientSoundAnalysisEnabled
                ? ambientAnalyzer.currentSnapshot(nowMs: nowMs)
                : .neutral
            let levelNorm = min(1.0, max(0.0, frameRms * 12.0))

            if config.turnMode == "manual" {
                onCaptureFrame?(
                    CaptureFrameEvent(
                        framesBase64: [encoded.base64],
                        sampleRate: sampleRate,
                        frameRms: frameRms,
                        noiseFloor: updatedFloor,
                        gateOpen: true,
                        shielded: false,
                        shieldReason: .open,
                        peak: encoded.peak,
                        clippedSamples: encoded.clippedSamples,
                        clippingRatio: clippingRatio,
                        levelNormalized: levelNorm,
                        speechConfidence: ambientSnap.speechConfidence,
                        rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
                        isAmbientNoisy: ambientSnap.isAmbientNoisy
                    )
                )
                continue
            }

            // In DualRoute split mode, earbud-only playback does NOT leak into the built-in mic.
            let speakerOnlyAudioPlaying = activeSpeakerBuffers > 0
            let earbudOnlyMode = config.dualRouteSplitActive && activeSpeakerBuffers == 0 && activeEarbudBuffers > 0
            let shieldDecision = echoShield.evaluate(
                EchoShieldInput(
                    nowMs: nowMs,
                    turnMode: config.turnMode,
                    voiceOutputMuted: config.voiceOutputMuted || earbudOnlyMode,
                    modelResponding: earbudOnlyMode ? false : modelResponding,
                    modelRespondingAtMs: modelRespondingAtMs,
                    activeLiveSourcesCount: activeSpeakerBuffers,
                    isExternalPlaybackActive: isExternalPlaying,
                    playbackEndedAtMs: playbackEndedAtMs,
                    forcedHoldUntilMs: forcedHoldUntilMs,
                    frameRms: frameRms,
                    noiseFloor: currentFloor,
                    frameDurationMs: 20,
                    fullDuplex: config.fullDuplex,
                    externalPlaybackEndedAtMs: externalPlaybackEndedAtMs
                )
            )

            if shieldDecision.shielded {
                speechGate.onShielded()
                onCaptureFrame?(
                    CaptureFrameEvent(
                        framesBase64: [silence],
                        sampleRate: sampleRate,
                        frameRms: frameRms,
                        noiseFloor: updatedFloor,
                        gateOpen: false,
                        shielded: true,
                        shieldReason: shieldDecision.reason,
                        peak: encoded.peak,
                        clippedSamples: encoded.clippedSamples,
                        clippingRatio: clippingRatio,
                        levelNormalized: 0,
                        speechConfidence: ambientSnap.speechConfidence,
                        rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
                        isAmbientNoisy: ambientSnap.isAmbientNoisy
                    )
                )
                continue
            }

            let playbackActiveNow = speakerOnlyAudioPlaying || isExternalPlaying
            let gateResult = speechGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: encoded.base64,
                    silenceBase64: silence,
                    samplesLength: frame.count,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    isProcessorSpeech: config.neuralVadEnabled ? ambientSnap.isProcessorSpeech : false,
                    isRejectedNoise: config.neuralVadEnabled ? ambientSnap.isRejectedNoise : false,
                    playbackActive: playbackActiveNow,
                    nowMs: nowMs,
                    frameDurationMs: 20,
                    sampleRate: Double(sampleRate),
                    whisperSafe: config.whisperSafe,
                    aecConfirmedOn: config.aecConfirmedOn,
                    coalescePreRoll: true,
                    applyBoundaryFade: true,
                    config: config.speechGateConfig
                )
            )

            onCaptureFrame?(
                CaptureFrameEvent(
                    framesBase64: gateResult.framesToSend,
                    sampleRate: sampleRate,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    gateOpen: gateResult.gateOpen,
                    shielded: false,
                    shieldReason: .open,
                    peak: encoded.peak,
                    clippedSamples: encoded.clippedSamples,
                    clippingRatio: clippingRatio,
                    levelNormalized: gateResult.gateOpen ? levelNorm : levelNorm * 0.25,
                    speechConfidence: ambientSnap.speechConfidence,
                    rejectedNoiseConfidence: ambientSnap.rejectedNoiseConfidence,
                    isAmbientNoisy: ambientSnap.isAmbientNoisy
                )
            )
        }
    }

    // MARK: - Live 24 kHz Streaming Playback (Speaker + Earbud Buses)

    private func enqueueLivePCM24kOnQueue(_ rawPCM16: Data, turnId: Int, bus: AudioOutputBus) {
        do {
            _ = try ensureEnginePreparedOnQueue()
        } catch {
            onEngineError?("Playback engine error: \(error.localizedDescription)")
            return
        }

        let targetIsEarbud = (bus == .earbudsOnly) && stateLock.withLockUnchecked {
            $0.config.dualRouteSplitActive && $0.config.dualRouteTopology.supportsIndependentSplit
        }

        let samplesAdded = rawPCM16.count / 2
        let (shouldFlushNow, cushionMs) = stateLock.withLockUnchecked { state -> (Bool, Double) in
            // Record 24 kHz PCM for instant local replay / slow mode
            if turnId > 0 {
                var existing = state.capturedTurnPCM24k[turnId] ?? Data()
                if existing.count + rawPCM16.count <= 2_400_000 {
                    existing.append(rawPCM16)
                    state.capturedTurnPCM24k[turnId] = existing
                    if !state.capturedTurnOrder.contains(turnId) {
                        state.capturedTurnOrder.append(turnId)
                    }
                    while state.capturedTurnOrder.count > 8 {
                        let oldest = state.capturedTurnOrder.removeFirst()
                        state.capturedTurnPCM24k.removeValue(forKey: oldest)
                    }
                }
            }

            if targetIsEarbud {
                state.earbudLane.pendingChunks.append(rawPCM16)
                state.earbudLane.pendingSamples += samplesAdded
                if state.earbudLane.turnActive {
                    return (true, state.config.playbackFirstBurstCushionMs)
                }
                let minSamples = Int(round((state.config.playbackFirstBurstCushionMs / 1000.0) * 24_000.0))
                return (state.earbudLane.pendingSamples >= max(480, minSamples), state.config.playbackFirstBurstCushionMs)
            } else {
                state.speakerLane.pendingChunks.append(rawPCM16)
                state.speakerLane.pendingSamples += samplesAdded
                if state.speakerLane.turnActive {
                    return (true, state.config.playbackFirstBurstCushionMs)
                }
                let minSamples = Int(round((state.config.playbackFirstBurstCushionMs / 1000.0) * 24_000.0))
                return (state.speakerLane.pendingSamples >= max(480, minSamples), state.config.playbackFirstBurstCushionMs)
            }
        }

        if targetIsEarbud {
            if shouldFlushNow {
                earbudFlushWorkItem?.cancel()
                earbudFlushWorkItem = nil
                schedulePendingLaneBuffersOnQueue(isEarbud: true)
            } else if earbudFlushWorkItem == nil {
                let item = DispatchWorkItem { [weak self] in
                    self?.earbudFlushWorkItem = nil
                    self?.schedulePendingLaneBuffersOnQueue(isEarbud: true)
                }
                earbudFlushWorkItem = item
                audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(max(60, cushionMs))), execute: item)
            }
        } else {
            if shouldFlushNow {
                speakerFlushWorkItem?.cancel()
                speakerFlushWorkItem = nil
                schedulePendingLaneBuffersOnQueue(isEarbud: false)
            } else if speakerFlushWorkItem == nil {
                let item = DispatchWorkItem { [weak self] in
                    self?.speakerFlushWorkItem = nil
                    self?.schedulePendingLaneBuffersOnQueue(isEarbud: false)
                }
                speakerFlushWorkItem = item
                audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(max(60, cushionMs))), execute: item)
            }
        }
    }

    private func schedulePendingLaneBuffersOnQueue(isEarbud: Bool) {
        guard let player = isEarbud ? earbudPlayerNode : speakerPlayerNode,
              let format = livePlaybackFormat else { return }

        let (chunks, rampTotalSamples, appliedRampBefore, wasAlreadyActive, hwTailMs) =
            stateLock.withLockUnchecked { state -> ([Data], Int, Int, Bool, Int) in
                let list: [Data]
                let wasActive: Bool
                let applied: Int
                if isEarbud {
                    list = state.earbudLane.pendingChunks
                    state.earbudLane.pendingChunks.removeAll(keepingCapacity: true)
                    state.earbudLane.pendingSamples = 0
                    wasActive = state.earbudLane.turnActive
                    state.earbudLane.turnActive = true
                    applied = state.earbudLane.rampSamplesApplied
                } else {
                    list = state.speakerLane.pendingChunks
                    state.speakerLane.pendingChunks.removeAll(keepingCapacity: true)
                    state.speakerLane.pendingSamples = 0
                    wasActive = state.speakerLane.turnActive
                    state.speakerLane.turnActive = true
                    applied = state.speakerLane.rampSamplesApplied
                }
                let rampTotal = Int(round((state.config.ttsOnsetRampMs / 1000.0) * 24_000.0))
                return (list, max(0, rampTotal), applied, wasActive, state.config.hardwareTailMs)
            }

        guard !chunks.isEmpty else { return }

        var totalBytes = 0
        for c in chunks { totalBytes += (c.count - (c.count % 2)) }
        let sampleCount = totalBytes / 2
        guard sampleCount > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sampleCount)),
              let outPtr = buffer.floatChannelData?[0] else { return }

        buffer.frameLength = AVAudioFrameCount(sampleCount)
        var outIndex = 0
        var rampApplied = appliedRampBefore
        let inv: Float = 1.0 / 32768.0

        for chunk in chunks {
            let evenLen = chunk.count - (chunk.count % 2)
            let count = evenLen / 2
            chunk.withUnsafeBytes { rawBuf in
                let ptr = rawBuf.bindMemory(to: Int16.self)
                for i in 0..<count {
                    var sample = Float(Int16(littleEndian: ptr[i])) * inv
                    if rampTotalSamples > 0 && rampApplied < rampTotalSamples {
                        let progress = Double(rampApplied) / Double(rampTotalSamples)
                        let gain = Float(0.5 * (1.0 - cos(Double.pi * progress)))
                        sample *= gain
                        rampApplied += 1
                    }
                    outPtr[outIndex] = tanh(sample * 0.95)
                    outIndex += 1
                }
            }
        }

        stateLock.withLockUnchecked { state in
            if isEarbud {
                state.earbudLane.rampSamplesApplied = rampApplied
                state.earbudLane.activeBuffers += 1
            } else {
                state.speakerLane.rampSamplesApplied = rampApplied
                state.speakerLane.activeBuffers += 1
            }
        }

        if !wasAlreadyActive {
            onPlaybackStateChanged?(
                PlaybackStateEvent(
                    isPlaying: true,
                    isSpeakerAudible: !isEarbud,
                    remainingMs: Int(round((Double(sampleCount) / 24_000.0) * 1000.0)),
                    hardwareTailMs: hwTailMs
                )
            )
        }

        if !player.isPlaying {
            player.play()
        }

        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            let nowMs = Date().timeIntervalSince1970 * 1000
            let (laneEnded, anyPlaying, speakerStillPlaying, tailMs) = self.stateLock.withLockUnchecked { state -> (Bool, Bool, Bool, Int) in
                let laneEnded: Bool
                if isEarbud {
                    state.earbudLane.activeBuffers = max(0, state.earbudLane.activeBuffers - 1)
                    laneEnded = state.earbudLane.activeBuffers == 0 && state.earbudLane.pendingChunks.isEmpty
                    if laneEnded {
                        state.earbudLane.turnActive = false
                        state.earbudLane.rampSamplesApplied = 0
                    }
                } else {
                    state.speakerLane.activeBuffers = max(0, state.speakerLane.activeBuffers - 1)
                    laneEnded = state.speakerLane.activeBuffers == 0 && state.speakerLane.pendingChunks.isEmpty
                    if laneEnded {
                        state.speakerLane.turnActive = false
                        state.speakerLane.rampSamplesApplied = 0
                        state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                    }
                }
                let speakerActive = state.speakerLane.activeBuffers > 0 || !state.speakerLane.pendingChunks.isEmpty
                let earbudActive = state.earbudLane.activeBuffers > 0 || !state.earbudLane.pendingChunks.isEmpty
                return (laneEnded, speakerActive || earbudActive, speakerActive, state.config.hardwareTailMs)
            }
            if laneEnded {
                self.onPlaybackStateChanged?(
                    PlaybackStateEvent(
                        isPlaying: anyPlaying,
                        isSpeakerAudible: speakerStillPlaying,
                        remainingMs: 0,
                        hardwareTailMs: tailMs
                    )
                )
            }
        }
    }

    private func flushLivePlaybackOnQueue() {
        speakerFlushWorkItem?.cancel()
        speakerFlushWorkItem = nil
        earbudFlushWorkItem?.cancel()
        earbudFlushWorkItem = nil
        speakerPlayerNode?.stop()
        earbudPlayerNode?.stop()

        let nowMs = Date().timeIntervalSince1970 * 1000
        let (wasPlaying, tailMs) = stateLock.withLockUnchecked { state -> (Bool, Int) in
            let speakerWasActive = state.speakerLane.activeBuffers > 0 || state.speakerLane.turnActive
            let earbudWasActive = state.earbudLane.activeBuffers > 0 || state.earbudLane.turnActive
            state.speakerLane = PlaybackLaneState()
            state.earbudLane = PlaybackLaneState()
            if speakerWasActive {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            }
            return (speakerWasActive || earbudWasActive, state.config.hardwareTailMs)
        }
        if wasPlaying {
            onPlaybackStateChanged?(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: tailMs
                )
            )
        }
    }

    // MARK: - In-Memory WAV Replay + AVAudioUnitTimePitch Slow Mode

    private func playWavDataOnQueue(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        onComplete: (@Sendable () -> Void)?
    ) {
        do {
            let eng = try ensureEnginePreparedOnQueue()
            guard let node = replayPlayerNode,
                  let pitchNode = replayTimePitchNode,
                  let targetFormat = livePlaybackFormat else {
                onComplete?()
                return
            }
            node.stop()

            let clampedRate = max(0.5, min(2.0, playbackRate))
            pitchNode.rate = clampedRate
            pitchNode.pitch = 0

            let splitActive = stateLock.withLockUnchecked {
                $0.config.dualRouteSplitActive && $0.config.dualRouteTopology.supportsIndependentSplit
            }
            if splitActive {
                switch bus {
                case .speakerOnly: node.pan = -1.0
                case .earbudsOnly: node.pan = 1.0
                case .defaultBus: node.pan = 0.0
                }
            } else {
                node.pan = 0.0
            }

            let sourceBuffer: AVAudioPCMBuffer
            if let decoded = PCMCodec.decodeWavToFloat32PCM(wavData),
               let srcFormat = AVAudioFormat(
                   commonFormat: .pcmFormatFloat32,
                   sampleRate: decoded.sampleRate,
                   channels: AVAudioChannelCount(max(1, decoded.channels)),
                   interleaved: false
               ),
               let buf = AVAudioPCMBuffer(
                   pcmFormat: srcFormat,
                   frameCapacity: AVAudioFrameCount(decoded.samples.count / max(1, decoded.channels))
               ) {
                let frameLen = decoded.samples.count / max(1, decoded.channels)
                buf.frameLength = AVAudioFrameCount(frameLen)
                if decoded.channels == 1, let ch0 = buf.floatChannelData?[0] {
                    decoded.samples.withUnsafeBufferPointer { srcPtr in
                        if let base = srcPtr.baseAddress {
                            ch0.update(from: base, count: frameLen)
                        }
                    }
                } else {
                    for ch in 0..<decoded.channels {
                        if let chPtr = buf.floatChannelData?[ch] {
                            for f in 0..<frameLen {
                                chPtr[f] = decoded.samples[f * decoded.channels + ch]
                            }
                        }
                    }
                }
                sourceBuffer = buf
            } else {
                // Fallback to AVAudioFile only for non-PCM containers (e.g., MP3/AAC)
                let tempURL = FileManager.default.temporaryDirectory
                    .appendingPathComponent("khuu-replay-\(UUID().uuidString).audio")
                defer { try? FileManager.default.removeItem(at: tempURL) }
                try wavData.write(to: tempURL, options: [.atomic])
                let file = try AVAudioFile(forReading: tempURL)
                let frameCount = AVAudioFrameCount(file.length)
                guard frameCount > 0,
                      let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frameCount) else {
                    onComplete?()
                    return
                }
                try file.read(into: buf)
                sourceBuffer = buf
            }

            let playbackBuffer: AVAudioPCMBuffer
            if sourceBuffer.format.sampleRate == targetFormat.sampleRate &&
                sourceBuffer.format.channelCount == targetFormat.channelCount &&
                sourceBuffer.format.commonFormat == targetFormat.commonFormat {
                playbackBuffer = sourceBuffer
            } else {
                guard let converter = AVAudioConverter(from: sourceBuffer.format, to: targetFormat) else {
                    onComplete?()
                    return
                }
                let ratio = targetFormat.sampleRate / max(1.0, sourceBuffer.format.sampleRate)
                let outCap = AVAudioFrameCount(max(64, Int(ceil(Double(sourceBuffer.frameLength) * ratio)) + 64))
                guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCap) else {
                    onComplete?()
                    return
                }
                let supplied = OSAllocatedUnfairLock(initialState: false)
                var err: NSError?
                converter.convert(to: converted, error: &err) { _, outStatus in
                    let already = supplied.withLock { flag -> Bool in
                        if flag { return true }
                        flag = true
                        return false
                    }
                    if already {
                        outStatus.pointee = .endOfStream
                        return nil
                    }
                    outStatus.pointee = .haveData
                    return sourceBuffer
                }
                if err != nil || converted.frameLength == 0 {
                    onComplete?()
                    return
                }
                playbackBuffer = converted
            }

            if !eng.isRunning {
                try eng.start()
            }

            stateLock.withLockUnchecked { $0.isExternalPlaying = true }
            node.play()
            node.scheduleBuffer(playbackBuffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                let nowMs = Date().timeIntervalSince1970 * 1000
                self?.stateLock.withLockUnchecked { state in
                    state.isExternalPlaying = false
                    state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                }
                onComplete?()
            }
        } catch {
            stateLock.withLockUnchecked { $0.isExternalPlaying = false }
            onEngineError?("Replay failed: \(error.localizedDescription)")
            onComplete?()
        }
    }

    private func stopReplayOnQueue() {
        replayPlayerNode?.stop()
        let nowMs = Date().timeIntervalSince1970 * 1000
        stateLock.withLockUnchecked { state in
            if state.isExternalPlaying {
                state.isExternalPlaying = false
                state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            }
        }
    }
}
