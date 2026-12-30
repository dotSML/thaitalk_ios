import KhuuCore
import AVFAudio
import Foundation
import os
import XCTest
@testable import Khuu

final class NativeAudioUpgradeTests: XCTestCase {
    func testDualRouteTopologyComputesAndReconcilesChannelMapsAcrossHardwareLayouts() {
        let speakerOnly = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 1),
        ])
        XCTAssertFalse(speakerOnly.supportsIndependentSplit)
        XCTAssertEqual(speakerOnly.primarySpeakerChannels, [0])
        XCTAssertTrue(speakerOnly.secondaryEarbudChannels.isEmpty)

        // Stereo built-in speaker (0,1) + Bluetooth HFP (2)
        let dualHfp = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 2),
            (.bluetoothHFP, 1),
        ])
        XCTAssertTrue(dualHfp.supportsIndependentSplit)
        XCTAssertEqual(dualHfp.primarySpeakerChannels, [0, 1])
        XCTAssertEqual(dualHfp.secondaryEarbudChannels, [2])
        XCTAssertEqual(DualRouteChannelTopology.buildSplitChannelMap(for: dualHfp), [0, 0, 1])

        // Reconcile nil channel counts on stereo built-in speaker + mono HFP with 3 hardware channels
        let reconciled = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: [(.builtInSpeaker, nil), (.bluetoothHFP, 1)],
            totalOutputChannels: 3
        )
        XCTAssertEqual(reconciled.count, 2)
        XCTAssertEqual(reconciled[0].1, 2)
        XCTAssertEqual(reconciled[1].1, 1)
        let reconciledTopo = DualRouteChannelTopology.compute(outputs: reconciled)
        XCTAssertEqual(DualRouteChannelTopology.buildSplitChannelMap(for: reconciledTopo), [0, 0, 1])

        // Built-in speaker (0) + Bluetooth LE stereo AirPods (1,2)
        let dualBtLe = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 1),
            (.bluetoothLE, 2),
        ])
        XCTAssertTrue(dualBtLe.supportsIndependentSplit)
        XCTAssertEqual(DualRouteChannelTopology.buildSplitChannelMap(for: dualBtLe), [0, 1, 1])
    }

    func testDualRouteTopologyExcludesBluetoothA2DPAsSecondaryEarbudPort() {
        let a2dpOnly = DualRouteChannelTopology.compute(outputs: [
            (.builtInSpeaker, 2),
            (.bluetoothA2DP, 2),
        ])
        XCTAssertFalse(
            a2dpOnly.supportsIndependentSplit,
            "A2DP is not a DualRoute secondary earbud port; it must not enable independent channel splitting"
        )
        XCTAssertEqual(a2dpOnly.primarySpeakerChannels, [0, 1])
        XCTAssertTrue(a2dpOnly.secondaryEarbudChannels.isEmpty)
        XCTAssertEqual(a2dpOnly.totalOutputChannels, 4)
        XCTAssertTrue(DualRouteChannelTopology.buildSplitChannelMap(for: a2dpOnly).isEmpty)

        let splitCases: [(port: AVAudioSession.Port, earbudChannels: Int, expectedMap: [Int32])] = [
            (.bluetoothHFP, 1, [0, 0, 1]),
            (.bluetoothLE, 2, [0, 0, 1, 1]),
            (.headphones, 2, [0, 0, 1, 1]),
        ]
        for splitCase in splitCases {
            let topology = DualRouteChannelTopology.compute(outputs: [
                (.builtInSpeaker, 2),
                (splitCase.port, splitCase.earbudChannels),
            ])
            XCTAssertTrue(
                topology.supportsIndependentSplit,
                "\(splitCase.port.rawValue) must count as a DualRoute secondary earbud port"
            )
            XCTAssertEqual(topology.primarySpeakerChannels, [0, 1])
            XCTAssertEqual(
                topology.secondaryEarbudChannels,
                Array(2..<(2 + splitCase.earbudChannels))
            )
            XCTAssertEqual(
                DualRouteChannelTopology.buildSplitChannelMap(for: topology),
                splitCase.expectedMap
            )
        }
    }

    func testDualRouteReconcileAssignsRemainderAndClampsExcessToTotalChannels() {
        // All ports report explicit counts below the hardware total: remainder goes to the trailing port.
        let explicitUnderflow = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: [(.builtInSpeaker, 2), (.bluetoothHFP, 1)],
            totalOutputChannels: 4
        )
        XCTAssertEqual(explicitUnderflow.count, 2)
        XCTAssertEqual(explicitUnderflow.map { $0.1 }.reduce(0, +), 4)
        XCTAssertEqual(explicitUnderflow[0].1, 2)
        XCTAssertEqual(explicitUnderflow[1].1, 2)

        // All ports report explicit counts exceeding the hardware total: excess is clamped from trailing ports.
        let explicitOverflow = DualRouteChannelTopology.reconcileOutputChannelCounts(
            outputs: [(.builtInSpeaker, 4), (.bluetoothHFP, 2)],
            totalOutputChannels: 3
        )
        XCTAssertEqual(explicitOverflow.count, 2)
        XCTAssertEqual(explicitOverflow.map { $0.1 }.reduce(0, +), 3)
        XCTAssertEqual(explicitOverflow[0].1, 2)
        XCTAssertEqual(explicitOverflow[1].1, 1)
    }

    @MainActor
    func testNarrowbandDetectionDistinguishes8kHzCVSDFrom16kHzWidebandHFP() {
        // 8 kHz Bluetooth HFP CVSD is narrowband
        XCTAssertTrue(AudioRouteController.isNarrowbandSampleRate(8_000, isBluetoothRoute: true, isCarAudioRoute: false))
        // 16 kHz AirPods wideband HFP mSBC is NOT narrowband!
        XCTAssertFalse(AudioRouteController.isNarrowbandSampleRate(16_000, isBluetoothRoute: true, isCarAudioRoute: false))
        // 48 kHz built-in / A2DP is NOT narrowband
        XCTAssertFalse(AudioRouteController.isNarrowbandSampleRate(48_000, isBluetoothRoute: true, isCarAudioRoute: false))
        // 8 kHz Car Audio is narrowband, 16 kHz CarPlay wideband is NOT narrowband
        XCTAssertTrue(AudioRouteController.isNarrowbandSampleRate(8_000, isBluetoothRoute: false, isCarAudioRoute: true))
        XCTAssertFalse(AudioRouteController.isNarrowbandSampleRate(16_000, isBluetoothRoute: false, isCarAudioRoute: true))
        // Non-BT/non-Car route is never narrowband BT
        XCTAssertFalse(AudioRouteController.isNarrowbandSampleRate(8_000, isBluetoothRoute: false, isCarAudioRoute: false))
    }

    @MainActor
    func testDualRouteAccessoryDiscoveryFindsAirPodsInTabletopAndIdleRoutes() {
        // Tabletop mode keeps built-in speaker output but exposes AirPods HFP as an available input.
        XCTAssertTrue(AudioSessionCoordinator.hasEligibleDualRouteAccessory(
            availableInputPorts: [.builtInMic, .bluetoothHFP],
            currentOutputPorts: [.builtInSpeaker]
        ))
        // Idle soloAmbient route exposes AirPods only as a Bluetooth A2DP output.
        XCTAssertTrue(AudioSessionCoordinator.hasEligibleDualRouteAccessory(
            availableInputPorts: [.builtInMic],
            currentOutputPorts: [.bluetoothA2DP]
        ))
        // Built-in mic + speaker alone are not a DualRoute secondary accessory.
        XCTAssertFalse(AudioSessionCoordinator.hasEligibleDualRouteAccessory(
            availableInputPorts: [.builtInMic],
            currentOutputPorts: [.builtInSpeaker]
        ))
    }

    @MainActor
    func testSharedAirPodsRequiresStereoHeadphoneOutput() {
        XCTAssertTrue(AudioRouteController.hasStereoEarbudOutput(
            outputs: [(.bluetoothA2DP, nil)],
            totalOutputChannels: 2
        ))
        XCTAssertTrue(AudioRouteController.hasStereoEarbudOutput(
            outputs: [(.headphones, 2)],
            totalOutputChannels: 2
        ))
        // HFP is mono and collapses the left/right channel split.
        XCTAssertFalse(AudioRouteController.hasStereoEarbudOutput(
            outputs: [(.bluetoothHFP, 1)],
            totalOutputChannels: 1
        ))
        // Built-in speaker / receiver is not a stereo earbud route.
        XCTAssertFalse(AudioRouteController.hasStereoEarbudOutput(
            outputs: [(.builtInSpeaker, 2)],
            totalOutputChannels: 2
        ))
    }

    @MainActor
    func testSharedAirPodsRouteStateDistinguishesStereoPendingAndNoHeadphones() {
        XCTAssertEqual(
            AudioRouteController.sharedAirPodsRouteState(
                outputs: [(.bluetoothA2DP, nil)],
                totalOutputChannels: 2
            ),
            .stereoReady
        )
        XCTAssertEqual(
            AudioRouteController.sharedAirPodsRouteState(
                outputs: [(.headphones, 2)],
                totalOutputChannels: 2
            ),
            .stereoReady
        )
        // AirPods still on mono HFP while the Bluetooth link negotiates A2DP.
        XCTAssertEqual(
            AudioRouteController.sharedAirPodsRouteState(
                outputs: [(.bluetoothHFP, 1)],
                totalOutputChannels: 1
            ),
            .headphoneConnectedWaitingForStereo
        )
        // An A2DP route momentarily reporting mono is pending, not a hard failure.
        XCTAssertEqual(
            AudioRouteController.sharedAirPodsRouteState(
                outputs: [(.bluetoothA2DP, nil)],
                totalOutputChannels: 1
            ),
            .headphoneConnectedWaitingForStereo
        )
        XCTAssertEqual(
            AudioRouteController.sharedAirPodsRouteState(
                outputs: [(.builtInSpeaker, 2)],
                totalOutputChannels: 2
            ),
            .noHeadphoneOutput
        )
    }

    func testSharedAirPodsRoutingSendsEachLanguageToItsWearersEar() {
        // English speaker wears the left AirPod: English translations go left, Thai goes right.
        XCTAssertEqual(
            SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: .en,
                leftEarbudWearer: .partner,
                partnerLanguage: .en
            ),
            .earbudsOnly
        )
        XCTAssertEqual(
            SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: .th,
                leftEarbudWearer: .partner,
                partnerLanguage: .en
            ),
            .speakerOnly
        )
        // Thai speaker wears the left AirPod: Thai translations go left, English goes right.
        XCTAssertEqual(
            SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: .th,
                leftEarbudWearer: .thai,
                partnerLanguage: .en
            ),
            .earbudsOnly
        )
        XCTAssertEqual(
            SharedAirPodsSplitRouting.outputBus(
                forTargetLanguage: .en,
                leftEarbudWearer: .thai,
                partnerLanguage: .en
            ),
            .speakerOnly
        )
    }

    func testAmbientSoundTrackerDetectsSpeechRejectsNoiseAndResetsStreakInDeadband() {
        var tracker = AmbientSoundTracker()

        // Sustained speech rises above processor speech threshold
        var snap = AmbientSoundSnapshot.neutral
        for i in 0..<4 {
            snap = tracker.ingest(
                speechConfidence: 0.88,
                noiseConfidence: 0.05,
                noiseFloor: 0.004,
                nowMs: Double(i * 300)
            )
        }
        XCTAssertTrue(snap.isProcessorSpeech)
        XCTAssertFalse(snap.isRejectedNoise)
        XCTAssertFalse(snap.isAmbientNoisy)

        // Intermittent noisy sample followed by deadband must reset noisy streak timer
        _ = tracker.ingest(speechConfidence: 0.0, noiseConfidence: 0.9, noiseFloor: 0.025, nowMs: 1000)
        // Deadband sample (noiseFloor = 0.015 is between 0.012 and 0.018; smoothedNoise drops into deadband)
        for t in [1500.0, 2000.0, 2500.0] {
            _ = tracker.ingest(speechConfidence: 0.1, noiseConfidence: 0.38, noiseFloor: 0.015, nowMs: t)
        }
        // A single noisy blip at 4000ms must NOT immediately flip ambientNoisy because deadband reset the streak!
        let blip = tracker.ingest(speechConfidence: 0.0, noiseConfidence: 0.9, noiseFloor: 0.025, nowMs: 4000)
        XCTAssertFalse(blip.isAmbientNoisy)

        // Sustained noise >= 2.5s DOES flip ambientNoisy
        for i in 1...8 {
            snap = tracker.ingest(
                speechConfidence: 0.04,
                noiseConfidence: 0.90,
                noiseFloor: 0.024,
                nowMs: 4000 + Double(i * 400)
            )
        }
        XCTAssertTrue(snap.isRejectedNoise)
        XCTAssertTrue(snap.isAmbientNoisy)

        // Quiet environment must sustain >= 2.5s before clearing ambientNoisy
        let stillNoisy = tracker.ingest(speechConfidence: 0.05, noiseConfidence: 0.05, noiseFloor: 0.003, nowMs: 8000)
        XCTAssertTrue(stillNoisy.isAmbientNoisy)

        for i in 1...12 {
            snap = tracker.ingest(
                speechConfidence: 0.05,
                noiseConfidence: 0.05,
                noiseFloor: 0.003,
                nowMs: 8000 + Double(i * 500)
            )
        }
        XCTAssertFalse(snap.isAmbientNoisy)
    }

    func testAudioContainerExtensionSnifferIdentifiesCommonFormats() {
        XCTAssertEqual(LiveAudioEngine.sniffAudioFileExtension(for: Data([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0])), "wav")
        XCTAssertEqual(LiveAudioEngine.sniffAudioFileExtension(for: Data([0x49, 0x44, 0x33, 0x03])), "mp3")
        XCTAssertEqual(LiveAudioEngine.sniffAudioFileExtension(for: Data([0xFF, 0xFB, 0x90, 0x64])), "mp3")
        XCTAssertEqual(LiveAudioEngine.sniffAudioFileExtension(for: Data([0xFF, 0xF1, 0x50, 0x80])), "aac")
        XCTAssertEqual(LiveAudioEngine.sniffAudioFileExtension(for: Data([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])), "m4a")
        XCTAssertEqual(LiveAudioEngine.sniffAudioFileExtension(for: Data([0x63, 0x61, 0x66, 0x66])), "caf")
    }

    func testInMemoryWavDecoderParsesStandardAndChunkedWav() throws {
        let samples: [Float] = (0..<480).map { 0.4 * sinf(Float($0) * 0.12) }
        let encoded = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(samples)
        let pcmData = try XCTUnwrap(Data(base64Encoded: encoded.base64))
        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: pcmData, sampleRate: 24_000)

        let decoded = try XCTUnwrap(PCMCodec.decodeWavToFloat32PCM(wav))
        XCTAssertEqual(decoded.sampleRate, 24_000)
        XCTAssertEqual(decoded.channels, 1)
        XCTAssertEqual(decoded.samples.count, 480)
        XCTAssertEqual(decoded.samples[10], samples[10], accuracy: 0.001)

        var chunked = Data()
        chunked.append(wav.prefix(36))
        chunked.append(contentsOf: "JUNK".utf8)
        var junkSize = UInt32(4).littleEndian
        withUnsafeBytes(of: &junkSize) { chunked.append(contentsOf: $0) }
        chunked.append(Data([1, 2, 3, 4]))
        chunked.append(wav.dropFirst(36))
        var totalPayload = UInt32(chunked.count - 8).littleEndian
        withUnsafeBytes(of: &totalPayload) { chunked.replaceSubrange(4..<8, with: $0) }

        let decodedChunked = try XCTUnwrap(PCMCodec.decodeWavToFloat32PCM(chunked))
        XCTAssertEqual(decodedChunked.samples.count, 480)
        XCTAssertEqual(decodedChunked.samples[25], samples[25], accuracy: 0.001)

        XCTAssertNil(PCMCodec.decodeWavToFloat32PCM(Data("NOT_A_WAV".utf8)))
    }

    func testLegacySettingsAndDevConfigDecodeWithNewDefaults() throws {
        let legacyUserJson = Data("""
        {"partnerLanguage":"et","enSpeakerName":"Sten","thSpeakerName":"May","autoPlayAudio":true}
        """.utf8)
        let settings = try JSONDecoder().decode(UserSettings.self, from: legacyUserJson)
        XCTAssertEqual(settings.partnerLanguage, .et)
        XCTAssertEqual(settings.dualRouteOutputPolicy, .splitByLanguage)
        XCTAssertEqual(settings.dualRouteWearer, .partner)
        XCTAssertTrue(settings.hapticsEnabled)
        XCTAssertTrue(settings.offlineFallbackEnabled)
        XCTAssertTrue(settings.autoCarAudioProfile)
        XCTAssertTrue(settings.carPlayLiveActivityEnabled)

        // Legacy persisted `nowPlayingEnabled` is ignored cleanly while remaining fields decode.
        let legacyNowPlayingJson = Data("""
        {"partnerLanguage":"et","enSpeakerName":"Sten","nowPlayingEnabled":false,"hapticsEnabled":false}
        """.utf8)
        let legacyNowPlaying = try JSONDecoder().decode(UserSettings.self, from: legacyNowPlayingJson)
        XCTAssertEqual(legacyNowPlaying.partnerLanguage, .et)
        XCTAssertEqual(legacyNowPlaying.enSpeakerName, "Sten")
        XCTAssertFalse(legacyNowPlaying.hapticsEnabled)
        XCTAssertTrue(legacyNowPlaying.offlineFallbackEnabled)

        let legacyDevJson = Data("""
        {"echoCancellation":false,"highPassCutoffHz":80}
        """.utf8)
        let dev = try JSONDecoder().decode(ClientDevConfig.self, from: legacyDevJson)
        XCTAssertFalse(dev.echoCancellation)
        XCTAssertEqual(dev.highPassCutoffHz, 80)
        XCTAssertFalse(dev.voiceProcessingAGC)
        XCTAssertFalse(dev.vpioAdvancedDucking)
        XCTAssertEqual(dev.tabletopSessionMode, "videoChat")
        XCTAssertTrue(dev.neuralVadEnabled)
        XCTAssertTrue(dev.ambientSoundAnalysisEnabled)
        XCTAssertTrue(dev.binaryAudioEnabled)
    }

    func testStageAVpioDefaultsDuckingAndTeardownOrder() {
        XCTAssertFalse(SessionConnectionStore.defaultVoiceProcessingAGC(for: .tabletopSpeakerphone, gatheringMode: false))
        XCTAssertFalse(SessionConnectionStore.defaultVoiceProcessingAGC(for: .headsetEarbuds, gatheringMode: true))
        XCTAssertFalse(SessionConnectionStore.defaultVoiceProcessingAGC(for: .dualRouteWhisper, gatheringMode: false))
        XCTAssertTrue(SessionConnectionStore.defaultVoiceProcessingAGC(for: .headsetEarbuds, gatheringMode: false))
        XCTAssertTrue(SessionConnectionStore.defaultVoiceProcessingAGC(for: .carAudio, gatheringMode: false))

        let defaultDuck = LiveAudioEngine.makeOtherAudioDuckingConfiguration(advancedDuckingEnabled: false)
        XCTAssertFalse(defaultDuck.enableAdvancedDucking.boolValue)
        XCTAssertEqual(defaultDuck.duckingLevel, .min)

        let abDuck = LiveAudioEngine.makeOtherAudioDuckingConfiguration(advancedDuckingEnabled: true)
        XCTAssertTrue(abDuck.enableAdvancedDucking.boolValue)
        XCTAssertEqual(abDuck.duckingLevel, .default)

        // iOS 18+ safe teardown order disables VPIO strictly BEFORE stopping the engine.
        let steps = OSAllocatedUnfairLock(initialState: [EngineTeardownStep]())
        let engine = AVAudioEngine()
        LiveAudioEngine.safeStopAndTeardownEngine(engine, players: []) { step in
            steps.withLock { $0.append(step) }
        }
        let recorded = steps.withLock { $0 }
        let disableIdx = recorded.firstIndex(of: .disableVPIO)
        let stopIdx = recorded.firstIndex(of: .stopEngine)
        XCTAssertNotNil(disableIdx)
        XCTAssertNotNil(stopIdx)
        if let disableIdx, let stopIdx {
            XCTAssertLessThan(disableIdx, stopIdx, "setVoiceProcessingEnabled(false) must run before engine.stop()")
        }
    }


    func testNewClientAudioAndCaptionDefaultsMatchZeroDriftContract() {
        let cfg = ClientDevConfig()
        XCTAssertEqual(cfg.speechGatePreRollMs, 400)
        XCTAssertEqual(cfg.speechGateMinOnsetMs, 40)
        XCTAssertEqual(cfg.echoDecayMinMs, 360)
        XCTAssertEqual(cfg.echoPostPlaybackGateMs, 360)
        XCTAssertEqual(cfg.uncertainConfidenceThreshold, 0.75)

        let capture = AudioCaptureConfig()
        XCTAssertEqual(capture.echoPostPlaybackGateMs, 360)
        let shield = AdaptiveEchoShield()
        XCTAssertEqual(AdaptiveEchoShield.decayMinDefaultMs, 360)
        XCTAssertEqual(AdaptiveEchoShield.postPlaybackGateDefaultMs, 360)
        XCTAssertFalse(shield.evaluate(EchoShieldInput(
            nowMs: 1000,
            turnMode: "manual",
            voiceOutputMuted: false,
            modelResponding: false,
            modelRespondingAtMs: 0,
            activeLiveSourcesCount: 0,
            isExternalPlaybackActive: false,
            playbackEndedAtMs: 0,
            forcedHoldUntilMs: 0,
            frameRms: 0.01,
            noiseFloor: 0.004
        )).shielded)
    }

    @MainActor
    func testExternalEchoWideningDefaultsAreSafeBeforeAnyRouteChange() {
        let route = AudioRouteController()
        XCTAssertFalse(route.isExternalPlaybackRoute)
        XCTAssertFalse(route.requiresEchoWidening)
        XCTAssertNil(route.echoProtectionAdvice)
    }

    func testOfflineTranslationSupportsOnlyEnThPair() {
        XCTAssertTrue(OfflineTranslationService.supportsPair(source: .en, target: .th))
        XCTAssertTrue(OfflineTranslationService.supportsPair(source: .th, target: .en))
        XCTAssertFalse(OfflineTranslationService.supportsPair(source: .et, target: .th))
        XCTAssertFalse(OfflineTranslationService.supportsPair(source: .th, target: .et))
    }

    @MainActor
    func testSharedAudioEngineOwnershipLeaseRejectsStaleRelease() {
        let engine = LiveAudioEngine()
        let conversation = engine.acquireOwnership(
            .conversation,
            callbacks: AudioEngineCallbacks(onCaptureFrame: { _ in })
        )
        let walkie = engine.acquireOwnership(
            .walkie,
            callbacks: AudioEngineCallbacks(onCaptureFrame: { _ in })
        )

        // A superseded owner releasing its stale lease must not clear the active walkie callbacks.
        engine.releaseOwnership(conversation)
        XCTAssertNotNil(engine.onCaptureFrame)

        engine.releaseOwnership(walkie)
        XCTAssertNil(engine.onCaptureFrame)
    }

    @MainActor
    func testOfflineSpeakingStateHookFollowsSpeakAndStop() {
        let service = OfflineTranslationService()
        var states: [Bool] = []
        service.onSpeakingStateChanged = { states.append($0) }

        service.speak("hello", language: .en)
        XCTAssertEqual(states.first, true)

        service.stopSpeaking()
        XCTAssertEqual(states.last, false)
        XCTAssertFalse(service.hasPendingOfflineWorkForTesting)

        service.cancelPendingWork()
        XCTAssertFalse(service.hasPendingOfflineWorkForTesting)
    }

    @MainActor
    func testOfflineConcurrentTranslationWaitersAreDisplacedAndCancelled() async throws {
        let service = OfflineTranslationService()
        await service.refreshPackStatus()
        guard service.packStatus != .installed, service.packStatus != .unsupported else {
            throw XCTSkip("Offline pack is not downloadable in this simulator; waiter path not exercised.")
        }

        let first = Task { @MainActor in
            try await service.translateText("first", sourceLang: .en, targetLang: .th)
        }
        let deadline = Date().addingTimeInterval(3)
        while !service.hasPendingOfflineWorkForTesting && Date() < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        guard service.hasPendingOfflineWorkForTesting else {
            first.cancel()
            throw XCTSkip("Offline translation did not enter the .translationTask waiter path.")
        }

        let second = Task { @MainActor in
            try await service.translateText("second", sourceLang: .en, targetLang: .th)
        }
        do {
            _ = try await first.value
            XCTFail("Expected the superseded waiter to throw CancellationError")
        } catch is CancellationError {
            // expected: the second call displaces the first waiter cleanly
        } catch {
            XCTFail("Unexpected error from superseded waiter: \(error)")
        }

        XCTAssertTrue(service.hasPendingOfflineWorkForTesting)
        service.cancelPendingWork()
        do {
            _ = try await second.value
            XCTFail("Expected the pending waiter to throw CancellationError on teardown")
        } catch is CancellationError {
            // expected
        } catch {
            XCTFail("Unexpected error from pending waiter: \(error)")
        }
        XCTAssertFalse(service.hasPendingOfflineWorkForTesting)
    }

    func testVPIOFallbackDegradesCleanlyWithoutCrashing() {
        let engine = LiveAudioEngine()
        engine.sessionFormatValidatorForTesting = { true }
        let attempts = OSAllocatedUnfairLock<[Bool]>(initialState: [])
        engine.buildGraphAttemptObserverForTesting = { enableVPIO in
            attempts.withLock { $0.append(enableVPIO) }
        }
        engine.vpioEnableHookForTesting = {
            NSException(
                name: .init("com.apple.coreaudio.avfaudio"),
                reason: "simulated VPIO failure",
                userInfo: nil
            ).raise()
        }

        _ = try? engine.prepareEngineForTesting()

        XCTAssertEqual(attempts.withLock { $0 }, [true, false])
        XCTAssertFalse(engine.isVoiceProcessingActive)
        LiveAudioEngine.safeStopAndTeardownEngine(nil, players: [])
    }

    func testVoiceProcessingMultichannelConverterMapsToFirstVoiceChannel() throws {
        // VPIO can expose multichannel input; without an explicit channel map, the
        // multichannel -> mono conversion can produce silence with no converter error.
        let stereo = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 48_000,
            channels: 2,
            interleaved: false
        ))
        let mono16k = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            channels: 1,
            interleaved: false
        ))
        let converter = try XCTUnwrap(LiveAudioEngine.makeAudioConverter(from: stereo, to: mono16k))
        XCTAssertEqual(converter.channelMap.map(\.intValue), [0])

        let mono48k = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 48_000,
            channels: 1,
            interleaved: false
        ))
        XCTAssertNotNil(LiveAudioEngine.makeAudioConverter(from: mono48k, to: mono16k))
    }

    func testAmbientSoundAnalyzerSuspendsInBackgroundAndMarksRebuildAfterFailure() throws {
        let analyzer = AmbientSoundAnalyzer()
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 16_000,
            channels: 1,
            interleaved: false
        ))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320))
        buffer.frameLength = 320

        analyzer.setBackgroundSuspended(true)
        XCTAssertTrue(analyzer.isBackgroundSuspendedForTesting)
        XCTAssertEqual(analyzer.currentSnapshot(), .neutral)

        // Submitting buffers or configuring while backgrounded must not schedule GPU inference
        // and must mark the analyzer for lazy rebuild upon foreground resume.
        analyzer.configure(format: format)
        analyzer.submitBuffer(buffer)
        analyzer.drainQueueForTesting()
        XCTAssertTrue(analyzer.needsAnalyzerRebuildForTesting)

        analyzer.setBackgroundSuspended(false)
        analyzer.drainQueueForTesting()
        XCTAssertFalse(analyzer.isBackgroundSuspendedForTesting)

        // A transient classification failure must also arm lazy analyzer rebuild.
        analyzer.simulateClassificationFailureForTesting()
        XCTAssertTrue(analyzer.needsAnalyzerRebuildForTesting)
        analyzer.reset()
        analyzer.drainQueueForTesting()
    }

    func testVoiceProcessingBypassCoversDualRouteAndSharedAirPodsActivation() {
        XCTAssertTrue(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .sharedAirPods,
            effectiveProfile: .sharedAirPods,
            isSessionActivating: false,
            isSharedAirPodsSessionConfigured: true
        ))
        XCTAssertTrue(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .sharedAirPods,
            effectiveProfile: .tabletopSpeakerphone,
            isSessionActivating: true,
            isSharedAirPodsSessionConfigured: false
        ))
        XCTAssertTrue(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .sharedAirPods,
            effectiveProfile: .tabletopSpeakerphone,
            isSessionActivating: false,
            isSharedAirPodsSessionConfigured: true
        ))
        XCTAssertFalse(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .sharedAirPods,
            effectiveProfile: .tabletopSpeakerphone,
            isSessionActivating: false,
            isSharedAirPodsSessionConfigured: false
        ))

        XCTAssertTrue(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .dualRouteWhisper,
            effectiveProfile: .dualRouteWhisper,
            isSessionActivating: false,
            isSharedAirPodsSessionConfigured: false
        ))
        XCTAssertTrue(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .dualRouteWhisper,
            effectiveProfile: .tabletopSpeakerphone,
            isSessionActivating: true,
            isSharedAirPodsSessionConfigured: false
        ))
        XCTAssertFalse(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .dualRouteWhisper,
            effectiveProfile: .tabletopSpeakerphone,
            isSessionActivating: false,
            isSharedAirPodsSessionConfigured: false
        ))

        for vpioProfile in [KhuuAudioProfile.tabletopSpeakerphone, .headsetEarbuds, .carAudio] {
            XCTAssertFalse(SessionConnectionStore.shouldBypassVoiceProcessing(
                activeProfile: vpioProfile,
                effectiveProfile: vpioProfile,
                isSessionActivating: false,
                isSharedAirPodsSessionConfigured: false
            ))
        }
    }

    func testVoiceProcessingBypassHonorsDualRouteSessionConfiguredWhileSettling() {
        for effectiveProfile in [KhuuAudioProfile.tabletopSpeakerphone, .dualRouteWhisper] {
            XCTAssertTrue(SessionConnectionStore.shouldBypassVoiceProcessing(
                activeProfile: .dualRouteWhisper,
                effectiveProfile: effectiveProfile,
                isSessionActivating: false,
                isSharedAirPodsSessionConfigured: false,
                isDualRouteSessionConfigured: true
            ))
        }
        XCTAssertFalse(SessionConnectionStore.shouldBypassVoiceProcessing(
            activeProfile: .dualRouteWhisper,
            effectiveProfile: .tabletopSpeakerphone,
            isSessionActivating: false,
            isSharedAirPodsSessionConfigured: false,
            isDualRouteSessionConfigured: false
        ))
    }

    func testDownmixNonVpioMultichannelBufferHandlesDualRouteSumMuteAndAverage() throws {
        let stereoFormat = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: 48_000,
            channels: 2,
            interleaved: false
        ))
        func makeStereoBuffer(channel0: [Float], channel1: [Float]) throws -> AVAudioPCMBuffer {
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(
                pcmFormat: stereoFormat,
                frameCapacity: AVAudioFrameCount(channel0.count)
            ))
            buffer.frameLength = AVAudioFrameCount(channel0.count)
            let channels = try XCTUnwrap(buffer.floatChannelData)
            for index in channel0.indices {
                channels[0][index] = channel0[index]
                channels[1][index] = channel1[index]
            }
            return buffer
        }
        func monoValues(of buffer: AVAudioPCMBuffer) throws -> [Float] {
            XCTAssertEqual(buffer.format.channelCount, 1)
            let channel = try XCTUnwrap(buffer.floatChannelData?[0])
            return (0..<Int(buffer.frameLength)).map { channel[$0] }
        }

        // DualRoute split active, primary speaker mic not muted: sum both mics and clamp to [-1, 1].
        let summed = AudioCapturePipeline.downmixNonVpioMultichannelBufferIfNeeded(
            try makeStereoBuffer(
                channel0: [0.25, 0.9, -0.9],
                channel1: [0.35, 0.9, -0.9]
            ),
            dualRouteSplitActive: true,
            mutePrimarySpeakerMic: false
        )
        let summedMono = try monoValues(of: summed)
        XCTAssertEqual(summedMono.count, 3)
        XCTAssertEqual(summedMono[0], 0.60, accuracy: 1e-5)
        XCTAssertEqual(summedMono[1], 1.0, accuracy: 1e-5)
        XCTAssertEqual(summedMono[2], -1.0, accuracy: 1e-5)

        // DualRoute split active with speaker playing: mute channel 0 bleed, keep only AirPods mic ch 1.
        let muted = AudioCapturePipeline.downmixNonVpioMultichannelBufferIfNeeded(
            try makeStereoBuffer(
                channel0: [0.40, 0.40],
                channel1: [0.30, 0.30]
            ),
            dualRouteSplitActive: true,
            mutePrimarySpeakerMic: true
        )
        let mutedMono = try monoValues(of: muted)
        XCTAssertEqual(mutedMono.count, 2)
        for sample in mutedMono {
            XCTAssertEqual(sample, 0.30, accuracy: 1e-5)
        }

        // Non-DualRoute multichannel input is averaged to mono.
        let averaged = AudioCapturePipeline.downmixNonVpioMultichannelBufferIfNeeded(
            try makeStereoBuffer(
                channel0: [0.20, 0.50],
                channel1: [0.60, 0.10]
            ),
            dualRouteSplitActive: false,
            mutePrimarySpeakerMic: false
        )
        let averagedMono = try monoValues(of: averaged)
        XCTAssertEqual(averagedMono.count, 2)
        XCTAssertEqual(averagedMono[0], 0.40, accuracy: 1e-5)
        XCTAssertEqual(averagedMono[1], 0.30, accuracy: 1e-5)
    }
}
