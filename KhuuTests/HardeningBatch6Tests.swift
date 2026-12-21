import Foundation
import KhuuCore
import os
import XCTest
@testable import Khuu

private final class SerializedProbeKeychainBacking: KeychainBacking, @unchecked Sendable {
    private struct State {
        var storage: [String: Data] = [:]
        var activeWrites = 0
        var maxConcurrentWrites = 0
        var totalWrites = 0
    }

    private let lock = OSAllocatedUnfairLock(initialState: State())

    private func storageKey(service: String, account: String) -> String {
        "\(service)\u{0}\(account)"
    }

    func readData(service: String, account: String) -> Data? {
        let key = storageKey(service: service, account: account)
        return lock.withLock { $0.storage[key] }
    }

    func saveData(_ data: Data, service: String, account: String) throws {
        let key = storageKey(service: service, account: account)
        lock.withLock { state in
            state.activeWrites += 1
            state.maxConcurrentWrites = max(state.maxConcurrentWrites, state.activeWrites)
            state.totalWrites += 1
        }
        Thread.sleep(forTimeInterval: 0.001)
        lock.withLock { state in
            state.storage[key] = data
            state.activeWrites -= 1
        }
    }

    func delete(service: String, account: String) {
        let key = storageKey(service: service, account: account)
        lock.withLock { _ = $0.storage.removeValue(forKey: key) }
    }

    var maxConcurrentWrites: Int {
        lock.withLock { $0.maxConcurrentWrites }
    }

    var totalWrites: Int {
        lock.withLock { $0.totalWrites }
    }
}

