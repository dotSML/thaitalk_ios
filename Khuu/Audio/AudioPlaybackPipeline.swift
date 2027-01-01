import AVFAudio
import AudioToolbox
import Foundation
import KhuuCore
import os

/// Playback-specific engine work: low-latency live TTS scheduling across speaker/earbud/both buses,
/// WAV replay with time-pitch, barge-in fade/flush, simultaneous ducking, captured-turn PCM cache,
/// and playback reference-signal updates consumed by `AdaptiveEchoShield`.
/// Shared lane/echo-timing state remains in `AudioEngineStateStore` for atomic capture-side reads.
final class AudioPlaybackPipeline: @unchecked Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "AudioPlaybackPipeline")
    private static let playbackDrainGraceMs: Double = 220.0
    private static let maxCapturedTurnPCMBytesPerTurn = 2_400_000
    private static let maxCapturedTurnCount = 8
    private static let maxCapturedTurnTotalBytes = 4_800_000
    private static let livePlaybackSampleRate: Double = 24_000.0
    private static let millisecondsPerSecond: Double = 1_000.0
    private static let defaultFirstBurstCushionMs: Double = 55.0
    private static let minimumFlushDelayMs: Int = 10
    private static let defaultFlushRetryDelayMs: Int = 60
    private static let minimumFlushRetryDelayMs: Int = 20
    private static let maximumFlushRetryDelayMs: Int = 400
    private static let minimumAppliedDuckDelta: Float = 0.015
    private static let speakerDuckingFrameMs: Double = 20.0
    private static let tierADuckMinGain: Float = 0.25
    private static let tierADuckMaxGain: Float = 1.0
    private static let tierADuckAttackTimeConstantMs: Double = 50.0
    private static let tierADuckReleaseTimeConstantMs: Double = 300.0
    private static let tierADuckSnapEpsilon: Float = 0.0005
    private static let maxBargeInFadeOutMs: Double = 300.0
    private static let defaultBargeInFadeOutMs: Double = 25.0
    private static let minimumBargeFadeMs: Double = 5.0
    private static let bargeFadeStepMs: Double = 5.0
    private static let maxPostPlaybackGateMs: Double = 800.0
    private static let laneWatchdogFloorMs: Double = 4_000.0
    private static let laneWatchdogGraceMs: Double = 3_000.0
    private static let replayWatchdogGraceMs: Double = 3_000.0

    private struct BufferCompletionOutcome {
        let laneEnded: Bool
        let deferredDrain: Bool
        let drainToken: UInt64
        let anyPlaying: Bool
        let speakerStillPlaying: Bool
        let tailMs: Int
        let underruns: Int
        let expiredModelResponding: Bool
        let remainingActiveBuffers: Int
        let hasPendingChunks: Bool
    }

    private struct FlushRetryExhaustedOutcome {
        let anyOtherPlaying: Bool
        let tailMs: Int
        let underruns: Int
        let clearedModelResponding: Bool
    }

    private struct LaneCompletionWatchdogSlot {
        var token: UInt64 = 0
        var workItem: DispatchWorkItem?
        var deadlineMs: Double = 0
        var expectedGeneration: UInt64 = 0
    }

    private struct ExtractedBurst {
        let payload: Data
        let sampleCount: Int
        let rampTotalSamples: Int
        let appliedRampBefore: Int
        let wasAlreadyActive: Bool
        let turnId: Int
        let bus: AudioOutputBus
        let hwTailMs: Int
        let underruns: Int
        let expectedGeneration: UInt64
        let highPassCutoffHz: Double
        let limiterEnabled: Bool
    }

    private struct PlaybackCancelOutcome {
        let changedPlayback: Bool
        let stoppedActiveKinds: [PlaybackLaneKind]
        let rescheduleKinds: [PlaybackLaneKind]
        let removedRespondingTurn: Bool
        let clearedModelResponding: Bool
        let anyPlaying: Bool
        let tailMs: Int
        let underruns: Int
    }

    private struct CapturedTurnState {
        var pcmByTurn: [Int: Data] = [:]
        var order: [Int] = []
    }

    private weak var host: LiveAudioEngine?
    private let stateStore: AudioEngineStateStore
    private let audioQueue: DispatchQueue
    private let dspQueue: DispatchQueue
    private let echoShield: AdaptiveEchoShield
    private let capturedTurnLock = OSAllocatedUnfairLock(uncheckedState: CapturedTurnState())
    private let benchmarkRecorderLock = OSAllocatedUnfairLock<TabletopBenchmarkRecorder?>(initialState: nil)

    // Owned exclusively by audioQueue
    private var engine: AVAudioEngine?
    private var speakerPlayerNode: AVAudioPlayerNode?
    private var earbudPlayerNode: AVAudioPlayerNode?
    private var bothPlayerNode: AVAudioPlayerNode?
    private var replayPlayerNode: AVAudioPlayerNode?
    private var replayTimePitchNode: AVAudioUnitTimePitch?
    private var livePlaybackFormat: AVAudioFormat?
    private var speakerFlushWorkItem: DispatchWorkItem?
    private var earbudFlushWorkItem: DispatchWorkItem?
    private var bothFlushWorkItem: DispatchWorkItem?
    private var completionWatchdogs: [PlaybackLaneKind: LaneCompletionWatchdogSlot] = [:]
    private var replayCompletionWatchdogWorkItem: DispatchWorkItem?
    private var replayCompletionWatchdogToken: UInt64 = 0
    private var replayCompletionWatchdogDeadlineMs: Double = 0
    private var replayCompletionWatchdogExpectedGeneration: UInt64 = 0
    private var pendingBargeFlushWorkItem: DispatchWorkItem?
    private var pendingBargeFlushMixer: AVAudioMixerNode?
    private var pendingBargeFlushRestoreVolume: Float?
    private var bargeFlushGeneration: UInt64 = 0
    private var lastAppliedPlayerDuck: Float = 1.0
    private var laneConditioners: [PlaybackLaneKind: PlaybackAudioConditioner] = [:]
    private var renderScratch: [Float] = []
    private var lastAppliedDualRouteTopology: DualRouteChannelTopology?
    private var lastLoggedChannelMapUnavailableEngineId: ObjectIdentifier?
    // Owned exclusively by dspQueue
    private var duckEnvelope = SimultaneousDuckingEnvelope()
    private var tierADuckGain: Float = 1.0

    init(
        stateStore: AudioEngineStateStore,
        audioQueue: DispatchQueue,
        dspQueue: DispatchQueue,
        echoShield: AdaptiveEchoShield
    ) {
        self.stateStore = stateStore
        self.audioQueue = audioQueue
        self.dspQueue = dspQueue
        self.echoShield = echoShield
    }

    func attachHost(_ host: LiveAudioEngine) {
        self.host = host
    }

    func attachBenchmarkRecorder(_ recorder: TabletopBenchmarkRecorder?) {
        benchmarkRecorderLock.withLock { current in
            current = recorder
        }
    }

    // MARK: - Graph Attachment + Routing

    func attachGraphOnQueue(
        engine: AVAudioEngine,
        mixer _: AVAudioMixerNode,
        speaker: AVAudioPlayerNode,
        earbud: AVAudioPlayerNode,
        both: AVAudioPlayerNode,
        replay: AVAudioPlayerNode,
        pitch: AVAudioUnitTimePitch,
        format: AVAudioFormat
    ) {
        self.engine = engine
        self.speakerPlayerNode = speaker
        self.earbudPlayerNode = earbud
        self.bothPlayerNode = both
        self.replayPlayerNode = replay
        self.replayTimePitchNode = pitch
        self.livePlaybackFormat = format
        self.lastAppliedDualRouteTopology = nil
        self.lastLoggedChannelMapUnavailableEngineId = nil
    }

    func playerNodesOnQueue() -> [AVAudioPlayerNode?] {
        [speakerPlayerNode, earbudPlayerNode, bothPlayerNode, replayPlayerNode]
    }

    func stopAllPlayersOnQueue() {
        for player in playerNodesOnQueue() {
            _ = try? KhuuObjCException.perform {
                player?.stop()
            }
        }
    }

    func clearGraphOnQueue() {
        cancelAllLaneCompletionWatchdogsOnQueue()
        cancelReplayCompletionWatchdogOnQueue()
        engine = nil
        speakerPlayerNode = nil
        earbudPlayerNode = nil
        bothPlayerNode = nil
        replayPlayerNode = nil
        replayTimePitchNode = nil
        livePlaybackFormat = nil
        lastAppliedDualRouteTopology = nil
        lastLoggedChannelMapUnavailableEngineId = nil
        laneConditioners.removeAll(keepingCapacity: true)
    }

    /// Pure onset-ramp resolver: applies the 200 ms cold-start raised-cosine ramp on the first
    /// speaker-audible TTS utterance after engine start or route change to mask VPIO initial
    /// convergence, and uses the normal 20 ms ramp on converged turns or isolated earbuds.
    nonisolated static func resolveOnsetRampMs(
        ttsOnsetRampMs: Double,
        coldStartRampMs: Double,
        isVpioConvergedOnCurrentRoute: Bool,
        isSpeakerAudibleLane: Bool
    ) -> Double {
        let baseRamp = (ttsOnsetRampMs.isFinite && ttsOnsetRampMs >= 0) ? ttsOnsetRampMs : 20.0
        guard isSpeakerAudibleLane, !isVpioConvergedOnCurrentRoute else {
            return baseRamp
        }
        let coldStart = (coldStartRampMs.isFinite && coldStartRampMs >= 0) ? coldStartRampMs : 200.0
        return max(baseRamp, coldStart)
    }

    func applyRoutingAndChannelMapOnQueue() {
        guard let eng = engine,
              let spkNode = speakerPlayerNode,
              let earNode = earbudPlayerNode,
              let bothNode = bothPlayerNode,
              let repNode = replayPlayerNode else { return }

        let (splitActive, topology, stereoEarbudSplit) = stateStore.withLockUnchecked {
            ($0.config.dualRouteSplitActive, $0.config.dualRouteTopology, $0.config.stereoEarbudSplitActive)
        }

        bothNode.pan = 0.0
        repNode.pan = 0.0

        if !stereoEarbudSplit && splitActive && topology.supportsIndependentSplit {
            applyDualRouteChannelMapOnQueue(
                engine: eng,
                topology: topology,
                speakerNode: spkNode,
                earbudNode: earNode
            )
        } else {
            restoreIdentityChannelMapOnQueue(
                engine: eng,
                speakerNode: spkNode,
                earbudNode: earNode,
                stereoEarbudSplit: stereoEarbudSplit
            )
        }

        migratePendingSpeakerChunksIfSplitReadyOnQueue()
    }

    /// When split routing becomes ready after an engine build/route change, chunks that were
    /// parked in the speaker lane with `.earbudsOnly` / `.defaultBus` requested buses must move
    /// into their real destination lanes and flush there.
    private func migratePendingSpeakerChunksIfSplitReadyOnQueue() {
        var migratedKinds: [PlaybackLaneKind] = []
        stateStore.withLockUnchecked { state in
            let splitReady = state.config.stereoEarbudSplitActive
                || (state.config.dualRouteSplitActive
                    && state.config.dualRouteTopology.supportsIndependentSplit
                    && state.dualRouteChannelMapApplied)
            guard splitReady,
                  state.speakerLane.activeBuffers == 0,
                  !state.speakerLane.pendingChunks.isEmpty else { return }

            var speaker = state.speakerLane
            var earbud = state.earbudLane
            var both = state.bothLane
            self.normalizePendingTurnIdsLocked(&speaker)
            self.normalizePendingTurnIdsLocked(&earbud)
            self.normalizePendingTurnIdsLocked(&both)
            let earbudHadPending = !earbud.pendingChunks.isEmpty
            let bothHadPending = !both.pendingChunks.isEmpty

            let sourceAnchorRaw = speaker.pendingChunksSinceMs
            let fallbackAnchorRaw = Self.monotonicNowMs()
            let fallbackAnchor = fallbackAnchorRaw.isFinite
                ? max(fallbackAnchorRaw, 0.001)
                : 0.001
            let anchorMs = sourceAnchorRaw > 0 ? sourceAnchorRaw : fallbackAnchor

            var keptChunks: [Data] = []
            var keptTurnIds: [Int] = []
            var keptBuses: [AudioOutputBus] = []
            var movedToEarbud = false
            var movedToBoth = false
            for index in speaker.pendingChunks.indices {
                let chunk = speaker.pendingChunks[index]
                let turnId = index < speaker.pendingChunkTurnIds.count
                    ? speaker.pendingChunkTurnIds[index]
                    : -1
                let bus = index < speaker.pendingChunkBuses.count
                    ? speaker.pendingChunkBuses[index]
                    : .defaultBus
                switch bus {
                case .earbudsOnly:
                    earbud.pendingChunks.append(chunk)
                    earbud.pendingChunkTurnIds.append(turnId)
                    earbud.pendingChunkBuses.append(bus)
                    movedToEarbud = true
                case .defaultBus:
                    both.pendingChunks.append(chunk)
                    both.pendingChunkTurnIds.append(turnId)
                    both.pendingChunkBuses.append(bus)
                    movedToBoth = true
                case .speakerOnly:
                    keptChunks.append(chunk)
                    keptTurnIds.append(turnId)
                    keptBuses.append(bus)
                }
            }
            guard movedToEarbud || movedToBoth else { return }

            if movedToEarbud {
                if !earbudHadPending || earbud.pendingChunksSinceMs <= 0
                    || earbud.pendingChunksSinceMs > anchorMs {
                    earbud.pendingChunksSinceMs = anchorMs
                }
                earbud.pendingSamples = earbud.pendingChunks.reduce(0) { $0 + $1.count / 2 }
                state.earbudLane = earbud
                migratedKinds.append(.earbud)
            }
            if movedToBoth {
                if !bothHadPending || both.pendingChunksSinceMs <= 0
                    || both.pendingChunksSinceMs > anchorMs {
                    both.pendingChunksSinceMs = anchorMs
                }
                both.pendingSamples = both.pendingChunks.reduce(0) { $0 + $1.count / 2 }
                state.bothLane = both
                migratedKinds.append(.both)
            }
            speaker.pendingChunks = keptChunks
            speaker.pendingChunkTurnIds = keptTurnIds
            speaker.pendingChunkBuses = keptBuses
            speaker.pendingSamples = keptChunks.reduce(0) { $0 + $1.count / 2 }
            if keptChunks.isEmpty {
                speaker.pendingSamples = 0
                speaker.pendingChunksSinceMs = 0
            }
            state.speakerLane = speaker
        }
        guard !migratedKinds.isEmpty else { return }
        let speakerStillHasPending = stateStore.withLockUnchecked { !$0.speakerLane.pendingChunks.isEmpty }
        if !speakerStillHasPending {
            if let item = flushWorkItem(for: .speaker) {
                item.cancel()
                setFlushWorkItem(nil, for: .speaker)
            }
        }
        for kind in migratedKinds {
            if let item = flushWorkItem(for: kind) {
                item.cancel()
                setFlushWorkItem(nil, for: kind)
            }
            schedulePendingLaneBuffersOnQueue(kind: kind)
        }
    }

    private func applyDualRouteChannelMapOnQueue(
        engine: AVAudioEngine,
        topology: DualRouteChannelTopology,
        speakerNode: AVAudioPlayerNode,
        earbudNode: AVAudioPlayerNode
    ) {
        let engineId = ObjectIdentifier(engine)
        // Source channel 1 (earbud lane) only exists when the outputNode client input stream
        // is stereo. A mono client input stream cannot express the DualRoute split.
        let clientInputChannels = Int((try? KhuuObjCException.perform {
            engine.outputNode.inputFormat(forBus: 0).channelCount
        }) ?? 0)
        if clientInputChannels > 0, clientInputChannels < 2 {
            if lastLoggedChannelMapUnavailableEngineId != engineId {
                lastLoggedChannelMapUnavailableEngineId = engineId
                Self.logger.warning(
                    "Skipping DualRoute ChannelMap: output client input has only \(clientInputChannels, privacy: .public) channel(s)"
                )
            }
            lastAppliedDualRouteTopology = nil
            speakerNode.pan = 0.0
            earbudNode.pan = 0.0
            stateStore.withLockUnchecked { $0.dualRouteChannelMapApplied = false }
            return
        }

        let alreadyApplied = stateStore.withLockUnchecked { $0.dualRouteChannelMapApplied }
        if alreadyApplied, lastAppliedDualRouteTopology == topology {
            speakerNode.pan = -1.0 // Ch 0 -> built-in speaker
            earbudNode.pan = 1.0  // Ch 1 -> earbuds
            return
        }

        // AUVoiceIO (VPIO) does not support kAudioOutputUnitProperty_ChannelMap and fails
        // with kAudioUnitErr_PropertyNotInUse (-10850). Skip probing when VPIO is active so
        // DualRoute gracefully centers instead of spamming AudioUnit property errors.
        let vpioActive = (try? KhuuObjCException.perform {
            engine.inputNode.isVoiceProcessingEnabled
        }) ?? false
        if vpioActive {
            if lastLoggedChannelMapUnavailableEngineId != engineId {
                lastLoggedChannelMapUnavailableEngineId = engineId
                Self.logger.notice("Skipping DualRoute ChannelMap while VPIO is active on output AudioUnit")
            }
            lastAppliedDualRouteTopology = nil
            speakerNode.pan = 0.0
            earbudNode.pan = 0.0
            stateStore.withLockUnchecked { $0.dualRouteChannelMapApplied = false }
            return
        }

        var mapApplied = false
        if let audioUnit = engine.outputNode.audioUnit {
            var channelMap = DualRouteChannelTopology.buildSplitChannelMap(for: topology)
            if !channelMap.isEmpty {
                var propertySize: UInt32 = 0
                var writable: DarwinBoolean = false
                let infoStatus = AudioUnitGetPropertyInfo(
                    audioUnit,
                    kAudioOutputUnitProperty_ChannelMap,
                    kAudioUnitScope_Output,
                    0,
                    &propertySize,
                    &writable
                )
                if infoStatus == noErr, propertySize >= UInt32(MemoryLayout<Int32>.size) {
                    let hwChannels = Int(propertySize) / MemoryLayout<Int32>.size
                    var rejectedByReconciliation = false
                    if channelMap.count != hwChannels {
                        if channelMap.count < hwChannels {
                            channelMap.append(
                                contentsOf: Array(repeating: Int32(-1), count: hwChannels - channelMap.count)
                            )
                        } else if hwChannels >= 2 {
                            let candidate = Array(channelMap.prefix(hwChannels))
                            if candidate.contains(0), candidate.contains(1) {
                                channelMap = candidate
                            } else {
                                rejectedByReconciliation = true
                            }
                        } else {
                            rejectedByReconciliation = true
                        }
                    }
                    if rejectedByReconciliation {
                        if lastLoggedChannelMapUnavailableEngineId != engineId {
                            lastLoggedChannelMapUnavailableEngineId = engineId
                            Self.logger.warning(
                                "DualRoute ChannelMap rejected: hardware has \(hwChannels, privacy: .public) channel(s), prefix lacks source channels 0 and 1"
                            )
                        }
                    } else {
                        let mapSize = UInt32(channelMap.count * MemoryLayout<Int32>.size)
                        var propertyStatus: OSStatus = noErr
                        if writable.boolValue {
                            propertyStatus = AudioUnitSetProperty(
                                audioUnit,
                                kAudioOutputUnitProperty_ChannelMap,
                                kAudioUnitScope_Output,
                                0,
                                &channelMap,
                                mapSize
                            )
                            if propertyStatus == noErr {
                                mapApplied = true
                            }
                        }
                        if !mapApplied {
                            // Newer AUs can reject the raw property or report it read-only;
                            // try the AUAudioUnit channelMap bridge and verify it took effect.
                            var fallbackApplied = false
                            _ = try? KhuuObjCException.perform {
                                engine.outputNode.auAudioUnit.channelMap = channelMap.map {
                                    NSNumber(value: $0)
                                }
                                fallbackApplied = engine.outputNode.auAudioUnit.channelMap?.count == channelMap.count
                            }
                            if fallbackApplied {
                                mapApplied = true
                            } else if lastLoggedChannelMapUnavailableEngineId != engineId {
                                lastLoggedChannelMapUnavailableEngineId = engineId
                                if !writable.boolValue {
                                    Self.logger.warning(
                                        "DualRoute ChannelMap property not writable and AUAudioUnit fallback rejected"
                                    )
                                } else if propertyStatus != noErr {
                                    Self.logger.warning(
                                        "DualRoute ChannelMap rejected by output AudioUnit (OSStatus=\(propertyStatus)) and AUAudioUnit fallback rejected"
                                    )
                                } else {
                                    Self.logger.warning("DualRoute ChannelMap AUAudioUnit fallback rejected")
                                }
                            }
                        }
                    }
                } else if lastLoggedChannelMapUnavailableEngineId != engineId {
                    lastLoggedChannelMapUnavailableEngineId = engineId
                    Self.logger.warning("DualRoute ChannelMap property unavailable (OSStatus=\(infoStatus), size=\(propertySize))")
                }
            }
        }
        if mapApplied {
            lastAppliedDualRouteTopology = topology
            lastLoggedChannelMapUnavailableEngineId = nil
            speakerNode.pan = -1.0 // Ch 0 -> built-in speaker
            earbudNode.pan = 1.0  // Ch 1 -> earbuds
        } else {
            lastAppliedDualRouteTopology = nil
            speakerNode.pan = 0.0
            earbudNode.pan = 0.0
        }
        stateStore.withLockUnchecked { $0.dualRouteChannelMapApplied = mapApplied }
    }

    private func restoreIdentityChannelMapOnQueue(
        engine: AVAudioEngine,
        speakerNode: AVAudioPlayerNode,
        earbudNode: AVAudioPlayerNode,
        stereoEarbudSplit: Bool
    ) {
        lastAppliedDualRouteTopology = nil
        // Shared AirPods pans the legacy speaker lane to the right pod and the earbud lane to
        // the left pod; all other non-split routes center both lanes.
        speakerNode.pan = stereoEarbudSplit ? 1.0 : 0.0
        earbudNode.pan = stereoEarbudSplit ? -1.0 : 0.0
        let wasApplied = stateStore.withLockUnchecked { state -> Bool in
            let prev = state.dualRouteChannelMapApplied
            state.dualRouteChannelMapApplied = false
            return prev
        }
        if wasApplied, let audioUnit = engine.outputNode.audioUnit {
            // Reset to the hardware's default identity channel map (nil/0 bytes); a hand-built
            // map with -1 for channels >= 2 permanently muted multichannel outputs.
            var propertySize: UInt32 = 0
            var writable: DarwinBoolean = false
            let infoStatus = AudioUnitGetPropertyInfo(
                audioUnit,
                kAudioOutputUnitProperty_ChannelMap,
                kAudioUnitScope_Output,
                0,
                &propertySize,
                &writable
            )
            if infoStatus == noErr {
                let status = AudioUnitSetProperty(
                    audioUnit,
                    kAudioOutputUnitProperty_ChannelMap,
                    kAudioUnitScope_Output,
                    0,
                    nil,
                    0
                )
                if status != noErr {
                    Self.logger.debug("ChannelMap restore returned OSStatus=\(status)")
                }
            } else {
                Self.logger.debug("ChannelMap property unavailable on restore (OSStatus=\(infoStatus))")
            }
        }
    }

    // MARK: - Captured Turn PCM Cache

    private func recordCapturedTurnPCM(turnId: Int, data: Data) {
        capturedTurnLock.withLockUnchecked { state in
            let currentLen = state.pcmByTurn[turnId]?.count ?? 0
            guard currentLen + data.count <= Self.maxCapturedTurnPCMBytesPerTurn else { return }
            state.pcmByTurn[turnId, default: Data()].append(data)
            // Move the most recently appended turn to the MRU end so eviction is true LRU.
            if let existingIdx = state.order.firstIndex(of: turnId) {
                state.order.remove(at: existingIdx)
            }
            state.order.append(turnId)
            var totalBytes = state.pcmByTurn.values.reduce(0) { $0 + $1.count }
            while state.order.count > Self.maxCapturedTurnCount || totalBytes > Self.maxCapturedTurnTotalBytes {
                let oldest = state.order.removeFirst()
                totalBytes -= state.pcmByTurn.removeValue(forKey: oldest)?.count ?? 0
            }
        }
    }

    func takeCapturedTurnPCM24k(turnId: Int) -> Data? {
        capturedTurnLock.withLockUnchecked { state in
            state.order.removeAll { $0 == turnId }
            return state.pcmByTurn.removeValue(forKey: turnId)
        }
    }

    func clearCapturedTurnPCM() {
        capturedTurnLock.withLockUnchecked { state in
            state.pcmByTurn.removeAll(keepingCapacity: false)
            state.order.removeAll(keepingCapacity: false)
        }
    }

    // MARK: - Flush / Barge-In / Ducking Helpers

    func cancelPendingFlushWorkItemsOnQueue(cancelCompletionWatchdogs: Bool = true) {
        speakerFlushWorkItem?.cancel()
        speakerFlushWorkItem = nil
        earbudFlushWorkItem?.cancel()
        earbudFlushWorkItem = nil
        bothFlushWorkItem?.cancel()
        bothFlushWorkItem = nil
        if cancelCompletionWatchdogs {
            cancelAllLaneCompletionWatchdogsOnQueue()
        }
    }

    func cancelPendingBargeFlushOnQueue(restoreVolume: Bool) {
        bargeFlushGeneration &+= 1
        pendingBargeFlushWorkItem?.cancel()
        pendingBargeFlushWorkItem = nil
        if restoreVolume, let mixer = pendingBargeFlushMixer, let volume = pendingBargeFlushRestoreVolume {
            _ = try? KhuuObjCException.perform {
                mixer.outputVolume = volume
            }
        }
        pendingBargeFlushMixer = nil
        pendingBargeFlushRestoreVolume = nil
    }

    func finishPendingBargeFlushOnQueue() {
        guard pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil else { return }
        let mixer = pendingBargeFlushMixer
        let restoreVolume = pendingBargeFlushRestoreVolume
        cancelPendingBargeFlushOnQueue(restoreVolume: false)
        performLivePlaybackFlushStopOnQueue(mixer: mixer, restoringVolume: restoreVolume)
    }

    /// Advances the Simultaneous Speech and reversible Tier-A barge-in ducking envelopes on
    /// dspQueue and applies the combined gain only to `speakerPlayerNode` / `bothPlayerNode` on
    /// audioQueue. Never touches mixer volumes so the barge-in fade-out remains independent.
    func stepSpeakerDuckingOnDspQueue(
        config: AudioCaptureConfig,
        simultaneousShouldDuck: Bool,
        tierATargetGain: Float,
        tierARampMs: Double
    ) {
        let simDuck = duckEnvelope.step(
            shouldDuck: simultaneousShouldDuck,
            targetDuckGain: config.simultaneousSpeakerDuckGain,
            frameMs: Self.speakerDuckingFrameMs
        )

        let sanitizedTierATarget = tierATargetGain.isFinite
            ? tierATargetGain
            : Self.tierADuckMaxGain
        let clampedTarget = min(
            Self.tierADuckMaxGain,
            max(Self.tierADuckMinGain, sanitizedTierATarget)
        )
        let isAttack = clampedTarget < tierADuckGain
        let explicitRampMs = (tierARampMs.isFinite && tierARampMs > 0) ? tierARampMs : 0
        let fallbackTimeConstantMs = isAttack
            ? Self.tierADuckAttackTimeConstantMs
            : Self.tierADuckReleaseTimeConstantMs
        let timeConstantMs = explicitRampMs > 0 ? explicitRampMs : fallbackTimeConstantMs
        let alpha = Float(1.0 - exp(-Self.speakerDuckingFrameMs / timeConstantMs))
        tierADuckGain += (clampedTarget - tierADuckGain) * alpha
        tierADuckGain = min(Self.tierADuckMaxGain, max(Self.tierADuckMinGain, tierADuckGain))
        if abs(clampedTarget - tierADuckGain) < Self.tierADuckSnapEpsilon {
            tierADuckGain = clampedTarget
        }

        let tierADuck = tierADuckGain
        let combinedDuck = min(simDuck, tierADuck)
        let stereoEarbudSplit = config.stereoEarbudSplitActive
        let headsetOutputIsolated = config.headsetOutputIsolated
        audioQueue.async { [weak self] in
            guard let self else { return }
            let restoringUnity = combinedDuck >= Self.tierADuckMaxGain
                && self.lastAppliedPlayerDuck != Self.tierADuckMaxGain
            let deltaApplied = abs(self.lastAppliedPlayerDuck - combinedDuck) >= Self.minimumAppliedDuckDelta
            guard deltaApplied || restoringUnity else { return }
            self.lastAppliedPlayerDuck = combinedDuck
            _ = try? KhuuObjCException.perform {
                self.speakerPlayerNode?.volume = combinedDuck
                if !stereoEarbudSplit && !headsetOutputIsolated {
                    self.bothPlayerNode?.volume = combinedDuck
                } else {
                    // Isolated earbud routes never duck; restore any gain left from speakerphone.
                    self.bothPlayerNode?.volume = 1.0
                }
            }
        }
    }

    /// Backward-compatible Simultaneous Speech-only entry point.
    func stepSimultaneousDuckingOnDspQueue(
        config: AudioCaptureConfig,
        shouldDuck: Bool
    ) {
        stepSpeakerDuckingOnDspQueue(
            config: config,
            simultaneousShouldDuck: shouldDuck,
            tierATargetGain: 1.0,
            tierARampMs: 0
        )
    }

    /// Must run on audioQueue. Restores player-node volumes and resets the dsp-owned envelopes.
    func resetSimultaneousDuckingOnQueue() {
        lastAppliedPlayerDuck = 1.0
        _ = try? KhuuObjCException.perform {
            speakerPlayerNode?.volume = 1.0
            bothPlayerNode?.volume = 1.0
        }
        dspQueue.async { [weak self] in
            guard let self else { return }
            self.duckEnvelope.reset()
            self.tierADuckGain = 1.0
        }
    }

    // MARK: - Live 24 kHz Streaming Playback

    private func laneState(in state: inout EngineState, for kind: PlaybackLaneKind) -> PlaybackLaneState {
        switch kind {
        case .speaker: return state.speakerLane
        case .earbud: return state.earbudLane
        case .both: return state.bothLane
        }
    }

    private func setLaneState(_ lane: PlaybackLaneState, in state: inout EngineState, for kind: PlaybackLaneKind) {
        switch kind {
        case .speaker: state.speakerLane = lane
        case .earbud: state.earbudLane = lane
        case .both: state.bothLane = lane
        }
    }

    private func normalizePendingTurnIdsLocked(_ lane: inout PlaybackLaneState) {
        if lane.pendingChunkTurnIds.count < lane.pendingChunks.count {
            lane.pendingChunkTurnIds.append(
                contentsOf: Array(repeating: -1, count: lane.pendingChunks.count - lane.pendingChunkTurnIds.count)
            )
        } else if lane.pendingChunkTurnIds.count > lane.pendingChunks.count {
            lane.pendingChunkTurnIds = Array(lane.pendingChunkTurnIds.prefix(lane.pendingChunks.count))
        }
        if lane.pendingChunkBuses.count < lane.pendingChunks.count {
            lane.pendingChunkBuses.append(
                contentsOf: Array(
                    repeating: AudioOutputBus.defaultBus,
                    count: lane.pendingChunks.count - lane.pendingChunkBuses.count
                )
            )
        } else if lane.pendingChunkBuses.count > lane.pendingChunks.count {
            lane.pendingChunkBuses = Array(lane.pendingChunkBuses.prefix(lane.pendingChunks.count))
        }
    }

    private func normalizeActiveTurnIdsLocked(_ lane: inout PlaybackLaneState) {
        if lane.activeChunkTurnIds.count < lane.activeBuffers {
            lane.activeChunkTurnIds.insert(
                contentsOf: Array(repeating: -1, count: lane.activeBuffers - lane.activeChunkTurnIds.count),
                at: 0
            )
        } else if lane.activeChunkTurnIds.count > lane.activeBuffers {
            lane.activeChunkTurnIds = Array(lane.activeChunkTurnIds.prefix(lane.activeBuffers))
        }
    }

    private func playerNode(for kind: PlaybackLaneKind) -> AVAudioPlayerNode? {
        switch kind {
        case .speaker: return speakerPlayerNode
        case .earbud: return earbudPlayerNode
        case .both: return bothPlayerNode
        }
    }

    private func flushWorkItem(for kind: PlaybackLaneKind) -> DispatchWorkItem? {
        switch kind {
        case .speaker: return speakerFlushWorkItem
        case .earbud: return earbudFlushWorkItem
        case .both: return bothFlushWorkItem
        }
    }

    private func setFlushWorkItem(_ item: DispatchWorkItem?, for kind: PlaybackLaneKind) {
        switch kind {
        case .speaker: speakerFlushWorkItem = item
        case .earbud: earbudFlushWorkItem = item
        case .both: bothFlushWorkItem = item
        }
    }

    /// Pure bus -> lane resolver. Split routing is only honored once the stereo split is ready
    /// (Shared AirPods stereo pan split, or DualRoute with an applied output channel map).
    static func resolveTargetLaneKind(
        bus: AudioOutputBus,
        stereoEarbudSplitActive: Bool,
        dualRouteSplitActive: Bool,
        supportsIndependentSplit: Bool,
        dualRouteChannelMapApplied: Bool
    ) -> PlaybackLaneKind {
        let ready = stereoEarbudSplitActive
            || (dualRouteSplitActive && supportsIndependentSplit && dualRouteChannelMapApplied)
        guard ready else { return .speaker }
        switch bus {
        case .speakerOnly: return .speaker
        case .earbudsOnly: return .earbud
        case .defaultBus: return .both
        }
    }

    func enqueueLivePCM24kOnQueue(_ rawPCM16: Data, turnId: Int, bus: AudioOutputBus) {
        if let recorder = benchmarkRecorderLock.withLock({ $0 }), recorder.isRecording {
            recorder.recordTtsAudioChunk(pcm16_24k: rawPCM16)
        }
        // Complete any in-flight barge-in fade before accepting fresh TTS audio so stale
        // playback cannot be stopped after the new turn has been scheduled.
        if pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil {
            finishPendingBargeFlushOnQueue()
        }
        guard let host = self.host else { return }
        do {
            // Prepare FIRST so dualRouteChannelMapApplied reflects this engine build/route
            // before choosing the target lane; otherwise the first burst on a cold engine or
            // after a route-change teardown falls back to `.speaker`.
            _ = try host.ensureEnginePreparedOnQueue()
        } catch {
            // Preserve the TTS chunk in the pending lane and schedule a bounded retry rather than
            // silently dropping audio on a transient engine-preparation error. Keep the existing
            // post-playback echo shield armed until fresh audio can actually be scheduled.
            host.emitEngineError("Playback engine error: \(error.localizedDescription)")
            let targetKind = stateStore.withLockUnchecked { state -> PlaybackLaneKind in
                let dualSplitConfigured = state.config.dualRouteSplitActive
                    && state.config.dualRouteTopology.supportsIndependentSplit
                return Self.resolveTargetLaneKind(
                    bus: bus,
                    stereoEarbudSplitActive: state.config.stereoEarbudSplitActive,
                    dualRouteSplitActive: state.config.dualRouteSplitActive,
                    supportsIndependentSplit: state.config.dualRouteTopology.supportsIndependentSplit,
                    dualRouteChannelMapApplied: state.dualRouteChannelMapApplied || dualSplitConfigured
                )
            }
            _ = appendLiveChunkOnQueue(rawPCM16, turnId: turnId, kind: targetKind, bus: bus)
            schedulePendingFlushRetryOnQueue(kind: targetKind)
            return
        }

        let targetKind = stateStore.withLockUnchecked { state -> PlaybackLaneKind in
            Self.resolveTargetLaneKind(
                bus: bus,
                stereoEarbudSplitActive: state.config.stereoEarbudSplitActive,
                dualRouteSplitActive: state.config.dualRouteSplitActive,
                supportsIndependentSplit: state.config.dualRouteTopology.supportsIndependentSplit,
                dualRouteChannelMapApplied: state.dualRouteChannelMapApplied
            )
        }

        disarmPostPlaybackGateAndRefreshRespondingOnQueue(host: host)

        let (shouldFlushNow, remainingDelayMs) = appendLiveChunkOnQueue(
            rawPCM16,
            turnId: turnId,
            kind: targetKind,
            bus: bus
        )

        if shouldFlushNow {
            flushWorkItem(for: targetKind)?.cancel()
            setFlushWorkItem(nil, for: targetKind)
            schedulePendingLaneBuffersOnQueue(kind: targetKind)
        } else if flushWorkItem(for: targetKind) == nil {
            schedulePendingFlushOnQueue(
                kind: targetKind,
                delayMs: remainingDelayMs
            )
        }
    }

    /// Appends one live TTS chunk into the target lane and decides whether to flush immediately.
    /// Must run on `audioQueue`.
    private func appendLiveChunkOnQueue(
        _ rawPCM16: Data,
        turnId: Int,
        kind: PlaybackLaneKind,
        bus: AudioOutputBus = .defaultBus
    ) -> (Bool, Int) {
        let samplesAdded = rawPCM16.count / 2
        if turnId >= 0 {
            // Record 24 kHz PCM in-place (avoiding O(N^2) COW copies) for instant local replay / slow mode.
            recordCapturedTurnPCM(turnId: turnId, data: rawPCM16)
        }
        let nowMs = currentMonotonicNowMs()
        return stateStore.withLockUnchecked { state -> (Bool, Int) in
            var lane = self.laneState(in: &state, for: kind)
            let wasEmpty = lane.pendingChunks.isEmpty
            self.normalizePendingTurnIdsLocked(&lane)
            lane.pendingChunks.append(rawPCM16)
            lane.pendingChunkTurnIds.append(turnId)
            lane.pendingChunkBuses.append(bus)
            lane.pendingSamples += samplesAdded
            if wasEmpty || lane.pendingChunksSinceMs <= 0 {
                let anchorMs = nowMs.isFinite ? max(nowMs, 0.001) : Self.monotonicNowMs()
                lane.pendingChunksSinceMs = anchorMs
            }
            self.setLaneState(lane, in: &state, for: kind)

            let cushion = state.config.playbackFirstBurstCushionMs
            if lane.turnActive {
                return (true, 0)
            }
            let minSamples = Int(round((cushion / Self.millisecondsPerSecond) * Self.livePlaybackSampleRate))
            if lane.pendingSamples >= max(480, minSamples) {
                return (true, 0)
            }
            return (
                false,
                Self.firstBurstFlushDelayMs(pendingSamples: lane.pendingSamples, cushionMs: cushion)
            )
        }
    }

    /// Test seam: appends a live chunk to a lane and reports whether it flushes immediately.
    func appendLiveChunkForTesting(
        _ rawPCM16: Data,
        kind: PlaybackLaneKind,
        turnId: Int = -1
    ) -> (shouldFlushNow: Bool, remainingDelayMs: Int) {
        appendLiveChunkOnQueue(rawPCM16, turnId: turnId, kind: kind)
    }

    private func schedulePendingFlushOnQueue(kind: PlaybackLaneKind, delayMs: Int) {
        guard flushWorkItem(for: kind) == nil else { return }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.setFlushWorkItem(nil, for: kind)
            self.schedulePendingLaneBuffersOnQueue(kind: kind)
        }
        setFlushWorkItem(item, for: kind)
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(max(Self.minimumFlushDelayMs, delayMs)), execute: item)
    }

    private func hasPendingLiveAudioOnQueue(kind: PlaybackLaneKind) -> Bool {
        stateStore.withLockUnchecked { state in
            let lane = self.laneState(in: &state, for: kind)
            return !lane.pendingChunks.isEmpty || lane.oddByteRemainder != nil
        }
    }

    private func hasPendingPlaybackBuffers(
        _ state: EngineState,
        ignoring kind: PlaybackLaneKind?
    ) -> Bool {
        func lanePending(_ lane: PlaybackLaneState, _ laneKind: PlaybackLaneKind) -> Bool {
            if kind == laneKind { return false }
            return lane.activeBuffers > 0 || !lane.pendingChunks.isEmpty
        }
        return lanePending(state.speakerLane, .speaker)
            || lanePending(state.earbudLane, .earbud)
            || lanePending(state.bothLane, .both)
            || state.isExternalPlaying
    }

    static let maxFlushRetryAttempts = 8

    func schedulePendingFlushRetryOnQueue(
        kind: PlaybackLaneKind,
        delayMs: Int = AudioPlaybackPipeline.defaultFlushRetryDelayMs
    ) {
        guard hasPendingLiveAudioOnQueue(kind: kind) else { return }
        let outcome: (attempt: Int, exhausted: FlushRetryExhaustedOutcome?) = stateStore.withLockUnchecked {
            state -> (Int, FlushRetryExhaustedOutcome?) in
            var lane = self.laneState(in: &state, for: kind)
            guard !lane.pendingChunks.isEmpty || lane.oddByteRemainder != nil else { return (-1, nil) }
            lane.flushRetryAttempts += 1
            let next = lane.flushRetryAttempts
            guard next <= Self.maxFlushRetryAttempts else {
                // Never strand a lane with unflushable pendingChunks forever: reset the failed
                // lane so modelResponding / half-duplex Echo Shield cannot stay wedged.
                lane.resetForFlush()
                self.setLaneState(lane, in: &state, for: kind)
                var clearedModelResponding = false
                if !self.hasPendingPlaybackBuffers(state, ignoring: kind) {
                    clearedModelResponding = self.clearModelRespondingLocked(&state)
                }
                let activity = self.playbackActivitySnapshot(from: state)
                let anyOtherPlaying = activity.speakerAudibleActive || activity.earbudActive
                return (
                    next,
                    FlushRetryExhaustedOutcome(
                        anyOtherPlaying: anyOtherPlaying,
                        tailMs: state.config.hardwareTailMs,
                        underruns: state.playbackUnderrunCount,
                        clearedModelResponding: clearedModelResponding
                    )
                )
            }
            self.setLaneState(lane, in: &state, for: kind)
            return (next, nil)
        }
        if let exhausted = outcome.exhausted {
            if let flushItem = flushWorkItem(for: kind) {
                flushItem.cancel()
                setFlushWorkItem(nil, for: kind)
            }
            cancelLaneCompletionWatchdogOnQueue(kind: kind)
            Self.logger.warning(
                "Playback flush retries exhausted for lane \(String(describing: kind), privacy: .public); resetting stuck lane"
            )
            if exhausted.clearedModelResponding {
                host?.emitEngineStateChanged()
            }
            if !exhausted.anyOtherPlaying {
                host?.emitPlaybackState(
                    PlaybackStateEvent(
                        isPlaying: false,
                        isSpeakerAudible: false,
                        remainingMs: 0,
                        hardwareTailMs: exhausted.tailMs,
                        underrunCount: exhausted.underruns
                    )
                )
            }
            return
        }
        let attempt = outcome.attempt
        guard attempt >= 1, attempt <= Self.maxFlushRetryAttempts else { return }
        let boundedDelay = min(
            Self.maximumFlushRetryDelayMs,
            max(Self.minimumFlushRetryDelayMs, delayMs * attempt)
        )
        schedulePendingFlushOnQueue(kind: kind, delayMs: boundedDelay)
    }

    /// Puts an already-extracted burst back at the head of its lane without reordering the
    /// odd-byte remainder. Must run on audioQueue.
    func restoreExtractedBurstOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        wasAlreadyActive: Bool,
        payload: Data,
        turnId: Int = -1,
        bus: AudioOutputBus = .defaultBus
    ) {
        let nowMs = currentMonotonicNowMs()
        stateStore.withLockUnchecked { state in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == expectedGeneration else { return }
            self.normalizePendingTurnIdsLocked(&lane)
            lane.turnActive = wasAlreadyActive
            var restoredPayload = payload
            if let remainder = lane.oddByteRemainder {
                restoredPayload.append(remainder)
                lane.oddByteRemainder = nil
                lane.oddByteRemainderTurnId = -1
            }
            let wasEmpty = lane.pendingChunks.isEmpty
            lane.pendingChunks.insert(restoredPayload, at: 0)
            lane.pendingChunkTurnIds.insert(turnId, at: 0)
            lane.pendingChunkBuses.insert(bus, at: 0)
            lane.pendingSamples += restoredPayload.count / 2
            if wasEmpty || lane.pendingChunksSinceMs <= 0 {
                let anchorMs = nowMs.isFinite ? max(nowMs, 0.001) : Self.monotonicNowMs()
                lane.pendingChunksSinceMs = anchorMs
            }
            self.setLaneState(lane, in: &state, for: kind)
        }
    }

    private func disarmPostPlaybackGateAndRefreshRespondingOnQueue(host: LiveAudioEngine) {
        let nowMs = currentMonotonicNowMs()
        let modelRespondingTimeoutMs = host.modelRespondingTimeoutMs
        let playbackEndedAtMs = stateStore.withLockUnchecked { state -> Double in
            let ended = state.playbackEndedAtMs
            state.postPlaybackGateUntilMs = 0
            if state.modelResponding {
                state.modelRespondingAtMs = nowMs
                state.modelRespondingDeadlineMs = nowMs + modelRespondingTimeoutMs
            }
            return ended
        }
        echoShield.disarmPostPlaybackGate(playbackEndedAtMs: playbackEndedAtMs)
    }

    func schedulePendingLaneBuffersOnQueue(kind: PlaybackLaneKind) {
        guard let host = self.host else {
            schedulePendingFlushRetryOnQueue(kind: kind)
            return
        }
        do {
            let eng = try host.ensureEnginePreparedOnQueue()
            guard eng.isRunning else {
                schedulePendingFlushRetryOnQueue(kind: kind)
                return
            }
        } catch {
            host.emitEngineError("Playback engine error: \(error.localizedDescription)")
            schedulePendingFlushRetryOnQueue(kind: kind)
            return
        }
        disarmPostPlaybackGateAndRefreshRespondingOnQueue(host: host)
        guard let player = playerNode(for: kind),
              let format = livePlaybackFormat else {
            schedulePendingFlushRetryOnQueue(kind: kind)
            return
        }

        // Do not queue a different turn's buffer behind the currently playing turn on the same
        // lane; keep it pending so turn-scoped cancellation can drop it without touching siblings.
        let canScheduleNextTurn = stateStore.withLockUnchecked { state -> Bool in
            let lane = self.laneState(in: &state, for: kind)
            guard !lane.pendingChunks.isEmpty else { return false }
            if lane.activeBuffers > 0, let activeTurn = lane.activeChunkTurnIds.first {
                let headTurn = lane.pendingChunkTurnIds.first ?? -1
                if activeTurn != headTurn { return false }
            }
            return true
        }
        guard canScheduleNextTurn else { return }

        guard let burst = extractPendingBurstOnQueue(kind: kind) else {
            let stillHasPending = stateStore.withLockUnchecked {
                !self.laneState(in: &$0, for: kind).pendingChunks.isEmpty
            }
            if stillHasPending {
                schedulePendingFlushRetryOnQueue(kind: kind)
            }
            return
        }
        guard let rendered = renderExtractedBurstOnQueue(kind: kind, burst: burst, format: format) else {
            schedulePendingFlushRetryOnQueue(kind: kind)
            return
        }
        let buffer = rendered.buffer
        let rampApplied = rendered.rampApplied

        guard let runningEngine = engine, runningEngine.isRunning else {
            // The engine may stop asynchronously between preparation and commit (route/config
            // change). Restore the extracted burst instead of dropping the turn's audio and
            // schedule a short retry so the pending lane cannot wedge without a timer.
            restoreExtractedBurstOnQueue(
                kind: kind,
                expectedGeneration: burst.expectedGeneration,
                wasAlreadyActive: burst.wasAlreadyActive,
                payload: burst.payload,
                turnId: burst.turnId,
                bus: burst.bus
            )
            schedulePendingFlushRetryOnQueue(kind: kind)
            return
        }
        let bufferDurationMs = (Double(burst.sampleCount) / Self.livePlaybackSampleRate)
            * Self.millisecondsPerSecond
        let commit = commitScheduledLaneBuffer(
            kind: kind,
            expectedGeneration: burst.expectedGeneration,
            rampApplied: rampApplied,
            rampTotalSamples: burst.rampTotalSamples,
            bufferDurationMs: bufferDurationMs,
            turnId: burst.turnId,
            nowMs: currentMonotonicNowMs()
        )
        guard commit.committed else { return }
        let speakerAudible = commit.speakerAudible
        let remainingScheduledAudioMs = commit.remainingScheduledAudioMs

        if !burst.wasAlreadyActive {
            host.emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: true,
                    isSpeakerAudible: speakerAudible,
                    remainingMs: Int(
                        round(
                            (Double(burst.sampleCount) / Self.livePlaybackSampleRate)
                                * Self.millisecondsPerSecond
                        )
                    ),
                    hardwareTailMs: burst.hwTailMs,
                    underrunCount: burst.underruns
                )
            )
        }

        if !player.isPlaying, let liveEngine = engine, liveEngine.isRunning {
            player.play()
        }

        let expectedGen = burst.expectedGeneration
        armLaneCompletionWatchdogOnQueue(
            kind: kind,
            expectedGeneration: expectedGen,
            remainingScheduledAudioMs: remainingScheduledAudioMs
        )
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            self.audioQueue.async { [weak self] in
                self?.handleLaneBufferCompletionOnQueue(kind: kind, expectedGeneration: expectedGen)
            }
        }
    }

    /// Atomically commits one newly scheduled buffer into its lane and accumulates the still
    /// unplayed scheduled audio duration so watchdog deadlines cover multi-buffer queues.
    private func commitScheduledLaneBuffer(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        rampApplied: Int,
        rampTotalSamples: Int = 0,
        bufferDurationMs: Double,
        turnId: Int = -1,
        nowMs: Double
    ) -> (committed: Bool, speakerAudible: Bool, remainingScheduledAudioMs: Double) {
        let safeDurationMs = bufferDurationMs.isFinite ? max(0.0, bufferDurationMs) : 0.0
        let nowAnchorMs = nowMs.isFinite ? nowMs : Self.monotonicNowMs()
        return stateStore.withLockUnchecked { state in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == expectedGeneration else {
                return (
                    committed: false,
                    speakerAudible: false,
                    remainingScheduledAudioMs: 0.0
                )
            }
            let elapsedMs: Double
            if lane.scheduledAudioUpdatedAtMs > 0 {
                elapsedMs = max(0.0, nowAnchorMs - lane.scheduledAudioUpdatedAtMs)
            } else {
                elapsedMs = 0.0
            }
            let decayedRemainingMs = max(0.0, lane.remainingScheduledAudioMs - elapsedMs)
            let remainingScheduledAudioMs = decayedRemainingMs + safeDurationMs
            lane.remainingScheduledAudioMs = remainingScheduledAudioMs
            lane.scheduledAudioUpdatedAtMs = nowAnchorMs
            lane.rampSamplesApplied = rampApplied
            self.normalizeActiveTurnIdsLocked(&lane)
            lane.activeBuffers += 1
            lane.activeChunkTurnIds.append(turnId)
            lane.awaitingStreamContinuation = false
            lane.flushRetryAttempts = 0
            self.setLaneState(lane, in: &state, for: kind)
            // Shared AirPods routes both pan-split lanes to earbuds (no built-in speaker output);
            // isolated headset/earbud routes are likewise never speaker-audible.
            let speakerAudible = kind != .earbud
                && !state.config.stereoEarbudSplitActive
                && !state.config.headsetOutputIsolated
            // Mark the route's cold-start convergence ramp as consumed as soon as the first
            // speaker-audible utterance commits to the player (even for < 200 ms utterances);
            // `lane.activeTurnRampTotalSamples` preserves the full 200 ms ramp across any
            // remaining chunks of that first utterance. The runtime VPIO convergence deadline
            // remains unconverged until that cold-start ramp window actually elapses.
            if speakerAudible {
                if !state.isVpioConvergedOnCurrentRoute {
                    let coldStartMs = state.config.vpioColdStartOnsetRampMs
                    let safeColdStartMs = (coldStartMs.isFinite && coldStartMs >= 0)
                        ? coldStartMs
                        : 200.0
                    state.vpioColdStartConvergesAtMs = nowAnchorMs + safeColdStartMs
                }
                state.isVpioConvergedOnCurrentRoute = true
            }
            return (
                committed: true,
                speakerAudible: speakerAudible,
                remainingScheduledAudioMs: remainingScheduledAudioMs
            )
        }
    }

    /// Test seam: records a scheduled buffer duration using an explicit lane clock.
    @discardableResult
    func recordScheduledLaneBufferForTesting(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        bufferDurationMs: Double,
        turnId: Int = -1,
        nowMs: Double
    ) -> Double? {
        let outcome = commitScheduledLaneBuffer(
            kind: kind,
            expectedGeneration: expectedGeneration,
            rampApplied: 0,
            bufferDurationMs: bufferDurationMs,
            turnId: turnId,
            nowMs: nowMs
        )
        return outcome.committed ? outcome.remainingScheduledAudioMs : nil
    }

    private func extractPendingBurstOnQueue(kind: PlaybackLaneKind) -> ExtractedBurst? {
        stateStore.withLockUnchecked { state -> ExtractedBurst? in
            var lane = self.laneState(in: &state, for: kind)
            guard !lane.pendingChunks.isEmpty else { return nil }
            self.normalizePendingTurnIdsLocked(&lane)

            let headTurn = lane.pendingChunkTurnIds.first ?? -1
            let headBus = lane.pendingChunkBuses.first ?? .defaultBus
            if lane.oddByteRemainder != nil,
               lane.oddByteRemainderTurnId != -1,
               lane.oddByteRemainderTurnId != headTurn {
                lane.oddByteRemainder = nil
                lane.oddByteRemainderTurnId = -1
            }

            let totalBytes = (lane.oddByteRemainder == nil ? 0 : 1) + lane.pendingChunks.reduce(0) { $0 + $1.count }
            guard totalBytes >= 2 else {
                // Only 1 odd byte available so far; preserve remainder without latching turnActive = true.
                if let chunk = lane.pendingChunks.first, let singleByte = chunk.first {
                    lane.oddByteRemainder = singleByte
                    lane.oddByteRemainderTurnId = headTurn
                }
                lane.pendingChunks.removeAll(keepingCapacity: true)
                lane.pendingChunkTurnIds.removeAll(keepingCapacity: true)
                lane.pendingChunkBuses.removeAll(keepingCapacity: true)
                lane.pendingSamples = 0
                lane.pendingChunksSinceMs = 0
                self.setLaneState(lane, in: &state, for: kind)
                return nil
            }

            var takeCount = 0
            while takeCount < lane.pendingChunks.count,
                  lane.pendingChunkTurnIds[takeCount] == headTurn {
                takeCount += 1
            }
            if takeCount == 0 { takeCount = 1 }
            let prefixChunks = Array(lane.pendingChunks.prefix(takeCount))
            let prefixBytes = prefixChunks.reduce(0) { $0 + $1.count }
            let capacity = (lane.oddByteRemainder == nil ? 0 : 1) + prefixBytes

            var combined = Data(capacity: capacity)
            if let rem = lane.oddByteRemainder {
                combined.append(rem)
                lane.oddByteRemainder = nil
                lane.oddByteRemainderTurnId = -1
            }
            for chunk in prefixChunks {
                combined.append(chunk)
            }
            lane.pendingChunks.removeFirst(takeCount)
            lane.pendingChunkTurnIds.removeFirst(takeCount)
            lane.pendingChunkBuses.removeFirst(takeCount)
            lane.pendingSamples = max(0, lane.pendingSamples - prefixBytes / 2)
            if lane.pendingChunks.isEmpty {
                lane.pendingSamples = 0
                lane.pendingChunksSinceMs = 0
            }

            let evenBytes = combined.count - (combined.count % 2)
            if combined.count > evenBytes, let trailing = combined.last {
                lane.oddByteRemainder = trailing
                lane.oddByteRemainderTurnId = headTurn
                combined = combined.prefix(evenBytes)
            }

            let sampleCount = evenBytes / 2
            guard sampleCount > 0 else {
                // If an orphaned 1-byte head chunk was consumed while newer turns' chunks
                // remain queued behind it, drop the stale 1-byte remainder so the retry
                // immediately schedules the next turn instead of wedging the lane.
                if !lane.pendingChunks.isEmpty,
                   let nextTurn = lane.pendingChunkTurnIds.first,
                   nextTurn != headTurn {
                    lane.oddByteRemainder = nil
                    lane.oddByteRemainderTurnId = -1
                }
                self.setLaneState(lane, in: &state, for: kind)
                return nil
            }

            let wasActive = lane.turnActive
            let applied = lane.rampSamplesApplied
            let isSpeakerAudibleLane = kind != .earbud
                && !state.config.stereoEarbudSplitActive
                && !state.config.headsetOutputIsolated
            let rampTotal: Int
            if !wasActive {
                let effectiveRampMs = Self.resolveOnsetRampMs(
                    ttsOnsetRampMs: state.config.ttsOnsetRampMs,
                    coldStartRampMs: state.config.vpioColdStartOnsetRampMs,
                    isVpioConvergedOnCurrentRoute: state.isVpioConvergedOnCurrentRoute,
                    isSpeakerAudibleLane: isSpeakerAudibleLane
                )
                rampTotal = max(
                    0,
                    Int(round((effectiveRampMs / Self.millisecondsPerSecond) * Self.livePlaybackSampleRate))
                )
                lane.activeTurnRampTotalSamples = rampTotal
            } else {
                rampTotal = max(0, lane.activeTurnRampTotalSamples)
            }
            lane.turnActive = true
            let gen = lane.generation
            self.setLaneState(lane, in: &state, for: kind)

            // Apply the 160 Hz 2nd-order Butterworth HPF uniformly to all outgoing TTS buffers
            // (0 Hz disables via DevSettings override); only the cold-start ramp branches on
            // `isSpeakerAudibleLane`.
            let highPassCutoffHz = state.config.playbackHighPassCutoffHz
            return ExtractedBurst(
                payload: combined,
                sampleCount: sampleCount,
                rampTotalSamples: rampTotal,
                appliedRampBefore: applied,
                wasAlreadyActive: wasActive,
                turnId: headTurn,
                bus: headBus,
                hwTailMs: state.config.hardwareTailMs,
                underruns: state.playbackUnderrunCount,
                expectedGeneration: gen,
                highPassCutoffHz: highPassCutoffHz,
                limiterEnabled: state.config.playbackPeakLimiterEnabled
            )
        }
    }

    private func renderExtractedBurstOnQueue(
        kind: PlaybackLaneKind,
        burst: ExtractedBurst,
        format: AVAudioFormat
    ) -> (buffer: AVAudioPCMBuffer, rampApplied: Int)? {
        guard let buffer = AVAudioPCMBuffer(
            pcmFormat: format,
            frameCapacity: AVAudioFrameCount(burst.sampleCount)
        ), let outPtr = buffer.floatChannelData?[0] else {
            // Extraction already consumed pendingChunks and set turnActive; restore the burst so a
            // transient allocation failure cannot wedge the lane/speaker echo shield or drop audio.
            restoreExtractedBurstOnQueue(
                kind: kind,
                expectedGeneration: burst.expectedGeneration,
                wasAlreadyActive: burst.wasAlreadyActive,
                payload: burst.payload,
                turnId: burst.turnId,
                bus: burst.bus
            )
            return nil
        }

        buffer.frameLength = AVAudioFrameCount(burst.sampleCount)
        var rampApplied = burst.appliedRampBefore
        let inv: Float = 1.0 / 32768.0

        renderScratch.removeAll(keepingCapacity: true)
        if renderScratch.capacity < burst.sampleCount {
            renderScratch.reserveCapacity(burst.sampleCount)
        }
        burst.payload.withUnsafeBytes { rawBuf in
            for i in 0..<burst.sampleCount {
                let rawSample = rawBuf.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                renderScratch.append(Float(Int16(littleEndian: rawSample)) * inv)
            }
        }

        var conditioner = laneConditioners[kind] ?? PlaybackAudioConditioner(
            highPassCutoffHz: burst.highPassCutoffHz,
            sampleRate: Self.livePlaybackSampleRate,
            limiterEnabled: burst.limiterEnabled
        )
        let desiredCutoff: Double = {
            guard burst.highPassCutoffHz.isFinite else {
                return PlaybackAudioConditioner.defaultHighPassCutoffHz
            }
            if burst.highPassCutoffHz <= 0 { return 0.0 }
            return min(250.0, max(40.0, burst.highPassCutoffHz))
        }()
        if abs(conditioner.highPassCutoffHz - desiredCutoff) > 0.1
            || conditioner.limiterEnabled != burst.limiterEnabled {
            conditioner.configure(
                highPassCutoffHz: desiredCutoff,
                sampleRate: Self.livePlaybackSampleRate,
                limiterEnabled: burst.limiterEnabled
            )
        } else if !burst.wasAlreadyActive {
            conditioner.reset()
        }
        conditioner.processInPlace(
            &renderScratch,
            rampTotalSamples: burst.rampTotalSamples,
            rampSamplesApplied: &rampApplied
        )
        laneConditioners[kind] = conditioner

        renderScratch.withUnsafeBufferPointer { src in
            if let base = src.baseAddress {
                outPtr.update(from: base, count: burst.sampleCount)
            }
        }
        return (buffer, rampApplied)
    }

    func handleLaneBufferCompletionOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64
    ) {
        let nowMs = Self.monotonicNowMs()
        let deadlineNowMs = currentMonotonicNowMs()
        let outcome: BufferCompletionOutcome? = stateStore.withLockUnchecked { state in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == expectedGeneration else { return nil }
            if !lane.activeChunkTurnIds.isEmpty {
                lane.activeChunkTurnIds.removeFirst()
            }
            lane.activeBuffers = max(0, lane.activeBuffers - 1)
            if lane.activeBuffers == 0 {
                lane.activeChunkTurnIds.removeAll(keepingCapacity: false)
                lane.remainingScheduledAudioMs = 0
                lane.scheduledAudioUpdatedAtMs = 0
            } else if lane.scheduledAudioUpdatedAtMs > 0 {
                let elapsedMs = max(0.0, deadlineNowMs - lane.scheduledAudioUpdatedAtMs)
                lane.remainingScheduledAudioMs = max(0.0, lane.remainingScheduledAudioMs - elapsedMs)
                lane.scheduledAudioUpdatedAtMs = deadlineNowMs
            }
            let remainingActiveBuffers = lane.activeBuffers
            let hasPendingChunks = !lane.pendingChunks.isEmpty
            let drained = lane.activeBuffers == 0 && lane.pendingChunks.isEmpty
            var laneEnded = false
            var deferredDrain = false
            var drainToken: UInt64 = 0
            var expiredModelResponding = false
            if drained {
                // A stale modelResponding flag must not defer lane drain forever: expire it
                // when the deadline elapsed and no other playback buffers remain pending.
                expiredModelResponding = self.expireModelRespondingIfDeadlineElapsedLocked(
                    &state,
                    nowMs: deadlineNowMs,
                    ignoring: kind
                )
                if state.modelResponding {
                    // Keep the lane "active" for a short grace period after playback drains
                    // while the model is still streaming. Jittery network delivery otherwise
                    // flips playback state / echo shield / speech gate on every chunk gap.
                    // Count at most one underrun per active drain episode so repeated waits
                    // during inter-clause streaming do not inflate the counter.
                    if !lane.awaitingStreamContinuation {
                        if lane.turnActive {
                            state.playbackUnderrunCount += 1
                        }
                        lane.awaitingStreamContinuation = true
                    }
                    lane.drainToken &+= 1
                    drainToken = lane.drainToken
                    deferredDrain = true
                } else {
                    laneEnded = true
                    self.finalizeDrainedLaneLocked(&lane, in: &state, kind: kind, nowMs: nowMs)
                }
            }
            self.setLaneState(lane, in: &state, for: kind)

            let activity = self.playbackActivitySnapshot(from: state)
            return BufferCompletionOutcome(
                laneEnded: laneEnded,
                deferredDrain: deferredDrain,
                drainToken: drainToken,
                anyPlaying: activity.speakerAudibleActive || activity.earbudActive,
                speakerStillPlaying: activity.speakerAudibleActive,
                tailMs: state.config.hardwareTailMs,
                underruns: state.playbackUnderrunCount,
                expiredModelResponding: expiredModelResponding,
                remainingActiveBuffers: remainingActiveBuffers,
                hasPendingChunks: hasPendingChunks
            )
        }
        guard let outcome else { return }
        if outcome.remainingActiveBuffers == 0 {
            cancelLaneCompletionWatchdogOnQueue(kind: kind)
        }
        if outcome.expiredModelResponding {
            host?.emitEngineStateChanged()
        }
        if outcome.remainingActiveBuffers == 0, outcome.hasPendingChunks {
            // Continue with the next queued turn group after the active turn's buffer drains.
            schedulePendingLaneBuffersOnQueue(kind: kind)
        }
        if outcome.deferredDrain {
            scheduleLaneDrainGraceFinalize(
                kind: kind,
                expectedGeneration: expectedGeneration,
                drainToken: outcome.drainToken
            )
        } else if outcome.laneEnded {
            host?.emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: outcome.anyPlaying,
                    isSpeakerAudible: outcome.speakerStillPlaying,
                    remainingMs: 0,
                    hardwareTailMs: outcome.tailMs,
                    underrunCount: outcome.underruns
                )
            )
        }
    }

    private func finalizeDrainedLaneLocked(
        _ lane: inout PlaybackLaneState,
        in state: inout EngineState,
        kind: PlaybackLaneKind,
        nowMs: Double
    ) {
        lane.turnActive = false
        lane.awaitingStreamContinuation = false
        lane.rampSamplesApplied = 0
        lane.activeTurnRampTotalSamples = 0
        lane.oddByteRemainder = nil
        lane.remainingScheduledAudioMs = 0
        lane.scheduledAudioUpdatedAtMs = 0
        laneConditioners[kind]?.reset()
        if kind != .earbud,
           !state.config.stereoEarbudSplitActive,
           !state.config.headsetOutputIsolated {
            // Let AdaptiveEchoShield's playbackEndedAt decay handle post-playback
            // protection; arming a second postPlaybackGate on top double-stacked
            // hardwareTailMs + gate + decayMax.
            state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
        }
    }

    // MARK: - Playback Completion Safety Watchdog (audioQueue)

    static func laneCompletionWatchdogTimeoutMs(remainingScheduledAudioMs: Double) -> Double {
        let safeRemainingMs = remainingScheduledAudioMs.isFinite
            ? max(0.0, remainingScheduledAudioMs)
            : 0.0
        return max(Self.laneWatchdogFloorMs, safeRemainingMs + Self.laneWatchdogGraceMs)
    }

    static func replayCompletionWatchdogTimeoutMs(wavDurationMs: Double) -> Double {
        let safeDurationMs = wavDurationMs.isFinite ? max(0.0, wavDurationMs) : 0.0
        return max(1.0, safeDurationMs + Self.replayWatchdogGraceMs)
    }

    private func armLaneCompletionWatchdogOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        remainingScheduledAudioMs: Double
    ) {
        let timeoutMs = Self.laneCompletionWatchdogTimeoutMs(
            remainingScheduledAudioMs: remainingScheduledAudioMs
        )
        let nowMs = currentMonotonicNowMs()
        let newDeadlineMs = nowMs + timeoutMs
        let existing = completionWatchdogs[kind] ?? LaneCompletionWatchdogSlot()
        if let existingItem = existing.workItem,
           !existingItem.isCancelled,
           existing.expectedGeneration == expectedGeneration,
           existing.deadlineMs >= newDeadlineMs {
            // An already-armed watchdog for this lane/generation gives at least as much time;
            // never shorten it under queued buffers.
            return
        }
        var slot = existing
        slot.workItem?.cancel()
        slot.token &+= 1
        slot.deadlineMs = newDeadlineMs
        slot.expectedGeneration = expectedGeneration
        let token = slot.token
        let item = DispatchWorkItem { [weak self] in
            self?.laneCompletionWatchdogFiredOnQueue(
                kind: kind,
                expectedGeneration: expectedGeneration,
                token: token
            )
        }
        slot.workItem = item
        completionWatchdogs[kind] = slot
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(ceil(timeoutMs))), execute: item)
    }

    private func cancelLaneCompletionWatchdogOnQueue(kind: PlaybackLaneKind) {
        guard var slot = completionWatchdogs[kind] else { return }
        slot.token &+= 1
        slot.workItem?.cancel()
        slot.workItem = nil
        slot.deadlineMs = 0
        slot.expectedGeneration = 0
        completionWatchdogs[kind] = slot
    }

    private func cancelAllLaneCompletionWatchdogsOnQueue() {
        for kind in [PlaybackLaneKind.speaker, .earbud, .both] {
            cancelLaneCompletionWatchdogOnQueue(kind: kind)
        }
    }

    /// Re-arms a completion watchdog for every lane that still has scheduled buffers without a
    /// live watchdog (for example after config-change recovery canceled flush work items).
    func rearmActiveLaneCompletionWatchdogsOnQueue() {
        for kind in [PlaybackLaneKind.speaker, .earbud, .both] {
            let snapshot: (generation: UInt64, remainingScheduledAudioMs: Double)? =
                stateStore.withLockUnchecked { state in
                    let lane = self.laneState(in: &state, for: kind)
                    guard lane.activeBuffers > 0 else { return nil }
                    return (
                        generation: lane.generation,
                        remainingScheduledAudioMs: lane.remainingScheduledAudioMs
                    )
                }
            guard let snapshot else { continue }
            armLaneCompletionWatchdogOnQueue(
                kind: kind,
                expectedGeneration: snapshot.generation,
                remainingScheduledAudioMs: snapshot.remainingScheduledAudioMs
            )
        }
    }

    /// Test seam: current watchdog deadline for a lane, or nil when no watchdog is armed.
    func laneCompletionWatchdogDeadlineMsForTesting(kind: PlaybackLaneKind) -> Double? {
        guard let slot = completionWatchdogs[kind],
              let item = slot.workItem,
              !item.isCancelled else { return nil }
        return slot.deadlineMs
    }

    private func laneCompletionWatchdogFiredOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        token: UInt64
    ) {
        guard let slot = completionWatchdogs[kind],
              slot.token == token,
              slot.expectedGeneration == expectedGeneration,
              let item = slot.workItem,
              !item.isCancelled else { return }
        var cleared = slot
        cleared.workItem = nil
        cleared.deadlineMs = 0
        completionWatchdogs[kind] = cleared
        Self.logger.warning(
            "Playback completion watchdog fired for lane \(String(describing: kind), privacy: .public); force-finalizing stuck buffer"
        )
        forceFinalizeStuckLaneOnQueue(kind: kind, expectedGeneration: expectedGeneration)
    }

    func forceFinalizeStuckLaneOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64
    ) {
        let nowMs = Self.monotonicNowMs()
        let deadlineNowMs = currentMonotonicNowMs()
        let outcome: (
            finalized: Bool,
            emitEnded: Bool,
            tailMs: Int,
            underruns: Int,
            expiredModelResponding: Bool
        ) = stateStore.withLockUnchecked { state in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == expectedGeneration, lane.activeBuffers > 0 else {
                return (false, false, state.config.hardwareTailMs, state.playbackUnderrunCount, false)
            }
            lane.resetForFlush()
            self.setLaneState(lane, in: &state, for: kind)
            if kind != .earbud,
               !state.config.stereoEarbudSplitActive,
               !state.config.headsetOutputIsolated {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            }
            let expiredModelResponding: Bool
            if !self.hasPendingPlaybackBuffers(state, ignoring: kind) {
                // Force-finalizing a stuck lane must immediately unblock model-responding /
                // half-duplex Echo Shield when no other lane has pending audio.
                expiredModelResponding = self.clearModelRespondingLocked(&state)
            } else {
                expiredModelResponding = self.expireModelRespondingIfDeadlineElapsedLocked(
                    &state,
                    nowMs: deadlineNowMs,
                    ignoring: kind
                )
            }
            let activity = self.playbackActivitySnapshot(from: state)
            let anyPlaying = activity.speakerAudibleActive || activity.earbudActive
            return (
                true,
                !anyPlaying,
                state.config.hardwareTailMs,
                state.playbackUnderrunCount,
                expiredModelResponding
            )
        }
        guard outcome.finalized else { return }
        if let flushItem = flushWorkItem(for: kind) {
            flushItem.cancel()
            setFlushWorkItem(nil, for: kind)
        }
        cancelLaneCompletionWatchdogOnQueue(kind: kind)
        // Actively stop and reset the wedged player node (not just zero lane counters) so a
        // subsequent turn can schedule cleanly instead of inheriting a wedged node queue.
        if let player = playerNode(for: kind) {
            _ = try? KhuuObjCException.perform {
                player.stop()
                player.reset()
            }
        }
        if let eng = engine {
            _ = try? KhuuObjCException.perform {
                eng.prepare()
            }
        }
        if outcome.expiredModelResponding {
            host?.emitEngineStateChanged()
        }
        if outcome.emitEnded {
            host?.emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: outcome.tailMs,
                    underrunCount: outcome.underruns
                )
            )
        }
    }

    private func playbackActivitySnapshot(
        from state: EngineState
    ) -> (speakerAudibleActive: Bool, earbudActive: Bool) {
        let speakerAudibleActive = !state.config.stereoEarbudSplitActive
            && !state.config.headsetOutputIsolated
            && (state.speakerLane.activeBuffers > 0
                || !state.speakerLane.pendingChunks.isEmpty
                || state.bothLane.activeBuffers > 0
                || !state.bothLane.pendingChunks.isEmpty)
        let earbudActive = state.earbudLane.activeBuffers > 0
            || !state.earbudLane.pendingChunks.isEmpty
            || state.earbudLane.turnActive
            || (state.config.stereoEarbudSplitActive
                && (state.speakerLane.isActive || state.bothLane.isActive))
        return (speakerAudibleActive, earbudActive)
    }

    private func scheduleLaneDrainGraceFinalize(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        drainToken: UInt64
    ) {
        audioQueue.asyncAfter(deadline: .now() + .milliseconds(Int(Self.playbackDrainGraceMs))) { [weak self] in
            self?.finalizeDrainedLaneIfIdleOnQueue(
                kind: kind,
                expectedGeneration: expectedGeneration,
                drainToken: drainToken
            )
        }
    }

    private func finalizeDrainedLaneIfIdleOnQueue(
        kind: PlaybackLaneKind,
        expectedGeneration: UInt64,
        drainToken: UInt64
    ) {
        let nowMs = Self.monotonicNowMs()
        let deadlineNowMs = currentMonotonicNowMs()
        let outcome: (event: PlaybackStateEvent?, rescheduleToken: UInt64?, expiredModelResponding: Bool) = stateStore.withLockUnchecked {
            state -> (PlaybackStateEvent?, UInt64?, Bool) in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == expectedGeneration,
                  lane.drainToken == drainToken,
                  lane.activeBuffers == 0,
                  lane.pendingChunks.isEmpty,
                  lane.turnActive else { return (nil, nil, false) }
            let expiredModelResponding = self.expireModelRespondingIfDeadlineElapsedLocked(
                &state,
                nowMs: deadlineNowMs,
                ignoring: kind
            )
            if state.modelResponding {
                // The turn is still streaming; keep the lane active instead of flapping
                // playback ended/started and prematurely clearing client progress. Repeated
                // grace-timer reschedules stay in the same continuation episode and must not
                // inflate the underrun count.
                lane.awaitingStreamContinuation = true
                lane.drainToken &+= 1
                let nextToken = lane.drainToken
                self.setLaneState(lane, in: &state, for: kind)
                return (nil, nextToken, expiredModelResponding)
            }
            self.finalizeDrainedLaneLocked(&lane, in: &state, kind: kind, nowMs: nowMs)
            self.setLaneState(lane, in: &state, for: kind)
            let activity = self.playbackActivitySnapshot(from: state)
            guard !(activity.speakerAudibleActive || activity.earbudActive) else {
                return (nil, nil, expiredModelResponding)
            }
            return (
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: state.config.hardwareTailMs,
                    underrunCount: state.playbackUnderrunCount
                ),
                nil,
                expiredModelResponding
            )
        }
        if let nextToken = outcome.rescheduleToken {
            if outcome.expiredModelResponding {
                host?.emitEngineStateChanged()
            }
            scheduleLaneDrainGraceFinalize(
                kind: kind,
                expectedGeneration: expectedGeneration,
                drainToken: nextToken
            )
            return
        }
        if outcome.expiredModelResponding {
            host?.emitEngineStateChanged()
        }
        if let event = outcome.event {
            host?.emitPlaybackState(event)
        }
    }

    func flushLivePlaybackOnQueue() {
        resetSimultaneousDuckingOnQueue()
        if pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil {
            finishPendingBargeFlushOnQueue()
            return
        }
        let (anyLaneActive, bargeFadeMs) = stateStore.withLockUnchecked { state -> (Bool, Double) in
            let active = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            let raw = state.config.bargeInFadeOutMs
            return (
                active,
                raw.isFinite ? max(0, min(Self.maxBargeInFadeOutMs, raw)) : Self.defaultBargeInFadeOutMs
            )
        }
        if anyLaneActive, bargeFadeMs >= Self.minimumBargeFadeMs, let mixer = engine?.mainMixerNode {
            beginBargeFadeFlushOnQueue(
                mixer: mixer,
                originalVolume: mixer.outputVolume,
                fadeMs: bargeFadeMs
            )
            return
        }
        performLivePlaybackFlushStopOnQueue(mixer: nil, restoringVolume: nil)
    }

    func beginBargeFadeFlushOnQueue(
        mixer: AVAudioMixerNode,
        originalVolume: Float,
        fadeMs: Double
    ) {
        cancelPendingBargeFlushOnQueue(restoreVolume: false)
        bargeFlushGeneration &+= 1
        let generation = bargeFlushGeneration
        pendingBargeFlushMixer = mixer
        pendingBargeFlushRestoreVolume = originalVolume
        let steps = max(1, Int(ceil(fadeMs / Self.bargeFadeStepMs)))
        let stepDuration = (fadeMs / Self.millisecondsPerSecond) / Double(steps)
        scheduleBargeFadeStepOnQueue(
            generation: generation,
            step: 1,
            steps: steps,
            stepDuration: stepDuration
        )
    }

    private func scheduleBargeFadeStepOnQueue(
        generation: UInt64,
        step: Int,
        steps: Int,
        stepDuration: TimeInterval
    ) {
        guard generation == bargeFlushGeneration,
              let mixer = pendingBargeFlushMixer,
              let originalVolume = pendingBargeFlushRestoreVolume else { return }
        let remaining = Float(steps - step) / Float(steps)
        mixer.outputVolume = originalVolume * remaining
        let work = DispatchWorkItem { [weak self] in
            self?.runBargeFadeStepCompletionOnQueue(
                generation: generation,
                step: step,
                steps: steps,
                stepDuration: stepDuration
            )
        }
        pendingBargeFlushWorkItem = work
        audioQueue.asyncAfter(deadline: .now() + stepDuration, execute: work)
    }

    private func runBargeFadeStepCompletionOnQueue(
        generation: UInt64,
        step: Int,
        steps: Int,
        stepDuration: TimeInterval
    ) {
        guard generation == bargeFlushGeneration else { return }
        if step < steps {
            scheduleBargeFadeStepOnQueue(
                generation: generation,
                step: step + 1,
                steps: steps,
                stepDuration: stepDuration
            )
            return
        }
        let mixer = pendingBargeFlushMixer
        let originalVolume = pendingBargeFlushRestoreVolume
        pendingBargeFlushWorkItem = nil
        pendingBargeFlushMixer = nil
        pendingBargeFlushRestoreVolume = nil
        bargeFlushGeneration &+= 1
        performLivePlaybackFlushStopOnQueue(mixer: mixer, restoringVolume: originalVolume)
    }

    private func removePendingChunksLocked(
        turnId: Int,
        from lane: inout PlaybackLaneState
    ) -> Bool {
        normalizePendingTurnIdsLocked(&lane)
        var removed = false
        var remainingChunks: [Data] = []
        var remainingTurnIds: [Int] = []
        var remainingBuses: [AudioOutputBus] = []
        remainingChunks.reserveCapacity(lane.pendingChunks.count)
        remainingTurnIds.reserveCapacity(lane.pendingChunkTurnIds.count)
        remainingBuses.reserveCapacity(lane.pendingChunkBuses.count)
        for index in lane.pendingChunks.indices {
            let chunkTurnId = index < lane.pendingChunkTurnIds.count ? lane.pendingChunkTurnIds[index] : -1
            if chunkTurnId == turnId {
                removed = true
            } else {
                remainingChunks.append(lane.pendingChunks[index])
                remainingTurnIds.append(chunkTurnId)
                remainingBuses.append(
                    index < lane.pendingChunkBuses.count
                        ? lane.pendingChunkBuses[index]
                        : .defaultBus
                )
            }
        }
        if removed {
            lane.pendingChunks = remainingChunks
            lane.pendingChunkTurnIds = remainingTurnIds
            lane.pendingChunkBuses = remainingBuses
            lane.pendingSamples = remainingChunks.reduce(0) { $0 + $1.count / 2 }
            if lane.oddByteRemainderTurnId == turnId {
                lane.oddByteRemainder = nil
                lane.oddByteRemainderTurnId = -1
            }
            if lane.pendingChunks.isEmpty {
                lane.pendingSamples = 0
                lane.pendingChunksSinceMs = 0
            }
        }
        return removed
    }

    /// Cancels only `turnId`'s buffered/queued playback. Sibling simultaneous turns on other
    /// lanes (or held pending on the same lane) are left untouched; active player audio is only
    /// stopped when `turnId` is the currently playing turn on that lane.
    @discardableResult
    func cancelLivePlaybackOnQueue(turnId: Int) -> Bool {
        let nowMs = Self.monotonicNowMs()
        let outcome: PlaybackCancelOutcome = stateStore.withLockUnchecked { state in
            var changedPlayback = false
            var stoppedActiveKinds: [PlaybackLaneKind] = []
            var rescheduleKinds: [PlaybackLaneKind] = []
            for kind in [PlaybackLaneKind.speaker, .earbud, .both] {
                var lane = self.laneState(in: &state, for: kind)
                let removedPending = self.removePendingChunksLocked(turnId: turnId, from: &lane)
                let isCurrentPlayingTurn = lane.activeBuffers > 0
                    && lane.activeChunkTurnIds.first == turnId
                if isCurrentPlayingTurn {
                    lane.generation &+= 1
                    lane.activeBuffers = 0
                    lane.activeChunkTurnIds.removeAll(keepingCapacity: false)
                    lane.remainingScheduledAudioMs = 0
                    lane.scheduledAudioUpdatedAtMs = 0
                    lane.awaitingStreamContinuation = false
                    lane.drainToken &+= 1
                    lane.turnActive = false
                    lane.rampSamplesApplied = 0
                    lane.oddByteRemainder = nil
                    lane.oddByteRemainderTurnId = -1
                    if lane.pendingChunks.isEmpty {
                        lane.pendingSamples = 0
                        lane.pendingChunksSinceMs = 0
                    }
                    stoppedActiveKinds.append(kind)
                    if kind != .earbud,
                       !state.config.stereoEarbudSplitActive,
                       !state.config.headsetOutputIsolated {
                        state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                    }
                    changedPlayback = true
                } else if removedPending {
                    changedPlayback = true
                    if lane.activeBuffers == 0 {
                        if lane.pendingChunks.isEmpty {
                            lane.turnActive = false
                            lane.awaitingStreamContinuation = false
                            lane.rampSamplesApplied = 0
                        }
                        if kind != .earbud,
                           !state.config.stereoEarbudSplitActive,
                           !state.config.headsetOutputIsolated,
                           lane.pendingChunks.isEmpty {
                            state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                        }
                    }
                }
                if (removedPending || isCurrentPlayingTurn),
                   !lane.pendingChunks.isEmpty,
                   lane.activeBuffers == 0 {
                    rescheduleKinds.append(kind)
                }
                if removedPending || isCurrentPlayingTurn {
                    self.setLaneState(lane, in: &state, for: kind)
                }
            }
            var clearedModelResponding = false
            let removedRespondingTurn = state.respondingTurnIds.remove(turnId) != nil
            if removedRespondingTurn {
                if state.respondingTurnIds.isEmpty, !state.untaggedModelResponding {
                    clearedModelResponding = self.clearModelRespondingLocked(&state)
                }
            }
            let activity = self.playbackActivitySnapshot(from: state)
            let anyPlaying = activity.speakerAudibleActive || activity.earbudActive
            return PlaybackCancelOutcome(
                changedPlayback: changedPlayback,
                stoppedActiveKinds: stoppedActiveKinds,
                rescheduleKinds: rescheduleKinds,
                removedRespondingTurn: removedRespondingTurn,
                clearedModelResponding: clearedModelResponding,
                anyPlaying: anyPlaying,
                tailMs: state.config.hardwareTailMs,
                underruns: state.playbackUnderrunCount
            )
        }

        guard outcome.changedPlayback || outcome.clearedModelResponding || outcome.removedRespondingTurn else {
            return false
        }
        for kind in outcome.stoppedActiveKinds {
            if let flushItem = flushWorkItem(for: kind) {
                flushItem.cancel()
                setFlushWorkItem(nil, for: kind)
            }
            cancelLaneCompletionWatchdogOnQueue(kind: kind)
            laneConditioners[kind]?.reset()
            if let player = playerNode(for: kind) {
                _ = try? KhuuObjCException.perform {
                    player.stop()
                }
            }
        }
        for kind in outcome.rescheduleKinds {
            schedulePendingLaneBuffersOnQueue(kind: kind)
        }
        if outcome.clearedModelResponding {
            host?.emitEngineStateChanged()
        }
        if outcome.changedPlayback, !outcome.anyPlaying {
            host?.emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: outcome.tailMs,
                    underrunCount: outcome.underruns
                )
            )
        }
        return true
    }

    private func performLivePlaybackFlushStopOnQueue(
        mixer: AVAudioMixerNode?,
        restoringVolume: Float?
    ) {
        cancelPendingFlushWorkItemsOnQueue()
        resetSimultaneousDuckingOnQueue()
        for kind in [PlaybackLaneKind.speaker, .earbud, .both] {
            laneConditioners[kind]?.reset()
        }
        for player in [speakerPlayerNode, earbudPlayerNode, bothPlayerNode] {
            _ = try? KhuuObjCException.perform {
                player?.stop()
            }
        }
        if let mixer, let restoringVolume {
            mixer.outputVolume = restoringVolume
        }

        let nowMs = Self.monotonicNowMs()
        let (wasPlaying, tailMs, underruns) = stateStore.withLockUnchecked { state -> (Bool, Int, Int) in
            let anyLaneWasActive = state.speakerLane.isActive
                || state.earbudLane.isActive
                || state.bothLane.isActive
            let speakerWasActive = !state.config.stereoEarbudSplitActive
                && !state.config.headsetOutputIsolated
                && (state.speakerLane.isActive || state.bothLane.isActive)
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
            // Clear modelResponding on explicit flush so manual interrupt never locks Echo Shield for 4s.
            _ = self.clearModelRespondingLocked(&state)
            if speakerWasActive {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                Self.armPostPlaybackGateLocked(&state, nowMs: nowMs)
            }
            return (anyLaneWasActive, state.config.hardwareTailMs, state.playbackUnderrunCount)
        }
        if wasPlaying {
            host?.emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: false,
                    isSpeakerAudible: false,
                    remainingMs: 0,
                    hardwareTailMs: tailMs,
                    underrunCount: underruns
                )
            )
        }
    }

    // MARK: - In-Memory WAV Replay + AVAudioUnitTimePitch Slow Mode

    private func configureReplayNodeOnQueue(
        _ node: AVAudioPlayerNode,
        pitchNode: AVAudioUnitTimePitch,
        playbackRate: Float,
        bus: AudioOutputBus
    ) {
        let clampedRate = max(0.5, min(2.0, playbackRate))
        pitchNode.rate = clampedRate
        pitchNode.pitch = 0

        let (splitActive, stereoEarbudSplit) = stateStore.withLockUnchecked {
            (
                $0.config.dualRouteSplitActive
                    && $0.config.dualRouteTopology.supportsIndependentSplit
                    && $0.dualRouteChannelMapApplied,
                $0.config.stereoEarbudSplitActive
            )
        }
        if stereoEarbudSplit {
            switch bus {
            case .speakerOnly: node.pan = 1.0   // right AirPod
            case .earbudsOnly: node.pan = -1.0  // left AirPod
            case .defaultBus: node.pan = 0.0
            }
        } else if splitActive {
            switch bus {
            case .speakerOnly: node.pan = -1.0
            case .earbudsOnly: node.pan = 1.0
            case .defaultBus: node.pan = 0.0
            }
        } else {
            node.pan = 0.0
        }
    }

    private func convertReplayBufferIfNeeded(
        _ sourceBuffer: AVAudioPCMBuffer,
        targetFormat: AVAudioFormat
    ) throws -> AVAudioPCMBuffer? {
        if AudioFormatSupport.formatsMatch(sourceBuffer.format, targetFormat) {
            return sourceBuffer
        }
        guard let converter = AVAudioConverter(from: sourceBuffer.format, to: targetFormat) else {
            return nil
        }
        let ratio = targetFormat.sampleRate / max(1.0, sourceBuffer.format.sampleRate)
        let estimatedFrames = max(64, Int(ceil(Double(sourceBuffer.frameLength) * ratio)) + 128)
        var accumulated: [Float] = []
        accumulated.reserveCapacity(estimatedFrames)
        let chunkCap: AVAudioFrameCount = 8192
        guard let chunkBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: chunkCap) else {
            return nil
        }
        let supplied = OSAllocatedUnfairLock(initialState: false)
        let sourceBox = AudioBufferTransferBox(sourceBuffer)
        var convertErr: NSError?
        while true {
            chunkBuf.frameLength = 0
            let status = converter.convert(to: chunkBuf, error: &convertErr) { _, outStatus in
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
                return sourceBox.buffer
            }
            if let convertErr {
                throw convertErr
            }
            if chunkBuf.frameLength > 0, let ptr = chunkBuf.floatChannelData?[0] {
                accumulated.append(contentsOf: UnsafeBufferPointer(start: ptr, count: Int(chunkBuf.frameLength)))
            }
            if status == .endOfStream || status == .error || (status == .inputRanDry && chunkBuf.frameLength == 0) {
                break
            }
        }
        guard !accumulated.isEmpty,
              let converted = AVAudioPCMBuffer(
                  pcmFormat: targetFormat,
                  frameCapacity: AVAudioFrameCount(accumulated.count)
              ),
              let outPtr = converted.floatChannelData?[0] else {
            return nil
        }
        converted.frameLength = AVAudioFrameCount(accumulated.count)
        accumulated.withUnsafeBufferPointer { src in
            if let base = src.baseAddress {
                outPtr.update(from: base, count: accumulated.count)
            }
        }
        return converted
    }

    func playWavDataOnQueue(
        _ wavData: Data,
        playbackRate: Float,
        bus: AudioOutputBus,
        isStandaloneHistoryReplay: Bool = false,
        onComplete: (@Sendable () -> Void)?
    ) {
        cancelReplayCompletionWatchdogOnQueue()
        let displacedCompletion = stateStore.withLockUnchecked { state -> (@Sendable () -> Void)? in
            state.replayGeneration &+= 1
            let prev = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            state.isExternalPlaying = false
            state.isStandaloneHistoryReplay = false
            return prev
        }
        _ = try? KhuuObjCException.perform {
            replayPlayerNode?.stop()
        }
        displacedCompletion?()

        let expectedGen = stateStore.withLockUnchecked { $0.replayGeneration }

        guard let host = self.host else {
            onComplete?()
            return
        }
        do {
            let eng = try host.ensureEnginePreparedOnQueue()
            guard let node = replayPlayerNode,
                  let pitchNode = replayTimePitchNode,
                  let targetFormat = livePlaybackFormat else {
                onComplete?()
                return
            }

            configureReplayNodeOnQueue(
                node,
                pitchNode: pitchNode,
                playbackRate: playbackRate,
                bus: bus
            )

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
                // Fallback to AVAudioFile only for non-PCM containers (e.g., MP3/AAC/M4A) with sniffed extension.
                let ext = Self.sniffAudioFileExtension(for: wavData)
                let tempURL = FileManager.default.temporaryDirectory
                    .appendingPathComponent("khuu-replay-\(UUID().uuidString).\(ext)")
                defer { try? FileManager.default.removeItem(at: tempURL) }
                try wavData.write(to: tempURL, options: [.atomic])
                let file = try AVAudioFile(forReading: tempURL)
                guard file.length > 0, file.length <= Int64(AVAudioFrameCount.max) else {
                    onComplete?()
                    return
                }
                let frameCount = AVAudioFrameCount(file.length)
                guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frameCount) else {
                    onComplete?()
                    return
                }
                try file.read(into: buf)
                guard buf.frameLength > 0 else {
                    onComplete?()
                    return
                }
                sourceBuffer = buf
            }

            guard let playbackBuffer = try convertReplayBufferIfNeeded(
                sourceBuffer,
                targetFormat: targetFormat
            ) else {
                onComplete?()
                return
            }

            if !eng.isRunning {
                try KhuuObjCException.perform {
                    try eng.start()
                }
            }

            let stillCurrent = stateStore.withLockUnchecked { state -> Bool in
                guard state.replayGeneration == expectedGen else { return false }
                state.isExternalPlaying = true
                state.isStandaloneHistoryReplay = isStandaloneHistoryReplay
                state.pendingReplayCompletion = onComplete
                return true
            }
            guard stillCurrent else {
                onComplete?()
                return
            }

            node.play()
            let playbackSampleRate = targetFormat.sampleRate > 0
                ? targetFormat.sampleRate
                : playbackBuffer.format.sampleRate
            let safePlaybackRate: Double
            if playbackRate.isFinite {
                safePlaybackRate = Double(max(0.5, min(2.0, playbackRate)))
            } else {
                safePlaybackRate = 1.0
            }
            let wavDurationMs: Double
            if playbackSampleRate > 0 {
                wavDurationMs = (Double(playbackBuffer.frameLength) / playbackSampleRate)
                    * Self.millisecondsPerSecond
                    / safePlaybackRate
            } else {
                wavDurationMs = 0
            }
            armReplayCompletionWatchdogOnQueue(
                expectedGeneration: expectedGen,
                wavDurationMs: wavDurationMs
            )
            node.scheduleBuffer(playbackBuffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                guard let self else { return }
                self.audioQueue.async { [weak self] in
                    self?.finishReplayBufferOnQueue(expectedGeneration: expectedGen)
                }
            }
        } catch {
            cancelReplayCompletionWatchdogOnQueue()
            stateStore.withLockUnchecked { state in
                if state.replayGeneration == expectedGen {
                    state.isExternalPlaying = false
                    state.isStandaloneHistoryReplay = false
                    state.pendingReplayCompletion = nil
                }
            }
            host.emitEngineError("Replay failed: \(error.localizedDescription)")
            onComplete?()
        }
    }

    /// Ignores late buffer completions from superseded replays so they cannot clear a newer
    /// replay's pending completion or echo-shield state. Must run on audioQueue.
    func finishReplayBufferOnQueue(expectedGeneration: UInt64) {
        let nowMs = Self.monotonicNowMs()
        let outcome = stateStore.withLockUnchecked { state -> (matched: Bool, completion: (@Sendable () -> Void)?) in
            guard state.replayGeneration == expectedGeneration else {
                return (matched: false, completion: nil)
            }
            // externalPlaybackEndedAtMs already drives AdaptiveEchoShield decay.
            state.isExternalPlaying = false
            state.isStandaloneHistoryReplay = false
            state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
            let cb = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            return (matched: true, completion: cb)
        }
        if outcome.matched {
            cancelReplayCompletionWatchdogOnQueue()
        }
        outcome.completion?()
    }

    func stopReplayOnQueue() {
        cancelReplayCompletionWatchdogOnQueue()
        _ = try? KhuuObjCException.perform {
            replayPlayerNode?.stop()
        }
        let nowMs = Self.monotonicNowMs()
        let displaced = stateStore.withLockUnchecked { state -> (@Sendable () -> Void)? in
            state.replayGeneration &+= 1
            state.isStandaloneHistoryReplay = false
            if state.isExternalPlaying {
                state.isExternalPlaying = false
                state.externalPlaybackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                Self.armPostPlaybackGateLocked(&state, nowMs: nowMs)
            }
            let cb = state.pendingReplayCompletion
            state.pendingReplayCompletion = nil
            return cb
        }
        displaced?()
    }

    // MARK: - Replay Completion Safety Watchdog (audioQueue)

    private func armReplayCompletionWatchdogOnQueue(
        expectedGeneration: UInt64,
        wavDurationMs: Double
    ) {
        cancelReplayCompletionWatchdogOnQueue()
        replayCompletionWatchdogToken &+= 1
        let token = replayCompletionWatchdogToken
        let timeoutMs = Self.replayCompletionWatchdogTimeoutMs(wavDurationMs: wavDurationMs)
        replayCompletionWatchdogExpectedGeneration = expectedGeneration
        replayCompletionWatchdogDeadlineMs = currentMonotonicNowMs() + timeoutMs
        let item = DispatchWorkItem { [weak self] in
            self?.replayCompletionWatchdogFiredOnQueue(
                expectedGeneration: expectedGeneration,
                token: token
            )
        }
        replayCompletionWatchdogWorkItem = item
        audioQueue.asyncAfter(
            deadline: .now() + .milliseconds(Int(ceil(timeoutMs))),
            execute: item
        )
    }

    func cancelReplayCompletionWatchdogOnQueue() {
        replayCompletionWatchdogWorkItem?.cancel()
        replayCompletionWatchdogWorkItem = nil
        replayCompletionWatchdogToken &+= 1
        replayCompletionWatchdogDeadlineMs = 0
        replayCompletionWatchdogExpectedGeneration = 0
    }

    private func replayCompletionWatchdogFiredOnQueue(
        expectedGeneration: UInt64,
        token: UInt64
    ) {
        guard token == replayCompletionWatchdogToken,
              replayCompletionWatchdogExpectedGeneration == expectedGeneration,
              let item = replayCompletionWatchdogWorkItem,
              !item.isCancelled else { return }
        replayCompletionWatchdogWorkItem = nil
        replayCompletionWatchdogDeadlineMs = 0
        Self.logger.warning(
            "Replay completion watchdog fired for generation \(expectedGeneration, privacy: .public); clearing stuck external playback"
        )
        finishReplayBufferOnQueue(expectedGeneration: expectedGeneration)
    }

    /// Test seam: arms the replay completion safety watchdog without booting CoreAudio.
    func armReplayCompletionWatchdogForTesting(
        expectedGeneration: UInt64,
        wavDurationMs: Double
    ) {
        armReplayCompletionWatchdogOnQueue(
            expectedGeneration: expectedGeneration,
            wavDurationMs: wavDurationMs
        )
    }

    /// Test seam: deterministically fires the currently armed replay watchdog.
    func evaluateReplayCompletionWatchdogForTesting() {
        guard replayCompletionWatchdogWorkItem != nil else { return }
        replayCompletionWatchdogFiredOnQueue(
            expectedGeneration: replayCompletionWatchdogExpectedGeneration,
            token: replayCompletionWatchdogToken
        )
    }

    var hasReplayCompletionWatchdogForTesting: Bool {
        guard let item = replayCompletionWatchdogWorkItem else { return false }
        return !item.isCancelled
    }

    var replayCompletionWatchdogDeadlineMsForTesting: Double {
        replayCompletionWatchdogDeadlineMs
    }

    private static func armPostPlaybackGateLocked(_ state: inout EngineState, nowMs: Double) {
        guard !state.config.fullDuplex else { return }
        let gateMs = max(0, min(Self.maxPostPlaybackGateMs, state.config.echoPostPlaybackGateMs))
        if gateMs > 0 {
            state.postPlaybackGateUntilMs = nowMs + gateMs
        }
    }

    // MARK: - Pure Helpers

    /// Remaining first-burst flush delay after crediting samples already buffered in the lane.
    /// Prevents double-counting the full cushion on top of a chunk that already satisfies most of it.
    static func firstBurstFlushDelayMs(pendingSamples: Int, cushionMs: Double) -> Int {
        let bufferedMs = Double(max(0, pendingSamples))
            / (Self.livePlaybackSampleRate / Self.millisecondsPerSecond)
        let safeCushion = cushionMs.isFinite && cushionMs > 0
            ? cushionMs
            : Self.defaultFirstBurstCushionMs
        let remainingMs = max(Double(Self.minimumFlushDelayMs), safeCushion - bufferedMs)
        return max(Self.minimumFlushDelayMs, Int(ceil(remainingMs)))
    }

    /// Sniffs common audio container magic bytes so `AVAudioFile` gets an accurate format hint.
    static func sniffAudioFileExtension(for data: Data) -> String {
        guard data.count >= 4 else { return "wav" }
        return data.withUnsafeBytes { buf in
            let b0 = buf[0], b1 = buf[1], b2 = buf[2], b3 = buf[3]
            if b0 == 0x52 && b1 == 0x49 && b2 == 0x46 && b3 == 0x46 { // RIFF
                return "wav"
            }
            if b0 == 0x49 && b1 == 0x44 && b2 == 0x33 { // ID3
                return "mp3"
            }
            if b0 == 0x63 && b1 == 0x61 && b2 == 0x66 && b3 == 0x66 { // caff
                return "caf"
            }
            if b0 == 0x4F && b1 == 0x67 && b2 == 0x67 && b3 == 0x53 { // OggS
                return "ogg"
            }
            if b0 == 0x66 && b1 == 0x4C && b2 == 0x61 && b3 == 0x43 { // fLaC
                return "flac"
            }
            if buf.count >= 8 && buf[4] == 0x66 && buf[5] == 0x74 && buf[6] == 0x79 && buf[7] == 0x70 { // ftyp
                return "m4a"
            }
            if b0 == 0xFF && (b1 & 0xF6) == 0xF0 { // ADTS AAC sync
                return "aac"
            }
            if b0 == 0xFF && (b1 & 0xE0) == 0xE0 { // MPEG frame sync
                return "mp3"
            }
            return "mp3"
        }
    }

    /// True when playback cannot acoustically leak into the microphone on this route:
    /// isolated earbuds/headphones, Shared AirPods stereo pan-split, or DualRoute with no
    /// speaker-lane playback. No active earbud buffer precondition: `modelResponding` can flip
    /// true from simultaneous `outputTranscript` streaming before the first PCM buffer arrives.
    static func isEarbudOnlyPlaybackMode(
        config: AudioCaptureConfig,
        activeSpeakerAudibleBuffers: Int,
        activeEarbudBuffers _: Int
    ) -> Bool {
        config.headsetOutputIsolated
            || config.stereoEarbudSplitActive
            || (config.dualRouteSplitActive && activeSpeakerAudibleBuffers == 0)
    }

    private static func monotonicNowMs() -> Double {
        ProcessInfo.processInfo.systemUptime * 1000.0
    }

    private func currentMonotonicNowMs() -> Double {
        if let host = self.host {
            return host.currentMonotonicNowMs()
        }
        let now = Self.monotonicNowMs()
        return now.isFinite ? now : Self.monotonicNowMs()
    }

    private func clearModelRespondingLocked(_ state: inout EngineState) -> Bool {
        if let host = self.host {
            return host.clearModelRespondingLocked(&state)
        }
        let wasResponding = state.modelResponding
        state.modelResponding = false
        state.modelRespondingAtMs = 0
        state.modelRespondingFirstSetAtMs = nil
        state.modelRespondingDeadlineMs = 0
        state.modelRespondingDeadlineScheduledAtMs = 0
        state.modelRespondingDeadlineWorkItem?.cancel()
        state.modelRespondingDeadlineWorkItem = nil
        state.modelRespondingDeadlineGeneration &+= 1
        return wasResponding
    }

    private func expireModelRespondingIfDeadlineElapsedLocked(
        _ state: inout EngineState,
        nowMs: Double,
        ignoring kind: PlaybackLaneKind?
    ) -> Bool {
        if let host = self.host {
            return host.expireModelRespondingIfDeadlineElapsedLocked(
                &state,
                nowMs: nowMs,
                ignoring: kind
            )
        }
        var effectiveDeadlineMs: Double?
        if state.modelRespondingDeadlineMs > 0 {
            effectiveDeadlineMs = state.modelRespondingDeadlineMs
        }
        if let firstSetAtMs = state.modelRespondingFirstSetAtMs {
            let absoluteDeadlineMs = firstSetAtMs + LiveAudioEngine.modelRespondingMaxLifetimeMs
            effectiveDeadlineMs = effectiveDeadlineMs.map { min($0, absoluteDeadlineMs) }
                ?? absoluteDeadlineMs
        }
        guard state.modelResponding,
              let effectiveDeadlineMs,
              nowMs >= effectiveDeadlineMs else {
            return false
        }
        let absoluteCapElapsed: Bool = {
            guard let firstSetAtMs = state.modelRespondingFirstSetAtMs else { return false }
            return nowMs >= firstSetAtMs + LiveAudioEngine.modelRespondingMaxLifetimeMs
        }()
        guard absoluteCapElapsed || !hasPendingPlaybackBuffers(state, ignoring: kind) else {
            return false
        }
        _ = clearModelRespondingLocked(&state)
        state.modelRespondingTimeoutCount += 1
        return true
    }
}
