import { WebSocket } from 'ws';
import type { LiveHealthEvent } from './shared/types/translator.ts';
import {
  SONIOX_EU_WS_URL,
  SONIOX_GLOBAL_WS_URL,
  type SonioxLiveStartPayload,
  type SonioxStreamMessage,
} from './shared/utils/sonioxLiveLogic.ts';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import type { LiveSttSession, SonioxWebSocketFactory } from './liveBridgeTypes.ts';
import { terminateSocketQuietly, type SonioxRegion } from './sonioxTtsClient.ts';

const SONIOX_STT_CONNECT_TIMEOUT_MS = 4_500;
const SONIOX_STT_CONFIG_VERIFY_MS = 350;
const SONIOX_STT_HEDGE_DELAY_MS = 750;
const SONIOX_STT_KEEPALIVE_INTERVAL_MS = 6_000;
const SONIOX_STT_STALE_SILENCE_TIMEOUT_MS = 40_000;
export const SONIOX_STT_ASR_STALL_TIMEOUT_MS = 12_000;
export const SONIOX_STT_MAX_PROCESSING_LAG_MS = 8_000;
const SONIOX_STT_LAG_RECYCLE_TICKS = 2;
const MAX_AUDIO_BASE64_LENGTH = 262_144; // ~196 KB PCM frame ceiling per WS message
export const MAX_SONIOX_WS_BUFFERED_BYTES = 96_000;
const SONIOX_AUDIO_DROP_HEALTH_THROTTLE_MS = 5_000;
const STT_REFRESH_IDLE_DELAY_MS = 1_200;
const STT_REFRESH_POLL_MS = 250;
const STT_REFRESH_MAX_WAIT_MS = 15_000;
const SONIOX_STT_MAX_SESSION_MS = 8 * 60 * 1000;
const SONIOX_STT_SOFT_ROTATE_AFTER_MS = 25 * 60 * 1000;
const SONIOX_STT_SOFT_ROTATE_QUIET_MS = 400;

let preferredSonioxRegion: SonioxRegion = 'eu';

export function resetSonioxSttRegionPreferenceForTests(): void {
  preferredSonioxRegion = 'eu';
}

function isSonioxAuthError(err: Error): boolean {
  return /API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|unauthorized|invalid api key/i.test(
    err.message
  );
}

function resolveSonioxCandidateUrls(
  overrideUrls?: string[],
  regionPreference?: 'auto' | 'eu' | 'global'
): string[] {
  if (overrideUrls && overrideUrls.length > 0) {
    return overrideUrls.filter(Boolean);
  }
  const custom = process.env.SONIOX_WS_URL?.trim();
  if (custom && /^wss:\/\/[a-z0-9.-]+(?:\/[^\s]*)?$/i.test(custom)) {
    return [custom];
  }
  if (regionPreference === 'eu') {
    return [SONIOX_EU_WS_URL];
  }
  if (regionPreference === 'global') {
    return [SONIOX_GLOBAL_WS_URL];
  }
  return preferredSonioxRegion === 'global'
    ? [SONIOX_GLOBAL_WS_URL, SONIOX_EU_WS_URL]
    : [SONIOX_EU_WS_URL, SONIOX_GLOBAL_WS_URL];
}

function inferSonioxRegionFromUrl(wsUrl: string): SonioxRegion {
  return /stt-rt\.soniox\.com/i.test(wsUrl) ? 'global' : 'eu';
}

function isNonSilentPcm16Buffer(pcm: Buffer, rmsThreshold: number): boolean {
  const sampleCount = pcm.length >> 1;
  if (sampleCount === 0) return false;
  const step = sampleCount > 64 ? 4 : 1;
  let sumSq = 0;
  let counted = 0;
  for (let i = 0; i + 1 < pcm.length; i += step * 2) {
    const sample = pcm.readInt16LE(i) / 32768;
    sumSq += sample * sample;
    counted += 1;
  }
  if (counted === 0) return false;
  return Math.sqrt(sumSq / counted) >= rmsThreshold;
}

interface VerifiedSttConnection {
  ws: WebSocket;
  region: SonioxRegion;
  earlyMessages: SonioxStreamMessage[];
  getPostHandshakeError: () => Error | null;
  getPostHandshakeClose: () => { code: number; reason: string } | null;
  detachEarlyListeners: () => void;
}

function defaultWebSocketFactory(
  url: string,
  options: { headers: Record<string, string> }
): WebSocket {
  return new WebSocket(url, options);
}

