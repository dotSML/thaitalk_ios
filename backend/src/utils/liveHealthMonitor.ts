export type LiveHealthAction =
  | { kind: 'none' }
  | { kind: 'clear-orphaned-playback'; reason: string }
  | { kind: 'recover-audio-pipeline'; reason: string }
  | { kind: 'reconnect-heartbeat-timeout'; reason: string }
  | { kind: 'reconnect-upstream-stall'; reason: string }
  | { kind: 'proactive-rotate'; reason: string };

export interface LiveHealthTickInput {
  now: number;
  turnMode: 'auto' | 'manual';
  liveReady: boolean;
  isMuted: boolean;
  isReconnecting: boolean;
  isDocumentVisible: boolean;
  isSpeechGateOpen: boolean;
  needsProactiveClientRotation: boolean;
  activeLiveSourcesCount: number;
  modelResponding: boolean;
  hasPendingInputTranscript: boolean;
  hasPendingOutputTranscript: boolean;
}

export interface AudioFrameTelemetryInput {
  rms: number;
  noiseFloor: number;
  snrDb: number;
  peak: number;
  clippedSamples: number;
  sampleCount: number;
  isSpeechActive: boolean;
  isManualActive: boolean;
  nowMs: number;
}

export interface SpeakingRateTelemetryInput {
  wpm: number;
  avgConfidence?: number | null;
  nowMs: number;
}

export interface LiveHealthTelemetrySnapshot {
  snrDb: number | null;
  clippingRatio: number;
  micClipping: boolean;
  micLowWarning: boolean;
  playbackUnderrunCount: number;
  playbackUnderrunGapMs: number;
  speakingRateWpm: number | null;
  speakingFastAdvisory: boolean;
}

export const AUTO_RECONNECT_MAX_ATTEMPTS = 12;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_PONG_TIMEOUT_MS = 12_000;
export const HEARTBEAT_MAX_MISSED_PONGS = 2;
export const PLAYBACK_ORPHAN_GRACE_MS = 4_000;
export const AUDIO_PIPELINE_STALL_MS = 6_000;
export const INPUT_TRANSCRIPT_HANG_TIMEOUT_MS = 20_000;
export const PROACTIVE_SESSION_ROTATE_MS = 8 * 60 * 1000; // 8 min (well before direct Gemini Live's ~10 min cliff)
export const PROACTIVE_ROTATE_IDLE_MS = 4_000;
export const AUDIO_RECOVERY_COOLDOWN_MS = 8_000;

export const TELEMETRY_AUDIO_WINDOW_MS = 5_000;
export const TELEMETRY_UNDERRUN_WINDOW_MS = 60_000;
export const MIC_CLIPPING_RATIO_THRESHOLD = 0.015;
export const MIC_LOW_PEAK_THRESHOLD = 0.008;
export const MIC_LOW_SUSTAINED_MS = 2_000;
export const MIC_LOW_WARNING_HOLD_MS = 5_000;
export const SPEAKING_FAST_WPM_THRESHOLD = 180;
export const SPEAKING_FAST_MAX_CONFIDENCE = 0.78;
export const SPEAKING_FAST_COOLDOWN_MS = 120_000;
export const SPEAKING_FAST_ADVISORY_TTL_MS = 10_000;

const AUTO_RECONNECT_BACKOFF_SCHEDULE_MS = [
  350,
  800,
  1_500,
  2_500,
  4_000,
  6_000,
  8_000,
  10_000,
];

/**
 * Computes capped exponential reconnect backoff for Auto Live so temporary
 * mobile/Wi-Fi/Cloud Run blips recover cleanly without giving up after 6 seconds.
 */
export function computeAutoReconnectBackoffMs(attemptIndex: number): number {
  const safeIndex = Math.max(0, Math.floor(attemptIndex));
  return (
    AUTO_RECONNECT_BACKOFF_SCHEDULE_MS[
      Math.min(safeIndex, AUTO_RECONNECT_BACKOFF_SCHEDULE_MS.length - 1)
    ] ?? 8_000
  );
}

/**
 * Determines whether an incoming `inputTranscript` in Auto Live should be ignored
 * without latching permanent turn suppression onto subsequent user speech.
 */
