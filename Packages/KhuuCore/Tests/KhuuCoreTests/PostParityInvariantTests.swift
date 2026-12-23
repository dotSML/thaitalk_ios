import Foundation
import Testing
@testable import KhuuCore

private final class PostParityClock {
    var nowMs: Double
    init(_ nowMs: Double) { self.nowMs = nowMs }
}

private final class PostParitySequencerRecorder {
    var audio: [(turnId: Int, chunk: String)] = []
    var complete: [(turnId: Int, empty: Bool?)] = []
}

private func postParitySquareWavePCM16(
    samples: Int,
    period: Int,
    amplitude: Int16 = 10_000
) -> Data {
    var data = Data(capacity: samples * 2)
    for index in 0..<samples {
        let value: Int16 = (index % period) < (period / 2) ? amplitude : -amplitude
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { raw in
            data.append(contentsOf: raw)
        }
    }
    return data
}

@Suite("Post-parity harvested invariants — Soniox assembler")
struct PostParityAssemblerTests {
    private func token(
        _ text: String,
        final: Bool = false,
        translation: Bool = false,
        language: String? = nil,
        sourceLanguage: String? = nil,
        speaker: String? = nil,
        confidence: Double? = nil
    ) -> SonioxStreamToken {
        SonioxStreamToken(
            text: text,
            isFinal: final,
            translationStatus: translation ? "translation" : nil,
            language: language,
            sourceLanguage: sourceLanguage,
            speaker: speaker,
            confidence: confidence
        )
    }

    @Test("Manual mode ignores endpoint markers and completes only on pending-flush finalize with provisional text")
    func manualModeFinalizeHandoff() throws {
        let assembler = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        let first = assembler.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hello ", final: true, language: "en"),
                token("world", final: false, language: "en"),
            ])
        )
        #expect(first.inputDelta == "Hello ")
        #expect(first.provisionalText == "world")
        #expect(first.activeSpeechText == "Hello world")
        #expect(first.completedTurn == nil)

        // `<end>` is ignored in manual mode.
        let endpoint = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("<end>", final: true)])
        )
        #expect(endpoint.completedTurn == nil)
        #expect(endpoint.inputDelta.isEmpty)
        #expect(assembler.hasFinalizedText())

        // Rebuild provisional text and confirm `<fin>` without markPendingFlush only acknowledges.
        let withProvisional = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("world", final: false, language: "en")])
        )
        #expect(withProvisional.provisionalText == "world")
        #expect(assembler.hasProvisionalText())
        let ackOnly = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        #expect(ackOnly.receivedFinalizeAck)
        #expect(ackOnly.completedTurn == nil)
        #expect(assembler.hasPendingText())
        #expect(assembler.hasProvisionalText())

        assembler.markPendingFlush()
        let finalized = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        #expect(finalized.receivedFinalizeAck)
        let completed = try #require(finalized.completedTurn)
        #expect(completed.text == "Hello world")
        #expect(completed.unemittedInputDelta == "world")
        #expect(completed.detectedLangHint == "en")
        #expect(completed.reason == "finalize")
        #expect(finalized.provisionalText == nil)
        #expect(!assembler.hasPendingText())
        #expect(!assembler.hasFinalizedText())
        #expect(!assembler.hasProvisionalText())
    }

    @Test("Auto mode completes on endpoint without provisional text and splitOnSpeakerChange is auto-only")
    func autoEndpointAndSpeakerSplit() throws {
        let auto = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = auto.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hello ", final: true, language: "en"),
                token("world", final: false, language: "en"),
            ])
        )
        let endpoint = auto.pushMessage(
            SonioxStreamMessage(tokens: [token("<end>", final: true)])
        )
        let completed = try #require(endpoint.completedTurn)
        #expect(completed.text == "Hello")
        #expect(completed.unemittedInputDelta == nil)
        #expect(completed.detectedLangHint == "en")
        #expect(completed.reason == "endpoint")
        #expect(!auto.hasPendingText())

        // Speaker change splitting in auto mode hands the new speaker text to postComplete fields.
        let splitting = SonioxLiveTurnAssembler(
            turnMode: "auto",
            partnerLang: .en,
            splitOnSpeakerChange: true
        )
        let splitResult = splitting.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hi", final: true, language: "en", speaker: "1"),
                token(" there", final: true, language: "en", speaker: "2"),
            ])
        )
        #expect(splitResult.inputDelta == "Hi")
        let firstTurn = try #require(splitResult.completedTurn)
        #expect(firstTurn.text == "Hi")
        #expect(firstTurn.reason == "speaker_change")
        #expect(splitResult.postCompleteInputDelta == " there")
        #expect(splitResult.postCompleteLangHint == "en")
        #expect(splitResult.postCompleteSpeaker == "2")
        #expect(splitResult.activeSpeechText == "Hi")
        #expect(splitResult.activeSpeechSpeaker == "1")
        #expect(splitResult.activeSpeechLangHint == "en")
        #expect(splitting.hasFinalizedText())
        #expect(splitting.hasPendingText())

        let continued = splitting.pushMessage(
            SonioxStreamMessage(tokens: [
                token(" friend", final: true, language: "en", speaker: "2"),
            ])
        )
        #expect(continued.inputDelta == " friend")
        #expect(continued.completedTurn == nil)
        #expect(continued.activeSpeechText == "there friend")
        #expect(continued.activeSpeechSpeaker == "2")

        // Punctuation with a speaker tag does not trigger a split (no alphanumeric token text).
        let punctuation = SonioxLiveTurnAssembler(
            turnMode: "auto",
            partnerLang: .en,
            splitOnSpeakerChange: true
        )
        let punctuationResult = punctuation.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hi", final: true, language: "en", speaker: "1"),
                token("!!", final: true, language: "en", speaker: "2"),
            ])
        )
        #expect(punctuationResult.completedTurn == nil)
        #expect(punctuationResult.inputDelta == "Hi!!")

        // Manual mode never splits even when requested.
        let manual = SonioxLiveTurnAssembler(
            turnMode: "manual",
            partnerLang: .en,
            splitOnSpeakerChange: true
        )
        manual.setSplitOnSpeakerChange(true)
        let manualResult = manual.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hi", final: true, language: "en", speaker: "1"),
                token(" there", final: true, language: "en", speaker: "2"),
            ])
        )
        #expect(manualResult.completedTurn == nil)
        #expect(manualResult.inputDelta == "Hi there")
        #expect(manualResult.activeSpeechSpeaker == "2")
    }

    @Test("Flush helpers separate finalized and provisional text, translation, and dominant language hints")
    func flushFinalizedVsForceFlush() throws {
        let assembler = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        _ = assembler.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hello", final: true, language: "en"),
                token("สวัสดี", final: true, translation: true),
                token(" world", final: false, language: "en"),
                token("ครับ", translation: true),
            ])
        )
        let finalized = try #require(assembler.flushFinalizedNow())
        #expect(finalized.text == "Hello")
        #expect(finalized.unemittedInputDelta == nil)
        #expect(finalized.fallbackTranslation == "สวัสดี")
        #expect(finalized.detectedLangHint == "en")
        #expect(finalized.reason == "timeout")
        #expect(!assembler.hasFinalizedText())
        #expect(assembler.hasProvisionalText())

        // Finalized text is already drained; second flush is nil.
        #expect(assembler.flushFinalizedNow() == nil)

        let forced = try #require(assembler.forceFlushNow())
        #expect(forced.text == "world")
        #expect(forced.unemittedInputDelta == " world")
        #expect(forced.fallbackTranslation == "ครับ")
        #expect(forced.reason == "timeout")
        #expect(!assembler.hasPendingText())
        #expect(assembler.forceFlushNow() == nil)

        // Provisional-only language hint participates in forceFlushNow when finalized tokens had no language.
        let provisionalLang = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        _ = provisionalLang.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hello", final: true),
                token("สวัสดี", final: false, language: "th"),
            ])
        )
        let forcedProvisional = try #require(provisionalLang.forceFlushNow())
        #expect(forcedProvisional.text == "Helloสวัสดี")
        #expect(forcedProvisional.detectedLangHint == "th")

        // Provisional translation is only included when provisional speech is included.
        let translationAssembler = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = translationAssembler.pushMessage(
            SonioxStreamMessage(tokens: [
                token("tạm", translation: true),
                token("Hello", final: true, language: "en"),
            ])
        )
        let endpoint = translationAssembler.pushMessage(
            SonioxStreamMessage(tokens: [token("<end>", final: true)])
        )
        #expect(endpoint.completedTurn?.fallbackTranslation == nil)
    }

    @Test("Dominant language weights prefer finalized text, source_language fallback, and insertion-order ties")
    func dominantLanguageWeighting() throws {
        let either = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        let tie = either.pushMessage(
            SonioxStreamMessage(tokens: [
                token("ab", final: true, language: "en"),
                token("cd", final: true, language: "th"),
            ])
        )
        #expect(tie.activeSpeechLangHint == "en")

        let reversed = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        let reversedTie = reversed.pushMessage(
            SonioxStreamMessage(tokens: [
                token("cd", final: true, language: "th"),
                token("ab", final: true, language: "en"),
            ])
        )
        #expect(reversedTie.activeSpeechLangHint == "th")

        let fallback = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        let sourceLang = fallback.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Tere", final: true, sourceLanguage: " ET "),
            ])
        )
        #expect(sourceLang.activeSpeechLangHint == "et")

        let provisionalWeight = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        let provisional = provisionalWeight.pushMessage(
            SonioxStreamMessage(tokens: [
                token("a ", final: false, language: "en"),
                token("สวัสดี", final: false, language: "th"),
            ])
        )
        #expect(provisional.provisionalText == "a สวัสดี")
        #expect(provisional.activeSpeechLangHint == "th")
        #expect(provisionalWeight.hasProvisionalText())
        #expect(!provisionalWeight.hasFinalizedText())
        #expect(provisionalWeight.hasPendingText())
    }

    @Test("Translation-only frames do not count as active speech; empty arrays retract while nil tokens do not")
    func retractionAndTranslationOnlyFrames() {
        let translator = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let translationOnly = translator.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Xin chào", final: true, translation: true),
            ])
        )
        #expect(translationOnly.inputDelta.isEmpty)
        #expect(translationOnly.provisionalText == nil)
        #expect(!translationOnly.hasActiveSpeechTokens)
        #expect(translationOnly.activeSpeechText == nil)
        #expect(translationOnly.activeSpeechLangHint == nil)
        #expect(!translator.hasPendingText())
        let completed = translator.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hello", final: true, language: "en"),
                token("<end>", final: true),
            ])
        )
        #expect(completed.completedTurn?.fallbackTranslation == "Xin chào")

        let retracting = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = retracting.pushMessage(
            SonioxStreamMessage(tokens: [token("hello", final: false, language: "en")])
        )
        #expect(retracting.hasProvisionalText())
        let retracted = retracting.pushMessage(SonioxStreamMessage(tokens: []))
        #expect(retracted.provisionalText == "")
        #expect(!retracting.hasProvisionalText())

        _ = retracting.pushMessage(
            SonioxStreamMessage(tokens: [token("again", final: false, language: "en")])
        )
        // `tokens: nil` (absent tokens field) is not an explicit retraction.
        let absent = retracting.pushMessage(SonioxStreamMessage(tokens: nil))
        #expect(absent.provisionalText == nil)
        #expect(retracting.hasProvisionalText())

        retracting.clearProvisional()
        #expect(!retracting.hasProvisionalText())
        let afterClear = retracting.pushMessage(SonioxStreamMessage(tokens: []))
        #expect(afterClear.provisionalText == nil)

        let reset = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        reset.markPendingFlush()
        reset.resetTurn()
        let afterReset = reset.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        #expect(afterReset.receivedFinalizeAck)
        #expect(afterReset.completedTurn == nil)
    }

    @Test("Error frames preserve pending state and audio proc metrics keep finite values only")
    func errorFramesAndMetrics() {
        let assembler = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("hello", final: false, language: "en")])
        )
        let errorNamed = assembler.pushMessage(
            SonioxStreamMessage(
                tokens: [token("Hello", final: true, language: "en")],
                errorMessage: "upstream failed",
                errorCode: 8,
                finalAudioProcMs: 123.4,
                totalAudioProcMs: 200.5
            )
        )
        #expect(errorNamed.error == "upstream failed")
        #expect(errorNamed.finalAudioProcMs == 123.4)
        #expect(errorNamed.totalAudioProcMs == 200.5)
        #expect(errorNamed.inputDelta.isEmpty)
        #expect(errorNamed.completedTurn == nil)
        #expect(assembler.hasProvisionalText())

        let codeOnly = assembler.pushMessage(
            SonioxStreamMessage(tokens: [], errorMessage: "", errorCode: 9)
        )
        #expect(codeOnly.error == "Soniox stream error (9).")

        let metrics = assembler.pushMessage(
            SonioxStreamMessage(
                tokens: [token(" ", final: false, language: "en")],
                finalAudioProcMs: .nan,
                totalAudioProcMs: .infinity
            )
        )
        #expect(metrics.finalAudioProcMs == nil)
        #expect(metrics.totalAudioProcMs == nil)
        #expect(metrics.provisionalText == "")
    }

    @Test("Multiple endpoint boundaries emit additional completed turns with per-segment deltas")
    func multipleEndpointBoundaries() throws {
        let assembler = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let result = assembler.pushMessage(
            SonioxStreamMessage(tokens: [
                token("One", final: true, language: "en"),
                token("<end>", final: true),
                token("Two", final: true, language: "en"),
                token("<end>", final: true),
                token("Three", final: true, language: "en"),
            ])
        )
        #expect(result.inputDelta == "One")
        let first = try #require(result.completedTurn)
        #expect(first.text == "One")
        #expect(first.reason == "endpoint")
        #expect(result.additionalCompletedTurns.count == 1)
        let additional = try #require(result.additionalCompletedTurns.first)
        #expect(additional.inputDelta == "Two")
        #expect(additional.completedTurn.text == "Two")
        #expect(additional.completedTurn.reason == "endpoint")
        #expect(additional.activeSpeechText == "Two")
        #expect(additional.activeSpeechLangHint == "en")
        #expect(result.postCompleteInputDelta == "Three")
        #expect(result.postCompleteLangHint == "en")
        #expect(result.activeSpeechText == "One")
        #expect(result.hasActiveSpeechTokens)
    }

    @Test("Error frames preserve provisional text and pending flush arming until finalize")
    func errorFramePreservesPendingFlush() throws {
        let assembler = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        _ = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("Hello ", final: false, language: "en")])
        )
        #expect(assembler.hasProvisionalText())
        assembler.markPendingFlush()

        let error = assembler.pushMessage(
            SonioxStreamMessage(
                tokens: [token("ignored", final: true, language: "en")],
                errorMessage: "boom",
                errorCode: 7,
                finalAudioProcMs: 10,
                totalAudioProcMs: 20
            )
        )
        #expect(error.error == "boom")
        #expect(error.finalAudioProcMs == 10)
        #expect(error.totalAudioProcMs == 20)
        #expect(error.inputDelta.isEmpty)
        #expect(error.completedTurn == nil)
        #expect(error.provisionalText == nil)
        #expect(assembler.hasProvisionalText())

        // pendingFlush survived the error frame and still triggers finalize with provisional text.
        let final = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        let completed = try #require(final.completedTurn)
        #expect(completed.text == "Hello")
        #expect(completed.reason == "finalize")
        #expect(completed.unemittedInputDelta == "Hello ")
        #expect(final.provisionalText == nil)
        #expect(!assembler.hasPendingText())
    }

    @Test("Repeated finalize markers consume pending flush once and leave later ack-only frames")
    func repeatedFinalizeMarkerInteractions() throws {
        let assembler = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        _ = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("Hello ", final: true, language: "en")])
        )
        assembler.markPendingFlush()
        let finalized = assembler.pushMessage(
            SonioxStreamMessage(tokens: [
                token("<fin>", final: true),
                token("<fin>", final: true),
            ])
        )
        let completed = try #require(finalized.completedTurn)
        #expect(completed.text == "Hello")
        #expect(completed.reason == "finalize")
        #expect(finalized.receivedFinalizeAck)
        #expect(finalized.additionalCompletedTurns.isEmpty)
        #expect(!assembler.hasPendingText())

        let laterAck = assembler.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        #expect(laterAck.receivedFinalizeAck)
        #expect(laterAck.completedTurn == nil)
        #expect(laterAck.provisionalText == nil)

        // A pending flush consumed by an empty-text <fin> still clears pendingFlush.
        let emptyFlush = SonioxLiveTurnAssembler(turnMode: "manual", partnerLang: .en)
        emptyFlush.markPendingFlush()
        let consumed = emptyFlush.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        #expect(consumed.receivedFinalizeAck)
        #expect(consumed.completedTurn == nil)

        _ = emptyFlush.pushMessage(
            SonioxStreamMessage(tokens: [token("Hello", final: true, language: "en")])
        )
        let unarmedAck = emptyFlush.pushMessage(
            SonioxStreamMessage(tokens: [token("<fin>", final: true)])
        )
        #expect(unarmedAck.receivedFinalizeAck)
        #expect(unarmedAck.completedTurn == nil)
        #expect(emptyFlush.hasFinalizedText())

        // A leading <fin> consumes pending flush before the following speech token.
        let leading = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        leading.markPendingFlush()
        let leadingResult = leading.pushMessage(
            SonioxStreamMessage(tokens: [
                token("<fin>", final: true),
                token("Hi", final: true, language: "en"),
                token("<fin>", final: true),
            ])
        )
        #expect(leadingResult.receivedFinalizeAck)
        #expect(leadingResult.completedTurn == nil)
        #expect(leadingResult.inputDelta == "Hi")
        #expect(leading.hasFinalizedText())
    }

    @Test("Boundary segments with only whitespace or provisional text do not add completions")
    func boundaryWhitespaceAndProvisionalSegments() {
        let whitespaceSegment = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let whitespaceResult = whitespaceSegment.pushMessage(
            SonioxStreamMessage(tokens: [
                token("One", final: true, language: "en"),
                token("<end>", final: true),
                token("   ", final: true, language: "en"),
                token("<end>", final: true),
            ])
        )
        #expect(whitespaceResult.inputDelta == "One")
        #expect(whitespaceResult.completedTurn?.text == "One")
        #expect(whitespaceResult.completedTurn?.reason == "endpoint")
        #expect(whitespaceResult.additionalCompletedTurns.isEmpty)
        #expect(whitespaceResult.postCompleteInputDelta == nil)
        #expect(whitespaceResult.hasActiveSpeechTokens)
        #expect(whitespaceResult.activeSpeechText == "One")
        #expect(whitespaceResult.activeSpeechLangHint == "en")
        #expect(whitespaceResult.provisionalText == nil)
        #expect(!whitespaceResult.receivedFinalizeAck)
        #expect(!whitespaceSegment.hasPendingText())
        #expect(!whitespaceSegment.hasFinalizedText())

        let provisionalSegment = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let provisionalResult = provisionalSegment.pushMessage(
            SonioxStreamMessage(tokens: [
                token("One", final: true, language: "en"),
                token("<end>", final: true),
                token("Two", final: false, language: "en"),
                token("<end>", final: true),
            ])
        )
        #expect(provisionalResult.inputDelta == "One")
        #expect(provisionalResult.completedTurn?.text == "One")
        #expect(provisionalResult.additionalCompletedTurns.isEmpty)
        #expect(provisionalResult.postCompleteInputDelta == nil)
        #expect(provisionalResult.hasActiveSpeechTokens)
        // Boundary metadata from the first completed segment is not overwritten by the
        // later provisional-only segment.
        #expect(provisionalResult.activeSpeechText == "One")
        #expect(provisionalResult.activeSpeechLangHint == "en")
        #expect(provisionalResult.provisionalText == nil)
        #expect(!provisionalSegment.hasPendingText())
        #expect(!provisionalSegment.hasProvisionalText())
    }

    @Test("Provisional retraction matrix clears emitted text only without completion, input, or ack")
    func provisionalRetractionMatrix() {
        // Whitespace-only provisional frame retracts a previously emitted provisional.
        let retracting = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let emitted = retracting.pushMessage(
            SonioxStreamMessage(tokens: [token("hello", final: false, language: "en")])
        )
        #expect(emitted.provisionalText == "hello")
        let retracted = retracting.pushMessage(
            SonioxStreamMessage(tokens: [token("   ", final: false, language: "en")])
        )
        #expect(retracted.provisionalText == "")
        #expect(retracted.inputDelta.isEmpty)
        #expect(retracted.completedTurn == nil)
        #expect(!retracted.receivedFinalizeAck)
        #expect(!retracting.hasProvisionalText())
        #expect(retracting.pushMessage(SonioxStreamMessage(tokens: [])).provisionalText == nil)

        // Final inputDelta suppresses retraction notification and clears last emitted provisional.
        let finalizedInput = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = finalizedInput.pushMessage(
            SonioxStreamMessage(tokens: [token("hello", final: false, language: "en")])
        )
        let inputDelta = finalizedInput.pushMessage(
            SonioxStreamMessage(tokens: [token("Hello", final: true, language: "en")])
        )
        #expect(inputDelta.inputDelta == "Hello")
        #expect(inputDelta.provisionalText == nil)
        #expect(inputDelta.activeSpeechText == "Hello")
        #expect(!finalizedInput.hasProvisionalText())
        #expect(finalizedInput.pushMessage(SonioxStreamMessage(tokens: [])).provisionalText == nil)

        // Completed turn suppresses retraction and recovers empty arrays as nil afterwards.
        let completing = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = completing.pushMessage(
            SonioxStreamMessage(tokens: [token("hello", final: false, language: "en")])
        )
        let completed = completing.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hi", final: true, language: "en"),
                token("<end>", final: true),
            ])
        )
        #expect(completed.completedTurn?.text == "Hi")
        #expect(completed.provisionalText == nil)
        #expect(!completing.hasPendingText())
        #expect(completing.pushMessage(SonioxStreamMessage(tokens: [])).provisionalText == nil)

        // finalize ack suppresses retraction but leaves lastEmittedProvisional armed, so a
        // later explicit empty array still emits the retraction marker.
        let acked = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        _ = acked.pushMessage(
            SonioxStreamMessage(tokens: [token("hello", final: false, language: "en")])
        )
        let ackResult = acked.pushMessage(
            SonioxStreamMessage(tokens: [
                token(" ", final: false, language: "en"),
                token("<fin>", final: true),
            ])
        )
        #expect(ackResult.receivedFinalizeAck)
        #expect(ackResult.completedTurn == nil)
        #expect(ackResult.provisionalText == nil)
        #expect(acked.pushMessage(SonioxStreamMessage(tokens: [])).provisionalText == "")

        // No previously emitted provisional means whitespace-only frame reports nil.
        let fresh = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let freshWhitespace = fresh.pushMessage(
            SonioxStreamMessage(tokens: [token(" ", final: false, language: "en")])
        )
        #expect(freshWhitespace.provisionalText == nil)
    }

    @Test("Translation-only boundary segments emit no completed turn and are reset at endpoints")
    func translationOnlyBoundarySegments() throws {
        let firstSegment = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let firstResult = firstSegment.pushMessage(
            SonioxStreamMessage(tokens: [
                token("Hello", final: true, language: "en"),
                token("Xin chào", final: true, translation: true),
                token("<end>", final: true),
            ])
        )
        let completed = try #require(firstResult.completedTurn)
        #expect(completed.text == "Hello")
        #expect(completed.fallbackTranslation == "Xin chào")
        #expect(firstResult.additionalCompletedTurns.isEmpty)

        // A later translation-only segment between endpoints cannot produce a turn and
        // its accumulated fallback translation is reset by that endpoint.
        let laterSegment = SonioxLiveTurnAssembler(turnMode: "auto", partnerLang: .en)
        let result = laterSegment.pushMessage(
            SonioxStreamMessage(tokens: [
                token("One", final: true, language: "en"),
                token("<end>", final: true),
                token(" traducción ", final: true, translation: true),
                token("<end>", final: true),
                token("Two", final: true, language: "en"),
            ])
        )
        #expect(result.completedTurn?.text == "One")
        #expect(result.additionalCompletedTurns.isEmpty)
        #expect(result.postCompleteInputDelta == "Two")
        #expect(result.postCompleteLangHint == "en")
        #expect(result.hasActiveSpeechTokens)
        #expect(result.activeSpeechText == "One")
        #expect(result.provisionalText == nil)
    }
}

