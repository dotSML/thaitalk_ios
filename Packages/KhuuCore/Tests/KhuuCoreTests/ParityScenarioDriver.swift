import Foundation
import KhuuCore

final class ClockBox {
    var nowMs: Double
    init(_ nowMs: Double) { self.nowMs = nowMs }
}

final class SequencerLog {
    var audio: [(turnId: Int, chunk: String)] = []
    var complete: [(turnId: Int, empty: Bool?)] = []
}

func jsonDouble(_ value: Any?) -> Double? {
    guard let value, !(value is NSNull) else { return nil }
    if let number = value as? NSNumber { return number.doubleValue }
    if let double = value as? Double { return double }
    if let int = value as? Int { return Double(int) }
    return nil
}

func jsonInt(_ value: Any?) -> Int? {
    guard let value, !(value is NSNull) else { return nil }
    if let number = value as? NSNumber { return number.intValue }
    if let int = value as? Int { return int }
    return nil
}

func jsonString(_ value: Any?) -> String? {
    guard let value, !(value is NSNull) else { return nil }
    return value as? String
}

func jsonBool(_ value: Any?) -> Bool? {
    guard let value, !(value is NSNull) else { return nil }
    if let number = value as? NSNumber { return number.boolValue }
    return value as? Bool
}

func jsonDict(_ value: Any?) -> [String: Any]? {
    guard let value, !(value is NSNull) else { return nil }
    return value as? [String: Any]
}

func jsonArray(_ value: Any?) -> [Any]? {
    guard let value, !(value is NSNull) else { return nil }
    return value as? [Any]
}

func optValue(_ value: Any?) -> Any {
    guard let value, !(value is NSNull) else { return NSNull() }
    return value
}

func synthPcm16(seed: Int, samples: Int, period: Int) -> Data {
    var data = Data(count: samples * 2)
    var state = UInt32(truncatingIfNeeded: seed)
    for i in 0..<samples {
        state = state &* 1_664_525 &+ 1_013_904_223
        let noise = Int((state >> 16) % 401) - 200
        let phase = i % period
        let wave = phase < period / 2 ? 3000 : -3000
        var sample = wave + noise
        if sample > 32767 { sample = 32767 }
        if sample < -32768 { sample = -32768 }
        let low = UInt8(truncatingIfNeeded: sample)
        let high = UInt8(truncatingIfNeeded: sample >> 8)
        data[i * 2] = low
        data[i * 2 + 1] = high
    }
    return data
}

private func parseToken(_ dict: [String: Any]) -> SonioxStreamToken {
    SonioxStreamToken(
        text: jsonString(dict["text"]) ?? "",
        isFinal: jsonBool(dict["is_final"]) ?? false,
        translationStatus: jsonString(dict["translation_status"]),
        language: jsonString(dict["language"]),
        sourceLanguage: jsonString(dict["source_language"]),
        speaker: jsonString(dict["speaker"]),
        confidence: jsonDouble(dict["confidence"]),
        startMs: jsonDouble(dict["start_ms"]),
        endMs: jsonDouble(dict["end_ms"])
    )
}

private func parseRecord(_ dict: [String: Any]) -> WalkieMessageRecord {
    WalkieMessageRecord(
        id: jsonString(dict["id"]) ?? "",
        clientCreatedAtMs: jsonDouble(dict["clientCreatedAtMs"]) ?? 0,
        text: jsonString(dict["text"]) ?? ""
    )
}

private func projectRecord(_ record: WalkieMessageRecord) -> [String: Any] {
    [
        "id": record.id,
        "clientCreatedAtMs": record.clientCreatedAtMs,
        "text": record.text,
    ]
}

private func parseSlotParams(_ dict: [String: Any]) -> WalkieSlotParams {
    WalkieSlotParams(
        myUid: jsonString(dict["myUid"]) ?? "",
        myDeviceId: jsonString(dict["myDeviceId"]) ?? "",
        creatorUid: jsonString(dict["creatorUid"]) ?? "",
        partnerUid: jsonString(dict["partnerUid"]) ?? "",
        creatorDeviceId: jsonString(dict["creatorDeviceId"]),
        partnerDeviceId: jsonString(dict["partnerDeviceId"]),
        savedSlotHint: jsonString(dict["savedSlotHint"])
    )
}

final class ParityScenarioDriver {
    let category: String

    private var clockBox = ClockBox(0)
    private var assembler: SonioxLiveTurnAssembler?
    private var echoTracker: SpokenOutputEchoTracker?
    private var sequencer: SpokenAudioTurnSequencer?
    private var seqLog = SequencerLog()
    private var lifecycle: LiveSessionLifecycleReducer?
    private var gatheringRegistry: GatheringSpeakerRegistry?
    private var ringBuffer: SpeakerPcmRingBuffer?
    private var speakerMemory = SpeakerMemory()
    private var manualBuffer: BoundedManualPcmBuffer?
    private var reconciler: WalkieRoomReconciler?
    private var speechGate: LiveSpeechGate?
    private var echoShield: AdaptiveEchoShield?
    private var turnBuffer: LiveTurnBuffer?
    private var preRollBuffer: AudioPreRollRingBuffer?

