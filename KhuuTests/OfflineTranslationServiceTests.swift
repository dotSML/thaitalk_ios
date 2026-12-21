import Foundation
import KhuuCore
import os
import XCTest
@testable import Khuu


private func makeUnusedDownloadOutcome() -> OfflineSpeechDownloadOutcome {
    OfflineSpeechDownloadOutcome(
        requested: false,
        succeeded: false,
        timedOut: false,
        finalAssetStatus: .unknown,
        message: nil
    )
}

final class OfflineTranslationServiceTests: XCTestCase {
    // MARK: - Helpers

    private func capabilities(
        language: LanguageCode = .en,
        requestedLocale: String = "en-US",
        resolvedLocale: String? = "en-US",
        analyzerAvailable: Bool = true,
        assetStatus: OfflineSpeechAssetStatus = .installed,
        recognizerAvailable: Bool = false
    ) -> OfflineSpeechLocaleCapabilities {
        OfflineSpeechLocaleCapabilities(
            language: language,
            requestedLocaleIdentifier: requestedLocale,
            resolvedSpeechAnalyzerLocaleIdentifier: resolvedLocale,
            speechAnalyzerAvailable: analyzerAvailable,
            assetStatus: assetStatus,
            onDeviceSFSpeechRecognizerAvailable: recognizerAvailable
        )
    }

    private func preflight(
        language: LanguageCode = .en,
        requestedLocale: String = "en-US",
        resolvedLocale: String? = "en-US",
        analyzerAvailable: Bool = true,
        assetStatus: OfflineSpeechAssetStatus = .installed,
        recognizerAvailable: Bool = false
    ) -> OfflineSpeechPreflightResult {
        OfflineTranslationService.resolveSpeechPreflight(
            capabilities: capabilities(
                language: language,
                requestedLocale: requestedLocale,
                resolvedLocale: resolvedLocale,
                analyzerAvailable: analyzerAvailable,
                assetStatus: assetStatus,
                recognizerAvailable: recognizerAvailable
            )
        )
    }


    // MARK: - Pure route resolution

    func testInstalledSpeechAnalyzerSelectsPrimaryRoute() {
        let result = preflight()
        XCTAssertEqual(result.route, .speechAnalyzer)
        XCTAssertEqual(result.fallbackReason, .none)
    }

