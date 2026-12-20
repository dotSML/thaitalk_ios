import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { WebSocket } from 'ws';
import type { LiveTurnTelemetry } from '../../../server/shared/types/translator.ts';
import {
  DEFAULT_LIVE_TTS,
  getLiveModelSpec,
  isLiveModelId,
} from '../../../server/shared/utils/liveModels.ts';
import {
  attachLiveTranslateWebSocket,
  type AttachLiveTranslateOptions,
} from '../../../server/liveBridge.ts';
import { loadEvalWavBuffer, EVAL_WAV_CHUNK_BYTES } from '../audio.ts';
import type {
  EvalLang,
  EvalVariantInfo,
  LiveExtras,
  ResolvedEvalCase,
  TranslationAttemptResult,
} from '../types.ts';
import { directionFor } from '../types.ts';

export interface LiveEvalRuntime {
  /** Base websocket URL, e.g. `ws://127.0.0.1:12345` (no trailing slash). */
  baseWsUrl: string;
  close: () => Promise<void>;
}

export interface LiveRunOptions {
  turnMode: 'manual' | 'auto';
  withTts: boolean;
  timeoutMs: number;
  trailingSilenceMs: number;
  readyTimeoutMs: number;
  chunkIntervalMs: number;
}

export const DEFAULT_LIVE_RUN_OPTIONS: LiveRunOptions = {
  turnMode: 'manual',
  withTts: false,
  timeoutMs: 20_000,
  trailingSilenceMs: 1200,
  readyTimeoutMs: 15_000,
  chunkIntervalMs: 20,
};

export interface LiveAttemptResult {
  attempt: TranslationAttemptResult;
  live: LiveExtras;
  inputTranscript: string;
}

interface LiveServerKeyOptions {
  sonioxApiKey?: string;
  geminiApiKey?: string;
  anthropicApiKey?: string;
  openrouterApiKey?: string;
}

