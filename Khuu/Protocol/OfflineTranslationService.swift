import KhuuCore
import AVFAudio
import Foundation
import Observation
#if canImport(Speech)
import Speech
#endif
import Translation
import UIKit
import os

public enum OfflinePackStatus: String, Sendable, Equatable {
    case unknown
    case installed
    case downloadable
    case unsupported
}

// MARK: - Offline speech capability model

/// Mirrors `AssetInventory.Status` without importing `Speech`, so locale capability
/// decisions stay testable on Linux/simulator and can be shared across concurrency domains.
public enum OfflineSpeechAssetStatus: String, Sendable, Equatable {
    case unknown
    case unsupported
    case supported
    case downloading
    case installed
}

/// Engine selected for an offline voice transcription request.
public enum OfflineSpeechTranscriptionRoute: String, Sendable, Equatable {
    /// iOS 26+ `SpeechAnalyzer` with `SpeechTranscriber` + `SpeechDetector` (no ~1 min limit).
    case speechAnalyzer
    /// Legacy on-device `SFSpeechRecognizer` fallback (`requiresOnDeviceRecognition = true`).
    case onDeviceSFSpeechRecognizer
    /// No on-device transcription engine is usable for the locale; text-only translation
    /// via `TranslationSession` remains available independently.
    case unavailable
}

/// Reason the primary `SpeechAnalyzer` route was not selected.
public enum OfflineSpeechFallbackReason: String, Sendable, Equatable {
    case none
    case speechFrameworkUnavailable
    case speechAnalyzerUnavailable
    case localeUnsupported
    case assetsNotInstalled
    case assetsDownloading
    case assetsUnsupported
    case assetsUnknown
}

/// Snapshot of local speech capability for one app language. Pure value type so route
/// selection and fallback behavior can be unit tested without touching Speech frameworks.
public struct OfflineSpeechLocaleCapabilities: Sendable, Equatable {
    public let language: LanguageCode
    public let requestedLocaleIdentifier: String
    public let resolvedSpeechAnalyzerLocaleIdentifier: String?
    public let speechAnalyzerAvailable: Bool
    public let assetStatus: OfflineSpeechAssetStatus
    public let onDeviceSFSpeechRecognizerAvailable: Bool

    public init(
        language: LanguageCode,
        requestedLocaleIdentifier: String,
        resolvedSpeechAnalyzerLocaleIdentifier: String?,
        speechAnalyzerAvailable: Bool,
        assetStatus: OfflineSpeechAssetStatus,
        onDeviceSFSpeechRecognizerAvailable: Bool
    ) {
        self.language = language
        self.requestedLocaleIdentifier = requestedLocaleIdentifier
        self.resolvedSpeechAnalyzerLocaleIdentifier = resolvedSpeechAnalyzerLocaleIdentifier
        self.speechAnalyzerAvailable = speechAnalyzerAvailable
        self.assetStatus = assetStatus
        self.onDeviceSFSpeechRecognizerAvailable = onDeviceSFSpeechRecognizerAvailable
    }
}

/// Resolved availability/fallback decision returned by speech preflight. Never starts a download.
public struct OfflineSpeechPreflightResult: Sendable, Equatable {
    public let capabilities: OfflineSpeechLocaleCapabilities
    public let route: OfflineSpeechTranscriptionRoute
    public let fallbackReason: OfflineSpeechFallbackReason

    public init(
        capabilities: OfflineSpeechLocaleCapabilities,
        route: OfflineSpeechTranscriptionRoute,
        fallbackReason: OfflineSpeechFallbackReason
    ) {
        self.capabilities = capabilities
        self.route = route
        self.fallbackReason = fallbackReason
    }
}

/// Outcome of a bounded asset preparation attempt for one language.
public struct OfflineSpeechPreparationResult: Sendable, Equatable {
    public let preflight: OfflineSpeechPreflightResult
    public let downloadAttempted: Bool
    public let downloadSucceeded: Bool?
    public let timedOut: Bool
    public let finalRoute: OfflineSpeechTranscriptionRoute
    public let finalAssetStatus: OfflineSpeechAssetStatus
    public let message: String?

    public init(
        preflight: OfflineSpeechPreflightResult,
        downloadAttempted: Bool,
        downloadSucceeded: Bool?,
        timedOut: Bool,
        finalRoute: OfflineSpeechTranscriptionRoute,
        finalAssetStatus: OfflineSpeechAssetStatus,
        message: String?
    ) {
        self.preflight = preflight
        self.downloadAttempted = downloadAttempted
        self.downloadSucceeded = downloadSucceeded
        self.timedOut = timedOut
        self.finalRoute = finalRoute
        self.finalAssetStatus = finalAssetStatus
        self.message = message
    }
}

internal struct OfflineSpeechDownloadOutcome: Sendable, Equatable {
    let requested: Bool
    let succeeded: Bool
    let timedOut: Bool
    let finalAssetStatus: OfflineSpeechAssetStatus
    let message: String?
}

internal enum OfflineSpeechTiming {
    static let preflightMs = 2_500
    static let analyzerProbeMs = 500
    static let localeProbeMs = 800
    static let assetStatusProbeMs = 1_200
    static let recognizerProbeMs = 800
    static let assetRequestMs = 5_000
    static let downloadMs = 180_000
    static let analyzerFinalizeMs = 30_000
    static let resultCollectionMs = 30_000
}

internal enum OfflineSpeechErrorCode {
    static let onDeviceModelUnavailable = 3
    static let speechAssetsNotInstalled = 6
    static let permissionRequired = 11
    static let onDeviceRecognitionUnsupported = 12
    static let preflightTimedOut = 20
    static let assetRequestTimedOut = 21
    static let assetDownloadTimedOut = 22
    static let analyzerFinalizeTimedOut = 23
    static let resultCollectionTimedOut = 24
}

/// Sendable progress relay used by probe closures so function-type parameters stay plain
/// values (no nested `@escaping` attribute in stored closure types).
internal final class OfflineSpeechProgressSink: @unchecked Sendable {
    private let handler: @Sendable (Double) -> Void

    init(_ handler: @escaping @Sendable (Double) -> Void) {
        self.handler = handler
    }

    func report(_ fraction: Double) {
        handler(fraction)
    }
}

