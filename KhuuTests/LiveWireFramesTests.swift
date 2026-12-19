import KhuuCore
import Foundation
import XCTest

final class LiveWireFramesTests: XCTestCase {
    func testAll16ClientLiveFramesEncodeExpectedPayloads() throws {
        func decodeObj(_ frame: ClientLiveFrame) throws -> [String: Any] {
            let json = try frame.encodeJSON()
            return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        }

        let ping = try decodeObj(.ping)
        XCTAssertEqual(ping["type"] as? String, "ping")

        let initObj = try decodeObj(
            .sessionInit(
                enSpeakerName: "Alex",
                thSpeakerName: "May",
                speakerMemory: SpeakerMemory(vocabulary: ["Khao Soi"], corrections: []),
                recentContext: [ContextMessage(speaker: .en, originalText: "Hi", translatedText: "สวัสดี")],
                scenePreset: .dining,
                sessionGlossary: "tom yum",
                pausePacing: .relaxed,
                devConfig: nil
            )
        )
        XCTAssertEqual(initObj["type"] as? String, "sessionInit")
        XCTAssertEqual(initObj["enSpeakerName"] as? String, "Alex")
        XCTAssertEqual(initObj["scenePreset"] as? String, "dining")
        XCTAssertEqual(initObj["pausePacing"] as? String, "relaxed")

        let audio = try decodeObj(.audio(base64Pcm: "AAAA"))
        XCTAssertEqual(audio["audio"] as? String, "AAAA")
        XCTAssertNil(audio["type"])

        XCTAssertEqual(try decodeObj(.activityStart)["type"] as? String, "activityStart")
        XCTAssertEqual(try decodeObj(.activityEnd)["type"] as? String, "activityEnd")
        XCTAssertEqual(try decodeObj(.audioStreamEnd)["type"] as? String, "audioStreamEnd")

        let tone = try decodeObj(.toneUpdate(.polite))
        XCTAssertEqual(tone["type"] as? String, "toneUpdate")
        XCTAssertEqual(tone["tone"] as? String, "polite")

        let gender = try decodeObj(.genderUpdate(enSpeakerGender: .male, thSpeakerGender: .female))
        XCTAssertEqual(gender["type"] as? String, "genderUpdate")
        XCTAssertEqual(gender["enSpeakerGender"] as? String, "male")
        XCTAssertEqual(gender["thSpeakerGender"] as? String, "female")

        let voiceOut = try decodeObj(.voiceOutputUpdate(muted: true))
        XCTAssertEqual(voiceOut["type"] as? String, "voiceOutputUpdate")
        XCTAssertEqual(voiceOut["muted"] as? Bool, true)

        let ctx = try decodeObj(.contextSeed([ContextMessage(speaker: .th, originalText: "ดี", translatedText: "Good")]))
        XCTAssertEqual(ctx["type"] as? String, "contextSeed")
        XCTAssertEqual((ctx["turns"] as? [[String: Any]])?.count, 1)

        let mem = try decodeObj(.memoryUpdate(speakerMemory: nil, sessionGlossary: "Ari", scenePreset: .travel, pausePacing: .normal))
        XCTAssertEqual(mem["type"] as? String, "memoryUpdate")
        XCTAssertEqual(mem["sessionGlossary"] as? String, "Ari")

        let amb = try decodeObj(.ambientUpdate(ambientNoisy: true, aecActive: false))
        XCTAssertEqual(amb["type"] as? String, "ambientUpdate")
        XCTAssertEqual(amb["ambientNoisy"] as? Bool, true)
        XCTAssertEqual(amb["aecActive"] as? Bool, false)

        let spk = try decodeObj(.gatheringSpeakerUpdate(speakerId: "spk_1", customName: "Somchai", gender: .male))
        XCTAssertEqual(spk["type"] as? String, "gatheringSpeakerUpdate")
        XCTAssertEqual(spk["speakerId"] as? String, "spk_1")

        // devConfigUpdate(nil) MUST explicitly include "devConfig": {} to clear server overrides
        let devClear = try decodeObj(.devConfigUpdate(nil))
        XCTAssertEqual(devClear["type"] as? String, "devConfigUpdate")
        let clearedDict = try XCTUnwrap(devClear["devConfig"] as? [String: Any])
        XCTAssertTrue(clearedDict.isEmpty)

        let cancel = try decodeObj(.cancelPlayback(turnId: 4))
        XCTAssertEqual(cancel["type"] as? String, "cancelPlayback")
        XCTAssertEqual(cancel["turnId"] as? Int, 4)

        let pb = try decodeObj(.playbackState(state: "started", turnId: 4, remainingMs: 900, hardwareTailMs: 120, startsInMs: 40))
        XCTAssertEqual(pb["type"] as? String, "playbackState")
        XCTAssertEqual(pb["state"] as? String, "started")
        XCTAssertEqual(pb["remainingMs"] as? Int, 900)

        let progress = try decodeObj(
            .playbackProgress(turnId: 4, playedMs: 420, durationMs: 1800, text: nil, characterIndex: 12, audioEnded: false)
        )
        XCTAssertEqual(progress["type"] as? String, "playback_progress")
        XCTAssertEqual(progress["turnId"] as? Int, 4)
        XCTAssertEqual(progress["playedMs"] as? Int, 420)
        XCTAssertEqual(progress["audioEnded"] as? Bool, false)

        let profile = try decodeObj(
            .partnerProfile(PartnerProfile(politeParticle: .khrap, register: .formal, customGlossary: ["Siam": "สยาม"]))
        )
        XCTAssertEqual(profile["type"] as? String, "partner_profile")
        XCTAssertEqual((profile["partnerProfile"] as? [String: Any])?["politeParticle"] as? String, "khrap")
    }

