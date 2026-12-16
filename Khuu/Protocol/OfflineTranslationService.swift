import AVFAudio
import Foundation
import Observation
import Speech
import Translation

public enum OfflinePackStatus: String, Sendable, Equatable {
    case unknown
    case installed
    case downloadable
    case unsupported
}

/// Transfers Apple's non-Sendable `TranslationSession` from `.translationTask` cleanly across
/// Swift 6 isolation boundaries while `.translationTask` awaits completion.
public struct SendableTranslationSession: @unchecked Sendable {
    public let session: TranslationSession
    public init(_ session: TranslationSession) {
        self.session = session
    }
}

/// On-device EN <-> TH fallback using Apple `Translation` (`TranslationSession`),
/// iOS 26 `SpeechAnalyzer` (`SpeechTranscriber`), and `AVSpeechSynthesizer`.
@MainActor
@Observable
public final class OfflineTranslationService: NSObject, AVSpeechSynthesizerDelegate {
    public private(set) var packStatus: OfflinePackStatus = .unknown
    public private(set) var isSpeaking: Bool = false
    public var translationConfiguration: TranslationSession.Configuration?

    private let synthesizer = AVSpeechSynthesizer()
    private var pendingTranslationText: String?
    private var pendingTranslationContinuation: CheckedContinuation<String, Error>?
    private var pendingDownloadContinuation: CheckedContinuation<Bool, Never>?
    private var speakCompletion: (@Sendable () -> Void)?

    public override init() {
        super.init()
        synthesizer.delegate = self
    }

    nonisolated public static func supportsPair(source: LanguageCode, target: LanguageCode) -> Bool {
        (source == .en && target == .th) || (source == .th && target == .en)
    }

    public func refreshPackStatus() async {
        let availability = LanguageAvailability()
        let en = Locale.Language(identifier: "en")
        let th = Locale.Language(identifier: "th")
        let status = await availability.status(from: en, to: th)
        switch status {
        case .installed:
            packStatus = .installed
        case .supported:
            packStatus = .downloadable
        case .unsupported:
            packStatus = .unsupported
        @unknown default:
            packStatus = .unknown
        }
    }

    /// Triggers iOS's native offline EN <-> TH language pack download sheet via `.translationTask`.
    public func prepareOfflineLanguagePack() async -> Bool {
        await refreshPackStatus()
        if packStatus == .installed { return true }
        if packStatus == .unsupported { return false }

        return await withCheckedContinuation { continuation in
            pendingDownloadContinuation = continuation
            pendingTranslationText = nil
            triggerTranslationTask(source: .en, target: .th)
        }
    }

    public func translateText(
        _ text: String,
        sourceLang: LanguageCode,
        targetLang: LanguageCode
    ) async throws -> String {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "" }
        guard Self.supportsPair(source: sourceLang, target: targetLang) else {
            throw NSError(
                domain: "KhuuOffline",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Offline translation supports English ↔ Thai only."]
            )
        }

        let src = Locale.Language(identifier: sourceLang.rawValue)
        let dst = Locale.Language(identifier: targetLang.rawValue)

        // Fast path when offline language packs are already installed locally
        await refreshPackStatus()
        if packStatus == .installed {
            let session = TranslationSession(installedSource: src, target: dst)
            let response = try await session.translate(clean)
            return response.targetText
        }

