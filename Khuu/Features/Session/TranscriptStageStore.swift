import KhuuCore
import Foundation
import Observation

/// Streaming turn assembly, committed transcript history, gathering speaker rail,
/// phonetic enrichment, text translation work, and transcript-related UI state.
@MainActor
@Observable
public final class TranscriptStageStore {
    public internal(set) var turns: [ConversationTurn]
    public var viewingTurnIndexFromEnd: Int = 0
    public internal(set) var activeTurns: [LiveTurnSnapshot] = []
    public internal(set) var gatheringSpeakers: [GatheringSpeakerProfile] = []
    public internal(set) var recordingElapsedSeconds: Int = 0
    public internal(set) var replayingTurnId: String? = nil
    public internal(set) var replayingSlow: Bool = false
    public internal(set) var checkingMeaningTurnId: String? = nil
    public internal(set) var isHoldingFinalizedTurn: Bool = false
    public internal(set) var isSendingText: Bool = false

    @ObservationIgnored public internal(set) var committedTurnCount: Int = 0
    @ObservationIgnored public internal(set) var turnsRevision: UInt64 = 0
    @ObservationIgnored public internal(set) var textWorkGeneration: UInt64 = 0
    @ObservationIgnored public internal(set) var lastTurnCommitMonotonicMs: Double? = nil
    @ObservationIgnored let turnBuffer = LiveTurnBuffer()
    @ObservationIgnored var turnSignatures = TurnSignatureRegistry()
    @ObservationIgnored private var finalizedHoldTask: Task<Void, Never>?
    @ObservationIgnored private var volatileDebounceTask: Task<Void, Never>?
    @ObservationIgnored private var pendingPhoneticEnrichments: [PendingPhoneticEnrichment] = []
    @ObservationIgnored private var activePhoneticEnrichTask: Task<Void, Never>?
    @ObservationIgnored private var activePhoneticEnrichTurnId: String? = nil
    @ObservationIgnored private var phoneticEnrichGeneration: UInt64 = 0
    @ObservationIgnored private var isBackTranslationInFlight = false
    @ObservationIgnored private var backTranslationGeneration: UInt64 = 0
    @ObservationIgnored private var recordingTimerTask: Task<Void, Never>?
    @ObservationIgnored private var replayGeneration: UInt64 = 0
    // 24-entry true-LRU WAV cache for instant replay & slow mode, also byte-bounded.
    @ObservationIgnored private var ttsCache: [String: Data] = [:]
    @ObservationIgnored private var ttsCacheOrder: [String] = []
    @ObservationIgnored private var ttsCacheBytes: Int = 0
    private static let maxTtsCacheBytes = 16 * 1024 * 1024

    @ObservationIgnored private let persistence: LocalPersistence
    @ObservationIgnored private let api: any KhuuAPIProviding
    @ObservationIgnored private let ws: any LiveWebSocketProviding
    @ObservationIgnored private let offlineService: OfflineTranslationService?
    @ObservationIgnored private let networkMonitor: NetworkMonitor?
    @ObservationIgnored private let haptics: HapticsController?
    @ObservationIgnored private let toastCenter: ToastCenter?
    @ObservationIgnored private let audioEngine: any LiveAudioEngineProviding
    @ObservationIgnored private let audioRoute: AudioRouteController
    @ObservationIgnored private let sessionConnection: SessionConnectionStore

    @ObservationIgnored private var settingsProvider: @MainActor () -> UserSettings = { UserSettings() }
    @ObservationIgnored private var speakerMemoryProvider: @MainActor () -> SpeakerMemory = { SpeakerMemory() }
    @ObservationIgnored private var offlineEnThOnlyNoticeProvider: @MainActor () -> String = { "" }
    @ObservationIgnored private var learnedCorrectionHook: @MainActor (String, String, LanguageCode) -> Void = { _, _, _ in }
    @ObservationIgnored private var syncCarPlaySurfacesHook: @MainActor (Bool) -> Void = { _ in }
    @ObservationIgnored private var syncCarPlayAppBridgeHook: @MainActor () -> Void = {}
    @ObservationIgnored private var markStandalonePlaybackHook: @MainActor () -> Void = {}
    @ObservationIgnored private var maybeDeactivateAfterTrailingPlaybackHook: @MainActor () -> Void = {}
    @ObservationIgnored private var resolveDualRouteBusHook: @MainActor (LanguageCode?) -> AudioOutputBus = { _ in .defaultBus }
    @ObservationIgnored private var finishManualTurnHook: @MainActor () -> Void = {}

    private struct PendingPhoneticEnrichment {
        let turnId: String
        let thaiText: String
        let partnerLanguage: PartnerLanguage
        let expectedOriginalText: String
        let expectedTranslatedText: String
    }

    public init(
        persistence: LocalPersistence,
        api: any KhuuAPIProviding,
        ws: any LiveWebSocketProviding,
        offlineService: OfflineTranslationService? = nil,
        networkMonitor: NetworkMonitor? = nil,
        haptics: HapticsController? = nil,
        toastCenter: ToastCenter? = nil,
        audioEngine: any LiveAudioEngineProviding,
        audioRoute: AudioRouteController,
        sessionConnection: SessionConnectionStore
    ) {
        self.persistence = persistence
        self.api = api
        self.ws = ws
        self.offlineService = offlineService
        self.networkMonitor = networkMonitor
        self.haptics = haptics
        self.toastCenter = toastCenter
        self.audioEngine = audioEngine
        self.audioRoute = audioRoute
        self.sessionConnection = sessionConnection
        let loadedTurns = persistence.loadTurns()
        self.turns = loadedTurns
        self.committedTurnCount = loadedTurns.count
    }