async function openAndVerifySttSocket(params: {
  wsUrl: string;
  apiKey: string;
  startConfig: SonioxLiveStartPayload;
  isAborted: () => boolean;
  abortSignal: AbortSignal;
  connectTimeoutMs: number;
  verifyTimeoutMs: number;
  webSocketFactory: SonioxWebSocketFactory;
}): Promise<VerifiedSttConnection> {
  return new Promise((resolve, reject) => {
    if (params.abortSignal.aborted || params.isAborted()) {
      reject(new Error('Client disconnected during Soniox Live handshake.'));
      return;
    }

    let settled = false;
    let resolved = false;
    let verifyTimer: ReturnType<typeof setTimeout> | null = null;
    const earlyMessages: SonioxStreamMessage[] = [];
    let postHandshakeError: Error | null = null;
    let postHandshakeClose: { code: number; reason: string } | null = null;

    const ws = params.webSocketFactory(params.wsUrl, {
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
      },
    });

    const clearTimers = () => {
      if (verifyTimer) {
        clearTimeout(verifyTimer);
        verifyTimer = null;
      }
      clearTimeout(connectTimer);
    };

    const detachAll = () => {
      params.abortSignal.removeEventListener('abort', onAbort);
      ws.removeListener('open', onOpen);
      ws.removeListener('message', onEarlyMessage);
      ws.removeListener('error', onError);
      ws.removeListener('close', onClose);
      clearTimers();
    };

    const finishResolve = () => {
      if (settled) return;
      if (params.abortSignal.aborted || params.isAborted()) {
        finishReject(
          new Error('Client disconnected during Soniox Live handshake.')
        );
        return;
      }
      settled = true;
      resolved = true;
      // Keep error/close/message listeners attached until runtime listeners bind
      // so a Soniox TCP error can NEVER throw an unhandled 'error' event.
      params.abortSignal.removeEventListener('abort', onAbort);
      ws.removeListener('open', onOpen);
      clearTimers();
      resolve({
        ws,
        region: inferSonioxRegionFromUrl(params.wsUrl),
        earlyMessages,
        getPostHandshakeError: () => postHandshakeError,
        getPostHandshakeClose: () => postHandshakeClose,
        detachEarlyListeners: detachAll,
      });
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      detachAll();
      terminateSocketQuietly(ws);
      reject(err);
    };

    const onAbort = () => {
      finishReject(new Error('Soniox Live STT handshake aborted.'));
    };

    const connectTimer = setTimeout(() => {
      finishReject(
        new Error(`Soniox Live STT connection timed out (${params.wsUrl}).`)
      );
    }, params.connectTimeoutMs);

    const onOpen = () => {
      clearTimeout(connectTimer);
      if (params.abortSignal.aborted || params.isAborted()) {
        finishReject(
          new Error('Client disconnected during Soniox Live handshake.')
        );
        return;
      }
      try {
        ws.send(JSON.stringify(params.startConfig));
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch (err) {
        finishReject(
          err instanceof Error
            ? err
            : new Error('Failed to send Soniox Live start config.')
        );
        return;
      }
      verifyTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          finishResolve();
        } else {
          finishReject(
            new Error('Soniox Live STT socket closed before verification.')
          );
        }
      }, params.verifyTimeoutMs);
    };

    const onEarlyMessage = (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(wsRawDataToUtf8(raw)) as SonioxStreamMessage;
        if (!resolved) {
          if (msg.error_message || typeof msg.error_code === 'number') {
            finishReject(
              new Error(
                `Soniox Live rejected config (${msg.error_code ?? 'error'}): ${
                  msg.error_message || 'unknown error'
                }`
              )
            );
            return;
          }
          if (msg.type === 'pong') {
            finishResolve();
            return;
          }
          earlyMessages.push(msg);
          finishResolve();
          return;
        }
        if (msg.type === 'pong') {
          return;
        }
        if (msg.error_message || typeof msg.error_code === 'number') {
          postHandshakeError = new Error(
            `Soniox Live rejected config (${msg.error_code ?? 'error'}): ${
              msg.error_message || 'unknown error'
            }`
          );
          try {
            ws.terminate();
          } catch {
            // Ignore terminate race
          }
          return;
        }
        earlyMessages.push(msg);
      } catch {
        // Ignore malformed frame
      }
    };

    const onError = (err: Error) => {
      const normalized =
        err instanceof Error
          ? err
          : new Error('Soniox Live STT handshake failed.');
      if (!resolved) {
        finishReject(normalized);
        return;
      }
      postHandshakeError = normalized;
      try {
        ws.terminate();
      } catch {
        // Ignore terminate race
      }
    };

    const onClose = (code: number, reasonBuf: Buffer) => {
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      if (!resolved) {
        finishReject(
          new Error(
            `Soniox Live STT closed during handshake (${reason || `code ${code}`}).`
          )
        );
        return;
      }
      postHandshakeClose = { code, reason };
    };

    params.abortSignal.addEventListener('abort', onAbort, { once: true });
    ws.on('open', onOpen);
    ws.on('message', onEarlyMessage);
    ws.on('error', onError);
    ws.on('close', onClose);
  });
}

