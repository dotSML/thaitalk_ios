import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import type { LanguageCode } from './shared/types/translator.ts';
import {
  SONIOX_TTS_EU_WS_URL,
  SONIOX_TTS_GLOBAL_WS_URL,
  buildSonioxTtsCancelMessage,
  buildSonioxTtsStreamConfig,
  buildSonioxTtsTextChunk,
  parseSonioxTtsServerMessage,
  type SonioxTtsServerMessage,
  type SonioxTtsStreamConfigPayload,
} from './shared/utils/sonioxFastLiveLogic.ts';
import type { SonioxWebSocketFactory } from './liveBridgeTypes.ts';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import { pcm16BufferToWavBuffer } from './sonioxVoiceCloneClient.ts';

export type SonioxRegion = 'eu' | 'global';

const SONIOX_TTS_CONNECT_TIMEOUT_MS = 4_500;
const SONIOX_TTS_HEDGE_DELAY_MS = 750;
const SONIOX_TTS_PING_INTERVAL_MS = 15_000;
const SONIOX_TTS_STREAM_IDLE_TIMEOUT_MS = 12_000;
export const SONIOX_TTS_STREAM_MAX_TIMEOUT_MS = 30_000;
export const SONIOX_TTS_STREAM_ABSOLUTE_MAX_TIMEOUT_MS = 120_000;
const SONIOX_TTS_MAX_CONCURRENT_STREAMS = 5;
/**
 * Coalesce small streaming 24 kHz 16-bit mono PCM packets into smooth >= 100ms
 * chunks (24000 Hz * 2 bytes * 0.10s = 4800 bytes) with strict 2-byte alignment
 * so tiny network bursts or odd-byte frames never cause client stutter or clicks.
 */
const SONIOX_TTS_MIN_EMIT_PCM_BYTES = 4_800;
const SONIOX_TTS_PCM_COALESCE_MAX_WAIT_MS = 60;
// 60ms first-burst at 24 kHz 16-bit mono (48,000 B/s * 0.060s = 2,880 B).
const SONIOX_TTS_FIRST_EMIT_PCM_BYTES = 2_880;
const SONIOX_TTS_FIRST_COALESCE_MAX_WAIT_MS = 25;
const SONIOX_TTS_RETRY_MAX_ELAPSED_MS = 3_000;
export const SONIOX_TTS_WARM_POOL_IDLE_TTL_MS = 25_000;
const MAX_WARM_SONIOX_TTS_SOCKETS = 1;
const SONIOX_TTS_DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;

interface WarmSonioxTtsSocketEntry {
  key: string;
  wsUrl: string;
  ws: WebSocket;
  nextStreamSeq: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const warmSonioxTtsSockets = new Map<string, WarmSonioxTtsSocketEntry>();

function warmSonioxTtsSocketKey(apiKeyHash: string, wsUrl: string): string {
  return `${apiKeyHash}:${wsUrl}`;
}

function closeWarmSonioxTtsEntry(
  entry: WarmSonioxTtsSocketEntry,
  reason: string
): void {
  if (warmSonioxTtsSockets.get(entry.key) === entry) {
    warmSonioxTtsSockets.delete(entry.key);
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  const ws = entry.ws;
  ws.removeAllListeners();
  ws.on('error', () => {
    // Ignore late errors from discarded warm sockets
  });
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1000, reason);
    } else {
      ws.terminate();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Socket may already be terminated
    }
  }
}

/**
 * Closes and removes every parked warm Soniox TTS socket (deterministic test helper).
 */
export function clearWarmSonioxTtsPoolForTests(): void {
  for (const entry of Array.from(warmSonioxTtsSockets.values())) {
    closeWarmSonioxTtsEntry(entry, 'Soniox TTS warm pool cleared');
  }
  warmSonioxTtsSockets.clear();
}

