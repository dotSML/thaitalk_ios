import Foundation
import KhuuCore
import Observation
import UIKit

/// Main coordinator for Bangkok Text Translate parity: composer draft, request supersession,
/// 200 ms dim grace, pre-translate partner flush, overrides, history, copy/paste, dictation & TTS.
@MainActor
@Observable
public final class BangkokTranslateViewModel {
    public enum HistoryLoadState: String, Sendable, Equatable {
        case idle
        case loading
        case loaded
        case empty
        case failed
    }

    public struct ResultContext: Sendable, Equatable {
        public let sourceText: String
        public let direction: BangkokDirection
        public let requestedModel: String
        public let settingsSignature: String?
        public let partnerId: Int?
        public let partnerName: String
    }

    // Composer & Result (persisted in memory across tab switches)
    public var inputText: String = ""
    public private(set) var translation: String = ""
    public private(set) var pronunciation: String = ""
    public private(set) var backTranslation: String = ""
    public private(set) var usedModel: String = ""
    public private(set) var resultContext: ResultContext? = nil

    // Request state
    public private(set) var loading: Bool = false
    public private(set) var preparingTranslation: Bool = false
    public private(set) var awaitingResult: Bool = false
    public private(set) var errorMessage: String? = nil
    public private(set) var copied: Bool = false
    public private(set) var messageDefaultsSaved: Bool = false
    public private(set) var savingMessageDefaults: Bool = false

    // History
    public private(set) var history: [BangkokHistoryItemDTO] = []
    public private(set) var historyState: HistoryLoadState = .idle

    // Per-message overrides (cleared when switching partner or clearing composer)
    private var messageOverrides: (partnerId: Int?, patch: BangkokMessageOptionsPatch)? = nil

    public let api: any BangkokAPIProviding
    public let settingsStore: BangkokSettingsStore
    public let personalizationStore: BangkokPersonalizationStore
    public let promptStore: BangkokPromptStore
    public let statsStore: BangkokStatsStore
    public let speech: BangkokSpeechController
    public let dictation: BangkokDictationController

    public var onUnauthorized: (() -> Void)?

    private static let doubleTapCooldownNs: UInt64 = 120_000_000
    private static let dimGraceDuration: Duration = .milliseconds(200)
    private static let copyResetDuration: Duration = .milliseconds(1500)
    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private var activeTask: Task<Void, Never>?
    private var dimGraceTask: Task<Void, Never>?
    private var copyResetTask: Task<Void, Never>?
    private var submissionRevision: UInt64 = 0
    private var historyRequestId: UInt64 = 0
    private var nextTemporaryHistoryId: Int = -1
    private var lastTriggerUptimeNs: UInt64 = 0
    private var lastIdentity: String = ""
    private var activeIdentity: String = ""

    public init(
        api: any BangkokAPIProviding,
        settingsStore: BangkokSettingsStore,
        personalizationStore: BangkokPersonalizationStore,
        promptStore: BangkokPromptStore,
        statsStore: BangkokStatsStore,
        speech: BangkokSpeechController,
        dictation: BangkokDictationController
    ) {
        self.api = api
        self.settingsStore = settingsStore
        self.personalizationStore = personalizationStore
        self.promptStore = promptStore
        self.statsStore = statsStore
        self.speech = speech
        self.dictation = dictation
    }

    // MARK: - Computed Properties

    public var direction: BangkokDirection { settingsStore.settings.direction }
    public var model: String { settingsStore.settings.model }
    public var backTranslationModel: String { settingsStore.settings.backTranslationModel }
    public var reasoningEffort: String { settingsStore.settings.reasoningEffort }
    public var activePartnerId: Int? { settingsStore.settings.activePartnerId }

    public var activePartner: BangkokPartnerProfileDTO? {
        guard let id = activePartnerId, id != bangkokAnyonePartnerId else { return nil }
        return personalizationStore.partners.first { $0.id == id }
    }

    public var profileUnavailable: Bool {
        guard let id = activePartnerId, id != bangkokAnyonePartnerId else { return false }
        return activePartner == nil
    }

    public var needsProfile: Bool {
        personalizationStore.partnersLoadState == .loaded && personalizationStore.partners.isEmpty
    }

    public var baseMessageOptions: BangkokMessageOptions {
        BangkokMessageOptions.base(settings: settingsStore.settings, activePartner: activePartner)
    }

