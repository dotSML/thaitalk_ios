import AVFAudio
import Foundation
import os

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
    public let levelNormalized: Double
}

public struct PlaybackStateEvent: Sendable {
    public let isPlaying: Bool
    public let remainingMs: Int
    public let hardwareTailMs: Int
}

public struct AudioCaptureConfig: Sendable {
    public var turnMode: String = "auto" // "auto" or "manual"
    public var fullDuplex: Bool = false
    public var voiceOutputMuted: Bool = false
    public var whisperSafe: Bool = true
    public var aecConfirmedOn: Bool = true
    public var highPassCutoffHz: Double = 65.0
    public var outputBusGain: Double = 1.1
    public var ttsOnsetRampMs: Double = 200.0
    public var playbackFirstBurstCushionMs: Double = 110.0
    public var speechGateConfig: LiveSpeechGateConfig = LiveSpeechGateConfig()
    public var echoShieldConfig: AdaptiveEchoShieldConfig = AdaptiveEchoShieldConfig()
    public var narrowbandMode: Bool = false
    public var hardwareTailMs: Int = 120

    public init() {}
}

/// Single shared `AVAudioEngine` combining VPIO hardware AEC capture and streaming 24 kHz + WAV playback.
public final class LiveAudioEngine: @unchecked Sendable {
    private struct EngineState {
        var config = AudioCaptureConfig()
        var isRunning = false
        var isCapturing = false
        var isMuted = false
        var noiseFloor: Double = 0.005
        var modelResponding = false
        var modelRespondingAtMs: Double = 0
        var activeLiveBuffers = 0
        var isExternalPlaying = false
        var playbackEndedAtMs: Double = 0
        var externalPlaybackEndedAtMs: Double = 0
        var forcedHoldUntilMs: Double = 0
        var captureSampleRate: Int = 16_000
        var pendingCaptureSamples: [Float] = []
        var manualCapturePCM = Data()
        var pendingPlaybackChunks: [Data] = []
        var pendingPlaybackSamples: Int = 0
        var playbackTurnActive = false
        var playbackRampSamplesApplied = 0
        var playbackUnderruns = 0
        var highPassFilter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
    }

    private let stateLock = OSAllocatedUnfairLock(uncheckedState: EngineState())
    private let audioQueue = DispatchQueue(label: "ee.personal.khuu.audio-engine", qos: .userInteractive)
    private let speechGate = LiveSpeechGate()
    private let echoShield = AdaptiveEchoShield()

    private var engine: AVAudioEngine?
    private var livePlayerNode: AVAudioPlayerNode?
    private var replayPlayerNode: AVAudioPlayerNode?
    private var captureConverter: AVAudioConverter?
    private var captureTargetFormat: AVAudioFormat?
    private var livePlaybackFormat: AVAudioFormat?
    private var cushionFlushWorkItem: DispatchWorkItem?

    public var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
    public var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    public var onEngineError: (@Sendable (String) -> Void)?

    public init() {}

    public func updateConfig(_ config: AudioCaptureConfig) {
        stateLock.withLockUnchecked { state in
            let cutoffChanged = abs(state.config.highPassCutoffHz - config.highPassCutoffHz) > 0.1
            state.config = config
            if cutoffChanged {
                state.highPassFilter.configure(
                    cutoffHz: config.highPassCutoffHz,
                    sampleRate: Double(state.captureSampleRate)
                )
            }
        }
        speechGate.updateConfig(config.speechGateConfig)
        echoShield.updateConfig(config.echoShieldConfig)
        audioQueue.async { [weak self] in
            guard let self, let engine = self.engine else { return }
            engine.mainMixerNode.outputVolume = Float(max(0.2, min(1.5, config.outputBusGain)))
        }
    }