/// Injectable seam around `Speech`/`AssetInventory`/`SFSpeechRecognizer` so preflight
/// orchestration and fallback selection can be unit tested without live frameworks,
/// network downloads, or speech input.
internal struct OfflineSpeechFrameworkProbe: Sendable {
    let isSpeechAnalyzerAvailable: @Sendable () async -> Bool
    let resolvedSpeechAnalyzerLocale: @Sendable (_ requestedLocaleIdentifier: String) async -> String?
    let assetStatus: @Sendable (_ resolvedLocaleIdentifier: String) async -> OfflineSpeechAssetStatus
    let isOnDeviceRecognizerAvailable: @Sendable (_ localeIdentifier: String) async -> Bool
    let downloadSpeechAssets: @Sendable (
        _ resolvedLocaleIdentifiers: [String],
        _ timeoutMs: Int,
        _ progress: OfflineSpeechProgressSink
    ) async -> OfflineSpeechDownloadOutcome
}

internal extension OfflineSpeechFrameworkProbe {
    static let unavailable = OfflineSpeechFrameworkProbe(
        isSpeechAnalyzerAvailable: { () async -> Bool in false },
        resolvedSpeechAnalyzerLocale: { (_: String) async -> String? in nil },
        assetStatus: { (_: String) async -> OfflineSpeechAssetStatus in .unsupported },
        isOnDeviceRecognizerAvailable: { (_: String) async -> Bool in false },
        downloadSpeechAssets: { _, _, progress in
            progress.report(0)
            return OfflineSpeechDownloadOutcome(
                requested: false,
                succeeded: false,
                timedOut: false,
                finalAssetStatus: .unsupported,
                message: "Speech framework is unavailable on this platform."
            )
        }
    )

    static var live: OfflineSpeechFrameworkProbe {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            return LiveSpeechProbeFactory.make()
        }
        #endif
        return .unavailable
    }
}

internal final class OfflineSpeechUncheckedBox<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) {
        self.value = value
    }
}

/// Thread-safe registry of active on-device speech operations owned by one service instance.
/// Teardown (`cancelPendingWork()`) invokes every registered cancellation handler and clears
/// the registry so analyzer tasks and fallback recognition tasks stop and release resources.
internal final class ActiveSpeechSessionRegistry: @unchecked Sendable {
    private let lock = OSAllocatedUnfairLock(uncheckedState: [UUID: @Sendable () -> Void]())

    func register(cancel: @escaping @Sendable () -> Void) -> UUID {
        let id = UUID()
        lock.withLockUnchecked { state in
            state[id] = cancel
        }
        return id
    }

    func unregister(_ id: UUID) {
        lock.withLockUnchecked { state in
            _ = state.removeValue(forKey: id)
        }
    }

    func cancelAll() {
        let handlers = lock.withLockUnchecked { state -> [@Sendable () -> Void] in
            let all = Array(state.values)
            state.removeAll()
            return all
        }
        for handler in handlers {
            handler()
        }
    }

    var activeCount: Int {
        lock.withLockUnchecked { $0.count }
    }
}

/// Single-shot cancellation flag + handler list shared by analyzer and `SFSpeechRecognizer`
/// sessions. Handlers registered after cancellation execute immediately.
internal final class OfflineSpeechCancellationBox: @unchecked Sendable {
    private struct State {
        var cancelled = false
        var handlers: [@Sendable () -> Void] = []
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    func addHandler(_ handler: @escaping @Sendable () -> Void) {
        let runImmediately = lock.withLockUnchecked { state -> Bool in
            if state.cancelled { return true }
            state.handlers.append(handler)
            return false
        }
        if runImmediately {
            handler()
        }
    }

    func cancel() {
        let handlers = lock.withLockUnchecked { state -> [@Sendable () -> Void] in
            state.cancelled = true
            let copy = state.handlers
            state.handlers.removeAll()
            return copy
        }
        for handler in handlers {
            handler()
        }
    }

    var isCancelled: Bool {
        lock.withLockUnchecked { $0.cancelled }
    }
}

private struct SpeechTranscriptionExecution: Sendable {
    let probe: OfflineSpeechFrameworkProbe
    let registry: ActiveSpeechSessionRegistry
    let registrationID: UUID
    let cancellationBox: OfflineSpeechCancellationBox
}

/// Single-shot continuation gate used by `withBoundedWait` so timeout, cancellation,
/// and an operation racing to finish resume the continuation at most once.
private final class BoundedOperationGate<Value: Sendable>: @unchecked Sendable {
    private struct State {
        var continuation: CheckedContinuation<Value, Error>?
        var settled = false
        var pendingResult: Result<Value, Error>?
        var operationTask: Task<Void, Never>?
        var timeoutTask: Task<Void, Never>?
    }

    private let lock = OSAllocatedUnfairLock(uncheckedState: State())

    /// Installs the continuation. Returns `false` after resuming immediately if the gate
    /// was already settled (for example cancellation arrived before setup finished).
    func start(_ continuation: CheckedContinuation<Value, Error>) -> Bool {
        let immediate: Result<Value, Error>? = lock.withLockUnchecked { state in
            if state.settled {
                return state.pendingResult ?? .failure(CancellationError())
            }
            state.continuation = continuation
            return nil
        }
        if let immediate {
            continuation.resume(with: immediate)
            return false
        }
        return true
    }

    func attachOperation(_ task: Task<Void, Never>) {
        let shouldCancel = lock.withLockUnchecked { state -> Bool in
            if state.settled { return true }
            state.operationTask = task
            return false
        }
        if shouldCancel {
            task.cancel()
        }
    }

    func attachTimeout(_ task: Task<Void, Never>) {
        let shouldCancel = lock.withLockUnchecked { state -> Bool in
            if state.settled { return true }
            state.timeoutTask = task
            return false
        }
        if shouldCancel {
            task.cancel()
        }
    }

