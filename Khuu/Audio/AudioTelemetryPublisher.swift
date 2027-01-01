import AVFAudio
import Foundation
import KhuuCore
import os

/// Cumulative, zero-PII capture pipeline health counters. Incremented regardless of whether the
/// diagnostics HUD is visible so field logs can always tell whether audio is flowing.
public struct AudioCaptureHealthSnapshot: Sendable, Equatable {
    public let capFramesIn: Int
    public let capFramesSent: Int
    public let capGateClosed: Int
    public let capShielded: Int
    public let capRejectedNoise: Int
    public let capIdlePaused: Int
    public let capFifoDrops: Int

    public init(
        capFramesIn: Int = 0,
        capFramesSent: Int = 0,
        capGateClosed: Int = 0,
        capShielded: Int = 0,
        capRejectedNoise: Int = 0,
        capIdlePaused: Int = 0,
        capFifoDrops: Int = 0
    ) {
        self.capFramesIn = capFramesIn
        self.capFramesSent = capFramesSent
        self.capGateClosed = capGateClosed
        self.capShielded = capShielded
        self.capRejectedNoise = capRejectedNoise
        self.capIdlePaused = capIdlePaused
        self.capFifoDrops = capFifoDrops
    }
}

/// Owns capture/UI telemetry: noise-floor + clipping meter state, 20 Hz UI update throttling,
/// and the ambient SoundAnalysis classifier (`AmbientSoundAnalyzer`). Decoupled from session,
/// graph, and playback control state so telemetry policy can evolve independently.
final class AudioTelemetryPublisher: @unchecked Sendable {
    static let uiMeterMinIntervalMs: Double = 50.0 // ~20 Hz
    private static let defaultNoiseFloor = 0.0025

    private struct State {
        var meter = LiveAudioMeterState(noiseFloor: AudioTelemetryPublisher.defaultNoiseFloor)
        var throttle: LiveAudioMeterThrottle
        var ambientCallback: (@Sendable (Bool) -> Void)? = nil
        var capFramesIn: Int = 0
        var capFramesSent: Int = 0
        var capGateClosed: Int = 0
        var capShielded: Int = 0
        var capRejectedNoise: Int = 0
        var capIdlePaused: Int = 0
        var capFifoDrops: Int = 0
    }

    private let lock: OSAllocatedUnfairLock<State>
    private let ambientAnalyzer: AmbientSoundAnalyzer