    func testMissingSpeechAssetsSelectsOnDeviceRecognizerFallback() {
        let result = preflight(
            language: .th,
            requestedLocale: "th-TH",
            resolvedLocale: "th-TH",
            assetStatus: .supported,
            recognizerAvailable: true
        )
        XCTAssertEqual(result.route, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(result.fallbackReason, .assetsNotInstalled)
    }

    func testUnsupportedLocaleSelectsOnDeviceRecognizerFallback() {
        let result = preflight(
            language: .et,
            requestedLocale: "et-EE",
            resolvedLocale: nil,
            assetStatus: .unsupported,
            recognizerAvailable: true
        )
        XCTAssertEqual(result.route, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(result.fallbackReason, .localeUnsupported)
    }

    func testSpeechAnalyzerUnavailableWithoutRecognizerIsUnavailable() {
        let result = preflight(
            language: .th,
            requestedLocale: "th-TH",
            resolvedLocale: nil,
            analyzerAvailable: false,
            assetStatus: .unsupported,
            recognizerAvailable: false
        )
        XCTAssertEqual(result.route, .unavailable)
        XCTAssertEqual(result.fallbackReason, .speechAnalyzerUnavailable)
    }

    func testSpeechAnalyzerUnavailableWithRecognizerFallsBack() {
        let result = preflight(
            language: .th,
            requestedLocale: "th-TH",
            resolvedLocale: nil,
            analyzerAvailable: false,
            assetStatus: .unsupported,
            recognizerAvailable: true
        )
        XCTAssertEqual(result.route, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(result.fallbackReason, .speechAnalyzerUnavailable)
    }

    func testDownloadingAssetsFallBackWhileDownloadContinues() {
        let result = preflight(
            language: .th,
            requestedLocale: "th-TH",
            resolvedLocale: "th-TH",
            assetStatus: .downloading,
            recognizerAvailable: true
        )
        XCTAssertEqual(result.route, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(result.fallbackReason, .assetsDownloading)
    }

    func testUnsupportedAndUnknownAssetStatusesHonorRecognizerAvailability() {
        let unsupportedAvailable = preflight(
            assetStatus: .unsupported,
            recognizerAvailable: true
        )
        XCTAssertEqual(unsupportedAvailable.route, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(unsupportedAvailable.fallbackReason, .assetsUnsupported)

        let unknownUnavailable = preflight(
            assetStatus: .unknown,
            recognizerAvailable: false
        )
        XCTAssertEqual(unknownUnavailable.route, .unavailable)
        XCTAssertEqual(unknownUnavailable.fallbackReason, .assetsUnknown)
    }

    func testPreferredSpeechLocaleIdentifiersCoverSupportedLanguages() {
        XCTAssertEqual(OfflineTranslationService.preferredSpeechLocaleIdentifier(for: .en), "en-US")
        XCTAssertEqual(OfflineTranslationService.preferredSpeechLocaleIdentifier(for: .et), "et-EE")
        XCTAssertEqual(OfflineTranslationService.preferredSpeechLocaleIdentifier(for: .th), "th-TH")
    }

    func testSupportsPairRemainsEnglishThaiOnly() {
        XCTAssertTrue(OfflineTranslationService.supportsPair(source: .en, target: .th))
        XCTAssertTrue(OfflineTranslationService.supportsPair(source: .th, target: .en))
        XCTAssertFalse(OfflineTranslationService.supportsPair(source: .et, target: .en))
        XCTAssertFalse(OfflineTranslationService.supportsPair(source: .en, target: .et))
    }

    func testSpeechUnavailableErrorIsActionableAndUsesLegacyAssetErrorCode() {
        let result = preflight(
            language: .th,
            requestedLocale: "th-TH",
            resolvedLocale: "th-TH",
            assetStatus: .supported,
            recognizerAvailable: false
        )
        let error = OfflineTranslationService.speechUnavailableError(for: .th, preflight: result)
        XCTAssertEqual(error.domain, "KhuuOffline")
        XCTAssertEqual(error.code, OfflineSpeechErrorCode.speechAssetsNotInstalled)
        XCTAssertTrue(error.localizedDescription.contains("not installed"))
    }

    // MARK: - Pure helper logic

    func testSpeechAssetsReadyRequiresInstalledAnalyzerAndFallbackCoverage() {
        let bothInstalled = [
            preflight(language: .en, requestedLocale: "en-US", resolvedLocale: "en-US", assetStatus: .installed),
            preflight(language: .th, requestedLocale: "th-TH", resolvedLocale: "th-TH", assetStatus: .installed)
        ]
        XCTAssertTrue(OfflineTranslationService.areSpeechAssetsReadyForOfflineVoice(from: bothInstalled))

        let enInstalledThaiLegacyFallback = [
            preflight(language: .en, requestedLocale: "en-US", resolvedLocale: "en-US", assetStatus: .installed),
            preflight(
                language: .th,
                requestedLocale: "th-TH",
                resolvedLocale: nil,
                assetStatus: .unsupported,
                recognizerAvailable: true
            )
        ]
        XCTAssertTrue(OfflineTranslationService.areSpeechAssetsReadyForOfflineVoice(from: enInstalledThaiLegacyFallback))

        let missingThaiFallback = [
            preflight(language: .en, requestedLocale: "en-US", resolvedLocale: "en-US", assetStatus: .installed),
            preflight(
                language: .th,
                requestedLocale: "th-TH",
                resolvedLocale: nil,
                assetStatus: .unsupported,
                recognizerAvailable: false
            )
        ]
        XCTAssertFalse(OfflineTranslationService.areSpeechAssetsReadyForOfflineVoice(from: missingThaiFallback))

        let assetsNotInstalled = [
            preflight(language: .en, requestedLocale: "en-US", resolvedLocale: nil, assetStatus: .supported, recognizerAvailable: false),
            preflight(language: .th, requestedLocale: "th-TH", resolvedLocale: "th-TH", assetStatus: .installed)
        ]
        XCTAssertFalse(OfflineTranslationService.areSpeechAssetsReadyForOfflineVoice(from: assetsNotInstalled))

        let legacyOnly = [
            preflight(
                language: .en,
                requestedLocale: "en-US",
                resolvedLocale: nil,
                analyzerAvailable: false,
                assetStatus: .unsupported,
                recognizerAvailable: true
            ),
            preflight(
                language: .th,
                requestedLocale: "th-TH",
                resolvedLocale: nil,
                analyzerAvailable: false,
                assetStatus: .unsupported,
                recognizerAvailable: true
            )
        ]
        XCTAssertFalse(OfflineTranslationService.areSpeechAssetsReadyForOfflineVoice(from: legacyOnly))
    }

    func testJoinTranscriptionChunksUsesThaiConcatenationAndSpacesOtherLanguages() {
        XCTAssertEqual(
            OfflineTranslationService.joinTranscriptionChunks(["สวัสดี", "ครับ"], language: .th),
            "สวัสดีครับ"
        )
        XCTAssertEqual(
            OfflineTranslationService.joinTranscriptionChunks(["hello", "world"], language: .en),
            "hello world"
        )
        XCTAssertEqual(
            OfflineTranslationService.joinTranscriptionChunks(["tere", "maailm"], language: .et),
            "tere maailm"
        )
    }

    func testNormalizedLanguagesDeduplicatesAndPreservesOrder() {
        XCTAssertEqual(
            OfflineTranslationService.normalizedLanguages([.th, .en, .th, .et, .en]),
            [.th, .en, .et]
        )
        XCTAssertEqual(OfflineTranslationService.normalizedLanguages([]), [])
    }

    func testUniqueResolvedLocaleIdentifiersDeduplicates() {
        let results = [
            preflight(language: .en, requestedLocale: "en-US", resolvedLocale: "en-US", assetStatus: .installed),
            preflight(language: .et, requestedLocale: "et-EE", resolvedLocale: nil, assetStatus: .unsupported, recognizerAvailable: true),
            preflight(language: .th, requestedLocale: "th-TH", resolvedLocale: "th-TH", assetStatus: .supported, recognizerAvailable: true)
        ]
        XCTAssertEqual(
            OfflineTranslationService.uniqueResolvedSpeechLocaleIdentifiers(from: results),
            ["en-US", "th-TH"]
        )
        XCTAssertEqual(
            OfflineTranslationService.uniqueResolvedSpeechLocaleIdentifiers(
                from: [preflight(language: .en, requestedLocale: "en-US", resolvedLocale: "en-US", assetStatus: .installed)]
            ),
            ["en-US"]
        )
    }

    // MARK: - Injectable preflight

    func testSpeechPreflightWithInjectedProbeSelectsInstalledAnalyzer() async {
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { true },
            resolvedSpeechAnalyzerLocale: { requested in
                requested == "th-TH" ? "th-TH" : nil
            },
            assetStatus: { _ in .installed },
            isOnDeviceRecognizerAvailable: { _ in false },
            downloadSpeechAssets: { _, _, _ in
                makeUnusedDownloadOutcome()
            }
        )
        let result = await OfflineTranslationService.speechPreflight(
            for: .th,
            probe: probe,
            timeoutMs: 200
        )
        XCTAssertEqual(result.route, .speechAnalyzer)
        XCTAssertEqual(result.fallbackReason, .none)
        XCTAssertEqual(result.capabilities.requestedLocaleIdentifier, "th-TH")
        XCTAssertEqual(result.capabilities.resolvedSpeechAnalyzerLocaleIdentifier, "th-TH")
    }

    func testSpeechPreflightUnsupportedEstonianReportsHonestFallback() async {
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { true },
            resolvedSpeechAnalyzerLocale: { requested in
                requested == "en-US" ? "en-US" : nil
            },
            assetStatus: { _ in .installed },
            isOnDeviceRecognizerAvailable: { _ in false },
            downloadSpeechAssets: { _, _, _ in
                makeUnusedDownloadOutcome()
            }
        )
        let result = await OfflineTranslationService.speechPreflight(
            for: .et,
            probe: probe,
            timeoutMs: 200
        )
        XCTAssertEqual(result.capabilities.requestedLocaleIdentifier, "et-EE")
        XCTAssertNil(result.capabilities.resolvedSpeechAnalyzerLocaleIdentifier)
        XCTAssertEqual(result.route, .unavailable)
        XCTAssertEqual(result.fallbackReason, .localeUnsupported)
    }

    func testSpeechPreflightTimeoutIsBoundedAndFallsBack() async {
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: {
                do {
                    try await Task.sleep(for: .milliseconds(5_000))
                } catch {
                    // Timeout cancels the probe task.
                }
                return true
            },
            resolvedSpeechAnalyzerLocale: { _ in "th-TH" },
            assetStatus: { _ in .installed },
            isOnDeviceRecognizerAvailable: { _ in true },
            downloadSpeechAssets: { _, _, _ in
                makeUnusedDownloadOutcome()
            }
        )
        let start = Date()
        let result = await OfflineTranslationService.speechPreflight(
            for: .th,
            probe: probe,
            timeoutMs: 30
        )
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertLessThan(elapsed, 2.0, "Preflight timeout must bound the total wait")
        XCTAssertFalse(result.capabilities.speechAnalyzerAvailable)
        XCTAssertTrue(result.capabilities.onDeviceSFSpeechRecognizerAvailable)
        XCTAssertEqual(result.route, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(result.fallbackReason, .speechAnalyzerUnavailable)
    }

    func testUnavailableProbeReportsUnavailableRoute() async {
        let result = await OfflineTranslationService.speechPreflight(
            for: .en,
            probe: .unavailable,
            timeoutMs: 100
        )
        XCTAssertEqual(result.route, .unavailable)
        XCTAssertEqual(result.fallbackReason, .speechAnalyzerUnavailable)
    }

    // MARK: - Asset preparation (injected probe, no network)

    @MainActor
    func testPrepareOfflineSpeechAssetsDownloadsThenRoutesSpeechAnalyzer() async {
        let assetStatus = OSAllocatedUnfairLock(initialState: OfflineSpeechAssetStatus.supported)
        let requestedIdentifiers = OSAllocatedUnfairLock(initialState: [String]())
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { true },
            resolvedSpeechAnalyzerLocale: { requested in
                requested == "et-EE" ? nil : requested
            },
            assetStatus: { _ in assetStatus.withLock { $0 } },
            isOnDeviceRecognizerAvailable: { _ in false },
            downloadSpeechAssets: { identifiers, _, progress in
                requestedIdentifiers.withLock { $0 = identifiers }
                progress.report(0.25)
                progress.report(1.0)
                assetStatus.withLock { $0 = .installed }
                return OfflineSpeechDownloadOutcome(
                    requested: true,
                    succeeded: true,
                    timedOut: false,
                    finalAssetStatus: .installed,
                    message: nil
                )
            }
        )
        let service = OfflineTranslationService(speechProbe: probe)
        let results = await service.prepareOfflineSpeechAssets(for: [.en, .th], timeoutMs: 500)

        XCTAssertEqual(
            results.map(\.finalRoute),
            [OfflineSpeechTranscriptionRoute.speechAnalyzer, .speechAnalyzer]
        )
        XCTAssertEqual(
            results.map(\.finalAssetStatus),
            [OfflineSpeechAssetStatus.installed, .installed]
        )
        XCTAssertTrue(results.allSatisfy { $0.downloadAttempted && $0.downloadSucceeded == true && !$0.timedOut })
        XCTAssertEqual(Set(requestedIdentifiers.withLock { $0 }), Set(["en-US", "th-TH"]))
        XCTAssertTrue(service.speechAssetsInstalled)
        XCTAssertTrue(service.isOfflineVoiceUsable)
        XCTAssertEqual(service.speechPreflightResults.count, 2)
    }

    @MainActor
    func testPrepareOfflineSpeechAssetsDefaultCoversEnglishEstonianThai() async {
        let assetStatus = OSAllocatedUnfairLock(initialState: OfflineSpeechAssetStatus.supported)
        let requestedIdentifiers = OSAllocatedUnfairLock(initialState: [String]())
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { true },
            resolvedSpeechAnalyzerLocale: { requested in requested },
            assetStatus: { _ in assetStatus.withLock { $0 } },
            isOnDeviceRecognizerAvailable: { _ in false },
            downloadSpeechAssets: { identifiers, _, _ in
                requestedIdentifiers.withLock { $0 = identifiers }
                assetStatus.withLock { $0 = .installed }
                return OfflineSpeechDownloadOutcome(
                    requested: true,
                    succeeded: true,
                    timedOut: false,
                    finalAssetStatus: .installed,
                    message: nil
                )
            }
        )
        let service = OfflineTranslationService(speechProbe: probe)
        let results = await service.prepareOfflineSpeechAssets(timeoutMs: 100)

        XCTAssertEqual(
            results.map(\.preflight.capabilities.language),
            [LanguageCode.en, .et, .th]
        )
        XCTAssertEqual(
            Set(requestedIdentifiers.withLock { $0 }),
            Set(["en-US", "et-EE", "th-TH"])
        )
        XCTAssertTrue(results.allSatisfy { $0.finalRoute == .speechAnalyzer })
        XCTAssertTrue(results.allSatisfy { $0.finalAssetStatus == .installed })
    }

    @MainActor
    func testPrepareOfflineSpeechAssetsTimeoutReportsFallbackResult() async {
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { true },
            resolvedSpeechAnalyzerLocale: { requested in requested },
            assetStatus: { _ in .supported },
            isOnDeviceRecognizerAvailable: { _ in true },
            downloadSpeechAssets: { _, _, progress in
                progress.report(0.1)
                return OfflineSpeechDownloadOutcome(
                    requested: true,
                    succeeded: false,
                    timedOut: true,
                    finalAssetStatus: .supported,
                    message: "Offline speech asset download timed out."
                )
            }
        )
        let service = OfflineTranslationService(speechProbe: probe)
        let results = await service.prepareOfflineSpeechAssets(for: [.en], timeoutMs: 50)

        XCTAssertEqual(results.count, 1)
        let result = results[0]
        XCTAssertTrue(result.downloadAttempted)
        XCTAssertEqual(result.downloadSucceeded, false)
        XCTAssertTrue(result.timedOut)
        XCTAssertEqual(result.finalRoute, .onDeviceSFSpeechRecognizer)
        XCTAssertEqual(result.finalAssetStatus, .supported)
        XCTAssertEqual(result.preflight.fallbackReason, .assetsNotInstalled)
        XCTAssertEqual(result.message, "Offline speech asset download timed out.")
        XCTAssertFalse(service.speechAssetsInstalled)
    }

