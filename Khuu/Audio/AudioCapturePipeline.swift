import AVFAudio
import AudioToolbox
import Foundation
import KhuuCore
import os

enum AudioFormatSupport {
    static func formatsMatch(_ a: AVAudioFormat, _ b: AVAudioFormat) -> Bool {
        a.sampleRate == b.sampleRate
            && a.channelCount == b.channelCount
            && a.commonFormat == b.commonFormat
            && a.isInterleaved == b.isInterleaved
    }
}

private struct SendableCaptureBox<T>: @unchecked Sendable {
    let value: T
}

/// Capture-specific engine work: `AVAudioInputNode` tap installation (ObjC-exception wrapped),
/// real-time-safe buffer copy + recycling pool, serial DSP resampling/high-pass preparation,
/// and non-blocking handoff to the DSP queue. Cross-domain capture flags/generation remain in
/// the shared `AudioEngineStateStore` so ownership handoffs stay atomic with playback/echo state.
final class AudioCapturePipeline: @unchecked Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "AudioCapturePipeline")
    private static let maxDspInFlight = 12

    private struct TapBufferPoolFormatKey: Hashable {
        let sampleRate: Double
        let channelCount: UInt32
        let commonFormatRawValue: UInt
        let isInterleaved: Bool

        init(format: AVAudioFormat) {
            self.sampleRate = format.sampleRate
            self.channelCount = format.channelCount
            self.commonFormatRawValue = format.commonFormat.rawValue
            self.isInterleaved = format.isInterleaved
        }
    }

    private struct TapBufferPoolState {
        var pools: [TapBufferPoolFormatKey: [AVAudioPCMBuffer]] = [:]
        var pooledCount: Int = 0
    }

    private weak var host: LiveAudioEngine?
    private let stateStore: AudioEngineStateStore
    private let dspQueue: DispatchQueue
    private let telemetry: AudioTelemetryPublisher
    private let tapBufferPool = OSAllocatedUnfairLock(uncheckedState: TapBufferPoolState())

    // Owned exclusively by dspQueue
    private var captureConverter: AVAudioConverter?
    private var captureTargetFormat: AVAudioFormat?
    private var captureHighPassFilter = ButterworthHighPassFilter(cutoffHz: 65, sampleRate: 16_000)
    private var activeDspGeneration: UInt64 = 0
    private var silenceBase64Cache: [Int: String] = [:]
    private var continuousClosedGateSilenceMs: Double = 0
    private var isIdleSilencePaused: Bool = false

    init(
        stateStore: AudioEngineStateStore,
        dspQueue: DispatchQueue,
        telemetry: AudioTelemetryPublisher
    ) {
        self.stateStore = stateStore
        self.dspQueue = dspQueue
        self.telemetry = telemetry
    }

    func attachHost(_ host: LiveAudioEngine) {
        self.host = host
    }

    // MARK: - Tap Installation / Removal (ObjC exception protected)

    func installCaptureTap(
        on inputNode: AVAudioInputNode,
        hardwareFormat: AVAudioFormat,
        tapFrames: AVAudioFrameCount,
        poolCapacity: AVAudioFrameCount,
        generation: UInt64
    ) throws {
        prepareTapBufferPool(format: hardwareFormat, frameCapacity: poolCapacity)
        // Install with format: nil so a mid-call Bluetooth SCO sample-rate change never trips
        // AVAudioEngine's explicit-hwFormat tap assertion; the DSP queue rebuilds the converter lazily.
        try KhuuObjCException.perform {
            inputNode.installTap(onBus: 0, bufferSize: tapFrames, format: nil) { [weak self] buffer, _ in
                self?.handleInputTapBuffer(buffer, generation: generation)
            }
        }
    }

    func installMicModeProbeTap(on inputNode: AVAudioInputNode) throws {
        // Installed from non-MainActor AudioCapturePipeline so Swift 6 does not assert MainActor on CoreAudio's IO thread.
        try KhuuObjCException.perform {
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { _, _ in }
        }
    }

    func removeTap(from engine: AVAudioEngine?) {
        _ = try? KhuuObjCException.perform {
            engine?.inputNode.removeTap(onBus: 0)
        }
    }

    // MARK: - Tap Buffer Pool

    private func prepareTapBufferPool(format: AVAudioFormat, frameCapacity: AVAudioFrameCount) {
        let key = TapBufferPoolFormatKey(format: format)
        let buffers = (0..<Self.maxDspInFlight).compactMap { _ in
            AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCapacity)
        }
        tapBufferPool.withLockUnchecked { state in
            state.pools = [key: buffers]
            state.pooledCount = buffers.count
        }
    }

    private func acquireTapBuffer(for inputBuffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let key = TapBufferPoolFormatKey(format: inputBuffer.format)
        let requiredFrames = inputBuffer.frameLength
        return tapBufferPool.withLockUnchecked { state -> AVAudioPCMBuffer? in
            guard var buffers = state.pools[key],
                  let index = buffers.lastIndex(where: { $0.frameCapacity >= requiredFrames }) else {
                return nil
            }
            let buffer = buffers.remove(at: index)
            if buffers.isEmpty {
                state.pools.removeValue(forKey: key)
            } else {
                state.pools[key] = buffers
            }
            state.pooledCount = max(0, state.pooledCount - 1)
            return buffer
        }
    }

    private func recycleTapBuffer(_ buffer: AVAudioPCMBuffer) {
        let key = TapBufferPoolFormatKey(format: buffer.format)
        tapBufferPool.withLockUnchecked { state in
            guard state.pooledCount < Self.maxDspInFlight else { return }
            state.pools[key, default: []].append(buffer)
            state.pooledCount += 1
        }
    }

    func clearTapBufferPool() {
        tapBufferPool.withLockUnchecked { state in
            state.pools.removeAll(keepingCapacity: false)
            state.pooledCount = 0
        }
    }

    // MARK: - Real-Time Tap Callback + Serial DSP Handoff

    /// Runs on CoreAudio's real-time audio tap thread: bail out immediately if muted/stale,
    /// copy raw PCM bytes only, and offload all resampling/DSP/encoding/callbacks to `dspQueue`.
    private func handleInputTapBuffer(_ inputBuffer: AVAudioPCMBuffer, generation: UInt64) {
        guard inputBuffer.frameLength > 0 else { return }

        let accepted = stateStore.withLockUnchecked { state -> Bool in
            guard !state.isMuted,
                  state.isCapturing,
                  state.captureGeneration == generation else {
                return false
            }
            guard state.dspInFlight < Self.maxDspInFlight else {
                state.tapDropCount += 1
                return false
            }
            state.dspInFlight += 1
            return true
        }
        guard accepted else { return }

        // The format-keyed pool is the fast path: the tap's delivered format/size can differ from
        // the node's format sampled when the pool was prepared (VPIO renegotiation, advisory
        // bufferSize, route changes). Never drop audio on a mismatch — allocate a matching
        // buffer off-pool and recycle it into the format-keyed pool for subsequent callbacks.
        let pooled = acquireTapBuffer(for: inputBuffer)
        let copy: AVAudioPCMBuffer
        if let pooled {
            copy = pooled
        } else {
            stateStore.withLockUnchecked { $0.tapBufferPoolFallbackAllocationCount += 1 }
            guard let fresh = AVAudioPCMBuffer(
                pcmFormat: inputBuffer.format,
                frameCapacity: inputBuffer.frameLength
            ) else {
                stateStore.withLockUnchecked { $0.dspInFlight = max(0, $0.dspInFlight - 1) }
                return
            }
            copy = fresh
        }
        copy.frameLength = inputBuffer.frameLength
        let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputBuffer.audioBufferList))
        let dstList = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard srcList.count == dstList.count else {
            recycleTapBuffer(copy)
            stateStore.withLockUnchecked { $0.dspInFlight = max(0, $0.dspInFlight - 1) }
            return
        }
        for i in 0..<srcList.count {
            guard let srcData = srcList[i].mData, let dstData = dstList[i].mData else { continue }
            let srcBytes = Int(srcList[i].mDataByteSize)
            // Pooled buffers may carry mDataByteSize metadata from a previous (shorter) frame;
            // derive bytes-per-frame from the delivered source and bound by frameCapacity instead.
            let bytesPerFrame = srcBytes / max(1, Int(inputBuffer.frameLength))
            let dstCapacityBytes = Int(copy.frameCapacity) * max(1, bytesPerFrame)
            let byteCount = min(srcBytes, dstCapacityBytes)
            if byteCount > 0 {
                memcpy(dstData, srcData, byteCount)
                dstList[i].mDataByteSize = UInt32(byteCount)
            }
        }

        let box = SendableCaptureBox(value: copy)
        dspQueue.async { [weak self] in
            guard let self else { return }
            defer {
                self.stateStore.withLockUnchecked { $0.dspInFlight = max(0, $0.dspInFlight - 1) }
                self.recycleTapBuffer(box.value)
            }
            self.processCopiedInputBufferOnDspQueue(box.value, generation: generation)
        }
    }

    /// Builds an `AVAudioConverter` that maps any multichannel voice-processing input down to
    /// the single processed-voice channel. Without an explicit channel map, VPIO's discrete
    /// multichannel layout can convert to silence without reporting an error.
    static func makeAudioConverter(from inputFormat: AVAudioFormat, to outputFormat: AVAudioFormat) -> AVAudioConverter? {
        guard let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else { return nil }
        if inputFormat.channelCount > 1, outputFormat.channelCount == 1 {
            converter.channelMap = [0]
        }
        return converter
    }

    // MARK: - DSP Queue Configuration

    func scheduleCaptureDspConfiguration(
        generation: UInt64,
        converter: AVAudioConverter,
        targetFormat: AVAudioFormat,
        cutoffHz: Double,
        targetRate: Double
    ) {
        let converterBox = SendableCaptureBox(value: converter)
        let targetFormatBox = SendableCaptureBox(value: targetFormat)
        dspQueue.async { [weak self] in
            guard let self else { return }
            self.activeDspGeneration = generation
            self.captureConverter = converterBox.value
            self.captureTargetFormat = targetFormatBox.value
            self.captureHighPassFilter.configure(cutoffHz: cutoffHz, sampleRate: targetRate)
            self.captureHighPassFilter.reset()
            self.telemetry.resetThrottle()
            self.continuousClosedGateSilenceMs = 0
            self.isIdleSilencePaused = false
        }
    }

    func updateHighPassCutoffOnDspQueue(cutoffHz: Double, sampleRate: Double) {
        dspQueue.async { [weak self] in
            self?.captureHighPassFilter.configure(cutoffHz: cutoffHz, sampleRate: sampleRate)
        }
    }

    func resetHighPassOnDspQueue() {
        dspQueue.async { [weak self] in
            self?.captureHighPassFilter.reset()
        }
    }

    func scheduleDspResetAfterStop(nextGeneration: UInt64) {
        dspQueue.async { [weak self] in
            guard let self else { return }
            self.continuousClosedGateSilenceMs = 0
            self.isIdleSilencePaused = false
            guard self.activeDspGeneration < nextGeneration else { return }
            self.captureConverter = nil
            self.captureTargetFormat = nil
        }
    }

    func discardDspConverterOnDspQueue() {
        captureConverter = nil
        captureTargetFormat = nil
    }

    func scheduleIdlePauseResetOnDspQueue() {
        dspQueue.async { [weak self] in
            self?.continuousClosedGateSilenceMs = 0
            self?.isIdleSilencePaused = false
        }
    }

    func resetIdleSilencePauseOnDspQueue() {
        continuousClosedGateSilenceMs = 0
        isIdleSilencePaused = false
    }

    /// DSP-queue-only read of whether idle silence pause is suppressing upstream frames.
    var isIdleSilencePausedOnDspQueue: Bool { isIdleSilencePaused }

    /// Advances the closed-gate idle-silence pause state machine on `dspQueue`.
    /// Returns `true` when redundant zero-PCM frames should be suppressed.
    func updateIdleSilencePauseOnDspQueue(
        gateOpen: Bool,
        modelOrPlaybackActive: Bool,
        config: AudioCaptureConfig
    ) -> Bool {
        if gateOpen || modelOrPlaybackActive {
            continuousClosedGateSilenceMs = 0
            isIdleSilencePaused = false
        }
        let idlePauseEligible = config.turnMode == "auto"
            && config.isSonioxIdlePauseEligible
            && config.idleSilencePauseMs > 0
        if !gateOpen && !modelOrPlaybackActive {
            if idlePauseEligible {
                continuousClosedGateSilenceMs += 20
                if continuousClosedGateSilenceMs >= config.idleSilencePauseMs {
                    isIdleSilencePaused = true
                }
            } else {
                continuousClosedGateSilenceMs = 0
                isIdleSilencePaused = false
            }
        }
        return isIdleSilencePaused
    }

    func cachedSilenceBase64OnDspQueue(sampleCount: Int) -> String {
        if let cached = silenceBase64Cache[sampleCount] {
            return cached
        }
        let generated = PCMCodec.silenceBase64(sampleCount: sampleCount)
        if silenceBase64Cache.count > 8 {
            silenceBase64Cache.removeAll(keepingCapacity: true)
        }
        silenceBase64Cache[sampleCount] = generated
        return generated
    }

    private func processCopiedInputBufferOnDspQueue(_ inputBuffer: AVAudioPCMBuffer, generation: UInt64) {
        guard generation == activeDspGeneration,
              let targetFormat = captureTargetFormat else {
            return
        }
        let converter: AVAudioConverter
        if let existing = captureConverter, AudioFormatSupport.formatsMatch(inputBuffer.format, existing.inputFormat) {
            converter = existing
        } else if let rebuilt = Self.makeAudioConverter(from: inputBuffer.format, to: targetFormat) {
            // Rebuild lazily when Bluetooth SCO / route changes alter the hardware rate mid-call.
            captureConverter = rebuilt
            converter = rebuilt
            Self.logger.info("Capture converter rebuilt for input format \(inputBuffer.format.sampleRate, privacy: .public) Hz / \(inputBuffer.format.channelCount, privacy: .public) ch")
        } else {
            return
        }

        let stillActive = stateStore.withLockUnchecked { state in
            !state.isMuted && state.isCapturing && state.captureGeneration == generation
        }
        guard stillActive else { return }

        let ratio = targetFormat.sampleRate / max(1.0, inputBuffer.format.sampleRate)
        let capacity = AVAudioFrameCount(max(64, Int(ceil(Double(inputBuffer.frameLength) * ratio)) + 32))
        guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }

        let supplied = OSAllocatedUnfairLock(initialState: false)
        let inputBox = AudioBufferTransferBox(inputBuffer)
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
            return inputBox.buffer
        }

        guard status != .error, convertError == nil, outputBuffer.frameLength > 0,
              let channelPtr = outputBuffer.floatChannelData?[0] else { return }

        let count = Int(outputBuffer.frameLength)
        var samples = Array(UnsafeBufferPointer(start: channelPtr, count: count))
        // High-pass filtering runs on dspQueue outside stateLock; only the small append is locked.
        captureHighPassFilter.processInPlace(&samples)
        let (shouldProceed, soundAnalysisOn) = stateStore.withLockUnchecked { state -> (Bool, Bool) in
            guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else {
                return (false, false)
            }
            state.pendingCaptureSamples.append(contentsOf: samples)
            // Cap the FIFO at 1 second of samples so a transient DSP stall can never
            // introduce permanent capture latency; drop the oldest excess frames.
            let sampleRate = state.captureSampleRate > 0 ? state.captureSampleRate : 16_000
            let maxBuffered = max(1, sampleRate)
            if state.pendingCaptureSamples.count > maxBuffered {
                let overflow = state.pendingCaptureSamples.count - maxBuffered
                state.pendingCaptureSamples.removeFirst(overflow)
            }
            return (true, state.config.ambientSoundAnalysisEnabled)
        }
        guard shouldProceed else { return }

        if soundAnalysisOn {
            telemetry.submitAmbientBuffer(outputBuffer)
        }

        host?.processQueuedCaptureFramesOnDspQueue(generation: generation)
    }
}