        // Fallback via SwiftUI `.translationTask` host to download/translate interactively
        return try await withCheckedThrowingContinuation { continuation in
            pendingTranslationText = clean
            pendingTranslationContinuation = continuation
            triggerTranslationTask(source: sourceLang, target: targetLang)
        }
    }

    /// Invoked by `RootContentView`'s `.translationTask(offlineService.translationConfiguration)`.
    nonisolated public func handleTranslationTaskSession(_ box: SendableTranslationSession) async {
        let session = box.session
        let downloadCont: CheckedContinuation<Bool, Never>? = await MainActor.run {
            let cont = self.pendingDownloadContinuation
            self.pendingDownloadContinuation = nil
            return cont
        }
        if let downloadCont {
            do {
                try await session.prepareTranslation()
                await refreshPackStatus()
                let installed = await MainActor.run { self.packStatus == .installed }
                downloadCont.resume(returning: installed)
            } catch {
                await refreshPackStatus()
                downloadCont.resume(returning: false)
            }
            return
        }

        let pending: (String, CheckedContinuation<String, Error>)? = await MainActor.run {
            guard let text = self.pendingTranslationText,
                  let cont = self.pendingTranslationContinuation else { return nil }
            self.pendingTranslationText = nil
            self.pendingTranslationContinuation = nil
            return (text, cont)
        }
        if let (text, cont) = pending {
            do {
                let response = try await session.translate(text)
                await refreshPackStatus()
                cont.resume(returning: response.targetText)
            } catch {
                cont.resume(throwing: error)
            }
        }
    }

    /// Transcribes recorded 16 kHz PCM16 data completely on-device using iOS 26 `SpeechAnalyzer`.
    public func transcribePCM16(
        _ pcm16Data: Data,
        sampleRate: Double,
        language: LanguageCode
    ) async throws -> String {
        guard language == .en || language == .th else {
            throw NSError(
                domain: "KhuuOffline",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Offline speech recognition supports English and Thai only."]
            )
        }

        let requestedLocale = Locale(identifier: language == .th ? "th-TH" : "en-US")
        guard let supportedLocale = await SpeechTranscriber.supportedLocale(equivalentTo: requestedLocale) else {
            throw NSError(
                domain: "KhuuOffline",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "On-device speech model unavailable for \(language.fullLabel)."]
            )
        }

        let transcriber = SpeechTranscriber(
            locale: supportedLocale,
            transcriptionOptions: [],
            reportingOptions: [],
            attributeOptions: []
        )

        if let installReq = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await installReq.downloadAndInstall()
        }

        let targetFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
        guard let sourceFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
        ) else {
            return ""
        }

        let floats = PCMCodec.decodeInt16DataToFloat32(pcm16Data)
        guard !floats.isEmpty,
              let srcBuffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: AVAudioFrameCount(floats.count)),
              let dstPtr = srcBuffer.floatChannelData?[0] else {
            return ""
        }
        srcBuffer.frameLength = AVAudioFrameCount(floats.count)
        floats.withUnsafeBufferPointer { ptr in
            if let base = ptr.baseAddress {
                dstPtr.update(from: base, count: floats.count)
            }
        }

        let feedBuffer: AVAudioPCMBuffer
        if let targetFormat, targetFormat != sourceFormat,
           let converter = AVAudioConverter(from: sourceFormat, to: targetFormat) {
            let ratio = targetFormat.sampleRate / max(1.0, sourceFormat.sampleRate)
            let cap = AVAudioFrameCount(max(64, Int(ceil(Double(srcBuffer.frameLength) * ratio)) + 64))
            if let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: cap) {
                var err: NSError?
                var didSupply = false
                converter.convert(to: converted, error: &err) { _, outStatus in
                    if didSupply {
                        outStatus.pointee = .endOfStream
                        return nil
                    }
                    didSupply = true
                    outStatus.pointee = .haveData
                    return srcBuffer
                }
                feedBuffer = (err == nil && converted.frameLength > 0) ? converted : srcBuffer
            } else {
                feedBuffer = srcBuffer
            }
        } else {
            feedBuffer = srcBuffer
        }

        let (inputSequence, inputBuilder) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let analyzer = SpeechAnalyzer(modules: [transcriber])

        let collectTask = Task<String, Error> {
            var chunks: [String] = []
            for try await result in transcriber.results {
                let piece = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                if !piece.isEmpty {
                    chunks.append(piece)
                }
            }
            return chunks.joined(separator: language == .th ? "" : " ")
        }

        try await analyzer.start(inputSequence: inputSequence)
        inputBuilder.yield(AnalyzerInput(buffer: feedBuffer))
        inputBuilder.finish()
        try await analyzer.finalizeAndFinishThroughEndOfInput()

        return try await collectTask.value
    }

    public func speak(
        _ text: String,
        language: LanguageCode,
        slow: Bool = false,
        onComplete: (@Sendable () -> Void)? = nil
    ) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else {
            onComplete?()
            return
        }
        stopSpeaking()
        speakCompletion = onComplete

        let utterance = AVSpeechUtterance(string: clean)
        let localeId: String
        switch language {
        case .th: localeId = "th-TH"
        case .et: localeId = "et-EE"
        case .en: localeId = "en-US"
        }
        utterance.voice = AVSpeechSynthesisVoice(language: localeId)
        utterance.rate = slow ? 0.36 : AVSpeechUtteranceDefaultSpeechRate
        isSpeaking = true
        synthesizer.speak(utterance)
    }

    public func stopSpeaking() {
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        isSpeaking = false
        speakCompletion = nil
    }

    private func triggerTranslationTask(source: LanguageCode, target: LanguageCode) {
        let src = Locale.Language(identifier: source.rawValue)
        let dst = Locale.Language(identifier: target.rawValue)
        if var existing = translationConfiguration,
           existing.source == src,
           existing.target == dst {
            existing.invalidate()
            translationConfiguration = existing
        } else {
            translationConfiguration = TranslationSession.Configuration(source: src, target: dst)
        }
    }

    // MARK: - AVSpeechSynthesizerDelegate

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            self?.isSpeaking = false
            let cb = self?.speakCompletion
            self?.speakCompletion = nil
            cb?()
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            self?.isSpeaking = false
            let cb = self?.speakCompletion
            self?.speakCompletion = nil
            cb?()
        }
    }
}
