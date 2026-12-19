import KhuuCore
import AVFAudio
import Foundation
import Observation
import Speech
import Translation
import UIKit
import os

public enum OfflinePackStatus: String, Sendable, Equatable {
    case unknown
    case installed
    case downloadable
    case unsupported
}

/// Internal transfer box for Apple's non-Sendable `TranslationSession` from `.translationTask`
/// across Swift 6 isolation boundaries while `.translationTask` awaits completion.
internal struct SendableTranslationSession: @unchecked Sendable {
    let session: TranslationSession
    init(_ session: TranslationSession) {
        self.session = session
    }
}

/// On-device EN <-> TH fallback using Apple `Translation` (`TranslationSession`),
/// iOS 26 `SpeechAnalyzer` (`SpeechTranscriber`), and `AVSpeechSynthesizer`.
@MainActor
@Observable
public final class OfflineTranslationService: NSObject, AVSpeechSynthesizerDelegate {
    nonisolated private static let logger = Logger(subsystem: "ee.personal.khuu", category: "OfflineTranslationService")

    public private(set) var packStatus: OfflinePackStatus = .unknown
    public private(set) var speechAssetsInstalled: Bool = false
    public private(set) var isSpeaking: Bool = false
    public var translationConfiguration: TranslationSession.Configuration?

    public var isFullyReadyOffline: Bool {
        packStatus == .installed && speechAssetsInstalled
    }

    private let synthesizer = AVSpeechSynthesizer()
    private weak var activeUtterance: AVSpeechUtterance?
    private var speakCompletion: (@Sendable () -> Void)?

    /// Invoked on the MainActor when synthesized speech starts or stops so the live audio engine
    /// can arm its echo shield and keep offline TTS out of an active microphone.
    public var onSpeakingStateChanged: ((Bool) -> Void)?

    /// Single-shot continuation holder guaranteeing a `CheckedContinuation` resumes at most once,
    /// even when timeout, cancellation, displacement, and `.translationTask` completion race.
    private final class PendingWaiter<Value: Sendable, Failure: Error & Sendable>: @unchecked Sendable {
        private struct State {
            var continuation: CheckedContinuation<Value, Failure>?
            var timeoutTask: Task<Void, Never>?
        }

        let id: UInt64
        let text: String?
        private let lock = OSAllocatedUnfairLock(uncheckedState: State())

        init(id: UInt64, text: String? = nil, continuation: CheckedContinuation<Value, Failure>) {
            self.id = id
            self.text = text
            self.lock.withLockUnchecked { $0.continuation = continuation }
        }

        func setTimeoutTask(_ task: Task<Void, Never>) {
            let previous = lock.withLockUnchecked { state -> Task<Void, Never>? in
                let old = state.timeoutTask
                state.timeoutTask = task
                return old
            }
            previous?.cancel()
        }

        func settle(_ result: Result<Value, Failure>) {
            let (continuation, timeoutTask) = lock.withLockUnchecked {
                state -> (CheckedContinuation<Value, Failure>?, Task<Void, Never>?) in
                let continuation = state.continuation
                state.continuation = nil
                let timeoutTask = state.timeoutTask
                state.timeoutTask = nil
                return (continuation, timeoutTask)
            }
            timeoutTask?.cancel()
            continuation?.resume(with: result)
        }
    }

    private var nextSlotId: UInt64 = 0
    private var pendingTranslation: PendingWaiter<String, Error>?
    private var inFlightTranslation: PendingWaiter<String, Error>?
    private var pendingTranslationSource: LanguageCode?
    private var pendingTranslationTarget: LanguageCode?
    private var pendingDownload: PendingWaiter<Bool, Never>?
    private var inFlightDownload: PendingWaiter<Bool, Never>?

    internal enum PendingWorkKind: Equatable {
        case translation
        case download
        case none
    }