async function openSonioxSttWithFallback(params: {
  apiKey: string;
  startConfig: SonioxLiveStartPayload;
  isAborted: () => boolean;
  candidateUrls?: string[];
  regionPreference?: 'auto' | 'eu' | 'global';
  connectTimeoutMs: number;
  verifyTimeoutMs: number;
  hedgeDelayMs: number;
  webSocketFactory: SonioxWebSocketFactory;
}): Promise<VerifiedSttConnection> {
  const candidates = resolveSonioxCandidateUrls(
    params.candidateUrls,
    params.regionPreference
  );
  const canUpdateGlobalRegionPref =
    (!params.regionPreference || params.regionPreference === 'auto') &&
    !params.candidateUrls &&
    !process.env.SONIOX_WS_URL?.trim();
  if (candidates.length === 0) {
    throw new Error('Could not connect to Soniox Live STT.');
  }

  if (candidates.length === 1) {
    const singleUrl = candidates[0]!;
    if (params.isAborted()) {
      throw new Error('Client disconnected.');
    }
    const ac = new AbortController();
    const conn = await openAndVerifySttSocket({
      wsUrl: singleUrl,
      apiKey: params.apiKey,
      startConfig: params.startConfig,
      isAborted: params.isAborted,
      abortSignal: ac.signal,
      connectTimeoutMs: params.connectTimeoutMs,
      verifyTimeoutMs: params.verifyTimeoutMs,
      webSocketFactory: params.webSocketFactory,
    });
    if (canUpdateGlobalRegionPref) {
      preferredSonioxRegion = conn.region;
    }
    return conn;
  }

  // Happy Eyeballs staggered regional hedging (750ms): dial preferred region immediately,
  // launch backup region on immediate failure (e.g. region-scoped HTTP 401) or after hedgeDelayMs.
  return new Promise<VerifiedSttConnection>((resolve, reject) => {
    const controllers = candidates.map(() => new AbortController());
    let settled = false;
    let startedCount = 0;
    let failedCount = 0;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    const errors: Error[] = [];

    const clearHedgeTimer = () => {
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = null;
      }
    };

    const abortLosers = (winnerIdx: number) => {
      for (let i = 0; i < controllers.length; i++) {
        if (i !== winnerIdx) {
          controllers[i]?.abort();
        }
      }
    };

    const pickBestFailureError = (): Error => {
      if (errors.length === 0) {
        return new Error('Could not connect to Soniox Live STT.');
      }
      // Only treat as fatal auth error if EVERY regional candidate rejected with 401/403;
      // otherwise prefer a transient network/timeout error so a wrong-region 401 never
      // triggers a false fatal API key error.
      const nonAuth = errors.find((e) => !isSonioxAuthError(e));
      return nonAuth ?? errors[errors.length - 1]!;
    };

    const launchCandidate = (index: number) => {
      if (settled || index >= candidates.length) return;
      if (params.isAborted()) {
        settled = true;
        clearHedgeTimer();
        abortLosers(-1);
        reject(new Error('Client disconnected.'));
        return;
      }
      const wsUrl = candidates[index];
      const ac = controllers[index];
      if (!wsUrl || !ac) return;
      startedCount += 1;

      openAndVerifySttSocket({
        wsUrl,
        apiKey: params.apiKey,
        startConfig: params.startConfig,
        isAborted: params.isAborted,
        abortSignal: ac.signal,
        connectTimeoutMs: params.connectTimeoutMs,
        verifyTimeoutMs: params.verifyTimeoutMs,
        webSocketFactory: params.webSocketFactory,
      }).then(
        (conn) => {
          if (settled || params.isAborted()) {
            conn.detachEarlyListeners();
            terminateSocketQuietly(conn.ws);
            return;
          }
          settled = true;
          clearHedgeTimer();
          abortLosers(index);
          if (canUpdateGlobalRegionPref) {
            preferredSonioxRegion = conn.region;
          }
          resolve(conn);
        },
        (err) => {
          const normalized =
            err instanceof Error ? err : new Error(String(err));
          errors.push(normalized);
          failedCount += 1;
          if (settled) return;
          if (startedCount < candidates.length) {
            console.warn(
              `[SonioxLive] STT endpoint ${wsUrl} failed (${normalized.message}); trying backup region.`
            );
            clearHedgeTimer();
            launchCandidate(startedCount);
            return;
          }
          if (failedCount >= candidates.length) {
            settled = true;
            clearHedgeTimer();
            reject(pickBestFailureError());
          }
        }
      );
    };

    launchCandidate(0);
    hedgeTimer = setTimeout(() => {
      hedgeTimer = null;
      if (!settled && startedCount < candidates.length) {
        launchCandidate(startedCount);
      }
    }, params.hedgeDelayMs);
  });
}

export interface SonioxSttSessionOptions {
  apiKey: string;
  inputSampleRate: 8000 | 16000;
  ambientNoisy: boolean;
  isAborted: () => boolean;
  buildStartConfig: () => SonioxLiveStartPayload;
  candidateUrls?: string[];
  regionPreference?: 'auto' | 'eu' | 'global';
  webSocketFactory?: SonioxWebSocketFactory;
  connectTimeoutMs?: number;
  verifyTimeoutMs?: number;
  hedgeDelayMs?: number;
  pingIntervalMs?: number;
  staleTimeoutMs?: number;
  asrStallTimeoutMs?: number;
  getAsrStallTimeoutMs?: () => number;
  maxProcessingLagMs?: number;
  refreshIdleDelayMs?: number;
  maxBufferedBytes?: number;
  logPrefix?: string;
  maxSessionMs?: number;
}

export interface SonioxSttSessionHandlers {
  onMessage: (msg: SonioxStreamMessage) => void;
  onHealthEvent: (event: LiveHealthEvent) => void;
  onRuntimeError: (message: string) => void;
  onRuntimeClose: (code: number, reason: string) => void;
  onKeepaliveTick: () => void;
  isRouterIdle: () => boolean;
  isPlaybackOrAgentTextActive?: () => boolean;
  onBeforeAsrStallSwap: () => void;
  onBeforeSocketCommit: (
    reason:
      | 'asr_stall'
      | 'memory_refresh'
      | 'session_rotation'
      | 'periodic-session-refresh'
  ) => void;
  onSessionRotated?: () => void;
}

/**
 * Shared Soniox `stt-rt-v6` WebSocket transport consolidating:
 * - EU/Global 750ms Happy Eyeballs hedging & `SONIOX_WS_URL` override
 * - 5s JSON ping keepalive & 40s stale-silence socket close
 * - 12s deaf-ASR output-gap stall detection & transparent auto-recycle (`asr_stall`)
 * - Silence-gated `memoryUpdate` hot-refresh without wiping live speech
 * - 96 KB upstream audio backpressure guard with throttled `queue_busy` health telemetry
 */
export class SonioxSttSession implements LiveSttSession {
  readonly backend = 'soniox-stt-rt-v6' as const;
  private readonly apiKey: string;
  private readonly bytesPerMs: number;
  private readonly isAborted: () => boolean;
  private readonly buildStartConfig: () => SonioxLiveStartPayload;
  private readonly candidateUrls?: string[];
  private readonly regionPreference?: 'auto' | 'eu' | 'global';
  private readonly webSocketFactory: SonioxWebSocketFactory;
  private readonly connectTimeoutMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly hedgeDelayMs: number;
  private readonly pingIntervalMs: number;
  private readonly staleTimeoutMs: number;
  private readonly getAsrStallTimeoutMs: () => number;
  private readonly maxProcessingLagMs: number;
  private readonly refreshIdleDelayMs: number;
  private readonly maxBufferedBytes: number;
  private readonly logPrefix: string;
  private readonly maxSessionMs: number;

