import {
  AudioTranscriptionConfigMode,
  Modality,
  type LiveConnectConfig,
  type LiveServerMessage,
} from '@google/genai';
import type { SonioxStreamMessage, SonioxStreamToken } from './shared/utils/sonioxLiveLogic.ts';
import { getGeminiBetaClient } from './geminiClient.ts';
import {
  decodedBase64ByteLength,
  MAX_PENDING_BASE64_AUDIO_BYTES,
} from './liveOutputGate.ts';
import type {
  LiveSttSession,
  LiveSttSessionHandlers,
} from './liveBridgeTypes.ts';

export const GEMINI_TRANSCRIBE_MODEL = 'gemini-transcribe-live-1';
const GEMINI_TRANSCRIBE_CONNECT_TIMEOUT_MS = 7000;
const GEMINI_TRANSCRIBE_DEFAULT_ROTATION_LEAD_MS = 60_000;
const GEMINI_TRANSCRIBE_ROTATION_POLL_MS = 250;
const GEMINI_TRANSCRIBE_RECONNECT_DELAYS_MS = [250, 750] as const;
const GEMINI_TRANSCRIBE_AUTO_FINAL_FALLBACK_MS = 80;
const MAX_AUDIO_PCM16_BYTES = 262_144;
const MAX_AUDIO_BASE64_LENGTH = 349_528;
const MAX_DEFERRED_AUDIO_FRAMES = 250;
const MAX_CUSTOM_VOCABULARY_ENTRIES = 1000;
const MAX_ROTATING_QUEUED_MESSAGES = 128;
const MIN_SESSION_ROTATION_DELAY_MS = 1000;
export const GEMINI_TRANSCRIBE_MAX_SESSION_MS = 10 * 60 * 1000;

interface DeferredGeminiAudioFrame {
  base64Pcm: string;
  onPcmSent?: (pcm: Buffer, now: number) => void;
}

export interface GeminiTranscribeSessionLike {
  sendRealtimeInput(params: {
    audio?: { data: string; mimeType: string };
    audioStreamEnd?: boolean;
    activityStart?: Record<string, never>;
    activityEnd?: Record<string, never>;
  }): void;
  close(): void;
}

export interface OpenGeminiTranscribeSessionParams {
  model: string;
  config: LiveConnectConfig;
  callbacks: {
    onopen?: () => void;
    onmessage: (message: LiveServerMessage) => void;
    onerror?: (err: unknown) => void;
    onclose?: (ev: { code?: number; reason?: string }) => void;
  };
}

export type OpenGeminiTranscribeSessionFn = (
  params: OpenGeminiTranscribeSessionParams
) => Promise<GeminiTranscribeSessionLike>;

export interface GeminiTranscribeSttSessionOptions {
  apiKey?: string;
  inputSampleRate: 8000 | 16000;
  turnMode: 'manual' | 'auto';
  isAborted: () => boolean;
  buildSessionHints?: () => {
    languageCodes?: string[];
    customVocabulary?: string[];
  };
  /** Optional deterministic test seam. */
  openSession?: OpenGeminiTranscribeSessionFn;
  connectTimeoutMs?: number;
  maxSessionMs?: number;
  rotationLeadMs?: number;
  logPrefix?: string;
}

function mapLanguageCodeToHint(languageCode: unknown): string | undefined {
  if (typeof languageCode !== 'string') return undefined;
  const normalized = languageCode.trim().toLowerCase();
  if (!normalized) return undefined;
  const primary = normalized.split(/[-_]/)[0] ?? '';
  return /^[a-z]{2,3}$/.test(primary) ? primary : undefined;
}