    func finish(_ result: Result<Value, Error>) {
        let (continuation, operationTask, timeoutTask): (
            CheckedContinuation<Value, Error>?,
            Task<Void, Never>?,
            Task<Void, Never>?
        ) = lock.withLockUnchecked { state in
            guard !state.settled else { return (nil, nil, nil) }
            state.settled = true
            state.pendingResult = result
            let continuation = state.continuation
            state.continuation = nil
            let operationTask = state.operationTask
            state.operationTask = nil
            let timeoutTask = state.timeoutTask
            state.timeoutTask = nil
            return (continuation, operationTask, timeoutTask)
        }
        operationTask?.cancel()
        timeoutTask?.cancel()
        continuation?.resume(with: result)
    }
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
/// iOS 26 `SpeechAnalyzer` (`SpeechTranscriber` + `SpeechDetector`), and `AVSpeechSynthesizer`.
///
/// Speech pipeline & fallbacks:
/// - iOS 26+ builds import `Speech` behind `#if canImport(Speech)` and use `SpeechAnalyzer`
///   for locally installed `SpeechTranscriber` assets, removing the `SFSpeechRecognizer`
///   ~1-minute utterance limit for supported locales.
/// - If `SpeechAnalyzer`, its locale, or its downloaded assets are unavailable, offline voice
///   falls back to on-device `SFSpeechRecognizer` (`requiresOnDeviceRecognition = true`).
///   That fallback requires `NSSpeechRecognitionUsageDescription` in `Info.plist`
///   (already present in `Khuu/App/Info.plist`).
/// - Text-only offline translation via `TranslationSession` remains independent of speech
///   asset availability; Estonian translation stays intentionally unsupported while locale
///   speech capability is reported honestly by preflight.
@MainActor
@Observable
public final class OfflineTranslationService: NSObject, AVSpeechSynthesizerDelegate {
    nonisolated private static let logger = Logger(subsystem: "ee.personal.khuu", category: "OfflineTranslationService")

    public private(set) var packStatus: OfflinePackStatus = .unknown
    public private(set) var speechAssetsInstalled: Bool = false
    public private(set) var isSpeaking: Bool = false
    public private(set) var speechPreflightResults: [OfflineSpeechPreflightResult] = []
    public private(set) var speechAssetDownloadProgress: Double?
    public var translationConfiguration: TranslationSession.Configuration?

    public var isFullyReadyOffline: Bool {
        packStatus == .installed && speechAssetsInstalled
    }

    /// True when every offline EN/TH speech locale has a usable route (`SpeechAnalyzer`
    /// with installed assets or the on-device `SFSpeechRecognizer` fallback), even if
    /// legacy `SpeechTranscriber` assets have not been downloaded.
    public var isOfflineVoiceUsable: Bool {
        guard let en = speechPreflightResults.first(where: { $0.capabilities.language == .en }),
              let th = speechPreflightResults.first(where: { $0.capabilities.language == .th }) else {
            return false
        }
        return en.route != .unavailable && th.route != .unavailable
    }

    private let synthesizer = AVSpeechSynthesizer()
    private weak var activeUtterance: AVSpeechUtterance?
    private var speakCompletion: (@Sendable () -> Void)?
    private let speechProbe: OfflineSpeechFrameworkProbe
    private let activeSpeechSessions = ActiveSpeechSessionRegistry()
    private var nextSpeechDownloadToken: UInt64 = 0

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
        self.speechProbe = .live
        super.init()
        synthesizer.usesApplicationAudioSession = true
        synthesizer.delegate = self
    }

    internal init(speechProbe: OfflineSpeechFrameworkProbe) {
        self.speechProbe = speechProbe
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

        let preflights = await Self.speechPreflights(
            for: [LanguageCode.en, .et, .th],
            probe: speechProbe,
            timeoutMs: OfflineSpeechTiming.preflightMs
        )
        mergeSpeechPreflights(preflights)
        speechAssetsInstalled = Self.areSpeechAssetsReadyForOfflineVoice(from: speechPreflightResults)
    }

    /// Dynamic runtime verification of `SpeechTranscriber.supportedLocales` / equivalent
    /// locale support. Some iOS 26 builds omit Thai (`th-TH`), requiring `SFSpeechRecognizer`
    /// fallback. Returns `false` when `Speech` cannot be imported or iOS 26 is unavailable.
    nonisolated public static func speechTranscriberSupports(localeIdentifier: String) async -> Bool {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            guard SpeechTranscriber.isAvailable else { return false }
            return await SpeechTranscriber.supportedLocale(
                equivalentTo: Locale(identifier: localeIdentifier)
            ) != nil
        }
        #endif
        return false
    }

    /// Canonical BCP-47 locale requested for each app language. Estonian is reported
    /// honestly through preflight even though offline translation remains EN <-> TH only.
    nonisolated internal static func preferredSpeechLocaleIdentifier(for language: LanguageCode) -> String {
        switch language {
        case .en: return "en-US"
        case .et: return "et-EE"
        case .th: return "th-TH"
        }
    }

    /// Pure route resolver shared by live preflight and unit tests. Never throws or performs I/O.
    nonisolated internal static func resolveSpeechPreflight(
        capabilities: OfflineSpeechLocaleCapabilities
    ) -> OfflineSpeechPreflightResult {
        let fallbackReason: OfflineSpeechFallbackReason
        if !capabilities.speechAnalyzerAvailable {
            fallbackReason = .speechAnalyzerUnavailable
        } else if capabilities.resolvedSpeechAnalyzerLocaleIdentifier == nil {
            fallbackReason = .localeUnsupported
        } else {
            switch capabilities.assetStatus {
            case .installed:
                fallbackReason = .none
            case .supported:
                fallbackReason = .assetsNotInstalled
            case .downloading:
                fallbackReason = .assetsDownloading
            case .unsupported:
                fallbackReason = .assetsUnsupported
            case .unknown:
                fallbackReason = .assetsUnknown
            }
        }

        if fallbackReason == .none {
            return OfflineSpeechPreflightResult(
                capabilities: capabilities,
                route: .speechAnalyzer,
                fallbackReason: .none
            )
        }
        let route: OfflineSpeechTranscriptionRoute = capabilities.onDeviceSFSpeechRecognizerAvailable
            ? .onDeviceSFSpeechRecognizer
            : .unavailable
        return OfflineSpeechPreflightResult(
            capabilities: capabilities,
            route: route,
            fallbackReason: fallbackReason
        )
    }

