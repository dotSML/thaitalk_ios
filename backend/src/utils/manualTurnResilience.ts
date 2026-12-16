export const GET_USER_MEDIA_TIMEOUT_MS = 6_000;
export const GET_USER_MEDIA_RETRY_DELAY_MS = 250;

/**
 * Distinguishes genuine microphone permission denials from transient OS audio-session
 * contention (common on iOS Safari/PWA right after a previous turn closes).
 */
export function isMicPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  const msg =
    'message' in err && typeof err.message === 'string' ? err.message : '';
  return (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'SecurityError' ||
    /permission denied|not allowed/i.test(msg)
  );
}

/**
 * Returns true when `getUserMedia` failed due to a transient hardware/session race
 * (e.g. iOS AVAudioSession still releasing the previous track) and should be retried
 * once after a short settle delay.
 */
export function shouldRetryGetUserMediaError(err: unknown): boolean {
  if (isMicPermissionDeniedError(err)) return false;
  if (!err || typeof err !== 'object') return true;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return false;
  }
  return (
    name === 'NotReadableError' ||
    name === 'AbortError' ||
    name === 'TrackStartError' ||
    name === 'RequestTimeoutError' ||
    name === 'OverconstrainedError' ||
    name === ''
  );
}

/**
 * Produces an accurate, actionable user-facing message when microphone startup fails,
 * instead of blaming microphone permissions for temporary hardware/timeout glitches.
 */
export function formatMicStartErrorMessage(err: unknown): string {
  if (isMicPermissionDeniedError(err)) {
    return 'Microphone access is needed for voice translation. Please allow microphone permissions.';
  }
  const name =
    err && typeof err === 'object' && 'name' in err && typeof err.name === 'string'
      ? err.name
      : '';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found on this device.';
  }
  if (name === 'RequestTimeoutError') {
    return 'Microphone took too long to start. Please tap again.';
  }
  return 'Microphone was momentarily busy. Please tap again.';
}

/**
 * Determines whether a manual turn-by-turn WebSocket failure while the user is still
 * speaking should silently switch to local WAV capture (falling back to `/api/voice-turn`
 * when the user taps Done) instead of interrupting the user mid-sentence with an error.
 */
export function shouldSwitchManualTurnToLocalCapture(params: {
  turnMode: 'auto' | 'manual';
  manualStop: boolean;
  finishingTurn: boolean;
  micPipelineActive: boolean;
}): boolean {
  return (
    params.turnMode === 'manual' &&
    !params.manualStop &&
    !params.finishingTurn &&
    params.micPipelineActive
  );
}

export const MIC_CAPTURE_LIVENESS_MS = 850;
export const MIC_WORKLET_ATTACH_TIMEOUT_MS = 1_500;
export const MANUAL_MIN_RESCUE_WAV_MS = 60;
export const MANUAL_PRE_READY_MAX_MS = 30_000;
export const MANUAL_RESCUE_MAX_MS = 60_000;

/**
 * Computes the duration in milliseconds of a mono 16-bit PCM frame from its sample count.
 */
export function computePcm16FrameDurationMs(
  sampleCount: number,
  sampleRate = 16000
): number {
  if (
    !Number.isFinite(sampleCount) ||
    sampleCount <= 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0
  ) {
    return 0;
  }
  return (sampleCount / sampleRate) * 1000;
}

/**
 * Duration-bounded FIFO PCM chunk buffer for manual turns.
 * Never silently shifts away opening words when full; instead flags overflow
 * so callers can fall back to full-WAV capture rather than sending a truncated tail.
 */
export class BoundedManualPcmBuffer {
  private readonly maxDurationMs: number;
  private chunks: string[] = [];
  private durationMs = 0;
  private overflowed = false;

  constructor(maxDurationMs: number) {
    const safeMax = Number.isFinite(maxDurationMs) ? maxDurationMs : 30_000;
    this.maxDurationMs = Math.max(1000, Math.floor(safeMax));
  }

  get length(): number {
    return this.chunks.length;
  }

  getDurationMs(): number {
    return this.durationMs;
  }

  hasOverflowed(): boolean {
    return this.overflowed;
  }

  push(
    base64: string,
    frameDurationMs: number
  ): { accepted: boolean; overflowed: boolean } {
    if (!base64 || !Number.isFinite(frameDurationMs) || frameDurationMs <= 0) {
      return { accepted: false, overflowed: this.overflowed };
    }
    if (this.overflowed || this.durationMs + frameDurationMs > this.maxDurationMs) {
      this.overflowed = true;
      return { accepted: false, overflowed: true };
    }
    this.chunks.push(base64);
    this.durationMs += frameDurationMs;
    return { accepted: true, overflowed: false };
  }

  drain(): string[] {
    const out = this.chunks;
    this.chunks = [];
    this.durationMs = 0;
    this.overflowed = false;
    return out;
  }