    public var messageOptions: BangkokMessageOptions {
        guard let overrides = messageOverrides, overrides.partnerId == activePartnerId else {
            return baseMessageOptions
        }
        return overrides.patch.applying(to: baseMessageOptions)
    }

    public var hasMessageOverrides: Bool {
        messageOptions != baseMessageOptions
    }

    public var hasTranslationOptions: Bool {
        messageOptions.hasNonDefaultValues
    }

    public var isBusy: Bool {
        loading || preparingTranslation
    }

    public var activeModelLabel: String {
        BangkokTranslationModelCatalog.formatModelName(model)
    }

    public var usedModelLabel: String {
        BangkokTranslationModelCatalog.formatModelName(usedModel)
    }

    public var resultIsStale: Bool {
        guard let ctx = resultContext else { return false }
        let trimmed = inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        if ctx.sourceText != trimmed || ctx.direction != direction || ctx.requestedModel != model {
            return true
        }
        if ctx.partnerId != activePartner?.id {
            return true
        }
        if let savedSig = ctx.settingsSignature, savedSig != currentSettingsSignature().value {
            return true
        }
        return false
    }

    public func isQuickModifierActive(_ modifier: BangkokQuickModifier) -> Bool {
        BangkokMessageOptions.isQuickModifierActive(modifier.rawValue, in: messageOptions.modifiers)
    }

    // MARK: - Actions

    public func performTranslation() async {
        let trimmed = inputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            cancelPendingTranslation()
            resetTranslationResult()
            errorMessage = nil
            return
        }
        guard !profileUnavailable else { return }

        let reqSnapshot = buildRequest(text: trimmed)
        let signature = currentSettingsSignature().value
        let identity = "\(reqSnapshot.text)\u{1F}\(signature)"
        let nowNs = DispatchTime.now().uptimeNanoseconds

        if activeTask != nil && activeIdentity == identity {
            return
        }
        if activeTask == nil && lastIdentity == identity && nowNs - lastTriggerUptimeNs < Self.doubleTapCooldownNs {
            return
        }

        lastTriggerUptimeNs = nowNs
        lastIdentity = identity
        cancelPendingTranslation()
        activeIdentity = identity
        submissionRevision &+= 1
        let revision = submissionRevision
        let partner = activePartner

        if let partner {
            preparingTranslation = true
            let saved = await personalizationStore.flushPartnerSave(partnerId: partner.id)
            guard revision == submissionRevision else { return }
            preparingTranslation = false
            guard saved,
                  inputText.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed,
                  currentSettingsSignature().value == signature else {
                return
            }
        }

        loading = true
        errorMessage = nil
        scheduleResultDim()