    init(category: String, firstEvent: [String: Any]) {
        self.category = category
        switch category {
        case "soniox_assembler":
            let turnMode = jsonString(firstEvent["turnMode"]) ?? "auto"
            let partner = PartnerLanguage(rawValue: jsonString(firstEvent["partnerLang"]) ?? "en") ?? .en
            assembler = SonioxLiveTurnAssembler(turnMode: turnMode, partnerLang: partner, splitOnSpeakerChange: false)
        case "duplex_echo_sequencer":
            clockBox.nowMs = jsonDouble(firstEvent["initialClock"]) ?? 10_000
            let box = clockBox
            let partner = PartnerLanguage(rawValue: jsonString(firstEvent["trackerPartnerLang"]) ?? "en") ?? .en
            echoTracker = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { box.nowMs },
                    partnerLang: partner,
                    tailMs: 1800,
                    dropMinScore: 0.55
                )
            )
            let log = SequencerLog()
            seqLog = log
            sequencer = SpokenAudioTurnSequencer(
                callbacks: SpokenAudioTurnSequencerCallbacks(
                    emitAudio: { turnId, chunk in log.audio.append((turnId, chunk)) },
                    emitComplete: { turnId, empty in log.complete.append((turnId, empty)) }
                )
            )
        case "session_lifecycle":
            let partner = jsonString(firstEvent["partnerLang"]).flatMap(PartnerLanguage.init(rawValue:)) ?? .en
            lifecycle = LiveSessionLifecycleReducer(partnerLang: partner)
        case "gathering_registry":
            clockBox.nowMs = jsonDouble(firstEvent["initialClock"]) ?? 50_000
            let box = clockBox
            gatheringRegistry = GatheringSpeakerRegistry(
                options: GatheringSpeakerRegistryOptions(now: { box.nowMs })
            )
            ringBuffer = SpeakerPcmRingBuffer(
                options: SpeakerPcmRingBufferOptions(
                    maxDurationMs: jsonDouble(firstEvent["ringMaxDurationMs"]) ?? 5000,
                    sampleRate: jsonInt(firstEvent["ringSampleRate"]) ?? 8000
                )
            )
        case "manual_resilience":
            manualBuffer = BoundedManualPcmBuffer(
                maxDurationMs: jsonDouble(firstEvent["maxDurationMs"]) ?? 30_000
            )
        case "walkie_logic":
            reconciler = WalkieRoomReconciler()
        case "live_speech_gate":
            clockBox.nowMs = jsonDouble(firstEvent["initialClock"]) ?? 100_000
            speechGate = LiveSpeechGate()
        case "echo_shield":
            clockBox.nowMs = jsonDouble(firstEvent["initialClock"]) ?? 10_000
            echoShield = AdaptiveEchoShield()
        case "live_turn_buffer":
            turnBuffer = LiveTurnBuffer()
            preRollBuffer = AudioPreRollRingBuffer(
                sampleRate: jsonDouble(firstEvent["preRollSampleRate"]) ?? 16_000,
                maxDurationMs: jsonDouble(firstEvent["preRollMaxDurationMs"]) ?? 250
            )
        default:
            break
        }
    }

    func apply(_ event: [String: Any]) throws -> (snapshot: [String: Any], effects: [String]) {
        switch category {
        case "soniox_assembler": return applyAssembler(event)
        case "duplex_echo_sequencer": return applyDuplex(event)
        case "session_lifecycle": return applyLifecycle(event)
        case "gathering_registry": return applyGathering(event)
        case "speaker_memory": return applySpeakerMemory(event)
        case "manual_resilience": return applyManual(event)
        case "walkie_logic": return applyWalkie(event)
        case "live_speech_gate": return applySpeechGate(event)
        case "echo_shield": return applyEchoShield(event)
        case "translation_guardrail": return applyGuardrail(event)
        case "uncertain_text": return applyUncertain(event)
        case "live_turn_buffer": return applyTurnBuffer(event)
        case "live_turn_language": return applyLanguage(event)
        default:
            throw NSError(domain: "Parity", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unknown category \(category)"])
        }
    }

    // MARK: - soniox_assembler

    private func projectCompletedTurn(_ turn: CompletedSonioxTurn?) -> Any {
        guard let turn else { return NSNull() }
        return [
            "text": turn.text,
            "unemittedInputDelta": optValue(turn.unemittedInputDelta),
            "detectedLangHint": optValue(turn.detectedLangHint),
            "fallbackTranslation": optValue(turn.fallbackTranslation),
            "reason": turn.reason,
        ] as [String: Any]
    }

    private func projectAssembleResult(_ res: SonioxAssembleResult) -> [String: Any] {
        let additional: [[String: Any]] = res.additionalCompletedTurns.map { item in
            [
                "inputDelta": item.inputDelta,
                "completedTurn": projectCompletedTurn(item.completedTurn),
                "activeSpeechText": optValue(item.activeSpeechText),
                "activeSpeechLangHint": optValue(item.activeSpeechLangHint),
                "activeSpeechSpeaker": optValue(item.activeSpeechSpeaker),
            ]
        }
        return [
            "inputDelta": res.inputDelta,
            "provisionalText": optValue(res.provisionalText),
            "postCompleteInputDelta": optValue(res.postCompleteInputDelta),
            "postCompleteLangHint": optValue(res.postCompleteLangHint),
            "postCompleteSpeaker": optValue(res.postCompleteSpeaker),
            "completedTurn": projectCompletedTurn(res.completedTurn),
            "additionalCompletedTurns": additional,
            "receivedFinalizeAck": res.receivedFinalizeAck,
            "hasActiveSpeechTokens": res.hasActiveSpeechTokens,
            "activeSpeechText": optValue(res.activeSpeechText),
            "activeSpeechLangHint": optValue(res.activeSpeechLangHint),
            "activeSpeechSpeaker": optValue(res.activeSpeechSpeaker),
            "error": optValue(res.error),
            "finalAudioProcMs": optValue(res.finalAudioProcMs),
            "totalAudioProcMs": optValue(res.totalAudioProcMs),
        ]
    }

    private func applyAssembler(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let assembler else {
            return ([:], ["driver_missing_state"])
        }
        var commandTurn: CompletedSonioxTurn?
        switch jsonString(event["before"]) {
        case "markPendingFlush": assembler.markPendingFlush()
        case "clearProvisional": assembler.clearProvisional()
        case "resetTurn": assembler.resetTurn()
        case "flushFinalizedNow": commandTurn = assembler.flushFinalizedNow()
        case "forceFlushNow": commandTurn = assembler.forceFlushNow()
        default: break
        }
        if let split = jsonBool(event["splitOnSpeakerChange"]) {
            assembler.setSplitOnSpeakerChange(split)
        }

        var result: SonioxAssembleResult?
        if let messageDict = jsonDict(event["message"]) {
            var tokens: [SonioxStreamToken]?
            if let tokenArray = jsonArray(messageDict["tokens"]) {
                tokens = tokenArray.compactMap { jsonDict($0) }.map(parseToken)
            }
            let message = SonioxStreamMessage(
                tokens: tokens,
                errorMessage: jsonString(messageDict["error_message"]),
                errorCode: jsonInt(messageDict["error_code"]),
                finalAudioProcMs: jsonDouble(messageDict["final_audio_proc_ms"]),
                totalAudioProcMs: jsonDouble(messageDict["total_audio_proc_ms"])
            )
            result = assembler.pushMessage(message)
        }

        var effects: [String] = []
        var resultProjection: Any = NSNull()
        if let result {
            resultProjection = projectAssembleResult(result)
            if result.error != nil { effects.append("emit_error") }
            if !result.inputDelta.isEmpty { effects.append("emit_input_delta") }
            if let provisional = result.provisionalText {
                effects.append(provisional.isEmpty ? "retract_provisional" : "emit_provisional")
            }
            if let completed = result.completedTurn {
                effects.append("complete_turn:\(completed.reason)")
            }
            for item in result.additionalCompletedTurns {
                effects.append("complete_turn:\(item.completedTurn.reason)")
            }
            if result.receivedFinalizeAck { effects.append("finalize_ack") }
        }
        if let commandTurn {
            effects.append("complete_turn:\(commandTurn.reason)")
        }
        let snapshot: [String: Any] = [
            "commandTurn": projectCompletedTurn(commandTurn),
            "result": resultProjection,
            "state": [
                "hasPendingText": assembler.hasPendingText(),
                "hasFinalizedText": assembler.hasFinalizedText(),
                "hasProvisionalText": assembler.hasProvisionalText(),
            ] as [String: Any],
        ]
        return (snapshot, effects)
    }

    // MARK: - duplex_echo_sequencer

    private func applyDuplex(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let tracker = echoTracker, let sequencer else {
            return ([:], ["driver_missing_state"])
        }
        seqLog.audio.removeAll()
        seqLog.complete.removeAll()
        let kind = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        var effects: [String] = []

        if kind == "echo" {
            let op = jsonString(event["op"]) ?? ""
            switch op {
            case "advanceClock":
                clockBox.nowMs += jsonDouble(event["deltaMs"]) ?? 0
                result = clockBox.nowMs
            case "noteOutputText":
                tracker.noteOutputText(
                    turnId: jsonInt(event["turnId"]) ?? 0,
                    lane: SpeechLaneId(rawValue: jsonString(event["lane"]) ?? "th") ?? .th,
                    text: jsonString(event["text"]) ?? ""
                )
            case "noteAudioEmitted":
                tracker.noteAudioEmitted(
                    turnId: jsonInt(event["turnId"]) ?? 0,
                    lane: SpeechLaneId(rawValue: jsonString(event["lane"]) ?? "th") ?? .th,
                    durationMs: jsonDouble(event["durationMs"]) ?? 0
                )
            case "noteClientPlaybackStarted":
                tracker.noteClientPlaybackStarted(
                    turnId: jsonInt(event["turnId"]),
                    remainingMs: jsonDouble(event["remainingMs"]),
                    hardwareTailMs: jsonDouble(event["hardwareTailMs"]),
                    startsInMs: jsonDouble(event["startsInMs"])
                )
            case "noteClientPlaybackEnded":
                tracker.noteClientPlaybackEnded(
                    turnId: jsonInt(event["turnId"]),
                    hardwareTailMs: jsonDouble(event["hardwareTailMs"])
                )
            case "notePlaybackCancelled":
                tracker.notePlaybackCancelled()
            case "isEchoRisk":
                let lane = SonioxLaneId(rawValue: jsonString(event["lane"]) ?? "all") ?? .all
                result = tracker.isEchoRisk(
                    lane: lane,
                    now: jsonDouble(event["now"]) ?? clockBox.nowMs,
                    hadProvisionalActivity: jsonBool(event["hadProvisionalActivity"]) ?? false
                )
            case "hasUnpopulatedAudio":
                let lane = SonioxLaneId(rawValue: jsonString(event["lane"]) ?? "all") ?? .all
                result = tracker.hasUnpopulatedAudio(lane: lane, sinceMs: jsonDouble(event["sinceMs"]) ?? 0)
            case "echoScore":
                let lane = SonioxLaneId(rawValue: jsonString(event["lane"]) ?? "all") ?? .all
                result = tracker.echoScore(
                    lane: lane,
                    text: jsonString(event["text"]) ?? "",
                    sinceMs: jsonDouble(event["sinceMs"]) ?? 0
                )
            case "shouldDropAsEcho":
                let lane = SonioxLaneId(rawValue: jsonString(event["lane"]) ?? "all") ?? .all
                let dropped = tracker.shouldDropAsEcho(
                    lane: lane,
                    text: jsonString(event["text"]) ?? "",
                    sinceMs: jsonDouble(event["sinceMs"]) ?? 0,
                    hadProvisionalActivity: jsonBool(event["hadProvisionalActivity"]) ?? false,
                    untilMs: jsonDouble(event["untilMs"]),
                    avgConfidence: jsonDouble(event["avgConfidence"]),
                    confidenceIsCalibrated: jsonBool(event["confidenceIsCalibrated"]) ?? false
                )
                result = dropped
                if dropped { effects.append("drop_echo") }
            case "shouldDropCrossLaneEcho":
                let lane = SonioxLaneId(rawValue: jsonString(event["lane"]) ?? "all") ?? .all
                let dropped = tracker.shouldDropCrossLaneEcho(
                    lane: lane,
                    text: jsonString(event["text"]) ?? "",
                    sinceMs: jsonDouble(event["sinceMs"]) ?? 0,
                    hadProvisionalActivity: jsonBool(event["hadProvisionalActivity"]) ?? false,
                    untilMs: jsonDouble(event["untilMs"])
                )
                result = dropped
                if dropped { effects.append("drop_cross_lane") }
            case "updateTuning":
                tracker.updateTuning(
                    tailMs: jsonDouble(event["tailMs"]),
                    dropMinScore: jsonDouble(event["dropMinScore"])
                )
            case "forget":
                tracker.forget(turnId: jsonInt(event["turnId"]) ?? 0)
            case "reset":
                tracker.reset()
            default:
                break
            }
        } else if kind == "sequencer" {
            let op = jsonString(event["op"]) ?? ""
            switch op {
            case "pushAudio":
                sequencer.pushAudio(
                    turnId: jsonInt(event["turnId"]) ?? 0,
                    chunk: jsonString(event["chunk"]) ?? ""
                )
            case "complete":
                let empty: Bool? = event["empty"].map { $0 is NSNull ? nil : jsonBool($0) } ?? nil
                sequencer.complete(turnId: jsonInt(event["turnId"]) ?? 0, empty: empty)
            case "cancelAll":
                let ids = sequencer.cancelAll()
                result = ids
            case "reset":
                sequencer.reset()
            default:
                break
            }
            for item in seqLog.audio {
                effects.append("emit_audio:\(item.turnId):\(item.chunk)")
            }
            for item in seqLog.complete {
                let emptyText = item.empty.map { $0 ? "true" : "false" } ?? "null"
                effects.append("emit_complete:\(item.turnId):\(emptyText)")
            }
            if op == "cancelAll", let ids = result as? [Int] {
                for id in ids { effects.append("cancelled:\(id)") }
            }
        } else {
            let op = jsonString(event["op"]) ?? ""
            switch op {
            case "detectOscillation":
                result = detectEchoOscillation(
                    prevOutputText: jsonString(event["prevOutputText"]) ?? "",
                    nextInputText: jsonString(event["nextInputText"]) ?? "",
                    elapsedMs: jsonDouble(event["elapsedMs"]) ?? 0
                )
            case "classifyToken", "strayThirdNoise":
                let token = parseToken(jsonDict(event["token"]) ?? [:])
                let partner = PartnerLanguage(rawValue: jsonString(event["partnerLang"]) ?? "en") ?? .en
                if op == "classifyToken" {
                    let lane = classifySonioxTokenLane(token, partnerLang: partner)
                    result = lane?.rawValue ?? NSNull()
                } else {
                    result = isStrayThirdLanguageNoiseToken(token, partnerLang: partner)
                }
            default:
                break
            }
        }

        let snapshot: [String: Any] = [
            "result": result,
            "speakingTurnId": optValue(sequencer.speakingTurnId),
            "hasQueuedAudio": sequencer.hasQueuedAudio,
            "probeEchoRiskTh": tracker.isEchoRisk(lane: .th, now: clockBox.nowMs, hadProvisionalActivity: false),
            "probeEchoRiskPartner": tracker.isEchoRisk(lane: .partner, now: clockBox.nowMs, hadProvisionalActivity: false),
        ]
        return (snapshot, effects)
    }

    // MARK: - session_lifecycle

    private func applyLifecycle(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let lifecycle else { return ([:], ["driver_missing_state"]) }
        let type = jsonString(event["type"]) ?? ""
        let lang: (Any?) -> LanguageCode? = { value in
            guard let raw = jsonString(value) else { return nil }
            return LanguageCode(rawValue: raw)
        }
        let ev: LiveSessionLifecycleEvent
        switch type {
        case "start":
            let partner = jsonString(event["partnerLang"]).flatMap(PartnerLanguage.init(rawValue:))
            ev = .start(mode: jsonString(event["mode"]) ?? "idle", partnerLang: partner)
        case "input":
            ev = .inputTranscript(turnId: jsonInt(event["turnId"]) ?? 0, text: jsonString(event["text"]) ?? "")
        case "interim":
            ev = .interimTranscript(turnId: jsonInt(event["turnId"]) ?? 0, text: jsonString(event["text"]) ?? "")
        case "output":
            ev = .outputTranscript(turnId: jsonInt(event["turnId"]) ?? 0, text: jsonString(event["text"]) ?? "")
        case "complete":
            ev = .turnComplete(
                turnId: jsonInt(event["turnId"]),
                sourceLang: lang(event["sourceLang"]),
                targetLang: lang(event["targetLang"]),
                speaker: jsonString(event["speaker"])
            )
        case "phoneticCompleted":
            ev = .phoneticCompleted(
                turnId: jsonInt(event["turnId"]) ?? 0,
                phonetic: jsonString(event["phonetic"]) ?? ""
            )
        case "becameIdle":
            ev = .becameIdle
        case "stop":
            ev = .stop
        default:
            return ([:], ["unknown_event"])
        }
        let result = lifecycle.apply(ev)
        let snap = result.snapshot
        let buffered: [[String: Any]] = snap.buffered.map { turn in
            [
                "turnId": turn.turnId,
                "input": turn.input,
                "provisionalInput": optValue(turn.provisionalInput),
                "output": turn.output,
            ]
        }
        let committed: [[String: Any]] = snap.committed.map { turn in
            [
                "turnId": turn.turnId,
                "originalText": turn.originalText,
                "translatedText": turn.translatedText,
                "sourceLang": turn.sourceLang.rawValue,
                "targetLang": turn.targetLang.rawValue,
                "phonetic": optValue(turn.phonetic),
            ]
        }
        let snapshot: [String: Any] = [
            "mode": snap.mode,
            "buffered": buffered,
            "committed": committed,
            "pendingPhonetics": snap.pendingPhonetics,
            "latePhoneticsDropped": snap.latePhoneticsDropped,
        ]
        return (snapshot, result.effects)
    }

    // MARK: - gathering_registry

    private func projectProfile(_ profile: GatheringSpeakerProfile) -> [String: Any] {
        [
            "speakerId": profile.speakerId,
            "label": profile.label,
            "customName": optValue(profile.customName),
            "gender": profile.gender.rawValue,
            "estimatedPitchHz": optValue(profile.estimatedPitchHz),
            "geminiVoiceName": profile.geminiVoiceName,
            "sonioxVoiceName": profile.sonioxVoiceName,
            "clonedVoiceId": optValue(profile.clonedVoiceId),
            "voiceStatus": profile.voiceStatus.rawValue,
            "colorIndex": profile.colorIndex,
            "speechDurationMs": profile.speechDurationMs,
        ]
    }

    private func parsePcmFill(_ dict: [String: Any]) -> Data {
        synthPcm16(
            seed: jsonInt(dict["seed"]) ?? 0,
            samples: jsonInt(dict["samples"]) ?? 0,
            period: jsonInt(dict["period"]) ?? 1
        )
    }

    private func applyGathering(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let registry = gatheringRegistry, let ring = ringBuffer else {
            return ([:], ["driver_missing_state"])
        }
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        var effects: [String] = []
        let speakerId = jsonString(event["speakerId"]) ?? ""

        switch op {
        case "ensure":
            result = projectProfile(registry.ensureSpeaker(speakerId))
        case "record":
            let pcm = parsePcmFill(jsonDict(event["pcmFill"]) ?? [:])
            let rec = registry.recordSpeakerSpeech(
                speakerId: speakerId,
                pcm: pcm,
                sampleRate: jsonDouble(event["sampleRate"]) ?? 16000,
                nowMs: jsonDouble(event["nowMs"])
            )
            result = [
                "profile": projectProfile(rec.profile),
                "changed": rec.changed,
                "readyForClone": rec.readyForClone,
                "enrollmentPcmBytes": rec.enrollmentPcmBytes,
            ] as [String: Any]
            if rec.changed { effects.append("speaker_changed") }
            if rec.readyForClone { effects.append("ready_for_clone") }
        case "update":
            let update = GatheringSpeakerUpdate(
                customName: jsonString(event["customName"]),
                gender: jsonString(event["gender"]).flatMap(SpeakerGender.init(rawValue:))
            )
            result = projectProfile(registry.applyUserUpdate(speakerId, update: update))
        case "markCloning":
            let changed = registry.markCloning(speakerId)
            result = changed
            if changed { effects.append("cloning_started") }
        case "markCloned":
            let changed = registry.markCloned(speakerId, clonedVoiceId: jsonString(event["clonedVoiceId"]) ?? "")
            result = changed
            if changed { effects.append("cloned") }
        case "markCloneFailed":
            let changed = registry.markCloneFailed(speakerId)
            result = changed
            if changed { effects.append("clone_failed") }
        case "resolveEffective":
            result = registry.resolveEffectiveSpeakerId(
                rawSpeaker: jsonString(event["rawSpeaker"]),
                nowMs: jsonDouble(event["nowMs"])
            )
        case "setCloneMinSpeechMs":
            registry.setCloneMinSpeechMs(jsonDouble(event["ms"]) ?? 0)
        case "estimatePitch":
            let pcm = parsePcmFill(jsonDict(event["pcmFill"]) ?? [:])
            let pitch = SpeakerPitchEstimator.estimateSpeakerPitchHz(
                pcm16: pcm,
                sampleRate: jsonDouble(event["sampleRate"]) ?? 8000
            )
            result = pitch.map { $0 as Any } ?? NSNull()
            if pitch != nil { effects.append("pitch_estimated") }
        case "inferGender":
            let gender = inferGenderFromPitchHz(jsonDouble(event["pitchHz"]))
            result = gender.rawValue
        case "ringPush":
            let pcm = parsePcmFill(jsonDict(event["pcmFill"]) ?? [:])
            ring.pushPcm(pcm, playbackActive: jsonBool(event["playbackActive"]) ?? false)
        case "ringExtract":
            let extracted = ring.extractCleanRange(
                startMs: jsonDouble(event["startMs"]) ?? 0,
                endMs: jsonDouble(event["endMs"]) ?? 0
            )
            result = [
                "pcmBytes": extracted.pcm.count,
                "durationMs": extracted.durationMs,
                "pcmBase64": extracted.pcm.base64EncodedString(),
            ] as [String: Any]
        case "ringClear":
            ring.clear()
        case "reset":
            registry.reset()
            effects.append("registry_reset")
        default:
            break
        }

        let profiles = registry.getAllProfiles()
            .sorted { $0.speakerId < $1.speakerId }
            .map(projectProfile)
        let snapshot: [String: Any] = [
            "result": result,
            "profiles": profiles,
            "ring": [
                "totalAudioMs": ring.totalAudioMs,
                "maxDurationMs": ring.maxDurationMs,
                "sampleRate": ring.sampleRate,
            ] as [String: Any],
        ]
        return (snapshot, effects)
    }

    // MARK: - speaker_memory

    private func projectMemory(_ memory: SpeakerMemory) -> [String: Any] {
        let corrections: [[String: Any]] = memory.corrections.map { c in
            [
                "heard": c.heard,
                "meant": c.meant,
                "lang": c.lang.rawValue,
            ]
        }
        return [
            "vocabulary": memory.vocabulary,
            "corrections": corrections,
        ]
    }

    private func applySpeakerMemory(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        switch op {
        case "sanitize":
            let rawDict = jsonDict(event["raw"]) ?? [:]
            let vocabulary = jsonArray(rawDict["vocabulary"])?.compactMap { jsonString($0) }
            let corrections: [RawLearnedCorrection]? = jsonArray(rawDict["corrections"])?.compactMap { item in
                guard let dict = jsonDict(item) else { return nil }
                return RawLearnedCorrection(
                    id: jsonString(dict["id"]),
                    heard: jsonString(dict["heard"]),
                    meant: jsonString(dict["meant"]),
                    lang: jsonString(dict["lang"])
                )
            }
            speakerMemory = SpeakerMemoryLogic.sanitizeSpeakerMemory(
                RawSpeakerMemory(vocabulary: vocabulary, corrections: corrections)
            )
        case "addVocab":
            speakerMemory = SpeakerMemoryLogic.addVocabularyTerm(
                speakerMemory,
                jsonString(event["term"]) ?? ""
            )
        case "recordCorrection":
            let lang = LanguageCode(rawValue: jsonString(event["lang"]) ?? "en") ?? .en
            speakerMemory = SpeakerMemoryLogic.recordCorrection(
                speakerMemory,
                heard: jsonString(event["heard"]) ?? "",
                meant: jsonString(event["meant"]) ?? "",
                lang: lang
            )
        case "removeVocab":
            speakerMemory = SpeakerMemoryLogic.removeVocabulary(
                speakerMemory,
                jsonString(event["value"]) ?? ""
            )
        case "extractAsr":
            let direction = LiveDirection(rawValue: jsonString(event["direction"]) ?? "auto") ?? .auto
            let partner = PartnerLanguage(rawValue: jsonString(event["partnerLang"]) ?? "en") ?? .en
            result = SpeakerMemoryLogic.extractLearnedVocabForAsr(
                speakerMemory,
                direction: direction,
                partnerLang: partner
            )
        case "promptBlock":
            result = SpeakerMemoryLogic.buildSpeakerMemoryPromptBlock(speakerMemory)
        default:
            break
        }
        let snapshot: [String: Any] = [
            "memory": projectMemory(speakerMemory),
            "result": result,
        ]
        return (snapshot, [])
    }

    // MARK: - manual_resilience

    private func parseWrappedError(_ value: Any?) -> WrappedError? {
        guard let dict = jsonDict(value) else { return nil }
        return WrappedError(
            name: jsonString(dict["name"]) ?? "",
            message: jsonString(dict["message"]) ?? ""
        )
    }

    private func applyManual(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let buffer = manualBuffer else { return ([:], ["driver_missing_state"]) }
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        var effects: [String] = []

        switch op {
        case "bufPush":
            let out = buffer.push(
                base64: jsonString(event["base64"]) ?? "",
                frameDurationMs: jsonDouble(event["frameDurationMs"]) ?? 0
            )
            result = ["accepted": out.accepted, "overflowed": out.overflowed] as [String: Any]
            effects.append(out.accepted ? "accepted" : (out.overflowed ? "overflowed" : "rejected"))
        case "bufDrain":
            let drained = buffer.drain()
            result = drained
            effects.append("drained:\(drained.count)")
        case "bufSnapshot":
            result = buffer.snapshot()
        case "bufClear":
            buffer.clear()
        case "frameDuration":
            result = ManualTurnResilience.computePcm16FrameDurationMs(
                sampleCount: jsonDouble(event["sampleCount"]) ?? 0,
                sampleRate: jsonDouble(event["sampleRate"]) ?? 0
            )
        case "readyAction":
            let action = ManualTurnResilience.resolveManualReadyAction(
                pendingFinishAfterReady: jsonBool(event["pendingFinishAfterReady"]) ?? false,
                drainingOrStartingMic: jsonBool(event["drainingOrStartingMic"]) ?? false,
                queuedFramesCount: jsonInt(event["queuedFramesCount"]) ?? 0
            )
            result = action.rawValue
        case "switchLocal":
            result = ManualTurnResilience.shouldSwitchManualTurnToLocalCapture(
                turnMode: jsonString(event["turnMode"]) ?? "auto",
                manualStop: jsonBool(event["manualStop"]) ?? false,
                finishingTurn: jsonBool(event["finishingTurn"]) ?? false,
                micPipelineActive: jsonBool(event["micPipelineActive"]) ?? false
            )
        case "micDenied":
            result = ManualTurnResilience.isMicPermissionDeniedError(parseWrappedError(event["err"]))
        case "shouldRetry":
            result = ManualTurnResilience.shouldRetryGetUserMediaError(parseWrappedError(event["err"]))
        case "formatMicError":
            result = ManualTurnResilience.formatMicStartErrorMessage(parseWrappedError(event["err"]))
        case "hasLiveTrack":
            let tracks: [AudioTrackHealthLike]? = jsonArray(event["tracks"])?.compactMap { item in
                guard let dict = jsonDict(item) else { return nil }
                return AudioTrackHealthLike(
                    readyState: jsonString(dict["readyState"]) ?? "",
                    enabled: jsonBool(dict["enabled"]),
                    muted: jsonBool(dict["muted"])
                )
            }
            result = ManualTurnResilience.hasLiveUnmutedAudioTrack(tracks)
        case "shouldRecreate":
            result = ManualTurnResilience.shouldRecreateAudioContext(
                state: jsonString(event["state"]),
                previousTurnStalled: jsonBool(event["previousTurnStalled"]) ?? false,
                wasBackgrounded: jsonBool(event["wasBackgrounded"]) ?? false
            )
        case "shouldRecreatePostMic":
            result = ManualTurnResilience.shouldRecreateAudioContextPostMic(state: jsonString(event["state"]))
        case "shouldFallbackScript":
            result = ManualTurnResilience.shouldFallbackToScriptProcessor(
                framesReceived: jsonInt(event["framesReceived"]) ?? 0,
                isWorkletMode: jsonBool(event["isWorkletMode"]) ?? false
            )
        case "shouldMarkSuspect":
            result = ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(
                turnMode: jsonString(event["turnMode"]) ?? "auto",
                framesReceived: jsonInt(event["framesReceived"]) ?? 0,
                nonZeroFrames: jsonInt(event["nonZeroFrames"]) ?? 0
            )
        case "shouldKeepFrame":
            result = ManualTurnResilience.shouldKeepManualAudioFrame(
                turnMode: jsonString(event["turnMode"]) ?? "auto",
                manualStop: jsonBool(event["manualStop"]) ?? false
            )
        case "canRescue":
            result = ManualTurnResilience.canRescueManualTurnWithAudio(
                speaker: jsonString(event["speaker"]) ?? "",
                inputAudioBase64: jsonString(event["inputAudioBase64"])
            )
        default:
            break
        }

        let snapshot: [String: Any] = [
            "result": result,
            "buffer": [
                "length": buffer.length,
                "durationMs": buffer.currentDurationMs,
                "overflowed": buffer.hasOverflowed,
                "snapshot": buffer.snapshot(),
            ] as [String: Any],
        ]
        return (snapshot, effects)
    }

    // MARK: - walkie_logic

    private func applyWalkie(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let reconciler else { return ([:], ["driver_missing_state"]) }
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        var effects: [String] = []

        switch op {
        case "remoteSnapshot":
            let messages = (jsonArray(event["messages"]) ?? []).compactMap { jsonDict($0) }.map(parseRecord)
            effects = reconciler.receiveRemoteSnapshot(messages).effects
        case "realtime":
            let message = parseRecord(jsonDict(event["message"]) ?? [:])
            effects = reconciler.receiveRealtime(message).effects
        case "optimistic":
            let message = parseRecord(jsonDict(event["message"]) ?? [:])
            effects = reconciler.receiveOptimistic(message).effects
        case "ack":
            effects = reconciler.acknowledge(jsonString(event["id"]) ?? "").effects
        case "reconnect":
            let snapshotMessages = (jsonArray(event["snapshot"]) ?? []).compactMap { jsonDict($0) }.map(parseRecord)
            let params = parseSlotParams(jsonDict(event["slotParams"]) ?? [:])
            let res = reconciler.reconnect(snapshot: snapshotMessages, slotParams: params)
            effects = res.effects
        case "reset":
            effects = reconciler.reset().effects
        case "normalizeRoom":
            result = WalkieLogic.normalizeRoomCode(jsonString(event["raw"]) ?? "")
        case "isValidRoom":
            result = WalkieLogic.isValidRoomCode(jsonString(event["code"]) ?? "")
        case "deepLink":
            let link = WalkieLogic.parseWalkieDeepLink(jsonString(event["search"]) ?? "")
            result = ["openWalkie": link.openWalkie, "roomCode": optValue(link.roomCode)] as [String: Any]
        case "inviteUrl":
            result = WalkieLogic.buildWalkieInviteUrl(
                origin: jsonString(event["origin"]) ?? "",
                roomCode: jsonString(event["roomCode"]) ?? ""
            )
        case "walkieLanguages":
            let resolved = WalkieLogic.resolveWalkieLanguages(
                myLang: LanguageCode(rawValue: jsonString(event["myLang"]) ?? "en") ?? .en,
                partnerNonThaiLang: PartnerLanguage(rawValue: jsonString(event["partnerNonThaiLang"]) ?? "en") ?? .en
            )
            result = ["sourceLang": resolved.sourceLang.rawValue, "targetLang": resolved.targetLang.rawValue] as [String: Any]
        case "textDirection":
            let resolved = WalkieLogic.resolveWalkieTextDirection(
                text: jsonString(event["text"]) ?? "",
                myLang: LanguageCode(rawValue: jsonString(event["myLang"]) ?? "en") ?? .en,
                partnerNonThaiLang: PartnerLanguage(rawValue: jsonString(event["partnerNonThaiLang"]) ?? "en") ?? .en
            )
            result = ["sourceLang": resolved.sourceLang.rawValue, "targetLang": resolved.targetLang.rawValue] as [String: Any]
        case "autoDirection":
            let myLang = LanguageCode(rawValue: jsonString(event["myLang"]) ?? "en") ?? .en
            let partnerLang = jsonString(event["partnerMemberLang"]).flatMap(LanguageCode.init(rawValue:))
            result = WalkieLogic.shouldUseAutoLiveDirectionForWalkie(myLang: myLang, partnerMemberLang: partnerLang)
        case "sendOnRelease":
            result = WalkieLogic.shouldSendWalkieOnRelease(
                pressDurationMs: jsonDouble(event["pressDurationMs"]) ?? 0,
                wasAlreadyRecordingOnPress: jsonBool(event["wasAlreadyRecordingOnPress"]) ?? false
            )
        case "partnerOnline":
            result = WalkieLogic.isPartnerOnlineRecently(
                lastSeenMs: jsonDouble(event["lastSeenMs"]),
                nowMs: jsonDouble(event["nowMs"]) ?? 0,
                thresholdMs: jsonDouble(event["thresholdMs"]) ?? 150_000
            )
        case "deviceIdValid":
            result = WalkieLogic.isValidDeviceId(jsonString(event["id"]) ?? "")
        case "allowedUids":
            result = WalkieLogic.buildRoomAllowedUids(
                creatorUid: jsonString(event["creatorUid"]) ?? "",
                partnerUid: jsonString(event["partnerUid"]) ?? ""
            )
        case "slots":
            let params = parseSlotParams(jsonDict(event["slotParams"]) ?? [:])
            result = optValue(WalkieLogic.resolveMyWalkieSlot(params))
        case "mergeMessages":
            let remote = (jsonArray(event["remote"]) ?? []).compactMap { jsonDict($0) }.map(parseRecord)
            let optimistic = (jsonArray(event["optimistic"]) ?? []).compactMap { jsonDict($0) }.map(parseRecord)
            let merged = WalkieLogic.mergeWalkieMessages(remoteMessages: remote, optimisticMessages: optimistic)
            result = merged.map(projectRecord)
        case "actionError":
            result = WalkieLogic.formatWalkieActionError(
                message: jsonString(event["message"]) ?? "",
                fallback: jsonString(event["fallback"]) ?? ""
            )
        default:
            break
        }

        let messages = reconciler.messages.map(projectRecord)
        let snapshot: [String: Any] = [
            "result": result,
            "messages": messages,
            "slot": optValue(reconciler.currentSlot),
        ]
        return (snapshot, effects)
    }

    // MARK: - live_speech_gate

    private func parseGateConfig(_ value: Any?) -> LiveSpeechGateConfig? {
        guard let dict = jsonDict(value) else { return nil }
        return LiveSpeechGateConfig(
            idleRmsMin: jsonDouble(dict["idleRmsMin"]),
            idleFloorMult: jsonDouble(dict["idleFloorMult"]),
            playbackRmsMin: jsonDouble(dict["playbackRmsMin"]),
            hangoverMs: jsonDouble(dict["hangoverMs"]),
            playbackHangoverMs: jsonDouble(dict["playbackHangoverMs"]),
            preRollMs: jsonDouble(dict["preRollMs"]),
            minOnsetMs: jsonDouble(dict["minOnsetMs"])
        )
    }

    private func applySpeechGate(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let gate = speechGate else { return ([:], ["driver_missing_state"]) }
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        var effects: [String] = []

        switch op {
        case "config":
            gate.updateConfig(event["config"] is NSNull || event["config"] == nil ? nil : parseGateConfig(event["config"]))
        case "reset":
            gate.reset()
        case "shielded":
            gate.onShielded()
        case "turnCompleted":
            gate.onTurnCompleted()
        case "coalesce":
            let chunks = (jsonArray(event["chunks"]) ?? []).compactMap { jsonString($0) }
            let maxBytes = jsonInt(event["maxBytes"]) ?? 6400
            let coalesced = LiveSpeechGate.coalescePcm16Base64Chunks(chunks, maxSingleFrameBytes: maxBytes)
            result = coalesced
            effects.append("coalesced:\(coalesced.count)")
        case "fade":
            let faded = PCMCodec.applyFadeOutBase64(
                jsonString(event["base64"]) ?? "",
                fadeMs: jsonDouble(event["fadeMs"]) ?? 15,
                sampleRate: jsonDouble(event["sampleRate"]) ?? 16_000
            )
            result = faded
            effects.append("faded")
        case "frame":
            let input = jsonDict(event["input"]) ?? [:]
            let nowMs = jsonDouble(input["nowMs"]) ?? clockBox.nowMs
            clockBox.nowMs = nowMs
            let frame = SpeechGateFrameInput(
                pcmBase64: jsonString(input["pcmBase64"]) ?? "",
                silenceBase64: jsonString(input["silenceBase64"]) ?? "",
                samplesLength: jsonInt(input["samplesLength"]) ?? 0,
                frameRms: jsonDouble(input["frameRms"]) ?? 0,
                noiseFloor: jsonDouble(input["noiseFloor"]) ?? 0,
                isProcessorSpeech: jsonBool(input["isProcessorSpeech"]) ?? false,
                isRejectedNoise: jsonBool(input["isRejectedNoise"]) ?? false,
                playbackActive: jsonBool(input["playbackActive"]) ?? false,
                nowMs: nowMs,
                frameDurationMs: jsonDouble(input["frameDurationMs"]),
                sampleRate: jsonDouble(input["sampleRate"]) ?? 16_000,
                whisperSafe: jsonBool(input["whisperSafe"]) ?? false,
                aecConfirmedOn: jsonBool(input["aecConfirmedOn"]) ?? true,
                coalescePreRoll: jsonBool(input["coalescePreRoll"]) ?? true,
                applyBoundaryFade: jsonBool(input["applyBoundaryFade"]) ?? true,
                config: parseGateConfig(input["config"])
            )
            let res = gate.evaluateFrame(frame)
            result = [
                "framesToSend": res.framesToSend,
                "gateOpen": res.gateOpen,
                "hasSpeechInTurn": res.hasSpeechInTurn,
            ] as [String: Any]
            effects.append("emit_frames:\(res.framesToSend.count)")
            effects.append(res.gateOpen ? "gate_open" : "gate_closed")
        default:
            break
        }

        let snapshot: [String: Any] = [
            "result": result,
            "isGateOpen": gate.isGateOpen,
            "hasSentSpeech": gate.hasSentSpeechSinceTurnReset,
            "hasRecentSpeech": gate.hasRecentSpeechActivity(nowMs: clockBox.nowMs, windowMs: 5000),
        ]
        return (snapshot, effects)
    }

    // MARK: - echo_shield

    private func applyEchoShield(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let shield = echoShield else { return ([:], ["driver_missing_state"]) }
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        var effects: [String] = []

        switch op {
        case "config":
            if event["config"] is NSNull || event["config"] == nil {
                shield.updateConfig(nil)
            } else if let dict = jsonDict(event["config"]) {
                shield.updateConfig(
                    AdaptiveEchoShieldConfig(
                        decayMinMs: jsonDouble(dict["decayMinMs"]),
                        decayMaxMs: jsonDouble(dict["decayMaxMs"])
                    )
                )
            }
        case "reset":
            shield.reset()
        case "disarm":
            shield.disarmPostPlaybackGate(playbackEndedAtMs: jsonDouble(event["playbackEndedAtMs"]))
        case "fullDuplex":
            result = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: jsonString(event["turnMode"]) ?? "auto",
                sessionModel: jsonString(event["sessionModel"]) ?? "",
                aecActive: (jsonString(event["aecStatus"]) ?? "on") != "off",
                runtimeEchoLeak: jsonBool(event["runtimeEchoLeak"]) ?? false,
                duplexMode: jsonString(event["duplexMode"]) ?? "auto"
            )
        case "evaluate":
            let input = jsonDict(event["input"]) ?? [:]
            let decision = shield.evaluate(
                EchoShieldInput(
                    nowMs: jsonDouble(input["nowMs"]) ?? 0,
                    turnMode: jsonString(input["turnMode"]) ?? "auto",
                    voiceOutputMuted: jsonBool(input["voiceOutputMuted"]) ?? false,
                    modelResponding: jsonBool(input["modelResponding"]) ?? false,
                    modelRespondingAtMs: jsonDouble(input["modelRespondingAtMs"]) ?? 0,
                    activeLiveSourcesCount: jsonInt(input["activeLiveSourcesCount"]) ?? 0,
                    isExternalPlaybackActive: jsonBool(input["isExternalPlaybackActive"]) ?? false,
                    playbackEndedAtMs: jsonDouble(input["playbackEndedAtMs"]) ?? 0,
                    forcedHoldUntilMs: jsonDouble(input["forcedHoldUntilMs"]) ?? 0,
                    frameRms: jsonDouble(input["frameRms"]) ?? 0,
                    noiseFloor: jsonDouble(input["noiseFloor"]) ?? 0.005,
                    frameDurationMs: jsonDouble(input["frameDurationMs"]) ?? 20,
                    fullDuplex: jsonBool(input["fullDuplex"]) ?? false,
                    externalPlaybackEndedAtMs: jsonDouble(input["externalPlaybackEndedAtMs"]) ?? 0
                )
            )
            result = [
                "shielded": decision.shielded,
                "reason": decision.reason.rawValue,
                "justReopened": decision.justReopened,
            ] as [String: Any]
            if decision.shielded { effects.append("shield") }
            if decision.justReopened { effects.append("reopen") }
        default:
            break
        }
        return (["result": result], effects)
    }

    // MARK: - translation_guardrail

    private func applyGuardrail(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        let result = TranslationGuardrail.evaluate(
            sourceText: jsonString(event["sourceText"]) ?? "",
            outputText: jsonString(event["outputText"]) ?? "",
            targetLang: jsonString(event["targetLang"]) ?? "en"
        )
        let reason = result.reason?.rawValue
        let snapshot: [String: Any] = [
            "ok": result.ok,
            "reason": optValue(reason),
        ]
        let effects = [result.ok ? "accept" : "reject:\(reason ?? "unknown")"]
        return (snapshot, effects)
    }

    // MARK: - uncertain_text

    private func applyUncertain(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        let op = jsonString(event["type"]) ?? ""
        var result: Any = NSNull()
        if op == "segment" {
            let text = jsonString(event["text"]) ?? ""
            let spans: [UncertainSpan] = (jsonArray(event["spans"]) ?? []).compactMap { item in
                guard let dict = jsonDict(item) else { return nil }
                return UncertainSpan(
                    start: jsonInt(dict["start"]) ?? 0,
                    end: jsonInt(dict["end"]) ?? 0,
                    text: jsonString(dict["text"]) ?? "",
                    confidence: jsonDouble(dict["confidence"]) ?? 0,
                    isEntityOrNumber: jsonBool(dict["isEntityOrNumber"])
                )
            }
            let segments = UncertainTextSegmenter.segment(
                text: text,
                spans: spans,
                confidenceThreshold: 1.01
            )
            var offset = 0
            result = segments.map { segment -> [String: Any] in
                let start = offset
                let end = start + segment.text.utf16.count
                offset = end
                let uncertain: Any
                if let span = segment.span {
                    uncertain = [
                        "start": span.start,
                        "end": span.end,
                        "text": span.text,
                        "confidence": span.confidence,
                        "isEntityOrNumber": optValue(span.isEntityOrNumber),
                    ] as [String: Any]
                } else {
                    uncertain = NSNull()
                }
                return [
                    "text": segment.text,
                    "start": start,
                    "end": end,
                    "uncertain": uncertain,
                ]
            }
        } else if op == "join" {
            let joined = UncertainTextSegmenter.joinCommittedAndProvisional(
                committed: jsonString(event["committed"]) ?? "",
                provisional: jsonString(event["provisional"]) ?? ""
            )
            result = [
                "separator": joined.separator,
                "joined": joined.committed + joined.separator + joined.provisional,
            ] as [String: Any]
        }
        return (["result": result], [])
    }

    // MARK: - live_turn_buffer

    private func projectSpans(_ spans: [UncertainSpan]?) -> Any {
        guard let spans, !spans.isEmpty else { return NSNull() }
        return spans.map { span in
            [
                "start": span.start,
                "end": span.end,
                "text": span.text,
                "confidence": span.confidence,
                "isEntityOrNumber": optValue(span.isEntityOrNumber),
            ] as [String: Any]
        }
    }

    private func projectBufferSnapshot(_ turn: LiveTurnSnapshot?) -> Any {
        guard let turn else { return NSNull() }
        return [
            "turnId": turn.turnId,
            "input": turn.input,
            "provisionalInput": optValue(turn.provisionalInput),
            "output": turn.output,
            "committedText": turn.committedText,
            "volatileTailText": turn.volatileTailText,
            "sourceLang": optValue(turn.sourceLang?.rawValue),
            "targetLang": optValue(turn.targetLang?.rawValue),
            "avgConfidence": optValue(turn.avgConfidence),
            "uncertainSpans": projectSpans(turn.uncertainSpans),
            "speakingRateWpm": optValue(turn.speakingRateWpm),
            "speakerId": optValue(turn.speakerId),
            "speakerLabel": optValue(turn.speakerLabel),
            "speakerColorIndex": optValue(turn.speakerColorIndex),
            "speakerVoiceStatus": optValue(turn.speakerVoiceStatus?.rawValue),
        ] as [String: Any]
    }

    private func projectPreRollBuffer(_ buffer: AudioPreRollRingBuffer) -> [String: Any] {
        [
            "sampleRate": buffer.sampleRate,
            "maxDurationMs": buffer.maxDurationMs,
            "capacitySamples": buffer.capacitySamples,
            "count": buffer.count,
            "samples": buffer.snapshot().map { Double($0) },
        ]
    }

    private func parseInputSpans(_ value: Any?) -> [UncertainSpan]? {
        guard let array = jsonArray(value) else { return nil }
        return array.compactMap { item in
            guard let dict = jsonDict(item) else { return nil }
            return UncertainSpan(
                start: jsonInt(dict["start"]) ?? 0,
                end: jsonInt(dict["end"]) ?? 0,
                text: jsonString(dict["text"]) ?? "",
                confidence: jsonDouble(dict["confidence"]) ?? 0,
                isEntityOrNumber: jsonBool(dict["isEntityOrNumber"])
            )
        }
    }

    private func language(_ value: Any?) -> LanguageCode? {
        guard let raw = jsonString(value) else { return nil }
        return LanguageCode(rawValue: raw)
    }

    private func applyTurnBuffer(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        guard let buffer = turnBuffer else { return ([:], ["driver_missing_state"]) }
        var preRoll = preRollBuffer ?? AudioPreRollRingBuffer()
        let op = jsonString(event["type"]) ?? ""
        let turnId = jsonInt(event["turnId"]) ?? 0
        var result: Any = NSNull()
        var effects: [String] = []

        switch op {
        case "appendInput":
            buffer.appendInput(
                text: jsonString(event["text"]) ?? "",
                turnId: turnId,
                nowMs: jsonDouble(event["nowMs"]) ?? 0,
                sourceLang: language(event["sourceLang"]),
                targetLang: language(event["targetLang"])
            )
        case "setProvisional":
            buffer.setProvisionalInput(
                turnId: turnId,
                text: jsonString(event["text"]) ?? "",
                sourceLang: language(event["sourceLang"]),
                targetLang: language(event["targetLang"]),
                nowMs: jsonDouble(event["nowMs"]) ?? 0
            )
        case "setInputMetadata":
            buffer.setInputMetadata(
                turnId: turnId,
                meta: LiveTurnInputMetadata(
                    avgConfidence: jsonDouble(event["avgConfidence"]),
                    uncertainSpans: parseInputSpans(event["uncertainSpans"]),
                    speakingRateWpm: jsonDouble(event["speakingRateWpm"]),
                    speakerId: jsonString(event["speakerId"]),
                    speakerLabel: jsonString(event["speakerLabel"]),
                    speakerColorIndex: jsonInt(event["speakerColorIndex"]),
                    speakerVoiceStatus: jsonString(event["speakerVoiceStatus"])
                        .flatMap(GatheringSpeakerVoiceStatus.init(rawValue:))
                ),
                nowMs: jsonDouble(event["nowMs"]) ?? 0
            )
        case "appendOutput":
            buffer.appendOutput(
                text: jsonString(event["text"]) ?? "",
                turnId: turnId,
                nowMs: jsonDouble(event["nowMs"]) ?? 0,
                sourceLang: language(event["sourceLang"]),
                targetLang: language(event["targetLang"]),
                isFinal: jsonBool(event["isFinal"]) ?? true
            )
        case "commitVolatile":
            result = projectBufferSnapshot(
                buffer.commitVolatileOutput(
                    turnId: turnId,
                    nowMs: jsonDouble(event["nowMs"]) ?? 0
                )
            )
        case "touch":
            buffer.touchTurn(turnId, nowMs: jsonDouble(event["nowMs"]) ?? 0)
        case "complete":
            let completed = buffer.completeTurn(turnId)
            result = projectBufferSnapshot(completed)
            if !completed.input.isEmpty || !completed.output.isEmpty { effects.append("completed") }
        case "completeOrDrain":
            let completed = buffer.completeTurnOrDrain(
                turnId: jsonInt(event["turnId"]),
                drainWhenMissing: jsonBool(event["drainWhenMissing"]) ?? false
            )
            result = projectBufferSnapshot(completed)
            if !completed.input.isEmpty || !completed.output.isEmpty { effects.append("completed") }
        case "getPreview":
            result = projectBufferSnapshot(buffer.getPreview())
        case "getActiveTurns":
            result = buffer.getActiveTurns().map { projectBufferSnapshot($0) }
        case "drainAll":
            result = buffer.drainAll().map { projectBufferSnapshot($0) }
        case "prune":
            let pruned = buffer.pruneStaleTurnIds(
                nowMs: jsonDouble(event["nowMs"]) ?? 0,
                maxAgeMs: jsonDouble(event["maxAgeMs"]) ?? 25_000
            )
            result = pruned
            if !pruned.isEmpty { effects.append("pruned:\(pruned.count)") }
        case "interrupt":
            buffer.interruptTurn(jsonInt(event["turnId"]), clearInput: jsonBool(event["clearInput"]) ?? false)
        case "discard":
            buffer.discardTurn(turnId)
        case "expireStaleInputOnly":
            let expired = buffer.expireStaleInputOnly(turnId)
            result = expired
            if expired { effects.append("expired") }
        case "hasPendingInputOnly":
            result = buffer.hasPendingInputOnly(jsonInt(event["turnId"]))
        case "clear":
            buffer.clear()
        case "preRollAppend":
            let samples = (jsonArray(event["samples"]) ?? []).compactMap { jsonDouble($0) }.map { Float($0) }
            preRoll.append(samples)
            result = projectPreRollBuffer(preRoll)
        case "preRollSnapshot":
            result = projectPreRollBuffer(preRoll)
        case "preRollClear":
            preRoll.clear()
            result = projectPreRollBuffer(preRoll)
        default:
            break
        }
        preRollBuffer = preRoll

        let snapshot: [String: Any] = [
            "result": result,
            "preview": projectBufferSnapshot(buffer.getPreview()),
            "active": buffer.getActiveTurns().map { projectBufferSnapshot($0) },
            "hasAnyContent": buffer.hasAnyContent,
            "hasPendingInputOnly": buffer.hasPendingInputOnly(),
            "hasAnyOutput": buffer.hasAnyOutput,
            "preRoll": projectPreRollBuffer(preRoll),
        ]
        return (snapshot, effects)
    }

    // MARK: - live_turn_language

    private func applyLanguage(_ event: [String: Any]) -> (snapshot: [String: Any], effects: [String]) {
        let op = jsonString(event["type"]) ?? ""
        if op == "resolve" {
            let speakerRaw = jsonString(event["speaker"]) ?? "auto"
            let speaker: LanguageCode? = speakerRaw == "auto" ? nil : LanguageCode(rawValue: speakerRaw)
            let partner = LanguageCode(rawValue: jsonString(event["partnerLang"]) ?? "en") ?? .en
            let resolved = LiveTurnLanguageResolver.resolveLanguages(
                input: jsonString(event["inputText"]) ?? "",
                output: jsonString(event["outputText"]) ?? "",
                hintSource: language(event["hintSourceLang"]),
                hintTarget: language(event["hintTargetLang"]),
                partner: partner,
                speaker: speaker
            )
            let result: Any = [
                "sourceLang": resolved.source.rawValue,
                "targetLang": resolved.target.rawValue,
            ] as [String: Any]
            return (["result": result, "detected": NSNull()], [])
        }
        let partner = LanguageCode(rawValue: jsonString(event["partnerLang"]) ?? "en") ?? .en
        let detected = LiveTurnLanguageResolver.detectPrimaryLanguage(
            jsonString(event["text"]) ?? "",
            partner: partner
        )
        return (["result": NSNull(), "detected": optValue(detected.rawValue)], [])
    }
}