function parkWarmSonioxTtsSocket(params: {
  apiKeyHash: string;
  wsUrl: string;
  ws: WebSocket;
  nextStreamSeq: number;
  idleTtlMs: number;
}): void {
  for (const existing of Array.from(warmSonioxTtsSockets.values())) {
    closeWarmSonioxTtsEntry(existing, 'Soniox TTS warm socket replaced');
  }
  const key = warmSonioxTtsSocketKey(params.apiKeyHash, params.wsUrl);
  const entry: WarmSonioxTtsSocketEntry = {
    key,
    wsUrl: params.wsUrl,
    ws: params.ws,
    nextStreamSeq: params.nextStreamSeq,
    idleTimer: null,
  };
  const evict = () => {
    if (warmSonioxTtsSockets.get(key) === entry) {
      warmSonioxTtsSockets.delete(key);
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };
  params.ws.removeAllListeners();
  // Parked sockets have no active ping timer; keep close/error/end listeners attached
  // so half-open/dropped sockets are evicted immediately instead of stalling a turn.
  params.ws.on('close', () => {
    evict();
  });
  params.ws.on('end', () => {
    evict();
    terminateSocketQuietly(params.ws);
  });
  params.ws.on('error', () => {
    evict();
    terminateSocketQuietly(params.ws);
  });
  const idleTimer = setTimeout(() => {
    closeWarmSonioxTtsEntry(entry, 'Soniox TTS warm idle expired');
  }, params.idleTtlMs);
  idleTimer.unref?.();
  entry.idleTimer = idleTimer;
  warmSonioxTtsSockets.set(key, entry);
  while (warmSonioxTtsSockets.size > MAX_WARM_SONIOX_TTS_SOCKETS) {
    const oldest = warmSonioxTtsSockets.values().next().value;
    if (!oldest) break;
    closeWarmSonioxTtsEntry(oldest, 'Soniox TTS warm pool capacity');
  }
}

function peekWarmSonioxTtsStreamSeq(
  apiKeyHash: string,
  candidateUrls: readonly string[]
): number {
  let maxSeq = 0;
  for (const wsUrl of candidateUrls) {
    const entry = warmSonioxTtsSockets.get(
      warmSonioxTtsSocketKey(apiKeyHash, wsUrl)
    );
    if (
      entry &&
      entry.ws.readyState === WebSocket.OPEN &&
      entry.nextStreamSeq > maxSeq
    ) {
      maxSeq = entry.nextStreamSeq;
    }
  }
  return maxSeq;
}

function claimWarmSonioxTtsSocket(
  apiKeyHash: string,
  candidateUrls: readonly string[]
): WarmSonioxTtsSocketEntry | null {
  for (const wsUrl of candidateUrls) {
    const key = warmSonioxTtsSocketKey(apiKeyHash, wsUrl);
    const entry = warmSonioxTtsSockets.get(key);
    if (!entry) continue;
    warmSonioxTtsSockets.delete(key);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    const ws = entry.ws;
    if (ws.readyState !== WebSocket.OPEN) {
      terminateSocketQuietly(ws);
      continue;
    }
    ws.removeAllListeners();
    return entry;
  }
  return null;
}

export function terminateSocketQuietly(ws: WebSocket): void {
  ws.removeAllListeners();
  ws.on('error', () => {
    // Ignore errors from discarded/terminated sockets
  });
  try {
    ws.terminate();
  } catch {
    // Socket may already be terminated
  }
}

function sanitizeSonioxTtsConfigPayload(
  config: SonioxTtsStreamConfigPayload
): SonioxTtsStreamConfigPayload {
  const record = { ...(config as unknown as Record<string, unknown>) };
  delete record.api_key;
  delete record.apiKey;
  delete record.Authorization;
  delete record.authorization;
  return record as unknown as SonioxTtsStreamConfigPayload;
}

function defaultTtsWebSocketFactory(
  url: string,
  options: { headers: Record<string, string> }
): WebSocket {
  return new WebSocket(url, options);
}

interface PendingTtsPayload {
  raw: string;
  isConfig?: boolean;
}

export interface SonioxTtsTimestamps {
  streamId?: string;
  characterStartTimesSeconds: number[];
  characterEndTimesSeconds: number[];
}

export interface SonioxTtsStreamResult {
  hadError: boolean;
  receivedAudio: boolean;
  characterStartTimesSeconds?: number[];
  characterEndTimesSeconds?: number[];
}

interface ActiveTtsStream {
  streamId: string;
  turnId: number;
  targetLang: LanguageCode;
  voice: string;
  accumulatedText: string;
  pendingPayloads: PendingTtsPayload[];
  sentConfigOnWire: boolean;
  textEnded: boolean;
  startedAt: number;
  retriedOnFreshSocket: boolean;
  pcmRemainder: Buffer;
  pcmBuffers: Buffer[];
  pcmBufferedBytes: number;
  pcmFlushTimer: ReturnType<typeof setTimeout> | null;
  receivedAudio: boolean;
  settled: boolean;
  cancelled: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
  characterStartTimesSeconds: number[];
  characterEndTimesSeconds: number[];
  onAudio: (audioBase64: string, timestamps?: SonioxTtsTimestamps) => void;
  onDone: (result: SonioxTtsStreamResult) => void;
}

interface OpenedTtsSocket {
  ws: WebSocket;
  wsUrl: string;
  hasTempFailure: () => boolean;
  detachTempListeners: () => void;
}

export interface SonioxTtsWebSocketClientOptions {
  apiKey: string;
  isClosed: () => boolean;
  initialRegion?: SonioxRegion;
  regionPreference?: 'auto' | 'eu' | 'global';
  candidateUrls?: string[];
  webSocketFactory?: SonioxWebSocketFactory;
  connectTimeoutMs?: number;
  hedgeDelayMs?: number;
  pingIntervalMs?: number;
  streamIdleTimeoutMs?: number;
  /** Rolling max-lifetime timeout refresh window (defaults to 30 s; exposed for deterministic tests). */
  streamMaxTimeoutMs?: number;
  /** Hard absolute stream ceiling regardless of refreshes (defaults to 120 s; exposed for deterministic tests). */
  streamAbsoluteMaxTimeoutMs?: number;
  pcmCoalesceMaxWaitMs?: number;
  /** Enables bounded single-slot standby socket reuse (defaults on only for the production factory without candidateUrls). */
  warmPool?: boolean;
  /** Warm socket idle TTL override for deterministic tests (defaults to 25 s). */
  warmPoolIdleTtlMs?: number;
  /** Optional zero-PII counter hook fired when a replacement TTS socket is opened. */
  onReconnect?: () => void;
  streamIdPrefix?: string;
  logPrefix?: string;
}

/**
 * Persistent multiplexed WebSocket client for Soniox `tts-rt-v2` (`pcm_s16le`, 24 kHz):
 * - EU/Global 750ms Happy Eyeballs hedging with safe error-listener handoff.
 * - 15s `ws.ping()` + `pong` liveness tracking (`missedPongs >= 2` detaches stale socket).
 * - Strict 2-byte PCM16 alignment (`pcmRemainder`) + 100ms (`4,800 B`) / 60ms coalescing.
 * - 1-shot transparent reconnect & buffered-text replay if an idle socket drops with zero audio.
 * - Max-5 concurrent stream guard, accurate `sentConfigOnWire` cancel framing, `textEnd` on
 *   `startStream`, and honest `receivedAudio` / `terminated` error reporting for HTTP TTS fallback.
 */
export class SonioxTtsWebSocketClient {
  private readonly apiKey: string;
  private readonly isClosed: () => boolean;
  private readonly regionPreference: 'auto' | 'eu' | 'global';
  private readonly overrideCandidateUrls?: string[];
  private readonly webSocketFactory: SonioxWebSocketFactory;
  private readonly connectTimeoutMs: number;
  private readonly hedgeDelayMs: number;
  private readonly pingIntervalMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly streamMaxTimeoutMs: number;
  private readonly streamAbsoluteMaxTimeoutMs: number;
  private pcmCoalesceMaxWaitMs: number;
  private readonly streamIdPrefix: string;
  private readonly logPrefix: string;
  private readonly apiKeyHash: string;
  private readonly warmPoolEnabled: boolean;
  private readonly warmPoolIdleTtlMs: number;
  private readonly onReconnect?: () => void;
  private hasOpenedSocket = false;

  private ws: WebSocket | null = null;
  private currentWsUrl: string | null = null;
  private connectingPromise: Promise<WebSocket | null> | null = null;
  private connectAbortController: AbortController | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private missedPongs = 0;
  private preferredEndpointIdx = 0;
  private streamSeq = 0;
  private closed = false;
  private socketDirty = false;
  private socketDirtyReason: string | null = null;
  private socketOpenedAt = 0;
  private readonly streamsById = new Map<string, ActiveTtsStream>();
  private readonly streamIdByTurn = new Map<number, string>();

  constructor(options: SonioxTtsWebSocketClientOptions) {
    this.apiKey = options.apiKey;
    this.isClosed = options.isClosed;
    this.regionPreference = options.regionPreference ?? 'auto';
    this.overrideCandidateUrls = options.candidateUrls;
    this.webSocketFactory =
      options.webSocketFactory ?? defaultTtsWebSocketFactory;
    this.apiKeyHash = crypto
      .createHash('sha256')
      .update(options.apiKey, 'utf8')
      .digest('hex');
    this.warmPoolEnabled =
      options.warmPool === true
        ? true
        : options.warmPool === false
          ? false
          : options.webSocketFactory == null && options.candidateUrls == null;
    this.warmPoolIdleTtlMs =
      typeof options.warmPoolIdleTtlMs === 'number' &&
      Number.isFinite(options.warmPoolIdleTtlMs) &&
      options.warmPoolIdleTtlMs > 0
        ? Math.round(options.warmPoolIdleTtlMs)
        : SONIOX_TTS_WARM_POOL_IDLE_TTL_MS;
    this.onReconnect = options.onReconnect;
    const regionEnvGlobal =
      options.initialRegion === undefined &&
      process.env.SONIOX_REGION?.trim().toLowerCase() === 'global';
    this.preferredEndpointIdx =
      this.regionPreference === 'global' ||
      (this.regionPreference !== 'eu' &&
        (options.initialRegion === 'global' || regionEnvGlobal))
        ? 1
        : 0;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? SONIOX_TTS_CONNECT_TIMEOUT_MS;
    this.hedgeDelayMs = options.hedgeDelayMs ?? SONIOX_TTS_HEDGE_DELAY_MS;
    this.pingIntervalMs =
      options.pingIntervalMs ?? SONIOX_TTS_PING_INTERVAL_MS;
    this.streamIdleTimeoutMs =
      options.streamIdleTimeoutMs ?? SONIOX_TTS_STREAM_IDLE_TIMEOUT_MS;
    this.streamMaxTimeoutMs =
      typeof options.streamMaxTimeoutMs === 'number' &&
      Number.isFinite(options.streamMaxTimeoutMs) &&
      options.streamMaxTimeoutMs > 0
        ? Math.round(options.streamMaxTimeoutMs)
        : SONIOX_TTS_STREAM_MAX_TIMEOUT_MS;
    this.streamAbsoluteMaxTimeoutMs =
      typeof options.streamAbsoluteMaxTimeoutMs === 'number' &&
      Number.isFinite(options.streamAbsoluteMaxTimeoutMs) &&
      options.streamAbsoluteMaxTimeoutMs > 0
        ? Math.max(
            this.streamMaxTimeoutMs,
            Math.round(options.streamAbsoluteMaxTimeoutMs)
          )
        : Math.max(
            this.streamMaxTimeoutMs,
            SONIOX_TTS_STREAM_ABSOLUTE_MAX_TIMEOUT_MS
          );
    this.pcmCoalesceMaxWaitMs =
      options.pcmCoalesceMaxWaitMs ?? SONIOX_TTS_PCM_COALESCE_MAX_WAIT_MS;
    this.streamIdPrefix = options.streamIdPrefix ?? 'fast';
    this.logPrefix = options.logPrefix ?? '[SonioxFastLive]';
    if (this.warmPoolEnabled) {
      this.streamSeq = peekWarmSonioxTtsStreamSeq(
        this.apiKeyHash,
        this.resolveCandidateUrls()
      );
    }
  }

  setPcmCoalesceMaxWaitMs(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
      this.pcmCoalesceMaxWaitMs = Math.round(ms);
    }
  }

  prewarm(): void {
    if (this.closed || this.isClosed()) return;
    void this.ensureConnected().catch(() => {
      // Prewarm failure is handled lazily when a turn starts
    });
  }

  private markSocketDirty(reason: string): void {
    if (this.socketDirty) {
      this.socketDirtyReason ??= reason;
      return;
    }
    this.socketDirty = true;
    this.socketDirtyReason = reason;
    console.warn(
      `${this.logPrefix} TTS socket marked dirty (${reason}); recycling when idle.`
    );
  }

  private openSingleSocket(
    wsUrl: string,
    abortSignal: AbortSignal
  ): Promise<OpenedTtsSocket> {
    return new Promise((resolve, reject) => {
      if (abortSignal.aborted || this.closed || this.isClosed()) {
        reject(new Error('Soniox TTS connection aborted.'));
        return;
      }

      let settled = false;
      const ws = this.webSocketFactory(wsUrl, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });

      const cleanupHandshake = () => {
        clearTimeout(timer);
        abortSignal.removeEventListener('abort', onAbort);
        ws.removeListener('open', onOpen);
        ws.removeListener('error', onError);
        ws.removeListener('close', onClose);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupHandshake();
        terminateSocketQuietly(ws);
        reject(err);
      };

      const onAbort = () =>
        fail(
          new Error(
            this.closed || this.isClosed()
              ? 'Session closed while opening Soniox TTS.'
              : 'Soniox TTS connection aborted.'
          )
        );
      const timer = setTimeout(
        () => fail(new Error(`Soniox TTS connection timed out (${wsUrl}).`)),
        this.connectTimeoutMs
      );

      const onOpen = () => {
        if (settled) return;
        settled = true;
        if (abortSignal.aborted || this.closed || this.isClosed()) {
          cleanupHandshake();
          terminateSocketQuietly(ws);
          reject(new Error('Session closed while opening Soniox TTS.'));
          return;
        }
        // Bind temporary error/close guards BEFORE detaching handshake listeners so
        // there is zero microtask window with no 'error' listener on `ws`.
        let tempFailed = false;
        const onTempError = () => {
          tempFailed = true;
        };
        const onTempClose = () => {
          tempFailed = true;
        };
        ws.on('error', onTempError);
        ws.on('close', onTempClose);
        cleanupHandshake();

        resolve({
          ws,
          wsUrl,
          hasTempFailure: () => tempFailed,
          detachTempListeners: () => {
            ws.removeListener('error', onTempError);
            ws.removeListener('close', onTempClose);
          },
        });
      };

      const onError = (err: Error) => fail(err);
      const onClose = (code: number) =>
        fail(new Error(`Soniox TTS closed during handshake (code ${code}).`));

      abortSignal.addEventListener('abort', onAbort, { once: true });
      ws.on('open', onOpen);
      ws.on('error', onError);
      ws.on('close', onClose);
    });
  }

  private resolveCandidateUrls(): string[] {
    if (this.overrideCandidateUrls && this.overrideCandidateUrls.length > 0) {
      return this.overrideCandidateUrls.filter(Boolean);
    }
    if (this.regionPreference === 'eu') return [SONIOX_TTS_EU_WS_URL];
    if (this.regionPreference === 'global') return [SONIOX_TTS_GLOBAL_WS_URL];
    const envRegion = process.env.SONIOX_REGION?.trim().toLowerCase();
    // Respect explicit SONIOX_REGION without hedging to the mismatched region.
    if (envRegion === 'global') return [SONIOX_TTS_GLOBAL_WS_URL];
    if (envRegion === 'eu') return [SONIOX_TTS_EU_WS_URL];
    return this.preferredEndpointIdx === 1
      ? [SONIOX_TTS_GLOBAL_WS_URL, SONIOX_TTS_EU_WS_URL]
      : [SONIOX_TTS_EU_WS_URL, SONIOX_TTS_GLOBAL_WS_URL];
  }

  private openHedgedSocket(): Promise<OpenedTtsSocket | null> {
    if (this.closed || this.isClosed()) return Promise.resolve(null);
    const candidates = this.resolveCandidateUrls();

    if (candidates.length === 0) return Promise.resolve(null);
    if (candidates.length === 1) {
      const ac = new AbortController();
      this.connectAbortController = ac;
      return this.openSingleSocket(candidates[0]!, ac.signal)
        .catch((err) => {
          console.warn(
            `${this.logPrefix} TTS WebSocket unavailable:`,
            err instanceof Error ? err.message : err
          );
          return null;
        })
        .finally(() => {
          if (this.connectAbortController === ac) {
            this.connectAbortController = null;
          }
        });
    }

    return new Promise<OpenedTtsSocket | null>((resolve) => {
      const connectAbort = new AbortController();
      this.connectAbortController = connectAbort;
      const controllers = candidates.map(() => new AbortController());
      let winner: OpenedTtsSocket | null = null;
      let startedCount = 0;
      let finishedCount = 0;
      let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;

      const clearHedge = () => {
        if (hedgeTimer) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
      };

      const finish = (opened: OpenedTtsSocket | null, winnerIdx = -1) => {
        if (settled) return;
        settled = true;
        clearHedge();
        connectAbort.signal.removeEventListener('abort', onClientAbort);
        if (this.connectAbortController === connectAbort) {
          this.connectAbortController = null;
        }
        for (let i = 0; i < controllers.length; i++) {
          if (i !== winnerIdx) {
            controllers[i]?.abort();
          }
        }
        if (opened && !this.overrideCandidateUrls) {
          this.preferredEndpointIdx =
            opened.wsUrl === SONIOX_TTS_GLOBAL_WS_URL ? 1 : 0;
        }
        resolve(opened);
      };

      const onClientAbort = () => {
        finish(null);
      };

      const launch = (idx: number) => {
        if (settled || winner || idx >= candidates.length) return;
        if (this.closed || this.isClosed()) {
          finish(null);
          return;
        }
        const wsUrl = candidates[idx];
        const ac = controllers[idx];
        if (!wsUrl || !ac) return;
        startedCount += 1;

        this.openSingleSocket(wsUrl, ac.signal).then(
          (opened) => {
            if (settled || winner) {
              opened.detachTempListeners();
              terminateSocketQuietly(opened.ws);
              return;
            }
            if (this.closed || this.isClosed()) {
              opened.detachTempListeners();
              terminateSocketQuietly(opened.ws);
              finish(null);
              return;
            }
            winner = opened;
            finish(opened, idx);
          },
          (err) => {
            if (settled) return;
            finishedCount += 1;
            const msg = err instanceof Error ? err.message : String(err);
            if (winner) return;
            if (this.closed || this.isClosed()) {
              finish(null);
              return;
            }
            // Always fail over immediately even on HTTP 401/403 (Soniox keys are region-scoped).
            if (startedCount < candidates.length) {
              console.warn(
                `${this.logPrefix} TTS endpoint ${wsUrl} failed (${msg}); trying backup region.`
              );
              clearHedge();
              launch(startedCount);
              return;
            }
            if (finishedCount >= candidates.length) {
              console.warn(`${this.logPrefix} TTS WebSocket unavailable:`, msg);
              finish(null);
            }
          }
        );
      };

      connectAbort.signal.addEventListener('abort', onClientAbort, {
        once: true,
      });
      launch(0);
      if (settled) return;
      hedgeTimer = setTimeout(() => {
        hedgeTimer = null;
        if (settled) return;
        if (this.closed || this.isClosed()) {
          finish(null);
          return;
        }
        if (!winner && startedCount < candidates.length) {
          launch(startedCount);
        }
      }, this.hedgeDelayMs);
    });
  }

  private async ensureConnected(): Promise<WebSocket | null> {
    if (this.closed || this.isClosed()) return null;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    const claimedWs = this.tryAttachWarmSocket();
    if (claimedWs) return claimedWs;

    const currentConnect = this.openHedgedSocket()
      .then((opened) => {
        if (this.connectingPromise === currentConnect) {
          this.connectingPromise = null;
        }
        if (!opened) return null;
        if (
          this.closed ||
          this.isClosed() ||
          opened.hasTempFailure() ||
          opened.ws.readyState !== WebSocket.OPEN
        ) {
          opened.detachTempListeners();
          terminateSocketQuietly(opened.ws);
          return null;
        }
        if (this.hasOpenedSocket) {
          this.onReconnect?.();
        }
        this.hasOpenedSocket = true;
        this.attachSocket(opened);
        return opened.ws;
      })
      .finally(() => {
        if (this.connectingPromise === currentConnect) {
          this.connectingPromise = null;
        }
      });

    this.connectingPromise = currentConnect;
    return currentConnect;
  }

  private tryAttachWarmSocket(): WebSocket | null {
    if (!this.warmPoolEnabled || this.closed || this.isClosed()) return null;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws;
    const claimed = claimWarmSonioxTtsSocket(
      this.apiKeyHash,
      this.resolveCandidateUrls()
    );
    if (!claimed) return null;
    if (this.closed || this.isClosed()) {
      terminateSocketQuietly(claimed.ws);
      return null;
    }
    this.streamSeq = Math.max(this.streamSeq, claimed.nextStreamSeq);
    this.hasOpenedSocket = true;
    this.attachSocket({
      ws: claimed.ws,
      wsUrl: claimed.wsUrl,
      hasTempFailure: () => false,
      detachTempListeners: () => {},
    });
    return claimed.ws;
  }

  private attachSocket(opened: OpenedTtsSocket): void {
    this.detachSocket();
    const sock = opened.ws;
    this.ws = sock;
    this.currentWsUrl = opened.wsUrl;
    this.missedPongs = 0;
    this.socketDirty = false;
    this.socketDirtyReason = null;
    this.socketOpenedAt = Date.now();

    sock.on('pong', () => {
      if (this.ws === sock) {
        this.missedPongs = 0;
      }
    });

    sock.on('message', (raw) => {
      if (this.ws === sock) {
        this.missedPongs = 0;
      }
      const text = wsRawDataToUtf8(raw);
      const msg = parseSonioxTtsServerMessage(text);
      if (!msg) return;

      if (!msg.streamId) {
        this.handleConnectionLevelTtsMessage(msg, sock);
        return;
      }

      const stream = this.streamsById.get(msg.streamId);
      if (!stream) return;

      if (this.handleActiveStreamErrorMessage(msg, stream)) {
        return;
      }

      this.handleActiveStreamAudioAndEnd(msg, stream);
    });

    sock.on('error', (err) => {
      console.warn(
        `${this.logPrefix} TTS socket error:`,
        err instanceof Error ? err.message : err
      );
      if (this.ws === sock) {
        this.markSocketDirty('socket_error');
        this.detachSocket();
        this.handleUnexpectedSocketDrop();
      }
    });

    sock.on('close', () => {
      if (this.ws === sock) {
        this.markSocketDirty('socket_close');
        this.detachSocket();
        this.handleUnexpectedSocketDrop();
      }
    });

    // Runtime listeners are bound -> safe to remove temporary handshake guards.
    opened.detachTempListeners();

    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws !== sock || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (this.missedPongs >= 2) {
        console.warn(
          `${this.logPrefix} TTS socket missed consecutive pongs; detaching stale socket.`
        );
        this.markSocketDirty('missed_pongs');
        this.detachSocket();
        this.handleUnexpectedSocketDrop();
        return;
      }
      this.missedPongs += 1;
      try {
        this.ws.ping();
      } catch {
        this.markSocketDirty('ping_send_failed');
        this.detachSocket();
        this.handleUnexpectedSocketDrop();
      }
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();

    // Flush any streams queued while the TTS socket was opening (or reconnecting)
    for (const stream of Array.from(this.streamsById.values())) {
      this.flushStreamQueue(stream);
    }
  }

  private handleConnectionLevelTtsMessage(
    msg: SonioxTtsServerMessage,
    sock: WebSocket
  ): void {
    if (msg.errorMessage || typeof msg.errorCode === 'number') {
      console.warn(
        `${this.logPrefix} TTS connection error:`,
        msg.errorType ?? msg.errorCode,
        msg.errorMessage ?? ''
      );
      this.markSocketDirty('connection_error');
      if (this.ws === sock) {
        this.detachSocket();
      }
      this.failAllActiveStreams();
    }
  }

  private handleActiveStreamErrorMessage(
    msg: SonioxTtsServerMessage,
    stream: ActiveTtsStream
  ): boolean {
    if (!msg.errorMessage && typeof msg.errorCode !== 'number') {
      return false;
    }
    const isRequestTimeout =
      msg.errorType === 'request_timeout' || msg.errorCode === 408;
    if (
      isRequestTimeout &&
      !stream.receivedAudio &&
      !stream.retriedOnFreshSocket &&
      !stream.cancelled &&
      stream.textEnded &&
      stream.accumulatedText.trim().length > 0
    ) {
      console.warn(
        `${this.logPrefix} TTS stream ${stream.streamId} request_timeout with zero audio; retrying once on a fresh stream.`
      );
      this.retryStreamOnFreshSocket(stream);
      return true;
    }
    console.warn(
      `${this.logPrefix} TTS stream ${msg.streamId} error:`,
      msg.errorType ?? msg.errorCode,
      msg.errorMessage ?? ''
    );
    this.markSocketDirty('stream_error');
    this.settleStream(stream, true, 'stream_error');
    return true;
  }

  private handleActiveStreamAudioAndEnd(
    msg: SonioxTtsServerMessage,
    stream: ActiveTtsStream
  ): void {
    if (msg.characterStartTimesSeconds) {
      stream.characterStartTimesSeconds.push(...msg.characterStartTimesSeconds);
    }
    if (msg.characterEndTimesSeconds) {
      stream.characterEndTimesSeconds.push(...msg.characterEndTimesSeconds);
    }

    if (msg.audio && !stream.cancelled && !stream.settled) {
      this.resetIdleTimer(stream);
      this.pushPcmChunk(stream, msg.audio);
    }

    if (msg.audioEnd || msg.terminated) {
      this.flushPcmChunks(stream, true);
      const hadError = Boolean(
        msg.terminated && !msg.audioEnd && !stream.cancelled
      );
      this.settleStream(stream, hadError);
    }
  }

  private clearSocketState(): WebSocket | null {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.missedPongs = 0;
    const prev = this.ws;
    this.ws = null;
    this.currentWsUrl = null;
    this.socketOpenedAt = 0;
    return prev;
  }

  private detachSocket(graceful = false): void {
    const prev = this.clearSocketState();
    if (prev) {
      if (graceful && prev.readyState === WebSocket.OPEN) {
        prev.removeAllListeners();
        prev.on('error', () => {
          // Ignore late errors during bounded graceful close
        });
        try {
          // Cancel frames were queued synchronously above; send the WS close
          // handshake after them instead of tearing the socket down abruptly.
          prev.close(1000, 'Soniox TTS client closed');
        } catch {
          terminateSocketQuietly(prev);
        }
      } else {
        terminateSocketQuietly(prev);
      }
    }
  }

  private buildReplayPayloads(stream: ActiveTtsStream): PendingTtsPayload[] {
    const freshStreamId = stream.streamId;
    return [
      {
        isConfig: true,
        raw: JSON.stringify(
          sanitizeSonioxTtsConfigPayload(
            buildSonioxTtsStreamConfig({
              streamId: freshStreamId,
              targetLang: stream.targetLang,
              voice: stream.voice,
            })
          )
        ),
      },
      {
        raw: JSON.stringify(
          buildSonioxTtsTextChunk({
            streamId: freshStreamId,
            text: stream.accumulatedText,
            textEnd: stream.textEnded,
          })
        ),
      },
    ];
  }

  private reissueStreamForRetry(
    stream: ActiveTtsStream,
    refreshStartedAt = false
  ): void {
    stream.retriedOnFreshSocket = true;
    stream.sentConfigOnWire = false;
    stream.receivedAudio = false;
    stream.characterStartTimesSeconds = [];
    stream.characterEndTimesSeconds = [];
    if (refreshStartedAt) {
      stream.startedAt = Date.now();
    }
    this.clearPcmBuffers(stream);
    this.streamsById.delete(stream.streamId);
    const freshStreamId = `${this.streamIdPrefix}-t${stream.turnId}-${++this.streamSeq}`;
    stream.streamId = freshStreamId;
    this.streamsById.set(freshStreamId, stream);
    this.streamIdByTurn.set(stream.turnId, freshStreamId);
    stream.pendingPayloads = this.buildReplayPayloads(stream);
    this.resetIdleTimer(stream);
  }

  private retryStreamOnFreshSocket(stream: ActiveTtsStream): void {
    this.reissueStreamForRetry(stream, true);
    this.refreshMaxTimer(stream);
    this.markSocketDirty('request_timeout_retry');

    const otherActiveStreams = Array.from(this.streamsById.values()).filter(
      (candidate) =>
        candidate !== stream && !candidate.settled && !candidate.cancelled
    );
    const nowMs = Date.now();
    const replayStreams: ActiveTtsStream[] = [stream];
    for (const other of otherActiveStreams) {
      const canReplayOnce =
        !other.receivedAudio &&
        !other.retriedOnFreshSocket &&
        nowMs - other.startedAt <= SONIOX_TTS_RETRY_MAX_ELAPSED_MS &&
        other.accumulatedText.length > 0;
      if (canReplayOnce) {
        this.reissueStreamForRetry(other);
        this.refreshMaxTimer(other);
        replayStreams.push(other);
      } else {
        this.settleStream(other, true, 'socket_detached_for_retry');
      }
    }

    // Break any in-flight connection attempt and fully close the dirty socket
    // so ensureConnected() opens a genuinely fresh WebSocket, not the same one.
    this.connectAbortController?.abort();
    this.connectAbortController = null;
    this.connectingPromise = null;
    this.detachSocket();

    void this.ensureConnected().then((sock) => {
      if (!sock) {
        for (const candidate of replayStreams) {
          if (!candidate.settled && !candidate.cancelled) {
            this.settleStream(candidate, true, 'reconnect_failed');
          }
        }
        return;
      }
      for (const candidate of replayStreams) {
        if (!candidate.settled && !candidate.cancelled) {
          this.flushStreamQueue(candidate);
        }
      }
    });
  }

  private handleUnexpectedSocketDrop(): void {
    if (this.closed || this.isClosed()) {
      this.failAllActiveStreams();
      return;
    }

    const nowMs = Date.now();
    const retryStreams: ActiveTtsStream[] = [];
    for (const stream of Array.from(this.streamsById.values())) {
      if (stream.settled || stream.cancelled) continue;
      const canReplayOnce =
        !stream.receivedAudio &&
        !stream.retriedOnFreshSocket &&
        nowMs - stream.startedAt <= SONIOX_TTS_RETRY_MAX_ELAPSED_MS &&
        stream.accumulatedText.length > 0;
      if (canReplayOnce) {
        this.reissueStreamForRetry(stream);
        retryStreams.push(stream);
      } else {
        this.settleStream(stream, true);
      }
    }

    if (retryStreams.length === 0) return;

    void this.ensureConnected().then((sock) => {
      if (sock) return;
      for (const stream of retryStreams) {
        if (!stream.settled && !stream.cancelled) {
          this.settleStream(stream, true);
        }
      }
    });
  }

  private clearPcmBuffers(stream: ActiveTtsStream): void {
    if (stream.pcmFlushTimer) {
      clearTimeout(stream.pcmFlushTimer);
      stream.pcmFlushTimer = null;
    }
    stream.pcmBuffers.length = 0;
    stream.pcmBufferedBytes = 0;
    stream.pcmRemainder = Buffer.alloc(0);
  }

  private clearStreamTimers(stream: ActiveTtsStream): void {
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    if (stream.maxTimer) {
      clearTimeout(stream.maxTimer);
      stream.maxTimer = null;
    }
    if (stream.pcmFlushTimer) {
      clearTimeout(stream.pcmFlushTimer);
      stream.pcmFlushTimer = null;
    }
  }

  private resetIdleTimer(stream: ActiveTtsStream): void {
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer);
    }
    stream.idleTimer = setTimeout(() => {
      if (!stream.settled) {
        console.warn(
          `${this.logPrefix} TTS stream ${stream.streamId} timed out waiting for audio.`
        );
        this.sendCancelFrame(stream);
        this.settleStream(stream, true, 'stream_idle_timeout');
      }
    }, this.streamIdleTimeoutMs);
  }

  /**
   * Refreshes a stream's rolling max-lifetime timer on start / appendText / finishText
   * so an actively progressing multi-clause simultaneous monologue never hits a static
   * 30 s kill timer, while bounding every extension to the 120 s absolute ceiling.
   */
  private refreshMaxTimer(stream: ActiveTtsStream): void {
    if (stream.maxTimer) {
      clearTimeout(stream.maxTimer);
      stream.maxTimer = null;
    }
    const elapsedMs = Math.max(0, Date.now() - stream.startedAt);
    const remainingAbsoluteMs =
      this.streamAbsoluteMaxTimeoutMs - elapsedMs;
    const delayMs = Math.max(
      0,
      Math.min(this.streamMaxTimeoutMs, remainingAbsoluteMs)
    );
    stream.maxTimer = setTimeout(() => {
      stream.maxTimer = null;
      if (!stream.settled) {
        this.sendCancelFrame(stream);
        this.settleStream(stream, true, 'stream_max_timeout');
      }
    }, delayMs);
  }

  private pushPcmChunk(stream: ActiveTtsStream, audioBase64: string): void {
    const raw = Buffer.from(audioBase64, 'base64');
    if (raw.length === 0) return;

    const combined =
      stream.pcmRemainder.length > 0
        ? Buffer.concat([stream.pcmRemainder, raw])
        : raw;
    const evenLen = combined.length & ~1;
    stream.pcmRemainder =
      evenLen < combined.length ? combined.subarray(evenLen) : Buffer.alloc(0);

    if (evenLen <= 0) return;
    const aligned =
      evenLen === combined.length ? combined : combined.subarray(0, evenLen);
    stream.pcmBuffers.push(aligned);
    stream.pcmBufferedBytes += aligned.length;

    if (!stream.receivedAudio) {
      if (stream.pcmBufferedBytes >= SONIOX_TTS_FIRST_EMIT_PCM_BYTES) {
        this.flushPcmChunks(stream, true);
      } else if (!stream.pcmFlushTimer) {
        this.schedulePcmFlush(
          stream,
          Math.min(
            this.pcmCoalesceMaxWaitMs,
            SONIOX_TTS_FIRST_COALESCE_MAX_WAIT_MS
          )
        );
      }
      return;
    }

    if (stream.pcmBufferedBytes >= SONIOX_TTS_MIN_EMIT_PCM_BYTES) {
      this.flushPcmChunks(stream, false);
    } else if (!stream.pcmFlushTimer) {
      this.schedulePcmFlush(stream, this.pcmCoalesceMaxWaitMs);
    }
  }

  private schedulePcmFlush(stream: ActiveTtsStream, delayMs: number): void {
    stream.pcmFlushTimer = setTimeout(() => {
      stream.pcmFlushTimer = null;
      this.flushPcmChunks(stream, true);
    }, delayMs);
  }

  private flushPcmChunks(stream: ActiveTtsStream, force: boolean): void {
    if (stream.pcmFlushTimer) {
      clearTimeout(stream.pcmFlushTimer);
      stream.pcmFlushTimer = null;
    }
    if (stream.cancelled || stream.settled) return;
    if (stream.pcmBufferedBytes === 0) return;
    if (!force && stream.pcmBufferedBytes < SONIOX_TTS_MIN_EMIT_PCM_BYTES) {
      return;
    }

    const merged =
      stream.pcmBuffers.length === 1
        ? stream.pcmBuffers[0]!
        : Buffer.concat(stream.pcmBuffers, stream.pcmBufferedBytes);
    stream.pcmBuffers.length = 0;
    stream.pcmBufferedBytes = 0;
    if (merged.length >= 2) {
      // Only mark receivedAudio AFTER aligned PCM bytes are actually emitted
      stream.receivedAudio = true;
      stream.onAudio(
        merged.toString('base64'),
        stream.characterStartTimesSeconds.length > 0 ||
          stream.characterEndTimesSeconds.length > 0
          ? {
              streamId: stream.streamId,
              characterStartTimesSeconds: [
                ...stream.characterStartTimesSeconds,
              ],
              characterEndTimesSeconds: [...stream.characterEndTimesSeconds],
            }
          : undefined
      );
    }
  }

  private settleStream(
    stream: ActiveTtsStream,
    hadError: boolean,
    dirtyReason = 'stream_error'
  ): void {
    if (stream.settled) return;
    stream.settled = true;
    if (hadError) {
      this.markSocketDirty(dirtyReason);
    }
    this.clearPcmBuffers(stream);
    this.clearStreamTimers(stream);
    this.streamsById.delete(stream.streamId);
    if (this.streamIdByTurn.get(stream.turnId) === stream.streamId) {
      this.streamIdByTurn.delete(stream.turnId);
    }
    stream.onDone({
      hadError,
      receivedAudio: stream.receivedAudio,
      ...(stream.characterStartTimesSeconds.length > 0
        ? {
            characterStartTimesSeconds: [
              ...stream.characterStartTimesSeconds,
            ],
          }
        : {}),
      ...(stream.characterEndTimesSeconds.length > 0
        ? {
            characterEndTimesSeconds: [
              ...stream.characterEndTimesSeconds,
            ],
          }
        : {}),
    });
    if (
      !this.closed &&
      !this.isClosed() &&
      this.streamsById.size === 0 &&
      this.socketDirty
    ) {
      this.recycleIfIdleAndDirtyOrAged();
    }
  }

  /**
   * Self-heals an idle `tts-rt-v2` WebSocket that was dirtied by cancelled/errored
   * streams or has aged past `maxAgeMs`: detaches it cleanly and re-prewarms a
   * spotless replacement so the next turn never pays cold-start or stale-socket cost.
   */
  recycleIfIdleAndDirtyOrAged(maxAgeMs = SONIOX_TTS_DEFAULT_MAX_AGE_MS): boolean {
    if (this.closed || this.isClosed() || this.streamsById.size > 0) {
      return false;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const aged =
      this.socketOpenedAt > 0 &&
      Date.now() - this.socketOpenedAt >= maxAgeMs;
    if (!this.socketDirty && !aged) return false;
    const recycleReason = aged
      ? 'socket_aged'
      : this.socketDirtyReason ?? 'socket_dirty';
    console.warn(
      `${this.logPrefix} Recycling TTS socket (${recycleReason}).`
    );
    this.detachSocket(true);
    this.socketDirty = false;
    this.socketDirtyReason = null;
    if (!this.closed && !this.isClosed()) {
      this.prewarm();
    }
    return true;
  }

  private failAllActiveStreams(): void {
    for (const stream of Array.from(this.streamsById.values())) {
      this.settleStream(stream, true, this.socketDirtyReason ?? 'stream_error');
    }
  }

  private sendRaw(payload: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  private sendCancelFrame(stream: ActiveTtsStream): boolean {
    if (!stream.sentConfigOnWire) return true;
    return this.sendRaw(JSON.stringify(buildSonioxTtsCancelMessage(stream.streamId)));
  }

  private flushStreamQueue(stream: ActiveTtsStream): void {
    if (stream.settled || stream.cancelled) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (stream.pendingPayloads.length > 0) {
      const next = stream.pendingPayloads[0];
      if (!next) break;
      if (!this.sendRaw(next.raw)) {
        this.markSocketDirty('socket_send_failed');
        return;
      }
      if (next.isConfig) {
        stream.sentConfigOnWire = true;
      }
      stream.pendingPayloads.shift();
    }
  }

  startStream(params: {
    turnId: number;
    targetLang: LanguageCode;
    voice: string;
    initialText: string;
    textEnd?: boolean;
    onAudio: (
      audioBase64: string,
      timestamps?: SonioxTtsTimestamps
    ) => void;
    onDone: (result: SonioxTtsStreamResult) => void;
  }): void {
    const refuseStart = (): void => {
      // Defer refusal so callers finish startStream() setup (and never arm
      // timers/clause seals for a stream that was refused) before onDone runs.
      queueMicrotask(() => {
        params.onDone({ hadError: true, receivedAudio: false });
      });
    };
    if (this.closed || this.isClosed()) {
      refuseStart();
      return;
    }
    if (this.streamIdByTurn.has(params.turnId)) {
      this.cancelTurn(params.turnId);
    }
    // Soniox tts-rt-v2 multiplexes at most 5 concurrent streams per WebSocket
    if (this.streamsById.size >= SONIOX_TTS_MAX_CONCURRENT_STREAMS) {
      console.warn(
        `${this.logPrefix} TTS max concurrent streams (${SONIOX_TTS_MAX_CONCURRENT_STREAMS}) reached; deferring turn ${params.turnId} to fallback TTS.`
      );
      refuseStart();
      return;
    }
    if (!this.connectingPromise) {
      this.tryAttachWarmSocket();
    }

    const streamId = `${this.streamIdPrefix}-t${params.turnId}-${++this.streamSeq}`;
    const endImmediately = Boolean(params.textEnd);
    const configFrame = JSON.stringify(
      sanitizeSonioxTtsConfigPayload(
        buildSonioxTtsStreamConfig({
          streamId,
          targetLang: params.targetLang,
          voice: params.voice,
        })
      )
    );
    const initialTextFrame = JSON.stringify(
      buildSonioxTtsTextChunk({
        streamId,
        text: params.initialText,
        textEnd: endImmediately,
      })
    );

    const stream: ActiveTtsStream = {
      streamId,
      turnId: params.turnId,
      targetLang: params.targetLang,
      voice: params.voice,
      accumulatedText: params.initialText,
      pendingPayloads: [
        { isConfig: true, raw: configFrame },
        { raw: initialTextFrame },
      ],
      sentConfigOnWire: false,
      textEnded: endImmediately,
      startedAt: Date.now(),
      retriedOnFreshSocket: false,
      pcmRemainder: Buffer.alloc(0),
      pcmBuffers: [],
      pcmBufferedBytes: 0,
      pcmFlushTimer: null,
      receivedAudio: false,
      settled: false,
      cancelled: false,
      idleTimer: null,
      maxTimer: null,
      characterStartTimesSeconds: [],
      characterEndTimesSeconds: [],
      onAudio: params.onAudio,
      onDone: params.onDone,
    };

    this.streamsById.set(streamId, stream);
    this.streamIdByTurn.set(params.turnId, streamId);
    this.resetIdleTimer(stream);
    this.refreshMaxTimer(stream);

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.flushStreamQueue(stream);
    } else {
      void this.ensureConnected().then((sock) => {
        if (stream.settled || stream.cancelled) return;
        if (!sock) {
          this.settleStream(stream, true);
          return;
        }
        this.flushStreamQueue(stream);
      });
    }
  }

  private findWritableTextStream(turnId: number): ActiveTtsStream | null {
    const streamId = this.streamIdByTurn.get(turnId);
    if (!streamId) return null;
    const stream = this.streamsById.get(streamId);
    if (!stream || stream.settled || stream.cancelled || stream.textEnded) {
      return null;
    }
    return stream;
  }

  private enqueueTextChunkAndFlush(
    stream: ActiveTtsStream,
    text: string,
    textEnd: boolean
  ): void {
    stream.pendingPayloads.push({
      raw: JSON.stringify(
        buildSonioxTtsTextChunk({
          streamId: stream.streamId,
          text,
          textEnd,
        })
      ),
    });
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.flushStreamQueue(stream);
    } else if (!this.connectingPromise) {
      void this.ensureConnected();
    }
  }

  appendText(turnId: number, delta: string): void {
    if (!delta) return;
    const stream = this.findWritableTextStream(turnId);
    if (!stream) return;
    this.resetIdleTimer(stream);
    this.refreshMaxTimer(stream);
    stream.accumulatedText += delta;
    this.enqueueTextChunkAndFlush(stream, delta, false);
  }

  finishText(turnId: number): void {
    const stream = this.findWritableTextStream(turnId);
    if (!stream) return;
    stream.textEnded = true;
    this.resetIdleTimer(stream);
    this.refreshMaxTimer(stream);
    this.enqueueTextChunkAndFlush(stream, '', true);
  }

  private cancelStream(stream: ActiveTtsStream): void {
    if (stream.settled) return;
    stream.cancelled = true;
    this.markSocketDirty('stream_cancelled');
    stream.pendingPayloads.length = 0;
    this.sendCancelFrame(stream);
    this.settleStream(stream, false);
  }

  cancelTurn(turnId: number): void {
    const streamId = this.streamIdByTurn.get(turnId);
    if (!streamId) return;
    const stream = this.streamsById.get(streamId);
    if (!stream) return;
    this.cancelStream(stream);
  }

  cancelAll(): void {
    for (const stream of Array.from(this.streamsById.values())) {
      this.cancelStream(stream);
    }
  }

  close(): void {
    if (this.closed) return;
    const hadActiveStreams = this.streamsById.size > 0;
    const canPark =
      this.warmPoolEnabled &&
      !this.socketDirty &&
      !hadActiveStreams &&
      this.ws != null &&
      this.ws.readyState === WebSocket.OPEN &&
      this.currentWsUrl != null;
    const wsToPark = canPark ? this.ws : null;
    const wsUrlToPark = this.currentWsUrl;
    const nextStreamSeq = this.streamSeq;
    this.closed = true;
    this.connectAbortController?.abort();
    this.connectAbortController = null;
    if (hadActiveStreams) {
      this.cancelAll();
    }
    if (wsToPark && wsUrlToPark) {
      this.clearSocketState();
      wsToPark.removeAllListeners();
      parkWarmSonioxTtsSocket({
        apiKeyHash: this.apiKeyHash,
        wsUrl: wsUrlToPark,
        ws: wsToPark,
        nextStreamSeq,
        idleTtlMs: this.warmPoolIdleTtlMs,
      });
      return;
    }
    this.detachSocket(true);
  }
}