@Suite("Post-parity harvested invariants — Duplex echo and sequencer")
struct PostParityDuplexTests {
    private func makeSequencer(
        _ recorder: PostParitySequencerRecorder
    ) -> SpokenAudioTurnSequencer {
        SpokenAudioTurnSequencer(
            callbacks: SpokenAudioTurnSequencerCallbacks(
                emitAudio: { recorder.audio.append(($0, $1)) },
                emitComplete: { recorder.complete.append(($0, $1)) }
            )
        )
    }

    @Test("Sequencer completes queued turns in push order, emits queued completion on advance, and cancelAll drains in order")
    func sequencerCompletionAndCancelAll() {
        let recorder = PostParitySequencerRecorder()
        let sequencer = makeSequencer(recorder)
        sequencer.pushAudio(turnId: 1, chunk: "a")
        sequencer.pushAudio(turnId: 2, chunk: "b")
        sequencer.pushAudio(turnId: 3, chunk: "c")
        sequencer.complete(turnId: 3, empty: true)
        sequencer.pushAudio(turnId: 2, chunk: "b2")
        sequencer.complete(turnId: 2, empty: nil)
        #expect(recorder.complete.isEmpty)
        #expect(!sequencer.hasQueuedAudio == false)

        sequencer.complete(turnId: 1, empty: false)
        #expect(sequencer.speakingTurnId == nil)
        #expect(!sequencer.hasQueuedAudio)
        #expect(recorder.audio.map { "\($0.turnId):\($0.chunk)" } == ["1:a", "2:b", "2:b2", "3:c"])
        #expect(recorder.complete.count == 3)
        #expect(recorder.complete[0].turnId == 1)
        #expect(recorder.complete[0].empty == false)
        #expect(recorder.complete[1].turnId == 2)
        #expect(recorder.complete[1].empty == nil)
        #expect(recorder.complete[2].turnId == 3)
        #expect(recorder.complete[2].empty == true)

        let cancelRecorder = PostParitySequencerRecorder()
        let cancellable = makeSequencer(cancelRecorder)
        cancellable.pushAudio(turnId: 10, chunk: "x")
        cancellable.pushAudio(turnId: 11, chunk: "y")
        cancellable.complete(turnId: 11, empty: false)
        cancellable.pushAudio(turnId: 12, chunk: "z")
        #expect(cancellable.cancelAll() == [10, 11, 12])
        #expect(cancellable.speakingTurnId == nil)
        #expect(!cancellable.hasQueuedAudio)
        #expect(cancelRecorder.complete.count == 1)
        #expect(cancelRecorder.complete[0].turnId == 11)
        #expect(cancelRecorder.complete[0].empty == false)

        // Unknown completion emits directly; empty chunks and reset are no-ops.
        cancellable.complete(turnId: 99, empty: nil)
        #expect(cancelRecorder.complete.count == 2)
        #expect(cancelRecorder.complete[1].turnId == 99)
        cancellable.pushAudio(turnId: 20, chunk: "")
        #expect(cancellable.speakingTurnId == nil)
        cancellable.pushAudio(turnId: 21, chunk: "q")
        cancellable.pushAudio(turnId: 22, chunk: "r")
        cancellable.reset()
        #expect(cancellable.speakingTurnId == nil)
        #expect(!cancellable.hasQueuedAudio)
        cancellable.pushAudio(turnId: 23, chunk: "s")
        #expect(cancellable.speakingTurnId == 23)
    }

    @Test("Echo tracker risk window covers lead-in, playback end, and inclusive tail boundaries")
    func echoTrackerPlaybackWindows() {
        let clock = PostParityClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800,
                dropMinScore: 0.55
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .th, text: "สวัสดีครับ")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        // firstAudioAt=10000, playbackEnd=10000+250+1000=11250, tail 1800.
        #expect(!tracker.isEchoRisk(lane: .th, now: 9_999))
        #expect(tracker.isEchoRisk(lane: .th, now: 10_000))
        #expect(tracker.isEchoRisk(lane: .th, now: 13_050))
        #expect(!tracker.isEchoRisk(lane: .th, now: 13_051))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 10_000))

        // Playback-started clamps hardware tail to 600 and extends playback end when longer.
        tracker.noteClientPlaybackStarted(
            turnId: 1,
            remainingMs: 2_000,
            hardwareTailMs: 10_000,
            startsInMs: 100
        )
        // candidateEnd = 10000 + 2000 + 600 = 12600; risk through 12600 + 1800.
        #expect(tracker.isEchoRisk(lane: .th, now: 14_400))
        #expect(!tracker.isEchoRisk(lane: .th, now: 14_401))