export function shouldDropStrayAutoInputTranscript(params: {
  turnMode: 'auto' | 'manual';
  hasSentSpeechSinceTurnReset: boolean;
  activeLiveSourcesCount: number;
  modelResponding: boolean;
}): boolean {
  if (params.turnMode !== 'auto') return false;
  if (params.hasSentSpeechSinceTurnReset) return false;
  // Drop phantom transcripts that arrive when no user speech was gated upstream.
  // Never poison the NEXT turn with a suppression latch.
  return true;
}

/**
 * Pure, deterministic health watchdog for hands-free Auto Live sessions.
 *
 * Designed strictly for zero false positives during real conversations:
 * 1. Clears orphaned Web Audio sources only when playback is well past scheduled end
 *    AND the model is no longer streaming audio (prevents permanent echo-shield lock).
 * 2. Recovers stalled AudioContext / MediaStreamTrack pipelines only when the page is
 *    visible, unmuted, and genuinely stopped delivering audio frames.
 * 3. Reconnects half-open / zombie WebSockets when consecutive heartbeat pongs fail.
 * 4. Reconnects a wedged turn ONLY if an input transcript arrived, the user has stopped
 *    speaking, and zero new input words, output words, audio, or turnComplete arrive for 20s.
 * 5. Proactively rotates direct Gemini Live sessions (not Soniox-backed sessions, which
 *    rotate Gemini internally on the server) after 8 minutes ONLY when completely idle.
 */
export interface LiveHealthMonitorConfig {
  micStallTimeoutMs?: number;
  inputHangTimeoutMs?: number;
}

export class LiveSessionHealthMonitor {
  private sessionConnectedAt = 0;
  private lastAudioFrameAt = 0;
  private lastAudioRecoveryAt = 0;
  private micStallTimeoutMs = AUDIO_PIPELINE_STALL_MS;
  private inputHangTimeoutMs = INPUT_TRANSCRIPT_HANG_TIMEOUT_MS;

  private awaitingPongSince = 0;
  private missedPongs = 0;

  private expectedPlaybackEndAt = 0;

  private lastSpeechActivityAt = 0;
  private readonly pendingInputByTurn = new Map<number, number>();
  private lastServerActivityAt = 0;

  private audioTelemetryWindow: Array<{
    nowMs: number;
    snrDb: number;
    clippedSamples: number;
    sampleCount: number;
    isSpeechActive: boolean;
  }> = [];
  private lowMicSinceMs: number | null = null;
  private lastLowMicWarningAt = 0;
  private micLowActive = false;
  private playbackUnderruns: Array<{ nowMs: number; gapMs: number }> = [];
  private speakingRateWpm: number | null = null;
  private lastSpeakingFastAdvisoryAt = 0;
  private speakingFastAdvisoryUntil = 0;

  constructor(initialConfig?: LiveHealthMonitorConfig) {
    if (initialConfig) {
      this.updateConfig(initialConfig);
    }
  }

  updateConfig(config?: LiveHealthMonitorConfig): void {
    this.micStallTimeoutMs =
      typeof config?.micStallTimeoutMs === 'number' &&
      Number.isFinite(config.micStallTimeoutMs) &&
      config.micStallTimeoutMs > 0
        ? config.micStallTimeoutMs
        : AUDIO_PIPELINE_STALL_MS;
    this.inputHangTimeoutMs =
      typeof config?.inputHangTimeoutMs === 'number' &&
      Number.isFinite(config.inputHangTimeoutMs) &&
      config.inputHangTimeoutMs > 0
        ? config.inputHangTimeoutMs
        : INPUT_TRANSCRIPT_HANG_TIMEOUT_MS;
  }

  resetSession(now: number): void {
    this.sessionConnectedAt = now;
    this.awaitingPongSince = 0;
    this.missedPongs = 0;
    // Preserve client-local expectedPlaybackEndAt across WebSocket reconnects so
    // pre-reconnect Web Audio playback sources still retain orphan watchdog protection.
    this.lastSpeechActivityAt = now;
    this.pendingInputByTurn.clear();
    this.lastServerActivityAt = now;
  }

  resetAll(now = 0): void {
    this.resetSession(now);
    this.expectedPlaybackEndAt = 0;
    this.lastAudioFrameAt = 0;
    this.lastAudioRecoveryAt = 0;
    this.audioTelemetryWindow = [];
    this.lowMicSinceMs = null;
    this.lastLowMicWarningAt = 0;
    this.micLowActive = false;
    this.playbackUnderruns = [];
    this.speakingRateWpm = null;
    this.lastSpeakingFastAdvisoryAt = 0;
    this.speakingFastAdvisoryUntil = 0;
  }