    @MainActor
    func testPrepareOfflineSpeechAssetsUnsupportedEstonianDoesNotDownload() async {
        let downloadCalls = OSAllocatedUnfairLock(initialState: 0)
        let probe = OfflineSpeechFrameworkProbe(
            isSpeechAnalyzerAvailable: { true },
            resolvedSpeechAnalyzerLocale: { _ in nil },
            assetStatus: { _ in .unsupported },
            isOnDeviceRecognizerAvailable: { _ in false },
            downloadSpeechAssets: { _, _, _ in
                downloadCalls.withLock { $0 += 1 }
                return OfflineSpeechDownloadOutcome(
                    requested: false,
                    succeeded: false,
                    timedOut: false,
                    finalAssetStatus: .unsupported,
                    message: nil
                )
            }
        )
        let service = OfflineTranslationService(speechProbe: probe)
        let results = await service.prepareOfflineSpeechAssets(for: [.et], timeoutMs: 50)

        XCTAssertEqual(results.count, 1)
        let result = results[0]
        XCTAssertEqual(result.finalRoute, .unavailable)
        XCTAssertEqual(result.preflight.fallbackReason, .localeUnsupported)
        XCTAssertFalse(result.downloadAttempted)
        XCTAssertNil(result.downloadSucceeded)
        XCTAssertFalse(result.timedOut)
        XCTAssertEqual(downloadCalls.withLock { $0 }, 0)
    }

