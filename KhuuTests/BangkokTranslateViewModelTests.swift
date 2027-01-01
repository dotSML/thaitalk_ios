import Foundation
import KhuuCore
import XCTest
import os
@testable import Khuu

final class MockBangkokAPI: BangkokAPIProviding, @unchecked Sendable {
    var baseURL: String = "https://bangkok-api.sml.ee"
    var token: String = "test-token"
    var pingResult: BangkokPingDTO = BangkokPingDTO(status: "ok", version: "5.2.0")
    var authResult: BangkokAuthStatusDTO = BangkokAuthStatusDTO(authenticated: true, username: "sten", role: "ADMIN")
    var settingsPayload: [String: BangkokJSONValue] = [:]
    var fetchSettingsError: Error?
    var updateSettingsCallCount = 0
    var lastUpdatedSettings: [String: BangkokJSONValue]?

    var partnersList: [BangkokPartnerProfileDTO] = []
    var glossaryList: [BangkokGlossaryTermDTO] = []
    var schemaResult = BangkokPersonalizationSchemaDTO(axes: [], registerPairs: [])
    var updatePartnerCallCount = 0
    var deletePartnerError: Error?
    var translateHandler: (@Sendable (BangkokTranslateRequestDTO) async throws -> BangkokTranslateResponseDTO)?
    var historyList: [BangkokHistoryItemDTO] = []
    var statsList: [BangkokModelStatsDTO] = []

    func currentBaseURLString() -> String { baseURL }
    func currentAPIToken() -> String { token }

    func ping(baseURLOverride: String?) async throws -> BangkokPingDTO { pingResult }
    func fetchAuthStatus(baseURLOverride: String?, tokenOverride: String?) async throws -> BangkokAuthStatusDTO { authResult }

    func fetchAccountSettings() async throws -> [String: BangkokJSONValue] {
        if let fetchSettingsError { throw fetchSettingsError }
        return settingsPayload
    }

    func updateAccountSettings(_ payload: [String: BangkokJSONValue]) async throws -> [String: BangkokJSONValue] {
        updateSettingsCallCount += 1
        lastUpdatedSettings = payload
        settingsPayload = payload
        return payload
    }

    func translate(_ request: BangkokTranslateRequestDTO) async throws -> BangkokTranslateResponseDTO {
        if let translateHandler { return try await translateHandler(request) }
        return BangkokTranslateResponseDTO(
            translation: "สวัสดี",
            pronunciation: "sa-wat-dee",
            backTranslation: "Hello",
            model: request.model
        )
    }

    func fetchPronunciation(translation: String, direction: BangkokDirection) async throws -> BangkokPronunciationResponseDTO {
        BangkokPronunciationResponseDTO(pronunciation: "sa-wat-dee")
    }

    func fetchHistory() async throws -> [BangkokHistoryItemDTO] { historyList }
    func fetchPersonalizationStatus() async throws -> BangkokPersonalizationStatusDTO {
        BangkokPersonalizationStatusDTO(profileCount: partnersList.count)
    }
    func fetchPersonalizationSchema() async throws -> BangkokPersonalizationSchemaDTO { schemaResult }
    func fetchPartners() async throws -> [BangkokPartnerProfileDTO] { partnersList }

    func createPartner(name: String, relationship: String) async throws -> [BangkokPartnerProfileDTO] {
        let nextId = (partnersList.map(\.id).max() ?? 0) + 1
        partnersList.append(BangkokPartnerProfileDTO(id: nextId, name: name, position: partnersList.count, relationship: relationship))
        return partnersList
    }

    func updatePartner(id: Int, body: BangkokPartnerUpdateRequestDTO) async throws -> [BangkokPartnerProfileDTO] {
        updatePartnerCallCount += 1
        if let idx = partnersList.firstIndex(where: { $0.id == id }) {
            partnersList[idx].name = body.name
            partnersList[idx].relationship = body.relationship
            partnersList[idx].listenerAge = body.listenerAge
            partnersList[idx].mood = body.mood
            partnersList[idx].context = body.context
            partnersList[idx].modifiers = body.modifiers
            partnersList[idx].values = body.values
        }
        return partnersList
    }

    func deletePartner(id: Int) async throws -> [BangkokPartnerProfileDTO] {
        if let deletePartnerError { throw deletePartnerError }
        partnersList.removeAll { $0.id == id }
        return partnersList
    }

    func fetchGlossary() async throws -> [BangkokGlossaryTermDTO] { glossaryList }

    func addGlossaryTerm(_ request: BangkokGlossaryCreateRequestDTO) async throws -> [BangkokGlossaryTermDTO] {
        let nextId = (glossaryList.map(\.id).max() ?? 0) + 1
        glossaryList.append(BangkokGlossaryTermDTO(
            id: nextId,
            termEn: request.termEn,
            termTh: request.termTh,
            type: request.type,
            direction: request.direction,
            partnerId: request.partnerId
        ))
        return glossaryList
    }

    func removeGlossaryTerm(id: Int) async throws -> [BangkokGlossaryTermDTO] {
        glossaryList.removeAll { $0.id == id }
        return glossaryList
    }

    func fetchPromptTemplates() async throws -> BangkokPromptTemplatesResponseDTO {
        BangkokPromptTemplatesResponseDTO(templates: [:], versionHash: "abc123", catalog: nil)
    }

    func fetchPromptVersions(promptKey: String) async throws -> [BangkokPromptVersionDTO] { [] }

