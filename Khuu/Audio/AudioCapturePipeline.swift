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
            && a.channelLayout == b.channelLayout
    }
}

private struct SendableCaptureBox<T>: @unchecked Sendable {
    let value: T
}

/// Fixed-capacity capture sample FIFO with O(1) append/pop and no steady-state heap
/// allocations. Oldest samples are dropped to enforce `maxBuffered` without O(N) shifts.
struct AudioCaptureRingBuffer: Sendable {
    private var storage: [Float] = []
    private var readIndex: Int = 0
    private var storedCount: Int = 0
    /// Cumulative samples dropped because appends overflowed `maxBuffered`.
    private(set) var captureFifoDroppedSamples: Int = 0

    var count: Int { storedCount }
    var isEmpty: Bool { storedCount == 0 }
    private var capacity: Int { storage.count }

    mutating func append(_ samples: [Float], maxBuffered: Int) {
        samples.withUnsafeBufferPointer { append($0, maxBuffered: maxBuffered) }
    }

    mutating func append(_ samples: UnsafeBufferPointer<Float>, maxBuffered: Int) {
        let limit = max(1, maxBuffered)
        guard let sourceBase = samples.baseAddress, !samples.isEmpty else { return }
        ensureCapacity(limit)

        let keptCount = min(samples.count, limit)
        if samples.count > keptCount {
            captureFifoDroppedSamples += samples.count - keptCount
        }
        let source = sourceBase.advanced(by: samples.count - keptCount)
        let combined = storedCount + keptCount
        if combined > limit {
            let drop = combined - limit
            readIndex = (readIndex + drop) % capacity
            storedCount -= drop
            captureFifoDroppedSamples += drop
        }
        let writeIndex = (readIndex + storedCount) % capacity
        let firstChunk = min(keptCount, capacity - writeIndex)
        storage.withUnsafeMutableBufferPointer { dst in
            guard let dstBase = dst.baseAddress else { return }
            dstBase.advanced(by: writeIndex).update(from: source, count: firstChunk)
            let secondChunk = keptCount - firstChunk
            if secondChunk > 0 {
                dstBase.update(from: source.advanced(by: firstChunk), count: secondChunk)
            }
        }
        storedCount += keptCount
    }

    mutating func popFirst(_ requestedCount: Int, into destination: inout [Float]) -> Bool {
        guard requestedCount > 0, storedCount >= requestedCount, capacity > 0 else { return false }
        destination.removeAll(keepingCapacity: true)
        if destination.capacity < requestedCount {
            destination.reserveCapacity(requestedCount)
        }
        let firstChunk = min(requestedCount, capacity - readIndex)
        let secondChunk = requestedCount - firstChunk
        storage.withUnsafeBufferPointer { src in
            guard let srcBase = src.baseAddress else { return }
            destination.append(contentsOf: UnsafeBufferPointer(
                start: srcBase.advanced(by: readIndex),
                count: firstChunk
            ))
            if secondChunk > 0 {
                destination.append(contentsOf: UnsafeBufferPointer(start: srcBase, count: secondChunk))
            }
        }
        readIndex = (readIndex + requestedCount) % capacity
        storedCount -= requestedCount
        if storedCount == 0 { readIndex = 0 }
        return true
    }

    mutating func removeAll(keepingCapacity: Bool = true) {
        readIndex = 0
        storedCount = 0
        if !keepingCapacity {
            storage.removeAll(keepingCapacity: false)
        }
    }

    private mutating func ensureCapacity(_ limit: Int) {
        guard capacity < limit else { return }
        var newStorage = [Float](repeating: 0, count: limit)
        if storedCount > 0 {
            let firstChunk = min(storedCount, capacity - readIndex)
            let secondChunk = storedCount - firstChunk
            newStorage.withUnsafeMutableBufferPointer { dst in
                guard let dstBase = dst.baseAddress else { return }
                storage.withUnsafeBufferPointer { src in
                    guard let srcBase = src.baseAddress else { return }
                    dstBase.update(from: srcBase.advanced(by: readIndex), count: firstChunk)
                    if secondChunk > 0 {
                        dstBase.advanced(by: firstChunk).update(from: srcBase, count: secondChunk)
                    }
                }
            }
        }
        storage = newStorage
        readIndex = 0
    }
}