        // Ended playback shrinks tail to confirmed final (1550) or provisional (1100) tails.
        tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
        // playbackEndAt = 10000 + 200 = 10200.
        #expect(tracker.isEchoRisk(lane: .th, now: 11_750))
        #expect(!tracker.isEchoRisk(lane: .th, now: 11_751))
        #expect(tracker.isEchoRisk(lane: .th, now: 11_300, hadProvisionalActivity: true))
        #expect(!tracker.isEchoRisk(lane: .th, now: 11_301, hadProvisionalActivity: true))
    }

    @Test("Ending one turn confirms earlier turns and reflows later queued turns")
    func echoTrackerConfirmAndReflow() {
        let clock = PostParityClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .th, text: "first")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        tracker.noteOutputText(turnId: 2, lane: .partner, text: "second")
        tracker.noteAudioEmitted(turnId: 2, lane: .partner, durationMs: 500)
        // Turn 2 was scheduled after turn 1: firstAudioAt=11000, playbackEnd=11750.
        #expect(tracker.isEchoRisk(lane: .partner, now: 11_000))

        clock.nowMs = 12_000
        tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
        // Turn 1 confirmed at 12200 with 1550 tail; turn 2 reflows to firstAudioAt=11950 and end=12700.
        #expect(tracker.isEchoRisk(lane: .th, now: 13_750))
        #expect(!tracker.isEchoRisk(lane: .th, now: 13_751))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 11_949))
        #expect(tracker.isEchoRisk(lane: .partner, now: 11_950))
        #expect(tracker.isEchoRisk(lane: .partner, now: 14_500))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 14_501))
    }

    @Test("Cancellation shortens tail, forget preserves audio entries, reset clears, and tuning clamps")
    func echoTrackerCancellationForgetAndTuning() {
        let clock = PostParityClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        clock.nowMs = 10_500
        tracker.notePlaybackCancelled()
        // playbackEnd clamped to 10500 and cancelled tail is 350.
        #expect(tracker.isEchoRisk(lane: .th, now: 10_850))
        #expect(!tracker.isEchoRisk(lane: .th, now: 10_851))

        // Audio entries are not forgotten.
        tracker.forget(turnId: 1)
        #expect(tracker.isEchoRisk(lane: .th, now: 10_850))
        tracker.reset()
        #expect(!tracker.isEchoRisk(lane: .th, now: 10_850))

        // updateTuning rounds tailMs and clamps dropMinScore; invalid values are ignored.
        clock.nowMs = 10_000
        let tuned = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        tuned.updateTuning(tailMs: 1_000.6, dropMinScore: 2.0)
        tuned.noteOutputText(turnId: 1, lane: .th, text: "hello")
        tuned.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        // 11250 + rounded 1001 = 12251.
        #expect(tuned.isEchoRisk(lane: .th, now: 12_251))
        #expect(!tuned.isEchoRisk(lane: .th, now: 12_252))
        tuned.updateTuning(tailMs: .nan, dropMinScore: -5)
        #expect(tuned.isEchoRisk(lane: .th, now: 12_251))
    }

    @Test("Drop rules protect ended standalone quick replies and short question replies unless low-confidence")
    func echoTrackerDropRules() {
        let clock = PostParityClock(10_000)
        func makeTracker(text: String, lane: SpeechLaneId = .partner) -> SpokenOutputEchoTracker {
            let tracker = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { clock.nowMs },
                    partnerLang: .en,
                    tailMs: 1800,
                    dropMinScore: 0.55
                )
            )
            tracker.noteOutputText(turnId: 1, lane: lane, text: text)
            tracker.noteAudioEmitted(turnId: 1, lane: lane, durationMs: 500)
            tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
            return tracker
        }

        let quick = makeTracker(text: "ok")
        #expect(!quick.shouldDropAsEcho(lane: .all, text: "ok", sinceMs: 10_200, untilMs: 20_000))
        #expect(
            quick.shouldDropAsEcho(
                lane: .all,
                text: "ok",
                sinceMs: 10_200,
                untilMs: 20_000,
                avgConfidence: 0.1,
                confidenceIsCalibrated: false
            )
        )
        #expect(
            !quick.shouldDropAsEcho(
                lane: .all,
                text: "ok",
                sinceMs: 10_200,
                untilMs: 20_000,
                avgConfidence: 0.95,
                confidenceIsCalibrated: false
            )
        )

        let question = makeTracker(text: "Do you want to go?")
        #expect(
            !question.shouldDropAsEcho(lane: .all, text: "want to", sinceMs: 10_200, untilMs: 20_000)
        )
        #expect(
            question.shouldDropAsEcho(lane: .all, text: "want to", sinceMs: 10_000, untilMs: 20_000)
        )

        let garbled = makeTracker(text: "abcdefghij")
        #expect(
            !garbled.shouldDropAsEcho(
                lane: .all,
                text: "abcdefxxxx",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: 0.95,
                confidenceIsCalibrated: false
            )
        )
        #expect(
            garbled.shouldDropAsEcho(
                lane: .all,
                text: "abcdefxxxx",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: 0.1,
                confidenceIsCalibrated: false
            )
        )
    }

    @Test("Cross-lane echo, unpopulated audio, echo score, and stateless token/oscillation helpers")
    func echoTrackerLaneAndStatelessHelpers() {
        let clock = PostParityClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .partner, text: "อร่อยมาก")
        tracker.noteAudioEmitted(turnId: 1, lane: .partner, durationMs: 500)
        #expect(tracker.shouldDropCrossLaneEcho(lane: .th, text: "อร่อยมาก", sinceMs: 0, untilMs: 20_000))
        #expect(!tracker.shouldDropCrossLaneEcho(lane: .all, text: "อร่อยมาก", sinceMs: 0, untilMs: 20_000))
        #expect(!tracker.shouldDropCrossLaneEcho(lane: .th, text: "ก", sinceMs: 0, untilMs: 20_000))
        #expect(!tracker.echoScore(lane: .partner, text: "อร่อยมาก", sinceMs: 999_999).isNaN)
        #expect(tracker.echoScore(lane: .partner, text: "อร่อยมาก", sinceMs: 0) > 0.99)
        #expect(tracker.echoScore(lane: .th, text: "อร่อยมาก", sinceMs: 0) == 0)

        let unpopulated = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        unpopulated.noteAudioEmitted(turnId: 5, lane: .th, durationMs: 1_000)
        // playbackEnd=11250, tail -> 13050.
        #expect(unpopulated.hasUnpopulatedAudio(lane: .th, sinceMs: 13_050))
        #expect(!unpopulated.hasUnpopulatedAudio(lane: .th, sinceMs: 13_051))
        #expect(!unpopulated.hasUnpopulatedAudio(lane: .partner, sinceMs: 13_050))
        unpopulated.noteOutputText(turnId: 5, lane: .th, text: "hello")
        #expect(!unpopulated.hasUnpopulatedAudio(lane: .th, sinceMs: 13_050))

        #expect(normalizeForEchoCompare("เค้า มั้ย คับ") == "เขาไหมครับ")
        #expect(computeEchoContainment(input: "coffee", reference: "I want coffee") == 1.0)
        #expect(computeEchoContainment(input: "tea", reference: "I want coffee") == 0.0)
        #expect(computeEchoContainment(input: "hi", reference: "hi there") == 1.0)
        #expect(
            detectEchoOscillation(
                prevOutputText: "ไป Starbucks กันมั้ย",
                nextInputText: "Starbucks",
                elapsedMs: 1_801
            )
        )
        #expect(
            !detectEchoOscillation(
                prevOutputText: "ไป Starbucks กันมั้ย",
                nextInputText: "Starbucks",
                elapsedMs: 8_001
            )
        )
        #expect(
            !detectEchoOscillation(
                prevOutputText: "Where is the station?",
                nextInputText: "yes",
                elapsedMs: 500
            )
        )
        #expect(
            !detectEchoOscillation(
                prevOutputText: "Hello there",
                nextInputText: "Hello",
                elapsedMs: -1
            )
        )

        let thaiTagged = SonioxStreamToken(text: "สวัสดี", isFinal: true, language: "en")
        #expect(classifySonioxTokenLane(thaiTagged, partnerLang: .en) == .th)
        let latinThaiTag = SonioxStreamToken(text: "Hello", isFinal: true, language: "th")
        #expect(classifySonioxTokenLane(latinThaiTag, partnerLang: .en) == .th)
        let unknownTag = SonioxStreamToken(text: "Hello", isFinal: true, language: "fr")
        #expect(classifySonioxTokenLane(unknownTag, partnerLang: .en) == .partner)
        let digitsTag = SonioxStreamToken(text: "123", isFinal: true, language: "fr")
        #expect(classifySonioxTokenLane(digitsTag, partnerLang: .en) == nil)
        let estonianTag = SonioxStreamToken(text: "Tere", isFinal: true, language: "et")
        #expect(classifySonioxTokenLane(estonianTag, partnerLang: .en) == .partner)
        let blankThaiTag = SonioxStreamToken(text: "  ", isFinal: true, language: "th")
        #expect(classifySonioxTokenLane(blankThaiTag, partnerLang: .en) == nil)

        let strayLowConfidence = SonioxStreamToken(text: "Bonjour", language: "fr", confidence: 0.3)
        #expect(isStrayThirdLanguageNoiseToken(strayLowConfidence, partnerLang: .en))
        let strayHighConfidence = SonioxStreamToken(text: "Bonjour", language: "fr", confidence: 0.9)
        #expect(!isStrayThirdLanguageNoiseToken(strayHighConfidence, partnerLang: .en))
        let straySpecial = SonioxStreamToken(text: "<end>", language: "fr", confidence: 0.3)
        #expect(!isStrayThirdLanguageNoiseToken(straySpecial, partnerLang: .en))
        let strayThaiText = SonioxStreamToken(text: "สวัสดี", language: "fr", confidence: 0.3)
        #expect(!isStrayThirdLanguageNoiseToken(strayThaiText, partnerLang: .en))
        let strayTranslation = SonioxStreamToken(
            text: "Bonjour",
            isFinal: true,
            translationStatus: "translation",
            language: "fr",
            confidence: 0.3
        )
        #expect(!isStrayThirdLanguageNoiseToken(strayTranslation, partnerLang: .en))
        let strayMissingConfidence = SonioxStreamToken(text: "Bonjour", language: "fr")
        #expect(!isStrayThirdLanguageNoiseToken(strayMissingConfidence, partnerLang: .en))
    }

    @Test("Drop rules cover low-confidence garbled echoes, calibrated confidence, quick replies, and question boundaries")
    func echoTrackerDropEdgeBranches() {
        let clock = PostParityClock(10_000)
        func endedTracker(text: String, lane: SpeechLaneId = .partner) -> SpokenOutputEchoTracker {
            let tracker = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { clock.nowMs },
                    partnerLang: .en,
                    tailMs: 1800,
                    dropMinScore: 0.55
                )
            )
            tracker.noteOutputText(turnId: 1, lane: lane, text: text)
            tracker.noteAudioEmitted(turnId: 1, lane: lane, durationMs: 500)
            tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
            return tracker
        }

        // Score 0.5 is in [0.3, dropMinScore) and low calibrated confidence allows the drop.
        let garbled = endedTracker(text: "abcdefghij")
        #expect(
            garbled.shouldDropAsEcho(
                lane: .all,
                text: "abcdefxxxx",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: 0.5,
                confidenceIsCalibrated: true
            )
        )
        // Raw 0.63 calibrates below 0.62 (garbled low-confidence echo); calibrated 0.63 does not.
        #expect(
            garbled.shouldDropAsEcho(
                lane: .all,
                text: "abcdefxxxx",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: 0.63,
                confidenceIsCalibrated: false
            )
        )
        #expect(
            !garbled.shouldDropAsEcho(
                lane: .all,
                text: "abcdefxxxx",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: 0.63,
                confidenceIsCalibrated: true
            )
        )
        #expect(
            !garbled.shouldDropAsEcho(
                lane: .all,
                text: "abcdefxxxx",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: .nan,
                confidenceIsCalibrated: false
            )
        )

        // playbackEndAt = 10_000 + 200 = 10_200. Low-confidence quick-reply suffix leak
        // is protected only above playbackEndAt + 400 (inclusive boundary drops).
        let quick = endedTracker(text: "I want ok")
        #expect(
            quick.shouldDropAsEcho(
                lane: .all,
                text: "ok",
                sinceMs: 10_600,
                untilMs: 20_000,
                avgConfidence: 0.5,
                confidenceIsCalibrated: true
            )
        )
        #expect(
            !quick.shouldDropAsEcho(
                lane: .all,
                text: "ok",
                sinceMs: 10_601,
                untilMs: 20_000,
                avgConfidence: 0.5,
                confidenceIsCalibrated: true
            )
        )
        #expect(
            !quick.shouldDropAsEcho(
                lane: .all,
                text: "ok",
                sinceMs: 10_600,
                untilMs: 20_000,
                avgConfidence: 0.95,
                confidenceIsCalibrated: false
            )
        )

        // Quick reply embedded in the middle of a much longer reference is never an echo.
        let nonEdge = endedTracker(text: "I want some coffee")
        #expect(
            !nonEdge.shouldDropAsEcho(
                lane: .all,
                text: "ok",
                sinceMs: 0,
                untilMs: 20_000,
                avgConfidence: 0.1,
                confidenceIsCalibrated: true
            )
        )

        // Short question reply protection at exact playbackEndAt + 500 (exclusive boundary)
        // and confidence gating.
        let question = endedTracker(text: "Do you really want to go now?")
        #expect(
            !question.shouldDropAsEcho(
                lane: .all,
                text: "now",
                sinceMs: 10_700,
                untilMs: 20_000
            )
        )
        #expect(
            question.shouldDropAsEcho(
                lane: .all,
                text: "now",
                sinceMs: 10_699,
                untilMs: 20_000
            )
        )
        #expect(
            question.shouldDropAsEcho(
                lane: .all,
                text: "now",
                sinceMs: 10_700,
                untilMs: 20_000,
                avgConfidence: 0.5,
                confidenceIsCalibrated: true
            )
        )

        // Thai question-particle replies are excluded from the question-mark reply protection.
        let thaiQuestion = endedTracker(text: "คุณจะไปกินข้าวไหม?", lane: .partner)
        #expect(
            thaiQuestion.shouldDropAsEcho(
                lane: .all,
                text: "ไหม",
                sinceMs: 10_700,
                untilMs: 20_000
            )
        )
    }

    @Test("Playback-start fallback targets the last active entry and normalizes startsInMs")
    func echoTrackerPlaybackStartedFallbackAndStartsInMs() {
        let clock = PostParityClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        tracker.noteOutputText(turnId: 1, lane: .th, text: "one")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        tracker.noteOutputText(turnId: 2, lane: .partner, text: "two")
        tracker.noteAudioEmitted(turnId: 2, lane: .partner, durationMs: 2_000)
        // A later no-audio entry must not shadow active audio entries.
        tracker.noteOutputText(turnId: 3, lane: .th, text: "text only")

        // Nil turnId picks the last active entry in order: turn 2.
        tracker.noteClientPlaybackStarted(
            turnId: nil,
            remainingMs: 5_000,
            hardwareTailMs: 100,
            startsInMs: nil
        )
        #expect(tracker.isEchoRisk(lane: .th, now: 13_050))
        #expect(!tracker.isEchoRisk(lane: .th, now: 13_051))
        // turn 2 end extended to 10_000 + 5_000 + 100 = 15_100; risk through 16_900.
        #expect(tracker.isEchoRisk(lane: .partner, now: 16_900))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 16_901))

        // Unknown turnId also falls back to the last active entry (turn 2 extended further).
        tracker.noteClientPlaybackStarted(
            turnId: 999,
            remainingMs: 6_000,
            hardwareTailMs: 100,
            startsInMs: 0
        )
        #expect(tracker.isEchoRisk(lane: .partner, now: 17_900))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 17_901))

        func freshTrackedTurn(startsInMs: Double?) -> SpokenOutputEchoTracker {
            let localClock = PostParityClock(10_000)
            let local = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { localClock.nowMs },
                    partnerLang: .en,
                    tailMs: 1800
                )
            )
            local.noteOutputText(turnId: 1, lane: .th, text: "first")
            local.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
            local.noteOutputText(turnId: 2, lane: .partner, text: "second")
            local.noteAudioEmitted(turnId: 2, lane: .partner, durationMs: 500)
            local.noteClientPlaybackStarted(turnId: 2, startsInMs: startsInMs)
            return local
        }

        // Positive finite startsInMs computes audibleAt=now+starts and takes min(firstAudioAt, audibleAt).
        let positiveStarts = freshTrackedTurn(startsInMs: 500)
        #expect(!positiveStarts.isEchoRisk(lane: .partner, now: 10_499))
        #expect(positiveStarts.isEchoRisk(lane: .partner, now: 10_500))

        for invalidStarts in [0.0, -100.0, Double.nan, Double.infinity, -Double.infinity] {
            let normalized = freshTrackedTurn(startsInMs: invalidStarts)
            #expect(!normalized.isEchoRisk(lane: .partner, now: 9_999))
            #expect(normalized.isEchoRisk(lane: .partner, now: 10_000))
        }
    }

    @Test("Multi-queued playback end reflows in emitOrder and preserves cancelled exact turns")
    func echoTrackerMultiReflowAndCancelledExact() {
        let clock = PostParityClock(10_000)
        let tracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { clock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        // Order array is [1, 2, 3], but audio emitOrder is 1, 3, 2.
        tracker.noteOutputText(turnId: 1, lane: .th, text: "one")
        tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        tracker.noteOutputText(turnId: 2, lane: .partner, text: "two")
        tracker.noteOutputText(turnId: 3, lane: .th, text: "three")
        tracker.noteAudioEmitted(turnId: 3, lane: .th, durationMs: 500)
        tracker.noteAudioEmitted(turnId: 2, lane: .partner, durationMs: 800)

        clock.nowMs = 12_000
        tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
        // Reflow processes turn 3 then turn 2:
        // turn 3: firstAudioAt 11_000 -> 11_950, playbackEndAt 12_700
        // turn 2: firstAudioAt 11_500 -> 12_450, playbackEndAt 13_500
        // Turn 1 (confirmed in .th through 13_750) shadows turn 3's new lower edge, but
        // turn 3's reflowed end 12_700 extends .th risk to 14_500.
        #expect(tracker.isEchoRisk(lane: .th, now: 14_500))
        #expect(!tracker.isEchoRisk(lane: .th, now: 14_501))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 12_449))
        #expect(tracker.isEchoRisk(lane: .partner, now: 12_450))
        #expect(tracker.isEchoRisk(lane: .partner, now: 15_300))
        #expect(!tracker.isEchoRisk(lane: .partner, now: 15_301))

        // Cancelled exact turn remains cancelled when client playback ended arrives.
        let cancelledClock = PostParityClock(10_000)
        let cancelledTracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { cancelledClock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        cancelledTracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
        cancelledTracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
        cancelledClock.nowMs = 10_500
        cancelledTracker.notePlaybackCancelled()
        cancelledClock.nowMs = 10_500
        cancelledTracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
        // actualEnd = 10_700; cancelled tail 350 keeps risk through 11_050.
        #expect(cancelledTracker.isEchoRisk(lane: .th, now: 11_050))
        #expect(!cancelledTracker.isEchoRisk(lane: .th, now: 11_051))
    }

    @Test("No-exact playback end confirms active entries whose firstAudioAt is not in the future")
    func echoTrackerNoExactConfirmationBranch() {
        func makeTracker(turnId: Int?) -> SpokenOutputEchoTracker {
            let clock = PostParityClock(10_000)
            let tracker = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { clock.nowMs },
                    partnerLang: .en,
                    tailMs: 1800
                )
            )
            tracker.noteOutputText(turnId: 1, lane: .th, text: "one")
            tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 1_000)
            clock.nowMs = 11_000
            tracker.noteOutputText(turnId: 2, lane: .partner, text: "two")
            tracker.noteAudioEmitted(turnId: 2, lane: .partner, durationMs: 500)
            // Move clock back between turn 1 and turn 2 firstAudioAt values.
            clock.nowMs = 10_500
            tracker.noteClientPlaybackEnded(turnId: turnId, hardwareTailMs: 200)
            return tracker
        }

        func assertConfirmed(tracker: SpokenOutputEchoTracker) {
            // turn 1 confirmed at actualEnd 10_700; risk through 10_700 + 1_550 = 12_250.
            #expect(tracker.isEchoRisk(lane: .th, now: 10_500))
            #expect(tracker.isEchoRisk(lane: .th, now: 12_250))
            #expect(!tracker.isEchoRisk(lane: .th, now: 12_251))
            // turn 2 firstAudioAt 11_000 > now stays active with end 11_750; risk through 13_550.
            #expect(!tracker.isEchoRisk(lane: .partner, now: 10_999))
            #expect(tracker.isEchoRisk(lane: .partner, now: 11_000))
            #expect(tracker.isEchoRisk(lane: .partner, now: 13_550))
            #expect(!tracker.isEchoRisk(lane: .partner, now: 13_551))
        }

        assertConfirmed(tracker: makeTracker(turnId: nil))
        assertConfirmed(tracker: makeTracker(turnId: 999))
    }

    @Test("Playback cancellation reclassifies confirmed entries within their inclusive tail")
    func echoTrackerCancelReclassifiesConfirmedWithinTail() {
        func makeEndedTracker() -> (SpokenOutputEchoTracker, PostParityClock) {
            let clock = PostParityClock(10_000)
            let tracker = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { clock.nowMs },
                    partnerLang: .en,
                    tailMs: 1800
                )
            )
            tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
            tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 500)
            tracker.noteClientPlaybackEnded(turnId: 1, hardwareTailMs: 200)
            // playbackEndAt = 10_200; confirmed tail risk ends at 11_750.
            return (tracker, clock)
        }

        // At exact playbackEndAt + tailMs (inclusive) the confirmed entry is cancelled.
        let (atBoundary, boundaryClock) = makeEndedTracker()
        boundaryClock.nowMs = 10_200 + 1800
        atBoundary.notePlaybackCancelled()
        #expect(atBoundary.isEchoRisk(lane: .th, now: 10_200 + 350))
        #expect(!atBoundary.isEchoRisk(lane: .th, now: 10_200 + 351))

        // One millisecond past the inclusive boundary it remains confirmed.
        let (pastBoundary, pastClock) = makeEndedTracker()
        pastClock.nowMs = 10_200 + 1800 + 1
        pastBoundary.notePlaybackCancelled()
        #expect(pastBoundary.isEchoRisk(lane: .th, now: 10_200 + 1550))
        #expect(!pastBoundary.isEchoRisk(lane: .th, now: 10_200 + 1551))
    }

    @Test("Prune retention boundary, >32 cleanup stopping at 24, and forget semantics")
    func echoTrackerPruneAndForgetBranches() {
        func makeRetainedTracker(clock: PostParityClock) -> SpokenOutputEchoTracker {
            let tracker = SpokenOutputEchoTracker(
                options: SpokenOutputEchoTrackerOptions(
                    now: { clock.nowMs },
                    partnerLang: .en,
                    tailMs: 1800,
                    retentionMs: 1000
                )
            )
            tracker.noteOutputText(turnId: 1, lane: .th, text: "hello")
            tracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 500)
            // playbackEndAt = 10_750; tail end = 12_550; retention boundary = 13_550.
            return tracker
        }

        // Exact retention boundary is retained because prune uses strict >.
        let boundaryClock = PostParityClock(10_000)
        let retained = makeRetainedTracker(clock: boundaryClock)
        boundaryClock.nowMs = 13_550
        retained.noteOutputText(turnId: 2, lane: .partner, text: "probe")
        boundaryClock.nowMs = 10_000
        #expect(retained.isEchoRisk(lane: .th, now: 10_000))

        let pastClock = PostParityClock(10_000)
        let pruned = makeRetainedTracker(clock: pastClock)
        pastClock.nowMs = 13_551
        pruned.noteOutputText(turnId: 2, lane: .partner, text: "probe")
        pastClock.nowMs = 10_000
        #expect(!pruned.isEchoRisk(lane: .th, now: 10_000))

        // No-audio entries are exempt from retention pruning.
        let noAudioClock = PostParityClock(10_000)
        let noAudioTracker = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { noAudioClock.nowMs },
                partnerLang: .en,
                tailMs: 1800,
                retentionMs: 1000
            )
        )
        noAudioTracker.noteOutputText(turnId: 1, lane: .th, text: "noaudio")
        noAudioClock.nowMs = 1_000_000
        noAudioTracker.noteOutputText(turnId: 2, lane: .partner, text: "probe")
        noAudioClock.nowMs = 10_000
        noAudioTracker.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 500)
        #expect(noAudioTracker.echoScore(lane: .th, text: "noaudio", sinceMs: 0) > 0.99)

        // >32 cleanup removes no-audio entries in order and breaks at <=24, leaving the 10th.
        let cleanupClock = PostParityClock(10_000)
        let cleanup = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { cleanupClock.nowMs },
                partnerLang: .en,
                tailMs: 1800,
                retentionMs: 20_000
            )
        )
        for id in 1...23 {
            cleanup.noteOutputText(turnId: id, lane: .th, text: "A\(id)")
            cleanup.noteAudioEmitted(turnId: id, lane: .th, durationMs: 10)
        }
        for id in 24...33 {
            cleanup.noteOutputText(turnId: id, lane: .partner, text: "T\(id)")
        }
        // Trigger prune with 33 entries: removes ids 24...32 (9 entries) and stops at 24.
        cleanup.noteOutputText(turnId: 34, lane: .partner, text: "T34")

        cleanup.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 10)
        #expect(cleanup.shouldDropAsEcho(lane: .th, text: "A1", sinceMs: 0, untilMs: 20_000))

        cleanup.noteAudioEmitted(turnId: 32, lane: .partner, durationMs: 10)
        #expect(!cleanup.shouldDropAsEcho(lane: .partner, text: "T32", sinceMs: 0, untilMs: 20_000))

        cleanup.noteAudioEmitted(turnId: 33, lane: .partner, durationMs: 10)
        #expect(cleanup.shouldDropAsEcho(lane: .partner, text: "T33", sinceMs: 0, untilMs: 20_000))

        // forget removes only no-audio entries; audio entries remain addressable.
        let forgetClock = PostParityClock(10_000)
        let forgettable = SpokenOutputEchoTracker(
            options: SpokenOutputEchoTrackerOptions(
                now: { forgetClock.nowMs },
                partnerLang: .en,
                tailMs: 1800
            )
        )
        forgettable.noteOutputText(turnId: 1, lane: .th, text: "old")
        forgettable.forget(turnId: 1)
        forgettable.noteAudioEmitted(turnId: 1, lane: .th, durationMs: 500)
        #expect(forgettable.echoScore(lane: .th, text: "old", sinceMs: 0) == 0)

        forgettable.noteOutputText(turnId: 2, lane: .th, text: "keep")
        forgettable.noteAudioEmitted(turnId: 2, lane: .th, durationMs: 500)
        forgettable.forget(turnId: 2)
        forgettable.forget(turnId: 999)
        #expect(forgettable.shouldDropAsEcho(lane: .th, text: "keep", sinceMs: 0, untilMs: 20_000))
    }
}