    func configure(
        settings: @escaping @MainActor () -> UserSettings,
        speakerMemory: @escaping @MainActor () -> SpeakerMemory,
        offlineEnThOnlyNotice: @escaping @MainActor () -> String,
        learnedCorrection: @escaping @MainActor (String, String, LanguageCode) -> Void,
        syncCarPlaySurfaces: @escaping @MainActor (Bool) -> Void,
        syncCarPlayAppBridge: @escaping @MainActor () -> Void,
        markStandalonePlayback: @escaping @MainActor () -> Void,
        maybeDeactivateAfterTrailingPlayback: @escaping @MainActor () -> Void,
        resolveDualRouteBus: @escaping @MainActor (LanguageCode?) -> AudioOutputBus,
        finishManualTurn: @escaping @MainActor () -> Void
    ) {
        settingsProvider = settings
        speakerMemoryProvider = speakerMemory
        offlineEnThOnlyNoticeProvider = offlineEnThOnlyNotice
        learnedCorrectionHook = learnedCorrection
        syncCarPlaySurfacesHook = syncCarPlaySurfaces
        syncCarPlayAppBridgeHook = syncCarPlayAppBridge
        markStandalonePlaybackHook = markStandalonePlayback
        maybeDeactivateAfterTrailingPlaybackHook = maybeDeactivateAfterTrailingPlayback
        resolveDualRouteBusHook = resolveDualRouteBus
        finishManualTurnHook = finishManualTurn
    }

    private var settings: UserSettings { settingsProvider() }
    private var speakerMemory: SpeakerMemory { speakerMemoryProvider() }
    private var offlineEnThOnlyMessage: String { offlineEnThOnlyNoticeProvider() }
    private var guardrailErrorMessage: String { SessionConnectionStore.guardrailErrorMessage }

    private var errorMessage: String? {
        get { sessionConnection.errorMessage }
        set { sessionConnection.errorMessage = newValue }
    }

    private func partnerLangCode(for settings: UserSettings) -> LanguageCode {
        settings.partnerLanguage == .et ? .et : .en
    }

    private func targetLanguage(for speaker: LanguageCode) -> LanguageCode {
        speaker == .th ? partnerLangCode(for: settings) : .th
    }

    private func passesGuardrail(sourceText: String, translation: String, targetLang: LanguageCode) -> Bool {
        sessionConnection.passesGuardrail(sourceText: sourceText, translation: translation, targetLang: targetLang)
    }

    private func noteUnauthorizedIfNeeded(_ error: Error) {
        sessionConnection.noteUnauthorizedIfNeeded(error)
    }

    // MARK: - Transcript Mutations

    func resetTurnSignatures() {
        turnSignatures.reset()
    }

    @discardableResult
    func appendTurn(_ turn: ConversationTurn) -> Bool {
        if let seq = turn.turnSeq {
            let signature = "\(turn.originalText)|\(turn.translatedText)"
            if !registerTurnSignature(key: "seq:\(seq)", signature: signature) {
                return false
            }
        } else if let segmentId = turn.segmentId, !segmentId.isEmpty {
            let signature = "\(segmentId)|\(turn.originalText)|\(turn.translatedText)"
            if !registerTurnSignature(key: "seg:\(segmentId)", signature: signature) {
                return false
            }
        }
        turns.append(turn)
        committedTurnCount += 1
        turnsRevision &+= 1
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        syncCarPlayAppBridgeHook()
        return true
    }

    private func registerTurnSignature(key: String, signature: String) -> Bool {
        turnSignatures.register(key: key, signature: signature)
    }

    func recentContextMessages(limit: Int) -> [ContextMessage] {
        turns.suffix(limit).map {
            ContextMessage(
                speaker: $0.sourceLang,
                originalText: $0.originalText,
                translatedText: $0.translatedText,
                speakerLabel: $0.speakerLabel
            )
        }
    }

    private func updateBackTranslation(
        turnId: String,
        value: String,
        expectedGeneration: UInt64,
        expectedOriginalText: String,
        expectedTranslatedText: String,
        expectedPartnerLanguage: PartnerLanguage
    ) -> Bool {
        guard expectedGeneration == backTranslationGeneration,
              settings.partnerLanguage == expectedPartnerLanguage,
              let idx = turns.firstIndex(where: { $0.id == turnId }),
              turns[idx].originalText == expectedOriginalText,
              turns[idx].translatedText == expectedTranslatedText else { return false }
        turns[idx].backTranslation = value
        turnsRevision &+= 1
        persistence.saveTurns(turns)
        return true
    }

    func clearTranscript() {
        textWorkGeneration &+= 1
        replayGeneration &+= 1
        phoneticEnrichGeneration &+= 1
        backTranslationGeneration &+= 1
        activePhoneticEnrichTask?.cancel()
        activePhoneticEnrichTask = nil
        activePhoneticEnrichTurnId = nil
        finalizedHoldTask?.cancel()
        finalizedHoldTask = nil
        isHoldingFinalizedTurn = false
        volatileDebounceTask?.cancel()
        volatileDebounceTask = nil
        checkingMeaningTurnId = nil
        replayingTurnId = nil
        replayingSlow = false
        audioEngine.stopReplay()
        offlineService?.stopSpeaking()
        turns.removeAll()
        committedTurnCount = 0
        turnsRevision &+= 1
        pendingPhoneticEnrichments.removeAll()
        viewingTurnIndexFromEnd = 0
        gatheringSpeakers.removeAll()
        turnBuffer.clear()
        activeTurns = []
        turnSignatures.reset()
        lastTurnCommitMonotonicMs = nil
        clearTtsCache()
        persistence.saveTurns([])
    }

