import Foundation
import Testing
@testable import KhuuCore

@Suite("Wire serialization property and golden fixtures")
struct WireSerializationPropertyTests {
    private static let roundTripSeed: UInt64 = 0x5749_5245_0000_0001
    private static let requestSeed: UInt64 = 0x5749_5245_0000_0002
    private static let defensiveSeed: UInt64 = 0x5749_5245_0000_0003
    private static let clientSeed: UInt64 = 0x5749_5245_0000_0004
    private static let serverSeed: UInt64 = 0x5749_5245_0000_0005

    private static let healthCodes: [LiveHealthEventCode] = [
        .aecOff, .echoLeak, .narrowbandBt, .micClipping, .micLow, .speakingFast,
        .asrStall, .rtfShedding, .queueBusy, .modelFallback, .ttsFallback,
        .entityMismatch, .guardrailReject,
    ]

    // MARK: - Shared generators / assertions

    static func jsonObject<T: Encodable>(_ value: T) throws -> Any {
        let data = try JSONEncoder().encode(value)
        return try JSONSerialization.jsonObject(with: data)
    }

    private static func sortedKeyEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }

    private static func verifyEquatable<T: Codable & Equatable>(
        _ value: T,
        label: String,
        seed: UInt64,
        step: Int
    ) -> String? {
        do {
            let encoder = sortedKeyEncoder()
            let data = try encoder.encode(value)
            let decoded = try JSONDecoder().decode(T.self, from: data)
            if decoded != value {
                return PropCheck.message(
                    seed: seed,
                    step: step,
                    "\(label) round-trip mismatch original=\(PropGen.preview(value)) decoded=\(PropGen.preview(decoded))"
                )
            }
            let data2 = try encoder.encode(decoded)
            if data2 != data {
                return PropCheck.message(
                    seed: seed,
                    step: step,
                    "\(label) encoding not idempotent"
                )
            }
            return nil
        } catch {
            return PropCheck.message(seed: seed, step: step, "\(label) threw \(error)")
        }
    }

    private static func verifyEncodeStable<T: Codable>(
        _ value: T,
        label: String,
        seed: UInt64,
        step: Int
    ) -> String? {
        do {
            let encoder = sortedKeyEncoder()
            let data = try encoder.encode(value)
            let decoded = try JSONDecoder().decode(T.self, from: data)
            let data2 = try encoder.encode(decoded)
            if data2 != data {
                return PropCheck.message(
                    seed: seed,
                    step: step,
                    "\(label) encode/decode is not stable first=\(String(decoding: data, as: UTF8.self)) second=\(String(decoding: data2, as: UTF8.self))"
                )
            }
            return nil
        } catch {
            return PropCheck.message(seed: seed, step: step, "\(label) threw \(error)")
        }
    }

    static func randomNonEmptyASCII(_ rng: inout SeededPRNG, maxLength: Int = 12) -> String {
        for _ in 0..<4 {
            let value = PropGen.randomASCII(&rng, maxLength: maxLength)
            if !value.isEmpty { return value }
        }
        return "id"
    }

    private static func randomOptionalLang(_ rng: inout SeededPRNG) -> LanguageCode? {
        guard rng.bool() else { return nil }
        return rng.pick(LanguageCode.allCases)
    }

    private static func randomSpan(_ rng: inout SeededPRNG) -> UncertainSpan {
        UncertainSpan(
            start: rng.int(in: -10...200),
            end: rng.int(in: -10...200),
            text: PropGen.randomText(&rng, maxTokens: 4),
            confidence: rng.double(in: 0...1),
            isEntityOrNumber: rng.chance(1, outOf: 3) ? rng.bool() : nil
        )
    }

    private static func randomPartnerProfile(_ rng: inout SeededPRNG) -> PartnerProfile {
        var glossary: [String: String] = [:]
        for index in 0..<rng.nextInt(4) {
            glossary[PropGen.randomNonEmptyText(&rng, maxTokens: 2) + "\(index)"] = PropGen.randomText(&rng, maxTokens: 2)
        }
        return PartnerProfile(
            politeParticle: rng.pick(ThaiPoliteParticle.allCases),
            register: rng.pick(ThaiSpeechRegister.allCases),
            customGlossary: glossary,
            relationshipPreset: rng.bool() ? rng.pick(RelationshipPreset.allCases) : nil
        )
    }

    private static func randomUserSettings(_ rng: inout SeededPRNG) -> UserSettings {
        var settings = UserSettings()
        settings.partnerLanguage = rng.pick(PartnerLanguage.allCases)
        settings.enSpeakerName = PropGen.randomText(&rng, maxTokens: 4)
        settings.thSpeakerName = PropGen.randomText(&rng, maxTokens: 4)
        settings.enSpeakerGender = rng.pick(SpeakerGender.allCases)
        settings.thSpeakerGender = rng.pick(SpeakerGender.allCases)
        settings.defaultTone = rng.pick(ToneRegister.allCases)
        settings.autoPlayAudio = rng.bool()
        settings.showPhonetics = rng.bool()
        settings.appearance = rng.pick(AppearancePref.allCases)
        // gemini4Live is a migration-only alias canonicalized to geminiLive1 on decode.
        settings.liveModel = rng.pick(LiveModelId.allCases.filter { $0 != .gemini4Live })
        settings.liveTts = rng.pick(LiveTtsBackend.allCases)
        settings.liveStt = rng.pick(LiveSttBackend.allCases)
        settings.scenePreset = rng.pick(LiveScenePreset.allCases)
        settings.sessionGlossary = PropGen.randomText(&rng, maxTokens: 3)
        settings.pausePacing = rng.pick(LivePausePacing.allCases)
        settings.gatheringMode = rng.bool()
        settings.voiceAutoMatch = rng.bool()
        settings.voiceCloningEnabled = rng.bool()
        settings.dualRouteOutputPolicy = rng.pick(DualRouteOutputPolicy.allCases)
        settings.dualRouteWearer = rng.pick(DualRouteEarbudWearer.allCases)
        settings.hapticsEnabled = rng.bool()
        settings.offlineFallbackEnabled = rng.bool()
        settings.autoCarAudioProfile = rng.bool()
        settings.carPlayLiveActivityEnabled = rng.bool()
        settings.keepScreenAwake = rng.bool()
        settings.partnerProfile = randomPartnerProfile(&rng)
        settings.savedEnVoiceId = PropGen.randomOptionalString(&rng, maxTokens: 3)
        settings.savedThVoiceId = PropGen.randomOptionalString(&rng, maxTokens: 3)
        settings.useSavedEnVoice = rng.bool()
        settings.useSavedThVoice = rng.bool()
        return settings
    }

    private static func randomConversationTurn(_ rng: inout SeededPRNG) -> ConversationTurn {
        let spans: [UncertainSpan]? = rng.chance(1, outOf: 2) ? (0..<rng.nextInt(3)).map { _ in randomSpan(&rng) } : nil
        let statuses: [GatheringSpeakerVoiceStatus] = [.preset, .cloning, .cloned, .failed]
        return ConversationTurn(
            id: randomNonEmptyASCII(&rng),
            speaker: rng.pick(LanguageCode.allCases),
            sourceLang: rng.pick(LanguageCode.allCases),
            targetLang: rng.pick(LanguageCode.allCases),
            originalText: PropGen.randomText(&rng, maxTokens: 4),
            translatedText: PropGen.randomText(&rng, maxTokens: 4),
            phonetic: PropGen.randomText(&rng, maxTokens: 3),
            alternatives: (0..<rng.nextInt(4)).map { _ in PropGen.randomText(&rng, maxTokens: 2) },
            tone: rng.pick(ToneRegister.allCases),
            timestamp: PropGen.randomTimestamp(&rng),
            uncertainSpans: spans,
            avgConfidence: rng.bool() ? rng.double(in: 0...1) : nil,
            speakerId: PropGen.randomOptionalString(&rng, maxTokens: 2),
            speakerLabel: PropGen.randomOptionalString(&rng, maxTokens: 2),
            speakerColorIndex: rng.bool() ? rng.int(in: -1...8) : nil,
            speakerVoiceStatus: rng.bool() ? rng.pick(statuses) : nil,
            isGatheringTurn: rng.bool() ? rng.bool() : nil,
            turnSeq: rng.bool() ? rng.int(in: 0...10_000) : nil,
            segmentId: PropGen.randomOptionalString(&rng, maxTokens: 2),
            backTranslation: PropGen.randomOptionalString(&rng, maxTokens: 3)
        )
    }

    private static func randomGatheringProfile(_ rng: inout SeededPRNG) -> GatheringSpeakerProfile {
        let statuses: [GatheringSpeakerVoiceStatus] = [.preset, .cloning, .cloned, .failed]
        return GatheringSpeakerProfile(
            speakerId: PropGen.randomNonEmptyText(&rng, maxTokens: 2),
            label: PropGen.randomText(&rng, maxTokens: 3),
            customName: PropGen.randomOptionalString(&rng, maxTokens: 2),
            gender: rng.pick(SpeakerGender.allCases),
            estimatedPitchHz: rng.bool() ? rng.double(in: 75...340) : nil,
            geminiVoiceName: rng.pick(GatheringVoices.geminiNeutral),
            sonioxVoiceName: rng.pick(GatheringVoices.sonioxNeutral),
            clonedVoiceId: PropGen.randomOptionalString(&rng, maxTokens: 2),
            voiceStatus: rng.pick(statuses),
            colorIndex: rng.int(in: 0...5),
            speechDurationMs: rng.double(in: 0...60_000)
        )
    }

    static func randomWalkieRoom(_ rng: inout SeededPRNG) -> WalkieRoom {
        WalkieRoom(
            roomCode: PropGen.randomRoomCode(&rng),
            name: PropGen.randomText(&rng, maxTokens: 3),
            creatorUid: randomNonEmptyASCII(&rng, maxLength: 8),
            partnerUid: PropGen.randomASCII(&rng, maxLength: 8),
            creatorDeviceId: PropGen.randomOptionalString(&rng, maxTokens: 2),
            partnerDeviceId: PropGen.randomOptionalString(&rng, maxTokens: 2),
            memberCount: rng.int(in: 0...4),
            tone: rng.pick(ToneRegister.allCases),
            partnerLanguage: rng.pick(PartnerLanguage.allCases),
            lastMessagePreview: PropGen.randomText(&rng, maxTokens: 3),
            lastMessageSenderUid: PropGen.randomASCII(&rng, maxLength: 8),
            createdAtMs: PropGen.randomTimestamp(&rng),
            updatedAtMs: PropGen.randomTimestamp(&rng)
        )
    }

    static func randomWalkieMember(_ rng: inout SeededPRNG) -> WalkieRoomMember {
        let statuses: [WalkieMemberStatus] = [.online, .speaking, .translating, .offline]
        return WalkieRoomMember(
            slot: rng.pick([.creator, .partner]),
            uid: randomNonEmptyASCII(&rng, maxLength: 8),
            deviceId: PropGen.randomASCII(&rng, maxLength: 8),
            displayName: PropGen.randomText(&rng, maxTokens: 3),
            lang: rng.pick(LanguageCode.allCases),
            uiLocale: rng.pick(LanguageCode.allCases),
            gender: rng.pick(SpeakerGender.allCases),
            status: rng.pick(statuses),
            voiceAutoPlay: rng.bool(),
            pushEnabled: rng.bool(),
            pushEndpoint: PropGen.randomText(&rng, maxTokens: 3),
            pushP256dh: PropGen.randomText(&rng, maxTokens: 3),
            pushAuth: PropGen.randomText(&rng, maxTokens: 3),
            lastSeenAtMs: PropGen.randomTimestamp(&rng),
            updatedAtMs: PropGen.randomTimestamp(&rng)
        )
    }

    static func randomWalkieMessage(_ rng: inout SeededPRNG) -> WalkieMessage {
        WalkieMessage(
            id: randomNonEmptyASCII(&rng),
            senderUid: PropGen.randomASCII(&rng, maxLength: 8),
            senderSlot: rng.pick([.creator, .partner]),
            senderName: PropGen.randomText(&rng, maxTokens: 3),
            roomCreatorUid: PropGen.randomASCII(&rng, maxLength: 8),
            roomPartnerUid: PropGen.randomASCII(&rng, maxLength: 8),
            allowedUids: (0..<rng.nextInt(4)).map { _ in PropGen.randomASCII(&rng, maxLength: 6) },
            sourceLang: rng.pick(LanguageCode.allCases),
            targetLang: rng.pick(LanguageCode.allCases),
            originalText: PropGen.randomText(&rng, maxTokens: 3),
            translatedText: PropGen.randomText(&rng, maxTokens: 3),
            phonetic: PropGen.randomText(&rng, maxTokens: 2),
            tone: rng.pick(ToneRegister.allCases),
            inputMode: rng.pick(["text", "voice", "auto", "weird"]),
            clientCreatedAtMs: PropGen.randomTimestamp(&rng)
        )
    }

    private static func randomTelemetry(_ rng: inout SeededPRNG) -> LiveTurnTelemetry {
        var telemetry = LiveTurnTelemetry()
        telemetry.turnId = rng.bool() ? rng.int(in: 0...100) : nil
        telemetry.sttBackend = PropGen.randomOptionalString(&rng, maxTokens: 2)
        telemetry.sttRegion = PropGen.randomOptionalString(&rng, maxTokens: 2)
        telemetry.sttLagMs = rng.bool() ? rng.double(in: 0...2000) : nil
        telemetry.sttProcLagMs = rng.bool() ? rng.double(in: 0...2000) : nil
        telemetry.sttFinalLagMs = rng.bool() ? rng.double(in: 0...2000) : nil
        telemetry.turnDurationMs = rng.bool() ? rng.double(in: 0...5000) : nil
        telemetry.rawAvgConfidence = rng.bool() ? rng.double(in: 0...1) : nil
        telemetry.calibratedConfidence = rng.bool() ? rng.double(in: 0...1) : nil
        telemetry.mtModel = PropGen.randomOptionalString(&rng, maxTokens: 2)
        telemetry.mtUsedFallback = rng.bool() ? rng.bool() : nil
        telemetry.mtTtftMs = rng.bool() ? rng.double(in: 0...1000) : nil
        telemetry.mtDurationMs = rng.bool() ? rng.double(in: 0...3000) : nil
        telemetry.ttsFirstAudioMs = rng.bool() ? rng.double(in: 0...1000) : nil
        telemetry.e2eMs = rng.bool() ? rng.double(in: 0...8000) : nil
        telemetry.rtf = rng.bool() ? rng.double(in: 0...2) : nil
        telemetry.rollingMedianRtf = rng.bool() ? rng.double(in: 0...2) : nil
        telemetry.shedLoad = rng.bool() ? rng.bool() : nil
        telemetry.queueDepth = rng.bool() ? rng.int(in: 0...20) : nil
        telemetry.dropReason = PropGen.randomOptionalString(&rng, maxTokens: 2)
        telemetry.guardrailRejectCount = rng.bool() ? rng.int(in: 0...10) : nil
        telemetry.firstAudioLatencyMs = rng.bool() ? rng.double(in: 0...1500) : nil
        telemetry.engine = PropGen.randomOptionalString(&rng, maxTokens: 2)
        telemetry.engineSubMode = PropGen.randomOptionalString(&rng, maxTokens: 2)
        telemetry.simultaneousActive = rng.bool() ? rng.bool() : nil
        telemetry.timestamp = rng.bool() ? PropGen.randomTimestamp(&rng) : nil
        return telemetry
    }

    private static func randomServerDevConfig(_ rng: inout SeededPRNG) -> ServerDevConfig {
        var config = ServerDevConfig()
        config.maxEndpointDelayMs = rng.bool() ? rng.int(in: 0...5000) : nil
        config.sonioxRegion = rng.bool() ? rng.pick(["auto", "eu", "global", "weird"]) : nil
        config.geminiThinkingLevel = PropGen.randomOptionalString(&rng, maxTokens: 2)
        config.geminiLiveTranslateModel = PropGen.randomOptionalString(&rng, maxTokens: 2)
        config.echoGuardEnabled = rng.bool() ? rng.bool() : nil
        config.bargeInEnabled = rng.bool() ? rng.bool() : nil
        config.emitTurnTelemetry = rng.bool() ? rng.bool() : nil
        config.simultaneousMinStartChars = rng.bool() ? rng.int(in: 0...100) : nil
        return config
    }

    private static func randomLiveCapabilities(_ rng: inout SeededPRNG) -> LiveCapabilities {
        let providers = LiveCapabilitiesProviders(
            soniox: rng.bool(),
            gemini: rng.bool(),
            anthropic: rng.bool(),
            openrouter: rng.bool(),
            apple: rng.bool()
        )
        let modelPool = LiveModelId.allCases.filter { $0 != .gemini4Live }
        let models: [LiveCapabilitiesModel] = (0..<rng.nextInt(4)).map { _ in
            LiveCapabilitiesModel(
                id: rng.pick(modelPool),
                provider: rng.pick([.soniox, .gemini, .anthropic, .openrouter, .apple]),
                pipeline: rng.pick([
                    .sonioxDirect, .sonioxGeminiPolish, .geminiLiveNative, .geminiLiveNativeFull,
                    .geminiLiveTranslate, .geminiLiveDuplex, .llmTts, .appleOffline,
                ]),
                available: rng.bool(),
                supportsGathering: rng.bool(),
                supportsTtsSelection: rng.bool(),
                supportsSttSelection: rng.bool(),
                experimental: rng.bool()
            )
        }
        let ttsBackends: [LiveCapabilitiesTtsBackend] = (0..<rng.nextInt(3)).map { _ in
            LiveCapabilitiesTtsBackend(
                id: rng.pick(LiveTtsBackend.allCases),
                provider: PropGen.randomText(&rng, maxTokens: 2),
                available: rng.bool()
            )
        }
        let sttBackends: [LiveCapabilitiesSttBackend] = (0..<rng.int(in: 1...2)).map { _ in
            LiveCapabilitiesSttBackend(
                id: rng.pick(LiveSttBackend.allCases),
                provider: PropGen.randomText(&rng, maxTokens: 2),
                available: rng.bool(),
                supportsDiarization: rng.bool() ? rng.bool() : nil,
                supportsConfidence: rng.bool() ? rng.bool() : nil
            )
        }
        let proModels: [LiveCapabilitiesProModel]? = rng.bool()
            ? (0..<rng.nextInt(3)).map { _ in
                LiveCapabilitiesProModel(
                    id: rng.pick(modelPool),
                    provider: PropGen.randomText(&rng, maxTokens: 2),
                    available: rng.bool()
                )
            }
            : nil
        return LiveCapabilities(
            providers: providers,
            defaultModel: rng.pick(modelPool),
            models: models,
            defaultTts: rng.pick(LiveTtsBackend.allCases),
            ttsBackends: ttsBackends,
            defaultProModel: rng.bool() ? rng.pick(modelPool) : nil,
            proModels: proModels,
            devConfigEnabled: rng.bool() ? rng.bool() : nil,
            defaultStt: rng.pick(LiveSttBackend.allCases),
            sttBackends: sttBackends
        )
    }

    // MARK: - Codable round-trip properties

    @Test("All core Codable models round-trip encode/decode/idempotent-encode over 1600 seeded inputs")
    func codableRoundTripProperties() {
        let seed = Self.roundTripSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<1_600 {
            let kind = step % 16
            let problem: String?
            switch kind {
            case 0:
                problem = Self.verifyEquatable(Self.randomUserSettings(&rng), label: "UserSettings", seed: seed, step: step)
            case 1:
                problem = Self.verifyEquatable(Self.randomConversationTurn(&rng), label: "ConversationTurn", seed: seed, step: step)
            case 2:
                problem = Self.verifyEquatable(Self.randomSpan(&rng), label: "UncertainSpan", seed: seed, step: step)
            case 3:
                problem = Self.verifyEquatable(Self.randomGatheringProfile(&rng), label: "GatheringSpeakerProfile", seed: seed, step: step)
            case 4:
                problem = Self.verifyEquatable(Self.randomPartnerProfile(&rng), label: "PartnerProfile", seed: seed, step: step)
            case 5:
                problem = Self.verifyEquatable(Self.randomWalkieRoom(&rng), label: "WalkieRoom", seed: seed, step: step)
            case 6:
                problem = Self.verifyEquatable(Self.randomWalkieMember(&rng), label: "WalkieRoomMember", seed: seed, step: step)
            case 7:
                problem = Self.verifyEquatable(Self.randomWalkieMessage(&rng), label: "WalkieMessage", seed: seed, step: step)
            case 8:
                var members: [String: WalkieRoomMember] = [:]
                for index in 0..<rng.nextInt(4) {
                    members["member-\(index)"] = Self.randomWalkieMember(&rng)
                }
                let dto = WalkieRoomResponseDTO(
                    room: Self.randomWalkieRoom(&rng),
                    slot: rng.pick([.creator, .partner]),
                    members: members,
                    messages: (0..<rng.nextInt(4)).map { _ in Self.randomWalkieMessage(&rng) },
                    memberToken: PropGen.randomOptionalString(&rng, maxTokens: 2),
                    deviceId: PropGen.randomOptionalString(&rng, maxTokens: 2)
                )
                problem = Self.verifyEquatable(dto, label: "WalkieRoomResponseDTO", seed: seed, step: step)
            case 9:
                let memory = SpeakerMemory(
                    vocabulary: (0..<rng.nextInt(5)).map { _ in PropGen.randomText(&rng, maxTokens: 2) },
                    corrections: (0..<rng.nextInt(4)).map { _ in
                        LearnedCorrection(
                            id: Self.randomNonEmptyASCII(&rng),
                            heard: PropGen.randomText(&rng, maxTokens: 2),
                            meant: PropGen.randomText(&rng, maxTokens: 2),
                            lang: rng.pick(LanguageCode.allCases)
                        )
                    }
                )
                problem = Self.verifyEquatable(memory, label: "SpeakerMemory", seed: seed, step: step)
            case 10:
                problem = Self.verifyEquatable(Self.randomTelemetry(&rng), label: "LiveTurnTelemetry", seed: seed, step: step)
            case 11:
                let event = LiveHealthEvent(
                    code: rng.pick(Self.healthCodes),
                    severity: rng.pick(["info", "warning", "error"]),
                    message: PropGen.randomOptionalString(&rng, maxTokens: 2),
                    detail: PropGen.randomOptionalString(&rng, maxTokens: 2),
                    atMs: rng.bool() ? PropGen.randomTimestamp(&rng) : nil
                )
                problem = Self.verifyEquatable(event, label: "LiveHealthEvent", seed: seed, step: step)
            case 12:
                let response = TranslateResponseDTO(
                    translation: PropGen.randomText(&rng, maxTokens: 3),
                    phonetic: PropGen.randomText(&rng, maxTokens: 2),
                    alternatives: (0..<rng.nextInt(3)).map { _ in PropGen.randomText(&rng, maxTokens: 2) },
                    detectedSourceLang: Self.randomOptionalLang(&rng),
                    targetLang: Self.randomOptionalLang(&rng),
                    status: PropGen.randomOptionalString(&rng, maxTokens: 2)
                )
                problem = Self.verifyEquatable(response, label: "TranslateResponseDTO", seed: seed, step: step)
            case 13:
                let response = VoiceTurnResponseDTO(
                    transcript: PropGen.randomText(&rng, maxTokens: 3),
                    translation: PropGen.randomText(&rng, maxTokens: 3),
                    phonetic: PropGen.randomText(&rng, maxTokens: 2),
                    alternatives: (0..<rng.nextInt(3)).map { _ in PropGen.randomText(&rng, maxTokens: 2) },
                    detectedSourceLang: Self.randomOptionalLang(&rng),
                    targetLang: Self.randomOptionalLang(&rng),
                    audioBase64: PropGen.randomOptionalString(&rng, maxTokens: 2),
                    audioMimeType: PropGen.randomOptionalString(&rng, maxTokens: 2),
                    matchedVoiceId: PropGen.randomOptionalString(&rng, maxTokens: 2)
                )
                problem = Self.verifyEquatable(response, label: "VoiceTurnResponseDTO", seed: seed, step: step)
            case 14:
                problem = Self.verifyEquatable(Self.randomLiveCapabilities(&rng), label: "LiveCapabilities", seed: seed, step: step)
            default:
                var settings = DevSettingsState()
                settings.enabled = rng.bool()
                settings.showHud = rng.bool()
                settings.server = Self.randomServerDevConfig(&rng)
                problem = Self.verifyEquatable(settings, label: "DevSettingsState", seed: seed, step: step)
            }

            if let problem {
                failure = problem
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Request DTOs encode/decode/encode stably for seeded payloads")
    func requestDTOEncodeStabilityProperties() {
        let seed = Self.requestSeed
        var rng = SeededPRNG(seed: seed)
        let langs: [LanguageCode?] = [nil, .en, .et, .th]
        let partners = PartnerLanguage.allCases
        let tones = ToneRegister.allCases
        let genders = SpeakerGender.allCases
        var failure: String?

        for step in 0..<800 {
            let context: [ContextMessage] = (0..<rng.nextInt(4)).map { _ in
                ContextMessage(
                    speaker: rng.pick(LanguageCode.allCases),
                    originalText: PropGen.randomText(&rng, maxTokens: 3),
                    translatedText: PropGen.randomText(&rng, maxTokens: 3),
                    speakerLabel: PropGen.randomOptionalString(&rng, maxTokens: 2)
                )
            }
            let memory: SpeakerMemory? = rng.bool()
                ? SpeakerMemory(
                    vocabulary: (0..<rng.nextInt(3)).map { _ in PropGen.randomText(&rng, maxTokens: 2) },
                    corrections: []
                )
                : nil
            let profile: PartnerProfile? = rng.bool() ? Self.randomPartnerProfile(&rng) : nil
            let problem: String?
            switch step % 4 {
            case 0:
                let dto = TranslateRequestDTO(
                    text: PropGen.randomText(&rng, maxTokens: 4),
                    sourceLang: rng.pick(langs),
                    targetLang: rng.pick(langs),
                    partnerLanguage: rng.pick(partners),
                    tone: rng.pick(tones),
                    speakerGender: rng.pick(genders),
                    contextHistory: context,
                    speakerMemory: memory,
                    proMode: rng.bool(),
                    partnerProfile: profile
                )
                problem = Self.verifyEncodeStable(dto, label: "TranslateRequestDTO", seed: seed, step: step)
            case 1:
                let dto = VoiceTurnRequestDTO(
                    audioBase64: PropGen.randomText(&rng, maxTokens: 3),
                    mimeType: rng.pick(["audio/wav", "audio/pcm", ""]),
                    sourceLang: rng.pick(["en", "th", "et", "auto"]),
                    targetLang: rng.pick(LanguageCode.allCases),
                    partnerLanguage: rng.pick(partners),
                    tone: rng.pick(tones),
                    speakerGender: rng.pick(genders),
                    enSpeakerName: PropGen.randomText(&rng, maxTokens: 2),
                    thSpeakerName: PropGen.randomText(&rng, maxTokens: 2),
                    ambientNoisy: rng.bool(),
                    contextHistory: context,
                    speakerMemory: memory,
                    includeAudio: rng.bool(),
                    proMode: rng.bool(),
                    partnerProfile: profile,
                    voiceAutoMatch: rng.bool() ? rng.bool() : nil
                )
                problem = Self.verifyEncodeStable(dto, label: "VoiceTurnRequestDTO", seed: seed, step: step)
            case 2:
                let dto = TTSRequestDTO(
                    text: PropGen.randomText(&rng, maxTokens: 4),
                    targetLang: rng.pick(LanguageCode.allCases),
                    tone: rng.pick(tones),
                    voiceGender: rng.pick(genders),
                    slow: rng.bool(),
                    voiceAutoMatch: rng.bool() ? rng.bool() : nil
                )
                problem = Self.verifyEncodeStable(dto, label: "TTSRequestDTO", seed: seed, step: step)
            default:
                let dto = PhoneticEnrichRequestDTO(
                    thaiText: PropGen.randomText(&rng, maxTokens: 4),
                    partnerLanguage: rng.pick(partners)
                )
                problem = Self.verifyEncodeStable(dto, label: "PhoneticEnrichRequestDTO", seed: seed, step: step)
            }
            if let problem {
                failure = problem
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("TTSRequestDTO optional sourceLang omits nil key and round-trips en/et/th")
    func ttsRequestSourceLangBackwardCompatibility() throws {
        let legacy = TTSRequestDTO(
            text: "สวัสดีครับ",
            targetLang: .th,
            tone: .polite,
            voiceGender: .male,
            slow: false
        )
        let legacyData = try JSONEncoder().encode(legacy)
        let legacyObject = try JSONSerialization.jsonObject(with: legacyData) as? [String: Any] ?? [:]
        #expect(legacyObject["sourceLang"] == nil)
        let legacyDecoded = try JSONDecoder().decode(TTSRequestDTO.self, from: legacyData)
        #expect(legacyDecoded == legacy)
        #expect(legacyDecoded.sourceLang == nil)

        for lang in [LanguageCode.th, .en, .et] {
            let withSource = TTSRequestDTO(
                text: "Hello",
                targetLang: .th,
                tone: .couple,
                voiceGender: .female,
                slow: true,
                sourceLang: lang
            )
            let data = try JSONEncoder().encode(withSource)
            let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
            #expect(object["sourceLang"] as? String == lang.rawValue)
            let decoded = try JSONDecoder().decode(TTSRequestDTO.self, from: data)
            #expect(decoded == withSource)
            #expect(decoded.sourceLang == lang)
        }

        // Legacy JSON payload produced without a sourceLang key decodes to nil.
        let legacyPayload = Data(#"{"text":"Hi","targetLang":"th","tone":"couple","voiceGender":"female","slow":false}"#.utf8)
        let decodedLegacy = try JSONDecoder().decode(TTSRequestDTO.self, from: legacyPayload)
        #expect(decodedLegacy.sourceLang == nil)
    }

    @Test("UserSettings legacy gemini-4-live alias round-trips to canonical gemini-live-1")
    func legacyModelAliasRoundTrip() throws {
        var settings = UserSettings()
        settings.liveModel = .gemini4Live
        let data = try JSONEncoder().encode(settings)
        let decoded = try JSONDecoder().decode(UserSettings.self, from: data)
        #expect(decoded.liveModel == .geminiLive1)
        let encoded = try PropCheck.canonicalJSON(decoded)
        #expect(encoded.contains("\"gemini-live-1\""))
        #expect(!encoded.contains("\"gemini-4-live\""))
    }

    @Test("UserSettings keepScreenAwake defaults to false for legacy JSON and round-trips true")
    func keepScreenAwakeBackwardCompatibility() throws {
        // Legacy payloads created before keepScreenAwake existed omit the key.
        var legacyJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(UserSettings())) as? [String: Any] ?? [:]
        legacyJSON.removeValue(forKey: "keepScreenAwake")
        let legacyData = try JSONSerialization.data(withJSONObject: legacyJSON)
        let legacyDecoded = try JSONDecoder().decode(UserSettings.self, from: legacyData)
        #expect(legacyDecoded.keepScreenAwake == false)

        // Explicit true must survive encode/decode.
        var enabled = UserSettings()
        enabled.keepScreenAwake = true
        let encoded = try JSONEncoder().encode(enabled)
        let decoded = try JSONDecoder().decode(UserSettings.self, from: encoded)
        #expect(decoded.keepScreenAwake == true)
        let canonical = try PropCheck.canonicalJSON(decoded)
        #expect(canonical.contains("\"keepScreenAwake\":true"))
    }

    @Test("UserSettings defaults split auto-match ON from opt-in voice cloning OFF")
    func voiceSettingsDefaults() {
        let settings = UserSettings()
        #expect(settings.voiceAutoMatch == true)
        #expect(settings.voiceCloningEnabled == false)
        #expect(settings.gatheringAutoClone == false)

        var compatibility = UserSettings()
        compatibility.gatheringAutoClone = true
        #expect(compatibility.voiceCloningEnabled == true)
        #expect(compatibility.voiceAutoMatch == true)
    }

    @Test("UserSettings migrates legacy gatheringAutoClone into voiceAutoMatch only")
    func voiceSettingsLegacyMigration() throws {
        let legacyTrue = try JSONDecoder().decode(UserSettings.self, from: Data(#"{"gatheringAutoClone":true}"#.utf8))
        #expect(legacyTrue.voiceAutoMatch == true)
        #expect(legacyTrue.voiceCloningEnabled == false)
        #expect(legacyTrue.gatheringAutoClone == false)

        let legacyFalse = try JSONDecoder().decode(UserSettings.self, from: Data(#"{"gatheringAutoClone":false}"#.utf8))
        #expect(legacyFalse.voiceAutoMatch == false)
        #expect(legacyFalse.voiceCloningEnabled == false)
        #expect(legacyFalse.gatheringAutoClone == false)

        let empty = try JSONDecoder().decode(UserSettings.self, from: Data("{}".utf8))
        #expect(empty.voiceAutoMatch == true)
        #expect(empty.voiceCloningEnabled == false)

        // New keys win over legacy values when both are present.
        let explicit = try JSONDecoder().decode(
            UserSettings.self,
            from: Data(#"{"gatheringAutoClone":true,"voiceAutoMatch":false,"voiceCloningEnabled":true}"#.utf8)
        )
        #expect(explicit.voiceAutoMatch == false)
        #expect(explicit.voiceCloningEnabled == true)
        #expect(explicit.gatheringAutoClone == true)
    }

    @Test("UserSettings voiceAutoMatch and voiceCloningEnabled round-trip all combinations")
    func voiceSettingsRoundTripMatrix() throws {
        for autoMatch in [false, true] {
            for cloning in [false, true] {
                var settings = UserSettings()
                settings.voiceAutoMatch = autoMatch
                settings.voiceCloningEnabled = cloning
                let data = try JSONEncoder().encode(settings)
                let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
                #expect(object["voiceAutoMatch"] as? Bool == autoMatch)
                #expect(object["voiceCloningEnabled"] as? Bool == cloning)
                #expect(object["gatheringAutoClone"] as? Bool == cloning)
                let decoded = try JSONDecoder().decode(UserSettings.self, from: data)
                #expect(decoded.voiceAutoMatch == autoMatch)
                #expect(decoded.voiceCloningEnabled == cloning)
                #expect(decoded.gatheringAutoClone == cloning)
            }
        }
    }

    @Test("REST DTOs carry optional voiceAutoMatch and matchedVoiceId backward-compatibly")
    func voiceRoutingDTOCompatibility() throws {
        let ttsDefault = TTSRequestDTO(
            text: "Hello",
            targetLang: .th,
            tone: .couple,
            voiceGender: .female,
            slow: false
        )
        let ttsDefaultObject = try Self.jsonObject(ttsDefault) as? [String: Any] ?? [:]
        #expect(ttsDefaultObject["voiceAutoMatch"] == nil)
        let legacyTTS = try JSONDecoder().decode(
            TTSRequestDTO.self,
            from: Data(#"{"text":"Hello","targetLang":"th","tone":"couple","voiceGender":"female","slow":false}"#.utf8)
        )
        #expect(legacyTTS.voiceAutoMatch == nil)

        for flag in [false, true] {
            let dto = TTSRequestDTO(
                text: "Hello",
                targetLang: .th,
                tone: .couple,
                voiceGender: .female,
                slow: false,
                voiceAutoMatch: flag
            )
            let object = try Self.jsonObject(dto) as? [String: Any] ?? [:]
            #expect(object["voiceAutoMatch"] as? Bool == flag)
            let decoded = try JSONDecoder().decode(TTSRequestDTO.self, from: JSONEncoder().encode(dto))
            #expect(decoded == dto)
            #expect(decoded.voiceAutoMatch == flag)
        }

        let makeTurn: (Bool?) -> VoiceTurnRequestDTO = { flag in
            VoiceTurnRequestDTO(
                audioBase64: "AAAA",
                mimeType: "audio/wav",
                sourceLang: "en",
                targetLang: .th,
                partnerLanguage: .en,
                tone: .couple,
                speakerGender: .male,
                enSpeakerName: "You",
                thSpeakerName: "Partner",
                ambientNoisy: false,
                voiceAutoMatch: flag
            )
        }
        let turnDefaultObject = try Self.jsonObject(makeTurn(nil)) as? [String: Any] ?? [:]
        #expect(turnDefaultObject["voiceAutoMatch"] == nil)
        let legacyTurn = try JSONDecoder().decode(
            VoiceTurnRequestDTO.self,
            from: Data(#"{"audioBase64":"AAAA","mimeType":"audio/wav","sourceLang":"en","targetLang":"th","partnerLanguage":"en","tone":"couple","speakerGender":"male","enSpeakerName":"You","thSpeakerName":"Partner","ambientNoisy":false,"contextHistory":[],"includeAudio":true,"proMode":false}"#.utf8)
        )
        #expect(legacyTurn.voiceAutoMatch == nil)

        for flag in [false, true] {
            let dto = makeTurn(flag)
            let object = try Self.jsonObject(dto) as? [String: Any] ?? [:]
            #expect(object["voiceAutoMatch"] as? Bool == flag)
            let decoded = try JSONDecoder().decode(VoiceTurnRequestDTO.self, from: JSONEncoder().encode(dto))
            #expect(decoded.voiceAutoMatch == flag)
        }

        let responseDefault = VoiceTurnResponseDTO(transcript: "Hi", translation: "สวัสดี")
        let defaultResponseObject = try Self.jsonObject(responseDefault) as? [String: Any] ?? [:]
        #expect(defaultResponseObject["matchedVoiceId"] == nil)
        let legacyResponse = try JSONDecoder().decode(
            VoiceTurnResponseDTO.self,
            from: Data(#"{"transcript":"Hi","translation":"สวัสดี"}"#.utf8)
        )
        #expect(legacyResponse.matchedVoiceId == nil)
        let matchedResponse = VoiceTurnResponseDTO(
            transcript: "Hi",
            translation: "สวัสดี",
            matchedVoiceId: "soniox-preset-en-1"
        )
        let responseObject = try Self.jsonObject(matchedResponse) as? [String: Any] ?? [:]
        #expect(responseObject["matchedVoiceId"] as? String == "soniox-preset-en-1")
        let decodedResponse = try JSONDecoder().decode(
            VoiceTurnResponseDTO.self,
            from: JSONEncoder().encode(matchedResponse)
        )
        #expect(decodedResponse == matchedResponse)
        #expect(decodedResponse.matchedVoiceId == "soniox-preset-en-1")
    }

    @Test("voiceId is omitted when nil, emitted when set, and legacy payloads decode without it")
    func voiceIdOptionalWireCompatibility() throws {
        let ttsDefault = TTSRequestDTO(
            text: "Hello",
            targetLang: .th,
            tone: .couple,
            voiceGender: .female,
            slow: false
        )
        let ttsDefaultObject = try Self.jsonObject(ttsDefault) as? [String: Any] ?? [:]
        #expect(ttsDefaultObject["voiceId"] == nil)
        let legacyTTS = try JSONDecoder().decode(
            TTSRequestDTO.self,
            from: Data(#"{"text":"Hello","targetLang":"th","tone":"couple","voiceGender":"female","slow":false}"#.utf8)
        )
        #expect(legacyTTS.voiceId == nil)
        #expect(legacyTTS == ttsDefault)

        let ttsWithVoice = TTSRequestDTO(
            text: "Hello",
            targetLang: .th,
            tone: .couple,
            voiceGender: .female,
            slow: true,
            sourceLang: .en,
            voiceId: "soniox-voice-1"
        )
        let ttsVoiceObject = try Self.jsonObject(ttsWithVoice) as? [String: Any] ?? [:]
        #expect(ttsVoiceObject["voiceId"] as? String == "soniox-voice-1")
        let ttsDecoded = try JSONDecoder().decode(TTSRequestDTO.self, from: JSONEncoder().encode(ttsWithVoice))
        #expect(ttsDecoded == ttsWithVoice)
        #expect(ttsDecoded.voiceId == "soniox-voice-1")

        let makeVoiceTurn: (String?) -> VoiceTurnRequestDTO = { voiceId in
            VoiceTurnRequestDTO(
                audioBase64: "AAAA",
                mimeType: "audio/wav",
                sourceLang: "en",
                targetLang: .th,
                partnerLanguage: .en,
                tone: .couple,
                speakerGender: .male,
                enSpeakerName: "You",
                thSpeakerName: "Partner",
                ambientNoisy: false,
                voiceId: voiceId
            )
        }
        let turnDefaultObject = try Self.jsonObject(makeVoiceTurn(nil)) as? [String: Any] ?? [:]
        #expect(turnDefaultObject["voiceId"] == nil)
        let legacyTurn = try JSONDecoder().decode(
            VoiceTurnRequestDTO.self,
            from: Data(#"{"audioBase64":"AAAA","mimeType":"audio/wav","sourceLang":"en","targetLang":"th","partnerLanguage":"en","tone":"couple","speakerGender":"male","enSpeakerName":"You","thSpeakerName":"Partner","ambientNoisy":false,"contextHistory":[],"includeAudio":true,"proMode":false}"#.utf8)
        )
        #expect(legacyTurn.voiceId == nil)

        let turnWithVoice = makeVoiceTurn("soniox-voice-2")
        let turnVoiceObject = try Self.jsonObject(turnWithVoice) as? [String: Any] ?? [:]
        #expect(turnVoiceObject["voiceId"] as? String == "soniox-voice-2")
        let turnDecoded = try JSONDecoder().decode(VoiceTurnRequestDTO.self, from: JSONEncoder().encode(turnWithVoice))
        #expect(turnDecoded.voiceId == "soniox-voice-2")
        #expect(turnDecoded.audioBase64 == turnWithVoice.audioBase64)
        #expect(turnDecoded.targetLang == turnWithVoice.targetLang)
    }

    @Test("Saved voice DTOs match backend JSON shapes including null slots")
    func savedVoiceDTOWireShapes() throws {
        let partnerRecord = SavedVoiceRecordDTO(
            slot: .partner,
            voiceId: "voice-partner-1",
            name: "Partner EN",
            createdAt: "2026-12-23T10:00:00.000Z",
            durationSec: 12.5,
            region: "eu"
        )
        let thRecord = SavedVoiceRecordDTO(
            slot: .th,
            voiceId: "voice-th-1",
            name: "Thai Voice",
            createdAt: "2026-12-23T10:05:00.000Z"
        )
        #expect(partnerRecord.slot == .partner)
        #expect(SavedVoiceSlot.partner.id == "partner")
        #expect(SavedVoiceSlot.th.id == "th")
        #expect(SavedVoiceSlot.allCases == [.partner, .th])

        // Full response with both slots populated.
        let fullState = SavedVoicesStateDTO(partner: partnerRecord, th: thRecord)
        let fullResponse = SavedVoicesResponseDTO(voices: fullState, sonioxConfigured: true)
        let fullJSON = #"{"voices":{"partner":{"slot":"partner","voiceId":"voice-partner-1","name":"Partner EN","createdAt":"2026-12-23T10:00:00.000Z","durationSec":12.5,"region":"eu"},"th":{"slot":"th","voiceId":"voice-th-1","name":"Thai Voice","createdAt":"2026-12-23T10:05:00.000Z"}},"sonioxConfigured":true}"#
        #expect(try PropCheck.canonicalJSON(fullResponse) == PropCheck.canonicalJSONString(fullJSON))
        let decodedFull = try JSONDecoder().decode(SavedVoicesResponseDTO.self, from: Data(fullJSON.utf8))
        #expect(decodedFull == fullResponse)

        // Null slots decode cleanly.
        let nullSlotsJSON = #"{"voices":{"partner":null,"th":null},"sonioxConfigured":false}"#
        let decodedNull = try JSONDecoder().decode(SavedVoicesResponseDTO.self, from: Data(nullSlotsJSON.utf8))
        #expect(decodedNull == SavedVoicesResponseDTO(voices: SavedVoicesStateDTO(), sonioxConfigured: false))
        #expect(decodedNull.voices.partner == nil)
        #expect(decodedNull.voices.th == nil)

        // Enroll request defaults and optional fields.
        let defaultEnroll = EnrollVoiceRequestDTO(slot: .th, audioBase64: "UklGRg==")
        let defaultEnrollObject = try Self.jsonObject(defaultEnroll) as? [String: Any] ?? [:]
        #expect(defaultEnrollObject["slot"] as? String == "th")
        #expect(defaultEnrollObject["audioBase64"] as? String == "UklGRg==")
        #expect(defaultEnrollObject["mimeType"] as? String == "audio/wav")
        #expect(defaultEnrollObject["sampleRate"] as? Int == 16_000)
        #expect(defaultEnrollObject["name"] == nil)
        let explicitEnroll = EnrollVoiceRequestDTO(
            slot: .partner,
            audioBase64: "UklGRg==",
            mimeType: "audio/mp4",
            sampleRate: 24_000,
            name: "My Voice"
        )
        let explicitEnrollJSON = #"{"slot":"partner","audioBase64":"UklGRg==","mimeType":"audio/mp4","sampleRate":24000,"name":"My Voice"}"#
        #expect(try PropCheck.canonicalJSON(explicitEnroll) == PropCheck.canonicalJSONString(explicitEnrollJSON))
        let decodedEnroll = try JSONDecoder().decode(EnrollVoiceRequestDTO.self, from: Data(explicitEnrollJSON.utf8))
        #expect(decodedEnroll == explicitEnroll)

        // Enroll response.
        let enrollResponse = EnrollVoiceResponseDTO(voice: thRecord, voices: fullState)
        let enrollResponseJSON = #"{"voice":{"slot":"th","voiceId":"voice-th-1","name":"Thai Voice","createdAt":"2026-12-23T10:05:00.000Z"},"voices":{"partner":{"slot":"partner","voiceId":"voice-partner-1","name":"Partner EN","createdAt":"2026-12-23T10:00:00.000Z","durationSec":12.5,"region":"eu"},"th":{"slot":"th","voiceId":"voice-th-1","name":"Thai Voice","createdAt":"2026-12-23T10:05:00.000Z"}}}"#
        #expect(try PropCheck.canonicalJSON(enrollResponse) == PropCheck.canonicalJSONString(enrollResponseJSON))
        #expect(try JSONDecoder().decode(EnrollVoiceResponseDTO.self, from: Data(enrollResponseJSON.utf8)) == enrollResponse)

        // Delete response with one slot cleared.
        let deleteResponse = DeleteVoiceResponseDTO(
            deleted: true,
            voices: SavedVoicesStateDTO(partner: partnerRecord, th: nil)
        )
        let deleteJSON = #"{"deleted":true,"voices":{"partner":{"slot":"partner","voiceId":"voice-partner-1","name":"Partner EN","createdAt":"2026-12-23T10:00:00.000Z","durationSec":12.5,"region":"eu"},"th":null}}"#
        let decodedDelete = try JSONDecoder().decode(DeleteVoiceResponseDTO.self, from: Data(deleteJSON.utf8))
        #expect(decodedDelete == deleteResponse)
        #expect(decodedDelete.voices.th == nil)
        let reencodedDelete = try JSONDecoder().decode(
            DeleteVoiceResponseDTO.self,
            from: JSONEncoder().encode(deleteResponse)
        )
        #expect(reencodedDelete == deleteResponse)
    }

    @Test("UserSettings saved-voice fields default for legacy JSON and round-trip populated values")
    func userSettingsSavedVoiceFields() throws {
        var legacyJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(UserSettings())) as? [String: Any] ?? [:]
        for key in ["savedEnVoiceId", "savedThVoiceId", "useSavedEnVoice", "useSavedThVoice"] {
            legacyJSON.removeValue(forKey: key)
        }
        let legacyData = try JSONSerialization.data(withJSONObject: legacyJSON)
        let legacyDecoded = try JSONDecoder().decode(UserSettings.self, from: legacyData)
        #expect(legacyDecoded.savedEnVoiceId == nil)
        #expect(legacyDecoded.savedThVoiceId == nil)
        #expect(legacyDecoded.useSavedEnVoice == true)
        #expect(legacyDecoded.useSavedThVoice == true)

        let emptyDecoded = try JSONDecoder().decode(UserSettings.self, from: Data("{}".utf8))
        #expect(emptyDecoded.savedEnVoiceId == nil)
        #expect(emptyDecoded.savedThVoiceId == nil)
        #expect(emptyDecoded.useSavedEnVoice == true)
        #expect(emptyDecoded.useSavedThVoice == true)

        var populated = UserSettings()
        populated.savedEnVoiceId = "voice-en-1"
        populated.savedThVoiceId = "voice-th-2"
        populated.useSavedEnVoice = false
        populated.useSavedThVoice = false
        let encoded = try JSONEncoder().encode(populated)
        let object = try JSONSerialization.jsonObject(with: encoded) as? [String: Any] ?? [:]
        #expect(object["savedEnVoiceId"] as? String == "voice-en-1")
        #expect(object["savedThVoiceId"] as? String == "voice-th-2")
        #expect(object["useSavedEnVoice"] as? Bool == false)
        #expect(object["useSavedThVoice"] as? Bool == false)
        let roundTripped = try JSONDecoder().decode(UserSettings.self, from: encoded)
        #expect(roundTripped == populated)
        #expect(roundTripped.savedEnVoiceId == "voice-en-1")
        #expect(roundTripped.savedThVoiceId == "voice-th-2")
        #expect(roundTripped.useSavedEnVoice == false)
        #expect(roundTripped.useSavedThVoice == false)

        // Nil IDs should be omitted from persisted JSON.
        let nilEncoded = try JSONEncoder().encode(UserSettings())
        let nilObject = try JSONSerialization.jsonObject(with: nilEncoded) as? [String: Any] ?? [:]
        #expect(nilObject["savedEnVoiceId"] == nil)
        #expect(nilObject["savedThVoiceId"] == nil)
        #expect(nilObject["useSavedEnVoice"] as? Bool == true)
        #expect(nilObject["useSavedThVoice"] as? Bool == true)
    }

    // MARK: - Defensive decoding properties

    private static func randomJSONValue(_ rng: inout SeededPRNG, depth: Int = 0) -> Any {
        switch rng.nextInt(depth >= 2 ? 5 : 7) {
        case 0: return NSNull()
        case 1: return rng.bool()
        case 2: return rng.int(in: -500...500)
        case 3: return rng.double(in: -100...100)
        case 4: return rng.pick(["", "en", "th", "et", "unknown", "null", "{}", "true", PropGen.randomTokenString(&rng, maxTokens: 2)])
        case 5: return (0..<rng.nextInt(3)).map { _ in randomJSONValue(&rng, depth: depth + 1) }
        default: return ["k": randomJSONValue(&rng, depth: depth + 1)]
        }
    }

    private static func randomJSONDict(
        _ rng: inout SeededPRNG,
        keys: [String]
    ) -> [String: Any] {
        var dict: [String: Any] = [:]
        for key in keys where rng.chance(3, outOf: 4) {
            dict[key] = randomJSONValue(&rng)
        }
        return dict
    }

    private static let userSettingsKeys = [
        "partnerLanguage", "enSpeakerName", "thSpeakerName", "enSpeakerGender", "thSpeakerGender",
        "defaultTone", "autoPlayAudio", "showPhonetics", "appearance", "darkMode", "liveModel",
        "liveTts", "liveStt", "scenePreset", "sessionGlossary", "pausePacing", "gatheringMode",
        "gatheringAutoClone", "voiceAutoMatch", "voiceCloningEnabled",
        "dualRouteOutputPolicy", "dualRouteWearer", "hapticsEnabled",
        "nowPlayingEnabled", // legacy ignored key
        "offlineFallbackEnabled", "autoCarAudioProfile",
        "carPlayLiveActivityEnabled", "keepScreenAwake", "partnerProfile",
        "savedEnVoiceId", "savedThVoiceId", "useSavedEnVoice", "useSavedThVoice",
    ]

    private static let conversationTurnKeys = [
        "id", "speaker", "sourceLang", "targetLang", "originalText", "translatedText", "phonetic",
        "alternatives", "tone", "timestamp", "uncertainSpans", "avgConfidence", "speakerId",
        "speakerLabel", "speakerColorIndex", "speakerVoiceStatus", "isGatheringTurn", "turnSeq",
        "segmentId", "backTranslation",
    ]

    private static let spanKeys = ["start", "end", "text", "confidence", "isEntityOrNumber"]

    @Test("Tolerant DTO decoders survive arbitrary malformed field shapes and stay stable")
    func defensiveDecodingProperties() throws {
        let seed = Self.defensiveSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<700 {
            var problems: [String] = []
            if step % 3 == 0 {
                let dict = Self.randomJSONDict(&rng, keys: Self.userSettingsKeys)
                let data = try JSONSerialization.data(withJSONObject: dict)
                do {
                    let decoded = try JSONDecoder().decode(UserSettings.self, from: data)
                    if decoded.liveModel == .gemini4Live {
                        problems.append("liveModel leaked legacy alias")
                    }
                    let redecoded = try JSONDecoder().decode(UserSettings.self, from: JSONEncoder().encode(decoded))
                    if redecoded != decoded {
                        problems.append("UserSettings decode/encode not stable")
                    }
                } catch {
                    problems.append("UserSettings threw \(error)")
                }
            } else if step % 3 == 1 {
                let dict = Self.randomJSONDict(&rng, keys: Self.conversationTurnKeys)
                let data = try JSONSerialization.data(withJSONObject: dict)
                do {
                    let decoded = try JSONDecoder().decode(ConversationTurn.self, from: data)
                    if decoded.id.isEmpty { problems.append("ConversationTurn id empty") }
                    if !decoded.timestamp.isFinite { problems.append("ConversationTurn timestamp nonfinite") }
                    if let confidence = decoded.avgConfidence, !confidence.isFinite {
                        problems.append("ConversationTurn confidence nonfinite")
                    }
                    let redecoded = try JSONDecoder().decode(ConversationTurn.self, from: JSONEncoder().encode(decoded))
                    if redecoded != decoded {
                        problems.append("ConversationTurn decode/encode not stable")
                    }
                } catch {
                    problems.append("ConversationTurn threw \(error)")
                }
            } else {
                let dict = Self.randomJSONDict(&rng, keys: Self.spanKeys)
                let data = try JSONSerialization.data(withJSONObject: dict)
                do {
                    let decoded = try JSONDecoder().decode(UncertainSpan.self, from: data)
                    if !decoded.confidence.isFinite {
                        problems.append("UncertainSpan confidence nonfinite")
                    }
                    let redecoded = try JSONDecoder().decode(UncertainSpan.self, from: JSONEncoder().encode(decoded))
                    if redecoded != decoded {
                        problems.append("UncertainSpan decode/encode not stable")
                    }
                } catch {
                    problems.append("UncertainSpan threw \(error)")
                }
            }

            // Strict decoders may throw on malformed shapes, but unknown event types must
            // still classify as .unknown without trapping.
            let unknownType = "future_\(rng.int(in: 0...99))"
            let unknownFrameData = try JSONSerialization.data(withJSONObject: ["type": unknownType, "payload": Self.randomJSONValue(&rng)])
            if case .unknown(let type) = try ServerLiveFrame.decode(from: unknownFrameData) {
                if type != unknownType { problems.append("server unknown type altered to \(type)") }
            } else {
                problems.append("server unknown type not returned as .unknown")
            }
            let unknownWalkieData = try JSONSerialization.data(withJSONObject: ["type": unknownType, "payload": Self.randomJSONValue(&rng)])
            if case .unknown(let type) = try WalkieServerEvent.decode(from: unknownWalkieData) {
                if type != unknownType { problems.append("walkie unknown type altered to \(type)") }
            } else {
                problems.append("walkie unknown type not returned as .unknown")
            }
            // Random garbage bytes must throw DecodingError, never crash.
            let garbage = Data((0..<rng.int(in: 0...32)).map { _ in UInt8(rng.nextInt(256)) })
            do {
                _ = try ServerLiveFrame.decode(from: garbage)
            } catch is DecodingError {
                // expected for malformed JSON
            } catch {
                problems.append("server garbage threw non-DecodingError \(error)")
            }
            do {
                _ = try WalkieServerEvent.decode(from: garbage)
            } catch is DecodingError {
                // expected
            } catch {
                problems.append("walkie garbage threw non-DecodingError \(error)")
            }

            if !problems.isEmpty {
                failure = PropCheck.message(seed: seed, step: step, problems.joined(separator: "; "))
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    // MARK: - Client frame encoding properties

    private static func randomBase64ish(_ rng: inout SeededPRNG) -> String {
        switch rng.nextInt(8) {
        case 0: return ""
        case 1: return "a\"b\\c\nd\u{0001}"
        case 2: return "😀สวัสดี+/="
        default: return PropGen.randomTokenString(&rng, maxTokens: 6)
        }
    }

    private static func makeClientFrame(_ rng: inout SeededPRNG) -> (frame: ClientLiveFrame, expected: Any) {
        let stringA = PropGen.randomText(&rng, maxTokens: 4)
        let stringB = PropGen.randomText(&rng, maxTokens: 4)
        switch rng.nextInt(18) {
        case 0:
            return (.ping, ["type": "ping"])
        case 1:
            return (.activityStart, ["type": "activityStart"])
        case 2:
            return (.activityEnd, ["type": "activityEnd"])
        case 3:
            return (.audioStreamEnd, ["type": "audioStreamEnd"])
        case 4:
            let memory = SpeakerMemory(
                vocabulary: (0..<rng.nextInt(3)).map { _ in PropGen.randomText(&rng, maxTokens: 2) },
                corrections: []
            )
            let context = (0..<rng.nextInt(3)).map { _ in
                ContextMessage(
                    speaker: rng.pick(LanguageCode.allCases),
                    originalText: PropGen.randomText(&rng, maxTokens: 2),
                    translatedText: PropGen.randomText(&rng, maxTokens: 2),
                    speakerLabel: PropGen.randomOptionalString(&rng, maxTokens: 1)
                )
            }
            let scene = rng.pick(LiveScenePreset.allCases)
            let pacing = rng.pick(LivePausePacing.allCases)
            let glossary = PropGen.randomText(&rng, maxTokens: 3)
            let dev: ServerDevConfig? = rng.chance(1, outOf: 3) ? Self.randomServerDevConfig(&rng) : nil
            let profile: PartnerProfile? = rng.chance(1, outOf: 3) ? Self.randomPartnerProfile(&rng) : nil
            let simultaneousSpeech = rng.bool()
            let frame = ClientLiveFrame.sessionInit(
                enSpeakerName: stringA,
                thSpeakerName: stringB,
                speakerMemory: memory,
                recentContext: context,
                scenePreset: scene,
                sessionGlossary: glossary,
                pausePacing: pacing,
                devConfig: dev,
                partnerProfile: profile,
                simultaneousSpeech: simultaneousSpeech
            )
            var expected: [String: Any] = [
                "type": "sessionInit",
                "enSpeakerName": stringA,
                "thSpeakerName": stringB,
                "speakerMemory": try! Self.jsonObject(memory),
                "recentContext": try! Self.jsonObject(context),
                "scenePreset": scene.rawValue,
                "sessionGlossary": glossary,
                "pausePacing": pacing.rawValue,
                "simultaneousSpeech": simultaneousSpeech,
            ]
            if let dev, !dev.isEmpty { expected["devConfig"] = try! Self.jsonObject(dev) }
            if let profile { expected["partnerProfile"] = try! Self.jsonObject(profile) }
            return (frame, expected)
        case 5:
            let value = Self.randomBase64ish(&rng)
            return (.audio(base64Pcm: value), ["audio": value])
        case 6:
            let tone = rng.pick(ToneRegister.allCases)
            return (.toneUpdate(tone), ["type": "toneUpdate", "tone": tone.rawValue])
        case 7:
            let en = rng.pick(SpeakerGender.allCases)
            let th = rng.pick(SpeakerGender.allCases)
            return (
                .genderUpdate(enSpeakerGender: en, thSpeakerGender: th),
                ["type": "genderUpdate", "enSpeakerGender": en.rawValue, "thSpeakerGender": th.rawValue]
            )
        case 8:
            let muted = rng.bool()
            return (.voiceOutputUpdate(muted: muted), ["type": "voiceOutputUpdate", "muted": muted])
        case 9:
            let turns = (0..<rng.nextInt(3)).map { _ in
                ContextMessage(
                    speaker: rng.pick(LanguageCode.allCases),
                    originalText: PropGen.randomText(&rng, maxTokens: 2),
                    translatedText: PropGen.randomText(&rng, maxTokens: 2),
                    speakerLabel: PropGen.randomOptionalString(&rng, maxTokens: 1)
                )
            }
            return (.contextSeed(turns), ["type": "contextSeed", "turns": try! Self.jsonObject(turns)])
        case 10:
            let memory: SpeakerMemory? = rng.bool()
                ? SpeakerMemory(vocabulary: [PropGen.randomText(&rng, maxTokens: 2)], corrections: [])
                : nil
            let glossary: String? = rng.bool() ? PropGen.randomText(&rng, maxTokens: 2) : nil
            let scene: LiveScenePreset? = rng.bool() ? rng.pick(LiveScenePreset.allCases) : nil
            let pacing: LivePausePacing? = rng.bool() ? rng.pick(LivePausePacing.allCases) : nil
            let simultaneousSpeech = rng.bool()
            let frame = ClientLiveFrame.memoryUpdate(
                speakerMemory: memory,
                sessionGlossary: glossary,
                scenePreset: scene,
                pausePacing: pacing,
                simultaneousSpeech: simultaneousSpeech
            )
            var expected: [String: Any] = ["type": "memoryUpdate"]
            if let memory { expected["speakerMemory"] = try! Self.jsonObject(memory) }
            if let glossary { expected["sessionGlossary"] = glossary }
            if let scene { expected["scenePreset"] = scene.rawValue }
            if let pacing { expected["pausePacing"] = pacing.rawValue }
            expected["simultaneousSpeech"] = simultaneousSpeech
            return (frame, expected)
        case 11:
            let noisy: Bool? = rng.bool() ? rng.bool() : nil
            let aec: Bool? = rng.bool() ? rng.bool() : nil
            let outputIsolated = rng.bool()
            let frame = ClientLiveFrame.ambientUpdate(
                ambientNoisy: noisy,
                aecActive: aec,
                outputIsolated: outputIsolated
            )
            var expected: [String: Any] = ["type": "ambientUpdate"]
            if let noisy { expected["ambientNoisy"] = noisy }
            if let aec { expected["aecActive"] = aec }
            expected["outputIsolated"] = outputIsolated
            return (frame, expected)
        case 12:
            let custom: String? = rng.bool() ? PropGen.randomText(&rng, maxTokens: 2) : nil
            let gender: SpeakerGender? = rng.bool() ? rng.pick(SpeakerGender.allCases) : nil
            let frame = ClientLiveFrame.gatheringSpeakerUpdate(speakerId: stringA, customName: custom, gender: gender)
            var expected: [String: Any] = ["type": "gatheringSpeakerUpdate", "speakerId": stringA]
            if let custom { expected["customName"] = custom }
            if let gender { expected["gender"] = gender.rawValue }
            return (frame, expected)
        case 13:
            let config: ServerDevConfig? = rng.bool() ? Self.randomServerDevConfig(&rng) : nil
            let resolved = config ?? ServerDevConfig()
            let frame = ClientLiveFrame.devConfigUpdate(config)
            return (
                frame,
                ["type": "devConfigUpdate", "devConfig": try! Self.jsonObject(resolved)]
            )
        case 14:
            let turnId: Int? = rng.bool() ? rng.int(in: -5...100) : nil
            let frame = ClientLiveFrame.cancelPlayback(turnId: turnId)
            var expected: [String: Any] = ["type": "cancelPlayback"]
            if let turnId { expected["turnId"] = turnId }
            return (frame, expected)
        case 15:
            let turnId: Int? = rng.bool() ? rng.int(in: 0...100) : nil
            let remaining: Int? = rng.bool() ? rng.int(in: 0...5000) : nil
            let tail: Int? = rng.bool() ? rng.int(in: 0...600) : nil
            let startsIn: Int? = rng.bool() ? rng.int(in: 0...500) : nil
            let frame = ClientLiveFrame.playbackState(
                state: stringA,
                turnId: turnId,
                remainingMs: remaining,
                hardwareTailMs: tail,
                startsInMs: startsIn
            )
            var expected: [String: Any] = ["type": "playbackState", "state": stringA]
            if let turnId { expected["turnId"] = turnId }
            if let remaining { expected["remainingMs"] = remaining }
            if let tail { expected["hardwareTailMs"] = tail }
            if let startsIn { expected["startsInMs"] = startsIn }
            return (frame, expected)
        case 16:
            let turnId: Int? = rng.bool() ? rng.int(in: 0...100) : nil
            let played: Int? = rng.bool() ? rng.int(in: 0...5000) : nil
            let duration: Int? = rng.bool() ? rng.int(in: 0...5000) : nil
            let text: String? = rng.bool() ? PropGen.randomText(&rng, maxTokens: 3) : nil
            let index: Int? = rng.bool() ? rng.int(in: 0...100) : nil
            let ended = rng.bool()
            let frame = ClientLiveFrame.playbackProgress(
                turnId: turnId,
                playedMs: played,
                durationMs: duration,
                text: text,
                characterIndex: index,
                audioEnded: ended
            )
            var expected: [String: Any] = ["type": "playback_progress", "audioEnded": ended]
            if let turnId { expected["turnId"] = turnId }
            if let played { expected["playedMs"] = played }
            if let duration { expected["durationMs"] = duration }
            if let text { expected["text"] = text }
            if let index { expected["characterIndex"] = index }
            return (frame, expected)
        default:
            let profile: PartnerProfile? = rng.bool() ? Self.randomPartnerProfile(&rng) : nil
            let frame = ClientLiveFrame.partnerProfile(profile)
            let expected: [String: Any] = [
                "type": "partner_profile",
                "partnerProfile": profile.map { try! Self.jsonObject($0) } ?? NSNull(),
            ]
            return (frame, expected)
        }
    }

    @Test("ClientLiveFrame encodeJSON produces exact expected JSON semantics for 900 seeded frames")
    func clientFrameEncodingProperties() throws {
        let seed = Self.clientSeed
        var rng = SeededPRNG(seed: seed)
        var failure: String?

        for step in 0..<900 {
            let (frame, expected) = Self.makeClientFrame(&rng)
            do {
                let json = try frame.encodeJSON()
                let actualData = Data(json.utf8)
                let actualObject = try JSONSerialization.jsonObject(with: actualData)
                let expectedData = try JSONSerialization.data(withJSONObject: expected)
                let actualCanonical = try PropCheck.canonicalJSON(from: actualData)
                let expectedCanonical = try PropCheck.canonicalJSON(from: expectedData)
                if actualCanonical != expectedCanonical {
                    failure = PropCheck.message(
                        seed: seed,
                        step: step,
                        "frame=\(PropGen.preview(frame)) actual=\(actualCanonical) expected=\(expectedCanonical)"
                    )
                    break
                }
                if !(actualObject is [String: Any]) {
                    failure = PropCheck.message(seed: seed, step: step, "encoded JSON is not an object")
                    break
                }
            } catch {
                failure = PropCheck.message(seed: seed, step: step, "encode/parse threw \(error) frame=\(PropGen.preview(frame))")
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    // MARK: - Server frame decoding properties

    private static func firstNonEmpty(_ candidates: String?...) -> String? {
        for candidate in candidates {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return nil
    }

    private static func randomOptionalStringPair(_ rng: inout SeededPRNG) -> (present: Bool, value: String?) {
        switch rng.nextInt(4) {
        case 0: return (false, nil)
        case 1: return (true, "")
        case 2: return (true, "   ")
        default: return (true, PropGen.randomText(&rng, maxTokens: 3))
        }
    }

    private static func randomLangField(
        _ key: String,
        candidates: [String] = ["en", "th", "et", "xx"],
        in payload: inout [String: Any],
        rng: inout SeededPRNG
    ) -> LanguageCode? {
        guard rng.chance(3, outOf: 4) else { return nil }
        let raw = rng.pick(candidates)
        payload[key] = raw
        return LanguageCode(rawValue: raw)
    }

    private static func makeServerReady(_ rng: inout SeededPRNG) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "ready"]
        let model: String? = rng.chance(3, outOf: 4) ? PropGen.randomText(&rng, maxTokens: 3) : nil
        if let model { payload["model"] = model }
        let liveRaw: String? = rng.chance(3, outOf: 4)
            ? rng.pick(LiveModelId.allCases.map(\.rawValue) + ["bogus-model"])
            : nil
        if let liveRaw { payload["liveModel"] = liveRaw }
        let ttsRaw: String? = rng.chance(3, outOf: 4)
            ? rng.pick(LiveTtsBackend.allCases.map(\.rawValue) + ["bogus-tts"])
            : nil
        if let ttsRaw { payload["liveTts"] = ttsRaw }
        let region: String? = rng.chance(2, outOf: 3) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let region { payload["sttRegion"] = region }
        let engine: String? = rng.chance(2, outOf: 3) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let engine { payload["engine"] = engine }
        let subMode: String? = rng.chance(2, outOf: 3) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let subMode { payload["engineSubMode"] = subMode }
        let config: ServerDevConfig? = rng.chance(1, outOf: 2) ? Self.randomServerDevConfig(&rng) : nil
        if let config { payload["appliedDevConfig"] = try Self.jsonObject(config) }
        let rawDirection: String? = rng.chance(2, outOf: 3)
            ? rng.pick(["auto", "en-to-th", "th-to-en", "et-to-th", "th-to-et", "bogus"])
            : nil
        if let rawDirection { payload["direction"] = rawDirection }
        let rawTurnMode: String? = rng.chance(2, outOf: 3)
            ? rng.pick(["auto", "manual", "bogus"])
            : nil
        if let rawTurnMode { payload["turnMode"] = rawTurnMode }
        let rawTone: String? = rng.chance(2, outOf: 3)
            ? rng.pick(ToneRegister.allCases.map(\.rawValue) + ["bogus"])
            : nil
        if let rawTone { payload["tone"] = rawTone }
        let rawProModel: String? = rng.chance(2, outOf: 3)
            ? rng.pick(LiveModelId.allCases.map(\.rawValue) + ["bogus-model"])
            : nil
        if let rawProModel { payload["proModel"] = rawProModel }
        let rawProTts: String? = rng.chance(2, outOf: 3)
            ? rng.pick(LiveTtsBackend.allCases.map(\.rawValue) + ["bogus-tts"])
            : nil
        if let rawProTts { payload["proTts"] = rawProTts }
        let rawLiveStt: String? = rng.chance(2, outOf: 3)
            ? rng.pick(LiveSttBackend.allCases.map(\.rawValue) + ["bogus-stt"])
            : nil
        if let rawLiveStt { payload["liveStt"] = rawLiveStt }
        let data = try JSONSerialization.data(withJSONObject: payload)
        func expectedReadyModel(_ raw: String?) -> LiveModelId? {
            raw.flatMap { value in
                value == LiveModelId.gemini4Live.rawValue
                    ? .geminiLive1
                    : LiveModelId(rawValue: value)
            }
        }
        let expected: ServerLiveFrame = .ready(
            model: model ?? "",
            liveModel: expectedReadyModel(liveRaw),
            liveTts: ttsRaw.flatMap(LiveTtsBackend.init(rawValue:)),
            sttRegion: region,
            engine: engine,
            engineSubMode: subMode,
            appliedDevConfig: config,
            direction: rawDirection.flatMap(LiveDirection.init(rawValue:)),
            turnMode: rawTurnMode,
            tone: rawTone.flatMap(ToneRegister.init(rawValue:)),
            proModel: expectedReadyModel(rawProModel),
            proTts: rawProTts.flatMap(LiveTtsBackend.init(rawValue:)),
            liveStt: rawLiveStt.flatMap(LiveSttBackend.init(rawValue:))
        )
        return (data, expected)
    }

    private static func makeServerInputTranscript(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "inputTranscript"]
        let text: String? = rng.chance(3, outOf: 4) ? PropGen.randomText(&rng, maxTokens: 4) : nil
        if let text { payload["text"] = text }
        let turnId: Int? = rng.chance(3, outOf: 4) ? rng.int(in: -2...10_000) : nil
        if let turnId { payload["turnId"] = turnId }
        let sourceLang = Self.randomLangField(
            "sourceLang",
            candidates: ["en", "th", "et", "xx", ""],
            in: &payload,
            rng: &rng
        )
        let targetLang = Self.randomLangField(
            "targetLang",
            candidates: ["en", "th", "et", "xx", ""],
            in: &payload,
            rng: &rng
        )
        let provisional: Bool? = rng.chance(2, outOf: 3) ? rng.bool() : nil
        if let provisional { payload["provisional"] = provisional }
        let avgConfidence: Double? = rng.chance(2, outOf: 3) ? rng.double(in: 0...1) : nil
        if let avgConfidence { payload["avgConfidence"] = avgConfidence }
        let spans: [UncertainSpan]? = rng.chance(1, outOf: 2)
            ? (0..<rng.nextInt(3)).map { _ in randomSpan(&rng) }
            : nil
        if let spans { payload["uncertainSpans"] = try Self.jsonObject(spans) }
        let wpm: Double? = rng.chance(1, outOf: 2) ? rng.double(in: 0...300) : nil
        if let wpm { payload["speakingRateWpm"] = wpm }
        let echoFiltered: Bool? = rng.chance(1, outOf: 2) ? rng.bool() : nil
        if let echoFiltered { payload["echoFiltered"] = echoFiltered }
        let speakerId: String? = rng.chance(1, outOf: 2) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let speakerId { payload["speakerId"] = speakerId }
        let speakerLabel: String? = rng.chance(1, outOf: 2) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let speakerLabel { payload["speakerLabel"] = speakerLabel }
        let color: Int? = rng.chance(1, outOf: 2) ? rng.int(in: -1...8) : nil
        if let color { payload["speakerColorIndex"] = color }
        var expectedStatus: GatheringSpeakerVoiceStatus?
        if rng.chance(2, outOf: 3) {
            let raw = rng.pick(["preset", "cloning", "cloned", "failed", "bogus"])
            payload["speakerVoiceStatus"] = raw
            expectedStatus = GatheringSpeakerVoiceStatus(rawValue: raw)
        }
        let turnSeq: Int? = rng.chance(1, outOf: 2) ? rng.int(in: 0...5000) : nil
        if let turnSeq { payload["turn_seq"] = turnSeq }
        let segmentId: String? = rng.chance(1, outOf: 2) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let segmentId { payload["segment_id"] = segmentId }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .inputTranscript(
            text: text ?? "",
            turnId: turnId ?? 0,
            sourceLang: sourceLang,
            targetLang: targetLang,
            provisional: provisional ?? false,
            avgConfidence: avgConfidence,
            uncertainSpans: spans,
            speakingRateWpm: wpm,
            echoFiltered: echoFiltered ?? false,
            speakerId: speakerId,
            speakerLabel: speakerLabel,
            speakerColorIndex: color,
            speakerVoiceStatus: expectedStatus,
            turnSeq: turnSeq,
            segmentId: segmentId
        )
        return (data, expected)
    }

    private static func makeServerOutputTranscript(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "outputTranscript"]
        let text: String? = rng.chance(3, outOf: 4) ? PropGen.randomText(&rng, maxTokens: 4) : nil
        if let text { payload["text"] = text }
        let turnId: Int? = rng.chance(3, outOf: 4) ? rng.int(in: 0...10_000) : nil
        if let turnId { payload["turnId"] = turnId }
        let sourceLang = Self.randomLangField("sourceLang", in: &payload, rng: &rng)
        let targetLang = Self.randomLangField("targetLang", in: &payload, rng: &rng)
        let turnSeq: Int? = rng.chance(1, outOf: 2) ? rng.int(in: 0...5000) : nil
        if let turnSeq { payload["turn_seq"] = turnSeq }
        let segmentId: String? = rng.chance(1, outOf: 2) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let segmentId { payload["segment_id"] = segmentId }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .outputTranscript(
            text: text ?? "",
            turnId: turnId ?? 0,
            sourceLang: sourceLang,
            targetLang: targetLang,
            turnSeq: turnSeq,
            segmentId: segmentId
        )
        return (data, expected)
    }

    private static func makeServerAudio(_ rng: inout SeededPRNG) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "audio"]
        let audio: String? = rng.chance(3, outOf: 4) ? Self.randomBase64ish(&rng) : nil
        if let audio { payload["audio"] = audio }
        let turnId: Int? = rng.chance(3, outOf: 4) ? rng.int(in: 0...10_000) : nil
        if let turnId { payload["turnId"] = turnId }
        var expectedLang: LanguageCode?
        if rng.chance(2, outOf: 3) {
            let raw = rng.pick(["en", "th", "et", "xx"])
            payload["targetLang"] = raw
            expectedLang = LanguageCode(rawValue: raw)
        }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .audio(base64Pcm24k: audio ?? "", turnId: turnId ?? 0, targetLang: expectedLang)
        return (data, expected)
    }

    private static func makeServerHealth(_ rng: inout SeededPRNG) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "health"]
        let rawCode: String? = rng.chance(4, outOf: 5)
            ? rng.pick(Self.healthCodes.map(\.rawValue) + ["bogus_code"])
            : nil
        if let rawCode { payload["code"] = rawCode }
        let severity: String? = rng.chance(2, outOf: 3) ? rng.pick(["info", "warning", "error"]) : nil
        if let severity { payload["severity"] = severity }
        let message: String? = rng.chance(2, outOf: 3) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let message { payload["message"] = message }
        let detail: String? = rng.chance(1, outOf: 2) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let detail { payload["detail"] = detail }
        let atMs = Double(rng.int(in: 0...1_700_000_000)) * 1000.0
        payload["atMs"] = atMs
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame
        if let rawCode, let code = LiveHealthEventCode(rawValue: rawCode) {
            expected = .health(
                LiveHealthEvent(
                    code: code,
                    severity: severity ?? "info",
                    message: message,
                    detail: detail,
                    atMs: atMs
                )
            )
        } else {
            expected = .unknown("health")
        }
        return (data, expected)
    }

    private static func makeServerError(_ rng: inout SeededPRNG) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "error"]
        let errorValue = Self.randomOptionalStringPair(&rng)
        if errorValue.present, let value = errorValue.value { payload["error"] = value }
        let messageValue = Self.randomOptionalStringPair(&rng)
        if messageValue.present, let value = messageValue.value { payload["message"] = value }
        let fatal: Bool? = rng.chance(1, outOf: 2) ? rng.bool() : nil
        if let fatal { payload["fatal"] = fatal }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .error(
            message: Self.firstNonEmpty(errorValue.value, messageValue.value) ?? "Live voice connection interrupted.",
            fatal: fatal ?? false
        )
        return (data, expected)
    }

    private static func makeServerDevConfigAck(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "devConfigAck"]
        let keys: [String]? = rng.chance(2, outOf: 3)
            ? (0..<rng.nextInt(4)).map { _ in PropGen.randomText(&rng, maxTokens: 2) }
            : nil
        if let keys { payload["pendingRestartKeys"] = keys }
        let config: ServerDevConfig? = rng.chance(1, outOf: 2) ? Self.randomServerDevConfig(&rng) : nil
        if let config { payload["appliedDevConfig"] = try Self.jsonObject(config) }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .devConfigAck(
            pendingRestartKeys: keys ?? [],
            appliedDevConfig: config
        )
        return (data, expected)
    }

    private static func makeServerUnknown(_ rng: inout SeededPRNG) throws -> (data: Data, expected: ServerLiveFrame) {
        let type = "future_\(rng.int(in: 0...999))"
        let data = try JSONSerialization.data(withJSONObject: ["type": type, "extra": Self.randomJSONValue(&rng)])
        return (data, .unknown(type))
    }

    @Test("ServerLiveFrame decodes 900 seeded wire payloads to exact frame values")
    func serverFrameDecodingProperties() throws {
        let seed = Self.serverSeed
        var rng = SeededPRNG(seed: seed)
        let variants = 8
        var failure: String?

        for step in 0..<900 {
            let (data, expected): (Data, ServerLiveFrame)
            switch step % variants {
            case 0: (data, expected) = try Self.makeServerReady(&rng)
            case 1: (data, expected) = try Self.makeServerInputTranscript(&rng)
            case 2: (data, expected) = try Self.makeServerOutputTranscript(&rng)
            case 3: (data, expected) = try Self.makeServerAudio(&rng)
            case 4: (data, expected) = try Self.makeServerHealth(&rng)
            case 5: (data, expected) = try Self.makeServerError(&rng)
            case 6: (data, expected) = try Self.makeServerDevConfigAck(&rng)
            default: (data, expected) = try Self.makeServerUnknown(&rng)
            }
            do {
                let decoded = try ServerLiveFrame.decode(from: data)
                if decoded != expected {
                    failure = PropCheck.message(
                        seed: seed,
                        step: step,
                        "payload=\(String(decoding: data, as: UTF8.self)) decoded=\(PropGen.preview(decoded)) expected=\(PropGen.preview(expected))"
                    )
                    break
                }
            } catch {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "decode threw \(error) payload=\(String(decoding: data, as: UTF8.self))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    // MARK: - Golden fixture tests

    @Test("Golden ClientLiveFrame JSON fixtures")
    func goldenClientFrames() throws {
        #expect(try ClientLiveFrame.ping.encodeJSON() == #"{"type":"ping"}"#)
        #expect(try ClientLiveFrame.activityStart.encodeJSON() == #"{"type":"activityStart"}"#)
        #expect(try ClientLiveFrame.activityEnd.encodeJSON() == #"{"type":"activityEnd"}"#)
        #expect(try ClientLiveFrame.audioStreamEnd.encodeJSON() == #"{"type":"audioStreamEnd"}"#)
        #expect(try ClientLiveFrame.partnerProfile(nil).encodeJSON() == #"{"type":"partner_profile","partnerProfile":null}"#)
        #expect(try ClientLiveFrame.audio(base64Pcm: "AAAA").encodeJSON() == #"{"audio":"AAAA"}"#)

        let sessionInit = ClientLiveFrame.sessionInit(
            enSpeakerName: "Alex",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(vocabulary: ["Khao Soi"], corrections: []),
            recentContext: [ContextMessage(speaker: .en, originalText: "Hi", translatedText: "สวัสดี")],
            scenePreset: .dining,
            sessionGlossary: "tom yum",
            pausePacing: .relaxed,
            devConfig: nil,
            partnerProfile: nil
        )
        let expectedSessionInit = #"{"enSpeakerName":"Alex","pausePacing":"relaxed","recentContext":[{"originalText":"Hi","speaker":"en","translatedText":"สวัสดี"}],"scenePreset":"dining","sessionGlossary":"tom yum","speakerMemory":{"corrections":[],"vocabulary":["Khao Soi"]},"thSpeakerName":"May","type":"sessionInit"}"#
        #expect(
            try PropCheck.canonicalJSONString(sessionInit.encodeJSON())
                == PropCheck.canonicalJSONString(expectedSessionInit)
        )

        let progress = ClientLiveFrame.playbackProgress(
            turnId: 4,
            playedMs: 420,
            durationMs: 1800,
            text: nil,
            characterIndex: 12,
            audioEnded: false
        )
        let expectedProgress = #"{"audioEnded":false,"characterIndex":12,"durationMs":1800,"playedMs":420,"turnId":4,"type":"playback_progress"}"#
        #expect(
            try PropCheck.canonicalJSONString(progress.encodeJSON())
                == PropCheck.canonicalJSONString(expectedProgress)
        )

        #expect(
            try PropCheck.canonicalJSONString(ClientLiveFrame.devConfigUpdate(nil).encodeJSON())
                == PropCheck.canonicalJSONString(#"{"devConfig":{},"type":"devConfigUpdate"}"#)
        )

        // Audio fast path must escape quotes/backslashes/control characters safely.
        let tricky = "a\"b\\c\nd"
        let trickyData = Data(try ClientLiveFrame.audio(base64Pcm: tricky).encodeJSON().utf8)
        let object = try #require(JSONSerialization.jsonObject(with: trickyData) as? [String: Any])
        #expect(object["audio"] as? String == tricky)
        #expect(object.count == 1)
    }

    @Test("Golden ServerLiveFrame decoding fixtures and Codable model serialization")
    func goldenServerAndModelFixtures() throws {
        var config = ServerDevConfig()
        config.sonioxRegion = "eu"

        let readyJSON = #"{"type":"ready","model":"soniox-helium","liveModel":"gemini-4-helium","liveTts":"gemini-3.8-tts","sttRegion":"eu","engine":"v2","engineSubMode":"duplex","appliedDevConfig":{"sonioxRegion":"eu"}}"#
        #expect(
            try ServerLiveFrame.decode(from: Data(readyJSON.utf8))
                == .ready(
                    model: "soniox-helium",
                    liveModel: .gemini4Helium,
                    liveTts: .gemini38Tts,
                    sttRegion: "eu",
                    engine: "v2",
                    engineSubMode: "duplex",
                    appliedDevConfig: config
                )
        )

        let inputJSON = #"{"type":"inputTranscript","text":"ขอบคุณครับ","turnId":3,"sourceLang":"th","targetLang":"en","provisional":false,"avgConfidence":0.75,"uncertainSpans":[{"start":0,"end":6,"text":"ขอบคุณ","confidence":0.5}],"speakingRateWpm":140,"echoFiltered":true,"speakerId":"spk_1","speakerLabel":"May","speakerColorIndex":1,"speakerVoiceStatus":"cloned","turn_seq":8,"segment_id":"seg-1"}"#
        #expect(
            try ServerLiveFrame.decode(from: Data(inputJSON.utf8))
                == .inputTranscript(
                    text: "ขอบคุณครับ",
                    turnId: 3,
                    sourceLang: .th,
                    targetLang: .en,
                    provisional: false,
                    avgConfidence: 0.75,
                    uncertainSpans: [UncertainSpan(start: 0, end: 6, text: "ขอบคุณ", confidence: 0.5)],
                    speakingRateWpm: 140,
                    echoFiltered: true,
                    speakerId: "spk_1",
                    speakerLabel: "May",
                    speakerColorIndex: 1,
                    speakerVoiceStatus: .cloned,
                    turnSeq: 8,
                    segmentId: "seg-1"
                )
        )

        let completeJSON = #"{"type":"turnComplete","empty":false,"turnId":3,"sourceLang":"en","targetLang":"th","echoFiltered":false,"telemetry":{"turnId":3,"e2eMs":812.5}}"#
        var telemetry = LiveTurnTelemetry()
        telemetry.turnId = 3
        telemetry.e2eMs = 812.5
        #expect(
            try ServerLiveFrame.decode(from: Data(completeJSON.utf8))
                == .turnComplete(
                    empty: false,
                    turnId: 3,
                    sourceLang: .en,
                    targetLang: .th,
                    echoFiltered: false,
                    avgConfidence: nil,
                    uncertainSpans: nil,
                    speakingRateWpm: nil,
                    speakerId: nil,
                    speakerLabel: nil,
                    speakerColorIndex: nil,
                    speakerVoiceStatus: nil,
                    telemetry: telemetry,
                    turnSeq: nil,
                    segmentId: nil
                )
        )

        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"guardrail_event","turnId":4,"atMs":1234}"#.utf8))
                == .guardrailEvent(
                    turnId: 4,
                    reason: "meta_commentary",
                    detail: nil,
                    action: "rejected",
                    targetLang: nil,
                    atMs: 1234
                )
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"bargeIn","turnId":4,"sourceLang":"en","text":"Wait"}"#.utf8))
                == .bargeIn(turnId: 4, sourceLang: .en, text: "Wait")
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"health","code":"aec_off","message":"AEC off","atMs":500}"#.utf8))
                == .health(LiveHealthEvent(code: .aecOff, severity: "info", message: "AEC off", detail: nil, atMs: 500))
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"health","code":"future_health","atMs":500}"#.utf8))
                == .unknown("health")
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"devTelemetry"}"#.utf8))
                == .devTelemetry(LiveTurnTelemetry())
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"devConfigAck","pendingRestartKeys":["a","b"],"appliedDevConfig":{"sonioxRegion":"eu"}}"#.utf8))
                == .devConfigAck(pendingRestartKeys: ["a", "b"], appliedDevConfig: config)
        )
        let speakerJSON = #"{"type":"gatheringSpeaker","speaker":{"speakerId":"spk_1","label":"Speaker 1","customName":"Somchai","gender":"male","estimatedPitchHz":120.5,"geminiVoiceName":"Puck","sonioxVoiceName":"Adrian","clonedVoiceId":"clone-1","voiceStatus":"cloned","colorIndex":2,"speechDurationMs":4500}}"#
        #expect(
            try ServerLiveFrame.decode(from: Data(speakerJSON.utf8))
                == .gatheringSpeaker(
                    GatheringSpeakerProfile(
                        speakerId: "spk_1",
                        label: "Speaker 1",
                        customName: "Somchai",
                        gender: .male,
                        estimatedPitchHz: 120.5,
                        geminiVoiceName: "Puck",
                        sonioxVoiceName: "Adrian",
                        clonedVoiceId: "clone-1",
                        voiceStatus: .cloned,
                        colorIndex: 2,
                        speechDurationMs: 4500
                    )
                )
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"gatheringSpeaker"}"#.utf8))
                == .unknown("gatheringSpeaker")
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"error","error":"   ","message":"boom","fatal":true}"#.utf8))
                == .error(message: "boom", fatal: true)
        )
        #expect(try ServerLiveFrame.decode(from: Data(#"{"type":"pong"}"#.utf8)) == .pong)
        #expect(try ServerLiveFrame.decode(from: Data(#"{"type":"futureFrame"}"#.utf8)) == .unknown("futureFrame"))

        // Golden Codable model serialization.
        let response = TranslateResponseDTO(
            translation: "สวัสดี",
            phonetic: "sà-wàt",
            alternatives: ["หวัดดี"],
            detectedSourceLang: .en,
            targetLang: .th,
            status: "noop_same_language"
        )
        let responseJSON = #"{"alternatives":["หวัดดี"],"detectedSourceLang":"en","phonetic":"sà-wàt","status":"noop_same_language","targetLang":"th","translation":"สวัสดี"}"#
        #expect(try PropCheck.canonicalJSON(response) == PropCheck.canonicalJSONString(responseJSON))

        let profile = PartnerProfile(
            politeParticle: .khrap,
            register: .formal,
            customGlossary: ["Khao Soi": "ข้าวซอย"]
        )
        let profileJSON = #"{"customGlossary":{"Khao Soi":"ข้าวซอย"},"politeParticle":"khrap","register":"formal"}"#
        #expect(try PropCheck.canonicalJSON(profile) == PropCheck.canonicalJSONString(profileJSON))

        // Golden tolerant decode fixture.
        let tolerantTurn = try JSONDecoder().decode(
            ConversationTurn.self,
            from: Data(#"{"id":"t1","speaker":"bad","sourceLang":"th","targetLang":"bad","originalText":"สวัสดี","translatedText":17,"tone":"unknown","timestamp":"yesterday"}"#.utf8)
        )
        #expect(tolerantTurn.id == "t1")
        #expect(tolerantTurn.sourceLang == .th)
        #expect(tolerantTurn.targetLang == .en)
        #expect(tolerantTurn.speaker == .th)
        #expect(tolerantTurn.tone == .couple)
        #expect(tolerantTurn.originalText == "สวัสดี")
        #expect(tolerantTurn.translatedText == "")
    }

    @Test("Additive ready sid parsing stays backward compatible with frozen fixtures")
    func additiveReadySidParsing() throws {
        let withSid = Data(#"{"type":"ready","model":"soniox","sid":"ABCD1234"}"#.utf8)
        #expect(ServerLiveFrame.readySessionId(from: withSid) == "abcd1234")
        #expect(
            try ServerLiveFrame.decode(from: withSid)
                == .ready(model: "soniox", liveModel: nil, liveTts: nil, sttRegion: nil)
        )

        let alphaSid = Data(#"{"type":"ready","model":"soniox","sid":"abc-123_x"}"#.utf8)
        #expect(ServerLiveFrame.readySessionId(from: alphaSid) == nil)
        let tooLong = Data(#"{"type":"ready","model":"soniox","sid":"0123456789abcdef0123456789abcdef0"}"#.utf8)
        #expect(ServerLiveFrame.readySessionId(from: tooLong) == nil)
        let nonReady = Data(#"{"type":"pong","sid":"abcd1234"}"#.utf8)
        #expect(ServerLiveFrame.readySessionId(from: nonReady) == nil)
        let absent = Data(#"{"type":"ready","model":"soniox"}"#.utf8)
        #expect(ServerLiveFrame.readySessionId(from: absent) == nil)
    }

    @Test("Optional STT processing/finalization lag telemetry fields decode losslessly")
    func additiveSttLagTelemetryFields() throws {
        let telemetry = try JSONDecoder().decode(
            LiveTurnTelemetry.self,
            from: Data(#"{"turnId":9,"sttLagMs":12,"sttProcLagMs":33.5,"sttFinalLagMs":48.25,"dropReason":null}"#.utf8)
        )
        #expect(telemetry.sttLagMs == 12)
        #expect(telemetry.sttProcLagMs == 33.5)
        #expect(telemetry.sttFinalLagMs == 48.25)

        let encoded = try JSONEncoder().encode(telemetry)
        let decoded = try JSONDecoder().decode(LiveTurnTelemetry.self, from: encoded)
        #expect(decoded == telemetry)

        // Malformed field degrades lossily to nil instead of rejecting the turn frame.
        let malformed = try JSONDecoder().decode(
            LiveTurnTelemetry.self,
            from: Data(#"{"turnId":9,"sttProcLagMs":"lag","sttFinalLagMs":48.25}"#.utf8)
        )
        #expect(malformed.sttProcLagMs == nil)
        #expect(malformed.sttFinalLagMs == 48.25)
    }

    // MARK: - Characterized Wave 2 server variants

    private static func makeServerTurnProgress(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "turnProgress"]
        let turnId: Int? = rng.chance(3, outOf: 4) ? rng.int(in: -5...10_000) : nil
        if let turnId { payload["turnId"] = turnId }
        if rng.chance(1, outOf: 8) { payload["turnId"] = NSNull() }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expectedTurnId: Int? = (payload["turnId"] is NSNull) ? nil : turnId
        return (data, .turnProgress(turnId: expectedTurnId ?? 0))
    }

    private static func makeServerTurnComplete(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "turnComplete"]
        let empty: Bool? = rng.bool() ? rng.bool() : nil
        if let empty { payload["empty"] = empty }
        let turnId: Int? = rng.bool() ? rng.int(in: 0...50_000) : nil
        if let turnId { payload["turnId"] = turnId }
        func langField(_ key: String) -> LanguageCode? {
            guard rng.chance(2, outOf: 3) else { return nil }
            let raw = rng.pick(["en", "th", "et", "xx"])
            payload[key] = raw
            return LanguageCode(rawValue: raw)
        }
        let sourceLang = langField("sourceLang")
        let targetLang = langField("targetLang")
        let echoFiltered: Bool? = rng.bool() ? rng.bool() : nil
        if let echoFiltered { payload["echoFiltered"] = echoFiltered }
        let avgConfidence: Double? = rng.bool() ? rng.double(in: 0...1) : nil
        if let avgConfidence { payload["avgConfidence"] = avgConfidence }
        let spans: [UncertainSpan]? = rng.bool()
            ? (0..<rng.nextInt(3)).map { _ in randomSpan(&rng) }
            : nil
        if let spans {
            payload["uncertainSpans"] = try spans.map { try jsonObject($0) }
        }
        let speakingRateWpm: Double? = rng.bool() ? rng.double(in: 0...300) : nil
        if let speakingRateWpm { payload["speakingRateWpm"] = speakingRateWpm }
        let speakerId = PropGen.randomOptionalString(&rng, maxTokens: 2)
        if let speakerId { payload["speakerId"] = speakerId }
        let speakerLabel = PropGen.randomOptionalString(&rng, maxTokens: 2)
        if let speakerLabel { payload["speakerLabel"] = speakerLabel }
        let speakerColorIndex: Int? = rng.bool() ? rng.int(in: -2...20) : nil
        if let speakerColorIndex { payload["speakerColorIndex"] = speakerColorIndex }
        let rawStatus: String? = rng.chance(1, outOf: 3)
            ? rng.pick(["preset", "cloning", "cloned", "failed", "bogus"])
            : nil
        if let rawStatus { payload["speakerVoiceStatus"] = rawStatus }
        let telemetry: LiveTurnTelemetry? = rng.bool() ? randomTelemetry(&rng) : nil
        if let telemetry { payload["telemetry"] = try jsonObject(telemetry) }
        let turnSeq: Int? = rng.bool() ? rng.int(in: 0...100_000) : nil
        if let turnSeq { payload["turn_seq"] = turnSeq }
        let segmentId = PropGen.randomOptionalString(&rng, maxTokens: 2)
        if let segmentId { payload["segment_id"] = segmentId }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .turnComplete(
            empty: empty ?? false,
            turnId: turnId ?? 0,
            sourceLang: sourceLang,
            targetLang: targetLang,
            echoFiltered: echoFiltered ?? false,
            avgConfidence: avgConfidence,
            uncertainSpans: spans,
            speakingRateWpm: speakingRateWpm,
            speakerId: speakerId,
            speakerLabel: speakerLabel,
            speakerColorIndex: speakerColorIndex,
            speakerVoiceStatus: rawStatus.flatMap(GatheringSpeakerVoiceStatus.init(rawValue:)),
            telemetry: telemetry,
            turnSeq: turnSeq,
            segmentId: segmentId
        )
        return (data, expected)
    }

    private static func makeServerGuardrailEvent(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "guardrail_event"]
        let turnId: Int? = rng.bool() ? rng.int(in: -1...5_000) : nil
        if let turnId { payload["turnId"] = turnId }
        let reason: String? = rng.chance(2, outOf: 3) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let reason { payload["reason"] = reason }
        let detail = PropGen.randomOptionalString(&rng, maxTokens: 3)
        if let detail { payload["detail"] = detail }
        let action: String? = rng.chance(2, outOf: 3) ? PropGen.randomText(&rng, maxTokens: 2) : nil
        if let action { payload["action"] = action }
        let rawTarget: String? = rng.chance(2, outOf: 3) ? rng.pick(["en", "th", "et", "xx"]) : nil
        if let rawTarget { payload["targetLang"] = rawTarget }
        let atMs: Double? = rng.bool() ? PropGen.randomTimestamp(&rng) : nil
        if let atMs { payload["atMs"] = atMs }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .guardrailEvent(
            turnId: turnId,
            reason: reason ?? "meta_commentary",
            detail: detail,
            action: action ?? "rejected",
            targetLang: rawTarget.flatMap(LanguageCode.init(rawValue:)),
            atMs: atMs
        )
        return (data, expected)
    }

    private static func makeServerBargeIn(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "bargeIn"]
        let turnId: Int? = rng.bool() ? rng.int(in: 0...5_000) : nil
        if let turnId { payload["turnId"] = turnId }
        let rawSource: String? = rng.chance(2, outOf: 3) ? rng.pick(["en", "th", "et", "xx"]) : nil
        if let rawSource { payload["sourceLang"] = rawSource }
        let text = PropGen.randomOptionalString(&rng, maxTokens: 3)
        if let text { payload["text"] = text }
        let data = try JSONSerialization.data(withJSONObject: payload)
        let expected: ServerLiveFrame = .bargeIn(
            turnId: turnId,
            sourceLang: rawSource.flatMap(LanguageCode.init(rawValue:)),
            text: text
        )
        return (data, expected)
    }

    private static func makeServerDevTelemetry(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "devTelemetry"]
        let telemetry: LiveTurnTelemetry? = rng.chance(4, outOf: 5) ? randomTelemetry(&rng) : nil
        if let telemetry { payload["telemetry"] = try jsonObject(telemetry) }
        let data = try JSONSerialization.data(withJSONObject: payload)
        return (data, .devTelemetry(telemetry ?? LiveTurnTelemetry()))
    }

    private static func makeServerGatheringSpeaker(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        var payload: [String: Any] = ["type": "gatheringSpeaker"]
        if rng.chance(3, outOf: 4) {
            let profile = randomGatheringProfile(&rng)
            payload["speaker"] = try jsonObject(profile)
            return (try JSONSerialization.data(withJSONObject: payload), .gatheringSpeaker(profile))
        }
        return (try JSONSerialization.data(withJSONObject: payload), .unknown("gatheringSpeaker"))
    }

    private static func makeServerPong(
        _ rng: inout SeededPRNG
    ) throws -> (data: Data, expected: ServerLiveFrame) {
        let payload: [String: Any] = ["type": "pong", "extra": Self.randomJSONValue(&rng)]
        let data = try JSONSerialization.data(withJSONObject: payload)
        return (data, .pong)
    }

    @Test("Remaining ServerLiveFrame variants decode 700 seeded payloads to exact frames")
    func serverFrameRemainingVariantsProperties() throws {
        let seed: UInt64 = 0x5749_5245_0000_0006
        var rng = SeededPRNG(seed: seed)
        var failure: String?
        let variants = 7

        for step in 0..<700 {
            let (data, expected): (Data, ServerLiveFrame)
            switch step % variants {
            case 0: (data, expected) = try Self.makeServerTurnProgress(&rng)
            case 1: (data, expected) = try Self.makeServerTurnComplete(&rng)
            case 2: (data, expected) = try Self.makeServerGuardrailEvent(&rng)
            case 3: (data, expected) = try Self.makeServerBargeIn(&rng)
            case 4: (data, expected) = try Self.makeServerDevTelemetry(&rng)
            case 5: (data, expected) = try Self.makeServerGatheringSpeaker(&rng)
            default: (data, expected) = try Self.makeServerPong(&rng)
            }
            do {
                let decoded = try ServerLiveFrame.decode(from: data)
                if decoded != expected {
                    failure = PropCheck.message(
                        seed: seed,
                        step: step,
                        "payload=\(String(decoding: data, as: UTF8.self)) decoded=\(PropGen.preview(decoded)) expected=\(PropGen.preview(expected))"
                    )
                    break
                }
            } catch {
                failure = PropCheck.message(
                    seed: seed,
                    step: step,
                    "decode threw \(error) payload=\(String(decoding: data, as: UTF8.self))"
                )
                break
            }
        }
        PropCheck.expectNoFailure(failure)
    }

    @Test("Ready optional fields decode, legacy proModel maps, and invalid enum strings become nil")
    func readyOptionalFieldsAndLegacyMapping() throws {
        var config = ServerDevConfig()
        config.sonioxRegion = "eu"
        config.maxEndpointDelayMs = 1500
        let fullJSON = #"{"type":"ready","model":"soniox-helium","liveModel":"gemini-4-live","liveTts":"soniox-tts-rt-v2","sttRegion":"eu","engine":"v2","engineSubMode":"duplex","appliedDevConfig":{"sonioxRegion":"eu","maxEndpointDelayMs":1500},"direction":"et-to-th","turnMode":"auto","tone":"polite","proModel":"gemini-4-live","proTts":"gemini-3.8-tts","liveStt":"gemini-transcribe-live-1"}"#
        #expect(
            try ServerLiveFrame.decode(from: Data(fullJSON.utf8))
                == .ready(
                    model: "soniox-helium",
                    liveModel: .geminiLive1,
                    liveTts: .sonioxTtsRtV2,
                    sttRegion: "eu",
                    engine: "v2",
                    engineSubMode: "duplex",
                    appliedDevConfig: config,
                    direction: .etToTh,
                    turnMode: "auto",
                    tone: .polite,
                    proModel: .geminiLive1,
                    proTts: .gemini38Tts,
                    liveStt: .geminiTranscribeLive1
                )
        )

        let directions: [(String, LiveDirection)] = [
            ("auto", .auto),
            ("en-to-th", .enToTh),
            ("th-to-en", .thToEn),
            ("et-to-th", .etToTh),
            ("th-to-et", .thToEt),
        ]
        for (raw, expected) in directions {
            let json = #"{"type":"ready","direction":"\#(raw)"}"#
            #expect(
                try ServerLiveFrame.decode(from: Data(json.utf8))
                    == .ready(
                        model: "",
                        liveModel: nil,
                        liveTts: nil,
                        sttRegion: nil,
                        direction: expected
                    )
            )
        }

        let tones: [(String, ToneRegister)] = [
            ("couple", .couple),
            ("casual", .casual),
            ("polite", .polite),
        ]
        for (raw, expected) in tones {
            let json = #"{"type":"ready","tone":"\#(raw)"}"#
            #expect(
                try ServerLiveFrame.decode(from: Data(json.utf8))
                    == .ready(
                        model: "",
                        liveModel: nil,
                        liveTts: nil,
                        sttRegion: nil,
                        tone: expected
                    )
            )
        }

        let unknownJSON = #"{"type":"ready","model":"m","liveModel":"unknown","liveTts":"unknown","direction":"bad","turnMode":"manual","tone":"bad","proModel":"unknown","proTts":"unknown","liveStt":"unknown"}"#
        #expect(
            try ServerLiveFrame.decode(from: Data(unknownJSON.utf8))
                == .ready(
                    model: "m",
                    liveModel: nil,
                    liveTts: nil,
                    sttRegion: nil,
                    turnMode: "manual",
                    proModel: nil,
                    proTts: nil,
                    liveStt: nil
                )
        )

        let nullJSON = #"{"type":"ready","model":null,"liveModel":null,"liveTts":null,"direction":null,"tone":null,"proModel":null,"proTts":null,"liveStt":null}"#
        #expect(
            try ServerLiveFrame.decode(from: Data(nullJSON.utf8))
                == .ready(model: "", liveModel: nil, liveTts: nil, sttRegion: nil)
        )

        // Wrong JSON types on optional ready fields throw instead of silently defaulting.
        let malformed = [
            #"{"type":"ready","direction":42}"#,
            #"{"type":"ready","turnMode":42}"#,
            #"{"type":"ready","appliedDevConfig":[]}"#,
        ]
        for json in malformed {
            do {
                _ = try ServerLiveFrame.decode(from: Data(json.utf8))
                Issue.record("Expected decode error for \(json)")
            } catch {
                // Expected DecodingError.
            }
        }
    }

    @Test("turnProgress decodes ids/defaults and health missing atMs falls back to wall clock")
    func turnProgressHealthAndDefaults() throws {
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"turnProgress","turnId":7}"#.utf8))
                == .turnProgress(turnId: 7)
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"turnProgress"}"#.utf8))
                == .turnProgress(turnId: 0)
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"turnProgress","turnId":null}"#.utf8))
                == .turnProgress(turnId: 0)
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"turnProgress","turnId":-3,"extra":1}"#.utf8))
                == .turnProgress(turnId: -3)
        )
        do {
            _ = try ServerLiveFrame.decode(from: Data(#"{"type":"turnProgress","turnId":"7"}"#.utf8))
            Issue.record("Expected type mismatch for string turnId")
        } catch {
            // Expected DecodingError.
        }
    }

    @Test("health missing or null atMs falls back to wall clock and defaults severity")
    func healthMissingAtMsFallback() throws {
        for json in [
            #"{"type":"health","code":"aec_off"}"#,
            #"{"type":"health","code":"aec_off","atMs":null}"#,
        ] {
            let before = Date().timeIntervalSince1970 * 1000
            let frame = try ServerLiveFrame.decode(from: Data(json.utf8))
            let after = Date().timeIntervalSince1970 * 1000
            guard case .health(let event) = frame else {
                Issue.record("Expected health frame for \(json)")
                continue
            }
            #expect(event.code == .aecOff)
            #expect(event.severity == "info")
            #expect(event.message == nil)
            #expect(event.detail == nil)
            let atMs = try #require(event.atMs)
            #expect(atMs >= before)
            #expect(atMs <= after)
        }

        // Explicit 0 is preserved and never replaced by wall clock.
        #expect(
            try ServerLiveFrame.decode(
                from: Data(#"{"type":"health","code":"echo_leak","severity":"warning","message":"leak","detail":"d","atMs":0}"#.utf8)
            ) == .health(
                LiveHealthEvent(
                    code: .echoLeak,
                    severity: "warning",
                    message: "leak",
                    detail: "d",
                    atMs: 0
                )
            )
        )
        // Explicit empty severity is preserved (only nil defaults to "info").
        #expect(
            try ServerLiveFrame.decode(
                from: Data(#"{"type":"health","code":"mic_low","severity":"","atMs":7}"#.utf8)
            ) == .health(
                LiveHealthEvent(code: .micLow, severity: "", atMs: 7)
            )
        )
        // Missing/null/unknown codes degrade to .unknown("health").
        for json in [
            #"{"type":"health"}"#,
            #"{"type":"health","code":null,"atMs":500}"#,
            #"{"type":"health","code":"future_health","atMs":500}"#,
        ] {
            #expect(try ServerLiveFrame.decode(from: Data(json.utf8)) == .unknown("health"))
        }
        // All known health codes map through.
        for code in Self.healthCodes {
            let frame = try ServerLiveFrame.decode(
                from: Data(#"{"type":"health","code":"\#(code.rawValue)","atMs":1}"#.utf8)
            )
            guard case .health(let event) = frame else {
                Issue.record("Expected health for \(code.rawValue)")
                continue
            }
            #expect(event.code == code)
        }
        do {
            _ = try ServerLiveFrame.decode(from: Data(#"{"type":"health","code":42}"#.utf8))
            Issue.record("Expected type mismatch for numeric health code")
        } catch {
            // Expected DecodingError.
        }
    }

    @Test("guardrail_event and bargeIn honor defaults and optional field shapes")
    func guardrailAndBargeInDecoding() throws {
        #expect(
            try ServerLiveFrame.decode(
                from: Data(#"{"type":"guardrail_event","turnId":4,"reason":"script_purity","detail":"d","action":"replaced","targetLang":"et","atMs":99}"#.utf8)
            ) == .guardrailEvent(
                turnId: 4,
                reason: "script_purity",
                detail: "d",
                action: "replaced",
                targetLang: .et,
                atMs: 99
            )
        )
        #expect(
            try ServerLiveFrame.decode(
                from: Data(#"{"type":"guardrail_event","turnId":null,"reason":null,"detail":null,"action":null,"targetLang":"xx","atMs":0}"#.utf8)
            ) == .guardrailEvent(
                turnId: nil,
                reason: "meta_commentary",
                detail: nil,
                action: "rejected",
                targetLang: nil,
                atMs: 0
            )
        )
        #expect(
            try ServerLiveFrame.decode(from: Data(#"{"type":"bargeIn"}"#.utf8))
                == .bargeIn(turnId: nil, sourceLang: nil, text: nil)
        )
        #expect(
            try ServerLiveFrame.decode(
                from: Data(#"{"type":"bargeIn","turnId":-1,"sourceLang":"xx","text":null}"#.utf8)
            ) == .bargeIn(turnId: -1, sourceLang: nil, text: nil)
        )
    }
}

@Suite("Playback progress tracker Sprint 25 terminal safety")
struct LivePlaybackProgressTrackerTerminalTests {
    @Test("forceFinalize emits terminal audioEnded and removes a pending turn")
    func forceFinalizePendingTurn() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 4, chunkMs: 300, nowMs: 0, text: "hello")
        let forced = tracker.forceFinalize(turnId: 4)
        #expect(forced?.turnId == 4)
        #expect(forced?.audioEnded == true)
        #expect(forced?.durationMs == 300)
        #expect(forced?.text == "hello")
        #expect(!tracker.hasPendingTurns)
        #expect(tracker.forceFinalize(turnId: 4) == nil)
    }

    @Test("drainAllAsEnded finalizes every pending turn in FIFO order")
    func drainAllAsEndedFIFO() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 1, chunkMs: 200, nowMs: 0, text: "one")
        tracker.recordChunk(turnId: 2, chunkMs: 400, nowMs: 0, text: "two")
        tracker.markStreamCompleted(turnId: 1)
        let ended = tracker.drainAllAsEnded()
        #expect(ended.map(\.turnId) == [1, 2])
        #expect(ended.allSatisfy { $0.audioEnded })
        #expect(ended[0].text == "one")
        #expect(ended[1].durationMs == 400)
        #expect(!tracker.hasPendingTurns)
    }

    @Test("stalled completed chunks finalize after bounded grace when playback never starts")
    func stalledCompletedChunksFinalizeAfterGrace() {
        var tracker = LivePlaybackProgressTracker()
        tracker.recordChunk(turnId: 8, chunkMs: 500, nowMs: 1_000, text: "hello")
        #expect(tracker.markStreamCompleted(turnId: 8, nowMs: 1_000) == nil)
        #expect(tracker.tick(nowMs: 1_500).isEmpty)
        #expect(tracker.hasPendingTurns)
        let final = tracker.tick(nowMs: 1_000 + LivePlaybackProgressTracker.streamCompletedPlaybackGraceMs)
        #expect(final.count == 1)
        #expect(final[0].turnId == 8)
        #expect(final[0].audioEnded == true)
        #expect(final[0].text == "hello")
        #expect(!tracker.hasPendingTurns)
    }
}