@Suite("Post-parity harvested invariants — Adaptive echo shield")
struct PostParityEchoShieldTests {
    private func input(
        nowMs: Double,
        turnMode: String = "auto",
        voiceOutputMuted: Bool = false,
        modelResponding: Bool = false,
        modelRespondingAtMs: Double = 0,
        activeLiveSourcesCount: Int = 0,
        isExternalPlaybackActive: Bool = false,
        playbackEndedAtMs: Double = 0,
        forcedHoldUntilMs: Double = 0,
        frameRms: Double = 0.001,
        noiseFloor: Double = 0.005,
        frameDurationMs: Double = 20,
        fullDuplex: Bool = false,
        externalPlaybackEndedAtMs: Double = 0
    ) -> EchoShieldInput {
        EchoShieldInput(
            nowMs: nowMs,
            turnMode: turnMode,
            voiceOutputMuted: voiceOutputMuted,
            modelResponding: modelResponding,
            modelRespondingAtMs: modelRespondingAtMs,
            activeLiveSourcesCount: activeLiveSourcesCount,
            isExternalPlaybackActive: isExternalPlaybackActive,
            playbackEndedAtMs: playbackEndedAtMs,
            forcedHoldUntilMs: forcedHoldUntilMs,
            frameRms: frameRms,
            noiseFloor: noiseFloor,
            frameDurationMs: frameDurationMs,
            fullDuplex: fullDuplex,
            externalPlaybackEndedAtMs: externalPlaybackEndedAtMs
        )
    }

    @Test("Decay min/max windows use inclusive boundaries and guard against inverted configs")
    func decayWindowsAndConfigNormalization() {
        func decision(
            config: AdaptiveEchoShieldConfig?,
            now: Double,
            rms: Double = 0.5,
            noiseFloor: Double = 0.005,
            frameDurationMs: Double = 20
        ) -> EchoShieldDecision {
            let shield = AdaptiveEchoShield(initialConfig: config)
            return shield.evaluate(
                input(
                    nowMs: now,
                    playbackEndedAtMs: 1_000,
                    frameRms: rms,
                    noiseFloor: noiseFloor,
                    frameDurationMs: frameDurationMs
                )
            )
        }

        // Defaults: min=360, max=920.
        #expect(decision(config: nil, now: 1_359.9).reason == .decayTail)
        #expect(decision(config: nil, now: 1_360).reason == .decayTail)
        #expect(decision(config: nil, now: 1_919.9).reason == .decayTail)
        #expect(decision(config: nil, now: 1_920).reason == .open)

        // Inverted explicit min/max collapses both to min.
        let inverted = AdaptiveEchoShieldConfig(decayMinMs: 500, decayMaxMs: 300)
        #expect(decision(config: inverted, now: 1_499).reason == .decayTail)
        #expect(decision(config: inverted, now: 1_500).reason == .open)

        // Max-only below default min lowers min to max.
        let maxOnly = AdaptiveEchoShieldConfig(decayMaxMs: 200)
        #expect(decision(config: maxOnly, now: 1_199).reason == .decayTail)
        #expect(decision(config: maxOnly, now: 1_200).reason == .open)

        // Min-only above default max raises max to min.
        let minOnly = AdaptiveEchoShieldConfig(decayMinMs: 1_000)
        #expect(decision(config: minOnly, now: 1_999).reason == .decayTail)
        #expect(decision(config: minOnly, now: 2_000).reason == .open)

        // Invalid config falls back to defaults.
        let invalid = AdaptiveEchoShieldConfig(decayMinMs: .nan, decayMaxMs: -100)
        #expect(decision(config: invalid, now: 1_359).reason == .decayTail)
        #expect(decision(config: invalid, now: 1_920).reason == .open)
    }

    @Test("Quiet accumulation reopens at exactly decayQuietMs, resets on noisy frames, and reports justReopened once")
    func quietDecayAccumulation() {
        let shield = AdaptiveEchoShield()
        let quiet = input(nowMs: 1_360, playbackEndedAtMs: 1_000, frameRms: 0.01, noiseFloor: 0.005)
        let first = shield.evaluate(quiet)
        let second = shield.evaluate(quiet)
        let third = shield.evaluate(quiet)
        #expect(first == EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false))
        #expect(second == EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false))
        #expect(third == EchoShieldDecision(shielded: false, reason: .open, justReopened: true))
        // Reopening again does not repeat justReopened.
        #expect(
            shield.evaluate(quiet) == EchoShieldDecision(shielded: false, reason: .open, justReopened: false)
        )

        // A noisy frame above max(noiseFloor*1.65, 0.01) resets accumulation.
        let noisyShield = AdaptiveEchoShield()
        _ = noisyShield.evaluate(quiet)
        _ = noisyShield.evaluate(quiet)
        let noisy = input(nowMs: 1_400, playbackEndedAtMs: 1_000, frameRms: 0.011, noiseFloor: 0.005)
        #expect(noisyShield.evaluate(noisy).shielded)
        #expect(noisyShield.evaluate(quiet).shielded)
        #expect(noisyShield.evaluate(quiet).shielded)
        let reopened = noisyShield.evaluate(quiet)
        #expect(reopened == EchoShieldDecision(shielded: false, reason: .open, justReopened: true))

        // Invalid frame durations fall back to 20ms.
        let fallbackShield = AdaptiveEchoShield()
        let badDuration = input(
            nowMs: 1_360,
            playbackEndedAtMs: 1_000,
            frameRms: 0.001,
            frameDurationMs: 0
        )
        _ = fallbackShield.evaluate(badDuration)
        _ = fallbackShield.evaluate(badDuration)
        #expect(fallbackShield.evaluate(badDuration).justReopened)
    }

    @Test("Disarm suppresses re-arming for the same playback timestamp until a newer playback ends")
    func disarmAndForcedHold() {
        let shield = AdaptiveEchoShield()
        let ended = input(nowMs: 1_200, playbackEndedAtMs: 1_000, frameRms: 0.5)
        #expect(shield.evaluate(ended).shielded)
        shield.disarmPostPlaybackGate(playbackEndedAtMs: 1_000)
        let afterDisarm = shield.evaluate(ended)
        #expect(afterDisarm == EchoShieldDecision(shielded: false, reason: .open, justReopened: false))

        // disarm(nil) uses the last observed playback end timestamp.
        let newer = input(nowMs: 1_500, playbackEndedAtMs: 1_300, frameRms: 0.5)
        #expect(shield.evaluate(newer).shielded)
        shield.disarmPostPlaybackGate()
        #expect(!shield.evaluate(newer).shielded)
        // A newer stale timestamp still re-arms.
        let newest = input(nowMs: 1_600, playbackEndedAtMs: 1_400, frameRms: 0.5)
        #expect(shield.evaluate(newest).shielded)

        // Forced hold produces decayTail until its exact expiry.
        let held = AdaptiveEchoShield()
        let hold = held.evaluate(input(nowMs: 1_999, forcedHoldUntilMs: 2_000))
        #expect(hold == EchoShieldDecision(shielded: true, reason: .decayTail, justReopened: false))
        let expired = held.evaluate(input(nowMs: 2_000, forcedHoldUntilMs: 2_000))
        #expect(expired == EchoShieldDecision(shielded: false, reason: .open, justReopened: true))
    }

    @Test("Active playback sources, manual bypass, full-duplex stale timestamps, and static duplex predicate")
    func playbackSourceSelectionAndManualBypass() {
        let shield = AdaptiveEchoShield()
        // modelResponding window is strictly under 4000 ms and affected by mute.
        #expect(
            shield.evaluate(
                input(nowMs: 4_999, modelResponding: true, modelRespondingAtMs: 1_000)
            ).reason == .activePlayback
        )
        #expect(
            shield.evaluate(
                input(nowMs: 5_000, modelResponding: true, modelRespondingAtMs: 1_000)
            ).reason == .open
        )
        #expect(
            shield.evaluate(
                input(
                    nowMs: 1_000,
                    voiceOutputMuted: true,
                    modelResponding: true,
                    modelRespondingAtMs: 1_000
                )
            ).reason == .open
        )
        // activeLiveSourcesCount is ignored in full duplex.
        #expect(
            !shield.evaluate(
                input(nowMs: 1_000, activeLiveSourcesCount: 2, fullDuplex: true)
            ).shielded
        )
        #expect(
            shield.evaluate(
                input(nowMs: 1_000, activeLiveSourcesCount: 2, fullDuplex: false)
            ).reason == .activePlayback
        )
        #expect(
            shield.evaluate(
                input(nowMs: 1_000, isExternalPlaybackActive: true, fullDuplex: true)
            ).reason == .activePlayback
        )

        // Full-duplex uses only externalPlaybackEndedAtMs; half-duplex takes the max.
        let fullShield = AdaptiveEchoShield()
        #expect(
            fullShield.evaluate(
                input(
                    nowMs: 2_300,
                    playbackEndedAtMs: 0,
                    fullDuplex: true,
                    externalPlaybackEndedAtMs: 2_000
                )
            ).reason == .decayTail
        )
        #expect(
            !fullShield.evaluate(
                input(
                    nowMs: 3_000,
                    playbackEndedAtMs: 2_000,
                    fullDuplex: true,
                    externalPlaybackEndedAtMs: 0
                )
            ).shielded
        )
        let halfShield = AdaptiveEchoShield()
        #expect(
            halfShield.evaluate(
                input(
                    nowMs: 2_300,
                    playbackEndedAtMs: 0,
                    fullDuplex: false,
                    externalPlaybackEndedAtMs: 2_000
                )
            ).reason == .decayTail
        )

        // Manual mode always opens and clears shielded state without reopening notifications.
        let manualShield = AdaptiveEchoShield()
        _ = manualShield.evaluate(input(nowMs: 1_000, activeLiveSourcesCount: 1))
        let manual = manualShield.evaluate(input(nowMs: 1_020, turnMode: "manual"))
        #expect(manual == EchoShieldDecision(shielded: false, reason: .open, justReopened: false))
        let afterManual = manualShield.evaluate(input(nowMs: 1_040))
        #expect(afterManual == EchoShieldDecision(shielded: false, reason: .open, justReopened: false))

        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: "soniox-sts-v6",
                aecActive: true,
                runtimeEchoLeak: false,
                duplexMode: "auto"
            )
        )
        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "manual",
                sessionModel: "soniox-sts-v6",
                duplexMode: "full-duplex"
            ) == false
        )
        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: "soniox-sts-v6",
                duplexMode: "half-duplex"
            ) == false
        )
        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: "soniox-sts-v6",
                aecActive: false
            ) == false
        )
        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: "soniox-sts-v6",
                runtimeEchoLeak: true
            ) == false
        )
        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: "gemini-live-1"
            ) == false
        )
        #expect(
            AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: "auto",
                sessionModel: "soniox_sts_v6"
            )
        )
    }
}