  private initialConn: VerifiedSttConnection | null;
  private activeWs: WebSocket;
  private activeRegion: SonioxRegion;
  private handlers: SonioxSttSessionHandlers | null = null;
  private closed = false;
  private started = false;
  private currentAmbientNoisy: boolean;

  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private memoryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pingSeq = 0;
  private reconnectToken: string | undefined;
  private lastRequest: unknown;

  private audioSentBytes = 0;
  private lastFinalAudioProcMs = 0;
  private lastTotalAudioProcMs = 0;
  private lastMessageAt: number;
  private lastSpeechOrProcAt: number;
  private activeAudioStreamStartedAt: number | null = null;
  private lastNonSilentAudioSentAt = 0;
  private nonSilentAudioFrameSeq = 0;
  private recycleInFlight = false;
  private highProcessingLagTicks = 0;
  private pendingMemoryRefresh = false;
  private memoryRefreshRequestedAt = 0;
  private streamOpenedAt = Date.now();
  private pendingPeriodicFreshRotation = false;

  private droppedUpstreamAudioFrames = 0;
  private lastUpstreamDropHealthAt = 0;

  private constructor(
    options: SonioxSttSessionOptions,
    verified: VerifiedSttConnection
  ) {
    this.apiKey = options.apiKey;
    this.bytesPerMs = (options.inputSampleRate * 2) / 1000;
    this.isAborted = options.isAborted;
    this.buildStartConfig = options.buildStartConfig;
    this.candidateUrls = options.candidateUrls;
    this.regionPreference = options.regionPreference;
    this.webSocketFactory =
      options.webSocketFactory ?? defaultWebSocketFactory;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? SONIOX_STT_CONNECT_TIMEOUT_MS;
    this.verifyTimeoutMs =
      options.verifyTimeoutMs ?? SONIOX_STT_CONFIG_VERIFY_MS;
    this.hedgeDelayMs = options.hedgeDelayMs ?? SONIOX_STT_HEDGE_DELAY_MS;
    this.pingIntervalMs =
      options.pingIntervalMs ?? SONIOX_STT_KEEPALIVE_INTERVAL_MS;
    this.staleTimeoutMs =
      options.staleTimeoutMs ?? SONIOX_STT_STALE_SILENCE_TIMEOUT_MS;
    const staticAsrStallTimeoutMs =
      options.asrStallTimeoutMs ?? SONIOX_STT_ASR_STALL_TIMEOUT_MS;
    this.getAsrStallTimeoutMs =
      options.getAsrStallTimeoutMs ?? (() => staticAsrStallTimeoutMs);
    this.maxProcessingLagMs =
      typeof options.maxProcessingLagMs === 'number' &&
      Number.isFinite(options.maxProcessingLagMs) &&
      options.maxProcessingLagMs > 0
        ? options.maxProcessingLagMs
        : SONIOX_STT_MAX_PROCESSING_LAG_MS;
    this.refreshIdleDelayMs =
      options.refreshIdleDelayMs ?? STT_REFRESH_IDLE_DELAY_MS;
    this.maxBufferedBytes =
      options.maxBufferedBytes ?? MAX_SONIOX_WS_BUFFERED_BYTES;
    this.logPrefix = options.logPrefix ?? '[UnifiedLiveBridge]';
    this.maxSessionMs =
      typeof options.maxSessionMs === 'number' &&
      Number.isFinite(options.maxSessionMs) &&
      options.maxSessionMs > 0
        ? options.maxSessionMs
        : SONIOX_STT_MAX_SESSION_MS;
    this.currentAmbientNoisy = Boolean(options.ambientNoisy);

    this.initialConn = verified;
    this.activeWs = verified.ws;
    this.activeRegion = verified.region;
    const now = Date.now();
    this.lastMessageAt = now;
    this.lastSpeechOrProcAt = now;
    this.streamOpenedAt = now;
  }

  static async connect(
    options: SonioxSttSessionOptions
  ): Promise<SonioxSttSession> {
    const verified = await openSonioxSttWithFallback({
      apiKey: options.apiKey,
      startConfig: options.buildStartConfig(),
      isAborted: options.isAborted,
      candidateUrls: options.candidateUrls,
      regionPreference: options.regionPreference,
      connectTimeoutMs:
        options.connectTimeoutMs ?? SONIOX_STT_CONNECT_TIMEOUT_MS,
      verifyTimeoutMs: options.verifyTimeoutMs ?? SONIOX_STT_CONFIG_VERIFY_MS,
      hedgeDelayMs: options.hedgeDelayMs ?? SONIOX_STT_HEDGE_DELAY_MS,
      webSocketFactory: options.webSocketFactory ?? defaultWebSocketFactory,
    });

    const session = new SonioxSttSession(options, verified);
    session.assertPostHandshakeHealthy();
    return session;
  }

  get region(): SonioxRegion {
    return this.activeRegion;
  }

  assertPostHandshakeHealthy(): void {
    const conn = this.initialConn;
    if (!conn) return;
    const postErr = conn.getPostHandshakeError();
    const postClose = conn.getPostHandshakeClose();
    if (
      this.isAborted() ||
      postErr ||
      postClose ||
      conn.ws.readyState !== WebSocket.OPEN
    ) {
      this.abortBeforeStart();
      if (this.isAborted()) {
        throw new Error('Client disconnected during Soniox Live setup.');
      }
      throw (
        postErr ??
        new Error(
          `Soniox Live STT socket closed during setup (code=${
            postClose?.code ?? 'unknown'
          }${postClose?.reason ? `: ${postClose.reason}` : ''}).`
        )
      );
    }
  }