    /// Preflights locale support and `AssetInventory` status without downloading.
    /// Returns an explicit fallback decision (`SpeechAnalyzer`, on-device
    /// `SFSpeechRecognizer`, or unavailable) for English, Estonian, or Thai.
    /// Each framework query is bounded by `timeoutMs` so app launch/translation never hangs.
    nonisolated public static func speechPreflight(
        for language: LanguageCode
    ) async -> OfflineSpeechPreflightResult {
        await Self.speechPreflight(
            for: language,
            probe: .live,
            timeoutMs: OfflineSpeechTiming.preflightMs
        )
    }

    internal nonisolated static func speechPreflight(
        for language: LanguageCode,
        probe: OfflineSpeechFrameworkProbe,
        timeoutMs: Int = OfflineSpeechTiming.preflightMs
    ) async -> OfflineSpeechPreflightResult {
        let requestedLocale = Self.preferredSpeechLocaleIdentifier(for: language)
        let analyzerTimeout = min(timeoutMs, OfflineSpeechTiming.analyzerProbeMs)
        let localeTimeout = min(timeoutMs, OfflineSpeechTiming.localeProbeMs)
        let assetTimeout = min(timeoutMs, OfflineSpeechTiming.assetStatusProbeMs)
        let recognizerTimeout = min(timeoutMs, OfflineSpeechTiming.recognizerProbeMs)

        async let recognizerAvailableTask: Bool = Self.boundedValue(
            timeoutMs: recognizerTimeout,
            fallback: false
        ) {
            await probe.isOnDeviceRecognizerAvailable(requestedLocale)
        }

        let analyzerAvailable = await Self.boundedValue(
            timeoutMs: analyzerTimeout,
            fallback: false
        ) {
            await probe.isSpeechAnalyzerAvailable()
        }

        var resolvedLocale: String?
        var assetStatus: OfflineSpeechAssetStatus = .unknown
        if analyzerAvailable {
            resolvedLocale = await Self.boundedValue(
                timeoutMs: localeTimeout,
                fallback: nil
            ) {
                await probe.resolvedSpeechAnalyzerLocale(requestedLocale)
            }
            if let resolvedLocale {
                let resolved = resolvedLocale
                assetStatus = await Self.boundedValue(
                    timeoutMs: assetTimeout,
                    fallback: OfflineSpeechAssetStatus.unknown
                ) {
                    await probe.assetStatus(resolved)
                }
            }
        } else {
            assetStatus = .unsupported
        }

        let recognizerAvailable = await recognizerAvailableTask
        let capabilities = OfflineSpeechLocaleCapabilities(
            language: language,
            requestedLocaleIdentifier: requestedLocale,
            resolvedSpeechAnalyzerLocaleIdentifier: resolvedLocale,
            speechAnalyzerAvailable: analyzerAvailable,
            assetStatus: assetStatus,
            onDeviceSFSpeechRecognizerAvailable: recognizerAvailable
        )
        return Self.resolveSpeechPreflight(capabilities: capabilities)
    }

    internal nonisolated static func speechPreflights(
        for languages: [LanguageCode],
        probe: OfflineSpeechFrameworkProbe,
        timeoutMs: Int = OfflineSpeechTiming.preflightMs
    ) async -> [OfflineSpeechPreflightResult] {
        let requested = Self.normalizedLanguages(languages)
        guard !requested.isEmpty else { return [] }
        return await withTaskGroup(of: OfflineSpeechPreflightResult.self) { group in
            for language in requested {
                group.addTask {
                    await OfflineTranslationService.speechPreflight(
                        for: language,
                        probe: probe,
                        timeoutMs: timeoutMs
                    )
                }
            }
            var byLanguage: [LanguageCode: OfflineSpeechPreflightResult] = [:]
            for await result in group {
                byLanguage[result.capabilities.language] = result
            }
            return requested.compactMap { byLanguage[$0] }
        }
    }

    /// Bounds preflight/download/analyzer waits. On timeout or cancellation the operation
    /// task is cancelled and the continuation resumes exactly once without blocking on a
    /// non-cooperative framework call.
    nonisolated internal static func withBoundedWait<Value: Sendable>(
        timeoutMs: Int,
        timeoutError: @escaping @Sendable () -> Error,
        operation: @escaping @Sendable () async throws -> Value
    ) async throws -> Value {
        let gate = BoundedOperationGate<Value>()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Value, Error>) in
                if Task.isCancelled {
                    gate.finish(.failure(CancellationError()))
                }
                guard gate.start(continuation) else { return }

                let operationTask = Task {
                    guard !Task.isCancelled else { return }
                    do {
                        let value = try await operation()
                        gate.finish(.success(value))
                    } catch {
                        gate.finish(.failure(error))
                    }
                }
                gate.attachOperation(operationTask)