@Suite("Post-parity harvested invariants — Gathering registry and ring buffer")
struct PostParityGatheringTests {
    @Test("Speaker PCM ring buffer evicts trimmed chunks and extracts clean ranges with byte accuracy")
    func ringBufferEvictionAndExtraction() {
        let ring = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 100, sampleRate: 8_000)
        )
        let chunkA = Data(repeating: 1, count: 800) // 50ms at 8kHz
        let chunkB = Data(repeating: 2, count: 400) // 25ms
        let chunkC = Data(repeating: 3, count: 400) // 25ms
        let chunkD = Data(repeating: 4, count: 800) // 50ms
        ring.pushPcm(chunkA)
        ring.pushPcm(chunkB)
        ring.pushPcm(chunkC)
        #expect(ring.totalAudioMs == 100)
        #expect(ring.chunkCount == 3)
        ring.pushPcm(chunkD)
        // total=150ms, cutoff=50ms removes chunkA exactly.
        #expect(ring.totalAudioMs == 150)
        #expect(ring.chunkCount == 3)
        let extracted = ring.extractCleanRange(startMs: 60, endMs: 90)
        #expect(extracted.pcm.count == 480)
        #expect(extracted.durationMs == 30)
        #expect(extracted.pcm.prefix(240) == Data(repeating: 2, count: 240))
        #expect(extracted.pcm.suffix(240) == Data(repeating: 3, count: 240))

        // Partial head trim drops nothing when cutoff lands mid-chunk.
        let partial = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 100, sampleRate: 8_000)
        )
        partial.pushPcm(Data(repeating: 1, count: 800)) // 0..50ms
        partial.pushPcm(Data(repeating: 2, count: 800)) // 50..100ms
        partial.pushPcm(Data(repeating: 3, count: 400)) // 100..125ms, cutoff 25ms
        #expect(partial.totalAudioMs == 125)
        #expect(partial.chunkCount == 3)
        let head = partial.extractCleanRange(startMs: 25, endMs: 50)
        #expect(head.pcm == Data(repeating: 1, count: 400))
        #expect(head.durationMs == 25)
        let tooEarly = partial.extractCleanRange(startMs: 0, endMs: 25)
        #expect(tooEarly.pcm.isEmpty)
        #expect(tooEarly.durationMs == 0)
        let whole = partial.extractCleanRange(startMs: 0, endMs: 125)
        #expect(whole.pcm.count == 1600)
        #expect(whole.durationMs == 100)

        // Playback-active chunks are excluded; invalid ranges return empty.
        let excluded = SpeakerPcmRingBuffer(
            options: SpeakerPcmRingBufferOptions(maxDurationMs: 500, sampleRate: 8_000)
        )
        excluded.pushPcm(Data(repeating: 5, count: 400), playbackActive: false)
        excluded.pushPcm(Data(repeating: 6, count: 400), playbackActive: true)
        excluded.pushPcm(Data(repeating: 7, count: 400), playbackActive: false)
        let clean = excluded.extractCleanRange(startMs: 0, endMs: 75)
        #expect(clean.pcm == Data(repeating: 5, count: 400) + Data(repeating: 7, count: 400))
        #expect(excluded.extractCleanRange(startMs: 10, endMs: 10).pcm.isEmpty)
        #expect(excluded.extractCleanRange(startMs: .nan, endMs: 10).pcm.isEmpty)
        excluded.pushPcm(Data([1, 2, 3]))
        #expect(excluded.chunkCount == 4) // odd trailing byte is trimmed, not rejected
        excluded.pushPcm(Data([1]))
        #expect(excluded.chunkCount == 4)
        excluded.clear()
        #expect(excluded.totalAudioMs == 0)
        #expect(excluded.chunkCount == 0)
    }

    @Test("Clone lifecycle transitions enforce active-clone limits and clear voice/enrollment state")
    func cloneLifecycleAndLimits() {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(
                maxClonedSpeakers: 1,
                cloneMinSpeechMs: 500,
                now: { 50_000 }
            )
        )
        let first = registry.ensureSpeaker("spk_1")
        let second = registry.ensureSpeaker("spk_2")
        #expect(first.label == "Speaker 1")
        #expect(second.label == "Speaker 2")
        #expect(first.colorIndex == 0)
        #expect(second.colorIndex == 1)
        #expect(first.geminiVoiceName != second.geminiVoiceName)
        #expect(first.sonioxVoiceName != second.sonioxVoiceName)

        #expect(!registry.markCloned("missing", clonedVoiceId: "voice"))
        #expect(!registry.markCloned("spk_1", clonedVoiceId: "   "))
        #expect(registry.markCloning("spk_1"))
        #expect(!registry.markCloning("spk_1"))
        #expect(!registry.markCloning("spk_2"))
        #expect(!registry.markCloned("spk_2", clonedVoiceId: "voice_2"))
        #expect(registry.markCloneFailed("spk_1"))
        #expect(registry.getProfile("spk_1")?.voiceStatus == .failed)
        #expect(registry.getProfile("spk_1")?.clonedVoiceId == nil)
        #expect(registry.markCloning("spk_2"))
        #expect(registry.markCloned("spk_2", clonedVoiceId: "  voice_2  "))
        #expect(registry.getProfile("spk_2")?.voiceStatus == .cloned)
        #expect(registry.getProfile("spk_2")?.clonedVoiceId == "voice_2")
        #expect(registry.markCloneFailed("spk_2"))
        #expect(registry.getProfile("spk_2")?.voiceStatus == .failed)
        #expect(registry.getProfile("spk_2")?.clonedVoiceId == nil)

        // maxClonedSpeakers=0 disables cloning and readyForClone entirely.
        let noClones = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(maxClonedSpeakers: 0, now: { 0 })
        )
        let record = noClones.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: Data(count: 32_000),
            sampleRate: 16_000,
            nowMs: 0
        )
        #expect(record.profile.speechDurationMs == 1_000)
        #expect(!record.readyForClone)
        #expect(record.enrollmentPcmBytes == 0)
    }

    @Test("Enrollment accumulates per sample rate, resets on rate change, caps at 12s, and min-speech clamps")
    func enrollmentAndCloneReadyBoundaries() {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        let chunk16k = Data(count: 8_000) // 250ms at 16kHz
        let first = registry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: chunk16k,
            sampleRate: 16_000,
            nowMs: 0
        )
        #expect(first.changed)
        #expect(!first.readyForClone)
        #expect(first.enrollmentPcmBytes == 0)
        #expect(first.profile.speechDurationMs == 250)
        let second = registry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: chunk16k,
            sampleRate: 16_000,
            nowMs: 250
        )
        #expect(second.readyForClone)
        #expect(second.enrollmentPcmBytes == 16_000)
        #expect(second.profile.speechDurationMs == 500)

        // Changing rate resets the enrollment buffer (16k -> 8k with 2s).
        let chunk8k = Data(count: 4_000) // 250ms at 8kHz
        let switched = registry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: chunk8k,
            sampleRate: 8_000,
            nowMs: 500
        )
        #expect(!switched.readyForClone)
        #expect(switched.enrollmentPcmBytes == 0)
        #expect(switched.profile.speechDurationMs == 750)
        let switchedSecond = registry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: chunk8k,
            sampleRate: 8_000,
            nowMs: 750
        )
        #expect(switchedSecond.readyForClone)
        #expect(switchedSecond.enrollmentPcmBytes == 8_000)

        // setCloneMinSpeechMs rounds and clamps to at least 500; invalid values are ignored.
        let thresholdRegistry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        _ = thresholdRegistry.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: Data(count: 16_000), // 500ms at 16kHz
            sampleRate: 16_000,
            nowMs: 0
        )
        thresholdRegistry.setCloneMinSpeechMs(100)
        #expect(
            thresholdRegistry.recordSpeakerSpeech(
                speakerId: "spk_1",
                pcm: Data(count: 0),
                sampleRate: 16_000,
                nowMs: 1
            ).readyForClone
        )
        thresholdRegistry.setCloneMinSpeechMs(600)
        #expect(
            !thresholdRegistry.recordSpeakerSpeech(
                speakerId: "spk_1",
                pcm: Data(count: 0),
                sampleRate: 16_000,
                nowMs: 2
            ).readyForClone
        )
        thresholdRegistry.setCloneMinSpeechMs(.nan)
        #expect(
            !thresholdRegistry.recordSpeakerSpeech(
                speakerId: "spk_1",
                pcm: Data(count: 0),
                sampleRate: 16_000,
                nowMs: 3
            ).readyForClone
        )

        // Enrollment cap is 12s of audio.
        let capped = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        let huge = Data(count: 400_000) // 12.5s at 16kHz
        let cappedResult = capped.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: huge,
            sampleRate: 16_000,
            nowMs: 0
        )
        #expect(cappedResult.profile.speechDurationMs == 12_500)
        #expect(cappedResult.readyForClone)
        #expect(cappedResult.enrollmentPcmBytes == 384_000)

        // Invalid sample rate defaults to 16kHz; odd trailing byte is ignored.
        let fallbackRate = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        let invalidRate = fallbackRate.recordSpeakerSpeech(
            speakerId: "spk_1",
            pcm: Data(count: 32_001),
            sampleRate: 1_000,
            nowMs: 0
        )
        #expect(invalidRate.profile.speechDurationMs == 1_000)
        #expect(invalidRate.readyForClone)
        #expect(invalidRate.enrollmentPcmBytes == 32_000)
    }

    @Test("Pitch-driven gender inference respects user locks, median history, and voice pools; updates sanitize names")
    func pitchGenderAndProfileUpdates() throws {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(now: { 0 })
        )
        _ = registry.ensureSpeaker("spk_locked")
        let locked = registry.applyUserUpdate(
            "spk_locked",
            update: GatheringSpeakerUpdate(customName: "  May  ", gender: .male)
        )
        #expect(locked.customName == "May")
        #expect(locked.label == "May")
        #expect(locked.gender == .male)
        #expect(GatheringVoices.geminiMale.contains(locked.geminiVoiceName))
        #expect(GatheringVoices.sonioxMale.contains(locked.sonioxVoiceName))

        let longName = registry.applyUserUpdate(
            "spk_locked",
            update: GatheringSpeakerUpdate(customName: String(repeating: "n", count: 40), gender: nil)
        )
        #expect(longName.customName?.count == 32)
        let cleared = registry.applyUserUpdate(
            "spk_locked",
            update: GatheringSpeakerUpdate(customName: "   ", gender: nil)
        )
        #expect(cleared.customName == nil)
        #expect(cleared.label == "Speaker 1")

        let highPitch = postParitySquareWavePCM16(samples: 700, period: 20)
        let lockedRecord = registry.recordSpeakerSpeech(
            speakerId: "spk_locked",
            pcm: highPitch,
            sampleRate: 6_000,
            nowMs: 1
        )
        #expect(lockedRecord.profile.estimatedPitchHz != nil)
        #expect(lockedRecord.profile.gender == .male) // user lock is not overwritten by pitch inference
        #expect(GatheringVoices.geminiMale.contains(lockedRecord.profile.geminiVoiceName))
        #expect(GatheringVoices.sonioxMale.contains(lockedRecord.profile.sonioxVoiceName))

        _ = registry.ensureSpeaker("spk_free")
        // 6000 / 35 ~= 171Hz falls in the neutral band (162..<178).
        let neutralPitch = postParitySquareWavePCM16(samples: 700, period: 35)
        let inferredNeutral = registry.recordSpeakerSpeech(
            speakerId: "spk_free",
            pcm: neutralPitch,
            sampleRate: 6_000,
            nowMs: 2
        )
        let pitch = try #require(inferredNeutral.profile.estimatedPitchHz)
        #expect(pitch > 162 && pitch < 178)
        #expect(inferredNeutral.profile.gender == .neutral)
        #expect(GatheringVoices.geminiNeutral.contains(inferredNeutral.profile.geminiVoiceName))
        #expect(GatheringVoices.sonioxNeutral.contains(inferredNeutral.profile.sonioxVoiceName))

        // Median of [~171, ~300] is ~235Hz -> female, and a >=5Hz shift marks changed.
        let inferredFemale = registry.recordSpeakerSpeech(
            speakerId: "spk_free",
            pcm: highPitch,
            sampleRate: 6_000,
            nowMs: 3
        )
        #expect(inferredFemale.profile.estimatedPitchHz != nil)
        #expect(inferredFemale.profile.gender == .female)
        #expect(inferredFemale.changed)
        #expect(GatheringVoices.geminiFemale.contains(inferredFemale.profile.geminiVoiceName))
        #expect(GatheringVoices.sonioxFemale.contains(inferredFemale.profile.sonioxVoiceName))

        // Third sample returns the median to the neutral band [~171, ~171, ~300].
        let smoothed = registry.recordSpeakerSpeech(
            speakerId: "spk_free",
            pcm: neutralPitch,
            sampleRate: 6_000,
            nowMs: 4
        )
        let smoothedPitch = try #require(smoothed.profile.estimatedPitchHz)
        #expect(smoothedPitch > 162 && smoothedPitch < 178)
        #expect(smoothed.profile.gender == .neutral)
        #expect(smoothed.changed)
        #expect(GatheringVoices.geminiNeutral.contains(smoothed.profile.geminiVoiceName))
        #expect(inferGenderFromPitchHz(nil) == .neutral)
        #expect(inferGenderFromPitchHz(.nan) == .neutral)
        #expect(inferGenderFromPitchHz(150) == .male)
        #expect(inferGenderFromPitchHz(177.9) == .neutral)
        #expect(inferGenderFromPitchHz(178) == .female)
    }

    @Test("Speaker IDs truncate and normalize, fallback window is inclusive, record refreshes fallback, reset clears")
    func speakerIdentityAndFallbackWindows() {
        let clock = PostParityClock(50_000)
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(now: { clock.nowMs })
        )
        let truncated = registry.ensureSpeaker("astronaut-name-that-is-too-long")
        #expect(truncated.speakerId == "astronaut-name-that-is-t")
        let blank = registry.ensureSpeaker("   \n\t ")
        #expect(blank.speakerId == "1")
        let normalized = registry.ensureSpeaker("Guest\nOne")
        #expect(normalized.speakerId == "Guest One")
        #expect(registry.getProfile("Guest\nOne")?.speakerId == "Guest One")

        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: " Guest\nOne ", nowMs: nil) == "Guest One")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 50_000) == "Guest One")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 56_000) == "Guest One")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 56_001) == "1")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 49_999) == "1")

        _ = registry.recordSpeakerSpeech(
            speakerId: "spk_recorded",
            pcm: Data(count: 0),
            sampleRate: 16_000,
            nowMs: 60_000
        )
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 66_000) == "spk_recorded")
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 66_001) == "1")

        registry.reset()
        #expect(registry.getAllProfiles().isEmpty)
        let afterReset = registry.ensureSpeaker("spk_new")
        #expect(afterReset.label == "Speaker 1")
        #expect(afterReset.colorIndex == 0)
        #expect(registry.resolveEffectiveSpeakerId(rawSpeaker: nil, nowMs: 80_000) == "1")
    }

    @Test("recordSpeakerSpeech updates pitch but skips enrollment in failed and cloned voice states")
    func recordSpeechNonPresetVoiceStates() throws {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(
                cloneMinSpeechMs: 500,
                now: { 0 }
            )
        )
        let highPitch = postParitySquareWavePCM16(samples: 700, period: 20) // 300.1 Hz at 6 kHz

        _ = registry.ensureSpeaker("failed")
        #expect(registry.markCloneFailed("failed"))
        var failedResult = registry.recordSpeakerSpeech(
            speakerId: "failed",
            pcm: highPitch,
            sampleRate: 6_000,
            nowMs: 0
        )
        let failedPitch = try #require(failedResult.profile.estimatedPitchHz)
        #expect(abs(failedPitch - 300.1) < 1e-9)
        #expect(failedResult.profile.gender == .female)
        #expect(failedResult.profile.voiceStatus == .failed)
        #expect(failedResult.profile.clonedVoiceId == nil)
        #expect(failedResult.profile.speechDurationMs == 117)
        #expect(failedResult.changed)
        #expect(!failedResult.readyForClone)
        #expect(failedResult.enrollmentPcmBytes == 0)

        // Repeating past cloneMinSpeechMs still never enrolls or becomes ready in failed state.
        for index in 1...4 {
            failedResult = registry.recordSpeakerSpeech(
                speakerId: "failed",
                pcm: highPitch,
                sampleRate: 6_000,
                nowMs: Double(index)
            )
        }
        #expect(failedResult.profile.speechDurationMs == 583)
        #expect(failedResult.profile.voiceStatus == .failed)
        #expect(!failedResult.readyForClone)
        #expect(failedResult.enrollmentPcmBytes == 0)
        #expect(!failedResult.changed)

        _ = registry.ensureSpeaker("cloned")
        #expect(registry.markCloned("cloned", clonedVoiceId: "voice_cloned"))
        let clonedResult = registry.recordSpeakerSpeech(
            speakerId: "cloned",
            pcm: highPitch,
            sampleRate: 6_000,
            nowMs: 10
        )
        #expect(clonedResult.profile.voiceStatus == .cloned)
        #expect(clonedResult.profile.clonedVoiceId == "voice_cloned")
        #expect(clonedResult.profile.gender == .female)
        #expect(clonedResult.profile.estimatedPitchHz != nil)
        #expect(!clonedResult.readyForClone)
        #expect(clonedResult.enrollmentPcmBytes == 0)
        #expect(clonedResult.changed)
    }

    @Test("recordSpeakerSpeech rate reset, changed flag delta boundary, and gender lock gating")
    func recordSpeechRateSwitchChangedAndGenderLock() throws {
        let registry = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(
                cloneMinSpeechMs: 500,
                now: { 0 }
            )
        )
        let chunk16k = Data(count: 8_000)
        let first = registry.recordSpeakerSpeech(
            speakerId: "rate",
            pcm: chunk16k,
            sampleRate: 16_000,
            nowMs: 0
        )
        #expect(first.changed)
        #expect(first.profile.speechDurationMs == 250)
        #expect(!first.readyForClone)
        let second = registry.recordSpeakerSpeech(
            speakerId: "rate",
            pcm: chunk16k,
            sampleRate: 16_000,
            nowMs: 1
        )
        #expect(!second.changed)
        #expect(second.readyForClone)
        #expect(second.enrollmentPcmBytes == 16_000)

        let chunk8k = Data(count: 4_000)
        let switched = registry.recordSpeakerSpeech(
            speakerId: "rate",
            pcm: chunk8k,
            sampleRate: 8_000,
            nowMs: 2
        )
        #expect(!switched.changed)
        #expect(switched.profile.speechDurationMs == 750)
        #expect(!switched.readyForClone)
        #expect(switched.enrollmentPcmBytes == 0)
        let reEnrolled = registry.recordSpeakerSpeech(
            speakerId: "rate",
            pcm: chunk8k,
            sampleRate: 8_000,
            nowMs: 3
        )
        #expect(!reEnrolled.changed)
        #expect(reEnrolled.readyForClone)
        #expect(reEnrolled.enrollmentPcmBytes == 8_000)

        // At 8 kHz: period 39 -> 205.1 Hz, period 40 -> 200.1 Hz, period 41 -> 195.1 Hz.
        let p39 = postParitySquareWavePCM16(samples: 1_400, period: 39)
        let p40 = postParitySquareWavePCM16(samples: 1_400, period: 40)
        let p41 = postParitySquareWavePCM16(samples: 1_400, period: 41)

        // Median(205.1, 195.1) = 200.1 => exactly 5.0 Hz delta (>= 5 changes).
        let exactBoundary = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        let firstBoundary = exactBoundary.recordSpeakerSpeech(
            speakerId: "delta",
            pcm: p39,
            sampleRate: 8_000,
            nowMs: 0
        )
        #expect(abs((firstBoundary.profile.estimatedPitchHz ?? 0) - 205.1) < 1e-9)
        #expect(firstBoundary.profile.gender == .female)
        #expect(firstBoundary.changed)
        let secondBoundary = exactBoundary.recordSpeakerSpeech(
            speakerId: "delta",
            pcm: p41,
            sampleRate: 8_000,
            nowMs: 1
        )
        #expect(abs((secondBoundary.profile.estimatedPitchHz ?? 0) - 200.1) < 1e-9)
        #expect(secondBoundary.profile.gender == .female)
        #expect(secondBoundary.changed)
        let thirdBoundary = exactBoundary.recordSpeakerSpeech(
            speakerId: "delta",
            pcm: p41,
            sampleRate: 8_000,
            nowMs: 2
        )
        #expect(abs((thirdBoundary.profile.estimatedPitchHz ?? 0) - 195.1) < 1e-9)
        #expect(thirdBoundary.changed)
        let fourthBoundary = exactBoundary.recordSpeakerSpeech(
            speakerId: "delta",
            pcm: p41,
            sampleRate: 8_000,
            nowMs: 3
        )
        #expect(abs((fourthBoundary.profile.estimatedPitchHz ?? 0) - 195.1) < 1e-9)
        #expect(!fourthBoundary.changed)

        // Median(205.1, 200.1) = 202.6 => 2.5 Hz delta (< 5 stays unchanged).
        let smallDelta = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        _ = smallDelta.recordSpeakerSpeech(
            speakerId: "small",
            pcm: p39,
            sampleRate: 8_000,
            nowMs: 0
        )
        let smallSecond = smallDelta.recordSpeakerSpeech(
            speakerId: "small",
            pcm: p40,
            sampleRate: 8_000,
            nowMs: 1
        )
        #expect(abs((smallSecond.profile.estimatedPitchHz ?? 0) - 202.6) < 1e-9)
        #expect(smallSecond.profile.gender == .female)
        #expect(!smallSecond.changed)

        // User gender lock suppresses inferred gender/voice updates and their changed flag.
        let locked = GatheringSpeakerRegistry(
            options: GatheringSpeakerRegistryOptions(cloneMinSpeechMs: 500, now: { 0 })
        )
        let userLocked = locked.applyUserUpdate(
            "locked",
            update: GatheringSpeakerUpdate(gender: .male)
        )
        #expect(userLocked.gender == .male)
        let highPitch = postParitySquareWavePCM16(samples: 700, period: 20) // 300.1 Hz at 6 kHz
        let lockedFirst = locked.recordSpeakerSpeech(
            speakerId: "locked",
            pcm: highPitch,
            sampleRate: 6_000,
            nowMs: 0
        )
        #expect(lockedFirst.profile.gender == .male)
        #expect(GatheringVoices.geminiMale.contains(lockedFirst.profile.geminiVoiceName))
        #expect(GatheringVoices.sonioxMale.contains(lockedFirst.profile.sonioxVoiceName))
        #expect(abs((lockedFirst.profile.estimatedPitchHz ?? 0) - 300.1) < 1e-9)
        #expect(lockedFirst.changed)
        let lockedSecond = locked.recordSpeakerSpeech(
            speakerId: "locked",
            pcm: highPitch,
            sampleRate: 6_000,
            nowMs: 1
        )
        #expect(lockedSecond.profile.gender == .male)
        #expect(!lockedSecond.changed)
    }
}

