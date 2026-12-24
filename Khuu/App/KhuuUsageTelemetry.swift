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
    private static let fallbackSid = "00000000"
    private static let maxSidScalars = 32
    private static let maxDropReasonScalars = 48

    /// Validates the short zero-PII hex session correlation id (`ready.sid` or local fallback).
    private static func sanitizedSid(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty, trimmed.unicodeScalars.count <= Self.maxSidScalars else {
            return fallbackSid
        }
        let valid = trimmed.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39) ||
            (scalar.value >= 0x61 && scalar.value <= 0x66)
        }
        return valid ? trimmed : fallbackSid
    }

    static func logSessionStart(
        mode: String,
        model: String,
        tts: String,
        profile: String,
        isCar: Bool,
        isBluetooth: Bool,
        vpio: Bool,
        gathering: Bool = false,
        voiceOn: Bool = true,
        sid: String = "",
        micMode: String = "standard"
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry session_start sid=\(sidToken, privacy: .public) mode=\(mode, privacy: .public) model=\(model, privacy: .public) tts=\(tts, privacy: .public) profile=\(profile, privacy: .public) mic_mode=\(micMode, privacy: .public) car=\(isCar, privacy: .public) bt=\(isBluetooth, privacy: .public) vpio=\(vpio, privacy: .public) gathering=\(gathering, privacy: .public) voice_on=\(voiceOn, privacy: .public)"
        )
    }

    static func logSessionReady(
        mode: String,
        handshakeMs: Int,
        sttRegion: String,
        engine: String,
        vpio: Bool,
        aecSent: Bool,
        sid: String = ""
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry session_ready sid=\(sidToken, privacy: .public) mode=\(mode, privacy: .public) handshake_ms=\(handshakeMs, privacy: .public) region=\(sttRegion, privacy: .public) engine=\(engine, privacy: .public) vpio=\(vpio, privacy: .public) aec_sent=\(aecSent, privacy: .public)"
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
        dropReason: String? = nil,
        sid: String = ""
    ) {
        let sidToken = sanitizedSid(sid)
        let dropToken = Self.sanitizedDropReason(dropReason)
        logger.notice(
            "telemetry turn_complete sid=\(sidToken, privacy: .public) mode=\(mode, privacy: .public) turn=\(turnId, privacy: .public) src=\(src, privacy: .public) tgt=\(tgt, privacy: .public) in_chars=\(inChars, privacy: .public) out_chars=\(outChars, privacy: .public) empty=\(empty, privacy: .public) fallback=\(fallback, privacy: .public) first_out_ms=\(firstOutMs, privacy: .public) first_audio_ms=\(firstAudioMs, privacy: .public) mt_to_audio_ms=\(mtToAudioMs, privacy: .public) total_ms=\(totalMs, privacy: .public) underruns=\(underruns, privacy: .public) vpio=\(vpio, privacy: .public) drop_reason=\(dropToken, privacy: .public)"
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
        }.prefix(Self.maxDropReasonScalars))
        return filtered.isEmpty ? "none" : filtered
    }

    static func logManualFallback(
        reason: String,
        wavBytes: Int,
        ok: Bool,
        ms: Int,
        sid: String = ""
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry manual_fallback sid=\(sidToken, privacy: .public) reason=\(reason, privacy: .public) wav_bytes=\(wavBytes, privacy: .public) ok=\(ok, privacy: .public) ms=\(ms, privacy: .public)"
        )
    }

    static func logAecState(
        vpio: Bool,
        aecActive: Bool,
        resent: Bool,
        sid: String = ""
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry aec_state sid=\(sidToken, privacy: .public) vpio=\(vpio, privacy: .public) aec_active=\(aecActive, privacy: .public) resent=\(resent, privacy: .public)"
        )
    }

    static func logHealthEvent(
        code: String,
        severity: String,
        sid: String = ""
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry health_event sid=\(sidToken, privacy: .public) code=\(code, privacy: .public) severity=\(severity, privacy: .public)"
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
        speakers: Int = 0,
        sid: String = "",
        gateClosedMs: Int = 0,
        shieldedMs: Int = 0,
        rejectedNoiseFrames: Int = 0,
        captureFramesIn: Int = 0,
        captureFramesSent: Int = 0
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry session_end sid=\(sidToken, privacy: .public) mode=\(mode, privacy: .public) dur_sec=\(durSec, privacy: .public) turns=\(turns, privacy: .public) empty_turns=\(emptyTurns, privacy: .public) fallbacks=\(fallbacks, privacy: .public) reconnects=\(reconnects, privacy: .public) underruns=\(underruns, privacy: .public) vpio_flips=\(vpioFlips, privacy: .public) gate_closed_ms=\(gateClosedMs, privacy: .public) shielded_ms=\(shieldedMs, privacy: .public) rejected_noise_frames=\(rejectedNoiseFrames, privacy: .public) capture_frames_in=\(captureFramesIn, privacy: .public) capture_frames_sent=\(captureFramesSent, privacy: .public) reason=\(reason, privacy: .public) gathering=\(gathering, privacy: .public) speakers=\(speakers, privacy: .public)"
        )
    }

    static func logVoiceOutputToggle(
        gathering: Bool,
        voiceOn: Bool,
        sid: String = ""
    ) {
        let sidToken = sanitizedSid(sid)
        logger.notice(
            "telemetry voice_output sid=\(sidToken, privacy: .public) gathering=\(gathering, privacy: .public) voice_on=\(voiceOn, privacy: .public)"
        )
    }
}