    internal nonisolated static func makeCancellableTimeoutTask(
        delayMs: Int,
        onTimeout: @escaping @MainActor @Sendable () -> Void
    ) -> Task<Void, Never> {
        Task { @MainActor in
            do {
                try await Task.sleep(for: .milliseconds(delayMs))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            onTimeout()
        }
    }

    public override init() {
        super.init()
        synthesizer.usesApplicationAudioSession = true
        synthesizer.delegate = self
    }

    nonisolated public static func supportsPair(source: LanguageCode, target: LanguageCode) -> Bool {
        (source == .en && target == .th) || (source == .th && target == .en)
    }

    public func refreshPackStatus() async {
        let availability = LanguageAvailability()
        let en = Locale.Language(identifier: "en")
        let th = Locale.Language(identifier: "th")
        let enToTh = await availability.status(from: en, to: th)
        let thToEn = await availability.status(from: th, to: en)

        if enToTh == .installed && thToEn == .installed {
            packStatus = .installed
        } else if enToTh == .unsupported || thToEn == .unsupported {
            packStatus = .unsupported
        } else if enToTh == .supported || thToEn == .supported || enToTh == .installed || thToEn == .installed {
            packStatus = .downloadable
        } else {
            packStatus = .unknown
        }

        speechAssetsInstalled = await Self.areOfflineSpeechAssetsInstalled()
    }

    /// Dynamic runtime verification of `SpeechTranscriber.supportedLocales`.
    /// Some iOS 26 builds omit Thai (`th-TH`), requiring `SFSpeechRecognizer` fallback.
    nonisolated public static func speechTranscriberSupports(localeIdentifier: String) async -> Bool {
        let target = Locale(identifier: localeIdentifier)
        let supported = await SpeechTranscriber.supportedLocales
        if supported.contains(where: { $0.identifier == target.identifier }) {
            return true
        }
        let targetCode = target.language.languageCode?.identifier
        return supported.contains(where: { $0.language.languageCode?.identifier == targetCode })
    }

    nonisolated private static func buildOfflineTranscriberModules() async -> [SpeechTranscriber] {
        var modules: [SpeechTranscriber] = []
        for id in ["en-US", "th-TH"] {
            guard await speechTranscriberSupports(localeIdentifier: id) else { continue }
            if let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: id)) {
                modules.append(
                    SpeechTranscriber(
                        locale: locale,
                        transcriptionOptions: [],
                        reportingOptions: [],
                        attributeOptions: []
                    )
                )
            }
        }
        return modules
    }

    nonisolated private static func areOfflineSpeechAssetsInstalled() async -> Bool {
        let modules = await buildOfflineTranscriberModules()
        guard !modules.isEmpty else { return false }
        let recognizerSupportsOnDevice = await MainActor.run {
            SFSpeechRecognizer(locale: Locale(identifier: "th-TH"))?.supportsOnDeviceRecognition == true
                || SFSpeechRecognizer(locale: Locale(identifier: "en-US"))?.supportsOnDeviceRecognition == true
        }
        guard recognizerSupportsOnDevice else { return false }
        do {
            let req = try await AssetInventory.assetInstallationRequest(supporting: modules)
            return req == nil
        } catch {
            return false
        }
    }

    nonisolated private static func downloadOfflineSpeechAssets() async {
        let modules = await buildOfflineTranscriberModules()
        guard !modules.isEmpty else { return }
        do {
            if let installReq = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                try await installReq.downloadAndInstall()
            }
        } catch {
            Self.logger.warning("Offline SpeechTranscriber asset download failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// On-device back-translation ("Check Meaning") using the same TranslationSession.
    public func backTranslate(
        _ text: String,
        from sourceLang: LanguageCode,
        to targetLang: LanguageCode
    ) async throws -> String {
        try await translateText(text, sourceLang: sourceLang, targetLang: targetLang)
    }

    /// Triggers iOS's native offline EN <-> TH Translation pack download sheet AND pre-downloads
    /// on-device `SpeechTranscriber` assets for both `en-US` and `th-TH`.
    public func prepareOfflineLanguagePack() async -> Bool {
        await refreshPackStatus()
        if packStatus == .unsupported { return false }

        var translationReady = (packStatus == .installed)
        if !translationReady {
            translationReady = await requestTranslationPackDownload()
        }

        // Pre-download both en-US and th-TH SpeechTranscriber assets while online so offline voice works immediately.
        await Self.downloadOfflineSpeechAssets()

        await refreshPackStatus()
        return translationReady || packStatus == .installed
    }

    private func requestTranslationPackDownload() async -> Bool {
        nextSlotId &+= 1
        let slotId = nextSlotId

        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                if Task.isCancelled {
                    continuation.resume(returning: false)
                    return
                }
                displacePendingDownload()
                let waiter = PendingWaiter<Bool, Never>(id: slotId, continuation: continuation)
                waiter.setTimeoutTask(Self.makeCancellableTimeoutTask(delayMs: 120_000) { [weak self] in
                    self?.completePendingDownload(slotId: slotId, installed: false)
                })
                pendingDownload = waiter
                // If a time-sensitive translation is already queued, preserve its direction so
                // the shared host serves it first with the correct session configuration.
                let source = pendingTranslationSource ?? .en
                let target = pendingTranslationTarget ?? .th
                triggerTranslationTask(source: source, target: target)
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.completePendingDownload(slotId: slotId, installed: false)
            }
        }
    }

    private func displacePendingDownload() {
        if let pending = pendingDownload {
            pendingDownload = nil
            pending.settle(.success(false))
        }
        if let inFlight = inFlightDownload {
            inFlightDownload = nil
            inFlight.settle(.success(false))
        }
    }

    private func completePendingDownload(slotId: UInt64, installed: Bool) {
        if let current = pendingDownload, current.id == slotId {
            pendingDownload = nil
            current.settle(.success(installed))
            return
        }
        if let current = inFlightDownload, current.id == slotId {
            inFlightDownload = nil
            current.settle(.success(installed))
        }
    }

    private func completePendingTranslation(slotId: UInt64, result: Result<String, Error>) {
        if let current = pendingTranslation, current.id == slotId {
            pendingTranslation = nil
            pendingTranslationSource = nil
            pendingTranslationTarget = nil
            current.settle(result)
            return
        }
        if let current = inFlightTranslation, current.id == slotId {
            inFlightTranslation = nil
            current.settle(result)
        }
    }

    private func displacePendingTranslation() {
        if let pending = pendingTranslation {
            pendingTranslation = nil
            pendingTranslationSource = nil
            pendingTranslationTarget = nil
            pending.settle(.failure(CancellationError()))
        }
        if let inFlight = inFlightTranslation {
            inFlightTranslation = nil
            inFlight.settle(.failure(CancellationError()))
        }
    }

    /// Resumes every pending/in-flight offline waiter with cancellation and stops synthesizer
    /// playback so no `CheckedContinuation` can leak when the owner is torn down.
    public func cancelPendingWork() {
        displacePendingTranslation()
        displacePendingDownload()
        stopSpeaking()
    }

    internal var hasPendingOfflineWorkForTesting: Bool {
        pendingTranslation != nil
            || inFlightTranslation != nil
            || pendingDownload != nil
            || inFlightDownload != nil
    }

    internal var pendingWorkSnapshotForTesting: (translation: Bool, download: Bool) {
        (
            pendingTranslation != nil || inFlightTranslation != nil,
            pendingDownload != nil || inFlightDownload != nil
        )
    }

    /// Priority decision for the shared `.translationTask` host: serve time-sensitive
    /// translation requests before pack downloads when both are pending.
    internal var nextPendingSlotForTesting: PendingWorkKind {
        if pendingTranslation != nil { return .translation }
        if pendingDownload != nil { return .download }
        return .none
    }

    internal func enqueuePendingTranslationForTesting(text: String) -> Task<String, Error> {
        nextSlotId &+= 1
        let slotId = nextSlotId
        return Task { @MainActor [weak self] in
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, Error>) in
                guard let self else {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let waiter = PendingWaiter<String, Error>(id: slotId, text: text, continuation: continuation)
                self.pendingTranslation = waiter
            }
        }
    }

    internal func enqueuePendingDownloadForTesting() -> Task<Bool, Never> {
        nextSlotId &+= 1
        let slotId = nextSlotId
        return Task { @MainActor [weak self] in
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                guard let self else {
                    continuation.resume(returning: false)
                    return
                }
                let waiter = PendingWaiter<Bool, Never>(id: slotId, continuation: continuation)
                self.pendingDownload = waiter
            }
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
        let directStatus = await LanguageAvailability().status(from: src, to: dst)
        await refreshPackStatus()

        if directStatus == .unsupported || packStatus == .unsupported {
            throw NSError(
                domain: "KhuuOffline",
                code: 4,
                userInfo: [NSLocalizedDescriptionKey: "On-device translation for this language pair is unsupported on this device."]
            )
        }

        // Fast path when the requested offline language pair is installed locally
        if directStatus == .installed {
            let session = TranslationSession(installedSource: src, target: dst)
            let response = try await session.translate(clean)
            return response.targetText
        }

        // `.translationTask` cannot present downloads or progress reliably while backgrounded;
        // fail fast instead of hanging for the full 25 s timeout.
        if UIApplication.shared.applicationState != .active, packStatus != .installed {
            throw NSError(
                domain: "KhuuOffline",
                code: 17,
                userInfo: [
                    NSLocalizedDescriptionKey: "Offline translation pack is not installed. Return to Khuu to download it while online."
                ]
            )
        }

        // Fallback via SwiftUI `.translationTask` host with bounded timeout & cancellation safety
        // (iOS 26.4+ SDKs can opt into `.lowLatency` behind an availability check.)
        nextSlotId &+= 1
        let slotId = nextSlotId

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                displacePendingTranslation()
                let waiter = PendingWaiter<String, Error>(id: slotId, text: clean, continuation: continuation)
                waiter.setTimeoutTask(Self.makeCancellableTimeoutTask(delayMs: 25_000) { [weak self] in
                    self?.completePendingTranslation(
                        slotId: slotId,
                        result: .failure(
                            NSError(
                                domain: "KhuuOffline",
                                code: 5,
                                userInfo: [NSLocalizedDescriptionKey: "Offline translation timed out. Download the offline pack in Server & Audio."]
                            )
                        )
                    )
                })
                pendingTranslation = waiter
                pendingTranslationSource = sourceLang
                pendingTranslationTarget = targetLang
                triggerTranslationTask(source: sourceLang, target: targetLang)
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.completePendingTranslation(slotId: slotId, result: .failure(CancellationError()))
            }
        }
    }

    /// Handles a translation request slot against an injected translate operation.
    internal nonisolated func processPendingTranslation(
        using translate: @escaping @Sendable (String) async throws -> String
    ) async {
        let translationSlot: (String, PendingWaiter<String, Error>)? = await MainActor.run {
            guard let item = self.pendingTranslation else { return nil }
            self.pendingTranslation = nil
            self.pendingTranslationSource = nil
            self.pendingTranslationTarget = nil
            self.inFlightTranslation = item
            return (item.text ?? "", item)
        }
        guard let (text, item) = translationSlot else { return }
        do {
            let translated = try await translate(text)
            await refreshPackStatus()
            await MainActor.run {
                if self.inFlightTranslation === item { self.inFlightTranslation = nil }
                item.settle(.success(translated))
            }
        } catch {
            await MainActor.run {
                if self.inFlightTranslation === item { self.inFlightTranslation = nil }
                item.settle(.failure(error))
            }
        }
    }

    /// Handles a pack download slot against an injected prepare operation.
    internal nonisolated func processPendingDownload(
        using prepare: @escaping @Sendable () async throws -> Void
    ) async {
        let downloadSlot: PendingWaiter<Bool, Never>? = await MainActor.run {
            guard let item = self.pendingDownload else { return nil }
            self.pendingDownload = nil
            self.inFlightDownload = item
            return item
        }
        guard let item = downloadSlot else { return }
        do {
            try await prepare()
            await refreshPackStatus()
            let installed = await MainActor.run { self.packStatus == .installed }
            await MainActor.run {
                if self.inFlightDownload === item { self.inFlightDownload = nil }
                item.settle(.success(installed))
            }
        } catch {
            await refreshPackStatus()
            await MainActor.run {
                if self.inFlightDownload === item { self.inFlightDownload = nil }
                item.settle(.success(false))
            }
        }
    }

    /// Invoked by `RootContentView`'s `.translationTask(offlineService.translationConfiguration)`.
    internal nonisolated func handleTranslationTaskSession(_ box: SendableTranslationSession) async {
        // Translation requests are time-sensitive and win priority; a pending pack download
        // is then served in the same session so concurrent download/translation work never starves.
        await processPendingTranslation { text in
            try await box.session.translate(text).targetText
        }
        await processPendingDownload {
            try await box.session.prepareTranslation()
        }
    }

    /// Transcribes decoded Float32 mono PCM samples completely on-device off the MainActor.
    nonisolated public func transcribeFloat32PCM(
        _ floats: [Float],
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
        guard !floats.isEmpty else { return "" }

        let requestedLocaleId = language == .th ? "th-TH" : "en-US"
        let requestedLocale = Locale(identifier: requestedLocaleId)
        // Thai is absent from `SpeechTranscriber.supportedLocales` on several iOS 26 builds:
        // dynamically verify at runtime and fall back to on-device SFSpeechRecognizer.
        guard await Self.speechTranscriberSupports(localeIdentifier: requestedLocaleId),
              let supportedLocale = await SpeechTranscriber.supportedLocale(equivalentTo: requestedLocale) else {
            return try await Self.transcribeWithSFSpeechRecognizerOnDevice(
                floats: floats,
                sampleRate: sampleRate,
                language: language
            )
        }

        let transcriber = SpeechTranscriber(
            locale: supportedLocale,
            transcriptionOptions: [],
            reportingOptions: [],
            attributeOptions: []
        )

        // Verify assets are installed locally instead of blocking on a network download while offline.
        if (try await AssetInventory.assetInstallationRequest(supporting: [transcriber])) != nil {
            throw NSError(
                domain: "KhuuOffline",
                code: 6,
                userInfo: [
                    NSLocalizedDescriptionKey: "Offline speech model for \(language.fullLabel) is not installed yet. Download Offline Packs in Server & Audio while online."
                ]
            )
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

        guard let srcBuffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: AVAudioFrameCount(floats.count)),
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
        if let targetFormat, targetFormat != sourceFormat {
            guard let converter = AVAudioConverter(from: sourceFormat, to: targetFormat) else {
                throw NSError(
                    domain: "KhuuOffline",
                    code: 7,
                    userInfo: [NSLocalizedDescriptionKey: "Unable to convert audio format for offline speech recognition."]
                )
            }
            feedBuffer = try Self.convertBufferToEndOfStream(srcBuffer, using: converter, targetFormat: targetFormat)
        } else {
            feedBuffer = srcBuffer
        }

        let (inputSequence, inputBuilder) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let analyzerBox = SpeechAnalyzerBox(analyzer)

        let collectTask = Task<String, Error> {
            var chunks: [String] = []
            for try await result in transcriber.results {
                try Task.checkCancellation()
                let piece = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                if !piece.isEmpty {
                    chunks.append(piece)
                }
            }
            return chunks.joined(separator: language == .th ? "" : " ")
        }

        return try await withTaskCancellationHandler {
            do {
                try await analyzer.start(inputSequence: inputSequence)
                inputBuilder.yield(AnalyzerInput(buffer: feedBuffer))
                inputBuilder.finish()
                try await analyzer.finalizeAndFinishThroughEndOfInput()
                return try await collectTask.value
            } catch {
                inputBuilder.finish()
                collectTask.cancel()
                await analyzer.cancelAndFinishNow()
                throw error
            }
        } onCancel: {
            inputBuilder.finish()
            collectTask.cancel()
            let box = analyzerBox
            Task {
                await box.analyzer.cancelAndFinishNow()
            }
        }
    }

    private final class SpeechAnalyzerBox: @unchecked Sendable {
        let analyzer: SpeechAnalyzer
        init(_ analyzer: SpeechAnalyzer) { self.analyzer = analyzer }
    }

    /// On-device `SFSpeechRecognizer` fallback used whenever `SpeechTranscriber`
    /// does not advertise Thai at runtime. `requiresOnDeviceRecognition = true`
    /// keeps offline mode strictly zero-network.
    private final class SpeechRecognitionCompletionGate: @unchecked Sendable {
        private struct State {
            var settled = false
            var continuation: CheckedContinuation<String, Error>?
            var task: SFSpeechRecognitionTask?
            var pendingResult: Result<String, Error>?
        }

        private let lock = OSAllocatedUnfairLock(uncheckedState: State())

        func prepare(_ continuation: CheckedContinuation<String, Error>) {
            let immediate: Result<String, Error>? = lock.withLockUnchecked { state in
                state.continuation = continuation
                return state.settled ? state.pendingResult : nil
            }
            if let immediate {
                continuation.resume(with: immediate)
            }
        }

        func attach(_ task: SFSpeechRecognitionTask) {
            let shouldCancel = lock.withLockUnchecked { state -> Bool in
                if state.settled { return true }
                state.task = task
                return false
            }
            if shouldCancel {
                task.cancel()
            }
        }

        func finish(_ result: Result<String, Error>) {
            let (continuation, taskToCancel): (CheckedContinuation<String, Error>?, SFSpeechRecognitionTask?) =
                lock.withLockUnchecked { state in
                    guard !state.settled else { return (nil, nil) }
                    state.settled = true
                    state.pendingResult = result
                    let pending = state.continuation
                    state.continuation = nil
                    let task = state.task
                    state.task = nil
                    if case .failure = result {
                        return (pending, task)
                    }
                    return (pending, nil)
                }
            taskToCancel?.cancel()
            continuation?.resume(with: result)
        }
    }

    @MainActor
    private static func transcribeWithSFSpeechRecognizerOnDevice(
        floats: [Float],
        sampleRate: Double,
        language: LanguageCode
    ) async throws -> String {
        let authorization: SFSpeechRecognizerAuthorizationStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard authorization == .authorized else {
            throw NSError(
                domain: "KhuuOffline",
                code: 11,
                userInfo: [NSLocalizedDescriptionKey: "Speech recognition permission is required for offline voice fallback."]
            )
        }
        let localeId = language == .th ? "th-TH" : "en-US"
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)),
              recognizer.isAvailable else {
            throw NSError(
                domain: "KhuuOffline",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "On-device speech model unavailable for \(language.fullLabel)."]
            )
        }
        guard recognizer.supportsOnDeviceRecognition else {
            throw NSError(
                domain: "KhuuOffline",
                code: 12,
                userInfo: [NSLocalizedDescriptionKey: "On-device speech recognition is not supported for \(language.fullLabel) on this device."]
            )
        }

        // WAV encoding and disk write can involve seconds of PCM; keep them off the MainActor.
        let tempURL: URL? = try await Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            let pcm = PCMCodec.encodeFloat32ToInt16Base64WithMetrics(floats).pcm16Data
            guard !pcm.isEmpty else { return nil }
            let safeRate = sampleRate.isFinite && sampleRate > 0 ? Int(round(sampleRate)) : 16_000
            let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: pcm, sampleRate: safeRate)
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent("khuu-offline-speech-\(UUID().uuidString).wav")
            try wav.write(to: url, options: [.atomic])
            return url
        }.value
        guard let tempURL else { return "" }
        defer { try? FileManager.default.removeItem(at: tempURL) }

        let request = SFSpeechURLRecognitionRequest(url: tempURL)
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false

        let gate = SpeechRecognitionCompletionGate()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<String, Error>) in
                gate.prepare(continuation)
                let task = recognizer.recognitionTask(with: request) { result, error in
                    if let error {
                        gate.finish(.failure(error))
                        return
                    }
                    guard let result else {
                        // Terminal (nil, nil) callback must still resume exactly once.
                        gate.finish(.success(""))
                        return
                    }
                    guard result.isFinal else { return }
                    let text = result.bestTranscription.formattedString
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    gate.finish(.success(text))
                }
                gate.attach(task)
            }
        } onCancel: {
            gate.finish(.failure(CancellationError()))
        }
    }

    nonisolated private static func convertBufferToEndOfStream(
        _ srcBuffer: AVAudioPCMBuffer,
        using converter: AVAudioConverter,
        targetFormat: AVAudioFormat
    ) throws -> AVAudioPCMBuffer {
        let ratio = targetFormat.sampleRate / max(1.0, srcBuffer.format.sampleRate)
        let estimatedFrames = max(64, Int(ceil(Double(srcBuffer.frameLength) * ratio)) + 128)
        let chunkCapacity: AVAudioFrameCount = 8192
        var chunks: [AVAudioPCMBuffer] = []
        var totalFrames: AVAudioFrameCount = 0

        let supplied = OSAllocatedUnfairLock(initialState: false)
        let srcBox = AudioBufferTransferBox(srcBuffer)
        while true {
            guard let chunk = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: chunkCapacity) else {
                throw NSError(
                    domain: "KhuuOffline",
                    code: 8,
                    userInfo: [NSLocalizedDescriptionKey: "Failed to allocate audio buffer for offline transcription."]
                )
            }
            var err: NSError?
            let status = converter.convert(to: chunk, error: &err) { _, outStatus in
                let already = supplied.withLock { done -> Bool in
                    if done { return true }
                    done = true
                    return false
                }
                if already {
                    outStatus.pointee = .endOfStream
                    return nil
                }
                outStatus.pointee = .haveData
                return srcBox.buffer
            }
            if let err {
                throw err
            }
            if chunk.frameLength > 0 {
                chunks.append(chunk)
                totalFrames += chunk.frameLength
            }
            if status == .endOfStream || status == .error || (status == .inputRanDry && chunk.frameLength == 0) {
                break
            }
        }

        guard totalFrames > 0 else {
            throw NSError(
                domain: "KhuuOffline",
                code: 9,
                userInfo: [NSLocalizedDescriptionKey: "Audio conversion produced no frames for offline transcription."]
            )
        }
        if chunks.count == 1 {
            return chunks[0]
        }

        let capacity = max(totalFrames, AVAudioFrameCount(estimatedFrames))
        guard let merged = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
            throw NSError(
                domain: "KhuuOffline",
                code: 10,
                userInfo: [NSLocalizedDescriptionKey: "Failed to merge converted audio buffer."]
            )
        }
        merged.frameLength = totalFrames
        let channelCount = Int(targetFormat.channelCount)
        let bytesPerFrame = Int(targetFormat.streamDescription.pointee.mBytesPerFrame)
        let isInterleaved = targetFormat.isInterleaved

        let dstList = UnsafeMutableAudioBufferListPointer(merged.mutableAudioBufferList)
        var frameOffset = 0
        for chunk in chunks {
            let frames = Int(chunk.frameLength)
            let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: chunk.audioBufferList))
            let bufferCount = isInterleaved ? 1 : channelCount
            let copyBytes = frames * bytesPerFrame
            let byteOffset = frameOffset * bytesPerFrame
            for b in 0..<min(bufferCount, min(srcList.count, dstList.count)) {
                if let srcBase = srcList[b].mData, let dstBase = dstList[b].mData, copyBytes > 0 {
                    memcpy(dstBase.advanced(by: byteOffset), srcBase, copyBytes)
                }
            }
            frameOffset += frames
        }
        return merged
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

        let utterance = AVSpeechUtterance(string: clean)
        let localeId: String
        switch language {
        case .th: localeId = "th-TH"
        case .et: localeId = "et-EE"
        case .en: localeId = "en-US"
        }
        utterance.voice = AVSpeechSynthesisVoice(language: localeId)
        utterance.rate = slow ? 0.36 : AVSpeechUtteranceDefaultSpeechRate

        activeUtterance = utterance
        speakCompletion = onComplete
        isSpeaking = true
        onSpeakingStateChanged?(true)
        synthesizer.speak(utterance)
    }

    public func stopSpeaking() {
        let displaced = speakCompletion
        let wasSpeaking = isSpeaking || synthesizer.isSpeaking
        speakCompletion = nil
        activeUtterance = nil
        isSpeaking = false
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        if wasSpeaking {
            onSpeakingStateChanged?(false)
        }
        displaced?()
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
        let finishedId = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let active = self.activeUtterance, ObjectIdentifier(active) == finishedId else { return }
            self.activeUtterance = nil
            self.isSpeaking = false
            self.onSpeakingStateChanged?(false)
            let cb = self.speakCompletion
            self.speakCompletion = nil
            cb?()
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let canceledId = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let active = self.activeUtterance, ObjectIdentifier(active) == canceledId else { return }
            self.activeUtterance = nil
            self.isSpeaking = false
            self.onSpeakingStateChanged?(false)
            let cb = self.speakCompletion
            self.speakCompletion = nil
            cb?()
        }
    }
}