  private pruneAudioTelemetry(nowMs: number): void {
    const cutoff = nowMs - TELEMETRY_AUDIO_WINDOW_MS;
    while (
      this.audioTelemetryWindow.length > 0 &&
      (this.audioTelemetryWindow[0]?.nowMs ?? 0) < cutoff
    ) {
      this.audioTelemetryWindow.shift();
    }
  }

  private prunePlaybackUnderruns(nowMs: number): void {
    const cutoff = nowMs - TELEMETRY_UNDERRUN_WINDOW_MS;
    while (
      this.playbackUnderruns.length > 0 &&
      (this.playbackUnderruns[0]?.nowMs ?? 0) < cutoff
    ) {
      this.playbackUnderruns.shift();
    }
  }

  recordAudioFrameMetrics(input: AudioFrameTelemetryInput): void {
    const {
      snrDb,
      peak,
      clippedSamples,
      sampleCount,
      isSpeechActive,
      isManualActive,
      nowMs,
    } = input;
    if (!Number.isFinite(nowMs)) return;

    this.pruneAudioTelemetry(nowMs);
    const safeSnr = Number.isFinite(snrDb) ? snrDb : 0;
    const safeClipped =
      Number.isFinite(clippedSamples) && clippedSamples > 0
        ? clippedSamples
        : 0;
    const safeSamples =
      Number.isFinite(sampleCount) && sampleCount > 0 ? sampleCount : 0;

    this.audioTelemetryWindow.push({
      nowMs,
      snrDb: safeSnr,
      clippedSamples: safeClipped,
      sampleCount: safeSamples,
      isSpeechActive: Boolean(isSpeechActive),
    });

    if (isSpeechActive || isManualActive) {
      if (Number.isFinite(peak) && peak < MIC_LOW_PEAK_THRESHOLD) {
        if (this.lowMicSinceMs === null) {
          this.lowMicSinceMs = nowMs;
        }
        if (nowMs - this.lowMicSinceMs > MIC_LOW_SUSTAINED_MS) {
          this.micLowActive = true;
          this.lastLowMicWarningAt = nowMs;
        }
      } else {
        this.lowMicSinceMs = null;
        this.micLowActive = false;
      }
    } else {
      this.lowMicSinceMs = null;
      if (
        this.micLowActive &&
        nowMs - this.lastLowMicWarningAt > MIC_LOW_WARNING_HOLD_MS
      ) {
        this.micLowActive = false;
      }
    }
  }

  recordPlaybackUnderrun(gapMs: number, nowMs = Date.now()): void {
    if (!Number.isFinite(nowMs)) return;
    this.prunePlaybackUnderruns(nowMs);
    if (!Number.isFinite(gapMs) || gapMs <= 0) return;
    this.playbackUnderruns.push({ nowMs, gapMs });
  }

  recordSpeakingRate(input: SpeakingRateTelemetryInput): boolean {
    const { wpm, avgConfidence, nowMs } = input;
    if (!Number.isFinite(nowMs)) return false;
    if (Number.isFinite(wpm) && wpm > 0) {
      this.speakingRateWpm = wpm;
    }

    const effectiveConf =
      typeof avgConfidence === 'number' && Number.isFinite(avgConfidence)
        ? avgConfidence
        : 0;
    const qualifies =
      Number.isFinite(wpm) &&
      wpm > SPEAKING_FAST_WPM_THRESHOLD &&
      effectiveConf < SPEAKING_FAST_MAX_CONFIDENCE;
    const cooldownElapsed =
      this.lastSpeakingFastAdvisoryAt === 0 ||
      nowMs - this.lastSpeakingFastAdvisoryAt >= SPEAKING_FAST_COOLDOWN_MS;

    if (qualifies && cooldownElapsed) {
      this.lastSpeakingFastAdvisoryAt = nowMs;
      this.speakingFastAdvisoryUntil = nowMs + SPEAKING_FAST_ADVISORY_TTL_MS;
      return true;
    }

    this.speakingFastAdvisoryUntil = 0;
    return false;
  }

