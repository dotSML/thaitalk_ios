import KhuuCore
import XCTest

final class AdaptiveEchoShieldTests: XCTestCase {
    private func makeInput(
        nowMs: Double,
        turnMode: String = "auto",
        voiceOutputMuted: Bool = false,
        modelResponding: Bool = false,
        modelRespondingAtMs: Double = 0,
        activeLiveSourcesCount: Int = 0,
        isExternalPlaybackActive: Bool = false,
        playbackEndedAtMs: Double = 0,
        forcedHoldUntilMs: Double = 0,
        frameRms: Double = 0.002,
        noiseFloor: Double = 0.004,
        frameDurationMs: Double = 20,
        fullDuplex: Bool = false,
        externalPlaybackEndedAtMs: Double = 0,
        outputIsolated: Bool = false,
        aecConfirmedOn: Bool = false
    ) -> EchoShieldInput {
        EchoShieldInput(
            nowMs: nowMs,
            turnMode: turnMode,
            voiceOutputMuted: voiceOutputMuted,
            modelResponding: modelResponding,
            modelRespondingAtMs: modelRespondingAtMs,
            activeLiveSourcesCount: activeLiveSourcesCount,
            isExternalPlaybackActive: isExternalPlaybackActive,
            playbackEndedAtMs: playbackEndedAtMs,
            forcedHoldUntilMs: forcedHoldUntilMs,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            frameDurationMs: frameDurationMs,
            fullDuplex: fullDuplex,
            externalPlaybackEndedAtMs: externalPlaybackEndedAtMs,
            outputIsolated: outputIsolated,
            aecConfirmedOn: aecConfirmedOn
        )
    }
    func testManualModeBypassesShield() {
        let shield = AdaptiveEchoShield()
        let decision = shield.evaluate(
            makeInput(
                nowMs: 1000,
                turnMode: "manual",
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 2,
                isExternalPlaybackActive: true,
                forcedHoldUntilMs: 2000,
                frameRms: 0.1,
                noiseFloor: 0.005
            )
        )
        XCTAssertFalse(decision.shielded)
        XCTAssertEqual(decision.reason, .open)
    }