@Suite("Post-parity harvested invariants — Speech gate and manual resilience")
struct PostParitySpeechGateAndManualTests {
    private func gateFrame(
        pcm: String,
        silence: String = "sil",
        samples: Int = 320,
        rms: Double,
        noiseFloor: Double = 0.001,
        processorSpeech: Bool = false,
        rejectedNoise: Bool = false,
        playbackActive: Bool = false,
        nowMs: Double,
        frameDurationMs: Double? = 20,
        sampleRate: Double = 16_000,
        whisperSafe: Bool = false,
        aecConfirmedOn: Bool = true,
        coalescePreRoll: Bool = false,
        applyBoundaryFade: Bool = false,
        config: LiveSpeechGateConfig? = nil
    ) -> SpeechGateFrameInput {
        SpeechGateFrameInput(
            pcmBase64: pcm,
            silenceBase64: silence,
            samplesLength: samples,
            frameRms: rms,
            noiseFloor: noiseFloor,
            isProcessorSpeech: processorSpeech,
            isRejectedNoise: rejectedNoise,
            playbackActive: playbackActive,
            nowMs: nowMs,
            frameDurationMs: frameDurationMs,
            sampleRate: sampleRate,
            whisperSafe: whisperSafe,
            aecConfirmedOn: aecConfirmedOn,
            coalescePreRoll: coalescePreRoll,
            applyBoundaryFade: applyBoundaryFade,
            config: config
        )
    }

    @Test("Speech gate coalescing handles single, invalid, odd-byte, max-byte, and split payloads")
    func speechGateCoalesceEdges() {
        let single = Data([1, 2, 3, 4]).base64EncodedString()
        #expect(LiveSpeechGate.coalescePcm16Base64Chunks([single]) == [single])
        #expect(LiveSpeechGate.coalescePcm16Base64Chunks(["", ""]) == ["", ""])
        #expect(LiveSpeechGate.coalescePcm16Base64Chunks(["!!!!", single]) == ["!!!!", single])
        #expect(LiveSpeechGate.coalescePcm16Base64Chunks(["AQ==", single]) == ["AQ==", single])

        let odd = Data([1, 2, 3]).base64EncodedString()
        let even = Data([4, 5]).base64EncodedString()
        let oddCoalesced = LiveSpeechGate.coalescePcm16Base64Chunks([odd, even])
        #expect(oddCoalesced.count == 1)
        #expect(Data(base64Encoded: oddCoalesced[0]) == Data([1, 2, 4, 5]))

        let chunk = Data([1, 2, 3, 4]).base64EncodedString()
        let split = LiveSpeechGate.coalescePcm16Base64Chunks([chunk, chunk, chunk], maxSingleFrameBytes: 8)
        #expect(split.count == 2)
        let splitBytes = split.compactMap { Data(base64Encoded: $0) }
        #expect(splitBytes.map(\.count) == [6, 6])
        #expect(splitBytes[0] + splitBytes[1] == Data([1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]))
    }

