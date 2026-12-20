import { decodeBase64ToBytes, encodeBytesToBase64 } from './audioCodec.ts';

export const SPEECH_GATE_PRE_ROLL_MS = 400;
export const SPEECH_GATE_PLAYBACK_PRE_ROLL_MS = 100;
export const SPEECH_GATE_HANGOVER_MS = 1900;
export const SPEECH_GATE_PLAYBACK_HANGOVER_MS = 700;
export const SPEECH_GATE_SOFT_FRAMES_REQUIRED = 2;
export const SPEECH_GATE_PLAYBACK_FRAMES_REQUIRED = 4;
export const SPEECH_GATE_SOFT_ONSET_MS = 40;
export const SPEECH_GATE_PLAYBACK_ONSET_MS = 80;
export const SPEECH_GATE_BOUNDARY_FADE_MS = 15;
export const SPEECH_GATE_COALESCE_SINGLE_MAX_BYTES = 6400;

interface PreRollEntry {
  pcmBase64: string;
  samples16k: number;
  /** True when an idle silence frame was already sent upstream for this captured audio. */
  sentAsSilence: boolean;
}

export interface LiveSpeechGateConfig {
  idleRmsMin?: number;
  idleFloorMult?: number;
  playbackRmsMin?: number;
  hangoverMs?: number;
  playbackHangoverMs?: number;
  preRollMs?: number;
}

export interface SpeechGateFrameInput {
  pcmBase64: string;
  silenceBase64: string;
  samples16kLength: number;
  frameRms: number;
  noiseFloor: number;
  isProcessorSpeech: boolean;
  isRejectedNoise?: boolean;
  /** True while translated loudspeaker output (or its short DAC tail) is audible in full-duplex mode. */
  playbackActive?: boolean;
  /**
   * Simultaneous Speech mode: on a playback onset while the gate is already open,
   * clamp hangover to the playback hangover window and keep the gate open instead of
   * slamming it shut on a transient soft frame. Default `false` preserves exact
   * turn-end behavior.
   */
  simultaneousMode?: boolean;
  now?: number;
  /** Explicit frame duration in ms (defaults to 20 ms for onset accumulation so 20 ms worklets and 42–256 ms ScriptProcessor behave identically). */
  frameDurationMs?: number;
  /** Sample rate of the PCM chunks (defaults to 16000; pass 8000 for native BT HFP narrowband). */
  sampleRate?: number;
  /** Enables AGC-off whisper-safe thresholds (`max(0.0015, floor * 1.35)` idle, `max(0.004, floor * 1.8)` during AEC-on playback). */
  whisperSafe?: boolean;
  /** True when hardware/browser AEC is confirmed active; enables gentler ASR pass-through threshold during playback in whisper-safe mode. */
  aecConfirmedOn?: boolean;
  /** Concatenates flushed pre-roll PCM chunks into 1–2 frames instead of emitting 20+ separate messages on speech onset. */
  coalescePreRoll?: boolean;
  /** Applies a smooth ~15 ms cosine fade-out on the closing frame before emitting idle digital zeros. */
  applyBoundaryFade?: boolean;
  /** Optional per-frame threshold/timing overrides (takes precedence over updateConfig for this frame). */
  config?: LiveSpeechGateConfig;
}

/**
 * Concatenates raw 16-bit LE PCM base64 chunks into 1–2 sample-aligned frames
 * so pre-roll flushes do not burst 20+ WebSocket messages synchronously.
 */