  getTelemetrySnapshot(nowMs = Date.now()): LiveHealthTelemetrySnapshot {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    this.pruneAudioTelemetry(safeNow);
    this.prunePlaybackUnderruns(safeNow);

    let speechSnrSum = 0;
    let speechSnrCount = 0;
    let allSnrSum = 0;
    let totalClipped = 0;
    let totalSamples = 0;

    for (const entry of this.audioTelemetryWindow) {
      allSnrSum += entry.snrDb;
      totalClipped += entry.clippedSamples;
      totalSamples += entry.sampleCount;
      if (entry.isSpeechActive) {
        speechSnrSum += entry.snrDb;
        speechSnrCount += 1;
      }
    }

    const snrDb =
      speechSnrCount > 0
        ? speechSnrSum / speechSnrCount
        : this.audioTelemetryWindow.length > 0
        ? allSnrSum / this.audioTelemetryWindow.length
        : null;
    const clippingRatio = totalSamples > 0 ? totalClipped / totalSamples : 0;
    const micClipping = clippingRatio > MIC_CLIPPING_RATIO_THRESHOLD;
    const micLowWarning =
      this.micLowActive &&
      (this.lowMicSinceMs !== null ||
        safeNow - this.lastLowMicWarningAt <= MIC_LOW_WARNING_HOLD_MS);

    let playbackUnderrunGapMs = 0;
    for (const u of this.playbackUnderruns) {
      playbackUnderrunGapMs += u.gapMs;
    }

    const speakingFastAdvisory =
      this.speakingFastAdvisoryUntil > 0 &&
      safeNow < this.speakingFastAdvisoryUntil;

    return {
      snrDb,
      clippingRatio,
      micClipping,
      micLowWarning,
      playbackUnderrunCount: this.playbackUnderruns.length,
      playbackUnderrunGapMs: Math.round(playbackUnderrunGapMs),
      speakingRateWpm: this.speakingRateWpm,
      speakingFastAdvisory,
    };
  }

  onAudioFrame(now: number, gateOpen: boolean): void {
    this.lastAudioFrameAt = now;
    if (gateOpen) {
      this.lastSpeechActivityAt = now;
    }
  }

  onPlaybackScheduled(now: number, remainingDurationMs: number): void {
    const safeRemaining = Number.isFinite(remainingDurationMs)
      ? Math.max(0, remainingDurationMs)
      : 0;
    const candidateEnd = now + safeRemaining;
    if (candidateEnd > this.expectedPlaybackEndAt) {
      this.expectedPlaybackEndAt = candidateEnd;
    }
  }

  onPlaybackCleared(): void {
    this.expectedPlaybackEndAt = 0;
  }

  onPingSent(now: number): void {
    if (this.awaitingPongSince > 0) {
      this.missedPongs += 1;
    }
    this.awaitingPongSince = now;
  }

  onPongReceived(now: number): void {
    this.awaitingPongSince = 0;
    this.missedPongs = 0;
    this.lastServerActivityAt = Math.max(this.lastServerActivityAt, now);
  }

  onServerInputTranscript(now: number, turnId = 0): void {
    this.lastServerActivityAt = now;
    // Track per turnId so a parallel full-duplex turn completing never masks another wedged turn,
    // and always refresh on every incoming word so long spoken utterances never time out mid-sentence.
    this.pendingInputByTurn.set(turnId, now);
    while (this.pendingInputByTurn.size > 16) {
      const oldestKey = this.pendingInputByTurn.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingInputByTurn.delete(oldestKey);
    }
  }

  onServerTurnProgress(now: number, turnId = 0): void {
    this.lastServerActivityAt = now;
    if (this.pendingInputByTurn.has(turnId)) {
      this.pendingInputByTurn.set(turnId, now);
    } else if (turnId === 0) {
      for (const key of this.pendingInputByTurn.keys()) {
        this.pendingInputByTurn.set(key, now);
      }
    }
  }

  onServerOutputOrAudio(now: number, turnId = 0): void {
    this.lastServerActivityAt = now;
    this.pendingInputByTurn.delete(turnId);
  }

  onServerTurnEnded(now: number, turnId = 0): void {
    this.lastServerActivityAt = now;
    this.pendingInputByTurn.delete(turnId);
  }

  markMicPipelineStarted(now: number): void {
    if (this.lastAudioFrameAt === 0) {
      this.lastAudioFrameAt = now;
    }
  }

  markAudioRecoveryAttempted(now: number): void {
    this.lastAudioRecoveryAt = now;
    this.lastAudioFrameAt = now;
  }