                let timeoutTask = Task {
                    do {
                        try await Task.sleep(for: .milliseconds(max(1, timeoutMs)))
                    } catch {
                        return
                    }
                    guard !Task.isCancelled else { return }
                    gate.finish(.failure(timeoutError()))
                }
                gate.attachTimeout(timeoutTask)
            }
        } onCancel: {
            gate.finish(.failure(CancellationError()))
        }
    }

    nonisolated internal static func boundedValue<Value: Sendable>(
        timeoutMs: Int,
        fallback: Value,
        operation: @escaping @Sendable () async -> Value
    ) async -> Value {
        do {
            return try await Self.withBoundedWait(
                timeoutMs: timeoutMs,
                timeoutError: {
                    NSError(
                        domain: "KhuuOffline",
                        code: OfflineSpeechErrorCode.preflightTimedOut,
                        userInfo: [NSLocalizedDescriptionKey: "On-device speech preflight timed out."]
                    )
                },
                operation: { await operation() }
            )
        } catch {
            return fallback
        }
    }

    nonisolated internal static func normalizedLanguages(_ languages: [LanguageCode]) -> [LanguageCode] {
        var seen: Set<LanguageCode> = []
        var result: [LanguageCode] = []
        for language in languages where seen.insert(language).inserted {
            result.append(language)
        }
        return result
    }

    nonisolated internal static func uniqueResolvedSpeechLocaleIdentifiers(
        from preflights: [OfflineSpeechPreflightResult]
    ) -> [String] {
        var seen: Set<String> = []
        var identifiers: [String] = []
        for preflight in preflights {
            guard let identifier = preflight.capabilities.resolvedSpeechAnalyzerLocaleIdentifier else { continue }
            if seen.insert(identifier).inserted {
                identifiers.append(identifier)
            }
        }
        return identifiers
    }

    /// Preserves the legacy meaning of `speechAssetsInstalled`: at least one EN/TH locale
    /// uses `SpeechTranscriber` with its assets installed, and every EN/TH locale has an
    /// installed analyzer model or an on-device `SFSpeechRecognizer` fallback.
    nonisolated internal static func areSpeechAssetsReadyForOfflineVoice(
        from preflights: [OfflineSpeechPreflightResult]
    ) -> Bool {
        guard let en = preflights.first(where: { $0.capabilities.language == .en }),
              let th = preflights.first(where: { $0.capabilities.language == .th }) else {
            return false
        }
        var hasSpeechAnalyzerLocale = false
        for result in [en, th] {
            let capabilities = result.capabilities
            if capabilities.speechAnalyzerAvailable,
               capabilities.resolvedSpeechAnalyzerLocaleIdentifier != nil {
                hasSpeechAnalyzerLocale = true
                guard capabilities.assetStatus == .installed else { return false }
            } else {
                guard capabilities.onDeviceSFSpeechRecognizerAvailable else { return false }
            }
        }
        return hasSpeechAnalyzerLocale
    }

    nonisolated internal static func joinTranscriptionChunks(
        _ chunks: [String],
        language: LanguageCode
    ) -> String {
        chunks.joined(separator: language == .th ? "" : " ")
    }

    nonisolated internal static func speechUnavailableError(
        for language: LanguageCode,
        preflight: OfflineSpeechPreflightResult? = nil
    ) -> NSError {
        let reason = preflight?.fallbackReason ?? .speechAnalyzerUnavailable
        let description: String
        let code: Int
        switch reason {
        case .localeUnsupported:
            description = "On-device speech recognition does not support \(language.fullLabel) on this device."
            code = OfflineSpeechErrorCode.onDeviceModelUnavailable
        case .assetsNotInstalled, .assetsDownloading, .assetsUnknown:
            description = "Offline speech model for \(language.fullLabel) is not installed yet. Download Offline Packs in Server & Audio while online."
            code = OfflineSpeechErrorCode.speechAssetsNotInstalled
        case .assetsUnsupported:
            description = "Offline speech assets are unsupported for \(language.fullLabel) on this device."
            code = OfflineSpeechErrorCode.onDeviceModelUnavailable
        case .speechAnalyzerUnavailable, .speechFrameworkUnavailable, .none:
            description = "On-device speech model unavailable for \(language.fullLabel)."
            code = OfflineSpeechErrorCode.onDeviceModelUnavailable
        }
        return NSError(
            domain: "KhuuOffline",
            code: code,
            userInfo: [NSLocalizedDescriptionKey: description]
        )
    }

    /// On-device back-translation ("Check Meaning") using the same TranslationSession.
    public func backTranslate(
        _ text: String,
        from sourceLang: LanguageCode,
        to targetLang: LanguageCode
    ) async throws -> String {
        try await translateText(text, sourceLang: sourceLang, targetLang: targetLang)
    }

    /// Preflights and downloads missing on-device `SpeechTranscriber` assets for
    /// `languages` (English, Estonian, Thai). Locale availability, asset status, and
    /// download progress are bounded; unsupported locales return an explicit fallback
    /// route instead of throwing or hanging. No real download occurs for unsupported or
    /// already-installed locales, and `translateText` remains usable independently.
    ///
    /// Progress is published on `speechAssetDownloadProgress` (0...1) while a download is
    /// active. Failures/timeouts are reported in each result's `timedOut`/`message` fields.
    @discardableResult
    public func prepareOfflineSpeechAssets(
        for languages: [LanguageCode] = LanguageCode.allCases,
        timeoutMs: Int = 180_000 // OfflineSpeechTiming.downloadMs
    ) async -> [OfflineSpeechPreparationResult] {
        let uniqueLanguages = Self.normalizedLanguages(languages)
        guard !uniqueLanguages.isEmpty, !Task.isCancelled else { return [] }

        let initial = await Self.speechPreflights(
            for: uniqueLanguages,
            probe: speechProbe,
            timeoutMs: OfflineSpeechTiming.preflightMs
        )
        mergeSpeechPreflights(initial)

        let needingDownload = initial.filter { result in
            guard result.capabilities.speechAnalyzerAvailable,
                  result.capabilities.resolvedSpeechAnalyzerLocaleIdentifier != nil else {
                return false
            }
            switch result.capabilities.assetStatus {
            case .supported, .downloading:
                return true
            case .installed, .unsupported, .unknown:
                return false
            }
        }

        var outcome: OfflineSpeechDownloadOutcome?
        if !needingDownload.isEmpty, !Task.isCancelled {
            let localeIdentifiers = Self.uniqueResolvedSpeechLocaleIdentifiers(from: needingDownload)
            nextSpeechDownloadToken &+= 1
            let token = nextSpeechDownloadToken
            speechAssetDownloadProgress = 0
            let progressHandler: @Sendable (Double) -> Void = { [weak self] fraction in
                let clamped = min(max(fraction, 0), 1)
                Task { @MainActor [weak self] in
                    guard let self, self.nextSpeechDownloadToken == token else { return }
                    self.speechAssetDownloadProgress = clamped
                }
            }
            let progressSink = OfflineSpeechProgressSink(progressHandler)
            outcome = await speechProbe.downloadSpeechAssets(
                localeIdentifiers,
                timeoutMs,
                progressSink
            )
            if nextSpeechDownloadToken == token {
                nextSpeechDownloadToken &+= 1
                speechAssetDownloadProgress = nil
            }
        }

        let final = await Self.speechPreflights(
            for: uniqueLanguages,
            probe: speechProbe,
            timeoutMs: OfflineSpeechTiming.preflightMs
        )
        mergeSpeechPreflights(final)
        speechAssetsInstalled = Self.areSpeechAssetsReadyForOfflineVoice(from: speechPreflightResults)

        let needingLanguages = Set(needingDownload.map { $0.capabilities.language })
        return final.map { result in
            let attempted = needingLanguages.contains(result.capabilities.language)
            return OfflineSpeechPreparationResult(
                preflight: result,
                downloadAttempted: attempted,
                downloadSucceeded: attempted ? (outcome?.succeeded ?? false) : nil,
                timedOut: attempted ? (outcome?.timedOut ?? false) : false,
                finalRoute: result.route,
                finalAssetStatus: result.capabilities.assetStatus,
                message: attempted ? outcome?.message : nil
            )
        }
    }

    private func mergeSpeechPreflights(_ updated: [OfflineSpeechPreflightResult]) {
        var byLanguage: [LanguageCode: OfflineSpeechPreflightResult] = [:]
        for result in speechPreflightResults {
            byLanguage[result.capabilities.language] = result
        }
        for result in updated {
            byLanguage[result.capabilities.language] = result
        }
        speechPreflightResults = LanguageCode.allCases.compactMap { byLanguage[$0] }
    }

    /// Triggers iOS's native offline EN <-> TH Translation pack download sheet AND pre-downloads
    /// on-device `SpeechTranscriber` assets for both `en-US` and `th-TH`. Speech asset failures
    /// or timeouts never block or fail text-only translation readiness.
    public func prepareOfflineLanguagePack() async -> Bool {
        await refreshPackStatus()
        if packStatus == .unsupported { return false }

        var translationReady = (packStatus == .installed)
        if !translationReady {
            translationReady = await requestTranslationPackDownload()
        }

        // Pre-download both en-US and th-TH SpeechTranscriber assets while online so offline voice works immediately.
        _ = await prepareOfflineSpeechAssets(
            for: [LanguageCode.en, .th],
            timeoutMs: OfflineSpeechTiming.downloadMs
        )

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

    /// Resumes every pending/in-flight offline waiter with cancellation, cancels active
    /// speech transcription analyzers/fallback recognizers, and stops synthesizer playback
    /// so no `CheckedContinuation` or analyzer task can leak when the owner is torn down.
    public func cancelPendingWork() {
        displacePendingTranslation()
        displacePendingDownload()
        activeSpeechSessions.cancelAll()
        stopSpeaking()
    }

    // MARK: - Speech operation testing seams

    internal func registerSpeechOperationForTesting(_ cancel: @escaping @Sendable () -> Void) -> UUID {
        activeSpeechSessions.register(cancel: cancel)
    }

    internal func finishSpeechOperationForTesting(_ id: UUID) {
        activeSpeechSessions.unregister(id)
    }

    internal var activeSpeechOperationCountForTesting: Int {
        activeSpeechSessions.activeCount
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
    ///
    /// Route selection (bounded preflight, no network download during recognition):
    /// 1. iOS 26+ `SpeechAnalyzer` with `SpeechTranscriber` + `SpeechDetector` modules when
    ///    the locale and `AssetInventory` assets are installed. Audio is supplied through
    ///    an `AsyncSequence<AnalyzerInput>` and results are consumed from the transcriber's
    ///    `AsyncSequence`, avoiding the `SFSpeechRecognizer` ~1-minute utterance limit.
    /// 2. On-device `SFSpeechRecognizer` fallback (`requiresOnDeviceRecognition = true`,
    ///    requires `NSSpeechRecognitionUsageDescription`) when `SpeechAnalyzer`/assets are
    ///    unavailable for the locale or OS version.
    /// 3. Otherwise throws a descriptive unavailable error; text-only `translateText`
    ///    continues to work through `TranslationSession` independently.
    ///
    /// Swift `Speech` usage is guarded by `#if canImport(Speech)` and `if #available(iOS 26.0, *)`.
    /// Cancellation (task cancellation or `cancelPendingWork()`) finishes the input stream,
    /// cancels the results task, and cancels/releases the analyzer without hanging.
    nonisolated public func transcribeFloat32PCM(
        _ floats: [Float],
        sampleRate: Double,
        language: LanguageCode
    ) async throws -> String {
        guard !floats.isEmpty else { return "" }
        let safeSampleRate = sampleRate.isFinite && sampleRate > 0 ? sampleRate : 16_000

        let execution: SpeechTranscriptionExecution = await MainActor.run {
            let cancellationBox = OfflineSpeechCancellationBox()
            let registry = self.activeSpeechSessions
            let registrationID = registry.register(cancel: { cancellationBox.cancel() })
            return SpeechTranscriptionExecution(
                probe: self.speechProbe,
                registry: registry,
                registrationID: registrationID,
                cancellationBox: cancellationBox
            )
        }
        defer { execution.registry.unregister(execution.registrationID) }

        try Task.checkCancellation()
        if execution.cancellationBox.isCancelled { throw CancellationError() }

        let preflight = await Self.speechPreflight(
            for: language,
            probe: execution.probe,
            timeoutMs: OfflineSpeechTiming.preflightMs
        )
        try Task.checkCancellation()
        if execution.cancellationBox.isCancelled { throw CancellationError() }

        switch preflight.route {
        case .speechAnalyzer:
            #if canImport(Speech)
            if #available(iOS 26.0, *) {
                guard let localeIdentifier = preflight.capabilities.resolvedSpeechAnalyzerLocaleIdentifier else {
                    throw Self.speechUnavailableError(for: language, preflight: preflight)
                }
                return try await Self.transcribeWithSpeechAnalyzer(
                    floats: floats,
                    sampleRate: safeSampleRate,
                    language: language,
                    localeIdentifier: localeIdentifier,
                    cancellationBox: execution.cancellationBox
                )
            }
            #endif
            throw Self.speechUnavailableError(for: language, preflight: preflight)

        case .onDeviceSFSpeechRecognizer:
            #if canImport(Speech)
            return try await Self.transcribeWithSFSpeechRecognizerOnDevice(
                floats: floats,
                sampleRate: safeSampleRate,
                language: language,
                cancellationBox: execution.cancellationBox
            )
            #else
            throw Self.speechUnavailableError(for: language, preflight: preflight)
            #endif

        case .unavailable:
            throw Self.speechUnavailableError(for: language, preflight: preflight)
        }
    }

    #if canImport(Speech)
    /// iOS 26 local transcription engine using `SpeechAnalyzer` with both
    /// `SpeechDetector` (voice activity gating) and `SpeechTranscriber` modules.
    @available(iOS 26.0, *)
    nonisolated private static func transcribeWithSpeechAnalyzer(
        floats: [Float],
        sampleRate: Double,
        language: LanguageCode,
        localeIdentifier: String,
        cancellationBox: OfflineSpeechCancellationBox
    ) async throws -> String {
        try Task.checkCancellation()
        if cancellationBox.isCancelled { throw CancellationError() }

        let locale = Locale(identifier: localeIdentifier)
        let transcriber = SpeechTranscriber(
            locale: locale,
            transcriptionOptions: [],
            reportingOptions: [],
            attributeOptions: []
        )
        let speechDetector = SpeechDetector()
        let modules: [any SpeechModule] = [speechDetector, transcriber]

        let targetFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules)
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
        let analyzer = SpeechAnalyzer(modules: modules)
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
            return Self.joinTranscriptionChunks(chunks, language: language)
        }

        cancellationBox.addHandler {
            inputBuilder.finish()
            collectTask.cancel()
            Task {
                await analyzerBox.analyzer.cancelAndFinishNow()
            }
        }

        return try await withTaskCancellationHandler {
            do {
                try Task.checkCancellation()
                if cancellationBox.isCancelled { throw CancellationError() }
                try await analyzer.start(inputSequence: inputSequence)
                try Task.checkCancellation()
                if cancellationBox.isCancelled { throw CancellationError() }
                inputBuilder.yield(AnalyzerInput(buffer: feedBuffer))
                inputBuilder.finish()
                let _: Void = try await Self.withBoundedWait(
                    timeoutMs: OfflineSpeechTiming.analyzerFinalizeMs,
                    timeoutError: {
                        NSError(
                            domain: "KhuuOffline",
                            code: OfflineSpeechErrorCode.analyzerFinalizeTimedOut,
                            userInfo: [NSLocalizedDescriptionKey: "Offline speech finalization timed out."]
                        )
                    },
                    operation: {
                        try await analyzer.finalizeAndFinishThroughEndOfInput()
                    }
                )
                if cancellationBox.isCancelled || Task.isCancelled {
                    throw CancellationError()
                }
                return try await Self.withBoundedWait(
                    timeoutMs: OfflineSpeechTiming.resultCollectionMs,
                    timeoutError: {
                        NSError(
                            domain: "KhuuOffline",
                            code: OfflineSpeechErrorCode.resultCollectionTimedOut,
                            userInfo: [NSLocalizedDescriptionKey: "Offline speech transcription timed out."]
                        )
                    },
                    operation: {
                        try await collectTask.value
                    }
                )
            } catch {
                inputBuilder.finish()
                collectTask.cancel()
                await analyzer.cancelAndFinishNow()
                if cancellationBox.isCancelled || Task.isCancelled || error is CancellationError {
                    throw CancellationError()
                }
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

    @available(iOS 26.0, *)
    private final class SpeechAnalyzerBox: @unchecked Sendable {
        let analyzer: SpeechAnalyzer
        init(_ analyzer: SpeechAnalyzer) { self.analyzer = analyzer }
    }

    /// On-device `SFSpeechRecognizer` fallback used whenever `SpeechTranscriber`
    /// does not advertise a locale/assets at runtime. `requiresOnDeviceRecognition = true`
    /// keeps offline mode strictly zero-network. Requires `NSSpeechRecognitionUsageDescription`
    /// in `Info.plist` (already present in `Khuu/App/Info.plist`).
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
                if state.settled {
                    return state.pendingResult ?? .failure(CancellationError())
                }
                state.continuation = continuation
                return nil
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
        language: LanguageCode,
        cancellationBox: OfflineSpeechCancellationBox? = nil
    ) async throws -> String {
        if let cancellationBox, cancellationBox.isCancelled {
            throw CancellationError()
        }
        let authorization: SFSpeechRecognizerAuthorizationStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        if Task.isCancelled || (cancellationBox?.isCancelled ?? false) {
            throw CancellationError()
        }
        guard authorization == .authorized else {
            throw NSError(
                domain: "KhuuOffline",
                code: OfflineSpeechErrorCode.permissionRequired,
                userInfo: [NSLocalizedDescriptionKey: "Speech recognition permission is required for offline voice fallback."]
            )
        }
        let localeId = Self.preferredSpeechLocaleIdentifier(for: language)
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)),
              recognizer.isAvailable else {
            throw NSError(
                domain: "KhuuOffline",
                code: OfflineSpeechErrorCode.onDeviceModelUnavailable,
                userInfo: [NSLocalizedDescriptionKey: "On-device speech model unavailable for \(language.fullLabel)."]
            )
        }
        guard recognizer.supportsOnDeviceRecognition else {
            throw NSError(
                domain: "KhuuOffline",
                code: OfflineSpeechErrorCode.onDeviceRecognitionUnsupported,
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
        if Task.isCancelled || (cancellationBox?.isCancelled ?? false) {
            throw CancellationError()
        }

        let request = SFSpeechURLRecognitionRequest(url: tempURL)
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false

        let gate = SpeechRecognitionCompletionGate()
        cancellationBox?.addHandler {
            gate.finish(.failure(CancellationError()))
        }
        if Task.isCancelled || (cancellationBox?.isCancelled ?? false) {
            throw CancellationError()
        }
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
    #endif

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
            try Task.checkCancellation()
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

#if canImport(Speech)
@available(iOS 26.0, *)
private enum LiveSpeechProbeFactory {
    static func make() -> OfflineSpeechFrameworkProbe {
        OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { () async -> Bool in
                SpeechTranscriber.isAvailable
            },
            resolvedSpeechAnalyzerLocale: { requestedLocaleIdentifier in
                guard SpeechTranscriber.isAvailable else { return nil }
                let requested = Locale(identifier: requestedLocaleIdentifier)
                guard let resolved = await SpeechTranscriber.supportedLocale(equivalentTo: requested) else {
                    return nil
                }
                return resolved.identifier(.bcp47)
            },
            assetStatus: { resolvedLocaleIdentifier in
                await LiveSpeechAnalyzerSupport.assetStatus(
                    forResolvedLocaleIdentifier: resolvedLocaleIdentifier
                )
            },
            isOnDeviceRecognizerAvailable: { localeIdentifier in
                await MainActor.run {
                    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeIdentifier)) else {
                        return false
                    }
                    return recognizer.isAvailable && recognizer.supportsOnDeviceRecognition
                }
            },
            downloadSpeechAssets: { resolvedLocaleIdentifiers, timeoutMs, progress in
                await LiveSpeechAnalyzerSupport.downloadSpeechAssets(
                    resolvedLocaleIdentifiers: resolvedLocaleIdentifiers,
                    timeoutMs: timeoutMs,
                    onProgress: { fraction in progress.report(fraction) }
                )
            }
        )
    }
}