export function coalescePcm16Base64Chunks(
  chunks: string[],
  maxSingleFrameBytes = SPEECH_GATE_COALESCE_SINGLE_MAX_BYTES
): string[] {
  if (chunks.length <= 1) return chunks;
  const decoded: Uint8Array[] = [];
  let totalBytes = 0;

  for (const chunk of chunks) {
    if (!chunk) continue;
    const bytes = decodeBase64ToBytes(chunk);
    const evenLen = bytes.byteLength - (bytes.byteLength % 2);
    if (evenLen < 2) {
      // Non-PCM sentinel string (e.g. unit test placeholder): preserve original list
      return chunks;
    }
    const aligned = evenLen === bytes.byteLength ? bytes : bytes.subarray(0, evenLen);
    decoded.push(aligned);
    totalBytes += evenLen;
  }

  if (decoded.length <= 1 || totalBytes < 2) {
    return chunks;
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of decoded) {
    combined.set(part, offset);
    offset += part.byteLength;
  }

  if (totalBytes <= maxSingleFrameBytes) {
    return [encodeBytesToBase64(combined)];
  }

  const splitBytes = Math.floor(totalBytes / 4) * 2;
  if (splitBytes < 2 || splitBytes >= totalBytes) {
    return [encodeBytesToBase64(combined)];
  }
  return [
    encodeBytesToBase64(combined.subarray(0, splitBytes)),
    encodeBytesToBase64(combined.subarray(splitBytes)),
  ];
}

/**
 * Applies a smooth ~15 ms raised-cosine fade-out to the tail of a 16-bit LE mono PCM
 * base64 frame so gate closures transition smoothly to zero instead of stepping abruptly to 0x0000.
 */