const REST_SONIOX_TTS_TIMEOUT_MS = 12_000;

export interface SonioxTtsSynthesisClient {
  startStream: SonioxTtsWebSocketClient['startStream'];
  close: () => void;
  cancelTurn?: (turnId: number) => void;
}

export interface SynthesizeSonioxTtsWavBase64Params {
  apiKey: string;
  voice: string;
  targetLang: LanguageCode;
  text: string;
  region?: SonioxRegion;
  timeoutMs?: number;
  signal?: AbortSignal;
  clientFactory?: (context: {
    apiKey: string;
    region?: SonioxRegion;
    isClosed: () => boolean;
  }) => SonioxTtsSynthesisClient;
}

/**
 * One-shot REST-friendly synthesis using the multiplexed Soniox TTS WebSocket
 * (which still benefits from the shared warm-socket pool). Collects every PCM16
 * chunk for a single stream and returns a base64 24 kHz WAV.
 */
export async function synthesizeSonioxTtsWavBase64(
  params: SynthesizeSonioxTtsWavBase64Params
): Promise<string> {
  const apiKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
  if (!apiKey || apiKey.toLowerCase() === 'unused') {
    throw new Error('Soniox API key is required for cloned-voice TTS.');
  }
  const voice = typeof params.voice === 'string' ? params.voice.trim() : '';
  if (!voice) {
    throw new Error('Soniox voice id is required.');
  }
  const text = typeof params.text === 'string' ? params.text.trim() : '';
  if (!text) {
    throw new Error('Text is required for Soniox TTS synthesis.');
  }
  if (params.signal?.aborted) {
    throw new Error('Soniox TTS synthesis aborted.');
  }

  const timeoutMs =
    typeof params.timeoutMs === 'number' &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? Math.floor(params.timeoutMs)
      : REST_SONIOX_TTS_TIMEOUT_MS;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let client: SonioxTtsSynthesisClient | null = null;
    const pcmChunks: Buffer[] = [];
    let totalBytes = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbortListener: (() => void) | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onAbortListener) {
        params.signal?.removeEventListener('abort', onAbortListener);
        onAbortListener = null;
      }
    };

    const settle = (
      err: Error | null,
      value?: string,
      cancelActiveStream = false
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (cancelActiveStream) {
        try {
          client?.cancelTurn?.(1);
        } catch {
          // Ignore cancellation errors during teardown
        }
      }
      try {
        client?.close();
      } catch {
        // Ignore close errors; synthesis result/error already determined
      }
      if (err) reject(err);
      else resolve(value ?? '');
    };

    const isClosed = () => settled || Boolean(params.signal?.aborted);

    try {
      client = params.clientFactory
        ? params.clientFactory({
            apiKey,
            region: params.region,
            isClosed,
          })
        : new SonioxTtsWebSocketClient({
            apiKey,
            isClosed,
            initialRegion: params.region,
            regionPreference: params.region ?? 'auto',
            streamIdPrefix: 'rest',
            logPrefix: '[SonioxRestTTS]',
          });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const failActiveStream = (message: string) => {
      settle(new Error(message), undefined, true);
    };

    if (params.signal) {
      if (params.signal.aborted) {
        settle(new Error('Soniox TTS synthesis aborted.'));
        return;
      }
      onAbortListener = () => {
        failActiveStream('Soniox TTS synthesis aborted.');
      };
      params.signal.addEventListener('abort', onAbortListener, { once: true });
    }

    timer = setTimeout(() => {
      failActiveStream(`Soniox TTS synthesis timed out after ${timeoutMs}ms.`);
    }, timeoutMs);
    timer.unref?.();

    try {
      client.startStream({
        turnId: 1,
        targetLang: params.targetLang,
        voice,
        initialText: text,
        textEnd: true,
        onAudio: (audioBase64) => {
          if (settled || typeof audioBase64 !== 'string' || !audioBase64) {
            return;
          }
          const chunk = Buffer.from(audioBase64, 'base64');
          if (chunk.byteLength <= 0) return;
          pcmChunks.push(chunk);
          totalBytes += chunk.byteLength;
        },
        onDone: (result) => {
          if (settled) return;
          if (result.hadError) {
            settle(new Error('Soniox TTS synthesis failed.'));
            return;
          }
          if (totalBytes <= 0 || pcmChunks.length === 0) {
            settle(new Error('Soniox TTS synthesis returned no audio.'));
            return;
          }
          const wavBase64 = pcm16BufferToWavBuffer(
            Buffer.concat(pcmChunks),
            24_000
          ).toString('base64');
          settle(null, wavBase64);
        },
      });
    } catch (err) {
      settle(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