    @Test("Playback start clamps hangover on loud barge-in, trims pre-roll to 100ms, and honors playback onset")
    func speechGatePlaybackStartAndPreRollCap() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 1_900,
                playbackHangoverMs: 700,
                preRollMs: 400,
                minOnsetMs: 20
            )
        )
        let opened = gate.evaluateFrame(
            gateFrame(pcm: "speech", rms: 0.08, processorSpeech: true, nowMs: 0)
        )
        #expect(opened.gateOpen)

        // Loud barge-in keeps the gate open with playback hangover clamped to 700ms.
        let loud = gate.evaluateFrame(
            gateFrame(pcm: "loud", rms: 0.08, playbackActive: true, nowMs: 20)
        )
        #expect(loud.gateOpen)
        var openFrames = 0
        for index in 1...40 {
            let quiet = gate.evaluateFrame(
                gateFrame(
                    pcm: "quiet-\(index)",
                    rms: 0.0004,
                    playbackActive: true,
                    nowMs: 20 + Double(index) * 20
                )
            )
            if quiet.gateOpen { openFrames += 1 }
        }
        #expect(openFrames == 34)

        // Pre-roll is capped to 100ms (5 frames at 20ms) at playback onset.
        let preRollGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                hangoverMs: 0,
                playbackHangoverMs: 100,
                preRollMs: 400,
                minOnsetMs: 20
            )
        )
        for index in 0..<20 {
            let res = preRollGate.evaluateFrame(
                gateFrame(
                    pcm: "pre\(index)",
                    rms: 0.0004,
                    nowMs: Double(index) * 20
                )
            )
            #expect(!res.gateOpen)
        }
        for index in 0..<3 {
            let res = preRollGate.evaluateFrame(
                gateFrame(
                    pcm: "pb\(index)",
                    rms: 0.08,
                    playbackActive: true,
                    nowMs: 400 + Double(index) * 20
                )
            )
            if index < 2 {
                #expect(!res.gateOpen)
            } else {
                #expect(res.gateOpen)
                #expect(res.framesToSend == ["pre17", "pre18", "pre19", "pb0", "pb1", "pb2"])
            }
        }
    }

    @Test("Pre-roll silence debt skips an equal number of idle frames and onShielded resets debt and speech flag")
    func speechGateDebtAndShieldedFlags() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        for index in 0..<10 {
            let res = gate.evaluateFrame(
                gateFrame(pcm: "pre\(index)", rms: 0.0004, nowMs: Double(index) * 20)
            )
            #expect(!res.gateOpen)
        }
        let opened = gate.evaluateFrame(
            gateFrame(pcm: "speech", rms: 0.08, processorSpeech: true, nowMs: 200)
        )
        #expect(opened.gateOpen)
        #expect(opened.framesToSend.count == 11)

        for index in 0..<10 {
            let skipped = gate.evaluateFrame(
                gateFrame(pcm: "idle\(index)", rms: 0.0004, nowMs: 220 + Double(index) * 20)
            )
            #expect(!skipped.gateOpen)
            #expect(skipped.framesToSend.isEmpty)
        }
        let repaid = gate.evaluateFrame(
            gateFrame(pcm: "idle10", rms: 0.0004, nowMs: 420)
        )
        #expect(!repaid.gateOpen)
        #expect(repaid.framesToSend == ["sil"])

        // onShielded clears pre-roll debt and keeps hasSentSpeechSinceTurnReset until turn completion.
        let shieldedGate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(hangoverMs: 0, preRollMs: 200, minOnsetMs: 20)
        )
        for index in 0..<10 {
            _ = shieldedGate.evaluateFrame(
                gateFrame(pcm: "pre\(index)", rms: 0.0004, nowMs: Double(index) * 20)
            )
        }
        _ = shieldedGate.evaluateFrame(
            gateFrame(pcm: "speech", rms: 0.08, processorSpeech: true, nowMs: 200)
        )
        #expect(shieldedGate.hasSentSpeechSinceTurnReset)
        shieldedGate.onShielded()
        #expect(!shieldedGate.isGateOpen)
        #expect(shieldedGate.hasSentSpeechSinceTurnReset)
        let afterShield = shieldedGate.evaluateFrame(
            gateFrame(pcm: "idle", rms: 0.0004, nowMs: 220)
        )
        #expect(afterShield.framesToSend == ["sil"])
        shieldedGate.onTurnCompleted()
        #expect(!shieldedGate.hasSentSpeechSinceTurnReset)
        shieldedGate.reset()
        #expect(!shieldedGate.isGateOpen)
        #expect(!shieldedGate.hasSentSpeechSinceTurnReset)
    }

    @Test("Config validation, nil reset, and preRollMs=0 clearing drop buffered pre-roll")
    func speechGateConfigValidationAndReset() {
        let gate = LiveSpeechGate(
            initialConfig: LiveSpeechGateConfig(
                idleRmsMin: .nan,
                idleFloorMult: 0,
                hangoverMs: -5,
                preRollMs: 400,
                minOnsetMs: 20
            )
        )
        for index in 0..<5 {
            _ = gate.evaluateFrame(gateFrame(pcm: "pre\(index)", rms: 0.0004, nowMs: Double(index) * 20))
        }
        gate.updateConfig(LiveSpeechGateConfig(preRollMs: 0, minOnsetMs: 20))
        let opened = gate.evaluateFrame(
            gateFrame(pcm: "speech", rms: 0.08, processorSpeech: true, nowMs: 200)
        )
        #expect(opened.gateOpen)
        #expect(opened.framesToSend == ["speech"])

        // updateConfig(nil) restores defaults; invalid values are ignored.
        let defaults = LiveSpeechGate()
        _ = defaults.evaluateFrame(
            gateFrame(
                pcm: "speech",
                rms: 0.08,
                processorSpeech: true,
                nowMs: 0,
                config: LiveSpeechGateConfig(hangoverMs: 100, preRollMs: 0)
            )
        )
        defaults.updateConfig(nil)
        let res = defaults.evaluateFrame(
            gateFrame(pcm: "next", rms: 0.0004, nowMs: 20)
        )
        // Default hangover (1900ms) is restored, so gate remains open.
        #expect(res.gateOpen)
    }

    @Test("Manual resilience classifiers cover all error branches, track health, and recreate policies")
    func manualResiliencePredicates() {
        #expect(!ManualTurnResilience.isMicPermissionDeniedError(nil))
        for name in ["NotAllowedError", "PermissionDeniedError", "SecurityError"] {
            #expect(ManualTurnResilience.isMicPermissionDeniedError(WrappedError(name: name)))
        }
        #expect(
            ManualTurnResilience.isMicPermissionDeniedError(
                WrappedError(name: "Error", message: "Permission denied by user")
            )
        )
        #expect(
            ManualTurnResilience.isMicPermissionDeniedError(
                WrappedError(name: "Error", message: "Not allowed to access microphone")
            )
        )
        #expect(!ManualTurnResilience.isMicPermissionDeniedError(WrappedError(name: "Error", message: "busy")))

        #expect(ManualTurnResilience.shouldRetryGetUserMediaError(nil))
        for name in ["AbortError", "TrackStartError", "OverconstrainedError", ""] {
            #expect(ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: name)))
        }
        for name in ["NotFoundError", "DevicesNotFoundError", "NotAllowedError", "WeirdError"] {
            #expect(!ManualTurnResilience.shouldRetryGetUserMediaError(WrappedError(name: name)))
        }
        #expect(
            !ManualTurnResilience.shouldRetryGetUserMediaError(
                WrappedError(name: "Error", message: "not allowed")
            )
        )

        #expect(
            ManualTurnResilience.formatMicStartErrorMessage(nil) ==
                "Microphone was momentarily busy. Please tap again."
        )
        #expect(
            ManualTurnResilience.formatMicStartErrorMessage(
                WrappedError(name: "NotFoundError", message: "permission denied")
            ) == "Microphone access is needed for voice translation. Please allow microphone permissions."
        )
        #expect(
            ManualTurnResilience.formatMicStartErrorMessage(WrappedError(name: "NotFoundError")) ==
                "No microphone was found on this device."
        )

        #expect(
            ManualTurnResilience.shouldSwitchManualTurnToLocalCapture(
                turnMode: "manual",
                manualStop: false,
                finishingTurn: false,
                micPipelineActive: true
            )
        )
        for (mode, stop, finishing, pipeline) in [
            ("auto", false, false, true),
            ("manual", true, false, true),
            ("manual", false, true, true),
            ("manual", false, false, false),
        ] {
            #expect(
                !ManualTurnResilience.shouldSwitchManualTurnToLocalCapture(
                    turnMode: mode,
                    manualStop: stop,
                    finishingTurn: finishing,
                    micPipelineActive: pipeline
                )
            )
        }

        #expect(
            ManualTurnResilience.resolveManualReadyAction(
                pendingFinishAfterReady: false,
                drainingOrStartingMic: true,
                queuedFramesCount: 0
            ) == .streamLive
        )
        #expect(
            ManualTurnResilience.resolveManualReadyAction(
                pendingFinishAfterReady: true,
                drainingOrStartingMic: false,
                queuedFramesCount: 3
            ) == .finishNow
        )
        #expect(ManualTurnResilience.computePcm16FrameDurationMs(sampleCount: 320) == 20)
        #expect(ManualTurnResilience.computePcm16FrameDurationMs(sampleCount: 320, sampleRate: 8_000) == 40)
        #expect(ManualTurnResilience.computePcm16FrameDurationMs(sampleCount: 320, sampleRate: 0) == 0)

        #expect(!ManualTurnResilience.hasLiveUnmutedAudioTrack(nil))
        #expect(!ManualTurnResilience.hasLiveUnmutedAudioTrack([]))
        #expect(
            ManualTurnResilience.hasLiveUnmutedAudioTrack([
                AudioTrackHealthLike(readyState: "live", enabled: true, muted: false),
            ])
        )
        #expect(
            ManualTurnResilience.hasLiveUnmutedAudioTrack([
                AudioTrackHealthLike(readyState: "live", enabled: nil, muted: nil),
            ])
        )
        #expect(
            !ManualTurnResilience.hasLiveUnmutedAudioTrack([
                AudioTrackHealthLike(readyState: "live", enabled: false, muted: false),
            ])
        )
        #expect(
            !ManualTurnResilience.hasLiveUnmutedAudioTrack([
                AudioTrackHealthLike(readyState: "live", enabled: true, muted: true),
            ])
        )
        #expect(
            !ManualTurnResilience.hasLiveUnmutedAudioTrack([
                AudioTrackHealthLike(readyState: "ended", enabled: true, muted: false),
            ])
        )

        #expect(ManualTurnResilience.shouldRecreateAudioContext(state: nil, previousTurnStalled: false))
        #expect(ManualTurnResilience.shouldRecreateAudioContext(state: "", previousTurnStalled: false))
        #expect(ManualTurnResilience.shouldRecreateAudioContext(state: "closed", previousTurnStalled: false))
        #expect(ManualTurnResilience.shouldRecreateAudioContext(state: "interrupted", previousTurnStalled: false))
        #expect(!ManualTurnResilience.shouldRecreateAudioContext(state: "running", previousTurnStalled: false))
        #expect(ManualTurnResilience.shouldRecreateAudioContext(state: "running", previousTurnStalled: true))
        #expect(ManualTurnResilience.shouldRecreateAudioContext(state: "running", previousTurnStalled: false, wasBackgrounded: true))
        #expect(ManualTurnResilience.shouldRecreateAudioContextPostMic(state: nil))
        #expect(ManualTurnResilience.shouldRecreateAudioContextPostMic(state: ""))
        #expect(ManualTurnResilience.shouldRecreateAudioContextPostMic(state: "closed"))
        #expect(!ManualTurnResilience.shouldRecreateAudioContextPostMic(state: "interrupted"))
        #expect(!ManualTurnResilience.shouldRecreateAudioContextPostMic(state: "running"))

        #expect(ManualTurnResilience.shouldFallbackToScriptProcessor(framesReceived: 0, isWorkletMode: true))
        #expect(ManualTurnResilience.shouldFallbackToScriptProcessor(framesReceived: -1, isWorkletMode: true))
        #expect(!ManualTurnResilience.shouldFallbackToScriptProcessor(framesReceived: 1, isWorkletMode: true))
        #expect(!ManualTurnResilience.shouldFallbackToScriptProcessor(framesReceived: 0, isWorkletMode: false))

        #expect(!ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(turnMode: "auto", framesReceived: 0, nonZeroFrames: 0))
        #expect(ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(turnMode: "manual", framesReceived: 0, nonZeroFrames: 0))
        #expect(ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(turnMode: "manual", framesReceived: -5, nonZeroFrames: 0))
        #expect(!ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(turnMode: "manual", framesReceived: 19, nonZeroFrames: 0))
        #expect(ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(turnMode: "manual", framesReceived: 20, nonZeroFrames: 0))
        #expect(!ManualTurnResilience.shouldMarkAudioContextSuspectOnTurnEnd(turnMode: "manual", framesReceived: 20, nonZeroFrames: 1))

        #expect(ManualTurnResilience.shouldKeepManualAudioFrame(turnMode: "manual", manualStop: false))
        #expect(!ManualTurnResilience.shouldKeepManualAudioFrame(turnMode: "manual", manualStop: true))
        #expect(!ManualTurnResilience.shouldKeepManualAudioFrame(turnMode: "auto", manualStop: false))

        #expect(!ManualTurnResilience.canRescueManualTurnWithAudio(speaker: "auto", inputAudioBase64: String(repeating: "A", count: 64)))
        #expect(!ManualTurnResilience.canRescueManualTurnWithAudio(speaker: "en", inputAudioBase64: nil))
        #expect(!ManualTurnResilience.canRescueManualTurnWithAudio(speaker: "en", inputAudioBase64: String(repeating: "A", count: 63)))
        #expect(ManualTurnResilience.canRescueManualTurnWithAudio(speaker: "en", inputAudioBase64: String(repeating: "A", count: 64)))
    }

    @Test("Bounded manual PCM buffer clamps bounds, accepts exact capacity, latches overflow, and resets on drain/clear")
    func boundedManualPcmBufferEdges() {
        #expect(BoundedManualPcmBuffer(maxDurationMs: 500).maxDurationMs == 1_000)
        #expect(BoundedManualPcmBuffer(maxDurationMs: .nan).maxDurationMs == 30_000)
        #expect(BoundedManualPcmBuffer(maxDurationMs: 2_000.9).maxDurationMs == 2_000)

        let buffer = BoundedManualPcmBuffer(maxDurationMs: 1_000)
        #expect(buffer.push(base64: "", frameDurationMs: 20).accepted == false)
        #expect(!buffer.hasOverflowed)
        #expect(buffer.push(base64: "A", frameDurationMs: 0).accepted == false)
        #expect(buffer.push(base64: "A", frameDurationMs: -1).accepted == false)
        #expect(!buffer.hasOverflowed)
        #expect(buffer.push(base64: "A", frameDurationMs: 600) == (true, false))
        #expect(buffer.push(base64: "B", frameDurationMs: 400) == (true, false))
        #expect(buffer.snapshot() == ["A", "B"])
        #expect(buffer.length == 2)
        #expect(buffer.currentDurationMs == 1_000)
        #expect(buffer.push(base64: "C", frameDurationMs: 1) == (false, true))
        #expect(buffer.hasOverflowed)
        #expect(buffer.push(base64: "D", frameDurationMs: 1) == (false, true))
        #expect(buffer.drain() == ["A", "B"])
        #expect(buffer.length == 0)
        #expect(buffer.currentDurationMs == 0)
        #expect(!buffer.hasOverflowed)
        #expect(buffer.push(base64: "E", frameDurationMs: 100) == (true, false))
        buffer.clear()
        #expect(buffer.snapshot().isEmpty)
        #expect(buffer.length == 0)
        #expect(buffer.currentDurationMs == 0)
        #expect(!buffer.hasOverflowed)
    }
}

@Suite("Post-parity harvested invariants — Speaker memory, guardrails, language, lifecycle, walkie")
struct PostParityLogicInvariantTests {
    @Test("Speaker memory sanitization dedupes, filters, truncates, and assigns fallback correction ids")
    func speakerMemorySanitizeAndCorrections() {
        let longWord = String(repeating: "x", count: 50)
        let raw = RawSpeakerMemory(
            vocabulary: [
                "  Khao   Soi ", "123", "you", "a", "Khao Soi", "Tere", "Ari", longWord,
            ],
            corrections: [
                RawLearnedCorrection(id: nil, heard: "  sawasdee ", meant: "สวัสดี", lang: "th"),
                RawLearnedCorrection(id: "dup", heard: "sawasdee", meant: "hello", lang: "th"),
                RawLearnedCorrection(id: "same", heard: "terE", meant: "tere", lang: nil),
                RawLearnedCorrection(id: " id-1 ", heard: "ok", meant: "Laur", lang: "xx"),
            ]
        )
        let sanitized = SpeakerMemoryLogic.sanitizeSpeakerMemory(raw)
        let truncatedWord = String(String.UnicodeScalarView(longWord.unicodeScalars.prefix(48)))
        #expect(sanitized.vocabulary == ["Khao Soi", "Ari", truncatedWord])
        #expect(sanitized.corrections.count == 2)
        #expect(sanitized.corrections[0].id == "corr-1")
        #expect(sanitized.corrections[0].heard == "sawasdee")
        #expect(sanitized.corrections[0].meant == "สวัสดี")
        #expect(sanitized.corrections[0].lang == .th)
        #expect(sanitized.corrections[1].id == "id-1")
        #expect(sanitized.corrections[1].lang == .en)
        #expect(SpeakerMemoryLogic.sanitizeSpeakerMemory(nil).vocabulary.isEmpty)

        // Sanitized vocabulary and corrections are capped at 40 and 12 respectively.
        let manyVocab = RawSpeakerMemory(
            vocabulary: (0..<45).map { "term\($0)" },
            corrections: nil
        )
        #expect(SpeakerMemoryLogic.sanitizeSpeakerMemory(manyVocab).vocabulary.count == 40)
        let manyCorrections = RawSpeakerMemory(
            vocabulary: [],
            corrections: (0..<15).map { RawLearnedCorrection(heard: "h\($0)", meant: "m\($0)", lang: "en") }
        )
        let cappedCorrections = SpeakerMemoryLogic.sanitizeSpeakerMemory(manyCorrections)
        #expect(cappedCorrections.corrections.count == 12)
        #expect(cappedCorrections.corrections.last?.heard == "h11")

        // Vocabulary terms prepend, dedupe case-insensitively, and cap at 40.
        var memory = SpeakerMemoryLogic.createEmptySpeakerMemory()
        for index in 0..<45 {
            memory = SpeakerMemoryLogic.addVocabularyTerm(memory, "Term\(index)")
        }
        #expect(memory.vocabulary.count == 40)
        #expect(memory.vocabulary.first == "Term44")
        #expect(memory.vocabulary.last == "Term5")
        #expect(!memory.vocabulary.contains("Term4"))

        // Corrections dedupe on lang+heard, prepend, cap at 12, and only add short meant phrases to vocab.
        var corrected = SpeakerMemoryLogic.createEmptySpeakerMemory()
        corrected = SpeakerMemoryLogic.recordCorrection(corrected, heard: "wrong", meant: "Khao Soi", lang: .en)
        #expect(corrected.vocabulary == ["Khao Soi"])
        for (heard, meant) in [
            ("four", "one two three four"),
            ("long", String(repeating: "a", count: 29)),
            ("generic", "you"),
        ] {
            let updated = SpeakerMemoryLogic.recordCorrection(
                SpeakerMemoryLogic.createEmptySpeakerMemory(),
                heard: heard,
                meant: meant,
                lang: .en
            )
            #expect(updated.vocabulary.isEmpty)
        }
        #expect(
            SpeakerMemoryLogic.recordCorrection(
                SpeakerMemoryLogic.createEmptySpeakerMemory(),
                heard: "   ",
                meant: "word",
                lang: .en
            ).corrections.isEmpty
        )

        var looped = SpeakerMemoryLogic.createEmptySpeakerMemory()
        for index in 0..<14 {
            looped = SpeakerMemoryLogic.recordCorrection(
                looped,
                heard: "h\(index)",
                meant: "m\(index)",
                lang: .en
            )
        }
        #expect(looped.corrections.count == 12)
        #expect(looped.corrections.first?.heard == "h13")
        looped = SpeakerMemoryLogic.recordCorrection(looped, heard: "H5", meant: "updated", lang: .en)
        #expect(looped.corrections.count == 12)
        #expect(looped.corrections.first?.heard == "H5")
        #expect(looped.corrections.first?.meant == "updated")
        #expect(looped.corrections.filter { $0.heard.lowercased() == "h5" }.count == 1)

        // ASR extraction pulls corrections first, skips generic/over-4-word terms, dedupes.
        let extractionMemory = SpeakerMemory(
            vocabulary: ["Vocab", "one two three four five", "you", "Corrected"],
            corrections: [LearnedCorrection(id: "c1", heard: "heard", meant: "Corrected", lang: .en)]
        )
        let extracted = SpeakerMemoryLogic.extractLearnedVocabForAsr(
            extractionMemory,
            direction: .thToEn,
            partnerLang: .et
        )
        #expect(extracted == ["Corrected", "Vocab"])
        #expect(SpeakerMemoryLogic.extractLearnedVocabForAsr(nil).isEmpty)