    func updateGatheringSpeaker(speakerId: String, customName: String?, gender: SpeakerGender?) {
        if let idx = gatheringSpeakers.firstIndex(where: { $0.speakerId == speakerId }) {
            if let customName {
                let trimmed = customName.trimmingCharacters(in: .whitespacesAndNewlines)
                gatheringSpeakers[idx].customName = trimmed.isEmpty ? nil : trimmed
            }
            if let gender {
                gatheringSpeakers[idx].gender = gender
            }
        }
        if sessionConnection.isAutoLiveActive {
            ws.send(.gatheringSpeakerUpdate(speakerId: speakerId, customName: customName, gender: gender))
        }
    }

    func pruneStaleTurns() -> [Int] {
        let pruned = turnBuffer.pruneStaleTurnIds()
        if !pruned.isEmpty {
            activeTurns = turnBuffer.getActiveTurns()
        }
        return pruned
    }

    // MARK: - Finalized Hold & Volatile Caption Debounce

    func holdFinalizedTurnBriefly() {
        finalizedHoldTask?.cancel()
        isHoldingFinalizedTurn = true
        finalizedHoldTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(1200))
            guard !Task.isCancelled, let self else { return }
            self.isHoldingFinalizedTurn = false
        }
    }

    func cancelFinalizedHold() {
        finalizedHoldTask?.cancel()
        finalizedHoldTask = nil
        isHoldingFinalizedTurn = false
    }

    func scheduleVolatileCaptionFlush() {
        guard volatileDebounceTask == nil else { return }
        volatileDebounceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self else { return }
            self.volatileDebounceTask = nil
            let nextTurns = self.turnBuffer.getActiveTurns()
            if nextTurns != self.activeTurns {
                self.activeTurns = nextTurns
                if self.sessionConnection.isAutoLiveActive {
                    self.syncCarPlaySurfacesHook(false)
                }
            }
        }
    }

    func cancelVolatileCaptionFlush() {
        volatileDebounceTask?.cancel()
        volatileDebounceTask = nil
    }

    // MARK: - Phonetic Enrichment

    func enqueueBackgroundPhoneticEnrich(for turn: ConversationTurn) {
        guard settings.liveModel != .appleOffline,
              settings.showPhonetics, turn.phonetic.isEmpty else { return }
        let thaiCandidate: String
        if turn.targetLang == .th {
            thaiCandidate = turn.translatedText
        } else if turn.sourceLang == .th {
            thaiCandidate = turn.originalText
        } else {
            return
        }
        guard !thaiCandidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        pendingPhoneticEnrichments.append(
            PendingPhoneticEnrichment(
                turnId: turn.id,
                thaiText: thaiCandidate,
                partnerLanguage: settings.partnerLanguage,
                expectedOriginalText: turn.originalText,
                expectedTranslatedText: turn.translatedText
            )
        )
        if pendingPhoneticEnrichments.count > 4 {
            pendingPhoneticEnrichments.removeFirst(pendingPhoneticEnrichments.count - 4)
        }
        startNextPhoneticEnrichIfNeeded()
    }

    /// On-demand phonetic backfill when the user views an older turn (or after
    /// a correction) without disturbing the newest-first background queue.
    func ensurePhoneticEnrichment(for turn: ConversationTurn) {
        guard settings.liveModel != .appleOffline,
              settings.showPhonetics,
              turn.phonetic.isEmpty else { return }
        guard let currentIdx = turns.firstIndex(where: { $0.id == turn.id }),
              turns[currentIdx].phonetic.isEmpty else { return }
        let current = turns[currentIdx]
        let thaiCandidate: String
        if current.targetLang == .th {
            thaiCandidate = current.translatedText
        } else if current.sourceLang == .th {
            thaiCandidate = current.originalText
        } else {
            return
        }
        guard !thaiCandidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        if activePhoneticEnrichTurnId == current.id { return }
        if let existingIdx = pendingPhoneticEnrichments.firstIndex(where: { $0.turnId == current.id }) {
            let existing = pendingPhoneticEnrichments.remove(at: existingIdx)
            pendingPhoneticEnrichments.insert(existing, at: 0)
            startNextPhoneticEnrichIfNeeded()
            return
        }
        pendingPhoneticEnrichments.insert(
            PendingPhoneticEnrichment(
                turnId: current.id,
                thaiText: thaiCandidate,
                partnerLanguage: settings.partnerLanguage,
                expectedOriginalText: current.originalText,
                expectedTranslatedText: current.translatedText
            ),
            at: 0
        )
        if pendingPhoneticEnrichments.count > 4 {
            pendingPhoneticEnrichments.removeLast(pendingPhoneticEnrichments.count - 4)
        }
        startNextPhoneticEnrichIfNeeded()
    }

    /// Cancels stale phonetic work and optionally clears existing EN phonetics so
    /// the latest Thai-bearing turns refresh immediately after an EN <-> ET switch
    /// or when Show Phonetics is toggled back on.
    func refreshPhoneticsForCurrentPartnerLanguage(clearExisting: Bool = true) {
        phoneticEnrichGeneration &+= 1
        activePhoneticEnrichTask?.cancel()
        activePhoneticEnrichTask = nil
        activePhoneticEnrichTurnId = nil
        pendingPhoneticEnrichments.removeAll()

        if clearExisting {
            backTranslationGeneration &+= 1
            checkingMeaningTurnId = nil
            var didClear = false
            for idx in turns.indices {
                let isThaiBearing = turns[idx].sourceLang == .th || turns[idx].targetLang == .th
                if isThaiBearing && !turns[idx].phonetic.isEmpty {
                    turns[idx].phonetic = ""
                    didClear = true
                }
                if turns[idx].backTranslation != nil {
                    turns[idx].backTranslation = nil
                    didClear = true
                }
            }
            if didClear {
                turnsRevision &+= 1
                persistence.saveTurns(turns)
                if sessionConnection.isAutoLiveActive {
                    syncCarPlaySurfacesHook(activeTurns.isEmpty)
                } else {
                    syncCarPlayAppBridgeHook()
                }
            }
        }

        guard settings.showPhonetics, settings.liveModel != .appleOffline else { return }
        var queued = 0
        for turn in turns.reversed() {
            guard queued < 4 else { break }
            guard turn.phonetic.isEmpty else { continue }
            let thaiCandidate: String
            if turn.targetLang == .th {
                thaiCandidate = turn.translatedText
            } else if turn.sourceLang == .th {
                thaiCandidate = turn.originalText
            } else {
                continue
            }
            guard !thaiCandidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            pendingPhoneticEnrichments.append(
                PendingPhoneticEnrichment(
                    turnId: turn.id,
                    thaiText: thaiCandidate,
                    partnerLanguage: settings.partnerLanguage,
                    expectedOriginalText: turn.originalText,
                    expectedTranslatedText: turn.translatedText
                )
            )
            queued += 1
        }
        if !pendingPhoneticEnrichments.isEmpty {
            startNextPhoneticEnrichIfNeeded()
        }
    }

    private func startNextPhoneticEnrichIfNeeded() {
        guard activePhoneticEnrichTask == nil, !pendingPhoneticEnrichments.isEmpty else { return }
        let item = pendingPhoneticEnrichments.removeFirst()
        let generation = phoneticEnrichGeneration
        activePhoneticEnrichTurnId = item.turnId
        activePhoneticEnrichTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let phonetic = await self.api.enrichThaiPhonetics(
                thaiText: item.thaiText,
                partnerLanguage: item.partnerLanguage
            )
            // A language switch or refresh superseded this task: leave the new queue/task intact.
            guard generation == self.phoneticEnrichGeneration else { return }
            if !Task.isCancelled,
               self.settings.partnerLanguage == item.partnerLanguage,
               !phonetic.isEmpty,
               let idx = self.turns.firstIndex(where: { $0.id == item.turnId }),
               self.turns[idx].originalText == item.expectedOriginalText,
               self.turns[idx].translatedText == item.expectedTranslatedText,
               self.turns[idx].phonetic.isEmpty {
                // Do not let an in-flight phonetic enrichment overwrite a newer user correction/edit.
                self.turns[idx].phonetic = phonetic
                self.turnsRevision &+= 1
                self.persistence.saveTurns(self.turns)
                if self.sessionConnection.isAutoLiveActive {
                    // Late phonetic enrichment must never force an immediate ActivityKit /
                    // WidgetKit bypass; let the update gate coalesce it after the turn-complete
                    // flush (in-app UI still refreshes instantly via turnsRevision).
                    self.syncCarPlaySurfacesHook(false)
                } else {
                    self.syncCarPlayAppBridgeHook()
                }
            }
            self.activePhoneticEnrichTask = nil
            self.activePhoneticEnrichTurnId = nil
            self.startNextPhoneticEnrichIfNeeded()
        }
    }

    // MARK: - Text Translation, Corrections & Back-Translation

    func cancelPendingTextWork() {
        textWorkGeneration &+= 1
    }

    @discardableResult
    public func sendTextTurn(text: String, speaker: LanguageCode) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        guard !isSendingText else { return false }

        let target = targetLanguage(for: speaker)
        let expectedTextGen = textWorkGeneration
        isSendingText = true
        errorMessage = nil
        defer { isSendingText = false }

        let wantsOfflineTranslation = settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)
        if wantsOfflineTranslation {
            if settings.partnerLanguage == .et
                || !OfflineTranslationService.supportsPair(source: speaker, target: target) {
                errorMessage = offlineEnThOnlyMessage
                return false
            }
            guard let offlineService else {
                errorMessage = "Offline translation is unavailable on this device."
                return false
            }
            do {
                let translated = try await offlineService.translateText(trimmed, sourceLang: speaker, targetLang: target)
                guard expectedTextGen == textWorkGeneration else { return false }
                guard passesGuardrail(sourceText: trimmed, translation: translated, targetLang: target) else {
                    errorMessage = guardrailErrorMessage
                    return false
                }
                let turn = ConversationTurn(
                    speaker: speaker,
                    sourceLang: speaker,
                    targetLang: target,
                    originalText: trimmed,
                    translatedText: translated,
                    phonetic: "",
                    alternatives: [],
                    tone: settings.defaultTone
                )
                appendTurn(turn)
                haptics?.play(.translationReceived)
                toastCenter?.show(.init(id: "offline-tx", message: "Translated offline (EN↔TH on-device)", tone: .info, placement: .top))
                if settings.autoPlayAudio && !translated.isEmpty {
                    await replayTurn(turn, slow: false)
                }
                return true
            } catch is CancellationError {
                return false
            } catch {
                errorMessage = error.localizedDescription
                return false
            }
        }

        do {
            let gender = speaker == .th ? settings.thSpeakerGender : settings.enSpeakerGender
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: trimmed,
                    sourceLang: speaker,
                    targetLang: target,
                    partnerLanguage: settings.partnerLanguage,
                    tone: settings.defaultTone,
                    speakerGender: gender,
                    contextHistory: recentContextMessages(limit: 8),
                    speakerMemory: speakerMemory,
                    proMode: settings.liveModel == .gemini4Helium || settings.liveModel == .gemini4Neon,
                    partnerProfile: settings.partnerProfile
                )
            )

            guard expectedTextGen == textWorkGeneration else { return false }
            if res.isNoop { return false }
            let resolvedSource = res.detectedSourceLang ?? speaker
            let resolvedTarget = res.targetLang ?? target
            var verifiedTranslation = res.translation
            if !passesGuardrail(sourceText: trimmed, translation: verifiedTranslation, targetLang: resolvedTarget) {
                let offlineFallbackAllowed = settings.offlineFallbackEnabled
                    && settings.partnerLanguage != .et
                    && OfflineTranslationService.supportsPair(source: resolvedSource, target: resolvedTarget)
                if offlineFallbackAllowed,
                   let offlineService,
                   let fallback = try? await offlineService.translateText(trimmed, sourceLang: resolvedSource, targetLang: resolvedTarget),
                   expectedTextGen == textWorkGeneration,
                   passesGuardrail(sourceText: trimmed, translation: fallback, targetLang: resolvedTarget) {
                    verifiedTranslation = fallback
                } else {
                    if expectedTextGen != textWorkGeneration { return false }
                    let offlineBlockedByEstonian = settings.offlineFallbackEnabled
                        && (settings.partnerLanguage == .et
                            || !OfflineTranslationService.supportsPair(source: resolvedSource, target: resolvedTarget))
                    errorMessage = offlineBlockedByEstonian ? offlineEnThOnlyMessage : guardrailErrorMessage
                    return false
                }
            }
            let turn = ConversationTurn(
                speaker: resolvedSource,
                sourceLang: resolvedSource,
                targetLang: resolvedTarget,
                originalText: trimmed,
                translatedText: verifiedTranslation,
                phonetic: res.phonetic,
                alternatives: res.alternatives,
                tone: settings.defaultTone
            )
            appendTurn(turn)
            if res.phonetic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                enqueueBackgroundPhoneticEnrich(for: turn)
            }

            if sessionConnection.isAutoLiveActive {
                ws.send(.contextSeed(recentContextMessages(limit: 6)))
            }
            if settings.autoPlayAudio && !verifiedTranslation.isEmpty {
                await replayTurn(turn, slow: false)
            }
            return true
        } catch is CancellationError {
            return false
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func correctTurn(turnId: String, correctedOriginal: String) async -> Bool {
        let clean = correctedOriginal.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty,
              let initialIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }

        let oldTurn = turns[initialIdx]
        if oldTurn.originalText.trimmingCharacters(in: .whitespacesAndNewlines) == clean { return true }

        if settings.liveModel == .appleOffline {
            guard settings.partnerLanguage != .et,
                  let offlineService,
                  OfflineTranslationService.supportsPair(source: oldTurn.sourceLang, target: oldTurn.targetLang) else {
                errorMessage = offlineEnThOnlyMessage
                return false
            }
            do {
                let translated = try await offlineService.translateText(
                    clean,
                    sourceLang: oldTurn.sourceLang,
                    targetLang: oldTurn.targetLang
                )
                guard passesGuardrail(sourceText: clean, translation: translated, targetLang: oldTurn.targetLang) else {
                    errorMessage = guardrailErrorMessage
                    return false
                }
                guard let updatedIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }
                turns[updatedIdx].originalText = clean
                turns[updatedIdx].translatedText = translated
                turns[updatedIdx].phonetic = ""
                turns[updatedIdx].alternatives = []
                turns[updatedIdx].uncertainSpans = nil
                turns[updatedIdx].backTranslation = nil
                backTranslationGeneration &+= 1
                if checkingMeaningTurnId == turnId { checkingMeaningTurnId = nil }
                turnsRevision &+= 1
                persistence.saveTurns(turns)
                recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
                return true
            } catch {
                errorMessage = error.localizedDescription
                return false
            }
        }

        do {
            let gender = oldTurn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: clean,
                    sourceLang: oldTurn.sourceLang,
                    targetLang: oldTurn.targetLang,
                    partnerLanguage: settings.partnerLanguage,
                    tone: oldTurn.tone,
                    speakerGender: gender,
                    contextHistory: recentContextMessages(limit: 8),
                    speakerMemory: speakerMemory,
                    proMode: true,
                    partnerProfile: settings.partnerProfile
                )
            )
            if res.isNoop { return false }
            guard passesGuardrail(sourceText: clean, translation: res.translation, targetLang: oldTurn.targetLang) else {
                errorMessage = guardrailErrorMessage
                return false
            }
            // Re-lookup turn index AFTER await to prevent out-of-bounds crash if turns were cleared/evicted.
            guard let updatedIdx = turns.firstIndex(where: { $0.id == turnId }) else { return false }
            turns[updatedIdx].originalText = clean
            turns[updatedIdx].translatedText = res.translation
            turns[updatedIdx].phonetic = res.phonetic
            turns[updatedIdx].alternatives = res.alternatives
            turns[updatedIdx].uncertainSpans = nil
            turns[updatedIdx].backTranslation = nil
            backTranslationGeneration &+= 1
            if checkingMeaningTurnId == turnId { checkingMeaningTurnId = nil }
            turnsRevision &+= 1
            persistence.saveTurns(turns)
            if res.phonetic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ensurePhoneticEnrichment(for: turns[updatedIdx])
            }

            recordLearnedCorrection(heard: oldTurn.originalText, meant: clean, lang: oldTurn.sourceLang)
            return true
        } catch is CancellationError {
            return false
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = error.localizedDescription
            return false
        }
    }

    private func recordLearnedCorrection(heard: String, meant: String, lang: LanguageCode) {
        learnedCorrectionHook(heard, meant, lang)
    }

    /// One-tap back-translation ("Check Meaning") using Apple's on-device
    /// TranslationSession first and schema-locked Gemini 3.5 Flash-Lite fallback.
    public func backTranslateTurn(_ turn: ConversationTurn) async -> String? {
        let text = turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let targetSource = turn.sourceLang
        let fromLang = turn.targetLang
        guard fromLang != targetSource else { return nil }
        guard !isBackTranslationInFlight else { return nil }
        isBackTranslationInFlight = true
        defer { isBackTranslationInFlight = false }
        let expectedGeneration = backTranslationGeneration
        let expectedOriginal = turn.originalText
        let expectedTranslated = turn.translatedText
        let expectedPartnerLanguage = settings.partnerLanguage
        checkingMeaningTurnId = turn.id
        defer {
            if checkingMeaningTurnId == turn.id { checkingMeaningTurnId = nil }
        }

        if settings.liveModel == .appleOffline && settings.partnerLanguage == .et {
            errorMessage = offlineEnThOnlyMessage
            return nil
        }
        if let offlineService,
           OfflineTranslationService.supportsPair(source: fromLang, target: targetSource) {
            if let verified = try? await offlineService.backTranslate(text, from: fromLang, to: targetSource),
               !verified.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               passesGuardrail(sourceText: text, translation: verified, targetLang: targetSource) {
                let applied = updateBackTranslation(
                    turnId: turn.id,
                    value: verified,
                    expectedGeneration: expectedGeneration,
                    expectedOriginalText: expectedOriginal,
                    expectedTranslatedText: expectedTranslated,
                    expectedPartnerLanguage: expectedPartnerLanguage
                )
                return applied ? verified : nil
            }
        }
        if settings.liveModel == .appleOffline {
            if !OfflineTranslationService.supportsPair(source: fromLang, target: targetSource) {
                errorMessage = offlineEnThOnlyMessage
            }
            // Never silently stream text to cloud models when Apple Offline is selected.
            return nil
        }

        do {
            let res = try await api.translateText(
                TranslateRequestDTO(
                    text: text,
                    sourceLang: fromLang,
                    targetLang: targetSource,
                    partnerLanguage: settings.partnerLanguage,
                    tone: turn.tone,
                    speakerGender: turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender,
                    contextHistory: recentContextMessages(limit: 3),
                    speakerMemory: speakerMemory,
                    proMode: false,
                    partnerProfile: settings.partnerProfile
                )
            )
            if res.isNoop { return nil }
            let clean = res.translation.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty,
                  passesGuardrail(sourceText: text, translation: clean, targetLang: targetSource) else {
                return nil
            }
            let applied = updateBackTranslation(
                turnId: turn.id,
                value: clean,
                expectedGeneration: expectedGeneration,
                expectedOriginalText: expectedOriginal,
                expectedTranslatedText: expectedTranslated,
                expectedPartnerLanguage: expectedPartnerLanguage
            )
            return applied ? clean : nil
        } catch {
            noteUnauthorizedIfNeeded(error)
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Replay & TTS Cache

    private func activeSavedVoiceId(for sourceLang: LanguageCode) -> String? {
        let current = settings
        guard current.voiceCloningEnabled else { return nil }
        let raw: String?
        if sourceLang == .th {
            raw = current.useSavedThVoice ? current.savedThVoiceId : nil
        } else {
            raw = current.useSavedEnVoice ? current.savedEnVoiceId : nil
        }
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    private func ttsCacheKey(
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        tone: ToneRegister,
        voiceGender: SpeakerGender,
        text: String,
        voiceId: String? = nil
    ) -> String {
        let current = settings
        let voiceState = "vm:\(current.voiceAutoMatch ? 1 : 0)|vc:\(current.voiceCloningEnabled ? 1 : 0)|v:\(voiceId ?? "none")"
        return "\(sourceLang.rawValue)|\(targetLang.rawValue)|\(tone.rawValue)|\(voiceGender.rawValue)|\(text)|\(voiceState)"
    }

    public func replayTurn(_ turn: ConversationTurn, slow: Bool) async {
        let text = turn.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if settings.liveModel == .appleOffline, offlineService == nil {
            errorMessage = "Apple On-Device Offline voice is unavailable on this device."
            return
        }

        let diarizedGender = turn.speakerId.flatMap { speakerId in
            gatheringSpeakers.first(where: { $0.speakerId == speakerId })?.gender
        }
        let voiceGender = diarizedGender
            ?? (turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender)
        // Saved cloned voices apply to Face-to-Face turns only; diarized Gathering guests
        // keep their per-speaker presets and must never inherit the 1:1 saved voice.
        let savedVoiceId = turn.speakerId == nil ? activeSavedVoiceId(for: turn.sourceLang) : nil
        let cacheKey = ttsCacheKey(
            sourceLang: turn.sourceLang,
            targetLang: turn.targetLang,
            tone: turn.tone,
            voiceGender: voiceGender,
            text: text,
            voiceId: savedVoiceId
        )
        replayGeneration &+= 1
        let expectedReplayGen = replayGeneration
        replayingTurnId = turn.id
        replayingSlow = slow

        let bus = resolveDualRouteBusHook(turn.targetLang)

        if let cachedNorm = fetchTtsCache(key: cacheKey) {
            playReplayData(cachedNorm, turnId: turn.id, playbackRate: slow ? 0.72 : 1.0, bus: bus)
            return
        }

        if let offlineService,
           (settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)) {
            markStandalonePlaybackHook()
            audioRoute.ensureActive(profile: sessionConnection.desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
            offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.replayingTurnId == turn.id, self.replayGeneration == expectedReplayGen else { return }
                    self.replayingTurnId = nil
                    self.maybeDeactivateAfterTrailingPlaybackHook()
                }
            }
            return
        }

        do {
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: text,
                    targetLang: turn.targetLang,
                    tone: turn.tone,
                    voiceGender: voiceGender,
                    slow: false,
                    sourceLang: (settings.voiceAutoMatch || settings.voiceCloningEnabled) ? turn.sourceLang : nil,
                    voiceId: savedVoiceId,
                    voiceAutoMatch: settings.voiceAutoMatch
                )
            )
            storeTtsCache(key: cacheKey, data: wav)
            guard replayingTurnId == turn.id, replayGeneration == expectedReplayGen else { return }
            playReplayData(wav, turnId: turn.id, playbackRate: slow ? 0.72 : 1.0, bus: bus)
        } catch is CancellationError {
            if replayingTurnId == turn.id && replayGeneration == expectedReplayGen {
                replayingTurnId = nil
            }
        } catch {
            noteUnauthorizedIfNeeded(error)
            guard replayingTurnId == turn.id, replayGeneration == expectedReplayGen else { return }
            if settings.offlineFallbackEnabled, let offlineService {
                markStandalonePlaybackHook()
                audioRoute.ensureActive(profile: sessionConnection.desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
                offlineService.speak(text, language: turn.targetLang, slow: slow) { [weak self] in
                    Task { @MainActor [weak self] in
                        guard let self, self.replayingTurnId == turn.id, self.replayGeneration == expectedReplayGen else { return }
                        self.replayingTurnId = nil
                        self.maybeDeactivateAfterTrailingPlaybackHook()
                    }
                }
                return
            }
            replayingTurnId = nil
            errorMessage = error.localizedDescription
        }
    }

    public func speakAlternativeText(_ text: String, targetLang: LanguageCode) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        if settings.liveModel == .appleOffline, offlineService == nil {
            errorMessage = "Apple On-Device Offline voice is unavailable on this device."
            return
        }
        let voiceGender = targetLang == .th ? settings.enSpeakerGender : settings.thSpeakerGender
        let sourceLang: LanguageCode = targetLang == .th
            ? (settings.partnerLanguage == .et ? .et : .en)
            : .th
        let savedVoiceId = activeSavedVoiceId(for: sourceLang)
        let cacheKey = ttsCacheKey(
            sourceLang: sourceLang,
            targetLang: targetLang,
            tone: settings.defaultTone,
            voiceGender: voiceGender,
            text: trimmed,
            voiceId: savedVoiceId
        )
        let tokenId = "alt-\(trimmed.hashValue)"
        replayGeneration &+= 1
        let expectedReplayGen = replayGeneration
        replayingTurnId = tokenId
        replayingSlow = false

        let bus = resolveDualRouteBusHook(targetLang)
        if let cached = fetchTtsCache(key: cacheKey) {
            playReplayData(cached, turnId: tokenId, bus: bus)
            return
        }

        if let offlineService,
           (settings.liveModel == .appleOffline
            || (networkMonitor?.isOnline == false && settings.offlineFallbackEnabled)) {
            markStandalonePlaybackHook()
            audioRoute.ensureActive(profile: sessionConnection.desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
            offlineService.speak(trimmed, language: targetLang, slow: false) { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, self.replayingTurnId == tokenId, self.replayGeneration == expectedReplayGen else { return }
                    self.replayingTurnId = nil
                    self.maybeDeactivateAfterTrailingPlaybackHook()
                }
            }
            return
        }

        do {
            let wav = try await api.fetchTTS(
                TTSRequestDTO(
                    text: trimmed,
                    targetLang: targetLang,
                    tone: settings.defaultTone,
                    voiceGender: voiceGender,
                    slow: false,
                    sourceLang: (settings.voiceAutoMatch || settings.voiceCloningEnabled) ? sourceLang : nil,
                    voiceId: savedVoiceId,
                    voiceAutoMatch: settings.voiceAutoMatch
                )
            )
            storeTtsCache(key: cacheKey, data: wav)
            guard replayingTurnId == tokenId, replayGeneration == expectedReplayGen else { return }
            playReplayData(wav, turnId: tokenId, bus: bus)
        } catch is CancellationError {
            if replayingTurnId == tokenId && replayGeneration == expectedReplayGen {
                replayingTurnId = nil
            }
        } catch {
            noteUnauthorizedIfNeeded(error)
            guard replayingTurnId == tokenId, replayGeneration == expectedReplayGen else { return }
            if settings.offlineFallbackEnabled, let offlineService {
                markStandalonePlaybackHook()
                audioRoute.ensureActive(profile: sessionConnection.desiredCaptureProfile, intent: audioRoute.activeCaptureIntent)
                offlineService.speak(trimmed, language: targetLang, slow: false) { [weak self] in
                    Task { @MainActor [weak self] in
                        guard let self, self.replayingTurnId == tokenId, self.replayGeneration == expectedReplayGen else { return }
                        self.replayingTurnId = nil
                        self.maybeDeactivateAfterTrailingPlaybackHook()
                    }
                }
                return
            }
            replayingTurnId = nil
            errorMessage = error.localizedDescription
        }
    }

    public func stopReplay() {
        replayGeneration &+= 1
        audioEngine.stopReplay()
        offlineService?.stopSpeaking()
        replayingTurnId = nil
        maybeDeactivateAfterTrailingPlaybackHook()
    }

    @discardableResult
    func playManualFallbackAudio(data: Data, turn: ConversationTurn, translatedText: String) -> Bool {
        let voiceGender = turn.sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
        let savedVoiceId = turn.speakerId == nil ? activeSavedVoiceId(for: turn.sourceLang) : nil
        let key = ttsCacheKey(
            sourceLang: turn.sourceLang,
            targetLang: turn.targetLang,
            tone: settings.defaultTone,
            voiceGender: voiceGender,
            text: translatedText,
            voiceId: savedVoiceId
        )
        storeTtsCache(key: key, data: data)
        replayGeneration &+= 1
        replayingTurnId = turn.id
        replayingSlow = false
        playReplayData(data, turnId: turn.id, bus: resolveDualRouteBusHook(turn.targetLang))
        return true
    }

    func cacheCapturedTurnAudio(
        pcm: Data,
        sourceLang: LanguageCode,
        targetLang: LanguageCode,
        translatedText: String
    ) {
        let wav = PCMCodec.wrapRawPCM16AsWavData(pcm: pcm, sampleRate: 24_000)
        let voiceGender = sourceLang == .th ? settings.thSpeakerGender : settings.enSpeakerGender
        let key = ttsCacheKey(
            sourceLang: sourceLang,
            targetLang: targetLang,
            tone: settings.defaultTone,
            voiceGender: voiceGender,
            text: translatedText,
            voiceId: activeSavedVoiceId(for: sourceLang)
        )
        storeTtsCache(key: key, data: wav)
    }

    private func playReplayData(
        _ data: Data,
        turnId: String,
        playbackRate: Float = 1.0,
        bus: AudioOutputBus = .defaultBus
    ) {
        markStandalonePlaybackHook()
        audioRoute.ensureActive(profile: sessionConnection.desiredCaptureProfile, intent: .tabletopFarField)
        audioEngine.playWavData(data, playbackRate: playbackRate, bus: bus) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.replayingTurnId == turnId {
                    self.replayingTurnId = nil
                }
                self.maybeDeactivateAfterTrailingPlaybackHook()
            }
        }
    }

    private func fetchTtsCache(key: String) -> Data? {
        guard let data = ttsCache[key] else { return nil }
        // True LRU: move recently hit entry to the tail so it isn't evicted prematurely.
        if let idx = ttsCacheOrder.firstIndex(of: key) {
            ttsCacheOrder.remove(at: idx)
            ttsCacheOrder.append(key)
        }
        return data
    }

    private func storeTtsCache(key: String, data: Data) {
        if let previous = ttsCache[key] {
            ttsCacheBytes = max(0, ttsCacheBytes - previous.count)
        }
        if let idx = ttsCacheOrder.firstIndex(of: key) {
            ttsCacheOrder.remove(at: idx)
        }
        ttsCacheOrder.append(key)
        ttsCache[key] = data
        ttsCacheBytes += data.count
        while ttsCacheOrder.count > 24 || (ttsCacheBytes > Self.maxTtsCacheBytes && !ttsCacheOrder.isEmpty) {
            let evicted = ttsCacheOrder.removeFirst()
            if let removed = ttsCache.removeValue(forKey: evicted) {
                ttsCacheBytes = max(0, ttsCacheBytes - removed.count)
            }
        }
    }

    private func clearTtsCache() {
        ttsCache.removeAll(keepingCapacity: false)
        ttsCacheOrder.removeAll(keepingCapacity: false)
        ttsCacheBytes = 0
    }

    public func trimCachesForMemoryPressure() {
        clearTtsCache()
    }

    // MARK: - Manual Recording Timer

    func startRecordingTimer() {
        stopRecordingTimer()
        recordingTimerTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { return }
                if self.sessionConnection.liveMode == "manual" && self.sessionConnection.liveState == .speaking {
                    self.recordingElapsedSeconds += 1
                    if self.recordingElapsedSeconds >= 60 {
                        self.finishManualTurnHook()
                        return
                    }
                } else {
                    return
                }
            }
        }
    }

    func stopRecordingTimer() {
        recordingTimerTask?.cancel()
        recordingTimerTask = nil
    }
}
