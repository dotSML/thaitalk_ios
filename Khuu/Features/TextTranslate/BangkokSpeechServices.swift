import AVFoundation
import Foundation
import KhuuCore
import Observation
#if canImport(Speech)
import Speech
#endif

/// Instant local TTS read-aloud (`AVSpeechSynthesizer`) for Bangkok Text Translate.
@MainActor
@Observable
public final class BangkokSpeechController: NSObject {
    public private(set) var speaking: Bool = false
    private let synthesizer = AVSpeechSynthesizer()
    private var delegateProxy: SpeechSynthDelegateProxy?

    public override init() {
        super.init()
        let proxy = SpeechSynthDelegateProxy { [weak self] in
            Task { @MainActor [weak self] in
                self?.speaking = false
            }
        }
        self.delegateProxy = proxy
        synthesizer.delegate = proxy
    }

    public func toggleSpeak(text: String, languageCode: String) {
        if speaking {
            stop()
            return
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let utterance = AVSpeechUtterance(string: trimmed)
        utterance.voice = AVSpeechSynthesisVoice(language: languageCode)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        speaking = true
        synthesizer.speak(utterance)
    }

    public func stop() {
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        speaking = false
    }
}

private final class SpeechSynthDelegateProxy: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let onFinished: @Sendable () -> Void

    init(onFinished: @escaping @Sendable () -> Void) {
        self.onFinished = onFinished
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        onFinished()
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        onFinished()
    }
}

/// On-device dictation for Bangkok Text Translate, arbitrated strictly through Khuu's
/// single-owner `AudioEngineOwnershipLease` (`.textTranslateDictation`) so mic capture never
/// collides with Face-to-Face, Gathering, or Walkie-Talkie.
@MainActor
@Observable
public final class BangkokDictationController {
    public private(set) var isListening: Bool = false
    public private(set) var errorMessage: String? = nil

    private let audioEngine: any LiveAudioEngineProviding
    private let audioRoute: AudioRouteController?
    private var lease: AudioEngineOwnershipLease?
    private var didActivateAudioRoute: Bool = false
    private var recognitionTask: Task<Void, Never>?
    #if canImport(Speech)
    private var sfRequest: SFSpeechAudioBufferRecognitionRequest?
    private var sfTask: SFSpeechRecognitionTask?
    #endif
    private var baseTextBeforeDictation: String = ""

    public init(audioEngine: any LiveAudioEngineProviding, audioRoute: AudioRouteController? = nil) {
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
    }

    public func toggle(
        direction: BangkokDirection,
        currentText: String,
        onTextUpdate: @escaping @MainActor (String) -> Void
    ) {
        if isListening {
            stop()
            return
        }
        start(direction: direction, currentText: currentText, onTextUpdate: onTextUpdate)
    }