private final class HardeningMockURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)

    private static let handlerLock = OSAllocatedUnfairLock<Handler?>(initialState: nil)

    static func setHandler(_ handler: Handler?) {
        handlerLock.withLock { $0 = handler }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let handler = Self.handlerLock.withLock { $0 }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class HardeningBatch6Tests: XCTestCase {
    private var keychain: KeychainStore!
    private var api: KhuuAPIClient!
    private var serviceName: String!

    override func setUp() {
        super.setUp()
        serviceName = "ee.personal.khuu.tests.hardening.\(UUID().uuidString)"
        keychain = KeychainStore.inMemory(service: serviceName)
        try? keychain.saveString("https://khuu.sml.ee", for: .serverBaseURL)
        try? keychain.saveString("api-token-123", for: .backendAPIToken)

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [HardeningMockURLProtocol.self]
        let session = URLSession(configuration: cfg)
        api = KhuuAPIClient(keychain: keychain, session: session)
    }

    override func tearDown() {
        HardeningMockURLProtocol.setHandler(nil)
        keychain.delete(for: .serverBaseURL)
        keychain.delete(for: .backendAPIToken)
        super.tearDown()
    }

    // MARK: - IOS-9 Keychain concurrency & quarantine pruning

    func testKeychainSerializesSameAccountMutations() {
        let backing = SerializedProbeKeychainBacking()
        let store = KeychainStore(service: "ee.personal.khuu.tests.concurrent", backend: backing)

        DispatchQueue.concurrentPerform(iterations: 24) { index in
            try? store.saveString("value-\(index)", for: .backendAPIToken)
        }

        XCTAssertEqual(backing.maxConcurrentWrites, 1, "Per-account Keychain mutations must not overlap")
        XCTAssertEqual(backing.totalWrites, 24)
        let stored = store.readString(for: .backendAPIToken)
        XCTAssertNotNil(stored)
        XCTAssertTrue(stored?.hasPrefix("value-") == true)
    }

    func testCorruptFileQuarantinePrunesOldestBackups() throws {
        let suiteName = "ee.personal.khuu.tests.quarantine.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let storage = FileManager.default.temporaryDirectory
            .appendingPathComponent("khuu-tests-quarantine-\(UUID().uuidString)", isDirectory: true)
        let fm = FileManager.default
        defer {
            defaults.removePersistentDomain(forName: suiteName)
            try? fm.removeItem(at: storage)
        }
        try fm.createDirectory(at: storage, withIntermediateDirectories: true)
        let turnsURL = storage.appendingPathComponent("conversation-turns.json")
        try Data("not valid json".utf8).write(to: turnsURL)

        for index in 0..<8 {
            let backup = storage.appendingPathComponent("conversation-turns.json.corrupt-old-\(index)")
            try Data("old-\(index)".utf8).write(to: backup)
            try fm.setAttributes(
                [.modificationDate: Date(timeIntervalSince1970: Double(1_000 + index))],
                ofItemAtPath: backup.path
            )
        }

        let persistence = LocalPersistence(defaults: defaults, storageDirectory: storage)
        XCTAssertTrue(persistence.loadTurns().isEmpty)

        let backups = try fm.contentsOfDirectory(atPath: storage.path)
            .filter { $0.hasPrefix("conversation-turns.json.corrupt-") }
        XCTAssertEqual(backups.count, LocalPersistence.quarantineRetentionLimit)
        XCTAssertTrue(backups.contains("conversation-turns.json.corrupt-old-7"))
        XCTAssertFalse(backups.contains("conversation-turns.json.corrupt-old-0"))
        XCTAssertFalse(backups.contains("conversation-turns.json.corrupt-old-3"))
    }

    // MARK: - IOS-12 Offline priority / cancellation

    @MainActor
    func testOfflineTranslationIsPrioritizedOverDownloadAndBothSettle() async throws {
        let service = OfflineTranslationService()
        let translationPromise = service.enqueuePendingTranslationForTesting(text: "hello")
        let downloadPromise = service.enqueuePendingDownloadForTesting()

        for _ in 0..<100 {
            let snapshot = service.pendingWorkSnapshotForTesting
            if snapshot.translation && snapshot.download { break }
            await Task.yield()
        }
        let installed = service.pendingWorkSnapshotForTesting
        XCTAssertTrue(installed.translation)
        XCTAssertTrue(installed.download)
        XCTAssertEqual(service.nextPendingSlotForTesting, .translation)

        await service.processPendingTranslation { text in
            "translated-\(text)"
        }
        let translated = try await translationPromise.value
        XCTAssertEqual(translated, "translated-hello")
        let afterTranslation = service.pendingWorkSnapshotForTesting
        XCTAssertFalse(afterTranslation.translation)
        XCTAssertTrue(afterTranslation.download)
        XCTAssertEqual(service.nextPendingSlotForTesting, .download)

        await service.processPendingDownload {}
        _ = await downloadPromise.value
        let afterDownload = service.pendingWorkSnapshotForTesting
        XCTAssertFalse(afterDownload.translation)
        XCTAssertFalse(afterDownload.download)
        XCTAssertEqual(service.nextPendingSlotForTesting, .none)
    }

    @MainActor
    func testOfflineTimeoutTaskIsCancellationAware() async {
        let fired = OSAllocatedUnfairLock(initialState: false)
        let task = OfflineTranslationService.makeCancellableTimeoutTask(delayMs: 25) {
            fired.withLock { $0 = true }
        }
        task.cancel()
        try? await Task.sleep(for: .milliseconds(70))
        XCTAssertFalse(fired.withLock { $0 }, "Cancelled timeout task must not run side effects")

        let firedNormally = OSAllocatedUnfairLock(initialState: false)
        let normalTask = OfflineTranslationService.makeCancellableTimeoutTask(delayMs: 15) {
            firedNormally.withLock { $0 = true }
        }
        await normalTask.value
        XCTAssertTrue(firedNormally.withLock { $0 })
    }

    // MARK: - IOS-10 Live Activity / haptics / toast

    @MainActor
    func testLiveActivityIntentBusRoutesUnhandledActionsThroughSerializedHook() async {
        let bus = KhuuLiveActivityActionBus.shared
        let originalHandled = bus.onAction
        let originalUnhandled = bus.onUnhandledAction
        defer {
            bus.onAction = originalHandled
            bus.onUnhandledAction = originalUnhandled
        }

        var handled: [KhuuLiveActivityAction] = []
        var cleanup: [KhuuLiveActivityAction] = []
        bus.onAction = { action in
            handled.append(action)
            return action == .toggleMute || action == .stopLive
        }
        bus.onUnhandledAction = { action in
            cleanup.append(action)
        }

        await bus.handleIntentAction(.toggleMute)
        XCTAssertEqual(handled, [.toggleMute])
        XCTAssertTrue(cleanup.isEmpty, "Handled mute must not trigger orphan cleanup")

        await bus.handleIntentAction(.replayLast)
        XCTAssertEqual(handled, [.toggleMute, .replayLast])
        XCTAssertEqual(cleanup, [.replayLast], "Unhandled replay must use serialized cleanup hook")

        await bus.handleIntentAction(.stopLive)
        XCTAssertEqual(handled, [.toggleMute, .replayLast, .stopLive])
        XCTAssertEqual(cleanup, [.replayLast, .stopLive], "Stop must also route cleanup through serialized hook")
    }

    func testHapticEngineTrackerIgnoresStaleStoppedCallback() {
        let tracker = HapticEngineRunningTracker()
        let oldEngine = NSObject()
        let newEngine = NSObject()

        tracker.markRunning(oldEngine)
        XCTAssertTrue(tracker.isRunning(oldEngine))
        tracker.markRunning(newEngine)
        XCTAssertTrue(tracker.isRunning(newEngine))

        tracker.markStopped(oldEngine)
        XCTAssertTrue(tracker.isRunning(newEngine), "Stale engine stop must not clear new engine")

        tracker.markStopped(newEngine)
        XCTAssertFalse(tracker.isRunning(newEngine))
    }

    @MainActor
    func testHapticsControllerThrottlesSpeechGateAndInvalidatesOffMain() {
        let controller = HapticsController()
        let dispatched = OSAllocatedUnfairLock<[KhuuHapticCue]>(initialState: [])
        controller.onPlayDispatchedForTesting = { cue in
            dispatched.withLock { $0.append(cue) }
        }

        controller.play(.speechGateOpened)
        controller.play(.speechGateOpened)
        XCTAssertEqual(
            dispatched.withLock { $0 },
            [.speechGateOpened],
            "Duplicate speech-gate cue inside the 1.5s window must be dropped on MainActor"
        )

        controller.play(.translationReceived)
        controller.play(.translationReceived)
        XCTAssertEqual(
            dispatched.withLock { $0 },
            [.speechGateOpened, .translationReceived],
            "Per-cue throttles must be tracked independently"
        )

        // Engine invalidation/restart must only enqueue work on the haptics queue and
        // never block or crash the main thread.
        controller.invalidateEngine()
        HapticsController.waitForHapticsQueueForTesting()
        controller.restartEngineIfNeeded()
        HapticsController.waitForHapticsQueueForTesting()

        controller.isEnabled = false
        controller.play(.bargeInInterrupt)
        XCTAssertEqual(
            dispatched.withLock { $0 },
            [.speechGateOpened, .translationReceived],
            "Disabled haptics must drop cues before dispatching"
        )
    }

    @MainActor
    func testToastItemEqualityIncludesCallbacks() {
        let base = ToastCenter.Item(id: "x", message: "Saved", onAction: {})
        XCTAssertEqual(base, base)
        let copy = base
        XCTAssertEqual(base, copy)

        let differentAction = ToastCenter.Item(id: "x", message: "Saved", onAction: {})
        XCTAssertNotEqual(base, differentAction, "Distinct action closures must not compare equal")

        var mutated = base
        mutated.onAction = {}
        XCTAssertNotEqual(base, mutated, "Updated action closure must invalidate equality")

        let noCallbacksA = ToastCenter.Item(id: "n", message: "Message")
        let noCallbacksB = ToastCenter.Item(id: "n", message: "Message")
        XCTAssertEqual(noCallbacksA, noCallbacksB)
        let withDismiss = ToastCenter.Item(id: "n", message: "Message", onDismiss: {})
        XCTAssertNotEqual(noCallbacksA, withDismiss)
    }

    // MARK: - P2 KhuuAPIClient hardening & client auth

    func testAIClientSendsBearerWithWalkieTokenOnAIEndpoints() async throws {
        let captured = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])
        HardeningMockURLProtocol.setHandler { req in
            captured.withLock { $0.append(req) }
            let path = req.url?.path ?? ""
            let body: Data
            switch path {
            case "/api/tts":
                body = Data(#"{"audioBase64":"AQID","mimeType":"audio/wav"}"#.utf8)
            case "/api/voice-turn":
                body = Data(#"{"transcript":"hi","translation":"สวัสดี"}"#.utf8)
            case "/api/translate":
                body = Data(#"{"translation":"สวัสดี","phonetic":"","alternatives":[]}"#.utf8)
            default:
                body = Data(#"{"message":"Token expired"}"#.utf8)
            }
            let status = path == "/api/live-capabilities" ? 401 : 200
            let resp = HTTPURLResponse(url: req.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            return (resp, body)
        }

        _ = try await api.translateText(
            TranslateRequestDTO(
                text: "Hello",
                sourceLang: .en,
                targetLang: .th,
                partnerLanguage: .en,
                tone: .couple,
                speakerGender: .male
            ),
            walkieToken: "walkie-token"
        )
        _ = try await api.submitVoiceTurn(
            VoiceTurnRequestDTO(
                audioBase64: "AQID",
                mimeType: "audio/wav",
                sourceLang: "en",
                targetLang: .th,
                partnerLanguage: .en,
                tone: .couple,
                speakerGender: .male,
                enSpeakerName: "You",
                thSpeakerName: "Partner",
                ambientNoisy: false
            ),
            walkieToken: "walkie-token"
        )
        _ = try await api.fetchTTSAudio(
            TTSRequestDTO(
                text: "Hello",
                targetLang: .th,
                tone: .couple,
                voiceGender: .female,
                slow: false
            ),
            walkieToken: "walkie-token"
        )
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 401")
        } catch KhuuAPIError.unauthorized {
            // Expected; request headers still captured below.
        }

        let requests = captured.withLock { $0 }
        XCTAssertEqual(requests.count, 4)
        for request in requests {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer api-token-123", "Missing Bearer on \(request.url?.path ?? "")")
        }
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "X-Walkie-Token"), "walkie-token")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-Walkie-Token"), "walkie-token")
        XCTAssertEqual(requests[2].value(forHTTPHeaderField: "X-Walkie-Token"), "walkie-token")
    }

    func testAPIClientRejectsOversizedResponse() async {
        let oversized = Data(count: 2 * 1024 * 1024 + 64)
        HardeningMockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, oversized)
        }
        do {
            _ = try await api.checkHealth()
            XCTFail("Expected responseTooLarge")
        } catch KhuuAPIError.responseTooLarge {
            // Expected.
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testAPIClientAllowsLargerAudioResponseUnderAudioLimit() async throws {
        // 1.6 MB raw audio -> ~2.13 MB base64 JSON, above the 2 MB standard cap but below audio cap.
        let rawAudio = Data(repeating: 0x41, count: 1_600_000)
        let base64 = rawAudio.base64EncodedString()
        XCTAssertGreaterThan(base64.utf8.count, 2 * 1024 * 1024)
        HardeningMockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            let json = #"{"audioBase64":"\#(base64)","mimeType":"audio/wav"}"#
            return (resp, Data(json.utf8))
        }
        let result = try await api.fetchTTSAudio(
            TTSRequestDTO(
                text: "Hello",
                targetLang: .th,
                tone: .couple,
                voiceGender: .female,
                slow: false
            )
        )
        XCTAssertEqual(result.data.count, rawAudio.count)
        XCTAssertEqual(result.mimeType, "audio/wav")
    }

    func testAPIClientSanitizesHTMLAndLongServerErrors() async {
        XCTAssertEqual(
            KhuuAPIClient.sanitizeServerMessage("  Rate limit\nexceeded  "),
            "Rate limit exceeded"
        )
        XCTAssertNil(KhuuAPIClient.sanitizeServerMessage("<html><body>internal</body></html>"))
        XCTAssertNil(KhuuAPIClient.sanitizeServerMessage("&lt;script&gt;"))
        XCTAssertNil(KhuuAPIClient.sanitizeServerMessage(String(repeating: "a", count: 201)))

        HardeningMockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"error":"<html><body>secret stack trace</body></html>"}"#.utf8))
        }
        do {
            _ = try await api.checkHealth()
            XCTFail("Expected 500")
        } catch let KhuuAPIError.httpStatus(code, message) {
            XCTAssertEqual(code, 500)
            XCTAssertEqual(message, "Translation server unavailable (HTTP 500).")
            XCTAssertFalse(message.contains("html"))
            XCTAssertFalse(message.contains("stack"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        HardeningMockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"message":"\#(String(repeating: "x", count: 400))"}"#.utf8))
        }
        do {
            _ = try await api.checkHealth()
            XCTFail("Expected 500")
        } catch let KhuuAPIError.httpStatus(code, message) {
            XCTAssertEqual(code, 500)
            XCTAssertEqual(message, "Translation server unavailable (HTTP 500).")
            XCTAssertLessThan(message.count, 120)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        HardeningMockURLProtocol.setHandler { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 401, httpVersion: nil, headerFields: nil)!
            return (resp, Data(#"{"error":"<script>alert(1)</script>"}"#.utf8))
        }
        do {
            _ = try await api.fetchLiveCapabilities()
            XCTFail("Expected 401")
        } catch let KhuuAPIError.unauthorized(message) {
            XCTAssertNil(message)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    // MARK: - P2 cleartext LAN policy

    func testCleartextPolicyAllowsOnlyLocalPrivateAndLinkLocalHosts() {
        for allowed in [
            "https://khuu.sml.ee",
            "https://8.8.8.8",
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://127.2.3.4:3000",
            "http://10.0.0.5:8080",
            "http://172.16.0.1",
            "http://172.31.255.255:3000",
            "http://192.168.1.20",
            "http://169.254.1.1",
            "http://khuu.local:3000",
            "http://[::1]:3000",
            "http://[fe80::1]:3000",
            "http://[fd00::1]:3000",
            "http://[::ffff:192.168.1.2]:3000",
        ] {
            XCTAssertNil(
                ServerCleartextPolicy.violation(for: allowed),
                "Expected cleartext policy to allow \(allowed)"
            )
        }

        for rejected in [
            "http://example.com",
            "http://khuu.sml.ee",
            "http://8.8.8.8",
            "http://172.32.0.1",
            "http://192.169.1.1",
            "http://169.253.1.1",
            "http://[2001:db8::1]",
            "http://[::ffff:8.8.8.8]",
            "ws://public.example.com",
        ] {
            XCTAssertEqual(
                ServerCleartextPolicy.violation(for: rejected),
                ServerCleartextPolicy.rejectionMessage,
                "Expected cleartext policy to reject \(rejected)"
            )
        }
    }
}
