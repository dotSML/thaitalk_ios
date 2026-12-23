import Foundation
import os

/// Lightweight persisted on-device usage telemetry surfaced through the unified log
/// (`ee.personal.khuu` / `Telemetry`) at `.notice` level so real-device sessions can be
/// inspected with `pymobiledevice3 syslog collect`.
///
/// ZERO-PII contract: only scalar metrics, rounded timings, booleans, language codes, and
/// controlled enum/mode tokens are logged with `privacy: .public`. Never pass transcript or
/// translation text, speaker names, tokens, or URLs into any parameter of this type.
enum KhuuUsageTelemetry: Sendable {
    private static let logger = Logger(subsystem: "ee.personal.khuu", category: "Telemetry")

    static func logSessionStart(
        mode: String,
        model: String,
        tts: String,
        profile: String,
        isCar: Bool,
        isBluetooth: Bool,
        vpio: Bool,
        gathering: Bool = false,
        voiceOn: Bool = true
    ) {
        logger.notice(
            "telemetry session_start mode=\(mode, privacy: .public) model=\(model, privacy: .public) tts=\(tts, privacy: .public) profile=\(profile, privacy: .public) car=\(isCar, privacy: .public) bt=\(isBluetooth, privacy: .public) vpio=\(vpio, privacy: .public) gathering=\(gathering, privacy: .public) voice_on=\(voiceOn, privacy: .public)"
        )
    }

    static func logSessionReady(
        mode: String,
        handshakeMs: Int,
        sttRegion: String,
        engine: String,
        vpio: Bool,
        aecSent: Bool
    ) {
        logger.notice(
            "telemetry session_ready mode=\(mode, privacy: .public) handshake_ms=\(handshakeMs, privacy: .public) region=\(sttRegion, privacy: .public) engine=\(engine, privacy: .public) vpio=\(vpio, privacy: .public) aec_sent=\(aecSent, privacy: .public)"
        )
    }

    static func logTurnComplete(
        mode: String,
        turnId: Int,
        src: String,
        tgt: String,
        inChars: Int,
        outChars: Int,
        empty: Bool,
        fallback: Bool,
        firstOutMs: Int,
        firstAudioMs: Int,
        mtToAudioMs: Int,
        totalMs: Int,
        underruns: Int,
        vpio: Bool,
        dropReason: String? = nil
    ) {
        let dropToken = Self.sanitizedDropReason(dropReason)
        logger.notice(
            "telemetry turn_complete mode=\(mode, privacy: .public) turn=\(turnId, privacy: .public) src=\(src, privacy: .public) tgt=\(tgt, privacy: .public) in_chars=\(inChars, privacy: .public) out_chars=\(outChars, privacy: .public) empty=\(empty, privacy: .public) fallback=\(fallback, privacy: .public) first_out_ms=\(firstOutMs, privacy: .public) first_audio_ms=\(firstAudioMs, privacy: .public) mt_to_audio_ms=\(mtToAudioMs, privacy: .public) total_ms=\(totalMs, privacy: .public) underruns=\(underruns, privacy: .public) vpio=\(vpio, privacy: .public) drop_reason=\(dropToken, privacy: .public)"
        )
    }

    /// Zero-PII allowlist for server enum-like drop codes (e.g. `guardrail_reject`,
    /// `echo_suppressed`, `empty_transcript`): lowercase ASCII alphanumerics, `_`, `-` only.
    private static func sanitizedDropReason(_ raw: String?) -> String {
        guard let raw else { return "none" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return "none" }
        let filtered = String(trimmed.filter { ch in
            ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-")
        }.prefix(48))
        return filtered.isEmpty ? "none" : filtered
    }

    static func logManualFallback(
        reason: String,
        wavBytes: Int,
        ok: Bool,
        ms: Int
    ) {
        logger.notice(
            "telemetry manual_fallback reason=\(reason, privacy: .public) wav_bytes=\(wavBytes, privacy: .public) ok=\(ok, privacy: .public) ms=\(ms, privacy: .public)"
        )
    }

    static func logAecState(
        vpio: Bool,
        aecActive: Bool,
        resent: Bool
    ) {
        logger.notice(
            "telemetry aec_state vpio=\(vpio, privacy: .public) aec_active=\(aecActive, privacy: .public) resent=\(resent, privacy: .public)"
        )
    }

    static func logHealthEvent(
        code: String,
        severity: String
    ) {
        logger.notice(
            "telemetry health_event code=\(code, privacy: .public) severity=\(severity, privacy: .public)"
        )
    }

    static func logSessionEnd(
        mode: String,
        durSec: Int,
        turns: Int,
        emptyTurns: Int,
        fallbacks: Int,
        reconnects: Int,
        underruns: Int,
        vpioFlips: Int,
        reason: String,
        gathering: Bool = false,
        speakers: Int = 0
    ) {
        logger.notice(
            "telemetry session_end mode=\(mode, privacy: .public) dur_sec=\(durSec, privacy: .public) turns=\(turns, privacy: .public) empty_turns=\(emptyTurns, privacy: .public) fallbacks=\(fallbacks, privacy: .public) reconnects=\(reconnects, privacy: .public) underruns=\(underruns, privacy: .public) vpio_flips=\(vpioFlips, privacy: .public) reason=\(reason, privacy: .public) gathering=\(gathering, privacy: .public) speakers=\(speakers, privacy: .public)"
        )
    }

    static func logVoiceOutputToggle(gathering: Bool, voiceOn: Bool) {
        logger.notice(
            "telemetry voice_output gathering=\(gathering, privacy: .public) voice_on=\(voiceOn, privacy: .public)"
        )
    }
}