  abortBeforeStart(): void {
    if (this.closed) return;
    this.closed = true;
    const conn = this.initialConn;
    this.initialConn = null;
    if (conn) {
      conn.detachEarlyListeners();
      terminateSocketQuietly(conn.ws);
    } else {
      terminateSocketQuietly(this.activeWs);
    }
  }

  start(handlers: SonioxSttSessionHandlers): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.handlers = handlers;

    // Attach runtime listeners BEFORE detaching early handshake listeners so there is
    // never a window with zero 'error' listeners on activeWs.
    this.attachSocketListeners(this.activeWs);

    const conn = this.initialConn;
    this.initialConn = null;
    if (conn) {
      conn.detachEarlyListeners();
      for (const earlyMsg of conn.earlyMessages) {
        if (this.closed || this.isAborted()) break;
        this.captureReconnectMetadata(earlyMsg);
        this.handlers.onMessage(earlyMsg);
      }
    }

    this.keepaliveTimer = setInterval(() => {
      this.runKeepaliveTick();
    }, this.pingIntervalMs);
    this.keepaliveTimer.unref?.();
  }

  updateAmbientNoisy(noisy: boolean): void {
    this.currentAmbientNoisy = Boolean(noisy);
  }

  noteFinalAudioProcMs(finalAudioProcMs: number): void {
    if (
      Number.isFinite(finalAudioProcMs) &&
      finalAudioProcMs > this.lastFinalAudioProcMs
    ) {
      this.lastFinalAudioProcMs = finalAudioProcMs;
    }
  }

  getCurrentSttLagMs(): number {
    if (this.lastFinalAudioProcMs <= 0 || this.audioSentBytes <= 0) return 0;
    const sentMs = this.audioSentBytes / this.bytesPerMs;
    return Math.max(0, sentMs - this.lastFinalAudioProcMs);
  }

  /**
   * Audio-duration lead of the client stream over Soniox's total processed audio
   * (`total_audio_proc_ms`, final + non-final). Unlike `final_audio_proc_ms`, this
   * advances during continuous speech and exposes real processing backlog.
   */
  getCurrentProcessingLagMs(): number {
    if (this.lastTotalAudioProcMs <= 0 || this.audioSentBytes <= 0) return 0;
    const sentMs = this.audioSentBytes / this.bytesPerMs;
    return Math.max(0, sentMs - this.lastTotalAudioProcMs);
  }

  sendAudioBase64(
    base64Pcm: string,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void {
    if (
      this.closed ||
      this.isAborted() ||
      this.activeWs.readyState !== WebSocket.OPEN ||
      !base64Pcm ||
      base64Pcm.length > MAX_AUDIO_BASE64_LENGTH
    ) {
      return;
    }

    if (this.activeWs.bufferedAmount > this.maxBufferedBytes) {
      this.droppedUpstreamAudioFrames += 1;
      const now = Date.now();
      if (
        this.lastUpstreamDropHealthAt === 0 ||
        now - this.lastUpstreamDropHealthAt >=
          SONIOX_AUDIO_DROP_HEALTH_THROTTLE_MS
      ) {
        this.lastUpstreamDropHealthAt = now;
        console.warn(
          `${this.logPrefix} Dropping upstream audio due to Soniox WS backpressure (bufferedAmount=${this.activeWs.bufferedAmount}, limit=${this.maxBufferedBytes}, dropped=${this.droppedUpstreamAudioFrames}).`
        );
        this.handlers?.onHealthEvent({
          code: 'queue_busy',
          severity: 'warn',
          message:
            'Upstream speech connection is busy — skipped queued audio to stay live.',
          detail: `sonioxWsBufferedBytes=${this.activeWs.bufferedAmount} dropped=${this.droppedUpstreamAudioFrames}`,
        });
      }
      return;
    }

    const pcmBuffer = Buffer.from(base64Pcm, 'base64');
    // PCM16LE requires 2 bytes per sample; truncate any stray trailing odd byte
    // so Soniox never shifts sample alignment into permanent static.
    const evenByteLength = pcmBuffer.length & ~1;
    if (evenByteLength <= 0) return;

    const payload =
      evenByteLength === pcmBuffer.length
        ? pcmBuffer
        : pcmBuffer.subarray(0, evenByteLength);
    try {
      this.activeWs.send(payload);
      this.audioSentBytes += evenByteLength;
      const now = Date.now();
      onPcmSent?.(payload, now);
      const rmsThreshold = this.currentAmbientNoisy ? 0.012 : 0.005;
      if (isNonSilentPcm16Buffer(payload, rmsThreshold)) {
        this.lastNonSilentAudioSentAt = now;
        this.nonSilentAudioFrameSeq += 1;
        if (this.activeAudioStreamStartedAt === null) {
          this.activeAudioStreamStartedAt = now;
        }
      }
    } catch {
      // Ignore send race while socket is closing
    }
  }

  sendFinalize(): boolean {
    if (
      this.closed ||
      this.isAborted() ||
      this.activeWs.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    try {
      this.activeWs.send(JSON.stringify({ type: 'finalize' }));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Feeds the exact translated text that is playing through the iPhone speaker
   * into Soniox's closed-loop `agent_text` echo-suppression channel.
   */
  sendAgentText(text: string, endOfSegment: boolean): boolean {
    if (
      this.closed ||
      this.isAborted() ||
      this.activeWs.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    try {
      this.activeWs.send(
        JSON.stringify({
          type: 'agent_text',
          text: typeof text === 'string' ? text.slice(0, 2000) : '',
          end_of_segment: Boolean(endOfSegment),
        })
      );
      return true;
    } catch {
      return false;
    }
  }

  terminateActiveSocket(): void {
    try {
      this.activeWs.terminate();
    } catch {
      // Ignore terminate race
    }
  }

  scheduleMemoryRefresh(): void {
    if (this.closed || this.isAborted()) return;
    this.pendingMemoryRefresh = true;
    if (this.memoryRefreshRequestedAt === 0) {
      this.memoryRefreshRequestedAt = Date.now();
    }
    this.clearMemoryRefreshTimer();

    const checkAndRefresh = () => {
      this.memoryRefreshTimer = null;
      if (this.closed || this.isAborted() || !this.pendingMemoryRefresh) return;
      if (this.recycleInFlight) {
        this.memoryRefreshTimer = setTimeout(
          checkAndRefresh,
          STT_REFRESH_POLL_MS
        );
        this.memoryRefreshTimer.unref?.();
        return;
      }
      const now = Date.now();
      const isRouterIdle = this.handlers ? this.handlers.isRouterIdle() : true;
      const isAudioQuiet =
        this.lastNonSilentAudioSentAt === 0 ||
        now - this.lastNonSilentAudioSentAt >= this.refreshIdleDelayMs;
      const exceededMaxWait =
        now - this.memoryRefreshRequestedAt >= STT_REFRESH_MAX_WAIT_MS;

      if (isRouterIdle && (isAudioQuiet || exceededMaxWait)) {
        const requestedAt = this.memoryRefreshRequestedAt;
        this.pendingMemoryRefresh = false;
        this.memoryRefreshRequestedAt = 0;
        void this.recycleSocket('memory_refresh', {
          allowBusyAudio: exceededMaxWait,
          requestedAt,
        });
        return;
      }

      const pollDelay = Math.min(
        STT_REFRESH_POLL_MS,
        Math.max(20, this.refreshIdleDelayMs)
      );
      this.memoryRefreshTimer = setTimeout(checkAndRefresh, pollDelay);
      this.memoryRefreshTimer.unref?.();
    };

    this.memoryRefreshTimer = setTimeout(
      checkAndRefresh,
      Math.max(0, this.refreshIdleDelayMs)
    );
    this.memoryRefreshTimer.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    const conn = this.initialConn;
    this.initialConn = null;
    if (conn) {
      conn.detachEarlyListeners();
    }
    const ws = this.activeWs;
    ws.removeAllListeners();
    ws.on('error', () => {
      // Ignore late errors after close
    });
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send('');
        ws.close(1000, 'Client disconnected');
      } else {
        ws.terminate();
      }
    } catch {
      // Ignore close error
    }
  }

  private clearMemoryRefreshTimer(): void {
    if (this.memoryRefreshTimer) {
      clearTimeout(this.memoryRefreshTimer);
      this.memoryRefreshTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.clearMemoryRefreshTimer();
  }

  private captureReconnectMetadata(msg: SonioxStreamMessage): void {
    if (typeof msg.reconnect_token === 'string' && msg.reconnect_token) {
      this.reconnectToken = msg.reconnect_token;
    }
    if (msg.last_request !== undefined) {
      this.lastRequest = msg.last_request;
    }
  }

  private attachSocketListeners(ws: WebSocket): void {
    // WebSocket protocol pong only refreshes transport liveness (NEVER `lastSpeechOrProcAt`!)
    ws.on('pong', () => {
      if (ws !== this.activeWs) return;
      this.lastMessageAt = Date.now();
    });

    ws.on('message', (raw) => {
      if (this.closed || this.isAborted() || ws !== this.activeWs) return;
      this.lastMessageAt = Date.now();
      try {
        const msg = JSON.parse(wsRawDataToUtf8(raw)) as SonioxStreamMessage;
        // Application JSON pong MUST NOT refresh `lastSpeechOrProcAt` so deaf-ASR
        // output-gap stalls are still detected even while keepalive pongs answer.
        if (msg.type === 'pong') return;
        this.captureReconnectMetadata(msg);

        const hasTokens = Array.isArray(msg.tokens) && msg.tokens.length > 0;
        const procAdvanced =
          typeof msg.total_audio_proc_ms === 'number' &&
          Number.isFinite(msg.total_audio_proc_ms) &&
          msg.total_audio_proc_ms > this.lastTotalAudioProcMs;
        if (procAdvanced) {
          this.lastTotalAudioProcMs = msg.total_audio_proc_ms!;
        }
        if (hasTokens || procAdvanced) {
          this.lastSpeechOrProcAt = Date.now();
          this.activeAudioStreamStartedAt = null;
        }
        this.handlers?.onMessage(msg);
      } catch {
        // Ignore non-JSON frame
      }
    });

    ws.on('error', (err) => {
      if (this.closed || ws !== this.activeWs) return;
      this.handlers?.onRuntimeError(
        err instanceof Error ? err.message : 'Soniox Live socket error.'
      );
      try {
        ws.terminate();
      } catch {
        // Ignore terminate race
      }
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.closed || ws !== this.activeWs) return;
      this.closed = true;
      this.clearTimers();
      this.handlers?.onRuntimeClose(
        code,
        reasonBuf ? reasonBuf.toString('utf8') : ''
      );
    });
  }

  private maybeRunPeriodicFreshRotation(now: number): boolean {
    if (this.closed || this.isAborted() || this.recycleInFlight) return false;
    if (now - this.streamOpenedAt >= this.maxSessionMs) {
      this.pendingPeriodicFreshRotation = true;
    }
    if (!this.pendingPeriodicFreshRotation) return false;
    const routerIdle = this.handlers ? this.handlers.isRouterIdle() : true;
    if (!routerIdle) return false;
    if (this.handlers?.isPlaybackOrAgentTextActive?.() === true) return false;
    const lastSilentGap =
      this.lastNonSilentAudioSentAt === 0
        ? Number.POSITIVE_INFINITY
        : now - this.lastNonSilentAudioSentAt;
    const softCapActive =
      now - this.streamOpenedAt >= SONIOX_STT_SOFT_ROTATE_AFTER_MS;
    const requiredQuietMs = Math.max(this.refreshIdleDelayMs, 1_200);
    const quietEnough =
      lastSilentGap >= requiredQuietMs ||
      (softCapActive && lastSilentGap >= SONIOX_STT_SOFT_ROTATE_QUIET_MS);
    if (!quietEnough) return false;
    this.pendingPeriodicFreshRotation = false;
    void this.recycleSocket('periodic-session-refresh', { freshStream: true });
    return true;
  }

  private runKeepaliveTick(): void {
    if (
      this.closed ||
      this.recycleInFlight ||
      this.activeWs.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const now = Date.now();

    // Deaf-ASR output-gap stall detection: active non-silent audio streaming > 12s with
    // zero token or `total_audio_proc_ms` progress (even if `pong` frames keep arriving).
    const isActivelyStreamingAudio =
      this.activeAudioStreamStartedAt !== null &&
      now - this.lastNonSilentAudioSentAt <=
        Math.max(this.pingIntervalMs * 3, 10_000);
    const asrStallTimeoutMs = this.getAsrStallTimeoutMs();
    if (
      isActivelyStreamingAudio &&
      now - this.activeAudioStreamStartedAt! >= asrStallTimeoutMs &&
      now - this.lastSpeechOrProcAt >= asrStallTimeoutMs
    ) {
      console.warn(
        `${this.logPrefix} Deaf ASR stall detected: active audio streamed for ${
          now - this.activeAudioStreamStartedAt!
        }ms with zero token/proc progress (silentProcGapMs=${
          now - this.lastSpeechOrProcAt
        }); recycling Soniox WebSocket.`
      );
      this.handlers?.onHealthEvent({
        code: 'asr_stall',
        severity: 'warn',
        message: 'Speech recognition stalled — reconnecting microphone stream.',
        detail: `silentProcGapMs=${now - this.lastSpeechOrProcAt}`,
      });
      void this.recycleSocket('asr_stall', { freshStream: true });
      return;
    }

    // Processing backlog guard: if Soniox is falling behind live audio (or the client sent
    // more audio duration than wall time), transcripts become stale. Require sustained lag
    // across keepalive ticks to avoid reacting to a one-off burst or network jitter.
    const processingLagMs = this.getCurrentProcessingLagMs();
    if (isActivelyStreamingAudio && processingLagMs >= this.maxProcessingLagMs) {
      this.highProcessingLagTicks += 1;
      if (this.highProcessingLagTicks >= SONIOX_STT_LAG_RECYCLE_TICKS) {
        console.warn(
          `${this.logPrefix} STT processing lag reached ${Math.round(processingLagMs)}ms (limit=${this.maxProcessingLagMs}ms); recycling Soniox WebSocket.`
        );
        this.handlers?.onHealthEvent({
          code: 'asr_stall',
          severity: 'warn',
          message: 'Speech recognition fell behind — reconnecting microphone stream.',
          detail: `sttLagMs=${Math.round(processingLagMs)}`,
        });
        this.highProcessingLagTicks = 0;
        void this.recycleSocket('asr_stall', { freshStream: true });
        return;
      }
    } else {
      this.highProcessingLagTicks = 0;
    }

    if (this.maybeRunPeriodicFreshRotation(now)) {
      return;
    }

    if (now - this.lastMessageAt >= this.staleTimeoutMs) {
      console.warn(
        `${this.logPrefix} Soniox STT socket silent past liveness ceiling; recycling connection.`
      );
      this.terminateActiveSocket();
      return;
    }

    try {
      this.activeWs.send(JSON.stringify({ type: 'ping' }));
    } catch {
      this.terminateActiveSocket();
      return;
    }

    if (!this.closed && !this.isAborted()) {
      this.handlers?.onKeepaliveTick();
    }
  }

  private async recycleSocket(
    reason: 'asr_stall' | 'memory_refresh' | 'periodic-session-refresh',
    recycleOptions?: {
      allowBusyAudio?: boolean;
      requestedAt?: number;
      freshStream?: boolean;
    }
  ): Promise<void> {
    if (this.closed || this.isAborted() || this.recycleInFlight) return;
    this.recycleInFlight = true;
    if (recycleOptions?.freshStream) {
      // Never let an abandoned stream's resume metadata leak into a later recycle.
      this.reconnectToken = undefined;
      this.lastRequest = undefined;
    }
    const oldWs = this.activeWs;
    const nonSilentSeqAtStart = this.nonSilentAudioFrameSeq;
    const lastNonSilentAtStart = this.lastNonSilentAudioSentAt;

    const detachAndCloseOld = (graceful: boolean) => {
      oldWs.removeAllListeners();
      oldWs.on('error', () => {
        // Ignore late errors on retired STT socket
      });
      try {
        if (graceful && oldWs.readyState === WebSocket.OPEN) {
          oldWs.send('');
          oldWs.close(1000, 'Soniox Live config refreshed');
        } else {
          oldWs.terminate();
        }
      } catch {
        // Ignore close/terminate race
      }
    };

    try {
      if (reason === 'asr_stall') {
        this.activeAudioStreamStartedAt = null;
        detachAndCloseOld(false);
        // Flush partial tokens/held turns from `oldWs` BEFORE resetting `pcmRingBuffer`
        // so old stream timestamps extract against `oldWs`'s audio timeline.
        this.handlers?.onBeforeAsrStallSwap();
      }

      const reuseStreamContext = !recycleOptions?.freshStream;
      const nextConn = await openSonioxSttWithFallback({
        apiKey: this.apiKey,
        startConfig: {
          ...this.buildStartConfig(),
          ...(reuseStreamContext && this.reconnectToken
            ? { reconnect_token: this.reconnectToken }
            : {}),
          ...(reuseStreamContext && this.lastRequest !== undefined
            ? { last_request: this.lastRequest }
            : {}),
        },
        isAborted: () => this.closed || this.isAborted(),
        candidateUrls: this.candidateUrls,
        regionPreference: this.regionPreference,
        connectTimeoutMs: this.connectTimeoutMs,
        verifyTimeoutMs: this.verifyTimeoutMs,
        hedgeDelayMs: this.hedgeDelayMs,
        webSocketFactory: this.webSocketFactory,
      });

      const nextErr = nextConn.getPostHandshakeError();
      const nextClose = nextConn.getPostHandshakeClose();
      if (
        this.closed ||
        this.isAborted() ||
        nextErr ||
        nextClose ||
        nextConn.ws.readyState !== WebSocket.OPEN
      ) {
        nextConn.detachEarlyListeners();
        terminateSocketQuietly(nextConn.ws);
        throw (
          nextErr ??
          new Error(
            `Soniox STT replacement socket closed during recycle (code=${
              nextClose?.code ?? 'unknown'
            }).`
          )
        );
      }

      if (reason === 'memory_refresh') {
        const isRouterStillIdle = this.handlers
          ? this.handlers.isRouterIdle()
          : true;
        const speechStartedDuringHandshake =
          this.nonSilentAudioFrameSeq !== nonSilentSeqAtStart ||
          this.lastNonSilentAudioSentAt > lastNonSilentAtStart ||
          (this.lastNonSilentAudioSentAt > 0 &&
            Date.now() - this.lastNonSilentAudioSentAt <
              this.refreshIdleDelayMs);
        if (
          !isRouterStillIdle ||
          (!recycleOptions?.allowBusyAudio && speechStartedDuringHandshake)
        ) {
          nextConn.detachEarlyListeners();
          terminateSocketQuietly(nextConn.ws);
          this.pendingMemoryRefresh = true;
          if (
            this.memoryRefreshRequestedAt === 0 &&
            typeof recycleOptions?.requestedAt === 'number' &&
            recycleOptions.requestedAt > 0
          ) {
            this.memoryRefreshRequestedAt = recycleOptions.requestedAt;
          }
          return;
        }
      }

      if (reason === 'periodic-session-refresh') {
        const speechStartedDuringHandshake =
          this.nonSilentAudioFrameSeq !== nonSilentSeqAtStart ||
          this.lastNonSilentAudioSentAt > lastNonSilentAtStart ||
          (this.lastNonSilentAudioSentAt > 0 &&
            Date.now() - this.lastNonSilentAudioSentAt <
              Math.max(this.refreshIdleDelayMs, 1_200));
        if (speechStartedDuringHandshake) {
          nextConn.detachEarlyListeners();
          terminateSocketQuietly(nextConn.ws);
          this.pendingPeriodicFreshRotation = true;
          return;
        }
      }

      this.handlers?.onBeforeSocketCommit(reason);

      this.activeWs = nextConn.ws;
      this.activeRegion = nextConn.region;
      const now = Date.now();
      this.audioSentBytes = 0;
      this.lastFinalAudioProcMs = 0;
      this.lastTotalAudioProcMs = 0;
      this.lastMessageAt = now;
      this.lastSpeechOrProcAt = now;
      this.activeAudioStreamStartedAt = null;
      this.highProcessingLagTicks = 0;
      this.streamOpenedAt = now;
      this.pendingPeriodicFreshRotation = false;
      // The cached resume metadata was consumed while opening this replacement;
      // the new socket will supply fresh metadata if Soniox sends it.
      this.reconnectToken = undefined;
      this.lastRequest = undefined;

      this.attachSocketListeners(nextConn.ws);
      nextConn.detachEarlyListeners();
      if (reason === 'memory_refresh' || reason === 'periodic-session-refresh') {
        detachAndCloseOld(true);
      }
      if (reason === 'periodic-session-refresh') {
        this.handlers?.onSessionRotated?.();
      }
      for (const earlyMsg of nextConn.earlyMessages) {
        if (this.closed || this.isAborted()) break;
        this.captureReconnectMetadata(earlyMsg);
        this.handlers?.onMessage(earlyMsg);
      }
    } catch (err) {
      if (reason === 'memory_refresh') {
        console.warn(
          `${this.logPrefix} Clean Soniox STT refresh failed; keeping current socket:`,
          err instanceof Error ? err.message : err
        );
      } else if (!this.closed && !this.isAborted()) {
        console.error(
          `${this.logPrefix} Failed to recycle stalled Soniox STT socket:`,
          err instanceof Error ? err.message : err
        );
        this.closed = true;
        this.clearTimers();
        this.handlers?.onRuntimeClose(
          1011,
          err instanceof Error
            ? err.message
            : 'Soniox ASR stall reconnect failed'
        );
      }
    } finally {
      this.recycleInFlight = false;
      if (!this.closed && !this.isAborted() && this.pendingMemoryRefresh) {
        this.scheduleMemoryRefresh();
      }
    }
  }
}