export async function startLiveEvalServer(
  options?: LiveServerKeyOptions & {
    connectUnified?: AttachLiveTranslateOptions['connectUnified'];
  }
): Promise<LiveEvalRuntime> {
  const server = http.createServer();
  const closeWs = attachLiveTranslateWebSocket(server, {
    verifyAuth: () => true,
    getSonioxApiKey: () => options?.sonioxApiKey ?? process.env.SONIOX_API_KEY,
    getGeminiApiKey: () => options?.geminiApiKey ?? process.env.GEMINI_API_KEY,
    getAnthropicApiKey: () =>
      options?.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY,
    getOpenRouterApiKey: () =>
      options?.openrouterApiKey ?? process.env.OPENROUTER_API_KEY,
    ...(options?.connectUnified
      ? { connectUnified: options.connectUnified }
      : {}),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo | null;
  if (!address) {
    closeWs();
    throw new Error('Failed to bind local live eval server.');
  }
  return {
    baseWsUrl: `ws://127.0.0.1:${address.port}`,
    close: async () => {
      closeWs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asTelemetry(raw: unknown): LiveTurnTelemetry | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: LiveTurnTelemetry = {};
  const numberFields: Array<keyof LiveTurnTelemetry> = [
    'turnId',
    'sttLagMs',
    'turnDurationMs',
    'rawAvgConfidence',
    'calibratedConfidence',
    'mtTtftMs',
    'mtDurationMs',
    'ttsFirstAudioMs',
    'e2eMs',
    'rtf',
    'rollingMedianRtf',
    'queueDepth',
    'guardrailRejectCount',
    'firstAudioLatencyMs',
    'timestamp',
  ];
  for (const field of numberFields) {
    const value = raw[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      (out[field] as number) = value;
    }
  }
  const stringFields: Array<keyof LiveTurnTelemetry> = [
    'sttRegion',
    'mtModel',
    'dropReason',
    'engine',
    'engineSubMode',
  ];
  for (const field of stringFields) {
    const value = raw[field];
    if (typeof value === 'string') {
      (out[field] as string) = value;
    }
  }
  if (typeof raw.mtUsedFallback === 'boolean') out.mtUsedFallback = raw.mtUsedFallback;
  if (typeof raw.shedLoad === 'boolean') out.shedLoad = raw.shedLoad;
  return Object.keys(out).length > 0 ? out : undefined;
}

function classifyLiveError(message: string): NonNullable<
  TranslationAttemptResult['error']
>['category'] {
  if (/not configured|API_KEY_INVALID|PERMISSION_DENIED|\b401\b|\b403\b|invalid.*api.?key/i.test(message)) {
    return 'config';
  }
  if (/timed out|timeout|idle timeout|stalled/i.test(message)) {
    return 'timeout';
  }
  return 'provider_error';
}

interface TurnAccumulator {
  inputText: string;
  outputText: string;
  inputConfidence: number | null;
  uncertainSpanCount: number;
  completed: boolean;
  empty?: boolean;
  sourceLang?: EvalLang;
  targetLang?: EvalLang;
  telemetry?: LiveTurnTelemetry;
}

/**
 * Drives one recorded WAV case through the real `/ws/live-translate` protocol
 * against `runtime` (in-process server in production, scripted fake in tests).
 */
export async function runLiveCase(params: {
  variant: EvalVariantInfo;
  evalCase: ResolvedEvalCase;
  datasetDir: string;
  runtime: LiveEvalRuntime;
  options?: Partial<LiveRunOptions>;
}): Promise<LiveAttemptResult> {
  const opts: LiveRunOptions = {
    ...DEFAULT_LIVE_RUN_OPTIONS,
    ...params.options,
  };
  const { variant, evalCase } = params;
  const startedAt = Date.now();
  const live: LiveExtras = { turnMode: opts.turnMode };

  const liveModelId = variant.liveModelId;
  if (!liveModelId || !isLiveModelId(liveModelId)) {
    return {
      attempt: {
        outputText: '',
        error: {
          category: 'config',
          message: `Live variant "${variant.id}" is missing a valid liveModelId.`,
        },
        durationMs: Date.now() - startedAt,
      },
      live,
      inputTranscript: '',
    };
  }
  const spec = getLiveModelSpec(liveModelId);
  if (spec.pipeline === 'apple-offline') {
    return {
      attempt: {
        outputText: '',
        error: {
          category: 'config',
          message:
            'apple_offline runs on-device in the app and cannot be evaluated by the server harness.',
        },
        durationMs: Date.now() - startedAt,
      },
      live,
      inputTranscript: '',
    };
  }
  if (!evalCase.audio) {
    return {
      attempt: {
        outputText: '',
        error: {
          category: 'missing_audio',
          message: `Case "${evalCase.id}" has no audio file configured.`,
        },
        durationMs: Date.now() - startedAt,
      },
      live,
      inputTranscript: '',
    };
  }
  const audioPath = path.resolve(params.datasetDir, evalCase.audio);
  const datasetRoot = path.resolve(params.datasetDir);
  if (
    audioPath !== datasetRoot &&
    !audioPath.startsWith(`${datasetRoot}${path.sep}`)
  ) {
    return {
      attempt: {
        outputText: '',
        error: {
          category: 'config',
          message: `Audio path for case "${evalCase.id}" escapes the dataset directory.`,
        },
        durationMs: Date.now() - startedAt,
      },
      live,
      inputTranscript: '',
    };
  }
  if (!fs.existsSync(audioPath)) {
    return {
      attempt: {
        outputText: '',
        error: {
          category: 'missing_audio',
          message: `Audio file not found: ${evalCase.audio}`,
        },
        durationMs: Date.now() - startedAt,
      },
      live,
      inputTranscript: '',
    };
  }

  let pcm: Buffer;
  try {
    pcm = loadEvalWavBuffer(fs.readFileSync(audioPath)).pcm;
  } catch (err) {
    return {
      attempt: {
        outputText: '',
        error: {
          category: 'config',
          message: err instanceof Error ? err.message : String(err),
        },
        durationMs: Date.now() - startedAt,
      },
      live,
      inputTranscript: '',
    };
  }

  const url = new URL(params.runtime.baseWsUrl);
  url.pathname = '/ws/live-translate';
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({
    liveModel: liveModelId,
    liveTts: DEFAULT_LIVE_TTS,
    direction: directionFor(evalCase.sourceLang, evalCase.targetLang),
    partnerLang: evalCase.partnerLanguage,
    turnMode: opts.turnMode,
    tone: evalCase.tone,
    enGender: evalCase.enSpeakerGender,
    thGender: evalCase.thSpeakerGender,
    enName: evalCase.enSpeakerName,
    thName: evalCase.thSpeakerName,
    ...(opts.withTts ? {} : { textOnly: '1' }),
  });
  url.search = query.toString();

  return new Promise<LiveAttemptResult>((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    let completeTimer: ReturnType<typeof setTimeout> | null = null;
    let completedTurn: TurnAccumulator | null = null;
    let speechEndedAt: number | null = null;
    let firstOutputAt: number | null = null;
    let firstAudioAt: number | null = null;
    let audioChunksReceived = 0;
    let inputTranscriptText = '';
    let fatalError: string | null = null;
    const turns = new Map<number, TurnAccumulator>();
    const healthEvents: LiveExtras['healthEvents'] = [];
    const guardrailEvents: LiveExtras['guardrailEvents'] = [];
    const errorEvents: LiveExtras['errorEvents'] = [];

    const getTurn = (turnId: number): TurnAccumulator => {
      let turn = turns.get(turnId);
      if (!turn) {
        turn = {
          inputText: '',
          outputText: '',
          inputConfidence: null,
          uncertainSpanCount: 0,
          completed: false,
        };
        turns.set(turnId, turn);
      }
      return turn;
    };

    const cleanup = () => {
      if (readyTimer !== null) clearTimeout(readyTimer);
      if (completeTimer !== null) clearTimeout(completeTimer);
      readyTimer = null;
      completeTimer = null;
      if (ws) {
        const socket = ws;
        ws = null;
        try {
          socket.removeAllListeners();
          if (
            socket.readyState === WebSocket.OPEN ||
            socket.readyState === WebSocket.CONNECTING
          ) {
            socket.close(1000, 'eval complete');
          }
        } catch {
          // ignore close races
        }
      }
    };

    const finish = (attempt: TranslationAttemptResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      let walkClock: LiveExtras['wallClock'];
      if (completedTurn && speechEndedAt !== null) {
        const completedAt = Date.now();
        walkClock = {
          endOfSpeechToFirstOutputMs:
            firstOutputAt !== null
              ? Math.max(0, firstOutputAt - speechEndedAt)
              : null,
          endOfSpeechToCompleteMs:
            completedTurn.completed
              ? Math.max(0, completedAt - speechEndedAt)
              : null,
        };
      } else if (speechEndedAt !== null) {
        walkClock = {
          endOfSpeechToFirstOutputMs:
            firstOutputAt !== null
              ? Math.max(0, firstOutputAt - speechEndedAt)
              : null,
          endOfSpeechToCompleteMs: null,
        };
      }
      const extras: LiveExtras = {
        ...live,
        inputTranscript: completedTurn?.inputText ?? inputTranscriptText,
        outputTranscript: completedTurn?.outputText ?? '',
        inputConfidence: completedTurn?.inputConfidence ?? null,
        uncertainSpanCount: completedTurn?.uncertainSpanCount ?? 0,
        ...(completedTurn?.telemetry ? { telemetry: completedTurn.telemetry } : {}),
        ...(healthEvents.length > 0 ? { healthEvents } : {}),
        ...(guardrailEvents.length > 0 ? { guardrailEvents } : {}),
        ...(errorEvents.length > 0 ? { errorEvents } : {}),
        audioChunksReceived,
        firstAudioChunkMs:
          firstAudioAt !== null && speechEndedAt !== null
            ? Math.max(0, firstAudioAt - speechEndedAt)
            : null,
        ...(completedTurn
          ? { turnCompleteEmpty: completedTurn.empty === true }
          : {}),
        ...(walkClock ? { wallClock: walkClock } : {}),
      };
      resolve({
        attempt,
        live: extras,
        inputTranscript: extras.inputTranscript ?? '',
      });
    };

    const finishWithError = (
      category: NonNullable<TranslationAttemptResult['error']>['category'],
      message: string
    ) => {
      finish({
        outputText: completedTurn?.outputText.trim() ?? '',
        ...(completedTurn && completedTurn.outputText.trim()
          ? { status: 'translated' }
          : {}),
        modelUsed: liveModelId,
        durationMs: Date.now() - startedAt,
        error: { category, message },
      });
    };

    const sendFrame = (payload: Record<string, unknown>): boolean => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    };

    const streamAudio = async (socket: WebSocket) => {
      const chunkIntervalMs = Math.max(5, opts.chunkIntervalMs);
      const startAt = Date.now();
      const chunkCount = Math.ceil(pcm.length / EVAL_WAV_CHUNK_BYTES);
      for (let i = 0; i < chunkCount; i += 1) {
        if (settled || socket.readyState !== WebSocket.OPEN) return;
        const targetAt = startAt + i * chunkIntervalMs;
        const wait = targetAt - Date.now();
        if (wait > 0) await sleep(wait);
        if (settled || socket.readyState !== WebSocket.OPEN) return;
        const start = i * EVAL_WAV_CHUNK_BYTES;
        const chunk = pcm.subarray(
          start,
          Math.min(pcm.length, start + EVAL_WAV_CHUNK_BYTES)
        );
        if (!sendFrame({ audio: chunk.toString('base64') })) return;
      }
      if (opts.turnMode === 'auto') {
        const silenceChunk = Buffer.alloc(EVAL_WAV_CHUNK_BYTES);
        const silenceFrames = Math.ceil(opts.trailingSilenceMs / chunkIntervalMs);
        for (let i = 0; i < silenceFrames; i += 1) {
          if (settled || socket.readyState !== WebSocket.OPEN) return;
          await sleep(chunkIntervalMs);
          if (settled || socket.readyState !== WebSocket.OPEN) return;
          if (!sendFrame({ audio: silenceChunk.toString('base64') })) return;
        }
      }
      if (settled || socket.readyState !== WebSocket.OPEN) return;
      speechEndedAt = Date.now();
      sendFrame({
        type: opts.turnMode === 'manual' ? 'activityEnd' : 'audioStreamEnd',
      });
      completeTimer = setTimeout(() => {
        finishWithError(
          'timeout',
          `Timed out waiting for turnComplete after ${opts.timeoutMs}ms (model=${liveModelId}).`
        );
      }, opts.timeoutMs);
    };

    try {
      ws = new WebSocket(url.toString());
    } catch (err) {
      finishWithError(
        'protocol_error',
        `Failed to open live eval WebSocket: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return;
    }

    const socket = ws;
    socket.on('open', () => {
      sendFrame({
        type: 'sessionInit',
        enSpeakerName: evalCase.enSpeakerName,
        thSpeakerName: evalCase.thSpeakerName,
        ...(evalCase.speakerMemory
          ? { speakerMemory: evalCase.speakerMemory }
          : {}),
        recentContext: evalCase.context,
        ...(evalCase.scenePreset ? { scenePreset: evalCase.scenePreset } : {}),
        ...(evalCase.sessionGlossary !== undefined
          ? { sessionGlossary: evalCase.sessionGlossary }
          : {}),
        ...(evalCase.partnerProfile
          ? { partnerProfile: evalCase.partnerProfile }
          : {}),
        devConfig: { emitTurnTelemetry: true },
      });
      readyTimer = setTimeout(() => {
        finishWithError(
          'timeout',
          `Timed out waiting for ready frame after ${opts.readyTimeoutMs}ms.`
        );
      }, opts.readyTimeoutMs);
    });

    socket.on('message', (raw: unknown) => {
      let parsed: unknown;
      try {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
            ? Buffer.concat(raw as Buffer[]).toString('utf8')
            : String(raw);
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (!isPlainObject(parsed)) return;
      const type = parsed.type;
      if (type === 'ready') {
        if (readyTimer !== null) {
          clearTimeout(readyTimer);
          readyTimer = null;
        }
        void streamAudio(socket);
        return;
      }
      if (type === 'inputTranscript') {
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        const turnId =
          typeof parsed.turnId === 'number' && Number.isFinite(parsed.turnId)
            ? parsed.turnId
            : 0;
        const turn = getTurn(turnId);
        if (parsed.provisional !== true) {
          turn.inputText += text;
          inputTranscriptText += text;
        }
        if (
          typeof parsed.avgConfidence === 'number' &&
          Number.isFinite(parsed.avgConfidence)
        ) {
          turn.inputConfidence = parsed.avgConfidence;
        }
        const spans = parsed.uncertainSpans;
        if (Array.isArray(spans) && spans.length > 0) {
          turn.uncertainSpanCount = spans.length;
        }
        return;
      }
      if (type === 'outputTranscript') {
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        const turnId =
          typeof parsed.turnId === 'number' && Number.isFinite(parsed.turnId)
            ? parsed.turnId
            : 0;
        const turn = getTurn(turnId);
        if (text) {
          turn.outputText += text;
          if (firstOutputAt === null) firstOutputAt = Date.now();
        }
        return;
      }
      if (type === 'audio') {
        audioChunksReceived += 1;
        if (firstAudioAt === null) firstAudioAt = Date.now();
        return;
      }
      if (type === 'guardrail_event') {
        guardrailEvents.push({
          ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
          ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
          ...(typeof parsed.action === 'string' ? { action: parsed.action } : {}),
          ...(typeof parsed.targetLang === 'string'
            ? { targetLang: parsed.targetLang }
            : {}),
        });
        return;
      }
      if (type === 'health') {
        healthEvents.push({
          ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
          ...(typeof parsed.severity === 'string'
            ? { severity: parsed.severity }
            : {}),
          ...(typeof parsed.message === 'string'
            ? { message: parsed.message }
            : {}),
          ...(typeof parsed.detail === 'string'
            ? { detail: parsed.detail }
            : {}),
        });
        return;
      }
      if (type === 'error') {
        const message =
          typeof parsed.error === 'string' ? parsed.error : 'Live session error';
        errorEvents.push({
          error: message,
          fatal: parsed.fatal === true,
        });
        if (parsed.fatal === true) {
          fatalError = message;
          if (completedTurn === null) {
            finishWithError(classifyLiveError(message), message);
          }
        }
        return;
      }
      if (type === 'turnComplete') {
        const turnId =
          typeof parsed.turnId === 'number' && Number.isFinite(parsed.turnId)
            ? parsed.turnId
            : 0;
        const turn = getTurn(turnId);
        turn.completed = true;
        turn.empty = parsed.empty === true;
        if (
          typeof parsed.sourceLang === 'string' &&
          (parsed.sourceLang === 'en' ||
            parsed.sourceLang === 'th' ||
            parsed.sourceLang === 'et')
        ) {
          turn.sourceLang = parsed.sourceLang;
        }
        if (
          typeof parsed.targetLang === 'string' &&
          (parsed.targetLang === 'en' ||
            parsed.targetLang === 'th' ||
            parsed.targetLang === 'et')
        ) {
          turn.targetLang = parsed.targetLang;
        }
        const telemetry = asTelemetry(parsed.telemetry);
        if (telemetry) turn.telemetry = telemetry;
        if (
          typeof parsed.avgConfidence === 'number' &&
          Number.isFinite(parsed.avgConfidence) &&
          turn.inputConfidence === null
        ) {
          turn.inputConfidence = parsed.avgConfidence;
        }
        if (Array.isArray(parsed.uncertainSpans)) {
          turn.uncertainSpanCount = parsed.uncertainSpans.length;
        }
        if (!completedTurn) {
          completedTurn = turn;
          const durationMs = Date.now() - startedAt;
          const outputText = turn.outputText.trim();
          if (fatalError) {
            finishWithError(classifyLiveError(fatalError), fatalError);
          } else {
            finish({
              outputText,
              ...(outputText ? { status: 'translated' } : {}),
              modelUsed: telemetry?.mtModel ?? liveModelId,
              usedFallback: telemetry?.mtUsedFallback,
              ttftMs: telemetry?.mtTtftMs ?? null,
              durationMs,
            });
          }
        }
        return;
      }
    });

    socket.on('error', (err: Error) => {
      if (completedTurn === null) {
        finishWithError(
          'protocol_error',
          `Live WebSocket error: ${err.message}`
        );
      }
    });

    socket.on('close', (code: number, reason: Buffer) => {
      if (completedTurn === null && !settled) {
        const reasonText = reason?.length ? ` (${reason.toString('utf8')})` : '';
        finishWithError(
          fatalError ? classifyLiveError(fatalError) : 'protocol_error',
          fatalError ?? `Live WebSocket closed before turnComplete (code=${code})${reasonText}`
        );
      }
    });
  });
}