        let promptMemory = SpeakerMemory(
            vocabulary: ["A", "B"],
            corrections: [LearnedCorrection(id: "c1", heard: "x", meant: "y", lang: .en)]
        )
        #expect(
            SpeakerMemoryLogic.buildSpeakerMemoryPromptBlock(promptMemory) ==
                "LEARNED COUPLE MEMORY (apply ONLY when heard in the current turn—never insert unprompted):\n- Known names, nicknames & favorite terms: A, B\n- Frequent speech mishearings to auto-fix: \"x\" → \"y\""
        )
        #expect(SpeakerMemoryLogic.buildSpeakerMemoryPromptBlock(nil) == "")
        #expect(SpeakerMemoryLogic.buildSpeakerMemoryPromptBlock(SpeakerMemory()) == "")
    }

    @Test("Translation guardrail enforces piecewise length ratios, script purity, meta, gloss, and repetition reasons")
    func translationGuardrailInventory() {
        func scalarPrefix(_ text: String, _ count: Int) -> String {
            String(String.UnicodeScalarView(text.unicodeScalars.prefix(count)))
        }
        let natural = "The quick brown fox jumps over the lazy dog while morning sunlight warms the quiet market street and children walk to school with bright backpacks"

        // Small source boundary: max(3.5 * len, len + 30).
        let shortSource = "abcdefghij" // 10 scalars, limit=max(35,40)=40
        let forty = scalarPrefix(natural, 39) + "!"
        let fortyOne = forty + "x"
        #expect(forty.unicodeScalars.count == 40 && fortyOne.unicodeScalars.count == 41)
        #expect(TranslationGuardrail.evaluate(sourceText: shortSource, outputText: forty, targetLang: "en").ok)
        #expect(
            TranslationGuardrail.evaluate(sourceText: shortSource, outputText: fortyOne, targetLang: "en").reason ==
                .lengthRatio
        )

        // Medium source: target th ceiling 2.2 vs 2.5 otherwise, strict greater-than.
        let mediumSource = String(repeating: "ก", count: 20)
        let fortyFive = scalarPrefix(natural, 45)
        #expect(fortyFive.unicodeScalars.count == 45)
        #expect(TranslationGuardrail.evaluate(sourceText: mediumSource, outputText: fortyFive, targetLang: "en").ok)
        #expect(
            TranslationGuardrail.evaluate(sourceText: mediumSource, outputText: fortyFive, targetLang: "th").reason ==
                .lengthRatio
        )

        // Long source: target th ceiling 1.8 vs 2.0 otherwise.
        let longSource = String(repeating: "ก", count: 41)
        let accepted82 = scalarPrefix(natural, 82)
        let rejected83 = accepted82 + "z"
        #expect(accepted82.unicodeScalars.count == 82 && rejected83.unicodeScalars.count == 83)
        #expect(TranslationGuardrail.evaluate(sourceText: longSource, outputText: accepted82, targetLang: "en").ok)
        #expect(
            TranslationGuardrail.evaluate(sourceText: longSource, outputText: rejected83, targetLang: "en").reason ==
                .lengthRatio
        )
        let seventyFour = scalarPrefix(natural, 74)
        #expect(
            TranslationGuardrail.evaluate(sourceText: longSource, outputText: seventyFour, targetLang: "th").reason ==
                .lengthRatio
        )

        // Empty output after trimming.
        let empty = TranslationGuardrail.evaluate(sourceText: "Hello", outputText: "   ", targetLang: .en)
        #expect(!empty.ok && empty.reason == .emptyOutput)

        // Script purity target th: Latin share > 0.35 above 25 scalars, stripping source-verbatim Latin tokens.
        let thaiSource = "Hello world"
        let thaiPhrase = "วันนี้อากาศดีมากฉันไปเดินเล่นที่สวนสาธารณะใกล้บ้าน"
        let thaiWithVerbatimLatin = scalarPrefix(thaiPhrase, 28) + " Hello"
        #expect(thaiWithVerbatimLatin.unicodeScalars.count == 34)
        let verbatimResult = TranslationGuardrail.evaluate(
            sourceText: thaiSource,
            outputText: thaiWithVerbatimLatin,
            targetLang: "th"
        )
        #expect(verbatimResult.ok, "\(verbatimResult)")
        let latinOnlySource = "สวัสดีครับ"
        let mixedOutput = String(repeating: "ก", count: 18) + "abcdefghijkl"
        let purity = TranslationGuardrail.evaluate(
            sourceText: latinOnlySource,
            outputText: mixedOutput,
            targetLang: "th"
        )
        #expect(purity.reason == .scriptPurity)
        // <=25 scalars skips Thai purity check.
        let shortMixed = scalarPrefix("สวัสดีครับ", 9) + "abcdefghijklmnop"
        #expect(shortMixed.unicodeScalars.count == 25)
        #expect(TranslationGuardrail.evaluate(
            sourceText: latinOnlySource,
            outputText: shortMixed,
            targetLang: "th"
        ).ok)

        // Script purity target en/et: Thai share > 0.20; exact 20% passes.
        let enPurity = TranslationGuardrail.evaluate(
            sourceText: latinOnlySource,
            outputText: "abcdefghijสวัสดี",
            targetLang: "en"
        )
        #expect(enPurity.reason == .scriptPurity)
        let etPurity = TranslationGuardrail.evaluate(
            sourceText: latinOnlySource,
            outputText: "abcdefghijสวัสดี",
            targetLang: "et"
        )
        #expect(etPurity.reason == .scriptPurity)
        let exactTwenty = TranslationGuardrail.evaluate(
            sourceText: latinOnlySource,
            outputText: "abcdefghกข",
            targetLang: "en"
        )
        #expect(exactTwenty.ok, "\(exactTwenty)")

        // Meta commentary is rejected only when absent from the source.
        let meta = TranslationGuardrail.evaluate(
            sourceText: "สวัสดี",
            outputText: "Note: this is a polite particle.",
            targetLang: "en"
        )
        #expect(meta.reason == .metaCommentary)
        #expect(
            TranslationGuardrail.evaluate(
                sourceText: "Note: hello",
                outputText: "Note: hello",
                targetLang: "en"
            ).ok
        )
        // Thai meta literal question is allowed only for target th when source asks about language.
        let thaiMetaAllowed = TranslationGuardrail.evaluate(
            sourceText: "คำว่า ครับ มีความหมายว่าอะไร",
            outputText: "คำลงท้ายครับ หมายถึงอะไร?",
            targetLang: "th"
        )
        #expect(thaiMetaAllowed.ok)
        let thaiMetaRejected = TranslationGuardrail.evaluate(
            sourceText: "วันนี้อากาศดีมาก",
            outputText: "คำลงท้ายครับ หมายถึงอะไร?",
            targetLang: "th"
        )
        #expect(thaiMetaRejected.reason == .metaCommentary)

        // Trailing parenthetical and dash glosses reject when absent from source.
        let gloss = TranslationGuardrail.evaluate(
            sourceText: "I would like to order pad thai with extra peanuts and a cold beer.",
            outputText: "ได้ (Sure)",
            targetLang: "th"
        )
        #expect(gloss.reason == .parentheticalGloss)
        #expect(
            TranslationGuardrail.evaluate(
                sourceText: "I like (really) coffee",
                outputText: "I like (really) coffee",
                targetLang: "en"
            ).ok
        )
        let dashGloss = TranslationGuardrail.evaluate(
            sourceText: "abcdefghijklmnopqrst",
            outputText: "Hi — this is a long trailing explanation here",
            targetLang: "en"
        )
        #expect(dashGloss.reason == .parentheticalGloss)

        // Repetition loops: Thai run, contiguous Latin run, and token-span repeats; spaced triples under 12 tokens pass.
        let thaiLoop = TranslationGuardrail.evaluate(
            sourceText: "Thank you very much",
            outputText: "สวัสดีสวัสดีสวัสดีสวัสดี",
            targetLang: "th"
        )
        #expect(thaiLoop.reason == .repetitionLoop)
        let latinLoop = TranslationGuardrail.evaluate(
            sourceText: "Hello",
            outputText: "hellohellohello",
            targetLang: "en"
        )
        #expect(latinLoop.reason == .repetitionLoop)
        let spanLoop = TranslationGuardrail.evaluate(
            sourceText: "abcdefghij",
            outputText: "a b c d a b c d a b c d",
            targetLang: "en"
        )
        #expect(spanLoop.reason == .repetitionLoop)
        #expect(
            TranslationGuardrail.evaluate(
                sourceText: "abcdefghijklmn",
                outputText: "hello hello hello",
                targetLang: "en"
            ).ok
        )
        #expect(TranslationGuardrail.isRejected(sourceText: "Hello", outputText: "", targetLang: .th))
    }

    @Test("Language resolver priority covers manual speaker, hints, script detection, and grammar-marker rules")
    func languageResolverPriorityAndDetection() {
        // Manual speaker overrides hints and detection.
        let thaiSpeaker = LiveTurnLanguageResolver.resolveLanguages(
            input: "Hello",
            output: "สวัสดี",
            hintSource: .en,
            hintTarget: .th,
            partner: .et,
            speaker: .th
        )
        #expect(thaiSpeaker.source == .th && thaiSpeaker.target == .et)
        let estonianSpeaker = LiveTurnLanguageResolver.resolveLanguages(
            input: "สวัสดี",
            output: "Hello",
            hintSource: .th,
            hintTarget: .en,
            partner: .en,
            speaker: .et
        )
        #expect(estonianSpeaker.source == .et && estonianSpeaker.target == .th)

        // Both hints used only when exactly one is Thai; both non-Thai hints fall through to detection.
        let bothHints = LiveTurnLanguageResolver.resolveLanguages(
            input: "ignored",
            output: "ignored",
            hintSource: .en,
            hintTarget: .th,
            partner: .et,
            speaker: nil
        )
        #expect(bothHints.source == .et && bothHints.target == .th)
        let bothNonThaiHints = LiveTurnLanguageResolver.resolveLanguages(
            input: "Tere",
            output: "Hello",
            hintSource: .en,
            hintTarget: .en,
            partner: .et,
            speaker: nil
        )
        #expect(bothNonThaiHints.source == .et && bothNonThaiHints.target == .th)

        // Single-sided hints normalize non-Thai to partner.
        let sourceOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "",
            output: "",
            hintSource: .en,
            hintTarget: nil,
            partner: .et,
            speaker: nil
        )
        #expect(sourceOnly.source == .et && sourceOnly.target == .th)
        let targetOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "",
            output: "",
            hintSource: nil,
            hintTarget: .en,
            partner: .et,
            speaker: nil
        )
        #expect(targetOnly.source == .th && targetOnly.target == .et)

        // Input detection precedes output detection; no letters falls back to partner -> Thai; partner .th normalizes.
        let outputOnly = LiveTurnLanguageResolver.resolveLanguages(
            input: "",
            output: "สวัสดี",
            hintSource: nil,
            hintTarget: nil,
            partner: .en,
            speaker: nil
        )
        #expect(outputOnly.source == .en && outputOnly.target == .th)
        let noLetters = LiveTurnLanguageResolver.resolveLanguages(
            input: "12345 !!!",
            output: "",
            hintSource: nil,
            hintTarget: nil,
            partner: .th,
            speaker: nil
        )
        #expect(noLetters.source == .en && noLetters.target == .th)

        // Snapshot resolver concatenates provisional input ahead of output detection.
        let snapshot = LiveTurnSnapshot(
            turnId: 1,
            input: "",
            provisionalInput: "สวัสดี",
            output: ""
        )
        let resolved = LiveTurnLanguageResolver.resolve(snapshot, partnerLang: .en)
        #expect(resolved.sourceLang == .th)
        #expect(resolved.targetLang == .en)

        // Detection rules: script counts, grammar markers vs partner function words, excluded Thai digits/currency.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("ok นะ", partner: .en) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("the นะ", partner: .en) == .en)
        // Estonian partner uses Estonian-only function words, so English loanwords
        // do not flip a Thai-framed utterance to Estonian.
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("the นะ", partner: .et) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("Tere นะ", partner: .en) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("hello นะ", partner: .en) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("ไป Starbucks กันมั้ย", partner: .et) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("Hello สวัสดี", partner: .et) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("กขzx", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("๑๒๓ ฿", partner: .en) == .en)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("สวัสดี", partner: .et) == .th)
        #expect(LiveTurnLanguageResolver.detectPrimaryLanguage("Tere õhtust", partner: .et) == .et)
    }

    @Test("Lifecycle invalid start keeps partner language; multi-turn drain, speaker hints, and empty interim edges")
    func lifecycleEdges() {
        let reducer = LiveSessionLifecycleReducer(partnerLang: .en)
        let invalidStart = reducer.apply(.start(mode: "bogus", partnerLang: .et))
        #expect(invalidStart.effects == ["noop"])
        #expect(invalidStart.snapshot.mode == "idle")
        #expect(reducer.apply(.start(mode: "auto")).effects == ["session_started"])
        _ = reducer.apply(.inputTranscript(turnId: 1, text: "Tere"))
        _ = reducer.apply(.outputTranscript(turnId: 1, text: "สวัสดี"))
        let firstCommit = reducer.apply(.turnComplete(turnId: 1, sourceLang: nil, targetLang: nil, speaker: nil))
        #expect(firstCommit.snapshot.committed.last?.sourceLang == .en)
        #expect(firstCommit.snapshot.committed.last?.targetLang == .th)

        _ = reducer.apply(.inputTranscript(turnId: 2, text: "สวัสดี"))
        _ = reducer.apply(.outputTranscript(turnId: 2, text: "Hello"))
        let speakerCommit = reducer.apply(
            .turnComplete(turnId: 2, sourceLang: nil, targetLang: nil, speaker: "th")
        )
        #expect(speakerCommit.effects == ["commit_turn"])
        #expect(speakerCommit.snapshot.committed.last?.sourceLang == .th)
        #expect(speakerCommit.snapshot.committed.last?.targetLang == .en)

        // Multi-turn drain merges buffered turns and uses the newest completed turn id.
        _ = reducer.apply(.inputTranscript(turnId: 3, text: "One"))
        _ = reducer.apply(.outputTranscript(turnId: 3, text: "uno"))
        _ = reducer.apply(.inputTranscript(turnId: 4, text: "Two"))
        _ = reducer.apply(.outputTranscript(turnId: 4, text: "dos"))
        let drained = reducer.apply(.turnComplete(turnId: nil, sourceLang: nil, targetLang: nil, speaker: nil))
        let drainedTurn = drained.snapshot.committed.last
        #expect(drainedTurn?.turnId == 4)
        #expect(drainedTurn?.originalText == "One Two")
        #expect(drainedTurn?.translatedText == "uno dos")
        #expect(drained.snapshot.buffered.isEmpty)
        #expect(drained.snapshot.pendingPhonetics.contains(4))

        _ = reducer.apply(.inputTranscript(turnId: 5, text: "Hi"))
        _ = reducer.apply(.interimTranscript(turnId: 5, text: "par"))
        let emptyInterim = reducer.apply(.interimTranscript(turnId: 5, text: ""))
        #expect(emptyInterim.snapshot.buffered.first?.provisionalInput == nil)
        let newEmptyInterim = reducer.apply(.interimTranscript(turnId: 6, text: ""))
        #expect(newEmptyInterim.snapshot.buffered.contains { $0.turnId == 6 } == false)
        let emptyInput = reducer.apply(.inputTranscript(turnId: 7, text: ""))
        #expect(emptyInput.effects == ["noop"])
        #expect(emptyInput.snapshot.buffered.isEmpty == false) // existing turns remain, no turn 7 created
        #expect(emptyInput.snapshot.buffered.contains { $0.turnId == 7 } == false)
    }

    @Test("Walkie slot resolution covers distinct/same UID, device precedence, hints, and mismatch branches")
    func walkieSlotResolutionBranches() {
        func params(
            myUid: String = "u1",
            myDeviceId: String = "d1",
            creatorUid: String = "u1",
            partnerUid: String = "u2",
            creatorDeviceId: String? = nil,
            partnerDeviceId: String? = nil,
            savedSlotHint: String? = nil
        ) -> WalkieSlotParams {
            WalkieSlotParams(
                myUid: myUid,
                myDeviceId: myDeviceId,
                creatorUid: creatorUid,
                partnerUid: partnerUid,
                creatorDeviceId: creatorDeviceId,
                partnerDeviceId: partnerDeviceId,
                savedSlotHint: savedSlotHint
            )
        }

        #expect(WalkieLogic.resolveMyWalkieSlot(params(myUid: "")) == nil)
        #expect(WalkieLogic.resolveMyWalkieSlot(params(myUid: "u1")) == "creator")
        #expect(WalkieLogic.resolveMyWalkieSlot(params(myUid: "u2")) == "partner")
        #expect(WalkieLogic.resolveMyWalkieSlot(params(myUid: "u3")) == nil)
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                params(myUid: "u3", myDeviceId: "d1", creatorDeviceId: "d1", partnerDeviceId: "d2")
            ) == nil
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                params(myUid: "u2", creatorUid: "", partnerUid: "u2")
            ) == "partner"
        )

        // Same UID falls through to device identity and saved hints.
        let sameUidBase = params(myUid: "u1", creatorUid: "u1", partnerUid: "u1")
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d2",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    creatorDeviceId: "d1",
                    partnerDeviceId: "d2"
                )
            ) == "partner"
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d1",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    creatorDeviceId: "d1",
                    partnerDeviceId: "d2"
                )
            ) == "creator"
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d9",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    creatorDeviceId: "d1",
                    partnerDeviceId: "d2"
                )
            ) == nil
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d9",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    creatorDeviceId: "d1",
                    partnerDeviceId: "d2",
                    savedSlotHint: "partner"
                )
            ) == "partner"
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d9",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    creatorDeviceId: "",
                    partnerDeviceId: "",
                    savedSlotHint: "creator"
                )
            ) == "creator"
        )
        #expect(WalkieLogic.resolveMyWalkieSlot(sameUidBase) == "creator")
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d9",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    savedSlotHint: "creator"
                )
            ) == "creator"
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                WalkieSlotParams(
                    myUid: "u1",
                    myDeviceId: "d9",
                    creatorUid: "u1",
                    partnerUid: "u1",
                    creatorDeviceId: "d1",
                    savedSlotHint: "creator"
                )
            ) == "creator"
        )
        #expect(WalkieLogic.resolveMyWalkieSlot(params(creatorUid: "u1", partnerUid: "")) == "creator")
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                params(myUid: "u3", creatorUid: "u1", partnerUid: "")
            ) == nil
        )
        #expect(
            WalkieLogic.resolveMyWalkieSlot(
                params(myUid: "u1", creatorUid: "u1", partnerUid: "")
            ) == "creator"
        )
    }
}