    public func setMuted(_ muted: Bool) {
        stateLock.withLockUnchecked { $0.isMuted = muted }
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

    /// Starts the shared `AVAudioEngine` with VPIO hardware AEC and begins microphone capture.
    public func startCapture(clearManualBuffer: Bool = true) {
        audioQueue.async { [weak self] in
            self?.startCaptureOnQueue(clearManualBuffer: clearManualBuffer)
        }
    }

    /// Stops microphone capture tap while keeping playback capable (or tears down cleanly).
    public func stopCapture() {
        audioQueue.async { [weak self] in
            self?.stopCaptureOnQueue()
        }
    }

    /// Stops the entire engine (capture + playback).
    public func stopAll() {
        audioQueue.async { [weak self] in
            self?.stopAllOnQueue()
        }
    }

    /// Enqueues a 24 kHz Int16 mono PCM base64 chunk from `/ws/live-translate` onto the shared VPIO playback bus.
    public func enqueueLivePCM24k(base64: String) {
        guard let raw = Data(base64Encoded: base64), raw.count >= 2 else { return }
        audioQueue.async { [weak self] in
            self?.enqueueLivePCM24kOnQueue(raw)
        }
    }

    /// Flushes in-flight live streaming playback immediately (barge-in / mute / turn cancel).
    public func flushLivePlayback() {
        audioQueue.async { [weak self] in
            self?.flushLivePlaybackOnQueue()
        }
    }

    /// Plays a one-shot WAV buffer (replay / slow TTS / Walkie message) through the shared engine.
    public func playWavData(_ wavData: Data, onComplete: (@Sendable () -> Void)? = nil) {
        audioQueue.async { [weak self] in
            self?.playWavDataOnQueue(wavData, onComplete: onComplete)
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
        let aecEnabled = stateLock.withLockUnchecked { $0.config.aecConfirmedOn }
        if aecEnabled {
            do {
                try inputNode.setVoiceProcessingEnabled(true)
            } catch {
                // Simulator or non-VPIO route may decline VPIO; continue without crashing.
                stateLock.withLockUnchecked { $0.config.aecConfirmedOn = false }
            }
        }

        let liveNode = AVAudioPlayerNode()
        let replayNode = AVAudioPlayerNode()
        newEngine.attach(liveNode)
        newEngine.attach(replayNode)

        guard let liveFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 24_000,
            channels: 1,
            interleaved: false
        ) else {
            throw NSError(domain: "KhuuAudio", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to build 24 kHz format"])
        }

        let mainMixer = newEngine.mainMixerNode
        newEngine.connect(liveNode, to: mainMixer, format: liveFormat)
        newEngine.connect(replayNode, to: mainMixer, format: liveFormat)

        let gain = stateLock.withLockUnchecked { $0.config.outputBusGain }
        mainMixer.outputVolume = Float(max(0.2, min(1.5, gain)))

        newEngine.prepare()
        try newEngine.start()

        engine = newEngine
        livePlayerNode = liveNode
        replayPlayerNode = replayNode
        livePlaybackFormat = liveFormat
        stateLock.withLockUnchecked { $0.isRunning = true }
        return newEngine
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

            stateLock.withLockUnchecked { state in
                state.isCapturing = true
                state.captureSampleRate = Int(targetRate)
                state.pendingCaptureSamples.removeAll(keepingCapacity: true)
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

    private func stopCaptureOnQueue() {
        engine?.inputNode.removeTap(onBus: 0)
        stateLock.withLockUnchecked { state in
            state.isCapturing = false
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
        }
    }

    private func stopAllOnQueue() {
        cushionFlushWorkItem?.cancel()
        cushionFlushWorkItem = nil
        engine?.inputNode.removeTap(onBus: 0)
        livePlayerNode?.stop()
        replayPlayerNode?.stop()
        engine?.stop()
        engine = nil
        livePlayerNode = nil
        replayPlayerNode = nil
        captureConverter = nil
        captureTargetFormat = nil
        stateLock.withLockUnchecked { state in
            state.isRunning = false
            state.isCapturing = false
            state.activeLiveBuffers = 0
            state.isExternalPlaying = false
            state.pendingCaptureSamples.removeAll(keepingCapacity: false)
            state.pendingPlaybackChunks.removeAll(keepingCapacity: false)
            state.pendingPlaybackSamples = 0
            state.playbackTurnActive = false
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
        let isMuted = stateLock.withLockUnchecked { state -> Bool in
            if state.isMuted { return true }
            state.highPassFilter.processInPlace(&samples)
            state.pendingCaptureSamples.append(contentsOf: samples)
            return false
        }
        if isMuted { return }

        processQueuedCaptureFrames()
    }

    private func processQueuedCaptureFrames() {
        while true {
            let extracted: ([Float], Int, AudioCaptureConfig, Double, Bool, Double, Int, Bool, Double, Double, Double)? =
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
                        state.activeLiveBuffers,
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
                activeLiveBuffers,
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

            let updatedFloor = stateLock.withLockUnchecked { state -> Double in
                if frameRms < state.noiseFloor * 1.8 {
                    state.noiseFloor = max(0.0004, min(0.06, state.noiseFloor * 0.96 + frameRms * 0.04))
                } else {
                    state.noiseFloor = max(0.0004, min(0.06, state.noiseFloor * 0.996 + frameRms * 0.004))
                }
                if config.turnMode == "manual", let rawPcm = Data(base64Encoded: encoded.base64) {
                    let maxBytes = sampleRate * 2 * 60
                    if state.manualCapturePCM.count + rawPcm.count <= maxBytes {
                        state.manualCapturePCM.append(rawPcm)
                    }
                }
                return state.noiseFloor
            }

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
                        levelNormalized: levelNorm
                    )
                )
                continue
            }

            let shieldDecision = echoShield.evaluate(
                EchoShieldInput(
                    nowMs: nowMs,
                    turnMode: config.turnMode,
                    voiceOutputMuted: config.voiceOutputMuted,
                    modelResponding: modelResponding,
                    modelRespondingAtMs: modelRespondingAtMs,
                    activeLiveSourcesCount: activeLiveBuffers,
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
                        levelNormalized: 0
                    )
                )
                continue
            }

            let playbackActiveNow = activeLiveBuffers > 0 || isExternalPlaying
            let gateResult = speechGate.evaluateFrame(
                SpeechGateFrameInput(
                    pcmBase64: encoded.base64,
                    silenceBase64: silence,
                    samplesLength: frame.count,
                    frameRms: frameRms,
                    noiseFloor: updatedFloor,
                    isProcessorSpeech: false,
                    isRejectedNoise: false,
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
                    levelNormalized: gateResult.gateOpen ? levelNorm : levelNorm * 0.25
                )
            )
        }
    }

    // MARK: - Live 24 kHz Streaming Playback

    private func enqueueLivePCM24kOnQueue(_ rawPCM16: Data) {
        do {
            _ = try ensureEnginePreparedOnQueue()
        } catch {
            onEngineError?("Playback engine error: \(error.localizedDescription)")
            return
        }

        let samplesAdded = rawPCM16.count / 2
        let (shouldFlushNow, cushionMs) = stateLock.withLockUnchecked { state -> (Bool, Double) in
            state.pendingPlaybackChunks.append(rawPCM16)
            state.pendingPlaybackSamples += samplesAdded
            if state.playbackTurnActive {
                return (true, state.config.playbackFirstBurstCushionMs)
            }
            let minSamples = Int(round((state.config.playbackFirstBurstCushionMs / 1000.0) * 24_000.0))
            return (state.pendingPlaybackSamples >= max(480, minSamples), state.config.playbackFirstBurstCushionMs)
        }

        if shouldFlushNow {
            cushionFlushWorkItem?.cancel()
            cushionFlushWorkItem = nil
            schedulePendingPlaybackBuffersOnQueue()
        } else if cushionFlushWorkItem == nil {
            let item = DispatchWorkItem { [weak self] in
                self?.cushionFlushWorkItem = nil
                self?.schedulePendingPlaybackBuffersOnQueue()
            }
            cushionFlushWorkItem = item
            audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(max(60, cushionMs))), execute: item)
        }
    }

    private func schedulePendingPlaybackBuffersOnQueue() {
        guard let player = livePlayerNode, let format = livePlaybackFormat else { return }

        let (chunks, rampTotalSamples, appliedRampBefore, wasAlreadyActive, hwTailMs) =
            stateLock.withLockUnchecked { state -> ([Data], Int, Int, Bool, Int) in
                let list = state.pendingPlaybackChunks
                state.pendingPlaybackChunks.removeAll(keepingCapacity: true)
                state.pendingPlaybackSamples = 0
                let wasActive = state.playbackTurnActive
                state.playbackTurnActive = true
                let rampTotal = Int(round((state.config.ttsOnsetRampMs / 1000.0) * 24_000.0))
                let applied = state.playbackRampSamplesApplied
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
                    // Gentle soft limiter to avoid speaker distortion at high gain
                    outPtr[outIndex] = tanh(sample * 0.95)
                    outIndex += 1
                }
            }
        }

        let activeCountAfter = stateLock.withLockUnchecked { state -> Int in
            state.playbackRampSamplesApplied = rampApplied
            state.activeLiveBuffers += 1
            return state.activeLiveBuffers
        }

        if !wasAlreadyActive {
            onPlaybackStateChanged?(
                PlaybackStateEvent(
                    isPlaying: true,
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
            let (ended, tailMs) = self.stateLock.withLockUnchecked { state -> (Bool, Int) in
                state.activeLiveBuffers = max(0, state.activeLiveBuffers - 1)
                if state.activeLiveBuffers == 0 && state.pendingPlaybackChunks.isEmpty {
                    state.playbackTurnActive = false
                    state.playbackRampSamplesApplied = 0
                    state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                    return (true, state.config.hardwareTailMs)
                }
                return (false, state.config.hardwareTailMs)
            }
            if ended {
                self.onPlaybackStateChanged?(
                    PlaybackStateEvent(isPlaying: false, remainingMs: 0, hardwareTailMs: tailMs)
                )
            }
        }

        _ = activeCountAfter
    }

    private func flushLivePlaybackOnQueue() {
        cushionFlushWorkItem?.cancel()
        cushionFlushWorkItem = nil
        livePlayerNode?.stop()
        let nowMs = Date().timeIntervalSince1970 * 1000
        let (wasPlaying, tailMs) = stateLock.withLockUnchecked { state -> (Bool, Int) in
            let active = state.activeLiveBuffers > 0 || state.playbackTurnActive
            state.activeLiveBuffers = 0
            state.pendingPlaybackChunks.removeAll(keepingCapacity: false)
            state.pendingPlaybackSamples = 0
            state.playbackTurnActive = false
            state.playbackRampSamplesApplied = 0
            if active {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            }
            return (active, state.config.hardwareTailMs)
        }
        if wasPlaying {
            onPlaybackStateChanged?(PlaybackStateEvent(isPlaying: false, remainingMs: 0, hardwareTailMs: tailMs))
        }
    }

    // MARK: - One-Shot WAV Replay

    private func playWavDataOnQueue(_ wavData: Data, onComplete: (@Sendable () -> Void)?) {
        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-replay-\(UUID().uuidString).wav")
        defer { try? FileManager.default.removeItem(at: tempURL) }

        do {
            let eng = try ensureEnginePreparedOnQueue()
            guard let node = replayPlayerNode, let targetFormat = livePlaybackFormat else {
                onComplete?()
                return
            }
            node.stop()

            try wavData.write(to: tempURL, options: [.atomic])
            let file = try AVAudioFile(forReading: tempURL)
            let frameCount = AVAudioFrameCount(file.length)
            guard frameCount > 0,
                  let sourceBuffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frameCount) else {
                onComplete?()
                return
            }
            try file.read(into: sourceBuffer)

            let playbackBuffer: AVAudioPCMBuffer
            if file.processingFormat.sampleRate == targetFormat.sampleRate &&
                file.processingFormat.channelCount == targetFormat.channelCount &&
                file.processingFormat.commonFormat == targetFormat.commonFormat {
                playbackBuffer = sourceBuffer
            } else {
                guard let converter = AVAudioConverter(from: file.processingFormat, to: targetFormat) else {
                    onComplete?()
                    return
                }
                let ratio = targetFormat.sampleRate / max(1.0, file.processingFormat.sampleRate)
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