    func testAll14ServerLiveFrameVariantsDecode() throws {
        // 1. ready
        let ready = try ServerLiveFrame.decode(from: Data("""
        {"type":"ready","model":"soniox-hydrogen","liveModel":"gemini-4-hydrogen","liveTts":"gemini-3.8-tts","sttRegion":"eu"}
        """.utf8))
        guard case .ready(let model, let liveModel, let liveTts, let region, _, _, let appliedDevConfig, _, _, _, _, _, _) = ready else {
            return XCTFail("Expected ready")
        }
        XCTAssertEqual(model, "soniox-hydrogen")
        XCTAssertEqual(liveModel, .gemini4Hydrogen)
        XCTAssertEqual(liveTts, .gemini38Tts)
        XCTAssertEqual(region, "eu")
        XCTAssertNil(appliedDevConfig)

        // 2. inputTranscript
        let input = try ServerLiveFrame.decode(from: Data("""
        {"type":"inputTranscript","text":"ขอบคุณครับ","turnId":3,"sourceLang":"th","targetLang":"en","provisional":false,"avgConfidence":0.87,"uncertainSpans":[{"start":0,"end":6,"text":"ขอบคุณ","confidence":0.61}],"speakerId":"spk_1","speakerLabel":"May","speakerColorIndex":1,"speakerVoiceStatus":"cloned"}
        """.utf8))
        guard case .inputTranscript(let text, let turnId, let src, let tgt, let prov, let conf, let spans, _, _, let spkId, let spkLabel, let color, let status, _, _) = input else {
            return XCTFail("Expected inputTranscript")
        }
        XCTAssertEqual(text, "ขอบคุณครับ")
        XCTAssertEqual(turnId, 3)
        XCTAssertEqual(src, .th)
        XCTAssertEqual(tgt, .en)
        XCTAssertFalse(prov)
        XCTAssertEqual(conf ?? 0, 0.87, accuracy: 0.001)
        XCTAssertEqual(spans?.count, 1)
        XCTAssertEqual(spkId, "spk_1")
        XCTAssertEqual(spkLabel, "May")
        XCTAssertEqual(color, 1)
        XCTAssertEqual(status, .cloned)

        // 3. outputTranscript
        let output = try ServerLiveFrame.decode(from: Data(#"{"type":"outputTranscript","text":"Thank you","turnId":3,"sourceLang":"th","targetLang":"en"}"#.utf8))
        XCTAssertEqual(output, .outputTranscript(text: "Thank you", turnId: 3, sourceLang: .th, targetLang: .en))

        // 4. audio (with and without targetLang)
        let audioWithLang = try ServerLiveFrame.decode(from: Data(#"{"type":"audio","audio":"AAAA","turnId":4,"targetLang":"th"}"#.utf8))
        XCTAssertEqual(audioWithLang, .audio(base64Pcm24k: "AAAA", turnId: 4, targetLang: .th))
        let audioLegacy = try ServerLiveFrame.decode(from: Data(#"{"type":"audio","audio":"BBBB","turnId":5}"#.utf8))
        XCTAssertEqual(audioLegacy, .audio(base64Pcm24k: "BBBB", turnId: 5, targetLang: nil))

        // 5. turnProgress
        XCTAssertEqual(try ServerLiveFrame.decode(from: Data(#"{"type":"turnProgress","turnId":9}"#.utf8)), .turnProgress(turnId: 9))

        // 6. turnComplete
        let complete = try ServerLiveFrame.decode(from: Data(#"{"type":"turnComplete","empty":false,"turnId":3,"sourceLang":"th","targetLang":"en","echoFiltered":true}"#.utf8))
        if case .turnComplete(let empty, let tid, let s, let t, let echo, _, _, _, _, _, _, _, _, _, _) = complete {
            XCTAssertFalse(empty)
            XCTAssertEqual(tid, 3)
            XCTAssertEqual(s, .th)
            XCTAssertEqual(t, .en)
            XCTAssertTrue(echo)
        } else {
            XCTFail("Expected turnComplete")
        }

        // 7. bargeIn
        let bargeIn = try ServerLiveFrame.decode(from: Data(#"{"type":"bargeIn","turnId":4,"sourceLang":"en","text":"Wait"}"#.utf8))
        XCTAssertEqual(bargeIn, .bargeIn(turnId: 4, sourceLang: .en, text: "Wait"))

        // 8. health (with explicit atMs)
        let health = try ServerLiveFrame.decode(from: Data(#"{"type":"health","code":"entity_mismatch","severity":"warn","message":"Number mismatch","atMs":12345}"#.utf8))
        guard case .health(let ev) = health else { return XCTFail("Expected health") }
        XCTAssertEqual(ev.code, .entityMismatch)
        XCTAssertEqual(ev.atMs, 12345)

        // 9. devTelemetry
        let tel = try ServerLiveFrame.decode(from: Data(#"{"type":"devTelemetry","telemetry":{"turnId":2,"dropReason":"echo"}}"#.utf8))
        guard case .devTelemetry(let telemetry) = tel else { return XCTFail("Expected devTelemetry") }
        XCTAssertEqual(telemetry.turnId, 2)
        XCTAssertEqual(telemetry.dropReason, "echo")

        // 10. devConfigAck (including appliedDevConfig)
        let ack = try ServerLiveFrame.decode(from: Data(#"{"type":"devConfigAck","appliedDevConfig":{"bargeInEnabled":true},"pendingRestartKeys":["sonioxRegion"]}"#.utf8))
        guard case .devConfigAck(let pending, let applied) = ack else { return XCTFail("Expected devConfigAck") }
        XCTAssertEqual(pending, ["sonioxRegion"])
        XCTAssertEqual(applied?.bargeInEnabled, true)

        // 11. gatheringSpeaker (with unknown future voiceStatus degrading to .preset)
        let spk = try ServerLiveFrame.decode(from: Data(#"{"type":"gatheringSpeaker","speaker":{"speakerId":"spk_1","label":"Guest 1","gender":"future_gender","voiceStatus":"future_status"}}"#.utf8))
        guard case .gatheringSpeaker(let profile) = spk else { return XCTFail("Expected gatheringSpeaker") }
        XCTAssertEqual(profile.speakerId, "spk_1")
        XCTAssertEqual(profile.gender, .neutral)
        XCTAssertEqual(profile.voiceStatus, .preset)

        // 12. error (both "error" and "message" fallback)
        XCTAssertEqual(
            try ServerLiveFrame.decode(from: Data(#"{"type":"error","message":"Backend overloaded","fatal":true}"#.utf8)),
            .error(message: "Backend overloaded", fatal: true)
        )

        // 13. pong
        XCTAssertEqual(try ServerLiveFrame.decode(from: Data(#"{"type":"pong"}"#.utf8)), .pong)

        // 14. guardrail_event
        let guardrail = try ServerLiveFrame.decode(from: Data(#"{"type":"guardrail_event","turnId":7,"reason":"meta_commentary","detail":"meta phrase: nuance","action":"fallback","targetLang":"th","atMs":1234}"#.utf8))
        if case .guardrailEvent(let turnId, let reason, let detail, let action, let targetLang, let atMs) = guardrail {
            XCTAssertEqual(turnId, 7)
            XCTAssertEqual(reason, "meta_commentary")
            XCTAssertEqual(detail, "meta phrase: nuance")
            XCTAssertEqual(action, "fallback")
            XCTAssertEqual(targetLang, .th)
            XCTAssertEqual(atMs, 1234)
        } else {
            XCTFail("Expected guardrailEvent")
        }

        // 15. unknown
        XCTAssertEqual(try ServerLiveFrame.decode(from: Data(#"{"type":"futureFrameV9"}"#.utf8)), .unknown("futureFrameV9"))
    }

    func testAll8WalkieServerEventsAndErrorMessageFallback() throws {
        XCTAssertEqual(try WalkieServerEvent.decode(from: Data(#"{"type":"messagesCleared"}"#.utf8)), .messagesCleared)
        XCTAssertEqual(try WalkieServerEvent.decode(from: Data(#"{"type":"pong"}"#.utf8)), .pong)
        XCTAssertEqual(try WalkieServerEvent.decode(from: Data(#"{"type":"error","error":"Room closed"}"#.utf8)), .error("Room closed"))
        // Error frame using string "message" key must NOT collide with WalkieMessage object decoding
        XCTAssertEqual(try WalkieServerEvent.decode(from: Data(#"{"type":"error","message":"Rate limited"}"#.utf8)), .error("Rate limited"))
        XCTAssertEqual(try WalkieServerEvent.decode(from: Data(#"{"type":"futureEvent"}"#.utf8)), .unknown("futureEvent"))

        let snapshotJson = """
        {"type":"snapshot","slot":"creator","room":{"roomCode":"KH7M4P","name":"Room","creatorUid":"u1","tone":"future_tone","partnerLanguage":"future_lang"},"members":{"creator":{"slot":"creator","uid":"u1","deviceId":"d1","displayName":"Alex","lang":"future_lang","status":"future_status"}},"messages":[{"id":"m1","senderUid":"u1","senderSlot":"creator","senderName":"Alex","sourceLang":"en","targetLang":"th","originalText":"Hi","translatedText":"สวัสดี","tone":"future_tone","clientCreatedAtMs":1000}]}
        """
        let snap = try WalkieServerEvent.decode(from: Data(snapshotJson.utf8))
        guard case .snapshot(let room, let slot, let members, let msgs) = snap else {
            return XCTFail("Expected resilient snapshot")
        }
        XCTAssertEqual(room.roomCode, "KH7M4P")
        XCTAssertEqual(room.tone, .couple)
        XCTAssertEqual(room.partnerLanguage, .en)
        XCTAssertEqual(slot, .creator)
        XCTAssertEqual(members["creator"]?.status, .offline)
        XCTAssertEqual(msgs.count, 1)
    }

    func testResilientLiveCapabilitiesDecodingSkipsUnknownFutureModelsAndTts() throws {
        let json = """
        {
          "providers": {"soniox": true, "gemini": true},
          "defaultModel": "future-model-9",
          "models": [
            {"id": "future-model-9", "provider": "future", "pipeline": "future", "available": true},
            {"id": "gemini-4-hydrogen", "provider": "gemini", "pipeline": "llm-tts", "available": true, "supportsGathering": true, "supportsTtsSelection": true}
          ],
          "defaultTts": "future-tts-9",
          "ttsBackends": [
            {"id": "future-tts-9", "provider": "future", "available": true},
            {"id": "gemini-3.8-tts", "provider": "gemini", "available": true}
          ],
          "devConfigEnabled": false
        }
        """
        let caps = try JSONDecoder().decode(LiveCapabilities.self, from: Data(json.utf8))
        XCTAssertEqual(caps.models.map(\.id), [.gemini4Hydrogen])
        XCTAssertEqual(caps.defaultModel, .gemini4Hydrogen)
        XCTAssertEqual(caps.ttsBackends.map(\.id), [.gemini38Tts])
        XCTAssertEqual(caps.defaultTts, .gemini38Tts)
        XCTAssertEqual(caps.devConfigEnabled, false)
    }

    func testServerFrameDecodeSurvivesUnknownOptionalEnums() throws {
        let readyJson = #"{"type":"ready","model":"future-model-9","liveModel":"future-live-9","liveTts":"future-tts-9","sttRegion":"eu"}"#
        let readyFrame = try ServerLiveFrame.decode(from: Data(readyJson.utf8))
        if case .ready(let model, let liveModel, let liveTts, let sttRegion, _, _, _, _, _, _, _, _, _) = readyFrame {
            XCTAssertEqual(model, "future-model-9")
            XCTAssertNil(liveModel)
            XCTAssertNil(liveTts)
            XCTAssertEqual(sttRegion, "eu")
        } else {
            XCTFail("Expected .ready frame")
        }

        let inputJson = #"{"type":"inputTranscript","text":"Hello there","turnId":4,"sourceLang":"en","targetLang":"th","echoFiltered":true,"speakerVoiceStatus":"future_status"}"#
        let inputFrame = try ServerLiveFrame.decode(from: Data(inputJson.utf8))
        if case .inputTranscript(let text, let turnId, let src, let tgt, _, _, _, _, let echoFiltered, _, _, _, let voiceStatus, _, _) = inputFrame {
            XCTAssertEqual(text, "Hello there")
            XCTAssertEqual(turnId, 4)
            XCTAssertEqual(src, .en)
            XCTAssertEqual(tgt, .th)
            XCTAssertTrue(echoFiltered)
            XCTAssertNil(voiceStatus)
        } else {
            XCTFail("Expected .inputTranscript frame")
        }
    }
}