    public func start(
        direction: BangkokDirection,
        currentText: String,
        onTextUpdate: @escaping @MainActor (String) -> Void
    ) {
        stop()
        errorMessage = nil
        baseTextBeforeDictation = currentText

        #if canImport(Speech)
        let localeId = direction.speechLocaleIdentifier
        recognitionTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let authorized = await Self.requestPermissions()
            guard !Task.isCancelled else { return }
            guard authorized else {
                self.errorMessage = "Microphone or Speech permission was denied."
                return
            }
            guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)),
                  recognizer.isAvailable else {
                self.errorMessage = "Voice input is unavailable right now."
                return
            }

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            self.sfRequest = request
            let requestBox = SendableSpeechRequestBox(request)

            if let audioRoute = self.audioRoute {
                guard audioRoute.ensureActive(profile: audioRoute.activeProfile, intent: .handheldDirectional) else {
                    self.errorMessage = audioRoute.lastError ?? "Audio session unavailable."
                    self.sfRequest = nil
                    return
                }
                self.didActivateAudioRoute = true
            }

            let acquiredLease = self.audioEngine.acquireOwnership(
                .textTranslateDictation,
                callbacks: AudioEngineCallbacks(
                    onCaptureFrame: { event in
                        let sampleRate = Double(event.sampleRate)
                        if !event.framesPCM16.isEmpty {
                            for pcm in event.framesPCM16 {
                                Self.appendPCM16Frame(pcm, sampleRate: sampleRate, to: requestBox.request)
                            }
                        } else {
                            for b64 in event.framesBase64 {
                                if let pcm = Data(base64Encoded: b64) {
                                    Self.appendPCM16Frame(pcm, sampleRate: sampleRate, to: requestBox.request)
                                }
                            }
                        }
                    },
                    onEngineError: { [weak self] msg in
                        Task { @MainActor [weak self] in
                            self?.errorMessage = msg
                            self?.stop()
                        }
                    }
                )
            )
            self.lease = acquiredLease
            var cfg = AudioCaptureConfig()
            cfg.turnMode = "manual"
            cfg.hardwareTailMs = self.audioRoute?.outputLatencyMs ?? 0
            cfg.narrowbandMode = self.audioRoute?.isNarrowbandHardware ?? false
            self.audioEngine.updateConfig(cfg)
            self.audioEngine.setMuted(false)
            self.isListening = true

            self.sfTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                if let result {
                    let transcript = result.bestTranscription.formattedString
                    Task { @MainActor [weak self] in
                        guard let self, self.isListening else { return }
                        let prefix = self.baseTextBeforeDictation
                        let separator = prefix.isEmpty || prefix.hasSuffix(" ") || prefix.hasSuffix("\n") ? "" : " "
                        onTextUpdate(prefix + separator + transcript)
                        if result.isFinal {
                            self.stop()
                        }
                    }
                }
                if error != nil {
                    Task { @MainActor [weak self] in
                        guard let self, self.isListening else { return }
                        self.stop()
                    }
                }
            }

            self.audioEngine.startCapture(clearManualBuffer: true)
        }
        #else
        errorMessage = "Voice input is unavailable on this platform."
        #endif
    }

    public func stop() {
        recognitionTask?.cancel()
        recognitionTask = nil

        #if canImport(Speech)
        sfRequest?.endAudio()
        sfTask?.cancel()
        sfTask = nil
        sfRequest = nil
        #endif

        if isListening || lease != nil {
            audioEngine.stopCapture()
            audioEngine.clearManualCaptureBuffer()
        }
        if let lease {
            audioEngine.releaseOwnership(lease)
            self.lease = nil
        }
        if didActivateAudioRoute {
            didActivateAudioRoute = false
            audioRoute?.deactivate()
        }
        isListening = false
    }

    public func clearError() {
        errorMessage = nil
    }

    #if canImport(Speech)
    private final class SendableSpeechRequestBox: @unchecked Sendable {
        let request: SFSpeechAudioBufferRecognitionRequest

        init(_ request: SFSpeechAudioBufferRecognitionRequest) {
            self.request = request
        }
    }

    private static func requestPermissions() async -> Bool {
        let speechStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard speechStatus == .authorized else { return false }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .undetermined:
            return await AVAudioApplication.requestRecordPermission()
        default:
            return false
        }
    }

    nonisolated private static func appendPCM16Frame(
        _ pcmData: Data,
        sampleRate: Double,
        to request: SFSpeechAudioBufferRecognitionRequest
    ) {
        let sampleCount = pcmData.count / 2
        guard sampleCount > 0,
              let format = AVAudioFormat(
                  commonFormat: .pcmFormatInt16,
                  sampleRate: sampleRate,
                  channels: 1,
                  interleaved: true
              ),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(sampleCount)),
              let channel = buffer.int16ChannelData?[0] else {
            return
        }
        buffer.frameLength = AVAudioFrameCount(sampleCount)
        pcmData.withUnsafeBytes { raw in
            guard let src = raw.baseAddress?.assumingMemoryBound(to: Int16.self) else { return }
            channel.update(from: src, count: sampleCount)
        }
        request.append(buffer)
    }
    #endif
}