  snapshot(): string[] {
    return this.chunks.slice();
  }

  clear(): void {
    this.chunks = [];
    this.durationMs = 0;
    this.overflowed = false;
  }
}

export type ManualReadyAction =
  | 'defer-until-drain'
  | 'finish-empty'
  | 'finish-now'
  | 'stream-live';

/**
 * Resolves how a manual turn should react when server `ready` arrives:
 * defers `activityEnd` if the mic is still starting or draining post-release,
 * avoiding premature aborts or leaking frames after `activityEnd`.
 */
export function resolveManualReadyAction(params: {
  pendingFinishAfterReady: boolean;
  drainingOrStartingMic: boolean;
  queuedFramesCount: number;
}): ManualReadyAction {
  if (!params.pendingFinishAfterReady) {
    return 'stream-live';
  }
  if (params.drainingOrStartingMic) {
    return 'defer-until-drain';
  }
  if (params.queuedFramesCount <= 0) {
    return 'finish-empty';
  }
  return 'finish-now';
}
/**
 * Minimum RMS threshold (~1.6 LSB in 16-bit PCM, 30x quieter than a silent room)
 * to distinguish real microphone signal from digital zeros or IIR biquad denormals
 * emitted by a zombie post-lock-screen AudioContext / muted iOS audio route.
 */
export const MIN_NON_SILENT_MIC_RMS = 0.00005;

export interface AudioTrackHealthLike {
  readyState: string;
  enabled?: boolean;
  muted?: boolean;
}

/**
 * Returns true only when at least one audio track is live, enabled, and NOT OS-muted
 * (iOS Safari frequently leaves locked-screen tracks in `readyState: 'live'` with `muted: true`).
 */
export function hasLiveUnmutedAudioTrack(
  tracks?: ReadonlyArray<AudioTrackHealthLike> | null
): boolean {
  if (!Array.isArray(tracks) || tracks.length === 0) return false;
  return tracks.some(
    (t) =>
      t.readyState === 'live' &&
      t.enabled !== false &&
      t.muted !== true
  );
}

/**
 * Determines whether a cached AudioContext should be replaced with a fresh instance
 * synchronously inside a user tap gesture before starting a new turn.
 */
export function shouldRecreateAudioContext(params: {
  state?: AudioContextState | 'interrupted' | null;
  previousTurnStalled: boolean;
  wasBackgrounded?: boolean;
}): boolean {
  if (!params.state) return true;
  if (params.previousTurnStalled || params.wasBackgrounded) return true;
  return params.state === 'closed' || params.state === 'interrupted';
}

/**
 * Determines whether an AudioContext may be recreated AFTER awaiting `getUserMedia()`.
 * Outside the synchronous user tap gesture, mobile browsers autoplay-block newly created
 * AudioContexts, so we only recreate if the context is strictly missing or closed.
 */
export function shouldRecreateAudioContextPostMic(
  state?: AudioContextState | 'interrupted' | null
): boolean {
  return !state || state === 'closed';
}

/**
 * Determines whether a newly attached AudioWorklet capture node should fall back to
 * ScriptProcessorNode on the SAME gesture-unlocked AudioContext.
 * Only triggers when zero audio callbacks fired at all — NEVER because the user paused
 * quietly before speaking (digital silence while frames are flowing is completely healthy).
 */
export function shouldFallbackToScriptProcessor(params: {
  framesReceived: number;
  isWorkletMode: boolean;
}): boolean {
  return params.isWorkletMode && params.framesReceived <= 0;
}

/**
 * Marks the cached AudioContext as suspect at the end of a manual turn so the NEXT
 * user tap recreates it synchronously inside the gesture (never inside a background timer).
 */
export function shouldMarkAudioContextSuspectOnTurnEnd(params: {
  turnMode: 'auto' | 'manual';
  framesReceived: number;
  nonZeroFrames: number;
}): boolean {
  if (params.turnMode !== 'manual') return false;
  if (params.framesReceived <= 0) return true;
  return params.framesReceived >= 20 && params.nonZeroFrames <= 0;
}

/**
 * Determines whether incoming microphone PCM frames should be kept in manual mode
 * regardless of transient WebSocket state (connecting, closing, or detached for local WAV).
 */
export function shouldKeepManualAudioFrame(params: {
  turnMode: 'auto' | 'manual';
  manualStop: boolean;
}): boolean {
  return params.turnMode === 'manual' && !params.manualStop;
}

/**
 * Determines whether a failed, closed, or empty manual Face-to-Face voice turn has
 * captured WAV audio that should seamlessly fall back to `/api/voice-turn` instead of
 * showing an error toast.
 */
export function canRescueManualTurnWithAudio(params: {
  speaker: string;
  inputAudioBase64?: string;
}): boolean {
  return (
    params.speaker !== 'auto' &&
    typeof params.inputAudioBase64 === 'string' &&
    params.inputAudioBase64.length >= 64
  );
}
