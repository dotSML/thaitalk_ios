import AVFAudio
import Foundation
import Observation

/// Records a short 16 kHz mono 16-bit linear PCM WAV voice sample for persistent
/// Soniox voice cloning. Strictly main-actor isolated; AVAudioRecorder is non-Sendable.
@MainActor
@Observable
public final class VoiceCloneRecorder {
    public static let minimumDurationSeconds: Double = 4.0
    public static let maximumDurationSeconds: Double = 12.0
    private static let recordingSampleRate: Double = 16_000.0
    private static let meterPollIntervalMs = 60
    private static let levelChangeEpsilon: Float = 0.01
    private static let meterFloorDb: Float = -50
    private static let meterCeilingDb: Float = 0
    private static let meterSpanDb: Float = 50

    public private(set) var isRecording: Bool = false
    public private(set) var elapsedSeconds: Double = 0
    public private(set) var normalizedLevel: Float = 0
    public private(set) var lastError: String? = nil

    @ObservationIgnored private nonisolated(unsafe) var recorder: AVAudioRecorder? = nil
    @ObservationIgnored private nonisolated(unsafe) var recordingURL: URL? = nil
    @ObservationIgnored private nonisolated(unsafe) var meterTask: Task<Void, Never>? = nil
    @ObservationIgnored private var autoStopHandler: (@MainActor (Data) -> Void)? = nil
    @ObservationIgnored private var didActivateAudioSession: Bool = false
    @ObservationIgnored private let permissionProvider: (@Sendable () async -> Bool)?

    public init(permissionProvider: (@Sendable () async -> Bool)? = nil) {
        self.permissionProvider = permissionProvider
    }

    deinit {
        meterTask?.cancel()
        recorder?.stop()
        _ = recorder?.deleteRecording()
        if let url = recordingURL {
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// Requests microphone permission (if needed), starts a 16 kHz mono WAV recording,
    /// and invokes `onAutoStop` with the captured WAV when the 12 s maximum is reached.
    @discardableResult
    public func startRecording(onAutoStop: @escaping @MainActor (Data) -> Void) async -> Bool {
        guard !isRecording else { return false }
        lastError = nil

        let granted = await requestMicrophonePermission()
        guard granted else {
            lastError = "Microphone permission is required to record a voice sample."
            return false
        }
        guard !isRecording else { return false }

        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-voice-clone-\(UUID().uuidString).wav")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: Self.recordingSampleRate,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue
        ]

        do {
            let session = AVAudioSession.sharedInstance()
            // No `.allowBluetoothHFP`: never let AirPods in a pocket hijack the voice sample
            // to narrowband mono call audio; pin the built-in mic explicitly.
            try session.setCategory(
                .playAndRecord,
                mode: .default,
                options: [.defaultToSpeaker]
            )
            if let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                try? session.setPreferredInput(builtInMic)
            }
            try session.setActive(true, options: [])
            didActivateAudioSession = true
        } catch {
            try? FileManager.default.removeItem(at: url)
            lastError = "Could not start the audio session: \(error.localizedDescription)"
            return false
        }

        let recorder: AVAudioRecorder
        do {
            recorder = try AVAudioRecorder(url: url, settings: settings)
        } catch {
            try? FileManager.default.removeItem(at: url)
            deactivateAudioSessionIfNeeded()
            lastError = "Could not prepare recording: \(error.localizedDescription)"
            return false
        }

        recorder.isMeteringEnabled = true
        guard recorder.prepareToRecord(), recorder.record() else {
            try? FileManager.default.removeItem(at: url)
            deactivateAudioSessionIfNeeded()
            lastError = "Could not start recording."
            return false
        }

        self.recorder = recorder
        self.recordingURL = url
        autoStopHandler = onAutoStop
        elapsedSeconds = 0
        normalizedLevel = 0
        isRecording = true

        let startedAtUptime = ProcessInfo.processInfo.systemUptime
        meterTask?.cancel()
        meterTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                guard self.isRecording, let activeRecorder = self.recorder else { return }

                activeRecorder.updateMeters()
                let db = activeRecorder.averagePower(forChannel: 0)
                let normalized: Float
                if db <= Self.meterFloorDb {
                    normalized = 0
                } else if db >= Self.meterCeilingDb {
                    normalized = 1
                } else {
                    normalized = Float((db - Self.meterFloorDb) / Self.meterSpanDb)
                }
                if abs(normalized - self.normalizedLevel) >= Self.levelChangeEpsilon {
                    self.normalizedLevel = normalized
                }

                let elapsed = ProcessInfo.processInfo.systemUptime - startedAtUptime
                let clampedElapsed = min(max(0, elapsed), Self.maximumDurationSeconds)
                if self.elapsedSeconds != clampedElapsed {
                    self.elapsedSeconds = clampedElapsed
                }

                if elapsed >= Self.maximumDurationSeconds {
                    self.completeAutoStop()
                    return
                }

                if !activeRecorder.isRecording {
                    self.completeAutoStop()
                    return
                }

                try? await Task.sleep(for: .milliseconds(Self.meterPollIntervalMs))
            }
        }
        return true
    }

    private func completeAutoStop() {
        let handler = autoStopHandler
        autoStopHandler = nil
        let data = finishRecordingAndReadData()
        if let data {
            handler?(data)
        } else {
            lastError = "Could not read the recorded voice sample."
        }
    }

    /// Stops the active recording, deletes the temporary WAV file, and returns its data.
    public func stopRecording() -> Data? {
        guard isRecording else { return nil }
        autoStopHandler = nil
        let data = finishRecordingAndReadData()
        if data == nil {
            lastError = "Could not read the recorded voice sample."
        }
        return data
    }

    /// Aborts the active recording and deletes any temporary WAV file.
    public func cancelRecording() {
        guard isRecording || recorder != nil else { return }
        autoStopHandler = nil
        _ = finishRecordingAndReadData()
    }

    private func requestMicrophonePermission() async -> Bool {
        if let permissionProvider {
            return await permissionProvider()
        }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .undetermined:
            return await AVAudioApplication.requestRecordPermission()
        default:
            return false
        }
    }

    private func finishRecordingAndReadData() -> Data? {
        meterTask?.cancel()
        meterTask = nil
        isRecording = false

        let activeRecorder = recorder
        recorder = nil
        activeRecorder?.stop()

        let url = recordingURL
        recordingURL = nil
        var data: Data?
        if let url {
            data = try? Data(contentsOf: url)
            try? FileManager.default.removeItem(at: url)
        }

        deactivateAudioSessionIfNeeded()
        elapsedSeconds = 0
        normalizedLevel = 0
        return data
    }

    private func deactivateAudioSessionIfNeeded() {
        guard didActivateAudioSession else { return }
        didActivateAudioSession = false
        // Never tear down the global session if another Khuu audio flow (live capture/playback)
        // now owns it; let AudioSessionCoordinator decide when the app goes idle.
        guard !AudioRouteController.hasAnyActiveAudioSession else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }
}
