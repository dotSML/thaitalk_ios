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

        // During active playback -> shielded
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

        // 200ms after playback ended (< 360ms floor) -> still decayTail even if quiet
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

        // After 360ms floor: 3 consecutive 20ms quiet frames (= 60ms) reopens shield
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

    func testFullDuplexSessionPolicy() {
        XCTAssertTrue(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-hydrogen"))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "gemini-4-live"))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-direct", runtimeEchoLeak: true))
        XCTAssertFalse(AdaptiveEchoShield.isFullDuplexLiveSession(turnMode: "auto", sessionModel: "soniox-direct", duplexMode: "half-duplex"))
    }
}