    func updatePromptTemplate(promptKey: String, template: String) async throws -> BangkokPromptUpdateResponseDTO {
        BangkokPromptUpdateResponseDTO(promptKey: promptKey, template: template, templateVersion: 2, versionHash: "def456")
    }

    func fetchModelStats(range: BangkokStatsRange) async throws -> [BangkokModelStatsDTO] { statsList }
}

@MainActor
final class BangkokTranslateViewModelTests: XCTestCase {
    private func makeVM(api: MockBangkokAPI) -> BangkokTranslateViewModel {
        let defaults = UserDefaults(suiteName: "bangkok-vm-tests-\(UUID().uuidString)")!
        let settings = BangkokSettingsStore(api: api, defaults: defaults)
        let personalization = BangkokPersonalizationStore(api: api, saveDebounceDuration: .milliseconds(50))
        let prompts = BangkokPromptStore(api: api)
        let stats = BangkokStatsStore(api: api)
        let speech = BangkokSpeechController()
        let engine = FakeAudioEngineForTests()
        let dictation = BangkokDictationController(audioEngine: engine)
        return BangkokTranslateViewModel(
            api: api,
            settingsStore: settings,
            personalizationStore: personalization,
            promptStore: prompts,
            statsStore: stats,
            speech: speech,
            dictation: dictation
        )
    }

    func testPerformTranslationFlushesActivePartnerSaveAndDetectsStaleness() async {
        let api = MockBangkokAPI()
        api.partnersList = [BangkokPartnerProfileDTO(id: 5, name: "Ploy", relationship: "lovers")]
        let vm = makeVM(api: api)
        await vm.personalizationStore.loadPartners()
        vm.selectPartner(5)
        vm.personalizationStore.queuePartnerPatch(partnerId: 5, BangkokPartnerPatch(mood: "flirty"))
        vm.inputText = "Hello"

        await vm.performTranslation()

        XCTAssertEqual(api.updatePartnerCallCount, 1)
        XCTAssertEqual(vm.translation, "สวัสดี")
        XCTAssertEqual(vm.pronunciation, "sa-wat-dee")
        XCTAssertEqual(vm.backTranslation, "Hello")
        XCTAssertFalse(vm.resultIsStale)
        XCTAssertEqual(vm.history.count, 1)
        XCTAssertTrue((vm.history.first?.id ?? 0) < 0)

        vm.inputText = "Hello again"
        XCTAssertTrue(vm.resultIsStale)
    }

    func testDirectionToggleSwapsFreshResultAndPreservesDraftWhenStale() async {
        let api = MockBangkokAPI()
        let vm = makeVM(api: api)
        vm.inputText = "Hi"
        await vm.performTranslation()
        XCTAssertEqual(vm.direction, .enToTh)
        XCTAssertFalse(vm.resultIsStale)

        vm.toggleDirection()
        XCTAssertEqual(vm.direction, .thToEn)
        XCTAssertEqual(vm.inputText, "สวัสดี")
        XCTAssertTrue(vm.translation.isEmpty)

        vm.inputText = "New draft"
        await vm.performTranslation()
        vm.inputText = "Edited after result"
        XCTAssertTrue(vm.resultIsStale)
        vm.toggleDirection()
        XCTAssertEqual(vm.inputText, "Edited after result")
    }

    func testQuickModifiersAndMessageOverridesSaveAndReset() async {
        let api = MockBangkokAPI()
        let vm = makeVM(api: api)
        vm.toggleQuickModifier(.polite)
        XCTAssertTrue(vm.isQuickModifierActive(.polite))
        XCTAssertTrue(vm.hasMessageOverrides)
        vm.resetMessageOptions()
        XCTAssertFalse(vm.hasMessageOverrides)

        vm.setMood("casual")
        await vm.saveMessageDefaults()
        XCTAssertTrue(vm.messageDefaultsSaved)
        XCTAssertEqual(vm.settingsStore.settings.mood, "casual")
    }
}

private final class FakeAudioEngineForTests: LiveAudioEngineProviding, @unchecked Sendable {
    var onCaptureFrame: (@Sendable (CaptureFrameEvent) -> Void)?
    var onPlaybackStateChanged: (@Sendable (PlaybackStateEvent) -> Void)?
    var onEngineError: (@Sendable (String) -> Void)?
    var onMutedSpeechDetected: (@Sendable () -> Void)?
    var onAmbientNoisyChanged: (@Sendable (Bool) -> Void)?
    var isVoiceProcessingActive: Bool { true }
    var isDualRouteChannelMapApplied: Bool { false }

    func updateConfig(_ config: AudioCaptureConfig) {}
    func setMuted(_ muted: Bool) {}
    func setModelResponding(_ responding: Bool) {}
    func setForcedHold(ms: Double) {}
    func notifyTurnCompleted() {}
    func hasRecentSpeechActivity(windowMs: Double) -> Bool { false }
    func clearManualCaptureBuffer() {}
    func exportManualCaptureWavBase64() -> String? { nil }
    func stopCaptureAndExportManualWavBase64() async -> String? { nil }
    func takeCapturedTurnPCM24k(turnId: Int) -> Data? { nil }
    func startCapture(clearManualBuffer: Bool) {}
    func stopCapture() {}
    func stopAll() {}
    func startMicModeProbe() async throws {}
    func stopMicModeProbe() {}
    func enqueueLivePCM24k(base64: String, turnId: Int, bus: AudioOutputBus) {}
    func flushLivePlayback() {}
    func playWavData(_ wavData: Data, playbackRate: Float, bus: AudioOutputBus, onComplete: (@Sendable () -> Void)?) {}
    func stopReplay() {}
}