    /// Forwards ambient-noisy transitions out of the SoundAnalysis classifier.
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)? {
        get { lock.withLockUnchecked { $0.ambientCallback } }
        set { lock.withLockUnchecked { $0.ambientCallback = newValue } }
    }

    init(minIntervalMs: Double = AudioTelemetryPublisher.uiMeterMinIntervalMs) {
        self.lock = OSAllocatedUnfairLock(
            uncheckedState: State(throttle: LiveAudioMeterThrottle(minIntervalMs: minIntervalMs))
        )
        let analyzer = AmbientSoundAnalyzer()
        self.ambientAnalyzer = analyzer
        analyzer.onAmbientNoisyChanged = { [weak self] isNoisy in
            self?.emitAmbientNoisyChanged(isNoisy)
        }
    }

    private func emitAmbientNoisyChanged(_ isNoisy: Bool) {
        let callback = lock.withLockUnchecked { $0.ambientCallback }
        callback?(isNoisy)
    }

    // MARK: - Meter + Throttle

    var noiseFloor: Double {
        lock.withLockUnchecked { $0.meter.noiseFloor }
    }

    func resetMeterWindowForNewCapture() {
        lock.withLockUnchecked { state in
            // A fresh capture must start from the default baseline: an elevated floor and a
            // carried-over elevated-noise streak from an earlier loud session would deafen
            // soft Thai speech or immediately drift the new floor upward.
            state.meter.resetWindow(noiseFloor: Float(Self.defaultNoiseFloor))
        }
    }

    /// Resets the adaptive noise floor, elevated-noise streak, and meter windows for a
    /// brand-new session.
    func resetMeterForNewSession() {
        lock.withLockUnchecked { state in
            state.meter.resetWindow(noiseFloor: Float(Self.defaultNoiseFloor))
        }
    }

    func updateMeter(
        frameRms: Double,
        sampleCount: Int,
        clippedSamples: Int,
        freezeNoiseFloor: Bool,
        isSpeech: Bool = false,
        freezeUpwardAdaptation: Bool = false
    ) -> (noiseFloor: Double, clippingRatio: Double) {
        lock.withLockUnchecked { state in
            state.meter.update(
                frameRms: frameRms,
                sampleCount: sampleCount,
                clippedSamples: clippedSamples,
                freezeNoiseFloor: freezeNoiseFloor,
                isSpeech: isSpeech,
                freezeUpwardAdaptation: freezeUpwardAdaptation
            )
        }
    }

    // MARK: - Zero-PII Capture Health Counters

    func recordCaptureFrame(
        sent: Bool,
        gateClosed: Bool,
        shielded: Bool,
        rejectedNoise: Bool,
        idlePaused: Bool
    ) {
        lock.withLockUnchecked { state in
            state.capFramesIn += 1
            if sent { state.capFramesSent += 1 }
            if gateClosed { state.capGateClosed += 1 }
            if shielded { state.capShielded += 1 }
            if rejectedNoise { state.capRejectedNoise += 1 }
            if idlePaused { state.capIdlePaused += 1 }
        }
    }

    func recordCaptureFifoDrops(_ droppedSamples: Int) {
        guard droppedSamples > 0 else { return }
        lock.withLockUnchecked { state in
            state.capFifoDrops += droppedSamples
        }
    }

    private static func captureHealthSnapshotLocked(
        _ state: inout State,
        reset: Bool
    ) -> AudioCaptureHealthSnapshot {
        let snapshot = AudioCaptureHealthSnapshot(
            capFramesIn: state.capFramesIn,
            capFramesSent: state.capFramesSent,
            capGateClosed: state.capGateClosed,
            capShielded: state.capShielded,
            capRejectedNoise: state.capRejectedNoise,
            capIdlePaused: state.capIdlePaused,
            capFifoDrops: state.capFifoDrops
        )
        if reset {
            state.capFramesIn = 0
            state.capFramesSent = 0
            state.capGateClosed = 0
            state.capShielded = 0
            state.capRejectedNoise = 0
            state.capIdlePaused = 0
            state.capFifoDrops = 0
        }
        return snapshot
    }

    func captureHealthSnapshot(reset: Bool = false) -> AudioCaptureHealthSnapshot {
        lock.withLockUnchecked { state in
            Self.captureHealthSnapshotLocked(&state, reset: reset)
        }
    }

    func resetCaptureHealthCounters() {
        _ = captureHealthSnapshot(reset: true)
    }

    func shouldEmitUIUpdate(
        nowMs: Double,
        gateOpen: Bool,
        shielded: Bool,
        shieldReason: EchoShieldReason,
        isAmbientNoisy: Bool
    ) -> Bool {
        lock.withLockUnchecked { state in
            state.throttle.shouldEmit(
                nowMs: nowMs,
                gateOpen: gateOpen,
                shielded: shielded,
                shieldReason: shieldReason,
                isAmbientNoisy: isAmbientNoisy
            )
        }
    }

    func resetThrottle() {
        lock.withLockUnchecked { state in
            state.throttle = LiveAudioMeterThrottle(minIntervalMs: state.throttle.minIntervalMs)
        }
    }

    // MARK: - Ambient Sound Analysis

    func setAmbientAnalysisEnabled(_ enabled: Bool) {
        ambientAnalyzer.setEnabled(enabled)
    }

    func setAmbientBackgroundSuspended(_ suspended: Bool) {
        ambientAnalyzer.setBackgroundSuspended(suspended)
    }

    /// While Silero VAD is driving speech gating, SoundAnalysis runs only during a 2 s
    /// active window every 20 s to conserve battery/thermals. Passing `false` restores
    /// the original continuous SoundAnalysis path.
    func setAmbientLowDutyMode(_ enabled: Bool) {
        ambientAnalyzer.setLowDutyMode(enabled)
    }

    func setLowDutyMode(_ enabled: Bool) {
        setAmbientLowDutyMode(enabled)
    }

    var isAmbientLowDutyMode: Bool {
        ambientAnalyzer.isLowDutyMode
    }

    func configureAmbientAnalyzer(format: AVAudioFormat) {
        ambientAnalyzer.configure(format: format)
    }

    func resetAmbientAnalyzer() {
        ambientAnalyzer.reset()
    }

    func resetAmbientTracking() {
        ambientAnalyzer.resetTracking()
    }

    func submitAmbientBuffer(_ buffer: AVAudioPCMBuffer) {
        ambientAnalyzer.submitBuffer(buffer)
    }

    func updateAmbientNoiseFloor(_ floor: Double) {
        ambientAnalyzer.updateNoiseFloor(floor)
    }

    func currentAmbientSnapshot(nowMs: Double, enabled: Bool) -> AmbientSoundSnapshot {
        enabled ? ambientAnalyzer.currentSnapshot(nowMs: nowMs) : .neutral
    }
}
