import AVFAudio
import Foundation
import KhuuCore
import os

/// Owns capture/UI telemetry: noise-floor + clipping meter state, 20 Hz UI update throttling,
/// and the ambient SoundAnalysis classifier (`AmbientSoundAnalyzer`). Decoupled from session,
/// graph, and playback control state so telemetry policy can evolve independently.
final class AudioTelemetryPublisher: @unchecked Sendable {
    static let uiMeterMinIntervalMs: Double = 50.0 // ~20 Hz

    private struct State {
        var meter = LiveAudioMeterState(noiseFloor: 0.0025)
        var throttle: LiveAudioMeterThrottle
        var ambientCallback: (@Sendable (Bool) -> Void)? = nil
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
            state.meter.totalSamplesWindow = 0
            state.meter.clippedSamplesWindow = 0
        }
    }

    /// Resets the adaptive noise floor and meter windows for a brand-new session.
    func resetMeterForNewSession() {
        lock.withLockUnchecked { state in
            state.meter.noiseFloor = 0.0025
            state.meter.totalSamplesWindow = 0
            state.meter.clippedSamplesWindow = 0
        }
    }

    func updateMeter(
        frameRms: Double,
        sampleCount: Int,
        clippedSamples: Int,
        freezeNoiseFloor: Bool,
        isSpeech: Bool = false
    ) -> (noiseFloor: Double, clippingRatio: Double) {
        lock.withLockUnchecked { state in
            state.meter.update(
                frameRms: frameRms,
                sampleCount: sampleCount,
                clippedSamples: clippedSamples,
                freezeNoiseFloor: freezeNoiseFloor,
                isSpeech: isSpeech
            )
        }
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