    // MARK: - Cancellation and bounded waits

    @MainActor
    func testCancelPendingWorkCancelsRegisteredSpeechOperation() {
        let service = OfflineTranslationService()
        let cancelled = OSAllocatedUnfairLock(initialState: false)
        let id = service.registerSpeechOperationForTesting {
            cancelled.withLock { $0 = true }
        }
        XCTAssertEqual(service.activeSpeechOperationCountForTesting, 1)

        service.cancelPendingWork()
        XCTAssertTrue(cancelled.withLock { $0 })
        XCTAssertEqual(service.activeSpeechOperationCountForTesting, 0)

        service.finishSpeechOperationForTesting(id)
        XCTAssertEqual(service.activeSpeechOperationCountForTesting, 0)
    }

    @MainActor
    func testUnregisterSpeechOperationPreventsTeardownCancellation() {
        let service = OfflineTranslationService()
        let cancelled = OSAllocatedUnfairLock(initialState: false)
        let id = service.registerSpeechOperationForTesting {
            cancelled.withLock { $0 = true }
        }
        service.finishSpeechOperationForTesting(id)
        XCTAssertEqual(service.activeSpeechOperationCountForTesting, 0)

        service.cancelPendingWork()
        XCTAssertFalse(cancelled.withLock { $0 })
    }

