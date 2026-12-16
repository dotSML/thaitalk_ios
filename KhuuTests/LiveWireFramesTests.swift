import Foundation
import XCTest
@testable import Khuu

final class LiveWireFramesTests: XCTestCase {
    func testClientSessionInitAndControlFramesEncodeExpectedTypes() throws {
        let initFrame = ClientLiveFrame.sessionInit(
            enSpeakerName: "Alex",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(vocabulary: ["Khao Soi"], corrections: []),
            recentContext: [ContextMessage(speaker: .en, originalText: "Hi", translatedText: "สวัสดี")],
            scenePreset: .dining,
            sessionGlossary: "tom yum",
            pausePacing: .relaxed,
            devConfig: nil
        )
        let json = try initFrame.encodeJSON()
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(obj["type"] as? String, "sessionInit")
        XCTAssertEqual(obj["enSpeakerName"] as? String, "Alex")
        XCTAssertEqual(obj["scenePreset"] as? String, "dining")
        XCTAssertEqual(obj["pausePacing"] as? String, "relaxed")

        let audioJson = try ClientLiveFrame.audio(base64Pcm: "AAAA").encodeJSON()
        let audioObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(audioJson.utf8)) as? [String: Any])
        XCTAssertEqual(audioObj["audio"] as? String, "AAAA")
        XCTAssertNil(audioObj["type"])

        let pingJson = try ClientLiveFrame.ping.encodeJSON()
        XCTAssertTrue(pingJson.contains("\"ping\""))
    }

    func testServerLiveFramesDecodeAllProtocolVariants() throws {
        let readyData = Data("""
        {"type":"ready","model":"soniox-hydrogen","liveModel":"gemini-4-hydrogen","liveTts":"gemini-3.8-tts","sttRegion":"eu"}
        """.utf8)
        let ready = try ServerLiveFrame.decode(from: readyData)
        guard case .ready(let model, let liveModel, let liveTts, let region) = ready else {
            return XCTFail("Expected ready frame")
        }
        XCTAssertEqual(model, "soniox-hydrogen")
        XCTAssertEqual(liveModel, .gemini4Hydrogen)
        XCTAssertEqual(liveTts, .gemini38Tts)
        XCTAssertEqual(region, "eu")

        let inputData = Data("""
        {"type":"inputTranscript","text":"ขอบคุณครับ","turnId":3,"sourceLang":"th","targetLang":"en","provisional":false,"avgConfidence":0.87,"uncertainSpans":[{"start":0,"end":6,"text":"ขอบคุณ","confidence":0.61}],"speakerId":"spk_1","speakerLabel":"May","speakerColorIndex":1,"speakerVoiceStatus":"cloned"}
        """.utf8)
        let input = try ServerLiveFrame.decode(from: inputData)
        guard case .inputTranscript(let text, let turnId, let src, let tgt, let prov, let conf, let spans, _, _, let spkId, let spkLabel, let color, let status) = input else {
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

        let healthData = Data("""
        {"type":"health","code":"echo_leak","severity":"warn","message":"Echo detected"}
        """.utf8)
        let health = try ServerLiveFrame.decode(from: healthData)
        guard case .health(let ev) = health else {
            return XCTFail("Expected health frame")
        }
        XCTAssertEqual(ev.code, .echoLeak)
        XCTAssertEqual(ev.severity, "warn")

        let audioWithLang = try ServerLiveFrame.decode(
            from: Data(#"{"type":"audio","audio":"AAAA","turnId":4,"targetLang":"th"}"#.utf8)
        )
        guard case .audio(let pcm, let audioTurnId, let audioTarget) = audioWithLang else {
            return XCTFail("Expected audio frame")
        }
        XCTAssertEqual(pcm, "AAAA")
        XCTAssertEqual(audioTurnId, 4)
        XCTAssertEqual(audioTarget, .th)

        let audioLegacy = try ServerLiveFrame.decode(
            from: Data(#"{"type":"audio","audio":"BBBB","turnId":5}"#.utf8)
        )
        guard case .audio(let pcm2, let turnId2, let target2) = audioLegacy else {
            return XCTFail("Expected legacy audio frame")
        }
        XCTAssertEqual(pcm2, "BBBB")
        XCTAssertEqual(turnId2, 5)
        XCTAssertNil(target2)
    }

    func testWalkieServerEventsDecode() throws {
        let cleared = try WalkieServerEvent.decode(from: Data("{\"type\":\"messagesCleared\"}".utf8))
        XCTAssertEqual(cleared, .messagesCleared)

        let pong = try WalkieServerEvent.decode(from: Data("{\"type\":\"pong\"}".utf8))
        XCTAssertEqual(pong, .pong)
    }

    func testLiveWebSocketURLBuilderIncludesExpectedQueryParameters() throws {
        let opts = LiveSessionStartOptions(
            direction: .auto,
            partnerLang: .et,
            turnMode: "auto",
            liveModel: .gemini4Hydrogen,
            liveTts: .gemini38Tts,
            tone: .couple,
            enSpeakerGender: .male,
            thSpeakerGender: .female,
            enSpeakerName: "Sten",
            thSpeakerName: "May",
            speakerMemory: SpeakerMemory(),
            recentContext: [],
            scenePreset: .travel,
            sessionGlossary: "",
            pausePacing: .normal,
            inputSampleRate: 16_000,
            gatheringMode: true,
            gatheringAutoClone: true,
            textOnly: false
        )
        let url = try XCTUnwrap(LiveWebSocketClient.buildWebSocketURL(baseURLString: "https://khuu.sml.ee", options: opts))
        XCTAssertEqual(url.scheme, "wss")
        XCTAssertEqual(url.host, "khuu.sml.ee")
        XCTAssertEqual(url.path, "/ws/live-translate")
        let query = url.query ?? ""
        XCTAssertTrue(query.contains("partnerLang=et"))
        XCTAssertTrue(query.contains("liveModel=gemini-4-hydrogen"))
        XCTAssertTrue(query.contains("liveTts=gemini-3.8-tts"))
        XCTAssertTrue(query.contains("gathering=1"))
        XCTAssertTrue(query.contains("awaitInit=1"))
    }

    func testQRRoomCodeExtraction() {
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "https://khuu.sml.ee/?mode=walkie&room=ab12cd"), "AB12CD")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "khuu://walkie?room=XY789Z"), "XY789Z")
        XCTAssertEqual(QRScannerSheet.extractRoomCode(from: "k7m9p2"), "K7M9P2")
        XCTAssertNil(QRScannerSheet.extractRoomCode(from: "https://example.com/no-room"))
    }

    func testServerFrameDecodeSurvivesUnknownOptionalEnums() throws {
        let readyJson = #"{"type":"ready","model":"future-model-9","liveModel":"future-live-9","liveTts":"future-tts-9","sttRegion":"eu"}"#
        let readyFrame = try ServerLiveFrame.decode(from: Data(readyJson.utf8))
        if case .ready(let model, let liveModel, let liveTts, let sttRegion) = readyFrame {
            XCTAssertEqual(model, "future-model-9")
            XCTAssertNil(liveModel)
            XCTAssertNil(liveTts)
            XCTAssertEqual(sttRegion, "eu")
        } else {
            XCTFail("Expected .ready frame")
        }

        let inputJson = #"{"type":"inputTranscript","text":"Hello there","turnId":4,"sourceLang":"en","targetLang":"th","echoFiltered":true,"speakerVoiceStatus":"future_status"}"#
        let inputFrame = try ServerLiveFrame.decode(from: Data(inputJson.utf8))
        if case .inputTranscript(let text, let turnId, let src, let tgt, _, _, _, _, let echoFiltered, _, _, _, let voiceStatus) = inputFrame {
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