        let requestToSend = buildRequest(text: trimmed)
        let directionAtSubmit = direction
        let requestedModel = model
        let partnerName = partner?.name ?? ""

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let response = try await self.api.translate(requestToSend)
                guard !Task.isCancelled, revision == self.submissionRevision else { return }
                self.applyResult(
                    response,
                    sourceText: trimmed,
                    direction: directionAtSubmit,
                    requestedModel: requestedModel,
                    signature: signature,
                    partnerId: requestToSend.partnerId,
                    partnerName: partnerName
                )
            } catch is CancellationError {
                return
            } catch let error as BangkokAPIError {
                guard revision == self.submissionRevision else { return }
                if case .unauthorized = error {
                    self.onUnauthorized?()
                }
                self.errorMessage = error.localizedDescription
            } catch {
                guard revision == self.submissionRevision else { return }
                self.errorMessage = "Translation failed — please try again."
            }

            if revision == self.submissionRevision {
                self.activeTask = nil
                self.activeIdentity = ""
                self.loading = false
                self.cancelResultDim()
            }
        }
        activeTask = task
        await task.value
    }

    public func cancelPendingTranslation() {
        submissionRevision &+= 1
        activeTask?.cancel()
        activeTask = nil
        activeIdentity = ""
        preparingTranslation = false
        loading = false
        cancelResultDim()
    }

    public func toggleDirection() {
        cancelPendingTranslation()
        dictation.stop()
        speech.stop()

        let canSwap = !translation.isEmpty && !resultIsStale
        let currentTranslation = translation
        settingsStore.setDirection(direction.toggled)
        if canSwap {
            inputText = currentTranslation
            resetTranslationResult()
        }
    }

    public func selectPartner(_ partnerId: Int?) {
        let target = partnerId
        guard activePartnerId != target else { return }
        cancelPendingTranslation()
        speech.stop()
        resetMessageOptions()
        settingsStore.setActivePartnerId(target)
    }

    public func setMood(_ value: String) { writeMessageOptions { $0.mood = value } }
    public func setListenerAge(_ value: String) {
        guard activePartner == nil else { return }
        writeMessageOptions { $0.listenerAge = value }
    }
    public func setRelationship(_ value: String) {
        guard activePartner == nil else { return }
        writeMessageOptions { $0.relationship = value }
    }
    public func setContext(_ value: String) { writeMessageOptions { $0.context = String(value.prefix(300)) } }
    public func setModifiers(_ value: String) { writeMessageOptions { $0.modifiers = String(value.prefix(200)) } }

    public func toggleQuickModifier(_ modifier: BangkokQuickModifier) {
        let updated = BangkokMessageOptions.togglingQuickModifier(modifier.rawValue, in: messageOptions.modifiers)
        setModifiers(updated)
    }

    public func resetMessageOptions() {
        messageOverrides = nil
        messageDefaultsSaved = false
    }

    public func saveMessageDefaults() async {
        guard !savingMessageDefaults, hasMessageOverrides, !profileUnavailable else { return }
        let options = messageOptions
        let partner = activePartner
        savingMessageDefaults = true
        defer { savingMessageDefaults = false }

        if let partner {
            personalizationStore.queuePartnerPatch(
                partnerId: partner.id,
                BangkokPartnerPatch(
                    mood: options.mood,
                    context: options.context,
                    modifiers: options.modifiers
                )
            )
            let saved = await personalizationStore.flushPartnerSave(partnerId: partner.id)
            if saved {
                messageOverrides = nil
                messageDefaultsSaved = true
            }
        } else {
            settingsStore.saveAdHocDefaults(options)
            messageOverrides = nil
            messageDefaultsSaved = true
        }
    }

    public func toggleDictation() {
        dictation.toggle(direction: direction, currentText: inputText) { [weak self] updated in
            self?.inputText = updated
        }
    }

    public func toggleSpeak() {
        guard !translation.isEmpty else { return }
        let langCode = (resultContext?.direction ?? direction).ttsLanguageCode
        speech.toggleSpeak(text: translation, languageCode: langCode)
    }

    public func stopActiveAudio() {
        dictation.stop()
        speech.stop()
    }

    public func pasteFromClipboard() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
        inputText = text
    }

    public func copyTranslation() {
        guard !translation.isEmpty else { return }
        UIPasteboard.general.string = translation
        copied = true
        copyResetTask?.cancel()
        copyResetTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: Self.copyResetDuration)
            } catch {
                return
            }
            self?.copied = false
        }
    }

    public func clear() {
        cancelPendingTranslation()
        resetMessageOptions()
        dictation.stop()
        speech.stop()
        inputText = ""
        resetTranslationResult()
        errorMessage = nil
        dictation.clearError()
    }

    public func applyPrefilledText(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        cancelPendingTranslation()
        resetMessageOptions()
        dictation.stop()
        inputText = trimmed
        resetTranslationResult()
        errorMessage = nil
    }

    public func tryProfile(partnerId: Int) {
        cancelPendingTranslation()
        resetMessageOptions()
        selectPartner(partnerId)
        if inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            settingsStore.setDirection(.enToTh)
            inputText = "Can you call me when you get home?"
            resetTranslationResult()
        }
    }

    // MARK: - History

    public func fetchHistory() async {
        historyRequestId &+= 1
        let reqId = historyRequestId
        historyState = .loading

        do {
            let remote = try await api.fetchHistory()
            guard reqId == historyRequestId else { return }
            let merged = BangkokHistoryLogic.mergeLoadedHistory(remote: remote, existing: history)
            history = merged
            historyState = merged.isEmpty ? .empty : .loaded
        } catch is CancellationError {
            return
        } catch {
            guard reqId == historyRequestId else { return }
            historyState = .failed
        }
    }

    public func loadHistoryItem(_ item: BangkokHistoryItemDTO) {
        cancelPendingTranslation()
        resetMessageOptions()
        dictation.stop()
        speech.stop()

        inputText = item.sourceText
        translation = item.translation
        pronunciation = item.pronunciation ?? ""
        backTranslation = item.backTranslation ?? ""

        let itemDirection = item.direction.flatMap(BangkokDirection.init(rawValue:)) ?? direction
        if let dirRaw = item.direction, let dir = BangkokDirection(rawValue: dirRaw) {
            settingsStore.setDirection(dir)
        }
        usedModel = item.model ?? ""
        let partnerName = personalizationStore.partners.first { $0.id == item.partnerId }?.name ?? ""
        resultContext = ResultContext(
            sourceText: item.sourceText,
            direction: itemDirection,
            requestedModel: item.model ?? "",
            settingsSignature: nil,
            partnerId: item.partnerId,
            partnerName: partnerName
        )
        errorMessage = nil
        copied = false
    }

    public func handleCredentialsChanged() {
        cancelPendingTranslation()
        stopActiveAudio()
        personalizationStore.reset()
        settingsStore.handleCredentialsChanged()
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.personalizationStore.refreshAll()
            await self.fetchHistory()
            if self.settingsStore.isAdmin {
                await self.promptStore.load()
            }
        }
    }

    // MARK: - Private Helpers

    private func buildRequest(text: String) -> BangkokTranslateRequestDTO {
        let opts = messageOptions
        let showReasoning = BangkokTranslationModelCatalog.isReasoningModel(model)
        let effort = showReasoning
            ? BangkokTranslationModelCatalog.normalizeReasoningEffort(for: model, effort: reasoningEffort)
            : nil
        let maxTokens = BangkokTranslationModelCatalog.supportsMaxOutputTokens(model)
            ? settingsStore.settings.maxOutputTokens
            : nil

        return BangkokTranslateRequestDTO(
            text: text,
            direction: direction.rawValue,
            mood: opts.mood,
            listenerAge: opts.listenerAge,
            relationship: opts.relationship,
            model: model,
            context: opts.context,
            modifiers: opts.modifiers,
            reasoningEffort: effort,
            maxOutputTokens: maxTokens,
            partnerId: activePartner?.id,
            backTranslationModel: backTranslationModel
        )
    }

    private func currentSettingsSignature() -> BangkokTranslationSettingsSignature {
        BangkokTranslationSettingsSignature(
            request: buildRequest(text: ""),
            selectedPartnerId: activePartnerId,
            activePartner: activePartner,
            glossary: personalizationStore.glossary
        )
    }

    private func applyResult(
        _ response: BangkokTranslateResponseDTO,
        sourceText: String,
        direction: BangkokDirection,
        requestedModel: String,
        signature: String,
        partnerId: Int?,
        partnerName: String
    ) {
        translation = response.translation
        pronunciation = response.pronunciation ?? ""
        backTranslation = response.backTranslation ?? ""
        let resolvedModel = (response.model?.isEmpty == false ? response.model : requestedModel) ?? ""
        usedModel = resolvedModel
        resultContext = ResultContext(
            sourceText: sourceText,
            direction: direction,
            requestedModel: requestedModel,
            settingsSignature: signature,
            partnerId: partnerId,
            partnerName: partnerName
        )

        let tempId = nextTemporaryHistoryId
        nextTemporaryHistoryId -= 1
        history = BangkokHistoryLogic.appendOptimistic(
            temporaryId: tempId,
            sourceText: sourceText,
            direction: direction,
            partnerId: partnerId,
            response: response,
            resolvedModel: resolvedModel,
            createdAtISO: Self.isoFormatter.string(from: Date()),
            existing: history
        )
        historyState = .loaded
    }

    private func resetTranslationResult() {
        speech.stop()
        translation = ""
        pronunciation = ""
        backTranslation = ""
        usedModel = ""
        resultContext = nil
    }

    private func writeMessageOptions(_ mutate: (inout BangkokMessageOptions) -> Void) {
        var next = messageOptions
        mutate(&next)
        let patch = next.diffing(against: baseMessageOptions)
        messageOverrides = patch.isEmpty ? nil : (activePartnerId, patch)
        messageDefaultsSaved = false
    }

    private func scheduleResultDim() {
        cancelResultDim()
        guard !translation.isEmpty else { return }
        dimGraceTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: Self.dimGraceDuration)
            } catch {
                return
            }
            guard let self, self.loading else { return }
            self.awaitingResult = true
        }
    }

    private func cancelResultDim() {
        dimGraceTask?.cancel()
        dimGraceTask = nil
        awaitingResult = false
    }
}