    func testCancellationBoxRunsHandlersOnceAndRunsLateHandlersImmediately() {
        let box = OfflineSpeechCancellationBox()
        let count = OSAllocatedUnfairLock(initialState: 0)
        box.addHandler {
            count.withLock { $0 += 1 }
        }
        box.cancel()
        box.cancel()
        box.addHandler {
            count.withLock { $0 += 1 }
        }
        XCTAssertEqual(count.withLock { $0 }, 2)
        XCTAssertTrue(box.isCancelled)
    }

    func testWithBoundedWaitReturnsOperationValue() async throws {
        let value: Int = try await OfflineTranslationService.withBoundedWait(
            timeoutMs: 500,
            timeoutError: {
                NSError(domain: "KhuuTest", code: 1, userInfo: nil)
            },
            operation: { 42 }
        )
        XCTAssertEqual(value, 42)
    }

    func testWithBoundedWaitTimeoutCancelsOperationAndThrowsTimeoutError() async {
        let started = OSAllocatedUnfairLock(initialState: false)
        let cancelled = OSAllocatedUnfairLock(initialState: false)
        let start = Date()
        do {
            _ = try await OfflineTranslationService.withBoundedWait(
                timeoutMs: 150,
                timeoutError: {
                    NSError(domain: "KhuuTest", code: 99, userInfo: nil)
                },
                operation: {
                    started.withLock { $0 = true }
                    await withTaskCancellationHandler {
                        do {
                            try await Task.sleep(for: .milliseconds(5_000))
                        } catch {
                            // Expected cancellation after timeout.
                        }
                        return 7
                    } onCancel: {
                        cancelled.withLock { $0 = true }
                    }
                }
            )
            XCTFail("Expected timeout error")
        } catch {
            let nsError = error as NSError
            XCTAssertEqual(nsError.domain, "KhuuTest")
            XCTAssertEqual(nsError.code, 99)
        }

        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0)
        XCTAssertTrue(started.withLock { $0 })
        for _ in 0..<100 {
            if cancelled.withLock({ $0 }) { break }
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertTrue(cancelled.withLock { $0 }, "Timed-out operation task must be cancelled")
    }

    func testWithBoundedWaitTaskCancellationThrowsCancellationAndCancelsOperation() async {
        let cancelled = OSAllocatedUnfairLock(initialState: false)
        let task = Task<Int, Error> {
            try await OfflineTranslationService.withBoundedWait(
                timeoutMs: 5_000,
                timeoutError: {
                    NSError(domain: "KhuuTest", code: 100, userInfo: nil)
                },
                operation: {
                    await withTaskCancellationHandler {
                        do {
                            try await Task.sleep(for: .milliseconds(5_000))
                        } catch {
                            // Expected cancellation when the outer task stops.
                        }
                        return 1
                    } onCancel: {
                        cancelled.withLock { $0 = true }
                    }
                }
            )
        }

        try? await Task.sleep(for: .milliseconds(60))
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // expected
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }

        for _ in 0..<100 {
            if cancelled.withLock({ $0 }) { break }
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertTrue(cancelled.withLock { $0 }, "Cancelled outer task must cancel the operation task")
    }
}