@available(iOS 26.0, *)
internal enum LiveSpeechAnalyzerSupport {
    static func makeTranscriber(localeIdentifier: String) -> SpeechTranscriber {
        SpeechTranscriber(
            locale: Locale(identifier: localeIdentifier),
            transcriptionOptions: [],
            reportingOptions: [],
            attributeOptions: []
        )
    }

    static func mapAssetStatus(_ status: AssetInventory.Status) -> OfflineSpeechAssetStatus {
        switch status {
        case .installed:
            return .installed
        case .downloading:
            return .downloading
        case .supported:
            return .supported
        case .unsupported:
            return .unsupported
        @unknown default:
            return .unknown
        }
    }

    static func assetStatus(forResolvedLocaleIdentifier identifier: String) async -> OfflineSpeechAssetStatus {
        guard SpeechTranscriber.isAvailable else { return .unsupported }
        let transcriber = makeTranscriber(localeIdentifier: identifier)
        let modules: [any SpeechModule] = [transcriber]
        return await assetStatus(forModules: modules)
    }

    static func downloadSpeechAssets(
        resolvedLocaleIdentifiers: [String],
        timeoutMs: Int,
        onProgress: @escaping @Sendable (Double) -> Void
    ) async -> OfflineSpeechDownloadOutcome {
        guard SpeechTranscriber.isAvailable else {
            return OfflineSpeechDownloadOutcome(
                requested: false,
                succeeded: false,
                timedOut: false,
                finalAssetStatus: .unsupported,
                message: "On-device SpeechTranscriber is unavailable on this device."
            )
        }
        let identifiers = resolvedLocaleIdentifiers.filter { !$0.isEmpty }
        guard !identifiers.isEmpty else {
            return OfflineSpeechDownloadOutcome(
                requested: false,
                succeeded: false,
                timedOut: false,
                finalAssetStatus: .unknown,
                message: nil
            )
        }
        let modules: [any SpeechModule] = identifiers.map { makeTranscriber(localeIdentifier: $0) }
        let modulesBox = OfflineSpeechUncheckedBox(modules)

        do {
            let boxedRequest: OfflineSpeechUncheckedBox<AssetInstallationRequest>? = try await OfflineTranslationService.withBoundedWait(
                timeoutMs: OfflineSpeechTiming.assetRequestMs,
                timeoutError: {
                    NSError(
                        domain: "KhuuOffline",
                        code: OfflineSpeechErrorCode.assetRequestTimedOut,
                        userInfo: [NSLocalizedDescriptionKey: "Speech asset request timed out."]
                    )
                }
            ) {
                let request = try await AssetInventory.assetInstallationRequest(supporting: modulesBox.value)
                return request.map { OfflineSpeechUncheckedBox($0) }
            }

            guard let boxedRequest else {
                onProgress(1.0)
                let status = await Self.assetStatus(forModules: modules)
                return OfflineSpeechDownloadOutcome(
                    requested: false,
                    succeeded: status == .installed,
                    timedOut: false,
                    finalAssetStatus: status,
                    message: nil
                )
            }

            let progressObject = boxedRequest.value.progress
            let observation = progressObject.observe(\.fractionCompleted, options: [.initial, .new]) { progress, _ in
                onProgress(progress.fractionCompleted)
            }
            defer { observation.invalidate() }

            do {
                let _: Void = try await OfflineTranslationService.withBoundedWait(
                    timeoutMs: max(1, timeoutMs),
                    timeoutError: {
                        NSError(
                            domain: "KhuuOffline",
                            code: OfflineSpeechErrorCode.assetDownloadTimedOut,
                            userInfo: [NSLocalizedDescriptionKey: "Offline speech asset download timed out. You can retry while online."]
                        )
                    },
                    operation: {
                        try await boxedRequest.value.downloadAndInstall()
                    }
                )
            } catch {
                let status = await Self.assetStatus(forModules: modules)
                return Self.downloadFailureOutcome(error: error, status: status)
            }

            let status = await Self.assetStatus(forModules: modules)
            if status == .installed {
                onProgress(1.0)
            }
            return OfflineSpeechDownloadOutcome(
                requested: true,
                succeeded: status == .installed,
                timedOut: false,
                finalAssetStatus: status,
                message: status == .installed ? nil : "Speech assets are still installing in the background."
            )
        } catch {
            let status = await Self.assetStatus(forModules: modules)
            return Self.downloadFailureOutcome(error: error, status: status)
        }
    }

    private static func assetStatus(forModules modules: [any SpeechModule]) async -> OfflineSpeechAssetStatus {
        let modulesBox = OfflineSpeechUncheckedBox(modules)
        return await OfflineTranslationService.boundedValue(
            timeoutMs: OfflineSpeechTiming.assetStatusProbeMs,
            fallback: OfflineSpeechAssetStatus.unknown
        ) {
            let status = await AssetInventory.status(forModules: modulesBox.value)
            return LiveSpeechAnalyzerSupport.mapAssetStatus(status)
        }
    }

    private static func downloadFailureOutcome(
        error: Error,
        status: OfflineSpeechAssetStatus
    ) -> OfflineSpeechDownloadOutcome {
        let nsError = error as NSError
        let timedOut = nsError.domain == "KhuuOffline"
            && (nsError.code == OfflineSpeechErrorCode.assetRequestTimedOut
                || nsError.code == OfflineSpeechErrorCode.assetDownloadTimedOut)
        return OfflineSpeechDownloadOutcome(
            requested: true,
            succeeded: false,
            timedOut: timedOut,
            finalAssetStatus: status,
            message: error.localizedDescription
        )
    }
}
#endif