    func testAutoModeEnforcesDecayFloorThenReopensAfterQuietSettle() {
        let shield = AdaptiveEchoShield()
        let endedAt: Double = 1000

        let active = shield.evaluate(
            makeInput(
                nowMs: 950,
                modelResponding: true,
                modelRespondingAtMs: 800,
                activeLiveSourcesCount: 1,
                frameRms: 0.05,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(active.shielded)
        XCTAssertEqual(active.reason, .activePlayback)

        let early = shield.evaluate(
            makeInput(
                nowMs: endedAt + 200,
                playbackEndedAtMs: endedAt,
                frameRms: 0.001,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(early.shielded)
        XCTAssertEqual(early.reason, .decayTail)

        // Non-AEC fallback widens default decay floor to 550 ms (inside 500-800 ms)
        let earlyAfter360 = shield.evaluate(
            makeInput(
                nowMs: endedAt + 420,
                playbackEndedAtMs: endedAt,
                frameRms: 0.003,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(earlyAfter360.shielded)
        XCTAssertEqual(earlyAfter360.reason, .decayTail)

        for step in 0..<2 {
            let settling = shield.evaluate(
                makeInput(
                    nowMs: endedAt + 560 + Double(step * 20),
                    playbackEndedAtMs: endedAt,
                    frameRms: 0.003,
                    noiseFloor: 0.005
                )
            )
            XCTAssertTrue(settling.shielded)
        }

        let reopened = shield.evaluate(
            makeInput(
                nowMs: endedAt + 600,
                playbackEndedAtMs: endedAt,
                frameRms: 0.003,
                noiseFloor: 0.005
            )
        )
        XCTAssertFalse(reopened.shielded)
        XCTAssertTrue(reopened.justReopened)
        XCTAssertEqual(reopened.reason, .open)
    }

    func testDefaultPostPlaybackEchoGateAndNonAecWidenedFloorAndDisarmIsSafe() {
        XCTAssertEqual(AdaptiveEchoShield.decayMinDefaultMs, 360)
        XCTAssertEqual(AdaptiveEchoShield.postPlaybackGateDefaultMs, 360)
        XCTAssertEqual(AdaptiveEchoShield.nonAecDecayMinDefaultMs, 550)
        XCTAssertEqual(AdaptiveEchoShield.routeWidenedNonAecDecayMinDefaultMs, 680)
        let shield = AdaptiveEchoShield()
        let earlyAfter360 = shield.evaluate(
            makeInput(
                nowMs: 1360,
                playbackEndedAtMs: 1000
            )
        )
        XCTAssertTrue(earlyAfter360.shielded)
        XCTAssertEqual(earlyAfter360.reason, .decayTail)
        shield.disarmPostPlaybackGate()
        let afterDisarm = shield.evaluate(
            makeInput(
                nowMs: 1380,
                playbackEndedAtMs: 1000
            )
        )
        XCTAssertFalse(afterDisarm.shielded)
    }

    func testHalfDuplexHonorsExternalPlaybackEndedAtMsTail() {
        let shield = AdaptiveEchoShield()
        // Replay ended at 2000ms while live playbackEndedAtMs is older (500ms)
        let decision = shield.evaluate(
            makeInput(
                nowMs: 2150,
                playbackEndedAtMs: 500,
                frameRms: 0.001,
                externalPlaybackEndedAtMs: 2000
            )
        )
        XCTAssertTrue(decision.shielded)
        XCTAssertEqual(decision.reason, .decayTail)
    }

    func testModelRespondingFourSecondTimeoutAndVoiceOutputMuted() {
        let shield = AdaptiveEchoShield()

        let within4s = shield.evaluate(
            makeInput(
                nowMs: 4999,
                modelResponding: true,
                modelRespondingAtMs: 1000
            )
        )
        XCTAssertTrue(within4s.shielded)
        XCTAssertEqual(within4s.reason, .activePlayback)

        // At >= 4000ms timeout, shield reopens
        let after4s = shield.evaluate(
            makeInput(
                nowMs: 5000,
                modelResponding: true,
                modelRespondingAtMs: 1000
            )
        )
        XCTAssertFalse(after4s.shielded)
        XCTAssertTrue(after4s.justReopened)

        // When voiceOutputMuted is true, modelResponding does NOT shield
        let mutedVoice = shield.evaluate(
            makeInput(
                nowMs: 1500,
                voiceOutputMuted: true,
                modelResponding: true,
                modelRespondingAtMs: 1000
            )
        )
        XCTAssertFalse(mutedVoice.shielded)
    }

    func testFullDuplexForcedHoldAndNoisyRoomDecayMax() {
        let shield = AdaptiveEchoShield(initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 300, decayMaxMs: 700))

        // Full-duplex ignores activeLiveSourcesCount and modelResponding
        let fdLive = shield.evaluate(
            makeInput(
                nowMs: 1000,
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 2,
                playbackEndedAtMs: 950,
                frameRms: 0.05,
                noiseFloor: 0.005,
                fullDuplex: true
            )
        )
        XCTAssertFalse(fdLive.shielded)

        // Forced hold still shields
        let forced = shield.evaluate(
            makeInput(
                nowMs: 1000,
                forcedHoldUntilMs: 1200,
                frameRms: 0.001,
                noiseFloor: 0.005,
                fullDuplex: true
            )
        )
        XCTAssertTrue(forced.shielded)
        XCTAssertEqual(forced.reason, .decayTail)

        // Noisy room stays shielded past decayMinMs until decayMaxMs elapses
        let noisyMid = shield.evaluate(
            makeInput(
                nowMs: 2500, // 500ms after endedAt=2000 (between 300 and 700)
                playbackEndedAtMs: 2000,
                frameRms: 0.09,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(noisyMid.shielded)

        let noisyMax = shield.evaluate(
            makeInput(
                nowMs: 2700, // >= decayMaxMs (700)
                playbackEndedAtMs: 2000,
                frameRms: 0.09,
                noiseFloor: 0.005
            )
        )
        XCTAssertFalse(noisyMax.shielded)
        XCTAssertEqual(noisyMax.reason, .open)
    }

    func testFullDuplexSessionPolicy() {
        XCTAssertTrue(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-helium"))
        XCTAssertTrue(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox_sts_v6"))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "gemini-4-live"))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-direct", runtimeEchoLeak: true))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-direct", duplexMode: "half-duplex"))
    }
}
