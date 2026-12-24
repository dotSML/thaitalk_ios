import Observation

/// High-frequency microphone/TTS audio meter state isolated from the session facade.
/// Only leaf audio-bar and active-mic indicator views should read `audioLevel` /
/// `isVoiceDetected` so 20–60 Hz meter updates never invalidate parent screens.
@MainActor
@Observable
public final class AudioMeterStore {
    private static let levelObservationEpsilon: Double = 0.012

    public private(set) var audioLevel: Double = 0
    public private(set) var isVoiceDetected: Bool = false

    public init() {}

    /// Thresholded level update matching the observation epsilon used by the old
    /// monolithic ViewModel to avoid redundant SwiftUI work on tiny RMS jitter.
    public func update(level: Double) {
        let safeValue = level.isFinite ? level : 0
        if safeValue == 0 {
            if audioLevel != 0 { audioLevel = 0 }
        } else if abs(audioLevel - safeValue) >= Self.levelObservationEpsilon {
            audioLevel = safeValue
        }
    }

    public func updateVoiceDetected(_ value: Bool) {
        if isVoiceDetected != value {
            isVoiceDetected = value
        }
    }

    public func reset() {
        update(level: 0)
        updateVoiceDetected(false)
    }
}