/// Capture-specific engine work: `AVAudioInputNode` tap installation (ObjC-exception wrapped),
/// real-time-safe buffer copy + recycling pool, serial DSP resampling/high-pass preparation,
/// and non-blocking handoff to the DSP queue. Cross-domain capture flags/generation remain in
/// the shared `AudioEngineStateStore` so ownership handoffs stay atomic with playback/echo state.
final class AudioCapturePipeline: @unchecked Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "AudioCapturePipeline")
    private static let maxDspInFlight = 12
    private static let defaultCaptureSampleRate: Double = 16_000
    private static let fallbackCaptureSampleRate: Int = 16_000
    private static let micModeProbeTapFrames: AVAudioFrameCount = 1024
    private static let silenceBase64CacheLimit = 8
    private static let minimumConversionFrameCapacity = 64
    private static let conversionFrameHeadroom = 32
    private static let defaultFrameDurationMs: Double = 20

    private struct TapBufferPoolFormatKey: Hashable {
        let sampleRate: Double
        let channelCount: UInt32
        let commonFormatRawValue: UInt
        let isInterleaved: Bool
        let channelLayoutTag: AudioChannelLayoutTag

        init(format: AVAudioFormat) {
            self.sampleRate = format.sampleRate
            self.channelCount = format.channelCount
            self.commonFormatRawValue = format.commonFormat.rawValue
            self.isInterleaved = format.isInterleaved
            self.channelLayoutTag = format.channelLayout?.layoutTag ?? 0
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
    private(set) var consecutiveConvertFailures: Int = 0
    private var captureHighPassFilter = ButterworthHighPassFilter(
        cutoffHz: 65,
        sampleRate: AudioCapturePipeline.defaultCaptureSampleRate
    )
    var captureHighPassCascade = CascadedButterworthHighPassFilter(
        cutoffHz: 75.0,
        sampleRate: AudioCapturePipeline.defaultCaptureSampleRate,
        tabletopClamp: true
    )
    private var configuredHighPassCutoffHz: Double?
    private var configuredHighPassSampleRate: Double?
    private var activeDspGeneration: UInt64 = 0
    private var silenceBase64Cache: [Int: String] = [:]
    private var captureScratchSamples: [Float] = []
    private var continuousClosedGateSilenceMs: Double = 0
    private var isIdleSilencePaused: Bool = false
    private var lastGateStreamState: SpeechGateStreamState = .closedSilence

    // Tier 2 / T2.1-T2.4 capture DSP chain state, owned exclusively by dspQueue.
    var subFrameImpulseClamp = SubFrameImpulseClamp()
    var sileroFramer = StreamingVadFramer()
    var sileroModel: SileroVadModel?
    var sileroLoadedComputeUnits: SileroComputeUnitsMode?
    var sileroLoadAttempted: Bool = false
    private var sileroAttemptedComputeUnits: SileroComputeUnitsMode?
    private var sileroFramerComputeUnits: SileroComputeUnitsMode?
    var upwardLeveler = TurnAwareUpwardLeveler()
    var levelerObservationHistory: [LevelerFrameObservation] = []
    var twoTierBargeIn = TwoTierBargeInController()
    private var dspChainGeneration: UInt64 = 0
    private var hasInitializedDspChain: Bool = false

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

    private static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private func currentMonotonicNowMs() -> Double {
        if let now = host?.currentMonotonicNowMs(), now.isFinite {
            return now
        }
        return Self.monotonicNowMs()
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
            inputNode.installTap(onBus: 0, bufferSize: Self.micModeProbeTapFrames, format: nil) { _, _ in }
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
        let tapNowMs = currentMonotonicNowMs()

        let accepted = stateStore.withLockUnchecked { state -> Bool in
            guard !state.isMuted,
                  state.isCapturing,
                  state.captureGeneration == generation else {
                return false
            }
            state.lastCaptureTapAtMs = tapNowMs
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

    /// Downmixes non-VPIO multichannel `AURemoteIO` input (DualRoute `.multiRoute` exposes the
    /// built-in mic on channel 0 and the headset/AirPods mic on channels 1+). When the built-in
    /// speaker is active (`mutePrimarySpeakerMic`), channel 0 is muted so TTS speaker bleed does
    /// not echo into STT while the headset mic stays live; otherwise all channels are summed.
    /// Non-dualRoute multichannel input is averaged to mono.
    internal static func downmixNonVpioMultichannelBufferIfNeeded(
        _ inputBuffer: AVAudioPCMBuffer,
        dualRouteSplitActive: Bool,
        mutePrimarySpeakerMic: Bool
    ) -> AVAudioPCMBuffer {
        let format = inputBuffer.format
        let channelCount = Int(format.channelCount)
        guard channelCount >= 2,
              format.commonFormat == .pcmFormatFloat32 else {
            return inputBuffer
        }
        let frameCount = Int(inputBuffer.frameLength)
        guard format.sampleRate > 0,
              let monoFormat = AVAudioFormat(
                  commonFormat: .pcmFormatFloat32,
                  sampleRate: format.sampleRate,
                  channels: 1,
                  interleaved: false
              ),
              let monoBuffer = AVAudioPCMBuffer(
                  pcmFormat: monoFormat,
                  frameCapacity: inputBuffer.frameLength
              ),
              let monoData = monoBuffer.floatChannelData?[0] else {
            return inputBuffer
        }
        monoBuffer.frameLength = inputBuffer.frameLength
        guard frameCount > 0 else { return monoBuffer }

        let sumStartChannel = (dualRouteSplitActive && mutePrimarySpeakerMic) ? 1 : 0
        let scale: Float = dualRouteSplitActive ? 1.0 : (1.0 / Float(channelCount))
        if sumStartChannel >= channelCount {
            // Only the muted primary channel exists; emit silence instead of leaking it.
            for frame in 0..<frameCount {
                monoData[frame] = 0
            }
            return monoBuffer
        }

        if format.isInterleaved {
            let srcList = UnsafeMutableAudioBufferListPointer(
                UnsafeMutablePointer(mutating: inputBuffer.audioBufferList)
            )
            guard let rawBase = srcList.first?.mData else { return inputBuffer }
            let base = rawBase.assumingMemoryBound(to: Float.self)
            for frame in 0..<frameCount {
                var sum: Float = 0
                let frameBase = frame * channelCount
                for channel in sumStartChannel..<channelCount {
                    sum += base[frameBase + channel]
                }
                let scaled = sum * scale
                monoData[frame] = dualRouteSplitActive
                    ? max(-1.0, min(1.0, scaled))
                    : scaled
            }
        } else {
            guard let channels = inputBuffer.floatChannelData else { return inputBuffer }
            for frame in 0..<frameCount {
                var sum: Float = 0
                for channel in sumStartChannel..<channelCount {
                    sum += channels[channel][frame]
                }
                let scaled = sum * scale
                monoData[frame] = dualRouteSplitActive
                    ? max(-1.0, min(1.0, scaled))
                    : scaled
            }
        }
        return monoBuffer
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
            self.consecutiveConvertFailures = 0
            self.configureHighPassFiltersOnDspQueue(cutoffHz: cutoffHz, sampleRate: targetRate)
            self.captureHighPassFilter.reset()
            self.captureHighPassCascade.reset()
            self.resetDspChainStateOnDspQueue(generation: generation)
            let currentConfig = self.stateStore.withLockUnchecked { $0.config }
            self.prewarmSileroModelOnDspQueue(config: currentConfig)
            self.telemetry.resetThrottle()
            self.continuousClosedGateSilenceMs = 0
            self.isIdleSilencePaused = false
            self.lastGateStreamState = .closedSilence
        }
    }

    private func configureHighPassFiltersOnDspQueue(cutoffHz: Double, sampleRate: Double) {
        // Tabletop guard on both filter orders: disabling captureHpfOrder4 must never allow
        // an >= 100 Hz cutoff that strips Thai /b, d/ low-frequency cues.
        let tabletopBoundedCutoffHz: Double
        if cutoffHz.isFinite && cutoffHz > 0 {
            tabletopBoundedCutoffHz = min(
                cutoffHz,
                CascadedButterworthHighPassFilter.tabletopMaximumCutoffHz
            )
        } else {
            tabletopBoundedCutoffHz = cutoffHz
        }
        captureHighPassFilter.configure(cutoffHz: tabletopBoundedCutoffHz, sampleRate: sampleRate)
        captureHighPassCascade.configure(
            cutoffHz: tabletopBoundedCutoffHz,
            sampleRate: sampleRate,
            tabletopClamp: true
        )
        configuredHighPassCutoffHz = cutoffHz
        configuredHighPassSampleRate = sampleRate
    }

    func updateHighPassCutoffOnDspQueue(cutoffHz: Double, sampleRate: Double) {
        dspQueue.async { [weak self] in
            self?.configureHighPassFiltersOnDspQueue(cutoffHz: cutoffHz, sampleRate: sampleRate)
        }
    }

    func resetHighPassOnDspQueue() {
        dspQueue.async { [weak self] in
            self?.captureHighPassFilter.reset()
            self?.captureHighPassCascade.reset()
        }
    }

    /// Resets all stateful Tier 2 capture DSP chain components for a new capture generation.
    func resetDspChainStateOnDspQueue(generation: UInt64) {
        hasInitializedDspChain = true
        dspChainGeneration = generation
        subFrameImpulseClamp.reset()
        sileroFramer.reset(generation: generation)
        upwardLeveler.reset()
        levelerObservationHistory.removeAll(keepingCapacity: true)
        twoTierBargeIn.reset()
    }

    /// Resets the DSP chain only on an actual generation change (or first use).
    func ensureDspChainStateForGenerationOnDspQueue(_ generation: UInt64) {
        guard !hasInitializedDspChain || dspChainGeneration != generation else { return }
        resetDspChainStateOnDspQueue(generation: generation)
    }

    /// Ensures the bundled Silero CoreML model is loaded (or its one failed load attempt is
    /// recorded) on `dspQueue` before the first live tap frame arrives.
    func prewarmSileroModelOnDspQueue(config: AudioCaptureConfig) {
        _ = ensureSileroModelLoadedOnDspQueue(config: config)
    }

    private func ensureSileroModelLoadedOnDspQueue(
        config: AudioCaptureConfig
    ) -> SileroVadModel? {
        guard config.sileroVadEnabled, config.neuralVadEnabled, !config.narrowbandMode else {
            return nil
        }
        let desiredComputeUnits = SileroComputeUnitsMode.fromConfigString(
            config.sileroComputeUnits
        )
        if let attempted = sileroAttemptedComputeUnits, attempted != desiredComputeUnits {
            sileroModel = nil
            sileroLoadedComputeUnits = nil
            sileroLoadAttempted = false
        }
        if sileroModel == nil && !sileroLoadAttempted {
            sileroLoadAttempted = true
            sileroAttemptedComputeUnits = desiredComputeUnits
            do {
                let model = try SileroVadModel(
                    bundle: .main,
                    computeUnits: desiredComputeUnits
                )
                sileroModel = model
                sileroLoadedComputeUnits = desiredComputeUnits
            } catch {
                Self.logger.warning(
                    "Silero VAD model unavailable; falling back to RMS + SoundAnalysis (\(error.localizedDescription, privacy: .public))"
                )
                sileroModel = nil
                sileroLoadedComputeUnits = nil
            }
        }
        return sileroModel
    }

    /// Lazily loads the bundled Silero CoreML model and advances the streaming framer on
    /// the 20 ms post-clamp Float32 frame. Returns `(nil, false)` on the legacy fallback path
    /// or whenever the capture is not 16 kHz (Silero framer is fixed at 16 kHz).
    func advanceSileroVadOnDspQueue(
        samples: [Float],
        generation: UInt64,
        config: AudioCaptureConfig,
        sampleRate: Int? = nil
    ) -> (sileroProb: Double?, vadChunkAdvanced: Bool) {
        let effectiveSampleRate = sampleRate ?? (config.narrowbandMode ? 8_000 : 16_000)
        guard effectiveSampleRate == 16_000 else {
            return (nil, false)
        }
        guard config.sileroVadEnabled, config.neuralVadEnabled else {
            return (nil, false)
        }
        let desiredComputeUnits = SileroComputeUnitsMode.fromConfigString(config.sileroComputeUnits)
        if let framerUnits = sileroFramerComputeUnits, framerUnits != desiredComputeUnits {
            sileroFramer.reset(generation: generation)
            sileroFramerComputeUnits = desiredComputeUnits
        } else if sileroFramerComputeUnits == nil {
            sileroFramerComputeUnits = desiredComputeUnits
        }
        guard let model = ensureSileroModelLoadedOnDspQueue(config: config) else {
            return (nil, false)
        }
        let probabilities = sileroFramer.push(
            samples: samples,
            generation: generation,
            model: model
        )
        let vadChunkAdvanced = !probabilities.isEmpty
        let sileroProb = sileroFramer.currentProbability().map(Double.init)
        return (sileroProb, vadChunkAdvanced)
    }

    func scheduleDspResetAfterStop(nextGeneration: UInt64) {
        dspQueue.async { [weak self] in
            guard let self else { return }
            self.consecutiveConvertFailures = 0
            self.continuousClosedGateSilenceMs = 0
            self.isIdleSilencePaused = false
            self.lastGateStreamState = .closedSilence
            guard self.activeDspGeneration < nextGeneration else { return }
            self.captureConverter = nil
            self.captureTargetFormat = nil
            self.captureHighPassFilter.reset()
            self.captureHighPassCascade.reset()
            self.resetDspChainStateOnDspQueue(generation: nextGeneration)
        }
    }

    func discardDspConverterOnDspQueue() {
        captureConverter = nil
        captureTargetFormat = nil
        consecutiveConvertFailures = 0
    }

    func scheduleIdlePauseResetOnDspQueue() {
        dspQueue.async { [weak self] in
            self?.continuousClosedGateSilenceMs = 0
            self?.isIdleSilencePaused = false
            self?.lastGateStreamState = .closedSilence
        }
    }

    func resetIdleSilencePauseOnDspQueue() {
        continuousClosedGateSilenceMs = 0
        isIdleSilencePaused = false
        lastGateStreamState = .closedSilence
    }

    /// DSP-queue-only read of whether idle silence pause is suppressing upstream frames.
    var isIdleSilencePausedOnDspQueue: Bool { isIdleSilencePaused }

    private static func allowsDeepIdlePause(for streamState: SpeechGateStreamState) -> Bool {
        switch streamState {
        case .comfortFloor, .closedSilence:
            return true
        case .unitySpeech, .unityPlaybackOpen, .unityConversationalHold, .comfortCrossfade:
            return false
        }
    }

    /// Advances the closed-gate idle-silence pause state machine on `dspQueue`.
    /// Returns `true` when redundant frames should be suppressed during deep idle (`> 30 s`).
    func updateIdleSilencePauseOnDspQueue(
        gateOpen: Bool,
        modelOrPlaybackActive: Bool,
        config: AudioCaptureConfig,
        frameDurationMs: Double = 20,
        streamState: SpeechGateStreamState = .closedSilence
    ) -> Bool {
        let safeFrameMs = (frameDurationMs.isFinite && frameDurationMs > 0)
            ? frameDurationMs
            : Self.defaultFrameDurationMs
        if gateOpen || modelOrPlaybackActive || streamState == .unityPlaybackOpen {
            continuousClosedGateSilenceMs = 0
            isIdleSilencePaused = false
        }
        if !gateOpen && !modelOrPlaybackActive && streamState != .unityPlaybackOpen {
            accumulateClosedGateSilence(
                frameDurationMs: safeFrameMs,
                config: config,
                streamState: streamState
            )
        }
        return isIdleSilencePaused
    }

    private func isIdlePauseEligible(_ config: AudioCaptureConfig) -> Bool {
        config.turnMode == "auto"
            && config.isSonioxIdlePauseEligible
            && config.idleSilencePauseMs > 0
    }

    private func accumulateClosedGateSilence(
        frameDurationMs: Double,
        config: AudioCaptureConfig,
        streamState: SpeechGateStreamState
    ) {
        if isIdlePauseEligible(config) {
            continuousClosedGateSilenceMs += frameDurationMs
            if continuousClosedGateSilenceMs >= config.idleSilencePauseMs
                && Self.allowsDeepIdlePause(for: streamState) {
                isIdleSilencePaused = true
            } else {
                isIdleSilencePaused = false
            }
        } else {
            continuousClosedGateSilenceMs = 0
            isIdleSilencePaused = false
        }
    }

    /// Pre-gate phase of the per-frame idle-silence pause update. Uses the gate phase and stream
    /// state from before this frame so the returned suppression flag matches what upstream actually
    /// sent (pre-roll entries never create phantom clock debt). Never pauses while the gate is in
    /// playback-open, conversational-hold, or comfort-crossfade states.
    func beginIdleSilencePauseForFrameOnDspQueue(
        previousGateOpen: Bool,
        modelOrPlaybackActive: Bool,
        config: AudioCaptureConfig,
        frameDurationMs: Double = 20
    ) -> Bool {
        updateIdleSilencePauseOnDspQueue(
            gateOpen: previousGateOpen,
            modelOrPlaybackActive: modelOrPlaybackActive,
            config: config,
            frameDurationMs: frameDurationMs,
            streamState: lastGateStreamState
        )
    }

    /// Post-gate reconciliation for the per-frame idle-silence pause update. If the gate actually
    /// opened on this frame (or stays in unity hold/playback/crossfade) pause resets to false;
    /// once `> idleSilencePauseMs` elapses in `.comfortFloor`/`.closedSilence`, uplink packets pause.
    func finishIdleSilencePauseForFrameOnDspQueue(
        previousGateOpen: Bool,
        gateOpen: Bool,
        modelOrPlaybackActive: Bool,
        config: AudioCaptureConfig,
        frameDurationMs: Double = 20,
        streamState: SpeechGateStreamState = .closedSilence
    ) -> Bool {
        lastGateStreamState = streamState
        let safeFrameMs = (frameDurationMs.isFinite && frameDurationMs > 0)
            ? frameDurationMs
            : Self.defaultFrameDurationMs
        if gateOpen || modelOrPlaybackActive || streamState == .unityPlaybackOpen {
            continuousClosedGateSilenceMs = 0
            isIdleSilencePaused = false
            return isIdleSilencePaused
        }
        if previousGateOpen {
            accumulateClosedGateSilence(
                frameDurationMs: safeFrameMs,
                config: config,
                streamState: streamState
            )
        } else if !Self.allowsDeepIdlePause(for: streamState) {
            isIdleSilencePaused = false
        } else if isIdlePauseEligible(config),
                  continuousClosedGateSilenceMs >= config.idleSilencePauseMs {
            isIdleSilencePaused = true
        }
        return isIdleSilencePaused
    }

    func cachedSilenceBase64OnDspQueue(sampleCount: Int) -> String {
        if let cached = silenceBase64Cache[sampleCount] {
            return cached
        }
        let generated = PCMCodec.silenceBase64(sampleCount: sampleCount)
        if silenceBase64Cache.count > Self.silenceBase64CacheLimit {
            silenceBase64Cache.removeAll(keepingCapacity: true)
        }
        silenceBase64Cache[sampleCount] = generated
        return generated
    }

    /// Resolves the active converter, rebuilding it once when the delivered input format changes.
    private func resolveCaptureConverter(
        for inputBuffer: AVAudioPCMBuffer,
        targetFormat: AVAudioFormat
    ) -> AVAudioConverter? {
        if let existing = captureConverter, AudioFormatSupport.formatsMatch(inputBuffer.format, existing.inputFormat) {
            return existing
        }
        guard let rebuilt = Self.makeAudioConverter(from: inputBuffer.format, to: targetFormat) else {
            return nil
        }
        // Rebuild lazily when Bluetooth SCO / route changes alter the hardware rate mid-call.
        captureConverter = rebuilt
        Self.logger.info("Capture converter rebuilt for input format \(inputBuffer.format.sampleRate, privacy: .public) Hz / \(inputBuffer.format.channelCount, privacy: .public) ch")
        return rebuilt
    }

    /// Converts one copied tap buffer into the configured DSP target format.
    private func convertCaptureBuffer(
        _ inputBuffer: AVAudioPCMBuffer,
        targetFormat: AVAudioFormat,
        converter: AVAudioConverter
    ) -> (buffer: AVAudioPCMBuffer, channelData: UnsafeMutablePointer<Float>)? {
        let ratio = targetFormat.sampleRate / max(1.0, inputBuffer.format.sampleRate)
        let capacity = AVAudioFrameCount(
            max(
                Self.minimumConversionFrameCapacity,
                Int(ceil(Double(inputBuffer.frameLength) * ratio)) + Self.conversionFrameHeadroom
            )
        )
        guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
            return nil
        }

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
              let channelPtr = outputBuffer.floatChannelData?[0] else {
            return nil
        }
        return (outputBuffer, channelPtr)
    }

    /// Runs the high-pass filter off the state lock, then commits samples into the bounded capture FIFO.
    private func enqueueFilteredCaptureSamples(
        from outputBuffer: AVAudioPCMBuffer,
        channelData: UnsafeMutablePointer<Float>,
        generation: UInt64
    ) -> (shouldProceed: Bool, soundAnalysisOn: Bool, fifoDroppedSamples: Int) {
        let count = Int(outputBuffer.frameLength)
        captureScratchSamples.removeAll(keepingCapacity: true)
        captureScratchSamples.append(contentsOf: UnsafeBufferPointer(start: channelData, count: count))
        // Exact all-zero PCM never occurs on a live unmuted analog/MEMS mic due to ADC noise
        // floor; detect before the high-pass filter so a hardware-muted zero stream is counted.
        let isExactAllZero = !captureScratchSamples.contains { $0 != 0 }
        let filterPlan = stateStore.withLockUnchecked { state -> (
            useOrder4: Bool,
            keepRawPostVpio: Bool,
            cutoffHz: Double,
            sampleRate: Double
        ) in
            let rate = state.captureSampleRate > 0
                ? Double(state.captureSampleRate)
                : Self.defaultCaptureSampleRate
            return (
                state.config.captureHpfOrder4,
                state.config.benchmarkRecordingEnabled,
                state.config.highPassCutoffHz,
                rate
            )
        }
        let needsHighPassReconfigure = configuredHighPassCutoffHz != filterPlan.cutoffHz
            || configuredHighPassSampleRate != filterPlan.sampleRate
        if filterPlan.cutoffHz.isFinite,
           filterPlan.cutoffHz > 0,
           needsHighPassReconfigure {
            configureHighPassFiltersOnDspQueue(
                cutoffHz: filterPlan.cutoffHz,
                sampleRate: filterPlan.sampleRate
            )
        }
        // Preserve the pre-HPF / post-VPIO stream for Stage E benchmark raw-vs-processed logging.
        let rawPostVpioSamples: [Float]? = filterPlan.keepRawPostVpio
            ? captureScratchSamples
            : nil
        // High-pass filtering runs on dspQueue outside stateLock; only the small append is locked.
        if filterPlan.useOrder4 {
            captureHighPassCascade.processInPlace(&captureScratchSamples)
        } else {
            captureHighPassFilter.processInPlace(&captureScratchSamples)
        }
        return stateStore.withLockUnchecked { state -> (Bool, Bool, Int) in
            guard !state.isMuted, state.isCapturing, state.captureGeneration == generation else {
                return (false, false, 0)
            }
            let sampleRate = state.captureSampleRate > 0
                ? state.captureSampleRate
                : Self.fallbackCaptureSampleRate
            let frameDurationMs = Double(count) * 1000.0 / Double(max(1, sampleRate))
            if isExactAllZero {
                state.consecutiveAllZeroCaptureMs += frameDurationMs
            } else {
                state.consecutiveAllZeroCaptureMs = 0
                // Do not reset session-bounded recovery attempts on a single non-zero
                // sample (quiet-room VPIO digital silence alternating with stray ticks
                // must never trigger unbounded hardware-unmute / graph-rebuild loops).
            }
            // Cap the FIFO at 1 second of samples so a transient DSP stall can never
            // introduce permanent capture latency; drop the oldest excess frames.
            let droppedBefore = state.pendingCaptureSamples.captureFifoDroppedSamples
            state.pendingCaptureSamples.append(captureScratchSamples, maxBuffered: max(1, sampleRate))
            let droppedDelta = state.pendingCaptureSamples.captureFifoDroppedSamples - droppedBefore
            if let rawPostVpioSamples {
                state.pendingRawPostVpioCaptureSamples.append(
                    rawPostVpioSamples,
                    maxBuffered: max(1, sampleRate)
                )
            }
            return (true, state.config.ambientSoundAnalysisEnabled, droppedDelta)
        }
    }

    /// Test seam: feeds one converted float buffer through zero-tracking + FIFO enqueue and
    /// reports the resulting consecutive exact-all-zero duration.
    internal func recordConvertedSamplesForTesting(
        _ samples: [Float],
        generation: UInt64
    ) -> (accepted: Bool, consecutiveAllZeroCaptureMs: Double) {
        guard !samples.isEmpty,
              let format = AVAudioFormat(
                  commonFormat: .pcmFormatFloat32,
                  sampleRate: Self.defaultCaptureSampleRate,
                  channels: 1,
                  interleaved: false
              ),
              let buffer = AVAudioPCMBuffer(
                  pcmFormat: format,
                  frameCapacity: AVAudioFrameCount(samples.count)
              ),
              let channelData = buffer.floatChannelData?[0] else {
            return (false, 0)
        }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        for index in samples.indices {
            channelData[index] = samples[index]
        }
        let result = enqueueFilteredCaptureSamples(
            from: buffer,
            channelData: channelData,
            generation: generation
        )
        let zeroMs = stateStore.withLockUnchecked { $0.consecutiveAllZeroCaptureMs }
        return (result.shouldProceed, zeroMs)
    }

    /// Discards a poisoned converter after a failed conversion so the very next tap buffer
    /// lazily builds a fresh `AVAudioConverter` instead of silently failing forever.
    func handleCaptureConversionFailureOnDspQueue() {
        captureConverter?.reset()
        consecutiveConvertFailures += 1
        captureConverter = nil
        Self.logger.warning(
            "Capture conversion failed (consecutive=\(self.consecutiveConvertFailures, privacy: .public)); discarding converter for lazy rebuild"
        )
    }

    /// DSP-queue test seam: whether a converter is currently cached.
    var hasCaptureConverterOnDspQueueForTesting: Bool { captureConverter != nil }

    func processCopiedInputBufferOnDspQueue(_ inputBuffer: AVAudioPCMBuffer, generation: UInt64) {
        guard generation == activeDspGeneration,
              let targetFormat = captureTargetFormat else {
            return
        }

        let snapshot = stateStore.withLockUnchecked { state -> (
            isActive: Bool,
            isVoiceProcessingActive: Bool,
            dualRouteSplitActive: Bool,
            mutePrimarySpeakerMic: Bool
        ) in
            let isActive = !state.isMuted && state.isCapturing && state.captureGeneration == generation
            let mutePrimarySpeakerMic = !state.config.stereoEarbudSplitActive
                && !state.config.headsetOutputIsolated
                && (state.speakerLane.activeBuffers > 0
                    || !state.speakerLane.pendingChunks.isEmpty
                    || state.bothLane.activeBuffers > 0
                    || !state.bothLane.pendingChunks.isEmpty
                    || state.isExternalPlaying)
            return (
                isActive,
                state.isVoiceProcessingActive,
                state.config.dualRouteSplitActive,
                mutePrimarySpeakerMic
            )
        }
        guard snapshot.isActive else { return }

        let captureInputBuffer: AVAudioPCMBuffer
        if inputBuffer.format.channelCount >= 2,
           !snapshot.isVoiceProcessingActive,
           inputBuffer.format.commonFormat == .pcmFormatFloat32 {
            captureInputBuffer = Self.downmixNonVpioMultichannelBufferIfNeeded(
                inputBuffer,
                dualRouteSplitActive: snapshot.dualRouteSplitActive,
                mutePrimarySpeakerMic: snapshot.mutePrimarySpeakerMic
            )
        } else {
            captureInputBuffer = inputBuffer
        }

        guard let converter = resolveCaptureConverter(
            for: captureInputBuffer,
            targetFormat: targetFormat
        ) else {
            return
        }

        guard let converted = convertCaptureBuffer(
            captureInputBuffer,
            targetFormat: targetFormat,
            converter: converter
        ) else {
            handleCaptureConversionFailureOnDspQueue()
            return
        }
        consecutiveConvertFailures = 0

        let convertedAtMs = currentMonotonicNowMs()
        stateStore.withLockUnchecked { state in
            if state.isCapturing, state.captureGeneration == generation {
                state.lastConvertedCaptureFrameAtMs = convertedAtMs
            }
        }

        let (shouldProceed, soundAnalysisOn, fifoDroppedSamples) = enqueueFilteredCaptureSamples(
            from: converted.buffer,
            channelData: converted.channelData,
            generation: generation
        )
        guard shouldProceed else { return }
        if fifoDroppedSamples > 0 {
            telemetry.recordCaptureFifoDrops(fifoDroppedSamples)
        }

        if soundAnalysisOn {
            telemetry.submitAmbientBuffer(converted.buffer)
        }

        host?.processQueuedCaptureFramesOnDspQueue(generation: generation)
    }
}