  evaluateTick(input: LiveHealthTickInput): LiveHealthAction {
    if (input.turnMode !== 'auto') {
      return { kind: 'none' };
    }

    const { now } = input;

    // 1. Orphaned Web Audio playback source check (prevents permanent echo-shield lock)
    if (
      input.activeLiveSourcesCount > 0 &&
      !input.modelResponding &&
      this.expectedPlaybackEndAt > 0 &&
      now >= this.expectedPlaybackEndAt + PLAYBACK_ORPHAN_GRACE_MS
    ) {
      this.expectedPlaybackEndAt = 0;
      return {
        kind: 'clear-orphaned-playback',
        reason: 'Playback node onended did not fire past scheduled end time.',
      };
    }

    if (input.isReconnecting) {
      return { kind: 'none' };
    }

    // 2. Half-open WebSocket heartbeat check (works even while room is quiet)
    if (
      input.liveReady &&
      this.awaitingPongSince > 0 &&
      (this.missedPongs >= HEARTBEAT_MAX_MISSED_PONGS ||
        (this.missedPongs >= 1 &&
          now - this.awaitingPongSince >= HEARTBEAT_PONG_TIMEOUT_MS))
    ) {
      return {
        kind: 'reconnect-heartbeat-timeout',
        reason: 'WebSocket heartbeat missed consecutive pongs.',
      };
    }

    // 3. Mic / AudioContext pipeline stall check (only when visible, ready, unmuted)
    if (
      input.liveReady &&
      input.isDocumentVisible &&
      !input.isMuted &&
      this.lastAudioFrameAt > 0 &&
      now - this.lastAudioFrameAt >= this.micStallTimeoutMs &&
      (this.lastAudioRecoveryAt === 0 ||
        now - this.lastAudioRecoveryAt >= AUDIO_RECOVERY_COOLDOWN_MS)
    ) {
      this.lastAudioRecoveryAt = now;
      return {
        kind: 'recover-audio-pipeline',
        reason: 'No microphone audio frames arrived within stall window.',
      };
    }

    if (!input.liveReady) {
      return { kind: 'none' };
    }

    if (!input.hasPendingInputTranscript && this.pendingInputByTurn.size > 0) {
      this.pendingInputByTurn.clear();
    }

    let oldestPendingInputAt = 0;
    let oldestPendingTurnId: number | null = null;
    for (const [id, ts] of this.pendingInputByTurn.entries()) {
      if (oldestPendingInputAt === 0 || ts < oldestPendingInputAt) {
        oldestPendingInputAt = ts;
        oldestPendingTurnId = id;
      }
    }

    // 4. Upstream genuinely hung after user finished speaking & inputTranscript stopped updating.
    //    Require a minimum post-speech silence grace (3s) so finishing a >=20s utterance never
    //    triggers an immediate 0ms reconnect before the server's endpoint window arrives.
    if (
      !input.isSpeechGateOpen &&
      !input.modelResponding &&
      input.hasPendingInputTranscript &&
      !input.hasPendingOutputTranscript &&
      input.activeLiveSourcesCount === 0 &&
      oldestPendingInputAt > 0 &&
      now - oldestPendingInputAt >= this.inputHangTimeoutMs &&
      now - this.lastSpeechActivityAt >= 3_000
    ) {
      if (oldestPendingTurnId !== null) {
        this.pendingInputByTurn.delete(oldestPendingTurnId);
      }
      return {
        kind: 'reconnect-upstream-stall',
        reason: 'Upstream received input transcript but never emitted translation after silence.',
      };
    }

    // 5. Proactive silent session rotation ONLY for direct Gemini Live (not Soniox-backed)
    //    well before Gemini Live's ~10-minute session cliff, strictly during idle pauses.
    const sessionAgeMs =
      this.sessionConnectedAt > 0 ? now - this.sessionConnectedAt : 0;
    const idleForMs = Math.min(
      now - this.lastSpeechActivityAt,
      now - this.lastServerActivityAt
    );
    if (
      input.needsProactiveClientRotation &&
      sessionAgeMs >= PROACTIVE_SESSION_ROTATE_MS &&
      idleForMs >= PROACTIVE_ROTATE_IDLE_MS &&
      !input.isSpeechGateOpen &&
      this.pendingInputByTurn.size === 0 &&
      input.activeLiveSourcesCount === 0 &&
      !input.modelResponding &&
      !input.hasPendingInputTranscript &&
      !input.hasPendingOutputTranscript
    ) {
      return {
        kind: 'proactive-rotate',
        reason: 'Proactively refreshing long-lived direct Gemini Live session during idle pause.',
      };
    }

    return { kind: 'none' };
  }
}
