import KhuuCore
import XCTest
@testable import Khuu

final class AdaptiveEchoShieldTests: XCTestCase {
    func testManualModeBypassesShield() {
        let shield = AdaptiveEchoShield()
        let decision = shield.evaluate(
            EchoShieldInput(
                nowMs: 1000,
                turnMode: "manual",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 2,
                isExternalPlaybackActive: true,
                playbackEndedAtMs: 0,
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
            EchoShieldInput(
                nowMs: 950,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 800,
                activeLiveSourcesCount: 1,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.05,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(active.shielded)
        XCTAssertEqual(active.reason, .activePlayback)

        let early = shield.evaluate(
            EchoShieldInput(
                nowMs: endedAt + 200,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: endedAt,
                forcedHoldUntilMs: 0,
                frameRms: 0.001,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(early.shielded)
        XCTAssertEqual(early.reason, .decayTail)

        for step in 0..<2 {
            let settling = shield.evaluate(
                EchoShieldInput(
                    nowMs: endedAt + 380 + Double(step * 20),
                    turnMode: "auto",
                    voiceOutputMuted: false,
                    modelResponding: false,
                    modelRespondingAtMs: 0,
                    activeLiveSourcesCount: 0,
                    isExternalPlaybackActive: false,
                    playbackEndedAtMs: endedAt,
                    forcedHoldUntilMs: 0,
                    frameRms: 0.003,
                    noiseFloor: 0.005,
                    frameDurationMs: 20
                )
            )
            XCTAssertTrue(settling.shielded)
        }

        let reopened = shield.evaluate(
            EchoShieldInput(
                nowMs: endedAt + 420,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: endedAt,
                forcedHoldUntilMs: 0,
                frameRms: 0.003,
                noiseFloor: 0.005,
                frameDurationMs: 20
            )
        )
        XCTAssertFalse(reopened.shielded)
        XCTAssertTrue(reopened.justReopened)
        XCTAssertEqual(reopened.reason, .open)
    }

    func testDefaultPostPlaybackEchoGateIs360msAndDisarmIsSafe() {
        XCTAssertEqual(AdaptiveEchoShield.decayMinDefaultMs, 360)
        XCTAssertEqual(AdaptiveEchoShield.postPlaybackGateDefaultMs, 360)
        let shield = AdaptiveEchoShield()
        let earlyAfter360 = shield.evaluate(
            EchoShieldInput(
                nowMs: 1360,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 1000,
                forcedHoldUntilMs: 0,
                frameRms: 0.002,
                noiseFloor: 0.004,
                frameDurationMs: 20
            )
        )
        XCTAssertTrue(earlyAfter360.shielded)
        XCTAssertEqual(earlyAfter360.reason, .decayTail)
        shield.disarmPostPlaybackGate()
        let afterDisarm = shield.evaluate(
            EchoShieldInput(
                nowMs: 1380,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 1000,
                forcedHoldUntilMs: 0,
                frameRms: 0.002,
                noiseFloor: 0.004,
                frameDurationMs: 20
            )
        )
        XCTAssertFalse(afterDisarm.shielded)
    }

    func testHalfDuplexHonorsExternalPlaybackEndedAtMsTail() {
        let shield = AdaptiveEchoShield()
        // Replay ended at 2000ms while live playbackEndedAtMs is older (500ms)
        let decision = shield.evaluate(
            EchoShieldInput(
                nowMs: 2150,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 500,
                forcedHoldUntilMs: 0,
                frameRms: 0.001,
                noiseFloor: 0.004,
                fullDuplex: false,
                externalPlaybackEndedAtMs: 2000
            )
        )
        XCTAssertTrue(decision.shielded)
        XCTAssertEqual(decision.reason, .decayTail)
    }

    func testModelRespondingFourSecondTimeoutAndVoiceOutputMuted() {
        let shield = AdaptiveEchoShield()

        let within4s = shield.evaluate(
            EchoShieldInput(
                nowMs: 4999,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 1000,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.002,
                noiseFloor: 0.004
            )
        )
        XCTAssertTrue(within4s.shielded)
        XCTAssertEqual(within4s.reason, .activePlayback)

        // At >= 4000ms timeout, shield reopens
        let after4s = shield.evaluate(
            EchoShieldInput(
                nowMs: 5000,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 1000,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.002,
                noiseFloor: 0.004
            )
        )
        XCTAssertFalse(after4s.shielded)
        XCTAssertTrue(after4s.justReopened)

        // When voiceOutputMuted is true, modelResponding does NOT shield
        let mutedVoice = shield.evaluate(
            EchoShieldInput(
                nowMs: 1500,
                turnMode: "auto",
                voiceOutputMuted: true,
                modelResponding: true,
                modelRespondingAtMs: 1000,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
                forcedHoldUntilMs: 0,
                frameRms: 0.002,
                noiseFloor: 0.004
            )
        )
        XCTAssertFalse(mutedVoice.shielded)
    }

    func testFullDuplexForcedHoldAndNoisyRoomDecayMax() {
        let shield = AdaptiveEchoShield(initialConfig: AdaptiveEchoShieldConfig(decayMinMs: 300, decayMaxMs: 700))

        // Full-duplex ignores activeLiveSourcesCount and modelResponding
        let fdLive = shield.evaluate(
            EchoShieldInput(
                nowMs: 1000,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: true,
                modelRespondingAtMs: 900,
                activeLiveSourcesCount: 2,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 950,
                forcedHoldUntilMs: 0,
                frameRms: 0.05,
                noiseFloor: 0.005,
                fullDuplex: true
            )
        )
        XCTAssertFalse(fdLive.shielded)

        // Forced hold still shields
        let forced = shield.evaluate(
            EchoShieldInput(
                nowMs: 1000,
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 0,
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
            EchoShieldInput(
                nowMs: 2500, // 500ms after endedAt=2000 (between 300 and 700)
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 2000,
                forcedHoldUntilMs: 0,
                frameRms: 0.09,
                noiseFloor: 0.005
            )
        )
        XCTAssertTrue(noisyMid.shielded)

        let noisyMax = shield.evaluate(
            EchoShieldInput(
                nowMs: 2700, // >= decayMaxMs (700)
                turnMode: "auto",
                voiceOutputMuted: false,
                modelResponding: false,
                modelRespondingAtMs: 0,
                activeLiveSourcesCount: 0,
                isExternalPlaybackActive: false,
                playbackEndedAtMs: 2000,
                forcedHoldUntilMs: 0,
                frameRms: 0.09,
                noiseFloor: 0.005
            )
        )
        XCTAssertFalse(noisyMax.shielded)
        XCTAssertEqual(noisyMax.reason, .open)
    }

    func testFullDuplexSessionPolicy() {
        XCTAssertTrue(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-hydrogen"))
        XCTAssertTrue(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox_sts_v6"))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "gemini-4-live"))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-direct", runtimeEchoLeak: true))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-direct", duplexMode: "half-duplex"))
    }
}
