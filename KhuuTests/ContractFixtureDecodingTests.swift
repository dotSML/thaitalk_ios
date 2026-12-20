import KhuuCore
import Foundation
import XCTest

/// Loads and decodes all 9 shared JSON contract fixtures from the root
/// `contracts/fixtures/v1/*.json` directory, bundled into `KhuuTests` resources
/// by `project.yml`, guaranteeing Swift DTOs & wire codecs never drift from the contract.
final class ContractFixtureDecodingTests: XCTestCase {
    private func loadFixtureData(_ name: String) throws -> Data {
        let bundle = Bundle(for: ContractFixtureDecodingTests.self)
        let base = (name as NSString).deletingPathExtension
        let ext = (name as NSString).pathExtension
        if let url = bundle.url(forResource: base, withExtension: ext, subdirectory: "v1") {
            return try Data(contentsOf: url)
        }
        if let url = bundle.url(forResource: base, withExtension: ext) {
            return try Data(contentsOf: url)
        }
        XCTFail("Missing bundled contract fixture: \(name)")
        throw NSError(domain: "ContractFixtures", code: 404)
    }

    func testDecodeHttpLiveCapabilitiesFixture() throws {
        let data = try loadFixtureData("http_live_capabilities.json")
        let caps = try JSONDecoder().decode(LiveCapabilities.self, from: data)
        XCTAssertTrue(caps.providers.soniox)
        XCTAssertTrue(caps.providers.gemini)
        XCTAssertFalse(caps.providers.anthropic)
        XCTAssertFalse(caps.providers.openrouter)
        XCTAssertTrue(caps.providers.apple)
        XCTAssertEqual(caps.defaultModel, .sonioxGeminiPolish)
        XCTAssertEqual(caps.models.count, 12)
        XCTAssertTrue(caps.models.contains { $0.id == .sonioxStsV6 && $0.pipeline == .sonioxDirect })
        XCTAssertTrue(caps.models.contains { $0.id == .sonioxGeminiPolish && $0.pipeline == .sonioxGeminiPolish })
        XCTAssertTrue(caps.models.contains { $0.id == .geminiLiveTranslate && $0.pipeline == .geminiLiveTranslate })
        XCTAssertTrue(caps.models.contains {
            $0.id == .geminiLive1 &&
            $0.pipeline == .geminiLiveNative &&
            $0.supportsSttSelection == true
        })
        XCTAssertTrue(caps.models.contains {
            $0.id == .geminiLive1Full &&
            $0.pipeline == .geminiLiveNativeFull &&
            $0.supportsSttSelection == false &&
            $0.available == true
        })
        XCTAssertTrue(caps.models.contains {
            $0.id == .geminiLiveDuplex1 &&
            $0.pipeline == .geminiLiveDuplex &&
            $0.experimental == true &&
            $0.supportsSttSelection == false
        })
        XCTAssertTrue(caps.models.contains { $0.id == .appleOffline && $0.pipeline == .appleOffline })
        XCTAssertTrue(caps.models.contains {
            $0.id == .gpt6LunaFast &&
            $0.provider == .openrouter &&
            $0.pipeline == .llmTts &&
            $0.available == false &&
            $0.supportsGathering == true
        })
        XCTAssertEqual(caps.defaultTts, .sonioxTtsRtV2)
        XCTAssertEqual(caps.ttsBackends.count, 2)
        XCTAssertEqual(caps.defaultStt, .sonioxSttRtV6)
        XCTAssertEqual(caps.sttBackends.count, 2)
        XCTAssertTrue(caps.sttBackends.contains {
            $0.id == .geminiTranscribeLive1 &&
            $0.available == true &&
            $0.supportsDiarization == false
        })
        XCTAssertEqual(caps.defaultProModel, .sonioxGeminiPolish)
        XCTAssertEqual(caps.proModels?.count, 4)
        XCTAssertTrue(caps.proModels?.contains { $0.id == .gpt6LunaFast && $0.provider == "openrouter" } == true)
        XCTAssertEqual(caps.devConfigEnabled, true)

        // Older server payloads without the OpenRouter flags still decode cleanly.
        let legacyProviders = try JSONDecoder().decode(
            LiveCapabilitiesProviders.self,
            from: Data(#"{"soniox":true,"gemini":false,"anthropic":true,"apple":true}"#.utf8)
        )
        XCTAssertFalse(legacyProviders.openrouter)
        XCTAssertTrue(legacyProviders.anthropic)
    }

    func testDecodeHttpTranslateFixture() throws {
        struct Pair: Decodable {
            let request: TranslateRequestDTO
            let response: TranslateResponseDTO
        }
        let data = try loadFixtureData("http_translate.json")
        let pair = try JSONDecoder().decode(Pair.self, from: data)
        XCTAssertEqual(pair.request.sourceLang, .en)
        XCTAssertEqual(pair.request.targetLang, .th)
        XCTAssertEqual(pair.request.speakerMemory?.corrections.count, 1)
        XCTAssertEqual(pair.request.partnerProfile?.politeParticle, .khrap)
        XCTAssertEqual(pair.request.partnerProfile?.register, .polite)
        XCTAssertFalse(pair.response.translation.isEmpty)
        XCTAssertFalse(pair.response.phonetic.isEmpty)
        XCTAssertEqual(pair.response.alternatives.count, 1)
        XCTAssertEqual(pair.response.detectedSourceLang, .en)
        XCTAssertEqual(pair.response.targetLang, .th)
        XCTAssertEqual(pair.response.status, "translated")
        XCTAssertFalse(pair.response.isNoop)
    }

    func testDecodeHttpVoiceTurnFixture() throws {
        struct Pair: Decodable {
            let request: VoiceTurnRequestDTO
            let response: VoiceTurnResponseDTO
        }
        let data = try loadFixtureData("http_voice_turn.json")
        let pair = try JSONDecoder().decode(Pair.self, from: data)
        XCTAssertEqual(pair.request.mimeType, "audio/wav")
        XCTAssertEqual(pair.request.targetLang, .th)
        XCTAssertEqual(pair.response.transcript, "I am hungry")
        XCTAssertEqual(pair.response.detectedSourceLang, .en)
        XCTAssertNotNil(pair.response.audioBase64)
        XCTAssertEqual(pair.response.audioMimeType, "audio/wav")
    }

    func testDecodeHttpTTSFixture() throws {
        struct Pair: Decodable {
            let request: TTSRequestDTO
            let response: TTSResponseDTO
        }
        let data = try loadFixtureData("http_tts.json")
        let pair = try JSONDecoder().decode(Pair.self, from: data)
        XCTAssertEqual(pair.request.targetLang, .th)
        XCTAssertEqual(pair.request.voiceGender, .male)
        XCTAssertEqual(pair.response.mimeType, "audio/wav")
        XCTAssertNotNil(Data(base64Encoded: pair.response.audioBase64))
    }

    func testDecodeHttpPhoneticEnrichFixture() throws {
        struct Pair: Decodable {
            let request: PhoneticEnrichRequestDTO
            let response: PhoneticEnrichResponseDTO
        }
        let data = try loadFixtureData("http_phonetic_enrich.json")
        let pair = try JSONDecoder().decode(Pair.self, from: data)
        XCTAssertEqual(pair.request.partnerLanguage, .en)
        XCTAssertEqual(pair.response.phonetic, "sa-wat-di khrap")
    }

    func testDecodeHttpWalkieRoomFixture() throws {
        struct Fixture: Decodable {
            let room: WalkieRoom
            let member: WalkieRoomMember
            let message: WalkieMessage
        }
        let data = try loadFixtureData("http_walkie_room.json")
        let f = try JSONDecoder().decode(Fixture.self, from: data)
        XCTAssertEqual(f.room.roomCode, "KH7M4P")
        XCTAssertEqual(f.member.slot, .creator)
        XCTAssertEqual(f.member.status, .online)
        XCTAssertEqual(f.message.sourceLang, .en)
        XCTAssertEqual(f.message.targetLang, .th)
    }

    func testDecodeAllWsLiveServerFramesFixture() throws {
        let data = try loadFixtureData("ws_live_server_frames.json")
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rawFrames = try XCTUnwrap(root["frames"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(rawFrames.count, 14)
        XCTAssertTrue(rawFrames.contains { ($0["type"] as? String) == "guardrail_event" })
        XCTAssertTrue(rawFrames.contains { ($0["type"] as? String) == "ready" && ($0["engine"] as? String) == "soniox_gemini_polish" })

        for raw in rawFrames {
            let frameData = try JSONSerialization.data(withJSONObject: raw)
            let decoded = try ServerLiveFrame.decode(from: frameData)
            if case .unknown(let kind) = decoded {
                XCTFail("Contract server frame decoded as .unknown(\(kind))")
            }
        }
    }

    func testVerifyWsLiveClientFramesFixtureMatchesSwiftEncoder() throws {
        let data = try loadFixtureData("ws_live_client_frames.json")
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rawFrames = try XCTUnwrap(root["frames"] as? [[String: Any]])
        XCTAssertEqual(rawFrames.count, 18)

        // Verify every fixture frame type has a matching ClientLiveFrame encoder output
        let expectedTypes = Set(rawFrames.compactMap { $0["type"] as? String })
        let sampleFrames: [ClientLiveFrame] = [
            .sessionInit(
                enSpeakerName: "Alex",
                thSpeakerName: "May",
                speakerMemory: SpeakerMemory(),
                recentContext: [],
                scenePreset: .dining,
                sessionGlossary: "",
                pausePacing: .normal,
                devConfig: nil,
                partnerProfile: PartnerProfile(politeParticle: .khrap, register: .polite, customGlossary: ["Siam": "สยาม"])
            ),
            .audio(base64Pcm: "AAAA"),
            .activityStart,
            .activityEnd,
            .audioStreamEnd,
            .toneUpdate(.polite),
            .genderUpdate(enSpeakerGender: .male, thSpeakerGender: .female),
            .voiceOutputUpdate(muted: false),
            .contextSeed([]),
            .memoryUpdate(speakerMemory: nil, sessionGlossary: nil, scenePreset: .travel, pausePacing: .relaxed),
            .ambientUpdate(ambientNoisy: true, aecActive: true),
            .gatheringSpeakerUpdate(speakerId: "spk_1", customName: "Somchai", gender: .male),
            .devConfigUpdate(nil),
            .cancelPlayback(turnId: 4),
            .playbackState(state: "started", turnId: 4, remainingMs: 1200, hardwareTailMs: 140, startsInMs: 90),
            .playbackProgress(turnId: 4, playedMs: 400, durationMs: 1800, text: nil, characterIndex: 10, audioEnded: false),
            .partnerProfile(PartnerProfile(politeParticle: .kha, register: .formal, customGlossary: [:])),
            .ping,
        ]
        var encodedTypes = Set<String>()
        for frame in sampleFrames {
            let json = try frame.encodeJSON()
            let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
            if let t = obj["type"] as? String {
                encodedTypes.insert(t)
            }
        }
        XCTAssertEqual(encodedTypes, expectedTypes)
    }

    func testDecodeAllWsWalkieFramesFixture() throws {
        let data = try loadFixtureData("ws_walkie_frames.json")
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rawEvents = try XCTUnwrap(root["events"] as? [[String: Any]])
        XCTAssertEqual(rawEvents.count, 8)

        for raw in rawEvents {
            let eventData = try JSONSerialization.data(withJSONObject: raw)
            let decoded = try WalkieServerEvent.decode(from: eventData)
            if case .unknown(let kind) = decoded {
                XCTFail("Contract Walkie event decoded as .unknown(\(kind))")
            }
        }
    }
}