async function defaultOpenGeminiTranscribeSession(
  params: OpenGeminiTranscribeSessionParams
): Promise<GeminiTranscribeSessionLike> {
  const ai = getGeminiBetaClient();
  let settled = false;
  let session: GeminiTranscribeSessionLike | null = null;
  return await new Promise<GeminiTranscribeSessionLike>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        session?.close();
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Gemini Transcribe Live (${params.model}) setup timed out after ${GEMINI_TRANSCRIBE_CONNECT_TIMEOUT_MS}ms.`
        )
      );
    }, GEMINI_TRANSCRIBE_CONNECT_TIMEOUT_MS);

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        session?.close();
      } catch {
        // ignore
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    ai.live
      .connect({
        model: params.model,
        config: params.config,
        callbacks: {
          onopen: () => params.callbacks.onopen?.(),
          onmessage: (msg) => params.callbacks.onmessage(msg),
          onerror: (err) => {
            if (!settled) {
              fail(err);
              return;
            }
            params.callbacks.onerror?.(err);
          },
          onclose: (ev) => {
            if (!settled) {
              fail(
                new Error(
                  `Gemini Transcribe Live (${params.model}) closed during setup (code=${
                    (ev as { code?: number } | undefined)?.code ?? 'unknown'
                  }).`
                )
              );
              return;
            }
            params.callbacks.onclose?.(ev);
          },
        },
      })
      .then((liveSession) => {
        const opened = liveSession as unknown as GeminiTranscribeSessionLike;
        session = opened;
        if (settled) {
          try {
            opened.close();
          } catch {
            // ignore
          }
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve(opened);
      })
      .catch((err) => fail(err));
  });
}

/**
 * Gemini Transcribe Live 1 (`gemini-transcribe-live-1`) adapter for the unified
 * live bridge. Translates Gemini's interim/final transcription events into the
 * normalized token-frame contract consumed by the existing lane router and
 * turn assembler, without inventing confidence or speaker metadata.
 */
export class GeminiTranscribeSttSession implements LiveSttSession {
  readonly backend = 'gemini-transcribe-live-1' as const;
  readonly region = null;

  private readonly options: GeminiTranscribeSttSessionOptions;
  private readonly openSession: OpenGeminiTranscribeSessionFn;
  private readonly rotationLeadMs: number;
  private readonly maxSessionMs: number;
  private readonly bytesPerMs: number;

  private session: GeminiTranscribeSessionLike | null = null;
  private handlers: LiveSttSessionHandlers | null = null;
  private pendingStartMessages: SonioxStreamMessage[] = [];
  private started = false;
  private closed = false;
  private rotating = false;
  private reconnecting = false;
  private reconnectAttempt = 0;

  private interimText = '';
  private manualActivityOpen = false;
  private manualFinalizeRequested = false;
  private pendingManualFinalText: { text: string; language?: string } | null = null;
  private autoPendingFinalText = '';
  private autoPendingFinalLanguage: string | undefined;
  private autoFinalFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  private rotationTimer: ReturnType<typeof setTimeout> | null = null;
  private rotationPollTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private memoryRefreshRequested = false;
  private memoryRefreshPollTimer: ReturnType<typeof setTimeout> | null = null;

  private audioSentBytes = 0;
  private lastFinalAudioProcMs = 0;
  private deferredAudioQueue: DeferredGeminiAudioFrame[] = [];
  private deferredAudioBytes = 0;
  private rotatingQueuedMessages: LiveServerMessage[] = [];

  private constructor(options: GeminiTranscribeSttSessionOptions) {
    this.options = options;
    this.openSession = options.openSession ?? defaultOpenGeminiTranscribeSession;
    this.maxSessionMs = options.maxSessionMs ?? GEMINI_TRANSCRIBE_MAX_SESSION_MS;
    this.rotationLeadMs =
      options.rotationLeadMs ?? GEMINI_TRANSCRIBE_DEFAULT_ROTATION_LEAD_MS;
    this.bytesPerMs = (options.inputSampleRate * 2) / 1000;
  }

  static async connect(
    options: GeminiTranscribeSttSessionOptions
  ): Promise<GeminiTranscribeSttSession> {
    const adapter = new GeminiTranscribeSttSession(options);
    await adapter.openFreshSession();
    return adapter;
  }

  assertPostHandshakeHealthy(): void {
    if (this.closed || this.options.isAborted() || !this.session) {
      this.abortBeforeStart();
      throw new Error(
        this.options.isAborted()
          ? 'Client disconnected during Gemini Transcribe Live setup.'
          : 'Gemini Transcribe Live session is unavailable.'
      );
    }
  }

  abortBeforeStart(): void {
    if (this.closed) return;
    this.closed = true;
    this.rotatingQueuedMessages.length = 0;
    this.clearAutoFinalState();
    this.clearTimers();
    this.closeCurrentSession();
  }

  start(handlers: LiveSttSessionHandlers): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.handlers = handlers;
    const buffered = this.pendingStartMessages.splice(0);
    for (const msg of buffered) {
      if (this.closed || this.options.isAborted()) break;
      handlers.onMessage(msg);
    }
    this.armSessionRotationTimer();
  }

  updateAmbientNoisy(_noisy: boolean): void {
    // Gemini Transcribe Live handles background noise internally.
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

  private isBusyOrClosed(): boolean {
    return (
      this.closed ||
      this.options.isAborted() ||
      this.rotating ||
      this.reconnecting
    );
  }

  private trimDeferredAudioQueue(): void {
    while (
      this.deferredAudioQueue.length > MAX_DEFERRED_AUDIO_FRAMES ||
      this.deferredAudioBytes > MAX_PENDING_BASE64_AUDIO_BYTES
    ) {
      const removed = this.deferredAudioQueue.shift();
      if (removed === undefined) {
        this.deferredAudioBytes = 0;
        break;
      }
      this.deferredAudioBytes = Math.max(
        0,
        this.deferredAudioBytes - decodedBase64ByteLength(removed.base64Pcm)
      );
    }
  }

  private deferAudioFrame(
    base64Pcm: string,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void {
    this.deferredAudioQueue.push({
      base64Pcm,
      ...(onPcmSent ? { onPcmSent } : {}),
    });
    this.deferredAudioBytes += decodedBase64ByteLength(base64Pcm);
    this.trimDeferredAudioQueue();
  }

  sendAudioBase64(
    base64Pcm: string,
    onPcmSent?: (pcm: Buffer, now: number) => void
  ): void {
    if (
      this.closed ||
      this.options.isAborted() ||
      !base64Pcm ||
      base64Pcm.length > MAX_AUDIO_BASE64_LENGTH ||
      base64Pcm.length % 4 === 1 ||
      decodedBase64ByteLength(base64Pcm) > MAX_AUDIO_PCM16_BYTES
    ) {
      return;
    }

    if (this.rotating || this.reconnecting || !this.session) {
      // Buffer recent live audio (including its onPcmSent callback) across the brief
      // session swap/reconnect window so the new Gemini Transcribe session does not
      // start with missing speech or lose the downstream PCM ring-buffer feed.
      this.deferAudioFrame(base64Pcm, onPcmSent);
      return;
    }

    const decoded = Buffer.from(base64Pcm, 'base64');
    const evenByteLength = decoded.length & ~1;
    if (evenByteLength <= 0) return;
    const payload =
      evenByteLength === decoded.length
        ? decoded
        : decoded.subarray(0, evenByteLength);

    try {
      if (this.options.turnMode === 'manual' && !this.manualActivityOpen) {
        this.session.sendRealtimeInput({ activityStart: {} });
        this.manualActivityOpen = true;
        this.manualFinalizeRequested = false;
      }
      this.session.sendRealtimeInput({
        audio: {
          data: payload.toString('base64'),
          mimeType: `audio/pcm;rate=${this.options.inputSampleRate}`,
        },
      });
      this.audioSentBytes += evenByteLength;
      onPcmSent?.(payload, Date.now());
    } catch {
      // Ignore send race while the session is closing/rotating.
    }
  }

  private flushDeferredAudio(): void {
    if (this.isBusyOrClosed() || !this.session || this.deferredAudioQueue.length === 0) {
      return;
    }
    while (this.deferredAudioQueue.length > 0) {
      if (this.isBusyOrClosed() || !this.session) {
        return;
      }
      const frame = this.deferredAudioQueue.shift()!;
      this.deferredAudioBytes = Math.max(
        0,
        this.deferredAudioBytes - decodedBase64ByteLength(frame.base64Pcm)
      );
      this.sendAudioBase64(frame.base64Pcm, frame.onPcmSent);
    }
  }

  sendFinalize(): boolean {
    if (
      this.closed ||
      this.options.isAborted() ||
      this.rotating ||
      !this.session
    ) {
      return false;
    }

    try {
      if (this.options.turnMode === 'manual') {
        if (this.pendingManualFinalText !== null) {
          const pending = this.pendingManualFinalText;
          this.pendingManualFinalText = null;
          if (this.manualActivityOpen) {
            // Final text arrived before finalize; still close the remote manual activity
            // so the next activityStart does not fire on an already-open Gemini activity.
            this.session.sendRealtimeInput({ activityEnd: {} });
          }
          this.emitFinalTranscript(pending.text, pending.language, true);
          this.manualActivityOpen = false;
          this.manualFinalizeRequested = false;
          return true;
        }
        this.session.sendRealtimeInput({ activityEnd: {} });
        this.manualFinalizeRequested = true;
        this.manualActivityOpen = false;
        return true;
      }
      this.session.sendRealtimeInput({ audioStreamEnd: true });
      return true;
    } catch {
      return false;
    }
  }

  sendAgentText(_text: string, _endOfSegment: boolean): boolean {
    // Gemini Transcribe Live has no closed-loop agent_text channel.
    return false;
  }

  terminateActiveSocket(): void {
    if (this.closed) return;
    this.closeCurrentSession();
    this.scheduleReconnect('terminated');
  }

  scheduleMemoryRefresh(): void {
    if (this.closed || this.options.isAborted()) return;
    this.memoryRefreshRequested = true;
    this.scheduleMemoryRefreshPoll();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rotatingQueuedMessages.length = 0;
    this.clearAutoFinalState();
    this.clearTimers();
    this.deferredAudioQueue.length = 0;
    this.deferredAudioBytes = 0;
    this.closeCurrentSession();
  }

  private currentHints(): { languageCodes: string[]; customVocabulary: string[] } {
    const raw = this.options.buildSessionHints?.() ?? {};
    const languageCodes = Array.isArray(raw.languageCodes)
      ? raw.languageCodes.filter((code) => typeof code === 'string' && code.trim())
      : [];
    const seenTerms = new Set<string>();
    const customVocabulary: string[] = [];
    if (Array.isArray(raw.customVocabulary)) {
      for (const term of raw.customVocabulary) {
        if (typeof term !== 'string') continue;
        const trimmed = term.trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (seenTerms.has(key)) continue;
        seenTerms.add(key);
        customVocabulary.push(trimmed);
        if (customVocabulary.length >= MAX_CUSTOM_VOCABULARY_ENTRIES) break;
      }
    }
    return { languageCodes, customVocabulary };
  }

  private buildConfig(): LiveConnectConfig {
    const hints = this.currentHints();
    return {
      responseModalities: [Modality.TEXT],
      inputAudioTranscription: {
        mode: AudioTranscriptionConfigMode.VERBATIM,
        languageCodes: hints.languageCodes,
        ...(hints.customVocabulary.length > 0
          ? { customVocabulary: hints.customVocabulary }
          : {}),
      },
      ...(this.options.turnMode === 'manual'
        ? {
            realtimeInputConfig: {
              automaticActivityDetection: { disabled: true },
            },
          }
        : {}),
    };
  }

  private transportErrorMessage(err: unknown): string {
    return err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown })?.message === 'string'
      ? String((err as { message?: unknown }).message)
      : 'Gemini Transcribe Live runtime error.';
  }

  private async openFreshSession(): Promise<GeminiTranscribeSessionLike> {
    let session: GeminiTranscribeSessionLike | null = null;
    let earlyMessages: LiveServerMessage[] = [];
    let handedOff = false;

    const opened = await this.openSession({
      model: GEMINI_TRANSCRIBE_MODEL,
      config: this.buildConfig(),
      callbacks: {
        onmessage: (message) => {
          if (!handedOff) {
            earlyMessages.push(message);
            return;
          }
          this.handleServerMessage(message);
        },
        onerror: (err) => {
          if (!handedOff) return;
          this.handleTransportFailure(this.transportErrorMessage(err));
        },
        onclose: (ev) => {
          if (!handedOff) return;
          this.handleSessionClosed(ev?.code, ev?.reason);
        },
      },
    });
    session = opened;

    if (this.closed || this.options.isAborted()) {
      try {
        session.close();
      } catch {
        // ignore
      }
      throw new Error('Gemini Transcribe Live setup aborted.');
    }

    handedOff = true;
    this.session = session;
    this.manualActivityOpen = false;
    this.interimText = '';
    this.pendingManualFinalText = null;
    this.manualFinalizeRequested = false;
    this.clearAutoFinalState();

    if (earlyMessages.length > 0) {
      const queued = earlyMessages;
      earlyMessages = [];
      for (const msg of queued) this.handleServerMessage(msg);
    }
    return session;

  }

  private handleServerMessage(message: LiveServerMessage): void {
    if (this.closed || this.options.isAborted()) return;
    if (this.rotating || this.reconnecting) {
      // Queue messages delivered by the fresh session while rotation/reconnect is
      // still unwinding; they are replayed AFTER deferred audio is restored.
      if (this.rotatingQueuedMessages.length < MAX_ROTATING_QUEUED_MESSAGES) {
        this.rotatingQueuedMessages.push(message);
      }
      return;
    }
    const content = message?.serverContent;
    if (!content) return;

    if (content.interimInputTranscription) {
      const text = content.interimInputTranscription.text;
      const lang = mapLanguageCodeToHint(
        content.interimInputTranscription.languageCode
      );
      if (typeof text === 'string') this.handleInterimTranscript(text, lang);
    }
    if (content.inputTranscription) {
      const text = content.inputTranscription.text;
      const lang = mapLanguageCodeToHint(content.inputTranscription.languageCode);
      if (typeof text === 'string' && text.length > 0) {
        this.handleFinalTranscript(text, lang);
      }
    }
    if (
      this.options.turnMode !== 'manual' &&
      content.turnComplete === true
    ) {
      this.flushPendingAutoFinalTranscript();
    }
  }

  private handleInterimTranscript(text: string, language?: string): void {
    if (text === this.interimText) return;
    this.interimText = text;
    if (!text.trim()) {
      this.emitMessage({ tokens: [] });
      return;
    }
    const token: SonioxStreamToken = {
      text,
      is_final: false,
      ...(language ? { language } : {}),
    };
    this.emitMessage({ tokens: [token] });
  }

  private handleFinalTranscript(text: string, language?: string): void {
    this.interimText = '';
    if (this.options.turnMode === 'manual') {
      if (!this.manualFinalizeRequested) {
        this.pendingManualFinalText = {
          text: (this.pendingManualFinalText?.text ?? '') + text,
          ...(language
            ? { language }
            : this.pendingManualFinalText?.language
            ? { language: this.pendingManualFinalText.language }
            : {}),
        };
        return;
      }
      this.emitFinalTranscript(text, language, true);
      this.manualFinalizeRequested = false;
      this.manualActivityOpen = false;
      return;
    }
    // Auto mode: Gemini can deliver a multi-chunk final transcription followed by
    // a separate `turnComplete` signal. Buffer chunks and emit one final transcript
    // + one `<end>` boundary so chunks never prematurely split into multiple turns.
    this.autoPendingFinalText += text;
    if (language) {
      this.autoPendingFinalLanguage = language;
    }
    this.armAutoFinalFallbackTimer();
  }

  private armAutoFinalFallbackTimer(): void {
    if (this.autoFinalFallbackTimer) {
      clearTimeout(this.autoFinalFallbackTimer);
    }
    this.autoFinalFallbackTimer = setTimeout(() => {
      this.autoFinalFallbackTimer = null;
      this.flushPendingAutoFinalTranscript();
    }, GEMINI_TRANSCRIBE_AUTO_FINAL_FALLBACK_MS);
    this.autoFinalFallbackTimer.unref?.();
  }

  private flushPendingAutoFinalTranscript(): void {
    if (this.autoFinalFallbackTimer) {
      clearTimeout(this.autoFinalFallbackTimer);
      this.autoFinalFallbackTimer = null;
    }
    const text = this.autoPendingFinalText;
    if (!text) return;
    const language = this.autoPendingFinalLanguage;
    this.autoPendingFinalText = '';
    this.autoPendingFinalLanguage = undefined;
    this.emitFinalTranscript(text, language, false);
  }

  private clearAutoFinalState(): void {
    if (this.autoFinalFallbackTimer) {
      clearTimeout(this.autoFinalFallbackTimer);
      this.autoFinalFallbackTimer = null;
    }
    this.autoPendingFinalText = '';
    this.autoPendingFinalLanguage = undefined;
  }

  private emitFinalTranscript(
    text: string,
    language: string | undefined,
    manual: boolean
  ): void {
    const finalToken: SonioxStreamToken = {
      text,
      is_final: true,
      ...(language ? { language } : {}),
    };
    const boundary: SonioxStreamToken = {
      text: manual ? '<fin>' : '<end>',
      is_final: true,
    };
    this.audioSentBytes = 0;
    this.lastFinalAudioProcMs = 0;
    this.emitMessage({ tokens: [finalToken, boundary] });
  }

  private emitMessage(msg: SonioxStreamMessage): void {
    if (this.closed || this.options.isAborted()) return;
    if (!this.started || !this.handlers) {
      this.pendingStartMessages.push(msg);
      return;
    }
    this.handlers.onMessage(msg);
  }

  private armSessionRotationTimer(): void {
    this.clearRotationTimer();
    const delay = Math.max(
      MIN_SESSION_ROTATION_DELAY_MS,
      this.maxSessionMs - Math.min(this.rotationLeadMs, this.maxSessionMs - 1)
    );
    this.rotationTimer = setTimeout(() => {
      this.rotationTimer = null;
      this.requestSessionRotation('max_session');
    }, delay);
    this.rotationTimer.unref?.();
  }

  private requestSessionRotation(reason: 'max_session' | 'memory_refresh'): void {
    if (
      this.closed ||
      this.options.isAborted() ||
      this.rotating ||
      this.reconnecting
    ) {
      return;
    }
    if (this.handlers?.isRouterIdle() && !this.manualActivityOpen) {
      void this.rotateSession(reason);
      return;
    }
    if (this.rotationPollTimer) return;
    const poll = () => {
      this.rotationPollTimer = null;
      if (this.closed || this.options.isAborted()) return;
      if (this.rotating || this.reconnecting) {
        this.rotationPollTimer = setTimeout(poll, GEMINI_TRANSCRIBE_ROTATION_POLL_MS);
        this.rotationPollTimer.unref?.();
        return;
      }
      if (this.handlers?.isRouterIdle() && !this.manualActivityOpen) {
        void this.rotateSession(reason);
        return;
      }
      this.rotationPollTimer = setTimeout(poll, GEMINI_TRANSCRIBE_ROTATION_POLL_MS);
      this.rotationPollTimer.unref?.();
    };
    this.rotationPollTimer = setTimeout(poll, GEMINI_TRANSCRIBE_ROTATION_POLL_MS);
    this.rotationPollTimer.unref?.();
  }

  private flushRotatingQueuedMessages(): void {
    if (this.rotating) return;
    const queued = this.rotatingQueuedMessages.splice(0);
    for (const message of queued) {
      if (this.closed || this.options.isAborted()) break;
      this.handleServerMessage(message);
    }
  }

  private async rotateSession(
    reason: 'max_session' | 'memory_refresh'
  ): Promise<void> {
    if (this.isBusyOrClosed()) {
      return;
    }
    this.rotating = true;
    this.rotatingQueuedMessages.length = 0;
    let rotated = false;
    try {
      this.handlers?.onBeforeSocketCommit(
        reason === 'memory_refresh' ? 'memory_refresh' : 'session_rotation'
      );
      this.closeCurrentSession();
      await this.openFreshSession();
      this.reconnectAttempt = 0;
      this.handlers?.onSessionRotated?.();
      if (!this.closed) this.armSessionRotationTimer();
      rotated = true;
    } catch (err) {
      if (reason === 'memory_refresh') this.memoryRefreshRequested = true;
      this.rotating = false;
      this.rotatingQueuedMessages.length = 0;
      this.scheduleReconnect(
        err instanceof Error ? err.message : 'Gemini STT rotation failed.'
      );
      return;
    } finally {
      this.rotating = false;
    }
    if (rotated) {
      // Replay buffered microphone audio (with its callbacks) BEFORE queued fresh-session
      // messages so transcripts and the client PCM ring buffer stay in chronological order.
      this.flushDeferredAudio();
      this.flushRotatingQueuedMessages();
    }
  }

  private handleTransportFailure(message: string): void {
    if (this.closed || this.options.isAborted() || this.rotating) return;
    if (this.reconnecting) return;
    this.scheduleReconnect(message);
  }

  private handleSessionClosed(code?: number, reason?: string): void {
    if (this.closed || this.options.isAborted() || this.rotating) return;
    if (this.reconnecting) return;
    this.scheduleReconnect(
      `Gemini Transcribe Live closed (code=${code ?? 'unknown'}${
        reason ? `: ${reason}` : ''
      }).`
    );
  }

  private scheduleReconnect(message: string): void {
    if (this.isBusyOrClosed() || this.reconnectTimer) {
      return;
    }
    if (this.reconnectAttempt >= GEMINI_TRANSCRIBE_RECONNECT_DELAYS_MS.length) {
      if (this.started && this.handlers) {
        this.handlers.onRuntimeError(
          `Gemini Transcribe Live connection lost: ${message}`
        );
        this.handlers.onRuntimeClose(1011, message);
      }
      return;
    }
    // Cancel any pending rotation/memory-refresh timers so they cannot race with
    // reconnect and open a second duplicate Gemini session.
    this.clearRotationTimer();
    if (this.memoryRefreshPollTimer) {
      clearTimeout(this.memoryRefreshPollTimer);
      this.memoryRefreshPollTimer = null;
    }
    const delay =
      GEMINI_TRANSCRIBE_RECONNECT_DELAYS_MS[this.reconnectAttempt] ??
      GEMINI_TRANSCRIBE_RECONNECT_DELAYS_MS[
        GEMINI_TRANSCRIBE_RECONNECT_DELAYS_MS.length - 1
      ];
    this.reconnectAttempt += 1;
    this.reconnecting = true;
    this.closeCurrentSession();
    this.handlers?.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'Reconnecting speech recognition…',
      detail: message,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void (async () => {
        try {
          await this.openFreshSession();
          this.recoveringResetRotation();
        } catch (err) {
          this.reconnecting = false;
          this.scheduleReconnect(
            err instanceof Error ? err.message : 'Gemini STT reconnect failed.'
          );
          return;
        } finally {
          if (this.session) this.reconnecting = false;
        }
        this.reconnecting = false;
        // Restore buffered microphone audio (with callbacks) before replaying queued
        // fresh-session transcripts so ordering stays chronological.
        this.flushDeferredAudio();
        this.flushRotatingQueuedMessages();
        if (this.memoryRefreshRequested) {
          this.scheduleMemoryRefreshPoll();
        }
      })();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private recoveringResetRotation(): void {
    if (this.closed) return;
    this.reconnectAttempt = 0;
    this.armSessionRotationTimer();
  }

  private scheduleMemoryRefreshPoll(): void {
    if (this.closed || this.memoryRefreshPollTimer) return;
    this.memoryRefreshPollTimer = setTimeout(() => {
      this.memoryRefreshPollTimer = null;
      if (this.closed || this.options.isAborted()) return;
      if (!this.memoryRefreshRequested) return;
      if (this.reconnecting || this.rotating) {
        this.scheduleMemoryRefreshPoll();
        return;
      }
      if (this.handlers?.isRouterIdle() && !this.manualActivityOpen) {
        this.memoryRefreshRequested = false;
        void this.rotateSession('memory_refresh');
        return;
      }
      this.scheduleMemoryRefreshPoll();
    }, GEMINI_TRANSCRIBE_ROTATION_POLL_MS);
    this.memoryRefreshPollTimer.unref?.();
  }

  private closeCurrentSession(): void {
    const session = this.session;
    this.session = null;
    if (!session) return;
    try {
      session.close();
    } catch {
      // Ignore close races.
    }
  }

  private clearRotationTimer(): void {
    if (this.rotationTimer) {
      clearTimeout(this.rotationTimer);
      this.rotationTimer = null;
    }
    if (this.rotationPollTimer) {
      clearTimeout(this.rotationPollTimer);
      this.rotationPollTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearRotationTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.memoryRefreshPollTimer) {
      clearTimeout(this.memoryRefreshPollTimer);
      this.memoryRefreshPollTimer = null;
    }
  }
}