export function applyPcm16FadeOutBase64(
  pcmBase64: string,
  fadeMs = SPEECH_GATE_BOUNDARY_FADE_MS,
  sampleRate = 16000
): string {
  if (!pcmBase64) return pcmBase64;
  const bytes = decodeBase64ToBytes(pcmBase64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return pcmBase64;

  const safeRate =
    Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16000;
  const safeFadeMs =
    Number.isFinite(fadeMs) && fadeMs > 0 ? fadeMs : SPEECH_GATE_BOUNDARY_FADE_MS;
  const fadeSamples = Math.max(
    1,
    Math.min(sampleCount, Math.round((safeFadeMs / 1000) * safeRate))
  );
  const fadeStart = sampleCount - fadeSamples;

  const outBuffer = new ArrayBuffer(sampleCount * 2);
  const outBytes = new Uint8Array(outBuffer);
  outBytes.set(bytes.subarray(0, sampleCount * 2));
  const view = new DataView(outBuffer);

  for (let k = 0; k < fadeSamples; k++) {
    const idx = fadeStart + k;
    const sample = view.getInt16(idx * 2, true);
    const gain = 0.5 * (1 + Math.cos((Math.PI * (k + 1)) / fadeSamples));
    view.setInt16(idx * 2, Math.round(sample * gain), true);
  }

  return encodeBytesToBase64(outBytes);
}

export interface SpeechGateFrameResult {
  framesToSend: string[];
  gateOpen: boolean;
  hasSpeechInTurn: boolean;
}

/**
 * Lossless pre-roll speech gate for hands-free Auto Live (`turnMode === 'auto'`).
 *
 * Why this exists:
 * - Continuously streaming raw background room hum, sighs, dish clinks, or faint TV chatter
 *   into a multi-turn `gemini-4-live` session causes server-side VAD to misfire on non-speech
 *   and hallucinate/repeat words from earlier turns in the conversation context.
 * - While the room is idle, `LiveSpeechGate` buffers a rolling 400ms pre-roll window of raw
 *   16kHz PCM frames locally and sends pure digital zero-PCM silence (`0x0000`) upstream so
 *   Gemini Live's VAD clock advances cleanly with zero acoustic noise.
 * - On the exact frame speech begins, it flushes the entire 400ms pre-roll + live speech +
 *   1,900ms natural room-tone hangover (clearing Soniox's 1,700ms max_endpoint_delay_ms so
 *   mid-sentence pauses never slam into 0x0000 digital zeros and slice sentences in half).
 * - On speaker playback onset, stale pre-playback hangover immediately closes (unless loud
 *   foreground barge-in is actively occurring), pre-roll trims to <=100ms, and barge-in
 *   requires 4 sustained high-energy frames with a tighter 700ms playback hangover.
 * - Whenever the speaker echo shield is active (`onShielded()`), the pre-roll buffer is wiped
 *   so loudspeaker playback tails can never leak into the next speech burst.
 */
export class LiveSpeechGate {
  private readonly maxPlaybackPreRollSamples = Math.round(
    (16000 * SPEECH_GATE_PLAYBACK_PRE_ROLL_MS) / 1000
  );
  private config: LiveSpeechGateConfig = {};
  private preRoll: PreRollEntry[] = [];
  private preRollSamples = 0;
  /**
   * Samples of pre-roll audio already sent on speech onset ahead of wall-clock time.
   * Repaid by suppressing an equal amount of subsequent idle silence so the upstream
   * audio clock never drifts ahead of real time (which would accumulate STT lag).
   */
  private pendingSilenceSkipSamples = 0;
  private hangoverRemainingMs = 0;
  private consecutiveSoftMs = 0;
  private gateOpen = false;
  private hasSpeechInTurn = false;
  private lastFrameActiveSpeech = false;
  private lastGateOpenAt = 0;
  private wasPlaybackActive = false;

  constructor(initialConfig?: LiveSpeechGateConfig) {
    if (initialConfig) {
      this.updateConfig(initialConfig);
    }
  }

  /**
   * Updates live speech-gate thresholds and timing windows without tearing down state.
   * Omitted or undefined fields fall back to built-in defaults.
   */
  updateConfig(config?: LiveSpeechGateConfig): void {
    const next: LiveSpeechGateConfig = {};
    if (config) {
      if (
        typeof config.idleRmsMin === 'number' &&
        Number.isFinite(config.idleRmsMin) &&
        config.idleRmsMin >= 0
      ) {
        next.idleRmsMin = config.idleRmsMin;
      }
      if (
        typeof config.idleFloorMult === 'number' &&
        Number.isFinite(config.idleFloorMult) &&
        config.idleFloorMult > 0
      ) {
        next.idleFloorMult = config.idleFloorMult;
      }
      if (
        typeof config.playbackRmsMin === 'number' &&
        Number.isFinite(config.playbackRmsMin) &&
        config.playbackRmsMin >= 0
      ) {
        next.playbackRmsMin = config.playbackRmsMin;
      }
      if (
        typeof config.hangoverMs === 'number' &&
        Number.isFinite(config.hangoverMs) &&
        config.hangoverMs >= 0
      ) {
        next.hangoverMs = config.hangoverMs;
      }
      if (
        typeof config.playbackHangoverMs === 'number' &&
        Number.isFinite(config.playbackHangoverMs) &&
        config.playbackHangoverMs >= 0
      ) {
        next.playbackHangoverMs = config.playbackHangoverMs;
      }
      if (
        typeof config.preRollMs === 'number' &&
        Number.isFinite(config.preRollMs) &&
        config.preRollMs >= 0
      ) {
        next.preRollMs = config.preRollMs;
      }
    }
    this.config = next;
    if (next.preRollMs === 0) {
      this.preRoll = [];
      this.preRollSamples = 0;
    }
  }

  reset(): void {
    this.preRoll = [];
    this.preRollSamples = 0;
    this.pendingSilenceSkipSamples = 0;
    this.hangoverRemainingMs = 0;
    this.consecutiveSoftMs = 0;
    this.gateOpen = false;
    this.hasSpeechInTurn = false;
    this.lastFrameActiveSpeech = false;
    this.lastGateOpenAt = 0;
    this.wasPlaybackActive = false;
  }

  /**
   * Wipes buffered pre-roll frames and active speech hangover while loudspeaker output
   * or post-playback room decay is shielded so echo fragments never flush upstream.
   */
  onShielded(): void {
    this.preRoll = [];
    this.preRollSamples = 0;
    this.hangoverRemainingMs = 0;
    this.consecutiveSoftMs = 0;
    this.gateOpen = false;
    this.lastFrameActiveSpeech = false;
    this.wasPlaybackActive = false;
  }

  /**
   * Resets per-turn speech activity flag once a turn completes, preserving it ONLY when
   * active foreground speech is occurring on the latest frame (not during silent hangover).
   */
  onTurnCompleted(): void {
    this.hasSpeechInTurn = this.lastFrameActiveSpeech;
  }

  isGateOpen(): boolean {
    return this.gateOpen;
  }

  hasSentSpeechSinceTurnReset(): boolean {
    return this.hasSpeechInTurn;
  }

  /**
   * Returns true if user speech was gated upstream recently enough for delayed
   * finalized ASR tokens (e.g., Soniox back-to-back utterances) to belong to real speech
   * even after a previous turn's `turnComplete` cleared `hasSpeechInTurn`.
   */
  hasRecentSpeechActivity(now = Date.now(), windowMs = 5000): boolean {
    if (this.hasSpeechInTurn || this.gateOpen) return true;
    return this.lastGateOpenAt > 0 && now - this.lastGateOpenAt <= windowMs;
  }

  evaluateFrame(input: SpeechGateFrameInput): SpeechGateFrameResult {
    const {
      pcmBase64,
      silenceBase64,
      samples16kLength,
      frameRms,
      noiseFloor,
      isProcessorSpeech,
      isRejectedNoise = false,
      playbackActive = false,
      simultaneousMode = false,
      now = Date.now(),
      frameDurationMs: explicitFrameDurationMs,
      sampleRate = 16000,
      whisperSafe = false,
      aecConfirmedOn = false,
      coalescePreRoll = false,
      applyBoundaryFade = false,
      config: frameConfig,
    } = input;

    const pickNonNeg = (
      a: number | undefined,
      b: number | undefined
    ): number | undefined => {
      if (typeof a === 'number' && Number.isFinite(a) && a >= 0) return a;
      if (typeof b === 'number' && Number.isFinite(b) && b >= 0) return b;
      return undefined;
    };
    const pickPos = (
      a: number | undefined,
      b: number | undefined
    ): number | undefined => {
      if (typeof a === 'number' && Number.isFinite(a) && a > 0) return a;
      if (typeof b === 'number' && Number.isFinite(b) && b > 0) return b;
      return undefined;
    };

    const overrideIdleRmsMin = pickNonNeg(
      frameConfig?.idleRmsMin,
      this.config.idleRmsMin
    );
    const overrideIdleFloorMult = pickPos(
      frameConfig?.idleFloorMult,
      this.config.idleFloorMult
    );
    const overridePlaybackRmsMin = pickNonNeg(
      frameConfig?.playbackRmsMin,
      this.config.playbackRmsMin
    );
    const effectiveHangoverMs =
      pickNonNeg(frameConfig?.hangoverMs, this.config.hangoverMs) ??
      SPEECH_GATE_HANGOVER_MS;
    const effectivePlaybackHangoverMs =
      pickNonNeg(
        frameConfig?.playbackHangoverMs,
        this.config.playbackHangoverMs
      ) ?? SPEECH_GATE_PLAYBACK_HANGOVER_MS;
    const effectivePreRollMs =
      pickNonNeg(frameConfig?.preRollMs, this.config.preRollMs) ??
      SPEECH_GATE_PRE_ROLL_MS;

    const safeSampleRate =
      Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16000;
    const safeSamples = Math.max(80, Math.round(samples16kLength || 320));
    const hasExplicitDuration =
      typeof explicitFrameDurationMs === 'number' &&
      Number.isFinite(explicitFrameDurationMs) &&
      explicitFrameDurationMs > 0;
    const onsetStepMs = hasExplicitDuration ? explicitFrameDurationMs : 20;
    const hangoverStepMs = hasExplicitDuration
      ? explicitFrameDurationMs
      : (safeSamples / safeSampleRate) * 1000;
    const minFloor =
      whisperSafe || overrideIdleRmsMin !== undefined ? 0.0002 : 0.0015;
    const safeFloor = Number.isFinite(noiseFloor)
      ? Math.max(minFloor, noiseFloor)
      : 0.004;

    // During active full-duplex speaker playback:
    // - When whisperSafe + confirmed hardware AEC are active, use a gentler ASR pass-through
    //   threshold so soft barge-in speech reaches Soniox while server echo tracking filters echo.
    // - Otherwise raise threshold and require 80 ms sustained energy to block AEC echo bleed.
    const playbackRmsMin =
      overridePlaybackRmsMin ??
      (whisperSafe && aecConfirmedOn ? 0.004 : 0.022);
    const playbackFloorMult = whisperSafe && aecConfirmedOn ? 1.8 : 3.5;
    const idleRmsMin = overrideIdleRmsMin ?? (whisperSafe ? 0.0015 : 0.0055);
    const idleFloorMult =
      overrideIdleFloorMult ?? (whisperSafe ? 1.35 : 1.65);

    const activeThreshold = playbackActive
      ? Math.max(playbackRmsMin, safeFloor * playbackFloorMult)
      : Math.max(idleRmsMin, safeFloor * idleFloorMult);

    const preRollScale = safeSampleRate / 16000;
    const maxIdlePreRollSamples = Math.round(
      ((16000 * effectivePreRollMs) / 1000) * preRollScale
    );
    const maxPlaybackPreRollSamples = Math.min(
      maxIdlePreRollSamples,
      Math.round(this.maxPlaybackPreRollSamples * preRollScale)
    );

    const wasOpenAtStart = this.gateOpen;

    // On playback onset: reset soft-onset streak, immediately trim pre-roll to <=100ms, and
    // close stale pre-playback silent hangover so loudspeaker onset never leaks into Soniox.
    if (playbackActive && !this.wasPlaybackActive) {
      this.consecutiveSoftMs = 0;
      while (
        this.preRoll.length > 0 &&
        this.preRollSamples > maxPlaybackPreRollSamples
      ) {
        const removed = this.preRoll.shift();
        if (removed) {
          this.preRollSamples = Math.max(
            0,
            this.preRollSamples - removed.samples16k
          );
        }
      }
      if (this.gateOpen) {
        if (simultaneousMode) {
          // Simultaneous Speech: TTS can begin mid-utterance while the speaker is still
          // talking. Clamp hangover smoothly instead of closing the gate on a transient
          // inter-syllable dip.
          this.hangoverRemainingMs = Math.min(
            this.hangoverRemainingMs,
            effectivePlaybackHangoverMs
          );
        } else {
          const isLoudForegroundBargeIn =
            !isRejectedNoise && frameRms >= activeThreshold;
          if (isLoudForegroundBargeIn) {
            this.hangoverRemainingMs = Math.min(
              this.hangoverRemainingMs,
              effectivePlaybackHangoverMs
            );
          } else {
            this.hangoverRemainingMs = 0;
            this.gateOpen = false;
          }
        }
      }
    }
    this.wasPlaybackActive = playbackActive;

    if (isRejectedNoise) {
      this.consecutiveSoftMs = 0;
    } else if (frameRms >= activeThreshold) {
      this.consecutiveSoftMs = Math.min(500, this.consecutiveSoftMs + onsetStepMs);
    } else {
      this.consecutiveSoftMs = 0;
    }

    const activeSpeechDetected = playbackActive
      ? this.gateOpen
        ? !isRejectedNoise && frameRms >= activeThreshold
        : this.consecutiveSoftMs >= SPEECH_GATE_PLAYBACK_ONSET_MS
      : isProcessorSpeech || this.consecutiveSoftMs >= SPEECH_GATE_SOFT_ONSET_MS;

    if (activeSpeechDetected) {
      const wasClosed = !this.gateOpen;
      this.gateOpen = true;
      this.hasSpeechInTurn = true;
      this.lastFrameActiveSpeech = true;
      this.lastGateOpenAt = now;
      this.hangoverRemainingMs = playbackActive
        ? effectivePlaybackHangoverMs
        : effectiveHangoverMs;

      if (wasClosed && this.preRoll.length > 0) {
        const flushed = this.preRoll.map((entry) => entry.pcmBase64);
        // Only frames whose time was already represented by upstream silence add to the
        // audio-clock debt. Frames captured during debt repayment were never sent at all.
        for (const entry of this.preRoll) {
          if (entry.sentAsSilence) {
            this.pendingSilenceSkipSamples += entry.samples16k;
          }
        }
        this.preRoll = [];
        this.preRollSamples = 0;
        flushed.push(pcmBase64);
        return {
          framesToSend: coalescePreRoll
            ? coalescePcm16Base64Chunks(flushed)
            : flushed,
          gateOpen: true,
          hasSpeechInTurn: true,
        };
      }

      return {
        framesToSend: [pcmBase64],
        gateOpen: true,
        hasSpeechInTurn: true,
      };
    }

    this.lastFrameActiveSpeech = false;

    if (this.hangoverRemainingMs > 0) {
      this.hangoverRemainingMs = Math.max(
        0,
        this.hangoverRemainingMs - hangoverStepMs
      );
      if (this.hangoverRemainingMs > 0) {
        this.gateOpen = true;
        this.lastGateOpenAt = now;
        return {
          framesToSend: [pcmBase64],
          gateOpen: true,
          hasSpeechInTurn: this.hasSpeechInTurn,
        };
      }
    }

    this.gateOpen = false;

    if (wasOpenAtStart && applyBoundaryFade) {
      const faded = applyPcm16FadeOutBase64(
        pcmBase64,
        SPEECH_GATE_BOUNDARY_FADE_MS,
        safeSampleRate
      );
      return {
        framesToSend: [faded],
        gateOpen: false,
        hasSpeechInTurn: this.hasSpeechInTurn,
      };
    }

    // Repay pre-roll audio sent ahead of real time by skipping idle silence frames.
    // Skipping a whole frame can undershoot by at most one frame (<20 ms), which is safe.
    const skipIdleSilence = this.pendingSilenceSkipSamples > 0;
    if (skipIdleSilence) {
      this.pendingSilenceSkipSamples = Math.max(
        0,
        this.pendingSilenceSkipSamples - safeSamples
      );
    }

    // Idle room: buffer raw audio locally for lossless pre-roll and send pure zero silence upstream.
    // Cap pre-roll tightly during playback so speaker echo never flushes ahead of a real barge-in.
    const preRollLimitSamples = playbackActive
      ? maxPlaybackPreRollSamples
      : maxIdlePreRollSamples;
    if (preRollLimitSamples <= 0) {
      this.preRoll = [];
      this.preRollSamples = 0;
    } else {
      this.preRoll.push({
        pcmBase64,
        samples16k: safeSamples,
        sentAsSilence: !skipIdleSilence,
      });
      this.preRollSamples += safeSamples;
      while (this.preRoll.length > 1) {
        const oldest = this.preRoll[0];
        if (!oldest || this.preRollSamples - oldest.samples16k < preRollLimitSamples) {
          break;
        }
        const removed = this.preRoll.shift();
        if (removed) {
          this.preRollSamples -= removed.samples16k;
        }
      }
    }

    if (skipIdleSilence) {
      return {
        framesToSend: [],
        gateOpen: false,
        hasSpeechInTurn: this.hasSpeechInTurn,
      };
    }

    return {
      framesToSend: [silenceBase64],
      gateOpen: false,
      hasSpeechInTurn: this.hasSpeechInTurn,
    };
  }
}
