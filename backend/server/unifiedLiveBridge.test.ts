import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { ThinkingLevel, type LiveServerMessage } from '@google/genai';
import { WebSocket, WebSocketServer } from 'ws';
import { float32ToInt16Base64, pcmChunksToWavBase64 } from './shared/utils/audioCodec.ts';
import type {
  ContextMessage,
  GatheringSpeakerProfile,
  LanguageCode,
  LiveHealthEvent,
  LiveTurnTelemetry,
  PartnerProfile,
  UncertainSpan,
} from './shared/types/translator.ts';
import type {
  ConnectUnifiedLiveBridgeOptions,
  DispatchedLiveTurnTask,
  LiveBargeInEvent,
  LiveInputTranscriptMeta,
  LiveSttSession,
  LiveSttSessionHandlers,
  LiveTranslatorHost,
  LiveTurnCompleteMeta,
  LiveTurnLanguagePair,
  SonioxLiveSessionParams,
  SonioxLiveBridgeController,
} from './liveBridgeTypes.ts';
import {
  LIVE_BINARY_AUDIO_HEADER_BYTES,
  LIVE_BINARY_AUDIO_MAGIC,
  LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS,
  LIVE_BINARY_AUDIO_VERSION,
  LIVE_BINARY_AUDIO_V2_MAGIC,
  LIVE_BINARY_AUDIO_V2_VERSION,
  MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
  MAX_LIVE_WS_BINARY_AUDIO_BYTES,
  encodeLiveBinaryAudioFrameV2,
  wsRawDataToUtf8,
  type LiveBinaryAudioFrameTelemetry,
} from './httpSecurity.ts';
import {
  MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND,
  MAX_PENDING_TURNS_PER_LANE,
  MAX_SONIOX_WS_BUFFERED_BYTES,
  SONIOX_STT_ASR_STALL_TIMEOUT_MS,
  alignUncertainSpans,
  attachBinaryAudioSupport,
  connectUnifiedLiveBridge,
  resetSonioxSttRegionPreferenceForTests,
  type LiveBinaryAudioIngestResult,
} from './unifiedLiveBridge.ts';
import {
  SONIOX_TTS_STREAM_ABSOLUTE_MAX_TIMEOUT_MS,
  SONIOX_TTS_STREAM_MAX_TIMEOUT_MS,
  SonioxTtsWebSocketClient,
} from './sonioxTtsClient.ts';
import { SonioxSttSession } from './sonioxSttSession.ts';
import type {
  SonioxEphemeralVoiceManager,
  SonioxVoiceEnrollCallbacks,
} from './sonioxVoiceCloneClient.ts';
import {
  isGeminiTextCoolingDown,
  noteGeminiTextError,
  resetGeminiTextCooldownForTesting,
  streamLiveTextTranslation,
  type StreamLiveTextTranslationParams,
  type StreamLiveTextTranslationResult,
  type StreamNativeSpeechParams,
} from './translationService.ts';
import {
  createSonioxDirectTurnTranslator,
  isTrivialNonThaiBackchannel,
} from './liveTranslators/sonioxDirectTurnTranslator.ts';
import { attachLiveTranslateWebSocket } from './liveBridge.ts';
import { resolveServerDevConfig } from './shared/utils/devSettings.ts';
import {
  SonioxSessionContextTracker,
  resolveAgentTextTargetChars,
  type SonioxStreamMessage,
} from './shared/utils/sonioxLiveLogic.ts';
import {
  LANE_IDLE_STALE_EXPIRY_MS,
  SpokenAudioTurnSequencer,
  SpokenOutputEchoTracker,
} from './shared/utils/sonioxDuplexLogic.ts';

afterEach(() => {
  resetGeminiTextCooldownForTesting();
});

async function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function maskLoopbackEphemeralPorts(message: string): string {
  return message.replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:PORT');
}

async function waitForSettledSttSocket(
  sockets: WebSocket[],
  minSocketCount: number,
  label: string
): Promise<WebSocket> {
  await waitForCondition(
    () => sockets.length > minSocketCount,
    2_000,
    `${label} fresh STT socket attempt`
  );
  await waitForCondition(
    () =>
      sockets.filter((ws) => ws.readyState === WebSocket.OPEN).length === 1,
    2_000,
    `${label} stable active STT socket`
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const openSockets = sockets.filter((ws) => ws.readyState === WebSocket.OPEN);
  return requireWs(
    openSockets[openSockets.length - 1] ?? null,
    `${label} active STT socket`
  );
}

function makeBaseParams(
  overrides: Partial<SonioxLiveSessionParams> = {}
): SonioxLiveSessionParams {
  return {
    direction: 'en-to-th',
    partnerLang: 'en',
    turnMode: 'auto',
    tone: 'couple',
    textOnly: false,
    liveModel: 'gemini-4-helium',
    liveTts: 'gemini-3.8-tts',
    enSpeakerGender: 'male',
    thSpeakerGender: 'female',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    recentContext: [],
    speakerMemory: { vocabulary: [], corrections: [] },
    ...overrides,
  };
}

function makeFakePcmBase64(pcmBytes = 4800, fillByte = 0x18): string {
  return Buffer.alloc(pcmBytes, fillByte).toString('base64');
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createFakeLiveSttSession(options: {
  agentTextFrames?: Array<{ text: string; endOfSegment: boolean }>;
  onStart?: (handlers: LiveSttSessionHandlers) => void;
  shouldFailAgentText?: () => boolean;
} = {}): LiveSttSession {
  return {
    backend: 'soniox-stt-rt-v6',
    region: 'eu',
    assertPostHandshakeHealthy: () => {},
    abortBeforeStart: () => {},
    start: (handlers) => {
      options.onStart?.(handlers);
    },
    updateAmbientNoisy: () => {},
    noteFinalAudioProcMs: () => {},
    getCurrentSttLagMs: () => 0,
    getCurrentProcessingLagMs: () => 0,
    sendAudioBase64: () => {},
    sendAudioPcm16: () => {},
    sendFinalize: () => true,
    sendAgentText: (text, endOfSegment) => {
      if (options.shouldFailAgentText?.()) return false;
      options.agentTextFrames?.push({ text, endOfSegment });
      return true;
    },
    terminateActiveSocket: () => {},
    scheduleMemoryRefresh: () => {},
    notifyTurnIdle: () => {},
    close: () => {},
  };
}

function requireWs(ws: WebSocket | null, label = 'WebSocket'): WebSocket {
  assert.ok(ws, `Expected ${label} to be connected`);
  return ws;
}

function extractUtterance(turnPrompt: string): string {
  const match = turnPrompt.match(
    /<source_utterance[^>]*>([\s\S]*?)<\/source_utterance>/
  );
  return match ? match[1]! : turnPrompt;
}

function makeNonSilentPcmBase64(pcmBytes = 3200): string {
  const buf = Buffer.alloc(pcmBytes);
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const sample = Math.round(Math.sin((i / 2) * 0.2) * 8000);
    buf.writeInt16LE(sample, i);
  }
  return buf.toString('base64');
}

function sendSonioxSttPong(
  ws: WebSocket,
  msg: Record<string, unknown>
): void {
  ws.send(JSON.stringify({ type: 'pong', id: msg.id ?? 0 }));
}

function handleSonioxSttPing(
  ws: WebSocket,
  msg: Record<string, unknown>,
  options: {
    enabled?: boolean;
    onPing?: (msg: Record<string, unknown>) => void;
  } = {}
): boolean {
  if (msg.type !== 'ping') return false;
  if (options.enabled === false) return false;
  options.onPing?.(msg);
  sendSonioxSttPong(ws, msg);
  return true;
}

function captureKhuuTelemetry(options: { forwardOtherLogs?: boolean } = {}): {
  lines: string[];
  restore: () => void;
} {
  const previousEnv = process.env.KHUU_TELEMETRY_LOGS;
  process.env.KHUU_TELEMETRY_LOGS = '1';
  const originalConsoleInfo = console.info;
  const lines: string[] = [];
  console.info = (...args: unknown[]) => {
    if (options.forwardOtherLogs) {
      const first = args[0];
      if (typeof first === 'string' && first.startsWith('[KhuuTelemetry] ')) {
        lines.push(first);
        return;
      }
      originalConsoleInfo(...args);
      return;
    }
    const line = args.map(String).join(' ');
    if (line.startsWith('[KhuuTelemetry] ')) {
      lines.push(line);
    }
  };
  return {
    lines,
    restore: () => {
      console.info = originalConsoleInfo;
      if (previousEnv === undefined) delete process.env.KHUU_TELEMETRY_LOGS;
      else process.env.KHUU_TELEMETRY_LOGS = previousEnv;
    },
  };
}

function parseTelemetry(line: string): Record<string, unknown> {
  return JSON.parse(line.slice('[KhuuTelemetry] '.length)) as Record<
    string,
    unknown
  >;
}

function telemetryEvents(
  lines: readonly string[],
  event: string
): Array<Record<string, unknown>> {
  return lines
    .map(parseTelemetry)
    .filter((entry) => entry.event === event);
}

function withGeminiKey(value: string | undefined): () => void {
  const previousKey = process.env.GEMINI_API_KEY;
  if (value === undefined) {
    delete process.env.GEMINI_API_KEY;
  } else {
    process.env.GEMINI_API_KEY = value;
  }
  return () => {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  };
}

function withMockFetch(mockFetch: typeof globalThis.fetch): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function sendSonioxTokens(
  ws: WebSocket,
  tokens: ReadonlyArray<Record<string, unknown>>
): void {
  ws.send(JSON.stringify({ tokens }));
}

function sendSonioxUtterance(
  ws: WebSocket,
  text: string,
  language: 'en' | 'th' = 'en'
): void {
  sendSonioxTokens(ws, [
    { text, is_final: true, language },
    { text: '<end>', is_final: true },
  ]);
}

const NEXT_TURN_TIMEOUT_MS = 3000;

function createWaitNextTurn(
  timeoutMessage = 'Timed out waiting for turnComplete'
): {
  waitNextTurn: () => Promise<void>;
  resolveNextTurn: () => void;
} {
  let resolver: (() => void) | null = null;
  const waitNextTurn = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(timeoutMessage)),
        NEXT_TURN_TIMEOUT_MS
      );
      resolver = () => {
        clearTimeout(timer);
        resolver = null;
        resolve();
      };
    });
  const resolveNextTurn = (): void => {
    resolver?.();
  };
  return { waitNextTurn, resolveNextTurn };
}

async function createSonioxWsTestServer(options: {
  onTtsConnection?: (ws: WebSocket) => void;
} = {}): Promise<{
  wsPort: number;
  wsUrl: string;
  getSttWs: () => WebSocket | null;
  close: () => Promise<void>;
}> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts') && options.onTtsConnection) {
        options.onTtsConnection(ws);
        return;
      }
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const wsPort = await listenEphemeral(server);
  return {
    wsPort,
    wsUrl: `ws://127.0.0.1:${wsPort}/transcribe-websocket`,
    getSttWs: () => sttWs,
    close: async () => {
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      await closeServer(server);
    },
  };
}

test('Pro Live streams gemini-4-helium (LOW, 4-turn context, directionLock) into primary streaming Gemini 3.8 TTS with zero Soniox TTS WS connections', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sttStartPayload: Record<string, unknown> | null = null;
  let sonioxTtsConnections = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.model && !sttStartPayload) {
            sttStartPayload = msg;
          } else {
            handleSonioxSttPing(ws, msg);
          }
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const ttsCalls: StreamNativeSpeechParams[] = [];
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    // 47 non-repeating Thai characters + combining-mark syllable so extractStreamingTtsChunk
    // tests the 48-char Thai combining-mark boundary without triggering deloopTranscript.
    const thaiPrefix47 = 'วันนี้เราไปเที่ยวทะเลด้วยกันแล้วแวะกินข้าวอร่อย'.slice(0, 47);
    assert.equal(thaiPrefix47.length, 47);
    const longThaiTail = `${thaiPrefix47}ข\u0E34\u0E48มากเลยนะ`;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        recentContext: [
          {
            speaker: 'th',
            originalText: 'หิวข้าวแล้วนะ',
            translatedText: 'I am hungry already',
          },
        ],
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        if (streamCalls.length === 1) {
          p.onTextDelta('เดี๋ยวไปกินข้าว');
          await new Promise((r) => setTimeout(r, 15));
          p.onTextDelta(longThaiTail);
          return {
            producedOutput: true,
            fullText: `เดี๋ยวไปกินข้าว${longThaiTail}`,
          };
        }
        p.onTextDelta('ขอบคุณมากนะคะ');
        return { producedOutput: true, fullText: 'ขอบคุณมากนะคะ' };
      },
      streamNativeSpeech: async (p) => {
        ttsCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
    );
    assert.equal(sonioxTtsConnections, 0, 'Must NOT prewarm Soniox TTS WS at startup');
    assert.ok(sttStartPayload, 'Expected Soniox STT start payload');
    assert.equal(
      (sttStartPayload as Record<string, unknown>).translation,
      undefined,
      'Pro Live STT must be ASR-only (no Soniox built-in MT)'
    );

    // Turn 1
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Let us go eat some delicious Thai food together soon',
            is_final: true,
            language: 'en',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');

    assert.equal(completes[0]?.empty, false);
    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0]?.primaryModel, 'gemini-4-helium');
    assert.equal(streamCalls[0]?.primaryThinkingLevel, ThinkingLevel.LOW);
    assert.equal(streamCalls[0]?.fallbackModel, 'gemini-3.5-flash-lite');
    assert.equal(streamCalls[0]?.fallbackThinkingLevel, ThinkingLevel.MINIMAL);
    assert.equal(streamCalls[0]?.maxContextTurns, 3);
    assert.equal(streamCalls[0]?.maxContextCharsPerSide, 160);
    // Direction lock & cache-stable systemInstruction (no dynamic recentContext in systemInstruction;
    // context rendered inside turnPrompt <readonly_context> instead)
    assert.match(streamCalls[0]?.systemInstruction ?? '', /Bangkok Thai/i);
    assert.doesNotMatch(
      streamCalls[0]?.systemInstruction ?? '',
      /SILENT CONVERSATION CONTEXT|หิวข้าวแล้วนะ/
    );
    assert.match(
      streamCalls[0]?.turnPrompt ?? '',
      /<readonly_context>[\s\S]*หิวข้าวแล้วนะ[\s\S]*<\/readonly_context>/
    );
    assert.equal(streamCalls[0]?.recentContext?.length, 1);

    assert.equal(ttsCalls.length, 1);
    assert.equal(ttsCalls[0]?.text, `เดี๋ยวไปกินข้าว${longThaiTail}`);
    assert.equal(ttsCalls[0]?.targetLang, 'th');
    assert.equal(ttsCalls[0]?.tone, 'couple');
    assert.equal(ttsCalls[0]?.voiceGender, 'male');
    assert.ok((audioByTurn.get(completes[0].turnId)?.length ?? 0) >= 1);
    assert.equal(sonioxTtsConnections, 0, 'Happy path must open ZERO Soniox TTS WS connections');

    // Update tone & speaker gender mid-session -> immediate effect on Turn 2
    controller.onToneUpdate('polite');
    controller.onGenderUpdate('female', 'male');

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Thank you so much', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 complete');
    assert.equal(streamCalls[1]?.recentContext?.length, 2);
    assert.match(streamCalls[1]?.turnPrompt ?? '', /tone: polite/);
    assert.match(streamCalls[1]?.turnPrompt ?? '', /female/);
    assert.equal(ttsCalls.length, 2);
    assert.equal(ttsCalls[1]?.text, 'ขอบคุณมากนะคะ');
    assert.equal(ttsCalls[1]?.tone, 'polite');
    assert.equal(ttsCalls[1]?.voiceGender, 'female');
    assert.equal(sonioxTtsConnections, 0, 'Must still have ZERO Soniox TTS WS connections');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live catches meta-commentary pre-emit & mid-stream without calling TTS, falls back lazily to Soniox tts-rt-v2 when Gemini TTS fails or emits 0 bytes, and reports Gemini 403 auth errors', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;
  const fallbackTtsFrames: Array<Record<string, unknown>> = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          fallbackTtsFrames.push(msg);
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(4800, 0x2a).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let callNum = 0;
    let geminiTtsCalls = 0;
    const outputsByTurn = new Map<number, string>();
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const progressTurnIds: number[] = [];
    const runtimeErrors: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onTurnProgress: (turnId) => progressTurnIds.push(turnId),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      sttPingIntervalMs: 40,
      streamTextTranslation: async (p) => {
        callNum += 1;
        if (callNum === 1) {
          // Turn 1: wrong-language assistant reply caught inside opening buffer -> zero emit, zero TTS!
          p.onTextDelta('Sure, I can help you translate that!');
          if (p.signal?.aborted) throw new Error('aborted');
          return {
            producedOutput: true,
            fullText: 'Sure, I can help you translate that!',
          };
        }
        if (callNum === 2) {
          // Turn 2: valid Thai opening releases transcript buffer, then leaks directive mid-stream -> zero TTS!
          p.onTextDelta('เดี๋ยวไปกินข้าวกันนะ ');
          await new Promise((r) => setTimeout(r, 20));
          p.onTextDelta('[Translate English -> Thai]');
          if (p.signal?.aborted) throw new Error('aborted');
          return {
            producedOutput: true,
            fullText: 'เดี๋ยวไปกินข้าวกันนะ [Translate English -> Thai]',
          };
        }
        if (callNum === 3) {
          // Turn 3: valid Thai translation; wait briefly for 40ms keepalive heartbeat, then Gemini TTS throws 503
          await new Promise((r) => setTimeout(r, 60));
          p.onTextDelta('พรุ่งนี้เจอกันนะ');
          return { producedOutput: true, fullText: 'พรุ่งนี้เจอกันนะ' };
        }
        if (callNum === 4) {
          // Turn 4: Gemini TTS returns 0 audio bytes -> falls back to lazy Soniox TTS
          p.onTextDelta('คิดถึงมากเลย');
          return { producedOutput: true, fullText: 'คิดถึงมากเลย' };
        }
        // Turn 5: Gemini TTS throws 403 API_KEY_INVALID on Gemini session -> reports GEMINI_API_KEY error
        p.onTextDelta('เจอกันตอนเย็นนะ');
        return { producedOutput: true, fullText: 'เจอกันตอนเย็นนะ' };
      },
      streamNativeSpeech: async () => {
        geminiTtsCalls += 1;
        if (geminiTtsCalls === 1) {
          throw new Error('503 UNAVAILABLE');
        }
        if (geminiTtsCalls === 2) {
          return {
            emittedAudio: false,
            totalBytes: 0,
            chunkCount: 0,
            model: 'gemini-3.8-flash-tts',
          };
        }
        throw new Error('403 PERMISSION_DENIED API_KEY_INVALID');
      },
    });

    // Turn 1: pre-emit rejection -> zero Gemini TTS, zero Soniox TTS WS
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Can you help me?', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 pre-emit reject');
    assert.equal(completes[0]?.empty, true);
    assert.equal(outputsByTurn.get(completes[0].turnId), undefined);
    assert.equal(geminiTtsCalls, 0);
    assert.equal(sonioxTtsConnections, 0);

    // Turn 2: mid-stream rejection -> zero Gemini TTS, zero Soniox TTS WS
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Let us grab dinner soon', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 mid-stream reject');
    assert.equal(completes[1]?.empty, true);
    assert.equal(geminiTtsCalls, 0);
    assert.equal(sonioxTtsConnections, 0);

    // Turn 3: Gemini streaming TTS throws 503 -> lazy Soniox tts-rt-v2 fallback speaks cleanly
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'See you tomorrow', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 2_000, 'Turn 3 lazy Soniox fallback');
    const turn3 = completes[2];
    assert.ok(turn3);
    assert.equal(turn3.empty, false);
    assert.equal(outputsByTurn.get(turn3.turnId), 'พรุ่งนี้เจอกันนะ');
    assert.equal(geminiTtsCalls, 1);
    assert.equal(sonioxTtsConnections, 1);
    assert.ok((audioByTurn.get(turn3.turnId)?.length ?? 0) >= 1);
    assert.equal(runtimeErrors.length, 0);
    assert.ok(
      fallbackTtsFrames.some(
        (f) => f.text === 'พรุ่งนี้เจอกันนะ' && f.text_end === true
      )
    );
    assert.ok(progressTurnIds.filter((id) => id === turn3.turnId).length >= 3);

    // Turn 4: Gemini streaming TTS emits 0 audio -> reuses lazy Soniox TTS fallback cleanly
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'I miss you so much', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 4, 2_000, 'Turn 4 zero-audio fallback');
    const turn4 = completes[3];
    assert.ok(turn4);
    assert.equal(turn4.empty, false);
    assert.ok((audioByTurn.get(turn4.turnId)?.length ?? 0) >= 1);
    assert.equal(sonioxTtsConnections, 1, 'Lazy Soniox TTS client should reuse open socket');
    assert.equal(runtimeErrors.length, 0);

    // Turn 5: Gemini TTS 403 on Gemini session -> reports GEMINI_API_KEY runtime error
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'See you this evening', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 5 && runtimeErrors.length === 1,
      2_000,
      'Turn 5 Gemini TTS 403 reported'
    );
    assert.match(runtimeErrors[0]!, /GEMINI_API_KEY/);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live suppresses audio on cancel/mute mid-Helium and mid-Gemini-TTS, isolates parallel lanes, and never prewarms Soniox TTS on unmute', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let releaseTurn1: (() => void) | null = null;
    let releaseTurn2: (() => void) | null = null;
    const activeDirections: string[] = [];
    const outputsByTurn = new Map<number, string>();
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let geminiTtsCalls = 0;
    let turn3InputId: number | null = null;
    let ttsStartedTurn3 = false;
    let ttsAbortedTurn3 = false;
    let ttsStartedTurn4 = false;
    let ttsAbortedTurn4 = false;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'auto', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) => {
        if (text.includes('Cancel mid TTS')) {
          turn3InputId = turnId;
        }
      },
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Let us eat')) {
          activeDirections.push('en->th');
          await new Promise<void>((resolve) => {
            releaseTurn1 = resolve;
          });
          p.onTextDelta('ไปกินข้าวกันนะ');
          return { producedOutput: true, fullText: 'ไปกินข้าวกันนะ' };
        }
        if (utt.includes('ฟังดูดีเลยนะ')) {
          activeDirections.push('th->en');
          await new Promise<void>((resolve) => {
            releaseTurn2 = resolve;
          });
          p.onTextDelta('Sounds great to me!');
          return { producedOutput: true, fullText: 'Sounds great to me!' };
        }
        if (utt.includes('Cancel mid TTS')) {
          p.onTextDelta('ยกเลิกกลางเสียง');
          return { producedOutput: true, fullText: 'ยกเลิกกลางเสียง' };
        }
        p.onTextDelta('ปิดเสียงกลางทาง');
        return { producedOutput: true, fullText: 'ปิดเสียงกลางทาง' };
      },
      streamNativeSpeech: async (p) => {
        geminiTtsCalls += 1;
        if (p.text === 'ยกเลิกกลางเสียง') {
          ttsStartedTurn3 = true;
          p.onAudioChunk(makeFakePcmBase64(4800, 0x11));
          await new Promise<void>((_, reject) => {
            p.signal?.addEventListener(
              'abort',
              () => {
                ttsAbortedTurn3 = true;
                reject(new Error('TTS aborted'));
              },
              { once: true }
            );
          });
        }
        if (p.text === 'ปิดเสียงกลางทาง') {
          ttsStartedTurn4 = true;
          await new Promise<void>((_, reject) => {
            p.signal?.addEventListener(
              'abort',
              () => {
                ttsAbortedTurn4 = true;
                reject(new Error('TTS muted'));
              },
              { once: true }
            );
          });
        }
        p.onAudioChunk(makeFakePcmBase64(4800, 0x15));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    // Dispatch overlapping EN and TH turns -> both enter streamTextTranslation in parallel!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Let us eat soon', is_final: true, language: 'en' },
          { text: 'ฟังดูดีเลยนะ', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => activeDirections.length === 2,
      2_000,
      'both parallel lanes translating'
    );
    assert.ok(activeDirections.includes('en->th'));
    assert.ok(activeDirections.includes('th->en'));

    // Cancel playback globally while BOTH turns are still in the Helium phase ->
    // neither turn may call Gemini TTS or open Soniox TTS, yet both text captions complete!
    controller.onCancelPlayback();
    releaseTurn1!();
    releaseTurn2!();

    await waitForCondition(() => completes.length === 2, 2_000, 'both cancelled turns complete');
    assert.equal(geminiTtsCalls, 0);
    assert.equal(sonioxTtsConnections, 0);
    assert.equal(audioByTurn.size, 0);
    const allTexts = Array.from(outputsByTurn.values()).join(' | ');
    assert.match(allTexts, /ไปกินข้าวกันนะ/);
    assert.match(allTexts, /Sounds great to me!/);

    // Toggle voiceOutputUpdate(true) -> false: switches model and MUST NOT prewarm Soniox TTS WS
    controller.onVoiceOutputUpdate(true);
    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gemini-4-helium-text'
    );
    controller.onVoiceOutputUpdate(false);
    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gemini-4-helium+gemini-3.8-tts'
    );
    assert.equal(sonioxTtsConnections, 0);

    // Turn 3: Cancel playback MID streamNativeSpeech -> aborts signal immediately, no Soniox fallback!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Cancel mid TTS please', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => ttsStartedTurn3 && turn3InputId !== null,
      2_000,
      'Turn 3 enters Gemini TTS'
    );
    controller.onCancelPlayback(turn3InputId!);
    await waitForCondition(
      () => completes.length === 3 && ttsAbortedTurn3,
      2_000,
      'Turn 3 mid-TTS cancel completes'
    );
    assert.equal(sonioxTtsConnections, 0);

    // Turn 4: Mute via onVoiceOutputUpdate(true) MID streamNativeSpeech -> aborts signal, zero audio, no Soniox fallback!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Mute mid TTS please', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => ttsStartedTurn4, 2_000, 'Turn 4 enters Gemini TTS');
    controller.onVoiceOutputUpdate(true);
    await waitForCondition(
      () => completes.length === 4 && ttsAbortedTurn4,
      2_000,
      'Turn 4 mid-TTS mute completes'
    );
    const turn4 = completes[3]!;
    assert.equal(audioByTurn.get(turn4.turnId), undefined);
    assert.equal(sonioxTtsConnections, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live fails over EU 401 -> Global on STT+TTS, preserves transient over 401, reports Gemini 403 errors, and settles held turns on STT close', async () => {
  resetSonioxSttRegionPreferenceForTests();

  // Part A: Transient 503 vs wrong-region 401 -> preserves 503
  const err503Server = http.createServer();
  const err401Server = http.createServer();
  err503Server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  err401Server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  const port503 = await listenEphemeral(err503Server);
  const port401 = await listenEphemeral(err401Server);
  try {
    await assert.rejects(
      () =>
        connectUnifiedLiveBridge({
          apiKey: 'sk_eu',
          params: makeBaseParams({ textOnly: true }),
          isAborted: () => false,
          onInputTranscript: () => {},
          onOutputTranscript: () => {},
          onAudioChunk: () => {},
          onTurnComplete: () => {},
          onRuntimeError: () => {},
          onRuntimeClose: () => {},
          sttCandidateUrls: [
            `ws://127.0.0.1:${port503}/transcribe-websocket`,
            `ws://127.0.0.1:${port401}/transcribe-websocket`,
          ],
          sttHedgeDelayMs: 40,
        }),
      (err: unknown) => {
        const msg = maskLoopbackEphemeralPorts(
          err instanceof Error ? err.message : String(err)
        );
        assert.match(msg, /503/);
        assert.doesNotMatch(msg, /401/);
        return true;
      }
    );
  } finally {
    await closeServer(err503Server);
    await closeServer(err401Server);
  }

  // Part B: EU 401 -> Global 200 on STT, Gemini 403 runtime error, and abrupt STT close settling held turn
  const euServer = http.createServer();
  euServer.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const globalServer = http.createServer();
  const globalWss = new WebSocketServer({ noServer: true });
  let globalSttWs: WebSocket | null = null;
  globalServer.on('upgrade', (req, socket, head) => {
    globalWss.handleUpgrade(req, socket, head, (ws) => {
      globalSttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const euPort = await listenEphemeral(euServer);
  const globalPort = await listenEphemeral(globalServer);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const runtimeErrors: string[] = [];
    const events: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_global',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: (t, id) => events.push(`in:${id}:${t}`),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, id) => events.push(`complete:${id}:${Boolean(empty)}`),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => events.push('close'),
      sttCandidateUrls: [
        `ws://127.0.0.1:${euPort}/transcribe-websocket`,
        `ws://127.0.0.1:${globalPort}/transcribe-websocket`,
      ],
      streamTextTranslation: async () => {
        throw new Error('403 PERMISSION_DENIED API_KEY_INVALID');
      },
    });

    // Turn 1 hits Gemini 403 -> reports Gemini error (never Soniox!)
    requireWs(globalSttWs, 'Global STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello there', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => runtimeErrors.length === 1, 2_000, 'Gemini 403 reported');
    assert.match(runtimeErrors[0]!, /GEMINI_API_KEY/);

    // Turn 2 is held on dangling connector ("I want to go because") then STT drops abruptly ->
    // MUST emit turnComplete(empty: true) before onRuntimeClose!
    requireWs(globalSttWs, 'Global STT').send(
      JSON.stringify({
        tokens: [
          { text: 'I want to go because', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => events.some((e) => e.includes('because')),
      2_000,
      'held turn input emitted'
    );
    requireWs(globalSttWs, 'Global STT').terminate();
    await waitForCondition(() => events.includes('close'), 2_000, 'runtime close');

    const closeIdx = events.indexOf('close');
    const heldEmptyIdx = events.findIndex(
      (e, idx) => idx > 0 && idx < closeIdx && e.startsWith('complete:2:true')
    );
    assert.ok(
      heldEmptyIdx >= 0,
      `Expected held turn 2 to settle with turnComplete(empty: true) before close, got: ${events.join(', ')}`
    );
  } finally {
    controller?.close();
    globalWss.close();
    await closeServer(euServer);
    await closeServer(globalServer);
  }
});

test('Pro Live drops Auto Live speaker echo before Helium, isolates targeted onCancelPlayback(turnId), and mutes mid-stream on onVoiceOutputUpdate(true)', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttSockets: WebSocket[] = [];
  let sonioxTtsConnections = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
      } else {
        sttWs = ws;
        sttSockets.push(ws);
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let heliumCalls = 0;
    let releaseMutedTurn: (() => void) | null = null;
    let releaseTurnA: (() => void) | null = null;
    let releaseTurnB: (() => void) | null = null;
    const inputTurnIds = new Map<string, number>();
    const audioByTurn = new Map<number, number>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'auto', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) => {
        if (text.includes('Cancel only me')) inputTurnIds.set('turnA', turnId);
        if (text.includes('ยังอยากฟังอยู่')) inputTurnIds.set('turnB', turnId);
      },
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        audioByTurn.set(turnId, (audioByTurn.get(turnId) ?? 0) + 1);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        heliumCalls += 1;
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Very delicious')) {
          p.onTextDelta('อร่อยมาก');
          return { producedOutput: true, fullText: 'อร่อยมาก' };
        }
        if (utt.includes('Cancel only me')) {
          await new Promise<void>((resolve) => {
            releaseTurnA = resolve;
          });
          p.onTextDelta('ยกเลิกแค่เทิร์นนี้');
          return { producedOutput: true, fullText: 'ยกเลิกแค่เทิร์นนี้' };
        }
        if (utt.includes('ยังอยากฟังอยู่')) {
          await new Promise<void>((resolve) => {
            releaseTurnB = resolve;
          });
          p.onTextDelta('I still want to hear this!');
          return { producedOutput: true, fullText: 'I still want to hear this!' };
        }
        await new Promise<void>((resolve) => {
          releaseMutedTurn = resolve;
        });
        p.onTextDelta('กลับบ้านกันเถอะ');
        return { producedOutput: true, fullText: 'กลับบ้านกันเถอะ' };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(9600, 0x10));
        return {
          emittedAudio: true,
          totalBytes: 9600,
          chunkCount: 1,
          model: p.targetLang === 'th' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts',
        };
      },
    });

    // Turn 1 speaks "อร่อยมาก"
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Very delicious', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');
    const turn1 = completes[0];
    assert.ok(turn1);
    assert.equal(heliumCalls, 1);
    assert.ok((audioByTurn.get(turn1.turnId) ?? 0) >= 1);

    // Client reports playback started -> leaked speaker echo "อร่อยมาก" must be dropped BEFORE Helium!
    controller.onPlaybackState({
      state: 'started',
      turnId: turn1.turnId,
      remainingMs: 1500,
      hardwareTailMs: 400,
    });
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'อร่อยมาก', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(heliumCalls, 1, 'Speaker echo must be dropped without calling Helium');

    // End playback, then dispatch concurrent EN (turnA) + TH (turnB) turns and cancel ONLY turnA by turnId:
    // turnA audio must be suppressed while concurrent turnB still plays audio!
    controller.onPlaybackState({
      state: 'ended',
      turnId: turn1.turnId,
      hardwareTailMs: 100,
    });
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Cancel only me please', is_final: true, language: 'en' },
          { text: 'ยังอยากฟังอยู่นะ', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => releaseTurnA !== null && releaseTurnB !== null,
      2_000,
      'concurrent turns enter Helium'
    );
    const turnAId = inputTurnIds.get('turnA');
    const turnBId = inputTurnIds.get('turnB');
    assert.ok(turnAId && turnBId && turnAId !== turnBId);
    const sttSocketCountBeforeCancel = sttSockets.length;
    controller.onCancelPlayback(turnAId);
    releaseTurnA!();
    releaseTurnB!();
    await waitForCondition(() => completes.length === 3, 2_000, 'targeted cancel + survivor complete');
    assert.equal(audioByTurn.get(turnAId), undefined, 'Targeted turnA must have zero audio');
    assert.ok(
      (audioByTurn.get(turnBId) ?? 0) >= 1,
      'Concurrent turnB must still emit audio when onCancelPlayback targets turnA'
    );

    // Next turn muted mid-Helium-stream via onVoiceOutputUpdate(true)
    const activeSttSocket = await waitForSettledSttSocket(
      sttSockets,
      sttSocketCountBeforeCancel,
      'targeted cancel'
    );
    activeSttSocket.send(
      JSON.stringify({
        tokens: [
          { text: 'Let us go home now', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => releaseMutedTurn !== null, 2_000, 'Turn 4 enters Helium');
    controller.onVoiceOutputUpdate(true);
    releaseMutedTurn!();

    await waitForCondition(() => completes.length === 4, 2_000, 'Turn 4 completes silently');
    const lastComplete = completes[completes.length - 1];
    assert.ok(lastComplete);
    assert.equal(lastComplete.empty, false);
    assert.equal(audioByTurn.get(lastComplete.turnId), undefined);
    assert.equal(sonioxTtsConnections, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live routes gemini-4-neon with dynamic controller.model, Neon timeouts, and Helium fallback', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'gemini-4-neon',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => false,
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        p.onTextDelta('คิดถึงนะ');
        return { producedOutput: true, fullText: 'คิดถึงนะ' };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(4800, 0x16));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gemini-4-neon+gemini-3.8-tts'
    );
    controller.onVoiceOutputUpdate(true);
    assert.equal(controller.model, 'soniox-stt-rt-v6+gemini-4-neon-text');

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'I miss you', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Neon turn complete');

    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0]?.primaryProvider, 'gemini');
    assert.equal(streamCalls[0]?.primaryModel, 'gemini-4-neon');
    assert.equal(streamCalls[0]?.primaryThinkingLevel, ThinkingLevel.LOW);
    assert.equal(streamCalls[0]?.fallbackProvider, 'gemini');
    assert.equal(streamCalls[0]?.fallbackModel, 'gemini-4-helium');
    assert.equal(streamCalls[0]?.fallbackThinkingLevel, ThinkingLevel.LOW);
    assert.equal(streamCalls[0]?.openTimeoutMs, 11500);
    assert.equal(streamCalls[0]?.firstChunkTimeoutMs, 13500);
    assert.equal(streamCalls[0]?.fallbackOpenTimeoutMs, 9500);
    assert.equal(streamCalls[0]?.fallbackFirstChunkTimeoutMs, 10000);
    assert.equal(streamCalls[0]?.chunkStallTimeoutMs, 8000);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live Haiku 5.5 uses lazy Soniox tts-rt-v2 without GEMINI_API_KEY, falls back non-fatally when Gemini TTS key is revoked, and attributes Anthropic errors cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;
  const sonioxTtsTexts: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (typeof msg.text === 'string' && msg.text.length > 0) {
            sonioxTtsTexts.push(msg.text);
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(4800, 0x19).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);

  // Part A: Anthropic-only (no GEMINI_API_KEY) -> fallbackProvider: null, controller.model shows soniox-tts-rt-v2,
  // and Soniox TTS WS prewarms as primary and reuses the open socket on the first spoken turn!
  let controllerA: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  const restoreGeminiKey = withGeminiKey(undefined);
  try {
    const streamCallsA: StreamLiveTextTranslationParams[] = [];
    const outputsA: string[] = [];
    const audioA: string[] = [];
    const completesA: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const runtimeErrorsA: string[] = [];

    controllerA = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'claude-haiku-5-5',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputsA.push(text),
      onAudioChunk: (chunk) => audioA.push(chunk),
      onTurnComplete: (empty, turnId) => completesA.push({ turnId, empty }),
      onRuntimeError: (msg) => runtimeErrorsA.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => false,
      streamTextTranslation: async (p) => {
        streamCallsA.push(p);
        p.onTextDelta('ฝันดีนะ');
        return { producedOutput: true, fullText: 'ฝันดีนะ' };
      },
    });

    assert.equal(
      controllerA.model,
      'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
    );
    assert.ok(controllerA.model.startsWith('soniox-'));
    await waitForCondition(
      () => sonioxTtsConnections === 1,
      2_000,
      'Anthropic-only Soniox primary TTS WS prewarm'
    );

    requireWs(sttWs, 'STT A').send(
      JSON.stringify({
        tokens: [
          { text: 'Sweet dreams', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completesA.length === 1,
      2_000,
      'Haiku Anthropic-only turn complete'
    );

    assert.equal(completesA[0]?.empty, false);
    assert.equal(outputsA.join(''), 'ฝันดีนะ');
    assert.ok(audioA.length >= 1, 'Expected prewarmed Soniox primary TTS audio for Anthropic-only Haiku');
    assert.equal(sonioxTtsConnections, 1, 'Expected prewarmed Soniox TTS socket reuse');
    assert.deepEqual(sonioxTtsTexts, ['ฝันดีนะ']);
    assert.equal(runtimeErrorsA.length, 0);
    assert.equal(streamCallsA[0]?.primaryProvider, 'anthropic');
    assert.equal(streamCallsA[0]?.primaryModel, 'claude-haiku-5-5');
    assert.equal(streamCallsA[0]?.anthropicThinkingMode, 'disabled');
    assert.equal(streamCallsA[0]?.maxOutputTokens, 1024);
    assert.equal(streamCallsA[0]?.fallbackProvider, null);
    assert.equal(streamCallsA[0]?.fallbackModel, null);
  } finally {
    controllerA?.close();
    restoreGeminiKey();
  }

  // Part B: Haiku with revoked secondary Gemini key -> non-fatal lazy Soniox TTS fallback + Anthropic error attribution
  let controllerB: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let turnCall = 0;
    const streamCallsB: StreamLiveTextTranslationParams[] = [];
    const audioB: string[] = [];
    const completesB: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const runtimeErrorsB: string[] = [];
    const prevTtsConns = sonioxTtsConnections;

    controllerB = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'claude-haiku-5-5',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (chunk) => audioB.push(chunk),
      onTurnComplete: (empty, turnId) => completesB.push({ turnId, empty }),
      onRuntimeError: (msg) => runtimeErrorsB.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (p) => {
        streamCallsB.push(p);
        turnCall += 1;
        if (turnCall === 1) {
          // Succeeds text; primary Gemini streaming TTS throws 401 -> MUST NOT be fatal, falls back cleanly to lazy Soniox TTS!
          p.onTextDelta('อร่อยมากเลย');
          return { producedOutput: true, fullText: 'อร่อยมากเลย' };
        }
        if (turnCall === 2) {
          // Cross-provider Gemini fallback throws 403 after Haiku 529 (MUST NOT be fatal!)
          throw new Error('Gemini fallback failed: 403 PERMISSION_DENIED API_KEY_INVALID');
        }
        if (turnCall === 3) {
          // Non-fatal 529 overloaded_error (MUST NOT emit onRuntimeError and kill Auto Live!)
          throw new Error('Anthropic API (529 overloaded_error): Overloaded');
        }
        if (turnCall === 4) {
          // 400 invalid_request_error with later "invalid" word MUST NOT blame ANTHROPIC_API_KEY!
          throw new Error(
            'Anthropic API (400 invalid_request_error): invalid value for max_tokens'
          );
        }
        if (turnCall === 5) {
          // Fatal Anthropic 401 authentication_error -> MUST emit ANTHROPIC_API_KEY error
          throw new Error('Anthropic API (401 authentication_error): Invalid bearer token');
        }
        // Fatal Anthropic credit balance error -> MUST emit billing error (not API key error!)
        throw new Error('Anthropic API (400 invalid_request_error): Your credit balance is too low');
      },
      streamNativeSpeech: async () => {
        throw new Error('401 API_KEY_INVALID');
      },
    });

    assert.equal(
      controllerB.model,
      'soniox-stt-rt-v6+claude-haiku-5-5+gemini-3.8-tts'
    );
    assert.equal(sonioxTtsConnections, prevTtsConns);

    const sendPhrase = (text: string) =>
      sendSonioxUtterance(requireWs(sttWs, 'STT B'), text);

    // Turn 1: primary Gemini TTS fails 401 -> zero runtime errors, lazy Soniox TTS fallback delivers voice!
    sendPhrase('This tastes amazing');
    await waitForCondition(() => completesB.length === 1, 2_000, 'Turn 1');
    assert.equal(completesB[0]?.empty, false);
    assert.equal(streamCallsB[0]?.fallbackProvider, 'gemini');
    assert.equal(streamCallsB[0]?.fallbackModel, 'gemini-4-helium');
    assert.equal(runtimeErrorsB.length, 0);
    assert.ok(audioB.length >= 1, 'Expected lazy Soniox TTS fallback audio after revoked Gemini key');
    assert.equal(sonioxTtsConnections, prevTtsConns + 1);
    assert.ok(sonioxTtsTexts.includes('อร่อยมากเลย'));

    // Turn 2: secondary Gemini fallback auth failure -> zero runtime errors!
    sendPhrase('Where should we go next');
    await waitForCondition(() => completesB.length === 2, 2_000, 'Turn 2');
    assert.equal(runtimeErrorsB.length, 0);

    // Turn 3: transient Anthropic 529 -> zero runtime errors (no Auto Live reconnect storm!)
    sendPhrase('Are you ready now');
    await waitForCondition(() => completesB.length === 3, 2_000, 'Turn 3');
    assert.equal(runtimeErrorsB.length, 0);

    // Turn 4: 400 invalid_request_error containing "invalid" -> NOT escalated as fatal API-key error!
    sendPhrase('Hold on a second');
    await waitForCondition(() => completesB.length === 4, 2_000, 'Turn 4');
    assert.equal(runtimeErrorsB.length, 0);

    // Turn 5: primary Anthropic 401 -> fatal ANTHROPIC_API_KEY error reported
    sendPhrase('See you tonight');
    await waitForCondition(() => runtimeErrorsB.length === 1, 2_000, 'Turn 5 auth error');
    assert.match(runtimeErrorsB[0]!, /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(runtimeErrorsB[0]!, /GEMINI_API_KEY/);

    // Turn 6: primary Anthropic credit balance -> fatal billing error reported
    sendPhrase('Thank you very much');
    await waitForCondition(() => runtimeErrorsB.length === 2, 2_000, 'Turn 6 billing error');
    assert.match(runtimeErrorsB[1]!, /credit balance|spend limit/i);
    assert.doesNotMatch(runtimeErrorsB[1]!, /ANTHROPIC_API_KEY/);
  } finally {
    controllerB?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live GPT 6 Luna Fast dispatches OpenRouter priority tier, Gemini fallback metadata, and truthful OpenRouter runtime errors', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!req.url?.includes('tts')) {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let turnCall = 0;
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const runtimeErrors: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'gpt-6-luna-fast',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        turnCall += 1;
        if (turnCall === 1) {
          p.onTextDelta('สวัสดี');
          return { producedOutput: true, fullText: 'สวัสดี' };
        }
        if (turnCall === 2) {
          throw new Error('OpenRouter API (401): Invalid API key');
        }
        if (turnCall === 3) {
          throw new Error('OpenRouter API (402): Insufficient credits');
        }
        if (turnCall === 4) {
          throw new Error('OpenRouter API (429): Rate limit exceeded');
        }
        throw new Error('OPENROUTER_API_KEY is not configured.');
      },
    });

    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gpt-6-luna-fast-text'
    );

    const sendPhrase = (text: string) =>
      sendSonioxUtterance(requireWs(sttWs, 'STT'), text);

    sendPhrase('Hello there');
    await waitForCondition(() => completes.length === 1, 2_000, 'Luna turn 1');
    assert.equal(completes[0]?.empty, false);
    assert.equal(outputs.join(''), 'สวัสดี');
    assert.equal(runtimeErrors.length, 0);
    assert.equal(streamCalls[0]?.primaryProvider, 'openrouter');
    assert.equal(streamCalls[0]?.primaryModel, 'openai/gpt-6-luna');
    assert.equal(streamCalls[0]?.openrouterServiceTier, 'priority');
    assert.equal(streamCalls[0]?.maxOutputTokens, 1024);
    assert.equal(streamCalls[0]?.fallbackProvider, 'gemini');
    assert.equal(streamCalls[0]?.fallbackModel, 'gemini-4-helium');

    sendPhrase('One more thing');
    await waitForCondition(
      () => runtimeErrors.length === 1,
      2_000,
      'Luna auth error'
    );
    assert.match(runtimeErrors[0]!, /OPENROUTER_API_KEY/);
    assert.doesNotMatch(runtimeErrors[0]!, /GEMINI_API_KEY|ANTHROPIC_API_KEY/);

    sendPhrase('And again');
    await waitForCondition(
      () => runtimeErrors.length === 2,
      2_000,
      'Luna billing error'
    );
    assert.match(runtimeErrors[1]!, /OpenRouter.*billing/i);

    sendPhrase('One more');
    await waitForCondition(
      () => completes.length === 4,
      2_000,
      'Luna transient 429 completes'
    );
    assert.equal(runtimeErrors.length, 2);

    sendPhrase('Last one');
    await waitForCondition(
      () => runtimeErrors.length === 3,
      2_000,
      'Luna missing key error'
    );
    assert.match(
      runtimeErrors[2]!,
      /missing OPENROUTER_API_KEY|not configured/
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live skips Soniox fallback after partial Gemini TTS audio, releases audioSequencer for subsequent turns, and cancels active lazy fallbackTtsClient cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;
  const cancelledFallbackStreamIds: string[] = [];
  const startedFallbackStreamIds: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
            startedFallbackStreamIds.push(activeStreamId);
          }
          if (msg.cancel === true && typeof msg.stream_id === 'string') {
            cancelledFallbackStreamIds.push(msg.stream_id);
          }
          // Only finish the 3rd lazy fallback stream (Turn 5); Turns 3 & 4 intentionally stay open so cancel/mute aborts them!
          if (
            startedFallbackStreamIds.length === 3 &&
            msg.text_end === true &&
            activeStreamId
          ) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(4800, 0x31).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let ttsCallNum = 0;
    const seenCoalesceWaitMs: Array<number | undefined> = [];
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const runtimeErrors: string[] = [];
    let turn3Id: number | null = null;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) => {
        if (text.includes('Cancel active fallback')) {
          turn3Id = turnId;
        }
      },
      onOutputTranscript: () => {},
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      ttsPcmCoalesceMaxWaitMs: 35,
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Partial audio')) {
          p.onTextDelta('ได้ยินครึ่งหนึ่ง');
          return { producedOutput: true, fullText: 'ได้ยินครึ่งหนึ่ง' };
        }
        if (utt.includes('Next healthy')) {
          p.onTextDelta('เทิร์นถัดไปปกติ');
          return { producedOutput: true, fullText: 'เทิร์นถัดไปปกติ' };
        }
        if (utt.includes('Cancel active fallback')) {
          p.onTextDelta('ยกเลิกซอนิออกซ์');
          return { producedOutput: true, fullText: 'ยกเลิกซอนิออกซ์' };
        }
        if (utt.includes('Mute active fallback')) {
          p.onTextDelta('ปิดเสียงซอนิออกซ์');
          return { producedOutput: true, fullText: 'ปิดเสียงซอนิออกซ์' };
        }
        p.onTextDelta('กลับมาพูดได้ปกติ');
        return { producedOutput: true, fullText: 'กลับมาพูดได้ปกติ' };
      },
      streamNativeSpeech: async (p) => {
        seenCoalesceWaitMs.push(p.pcmCoalesceMaxWaitMs);
        ttsCallNum += 1;
        if (ttsCallNum === 1) {
          // Turn 1: Emit partial audio THEN fail mid-stream -> must NOT open Soniox fallback!
          p.onAudioChunk(makeFakePcmBase64(4800, 0x20));
          throw new Error('503 UNAVAILABLE mid-stream');
        }
        if (ttsCallNum === 2) {
          // Turn 2: Succeeds normally -> verifies audioSequencer did not deadlock after Turn 1's partial failure
          p.onAudioChunk(makeFakePcmBase64(4800, 0x21));
          return {
            emittedAudio: true,
            totalBytes: 4800,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        }
        // Turns 3, 4, 5: Fail before audio -> enters lazy fallbackTtsClient
        throw new Error('503 UNAVAILABLE before audio');
      },
    });

    const sendEn = (text: string) =>
      sendSonioxUtterance(requireWs(sttWs, 'STT'), text);

    // Turn 1: Mid-stream non-abort Gemini TTS error after emitting partial audio
    sendEn('Partial audio failure test');
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 partial error');
    assert.equal(completes[0]?.empty, false);
    assert.equal(audioByTurn.get(completes[0].turnId)?.length, 1);
    assert.equal(sonioxTtsConnections, 0, 'Must NOT open Soniox fallback after partial Gemini audio');
    assert.equal(runtimeErrors.length, 0);
    assert.equal(seenCoalesceWaitMs[0], 35);

    // Turn 2: Next turn plays cleanly (proves audioSequencer released cleanly)
    sendEn('Next healthy turn please');
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 after partial failure');
    assert.equal(completes[1]?.empty, false);
    assert.equal(audioByTurn.get(completes[1].turnId)?.length, 1);
    assert.equal(sonioxTtsConnections, 0);

    // Turn 3: Enters active lazy fallbackTtsClient -> cancel via targeted onCancelPlayback(turnId)
    sendEn('Cancel active fallback now');
    await waitForCondition(
      () => startedFallbackStreamIds.length === 1 && turn3Id !== null,
      2_000,
      'Turn 3 enters lazy fallbackTtsClient'
    );
    controller.onCancelPlayback(turn3Id!);
    await waitForCondition(
      () => completes.length === 3 && cancelledFallbackStreamIds.length === 1,
      2_000,
      'Turn 3 fallback cancelled cleanly'
    );
    assert.equal(completes[2]?.empty, false);
    assert.equal(audioByTurn.get(turn3Id!), undefined);

    // Turn 4: Enters active lazy fallbackTtsClient -> mute via onVoiceOutputUpdate(true)
    sendEn('Mute active fallback now');
    await waitForCondition(
      () => startedFallbackStreamIds.length === 2,
      2_000,
      'Turn 4 enters lazy fallbackTtsClient'
    );
    controller.onVoiceOutputUpdate(true);
    await waitForCondition(
      () => completes.length === 4 && cancelledFallbackStreamIds.length === 2,
      2_000,
      'Turn 4 fallback muted cleanly'
    );
    assert.equal(completes[3]?.empty, false);
    assert.equal(audioByTurn.get(completes[3].turnId), undefined);

    // Turn 5: Unmute and verify subsequent lazy fallback turn still completes and delivers audio without deadlock
    controller.onVoiceOutputUpdate(false);
    sendEn('Speak again after unmute');
    await waitForCondition(() => completes.length === 5, 2_000, 'Turn 5 after unmute');
    assert.equal(completes[4]?.empty, false);
    assert.ok((audioByTurn.get(completes[4].turnId)?.length ?? 0) >= 1);
    // Dirty sockets from cancelled fallback turns self-heal by detaching and
    // prewarming a spotless replacement before the next turn.
    assert.equal(sonioxTtsConnections, 3);
    assert.equal(runtimeErrors.length, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live with proTts=soniox-tts-rt-v2 prewarms WS, pipelines Thai combining-mark-safe & whitespace-preserving chunks, cancels on mid-stream reject, and falls back to Gemini 3.8 streaming TTS safely', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;
  const ttsFramesByStream = new Map<string, Array<Record<string, unknown>>>();
  const cancelledStreamIds: string[] = [];
  let streamOrder = 0;
  let ttsScenario: 'normal' | 'fail-error' | 'zero-audio' | 'partial-then-error' =
    'normal';

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          const sid = typeof msg.stream_id === 'string' ? msg.stream_id : '';
          if (sid) {
            const list = ttsFramesByStream.get(sid) ?? [];
            list.push(msg);
            ttsFramesByStream.set(sid, list);
          }
          if (msg.model && sid) {
            streamOrder += 1;
          }
          if (msg.cancel === true && sid) {
            cancelledStreamIds.push(sid);
            return;
          }
          if (msg.text_end === true && sid) {
            if (ttsScenario === 'fail-error') {
              ws.send(
                JSON.stringify({
                  stream_id: sid,
                  error_code: 503,
                  error_message: 'Soniox TTS temporarily unavailable',
                })
              );
              return;
            }
            if (ttsScenario === 'zero-audio') {
              ws.send(
                JSON.stringify({
                  stream_id: sid,
                  audio_end: true,
                })
              );
              return;
            }
            if (ttsScenario === 'partial-then-error') {
              ws.send(
                JSON.stringify({
                  stream_id: sid,
                  audio: Buffer.alloc(4800, 0x41).toString('base64'),
                })
              );
              ws.send(
                JSON.stringify({
                  stream_id: sid,
                  error_code: 500,
                  error_message: 'Mid-stream drop after audio',
                })
              );
              return;
            }
            ws.send(
              JSON.stringify({
                stream_id: sid,
                audio: Buffer.alloc(4800, 0x35).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const geminiFallbackCalls: StreamNativeSpeechParams[] = [];
    const outputsByTurn = new Map<number, string>();
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const progressTurnIds: number[] = [];
    const runtimeErrors: string[] = [];
    let observedStreamStartDuringText = false;

    const thaiPrefix47 = 'วันนี้เราไปเที่ยวทะเลด้วยกันแล้วแวะกินข้าวอร่อย'.slice(0, 47);
    assert.equal(thaiPrefix47.length, 47);
    const longThaiTail = `${thaiPrefix47}ข\u0E34\u0E48มากเลยนะ`;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onTurnProgress: (turnId) => progressTurnIds.push(turnId),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Let us eat some delicious Thai food')) {
          p.onTextDelta('เดี๋ยวไปกินข้าว');
          await waitForCondition(
            () => streamOrder >= 1,
            1_000,
            'Soniox TTS stream opens during text streaming'
          );
          observedStreamStartDuringText = true;
          p.onTextDelta(longThaiTail);
          return {
            producedOutput: true,
            fullText: `เดี๋ยวไปกินข้าว${longThaiTail}`,
          };
        }
        if (utt.includes('สวัสดีตอนเช้า')) {
          p.onTextDelta('Good morning ');
          await new Promise((r) => setTimeout(r, 15));
          p.onTextDelta('how are you feeling today ');
          await new Promise((r) => setTimeout(r, 15));
          p.onTextDelta('my love?');
          return {
            producedOutput: true,
            fullText: 'Good morning how are you feeling today my love?',
          };
        }
        if (utt.includes('Leak directive mid stream')) {
          p.onTextDelta('เดี๋ยวไปกินข้าวกันนะ ');
          await waitForCondition(
            () => streamOrder >= 3,
            1_000,
            'Turn 3 Soniox stream opens before rejection'
          );
          p.onTextDelta('[Translate English -> Thai]');
          if (p.signal?.aborted) throw new Error('aborted');
          return {
            producedOutput: true,
            fullText: 'เดี๋ยวไปกินข้าวกันนะ [Translate English -> Thai]',
          };
        }
        if (utt.includes('Soniox error fallback')) {
          p.onTextDelta('เดี๋ยวเจอกันตอนเย็นนะ');
          return { producedOutput: true, fullText: 'เดี๋ยวเจอกันตอนเย็นนะ' };
        }
        if (utt.includes('Soniox zero audio fallback')) {
          p.onTextDelta('พรุ่งนี้ไปทะเลกันไหม');
          return { producedOutput: true, fullText: 'พรุ่งนี้ไปทะเลกันไหม' };
        }
        p.onTextDelta('ได้ยินเสียงครึ่งหนึ่งแล้ว');
        return { producedOutput: true, fullText: 'ได้ยินเสียงครึ่งหนึ่งแล้ว' };
      },
      streamNativeSpeech: async (p) => {
        geminiFallbackCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x55));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gemini-4-helium+soniox-tts-rt-v2'
    );
    await waitForCondition(
      () => sonioxTtsConnections === 1,
      2_000,
      'Soniox primary TTS prewarm at startup'
    );

    const sendUtterance = (text: string, language: 'en' | 'th') =>
      sendSonioxUtterance(requireWs(sttWs, 'STT'), text, language);

    // Turn 1: Pipelined Thai streaming with combining-mark-safe chunking via extractStreamingTtsChunk
    sendUtterance('Let us eat some delicious Thai food together', 'en');
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');
    assert.equal(completes[0]?.empty, false);
    assert.equal(observedStreamStartDuringText, true);
    assert.equal(geminiFallbackCalls.length, 0);
    assert.ok((audioByTurn.get(completes[0].turnId)?.length ?? 0) >= 1);

    const turn1Frames = Array.from(ttsFramesByStream.values())[0] ?? [];
    const turn1Texts = turn1Frames.flatMap((f) =>
      typeof f.text === 'string' && f.text.length > 0 ? [f.text] : []
    );
    assert.equal(turn1Texts.length, 3, `Expected opening + combining-safe chunk + remainder, got: ${JSON.stringify(turn1Texts)}`);
    assert.equal(turn1Texts[0], 'เดี๋ยวไปกินข้าว');
    assert.equal(turn1Texts[1], `${thaiPrefix47}ข\u0E34\u0E48`);
    assert.equal(turn1Texts[2], 'มากเลยนะ');
    assert.equal(turn1Frames[turn1Frames.length - 1]?.text_end, true);

    // Turn 2: Pipelined English streaming preserves trailing whitespace between chunks
    sendUtterance('สวัสดีตอนเช้าวันนี้สบายดีไหม', 'th');
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 complete');
    assert.equal(completes[1]?.empty, false);
    assert.equal(geminiFallbackCalls.length, 0);
    const turn2Frames = Array.from(ttsFramesByStream.values())[1] ?? [];
    const turn2ConcatText = turn2Frames
      .flatMap((f) => (typeof f.text === 'string' ? [f.text] : []))
      .join('');
    assert.equal(
      turn2ConcatText,
      'Good morning how are you feeling today my love?'
    );
    assert.equal(turn2Frames[1]?.text, 'Good morning ');

    // Turn 3: Mid-stream validation rejection immediately cancels Soniox TTS stream & skips Gemini fallback
    sendUtterance('Leak directive mid stream please', 'en');
    await waitForCondition(
      () => completes.length === 3 && cancelledStreamIds.length === 1,
      2_000,
      'Turn 3 mid-stream reject cancels Soniox TTS'
    );
    assert.equal(completes[2]?.empty, true);
    assert.equal(audioByTurn.get(completes[2].turnId), undefined);
    assert.equal(geminiFallbackCalls.length, 0);

    // Turn 4: Primary Soniox TTS error -> falls back cleanly to streamNativeSpeech with full validated text
    ttsScenario = 'fail-error';
    sendUtterance('Soniox error fallback test', 'en');
    await waitForCondition(() => completes.length === 4, 2_000, 'Turn 4 Gemini fallback on error');
    const turn4 = completes[3];
    assert.ok(turn4);
    assert.equal(turn4.empty, false);
    assert.equal(geminiFallbackCalls.length, 1);
    assert.equal(geminiFallbackCalls[0]?.text, 'เดี๋ยวเจอกันตอนเย็นนะ');
    assert.ok((audioByTurn.get(turn4.turnId)?.length ?? 0) >= 1);
    assert.ok(progressTurnIds.filter((id) => id === turn4.turnId).length >= 3);

    // Turn 5: Primary Soniox TTS yields 0 audio -> falls back cleanly to streamNativeSpeech
    ttsScenario = 'zero-audio';
    sendUtterance('Soniox zero audio fallback test', 'en');
    await waitForCondition(() => completes.length === 5, 2_000, 'Turn 5 Gemini fallback on 0 audio');
    assert.equal(completes[4]?.empty, false);
    assert.equal(geminiFallbackCalls.length, 2);
    assert.equal(geminiFallbackCalls[1]?.text, 'พรุ่งนี้ไปทะเลกันไหม');
    assert.ok((audioByTurn.get(completes[4].turnId)?.length ?? 0) >= 1);

    // Turn 6: Partial Soniox audio before error -> does NOT double-speak via Gemini fallback
    ttsScenario = 'partial-then-error';
    sendUtterance('Partial audio then drop', 'en');
    await waitForCondition(() => completes.length === 6, 2_000, 'Turn 6 partial audio complete');
    assert.equal(completes[5]?.empty, false);
    assert.equal(geminiFallbackCalls.length, 2, 'Must NOT call Gemini fallback after partial Soniox audio');
    assert.ok((audioByTurn.get(completes[5].turnId)?.length ?? 0) >= 1);
    // Cancelled/errored Soniox TTS streams dirty their socket, so each self-heal
    // detaches it and prewarms a clean replacement socket for the following turn.
    assert.equal(sonioxTtsConnections, 4, 'Expected self-healed fresh Soniox TTS socket after dirty turns');
    assert.equal(runtimeErrors.length, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }

  // Part B: Anthropic Haiku 5.5 + explicit proTts=soniox-tts-rt-v2 -> Soniox fails -> revoked Gemini fallback key
  // MUST NOT escalate 401/403 to onRuntimeError!
  const serverB = http.createServer();
  const wssB = new WebSocketServer({ noServer: true });
  let sttWsB: WebSocket | null = null;
  serverB.on('upgrade', (req, socket, head) => {
    wssB.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (msg.text_end === true && typeof msg.stream_id === 'string') {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                error_code: 503,
                error_message: 'Soniox TTS unavailable',
              })
            );
          }
        });
      } else {
        sttWsB = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });
  const portB = await listenEphemeral(serverB);
  let controllerB: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completesB: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const runtimeErrorsB: string[] = [];
    let geminiFallbackAttempts = 0;

    controllerB = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'claude-haiku-5-5',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completesB.push({ turnId, empty }),
      onRuntimeError: (msg) => runtimeErrorsB.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${portB}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${portB}/tts-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (p) => {
        p.onTextDelta('อร่อยมากเลยนะ');
        return { producedOutput: true, fullText: 'อร่อยมากเลยนะ' };
      },
      streamNativeSpeech: async () => {
        geminiFallbackAttempts += 1;
        throw new Error('401 API_KEY_INVALID');
      },
    });

    assert.equal(
      controllerB.model,
      'soniox-stt-rt-v6+claude-haiku-5-5+soniox-tts-rt-v2'
    );
    requireWs(sttWsB, 'STT B').send(
      JSON.stringify({
        tokens: [
          { text: 'This tastes so good', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completesB.length === 1, 2_000, 'Anthropic fallback turn complete');
    assert.equal(completesB[0]?.empty, false);
    assert.equal(geminiFallbackAttempts, 1);
    assert.equal(
      runtimeErrorsB.length,
      0,
      'Revoked Gemini fallback key must NEVER escalate on Anthropic primary session'
    );
  } finally {
    controllerB?.close();
    wssB.close();
    await closeServer(serverB);
  }
});

test('Pro Live with proTts=soniox-tts-rt-v2 prewarms on unmute from textOnly and cancels active Soniox TTS on onCancelPlayback and onVoiceOutputUpdate(true) without deadlocking audioSequencer', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttSockets: WebSocket[] = [];
  let sonioxTtsConnections = 0;
  const startedStreams: Array<{ streamId: string; text: string }> = [];
  const cancelledStreamIds: string[] = [];
  const heldStreamSockets = new Map<string, WebSocket>();

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        let currentStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          const sid = typeof msg.stream_id === 'string' ? msg.stream_id : '';
          if (msg.model && sid) {
            currentStreamId = sid;
          }
          if (typeof msg.text === 'string' && msg.text.length > 0 && sid) {
            if (!startedStreams.some((s) => s.streamId === sid)) {
              startedStreams.push({ streamId: sid, text: msg.text });
            }
          }
          if (msg.cancel === true && sid) {
            cancelledStreamIds.push(sid);
            heldStreamSockets.delete(sid);
            return;
          }
          if (msg.text_end === true && sid) {
            const info = startedStreams.find((s) => s.streamId === sid);
            // Hold cancel/mute turns open until client cancels them; finish survivor & recovery turns immediately!
            if (
              info &&
              (info.text.includes('ยกเลิกเฉพาะเทิร์น') ||
                info.text.includes('ยกเลิกทั้งหมด') ||
                info.text.includes('ปิดเสียงทันที'))
            ) {
              heldStreamSockets.set(sid, ws);
              return;
            }
            ws.send(
              JSON.stringify({
                stream_id: sid || currentStreamId,
                audio: Buffer.alloc(4800, 0x39).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        sttSockets.push(ws);
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let geminiFallbackCalls = 0;
    const inputTurnIds = new Map<string, number>();
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let releaseSurvivor: (() => void) | null = null;

    // Start in textOnly: true -> must NOT prewarm Soniox TTS WS yet
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) => {
        if (text.includes('Cancel target stream')) inputTurnIds.set('target', turnId);
        if (text.includes('ยังเล่นต่อได้นะ')) inputTurnIds.set('survivor', turnId);
      },
      onOutputTranscript: () => {},
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Cancel target stream')) {
          p.onTextDelta('ยกเลิกเฉพาะเทิร์นนี้');
          return { producedOutput: true, fullText: 'ยกเลิกเฉพาะเทิร์นนี้' };
        }
        if (utt.includes('ยังเล่นต่อได้นะ')) {
          await new Promise<void>((resolve) => {
            releaseSurvivor = resolve;
          });
          p.onTextDelta('This concurrent turn still speaks!');
          return {
            producedOutput: true,
            fullText: 'This concurrent turn still speaks!',
          };
        }
        if (utt.includes('Cancel global stream')) {
          p.onTextDelta('ยกเลิกทั้งหมดตอนนี้');
          return { producedOutput: true, fullText: 'ยกเลิกทั้งหมดตอนนี้' };
        }
        if (utt.includes('Mute active stream')) {
          p.onTextDelta('ปิดเสียงทันทีตอนนี้');
          return { producedOutput: true, fullText: 'ปิดเสียงทันทีตอนนี้' };
        }
        p.onTextDelta('กลับมาพูดได้ปกติแล้ว');
        return { producedOutput: true, fullText: 'กลับมาพูดได้ปกติแล้ว' };
      },
      streamNativeSpeech: async () => {
        geminiFallbackCalls += 1;
        return {
          emittedAudio: false,
          totalBytes: 0,
          chunkCount: 0,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.equal(controller.model, 'soniox-stt-rt-v6+gemini-4-helium-text');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sonioxTtsConnections, 0, 'Must NOT prewarm Soniox TTS while textOnly=true');

    // Unmute -> prewarms Soniox TTS WS immediately and updates model string
    controller.onVoiceOutputUpdate(false);
    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+gemini-4-helium+soniox-tts-rt-v2'
    );
    await waitForCondition(
      () => sonioxTtsConnections === 1,
      2_000,
      'Soniox TTS prewarm on unmute'
    );

    // 1. Targeted onCancelPlayback(turnId) cancels active Soniox stream while concurrent lane still plays
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Cancel target stream now', is_final: true, language: 'en' },
          { text: 'ยังเล่นต่อได้นะ', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () =>
        heldStreamSockets.size === 1 &&
        releaseSurvivor !== null &&
        inputTurnIds.has('target') &&
        inputTurnIds.has('survivor'),
      2_000,
      'target stream held and survivor ready'
    );
    const targetId = inputTurnIds.get('target')!;
    const survivorId = inputTurnIds.get('survivor')!;
    const sttSocketsBeforeTargetCancel = sttSockets.length;
    controller.onCancelPlayback(targetId);
    releaseSurvivor!();

    await waitForCondition(
      () => completes.length === 2 && cancelledStreamIds.length === 1,
      2_000,
      'targeted cancel + survivor complete'
    );
    assert.equal(audioByTurn.get(targetId), undefined);
    assert.ok((audioByTurn.get(survivorId)?.length ?? 0) >= 1);
    assert.equal(geminiFallbackCalls, 0);

    // 2. Global onCancelPlayback() cancels active Soniox primary stream without Gemini fallback
    const activeSocketAfterTargetCancel = await waitForSettledSttSocket(
      sttSockets,
      sttSocketsBeforeTargetCancel,
      'targeted cancel'
    );
    activeSocketAfterTargetCancel.send(
      JSON.stringify({
        tokens: [
          { text: 'Cancel global stream now', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => heldStreamSockets.size === 1,
      2_000,
      'global cancel turn held'
    );
    const sttSocketsBeforeGlobalCancel = sttSockets.length;
    controller.onCancelPlayback();
    await waitForCondition(
      () => completes.length === 3 && cancelledStreamIds.length === 2,
      2_000,
      'global cancel completes'
    );
    assert.equal(completes[2]?.empty, false);
    assert.equal(audioByTurn.get(completes[2].turnId), undefined);
    assert.equal(geminiFallbackCalls, 0);

    // 3. Mid-stream onVoiceOutputUpdate(true) cancels active Soniox primary stream without deadlock
    const activeSocketAfterGlobalCancel = await waitForSettledSttSocket(
      sttSockets,
      sttSocketsBeforeGlobalCancel,
      'global cancel'
    );
    activeSocketAfterGlobalCancel.send(
      JSON.stringify({
        tokens: [
          { text: 'Mute active stream now', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => heldStreamSockets.size === 1,
      2_000,
      'mute turn held'
    );
    controller.onVoiceOutputUpdate(true);
    assert.equal(controller.model, 'soniox-stt-rt-v6+gemini-4-helium-text');
    await waitForCondition(
      () => completes.length === 4 && cancelledStreamIds.length === 3,
      2_000,
      'mute completes'
    );
    assert.equal(completes[3]?.empty, false);
    assert.equal(audioByTurn.get(completes[3].turnId), undefined);
    assert.equal(geminiFallbackCalls, 0);

    // 4. Unmute and verify next turn speaks cleanly through audioSequencer (no deadlock!)
    controller.onVoiceOutputUpdate(false);
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Speak again smoothly please', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 5, 2_000, 'recovery turn complete');
    assert.equal(completes[4]?.empty, false);
    assert.ok((audioByTurn.get(completes[4].turnId)?.length ?? 0) >= 1);
    // Three cancelled Soniox TTS turns (targeted/global cancel + mute) each triggered
    // dirty-socket self-heal + prewarm, so the recovery turn runs on the 4th socket.
    assert.equal(sonioxTtsConnections, 4);
    assert.equal(geminiFallbackCalls, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live with proTts=soniox-tts-rt-v2 speaks complete prefix + tail when unmuted mid-stream after opening buffer release', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;
  const ttsTextFrames: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.text === 'string' && msg.text.length > 0) {
            ttsTextFrames.push(msg.text);
          }
          if (msg.text_end === true && typeof msg.stream_id === 'string') {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x42).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let releaseTail: (() => void) | null = null;
    const emittedOutputs: string[] = [];
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'th-to-en',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => emittedOutputs.push(text),
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        // Opening buffer releases while still muted (textOnly=true)
        p.onTextDelta('Good evening ');
        await new Promise<void>((resolve) => {
          releaseTail = resolve;
        });
        // User unmuted before subsequent deltas arrive
        p.onTextDelta('how was your day ');
        p.onTextDelta('today?');
        return {
          producedOutput: true,
          fullText: 'Good evening how was your day today?',
        };
      },
    });

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'สวัสดีตอนเย็นวันนี้เป็นยังไงบ้าง', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => emittedOutputs.join('').includes('Good evening ') && releaseTail !== null,
      2_000,
      'opening buffer released while muted'
    );
    assert.equal(sonioxTtsConnections, 0, 'No Soniox TTS WS before unmute');

    // Unmute mid-stream after opening buffer already released
    controller.onVoiceOutputUpdate(false);
    releaseTail!();

    await waitForCondition(() => completes.length === 1, 2_000, 'mid-stream unmute turn complete');
    assert.equal(completes[0]?.empty, false);
    assert.ok((audioByTurn.get(completes[0].turnId)?.length ?? 0) >= 1);
    assert.equal(sonioxTtsConnections, 1);
    assert.equal(
      ttsTextFrames.join(''),
      'Good evening how was your day today?',
      'Must speak complete sentence (prefix + later deltas), not drop opening prefix'
    );
    assert.equal(
      ttsTextFrames[0],
      'Good evening how was your day ',
      'First Soniox TTS frame after mid-stream unmute must include opening prefix and preserve trailing whitespace'
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live decouples TTS from per-lane MT queue while preserving strict turn-ordered audio playback', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    let releaseTurn1Tts: (() => void) | null = null;
    let turn1TtsStarted = false;
    let turn2MtCompletedBeforeTurn1TtsFinished = false;
    let turn1TtsFinished = false;
    const emittedAudioOrder: number[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        emittedAudioOrder.push(turnId);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('First slow voice turn')) {
          p.onTextDelta('เทิร์นแรกเสียงช้า');
          return {
            producedOutput: true,
            fullText: 'เทิร์นแรกเสียงช้า',
            model: 'gemini-4-helium',
            usedFallback: false,
            ttftMs: 5,
            durationMs: 10,
          };
        }
        p.onTextDelta('เทิร์นสองเร็วมาก');
        if (!turn1TtsFinished) {
          turn2MtCompletedBeforeTurn1TtsFinished = true;
        }
        return {
          producedOutput: true,
          fullText: 'เทิร์นสองเร็วมาก',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
      streamNativeSpeech: async (p) => {
        if (p.text.includes('เทิร์นแรก')) {
          turn1TtsStarted = true;
          await new Promise<void>((resolve) => {
            releaseTurn1Tts = resolve;
          });
          p.onAudioChunk(makeFakePcmBase64(4800, 0x11));
          turn1TtsFinished = true;
          return {
            emittedAudio: true,
            totalBytes: 4800,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        }
        // Turn 2's TTS finishes IMMEDIATELY while Turn 1's TTS is still blocked!
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    // Send Turn 1 and wait until it enters slow Gemini TTS
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'First slow voice turn', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => turn1TtsStarted, 2_000, 'Turn 1 enters slow TTS');

    // Send Turn 2 on the SAME lane while Turn 1's TTS is still blocked ->
    // Turn 2's MT MUST complete immediately without waiting for Turn 1's TTS!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Second fast voice turn', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => turn2MtCompletedBeforeTurn1TtsFinished,
      2_000,
      'Turn 2 completes MT while Turn 1 TTS is still in flight'
    );
    // Allow Turn 2's fast TTS microtask to settle; audio must STILL wait behind Turn 1!
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      emittedAudioOrder,
      [],
      'Turn 2 audio must NEVER jump ahead of Turn 1 while Turn 1 TTS is pending'
    );

    releaseTurn1Tts!();
    await waitForCondition(() => completes.length === 2, 2_000, 'Both turns complete');
    assert.deepEqual(emittedAudioOrder, [1, 2]);
    assert.deepEqual(
      completes.map((c) => c.turnId),
      [1, 2]
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live enforces reverse queue shedding (MAX_PENDING_TURNS_PER_LANE=3), rolling median RTF>1 load shedding, and fallback health events', async () => {
  assert.equal(MAX_PENDING_TURNS_PER_LANE, 3);
  assert.equal(MAX_SONIOX_WS_BUFFERED_BYTES, 96_000);
  assert.equal(SONIOX_STT_ASR_STALL_TIMEOUT_MS, 12_000);

  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controllerA: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let controllerB: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    // Part A: Reverse queue shedding + queue-depth shedLoad + model_fallback + tts_fallback health events
    let releaseTurn1Mt: (() => void) | null = null;
    const translatedUtterances: Array<{ utt: string; shedLoad?: boolean }> = [];
    const healthEventsA: LiveHealthEvent[] = [];
    const completesA: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controllerA = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'gemini-4-neon',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completesA.push({ turnId, empty }),
      onHealthEvent: (ev) => healthEventsA.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        translatedUtterances.push({ utt, shedLoad: p.shedLoad });
        if (utt.includes('Turn one running')) {
          await new Promise<void>((resolve) => {
            releaseTurn1Mt = resolve;
          });
          p.onTextDelta('เทิร์นหนึ่งกำลังทำงาน');
          return {
            producedOutput: true,
            fullText: 'เทิร์นหนึ่งกำลังทำงาน',
            model: 'gemini-4-neon',
            usedFallback: false,
            ttftMs: 5,
            durationMs: 20,
          };
        }
        if (utt.includes('Turn three pending')) {
          p.onTextDelta('เทิร์นสามสำรอง');
          return {
            producedOutput: true,
            fullText: 'เทิร์นสามสำรอง',
            model: 'gemini-3.5-flash-lite',
            usedFallback: true,
            ttftMs: 5,
            durationMs: 20,
          };
        }
        p.onTextDelta('เทิร์นสี่ล่าสุด');
        return {
          producedOutput: true,
          fullText: 'เทิร์นสี่ล่าสุด',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 20,
        };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(4800, 0x12));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          // Simulate internal TTS model fallback on Turn 4
          model: p.text.includes('เทิร์นสี่')
            ? 'gemini-3.8-flash-lite-tts'
            : 'gemini-3.8-flash-tts',
        };
      },
    });

    const sendEn = (ws: WebSocket, text: string) =>
      sendSonioxUtterance(ws, text);

    const wsA = requireWs(sttWs, 'STT A');
    // Turn 1 starts MT and holds; Turns 2 & 3 fill pending (total=3); Turn 4 supersedes OLDEST unstarted Turn 2!
    sendEn(wsA, 'Turn one running');
    await waitForCondition(() => releaseTurn1Mt !== null, 2_000, 'Turn 1 enters MT');
    sendEn(wsA, 'Turn two oldest queued');
    sendEn(wsA, 'Turn three pending');
    sendEn(wsA, 'Turn four newest live');

    await waitForCondition(
      () => completesA.some((c) => c.turnId === 2 && c.empty === true),
      2_000,
      'Oldest unstarted Turn 2 superseded immediately'
    );
    assert.ok(
      healthEventsA.some((e) => e.code === 'queue_busy' && e.severity === 'warn'),
      'Expected queue_busy warn health event when superseding oldest queued turn'
    );

    releaseTurn1Mt!();
    await waitForCondition(() => completesA.length === 4, 2_000, 'Turns 1, 3, 4 complete');

    // Turn 2 must NEVER have entered MT; Turns 1, 3, 4 all translated
    assert.equal(
      translatedUtterances.some((t) => t.utt.includes('Turn two')),
      false,
      'Superseded oldest Turn 2 must never enter MT'
    );
    assert.deepEqual(
      translatedUtterances.map((t) => t.utt),
      ['Turn one running', 'Turn three pending', 'Turn four newest live']
    );
    // Turn 3 started while pending queue depth was 2 (>= 2) -> shedLoad: true + rtf_shedding health event!
    assert.equal(translatedUtterances[0]?.shedLoad, false);
    assert.equal(translatedUtterances[1]?.shedLoad, true);
    assert.ok(
      healthEventsA.some((e) => e.code === 'rtf_shedding' && e.severity === 'info'),
      'Expected rtf_shedding info health event'
    );
    assert.ok(
      healthEventsA.some((e) => e.code === 'model_fallback' && e.severity === 'info'),
      'Expected model_fallback info health event when usedFallback=true'
    );
    assert.ok(
      healthEventsA.some((e) => e.code === 'tts_fallback' && e.severity === 'info'),
      'Expected tts_fallback info health event on TTS model fallback'
    );
    controllerA.close();
    controllerA = null;

    // Part B: Rolling median RTF > 1.0 triggers shedLoad even on an idle queue (queue depth = 1)
    const shedFlagsB: Array<boolean | undefined> = [];
    const healthEventsB: LiveHealthEvent[] = [];
    const completesB: number[] = [];

    controllerB = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'gemini-4-neon',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completesB.push(turnId),
      onHealthEvent: (ev) => healthEventsB.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        shedFlagsB.push(p.shedLoad);
        if (shedFlagsB.length === 1) {
          p.onTextDelta('ช้ากว่าเวลาจริง');
          return {
            producedOutput: true,
            fullText: 'ช้ากว่าเวลาจริง',
            model: 'gemini-4-neon',
            usedFallback: false,
            ttftMs: 400,
            // 2500ms latency on 1000ms utterance -> RTF = 2.5 > 1.0
            durationMs: 2500,
          };
        }
        p.onTextDelta('เร็วทันเวลาแล้ว');
        return {
          producedOutput: true,
          fullText: 'เร็วทันเวลาแล้ว',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 80,
          durationMs: 200,
        };
      },
    });

    const wsB = requireWs(sttWs, 'STT B');
    sendEn(wsB, 'First slow latency turn');
    await waitForCondition(() => completesB.length === 1, 2_000, 'RTF Turn 1 complete');
    sendEn(wsB, 'Second turn should shed load');
    await waitForCondition(() => completesB.length === 2, 2_000, 'RTF Turn 2 complete');

    assert.deepEqual(shedFlagsB, [false, true]);
    assert.ok(
      healthEventsB.some((e) => e.code === 'rtf_shedding' && e.severity === 'info'),
      'Expected rtf_shedding health event when rolling median RTF > 1.0'
    );
  } finally {
    controllerA?.close();
    controllerB?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live detects deaf-ASR output-gap stall despite pongs, emits asr_stall, recycles Soniox WS, and stays healthy when total_audio_proc_ms advances', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];
  let firstSocketClosed = false;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      const idx = sttSockets.length;
      sttSockets.push(ws);
      ws.on('close', () => {
        if (idx === 0) firstSocketClosed = true;
      });
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (text.startsWith('{')) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          // Connection #1 keeps answering pongs while staying completely deaf (no tokens / no total_audio_proc_ms)!
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let audioFeedInterval: ReturnType<typeof setInterval> | null = null;
  try {
    const healthEvents: LiveHealthEvent[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let runtimeCloseCount = 0;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {
        runtimeCloseCount += 1;
      },
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttAsrStallTimeoutMs: 110,
      sttStaleTimeoutMs: 5_000,
      streamTextTranslation: async (p) => {
        p.onTextDelta('กลับมาทำงานแล้วนะ');
        return {
          producedOutput: true,
          fullText: 'กลับมาทำงานแล้วนะ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
    });

    assert.equal(sttSockets.length, 1);
    const nonSilentFrame = makeNonSilentPcmBase64(3200);
    // Stream active non-silent audio continuously while socket #1 only sends pongs
    audioFeedInterval = setInterval(() => {
      controller?.sendAudioBase64(nonSilentFrame);
    }, 25);

    await waitForCondition(
      () =>
        sttSockets.length >= 2 &&
        firstSocketClosed &&
        healthEvents.some((e) => e.code === 'asr_stall' && e.severity === 'warn'),
      2_000,
      'deaf-ASR stall detected and Soniox WS recycled'
    );
    assert.equal(
      runtimeCloseCount,
      0,
      'Transparent STT recycle on asr_stall must NOT drop the live session'
    );

    // On socket #2, advance total_audio_proc_ms -> must NOT emit another asr_stall!
    const stallCountAfterRecycle = healthEvents.filter(
      (e) => e.code === 'asr_stall'
    ).length;
    const ws2 = sttSockets[1]!;
    let procMs = 100;
    const procTimer = setInterval(() => {
      procMs += 100;
      if (ws2.readyState === WebSocket.OPEN) {
        ws2.send(JSON.stringify({ tokens: [], total_audio_proc_ms: procMs }));
      }
    }, 35);
    await new Promise((r) => setTimeout(r, 180));
    clearInterval(procTimer);
    clearInterval(audioFeedInterval);
    audioFeedInterval = null;

    assert.equal(
      healthEvents.filter((e) => e.code === 'asr_stall').length,
      stallCountAfterRecycle,
      'Advancing total_audio_proc_ms must prevent false asr_stall'
    );

    // Socket #2 continues translating speech cleanly
    ws2.send(
      JSON.stringify({
        tokens: [
          { text: 'We are back online', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Recovered turn complete');
    assert.equal(completes[0]?.empty, false);
  } finally {
    if (audioFeedInterval) clearInterval(audioFeedInterval);
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live enforces confirmed-ASR barge-in, echo-oscillation circuit breaker (echo_leak), and manual-mode playback echo protection', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttSockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      sttSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          ws.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controllerAuto: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let controllerManual: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    // Part A: Confirmed-ASR barge-in & consecutive-turn echo-oscillation circuit breaker
    const bargeIns: LiveBargeInEvent[] = [];
    const healthEvents: LiveHealthEvent[] = [];
    const inputFrames: Array<{ text: string; turnId: number; meta?: LiveInputTranscriptMeta }> = [];
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    let mtCalls = 0;
    let turn1OutputTurnId = 0;
    let turn1TtsEntered = false;
    const turn1TtsGate = { release: () => {} };
    const turn1TtsGatePromise = new Promise<void>((resolve) => {
      turn1TtsGate.release = resolve;
    });

    controllerAuto = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        devConfig: { bargeInEnabled: true },
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId, meta) =>
        inputFrames.push({ text, turnId, meta }),
      onOutputTranscript: (_text, turnId) => {
        if (turn1OutputTurnId === 0) turn1OutputTurnId = turnId;
      },
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onBargeIn: (ev) => bargeIns.push(ev),
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        mtCalls += 1;
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Let us have dinner')) {
          p.onTextDelta('ไปกินข้าวเย็นด้วยกันนะ');
          return {
            producedOutput: true,
            fullText: 'ไปกินข้าวเย็นด้วยกันนะ',
            model: 'gemini-4-helium',
            usedFallback: false,
            ttftMs: 5,
            durationMs: 10,
          };
        }
        p.onTextDelta('รอเดี๋ยวนะครับ');
        return {
          producedOutput: true,
          fullText: 'รอเดี๋ยวนะครับ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(9600, 0x17));
        if (p.text.includes('ไปกินข้าวเย็น')) {
          turn1TtsEntered = true;
          await turn1TtsGatePromise;
        }
        return {
          emittedAudio: true,
          totalBytes: 9600,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    const wsAuto = requireWs(sttWs, 'STT Auto');
    // Turn 1 speaks Thai "ไปกินข้าวเย็นด้วยกันนะ"
    wsAuto.send(
      JSON.stringify({
        tokens: [
          { text: 'Let us have dinner together', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => turn1TtsEntered && turn1OutputTurnId > 0,
      2_000,
      'Turn 1 TTS actively speaking'
    );
    assert.equal(completes.length, 0, 'Turn 1 must still be actively speaking');
    const speakingTurnId = turn1OutputTurnId;

    // Playback active on client speaker
    controllerAuto.onPlaybackState({
      state: 'started',
      turnId: speakingTurnId,
      remainingMs: 3000,
      hardwareTailMs: 200,
    });

    // 1) Tiny 1-word "Hi" (< 6 chars, < 2 words) during playback must NOT fire bargeIn
    wsAuto.send(
      JSON.stringify({
        tokens: [{ text: 'Hi', is_final: true, language: 'en' }],
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bargeIns.length, 0, 'Short 2-char token must not trigger bargeIn');

    // 2) Confirmed non-echo continuation ("wait a second") pushes turn >= 2 words & >= 6 chars -> MUST emit onBargeIn!
    wsAuto.send(
      JSON.stringify({
        tokens: [
          { text: ' wait a second', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => bargeIns.length === 1, 2_000, 'bargeIn emitted');
    assert.equal(bargeIns[0]?.sourceLang, 'en');
    assert.match(bargeIns[0]?.text ?? '', /wait a second/i);
    assert.equal(
      bargeIns[0]?.turnId,
      speakingTurnId,
      'bargeIn must target the interrupted speaking turn, not the new input turn'
    );
    assert.ok(
      inputFrames.some((f) => f.text.includes('wait a second') && f.meta?.echoFiltered === true)
    );
    turn1TtsGate.release();
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 1 and Turn 2 complete');

    // 3) Cancel playback and wait past echoTracker's 350ms cancelled tail (420ms),
    // then feed Turn 1's spoken output back into STT (still well inside 10s oscillation window) ->
    // echo-oscillation circuit breaker MUST catch it before MT and emit echo_leak!
    const sttSocketsBeforeCancel = sttSockets.length;
    controllerAuto.onCancelPlayback();
    await new Promise((r) => setTimeout(r, 420));
    const mtBeforeLoop = mtCalls;
    const activeSocketAfterCancel = await waitForSettledSttSocket(
      sttSockets,
      sttSocketsBeforeCancel,
      'auto playback cancel'
    );
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          { text: 'ไปกินข้าวเย็นด้วยกันนะ', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () =>
        healthEvents.some((e) => e.code === 'echo_leak' && e.severity === 'warn') &&
        completes.length === 3,
      2_000,
      'echo_leak circuit breaker fires'
    );
    assert.equal(mtCalls, mtBeforeLoop, 'Echo oscillation must be dropped BEFORE MT');
    assert.equal(completes[2]?.empty, true);
    assert.equal(completes[2]?.meta?.echoFiltered, true);

    controllerAuto.close();
    controllerAuto = null;

    // Part B: Manual mode echo protection during active playback drain
    let manualMtCalls = 0;
    const manualCompletes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];

    controllerManual = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'auto', turnMode: 'manual' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        manualCompletes.push({ turnId, empty, meta }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        manualMtCalls += 1;
        p.onTextDelta('อร่อยมากเลยนะ');
        return {
          producedOutput: true,
          fullText: 'อร่อยมากเลยนะ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(9600, 0x18));
        return {
          emittedAudio: true,
          totalBytes: 9600,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    const wsManual = requireWs(sttWs, 'STT Manual');
    wsManual.send(
      JSON.stringify({
        tokens: [{ text: 'It is very delicious', is_final: true, language: 'en' }],
      })
    );
    controllerManual.onActivityEnd();
    await waitForCondition(() => manualCompletes.length === 1, 2_000, 'Manual Turn 1 done');
    assert.equal(manualMtCalls, 1);

    // Speaker still draining: manual turn captures speaker echo "อร่อยมากเลยนะ"
    controllerManual.onPlaybackState({
      state: 'started',
      turnId: 1,
      remainingMs: 1800,
      hardwareTailMs: 250,
    });
    wsManual.send(
      JSON.stringify({
        tokens: [{ text: 'อร่อยมากเลยนะ', is_final: true, language: 'th' }],
      })
    );
    controllerManual.onActivityEnd();
    await waitForCondition(
      () => manualCompletes.length === 2,
      2_000,
      'Manual echo turn settled cleanly'
    );
    assert.equal(manualMtCalls, 1, 'Manual-mode playback echo must be dropped before MT');
    assert.equal(manualCompletes[1]?.empty, true);
    assert.equal(manualCompletes[1]?.meta?.echoFiltered, true);
  } finally {
    controllerAuto?.close();
    controllerManual?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live handles provisional throttling, calibrated confidence/spans/WPM, confidence-gated phantoms, delooping, question restoration, and entity survival telemetry', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const provisionalFrames: Array<{ text: string; turnId: number }> = [];
    const finalInputMetaFrames: Array<{
      text: string;
      turnId: number;
      meta?: LiveInputTranscriptMeta;
    }> = [];
    const outputsByTurn = new Map<number, string>();
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    const healthEvents: LiveHealthEvent[] = [];
    const turnPrompts: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        enSpeakerName: 'Sten',
        thSpeakerName: 'Ploy',
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId, meta) => {
        if (meta?.provisional) {
          provisionalFrames.push({ text, turnId });
        } else if (
          meta?.avgConfidence !== undefined ||
          meta?.uncertainSpans?.length ||
          meta?.speakingRateWpm !== undefined
        ) {
          finalInputMetaFrames.push({ text, turnId, meta });
        }
      },
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      provisionalThrottleMs: 80,
      streamTextTranslation: async (p) => {
        turnPrompts.push(p.turnPrompt);
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('Can you pay')) {
          // Intentionally drop both digit "500" and name "Sten" AND append trailing MT loop!
          const raw = 'จ่ายเงินให้หน่อยได้ไหม ค่ะ ค่ะ ค่ะ ค่ะ';
          // Hold inside opening buffer? No, emit all at once so delooping cleans final output
          return {
            producedOutput: true,
            fullText: raw,
            model: 'gemini-4-helium',
            usedFallback: false,
            ttftMs: 5,
            durationMs: 10,
          };
        }
        p.onTextDelta('ขอบคุณมากนะ');
        return {
          producedOutput: true,
          fullText: 'ขอบคุณมากนะ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
    });

    let ws = requireWs(sttWs, 'STT');

    // 1. Provisional throttling: 3 rapid non-final bursts within 10ms -> throttled to leading + trailing (<= 2 frames)
    ws.send(
      JSON.stringify({
        tokens: [{ text: 'Can', is_final: false, language: 'en' }],
      })
    );
    ws.send(
      JSON.stringify({
        tokens: [{ text: 'Can you', is_final: false, language: 'en' }],
      })
    );
    ws.send(
      JSON.stringify({
        tokens: [{ text: 'Can you pay', is_final: false, language: 'en' }],
      })
    );
    await waitForCondition(
      () => provisionalFrames.some((f) => f.text === 'Can you pay'),
      2_000,
      'trailing throttled provisional caption flushed'
    );
    assert.equal(
      provisionalFrames.length,
      2,
      `Expected leading+trailing throttle (2 frames), got: ${JSON.stringify(provisionalFrames)}`
    );
    assert.equal(provisionalFrames[0]?.text, 'Can');
    assert.equal(provisionalFrames[1]?.text, 'Can you pay');

    // 2. Finalized turn with timestamps, low-conf entity "500", trailing ASR loop "you you you", and missing '?'
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Can you pay ', is_final: true, language: 'en', confidence: 0.98, start_ms: 0, end_ms: 500 },
          { text: '500', is_final: true, language: 'en', confidence: 0.62, start_ms: 500, end_ms: 900 },
          { text: ' baht for Sten', is_final: true, language: 'en', confidence: 0.97, start_ms: 900, end_ms: 1900 },
          { text: ' you you you', is_final: true, language: 'en', confidence: 0.45, start_ms: 1900, end_ms: 2100 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');

    // Verify deloopTranscript stripped "you you you", restoreMissingQuestionMark added '?',
    // and uncertainSpans wrapped "500" in <uncertain>500</uncertain>!
    assert.equal(
      extractUtterance(turnPrompts[0] ?? ''),
      'Can you pay <uncertain>500</uncertain> baht for Sten?'
    );
    // Verify MT output was delooped ("ค่ะ ค่ะ ค่ะ ค่ะ" stripped!)
    assert.equal(outputsByTurn.get(1), 'จ่ายเงินให้หน่อยได้ไหม');
    // Verify calibrated metadata forwarded on BOTH inputTranscript and turnComplete
    assert.equal(finalInputMetaFrames.length, 1);
    assert.equal(typeof finalInputMetaFrames[0]?.meta?.avgConfidence, 'number');
    assert.equal(typeof finalInputMetaFrames[0]?.meta?.speakingRateWpm, 'number');
    assert.equal(finalInputMetaFrames[0]?.meta?.uncertainSpans?.[0]?.text, '500');
    assert.equal(
      completes[0]?.meta?.avgConfidence,
      finalInputMetaFrames[0]?.meta?.avgConfidence
    );
    assert.equal(
      completes[0]?.meta?.speakingRateWpm,
      finalInputMetaFrames[0]?.meta?.speakingRateWpm
    );
    assert.equal(completes[0]?.meta?.uncertainSpans?.[0]?.text, '500');

    // Verify checkEntitySurvival emitted non-fatal entity_mismatch info health event for missing 500 & Sten
    const entityEvt = healthEvents.find(
      (e) => e.code === 'entity_mismatch' && e.severity === 'info'
    );
    assert.ok(entityEvt, 'Expected entity_mismatch health event');
    assert.match(entityEvt.detail ?? '', /500/);
    assert.match(entityEvt.detail ?? '', /Sten/);

    // 3. Confidence-gated phantoms & rate bursts:
    // 3a) High-confidence "Gracias" survives!
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Gracias', is_final: true, language: 'en', confidence: 0.99, start_ms: 0, end_ms: 2100 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'High-conf Gracias survives');
    assert.equal(completes[1]?.empty, false);
    assert.equal(turnPrompts.length, 2);

    // 3b) Low-confidence "Gracias" drops before MT!
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Gracias', is_final: true, language: 'en', confidence: 0.55, start_ms: 0, end_ms: 1000 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 2_000, 'Low-conf Gracias dropped');
    assert.equal(completes[2]?.empty, true);
    assert.equal(turnPrompts.length, 2);

    // 3c) Whole-utterance hallucination loop "ขอบคุณขอบคุณขอบคุณ" drops before MT!
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'ขอบคุณขอบคุณขอบคุณ', is_final: true, language: 'th', confidence: 0.95, start_ms: 0, end_ms: 1500 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 4, 2_000, 'Whole-turn loop dropped');
    assert.equal(completes[3]?.empty, true);
    assert.equal(turnPrompts.length, 2);
    await waitForCondition(
      () =>
        sttWs !== null &&
        sttWs !== ws &&
        sttWs.readyState === WebSocket.OPEN,
      2_000,
      'loop_recovery STT rotation after whole-turn input loop'
    );
    ws = requireWs(sttWs, 'STT');

    // 3d) Impossible <2s short-turn rate burst with low calibrated confidence drops before MT!
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'one two three four five six seven',
            is_final: true,
            language: 'en',
            confidence: 0.55,
            start_ms: 0,
            end_ms: 400,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 5, 2_000, 'Short-turn rate burst dropped');
    assert.equal(completes[4]?.empty, true);
    assert.equal(turnPrompts.length, 2);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live configures sampleRate/scene/glossary/pausePacing/diarization, preserves cache-stable systemInstruction, and handles live updateMemory (silence-gated refresh) & updateAmbient', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
        } else {
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const completes: number[] = [];
    let runtimeCloseCount = 0;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        inputSampleRate: 8000,
        scenePreset: 'medical',
        sessionGlossary: 'Atorvastatin, Ploy Clinic',
        pausePacing: 'relaxed',
        enableSpeakerDiarization: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {
        runtimeCloseCount += 1;
      },
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttRefreshIdleDelayMs: 40,
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        const utt = extractUtterance(p.turnPrompt);
        const text = utt.includes('symptom')
          ? 'มีอาการปวดหัว'
          : utt.includes('dose')
          ? 'ทานยาวันละหนึ่งเม็ด'
          : 'ขอส้มตำไม่เผ็ดนะ';
        p.onTextDelta(text);
        return {
          producedOutput: true,
          fullText: text,
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
    });

    assert.equal(startPayloads.length, 1);
    assert.equal(startPayloads[0]?.sample_rate, 8000);
    assert.equal(startPayloads[0]?.max_endpoint_delay_ms, 2100);
    assert.equal(startPayloads[0]?.enable_speaker_diarization, true);
    const ctx1 = startPayloads[0]?.context as {
      general?: Array<{ key: string; value: string }>;
      terms?: string[];
    };
    assert.ok(ctx1?.general?.some((g) => g.key === 'scene' && g.value === 'medical'));
    assert.ok(ctx1?.terms?.includes('Atorvastatin'));
    assert.ok(ctx1?.terms?.includes('Ploy Clinic'));

    // Run 2 turns -> verify systemInstruction stays byte-for-byte cache-stable while <readonly_context> grows in turnPrompt!
    sttSockets[0]!.send(
      JSON.stringify({
        tokens: [
          { text: 'I have a mild symptom today', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Medical Turn 1');

    sttSockets[0]!.send(
      JSON.stringify({
        tokens: [
          { text: 'What is the daily dose?', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Medical Turn 2');

    assert.equal(
      streamCalls[0]?.systemInstruction,
      streamCalls[1]?.systemInstruction,
      'systemInstruction MUST remain byte-for-byte cache-stable across turns'
    );
    assert.match(streamCalls[0]?.systemInstruction ?? '', /Medical \/ pharmacy/i);
    assert.match(streamCalls[0]?.systemInstruction ?? '', /Atorvastatin/);
    assert.match(
      streamCalls[1]?.turnPrompt ?? '',
      /<readonly_context>[\s\S]*mild symptom[\s\S]*<\/readonly_context>/
    );

    // Mid-session live updateMemory & updateAmbient -> schedules clean silence-gated STT socket refresh!
    controller.updateAmbient?.({ ambientNoisy: true, aecActive: false });
    controller.updateMemory?.({
      scenePreset: 'dining',
      sessionGlossary: 'Somtam, Pad Kra Pao',
      pausePacing: 'normal',
      speakerMemory: { vocabulary: ['Thonglor'], corrections: [] },
    });

    await waitForCondition(
      () => startPayloads.length === 2 && sttSockets.length === 2,
      2_000,
      'clean silence-gated Soniox STT refresh completed'
    );
    assert.equal(
      runtimeCloseCount,
      0,
      'Clean STT memory refresh must NOT close the live session'
    );
    assert.equal(startPayloads[1]?.max_endpoint_delay_ms, 1500);
    const ctx2 = startPayloads[1]?.context as {
      general?: Array<{ key: string; value: string }>;
      terms?: string[];
    };
    assert.ok(ctx2?.general?.some((g) => g.key === 'scene' && g.value === 'dining'));
    assert.ok(ctx2?.terms?.includes('Somtam'));
    assert.ok(ctx2?.terms?.includes('Pad Kra Pao'));
    assert.ok(ctx2?.terms?.includes('Thonglor'));

    // Turn 3 on refreshed socket immediately uses the updated 'dining' scene & glossary in systemInstruction
    sttSockets[1]!.send(
      JSON.stringify({
        tokens: [
          { text: 'Not spicy please', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 2_000, 'Dining Turn 3');
    assert.match(streamCalls[2]?.systemInstruction ?? '', /Restaurant dining/i);
    assert.match(streamCalls[2]?.systemInstruction ?? '', /Somtam/);
    assert.match(streamCalls[2]?.systemInstruction ?? '', /Thonglor/);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('onContextSeed forwards hadContext/seeded to gemini-live-native rotation only for first manual valid seed', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const sttServer = await createMockSonioxSttServer();
  const openedVoices: string[] = [];
  let closedSessions = 0;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_context_seed',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'en-to-th',
        turnMode: 'manual',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [sttServer.wsUrl],
      openGeminiSession: async ({ slotConfig }) => {
        openedVoices.push(slotConfig.voiceName);
        return {
          session: {
            sendClientContent: () => {},
            close: () => {
              closedSessions += 1;
            },
          } as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['live']['connect']>
          >,
          model: 'gemini-4-live',
        };
      },
    });
    assert.equal(openedVoices.length, 1, 'initial prewarm opens one slot');

    const validTurn: ContextMessage = {
      speaker: 'en',
      originalText: 'Hello there',
      translatedText: 'สวัสดีครับ',
    };
    const secondTurn: ContextMessage = {
      speaker: 'en',
      originalText: 'Second turn',
      translatedText: 'เทิร์นที่สอง',
    };

    // hadContext=false, seeded=false (empty array): no rotation.
    controller.onContextSeed([]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(openedVoices.length, 1);
    assert.equal(closedSessions, 0);

    // hadContext=false, seeded=true: triggers exactly one slot rotation/reopen.
    controller.onContextSeed([validTurn]);
    await waitForCondition(
      () => openedVoices.length === 2,
      2_000,
      'context seed slot rotation'
    );
    assert.equal(closedSessions, 1);

    // hadContext=true, seeded=true: existing context suppresses rotation.
    controller.onContextSeed([secondTurn]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(openedVoices.length, 2);
    assert.equal(closedSessions, 1);

    // hadContext=true, seeded=false (invalid turn): no rotation.
    controller.onContextSeed([
      { speaker: 'en', originalText: '   ', translatedText: '' },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(openedVoices.length, 2);
    assert.equal(closedSessions, 1);

    // Closed controller ignores seed entirely.
    controller.close();
    controller.onContextSeed([validTurn]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(openedVoices.length, 2);
  } finally {
    controller?.close();
    await sttServer.close();
  }
});

test('controller.onContextSeed replaceLiveTurns replaces live context and clears on []', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  let handlers: LiveSttSessionHandlers | null = null;
  const freshRotations: Array<string | undefined> = [];
  const fakeSession = {
    ...createFakeLiveSttSession({
      onStart: (nextHandlers) => {
        handlers = nextHandlers;
      },
    }),
    requestFreshRotation: (cause?: 'loop_recovery') => {
      freshRotations.push(cause);
    },
  };
  SonioxSttSession.connect = async () =>
    fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const prompts: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_context_replace',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ empty, turnId }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      streamTextTranslation: async (p) => {
        prompts.push(p.turnPrompt);
        p.onTextDelta('ตอบ');
        return {
          producedOutput: true,
          fullText: 'ตอบ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 1,
          durationMs: 2,
        };
      },
    });
    assert.ok(handlers, 'fake STT session must provide handlers');
    const sendTurn = async (text: string) => {
      const before = completes.length;
      handlers!.onMessage({
        tokens: [
          { text, is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      });
      await waitForCondition(
        () => completes.length > before,
        2_000,
        `turn complete for "${text}"`
      );
    };

    await sendTurn('First live turn');
    await sendTurn('Second live turn');
    assert.match(prompts[1] ?? '', /First live turn/);

    controller.onContextSeed(
      [
        {
          speaker: 'en',
          originalText: 'Seeded fact here',
          translatedText: 'ข้อเท็จจริง',
        },
      ],
      { replaceLiveTurns: true }
    );
    assert.deepEqual(freshRotations, ['loop_recovery']);
    await sendTurn('Third live turn');
    assert.match(prompts[2] ?? '', /Seeded fact here/);
    assert.doesNotMatch(prompts[2] ?? '', /First live turn/);
    assert.doesNotMatch(prompts[2] ?? '', /Second live turn/);

    controller.onContextSeed([], { replaceLiveTurns: true });
    assert.deepEqual(freshRotations, ['loop_recovery', 'loop_recovery']);
    await sendTurn('Fourth live turn');
    assert.doesNotMatch(prompts[3] ?? '', /<readonly_context>/);
    assert.doesNotMatch(prompts[3] ?? '', /Seeded fact here/);

    // Default seed path still only seeds when there is no live context yet.
    controller.onContextSeed([
      { speaker: 'en', originalText: 'Seed again', translatedText: 'อีกครั้ง' },
    ]);
    assert.equal(freshRotations.length, 2);
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('onPlaybackState ended after partial playback_progress flushes only played agent_text and never leaks unplayed future text', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  const fakeSession = createFakeLiveSttSession({ agentTextFrames });
  SonioxSttSession.connect = async () =>
    fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_playback_state_ended_flush',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });

    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'one two three four',
      playedMs: 0,
      durationMs: 4000,
      characterIndex: 0,
      audioEnded: false,
    });
    assert.deepEqual(agentTextFrames, [
      { text: 'one', endOfSegment: false },
    ]);

    controller.onPlaybackState?.({ state: 'ended', turnId: 1 });
    assert.deepEqual(agentTextFrames, [
      { text: 'one', endOfSegment: false },
      { text: '', endOfSegment: true },
    ]);

    // Duplicate ended must not emit another trailer.
    controller.onPlaybackState?.({ state: 'ended', turnId: 1 });
    assert.equal(agentTextFrames.length, 2);
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('outputIsolated suppresses new agent_text segments but still closes a pre-existing open turn', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  const fakeSession = createFakeLiveSttSession({ agentTextFrames });
  SonioxSttSession.connect = async () =>
    fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_output_isolated_agent_text',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        outputIsolated: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });

    // Never start a new agent_text segment while outputIsolated is already true.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'hello world',
      playedMs: 300,
      durationMs: 1000,
      characterIndex: 3,
      audioEnded: false,
    });
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'hello world',
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: 11,
      audioEnded: true,
    });
    assert.equal(agentTextFrames.length, 0);

    // Flip outputIsolated off, open a segment, then flip it back on: the open
    // turn must still be closable with end_of_segment=true.
    controller.updateAmbient?.({ outputIsolated: false });
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: 'one two three',
      playedMs: 0,
      durationMs: 3000,
      characterIndex: 0,
      audioEnded: false,
    });
    assert.deepEqual(agentTextFrames, [
      { text: 'one', endOfSegment: false },
    ]);
    controller.updateAmbient?.({ outputIsolated: true });
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: 'one two three',
      playedMs: 1000,
      durationMs: 3000,
      characterIndex: 13,
      audioEnded: false,
    });
    controller.onPlaybackState?.({ state: 'ended', turnId: 2 });
    assert.deepEqual(agentTextFrames, [
      { text: 'one', endOfSegment: false },
      { text: ' two three', endOfSegment: true },
    ]);
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('updatePartnerProfile mutates params, schedules STT refresh on JSON-diff, normalizes null to undefined, and no-ops on JSON-equal profiles', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
        } else {
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  type StartContext = {
    general?: Array<{ key: string; value: string }>;
    translation_terms?: Array<{ source: string; target: string }>;
  };
  const contextOf = (payload?: Record<string, unknown>): StartContext | undefined =>
    payload?.context as StartContext | undefined;
  const hasGeneral = (
    ctx: StartContext | undefined,
    key: string,
    value?: string
  ): boolean =>
    Boolean(
      ctx?.general?.some(
        (entry) => entry.key === key && (value === undefined || entry.value === value)
      )
    );

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const params = makeFastBaseParams({
      direction: 'en-to-th',
      turnMode: 'auto',
      textOnly: true,
    });
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_partner_profile',
      params,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttRefreshIdleDelayMs: 20,
      sttPingIntervalMs: 10_000,
    });
    assert.equal(startPayloads.length, 1);
    assert.equal(
      hasGeneral(contextOf(startPayloads[0]), 'register'),
      false,
      'initial payload without partnerProfile has no register override'
    );

    const profile1: PartnerProfile = {
      politeParticle: 'khrap',
      register: 'polite',
      customGlossary: { Siam: 'สยาม' },
      relationshipPreset: 'elder',
    };
    controller.updatePartnerProfile?.(profile1);
    assert.equal(params.partnerProfile, profile1);
    await waitForCondition(
      () => startPayloads.length === 2,
      2_000,
      'STT memory refresh after partner profile update'
    );
    const ctx1 = contextOf(startPayloads[1]);
    assert.equal(hasGeneral(ctx1, 'register', 'polite'), true);
    assert.equal(hasGeneral(ctx1, 'polite_particle', 'khrap'), true);
    assert.equal(hasGeneral(ctx1, 'relationship_preset', 'elder'), true);
    assert.deepEqual(ctx1?.translation_terms, [
      { source: 'Siam', target: 'สยาม' },
    ]);

    // Deep-equal object with same key insertion order is a JSON-equal no-op:
    // no params mutation and no refresh.
    const sameProfile: PartnerProfile = {
      politeParticle: 'khrap',
      register: 'polite',
      customGlossary: { Siam: 'สยาม' },
      relationshipPreset: 'elder',
    };
    controller.updatePartnerProfile?.(sameProfile);
    assert.equal(
      params.partnerProfile,
      profile1,
      'JSON-equal profile must not overwrite params.partnerProfile reference'
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(startPayloads.length, 2);

    // JSON.stringify comparison is key-order sensitive: same values in different
    // key order are treated as a change and trigger a refresh.
    const reorderedProfile: PartnerProfile = {
      register: 'polite',
      politeParticle: 'khrap',
      customGlossary: { Siam: 'สยาม' },
      relationshipPreset: 'elder',
    };
    controller.updatePartnerProfile?.(reorderedProfile);
    assert.equal(params.partnerProfile, reorderedProfile);
    await waitForCondition(
      () => startPayloads.length === 3,
      2_000,
      'STT refresh after key-order-different profile'
    );
    assert.equal(hasGeneral(contextOf(startPayloads[2]), 'register', 'polite'), true);

    // Null normalizes to undefined (not null), mutates params, and refreshes STT.
    controller.updatePartnerProfile?.(null);
    assert.equal(params.partnerProfile, undefined);
    assert.equal(
      Object.prototype.hasOwnProperty.call(params, 'partnerProfile'),
      true
    );
    await waitForCondition(
      () => startPayloads.length === 4,
      2_000,
      'STT refresh after null partner profile'
    );
    const ctx4 = contextOf(startPayloads[3]);
    assert.equal(hasGeneral(ctx4, 'register'), false);
    assert.equal(hasGeneral(ctx4, 'relationship_preset'), false);
    assert.equal(ctx4?.translation_terms, undefined);

    // Second null is JSON-equal to undefined -> no refresh.
    controller.updatePartnerProfile?.(null);
    assert.equal(params.partnerProfile, undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(startPayloads.length, 4);

    // Closed controller ignores profile updates before mutating params.
    controller.close();
    controller.updatePartnerProfile?.(profile1);
    assert.equal(params.partnerProfile, undefined);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(startPayloads.length, 4);
  } finally {
    controller?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live drops upstream audio under Soniox WS backpressure (> 96KB ceiling) and emits throttled queue_busy health event', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let receivedBinaryFrames = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          receivedBinaryFrames += 1;
          return;
        }
        const text = wsRawDataToUtf8(raw);
        if (text.startsWith('{')) {
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    const healthEvents: LiveHealthEvent[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      maxSonioxWsBufferedBytes: 1,
    });

    // Write > 3MB synchronously so kernel loopback send buffer fills and activeSonioxWs.bufferedAmount > 1
    const bigPcmBase64 = Buffer.alloc(65_536, 0x10).toString('base64');
    for (let i = 0; i < 64; i++) {
      controller.sendAudioBase64(bigPcmBase64);
    }
    await new Promise((r) => setTimeout(r, 40));

    const queueBusy = healthEvents.filter(
      (e) => e.code === 'queue_busy' && e.severity === 'warn'
    );
    assert.ok(
      receivedBinaryFrames < 64,
      `Expected upstream backpressure to drop frames, got ${receivedBinaryFrames}/64`
    );
    assert.equal(queueBusy.length, 1, 'Expected throttled single queue_busy health event');
    assert.ok(
      warnings.some((w) => /Dropping upstream audio due to Soniox WS backpressure/i.test(w))
    );
  } finally {
    console.warn = origWarn;
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('alignUncertainSpans relocates drifted spans after cleanLiveTranscript/deloop/question restoration and skips absent spans', () => {
  // 1. Multi-char left shift after cleanLiveTranscript strips "[noise] " (original span.end > text.length)
  const strippedNoiseText = 'Meet at Starbucks';
  const fromNoise = alignUncertainSpans(strippedNoiseText, [
    { start: 16, end: 25, text: 'Starbucks', confidence: 0.62, isEntityOrNumber: true },
  ]);
  assert.equal(fromNoise?.length, 1);
  const noiseSpan = fromNoise?.[0];
  assert.ok(noiseSpan);
  assert.equal(strippedNoiseText.slice(noiseSpan.start, noiseSpan.end), 'Starbucks');
  assert.equal(noiseSpan.start, 8);
  assert.equal(noiseSpan.end, 17);

  // 2. 1-char drift after cleanLiveTranscript collapses space before comma
  const cleanedPunctText = 'Hello, meet at Starbucks';
  const fromPunct = alignUncertainSpans(cleanedPunctText, [
    { start: 16, end: 25, text: 'Starbucks', confidence: 0.64, isEntityOrNumber: true },
  ]);
  assert.equal(fromPunct?.length, 1);
  const punctSpan = fromPunct?.[0];
  assert.ok(punctSpan);
  assert.equal(cleanedPunctText.slice(punctSpan.start, punctSpan.end), 'Starbucks');
  assert.equal(punctSpan.start, 15);
  assert.equal(punctSpan.end, 24);

  // 3. Nearest cursor-ordered exact match with duplicate occurrences
  const dupText = 'go to Siam or Siam';
  const nearestSecond = alignUncertainSpans(dupText, [
    { start: 15, end: 19, text: 'Siam', confidence: 0.61, isEntityOrNumber: true },
  ]);
  assert.equal(nearestSecond?.[0]?.start, 14);
  assert.equal(nearestSecond?.[0]?.end, 18);

  const bothDup = alignUncertainSpans(dupText, [
    { start: 7, end: 11, text: 'Siam', confidence: 0.6, isEntityOrNumber: true },
    { start: 15, end: 19, text: 'Siam', confidence: 0.61, isEntityOrNumber: true },
  ]);
  assert.equal(bothDup?.length, 2);
  assert.equal(bothDup?.[0]?.start, 6);
  assert.equal(bothDup?.[1]?.start, 14);

  // 4. Trailing uncertain token whose `.` was converted to `?` by restoreMissingQuestionMark
  const questionText = 'Did you visit Phuket?';
  const fromQuestion = alignUncertainSpans(questionText, [
    { start: 14, end: 21, text: 'Phuket.', confidence: 0.58, isEntityOrNumber: true },
  ]);
  assert.equal(fromQuestion?.length, 1);
  const qSpan = fromQuestion?.[0];
  assert.ok(qSpan);
  assert.equal(qSpan.text, 'Phuket');
  assert.equal(questionText.slice(qSpan.start, qSpan.end), 'Phuket');

  // 5. Absent span (removed by deloopTranscript / [noise]) is skipped rather than underlining wrong chars
  const absent = alignUncertainSpans('Meet at home', [
    { start: 0, end: 9, text: 'Starbucks', confidence: 0.55 },
  ]);
  assert.equal(absent, undefined);
});

test('alignUncertainSpans filters malformed spans and locks start/end sort ordering with tie relocation', () => {
  assert.equal(
    alignUncertainSpans('', [{ start: 0, end: 1, text: 'a', confidence: 0.5 }]),
    undefined
  );
  assert.equal(alignUncertainSpans('hello', undefined), undefined);
  assert.equal(alignUncertainSpans('hello', []), undefined);

  const text = 'abc def ghi';
  const malformedAndValid: UncertainSpan[] = [
    { start: -1, end: 3, text: 'abc', confidence: 0.5 },
    { start: 0.5, end: 2, text: 'ab', confidence: 0.5 },
    { start: 0, end: 2.5, text: 'ab', confidence: 0.5 },
    { start: Number.NaN, end: 3, text: 'abc', confidence: 0.5 },
    { start: 0, end: Number.POSITIVE_INFINITY, text: 'abc', confidence: 0.5 },
    { start: 0, end: 0, text: '', confidence: 0.5 },
    { start: 4, end: 3, text: 'de', confidence: 0.5 },
    { start: 0, end: 3, text: '', confidence: 0.5 },
    { start: 0, end: 3, text: 'abc', confidence: 0.61, isEntityOrNumber: true },
    { start: 8, end: 11, text: 'ghi', confidence: 0.62 },
  ];
  const filtered = alignUncertainSpans(text, malformedAndValid);
  assert.deepEqual(filtered, [
    { start: 0, end: 3, text: 'abc', confidence: 0.61, isEntityOrNumber: true },
    { start: 8, end: 11, text: 'ghi', confidence: 0.62 },
  ]);
  assert.notEqual(filtered?.[0], malformedAndValid[8]);

  // Same start -> smaller end sorts first, advancing the cursor and making the
  // wider overlapping span unrelocatable once it can no longer find its text at/after cursor.
  const sameStart = alignUncertainSpans('foo bar foo', [
    { start: 0, end: 7, text: 'foo bar', confidence: 0.5 },
    { start: 0, end: 3, text: 'foo', confidence: 0.7 },
  ]);
  assert.equal(sameStart?.length, 1);
  assert.equal(sameStart?.[0]?.start, 0);
  assert.equal(sameStart?.[0]?.end, 3);
  assert.equal(sameStart?.[0]?.text, 'foo');
  assert.equal(sameStart?.[0]?.confidence, 0.7);

  // Full sort tie -> stable input order is preserved; duplicate spans walk forward through
  // subsequent occurrences via cursor-bounded nearest-match relocation.
  const duplicateText = 'foo bar foo';
  const duplicateSpans: UncertainSpan[] = [
    { start: 0, end: 3, text: 'foo', confidence: 0.51 },
    { start: 0, end: 3, text: 'foo', confidence: 0.52 },
  ];
  const duplicateAligned = alignUncertainSpans(duplicateText, duplicateSpans);
  assert.equal(duplicateAligned?.length, 2);
  assert.equal(duplicateAligned?.[0]?.start, 0);
  assert.equal(duplicateAligned?.[0]?.end, 3);
  assert.equal(duplicateAligned?.[0]?.confidence, 0.51);
  assert.equal(duplicateAligned?.[1]?.start, 8);
  assert.equal(duplicateAligned?.[1]?.end, 11);
  assert.equal(duplicateAligned?.[1]?.confidence, 0.52);

  // Same start+end but different text preserves stable order: first matches in place,
  // second relocates to its later occurrence.
  const sameRange = alignUncertainSpans('aaa bbb', [
    { start: 0, end: 3, text: 'aaa', confidence: 0.6 },
    { start: 0, end: 3, text: 'bbb', confidence: 0.6 },
  ]);
  assert.equal(sameRange?.length, 2);
  assert.equal(sameRange?.[0]?.start, 0);
  assert.equal(sameRange?.[0]?.text, 'aaa');
  assert.equal(sameRange?.[1]?.start, 4);
  assert.equal(sameRange?.[1]?.end, 7);
  assert.equal(sameRange?.[1]?.text, 'bbb');
});

test('alignUncertainSpans locks nearest-match tie/break behavior and cleanedNeedle relocation', () => {
  // Equal-distance matches around targetStart keep the leftmost occurrence.
  const tie = alignUncertainSpans('abxxab', [
    { start: 2, end: 4, text: 'ab', confidence: 0.6 },
  ]);
  assert.equal(tie?.length, 1);
  assert.equal(tie?.[0]?.start, 0);
  assert.equal(tie?.[0]?.end, 2);
  assert.equal(tie?.[0]?.text, 'ab');

  // Once an occurrence at/after targetStart is farther than the best match, the scan
  // breaks immediately instead of probing later offsets.
  const probeSource = 'abXXcdabXXabYYYY';
  const indexOfCalls: Array<{ search: string; position: number }> = [];
  const probeText = new String(probeSource) as unknown as string;
  Object.defineProperty(probeText, 'indexOf', {
    value: (search: string, position = 0): number => {
      indexOfCalls.push({ search, position });
      return probeSource.indexOf(search, position);
    },
  });
  const probed = alignUncertainSpans(probeText, [
    { start: 4, end: 6, text: 'ab', confidence: 0.6 },
  ]);
  assert.equal(probed?.length, 1);
  assert.equal(probed?.[0]?.start, 6);
  assert.equal(probed?.[0]?.end, 8);
  assert.deepEqual(indexOfCalls, [
    { search: 'ab', position: 0 },
    { search: 'ab', position: 1 },
    { search: 'ab', position: 7 },
  ]);

  // `cleanLiveTranscript(span.text) !== span.text` fallback relocates using cleaned text.
  const cleanedText = 'Meet  at  Starbucks.';
  const cleaned = alignUncertainSpans(cleanedText, [
    {
      start: 0,
      end: 19,
      text: '[noise]   Starbucks',
      confidence: 0.63,
      isEntityOrNumber: true,
    },
  ]);
  assert.equal(cleaned?.length, 1);
  assert.equal(cleaned?.[0]?.start, 10);
  assert.equal(cleaned?.[0]?.end, 19);
  assert.equal(cleaned?.[0]?.text, 'Starbucks');
  assert.equal(cleaned?.[0]?.confidence, 0.63);
  assert.equal(cleanedText.slice(10, 19), 'Starbucks');

  // Cleaned needle absent from the transcript -> span is skipped entirely.
  const cleanedAbsent = alignUncertainSpans('Meet at home', [
    {
      start: 0,
      end: 17,
      text: '[noise] Starbucks',
      confidence: 0.5,
    },
  ]);
  assert.equal(cleanedAbsent, undefined);
});

test('Pro Live preserves drifted uncertainSpans end-to-end when cleanLiveTranscript removes [noise] prefix', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const parsed = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, parsed);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const turnCompletes: Array<{ turnId: number; meta?: LiveTurnCompleteMeta }> = [];
    const streamPrompts: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'en-to-th', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId, meta) => turnCompletes.push({ turnId, meta }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        streamPrompts.push(p.turnPrompt);
        p.onTextDelta('เจอกันที่สตาร์บัคส์');
        return {
          producedOutput: true,
          fullText: 'เจอกันที่สตาร์บัคส์',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
    });

    const sttWs = sttSockets[0];
    assert.ok(sttWs);
    sttWs.send(
      JSON.stringify({
        tokens: [
          { text: '[noise] ', is_final: true, language: 'en', confidence: 0.99 },
          { text: 'Meet at ', is_final: true, language: 'en', confidence: 0.98 },
          { text: 'Starbucks', is_final: true, language: 'en', confidence: 0.65 },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(() => turnCompletes.length === 1, 2_000, 'turn complete with relocated span');
    const span = turnCompletes[0]?.meta?.uncertainSpans?.[0];
    assert.ok(span, 'Expected relocated uncertainSpan to survive [noise] removal');
    assert.equal(span.text, 'Starbucks');
    assert.equal('Meet at Starbucks'.slice(span.start, span.end), 'Starbucks');
    assert.match(streamPrompts[0] ?? '', /<uncertain>Starbucks<\/uncertain>/);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live initializes ambientNoisy RMS threshold from params.ambientNoisy to prevent false asr_stall recycles in noisy rooms', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const parsed = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, parsed);
      });
    });
  });

  const port = await listenEphemeral(server);
  // Constant PCM16 sample value 80 => RMS = 80 / 32768 ≈ 0.00244 (above 0.0012 quiet threshold, below 0.0025 noisy threshold)
  const midNoiseBuf = Buffer.alloc(3200);
  for (let i = 0; i + 1 < midNoiseBuf.length; i += 2) {
    midNoiseBuf.writeInt16LE(80, i);
  }
  const midNoiseBase64 = midNoiseBuf.toString('base64');

  let noisyController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let quietController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let feedTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const noisyHealth: LiveHealthEvent[] = [];
    noisyController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        ambientNoisy: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onHealthEvent: (ev) => noisyHealth.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttAsrStallTimeoutMs: 110,
      sttStaleTimeoutMs: 5_000,
    });

    feedTimer = setInterval(() => {
      noisyController?.sendAudioBase64(midNoiseBase64);
    }, 25);
    await new Promise((r) => setTimeout(r, 240));
    clearInterval(feedTimer);
    feedTimer = null;

    assert.equal(
      noisyHealth.some((e) => e.code === 'asr_stall'),
      false,
      'ambientNoisy=true must NOT trip false asr_stall on sub-threshold room noise'
    );
    assert.equal(sttSockets.length, 1);

    // Control: same 0.00244 RMS audio with ambientNoisy=false DOES trip asr_stall
    const quietHealth: LiveHealthEvent[] = [];
    quietController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        ambientNoisy: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onHealthEvent: (ev) => quietHealth.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttAsrStallTimeoutMs: 110,
      sttStaleTimeoutMs: 5_000,
    });

    feedTimer = setInterval(() => {
      quietController?.sendAudioBase64(midNoiseBase64);
    }, 25);

    await waitForCondition(
      () => quietHealth.some((e) => e.code === 'asr_stall'),
      2_000,
      'ambientNoisy=false control trips asr_stall on soft 0.0024 RMS audio'
    );
  } finally {
    if (feedTimer) clearInterval(feedTimer);
    noisyController?.close();
    quietController?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live emits empty provisional inputTranscript to clear retracted non-final tokens without finalizing', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const parsed = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, parsed);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const inputs: Array<{ text: string; turnId: number; meta?: LiveInputTranscriptMeta }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({ direction: 'auto', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: (text, turnId, meta) => inputs.push({ text, turnId, meta }),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      provisionalThrottleMs: 120,
    });

    const sttWs = sttSockets[0];
    assert.ok(sttWs);

    // 1. Provisional hypothesis appears -> emitted immediately
    sttWs.send(
      JSON.stringify({
        tokens: [{ text: 'uhm', is_final: false, language: 'en' }],
      })
    );
    await waitForCondition(() => inputs.length === 1, 1_000, 'initial provisional emitted');
    assert.equal(inputs[0]?.text, 'uhm');
    assert.equal(inputs[0]?.meta?.provisional, true);
    const provTurnId = inputs[0]?.turnId;
    assert.ok(typeof provTurnId === 'number' && provTurnId > 0);

    // 2. Rapid update within throttle window queued, then immediately retracted by tokens: []
    sttWs.send(
      JSON.stringify({
        tokens: [{ text: 'uhm well', is_final: false, language: 'en' }],
      })
    );
    sttWs.send(JSON.stringify({ tokens: [], total_audio_proc_ms: 900 }));
    // Second empty frame must NOT emit a duplicate clear
    sttWs.send(JSON.stringify({ tokens: [], total_audio_proc_ms: 1200 }));

    await waitForCondition(() => inputs.length === 2, 1_000, 'retraction clear emitted');
    // Wait past throttle window to confirm pending 'uhm well' timer was cancelled and no extra clear fired
    await new Promise((r) => setTimeout(r, 180));

    assert.equal(inputs.length, 2);
    assert.equal(inputs[1]?.text, '');
    assert.equal(inputs[1]?.turnId, provTurnId);
    assert.equal(inputs[1]?.meta?.provisional, true);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

function makeSinePcmBuffer(
  frequencyHz: number,
  durationMs: number,
  sampleRate = 16000,
  amplitude = 0.4
): Buffer {
  const totalSamples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const sample = Math.round(
      Math.sin(2 * Math.PI * frequencyHz * t) * amplitude * 32767
    );
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

function sendSinePcmAudio(
  controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>>,
  frequencyHz: number,
  durationMs: number,
  sampleRate = 16000
): void {
  const full = makeSinePcmBuffer(frequencyHz, durationMs, sampleRate);
  const chunkBytes = 16_000; // 500ms @ 16kHz PCM16LE (well under MAX_AUDIO_BASE64_LENGTH)
  for (let offset = 0; offset < full.length; offset += chunkBytes) {
    controller.sendAudioBase64(
      full.subarray(offset, Math.min(offset + chunkBytes, full.length)).toString('base64')
    );
  }
}

test('Gathering Mode forces enable_speaker_diarization, splits consecutive Estonian speakers, assigns distinct Turn-1 voices (Gemini & Soniox), and keeps Thai speaker hands-free in own voice', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sttStartPayload: Record<string, unknown> | null = null;
  const sonioxTtsConfigs: Array<Record<string, unknown>> = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
            sonioxTtsConfigs.push(msg);
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: makeFakePcmBase64(4800, 0x33),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw, isBinary) => {
          if (isBinary) return;
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.model && !sttStartPayload) {
            sttStartPayload = msg;
          } else {
            handleSonioxSttPing(ws, msg);
          }
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let sonioxTtsController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;

  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const geminiTtsCalls: StreamNativeSpeechParams[] = [];
    const speakerProfiles: GatheringSpeakerProfile[] = [];
    const inputFrames: Array<{
      text: string;
      turnId: number;
      meta?: LiveInputTranscriptMeta;
    }> = [];
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        tone: 'couple',
        liveTts: 'gemini-3.8-tts',
        thSpeakerGender: 'female',
        thSpeakerName: 'Ploy',
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId, meta) =>
        inputFrames.push({ text, turnId, meta }),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onGatheringSpeaker: (speaker) => speakerProfiles.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        const utt = extractUtterance(p.turnPrompt);
        if (/Tere, mina olen/i.test(utt)) {
          p.onTextDelta('สวัสดีครับ ยินดีที่ได้รู้จักครับ');
          return {
            producedOutput: true,
            fullText: 'สวัสดีครับ ยินดีที่ได้รู้จักครับ',
          };
        }
        if (/Kui tore/i.test(utt)) {
          p.onTextDelta('ดีใจจังเลยค่ะที่มาเจอกันวันนี้');
          return {
            producedOutput: true,
            fullText: 'ดีใจจังเลยค่ะที่มาเจอกันวันนี้',
          };
        }
        p.onTextDelta('Tere kõigile, nii tore teid näha!');
        return {
          producedOutput: true,
          fullText: 'Tere kõigile, nii tore teid näha!',
        };
      },
      streamNativeSpeech: async (p) => {
        geminiTtsCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.ok(sttStartPayload, 'Expected Soniox STT start payload');
    assert.equal(
      (sttStartPayload as Record<string, unknown>).enable_speaker_diarization,
      true,
      'Gathering Mode must force enable_speaker_diarization: true'
    );
    assert.equal(
      (sttStartPayload as Record<string, unknown>).max_endpoint_delay_ms,
      900,
      'Gathering Mode must tighten normal max_endpoint_delay_ms to 900ms'
    );

    // Push clean voiced PCM BEFORE any playback:
    // [0..1500ms] Speaker 1 (male 125 Hz), [1500..3000ms] Speaker 2 (female 220 Hz)
    sendSinePcmAudio(controller, 125, 1500);
    sendSinePcmAudio(controller, 220, 1500);

    // Send consecutive Speaker 1 and Speaker 2 Estonian utterances in ONE frame WITHOUT <end>
    // between them -> splitOnSpeakerChange must split them into 2 distinct turns!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere, mina olen siin.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.94,
            start_ms: 0,
            end_ms: 1500,
          },
          {
            text: ' Kui tore teid kõiki näha.',
            is_final: true,
            language: 'et',
            speaker: '2',
            confidence: 0.95,
            start_ms: 1500,
            end_ms: 3000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => completes.length === 2,
      3_000,
      'Estonian Speaker 1 + Speaker 2 turns complete'
    );

    assert.equal(streamCalls.length, 2, 'Consecutive speakers must split into 2 MT turns');
    assert.equal(geminiTtsCalls.length, 2);

    // Speaker 1: male pitch -> male preset voice, color 0
    const spk1Profile = speakerProfiles.find((p) => p.speakerId === '1');
    const spk2Profile = speakerProfiles.find((p) => p.speakerId === '2');
    assert.ok(spk1Profile, 'Expected Speaker 1 profile emitted');
    assert.ok(spk2Profile, 'Expected Speaker 2 profile emitted');
    assert.equal(spk1Profile.gender, 'male');
    assert.equal(spk2Profile.gender, 'female');
    assert.equal(spk1Profile.colorIndex, 0);
    assert.equal(spk2Profile.colorIndex, 1);
    assert.notEqual(
      spk1Profile.geminiVoiceName,
      spk2Profile.geminiVoiceName,
      'Speaker 1 and Speaker 2 must receive distinct Turn-1 Gemini voices'
    );

    // Verify per-speaker Gemini TTS voiceNameOverride
    assert.equal(geminiTtsCalls[0]?.voiceNameOverride, spk1Profile.geminiVoiceName);
    assert.equal(geminiTtsCalls[1]?.voiceNameOverride, spk2Profile.geminiVoiceName);
    assert.notEqual(
      geminiTtsCalls[0]?.voiceNameOverride,
      geminiTtsCalls[1]?.voiceNameOverride
    );

    // Verify Gathering Mode prompt instructions and speaker metadata on inputTranscript & turnComplete
    assert.match(streamCalls[0]?.systemInstruction ?? '', /multi-speaker gathering/i);
    assert.match(streamCalls[0]?.turnPrompt ?? '', /speaker: Speaker 1, male/);
    assert.match(streamCalls[1]?.turnPrompt ?? '', /speaker: Speaker 2, female/);
    assert.match(streamCalls[1]?.turnPrompt ?? '', /\[Speaker 1\]/);

    assert.equal(completes[0]?.meta?.speakerId, '1');
    assert.equal(completes[0]?.meta?.speakerLabel, 'Speaker 1');
    assert.equal(completes[0]?.meta?.speakerColorIndex, 0);
    assert.equal(completes[0]?.meta?.speakerVoiceStatus, 'preset');
    assert.equal(completes[1]?.meta?.speakerId, '2');
    assert.equal(completes[1]?.meta?.speakerLabel, 'Speaker 2');
    assert.equal(completes[1]?.meta?.speakerColorIndex, 1);
    assert.equal(completes[1]?.meta?.speakerVoiceStatus, 'preset');

    const spk1InputMeta = inputFrames.find(
      (f) => f.turnId === completes[0]?.turnId && f.meta?.speakerId === '1'
    );
    assert.ok(spk1InputMeta, 'Expected speaker metadata on inputTranscript for Speaker 1');
    assert.equal(spk1InputMeta.meta?.speakerLabel, 'Speaker 1');

    // Now Thai speaker talks hands-free back to the Estonian group (th -> et)
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'สวัสดีทุกคน ดีใจที่ได้เจอกันนะ',
            is_final: true,
            language: 'th',
            speaker: '3',
            confidence: 0.96,
            start_ms: 3200,
            end_ms: 4800,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => completes.length === 3,
      3_000,
      'Thai hands-free turn complete'
    );

    // Thai speaker must NOT be registered in speakerRegistry or given a room speakerId/voiceNameOverride
    assert.equal(
      speakerProfiles.some((p) => p.speakerId === '3'),
      false,
      'Thai speaker must NOT be registered or cloned in speakerRegistry'
    );
    assert.equal(completes[2]?.meta?.sourceLang, 'th');
    assert.equal(completes[2]?.meta?.targetLang, 'et');
    assert.equal(completes[2]?.meta?.speakerId, undefined);
    assert.match(streamCalls[2]?.systemInstruction ?? '', /multi-speaker gathering/i);
    assert.match(streamCalls[2]?.turnPrompt ?? '', /speaker: Ploy/);
    assert.equal(geminiTtsCalls[2]?.targetLang, 'et');
    assert.equal(geminiTtsCalls[2]?.voiceGender, 'female');
    assert.equal(
      geminiTtsCalls[2]?.voiceNameOverride,
      undefined,
      'Thai speaker must use own voice without room-speaker voiceNameOverride'
    );

    controller.close();
    controller = null;

    // Also verify distinct Turn-1 Soniox TTS preset voices when proTts=soniox-tts-rt-v2 & autoClone=false
    sttStartPayload = null;
    const sonioxCompletes: Array<{ turnId: number; meta?: LiveTurnCompleteMeta }> = [];
    const sonioxSpeakers: GatheringSpeakerProfile[] = [];
    sonioxTtsController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId, meta) =>
        sonioxCompletes.push({ turnId, meta }),
      onGatheringSpeaker: (s) => sonioxSpeakers.push(s),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        const out = /Kohvi/i.test(utt) ? 'ขอกาแฟหน่อยครับ' : 'ขอชาด้วยค่ะ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    sendSinePcmAudio(sonioxTtsController, 125, 1200);
    sendSinePcmAudio(sonioxTtsController, 225, 1200);
    requireWs(sttWs, 'STT (Soniox TTS)').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Kohvi palun.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 1200,
          },
          {
            text: ' Teed ka palun.',
            is_final: true,
            language: 'et',
            speaker: '2',
            confidence: 0.95,
            start_ms: 1200,
            end_ms: 2400,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => sonioxCompletes.length === 2,
      3_000,
      'Soniox TTS Gathering turns complete'
    );
    const spk1Soniox = sonioxSpeakers.find((s) => s.speakerId === '1');
    const spk2Soniox = sonioxSpeakers.find((s) => s.speakerId === '2');
    assert.ok(spk1Soniox && spk2Soniox);
    assert.notEqual(spk1Soniox.sonioxVoiceName, spk2Soniox.sonioxVoiceName);
    assert.equal(sonioxTtsConfigs.length, 2);
    assert.equal(sonioxTtsConfigs[0]?.voice, spk1Soniox.sonioxVoiceName);
    assert.equal(sonioxTtsConfigs[1]?.voice, spk2Soniox.sonioxVoiceName);
  } finally {
    controller?.close();
    sonioxTtsController?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Gathering Mode auto-clone lifecycle (preset -> cloning -> cloned) speaks cloned voice on Soniox TTS, falls back to user Pro TTS preset on Soniox error, and deletes voice on close()', async () => {
  resetSonioxSttRegionPreferenceForTests();

  // Mock HTTP server for Soniox /v1/voices
  let postVoiceCalls = 0;
  let postHadWavHeader = false;
  let postAuthHeader = '';
  let pollCalls = 0;
  const deletedVoiceIds: string[] = [];

  const voiceApiServer = http.createServer((req, res) => {
    const reqUrl = req.url ?? '';
    if (req.method === 'POST' && reqUrl === '/v1/voices') {
      postVoiceCalls += 1;
      postAuthHeader = String(req.headers.authorization ?? '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        postHadWavHeader = body.includes(Buffer.from('RIFF')) && body.includes(Buffer.from('WAVE'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'voice_clone_spk1',
            name: 'khuu-test-spk-1',
            models: [{ model: 'tts-rt-v2', status: 'processing' }],
          })
        );
      });
      return;
    }
    if (req.method === 'GET' && reqUrl === '/v1/voices/voice_clone_spk1') {
      pollCalls += 1;
      const status = pollCalls >= 2 ? 'ready' : 'processing';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'voice_clone_spk1',
          name: 'khuu-test-spk-1',
          models: [{ model: 'tts-rt-v2', status }],
        })
      );
      return;
    }
    if (req.method === 'DELETE' && reqUrl === '/v1/voices/voice_clone_spk1') {
      deletedVoiceIds.push('voice_clone_spk1');
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Mock STT + Soniox TTS WebSocket server
  const wsServer = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let failNextSonioxTts = false;
  const sonioxTtsVoicesUsed: string[] = [];

  wsServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
            sonioxTtsVoicesUsed.push(typeof msg.voice === 'string' ? msg.voice : '');
          }
          if (msg.text_end === true && activeStreamId) {
            if (failNextSonioxTts) {
              failNextSonioxTts = false;
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  error_code: 500,
                  error_message: 'Simulated cloned voice stream error',
                })
              );
              return;
            }
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: makeFakePcmBase64(4800, 0x44),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw, isBinary) => {
          if (isBinary) return;
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const voiceApiPort = await listenEphemeral(voiceApiServer);
  const wsPort = await listenEphemeral(wsServer);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;

  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const geminiTtsCalls: StreamNativeSpeechParams[] = [];
    const healthEvents: LiveHealthEvent[] = [];
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_clone',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'gemini-3.8-tts',
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${wsPort}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${wsPort}/tts-websocket`],
      voiceCloneClientOptions: {
        baseUrl: `http://127.0.0.1:${voiceApiPort}`,
        pollIntervalMs: 15,
        pollTimeoutMs: 2_000,
      },
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        const out = /sööma/i.test(utt)
          ? 'ไปกินข้าวกันเลยไหมครับ'
          : /restoran/i.test(utt)
          ? 'ร้านอาหารนี้อร่อยยอดเยี่ยมมากครับ'
          : 'วันนี้อากาศดีมากเลยครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
      streamNativeSpeech: async (p) => {
        geminiTtsCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    // Stream 5.0s clean 125 Hz male PCM before any TTS playback -> qualifies for auto-clone (>= 4.5s)
    sendSinePcmAudio(controller, 125, 5000);

    // Turn 1: triggers preset -> cloning -> (async poll) -> cloned; speaks on Turn-1 Gemini preset voice without blocking
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.94,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(() => completes.length === 1, 3_000, 'Turn 1 complete');
    await waitForCondition(
      () => speakerEvents.some((e) => e.voiceStatus === 'cloned'),
      3_000,
      'Speaker 1 cloned status emitted'
    );

    assert.equal(postVoiceCalls, 1);
    assert.equal(postAuthHeader, 'Bearer sk_test_clone');
    assert.equal(postHadWavHeader, true, 'Voice clone upload must carry valid RIFF/WAVE header');
    assert.ok(pollCalls >= 2, 'Expected GET /v1/voices/{id} polling until ready');

    const spk1Statuses = speakerEvents
      .filter((e) => e.speakerId === '1')
      .map((e) => e.voiceStatus);
    assert.deepEqual(
      spk1Statuses,
      ['preset', 'cloning', 'cloned'],
      'Speaker 1 must transition preset -> cloning -> cloned'
    );
    const clonedProfile = speakerEvents.find(
      (e) => e.speakerId === '1' && e.voiceStatus === 'cloned'
    );
    assert.equal(clonedProfile?.clonedVoiceId, 'voice_clone_spk1');
    assert.equal(
      geminiTtsCalls.length,
      1,
      'Turn 1 must speak via user Gemini 3.8 TTS preset voice while cloning runs async'
    );
    assert.equal(
      geminiTtsCalls[0]?.voiceNameOverride,
      clonedProfile?.geminiVoiceName
    );

    // Turn 2: Speaker 1 is now cloned -> MUST synthesize via SonioxTtsWebSocketClient with voice: clonedVoiceId!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Kas lähme nüüd sööma?',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.96,
            start_ms: 5100,
            end_ms: 6300,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(() => completes.length === 2, 3_000, 'Turn 2 complete');
    assert.deepEqual(sonioxTtsVoicesUsed, ['voice_clone_spk1']);
    assert.equal(
      geminiTtsCalls.length,
      1,
      'Cloned Turn 2 must NOT call Gemini TTS when Soniox cloned TTS succeeds'
    );
    assert.equal(completes[1]?.meta?.speakerVoiceStatus, 'cloned');

    // Turn 3: Cloned Soniox TTS fails -> gracefully falls back to user's selected Gemini 3.8 TTS with speaker's preset voice!
    failNextSonioxTts = true;
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'See restoran on suurepärane.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 6500,
            end_ms: 8000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(() => completes.length === 3, 3_000, 'Turn 3 fallback complete');
    assert.equal(sonioxTtsVoicesUsed.length, 2);
    assert.equal(sonioxTtsVoicesUsed[1], 'voice_clone_spk1');
    assert.equal(
      geminiTtsCalls.length,
      2,
      'Failed cloned Soniox TTS must fall back to Gemini 3.8 TTS'
    );
    assert.equal(
      geminiTtsCalls[1]?.voiceNameOverride,
      clonedProfile?.geminiVoiceName
    );
    assert.ok(
      healthEvents.some(
        (h) =>
          h.code === 'tts_fallback' &&
          h.detail?.includes('from=soniox-cloned-voice')
      ),
      'Expected tts_fallback health event on cloned voice fallback'
    );

    // close() must fire DELETE /v1/voices/voice_clone_spk1
    controller.close();
    controller = null;
    await waitForCondition(
      () => deletedVoiceIds.includes('voice_clone_spk1'),
      2_000,
      'DELETE /v1/voices/voice_clone_spk1 on close()'
    );
    assert.deepEqual(deletedVoiceIds, ['voice_clone_spk1']);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(wsServer);
    await closeServer(voiceApiServer);
  }
});

test('Gathering Mode excludes active-playback audio from voice cloning and applies live gatheringSpeakerUpdate rename & gender override to subsequent prompts and voices', async () => {
  resetSonioxSttRegionPreferenceForTests();

  let postVoiceCalls = 0;
  const voiceApiServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/voices') {
      postVoiceCalls += 1;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'should_not_be_created', name: 'x', models: [] }));
  });

  const wsServer = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  wsServer.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const voiceApiPort = await listenEphemeral(voiceApiServer);
  const wsPort = await listenEphemeral(wsServer);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;

  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const geminiTtsCalls: StreamNativeSpeechParams[] = [];
    const inputEvents: Array<{
      turnId: number;
      meta?: LiveInputTranscriptMeta;
    }> = [];
    const completes: Array<{
      turnId: number;
      meta?: LiveTurnCompleteMeta;
    }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_update',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        tone: 'polite',
        liveTts: 'gemini-3.8-tts',
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      isAborted: () => false,
      onInputTranscript: (_text, turnId, meta) =>
        inputEvents.push({ turnId, meta }),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId, meta) =>
        completes.push({ turnId, meta }),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${wsPort}/transcribe-websocket`],
      voiceCloneClientOptions: {
        baseUrl: `http://127.0.0.1:${voiceApiPort}`,
        pollIntervalMs: 15,
        pollTimeoutMs: 500,
      },
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        const utt = extractUtterance(p.turnPrompt);
        const out = /õhtusöögi/i.test(utt)
          ? 'ขอบคุณทุกคนสำหรับมื้อเย็นนะคะ'
          : 'นี่คือการทดสอบตอนลำโพงกำลังเล่นอยู่ครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
      streamNativeSpeech: async (p) => {
        geminiTtsCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    // Simulate active loudspeaker playback while 5.0s of PCM arrives -> must be marked playbackActive & excluded!
    controller.onPlaybackState({ state: 'started', remainingMs: 5_000 });
    sendSinePcmAudio(controller, 120, 5000);
    controller.onPlaybackState({ state: 'ended' });

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'See on testimine, kui kõlar mängib samal ajal.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(() => completes.length === 1, 3_000, 'Playback-masked turn complete');
    assert.equal(
      postVoiceCalls,
      0,
      'PCM recorded during active playback must NEVER be uploaded for voice cloning'
    );
    assert.equal(speakerEvents[0]?.speechDurationMs, 0);
    assert.equal(speakerEvents[0]?.voiceStatus, 'preset');

    // Now apply live gatheringSpeakerUpdate: rename Speaker 1 -> "Kati" and lock gender -> "female"
    controller.updateGatheringSpeaker?.({
      speakerId: '1',
      customName: 'Kati',
      gender: 'female',
    });

    const updatedEvent = speakerEvents[speakerEvents.length - 1];
    assert.ok(updatedEvent, 'Expected immediate onGatheringSpeaker emission on user update');
    assert.equal(updatedEvent.speakerId, '1');
    assert.equal(updatedEvent.customName, 'Kati');
    assert.equal(updatedEvent.label, 'Kati');
    assert.equal(updatedEvent.gender, 'female');
    const femaleVoice = updatedEvent.geminiVoiceName;

    // Next turn from Speaker 1 must reflect customName "Kati", gender "female" (ค่ะ/คะ/นะคะ),
    // updated female Gemini voiceNameOverride, and updated speakerLabel on WS frames!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Aitäh kõigile õhtusöögi eest!',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.96,
            start_ms: 5200,
            end_ms: 6800,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(() => completes.length === 2, 3_000, 'Renamed speaker turn complete');
    assert.match(streamCalls[1]?.turnPrompt ?? '', /speaker: Kati, female \(ค่ะ\/คะ\/นะคะ\)/);
    assert.equal(geminiTtsCalls[1]?.voiceNameOverride, femaleVoice);
    assert.equal(geminiTtsCalls[1]?.voiceGender, 'female');
    assert.equal(completes[1]?.meta?.speakerLabel, 'Kati');
    assert.ok(
      inputEvents.some(
        (e) => e.turnId === completes[1]?.turnId && e.meta?.speakerLabel === 'Kati'
      ),
      'Expected inputTranscript metadata to carry updated customName "Kati"'
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(wsServer);
    await closeServer(voiceApiServer);
  }
});

test('Gathering Mode resolves EU vs Global Soniox Voice API baseUrl from active STT region when voiceCloneClientOptions.baseUrl is omitted', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const wsServer = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let activeSttWs: WebSocket | null = null;

  wsServer.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      activeSttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const wsPort = await listenEphemeral(wsServer);
  const fetchCalls: Array<{ method: string; url: string }> = [];
  let voiceSeq = 0;

  const restoreMockFetch = withMockFetch(async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ method, url });
    if (method === 'POST' && url.endsWith('/v1/voices')) {
      voiceSeq += 1;
      return new Response(
        JSON.stringify({
          id: `voice_reg_${voiceSeq}`,
          name: `spk-${voiceSeq}`,
          models: [{ model: 'tts-rt-v2', status: 'ready' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });

  let euController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let globalController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    // 1. EU STT region -> must hit https://api.eu.soniox.com/v1/voices
    const euSpeakers: GatheringSpeakerProfile[] = [];
    euController = await connectUnifiedLiveBridge({
      apiKey: 'sk_eu_key',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onGatheringSpeaker: (s) => euSpeakers.push(s),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${wsPort}/stt-rt.eu.soniox.com/transcribe-websocket`,
      ],
      streamTextTranslation: async (p) => {
        p.onTextDelta('สวัสดีครับ');
        return { producedOutput: true, fullText: 'สวัสดีครับ' };
      },
    });

    sendSinePcmAudio(euController, 125, 5000);
    requireWs(activeSttWs, 'EU STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere kõigile, täna on nii ilus ilm Tallinnas.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => euSpeakers.some((s) => s.voiceStatus === 'preset'),
      2_000,
      'EU speaker registered while voice output is off'
    );
    assert.equal(
      fetchCalls.some((c) => c.method === 'POST'),
      false,
      'EU clone must not upload while textOnly=true'
    );
    euController.onVoiceOutputUpdate(false);
    await waitForCondition(
      () => euSpeakers.some((s) => s.voiceStatus === 'cloned'),
      2_000,
      'EU voice clone ready'
    );
    euController.close();
    euController = null;
    await waitForCondition(
      () =>
        fetchCalls.some(
          (c) =>
            c.method === 'DELETE' &&
            c.url === 'https://api.eu.soniox.com/v1/voices/voice_reg_1'
        ),
      2_000,
      'EU voice clone deleted on close'
    );
    assert.ok(
      fetchCalls.some(
        (c) =>
          c.method === 'POST' && c.url === 'https://api.eu.soniox.com/v1/voices'
      ),
      `Expected EU POST https://api.eu.soniox.com/v1/voices, got: ${JSON.stringify(fetchCalls)}`
    );

    // 2. Global STT region -> must hit https://api.soniox.com/v1/voices
    fetchCalls.length = 0;
    const globalSpeakers: GatheringSpeakerProfile[] = [];
    globalController = await connectUnifiedLiveBridge({
      apiKey: 'sk_global_key',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onGatheringSpeaker: (s) => globalSpeakers.push(s),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${wsPort}/stt-rt.soniox.com/transcribe-websocket`,
      ],
      streamTextTranslation: async (p) => {
        p.onTextDelta('สวัสดีค่ะ');
        return { producedOutput: true, fullText: 'สวัสดีค่ะ' };
      },
    });

    sendSinePcmAudio(globalController, 220, 5000);
    requireWs(activeSttWs, 'Global STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere kõigile, mul on nii hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => globalSpeakers.some((s) => s.voiceStatus === 'preset'),
      2_000,
      'Global speaker registered while voice output is off'
    );
    assert.equal(
      fetchCalls.some((c) => c.method === 'POST'),
      false,
      'Global clone must not upload while textOnly=true'
    );
    globalController.onVoiceOutputUpdate(false);
    await waitForCondition(
      () => globalSpeakers.some((s) => s.voiceStatus === 'cloned'),
      2_000,
      'Global voice clone ready'
    );
    globalController.close();
    globalController = null;
    await waitForCondition(
      () =>
        fetchCalls.some(
          (c) =>
            c.method === 'DELETE' &&
            c.url === 'https://api.soniox.com/v1/voices/voice_reg_2'
        ),
      2_000,
      'Global voice clone deleted on close'
    );
    assert.ok(
      fetchCalls.some(
        (c) =>
          c.method === 'POST' && c.url === 'https://api.soniox.com/v1/voices'
      ),
      `Expected Global POST https://api.soniox.com/v1/voices, got: ${JSON.stringify(fetchCalls)}`
    );
  } finally {
    restoreMockFetch();
    euController?.close();
    globalController?.close();
    wss.close();
    await closeServer(wsServer);
  }
});

test('Gathering Mode manual tap-to-speak never splits mid-recording on speaker_change and disables ephemeral voice clone uploads', async () => {
  resetSonioxSttRegionPreferenceForTests();

  let postVoiceCalls = 0;
  const voiceApiServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/voices') {
      postVoiceCalls += 1;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'should_not_upload', name: 'x', models: [] }));
  });

  const wsServer = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  wsServer.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          ws.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
        }
      });
    });
  });

  const voiceApiPort = await listenEphemeral(voiceApiServer);
  const wsPort = await listenEphemeral(wsServer);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;

  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const speakerProfiles: GatheringSpeakerProfile[] = [];
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_manual_gathering',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'manual',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onGatheringSpeaker: (s) => speakerProfiles.push(s),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${wsPort}/transcribe-websocket`],
      voiceCloneClientOptions: {
        baseUrl: `http://127.0.0.1:${voiceApiPort}`,
        pollIntervalMs: 15,
        pollTimeoutMs: 500,
      },
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        p.onTextDelta('สวัสดีทุกคน วันนี้อากาศดีมากเลยครับ');
        return {
          producedOutput: true,
          fullText: 'สวัสดีทุกคน วันนี้อากาศดีมากเลยครับ',
        };
      },
    });

    // Push 5.0s clean 125 Hz male PCM (>= 4.5s clone threshold) before tapping Done
    sendSinePcmAudio(controller, 125, 5000);

    // Diarization flickers "1" -> "2" mid-recording BEFORE user taps Done -> MUST NOT split!
    requireWs(sttWs, 'Manual STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere kõigile, ',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 2500,
          },
          {
            text: 'täna on nii ilus ilm siin.',
            is_final: true,
            language: 'et',
            speaker: '2',
            confidence: 0.95,
            start_ms: 2500,
            end_ms: 5000,
          },
        ],
      })
    );

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      streamCalls.length,
      0,
      'Manual Gathering turn must NOT translate/split early on speaker_change'
    );
    assert.equal(
      completes.length,
      0,
      'Manual Gathering turn must NOT emit early turnComplete before onActivityEnd'
    );

    // User taps Done -> single combined turn translates and completes cleanly with ZERO voice-clone uploads!
    controller.onActivityEnd();
    await waitForCondition(
      () => completes.length === 1,
      2_000,
      'Manual Gathering turn complete after onActivityEnd'
    );

    assert.equal(streamCalls.length, 1);
    assert.equal(
      extractUtterance(streamCalls[0]?.turnPrompt ?? ''),
      'Tere kõigile, täna on nii ilus ilm siin.'
    );
    assert.equal(completes[0]?.empty, false);
    assert.equal(
      postVoiceCalls,
      0,
      'Manual Gathering mode must NEVER upload ephemeral voice clones'
    );
    const detectedProfile = speakerProfiles[speakerProfiles.length - 1];
    assert.ok(detectedProfile, 'Expected pitch-matched Turn-1 speaker profile in manual mode');
    assert.equal(detectedProfile.gender, 'male');
    assert.equal(detectedProfile.voiceStatus, 'preset');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(wsServer);
    await closeServer(voiceApiServer);
  }
});

async function createGatheringSttHarness(): Promise<{
  wsPort: number;
  getSttWs: () => WebSocket | null;
  close: () => Promise<void>;
}> {
  const harness = await createSonioxWsTestServer({
    onTtsConnection: (ws) => {
      ws.on('message', () => {});
    },
  });
  return {
    wsPort: harness.wsPort,
    getSttWs: harness.getSttWs,
    close: harness.close,
  };
}

test('Gathering Mode textOnly defers voice cloning until voice output is enabled and reports Gathering usage stats', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry();

  const fakeVoice = createFakeFaceToFaceVoiceManager();
  const fakeVoiceManager = fakeVoice.manager;
  const enrollRequests = fakeVoice.enrollments;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const completes: Array<{ turnId: number; meta?: LiveTurnCompleteMeta }> =
      [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_deferred_clone',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId, meta) =>
        completes.push({ turnId, meta }),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out = 'วันนี้อากาศดีมากเลยครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const initialStats = controller.getUsageStats?.();
    assert.ok(initialStats);
    assert.equal(initialStats.gatheringSpeakers, 0);
    assert.equal(initialStats.gatheringClones, 0);
    assert.equal(initialStats.gatheringCloneFails, 0);
    assert.equal(initialStats.voiceOutputToggles, 0);

    sendSinePcmAudio(controller, 125, 5000);
    requireWs(harness.getSttWs(), 'Gathering STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'textOnly Gathering turn complete'
    );
    await waitForCondition(
      () =>
        speakerEvents.some(
          (s) =>
            s.speakerId === '1' &&
            s.voiceStatus === 'preset' &&
            s.gender === 'male'
        ),
      2_000,
      'speaker registered with pitch gender while voices are off'
    );

    // (a) Voices are OFF: speaker registers cleanly, but no clone enrollment starts.
    assert.equal(
      enrollRequests.length,
      0,
      'Must not enroll a cloned voice while textOnly=true'
    );
    const beforeUnmuteStats = controller.getUsageStats?.();
    assert.ok(beforeUnmuteStats);
    assert.equal(beforeUnmuteStats.gatheringSpeakers, 1);
    assert.equal(beforeUnmuteStats.gatheringClones, 0);
    assert.equal(beforeUnmuteStats.gatheringCloneFails, 0);
    assert.equal(beforeUnmuteStats.voiceOutputToggles, 0);

    const turnTelemetry = telemetryEvents(telemetryLines, 'turn');
    assert.equal(turnTelemetry.length, 1);
    assert.equal(turnTelemetry[0]?.gathering, true);
    assert.equal(turnTelemetry[0]?.hasSpeakerId, true);
    assert.equal(turnTelemetry[0]?.voiceStatus, 'preset');
    assert.equal('speakerLabel' in (turnTelemetry[0] ?? {}), false);
    assert.equal(
      JSON.stringify(turnTelemetry[0] ?? {}).includes('Speaker 1'),
      false
    );
    assert.equal(
      JSON.stringify(turnTelemetry[0] ?? {}).includes('Täna on'),
      false
    );

    // (b) Voices turn back ON mid-session: deferred enrollment starts immediately.
    controller.onVoiceOutputUpdate(false);
    assert.equal(
      enrollRequests.length,
      1,
      'Expected immediate deferred enrollSpeakerVoice on unmute'
    );
    assert.equal(enrollRequests[0]?.slot, '1');
    assert.equal(enrollRequests[0]?.sampleRate, 16000);
    assert.equal(enrollRequests[0]?.pcmBytes, 5000 * 32);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 1);
    assert.ok(
      speakerEvents.some(
        (s) => s.speakerId === '1' && s.voiceStatus === 'cloning'
      )
    );

    // Complete the async clone callback -> gatheringClones increments.
    enrollRequests[0]?.callbacks?.onReady?.('voice_deferred_1');
    await waitForCondition(
      () => speakerEvents.some((s) => s.voiceStatus === 'cloned'),
      2_000,
      'deferred clone completes'
    );

    // (c) getUsageStats reports Gathering telemetry accurately.
    const afterUnmuteStats = controller.getUsageStats?.();
    assert.ok(afterUnmuteStats);
    assert.equal(afterUnmuteStats.gatheringSpeakers, 1);
    assert.equal(afterUnmuteStats.gatheringClones, 1);
    assert.equal(afterUnmuteStats.gatheringCloneFails, 0);
    assert.equal(afterUnmuteStats.voiceOutputToggles, 1);
    const clonedProfile = speakerEvents.find(
      (s) => s.speakerId === '1' && s.voiceStatus === 'cloned'
    );
    assert.equal(clonedProfile?.clonedVoiceId, 'voice_deferred_1');

    // Re-sending the same muted value is ignored; real toggles count and never re-clone.
    controller.onVoiceOutputUpdate(false);
    controller.onVoiceOutputUpdate(true);
    controller.onVoiceOutputUpdate(false);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 3);
    assert.equal(enrollRequests.length, 1);
  } finally {
    restoreTelemetry();
    controller?.close();
    await harness.close();
  }
});

test('Gathering Mode deferred clone failure increments gatheringCloneFails and returns speaker to preset for one retry', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  const fakeVoice = createFakeFaceToFaceVoiceManager({
    enrollResult: false,
  });
  const fakeVoiceManager = fakeVoice.manager;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const completes: number[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_deferred_clone_fail',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out = 'วันนี้อากาศดีมากเลยครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    sendSinePcmAudio(controller, 125, 5000);
    requireWs(harness.getSttWs(), 'Gathering STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'turn complete');
    await waitForCondition(
      () =>
        speakerEvents.some(
          (s) => s.speakerId === '1' && s.voiceStatus === 'preset'
        ),
      2_000,
      'speaker registered while voices are off'
    );
    assert.equal(fakeVoice.enrollments.length, 0);

    controller.onVoiceOutputUpdate(false);
    assert.deepEqual(
      fakeVoice.enrollments.map((entry) => entry.slot),
      ['1']
    );
    const lastSpeakerEvent = speakerEvents[speakerEvents.length - 1];
    assert.equal(
      lastSpeakerEvent?.speakerId,
      '1',
      'Expected speaker 1 retry profile after enrollSpeakerVoice returned false'
    );
    assert.equal(
      lastSpeakerEvent?.voiceStatus,
      'preset',
      'Expected first clone failure to return speaker to preset for one retry'
    );
    const stats = controller.getUsageStats?.();
    assert.ok(stats);
    assert.equal(stats.gatheringSpeakers, 1);
    assert.equal(stats.gatheringClones, 0);
    assert.equal(stats.gatheringCloneFails, 1);
    assert.equal(stats.voiceOutputToggles, 1);
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Gathering Mode async voice clone onFailed returns speaker to preset, re-emits profile, and ignores callbacks after close', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  const enrollRequests: Array<{
    speakerId: string;
    callbacks?: SonioxVoiceEnrollCallbacks;
  }> = [];
  const fakeVoiceManager = {
    enrollSpeakerVoice: (
      speakerId: string,
      _pcm: Buffer | Uint8Array,
      _sampleRate: number,
      callbacks?: SonioxVoiceEnrollCallbacks
    ) => {
      enrollRequests.push({ speakerId, callbacks });
      return true;
    },
    cleanupAll: async () => {},
  } as unknown as SonioxEphemeralVoiceManager;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_async_clone_fail',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out = 'วันนี้อากาศดีมากเลยครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    sendSinePcmAudio(controller, 125, 5000);
    requireWs(harness.getSttWs(), 'Gathering STT (async onFailed)').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'Gathering turn complete');
    await waitForCondition(
      () =>
        speakerEvents.some(
          (s) => s.speakerId === '1' && s.voiceStatus === 'preset'
        ),
      2_000,
      'initial preset profile emitted'
    );

    controller.onVoiceOutputUpdate(false);
    assert.equal(enrollRequests.length, 1);
    assert.equal(enrollRequests[0]?.speakerId, '1');
    await waitForCondition(
      () =>
        speakerEvents.some(
          (s) => s.speakerId === '1' && s.voiceStatus === 'cloning'
        ),
      2_000,
      'cloning profile emitted'
    );

    enrollRequests[0]?.callbacks?.onFailed?.('simulated voice clone failure');
    const failedProfile = speakerEvents[speakerEvents.length - 1];
    assert.equal(failedProfile?.speakerId, '1');
    assert.equal(failedProfile?.voiceStatus, 'preset');
    assert.equal(failedProfile?.clonedVoiceId, undefined);
    const statsAfterFail = controller.getUsageStats?.();
    assert.equal(statsAfterFail?.gatheringClones, 0);
    assert.equal(statsAfterFail?.gatheringCloneFails, 1);

    controller.close();
    const eventsAfterClose = speakerEvents.length;
    enrollRequests[0]?.callbacks?.onFailed?.('late failure after close');
    assert.equal(controller.getUsageStats?.()?.gatheringCloneFails, 1);
    assert.equal(speakerEvents.length, eventsAfterClose);
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Gathering Mode close swallows rejected voiceManager.cleanupAll without unhandled rejection and cleans up once', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const sttServer = await createMockSonioxSttServer();
  let cleanupCalls = 0;
  const fakeVoiceManager = {
    enrollSpeakerVoice: () => true,
    cleanupAll: () => {
      cleanupCalls += 1;
      return Promise.reject(new Error('simulated cleanup rejection'));
    },
  } as unknown as SonioxEphemeralVoiceManager;
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_cleanup_reject',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [sttServer.wsUrl],
    });
    assert.doesNotThrow(() => controller?.close());
    assert.doesNotThrow(() => controller?.close());
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(cleanupCalls, 1);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    controller?.close();
    await sttServer.close();
  }
});

async function createFaceToFaceLiveHarness(): Promise<{
  port: number;
  getSttWs: () => WebSocket | null;
  ttsStartConfigs: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const ttsStartConfigs: Array<Record<string, unknown>> = [];
  const harness = await createSonioxWsTestServer({
    onTtsConnection: (ws) => {
      let activeStreamId = '';
      ws.on('message', (raw) => {
        const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
        if (typeof msg.stream_id === 'string' && typeof msg.model === 'string') {
          activeStreamId = msg.stream_id;
          ttsStartConfigs.push(msg);
        }
        if (msg.text_end === true && activeStreamId) {
          ws.send(
            JSON.stringify({
              stream_id: activeStreamId,
              audio: makeFakePcmBase64(4800, 0x33),
              audio_end: true,
            })
          );
        }
      });
    },
  });
  return {
    port: harness.wsPort,
    getSttWs: harness.getSttWs,
    ttsStartConfigs,
    close: harness.close,
  };
}

test('Face-to-Face Auto Live auto-clones both speakers ephemerally, uses accented presets first, switches each side to cloned UUIDs, and cleans up both voices on close()', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const pendingPosts = new Map<
    string,
    { name: string; wavBytes: number; resolve: (response: Response) => void }
  >();
  const postSlots: string[] = [];
  const postWavBytesBySlot = new Map<string, number>();
  const deletedVoiceIds: string[] = [];

  const restoreMockFetch = withMockFetch(async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.endsWith('/v1/voices')) {
      const form = init?.body as FormData | undefined;
      const rawName = form?.get('name');
      const name = typeof rawName === 'string' ? rawName : '';
      const slot = name.includes('f2f-th')
        ? 'f2f-th'
        : name.includes('f2f-partner')
        ? 'f2f-partner'
        : 'unknown';
      const file = form?.get('file');
      const wavBytes = file instanceof Blob ? file.size : 0;
      postSlots.push(slot);
      postWavBytesBySlot.set(slot, wavBytes);
      return new Promise<Response>((resolve) => {
        pendingPosts.set(slot, { name, wavBytes, resolve });
      });
    }
    if (method === 'DELETE') {
      const id = url.split('/').pop() ?? '';
      deletedVoiceIds.push(decodeURIComponent(id));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  });

  const releaseClone = async (slot: string, id: string) => {
    await waitForCondition(
      () => pendingPosts.has(slot),
      2_000,
      `clone POST for ${slot}`
    );
    const pending = pendingPosts.get(slot)!;
    pendingPosts.delete(slot);
    pending.resolve(
      new Response(
        JSON.stringify({
          id,
          name: pending.name,
          models: [{ model: 'tts-rt-v2', status: 'ready' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
  };

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_autoclone',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      voiceCloneClientOptions: {
        baseUrl: 'https://voice-f2f.test',
        pollIntervalMs: 15,
        pollTimeoutMs: 2_000,
      },
      streamTextTranslation: async (p) => {
        const source = p.sourceText ?? '';
        const out = /Täna on Tallinnas/.test(source)
          ? 'วันนี้อากาศที่ทาลลินน์ดีมากและเราทุกคนยินดีมากที่ได้อยู่ที่นี่ด้วยกันครับ'
          : /วันนี้อากาศดีมาก/.test(source)
          ? 'Täna on väga ilus ilm ja mul on väga hea meel, et sain siia kõigi teie juurde tulla.'
          : /ขอบคุณมากนะคะ/.test(source)
          ? 'Suur aitäh teile kõigile, et aitasite täna kõige selle juures nii hoolivalt kaasa.'
          : 'คืนนี้พวกเราไปทานอาหารเย็นที่ร้านอาหารด้วยกันไหมครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Face-to-Face STT');

    // Clean pre-playback PCM for both sides: [0..5000ms] partner (male 125 Hz),
    // [5000..10000ms] Thai speaker (female 220 Hz).
    sendSinePcmAudio(controller, 125, 5000);
    sendSinePcmAudio(controller, 220, 5000);

    // Turn 1 (partner -> TH): still preset accented Western male voice "Adrian"
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'F2F turn 1');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 1,
      2_000,
      'F2F turn 1 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[0]?.voice,
      'Adrian',
      'Western male speaker must start with accented Adrian preset before cloning'
    );
    assert.deepEqual(postSlots, ['f2f-partner']);
    assert.ok(
      (postWavBytesBySlot.get('f2f-partner') ?? 0) >= 4_500 * 32,
      'Partner clone enrollment must include >= 4.5s of clean PCM'
    );

    await releaseClone('f2f-partner', 'voice_clone_f2f_partner');
    await waitForCondition(
      () => controller?.getUsageStats?.()?.gatheringClones === 1,
      2_000,
      'partner ephemeral clone ready'
    );

    // Turn 2 (TH -> partner): default American female voice "Grace" while cloning
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'F2F turn 2');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 2,
      2_000,
      'F2F turn 2 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[1]?.voice,
      'Grace',
      'Without voiceMatch=1, Thai female speaker starts with default American Grace preset before cloning'
    );
    assert.deepEqual(postSlots, ['f2f-partner', 'f2f-th']);
    assert.ok(
      (postWavBytesBySlot.get('f2f-th') ?? 0) >= 4_500 * 32,
      'Thai speaker clone enrollment must include >= 4.5s of clean PCM'
    );

    await releaseClone('f2f-th', 'voice_clone_f2f_th');
    await waitForCondition(
      () => controller?.getUsageStats?.()?.gatheringClones === 2,
      2_000,
      'Thai ephemeral clone ready'
    );

    // Turn 3 (TH -> partner) must now use the cloned Thai voice UUID
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ขอบคุณมากนะคะที่ช่วยดูแลทุกอย่างวันนี้',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 10000,
            end_ms: 11500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 3_000, 'F2F turn 3');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 3,
      2_000,
      'F2F turn 3 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[2]?.voice,
      'voice_clone_f2f_th',
      'Thai speaker must switch to cloned voice UUID after ready'
    );

    // Turn 4 (partner -> TH) must now use the cloned partner voice UUID
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Kas lähme täna õhtul koos restorani sööma?',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 11500,
            end_ms: 13000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 4, 3_000, 'F2F turn 4');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 4,
      2_000,
      'F2F turn 4 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[3]?.voice,
      'voice_clone_f2f_partner',
      'Western speaker must switch to cloned voice UUID after ready'
    );
    assert.deepEqual(postSlots, ['f2f-partner', 'f2f-th']);
    const stats = controller.getUsageStats?.();
    assert.equal(stats?.gatheringClones, 2);
    assert.equal(stats?.gatheringCloneFails, 0);

    controller.close();
    controller = null;
    await waitForCondition(
      () =>
        deletedVoiceIds.includes('voice_clone_f2f_partner') &&
        deletedVoiceIds.includes('voice_clone_f2f_th'),
      2_000,
      'both ephemeral Face-to-Face voices deleted on close()'
    );
    assert.deepEqual([...deletedVoiceIds].sort(), [
      'voice_clone_f2f_partner',
      'voice_clone_f2f_th',
    ]);
  } finally {
    restoreMockFetch();
    controller?.close();
    await harness.close();
  }
});

test('Face-to-Face Auto Live textOnly buffers clean PCM in RAM, defers enrollment until unmute, then starts cloning both slots', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const fakeVoice = createFakeFaceToFaceVoiceManager({
    trackCleanup: true,
  });
  const fakeVoiceManager = fakeVoice.manager;
  const enrollRequests = fakeVoice.enrollments;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_deferred',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out =
          p.targetLang === 'th'
            ? 'สวัสดีครับ วันนี้อากาศดีมากเลยครับ'
            : 'Tere, täna on väga ilus ilm.';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Deferred F2F STT');
    sendSinePcmAudio(controller, 125, 5000);
    sendSinePcmAudio(controller, 220, 5000);

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'muted turn 1');

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'muted turn 2');

    assert.equal(
      enrollRequests.length,
      0,
      'Must not enroll cloned voices while textOnly=true'
    );
    const mutedStats = controller.getUsageStats?.();
    assert.equal(mutedStats?.gatheringClones, 0);
    assert.equal(mutedStats?.gatheringCloneFails, 0);

    // Enabling voice output must immediately flush both buffered pending slots.
    controller.onVoiceOutputUpdate(false);
    assert.deepEqual(
      enrollRequests.map((r) => r.slot),
      ['f2f-partner', 'f2f-th']
    );
    for (const request of enrollRequests) {
      assert.equal(request.pcmBytes, 5000 * 32);
      assert.equal(request.sampleRate, 16000);
    }
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 1);

    enrollRequests[0]?.callbacks?.onReady?.('voice_deferred_f2f_partner');
    enrollRequests[1]?.callbacks?.onReady?.('voice_deferred_f2f_th');
    const unmutedStats = controller.getUsageStats?.();
    assert.equal(unmutedStats?.gatheringClones, 2);
    assert.equal(unmutedStats?.gatheringCloneFails, 0);

    // Repeated ON/OFF must not re-enroll already cloned slots.
    controller.onVoiceOutputUpdate(false);
    controller.onVoiceOutputUpdate(true);
    controller.onVoiceOutputUpdate(false);
    assert.equal(enrollRequests.length, 2);

    controller.close();
    controller = null;
    await waitForCondition(
      () => fakeVoice.cleanupCalls === 1,
      2_000,
      'voiceManager cleanupAll called on close()'
    );
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Face-to-Face Auto Live immediate enrollment failures count gatheringCloneFails, clear pending enrollment, and do not retry on unmute alone', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const fakeVoice = createFakeFaceToFaceVoiceManager({
    enrollResult: false,
    trackCleanup: true,
  });
  const fakeVoiceManager = fakeVoice.manager;
  const enrollRequests = fakeVoice.enrollments;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_immediate_fail',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out =
          p.targetLang === 'th'
            ? 'สวัสดีครับ วันนี้อากาศดีมากเลยครับ'
            : 'Tere, täna on väga ilus ilm.';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Immediate-fail F2F STT');
    sendSinePcmAudio(controller, 125, 5000);
    sendSinePcmAudio(controller, 220, 5000);
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'muted turn 1');
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'muted turn 2');
    assert.equal(enrollRequests.length, 0);

    controller.onVoiceOutputUpdate(false);
    assert.deepEqual(
      enrollRequests.map((r) => r.slot),
      ['f2f-partner', 'f2f-th']
    );
    for (const request of enrollRequests) {
      assert.equal(request.pcmBytes, 5000 * 32);
      assert.equal(request.sampleRate, 16000);
    }
    const failedStats = controller.getUsageStats?.();
    assert.equal(failedStats?.gatheringClones, 0);
    assert.equal(failedStats?.gatheringCloneFails, 2);
    assert.equal(failedStats?.voiceOutputToggles, 1);

    // markCloneFailed cleared pending audio: toggling output again without fresh
    // speech must not re-enroll until a new turn accumulates clean PCM.
    controller.onVoiceOutputUpdate(true);
    controller.onVoiceOutputUpdate(false);
    assert.equal(enrollRequests.length, 2);
    assert.equal(controller.getUsageStats?.()?.gatheringCloneFails, 2);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 3);

    controller.close();
    controller = null;
    await waitForCondition(
      () => fakeVoice.cleanupCalls === 1,
      2_000,
      'cleanup on close'
    );
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Face-to-Face persistent partner voice skips enrollment while deferred Thai clone flushes on unmute and ignores repeated mute/unmute until completion', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const enrollRequests: Array<{
    speakerId: string;
    pcmBytes: number;
    sampleRate: number;
    callbacks?: SonioxVoiceEnrollCallbacks;
  }> = [];
  let cleanupCalls = 0;
  const fakeVoiceManager = {
    enrollSpeakerVoice: (
      speakerId: string,
      pcm: Buffer | Uint8Array,
      sampleRate: number,
      callbacks?: SonioxVoiceEnrollCallbacks
    ) => {
      enrollRequests.push({
        speakerId,
        pcmBytes: pcm.byteLength,
        sampleRate,
        callbacks,
      });
      return true;
    },
    cleanupAll: async () => {
      cleanupCalls += 1;
    },
  } as unknown as SonioxEphemeralVoiceManager;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_persistent_deferred',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: true,
        enVoiceId: 'voice_saved_partner',
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out =
          p.targetLang === 'th'
            ? 'สวัสดีครับ วันนี้อากาศดีมากเลยครับ'
            : 'Tere, täna on väga ilus ilm.';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Persistent deferred F2F STT');
    sendSinePcmAudio(controller, 125, 5000);
    sendSinePcmAudio(controller, 220, 5000);
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'persistent turn 1');
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'persistent turn 2');
    assert.equal(enrollRequests.length, 0);

    // Muted value equal to current textOnly=true is a no-op.
    controller.onVoiceOutputUpdate(true);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 0);
    assert.equal(enrollRequests.length, 0);

    // Unmute flushes only the pending non-persistent Thai slot.
    controller.onVoiceOutputUpdate(false);
    assert.deepEqual(
      enrollRequests.map((r) => r.speakerId),
      ['f2f-th']
    );
    assert.equal(enrollRequests[0]?.pcmBytes, 5000 * 32);
    assert.equal(enrollRequests[0]?.sampleRate, 16000);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 1);

    // Repeated mute/unmute before async clone completion must not re-enroll.
    controller.onVoiceOutputUpdate(true);
    controller.onVoiceOutputUpdate(false);
    controller.onVoiceOutputUpdate(true);
    controller.onVoiceOutputUpdate(false);
    assert.equal(enrollRequests.length, 1);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 5);

    enrollRequests[0]?.callbacks?.onReady?.('voice_deferred_f2f_th');
    const clonedStats = controller.getUsageStats?.();
    assert.equal(clonedStats?.gatheringClones, 1);
    assert.equal(clonedStats?.gatheringCloneFails, 0);

    // Even after cloned, toggling output must not trigger duplicate enrollment.
    controller.onVoiceOutputUpdate(true);
    controller.onVoiceOutputUpdate(false);
    assert.equal(enrollRequests.length, 1);
    assert.equal(controller.getUsageStats?.()?.voiceOutputToggles, 7);

    controller.close();
    controller = null;
    await waitForCondition(() => cleanupCalls === 1, 2_000, 'cleanup on close');
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Face-to-Face Auto Live with gatheringAutoClone disabled performs zero clone calls and uses default American gender-only voice presets', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const enrollCalls: string[] = [];
  const fakeVoiceManager = {
    enrollSpeakerVoice: (speakerId: string) => {
      enrollCalls.push(speakerId);
      return true;
    },
    cleanupAll: async () => {},
  } as unknown as SonioxEphemeralVoiceManager;

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_no_clone',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        enSpeakerGender: 'female',
        thSpeakerGender: 'male',
        gatheringMode: false,
        gatheringAutoClone: false,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out =
          p.targetLang === 'th'
            ? 'สวัสดีค่ะ วันนี้อากาศดีมากเลยค่ะ'
            : 'Tere, täna on väga ilus ilm.';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'No-clone F2F STT');
    sendSinePcmAudio(controller, 220, 5000);
    sendSinePcmAudio(controller, 125, 5000);

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'no-clone turn 1');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 1,
      2_000,
      'no-clone turn 1 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[0]?.voice,
      'Grace',
      'Western female speaker must use default American Grace preset when both toggles are off'
    );

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'no-clone turn 2');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 2,
      2_000,
      'no-clone turn 2 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[1]?.voice,
      'Adrian',
      'Thai male speaker must use default American Adrian preset when both toggles are off'
    );
    assert.equal(enrollCalls.length, 0, 'No voice clone calls when disabled');
    assert.equal(controller.getUsageStats?.()?.gatheringClones, 0);
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Face-to-Face Auto Live forwards sourceLang into LLM Gemini streaming TTS for both directions', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const ttsCalls: StreamNativeSpeechParams[] = [];
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_gemini_sourcelang',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'gemini-3.8-tts',
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out =
          p.targetLang === 'th'
            ? 'วันนี้อากาศที่ทาลลินน์ดีมากและเราทุกคนยินดีมากที่ได้อยู่ที่นี่ด้วยกันครับ'
            : 'Täna on väga ilus ilm ja mul on väga hea meel, et sain siia kõigi teie juurde tulla.';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
      streamNativeSpeech: async (p) => {
        ttsCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Gemini sourceLang STT');
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 2000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'gemini sourceLang turn 1');

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 2000,
            end_ms: 4000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'gemini sourceLang turn 2');

    assert.equal(ttsCalls.length, 2);
    assert.equal(ttsCalls[0]?.sourceLang, 'et');
    assert.equal(ttsCalls[0]?.targetLang, 'th');
    assert.equal(ttsCalls[0]?.voiceGender, 'male');
    assert.equal(ttsCalls[1]?.sourceLang, 'th');
    assert.equal(ttsCalls[1]?.targetLang, 'et');
    assert.equal(ttsCalls[1]?.voiceGender, 'female');
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('soniox-direct forwards sourceLang to Gemini TTS and prefers a ready Face-to-Face cloned voice over Gemini TTS', async () => {
  const ttsCalls: StreamNativeSpeechParams[] = [];
  let faceToFaceClone: string | undefined;
  const harness = createDirectTranslatorTestHarness({
    params: {
      liveTts: 'gemini-3.8-tts',
      direction: 'auto',
      partnerLang: 'et',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
    },
    resolveFaceToFaceClonedVoice: (sourceLang) =>
      sourceLang === 'th' ? faceToFaceClone : undefined,
    streamTextTranslation: async (p) => {
      const out = (p.turnPrompt ?? '').includes('ขอบคุณมากนะคะ')
        ? 'Suur aitäh, et aitasite täna kõiges kaasa.'
        : 'Täna on väga ilus ilm ja mul on väga hea meel siin olla.';
      return { producedOutput: true, fullText: out };
    },
    streamNativeSpeech: async (p) => {
      ttsCalls.push(p);
      p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
      return {
        emittedAudio: true,
        totalBytes: 4800,
        chunkCount: 1,
        model: 'gemini-3.8-flash-tts',
      };
    },
  });
  try {
    harness.translator.onTurnDispatched(
      makeDispatchedTurnTask(
        1,
        'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
        {
          sourceLang: 'th',
          targetLang: 'et',
        }
      )
    );
    await waitForCondition(
      () => harness.completes.length === 1,
      1_500,
      'direct Gemini TTS turn with sourceLang'
    );
    assert.equal(ttsCalls.length, 1);
    assert.equal(ttsCalls[0]?.sourceLang, 'th');
    assert.equal(ttsCalls[0]?.targetLang, 'et');
    assert.equal(ttsCalls[0]?.voiceGender, 'female');
    assert.equal(harness.ttsStarts.length, 0);

    faceToFaceClone = 'voice_f2f_th_cloned';
    harness.translator.onTurnDispatched(
      makeDispatchedTurnTask(2, 'ขอบคุณมากนะคะที่ช่วยดูแลทุกอย่างวันนี้', {
        sourceLang: 'th',
        targetLang: 'et',
      })
    );
    await waitForCondition(
      () => harness.completes.length === 2,
      1_500,
      'direct cloned voice turn'
    );
    assert.equal(
      ttsCalls.length,
      1,
      'Ready Face-to-Face cloned voice must bypass Gemini TTS'
    );
    assert.equal(harness.ttsStarts.at(-1)?.voice, 'voice_f2f_th_cloned');
  } finally {
    harness.translator.dispose();
  }
});

test('Pro Live recycleSonioxSttSocket flushes laneRouter before clearing pcmRingBuffer on asr_stall and defers memory_refresh if speech starts mid-handshake', async () => {
  resetSonioxSttRegionPreferenceForTests();

  // --- Part A: asr_stall flushes partial finalized tokens against oldWs ring buffer BEFORE clearing ---
  const stallServer = http.createServer();
  const stallWss = new WebSocketServer({ noServer: true });
  const stallSockets: WebSocket[] = [];
  const stallPingCounts: number[] = [];

  stallServer.on('upgrade', (_req, socket, head) => {
    stallWss.handleUpgrade(_req, socket, head, (ws) => {
      const idx = stallSockets.length;
      stallSockets.push(ws);
      stallPingCounts[idx] = 0;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg, {
          onPing: () => {
            stallPingCounts[idx] = (stallPingCounts[idx] ?? 0) + 1;
          },
        });
      });
    });
  });

  const stallPort = await listenEphemeral(stallServer);
  let stallController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let stallAudioTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const stallPrompts: string[] = [];
    const stallSpeakers: GatheringSpeakerProfile[] = [];
    const stallHealth: LiveHealthEvent[] = [];
    const stallCompletes: number[] = [];

    stallController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_stall_sync',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => stallCompletes.push(turnId),
      onGatheringSpeaker: (s) => stallSpeakers.push(s),
      onHealthEvent: (ev) => {
        stallHealth.push(ev);
        if (ev.code === 'asr_stall' && stallAudioTimer) {
          clearInterval(stallAudioTimer);
          stallAudioTimer = null;
        }
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${stallPort}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttAsrStallTimeoutMs: 110,
      sttStaleTimeoutMs: 5_000,
      streamTextTranslation: async (p) => {
        stallPrompts.push(extractUtterance(p.turnPrompt));
        const out = /Tere/i.test(p.turnPrompt)
          ? 'สวัสดีครับ ผมอยู่ที่นี่'
          : 'ดีใจจังเลยค่ะที่ได้เจอกัน';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    // Push 2.0s clean 125 Hz male PCM on socket #1, then emit partial finalized tokens WITHOUT <end>
    sendSinePcmAudio(stallController, 125, 2000);
    stallSockets[0]!.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere, mina olen siin',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 500,
            end_ms: 2000,
          },
        ],
      })
    );

    // Now stream non-silent audio while socket #1 stays deaf (pong only) -> trips asr_stall!
    const nonSilentFrame = makeNonSilentPcmBase64(3200);
    stallAudioTimer = setInterval(() => {
      if (stallSockets.length >= 2 || stallHealth.some((h) => h.code === 'asr_stall')) {
        if (stallAudioTimer) {
          clearInterval(stallAudioTimer);
          stallAudioTimer = null;
        }
        return;
      }
      stallController?.sendAudioBase64(nonSilentFrame);
    }, 25);

    await waitForCondition(
      () =>
        stallSockets.length >= 2 &&
        stallHealth.some((h) => h.code === 'asr_stall') &&
        stallCompletes.length >= 1,
      2_500,
      'asr_stall flushes old partial turn and opens socket #2'
    );
    clearInterval(stallAudioTimer);
    stallAudioTimer = null;

    // Socket #2's upgrade event fires before the replacement handshake commits and
    // clears pcmRingBuffer. Wait for the first post-commit keepalive ping (the second
    // ping on socket #2, after the initial handshake ping) so the 220 Hz PCM below is
    // guaranteed to be accepted by the committed socket and kept in the ring buffer.
    await waitForCondition(
      () => (stallPingCounts[1] ?? 0) >= 2,
      2_000,
      'replacement STT socket #2 committed before sending post-stall PCM'
    );

    // Socket #1's partial turn must have been flushed cleanly against oldWs's 125 Hz male PCM!
    assert.equal(stallPrompts[0], 'Tere, mina olen siin');
    // Live streaming emits an initial provisional speaker profile on first input delta;
    // the flushed turn then refines it with clean-PCM pitch/gender analysis.
    const spk1AfterStall = stallSpeakers
      .filter((s) => s.speakerId === '1')
      .at(-1);
    assert.ok(spk1AfterStall, 'Expected Speaker 1 profile from flushed pre-stall turn');
    assert.equal(spk1AfterStall.gender, 'male');
    assert.ok(
      spk1AfterStall.speechDurationMs >= 1400,
      `Expected pre-stall turn to extract clean PCM before ring clear, got ${spk1AfterStall.speechDurationMs}ms`
    );

    // Now stream 1.5s clean 220 Hz female PCM on fresh socket #2 starting at 0ms ->
    // MUST NOT inherit socket #1's stale tokens/timestamps!
    sendSinePcmAudio(stallController, 220, 1500);
    stallSockets[1]!.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Kui tore teid näha.',
            is_final: true,
            language: 'et',
            speaker: '2',
            confidence: 0.96,
            start_ms: 0,
            end_ms: 1500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => stallCompletes.length === 2, 2_000, 'Post-stall turn complete');
    assert.equal(stallPrompts[1], 'Kui tore teid näha.');
    const spk2PostStall = stallSpeakers.find((s) => s.speakerId === '2');
    assert.ok(spk2PostStall, 'Expected Speaker 2 profile after stall recycle');
    assert.equal(spk2PostStall.gender, 'female');
    assert.ok(
      spk2PostStall.speechDurationMs >= 1400,
      `Expected post-stall turn to align cleanly from 0ms, got ${spk2PostStall.speechDurationMs}ms`
    );
  } finally {
    if (stallAudioTimer) clearInterval(stallAudioTimer);
    stallController?.close();
    stallWss.close();
    await closeServer(stallServer);
  }

  // --- Part B: memory_refresh aborts swap if speech starts mid-handshake, preserving pcmRingBuffer ---
  const refreshServer = http.createServer();
  const refreshWss = new WebSocketServer({ noServer: true });
  const refreshSockets: WebSocket[] = [];
  const refreshStartPayloads: Array<Record<string, unknown>> = [];
  const refreshPingCounts: number[] = [];
  const socketClosedFlags: boolean[] = [];
  let pendingSecondPong: (() => void) | null = null;

  refreshServer.on('upgrade', (_req, socket, head) => {
    refreshWss.handleUpgrade(_req, socket, head, (ws) => {
      const idx = refreshSockets.length;
      refreshSockets.push(ws);
      refreshPingCounts[idx] = 0;
      socketClosedFlags[idx] = false;
      ws.on('close', () => {
        socketClosedFlags[idx] = true;
      });
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          refreshStartPayloads.push(msg);
        } else if (msg.type === 'ping') {
          refreshPingCounts[idx] = (refreshPingCounts[idx] ?? 0) + 1;
          if (idx === 1) {
            // Hold socket #2 verification handshake open so speech arrives mid-handshake
            pendingSecondPong = () => {
              if (ws.readyState === WebSocket.OPEN) {
                sendSonioxSttPong(ws, msg);
              }
            };
          } else {
            sendSonioxSttPong(ws, msg);
          }
        }
      });
    });
  });

  const refreshPort = await listenEphemeral(refreshServer);
  let refreshController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const refreshSpeakers: GatheringSpeakerProfile[] = [];
    const refreshCompletes: number[] = [];

    refreshController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_refresh_sync',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => refreshCompletes.push(turnId),
      onGatheringSpeaker: (s) => refreshSpeakers.push(s),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${refreshPort}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttRefreshIdleDelayMs: 120,
      sttVerifyTimeoutMs: 2_000,
      streamTextTranslation: async (p) => {
        const out = /park/i.test(p.turnPrompt)
          ? 'สวนสาธารณะนี้สวยมากค่ะ'
          : 'ไปดื่มกาแฟกันเถอะครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    // Trigger glossary update while room is idle -> initiates memory_refresh handshake on socket #2
    refreshController.updateMemory?.({ sessionGlossary: 'Kadriorg' });
    await waitForCondition(
      () => refreshSockets.length === 2 && pendingSecondPong !== null,
      2_000,
      'memory_refresh handshake started on socket #2'
    );

    // Speech starts MID-HANDSHAKE -> 1.5s 220 Hz female PCM lands on socket #1 and pcmRingBuffer!
    sendSinePcmAudio(refreshController, 220, 1500);

    // Release socket #2 handshake -> bridge MUST detect mid-handshake speech, abort socket #2,
    // keep socket #1 open, and preserve pcmRingBuffer intact!
    pendingSecondPong!();
    await waitForCondition(
      () => socketClosedFlags[1] === true,
      2_000,
      'mid-handshake refresh socket #2 aborted cleanly'
    );
    assert.equal(
      socketClosedFlags[0],
      false,
      'Original STT socket #1 must stay open when speech starts mid-handshake'
    );

    // Finish Turn 1 on socket #1 -> pcmRingBuffer MUST still contain the 1.5s 220 Hz female PCM!
    refreshSockets[0]!.send(
      JSON.stringify({
        tokens: [
          {
            text: 'See park on väga ilus.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.96,
            start_ms: 0,
            end_ms: 1500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => refreshCompletes.length === 1, 2_000, 'Mid-handshake Turn 1 complete');

    const spk1Refresh = refreshSpeakers.find((s) => s.speakerId === '1');
    assert.ok(spk1Refresh, 'Expected Speaker 1 profile preserved across aborted refresh');
    assert.equal(spk1Refresh.gender, 'female');
    assert.ok(
      spk1Refresh.speechDurationMs >= 1400,
      `Expected pcmRingBuffer audio to survive aborted refresh, got ${spk1Refresh.speechDurationMs}ms`
    );

    // Once quiet, deferred memory_refresh succeeds cleanly on socket #3 with updated 'Kadriorg' glossary!
    await waitForCondition(
      () => refreshSockets.length === 3 && socketClosedFlags[0] === true,
      2_000,
      'deferred memory_refresh completed on socket #3 once quiet'
    );
    // Wait for socket #3's post-commit keepalive ping before sending PCM so the new
    // stream's ring-buffer clear cannot race ahead of the 125 Hz audio.
    await waitForCondition(
      () => (refreshPingCounts[2] ?? 0) >= 2,
      2_000,
      'deferred memory_refresh socket #3 committed before sending post-refresh PCM'
    );
    const ctx3 = refreshStartPayloads[refreshStartPayloads.length - 1]?.context as {
      terms?: string[];
    };
    assert.ok(ctx3?.terms?.includes('Kadriorg'));

    // Next turn on refreshed socket #3 starts cleanly at 0ms on the freshly cleared pcmRingBuffer
    sendSinePcmAudio(refreshController, 125, 1500);
    refreshSockets[2]!.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Lähme kohvi jooma.',
            is_final: true,
            language: 'et',
            speaker: '2',
            confidence: 0.96,
            start_ms: 0,
            end_ms: 1500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => refreshCompletes.length === 2, 2_000, 'Post-refresh Turn 2 complete');
    const spk2Refresh = refreshSpeakers.find((s) => s.speakerId === '2');
    assert.ok(spk2Refresh);
    assert.equal(spk2Refresh.gender, 'male');
    assert.ok(spk2Refresh.speechDurationMs >= 1400);
  } finally {
    refreshController?.close();
    refreshWss.close();
    await closeServer(refreshServer);
  }
});


function makeFastBaseParams(
  overrides: Partial<SonioxLiveSessionParams> = {}
): SonioxLiveSessionParams {
  return makeBaseParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    ...overrides,
  });
}

function makeFakeWavBase64(pcmBytes = 4800): string {
  const pcm = Buffer.alloc(pcmBytes, 0x12).toString('base64');
  return pcmChunksToWavBase64([pcm], 24000)!;
}

test('Fast Live handles same-frame [orig, trans, <fin>] in manual mode without 0ms drop or echo suppression', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let finalizeCount = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(960, 0x22).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
          if (msg.type === 'finalize') {
            finalizeCount += 1;
            ws.send(
              JSON.stringify({
                tokens: [
                  { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
                  { text: 'สวัสดี', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
                  { text: '<fin>', is_final: true },
                ],
              })
            );
          }
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  try {
    const outputs: Array<{ turnId: number; text: string }> = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const audioTurns: number[] = [];

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'manual' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => outputs.push({ turnId, text }),
      onAudioChunk: (_chunk, turnId) => audioTurns.push(turnId),
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      manualFinalizeSettleMs: 50,
      manualFinalizeMaxSettleMs: 150,
      manualFinalizeWaitEmptyMs: 300,
    });

    assert.ok(sttWs);
    controller.onActivityEnd();
    await waitForCondition(() => completes.length >= 1, 2_000, 'manual turn 1 complete');

    assert.equal(finalizeCount, 1);
    assert.equal(completes[0]?.empty, false);
    assert.equal(outputs.filter((o) => o.turnId === completes[0]?.turnId).map((o) => o.text).join(''), 'สวัสดี');
    assert.ok(audioTurns.includes(completes[0].turnId));

    // Second manual tap immediately after playback must NOT be dropped as echo
    controller.onActivityEnd();
    await waitForCondition(() => completes.length >= 2, 2_000, 'manual turn 2 complete');
    assert.equal(completes[1]?.empty, false);

    controller.close();
  } finally {
    wss.close();
    await closeServer(server);
  }
});

test('Fast Live holds loanword-initial Thai prefix without premature isFinal kill and releases cleanly when Thai arrives', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const ttsReceivedTexts: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (typeof msg.text === 'string' && msg.text) {
            ttsReceivedTexts.push(msg.text);
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(1200, 0x33).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  try {
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const audioChunks: string[] = [];

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: (chunk) => audioChunks.push(chunk),
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 90,
      maxSettleMs: 300,
    });

    assert.ok(sttWs);
    // Initial translation token is pure Latin loanword "Grab" at <end> -> must NOT kill turn
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Grab arrived already', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'Grab', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );

    await new Promise((r) => setTimeout(r, 35));
    // Prefix held cleanly, no premature empty completion!
    assert.equal(completes.length, 0);
    assert.equal(outputs.length, 0);

    // Trailing Thai arrives 35ms later -> flushes "Grab มาถึงแล้ว" and speaks smoothly!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: ' มาถึงแล้ว', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );

    await waitForCondition(() => completes.length === 1, 2_000, 'loanword turn complete');
    assert.equal(completes[0]?.empty, false);
    assert.equal(outputs.join(''), 'Grab มาถึงแล้ว');
    assert.ok(audioChunks.length >= 1);
    assert.ok(ttsReceivedTexts.join('').includes('Grab มาถึงแล้ว'));

    controller.close();
  } finally {
    wss.close();
    await closeServer(server);
  }
});

test('SonioxTtsWebSocketClient performs 1-shot reconnect+replay on idle drop, and falls back to Gemini HTTP TTS after full text finishes when TTS fails', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let ttsConnections = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsConnections += 1;
        const connNum = ttsConnections;
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
            if (connNum === 1) {
              // Simulate stale idle TTS socket dropping abruptly (code 1006) on Turn 1's first write
              ws.terminate();
              return;
            }
          }
          // Connection 2 succeeds for Turn 1 replay, then returns terminated without audio_end for Turn 2
          if (msg.text_end === true && activeStreamId) {
            if (connNum === 2 && activeStreamId.includes('-t1-')) {
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  audio: Buffer.alloc(1600, 0x44).toString('base64'),
                  audio_end: true,
                })
              );
            } else {
              // Turn 2: server sends error/terminated with 0 audio BEFORE trailing text finishes!
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  terminated: true,
                })
              );
            }
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const fallbackTtsCalls: Array<{
      text: string;
      maxTimeoutMs?: number;
      skipRetry?: boolean;
    }> = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const audioByTurn = new Map<number, string[]>();
    const outputsByTurn = new Map<number, string>();

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 90,
      maxSettleMs: 300,
      synthesizeFallbackSpeech: async (p) => {
        fallbackTtsCalls.push({
          text: p.text,
          maxTimeoutMs: p.maxTimeoutMs,
          skipRetry: p.skipRetry,
        });
        return makeFakeWavBase64(4800);
      },
    });

    // Wait briefly so TTS prewarm establishes connection #1
    await waitForCondition(() => ttsConnections >= 1, 1_500, 'TTS prewarm');

    // Turn 1: hits connection #1 which drops -> 1-shot transparent reconnect to #2 -> audio succeeds WITHOUT HTTP fallback!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Good morning', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'อรุณสวัสดิ์', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete via 1-shot replay');
    assert.equal(ttsConnections, 2);
    assert.equal(fallbackTtsCalls.length, 0);
    assert.equal(completes[0]?.empty, false);
    assert.ok((audioByTurn.get(completes[0].turnId)?.length ?? 0) >= 1);

    // Turn 2: TTS settles with terminated=true (0 audio); trailing delta "ครับ" arrives 35ms after <end>.
    // Fallback HTTP TTS MUST wait for full text "สวัสดีครับ" and deliver audio with 10500ms budget & skipRetry=false!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello sir', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สวัสดี', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 35));
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'ครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );

    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 complete via HTTP TTS fallback');
    assert.equal(completes[1]?.empty, false);
    assert.equal(outputsByTurn.get(completes[1].turnId), 'สวัสดีครับ');
    assert.equal(fallbackTtsCalls.length, 1);
    assert.equal(fallbackTtsCalls[0]?.text, 'สวัสดีครับ');
    assert.equal(fallbackTtsCalls[0]?.maxTimeoutMs, 10_500);
    assert.equal(fallbackTtsCalls[0]?.skipRetry, false);
    assert.ok((audioByTurn.get(completes[1].turnId)?.length ?? 0) >= 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Fast Live falls back to streamLiveTextTranslation + TTS on empty Soniox translation and on unemitted same-language echo', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const ttsEndFlags: boolean[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (typeof msg.text_end === 'boolean') {
            ttsEndFlags.push(msg.text_end);
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(1200, 0x55).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  try {
    const textFallbackPrompts: string[] = [];
    const outputsByTurn = new Map<number, string>();
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto', tone: 'casual' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 60,
      maxSettleMs: 180,
      waitAfterEndMs: 120,
      streamTextTranslation: async (p) => {
        textFallbackPrompts.push(p.turnPrompt);
        const text = p.turnPrompt.includes('Where is the station')
          ? 'สถานีอยู่ที่ไหนครับ'
          : 'สวัสดีครับ';
        return { producedOutput: true, fullText: text };
      },
    });

    // Update tone dynamically -> fallback prompt should reflect 'polite'
    controller.onToneUpdate('polite');

    // Case 1: Empty Soniox translation (0 translation tokens after <end>) -> Gemini text + Soniox TTS fallback
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Where is the station?', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'empty-translation fallback complete');
    assert.equal(completes[0]?.empty, false);
    assert.equal(outputsByTurn.get(completes[0].turnId), 'สถานีอยู่ที่ไหนครับ');
    assert.ok((audioByTurn.get(completes[0].turnId)?.length ?? 0) >= 1);
    assert.ok(textFallbackPrompts[0]?.toLowerCase().includes('polite'));
    // Fallback TTS sends text_end=true on startStream in a single shot
    assert.ok(ttsEndFlags.includes(true));

    // Case 2: Same-language echo ("Hello" for targetLang='th') -> held by prefix gate (zero leaked "Hello"!),
    // rejected at isFinal=true -> Gemini text + TTS fallback delivers "สวัสดีครับ"
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'Hello', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'same-lang echo fallback complete');
    assert.equal(completes[1]?.empty, false);
    assert.equal(outputsByTurn.get(completes[1].turnId), 'สวัสดีครับ');
    assert.ok(!outputsByTurn.get(completes[1].turnId)?.includes('Hello'));
    assert.ok((audioByTurn.get(completes[1].turnId)?.length ?? 0) >= 1);

    controller.close();
  } finally {
    wss.close();
    await closeServer(server);
  }
});

test('SonioxTtsWebSocketClient aligns odd-byte PCM16 chunks and does not falsely mark receivedAudio when buffered chunk drops before emit', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let ttsTurnIndex = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (msg.text_end === true && activeStreamId) {
            ttsTurnIndex += 1;
            if (ttsTurnIndex === 1) {
              // Two odd-byte frames (1001 + 1001 = 2002 bytes) -> must coalesce & preserve all 2002 even bytes
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  audio: Buffer.alloc(1001, 0x11).toString('base64'),
                })
              );
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  audio: Buffer.alloc(1001, 0x22).toString('base64'),
                  audio_end: true,
                })
              );
            } else {
              // Turn 2: send 1 tiny buffered packet (<4800B) then immediately error BEFORE 60ms coalesce flush!
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  audio: Buffer.alloc(100, 0x33).toString('base64'),
                })
              );
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  error_code: 500,
                  error_message: 'stream failed before emit',
                })
              );
            }
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  try {
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let fallbackTtsCount = 0;

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
      ttsPcmCoalesceMaxWaitMs: 80,
      synthesizeFallbackSpeech: async () => {
        fallbackTtsCount += 1;
        return makeFakeWavBase64(2400);
      },
    });

    // Turn 1: odd-byte alignment test
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'One', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'หนึ่ง', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 PCM alignment');
    const t1Chunks = audioByTurn.get(completes[0]!.turnId) ?? [];
    assert.ok(t1Chunks.length >= 1);
    let totalBytes = 0;
    for (const c of t1Chunks) {
      const buf = Buffer.from(c, 'base64');
      assert.equal(buf.length % 2, 0, 'Emitted PCM chunk must be strictly 2-byte aligned');
      totalBytes += buf.length;
    }
    assert.equal(totalBytes, 2002);
    assert.equal(fallbackTtsCount, 0);

    // Turn 2: buffered tiny chunk errored before flush -> receivedAudio stays false -> HTTP TTS fallback triggers!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Two', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สอง', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 HTTP TTS fallback');
    assert.equal(fallbackTtsCount, 1);
    assert.ok((audioByTurn.get(completes[1]!.turnId)?.length ?? 0) >= 1);

    controller.close();
  } finally {
    wss.close();
    await closeServer(server);
  }
});

test('Fast Live avoids duplicate echoTracker.noteOutputText so full speaker echoes are dropped in Auto Live', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (msg.text_end === true && activeStreamId) {
            // 200ms of 24kHz PCM16LE audio
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(9600, 0x10).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  try {
    const outputs: Array<{ turnId: number; text: string }> = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'auto', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => outputs.push({ turnId, text }),
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
    });

    // Turn 1: EN -> TH produces short quick reply "อร่อยมาก" and starts playing with Bluetooth hardwareTailMs
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Very delicious', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'อร่อยมาก', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');
    assert.equal(completes[0]?.empty, false);

    // Client notifies playback started with Bluetooth hardwareTailMs
    controller.onPlaybackState({
      state: 'started',
      turnId: completes[0].turnId,
      remainingMs: 1500,
      hardwareTailMs: 450,
    });

    // Speaker echo leaks "อร่อยมาก" back into Thai lane mid-playback:
    // Previously, duplicate noteOutputText turned ref into "อร่อยมากอร่อยมาก" (2x length),
    // tripping isNonEdgeInMuchLongerOutput / length checks and letting echo loop!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'อร่อยมาก', is_final: true, language: 'th', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'Very delicious', is_final: true, language: 'en', source_language: 'th', translation_status: 'translation' },
        ],
      })
    );

    await new Promise((r) => setTimeout(r, 200));
    // Echo MUST be silently dropped: zero English echo output emitted!
    assert.equal(outputs.some((o) => o.text.includes('Very delicious')), false);

    controller.close();
  } finally {
    wss.close();
    await closeServer(server);
  }
});

test('Fast Live sends JSON ping (not keepalive), emits onTurnProgress, recycles stale STT, terminates on error, and prefers transient over 401', async () => {
  resetSonioxSttRegionPreferenceForTests();

  // Part A: 401-vs-transient regional error precedence (primary hangs -> times out; backup returns 401 -> must throw timeout, NOT 401!)
  const hangServer = http.createServer();
  const auth401Server = http.createServer();
  const heldSockets = new Set<import('stream').Duplex>();
  hangServer.on('upgrade', (_req, socket) => {
    heldSockets.add(socket);
    socket.on('close', () => heldSockets.delete(socket));
    // Intentionally never respond so connectTimeoutMs expires
  });
  auth401Server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  const hangPort = await listenEphemeral(hangServer);
  const auth401Port = await listenEphemeral(auth401Server);

  try {
    await assert.rejects(
      () =>
        connectUnifiedLiveBridge({
          apiKey: 'sk_test',
          params: makeFastBaseParams(),
          isAborted: () => false,
          onInputTranscript: () => {},
          onOutputTranscript: () => {},
          onAudioChunk: () => {},
          onTurnComplete: () => {},
          onRuntimeError: () => {},
          onRuntimeClose: () => {},
          sttCandidateUrls: [
            `ws://127.0.0.1:${hangPort}/transcribe-websocket`,
            `ws://127.0.0.1:${auth401Port}/transcribe-websocket`,
          ],
          sttConnectTimeoutMs: 180,
          sttHedgeDelayMs: 60,
        }),
      (err: unknown) => {
        const msg = maskLoopbackEphemeralPorts(
          err instanceof Error ? err.message : String(err)
        );
        assert.match(msg, /timed out/i, `Expected transient timeout error, got: ${msg}`);
        assert.doesNotMatch(msg, /401/);
        return true;
      }
    );
  } finally {
    for (const s of heldSockets) s.destroy();
    await closeServer(hangServer);
    await closeServer(auth401Server);
  }

  // Part B: 5s JSON ping + onTurnProgress + stale recycle with empty close reason
  const sttServer = http.createServer();
  const sttWss = new WebSocketServer({ noServer: true });
  const controlTypes: string[] = [];
  let answerPings = true;
  let activeSttWs: WebSocket | null = null;

  sttServer.on('upgrade', (req, socket, head) => {
    sttWss.handleUpgrade(req, socket, head, (ws) => {
      activeSttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (typeof msg.type === 'string') {
          controlTypes.push(msg.type);
          handleSonioxSttPing(ws, msg, { enabled: answerPings });
        }
      });
    });
  });
  const sttPort = await listenEphemeral(sttServer);

  try {
    const progressTurns: number[] = [];
    let closedInfo: { code: number; reason: string } | null = null;

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ textOnly: true }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onTurnProgress: (turnId) => progressTurns.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: (code, reason) => {
        closedInfo = { code, reason };
      },
      sttCandidateUrls: [`ws://127.0.0.1:${sttPort}/transcribe-websocket`],
      sttPingIntervalMs: 40,
      sttStaleTimeoutMs: 160,
      waitAfterEndMs: 500,
    });

    // Start an active turn so keepalive emits onTurnProgress
    requireWs(activeSttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Still waiting', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => controlTypes.filter((t) => t === 'ping').length >= 2 && progressTurns.length >= 1,
      1_500,
      'JSON ping and onTurnProgress'
    );
    assert.equal(controlTypes.includes('keepalive'), false);

    // Stop answering pings -> stale silence ceiling recycles socket with empty close reason
    answerPings = false;
    await waitForCondition(() => closedInfo !== null, 1_500, 'stale STT recycle close');
    assert.equal(closedInfo!.reason, '');

    controller.close();
  } finally {
    sttWss.close();
    await closeServer(sttServer);
  }
});

test('Fast Live isolates multi-turn same-frame [orig1, <end>, trans1, orig2, trans2] and aborts in-flight fallback TTS on onCancelPlayback', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.text_end === true) {
            // Force HTTP fallback TTS on every turn
            ws.send(JSON.stringify({ stream_id: msg.stream_id, error_code: 503, error_message: 'busy' }));
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  try {
    const outputsByTurn = new Map<number, string>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let abortedSignalCount = 0;

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
      synthesizeFallbackSpeech: async (p) => {
        // Turn 2 blocks briefly so onCancelPlayback aborts it
        if (p.text.includes('บาย')) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 1_500);
            p.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                abortedSignalCount += 1;
                reject(new Error('Aborted'));
              },
              { once: true }
            );
          });
        }
        return makeFakeWavBase64(2400);
      },
    });

    // Multi-turn same-frame [orig1, <end>, trans1, orig2, <end>, trans2]
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สวัสดี', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
          { text: 'Bye', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'บาย', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );

    await waitForCondition(() => completes.length >= 1, 2_000, 'Turn 1 complete');
    // Cancel playback while Turn 2's fallback HTTP TTS is in flight
    await new Promise((r) => setTimeout(r, 80));
    controller.onCancelPlayback();

    await waitForCondition(() => completes.length >= 2, 2_000, 'Turn 2 settled after cancel');

    // Verify clean isolation: Turn 1 got ONLY 'สวัสดี', Turn 2 got ONLY 'บาย'!
    const turnIds = Array.from(outputsByTurn.keys()).sort((a, b) => a - b);
    assert.equal(turnIds.length, 2);
    assert.equal(outputsByTurn.get(turnIds[0]!), 'สวัสดี');
    assert.equal(outputsByTurn.get(turnIds[1]!), 'บาย');
    assert.equal(abortedSignalCount, 1);

    controller.close();
  } finally {
    wss.close();
    await closeServer(server);
  }
});

test('Fast Live terminates STT socket on upstream JSON error so onRuntimeError and onRuntimeClose both fire cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const errors: string[] = [];
    let closed = false;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ textOnly: true }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: (msg) => errors.push(msg),
      onRuntimeClose: () => {
        closed = true;
      },
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
    });

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        error_code: 500,
        error_message: 'Upstream STT stream interrupted',
      })
    );

    await waitForCondition(
      () => errors.length === 1 && closed,
      2_000,
      'onRuntimeError and onRuntimeClose after upstream error'
    );
    assert.match(errors[0]!, /Upstream STT stream interrupted/);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('SonioxTtsWebSocketClient enforces max-5 concurrent stream guard, sentConfigOnWire cancel safety, and pong liveness', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let ttsWs: WebSocket | null = null;
  const ttsStreamIds: string[] = [];
  const ttsCancels: string[] = [];
  let ttsPingCount = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsWs = ws;
        ws.on('ping', () => {
          ttsPingCount += 1;
          ws.pong();
        });
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            ttsStreamIds.push(msg.stream_id);
          }
          if (msg.cancel === true && typeof msg.stream_id === 'string') {
            ttsCancels.push(msg.stream_id);
          }
          // Hold streams 1..5 open without sending audio_end so we can trigger the 6th stream cap
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const fallbackTtsTexts: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      ttsPingIntervalMs: 35,
      trailingSettleMs: 30,
      maxSettleMs: 80,
      synthesizeFallbackSpeech: async (p) => {
        fallbackTtsTexts.push(p.text);
        return makeFakeWavBase64(2400);
      },
    });

    await waitForCondition(() => ttsWs !== null && ttsPingCount >= 1, 1_500, 'TTS ws ping/pong');

    // Dispatch 6 overlapping turns rapidly: streams 1..5 open on tts-rt-v2;
    // stream 6 hits max-5 cap and defers cleanly to fallback HTTP TTS!
    const words = ['หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก'];
    for (let i = 0; i < 6; i++) {
      requireWs(sttWs, 'STT').send(
        JSON.stringify({
          tokens: [
            { text: `Word ${i + 1}`, is_final: true, language: 'en', translation_status: 'original' },
            { text: '<end>', is_final: true },
            { text: words[i]!, is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
          ],
        })
      );
    }

    await waitForCondition(
      () => ttsStreamIds.length === 5 && fallbackTtsTexts.includes('หก'),
      2_000,
      'max-5 cap and 6th turn HTTP fallback'
    );
    assert.equal(ttsStreamIds.length, 5);
    assert.deepEqual(fallbackTtsTexts, ['หก']);

    // Cancel active playback -> sends cancel frames ONLY for streams whose config was sent on wire
    controller.onCancelPlayback();
    await waitForCondition(() => ttsCancels.length === 5, 1_500, 'cancel frames for 5 active streams');
    assert.equal(ttsCancels.length, 5);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Fast Live settles held turns via turnComplete(empty: true) on unexpected STT close and attaches leading [late_trans1, orig2, trans2] to Turn 1', async () => {
  resetSonioxSttRegionPreferenceForTests();

  // Part A: Unexpected STT socket close while a turn is held in AutoTurnCoalescer (dangling connector)
  const closeServerHttp = http.createServer();
  const closeWss = new WebSocketServer({ noServer: true });
  let closeSttWs: WebSocket | null = null;

  closeServerHttp.on('upgrade', (req, socket, head) => {
    closeWss.handleUpgrade(req, socket, head, (ws) => {
      closeSttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const closePort = await listenEphemeral(closeServerHttp);
  let closeController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const events: string[] = [];
    closeController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) => events.push(`in:${turnId}:${text}`),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => events.push(`complete:${turnId}:${Boolean(empty)}`),
      onRuntimeError: () => {},
      onRuntimeClose: () => events.push('close'),
      sttCandidateUrls: [`ws://127.0.0.1:${closePort}/transcribe-websocket`],
    });

    // Dangling connector "I want to go because" + <end> is held for 800ms by SonioxAutoTurnCoalescer
    requireWs(closeSttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'I want to go because', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => events.some((e) => e.startsWith('in:')), 1_500, 'held input emitted');

    // Abruptly drop STT socket while turn is held -> laneRouter.abortOnClose MUST emit turnComplete(empty: true) before close!
    requireWs(closeSttWs, 'STT').terminate();
    await waitForCondition(() => events.includes('close'), 1_500, 'runtime close');

    const emptyIdx = events.findIndex((e) => e.endsWith(':true') && e.startsWith('complete:'));
    const closeIdx = events.indexOf('close');
    assert.ok(emptyIdx >= 0, `Expected turnComplete(empty: true) on unexpected STT close, got: ${events.join(', ')}`);
    assert.ok(emptyIdx < closeIdx, 'turnComplete(empty: true) must fire before onRuntimeClose');
  } finally {
    closeController?.close();
    closeWss.close();
    await closeServer(closeServerHttp);
  }

  // Part B: Cross-frame [late_trans1, orig2, trans2] attaches late_trans1 to Turn 1, NOT Turn 2
  const segServer = http.createServer();
  const segWss = new WebSocketServer({ noServer: true });
  let segSttWs: WebSocket | null = null;

  segServer.on('upgrade', (req, socket, head) => {
    segWss.handleUpgrade(req, socket, head, (ws) => {
      segSttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const segPort = await listenEphemeral(segServer);
  let segController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputsByTurn = new Map<number, string>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    segController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeFastBaseParams({ direction: 'en-to-th', turnMode: 'auto', textOnly: true }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${segPort}/transcribe-websocket`],
      trailingSettleMs: 120,
      maxSettleMs: 300,
    });

    // Frame 1: Turn 1 dispatches with "สวัสดี" and enters trailing settle
    requireWs(segSttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สวัสดี', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    // Frame 2: Starts with Turn 1's trailing "ครับ", followed by Turn 2's "Bye" + <end> + "บาย"
    requireWs(segSttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'ครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
          { text: 'Bye', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'บาย', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );

    await waitForCondition(() => completes.length === 2, 2_000, 'both turns complete');
    const turnIds = Array.from(outputsByTurn.keys()).sort((a, b) => a - b);
    assert.equal(turnIds.length, 2);
    assert.equal(outputsByTurn.get(turnIds[0]!), 'สวัสดีครับ');
    assert.equal(outputsByTurn.get(turnIds[1]!), 'บาย');
  } finally {
    segController?.close();
    segWss.close();
    await closeServer(segServer);
  }
});

function createAudiblePcm24kBase64(durationMs: number): string {
  const sampleCount = Math.max(160, Math.round((durationMs / 1000) * 24000));
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 24000);
  }
  return float32ToInt16Base64(samples);
}

async function createMockSonioxSttServer(): Promise<{
  wsUrl: string;
  getClientSocket: () => WebSocket | null;
  close: () => Promise<void>;
}> {
  const harness = await createSonioxWsTestServer();
  return {
    wsUrl: harness.wsUrl,
    getClientSocket: harness.getSttWs,
    close: harness.close,
  };
}

test('Unified Live (soniox-direct) fails over from EU 401 to Global on BOTH STT and TTS sockets', async () => {
  resetSonioxSttRegionPreferenceForTests();

  let euSttAttempts = 0;
  let euTtsAttempts = 0;
  const euServer = http.createServer();
  euServer.on('upgrade', (req, socket) => {
    if (req.url?.includes('tts')) {
      euTtsAttempts += 1;
    } else {
      euSttAttempts += 1;
    }
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const globalServer = http.createServer();
  const globalWss = new WebSocketServer({ noServer: true });
  let globalSttWs: WebSocket | null = null;
  let globalTtsConnected = false;

  globalServer.on('upgrade', (req, socket, head) => {
    globalWss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        globalTtsConnected = true;
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: Buffer.alloc(480).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        globalSttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (text.startsWith('{')) {
            const msg = JSON.parse(text) as Record<string, unknown>;
            handleSonioxSttPing(ws, msg);
          }
        });
      }
    });
  });

  const euPort = await listenEphemeral(euServer);
  const globalPort = await listenEphemeral(globalServer);

  try {
    const audioChunks: string[] = [];
    const outputTexts: string[] = [];
    let completedTurn = false;
    let resolveTurnDone: (() => void) | null = null;
    const turnDonePromise = new Promise<void>((resolve) => {
      resolveTurnDone = resolve;
    });

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_global_key',
      params: makeFastBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputTexts.push(text),
      onAudioChunk: (chunk) => audioChunks.push(chunk),
      onTurnComplete: (empty) => {
        if (!empty) {
          completedTurn = true;
          resolveTurnDone?.();
        }
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${euPort}/transcribe-websocket`,
        `ws://127.0.0.1:${globalPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [
        `ws://127.0.0.1:${euPort}/tts-websocket`,
        `ws://127.0.0.1:${globalPort}/tts-websocket`,
      ],
    });

    assert.equal(euSttAttempts, 1);
    assert.ok(globalSttWs);
    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+soniox-direct+soniox-tts-rt-v2'
    );

    (globalSttWs as WebSocket).send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สวัสดี', is_final: true, language: 'th', translation_status: 'translation' },
        ],
      })
    );

    await Promise.race([
      turnDonePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for soniox-direct turn')), 3_000)
      ),
    ]);

    assert.equal(euTtsAttempts, 1);
    assert.equal(globalTtsConnected, true);
    assert.equal(completedTurn, true);
    assert.ok(outputTexts.join('').includes('สวัสดี'));
    assert.ok(audioChunks.length >= 1);

    controller.close();
  } finally {
    globalWss.close();
    await closeServer(euServer);
    await closeServer(globalServer);
  }
});

test('Unified Live (gemini-4-live) opening validation buffer catches wrong-language & audio-without-text turns pre-emit and falls back cleanly to text+TTS', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const stt = await createMockSonioxSttServer();
  const audibleChunk = createAudiblePcm24kBase64(250);
  const fallbackWav = pcmChunksToWavBase64([audibleChunk], 24000)!;

  try {
    let geminiOpens = 0;
    let turnScenario = 0;
    const ttsCalls: Array<{ text: string; maxTimeoutMs?: number; skipRetry?: boolean }> = [];
    const emittedOutputs: Array<{ turnId: number; text: string }> = [];
    const emittedAudio: Array<{ turnId: number; chunk: string }> = [];
    const completedTurns: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const { waitNextTurn, resolveNextTurn } = createWaitNextTurn();

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'en-to-th',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => emittedOutputs.push({ turnId, text }),
      onAudioChunk: (chunk, turnId) => emittedAudio.push({ turnId, chunk }),
      onTurnComplete: (empty, turnId) => {
        completedTurns.push({ turnId, empty });
        resolveNextTurn();
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [stt.wsUrl],
      openGeminiSession: async ({ onMessage }) => {
        geminiOpens += 1;
        const fakeSession = {
          sendClientContent: () => {
            turnScenario += 1;
            const scenario = turnScenario;
            queueMicrotask(() => {
              if (scenario === 1) {
                onMessage({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: audibleChunk } }],
                    },
                    outputTranscription: { text: 'Sure, I can help with that!' },
                  },
                } as LiveServerMessage);
              } else {
                onMessage({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: audibleChunk } }],
                    },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              }
            });
          },
          close: () => {},
        };
        return {
          session: fakeSession as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['live']['connect']>
          >,
          model: 'gemini-4-live',
        };
      },
      streamTextTranslation: async ({ onTextDelta }) => {
        const text = turnScenario === 1 ? 'ช่วยได้แน่นอนนะ' : 'หิวข้าวแล้วใช่ไหม';
        onTextDelta(text);
        return { producedOutput: true, fullText: text };
      },
      synthesizeFallbackSpeech: async (p) => {
        ttsCalls.push({
          text: p.text,
          maxTimeoutMs: p.maxTimeoutMs,
          skipRetry: p.skipRetry,
        });
        return fallbackWav;
      },
    });

    assert.equal(controller.model, 'soniox-stt-rt-v6+gemini-4-live');
    const sttWs = stt.getClientSocket()!;
    assert.ok(sttWs);

    // Turn 1: wrong-language drift caught pre-emit -> zero English leaked, Thai fallback + TTS succeeds
    const t1Done = waitNextTurn();
    sttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'Can you help me?', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await t1Done;

    assert.equal(completedTurns[0]?.empty, false);
    const t1Text = emittedOutputs
      .filter((o) => o.turnId === completedTurns[0]?.turnId)
      .map((o) => o.text)
      .join('');
    assert.equal(t1Text, 'ช่วยได้แน่นอนนะ');
    assert.equal(
      emittedAudio.filter((a) => a.turnId === completedTurns[0]?.turnId).length >= 1,
      true
    );
    assert.equal(ttsCalls[0]?.maxTimeoutMs, 10500);
    assert.equal(ttsCalls[0]?.skipRetry, false);
    assert.ok(geminiOpens >= 2, 'Expected drifted Gemini slot to rotate after pre-emit reject');

    // Turn 2: audio-without-text rejected pre-emit -> falls back to validated Thai text + TTS
    const t2Done = waitNextTurn();
    sttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'Are you hungry yet?', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await t2Done;

    assert.equal(completedTurns[1]?.empty, false);
    const t2Text = emittedOutputs
      .filter((o) => o.turnId === completedTurns[1]?.turnId)
      .map((o) => o.text)
      .join('');
    assert.equal(t2Text, 'หิวข้าวแล้วใช่ไหม');
    assert.equal(ttsCalls.length, 2);

    controller.close();
  } finally {
    await stt.close();
  }
});

test('Unified Live (gemini-4-live) synthesizes fallback TTS on silent text-without-audio turns and rotates slot after 4 turns', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const stt = await createMockSonioxSttServer();
  const audibleChunk = createAudiblePcm24kBase64(250);
  const tinyClickChunk = createAudiblePcm24kBase64(40);
  const fallbackWav = pcmChunksToWavBase64([audibleChunk], 24000)!;

  try {
    let geminiOpens = 0;
    let turnNum = 0;
    const ttsTexts: string[] = [];
    const emittedOutputs: Array<{ turnId: number; text: string }> = [];
    const emittedAudio: Array<{ turnId: number; chunk: string }> = [];
    const { waitNextTurn, resolveNextTurn } = createWaitNextTurn(
      'Timed out waiting for turn'
    );

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'en-to-th',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => emittedOutputs.push({ turnId, text }),
      onAudioChunk: (chunk, turnId) => emittedAudio.push({ turnId, chunk }),
      onTurnComplete: () => {
        resolveNextTurn();
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [stt.wsUrl],
      openGeminiSession: async ({ onMessage }) => {
        geminiOpens += 1;
        const fakeSession = {
          sendClientContent: () => {
            turnNum += 1;
            const n = turnNum;
            queueMicrotask(() => {
              if (n === 1) {
                onMessage({
                  serverContent: {
                    outputTranscription: { text: 'เดี๋ยวไปกินข้าวกันนะ' },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              } else if (n === 2) {
                onMessage({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: tinyClickChunk } }],
                    },
                    outputTranscription: { text: 'พรุ่งนี้เราเจอกันกี่โมงดีนะ' },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              } else {
                const thaiReplies: Record<number, string> = {
                  3: 'ฟังดูดีมากเลยนะ',
                  4: 'เดี๋ยวอีกแป๊บเจอกันนะ',
                };
                onMessage({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { data: audibleChunk } }],
                    },
                    outputTranscription: { text: thaiReplies[n] ?? 'เข้าใจแล้วนะ' },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              }
            });
          },
          close: () => {},
        };
        return {
          session: fakeSession as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['live']['connect']>
          >,
          model: 'gemini-4-live',
        };
      },
      synthesizeFallbackSpeech: async (p) => {
        ttsTexts.push(p.text);
        return fallbackWav;
      },
    });

    const sttWs = stt.getClientSocket()!;
    assert.equal(geminiOpens, 1);

    for (const phrase of [
      'Let us go eat soon',
      'What time should we meet tomorrow?',
      'Sounds good to me',
      'See you in a bit',
    ]) {
      const done = waitNextTurn();
      sttWs.send(
        JSON.stringify({
          tokens: [
            { text: phrase, is_final: true, language: 'en' },
            { text: '<end>', is_final: true },
          ],
        })
      );
      await done;
    }

    assert.deepEqual(ttsTexts, [
      'เดี๋ยวไปกินข้าวกันนะ',
      'พรุ่งนี้เราเจอกันกี่โมงดีนะ',
    ]);
    assert.ok(emittedOutputs.length >= 4);
    assert.ok(emittedAudio.length >= 4);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      geminiOpens,
      2,
      'Expected GEMINI_SESSION_MAX_TURNS = 4 to rotate & pre-warm slot after 4th turn'
    );

    controller.close();
  } finally {
    await stt.close();
  }
});

test('Unified Live (gemini-4-live) preserves transient primary error when backup region rejects with wrong-region 401', async () => {
  resetSonioxSttRegionPreferenceForTests();

  const primaryServer = http.createServer();
  primaryServer.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const backupServer = http.createServer();
  backupServer.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const primaryPort = await listenEphemeral(primaryServer);
  const backupPort = await listenEphemeral(backupServer);

  try {
    let caughtErr: Error | null = null;
    try {
      await connectUnifiedLiveBridge({
        apiKey: 'sk_eu_key',
        params: makeBaseParams({
          liveModel: 'gemini-4-live',
          textOnly: true,
        }),
        isAborted: () => false,
        onInputTranscript: () => {},
        onOutputTranscript: () => {},
        onAudioChunk: () => {},
        onTurnComplete: () => {},
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        sttCandidateUrls: [
          `ws://127.0.0.1:${primaryPort}/transcribe-websocket`,
          `ws://127.0.0.1:${backupPort}/transcribe-websocket`,
        ],
      });
    } catch (err) {
      caughtErr = err instanceof Error ? err : new Error(String(err));
    }

    assert.ok(caughtErr);
    const maskedCaughtErr = maskLoopbackEphemeralPorts(caughtErr.message);
    assert.match(maskedCaughtErr, /503/);
    assert.doesNotMatch(maskedCaughtErr, /401/);
  } finally {
    await closeServer(primaryServer);
    await closeServer(backupServer);
  }
});

test('Unified Live (gemini-4-live) onCancelPlayback(turnId) does not mute a brand-new concurrent turn still in its opening buffer', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const stt = await createMockSonioxSttServer();
  const audibleChunk = createAudiblePcm24kBase64(250);

  try {
    let releaseTurn2: () => void = () => {};
    const emittedAudioByTurn = new Map<number, number>();
    const completedTurnIds: number[] = [];
    let waitTurn2Resolve: (() => void) | null = null;
    const turn2Done = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timed out waiting for turn 2')), 3000);
      waitTurn2Resolve = () => {
        clearTimeout(t);
        resolve();
      };
    });

    const controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'auto',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        emittedAudioByTurn.set(turnId, (emittedAudioByTurn.get(turnId) ?? 0) + 1);
      },
      onTurnComplete: (_empty, turnId) => {
        completedTurnIds.push(turnId);
        if (completedTurnIds.length >= 2) {
          waitTurn2Resolve?.();
        }
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [stt.wsUrl],
      openGeminiSession: async ({ slotConfig, onMessage }) => {
        const fakeSession = {
          sendClientContent: () => {
            if (slotConfig.id === 'to-th') {
              queueMicrotask(() => {
                onMessage({
                  serverContent: {
                    modelTurn: { parts: [{ inlineData: { data: audibleChunk } }] },
                    outputTranscription: { text: 'เดี๋ยวไปกินข้าวกันนะ' },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              });
            } else {
              queueMicrotask(() => {
                onMessage({
                  serverContent: {
                    modelTurn: { parts: [{ inlineData: { data: audibleChunk } }] },
                    outputTranscription: { text: 'I ' },
                  },
                } as LiveServerMessage);
                releaseTurn2 = () => {
                  onMessage({
                    serverContent: {
                      outputTranscription: { text: 'am ready to go now!' },
                      turnComplete: true,
                    },
                  } as LiveServerMessage);
                };
              });
            }
          },
          close: () => {},
        };
        return {
          session: fakeSession as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['live']['connect']>
          >,
          model: 'gemini-4-live',
        };
      },
    });

    const sttWs = stt.getClientSocket()!;
    sttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'Let us eat soon', is_final: true, language: 'en' },
          { text: 'พร้อมไปหรือยัง', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await new Promise((r) => setTimeout(r, 40));
    const turn1Id = completedTurnIds[0];
    assert.ok(turn1Id && turn1Id > 0);
    controller.onCancelPlayback(turn1Id);
    releaseTurn2();
    await turn2Done;

    const turn2Id = completedTurnIds.find((id) => id !== turn1Id)!;
    assert.ok(turn2Id && turn2Id > 0);
    assert.ok(
      (emittedAudioByTurn.get(turn2Id) ?? 0) >= 1,
      'Expected Turn 2 buffered audio to still play when cancelPlayback targeted Turn 1'
    );

    controller.close();
  } finally {
    await stt.close();
  }
});

test('Unified Live forwards 8 kHz sampleRate, scenePreset, sessionGlossary, and pausePacing to Soniox start config across gemini-4-live and soniox-direct', async () => {
  resetSonioxSttRegionPreferenceForTests();

  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedConfigs: Array<Record<string, unknown>> = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      let sawConfig = false;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!sawConfig) {
          sawConfig = true;
          receivedConfigs.push(parsed);
          ws.send(JSON.stringify({ tokens: [] }));
        } else {
          handleSonioxSttPing(ws, parsed);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  const wsUrl = `ws://127.0.0.1:${port}/transcribe-websocket`;
  let nativeController: SonioxLiveBridgeController | null = null;
  let directController: SonioxLiveBridgeController | null = null;

  try {
    const sharedOverrides: Partial<SonioxLiveSessionParams> = {
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      textOnly: true,
      inputSampleRate: 8000,
      scenePreset: 'medical',
      sessionGlossary: 'Atorvastatin, Bumrungrad',
      pausePacing: 'relaxed',
      speakerMemory: { vocabulary: ['Thonglor'], corrections: [] },
    };

    nativeController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_native',
      params: makeBaseParams({ ...sharedOverrides, liveModel: 'gemini-4-live' }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [wsUrl],
    });

    directController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_direct',
      params: makeFastBaseParams(sharedOverrides),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [wsUrl],
    });

    assert.equal(receivedConfigs.length, 2);
    assert.equal(receivedConfigs[0]?.translation, undefined);
    assert.deepEqual(receivedConfigs[1]?.translation, {
      type: 'two_way',
      language_a: 'th',
      language_b: 'en',
    });
    for (const [label, cfg] of [
      ['gemini-4-live', receivedConfigs[0]],
      ['soniox-direct', receivedConfigs[1]],
    ] as const) {
      assert.ok(cfg, `Missing Soniox start config for ${label}`);
      assert.equal(cfg.sample_rate, 8000);
      assert.equal(cfg.max_endpoint_delay_ms, 2100);
      const ctx = cfg.context as {
        general?: Array<{ key: string; value: string }>;
        terms?: string[];
      };
      assert.ok(
        ctx?.general?.some((entry) => entry.key === 'scene' && entry.value === 'medical')
      );
      assert.ok(
        ctx?.terms?.includes('Atorvastatin') && ctx?.terms?.includes('Bumrungrad')
      );
    }
  } finally {
    nativeController?.close();
    directController?.close();
    wss.close();
    await closeServer(server);
  }
});

// ============================================================================
// NEW CROSS-MATRIX TESTS
// ============================================================================

test('Cross-matrix: soniox-direct + gemini-3.8-tts streams Gemini TTS on turn finish with zero Soniox TTS WS, preserves turn order, and falls back lazily to Soniox TTS on Gemini failure', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;
  const sonioxTtsTexts: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (typeof msg.text === 'string' && msg.text) {
            sonioxTtsTexts.push(msg.text);
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: makeFakePcmBase64(4800, 0x33),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const geminiTtsCalls: StreamNativeSpeechParams[] = [];
    const audioOrder: number[] = [];
    const outputsByTurn = new Map<number, string>();
    const healthEvents: LiveHealthEvent[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let releaseTurn1Tts: (() => void) | null = null;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test',
      params: makeBaseParams({
        liveModel: 'soniox-direct',
        liveTts: 'gemini-3.8-tts',
        direction: 'en-to-th',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (_chunk, turnId) => audioOrder.push(turnId),
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 120,
      canUseGeminiFallback: () => true,
      streamNativeSpeech: async (p) => {
        geminiTtsCalls.push(p);
        if (p.text.includes('หนึ่ง')) {
          await new Promise<void>((resolve) => {
            releaseTurn1Tts = resolve;
          });
          p.onAudioChunk(makeFakePcmBase64(4800, 0x11));
          return {
            emittedAudio: true,
            totalBytes: 4800,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        }
        if (p.text.includes('สอง')) {
          // Turn 2 finishes immediately while Turn 1 is still pending!
          p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
          return {
            emittedAudio: true,
            totalBytes: 4800,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        }
        // Turn 3: Gemini streaming TTS fails -> must fall back lazily to Soniox tts-rt-v2!
        throw new Error('503 UNAVAILABLE');
      },
    });

    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+soniox-direct+gemini-3.8-tts'
    );
    assert.equal(
      sonioxTtsConnections,
      0,
      'soniox-direct + gemini-3.8-tts must NOT prewarm Soniox TTS WS'
    );

    // Send Turn 1 & Turn 2 -> Turn 2 TTS finishes before Turn 1, yet audio barrier enforces [1, 2]!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'First', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'หนึ่งครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
          { text: 'Second', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สองครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );

    await waitForCondition(
      () => geminiTtsCalls.length === 2 && releaseTurn1Tts !== null,
      2_000,
      'both Gemini TTS calls started'
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      audioOrder.length,
      0,
      'Turn 2 audio must wait behind Turn 1 barrier'
    );

    releaseTurn1Tts!();
    await waitForCondition(() => completes.length === 2, 2_000, 'Turns 1 & 2 complete');
    assert.deepEqual(audioOrder, [1, 2]);
    assert.equal(sonioxTtsConnections, 0);
    assert.equal(outputsByTurn.get(1), 'หนึ่งครับ');
    assert.equal(outputsByTurn.get(2), 'สองครับ');

    // Turn 3: Gemini fails -> lazy Soniox TTS fallback delivers audio + emits tts_fallback health event
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Third', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'สามครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 2_000, 'Turn 3 lazy Soniox fallback');
    assert.equal(completes[2]?.empty, false);
    assert.equal(sonioxTtsConnections, 1);
    assert.deepEqual(sonioxTtsTexts, ['สามครับ']);
    assert.ok(audioOrder.includes(completes[2].turnId));
    assert.ok(
      healthEvents.some(
        (h) =>
          h.code === 'tts_fallback' &&
          h.detail?.includes('from=gemini-3.8-tts to=soniox-tts-rt-v2')
      )
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Cross-matrix: soniox-direct without GEMINI_API_KEY auto-downgrades TTS, never crashes or calls Gemini fallback on empty/echo MT or Soniox TTS error', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let failSonioxTts = false;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id === 'string' && msg.model) {
            activeStreamId = msg.stream_id;
          }
          if (msg.text_end === true && activeStreamId) {
            if (failSonioxTts) {
              ws.send(
                JSON.stringify({
                  stream_id: activeStreamId,
                  error_code: 503,
                  error_message: 'Soniox TTS down',
                })
              );
              return;
            }
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: makeFakePcmBase64(4800, 0x22),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  const restoreGeminiKey = withGeminiKey(undefined);

  try {
    let geminiTextFallbackCalls = 0;
    let geminiTtsFallbackCalls = 0;
    const runtimeErrors: string[] = [];
    const outputsByTurn = new Map<number, string>();
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_soniox_only',
      params: makeBaseParams({
        liveModel: 'soniox-direct',
        liveTts: 'gemini-3.8-tts', // Must auto-downgrade to soniox-tts-rt-v2!
        direction: 'en-to-th',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(turnId, (outputsByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 40,
      maxSettleMs: 100,
      waitAfterEndMs: 80,
      canUseGeminiFallback: () => false,
      streamTextTranslation: async () => {
        geminiTextFallbackCalls += 1;
        throw new Error('Should never invoke Gemini text fallback without GEMINI_API_KEY');
      },
      streamNativeSpeech: async () => {
        geminiTtsFallbackCalls += 1;
        throw new Error('Should never invoke Gemini TTS fallback without GEMINI_API_KEY');
      },
    });

    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+soniox-direct+soniox-tts-rt-v2',
      'Missing Gemini key must downgrade soniox-direct TTS model name to soniox-tts-rt-v2'
    );

    // 1. Happy path speaks cleanly via Soniox TTS
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Good morning', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'อรุณสวัสดิ์', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');
    assert.equal(completes[0]?.empty, false);
    assert.ok((audioByTurn.get(completes[0].turnId)?.length ?? 0) >= 1);

    // 2. Empty Soniox translation -> skips Gemini LLM fallback without crashing!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'No translation came back', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2 empty settled cleanly');
    assert.equal(completes[1]?.empty, true);

    // 3. Same-language echo ("Hello") -> skips Gemini LLM fallback without crashing!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'Hello', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 2_000, 'Turn 3 invalid echo settled cleanly');
    assert.equal(completes[2]?.empty, true);

    // 4. Soniox TTS fails -> skips Gemini TTS fallback and delivers text-only cleanly!
    failSonioxTts = true;
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Thank you', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'ขอบคุณครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 4, 2_000, 'Turn 4 text-only settled cleanly');
    assert.equal(completes[3]?.empty, false);
    assert.equal(outputsByTurn.get(completes[3].turnId), 'ขอบคุณครับ');
    assert.equal(audioByTurn.get(completes[3].turnId), undefined);

    assert.equal(geminiTextFallbackCalls, 0);
    assert.equal(geminiTtsFallbackCalls, 0);
    assert.equal(runtimeErrors.length, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
    restoreGeminiKey();
  }
});

test('Cross-matrix: soniox-direct supports silence-gated memoryUpdate hot-refresh (preserving built-in translation config) and deaf-ASR asr_stall auto-recycle', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
        } else {
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  let audioTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const healthEvents: LiveHealthEvent[] = [];
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    let runtimeCloseCount = 0;

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_direct_resilience',
      params: makeFastBaseParams({
        direction: 'auto',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
        scenePreset: 'everyday',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onHealthEvent: (ev) => healthEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {
        runtimeCloseCount += 1;
      },
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttAsrStallTimeoutMs: 110,
      sttStaleTimeoutMs: 5_000,
      sttRefreshIdleDelayMs: 40,
      trailingSettleMs: 40,
      maxSettleMs: 100,
    });

    assert.equal(startPayloads.length, 1);
    assert.deepEqual(startPayloads[0]?.translation, {
      type: 'two_way',
      language_a: 'th',
      language_b: 'en',
    });

    // 1. memoryUpdate hot-refreshes Soniox STT socket with updated scene/glossary/pausePacing + two_way translation!
    controller.updateMemory?.({
      scenePreset: 'dining',
      sessionGlossary: 'Somtam, Tom Yum',
      pausePacing: 'relaxed',
    });

    await waitForCondition(
      () => sttSockets.length === 2 && startPayloads.length === 2,
      2_000,
      'soniox-direct memory_refresh completed'
    );
    assert.equal(runtimeCloseCount, 0);
    assert.equal(startPayloads[1]?.max_endpoint_delay_ms, 2100);
    assert.deepEqual(startPayloads[1]?.translation, {
      type: 'two_way',
      language_a: 'th',
      language_b: 'en',
    });
    const ctx2 = startPayloads[1]?.context as { terms?: string[] };
    assert.ok(ctx2?.terms?.includes('Somtam'));

    // 2. Deaf-ASR stall on socket #2 (only pongs while non-silent audio streams) -> emits asr_stall & recycles to socket #3!
    const nonSilentFrame = makeNonSilentPcmBase64(3200);
    audioTimer = setInterval(() => {
      controller?.sendAudioBase64(nonSilentFrame);
    }, 25);

    await waitForCondition(
      () =>
        sttSockets.length >= 3 &&
        healthEvents.some((h) => h.code === 'asr_stall' && h.severity === 'warn'),
      2_000,
      'soniox-direct asr_stall recycle'
    );
    await waitForCondition(
      () => startPayloads.length >= 3,
      2_000,
      'soniox-direct recycle start payload'
    );
    clearInterval(audioTimer);
    audioTimer = null;
    assert.equal(runtimeCloseCount, 0);
    assert.deepEqual(startPayloads[2]?.translation, {
      type: 'two_way',
      language_a: 'th',
      language_b: 'en',
    });

    // Socket #3 translates normally
    sttSockets[2]!.send(
      JSON.stringify({
        tokens: [
          { text: 'Not spicy please', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
          { text: 'ไม่เผ็ดนะครับ', is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'post-stall soniox-direct turn');
    assert.equal(completes[0]?.empty, false);
    assert.equal(outputs.join(''), 'ไม่เผ็ดนะครับ');
  } finally {
    if (audioTimer) clearInterval(audioTimer);
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Cross-matrix: gemini-4-live uses streaming streamNativeSpeech for silent-turn fallback, bypasses slots when textOnly=1, and supports SonioxSttSession webSocketFactory DI', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const stt = await createMockSonioxSttServer();
  const factoryUrls: string[] = [];

  try {
    // Part A: textOnly=1 bypasses openGeminiSession completely and delegates to streamTextTranslation
    let openGeminiCalls = 0;
    const textOnlyOutputs: string[] = [];
    const textOnlyCompletes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    const textOnlyController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_di',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => textOnlyOutputs.push(text),
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => textOnlyCompletes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [stt.wsUrl],
      webSocketFactory: (url, opts) => {
        factoryUrls.push(url);
        return new WebSocket(url, opts);
      },
      openGeminiSession: async () => {
        openGeminiCalls += 1;
        throw new Error('Should not open gemini-4-live slot when textOnly=1');
      },
      streamTextTranslation: async (p) => {
        p.onTextDelta('ข้อความอย่างเดียวนะ');
        return { producedOutput: true, fullText: 'ข้อความอย่างเดียวนะ' };
      },
    });

    assert.equal(textOnlyController.model, 'soniox-stt-rt-v6+gemini-4-helium-text');
    assert.equal(openGeminiCalls, 0);
    assert.deepEqual(factoryUrls, [stt.wsUrl]);

    stt.getClientSocket()!.send(
      JSON.stringify({
        tokens: [
          { text: 'Text only please', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => textOnlyCompletes.length === 1, 2_000, 'textOnly turn complete');
    assert.equal(textOnlyCompletes[0]?.empty, false);
    assert.equal(textOnlyOutputs.join(''), 'ข้อความอย่างเดียวนะ');
    assert.equal(openGeminiCalls, 0);
    textOnlyController.close();

    // Part B: Voiced gemini-4-live silent turn falls back to streaming streamNativeSpeech (no synthesizeFallbackSpeech injected)
    const streamingTtsCalls: StreamNativeSpeechParams[] = [];
    const audioChunks: string[] = [];
    const voicedCompletes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    const voicedController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_stream_fb',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (chunk) => audioChunks.push(chunk),
      onTurnComplete: (empty, turnId) => voicedCompletes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [stt.wsUrl],
      openGeminiSession: async ({ onMessage }) => ({
        session: {
          sendClientContent: () => {
            queueMicrotask(() => {
              onMessage({
                serverContent: {
                  outputTranscription: { text: 'เดี๋ยวเจอกันที่ร้านนะ' },
                  turnComplete: true,
                },
              } as LiveServerMessage);
            });
          },
          close: () => {},
        } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['live']['connect']>
        >,
        model: 'gemini-4-live',
      }),
      streamNativeSpeech: async (p) => {
        streamingTtsCalls.push(p);
        p.onAudioChunk(makeFakePcmBase64(4800, 0x29));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    stt.getClientSocket()!.send(
      JSON.stringify({
        tokens: [
          { text: 'See you at the shop', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => voicedCompletes.length === 1, 2_000, 'silent turn streaming fallback');
    assert.equal(voicedCompletes[0]?.empty, false);
    assert.equal(streamingTtsCalls.length, 1);
    assert.equal(streamingTtsCalls[0]?.text, 'เดี๋ยวเจอกันที่ร้านนะ');
    assert.equal(audioChunks.length, 1);
    voicedController.close();
  } finally {
    await stt.close();
  }
});

test('DevConfig: emitTurnTelemetry gates turnComplete.telemetry (MT/TTS/E2E/RTF) and devTelemetry dropReason for phantom, echo, oscillation, & hesitation drops', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    const droppedTelemetries: LiveTurnTelemetry[] = [];

    let mtCallCount = 0;
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_telemetry',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        devConfig: { bargeInEnabled: true },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onTurnTelemetry: (telemetry) => droppedTelemetries.push(telemetry),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        mtCallCount += 1;
        const reply =
          mtCallCount === 1
            ? 'เดี๋ยวไปเจอกันที่ร้านกาแฟนะ'
            : 'เดี๋ยวไปดื่มกาแฟด้วยกันนะ';
        p.onTextDelta(reply);
        return {
          producedOutput: true,
          fullText: reply,
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 55,
          durationMs: 140,
        };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.equal(controller.getSttRegion?.(), 'eu');

    // Turn 1 with emitTurnTelemetry=false (default): zero telemetry attached
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'See you at the cafe later',
            is_final: true,
            language: 'en',
            confidence: 0.94,
            start_ms: 0,
            end_ms: 1200,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1');
    assert.equal(completes[0]?.empty, false);
    const compactDisabled = completes[0]?.meta?.telemetry as
      | Record<string, unknown>
      | undefined;
    assert.ok(compactDisabled, 'Compact zero-PII telemetry must always be attached');
    assert.equal(compactDisabled.dropReason, null);
    assert.equal(compactDisabled.echoDrop, false);
    assert.equal(compactDisabled.guardrail, null);
    assert.equal(typeof compactDisabled.sttFinalLagMs, 'number');
    assert.equal(typeof compactDisabled.sttProcLagMs, 'number');
    assert.equal(typeof compactDisabled.e2eMs, 'number');
    assert.equal('mtModel' in compactDisabled, false);
    assert.equal(droppedTelemetries.length, 0);

    // Hot-enable emitTurnTelemetry
    const ack = controller.updateDevConfig?.({ emitTurnTelemetry: true });
    assert.deepEqual(ack, {
      appliedDevConfig: { emitTurnTelemetry: true },
      pendingRestartKeys: [],
    });

    // Turn 2: completed turn carries full telemetry
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Let us grab coffee soon',
            is_final: true,
            language: 'en',
            confidence: 0.92,
            start_ms: 2000,
            end_ms: 3500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2');
    const tel = completes[1]?.meta?.telemetry;
    assert.ok(tel, 'Expected telemetry on completed turn');
    assert.equal(tel.mtModel, 'gemini-4-helium');
    assert.equal(tel.mtTtftMs, 55);
    assert.equal(tel.mtDurationMs, 140);
    assert.equal(tel.sttRegion, 'eu');
    assert.equal(typeof tel.e2eMs, 'number');
    assert.equal(typeof tel.sttLagMs, 'number');
    assert.equal(typeof tel.rtf, 'number');
    assert.equal(tel.turnDurationMs, 1500);
    assert.ok(typeof tel.rawAvgConfidence === 'number');
    assert.ok(typeof tel.calibratedConfidence === 'number');

    // Turn 3: low-confidence phantom phrase emits devTelemetry with dropReason='phantom'
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Thank you for watching',
            is_final: true,
            language: 'en',
            confidence: 0.42,
            start_ms: 4000,
            end_ms: 4800,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => droppedTelemetries.some((t) => t.dropReason === 'phantom'),
      2_000,
      'phantom drop telemetry'
    );
    const phantomTel = droppedTelemetries.find((t) => t.dropReason === 'phantom');
    assert.ok(phantomTel);
    assert.equal(phantomTel.turnDurationMs, 800);

    // Turn 4: playback echo during confirmed client playback emits devTelemetry with dropReason='echo'
    controller.onPlaybackState({
      state: 'started',
      turnId: completes[1]!.turnId,
      remainingMs: 1500,
    });
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'เดี๋ยวไปดื่มกาแฟด้วยกันนะ',
            is_final: true,
            language: 'th',
            confidence: 0.88,
            start_ms: 5000,
            end_ms: 6200,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => droppedTelemetries.some((t) => t.dropReason === 'echo'),
      2_000,
      'echo drop telemetry'
    );

    // Turn 5: with echoGuardEnabled=false (leaving echoOscillationEnabled=true),
    // repeated spoken output triggers echo-oscillation drop telemetry
    controller.updateDevConfig?.({
      emitTurnTelemetry: true,
      echoGuardEnabled: false,
    });
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'เดี๋ยวไปดื่มกาแฟด้วยกันนะ',
            is_final: true,
            language: 'th',
            confidence: 0.88,
            start_ms: 6500,
            end_ms: 7700,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => droppedTelemetries.some((t) => t.dropReason === 'echo-oscillation'),
      2_000,
      'echo-oscillation drop telemetry'
    );

    // Turn 6: high-confidence standalone hesitation filler must be labeled
    // 'hesitation-filler' instead of 'low-conf'.
    droppedTelemetries.length = 0;
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'hmm',
            is_final: true,
            language: 'en',
            confidence: 0.96,
            start_ms: 8000,
            end_ms: 8600,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => droppedTelemetries.some((t) => t.dropReason === 'hesitation-filler'),
      2_000,
      'hesitation-filler drop telemetry'
    );
    assert.equal(
      droppedTelemetries.some((t) => t.dropReason === 'low-conf'),
      false,
      'high-confidence hesitation filler must not be labeled low-conf'
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('DevConfig: LLM & TTS overrides (geminiThinkingLevel, geminiTemperature, maxContextTurns, rtfLoadSheddingEnabled, allowModelFallback, ttsVoiceEnToTh, geminiTtsSlow, allowTtsFallback) apply deterministically and never pass temperature to Anthropic', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sonioxTtsConnections = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        sonioxTtsConnections += 1;
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const ttsCalls: StreamNativeSpeechParams[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_llm_knobs',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        recentContext: [
          {
            speaker: 'th',
            originalText: 'ไปไหนกันดี',
            translatedText: 'Where should we go?',
          },
          {
            speaker: 'en',
            originalText: 'Maybe the beach',
            translatedText: 'ไปทะเลกันไหม',
          },
        ],
        devConfig: {
          geminiThinkingLevel: 'high',
          geminiTemperature: 0.35,
          maxContextTurns: 0,
          rtfLoadSheddingEnabled: false,
          allowModelFallback: false,
          ttsVoiceEnToTh: 'Fenrir',
          geminiTtsSlow: true,
          allowTtsFallback: false,
        },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        p.onTextDelta('ตกลงเลยนะ');
        return { producedOutput: true, fullText: 'ตกลงเลยนะ' };
      },
      streamNativeSpeech: async (p) => {
        ttsCalls.push(p);
        // Simulate 0 audio emitted -> with allowTtsFallback: false, must NOT dial Soniox TTS
        return {
          emittedAudio: false,
          totalBytes: 0,
          chunkCount: 0,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Sounds great to me', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1');

    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0]?.primaryThinkingLevel, ThinkingLevel.HIGH);
    assert.equal(streamCalls[0]?.temperature, 0.35);
    assert.equal(streamCalls[0]?.maxContextTurns, 0);
    assert.deepEqual(streamCalls[0]?.recentContext, []);
    assert.doesNotMatch(streamCalls[0]?.turnPrompt ?? '', /<context>/);
    assert.equal(streamCalls[0]?.shedLoad, false);
    assert.equal(streamCalls[0]?.fallbackModel, null);
    assert.equal(streamCalls[0]?.fallbackProvider, null);

    assert.equal(ttsCalls.length, 1);
    assert.equal(ttsCalls[0]?.voiceNameOverride, 'Fenrir');
    assert.equal(ttsCalls[0]?.slow, true);
    assert.equal(
      sonioxTtsConnections,
      0,
      'allowTtsFallback=false must prevent fallback to Soniox TTS'
    );

    // Direct check on streamLiveTextTranslation: temperature reaches Gemini config, never Anthropic
    let geminiConfigSeen: Record<string, unknown> | undefined;
    await streamLiveTextTranslation({
      systemInstruction: 'Translate.',
      turnPrompt: '<utterance>Hello</utterance>',
      primaryProvider: 'gemini',
      primaryModel: 'gemini-4-helium',
      temperature: 0.4,
      onTextDelta: () => {},
      aiClient: {
        models: {
          generateContentStream: async (req: unknown) => {
            geminiConfigSeen = (req as { config?: Record<string, unknown> }).config;
            return (async function* () {
              yield { text: 'สวัสดี' };
            })();
          },
        } as unknown as NonNullable<
          StreamLiveTextTranslationParams['aiClient']
        >['models'],
      },
    });
    assert.equal(geminiConfigSeen?.temperature, 0.4);

    let anthropicParamsSeen: Record<string, unknown> | undefined;
    await streamLiveTextTranslation({
      systemInstruction: 'Translate.',
      turnPrompt: '<utterance>Hello</utterance>',
      primaryProvider: 'anthropic',
      primaryModel: 'claude-haiku-5-5',
      anthropicThinkingMode: 'adaptive_low',
      temperature: 0.9,
      fallbackProvider: null,
      fallbackModel: null,
      onTextDelta: () => {},
      anthropicStreamOpener: async (req) => {
        anthropicParamsSeen = req as unknown as Record<string, unknown>;
        return (async function* () {
          yield 'สวัสดี';
        })();
      },
    });
    assert.equal(anthropicParamsSeen?.thinkingMode, 'adaptive_low');
    assert.equal('temperature' in (anthropicParamsSeen ?? {}), false);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('DevConfig: echoGuardEnabled=false & bargeInEnabled=false bypass echo/barge-in, maxEndpointDelayMs & languageHintsStrict recycle STT, and sonioxRegion pins upstream URL', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];
  const sttStartPayloads: Array<Record<string, unknown>> = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          sttStartPayloads.push(msg);
        } else {
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  let globalController: SonioxLiveBridgeController | null = null;
  try {
    const bargeIns: LiveBargeInEvent[] = [];
    const dispatchedTexts: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_echo_recycle',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        devConfig: { bargeInEnabled: true },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onBargeIn: (ev) => bargeIns.push(ev),
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttRefreshIdleDelayMs: 30,
      streamTextTranslation: async (p) => {
        dispatchedTexts.push(extractUtterance(p.turnPrompt));
        p.onTextDelta('ขอบคุณมากเลยนะครับ');
        return { producedOutput: true, fullText: 'ขอบคุณมากเลยนะครับ' };
      },
      streamNativeSpeech: async (p) => {
        // Emit 1.5s of audio so playback window stays active for echo & barge-in checks
        p.onAudioChunk(makeFakePcmBase64(72_000, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 72_000,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    assert.equal(sttStartPayloads.length, 1);
    assert.equal(sttStartPayloads[0]?.max_endpoint_delay_ms, 1500);
    // Bidirectional Auto Live defaults to soft bilingual hints (no strict flag).
    assert.equal(sttStartPayloads[0]?.language_hints_strict, undefined);
    assert.equal(sttStartPayloads[0]?.endpoint_sensitivity, 0.0);

    // Hot-update: start with bargeInEnabled=true, then disable echoGuard & bargeIn + change maxEndpointDelayMs & languageHintsStrict + request session-only keys
    const ack = controller.updateDevConfig?.({
      echoGuardEnabled: false,
      echoOscillationEnabled: false,
      bargeInEnabled: false,
      maxEndpointDelayMs: 950,
      languageHintsStrict: 'on',
      sonioxRegion: 'global',
      maxClonedSpeakers: 2,
    });
    assert.ok(ack);
    assert.deepEqual(ack.pendingRestartKeys.sort(), [
      'maxClonedSpeakers',
      'sonioxRegion',
    ]);
    assert.equal(ack.appliedDevConfig.maxEndpointDelayMs, 950);
    assert.equal(ack.appliedDevConfig.languageHintsStrict, 'on');
    assert.equal(ack.appliedDevConfig.sonioxRegion, undefined);
    assert.equal(ack.appliedDevConfig.maxClonedSpeakers, undefined);

    // Wait for silence-gated STT socket recycle with the new config
    await waitForCondition(
      () => sttStartPayloads.length >= 2,
      2_000,
      'STT config recycle'
    );
    assert.equal(sttStartPayloads[1]?.max_endpoint_delay_ms, 950);
    assert.equal(sttStartPayloads[1]?.language_hints_strict, true);

    const activeSttWs = sttSockets[sttSockets.length - 1]!;

    // Turn 1 speaks Thai output "ขอบคุณมากเลยนะครับ" and activates playback
    activeSttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'Thank you very much friend', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1');

    // Turn 2 arrives during active playback with exact echoed text + >= 2 words:
    // Because echoGuardEnabled=false, echoOscillationEnabled=false, bargeInEnabled=false:
    // - It must NOT fire onBargeIn
    // - It must NOT be dropped as echo (it reaches streamTextTranslation!)
    activeSttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'ขอบคุณมากเลยนะครับ', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'Turn 2');
    assert.equal(bargeIns.length, 0, 'bargeInEnabled=false must suppress bargeIn');
    assert.ok(
      dispatchedTexts.includes('ขอบคุณมากเลยนะครับ'),
      'echoGuardEnabled=false must allow echoed transcript through to MT'
    );

    // Verify sonioxRegion='global' at session start dials Global endpoint directly via webSocketFactory
    const dialedUrls: string[] = [];
    globalController = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_global_region',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        devConfig: { sonioxRegion: 'global' },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      webSocketFactory: (url, opts) => {
        dialedUrls.push(url);
        return new WebSocket(`ws://127.0.0.1:${port}/transcribe-websocket`, opts);
      },
    });
    assert.deepEqual(dialedUrls, ['wss://stt-rt.soniox.com/transcribe-websocket']);
    assert.equal(globalController.getSttRegion?.(), 'global');
  } finally {
    globalController?.close();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('DevConfig: updateDevConfig preserves session-only overrides, deletes non-initial session keys, refreshes only on endpoint/strict changes, and immutably snapshots when closed', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
        } else {
          handleSonioxSttPing(ws, msg);
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_dev_config_edges',
      params: makeFastBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        devConfig: { maxClonedSpeakers: 4 },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttRefreshIdleDelayMs: 20,
      sttPingIntervalMs: 10_000,
    });
    assert.equal(startPayloads.length, 1);
    assert.deepEqual(controller.getAppliedDevConfig?.(), {
      maxClonedSpeakers: 4,
    });

    // Live-only override must not schedule an STT refresh.
    const unrelated = controller.updateDevConfig?.({ coalesceMaxMerges: 3 });
    assert.ok(unrelated);
    assert.deepEqual(unrelated.pendingRestartKeys, ['maxClonedSpeakers']);
    assert.deepEqual(unrelated.appliedDevConfig, {
      coalesceMaxMerges: 3,
      maxClonedSpeakers: 4,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(startPayloads.length, 1);

    // First explicit endpoint override (even at the resolved default 1500ms)
    // changes override presence and schedules a refresh.
    const endpointFirst = controller.updateDevConfig?.({
      maxEndpointDelayMs: 1500,
    });
    assert.ok(endpointFirst);
    assert.deepEqual(endpointFirst.appliedDevConfig, {
      maxEndpointDelayMs: 1500,
      maxClonedSpeakers: 4,
    });
    await waitForCondition(
      () => startPayloads.length === 2,
      2_000,
      'first maxEndpointDelayMs override refresh'
    );
    assert.equal(startPayloads[1]?.max_endpoint_delay_ms, 1500);

    // Repeating the same endpoint override does not schedule a refresh.
    const endpointSame = controller.updateDevConfig?.({
      maxEndpointDelayMs: 1500,
    });
    assert.ok(endpointSame);
    assert.deepEqual(endpointSame.appliedDevConfig, {
      maxEndpointDelayMs: 1500,
      maxClonedSpeakers: 4,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(startPayloads.length, 2);

    // languageHintsStrict auto -> on changes resolved config and refreshes.
    const strictChange = controller.updateDevConfig?.({
      maxEndpointDelayMs: 1500,
      languageHintsStrict: 'on',
    });
    assert.ok(strictChange);
    assert.deepEqual(strictChange.appliedDevConfig, {
      maxEndpointDelayMs: 1500,
      languageHintsStrict: 'on',
      maxClonedSpeakers: 4,
    });
    await waitForCondition(
      () => startPayloads.length === 3,
      2_000,
      'languageHintsStrict change refresh'
    );
    assert.equal(startPayloads[2]?.language_hints_strict, true);

    // Same strict hints + same endpoint override -> no refresh.
    const strictSame = controller.updateDevConfig?.({
      maxEndpointDelayMs: 1500,
      languageHintsStrict: 'on',
    });
    assert.ok(strictSame);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(startPayloads.length, 3);

    // Session-only keys report pendingRestartKeys, restore initial override
    // values for keys present at session start, and omit keys absent at start.
    const sessionOnly = controller.updateDevConfig?.({
      maxEndpointDelayMs: 1500,
      languageHintsStrict: 'on',
      maxClonedSpeakers: 2,
      sonioxRegion: 'eu',
      geminiLiveTranslateModel: 'gemini-4-live-translate',
    });
    assert.ok(sessionOnly);
    assert.deepEqual(sessionOnly.pendingRestartKeys.slice().sort(), [
      'geminiLiveTranslateModel',
      'maxClonedSpeakers',
      'sonioxRegion',
    ]);
    assert.deepEqual(sessionOnly.appliedDevConfig, {
      maxEndpointDelayMs: 1500,
      languageHintsStrict: 'on',
      maxClonedSpeakers: 4,
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        sessionOnly.appliedDevConfig,
        'sonioxRegion'
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        sessionOnly.appliedDevConfig,
        'geminiLiveTranslateModel'
      ),
      false
    );
    assert.deepEqual(
      controller.getAppliedDevConfig?.(),
      sessionOnly.appliedDevConfig
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      startPayloads.length,
      3,
      'session-only/next-start keys must not schedule STT refresh'
    );

    const lastOpenApplied = { ...sessionOnly.appliedDevConfig };
    controller.close();
    const closedAck = controller.updateDevConfig?.({
      maxEndpointDelayMs: 900,
      languageHintsStrict: 'off',
      maxClonedSpeakers: 2,
      sonioxRegion: 'eu',
      geminiLiveTranslateModel: 'gemini-4-live-translate',
    });
    assert.ok(closedAck);
    assert.deepEqual(closedAck.pendingRestartKeys.slice().sort(), [
      'geminiLiveTranslateModel',
      'maxClonedSpeakers',
      'sonioxRegion',
    ]);
    assert.deepEqual(closedAck.appliedDevConfig, {
      maxEndpointDelayMs: 900,
      languageHintsStrict: 'off',
      maxClonedSpeakers: 4,
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        closedAck.appliedDevConfig,
        'sonioxRegion'
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        closedAck.appliedDevConfig,
        'geminiLiveTranslateModel'
      ),
      false
    );
    assert.deepEqual(controller.getAppliedDevConfig?.(), lastOpenApplied);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      startPayloads.length,
      3,
      'closed updateDevConfig must return snapshot without mutating or refreshing'
    );
  } finally {
    controller?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await closeServer(server);
  }
});

test('DevConfig: gemini-4-live applies ttsVoiceEnToTh override, rotates slots on mid-session voice change, and honors geminiLiveMaxTurns', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const openedVoices: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_gemini_voice',
      params: makeBaseParams({
        liveModel: 'gemini-4-live',
        direction: 'en-to-th',
        turnMode: 'auto',
        devConfig: {
          ttsVoiceEnToTh: 'Charon',
          geminiLiveMaxTurns: 1,
        },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      openGeminiSession: async ({ slotConfig, onMessage }) => {
        openedVoices.push(slotConfig.voiceName);
        return {
          session: {
            sendClientContent: () => {
              queueMicrotask(() => {
                onMessage({
                  serverContent: {
                    outputTranscription: { text: 'สวัสดีตอนเช้านะ' },
                    modelTurn: {
                      parts: [
                        {
                          inlineData: {
                            data: makeNonSilentPcmBase64(9600),
                            mimeType: 'audio/pcm;rate=24000',
                          },
                        },
                      ],
                    },
                    turnComplete: true,
                  },
                } as LiveServerMessage);
              });
            },
            close: () => {},
          } as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['live']['connect']>
          >,
          model: 'gemini-4-live',
        };
      },
    });

    assert.deepEqual(openedVoices, ['Charon']);

    // Mid-session voice override triggers immediate slot rotation to 'Leda'
    controller.updateDevConfig?.({
      ttsVoiceEnToTh: 'Leda',
      geminiLiveMaxTurns: 1,
    });
    await waitForCondition(
      () => openedVoices.length >= 2,
      2_000,
      'slot rotate on voice change'
    );
    assert.equal(openedVoices[1], 'Leda');

    // Completing 1 turn rotates the slot immediately due to geminiLiveMaxTurns=1
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Good morning everyone', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'Turn 1 complete');
    await waitForCondition(
      () => openedVoices.length >= 3,
      2_000,
      'slot rotate after geminiLiveMaxTurns=1'
    );
    assert.equal(openedVoices[2], 'Leda');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('DevConfig: soniox-direct honors fastPrefixGateEnabled=false & Soniox voice override, and asrMinConfidenceFloor=0 / phantomFilterConfidence=0 / enableRatePhantomGate=false disable ASR noise gates', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const ttsStartFrames: Array<Record<string, unknown>> = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        let activeStreamId = '';
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (msg.model) {
            ttsStartFrames.push(msg);
            if (typeof msg.stream_id === 'string') {
              activeStreamId = msg.stream_id;
            }
          }
          if (msg.text_end === true && activeStreamId) {
            ws.send(
              JSON.stringify({
                stream_id: activeStreamId,
                audio: makeFakePcmBase64(4800, 0x33),
                audio_end: true,
              })
            );
          }
        });
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_direct_dev',
      params: makeBaseParams({
        liveModel: 'soniox-direct',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        devConfig: {
          fastPrefixGateEnabled: false,
          fastTrailingSettleMs: 30,
          fastMaxSettleMs: 120,
          ttsVoiceEnToTh: 'Daniel',
          asrMinConfidenceFloor: 0,
          phantomFilterConfidence: 0,
          enableRatePhantomGate: false,
        },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
    });

    // Send a low-confidence BoH phantom ("Thank you for watching") with a leading Latin loanword
    // translation delta ("Grab ") -> with phantomFilterConfidence=0 & asrMinConfidenceFloor=0 it
    // survives hygiene, and with fastPrefixGateEnabled=false "Grab " emits immediately without holding!
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Thank you for watching',
            is_final: true,
            language: 'en',
            confidence: 0.25,
            start_ms: 0,
            end_ms: 400,
          },
          {
            text: 'Grab ',
            is_final: true,
            translation_status: 'translation',
            source_language: 'en',
            language: 'th',
          },
        ],
      })
    );
    await waitForCondition(
      () => outputs.join('').includes('Grab '),
      1_000,
      'fastPrefixGateEnabled=false immediate release'
    );

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: '<end>', is_final: true },
          {
            text: 'มารับแล้วนะ',
            is_final: true,
            translation_status: 'translation',
            source_language: 'en',
            language: 'th',
          },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'direct turn complete');
    assert.equal(completes[0]?.empty, false);
    assert.ok(ttsStartFrames.length >= 1);
    assert.equal(ttsStartFrames[0]?.voice, 'Daniel');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Default Auto Live keeps barge-in disabled and queues overlapping speaker TTS sequentially behind active playback', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const bargeIns: LiveBargeInEvent[] = [];
    const timeline: string[] = [];
    const turn1Gate: { release: () => void } = { release: () => {} };
    let turn1TtsStartedResolve: (() => void) | null = null;
    const turn1TtsStarted = new Promise<void>((resolve) => {
      turn1TtsStartedResolve = resolve;
    });
    let turn2TtsFinishedResolve: (() => void) | null = null;
    const turn2TtsFinished = new Promise<void>((resolve) => {
      turn2TtsFinishedResolve = resolve;
    });
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_queue_default',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        timeline.push(`audio:${turnId}`);
      },
      onBargeIn: (ev) => bargeIns.push(ev),
      onTurnComplete: (empty, turnId) => {
        timeline.push(`complete:${turnId}`);
        completes.push({ turnId, empty });
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        const utt = extractUtterance(p.turnPrompt);
        if (utt.includes('sushi')) {
          p.onTextDelta('ไปกินซูชิกันเถอะ');
          return { producedOutput: true, fullText: 'ไปกินซูชิกันเถอะ' };
        }
        p.onTextDelta('Let us get ramen instead');
        return { producedOutput: true, fullText: 'Let us get ramen instead' };
      },
      streamNativeSpeech: async (p) => {
        if (p.text.includes('ซูชิ')) {
          p.onAudioChunk(makeFakePcmBase64(4800, 0x11));
          turn1TtsStartedResolve?.();
          await new Promise<void>((resolve) => {
            turn1Gate.release = resolve;
          });
          p.onAudioChunk(makeFakePcmBase64(4800, 0x12));
          return {
            emittedAudio: true,
            totalBytes: 9600,
            chunkCount: 2,
            model: 'gemini-3.8-flash-tts',
          };
        }
        p.onAudioChunk(makeFakePcmBase64(4800, 0x21));
        turn2TtsFinishedResolve?.();
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });

    const ws = requireWs(sttWs, 'STT');

    // Speaker A speaks English -> Thai TTS starts streaming and stays in-flight
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Let us eat sushi tonight', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await turn1TtsStarted;
    controller.onPlaybackState({
      state: 'started',
      turnId: 1,
      remainingMs: 3000,
      hardwareTailMs: 200,
    });

    // While Speaker A's translation is actively playing, Speaker B speaks Thai (>= 6 chars, non-echo)
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'ไปกินราเม็งแทนดีกว่านะ', is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await turn2TtsFinished;
    await new Promise((r) => setTimeout(r, 30));

    // Must NOT emit bargeIn, and Turn 2's audio must remain queued while Turn 1 owns the speaker
    assert.equal(bargeIns.length, 0, 'Default config must keep barge-in off');
    assert.deepEqual(
      timeline,
      ['audio:1'],
      'Turn 2 audio must stay queued behind Turn 1 until Turn 1 finishes'
    );

    // Release Turn 1's remaining TTS -> Turn 1 finishes first, then queued Turn 2 plays immediately after
    turn1Gate.release();
    await waitForCondition(() => completes.length === 2, 2_000, 'Both turns complete sequentially');
    assert.equal(bargeIns.length, 0);
    assert.deepEqual(timeline, [
      'audio:1',
      'audio:1',
      'complete:1',
      'audio:2',
      'complete:2',
    ]);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Unified Live paces agent_text echo-suppression frames from playback_progress and closes them on audioEnded or cancelPlayback', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        receivedFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttVerifyTimeoutMs: 100,
      sttPingIntervalMs: 10_000,
    });
    assert.ok(sttWs, 'Expected STT websocket to connect');

    const agentFrames = () =>
      receivedFrames.filter((f) => f.type === 'agent_text');

    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 300,
      durationMs: 1000,
      characterIndex: 2,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length === 1,
      1_000,
      'first playback progress agent_text chunk'
    );
    assert.deepEqual(agentFrames()[0], {
      type: 'agent_text',
      text: 'สวัสดีครับ',
      end_of_segment: false,
    });

    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: 10,
      audioEnded: true,
    });
    await waitForCondition(
      () => agentFrames().length === 2,
      1_000,
      'completed playback segment end'
    );
    assert.deepEqual(agentFrames()[1], {
      type: 'agent_text',
      text: '',
      end_of_segment: true,
    });

    // Duplicate audioEnded for an already-ended turn must not send another trailer.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      audioEnded: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(agentFrames().length, 2);

    // Cancel while playing an open segment closes it with end_of_segment=true.
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: 'ขอบคุณมากครับ',
      playedMs: 200,
      durationMs: 1000,
      characterIndex: 3,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length === 3,
      1_000,
      'turn 2 agent_text chunk'
    );
    assert.deepEqual(agentFrames()[2], {
      type: 'agent_text',
      text: 'ขอบคุณมากครับ',
      end_of_segment: false,
    });
    controller.onCancelPlayback();
    await waitForCondition(
      () => agentFrames().length === 4,
      1_000,
      'turn 2 cancel segment end'
    );
    assert.equal(agentFrames()[3]?.end_of_segment, true);
    assert.equal(agentFrames()[3]?.text, '');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('agent_text playback pacing uses 700ms word-start lookahead with playedMs/durationMs and duration fallbacks', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        receivedFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_fallbacks',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttVerifyTimeoutMs: 100,
      sttPingIntervalMs: 10_000,
    });
    assert.ok(sttWs, 'Expected STT websocket to connect');

    const agentFrames = () =>
      receivedFrames.filter((frame) => frame.type === 'agent_text');
    const waitForFrame = async (
      count: number,
      label: string
    ): Promise<Record<string, unknown>> => {
      await waitForCondition(() => agentFrames().length >= count, 1_000, label);
      return agentFrames()[count - 1]!;
    };
    const words = 'one two three four five six';
    // No characterIndex -> playedMs/durationMs ratio: 500/4000 * 27 = 3.375 -> 3.
    // Horizon 500 + 700 = 1200ms includes words whose proportional start <= 1200ms:
    // one (0), two (593), three (1185), stopping before four (2074).
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: words,
      playedMs: 500,
      durationMs: 4000,
      audioEnded: false,
    });
    const proportional = await waitForFrame(1, 'proportional playedMs fallback');
    assert.deepEqual(proportional, {
      type: 'agent_text',
      text: 'one two three',
      end_of_segment: false,
    });

    // Non-finite characterIndex falls through to proportional branch; with a
    // 1000ms duration and 250ms played, 700ms lookahead covers the full short text.
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: words,
      characterIndex: Number.NaN,
      playedMs: 250,
      durationMs: 1000,
      audioEnded: false,
    });
    const rounded = await waitForFrame(2, 'non-finite characterIndex fallback');
    assert.deepEqual(rounded, {
      type: 'agent_text',
      text: words,
      end_of_segment: false,
    });

    // Missing durationMs: effectiveDuration = max(250, 10*55=550)=550ms; the
    // 700ms lookahead with playedMs=500 covers the full 10-char single word.
    controller.onPlaybackProgress?.({
      turnId: 3,
      text: 'abcdefghij',
      playedMs: 500,
      audioEnded: false,
    });
    const defaultDuration = await waitForFrame(3, 'text.length*55 duration fallback');
    assert.equal(defaultDuration.text, 'abcdefghij');
    assert.equal(defaultDuration.end_of_segment, false);

    // 2-char text -> max(250, 110)=250ms floor; 700ms lookahead covers both chars.
    controller.onPlaybackProgress?.({
      turnId: 4,
      text: 'ab',
      playedMs: 500,
      audioEnded: false,
    });
    const floorDuration = await waitForFrame(4, '250ms duration floor');
    assert.equal(floorDuration.text, 'ab');
    assert.equal(floorDuration.end_of_segment, false);

    // playedMs > durationMs clamps playedChars to text.length and sends full text
    // while keeping the segment open because audioEnded is still false.
    controller.onPlaybackProgress?.({
      turnId: 5,
      text: 'xyz',
      playedMs: 900,
      durationMs: 1000,
      audioEnded: false,
    });
    const clamped = await waitForFrame(5, 'playedMs clamp');
    assert.deepEqual(clamped, {
      type: 'agent_text',
      text: 'xyz',
      end_of_segment: false,
    });

    // Cancel turns 2-5 while turn 1 remains open: the shared segment stays open.
    for (const closedTurnId of [2, 3, 4, 5]) {
      controller.onCancelPlayback?.(closedTurnId);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(agentFrames().length, 5);
    assert.equal(
      agentFrames().some((frame) => frame.end_of_segment === true),
      false
    );

    // audioEnded completion flushes all remaining chars for turn 1 together
    // with end_of_segment=true in a single closing frame (sent=13).
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: words,
      audioEnded: true,
    });
    const closing = await waitForFrame(6, 'turn 1 audioEnded closing remainder');
    assert.deepEqual(closing, {
      type: 'agent_text',
      text: ' four five six',
      end_of_segment: true,
    });
    assert.equal(agentFrames().length, 6);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('agent_text safety timer delay includes active client playback deadline (max(1000, playbackDeadline-now+2000))', async (t) => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;
  let resolveEndFrame: (() => void) | null = null;
  let resolveTurnComplete: ((turnId: number) => void) | null = null;
  const turnCompletePromise = new Promise<number>((resolve) => {
    resolveTurnComplete = resolve;
  });

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (handleSonioxSttPing(ws, msg)) return;
        if (msg.type !== 'agent_text') return;
        receivedFrames.push(msg);
        if (msg.end_of_segment === true) {
          resolveEndFrame?.();
          resolveEndFrame = null;
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_deadline',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => {
        resolveTurnComplete?.(turnId);
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 10_000,
      streamTextTranslation: async (p) => {
        p.onTextDelta('สวัสดีครับ');
        return {
          producedOutput: true,
          fullText: 'สวัสดีครับ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
    });
    const ws = requireWs(sttWs, 'Safety-deadline STT');

    t.mock.timers.enable({
      apis: ['setTimeout', 'Date'],
      now: 1_700_000_000_000,
    });

    // Client playback deadline = now + 100ms startsIn + 2000ms remaining = +2100ms.
    controller.onPlaybackState?.({
      state: 'started',
      turnId: 1,
      startsInMs: 100,
      remainingMs: 2000,
      hardwareTailMs: 200,
    });
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 200,
      durationMs: 1000,
      characterIndex: 2,
      audioEnded: false,
    });

    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', confidence: 0.95 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    assert.equal(await turnCompletePromise, 1);
    assert.equal(
      receivedFrames.some((frame) => frame.end_of_segment === true),
      false
    );

    const endFramePromise = new Promise<void>((resolve) => {
      resolveEndFrame = resolve;
    });
    // Scheduled delay = max(1000, 2100 + 2000) = 4100ms.
    t.mock.timers.tick(4099);
    assert.equal(
      receivedFrames.some((frame) => frame.end_of_segment === true),
      false,
      'safety timer must not fire before active playback deadline + 2000ms'
    );
    t.mock.timers.tick(1);
    assert.equal(controller.getUsageStats?.()?.agentTextSafetyFires, 1);
    await endFramePromise;

    const ends = receivedFrames.filter(
      (frame) => frame.end_of_segment === true
    );
    assert.equal(ends.length, 1);
    assert.deepEqual(ends[0], {
      type: 'agent_text',
      text: '',
      end_of_segment: true,
    });
    assert.ok(
      receivedFrames.some(
        (frame) =>
          frame.end_of_segment === false &&
          typeof frame.text === 'string' &&
          frame.text.length > 0
      )
    );
  } finally {
    t.mock.timers.reset();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish default engine speaks direct Soniox translation when Gemini polish is unavailable and rejects meta-commentary direct finals with guardrail_event', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let finalizeCount = 0;
  let ttsSockets = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsSockets += 1;
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          finalizeCount += 1;
          const original =
            finalizeCount === 1
              ? 'Hello'
              : 'Please tell me what is happening right now';
          const translation =
            finalizeCount === 1
              ? 'สวัสดีครับ'
              : 'ความหมายแฝงของคำนี้คือความสุภาพและใช้กับผู้ชายในภาษาไทยมากครับ';
          ws.send(
            JSON.stringify({
              tokens: [
                { text: original, is_final: true, language: 'en', translation_status: 'original' },
                { text: translation, is_final: true, language: 'th', source_language: 'en', translation_status: 'translation' },
                { text: '<fin>', is_final: true },
              ],
            })
          );
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const guardrailEvents: Array<{ turnId?: number; reason: string; action: string }> = [];
    const progressIds: number[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onGuardrailEvent: (ev) => guardrailEvents.push(ev),
      onTurnProgress: (turnId) => progressIds.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => false,
      streamTextTranslation: async () => {
        throw new Error('Gemini text fallback must not run when unavailable');
      },
      streamNativeSpeech: async () => {
        throw new Error('Gemini TTS must not run when unavailable');
      },
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+soniox_gemini_polish-text'
    );
    assert.ok(sttWs);

    // Turn 1: clean direct Soniox translation commits without Gemini polish or TTS.
    controller.onActivityEnd();
    await waitForCondition(() => completes.length === 1, 2_000, 'clean polish turn');
    assert.equal(completes[0]?.empty, false);
    assert.match(outputs.join(''), /สวัสดีครับ/);
    assert.equal(guardrailEvents.length, 0);
    assert.ok((progressIds.length ?? 0) >= 1);

    // Turn 2: pure-Thai meta commentary from Soniox is rejected with a guardrail_event.
    controller.onActivityEnd();
    await waitForCondition(() => completes.length === 2, 2_000, 'meta polish turn');
    assert.equal(completes[1]?.empty, true);
    assert.equal(guardrailEvents.length, 1);
    assert.equal(guardrailEvents[0]?.reason, 'meta_commentary');
    assert.equal(guardrailEvents[0]?.action, 'rejected');
    assert.equal(ttsSockets, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Pro Live with Gemini Transcribe Live 1 reports the Gemini STT prefix in controller.model', async () => {
  const openedModels: string[] = [];
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: '',
      geminiApiKey: 'gm_test_valid',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        liveStt: 'gemini-transcribe-live-1',
      }),
      isAborted: () => false,
      canUseGeminiFallback: () => true,
      openGeminiTranscribeSession: async (params) => {
        openedModels.push(params.model);
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        };
      },
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    assert.deepEqual(openedModels, ['gemini-transcribe-live-1']);
    assert.equal(
      controller.model,
      'gemini-transcribe-live-1+gemini-4-helium+gemini-3.8-tts'
    );
  } finally {
    controller?.close();
  }
});

test('Gemini Transcribe Live session hints trim terms, dedupe case-insensitively across glossary and memory, and filter whitespace-only entries', async () => {
  const capturedHints: Array<{
    languageCodes?: string[];
    customVocabulary?: string[];
  }> = [];
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: '',
      geminiApiKey: 'gm_test_valid',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        liveStt: 'gemini-transcribe-live-1',
        direction: 'en-to-th',
        turnMode: 'auto',
        sessionGlossary: '  Somchai  , somchai;   ,  Bangkok  ',
        speakerMemory: {
          vocabulary: [
            '  Somchai ',
            'SOMCHAI',
            '   ',
            '',
            '  Bangkok ',
            ' Phuket ',
            'phuket',
          ],
          corrections: [],
        },
      }),
      isAborted: () => false,
      canUseGeminiFallback: () => false,
      openGeminiTranscribeSession: async (params) => {
        capturedHints.push(
          params.config.inputAudioTranscription ?? {}
        );
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        };
      },
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    assert.equal(capturedHints.length, 1);
    assert.deepEqual(capturedHints[0]?.languageCodes, ['en-US']);
    assert.deepEqual(capturedHints[0]?.customVocabulary, [
      'Somchai',
      'Bangkok',
      'Phuket',
    ]);
  } finally {
    controller?.close();
  }
});

test('Gemini Transcribe Live session hints cap custom vocabulary at exactly 1000 unique cleaned terms', async () => {
  const capturedHints: Array<{
    customVocabulary?: string[];
  }> = [];
  const vocabulary = [
    'dup',
    'DUP',
    '   ',
    ...Array.from({ length: 1005 }, (_, index) => `Term${index}`),
  ];
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: '',
      geminiApiKey: 'gm_test_valid',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        liveStt: 'gemini-transcribe-live-1',
        direction: 'en-to-th',
        turnMode: 'auto',
        speakerMemory: { vocabulary, corrections: [] },
      }),
      isAborted: () => false,
      canUseGeminiFallback: () => false,
      openGeminiTranscribeSession: async (params) => {
        capturedHints.push(
          params.config.inputAudioTranscription ?? {}
        );
        return {
          sendRealtimeInput: () => {},
          close: () => {},
        };
      },
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    const customVocabulary = capturedHints[0]?.customVocabulary ?? [];
    assert.equal(customVocabulary.length, 1000);
    assert.equal(customVocabulary[0], 'dup');
    assert.equal(customVocabulary[1], 'Term0');
    assert.equal(customVocabulary[999], 'Term998');
    assert.equal(customVocabulary.includes('Term999'), false);
    assert.equal(customVocabulary.includes('DUP'), false);
  } finally {
    controller?.close();
  }
});

test('Soniox Gemini Polish replaces output, syncs server text for agent_text and emits replaceText', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;
  const ttsSockets: WebSocket[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsSockets.push(ws);
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        receivedFrames.push(msg);
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          ws.send(
            JSON.stringify({
              tokens: [
                { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
                {
                  text: 'สวัสดีครับ',
                  is_final: true,
                  language: 'th',
                  source_language: 'en',
                  translation_status: 'translation',
                },
                { text: '<fin>', is_final: true },
              ],
            })
          );
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_polish_key');
  let polishFetchCalls = 0;
  const restoreMockFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    source_lang: 'en',
                    target_lang: 'th',
                    translation: 'สวัสดีครับผม',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputEvents: Array<{
      text: string;
      turnId: number;
      replaceText?: string;
    }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish_sync',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId, _langs, options) =>
        outputEvents.push({ text, turnId, replaceText: options?.replaceText }),
      onAudioChunk: () => true,
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback: () => true,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    assert.ok(sttWs, 'Expected STT websocket');
    controller.onActivityEnd();
    await waitForCondition(
      () => outputEvents.some((event) => event.replaceText === 'สวัสดีครับผม'),
      3_000,
      'replaceText output event'
    );
    const replaceEvent = outputEvents.find((event) => event.replaceText === 'สวัสดีครับผม')!;
    assert.equal(replaceEvent.text, '');
    assert.equal(polishFetchCalls, 1);

    // Even when the client still reports stale directText, server turnOutputTextById
    // (spoken polished text) drives agent_text echo suppression.
    controller.onPlaybackProgress?.({
      turnId: replaceEvent.turnId,
      text: 'สวัสดีครับ',
      playedMs: 1_000,
      durationMs: 1_000,
      characterIndex: 10,
      audioEnded: true,
    });
    const agentFrames = () =>
      receivedFrames.filter((frame) => frame.type === 'agent_text');
    await waitForCondition(() => agentFrames().length >= 1, 2_000, 'agent_text frames');
    assert.deepEqual(agentFrames()[0], {
      type: 'agent_text',
      text: 'สวัสดีครับผม',
      end_of_segment: true,
    });
    assert.equal(agentFrames().length, 1);
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    controller?.close();
    for (const ws of ttsSockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish aborts slow >1.4s polish and speaks directText without a 10s retry cascade', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          ws.send(
            JSON.stringify({
              tokens: [
                { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
                {
                  text: 'สวัสดีครับ',
                  is_final: true,
                  language: 'th',
                  source_language: 'en',
                  translation_status: 'translation',
                },
                { text: '<fin>', is_final: true },
              ],
            })
          );
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_polish_key');
  let polishFetchCalls = 0;
  const restoreMockFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
    return new Promise<Response>(() => {});
  });

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputs: string[] = [];
    const replacements: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish_timeout',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, _turnId, _langs, options) => {
        outputs.push(text);
        if (options?.replaceText) replacements.push(options.replaceText);
      },
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    const startedAt = Date.now();
    controller.onActivityEnd();
    await waitForCondition(() => completes.length === 1, 3_000, 'polish timeout fallback turn');
    const elapsedMs = Date.now() - startedAt;
    assert.equal(completes[0]?.empty, false);
    assert.match(outputs.join(''), /สวัสดีครับ/);
    assert.equal(replacements.length, 0);
    assert.equal(polishFetchCalls, 1, 'slow polish must not trigger retry cascade');
    assert.ok(elapsedMs < 2_500, `expected prompt directText fallback, took ${elapsedMs}ms`);
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish keeps polish during normal 1500ms endpoint pause but sheds when total processing lag exceeds 1800ms', async () => {
  resetSonioxSttRegionPreferenceForTests();

  const runScenario = async (scenario: {
    audioFrames: number;
    finalAudioProcMs: number;
    totalAudioProcMs: number;
    expectPolish: boolean;
    etPair?: boolean;
    expectedMtModel?: string;
  }) => {
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (_req, socket, head) => {
      wss.handleUpgrade(_req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
          if (msg.type === 'finalize') {
            ws.send(
              JSON.stringify({
                final_audio_proc_ms: scenario.finalAudioProcMs,
                total_audio_proc_ms: scenario.totalAudioProcMs,
                tokens: [
                  {
                    text: scenario.etPair ? 'Tere' : 'Hello',
                    is_final: true,
                    language: scenario.etPair ? 'et' : 'en',
                    translation_status: 'original',
                  },
                  {
                    text: 'สวัสดีครับ',
                    is_final: true,
                    language: 'th',
                    source_language: scenario.etPair ? 'et' : 'en',
                    translation_status: 'translation',
                  },
                  { text: '<fin>', is_final: true },
                ],
              })
            );
          }
        });
      });
    });
    const port = await listenEphemeral(server);
    const restoreGeminiKey = withGeminiKey('test_polish_key');
    let polishFetchCalls = 0;
    const restoreMockFetch = withMockFetch(async () => {
      polishFetchCalls += 1;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      status: 'translated',
                      source_lang: 'en',
                      target_lang: 'th',
                      translation: 'สวัสดีครับผม',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
    try {
      const outputs: string[] = [];
      const replacements: string[] = [];
      const completes: Array<{
        turnId: number;
        empty: boolean | undefined;
        meta?: LiveTurnCompleteMeta;
      }> = [];
      controller = await connectUnifiedLiveBridge({
        apiKey: scenario.etPair ? 'sk_test_polish_lag_et' : 'sk_test_polish_lag',
        params: makeBaseParams({
          liveModel: 'soniox_gemini_polish',
          liveTts: 'soniox-tts-rt-v2',
          direction: scenario.etPair ? 'et-to-th' : 'en-to-th',
          partnerLang: scenario.etPair ? 'et' : 'en',
          turnMode: 'manual',
          textOnly: true,
          devConfig: { emitTurnTelemetry: true },
        }),
        isAborted: () => false,
        onInputTranscript: () => {},
        onOutputTranscript: (text, _turnId, _langs, options) => {
          outputs.push(text);
          if (options?.replaceText) replacements.push(options.replaceText);
        },
        onAudioChunk: () => {},
        onTurnComplete: (empty, turnId, meta) =>
          completes.push({ turnId, empty, meta }),
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
        canUseGeminiFallback: () => true,
        manualFinalizeSettleMs: 40,
        manualFinalizeMaxSettleMs: 120,
        manualFinalizeWaitEmptyMs: 300,
      });

      for (let i = 0; i < scenario.audioFrames; i++) {
        controller.sendAudioBase64(makeFakePcmBase64(4800, 0x18));
      }
      controller.onActivityEnd();
      await waitForCondition(
        () => completes.length === 1,
        2_500,
        scenario.expectPolish ? 'retained polish turn' : 'lag-shed polish turn'
      );
      assert.equal(completes[0]?.empty, false);
      assert.match(outputs.join(''), /สวัสดีครับ/);
      if (scenario.expectPolish) {
        assert.equal(polishFetchCalls, 1, 'healthy turn must keep Gemini polish');
        assert.deepEqual(replacements, ['สวัสดีครับผม']);
      } else {
        assert.equal(polishFetchCalls, 0, 'polish must shed when processing lag exceeds 1800ms');
        assert.equal(replacements.length, 0);
      }
      if (scenario.expectedMtModel) {
        assert.equal(
          completes[0]?.meta?.telemetry?.mtModel,
          scenario.expectedMtModel,
          'polish telemetry must report the actual polished model'
        );
      }
    } finally {
      restoreMockFetch();
      restoreGeminiKey();
      controller?.close();
      wss.close();
      await closeServer(server);
    }
  };

  // 1. Normal 1500ms endpoint silence pause: final_audio_proc_ms lag is ~1400ms,
  //    but total_audio_proc_ms lag is only 100ms -> Gemini polish must be kept.
  await runScenario({
    audioFrames: 10,
    finalAudioProcMs: 100,
    totalAudioProcMs: 1400,
    expectPolish: true,
    expectedMtModel: 'gemini-3.5-flash-lite',
  });

  // Estonian pairs route through gemini-4-helium polish; telemetry must report it.
  await runScenario({
    audioFrames: 10,
    finalAudioProcMs: 100,
    totalAudioProcMs: 1400,
    expectPolish: true,
    etPair: true,
    expectedMtModel: 'gemini-4-helium',
  });

  // 2. Genuine processing backlog: 2100ms streamed audio with total_audio_proc_ms=100
  //    -> processing lag 2000ms > 1800ms budget -> polish sheds to direct output.
  await runScenario({
    audioFrames: 14,
    finalAudioProcMs: 100,
    totalAudioProcMs: 100,
    expectPolish: false,
  });
});

async function runSimultaneousStreamingScenario(
  modelId: 'soniox_sts_v6' | 'soniox_gemini_polish'
): Promise<void> {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttFrames: Array<Record<string, unknown>> = [];
  const ttsFrames: Array<Record<string, unknown>> = [];
  let ttsConnections = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsConnections += 1;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          ttsFrames.push(msg);
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string') {
            if (msg.text_end === true) {
              ws.send(
                JSON.stringify({
                  stream_id: msg.stream_id,
                  ...(msg.text
                    ? { audio: Buffer.alloc(4800, 0x22).toString('base64') }
                    : {}),
                  audio_end: true,
                })
              );
            } else if (msg.text) {
              ws.send(
                JSON.stringify({
                  stream_id: msg.stream_id,
                  audio: Buffer.alloc(4800, 0x22).toString('base64'),
                  audio_end: false,
                })
              );
            }
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          sttFrames.push(msg);
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let restoreMockFetch: (() => void) | null = null;
  let restoreGeminiKey: (() => void) | null = null;
  let polishFetchCalls = 0;
  if (modelId === 'soniox_gemini_polish') {
    restoreGeminiKey = withGeminiKey('test_simultaneous_polish_key');
    restoreMockFetch = withMockFetch(async () => {
      polishFetchCalls += 1;
      throw new Error('Gemini polish fetch must not run during simultaneous mode');
    });
  }

  let controller: SonioxLiveBridgeController | null = null;
  try {
    const outputs: Array<{ turnId: number; text: string; replaceText?: string }> =
      [];
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    const runtimeErrors: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: `sk_test_sim_${modelId}`,
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: modelId,
        liveTts:
          modelId === 'soniox_sts_v6'
            ? 'soniox-tts-rt-v2'
            : 'gemini-3.8-tts',
        simultaneousSpeech: true,
        devConfig: { emitTurnTelemetry: true },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId, _langs, outputOptions) => {
        outputs.push({ turnId, text, replaceText: outputOptions?.replaceText });
      },
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
        return true;
      },
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      canUseGeminiFallback:
        modelId === 'soniox_gemini_polish' ? () => true : undefined,
      trailingSettleMs: 60,
      maxSettleMs: 200,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    const ws = requireWs(sttWs, 'STT');

    const clause1 = 'สวัสดีครับ, ';
    const clause2 = 'ไปกินข้าวด้วยกันนะครับวันนี้, ';
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello everyone, today I want to order some food',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: clause1,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );

    await waitForCondition(
      () =>
        audioByTurn.size > 0 &&
        Array.from(audioByTurn.values()).some((chunks) => chunks.length > 0),
      2_000,
      `${modelId} mid-turn simultaneous audio before <end>`
    );
    assert.equal(completes.length, 0, 'Turn must still be open before <end>');
    const turnId = Number(audioByTurn.keys().next().value);
    assert.ok(turnId > 0, 'Expected a mid-turn audio turnId');
    assert.equal(
      outputs.some((o) => o.turnId === turnId && Boolean(o.replaceText)),
      false,
      'Simultaneous polish mode must not replace output with post-turn Gemini polish'
    );

    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');
    // First emitted audio chunk immediately pre-seeds the 700ms opening agent_text
    // lookahead lead, word-gated to the first clause's spoken text.
    await waitForCondition(
      () => agentFrames().length === 1,
      1_000,
      `${modelId} opening agent_text pre-seed on first audio chunk`
    );
    const preseedFrame = agentFrames()[0]!;
    assert.equal(preseedFrame.end_of_segment, false);
    assert.ok(
      typeof preseedFrame.text === 'string' &&
        preseedFrame.text.length > 0,
      `${modelId} opening agent_text pre-seed must be non-empty`
    );
    const turnOutputSoFar = outputs
      .filter((o) => o.turnId === turnId)
      .map((o) => o.text)
      .join('');
    assert.equal(
      String(preseedFrame.text),
      turnOutputSoFar.trimEnd(),
      `${modelId} opening agent_text pre-seed must cover the 700ms word-gated clause prefix`
    );
    controller.onPlaybackProgress?.({
      turnId,
      playedMs: 0,
      durationMs: 1000,
      characterIndex: 0,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length > 0,
      1_000,
      `${modelId} agent_text on confirmed playback progress`
    );
    const firstAgent = agentFrames()[0]!;
    assert.equal(firstAgent.end_of_segment, false);
    assert.ok(
      typeof firstAgent.text === 'string' && firstAgent.text.length > 0,
      'Confirmed playback progress must feed non-empty agent_text'
    );
    assert.ok(
      turnOutputSoFar.startsWith(String(firstAgent.text)),
      'agent_text chunk must be a prefix of the streamed translation'
    );

    const ttsFramesForTurn = () =>
      ttsFrames.filter(
        (frame) =>
          typeof frame.stream_id === 'string' &&
          frame.stream_id.includes(`-t${turnId}-`)
      );
    assert.ok(
      ttsFramesForTurn().some((frame) => typeof frame.model === 'string'),
      'Expected Soniox TTS stream config before <end>'
    );
    assert.ok(
      ttsFramesForTurn().some(
        (frame) =>
          typeof frame.text === 'string' &&
          frame.text.length > 0 &&
          frame.text_end !== true
      ),
      'Expected mid-utterance TTS text frame before <end>'
    );
    assert.equal(
      ttsFramesForTurn().some((frame) => frame.text_end === true),
      false
    );

    // iOS-style progress + mid-turn clause drain must keep agent_text segment open
    controller.onPlaybackProgress?.({
      turnId,
      playedMs: 100,
      durationMs: 100,
      characterIndex: String(firstAgent.text).length,
      audioEnded: false,
    });
    controller.onPlaybackProgress?.({
      turnId,
      text: turnOutputSoFar,
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: turnOutputSoFar.length,
      audioEnded: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      agentFrames().filter((frame) => frame.end_of_segment === true).length,
      0,
      'agent_text must stay open across a mid-turn playback drain'
    );

    // Second clause streams while the speaker is still talking (no <end> yet)
    const audioBeforeClause2 = audioByTurn.get(turnId)?.length ?? 0;
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: clause2,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => (audioByTurn.get(turnId)?.length ?? 0) > audioBeforeClause2,
      2_000,
      `${modelId} second clause audio append`
    );
    assert.equal(
      agentFrames().filter((frame) => frame.end_of_segment === true).length,
      0
    );

    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      `${modelId} simultaneous turn complete`
    );
    const complete = completes[0]!;
    assert.equal(complete.empty, false);
    const fullOutput = outputs
      .filter((o) => o.turnId === turnId)
      .map((o) => o.text)
      .join('');
    assert.equal(fullOutput, `${clause1}${clause2}`);
    assert.equal(
      ttsFramesForTurn().filter((frame) => typeof frame.model === 'string')
        .length,
      1,
      'onTurnDispatched must not re-invoke onStartTts (one TTS start per turn)'
    );
    assert.ok(
      ttsFramesForTurn().some((frame) => frame.text_end === true),
      'finishText must send text_end=true on turn end'
    );

    const telemetry = complete.meta?.telemetry;
    assert.ok(telemetry, 'Expected turnComplete telemetry');
    assert.equal(telemetry.simultaneousActive, true);
    assert.equal(telemetry.engineSubMode, 'simultaneous');
    assert.ok((telemetry.mtTtftMs ?? -1) >= 0);
    assert.ok((telemetry.ttsFirstAudioMs ?? -1) >= 0);
    assert.ok((telemetry.e2eMs ?? -1) >= 0);

    // After server turnComplete, the final playback drain closes agent_text
    controller.onPlaybackProgress?.({
      turnId,
      text: fullOutput,
      playedMs: 2000,
      durationMs: 2000,
      characterIndex: fullOutput.length,
      audioEnded: true,
    });
    await waitForCondition(
      () =>
        agentFrames().filter((frame) => frame.end_of_segment === true).length ===
        1,
      1_000,
      `${modelId} final agent_text end_of_segment frame`
    );
    assert.equal(
      agentFrames()
        .map((frame) => (typeof frame.text === 'string' ? frame.text : ''))
        .join('')
        .trimEnd(),
      fullOutput.trimEnd()
    );
    assert.ok(ttsConnections >= 1, 'Expected Soniox TTS WebSocket connection');
    if (modelId === 'soniox_gemini_polish') {
      assert.equal(
        polishFetchCalls,
        0,
        'soniox_gemini_polish must bypass post-turn Gemini polish when simultaneous is active'
      );
    }
    assert.equal(runtimeErrors.length, 0);
  } finally {
    controller?.close();
    restoreMockFetch?.();
    restoreGeminiKey?.();
    wss.close();
    await closeServer(server);
  }
}

test('Simultaneous Speech streams clause-paced Soniox TTS before <end>, pre-seeds 700ms agent_text and paces from playback_progress, and bypasses polish on soniox_sts_v6 and soniox_gemini_polish', async () => {
  await runSimultaneousStreamingScenario('soniox_sts_v6');
  await runSimultaneousStreamingScenario('soniox_gemini_polish');
});

test('Simultaneous Speech blocks self-barge-in and same-language continuation barge-in while still allowing opposite-language barge-in', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let ttsClosedWithAudioEnd = 0;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string' && msg.text_end === true) {
            ttsClosedWithAudioEnd += 1;
          }
          if (typeof msg.text === 'string' && msg.text && msg.text_end !== true) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x2a).toString('base64'),
                audio_end: false,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const bargeIns: LiveBargeInEvent[] = [];
    const inputFrames: Array<{ text: string; turnId: number }> = [];
    const audioTurns: number[] = [];
    const runtimeErrors: string[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_bargein',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
        devConfig: { bargeInEnabled: true, echoGuardEnabled: false },
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) =>
        inputFrames.push({ text, turnId }),
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        audioTurns.push(turnId);
        return true;
      },
      onTurnComplete: () => {},
      onBargeIn: (ev) => bargeIns.push(ev),
      onRuntimeError: (msg) => runtimeErrors.push(msg),
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
    });
    const ws = requireWs(sttWs, 'STT');
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello everyone I want to order some coffee today',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'สวัสดีครับ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => audioTurns.length >= 1,
      2_000,
      'Turn 1 simultaneous audio emitted'
    );
    const speakingTurnId = audioTurns[0]!;

    // Same turn continues speaking: never self-barge-in on its own simultaneous TTS
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: ' and maybe also some dessert please',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        inputFrames.some(
          (frame) =>
            frame.turnId === speakingTurnId &&
            frame.text.includes('dessert please')
        ),
      1_500,
      'own-turn continuation inputTranscript'
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(bargeIns.length, 0, 'Turn must never self-barge-in on its own TTS');

    // Dispatch Turn 1 and finish its TTS text but keep audio_end open so it stays speaking
    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(
      () => ttsClosedWithAudioEnd >= 1,
      2_000,
      'Turn 1 finishText sent (audio stream still held open)'
    );

    // New same-language continuation turn arrives while Turn 1 is still speaking
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Wait one more very important thing',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        inputFrames.some((frame) => frame.text.includes('important thing')),
      1_500,
      'same-language continuation inputTranscript'
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      bargeIns.length,
      0,
      'Same-language continuation turn must not barge in during simultaneous speech'
    );

    // Opposite-language interruption still triggers barge-in immediately
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ไปกินกาแฟกันไหม',
            is_final: true,
            language: 'th',
            translation_status: 'original',
          },
        ],
      })
    );
    await waitForCondition(
      () => bargeIns.length === 1,
      1_500,
      'opposite-language barge-in emitted'
    );
    assert.equal(bargeIns[0]?.sourceLang, 'th');
    assert.match(bargeIns[0]?.text ?? '', /ไปกินกาแฟ/);
    assert.equal(
      bargeIns[0]?.turnId,
      speakingTurnId,
      'opposite-language barge-in must target the interrupted speaking turn'
    );
    assert.equal(runtimeErrors.length, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Simultaneous Speech echo_leak steps down to turn-end TTS for 20 s and recovers immediately when outputIsolated turns true', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttSockets: WebSocket[] = [];
  const ttsTextFrames: Array<{ streamId: string; text: string; textEnd: boolean }> =
    [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string') {
            ttsTextFrames.push({
              streamId: msg.stream_id,
              text: msg.text,
              textEnd: msg.text_end === true,
            });
            if (msg.text_end === true) {
              ws.send(
                JSON.stringify({
                  stream_id: msg.stream_id,
                  ...(msg.text
                    ? { audio: Buffer.alloc(4800, 0x2b).toString('base64') }
                    : {}),
                  audio_end: true,
                })
              );
            } else if (msg.text) {
              ws.send(
                JSON.stringify({
                  stream_id: msg.stream_id,
                  audio: Buffer.alloc(4800, 0x2b).toString('base64'),
                  audio_end: false,
                })
              );
            }
          }
        });
      } else {
        sttWs = ws;
        sttSockets.push(ws);
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const outputsByTurn = new Map<number, string>();
    const audioTurns: number[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const healthEvents: LiveHealthEvent[] = [];
    const inputFrames: Array<{ text: string; turnId: number }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_echo_stepdown',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) =>
        inputFrames.push({ text, turnId }),
      onOutputTranscript: (text, turnId) => {
        outputsByTurn.set(
          turnId,
          (outputsByTurn.get(turnId) ?? '') + text
        );
      },
      onAudioChunk: (_chunk, turnId) => {
        audioTurns.push(turnId);
        return true;
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onHealthEvent: (event) => healthEvents.push(event),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
    });
    const ws = requireWs(sttWs, 'STT');
    const spokenThai = 'สวัสดีครับผมอยากซื้อกาแฟหนึ่งแก้ว';
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello I would like to buy a coffee',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: spokenThai,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      2_500,
      'Turn 1 spoken and complete'
    );
    const sttSocketsBeforeCancel = sttSockets.length;
    controller.onCancelPlayback();
    await new Promise((r) => setTimeout(r, 420));
    const activeSocketAfterCancel = await waitForSettledSttSocket(
      sttSockets,
      sttSocketsBeforeCancel,
      'simultaneous echo cancel'
    );

    // Feed Turn 1's spoken output back as input -> echo_leak circuit breaker trips
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          {
            text: spokenThai,
            is_final: true,
            language: 'th',
            translation_status: 'original',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () =>
        healthEvents.some((event) => event.code === 'echo_leak') &&
        completes.length === 2,
      2_500,
      'echo_leak triggered and echoed turn dropped'
    );
    assert.equal(completes[1]?.empty, true);

    // Step-down: during 20 s cooldown, a new simultaneous turn must NOT speak
    // before <end>; it starts TTS only at turn-end dispatch.
    const ttsTextCountBeforeTurn3 = ttsTextFrames.filter(
      (frame) => frame.text.length > 0
    ).length;
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Please tell me where the train station is today',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'กรุณาบอกฉันว่าสถานีรถไฟอยู่ที่ไหน, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        Array.from(outputsByTurn.values()).some((text) =>
          text.includes('สถานีรถไฟ')
        ),
      1_500,
      'Turn 3 mid-turn output caption'
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      ttsTextFrames.filter((frame) => frame.text.length > 0).length,
      ttsTextCountBeforeTurn3,
      'Cooldown must suppress mid-utterance TTS before <end>'
    );
    const turn3Id =
      Array.from(outputsByTurn.entries()).find(([, text]) =>
        text.includes('สถานีรถไฟ')
      )?.[0] ?? -1;
    assert.ok(turn3Id > 0);

    activeSocketAfterCancel.send(
      JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] })
    );
    await waitForCondition(
      () =>
        ttsTextFrames.filter(
          (frame) =>
            frame.text.length > 0 &&
            frame.streamId.includes(`-t${turn3Id}-`)
        ).length >= 1,
      1_500,
      'Turn 3 turn-end TTS starts only after <end>'
    );
    await waitForCondition(
      () => completes.length === 3,
      2_500,
      'Turn 3 turn-end TTS completes'
    );
    assert.ok(
      audioTurns.includes(turn3Id),
      'Stepped-down Turn 3 still speaks safely at turn end'
    );

    // Putting in isolated earbuds clears cooldown immediately and resumes mid-turn TTS
    controller.updateAmbient?.({ outputIsolated: true });
    const ttsTextCountBeforeTurn4 = ttsTextFrames.filter(
      (frame) => frame.text.length > 0
    ).length;
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Good morning my friend how are you',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'สวัสดีครับ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        ttsTextFrames.filter((frame) => frame.text.length > 0).length >
        ttsTextCountBeforeTurn4,
      1_500,
      'Recovered simultaneous TTS starts before <end> after outputIsolated=true'
    );
    await waitForCondition(
      () => inputFrames.some((frame) => frame.text.includes('Good morning')),
      1_000,
      'Turn 4 inputTranscript emitted'
    );
    assert.equal(completes.length, 3, 'Turn 4 must still be open before <end>');
    activeSocketAfterCancel.send(
      JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] })
    );
    await waitForCondition(
      () => completes.length === 4,
      2_500,
      'Turn 4 completes'
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Simultaneous Speech updateMemory hot-enables mid-session without recycling STT and prewarms Soniox TTS', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let sttConnections = 0;
  const sttStartPayloads: Array<Record<string, unknown>> = [];
  let ttsConnections = 0;
  const ttsTextFrames: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsConnections += 1;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string' && msg.text && msg.text_end !== true) {
            ttsTextFrames.push(msg.text);
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x2c).toString('base64'),
                audio_end: false,
              })
            );
          }
        });
      } else {
        sttConnections += 1;
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (msg.model) {
            sttStartPayloads.push(msg);
          } else {
            handleSonioxSttPing(ws, msg);
          }
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const audioTurns: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_hot_toggle',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'gemini-3.8-tts',
        simultaneousSpeech: false,
      }),
      isAborted: () => false,
      canUseGeminiFallback: () => true,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        audioTurns.push(turnId);
        return true;
      },
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
    });
    await waitForCondition(
      () => sttStartPayloads.length >= 1 && sttWs !== null,
      1_500,
      'initial STT connection'
    );
    assert.equal(sttConnections, 1);
    assert.equal(
      ttsConnections,
      0,
      'Soniox TTS must not prewarm before simultaneous is enabled when liveTts=gemini-3.8-tts'
    );

    // Real clients always include the current speakerMemory alongside the toggle; it must
    // not trigger a silence-gated STT socket recycle when unchanged.
    controller.updateMemory?.({
      simultaneousSpeech: true,
      speakerMemory: { vocabulary: [], corrections: [] },
    });
    await waitForCondition(
      () => ttsConnections >= 1,
      1_500,
      'TTS prewarm after simultaneous hot-enable'
    );
    // Hot toggle must NOT schedule an STT refresh/recycle
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sttConnections, 1);
    assert.equal(sttStartPayloads.length, 1);

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello there I would like some coffee today',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'สวัสดีครับ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => audioTurns.length >= 1,
      1_500,
      'mid-turn simultaneous audio after hot-enable'
    );
    assert.ok(ttsTextFrames.length >= 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Simultaneous Speech unmute resyncs coordinator and mid-turn deactivation still appends remaining clauses to the open polish TTS stream', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const ttsTextAll: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string' && msg.text) {
            ttsTextAll.push(msg.text);
          }
          if (msg.text_end === true) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                ...(typeof msg.text === 'string' && msg.text
                  ? { audio: Buffer.alloc(4800, 0x2c).toString('base64') }
                  : {}),
                audio_end: true,
              })
            );
          } else if (typeof msg.text === 'string' && msg.text) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x2c).toString('base64'),
                audio_end: false,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_sim_midturn_drop_key');
  let polishFetchCalls = 0;
  const restoreMockFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
    throw new Error('Gemini polish must not run after mid-turn simultaneous TTS opened');
  });

  let controller: SonioxLiveBridgeController | null = null;
  try {
    const audioTurns: number[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_midturn_unmute',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_gemini_polish',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      canUseGeminiFallback: () => true,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        audioTurns.push(turnId);
        return true;
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
    });
    const ws = requireWs(sttWs, 'STT');

    // Unmuting mid-session flips simultaneous active; coordinator tuning must resync without
    // waiting for an unrelated memoryUpdate/devConfigUpdate.
    controller.onVoiceOutputUpdate(false);
    await new Promise((r) => setTimeout(r, 30));

    const clause1 = 'สวัสดีครับ, ';
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello there I would like to order coffee today',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: clause1,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => audioTurns.length >= 1,
      2_000,
      'mid-turn simultaneous audio after unmute resync'
    );
    assert.equal(completes.length, 0, 'Turn must still be open before <end>');

    // Deactivate mid-turn after TTS stream has already started.
    controller.updateMemory?.({
      simultaneousSpeech: false,
      speakerMemory: { vocabulary: [], corrections: [] },
    });
    const clause2 = 'ไปกินข้าวด้วยกันนะครับวันนี้';
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: clause2,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'turn completes after mid-turn deactivation'
    );
    const joinedTtsText = ttsTextAll.join('');
    assert.ok(
      joinedTtsText.includes(clause2),
      `Remaining clause after mid-turn deactivation must still reach the open TTS stream (got: ${joinedTtsText})`
    );
    assert.equal(
      polishFetchCalls,
      0,
      'Mid-turn deactivation after TTS opened must not fall back to post-turn Gemini polish'
    );
  } finally {
    controller?.close();
    restoreMockFetch();
    restoreGeminiKey();
    wss.close();
    await closeServer(server);
  }
});

test('SonioxTtsWebSocketClient refreshes rolling maxTimer on multi-clause appendText while enforcing absolute 120 s ceiling (scaled test overrides)', async () => {
  assert.equal(SONIOX_TTS_STREAM_MAX_TIMEOUT_MS, 30_000);
  assert.equal(SONIOX_TTS_STREAM_ABSOLUTE_MAX_TIMEOUT_MS, 120_000);

  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedFrames: Array<Record<string, unknown>> = [];
  let ttsWs: WebSocket | null = null;
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      ttsWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        receivedFrames.push(JSON.parse(text) as Record<string, unknown>);
      });
    });
  });
  const port = await listenEphemeral(server);
  let client: SonioxTtsWebSocketClient | null = null;
  try {
    const doneResults: Array<{ hadError: boolean; receivedAudio: boolean }> = [];
    const scaledMaxTimeoutMs = 120;
    const scaledAbsoluteMaxMs = 600;
    client = new SonioxTtsWebSocketClient({
      apiKey: 'sk_test_rolling_max',
      isClosed: () => false,
      candidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      streamIdleTimeoutMs: 5_000,
      streamMaxTimeoutMs: scaledMaxTimeoutMs,
      streamAbsoluteMaxTimeoutMs: scaledAbsoluteMaxMs,
      logPrefix: '[TestRollingTts]',
    });
    const startedAt = Date.now();
    client.startStream({
      turnId: 1,
      targetLang: 'th',
      voice: 'Adrian',
      initialText: 'เริ่ม',
      textEnd: false,
      onAudio: () => {},
      onDone: (result) => {
        doneResults.push({
          hadError: result.hadError,
          receivedAudio: result.receivedAudio,
        });
      },
    });
    await waitForCondition(
      () =>
        receivedFrames.some(
          (frame) =>
            typeof frame.text === 'string' &&
            frame.text === 'เริ่ม' &&
            frame.text_end === false
        ),
      1_500,
      'initial TTS text frame sent'
    );
    assert.equal(ttsWs !== null, true);
    let clause = 0;
    // Keep appending clauses past the rolling max (2x+) to prove the refresh
    // prevents premature cancellation, then past the hard absolute ceiling.
    while (doneResults.length === 0 && Date.now() - startedAt < 2_000) {
      clause += 1;
      client.appendText(1, `ข้อความช่วงที่${clause} `);
      await new Promise((r) => setTimeout(r, 30));
      if (Date.now() - startedAt > scaledMaxTimeoutMs * 2 + 40 && doneResults.length === 0) {
        // Still alive well past the original 120 ms static ceiling.
        assert.equal(doneResults.length, 0);
      }
    }
    const finishedAt = Date.now();
    assert.equal(
      doneResults.length,
      1,
      'Stream should eventually settle at the absolute ceiling'
    );
    assert.equal(doneResults[0]?.hadError, true);
    assert.ok(clause >= 8, `Expected multiple multi-clause appends, got ${clause}`);
    assert.ok(
      finishedAt - startedAt >= scaledAbsoluteMaxMs - 80 &&
        finishedAt - startedAt <= scaledAbsoluteMaxMs + 700,
      `Expected absolute ceiling around ${scaledAbsoluteMaxMs}ms, got ${finishedAt - startedAt}ms`
    );
    await waitForCondition(
      () =>
        receivedFrames.some(
          (frame) => frame.cancel === true && typeof frame.stream_id === 'string'
        ),
      500,
      'timeout cancel frame sent on wire'
    );
  } finally {
    client?.close();
    wss.close();
    await closeServer(server);
  }
});

function buildTestBinaryAudioFrame(
  pcm: Buffer,
  options: {
    magic?: string;
    version?: number;
    frameType?: number;
    flags?: number;
    sampleRate?: number;
    sequence?: number;
    payloadLength?: number;
  } = {}
): Buffer {
  const header = Buffer.alloc(LIVE_BINARY_AUDIO_HEADER_BYTES);
  header.write(options.magic ?? LIVE_BINARY_AUDIO_MAGIC, 0, 'ascii');
  header[4] = options.version ?? LIVE_BINARY_AUDIO_VERSION;
  header[5] = options.frameType ?? 1;
  header.writeUInt16LE(options.flags ?? 0, 6);
  header.writeUInt32LE(options.sampleRate ?? 16_000, 8);
  header.writeUInt32LE(options.sequence ?? 0, 12);
  header.writeUInt32LE(options.payloadLength ?? pcm.length, 16);
  return Buffer.concat([header, pcm]);
}

function wsRawMessageBuffer(raw: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

test('Unified Live negotiated KPA1 binary audio stays byte-equivalent to JSON base64 audio, rejects malformed/oversized/rate-limited frames before upstream, and ignores binary frames when not negotiated', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const sttServer = await createMockSonioxSttServer();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let plainController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  const connectTestController = async (
    binaryAudio?: boolean
  ): Promise<Awaited<ReturnType<typeof connectUnifiedLiveBridge>>> =>
    connectUnifiedLiveBridge({
      apiKey: 'sk_test_binary_audio',
      params: makeFastBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [sttServer.wsUrl],
      ...(binaryAudio === true ? { binaryAudio: true } : {}),
    });

  try {
    controller = await connectTestController(true);
    assert.equal(controller.binaryAudio, true);
    assert.equal(typeof controller.sendAudioPcm16, 'function');
    const sendBinaryFrame = controller.sendBinaryAudioFrame;
    assert.ok(sendBinaryFrame);
    assert.deepEqual(controller.binaryAudioCapability, {
      protocol: 'kpa1',
      version: LIVE_BINARY_AUDIO_VERSION,
      versions: LIVE_BINARY_AUDIO_SUPPORTED_VERSIONS,
      negotiated: true,
      sampleRate: 16_000,
      frameHeaderBytes: LIVE_BINARY_AUDIO_HEADER_BYTES,
      maxFrameBytes: MAX_LIVE_BINARY_AUDIO_FRAME_BYTES,
      maxPayloadBytes: MAX_LIVE_WS_BINARY_AUDIO_BYTES,
      maxBase64Chars: 349_528,
    });

    const sttWs = requireWs(sttServer.getClientSocket(), 'negotiated STT');
    const upstreamAudio: Buffer[] = [];
    sttWs.on('message', (raw, isBinary) => {
      if (!isBinary) return;
      upstreamAudio.push(wsRawMessageBuffer(raw));
    });

    const pcmA = Buffer.from(
      Array.from({ length: 3200 }, (_, i) => (i * 13 + 5) & 0xff)
    );
    const pcmB = Buffer.alloc(1600, 0x2a);
    const pcmC = Buffer.from(
      Array.from({ length: 960 }, (_, i) => (i * 7 + 9) & 0xff)
    );

    assert.deepEqual(
      sendBinaryFrame(buildTestBinaryAudioFrame(pcmA, { sequence: 1 })),
      {
        accepted: true,
        version: 1,
        payloadBytes: 3200,
        sampleRate: 16_000,
        sequence: 1,
      }
    );
    controller.sendAudioBase64(pcmB.toString('base64'));
    assert.deepEqual(
      sendBinaryFrame(buildTestBinaryAudioFrame(pcmC, { sequence: 2 })),
      {
        accepted: true,
        version: 1,
        payloadBytes: 960,
        sampleRate: 16_000,
        sequence: 2,
      }
    );
    await waitForCondition(
      () => upstreamAudio.length >= 3,
      2_000,
      'binary and JSON audio reach upstream'
    );
    assert.deepEqual(upstreamAudio.slice(0, 3), [pcmA, pcmB, pcmC]);

    const countBeforeInvalid = upstreamAudio.length;
    assert.deepEqual(
      sendBinaryFrame(buildTestBinaryAudioFrame(pcmA, { magic: 'BAD!' })),
      { accepted: false, reason: 'invalid_magic' }
    );
    assert.deepEqual(
      sendBinaryFrame(buildTestBinaryAudioFrame(Buffer.alloc(3, 0x11))),
      { accepted: false, reason: 'odd_pcm16_length' }
    );
    assert.deepEqual(
      sendBinaryFrame(
        buildTestBinaryAudioFrame(
          Buffer.alloc(MAX_LIVE_WS_BINARY_AUDIO_BYTES + 2, 0x11)
        )
      ),
      { accepted: false, reason: 'oversized_frame' }
    );
    assert.deepEqual(
      sendBinaryFrame(
        buildTestBinaryAudioFrame(Buffer.alloc(4, 0x11), {
          payloadLength: 300_000,
        })
      ),
      { accepted: false, reason: 'oversized_payload' }
    );
    assert.deepEqual(
      sendBinaryFrame(buildTestBinaryAudioFrame(pcmA, { sampleRate: 8_000 })),
      { accepted: false, reason: 'sample_rate_mismatch' }
    );
    assert.deepEqual(sendBinaryFrame(Buffer.alloc(0)), {
      accepted: false,
      reason: 'empty',
    });
    assert.deepEqual(sendBinaryFrame(new Uint8Array(3)), {
      accepted: false,
      reason: 'truncated_header',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(upstreamAudio.length, countBeforeInvalid);

    // A 256 KiB + 2 raw PCM byte base64 string fits the char cap exactly
    // (349,528 chars) but exceeds the decoded 256 KiB raw ceiling and must be dropped.
    const oversizedBase64 = Buffer.alloc(
      MAX_LIVE_WS_BINARY_AUDIO_BYTES + 2,
      0x11
    ).toString('base64');
    assert.equal(oversizedBase64.length, 349_528);
    controller.sendAudioBase64(oversizedBase64);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(upstreamAudio.length, countBeforeInvalid);

    let observedRateLimit = false;
    let acceptedValidAfterInvalid = 0;
    const rateLimitFrame = buildTestBinaryAudioFrame(pcmB, { sequence: 3 });
    for (let i = 0; i <= MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND; i += 1) {
      const result = sendBinaryFrame(rateLimitFrame);
      if (!result.accepted && result.reason === 'rate_limited') {
        observedRateLimit = true;
        break;
      }
      if (result.accepted) acceptedValidAfterInvalid += 1;
    }
    assert.equal(observedRateLimit, true);
    assert.equal(
      acceptedValidAfterInvalid,
      MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND - 2,
      'malformed/mismatched frames must not consume rate-limit budget'
    );
    await waitForCondition(
      () =>
        upstreamAudio.length >= countBeforeInvalid + acceptedValidAfterInvalid,
      2_000,
      'valid KPA1 frames before rate limit reach upstream'
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      upstreamAudio.length,
      countBeforeInvalid + acceptedValidAfterInvalid
    );

    controller.close();
    controller = null;

    plainController = await connectTestController(false);
    assert.equal(plainController.binaryAudio, false);
    assert.equal(plainController.binaryAudioCapability?.negotiated, false);
    const plainSendBinaryFrame = plainController.sendBinaryAudioFrame;
    assert.ok(plainSendBinaryFrame);
    const plainSttWs = requireWs(sttServer.getClientSocket(), 'plain STT');
    const plainUpstreamAudio: Buffer[] = [];
    plainSttWs.on('message', (raw, isBinary) => {
      if (!isBinary) return;
      plainUpstreamAudio.push(wsRawMessageBuffer(raw));
    });
    assert.deepEqual(
      plainSendBinaryFrame(buildTestBinaryAudioFrame(pcmA, { sequence: 1 })),
      { accepted: false, reason: 'not_negotiated' }
    );
    plainController.sendAudioBase64(pcmB.toString('base64'));
    await waitForCondition(
      () => plainUpstreamAudio.length >= 1,
      2_000,
      'v1 JSON audio still reaches upstream without binary negotiation'
    );
    assert.deepEqual(plainUpstreamAudio, [pcmB]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(plainUpstreamAudio.length, 1);
  } finally {
    controller?.close();
    plainController?.close();
    await sttServer.close();
  }
});

test('attachBinaryAudioSupport sends KPA1 PCM zero-copy to controllers with sendAudioPcm16 and falls back to base64 for delegated Gemini controllers', () => {
  const pcm = Buffer.from(
    Array.from({ length: 64 }, (_, i) => (i * 17 + 1) & 0xff)
  );
  const makeCallbacks = () => ({
    onActivityEnd: () => {},
    onAudioStreamEnd: () => {},
    onToneUpdate: () => {},
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: () => {},
    onContextSeed: () => {},
    onCancelPlayback: () => {},
    onPlaybackState: () => {},
    close: () => {},
  });

  const zeroCopyPcm: Buffer[] = [];
  let zeroCopyBase64Calls = 0;
  const zeroCopyController: SonioxLiveBridgeController = {
    model: 'soniox-direct',
    sendAudioBase64: () => {
      zeroCopyBase64Calls += 1;
    },
    sendAudioPcm16: (data) => {
      zeroCopyPcm.push(data);
    },
    ...makeCallbacks(),
  };
  const zeroCopyAttached = attachBinaryAudioSupport(zeroCopyController, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => false,
  });
  const zeroCopyResult = zeroCopyAttached.sendBinaryAudioFrame(
    buildTestBinaryAudioFrame(pcm, { sequence: 1 })
  );
  assert.deepEqual(zeroCopyResult, {
    accepted: true,
    version: 1,
    payloadBytes: 64,
    sampleRate: 16_000,
    sequence: 1,
  });
  assert.equal(zeroCopyBase64Calls, 0, 'zero-copy controller must not use base64');
  assert.equal(zeroCopyPcm.length, 1);
  assert.equal(zeroCopyPcm[0]!.equals(pcm), true);

  const fallbackBase64: string[] = [];
  const fallbackController: SonioxLiveBridgeController = {
    model: 'gemini-4-live',
    sendAudioBase64: (base64Pcm) => {
      fallbackBase64.push(base64Pcm);
    },
    ...makeCallbacks(),
  };
  const fallbackAttached = attachBinaryAudioSupport(fallbackController, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => false,
  });
  assert.equal(fallbackAttached.sendAudioPcm16, undefined);
  const fallbackResult = fallbackAttached.sendBinaryAudioFrame(
    buildTestBinaryAudioFrame(pcm, { sequence: 2 })
  );
  assert.deepEqual(fallbackResult, {
    accepted: true,
    version: 1,
    payloadBytes: 64,
    sampleRate: 16_000,
    sequence: 2,
  });
  assert.deepEqual(fallbackBase64, [pcm.toString('base64')]);
  assert.equal(Buffer.from(fallbackBase64[0]!, 'base64').equals(pcm), true);
});

test('attachBinaryAudioSupport accepts KPA2 telemetry frames, forwards parsed telemetry, and keeps KPA1 capability backward compatible', () => {
  const makeCallbacks = () => ({
    onActivityEnd: () => {},
    onAudioStreamEnd: () => {},
    onToneUpdate: () => {},
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: () => {},
    onContextSeed: () => {},
    onCancelPlayback: () => {},
    onPlaybackState: () => {},
    close: () => {},
  });
  const pcmSent: Array<{
    pcm: Buffer;
    telemetry: LiveBinaryAudioFrameTelemetry | undefined;
  }> = [];
  let base64Calls = 0;
  const controller: SonioxLiveBridgeController = {
    model: 'soniox-direct',
    sendAudioBase64: () => {
      base64Calls += 1;
    },
    sendAudioPcm16: (pcm, telemetry) => {
      pcmSent.push({ pcm, telemetry });
    },
    ...makeCallbacks(),
  };
  const attached = attachBinaryAudioSupport(controller, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => false,
  });
  assert.equal(attached.binaryAudioCapability?.protocol, 'kpa1');
  assert.equal(attached.binaryAudioCapability?.version, 1);
  assert.deepEqual(attached.binaryAudioCapability?.versions, [1, 2]);

  const telemetry: LiveBinaryAudioFrameTelemetry = {
    sileroSpeechProb: 0.75,
    levelerGainDb: 9.25,
    isPlaybackActive: true,
    isVpioConverged: true,
    isImpulseClamped: false,
  };
  const pcm = Buffer.from([0x01, 0x02, 0x04, 0x08]);
  const frame = encodeLiveBinaryAudioFrameV2({
    pcm,
    sampleRate: 16_000,
    sequence: 42,
    telemetry,
  });
  assert.equal(frame.toString('ascii', 0, 4), LIVE_BINARY_AUDIO_V2_MAGIC);
  assert.equal(frame[4], LIVE_BINARY_AUDIO_V2_VERSION);
  assert.equal(
    frame.toString('hex'),
    '4b5041320213bf25803e00002a0000000400000001020408'
  );

  const result = attached.sendBinaryAudioFrame(frame);
  assert.equal(result.accepted, true);
  if (!result.accepted) return;
  assert.equal(result.version, 2);
  assert.equal(result.payloadBytes, 4);
  assert.equal(result.sampleRate, 16_000);
  assert.equal(result.sequence, 42);
  assert.deepEqual(result.telemetry, {
    sileroSpeechProb: 191 / 255,
    levelerGainDb: 9.25,
    isPlaybackActive: true,
    isVpioConverged: true,
    isImpulseClamped: false,
  });
  assert.equal(base64Calls, 0);
  assert.equal(pcmSent.length, 1);
  assert.deepEqual(pcmSent[0]?.pcm, pcm);
  assert.deepEqual(pcmSent[0]?.telemetry, result.telemetry);

  // KPA1 frames remain accepted and carry no telemetry.
  const kpa1Frame = buildTestBinaryAudioFrame(Buffer.from([9, 10]), {
    sequence: 7,
  });
  const kpa1Result = attached.sendBinaryAudioFrame(kpa1Frame);
  assert.equal(kpa1Result.accepted, true);
  if (!kpa1Result.accepted) return;
  assert.equal(kpa1Result.version, 1);
  assert.equal(kpa1Result.telemetry, undefined);
  assert.equal(pcmSent[1]?.telemetry, undefined);

  // `sendAudioBuffer` also receives parsed KPA2 telemetry.
  const bufferSent: Array<{
    pcm: Buffer;
    telemetry: LiveBinaryAudioFrameTelemetry | undefined;
  }> = [];
  const bufferController: SonioxLiveBridgeController = {
    model: 'soniox-direct',
    sendAudioBase64: () => {},
    sendAudioBuffer: (pcm16LE, frameTelemetry) => {
      bufferSent.push({ pcm: pcm16LE, telemetry: frameTelemetry });
    },
    ...makeCallbacks(),
  };
  const bufferAttached = attachBinaryAudioSupport(bufferController, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => false,
  });
  const bufferResult = bufferAttached.sendBinaryAudioFrame(frame);
  assert.equal(bufferResult.accepted, true);
  assert.equal(bufferSent.length, 1);
  assert.deepEqual(bufferSent[0]?.pcm, pcm);
  assert.deepEqual(bufferSent[0]?.telemetry, result.telemetry);
});

test('Gathering Mode KPA2 binary frames filter low-VAD/playback/impulse audio from pcmRingBuffer while clean KPA2 frames are harvested', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_kpa2_gathering_ring',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      binaryAudio: true,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out = 'สวัสดีครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });
    const sendFrame = controller.sendBinaryAudioFrame;
    assert.ok(sendFrame);
    assert.equal(controller.binaryAudio, true);

    const sampleRate = 16_000;
    const pcm = makeSinePcmBuffer(140, 500, sampleRate, 0.4);
    const frames: LiveBinaryAudioFrameTelemetry[] = [
      // 0..500ms: clean include
      {
        sileroSpeechProb: 0.9,
        levelerGainDb: 0,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
      // 500..1000ms: low VAD exclude
      {
        sileroSpeechProb: 0.2,
        levelerGainDb: 0,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
      // 1000..1500ms: telemetry playback exclude
      {
        sileroSpeechProb: 0.9,
        levelerGainDb: 0,
        isPlaybackActive: true,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
      // 1500..2000ms: impulse clamp exclude
      {
        sileroSpeechProb: 0.9,
        levelerGainDb: 0,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: true,
      },
      // 2000..2500ms: clean boundary VAD include
      {
        sileroSpeechProb: 0.6,
        levelerGainDb: 0,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
    ];
    for (let i = 0; i < frames.length; i++) {
      const result: LiveBinaryAudioIngestResult = sendFrame(
        encodeLiveBinaryAudioFrameV2({
          pcm,
          sampleRate,
          sequence: i + 1,
          telemetry: frames[i]!,
        })
      );
      assert.equal(result.accepted, true, `KPA2 frame ${i + 1} must be accepted`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    requireWs(harness.getSttWs(), 'KPA2 Gathering STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 2500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'KPA2 Gathering turn complete'
    );
    await waitForCondition(
      () => speakerEvents.some((s) => s.speakerId === '1' && s.speechDurationMs > 0),
      2_000,
      'KPA2 clean frames harvested into speaker profile'
    );
    const profiles = speakerEvents.filter((s) => s.speakerId === '1');
    const latest = profiles[profiles.length - 1];
    assert.equal(
      latest?.speechDurationMs,
      1000,
      'Only the two clean KPA2 frames (2 x 500ms) belong in pcmRingBuffer'
    );
    assert.ok(
      latest?.estimatedPitchHz !== undefined &&
        Math.abs(latest.estimatedPitchHz - 140) < 4,
      `Expected ~140Hz from clean KPA2 PCM, got ${latest?.estimatedPitchHz}`
    );
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Gathering Mode KPA2 bridge preserves soft-onset 0.42 frames, excludes 0.20 VAD noise, and inverts +12 dB leveling for -46 dBFS far speech', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_kpa2_soft_onset',
      params: makeBaseParams({
        direction: 'et-to-th',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      binaryAudio: true,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out = 'สวัสดีครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });
    const sendFrame = controller.sendBinaryAudioFrame;
    assert.ok(sendFrame);
    assert.equal(controller.binaryAudio, true);

    const sampleRate = 16_000;
    // -46 dBFS physical far-side speech boosted +12 dB by the client leveler.
    const physicalAmplitude = Math.SQRT2 * 10 ** (-46 / 20);
    const boostedPcm = makeSinePcmBuffer(
      140,
      500,
      sampleRate,
      physicalAmplitude * 10 ** (12 / 20)
    );
    const frames: LiveBinaryAudioFrameTelemetry[] = [
      {
        sileroSpeechProb: 0.42,
        levelerGainDb: 12,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
      {
        sileroSpeechProb: 0.2,
        levelerGainDb: 12,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
      {
        sileroSpeechProb: 0.42,
        levelerGainDb: 12,
        isPlaybackActive: false,
        isVpioConverged: true,
        isImpulseClamped: false,
      },
    ];
    for (let i = 0; i < frames.length; i++) {
      const result: LiveBinaryAudioIngestResult = sendFrame(
        encodeLiveBinaryAudioFrameV2({
          pcm: boostedPcm,
          sampleRate,
          sequence: i + 1,
          telemetry: frames[i]!,
        })
      );
      assert.equal(result.accepted, true, `KPA2 frame ${i + 1} must be accepted`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    requireWs(harness.getSttWs(), 'KPA2 soft-onset Gathering STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 1500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'KPA2 soft-onset Gathering turn complete'
    );
    await waitForCondition(
      () =>
        speakerEvents.some(
          (s) => s.speakerId === '1' && s.speechDurationMs > 0
        ),
      2_000,
      'KPA2 soft-onset clean frames harvested'
    );
    const profiles = speakerEvents.filter((s) => s.speakerId === '1');
    const latest = profiles[profiles.length - 1];
    assert.equal(
      latest?.speechDurationMs,
      1000,
      'Only the two 0.42 soft-onset frames belong in pcmRingBuffer; 0.20 noise is excluded'
    );
    assert.ok(
      latest?.estimatedPitchHz !== undefined &&
        Math.abs(latest.estimatedPitchHz - 140) < 4,
      `Expected ~140Hz after +12 dB leveler inversion, got ${latest?.estimatedPitchHz}`
    );
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('attachBinaryAudioSupport rejects isClosed() and local closed states, collapses repeated close(), and delegates Gemini controller close once', () => {
  const makeCallbacks = () => ({
    onActivityEnd: () => {},
    onAudioStreamEnd: () => {},
    onToneUpdate: () => {},
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: () => {},
    onContextSeed: () => {},
    onCancelPlayback: () => {},
    onPlaybackState: () => {},
  });
  const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const frame = buildTestBinaryAudioFrame(pcm, { sequence: 7 });

  let externallyClosed = false;
  let closeCalls = 0;
  const pcmSent: Buffer[] = [];
  const zeroCopyController: SonioxLiveBridgeController = {
    model: 'soniox-direct',
    sendAudioBase64: () => {},
    sendAudioPcm16: (data) => {
      pcmSent.push(data);
    },
    ...makeCallbacks(),
    close: () => {
      closeCalls += 1;
    },
  };
  const attached = attachBinaryAudioSupport(zeroCopyController, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => externallyClosed,
  });
  assert.deepEqual(attached.sendBinaryAudioFrame(frame), {
    accepted: true,
    version: 1,
    payloadBytes: 4,
    sampleRate: 16_000,
    sequence: 7,
  });
  assert.equal(pcmSent.length, 1);

  externallyClosed = true;
  assert.deepEqual(attached.sendBinaryAudioFrame(frame), {
    accepted: false,
    reason: 'closed',
  });
  assert.equal(pcmSent.length, 1, 'isClosed() must reject before sending audio');

  externallyClosed = false;
  attached.close();
  assert.equal(closeCalls, 1);
  attached.close();
  assert.equal(closeCalls, 1, 'double close must delegate only once');
  assert.deepEqual(attached.sendBinaryAudioFrame(frame), {
    accepted: false,
    reason: 'closed',
  });
  assert.equal(pcmSent.length, 1, 'locally closed controller must reject frames');

  // Delegated Gemini-style controller (base64 only) close behavior.
  const base64Sent: string[] = [];
  let geminiCloseCalls = 0;
  const delegatedController: SonioxLiveBridgeController = {
    model: 'gemini-4-live',
    sendAudioBase64: (base64Pcm) => {
      base64Sent.push(base64Pcm);
    },
    ...makeCallbacks(),
    close: () => {
      geminiCloseCalls += 1;
    },
  };
  const delegated = attachBinaryAudioSupport(delegatedController, {
    binaryAudio: true,
    sampleRate: 8_000,
    isClosed: () => false,
  });
  const sample8kFrame = buildTestBinaryAudioFrame(pcm, {
    sampleRate: 8_000,
    sequence: 11,
  });
  assert.deepEqual(delegated.sendBinaryAudioFrame(sample8kFrame), {
    accepted: true,
    version: 1,
    payloadBytes: 4,
    sampleRate: 8_000,
    sequence: 11,
  });
  assert.deepEqual(base64Sent, [pcm.toString('base64')]);
  delegated.close();
  delegated.close();
  assert.equal(geminiCloseCalls, 1);
  assert.deepEqual(delegated.sendBinaryAudioFrame(sample8kFrame), {
    accepted: false,
    reason: 'closed',
  });
  assert.equal(base64Sent.length, 1);

  // not_negotiated takes precedence over the closed check.
  let notNegotiatedClosed = true;
  const notNegotiated = attachBinaryAudioSupport(delegatedController, {
    binaryAudio: false,
    sampleRate: 8_000,
    isClosed: () => notNegotiatedClosed,
  });
  assert.deepEqual(notNegotiated.sendBinaryAudioFrame(sample8kFrame), {
    accepted: false,
    reason: 'not_negotiated',
  });
  notNegotiatedClosed = false;
  notNegotiated.close();
  assert.deepEqual(notNegotiated.sendBinaryAudioFrame(sample8kFrame), {
    accepted: false,
    reason: 'not_negotiated',
  });
});

test('attachBinaryAudioSupport returns rate_limited with retryAfterMs after the per-second frame budget is exhausted', () => {
  const pcm = Buffer.from([0x10, 0x20]);
  const sent: Buffer[] = [];
  let closeCalls = 0;
  const controller: SonioxLiveBridgeController = {
    model: 'soniox-direct',
    sendAudioBase64: () => {},
    sendAudioPcm16: (data) => {
      sent.push(data);
    },
    onActivityEnd: () => {},
    onAudioStreamEnd: () => {},
    onToneUpdate: () => {},
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: () => {},
    onContextSeed: () => {},
    onCancelPlayback: () => {},
    onPlaybackState: () => {},
    close: () => {
      closeCalls += 1;
    },
  };
  const attached = attachBinaryAudioSupport(controller, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => false,
  });
  const frame = buildTestBinaryAudioFrame(pcm, { sequence: 1 });
  for (
    let sentCount = 0;
    sentCount < MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND;
    sentCount += 1
  ) {
    assert.deepEqual(attached.sendBinaryAudioFrame(frame), {
      accepted: true,
      version: 1,
      payloadBytes: 2,
      sampleRate: 16_000,
      sequence: 1,
    });
  }
  assert.equal(sent.length, MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND);

  const limited = attached.sendBinaryAudioFrame(frame);
  if (limited.accepted) throw new Error('Expected rate_limited result');
  assert.deepEqual(limited, {
    accepted: false,
    reason: 'rate_limited',
    retryAfterMs: 1000,
  });
  assert.equal(sent.length, MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND);
  assert.equal(closeCalls, 0);
});

test('Manual Done still arms fallback flush and settles turnComplete when finalize send fails during STT unavailability', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let finalizeFramesReceived = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          finalizeFramesReceived += 1;
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_finalize_fallback',
      params: makeFastBaseParams({
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      webSocketFactory: (url, opts) => {
        const ws = new WebSocket(url, opts);
        const originalSend = ws.send.bind(ws);
        ws.send = ((data: Parameters<WebSocket['send']>[0], ...args: unknown[]) => {
          if (typeof data === 'string' && data.includes('"type":"finalize"')) {
            throw new Error('simulated finalize send failure');
          }
          return (originalSend as (...sendArgs: unknown[]) => void)(
            data,
            ...args
          );
        }) as WebSocket['send'];
        return ws;
      },
      manualFinalizeFallbackMs: 80,
      manualFinalizeSettleMs: 20,
      manualFinalizeMaxSettleMs: 60,
      manualFinalizeWaitEmptyMs: 100,
    });
    assert.ok(sttWs, 'Expected STT websocket to connect');

    controller.onActivityEnd();
    await waitForCondition(
      () => completes.length === 1,
      1_500,
      'fallback finalize settlement after sendFinalize failure'
    );
    assert.equal(completes[0]?.empty, true);
    assert.equal(finalizeFramesReceived, 0);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('onAudioStreamEnd triggers finalize(false) when lane router has pending text and never finalizes when idle', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let finalizeFrames = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          finalizeFrames += 1;
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const inputTranscripts: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const prompts: string[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_audio_stream_end_pending_text',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: (text) => inputTranscripts.push(text),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      manualFinalizeFallbackMs: 800,
      manualFinalizeSettleMs: 30,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
      streamTextTranslation: async (p) => {
        prompts.push(extractUtterance(p.turnPrompt));
        p.onTextDelta('สวัสดีครับ');
        return {
          producedOutput: true,
          fullText: 'สวัสดีครับ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
    });
    const ws = requireWs(sttWs, 'Pending-text manual STT');

    // No pending text/hold -> onAudioStreamEnd is a no-op (no finalize).
    controller.onAudioStreamEnd();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(finalizeFrames, 0);
    assert.equal(completes.length, 0);

    // Manual finalized tokens without <fin> leave pending text in the lane assembler.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello there',
            is_final: true,
            language: 'en',
            confidence: 0.95,
          },
        ],
      })
    );
    await waitForCondition(
      () => inputTranscripts.length === 1,
      1_500,
      'pending manual input delta emitted'
    );
    assert.equal(inputTranscripts[0], 'Hello there');
    assert.equal(completes.length, 0);
    assert.equal(finalizeFrames, 0);

    // Pending text branch calls triggerFinalize(false): sends finalize and waits
    // for the <fin> ack to flush the completed turn.
    controller.onAudioStreamEnd();
    await waitForCondition(
      () => finalizeFrames === 1,
      1_500,
      'finalize frame after pending text audioStreamEnd'
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(completes.length, 0, 'must not settle before finalize ack');
    ws.send(JSON.stringify({ tokens: [{ text: '<fin>', is_final: true }] }));
    await waitForCondition(
      () => completes.length === 1,
      2_000,
      'finalize ack completes pending manual turn'
    );
    assert.equal(completes[0]?.empty, false);
    assert.equal(completes[0]?.turnId, 1);
    assert.deepEqual(prompts, ['Hello there']);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('onAudioStreamEnd flushes pending auto coalescer hold immediately without sending finalize', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let finalizeFrames = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          finalizeFrames += 1;
        }
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const inputTranscripts: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const prompts: string[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_audio_stream_end_hold',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        devConfig: { coalesceConnectorMs: 2_000 },
      }),
      isAborted: () => false,
      onInputTranscript: (text) => inputTranscripts.push(text),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        prompts.push(extractUtterance(p.turnPrompt));
        p.onTextDelta('อยากไปเหมือนกัน');
        return {
          producedOutput: true,
          fullText: 'อยากไปเหมือนกัน',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
    });
    const ws = requireWs(sttWs, 'Pending-hold auto STT');

    // Trailing connector "to" triggers an auto coalescer hold (2000ms configured).
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'I want to',
            is_final: true,
            language: 'en',
            confidence: 0.95,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => inputTranscripts.length === 1,
      1_500,
      'held turn input delta emitted'
    );
    assert.equal(inputTranscripts[0], 'I want to');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(completes.length, 0, 'connector turn is held in coalescer');
    assert.equal(finalizeFrames, 0);

    controller.onAudioStreamEnd();
    await waitForCondition(
      () => completes.length === 1,
      1_500,
      'pending hold flushed immediately (well before 2000ms timer)'
    );
    assert.equal(completes[0]?.empty, false);
    assert.equal(completes[0]?.turnId, 1);
    assert.deepEqual(prompts, ['I want to']);
    assert.equal(finalizeFrames, 0, 'hold flush must not trigger finalize');

    // Flush clears the hold timer so no duplicate completion arrives later.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(completes.length, 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Scoped onCancelPlayback(turnId) preserves other turns agent_text offsets and ignores late progress for the cancelled turn', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        receivedFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_scoped_cancel',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttVerifyTimeoutMs: 100,
      sttPingIntervalMs: 10_000,
    });
    assert.ok(sttWs, 'Expected STT websocket to connect');

    const agentFrames = () =>
      receivedFrames.filter((frame) => frame.type === 'agent_text');
    const turn2Text = 'ขอบคุณมากครับ';

    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 300,
      durationMs: 1000,
      characterIndex: 2,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length === 1,
      1_000,
      'turn 1 agent_text chunk'
    );

    controller.onPlaybackProgress?.({
      turnId: 2,
      text: turn2Text,
      playedMs: 200,
      durationMs: 1000,
      characterIndex: 3,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length === 2,
      1_000,
      'turn 2 agent_text chunk'
    );
    const rawTurn2FirstChunk = agentFrames()[1]?.text;
    if (typeof rawTurn2FirstChunk !== 'string' || rawTurn2FirstChunk.length === 0) {
      throw new Error('Expected turn 2 agent_text chunk text');
    }
    const turn2FirstChunk = rawTurn2FirstChunk;
    assert.equal(
      turn2FirstChunk,
      turn2Text,
      '700ms lookahead covers the full short turn 2 text'
    );

    // Scoped cancel of turn 1 while turn 2 still has open playback must NOT send
    // end_of_segment (ref-counted shared segment stays open for turn 2).
    controller.onCancelPlayback?.(1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      agentFrames().length,
      2,
      'must not close shared agent_text segment while turn 2 is still open'
    );

    // Late playback progress for the cancelled turn must be ignored.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 900,
      durationMs: 1000,
      characterIndex: 9,
      audioEnded: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(agentFrames().length, 2);

    // Turn 2's sent-character offset survived the scoped cancel: the 700ms
    // lookahead already covered the full short text, so completion closes cleanly.
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: turn2Text,
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: turn2Text.length,
      audioEnded: true,
    });
    await waitForCondition(
      () => agentFrames().length === 3,
      1_000,
      'turn 2 segment end'
    );
    assert.equal(agentFrames()[2]?.end_of_segment, true);
    assert.equal(agentFrames()[2]?.text, '');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Unified Live skips barge-in when only a trailing client playback deadline exists with no active speakingTurnId', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const stt = await createMockSonioxSttServer();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const bargeIns: LiveBargeInEvent[] = [];
    const inputFrames: Array<{ text: string; turnId: number }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_bargein_no_speaker',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        devConfig: { bargeInEnabled: true, echoGuardEnabled: false },
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) =>
        inputFrames.push({ text, turnId }),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onBargeIn: (ev) => bargeIns.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [stt.wsUrl],
      streamTextTranslation: async (p) => {
        p.onTextDelta('สวัสดีครับ');
        return { producedOutput: true, fullText: 'สวัสดีครับ' };
      },
      streamNativeSpeech: async () => ({
        emittedAudio: true,
        totalBytes: 4800,
        chunkCount: 1,
        model: 'gemini-3.8-flash-tts',
      }),
    });
    requireWs(stt.getClientSocket(), 'STT');
    // Only a trailing client playback deadline exists (no audioSequencer speaking turn).
    controller.onPlaybackState?.({
      state: 'started',
      turnId: 99,
      remainingMs: 3000,
      hardwareTailMs: 200,
    });
    stt.getClientSocket()!.send(
      JSON.stringify({
        tokens: [
          { text: 'Wait a second please', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => inputFrames.some((f) => f.text.includes('Wait a second')),
      1_500,
      'input transcript processed'
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(
      bargeIns.length,
      0,
      'barge-in must require an active speakingTurnId, not just a client tail deadline'
    );
  } finally {
    controller?.close();
    await stt.close();
  }
});

test('Simultaneous Speech closes agent_text immediately on turnComplete when client audioEnded arrived early', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttFrames: Array<Record<string, unknown>> = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string' && msg.text_end !== true && msg.text) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x31).toString('base64'),
                audio_end: false,
              })
            );
          } else if (msg.text_end === true) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio_end: true,
              })
            );
          }
        });
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        sttFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const audioByTurn = new Map<number, string[]>();
    let turnId = 0;
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_audio_ended_early',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (_text, id) => {
        if (turnId === 0) turnId = id;
      },
      onAudioChunk: (chunk, id) => {
        const list = audioByTurn.get(id) ?? [];
        list.push(chunk);
        audioByTurn.set(id, list);
        if (turnId === 0) turnId = id;
        return true;
      },
      onTurnComplete: (empty, id) => completes.push({ turnId: id, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
    });
    const ws = requireWs(sttWs, 'STT');
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello everyone I would like some coffee',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'สวัสดีครับ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => audioByTurn.size > 0 && turnId > 0,
      2_000,
      'simultaneous mid-turn audio emitted'
    );
    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');
    const endFrames = () =>
      agentFrames().filter((frame) => frame.end_of_segment === true);

    // Client finishes playing the clause BEFORE server turnComplete.
    controller.onPlaybackProgress?.({
      turnId,
      text: 'สวัสดีครับ, ',
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: 'สวัสดีครับ, '.length,
      audioEnded: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(endFrames().length, 0, 'turn is still open before <end>');

    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(() => completes.length === 1, 2_000, 'turn complete');
    assert.equal(completes[0]?.empty, false);
    await waitForCondition(
      () => endFrames().length === 1,
      300,
      'agent_text must close immediately on turnComplete without safety timer'
    );
    assert.equal(endFrames().length, 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Repeated echo-oscillation trips inside an active cooldown do not slide the 20 s window forward', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttSockets: WebSocket[] = [];
  const ttsTextFrames: Array<{ streamId: string; text: string; textEnd: boolean }> =
    [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string') {
            ttsTextFrames.push({
              streamId: msg.stream_id,
              text: msg.text,
              textEnd: msg.text_end === true,
            });
            if (msg.text_end === true) {
              ws.send(
                JSON.stringify({ stream_id: msg.stream_id, audio_end: true })
              );
            } else if (msg.text) {
              ws.send(
                JSON.stringify({
                  stream_id: msg.stream_id,
                  audio: Buffer.alloc(4800, 0x2b).toString('base64'),
                  audio_end: false,
                })
              );
            }
          }
        });
      } else {
        sttWs = ws;
        sttSockets.push(ws);
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });

  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const healthEvents: LiveHealthEvent[] = [];
    const outputsByTurn = new Map<number, string>();
    let firstEchoTripAt = 0;
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_echo_cooldown_no_slide',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, id) => {
        outputsByTurn.set(id, (outputsByTurn.get(id) ?? '') + text);
      },
      onAudioChunk: () => true,
      onTurnComplete: (empty, id) => completes.push({ turnId: id, empty }),
      onHealthEvent: (event) => {
        if (
          event.code === 'echo_leak' &&
          firstEchoTripAt === 0
        ) {
          firstEchoTripAt = Date.now();
        }
        healthEvents.push(event);
      },
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 50,
      maxSettleMs: 150,
      simultaneousEchoCooldownMs: 400,
    });
    const ws = requireWs(sttWs, 'STT');
    const spokenThai = 'สวัสดีครับผมอยากซื้อกาแฟหนึ่งแก้ว';
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello I would like to buy a coffee',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: spokenThai,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_500, 'Turn 1 complete');
    const sttSocketsBeforeCancel = sttSockets.length;
    controller.onCancelPlayback();
    await new Promise((resolve) => setTimeout(resolve, 420));
    const activeSocketAfterCancel = await waitForSettledSttSocket(
      sttSockets,
      sttSocketsBeforeCancel,
      'cooldown echo cancel'
    );

    // First echo trip engages the cooldown. Feed Turn 1's spoken output back twice
    // within the window to provoke a repeated oscillation trip.
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          { text: spokenThai, is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () =>
        healthEvents.some((event) => event.code === 'echo_leak') &&
        completes.length === 2,
      2_500,
      'first echo_leak trip'
    );
    assert.ok(firstEchoTripAt > 0);

    await new Promise((resolve) => setTimeout(resolve, 120));
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          { text: spokenThai, is_final: true, language: 'th' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () =>
        healthEvents.filter((event) => event.code === 'echo_leak').length >= 2 &&
        completes.length === 3,
      2_500,
      'second echo_leak trip inside cooldown'
    );

    // Start a new simultaneous turn while cooldown is active.
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Please tell me where the train station is today',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'กรุณาบอกฉันว่าสถานีรถไฟอยู่ที่ไหน, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        Array.from(outputsByTurn.values()).some((text) =>
          text.includes('สถานีรถไฟ')
        ),
      1_500,
      'new simultaneous turn caption'
    );
    const turnId =
      Array.from(outputsByTurn.entries()).find(([, text]) =>
        text.includes('สถานีรถไฟ')
      )?.[0] ?? -1;
    assert.ok(turnId > 0);

    // Wait until the ORIGINAL cooldown window (first trip + 400ms) has elapsed,
    // but stay well inside a slid window (second trip + 400ms).
    const remainingToOriginalWindowEnd = 440 - (Date.now() - firstEchoTripAt);
    if (remainingToOriginalWindowEnd > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, remainingToOriginalWindowEnd)
      );
    }
    activeSocketAfterCancel.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ตอนนี้เลยนะ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        ttsTextFrames.some(
          (frame) =>
            frame.text.length > 0 &&
            !frame.textEnd &&
            frame.streamId.includes(`-t${turnId}-`)
        ),
      300,
      'mid-turn simultaneous TTS resumes after original cooldown window'
    );
    assert.ok(healthEvents.filter((event) => event.code === 'echo_leak').length >= 2);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish replaceOutputTranscript does not block periodic-session-refresh rotation when no agent_text was sent', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const startPayloads: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
        } else {
          handleSonioxSttPing(ws, msg);
          if (msg.type === 'finalize') {
            ws.send(
              JSON.stringify({
                tokens: [
                  { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
                  {
                    text: 'สวัสดีครับ',
                    is_final: true,
                    language: 'th',
                    source_language: 'en',
                    translation_status: 'translation',
                  },
                  { text: '<fin>', is_final: true },
                ],
              })
            );
          }
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_polish_periodic_key');
  const restoreMockFetch = withMockFetch(async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    source_lang: 'en',
                    target_lang: 'th',
                    translation: 'สวัสดีครับผม',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  );

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputEvents: Array<{ text: string; turnId: number; replaceText?: string }> = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish_periodic',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId, _langs, options) =>
        outputEvents.push({ text, turnId, replaceText: options?.replaceText }),
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      sttMaxSessionMs: 90,
      sttPingIntervalMs: 60_000,
      sttRefreshIdleDelayMs: 1,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    // Ensure the session is past sttMaxSessionMs, while the 60s keepalive is far away.
    await new Promise((r) => setTimeout(r, 130));
    requireWs(sttWs, 'STT').send(JSON.stringify({ type: 'ping' }));
    controller.onActivityEnd();
    await waitForCondition(
      () => outputEvents.some((event) => event.replaceText === 'สวัสดีครับผม'),
      2_500,
      'replaceText output event before rotation'
    );
    await waitForCondition(() => completes.length >= 1, 2_500, 'polish turn complete');
    // No agent_text was sent, so replaceOutputTranscript must not leave a blocker in
    // agentTextSentCharsByTurn: emitComplete's notifyTurnIdle rotates immediately.
    await waitForCondition(
      () => startPayloads.length >= 2,
      2_000,
      'periodic-session-refresh after replaceOutputTranscript'
    );
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.equal(rotated.model, 'stt-rt-v6');
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('onSttStreamReset defers periodic rotation while a direct turn awaits trailing translation and keeps next turn clean', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  const pingCounts: number[] = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      const socketIndex = sockets.length;
      sockets.push(ws);
      pingCounts[socketIndex] = 0;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          return;
        }
        handleSonioxSttPing(ws, msg, {
          onPing: () => {
            pingCounts[socketIndex] = (pingCounts[socketIndex] ?? 0) + 1;
          },
        });
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const outputByTurn = new Map<number, string>();
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_rotation_state_reset',
      params: makeBaseParams({
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'auto',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => {
        outputByTurn.set(turnId, (outputByTurn.get(turnId) ?? '') + text);
      },
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttMaxSessionMs: 300,
      sttPingIntervalMs: 30,
      sttRefreshIdleDelayMs: 1,
      // Dispatched turn has no translation yet and waits 450ms to settle; rotation
      // must wait for the pending direct turn instead of chopping it at maxSessionMs.
      waitAfterEndMs: 450,
      trailingSettleMs: 20,
      maxSettleMs: 60,
    });
    const ws1 = requireWs(sockets[0] ?? null, 'STT socket 1');
    ws1.send(
      JSON.stringify({
        tokens: [
          { text: 'Hello there', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    // maxSessionMs=300 elapses while the dispatched turn is still waiting on trailing
    // translation: isIdle must keep rotation deferred until the turn settles at 450ms,
    // then the next keepalive rotates onto a fresh stream and keeps Turn 2 clean.
    await new Promise((resolve) => setTimeout(resolve, 380));
    assert.equal(sockets.length, 1, 'rotation must wait for pending dispatched turn');
    assert.equal(completes.length, 0);
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2 && completes.length >= 1,
      2_500,
      'periodic rotation after pending dispatched turn settles'
    );
    assert.equal(completes[0]?.empty, true);
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.equal(rotated.model, 'stt-rt-v6');

    // Next turn on the fresh socket must dispatch and translate cleanly after translator reset.
    const ws2 = requireWs(sockets[1] ?? null, 'STT socket 2');
    ws2.send(
      JSON.stringify({
        tokens: [
          { text: 'Thank you very much', is_final: true, language: 'en', translation_status: 'original' },
          {
            text: 'ขอบคุณครับ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length >= 2 && Array.from(outputByTurn.values()).some((text) => text.includes('ขอบคุณครับ')),
      2_000,
      'post-rotation turn translated cleanly'
    );
    assert.equal(completes[1]?.empty, false);
  } finally {
    controller?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await closeServer(server);
  }
});

test('Auto Live echo_leak oscillation ignores isolated earbuds and post-playback human repeats while still catching immediate speakerphone echo', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  const spokenThai = 'สวัสดีครับผมอยากซื้อกาแฟหนึ่งแก้ว';

  const runScenario = async (scenario: {
    name: string;
    outputIsolated: boolean;
    confirmPlaybackEnded: boolean;
    waitMs: number;
  }) => {
    const healthEvents: LiveHealthEvent[] = [];
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      echoFiltered?: boolean;
    }> = [];
    let mtCalls = 0;
    let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
    try {
      controller = await connectUnifiedLiveBridge({
        apiKey: `sk_test_echo_${scenario.name}`,
        params: makeBaseParams({
          direction: 'auto',
          turnMode: 'auto',
          outputIsolated: scenario.outputIsolated,
        }),
        isAborted: () => false,
        onInputTranscript: () => {},
        onOutputTranscript: () => {},
        onAudioChunk: () => true,
        onTurnComplete: (empty, turnId, meta) =>
          completes.push({ turnId, empty, echoFiltered: meta?.echoFiltered }),
        onHealthEvent: (event) => healthEvents.push(event),
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
        streamTextTranslation: async (p) => {
          mtCalls += 1;
          const repeatedThai = extractUtterance(p.turnPrompt).includes(
            'สวัสดีครับ'
          );
          const output = repeatedThai
            ? 'I would like to buy a coffee please'
            : spokenThai;
          p.onTextDelta(output);
          return {
            producedOutput: true,
            fullText: output,
            model: 'gemini-4-helium',
            usedFallback: false,
            ttftMs: 5,
            durationMs: 10,
          };
        },
        streamNativeSpeech: async (p) => {
          p.onAudioChunk(makeFakePcmBase64(4800, 0x17));
          return {
            emittedAudio: true,
            totalBytes: 4800,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        },
      });
      const ws = requireWs(sttSockets[sttSockets.length - 1] ?? null, scenario.name);
      ws.send(
        JSON.stringify({
          tokens: [
            { text: 'Hello I would like a coffee please', is_final: true, language: 'en' },
            { text: '<end>', is_final: true },
          ],
        })
      );
      await waitForCondition(
        () => completes.length === 1,
        2_500,
        `${scenario.name} turn 1 complete`
      );
      const turn1Id = completes[0]!.turnId;
      let activeSocket = ws;
      if (scenario.confirmPlaybackEnded) {
        controller.onPlaybackState({
          state: 'ended',
          turnId: turn1Id,
          hardwareTailMs: 150,
        });
        await new Promise((r) => setTimeout(r, scenario.waitMs));
      } else {
        const sttSocketsBeforeCancel = sttSockets.length;
        controller.onCancelPlayback();
        await new Promise((r) => setTimeout(r, scenario.waitMs));
        activeSocket = await waitForSettledSttSocket(
          sttSockets,
          sttSocketsBeforeCancel,
          scenario.name
        );
      }
      const mtBeforeRepeat = mtCalls;
      activeSocket.send(
        JSON.stringify({
          tokens: [
            { text: spokenThai, is_final: true, language: 'th' },
            { text: '<end>', is_final: true },
          ],
        })
      );
      await waitForCondition(
        () => completes.length === 2,
        2_500,
        `${scenario.name} repeated turn complete`
      );
      return { healthEvents, completes, mtBeforeRepeat, mtCalls };
    } finally {
      controller?.close();
    }
  };

  try {
    // Isolated earbuds cannot acoustically leak into the mic: repeating a phrase must
    // not trip echo_leak even shortly after playback.
    const isolated = await runScenario({
      name: 'isolated',
      outputIsolated: true,
      confirmPlaybackEnded: false,
      waitMs: 420,
    });
    assert.equal(
      isolated.healthEvents.some((e) => e.code === 'echo_leak'),
      false,
      'outputIsolated=true must suppress false echo_leak oscillation trips'
    );
    assert.equal(isolated.mtCalls, 2);
    assert.equal(isolated.completes[1]?.empty, false);

    // Speakerphone immediate acoustic echo still trips the breaker before MT.
    const immediate = await runScenario({
      name: 'immediate_echo',
      outputIsolated: false,
      confirmPlaybackEnded: false,
      waitMs: 420,
    });
    assert.equal(
      immediate.healthEvents.some((e) => e.code === 'echo_leak'),
      true,
      'speakerphone immediate echo must still trip echo_leak'
    );
    assert.equal(immediate.mtCalls, 1);
    assert.equal(immediate.completes[1]?.empty, true);
    assert.equal(immediate.completes[1]?.echoFiltered, true);

    // Human repeating the phrase >3.5s after confirmed playback end is not acoustic echo.
    const postPlayback = await runScenario({
      name: 'post_playback_repeat',
      outputIsolated: false,
      confirmPlaybackEnded: true,
      waitMs: 3_600,
    });
    assert.equal(
      postPlayback.healthEvents.some((e) => e.code === 'echo_leak'),
      false,
      'post-playback human repetition past the acoustic window must not trip echo_leak'
    );
    assert.equal(postPlayback.mtCalls, 2);
    assert.equal(postPlayback.completes[1]?.empty, false);
  } finally {
    for (const ws of sttSockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await closeServer(server);
  }
});


test('isTrivialNonThaiBackchannel matches only strict universal acknowledgement phrases', () => {
  for (const text of [
    'Okay',
    'ok!',
    'YES.',
    'Jah',
    'Tänan!',
    'Thank you.',
    'Hea küll',
    'you’re welcome.',
  ]) {
    assert.equal(isTrivialNonThaiBackchannel(text), true, text);
  }
  for (const text of [
    '',
    'yes please',
    'not okay',
    'Okay then let us go',
    'ขอบคุณครับ',
    'I am fine',
  ]) {
    assert.equal(isTrivialNonThaiBackchannel(text), false, text);
  }
});

test('Soniox Gemini Polish rescues an invalid final direct output via Gemini fallback instead of emitting an empty turnComplete', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          ws.send(
            JSON.stringify({
              tokens: [
                { text: 'Hello there', is_final: true, language: 'en', translation_status: 'original' },
                {
                  text: 'Hello there',
                  is_final: true,
                  language: 'th',
                  source_language: 'en',
                  translation_status: 'translation',
                },
                { text: '<fin>', is_final: true },
              ],
            })
          );
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const guardrailEvents: Array<{ action?: string; reason?: string }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish_rescue_final',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onGuardrailEvent: (ev) => guardrailEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async (p) => {
        p.onTextDelta('สวัสดีครับ');
        return {
          producedOutput: true,
          fullText: 'สวัสดีครับ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    controller.onActivityEnd();
    await waitForCondition(() => completes.length === 1, 2_500, 'rescued polish turn complete');
    assert.equal(completes[0]?.empty, false);
    assert.match(outputs.join(''), /สวัสดีครับ/);
    assert.ok(
      guardrailEvents.some(
        (ev) => ev.action === 'fallback' && ev.reason === 'meta_commentary'
      ),
      `expected fallback guardrail event, got ${JSON.stringify(guardrailEvents)}`
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish rescues a guardrail-failed direct draft via polishRegisterTranslation and still rejects when both fail', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let finalizeCount = 0;
  const longInvalidThaiDraft =
    'สวัสดีครับผมหวังว่าคุณจะสบายดีมากนะครับในวันนี้และทุกวันเลยครับ';
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          finalizeCount += 1;
          ws.send(
            JSON.stringify({
              tokens: [
                { text: 'Hi', is_final: true, language: 'en', translation_status: 'original' },
                {
                  text: longInvalidThaiDraft,
                  is_final: true,
                  language: 'th',
                  source_language: 'en',
                  translation_status: 'translation',
                },
                { text: '<fin>', is_final: true },
              ],
            })
          );
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_polish_guardrail_key');
  let fetchCalls = 0;
  let fallbackTextCalls = 0;
  const restoreMockFetch = withMockFetch(async () => {
    fetchCalls += 1;
    const translation =
      fetchCalls === 1
        ? 'สวัสดีครับ'
        : 'สวัสดีครับ — This phrase carries a warm Thai nuance that softens the refusal.';
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    translation,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputs: string[] = [];
    const replacements: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const guardrailEvents: Array<{ action?: string; reason?: string }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish_rescue_draft',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, _turnId, _langs, options) => {
        outputs.push(text);
        if (options?.replaceText) replacements.push(options.replaceText);
      },
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onGuardrailEvent: (ev) => guardrailEvents.push(ev),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => {
        fallbackTextCalls += 1;
        return {
          producedOutput: true,
          fullText:
            'สวัสดีครับ — This phrase carries a warm Thai nuance that softens the refusal.',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 1,
          durationMs: 1,
        };
      },
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });

    // Turn 1: direct draft fails guardrail length_ratio but polish translates sourceText cleanly.
    controller.onActivityEnd();
    await waitForCondition(() => completes.length === 1, 2_500, 'polish-rescued turn complete');
    assert.equal(completes[0]?.empty, false);
    assert.match([...outputs, ...replacements].join(' '), /สวัสดีครับ/);
    assert.equal(fetchCalls, 1);
    assert.ok(
      guardrailEvents.some((ev) => ev.action === 'fallback' && ev.reason === 'length_ratio'),
      `expected fallback guardrail event, got ${JSON.stringify(guardrailEvents)}`
    );

    // Turn 2: both direct draft and polish output fail; fallback text is attempted
    // and also fails validation, so the turn rejects with an empty completion.
    controller.onActivityEnd();
    await waitForCondition(() => completes.length === 2, 2_500, 'both-fail polish turn complete');
    assert.equal(finalizeCount, 2);
    assert.equal(fallbackTextCalls, 1);
    assert.equal(completes[1]?.empty, true);
    assert.equal(fetchCalls, 2);
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish fast-skips trivial TH->EN/ET backchannels but still polishes target Thai', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const finalizeQueue: Array<Array<Record<string, unknown>>> = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          const tokens = finalizeQueue.shift() ?? [];
          ws.send(JSON.stringify({ tokens }));
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_polish_backchannel_key');
  let polishFetchCalls = 0;
  let polishTranslation = 'โอเคครับ';
  const restoreMockFetch = withMockFetch(async () => {
    polishFetchCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    translation: polishTranslation,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });

  const runTurn = async (params: {
    apiKey: string;
    direction: SonioxLiveSessionParams['direction'];
    partnerLang: SonioxLiveSessionParams['partnerLang'];
    tokens: Array<Record<string, unknown>>;
  }) => {
    const outputs: string[] = [];
    const replacements: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const controller = await connectUnifiedLiveBridge({
      apiKey: params.apiKey,
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: params.direction,
        partnerLang: params.partnerLang,
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, _turnId, _langs, options) => {
        outputs.push(text);
        if (options?.replaceText) replacements.push(options.replaceText);
      },
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    try {
      finalizeQueue.push(params.tokens);
      controller.onActivityEnd();
      await waitForCondition(() => completes.length === 1, 2_500, `${params.apiKey} complete`);
      return { completes, combinedOutput: [...outputs, ...replacements].join(' ') };
    } finally {
      controller.close();
    }
  };

  try {
    const beforeOkay = polishFetchCalls;
    const okay = await runTurn({
      apiKey: 'sk_test_backchannel_okay',
      direction: 'th-to-en',
      partnerLang: 'en',
      tokens: [
        { text: 'โอเค', is_final: true, language: 'th', translation_status: 'original' },
        {
          text: 'Okay',
          is_final: true,
          language: 'en',
          source_language: 'th',
          translation_status: 'translation',
        },
        { text: '<fin>', is_final: true },
      ],
    });
    assert.equal(okay.completes[0]?.empty, false);
    assert.match(okay.combinedOutput, /Okay/);
    assert.equal(
      polishFetchCalls - beforeOkay,
      0,
      'TH→EN trivial "Okay" must fast-skip polish'
    );

    const beforeJah = polishFetchCalls;
    const jah = await runTurn({
      apiKey: 'sk_test_backchannel_jah',
      direction: 'th-to-et',
      partnerLang: 'et',
      tokens: [
        { text: 'จ้า', is_final: true, language: 'th', translation_status: 'original' },
        {
          text: 'Jah',
          is_final: true,
          language: 'et',
          source_language: 'th',
          translation_status: 'translation',
        },
        { text: '<fin>', is_final: true },
      ],
    });
    assert.equal(jah.completes[0]?.empty, false);
    assert.match(jah.combinedOutput, /Jah/);
    assert.equal(
      polishFetchCalls - beforeJah,
      0,
      'TH→ET trivial "Jah" must fast-skip polish'
    );

    polishTranslation = 'โอเคครับ';
    const beforeThai = polishFetchCalls;
    const thai = await runTurn({
      apiKey: 'sk_test_backchannel_thai',
      direction: 'en-to-th',
      partnerLang: 'en',
      tokens: [
        { text: 'Okay', is_final: true, language: 'en', translation_status: 'original' },
        {
          text: 'โอเค',
          is_final: true,
          language: 'th',
          source_language: 'en',
          translation_status: 'translation',
        },
        { text: '<fin>', is_final: true },
      ],
    });
    assert.equal(thai.completes[0]?.empty, false);
    assert.match(thai.combinedOutput, /โอเคครับ/);
    assert.equal(
      polishFetchCalls - beforeThai,
      1,
      'target Thai must always polish even for short acknowledgements'
    );
    assert.ok(sttWs !== null);
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    wss.close();
    await closeServer(server);
  }
});


test('live bridge emits zero-PII session_start, turn (polished/skipped_trivial/rescued_guardrail), and session_end telemetry', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const sttServer = http.createServer();
  const sttWss = new WebSocketServer({ noServer: true });
  const finalizeQueue: Array<Array<Record<string, unknown>>> = [];
  let sttSocket: WebSocket | null = null;
  sttServer.on('upgrade', (_req, socket, head) => {
    sttWss.handleUpgrade(_req, socket, head, (ws) => {
      sttSocket = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          const tokens = finalizeQueue.shift() ?? [];
          ws.send(JSON.stringify({ tokens }));
        }
      });
    });
  });
  const sttPort = await listenEphemeral(sttServer);
  const port = await listenEphemeral(server);

  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry();
  const restoreGeminiKey = withGeminiKey('test_live_telemetry_key');
  const polishTranslations = ['สวัสดีครับผม', 'สวัสดีครับ'];
  let polishFetchCalls = 0;
  const restoreMockFetch = withMockFetch(async () => {
    const translation =
      polishTranslations[Math.min(polishFetchCalls, polishTranslations.length - 1)]!;
    polishFetchCalls += 1;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    status: 'translated',
                    translation,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });

  const longInvalidThaiDraft =
    'สวัสดีครับผมหวังว่าคุณจะสบายดีมากนะครับในวันนี้และทุกวันเลยครับ';
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'test_live_telemetry_key',
    connectUnified: async (opts) =>
      connectUnifiedLiveBridge({
        ...opts,
        sttCandidateUrls: [`ws://127.0.0.1:${sttPort}/transcribe-websocket`],
        canUseGeminiFallback: () => true,
      }),
  });

  try {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=soniox_gemini_polish&liveTts=soniox-tts-rt-v2&direction=auto&turnMode=manual&textOnly=1&binaryAudio=1&binaryTts=1`
    );
    let ready = false;
    const completes: Array<{ turnId: number; empty?: boolean }> = [];
    ws.on('message', (raw) => {
      const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
      if (parsed.type === 'ready') ready = true;
      if (parsed.type === 'turnComplete') {
        completes.push({
          turnId: Number(parsed.turnId),
          ...(parsed.empty === true ? { empty: true } : {}),
        });
      }
    });
    await waitForCondition(() => ready, 2_000, 'ready frame');
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'session_start').length === 1,
      2_000,
      'session_start telemetry'
    );
    assert.ok(sttSocket);

    ws.send(JSON.stringify({ type: 'ambientUpdate', aecActive: false }));

    const sendTurn = async (
      tokens: Array<Record<string, unknown>>,
      expectedTurnNumber: number
    ) => {
      finalizeQueue.push(tokens);
      ws.send(
        JSON.stringify({
          type: 'audio',
          audio: makeFakePcmBase64(3200, 0x18),
        })
      );
      ws.send(JSON.stringify({ type: 'activityEnd' }));
      await waitForCondition(
        () => completes.length >= expectedTurnNumber,
        2_500,
        `turn ${expectedTurnNumber} complete`
      );
      await waitForCondition(
        () => telemetryEvents(telemetryLines, 'turn').length >= expectedTurnNumber,
        2_000,
        `turn ${expectedTurnNumber} telemetry`
      );
    };

    await sendTurn(
      [
        { text: 'Hello there', is_final: true, language: 'en', translation_status: 'original' },
        {
          text: 'สวัสดีครับ',
          is_final: true,
          language: 'th',
          source_language: 'en',
          translation_status: 'translation',
        },
        { text: '<fin>', is_final: true },
      ],
      1
    );
    await sendTurn(
      [
        { text: 'โอเค', is_final: true, language: 'th', translation_status: 'original' },
        {
          text: 'Okay',
          is_final: true,
          language: 'en',
          source_language: 'th',
          translation_status: 'translation',
        },
        { text: '<fin>', is_final: true },
      ],
      2
    );
    await sendTurn(
      [
        { text: 'Hi', is_final: true, language: 'en', translation_status: 'original' },
        {
          text: longInvalidThaiDraft,
          is_final: true,
          language: 'th',
          source_language: 'en',
          translation_status: 'translation',
        },
        { text: '<fin>', is_final: true },
      ],
      3
    );

    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'session_end').length === 1,
      2_000,
      'session_end telemetry'
    );

    const sessionStart = telemetryEvents(telemetryLines, 'session_start')[0]!;
    const sid = String(sessionStart.sid);
    assert.match(sid, /^[0-9a-f]{8}$/);
    assert.equal(sessionStart.mode, 'manual');
    assert.equal(sessionStart.dir, 'auto');
    assert.equal(sessionStart.partner, 'en');
    assert.equal(sessionStart.model, 'soniox_gemini_polish');
    assert.equal(sessionStart.tts, 'soniox-tts-rt-v2');
    assert.equal(sessionStart.binaryAudio, true);
    assert.equal(sessionStart.binaryTts, true);
    assert.equal(typeof sessionStart.region, 'string');
    assert.equal(typeof sessionStart.handshakeMs, 'number');
    assert.equal(sessionStart.gathering, false);
    assert.equal(sessionStart.textOnly, true);

    const turns = telemetryEvents(telemetryLines, 'turn');
    assert.equal(turns.length, 3);
    assert.deepEqual(
      turns.map((turn) => turn.polish),
      ['polished', 'skipped_trivial', 'rescued_guardrail']
    );
    for (const turn of turns) {
      assert.equal(turn.sid, sid);
      assert.equal(turn.mode, 'manual');
      assert.equal(turn.empty, false);
      assert.equal(turn.dropReason, null);
      assert.equal(turn.echoDrop, false);
      assert.equal(turn.aec, false);
      assert.equal(typeof turn.inChars, 'number');
      assert.equal(typeof turn.outChars, 'number');
      assert.ok(Number(turn.inChars) > 0);
      assert.ok(Number(turn.outChars) > 0);
      assert.equal('transcript' in turn, false);
      assert.equal('text' in turn, false);
    }
    assert.equal(turns[0]!.src, 'en');
    assert.equal(turns[0]!.tgt, 'th');
    assert.equal(turns[0]!.subMode, 'register_polished');
    assert.equal(turns[1]!.src, 'th');
    assert.equal(turns[1]!.tgt, 'en');
    assert.equal(turns[2]!.guardrail, 'length_ratio');
    assert.equal(polishFetchCalls, 2);

    const sessionEnd = telemetryEvents(telemetryLines, 'session_end')[0]!;
    assert.equal(sessionEnd.sid, sid);
    assert.equal(sessionEnd.mode, 'manual');
    assert.equal(typeof sessionEnd.durSec, 'number');
    assert.equal(sessionEnd.turns, 3);
    assert.equal(sessionEnd.emptyTurns, 0);
    assert.equal(sessionEnd.droppedTurns, 0);
    assert.equal(sessionEnd.rescuedTurns, 1);
    assert.equal(sessionEnd.polishedTurns, 1);
    assert.equal(sessionEnd.trivialSkips, 1);
    assert.equal(sessionEnd.sttRotations, 0);
    assert.equal(sessionEnd.sttReconnects, 0);
    assert.equal(sessionEnd.echoDrops, 0);
    assert.equal(sessionEnd.ttsFallbacks, 0);
    assert.equal(sessionEnd.aecFlips, 1);
    assert.equal(sessionEnd.gathering, false);
    assert.equal(sessionEnd.voiceToggles, 0);
    assert.equal('gatheringSpeakers' in sessionEnd, false);
    assert.equal(sessionEnd.closeCode, 1000);

    for (const line of telemetryLines) {
      assert.equal(line.includes('Hello there'), false);
      assert.equal(line.includes('สวัสดีครับ'), false);
      assert.equal(line.includes('Okay'), false);
      assert.equal(line.includes('test_live_telemetry_key'), false);
    }
  } finally {
    restoreTelemetry();
    restoreMockFetch();
    restoreGeminiKey();
    cleanup();
    for (const ws of sttWss.clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    sttWss.close();
    await closeServer(sttServer);
    await closeServer(server);
  }
});

test('live bridge propagates guardrail dropReason for unrescued turnComplete while rescued turns keep dropReason null', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const finalizeQueue: Array<Array<Record<string, unknown>>> = [];
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          const tokens = finalizeQueue.shift() ?? [];
          ws.send(JSON.stringify({ tokens }));
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: Array<{
      turnId: number;
      empty?: boolean;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    const guardrailEvents: Array<{
      turnId?: number;
      reason: string;
      action: string;
    }> = [];
    let fallbackCalls = 0;
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_guardrail_drop_reason',
      params: makeBaseParams({
        liveModel: 'soniox-direct',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({
          turnId,
          empty: empty === true,
          meta,
        }),
      onGuardrailEvent: (event) => guardrailEvents.push(event),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => {
        fallbackCalls += 1;
        // Turn 1: the fallback also fails guardrail validation (unrescued).
        // Turn 2: a clean replacement rescues the rejected direct draft.
        return {
          producedOutput: true,
          fullText:
            fallbackCalls === 1
              ? 'As an AI, I cannot translate that.'
              : 'สวัสดีครับ',
        };
      },
      manualFinalizeSettleMs: 20,
      manualFinalizeMaxSettleMs: 100,
      manualFinalizeWaitEmptyMs: 150,
    });
    await waitForCondition(() => sttWs !== null, 2_000, 'STT socket');

    const makeLoopTurnTokens = (): Array<Record<string, unknown>> => [
      {
        text: 'Hello',
        is_final: true,
        language: 'en',
        translation_status: 'original',
      },
      {
        text: 'สวัสดีครับ',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      {
        text: ' โอเค โอเค โอเค',
        is_final: true,
        language: 'th',
        source_language: 'en',
        translation_status: 'translation',
      },
      { text: '<fin>', is_final: true },
    ];
    const runTurn = async (expectedTurns: number) => {
      finalizeQueue.push(makeLoopTurnTokens());
      controller!.onActivityEnd();
      await waitForCondition(
        () => completes.length >= expectedTurns,
        2_500,
        `guardrail telemetry turn ${expectedTurns} complete`
      );
    };

    await runTurn(1);
    assert.equal(completes[0]?.empty, true);
    const rejectedTelemetry = completes[0]?.meta?.telemetry as
      | Record<string, unknown>
      | undefined;
    assert.equal(
      rejectedTelemetry?.dropReason,
      'guardrail_repetition_loop'
    );
    assert.ok(
      guardrailEvents.some((event) => event.reason === 'repetition_loop'),
      'guardrail rejection must be recorded'
    );
    assert.equal(controller.getUsageStats?.().droppedTurns, 1);

    await runTurn(2);
    assert.equal(completes[1]?.empty, false);
    const rescuedTelemetry = completes[1]?.meta?.telemetry as
      | Record<string, unknown>
      | undefined;
    assert.equal(rescuedTelemetry?.dropReason, null);
    assert.equal(controller.getUsageStats?.().droppedTurns, 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Echo oscillation breaker marks echoDrop on turn telemetry and increments session_end echoDrops once', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const sttServer = http.createServer();
  const sttWss = new WebSocketServer({ noServer: true });
  let sttSocket: WebSocket | null = null;
  sttServer.on('upgrade', (_req, socket, head) => {
    sttWss.handleUpgrade(_req, socket, head, (ws) => {
      sttSocket = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const sttPort = await listenEphemeral(sttServer);
  const port = await listenEphemeral(server);

  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'test_live_telemetry_key',
    connectUnified: async (opts) =>
      connectUnifiedLiveBridge({
        ...opts,
        sttCandidateUrls: [`ws://127.0.0.1:${sttPort}/transcribe-websocket`],
        streamTextTranslation: async (p) => {
          const reply = 'สวัสดีครับผมอยากซื้อกาแฟหนึ่งแก้ว';
          p.onTextDelta(reply);
          return {
            producedOutput: true,
            fullText: reply,
            model: 'gemini-4-helium',
            usedFallback: false,
            ttftMs: 5,
            durationMs: 10,
          };
        },
        streamNativeSpeech: async (p) => {
          p.onAudioChunk(makeFakePcmBase64(9600, 0x2b));
          return {
            emittedAudio: true,
            totalBytes: 9600,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        },
        params: {
          ...opts.params,
          devConfig: {
            ...(opts.params.devConfig ?? {}),
            echoGuardEnabled: false,
          },
        },
      }),
  });

  try {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&liveTts=gemini-3.8-tts&direction=auto&turnMode=auto&binaryAudio=1&binaryTts=1`
    );
    let ready = false;
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.type === 'ready') ready = true;
    });

    await waitForCondition(() => ready, 2_000, 'ready frame');
    await waitForCondition(() => sttSocket !== null, 2_000, 'STT socket');
    const stt = requireWs(sttSocket, 'STT');

    // Turn 1: speak and produce audible Thai output so the oscillation breaker
    // remembers the spoken output.
    stt.send(
      JSON.stringify({
        tokens: [
          { text: 'Hello there', is_final: true, language: 'en' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'turn').length >= 1,
      2_500,
      'first turn usage telemetry'
    );

    // Turn 2: feed Turn 1's spoken Thai output straight back into STT.
    // With the echo guard disabled the oscillation circuit breaker must drop it.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'สวัสดีครับผมอยากซื้อกาแฟหนึ่งแก้ว',
            is_final: true,
            language: 'th',
            confidence: 0.88,
            start_ms: 2000,
            end_ms: 3200,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'turn').length >= 2,
      2_500,
      'oscillation drop turn usage telemetry'
    );

    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'session_end').length === 1,
      2_000,
      'session_end telemetry'
    );

    const turns = telemetryEvents(telemetryLines, 'turn');
    assert.equal(turns.length, 2);
    assert.equal(
      turns.filter((turn) => turn.echoDrop === true).length,
      1,
      'only the oscillation-breaker turn must be marked echoDrop=true'
    );
    const secondTurn = turns[1]!;
    assert.equal(secondTurn.echoDrop, true);
    assert.equal(secondTurn.empty, true);
    assert.equal(secondTurn.dropReason, 'echo-oscillation');
    const sessionEnd = telemetryEvents(telemetryLines, 'session_end')[0]!;
    assert.equal(
      sessionEnd.echoDrops,
      1,
      'oscillation breaker drop must increment session_end echoDrops exactly once'
    );
    assert.equal(sessionEnd.droppedTurns, 1);
  } finally {
    restoreTelemetry();
    cleanup();
    for (const ws of sttWss.clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    sttWss.close();
    await closeServer(sttServer);
    await closeServer(server);
  }
});

test('Simultaneous soniox-direct stalls with zero TTS audio auto-seals Clause 1, streams Clause 2 without losing or duplicating text, and reports clauseSeals telemetry', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const ttsFrames: Array<Record<string, unknown>> = [];
  const configStreamIds: string[] = [];
  let sealSeen = false;
  let releaseSealAudio: (() => void) | null = null;

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          ttsFrames.push(msg);
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.model === 'string') {
            configStreamIds.push(msg.stream_id);
            return;
          }
          if (msg.text_end === true) {
            if (!sealSeen) {
              sealSeen = true;
              const sealedStreamId = msg.stream_id;
              releaseSealAudio = () => {
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(
                  JSON.stringify({
                    stream_id: sealedStreamId,
                    audio: Buffer.alloc(4800, 0x33).toString('base64'),
                    audio_end: true,
                  })
                );
              };
              return;
            }
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x34).toString('base64'),
                audio_end: true,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });
  const port = await listenEphemeral(server);

  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry();

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const outputs: Array<{ turnId: number; text: string }> = [];
    const audioByTurn = new Map<number, string[]>();
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_clause_seal',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId) => outputs.push({ turnId, text }),
      onAudioChunk: (chunk, turnId) => {
        const list = audioByTurn.get(turnId) ?? [];
        list.push(chunk);
        audioByTurn.set(turnId, list);
        return true;
      },
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 60,
      maxSettleMs: 200,
      simultaneousFirstAudioSealMs: 40,
    });
    const ws = requireWs(sttWs, 'STT');
    const clause1 = 'สวัสดีครับ, ';
    const clause2 = 'ไปกินข้าวด้วยกันนะครับวันนี้, ';

    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello everyone today I want to order food',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: clause1,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );

    await waitForCondition(
      () => configStreamIds.length === 1 && sealSeen && releaseSealAudio != null,
      2_000,
      'Clause 1 auto-sealed via finishText after first-audio watchdog'
    );

    // Send Clause 2 while Clause 1 is sealed but still waiting for its first/last audio.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: clause2,
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => outputs.some((entry) => entry.text.includes(clause2)),
      1_500,
      'Clause 2 output emitted while Clause 1 sealed'
    );
    await new Promise((r) => setTimeout(r, 20));
    releaseSealAudio!();

    await waitForCondition(
      () => configStreamIds.length >= 2,
      1_500,
      'Clause 2 continuation TTS stream starts after sealed Clause 1 settles'
    );

    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(() => completes.length === 1, 2_500, 'turn complete');
    assert.equal(completes[0]?.empty, false);

    const textByStream = new Map<string, string>();
    for (const frame of ttsFrames) {
      if (typeof frame.stream_id !== 'string') continue;
      if (typeof frame.text !== 'string' || frame.text.length === 0) continue;
      textByStream.set(
        frame.stream_id,
        (textByStream.get(frame.stream_id) ?? '') + frame.text
      );
    }
    assert.equal(textByStream.size, 2, 'Expected exactly 2 clause streams');
    const streamTexts = Array.from(textByStream.values());
    assert.equal(`${streamTexts[0]}${streamTexts[1]}`, `${clause1}${clause2}`);
    assert.equal(configStreamIds.length, 2);
    assert.ok((audioByTurn.get(completes[0]?.turnId ?? 0)?.length ?? 0) >= 2);

    const turnTelemetry = telemetryEvents(telemetryLines, 'turn');
    assert.equal(turnTelemetry.length, 1);
    assert.equal(turnTelemetry[0]?.clauseSeals, 2);
    assert.equal(turnTelemetry[0]?.empty, false);
    assert.equal(
      telemetryLines.some(
        (line) => line.includes(clause1) || line.includes(clause2)
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        completes[0]?.meta?.telemetry ?? {},
        'clauseSeals'
      ),
      false,
      'clauseSeals must remain internal telemetry, not wire contract'
    );
  } finally {
    restoreTelemetry();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Simultaneous soniox-direct that receives first TTS audio within the watchdog window never seals early', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const configStreamIds: string[] = [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.model === 'string') {
            configStreamIds.push(msg.stream_id);
            return;
          }
          if (typeof msg.text === 'string' && msg.text_end === true) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x2a).toString('base64'),
                audio_end: true,
              })
            );
          } else if (typeof msg.text === 'string' && msg.text.length > 0) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x2a).toString('base64'),
                audio_end: false,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });
  const port = await listenEphemeral(server);

  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry();

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const audioTurns: number[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_no_early_seal',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        audioTurns.push(turnId);
        return true;
      },
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 60,
      maxSettleMs: 200,
      simultaneousFirstAudioSealMs: 40,
    });
    const ws = requireWs(sttWs, 'STT');
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello everyone today I want to order food',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'สวัสดีครับ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => audioTurns.length >= 1,
      2_000,
      'first simultaneous audio immediately'
    );
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(completes.length, 0);
    assert.equal(configStreamIds.length, 1, 'no early clause seal / second stream');
    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(() => completes.length === 1, 2_500, 'turn complete');
    assert.equal(completes[0]?.empty, false);
    assert.equal(configStreamIds.length, 1);
    const turnTelemetry = telemetryEvents(telemetryLines, 'turn');
    assert.equal(turnTelemetry.length, 1);
    assert.equal(turnTelemetry[0]?.clauseSeals, 0);
  } finally {
    restoreTelemetry();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Simultaneous soniox-direct flushes short pending Thai text on the 550ms timer without splitting combining marks or trailing leading vowels', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const ttsTextFrames: Array<{ streamId: string; text: string; textEnd: boolean }> =
    [];

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (typeof msg.stream_id !== 'string') return;
          if (typeof msg.text === 'string') {
            ttsTextFrames.push({
              streamId: msg.stream_id,
              text: msg.text,
              textEnd: msg.text_end === true,
            });
          }
          if (typeof msg.text === 'string' && msg.text_end === true) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio_end: true,
              })
            );
          } else if (typeof msg.text === 'string' && msg.text.length > 0) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: Buffer.alloc(4800, 0x2b).toString('base64'),
                audio_end: false,
              })
            );
          }
        });
      } else {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          handleSonioxSttPing(ws, msg);
        });
      }
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_sim_thai_flush_timer',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        simultaneousSpeech: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 60,
      maxSettleMs: 200,
      simultaneousFirstAudioSealMs: 5_000,
    });
    const ws = requireWs(sttWs, 'STT');
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello today I want to order food',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          {
            text: 'สวัสดีครับ, ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        ttsTextFrames.some(
          (frame) => frame.text.length > 0 && frame.textEnd === false
        ),
      2_000,
      'initial simultaneous TTS text frame'
    );

    // Short Thai delta (<24 chars) stays in pendingTtsAppend; timer flushes it
    // after 550ms while holding the trailing leading vowel `เ`.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ไปกินข้าวเ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        ttsTextFrames.filter((frame) => frame.text.length > 0).length >= 2,
      1_500,
      '550ms timer flush of pending Thai prefix'
    );
    const nonEmptyFrames = () =>
      ttsTextFrames.filter((frame) => frame.text.length > 0);
    const startsWithThaiCombiningMark = (text: string): boolean => {
      const code = text.charCodeAt(0);
      return (
        code === 0x0e31 ||
        code === 0x0e33 ||
        (code >= 0x0e34 && code <= 0x0e3a) ||
        (code >= 0x0e47 && code <= 0x0e4e)
      );
    };
    const endsWithThaiLeadingVowel = (text: string): boolean => {
      const code = text.charCodeAt(text.length - 1);
      return code >= 0x0e40 && code <= 0x0e44;
    };
    assert.equal(nonEmptyFrames()[1]?.text, 'ไปกินข้าว');
    assert.equal(endsWithThaiLeadingVowel(nonEmptyFrames()[1]!.text), false);

    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ล้ย',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => nonEmptyFrames().length >= 3,
      1_500,
      '550ms timer flush of held leading vowel with its consonant'
    );
    assert.equal(nonEmptyFrames()[2]?.text, 'เล้ย');
    for (const frame of nonEmptyFrames()) {
      assert.equal(startsWithThaiCombiningMark(frame.text), false);
      assert.equal(endsWithThaiLeadingVowel(frame.text), false);
    }
    assert.equal(
      nonEmptyFrames()
        .map((frame) => frame.text)
        .join(''),
      'สวัสดีครับ, ไปกินข้าวเล้ย'
    );

    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(() => completes.length === 1, 2_500, 'turn complete');
    assert.equal(completes[0]?.empty, false);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Soniox Gemini Polish skips Gemini polish during active Gemini 429 cooldown and emits direct Soniox translation cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) return;
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
        if (msg.type === 'finalize') {
          ws.send(
            JSON.stringify({
              tokens: [
                { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
                {
                  text: 'สวัสดีครับ',
                  is_final: true,
                  language: 'th',
                  source_language: 'en',
                  translation_status: 'translation',
                },
                { text: '<fin>', is_final: true },
              ],
            })
          );
        }
      });
    });
  });
  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_polish_cooldown_skip_key');
  let fetchCalls = 0;
  const restoreMockFetch = withMockFetch(async () => {
    fetchCalls += 1;
    throw new Error('Gemini polish must not fetch during active cooldown');
  });
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    noteGeminiTextError({
      status: 429,
      message: 'You exceeded your current quota',
    });
    assert.equal(isGeminiTextCoolingDown(), true);
    const outputs: string[] = [];
    const replacements: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_polish_cooldown_skip',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'manual',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, _turnId, _langs, options) => {
        outputs.push(text);
        if (options?.replaceText) replacements.push(options.replaceText);
      },
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      canUseGeminiFallback: () => true,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    assert.ok(sttWs, 'Expected STT websocket to connect');
    const startedAt = Date.now();
    controller.onActivityEnd();
    await waitForCondition(
      () => completes.length === 1,
      2_000,
      'polish cooldown direct turn complete'
    );
    assert.equal(completes[0]?.empty, false);
    assert.match(outputs.join(''), /สวัสดีครับ/);
    assert.equal(replacements.length, 0);
    assert.equal(fetchCalls, 0, 'Gemini polish must be skipped during cooldown');
    assert.equal(isGeminiTextCoolingDown(), true);
    assert.ok(
      Date.now() - startedAt < 1_500,
      'Cooldown polish skip must complete without polish latency'
    );
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    resetGeminiTextCooldownForTesting();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('soniox-direct missing-translation fallback still translates via Anthropic cascade while Gemini is cooling down', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) return;
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  const restoreGeminiKey = withGeminiKey('test_soniox_direct_cooldown_gemini_key');
  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-bridge-cascade';
  delete process.env.OPENROUTER_API_KEY;
  const fetchUrls: string[] = [];
  const payloadText = 'สวัสดีครับ';
  const restoreMockFetch = withMockFetch(async (input) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    fetchUrls.push(url);
    if (url.includes('api.anthropic.com')) {
      return new Response(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: payloadText },
        })}\n\nevent: message_stop\ndata: ${JSON.stringify({
          type: 'message_stop',
        })}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    if (url.includes('openrouter.ai')) {
      return new Response(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: payloadText } }],
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    throw new Error(`Unexpected fetch while Gemini cooling down: ${url}`);
  });
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    noteGeminiTextError({
      status: 429,
      message: 'You exceeded your current quota',
    });
    assert.equal(isGeminiTextCoolingDown(), true);
    const outputs: string[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_soniox_direct_cooldown_cascade',
      params: makeBaseParams({
        liveModel: 'soniox-direct',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      trailingSettleMs: 40,
      maxSettleMs: 120,
      waitAfterEndMs: 80,
      canUseGeminiFallback: () => true,
    });
    assert.ok(sttWs, 'Expected STT websocket to connect');
    assert.equal(
      controller.model,
      'soniox-stt-rt-v6+soniox-direct-text'
    );
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      2_500,
      'soniox-direct missing translation cascade fallback turn'
    );
    assert.equal(completes[0]?.empty, false);
    assert.match(outputs.join(''), /สวัสดีครับ/);
    assert.equal(fetchUrls.length, 1);
    assert.match(fetchUrls[0] ?? '', /api\.anthropic\.com/);
    assert.equal(
      fetchUrls.some((url) => url.includes('googleapis.com')),
      false,
      'Gemini must be skipped while cooling down'
    );
    assert.equal(isGeminiTextCoolingDown(), true);
  } finally {
    restoreMockFetch();
    restoreGeminiKey();
    if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
    resetGeminiTextCooldownForTesting();
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

type CapturedTtsStart = {
  turnId: number;
  targetLang: string;
  voice: string;
  initialText: string;
  textEnd?: boolean;
  onAudio: (audioBase64: string) => void;
  onDone: (result: { hadError: boolean; receivedAudio: boolean }) => void;
};

function createDirectTranslatorTestHarness(
  overrides: {
    params?: Partial<SonioxLiveSessionParams>;
    streamTextTranslation?: NonNullable<
      ConnectUnifiedLiveBridgeOptions['streamTextTranslation']
    >;
    streamNativeSpeech?: NonNullable<
      ConnectUnifiedLiveBridgeOptions['streamNativeSpeech']
    >;
    ttsAutoComplete?: boolean;
    ttsReceivedAudio?: boolean;
    resolveFaceToFaceClonedVoice?: (
      sourceLang: LanguageCode
    ) => string | undefined;
  } = {}
) {
  const params = makeBaseParams({
    liveModel: 'soniox-direct',
    liveTts: 'soniox-tts-rt-v2',
    direction: 'en-to-th',
    turnMode: 'auto',
    ...overrides.params,
  });
  const devConfig = resolveServerDevConfig(params.devConfig);
  const outputs: string[] = [];
  const emittedOutputs: Array<{ turnId: number; text: string }> = [];
  const finalOutputs: Array<{
    turnId: number;
    text: string;
    hadAudibleAudio: boolean;
  }> = [];
  const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
  const turnLanguages = new Map<number, LiveTurnLanguagePair>([
    [1, { sourceLang: 'en', targetLang: 'th' }],
    [2, { sourceLang: 'en', targetLang: 'th' }],
  ]);
  const ttsStarts: CapturedTtsStart[] = [];
  const ttsAppendCalls: Array<{ turnId: number; delta: string }> = [];
  const ttsFinishTextCalls: number[] = [];
  const ttsAutoComplete = overrides.ttsAutoComplete ?? true;
  const ttsReceivedAudio = overrides.ttsReceivedAudio ?? true;
  const fakeTtsClient = {
    prewarm: () => {},
    startStream: (streamParams: {
      turnId: number;
      targetLang: string;
      voice: string;
      initialText: string;
      textEnd?: boolean;
      onAudio: (audioBase64: string) => void;
      onDone: (result: {
        hadError: boolean;
        receivedAudio: boolean;
      }) => void;
    }) => {
      const captured: CapturedTtsStart = {
        turnId: streamParams.turnId,
        targetLang: streamParams.targetLang,
        voice: streamParams.voice,
        initialText: streamParams.initialText,
        ...(streamParams.textEnd !== undefined
          ? { textEnd: streamParams.textEnd }
          : {}),
        onAudio: streamParams.onAudio,
        onDone: streamParams.onDone,
      };
      ttsStarts.push(captured);
      if (ttsAutoComplete) {
        queueMicrotask(() => {
          if (ttsReceivedAudio) {
            captured.onAudio(makeFakePcmBase64(4800, 0x22));
          }
          captured.onDone({
            hadError: false,
            receivedAudio: ttsReceivedAudio,
          });
        });
      }
    },
    appendText: (turnId: number, delta: string) => {
      ttsAppendCalls.push({ turnId, delta });
    },
    finishText: (turnId: number) => {
      ttsFinishTextCalls.push(turnId);
    },
    cancelTurn: () => {},
    cancelAll: () => {},
    close: () => {},
  } as unknown as SonioxTtsWebSocketClient;
  const sequencer = new SpokenAudioTurnSequencer({
    emitAudio: () => {},
    emitComplete: () => {},
  });
  const contextTracker = new SonioxSessionContextTracker(
    params.recentContext,
    8
  );
  const echoTracker = new SpokenOutputEchoTracker({
    partnerLang: params.partnerLang,
  });
  const host: LiveTranslatorHost = {
    params,
    gatheringMode: false,
    isClosedOrAborted: () => false,
    getIsTextOnly: () => Boolean(params.textOnly),
    getTone: () => params.tone,
    getEnSpeakerGender: () => params.enSpeakerGender,
    getThSpeakerGender: () => params.thSpeakerGender,
    getSpeakerMemory: () => params.speakerMemory,
    getSessionGlossary: () => '',
    getScenePreset: () => 'everyday',
    getDevConfig: () => devConfig,
    getDevOverrides: () => ({}),
    getSttRegion: () => 'eu',
    resolveGeminiVoiceOverride: () => undefined,
    resolveSonioxVoiceOverride: () => undefined,
    ...(overrides.resolveFaceToFaceClonedVoice
      ? {
          resolveFaceToFaceClonedVoice:
            overrides.resolveFaceToFaceClonedVoice,
        }
      : {}),
    getEffectiveSpeakerMemory: () => params.speakerMemory,
    getKnownCopyThroughTerms: () => [],
    isSimultaneousSpeechActive: () => false,
    getGatheringSpeakerProfile: () => undefined,
    hasActiveOrPendingClonedVoices: () => false,
    contextTracker,
    audioSequencer: sequencer,
    echoTracker,
    getOrCreateSonioxTtsClient: () => fakeTtsClient,
    getExistingSonioxTtsClient: () => fakeTtsClient,
    setTurnLanguages: (turnId, langs) => turnLanguages.set(turnId, langs),
    getTurnLanguages: (turnId) => turnLanguages.get(turnId),
    mergeTurnMeta: () => {},
    emitOutputTranscript: (text, turnId) => {
      outputs.push(text);
      emittedOutputs.push({ turnId, text });
    },
    replaceOutputTranscript: () => {},
    getCurrentSttLagMs: () => 0,
    setFinalOutputText: (turnId, text, hadAudibleAudio) => {
      finalOutputs.push({ turnId, text, hadAudibleAudio });
    },
    emitTurnComplete: (empty, turnId) => {
      completes.push({ turnId, empty });
    },
    emitTurnProgress: () => {},
    emitHealthEvent: () => {},
    emitGuardrailEvent: () => {},
    getPartnerProfile: () => undefined,
    sendAgentText: () => {},
    attachTurnTelemetry: () => {},
    emitTurnTelemetry: () => {},
    emitRuntimeError: () => {},
    reportProviderAuthOrConfigError: () => {},
    isTurnAudioCancelled: () => false,
    markTurnAudioCancelled: () => {},
    pruneCancelledTurnIds: () => {},
    clearClientPlaybackDeadline: () => {},
    resolveLangPairForLane: () => ({ sourceLang: 'en', targetLang: 'th' }),
    reserveLaneFirstAudioBarrier: () => ({
      prevBarrier: Promise.resolve(),
      markReady: () => {},
    }),
  };
  const options: ConnectUnifiedLiveBridgeOptions = {
    apiKey: 'sk_test_direct_translator',
    params,
    isAborted: () => false,
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onAudioChunk: () => true,
    onTurnComplete: () => {},
    onRuntimeError: () => {},
    onRuntimeClose: () => {},
    trailingSettleMs: 1,
    maxSettleMs: 5,
    waitAfterEndMs: 1,
    manualFinalizeSettleMs: 1,
    manualFinalizeMaxSettleMs: 5,
    manualFinalizeWaitEmptyMs: 1,
    ...(overrides.streamTextTranslation !== undefined
      ? { streamTextTranslation: overrides.streamTextTranslation }
      : {}),
    ...(overrides.streamNativeSpeech !== undefined
      ? { streamNativeSpeech: overrides.streamNativeSpeech }
      : {}),
  };
  const translator = createSonioxDirectTurnTranslator(host, options);
  return {
    translator,
    params,
    outputs,
    emittedOutputs,
    finalOutputs,
    completes,
    ttsStarts,
    ttsAppendCalls,
    ttsFinishTextCalls,
  };
}

function makeDispatchedTurnTask(
  turnId: number,
  sourceText: string,
  langs: LiveTurnLanguagePair = { sourceLang: 'en', targetLang: 'th' }
): DispatchedLiveTurnTask {
  return {
    turn: { text: sourceText, reason: 'endpoint' },
    turnId,
    langs,
    cleanedOriginal: sourceText,
    mtInputText: sourceText,
    enqueuedAt: Date.now(),
    sttLagMs: 0,
  };
}

test('soniox-direct fallback: re-entrant onTurnEmpty while fallback is in flight does not kill the active turn as empty', async () => {
  let streamTextCalls = 0;
  const streamTextResolvers: Array<
    (result: StreamLiveTextTranslationResult) => void
  > = [];
  const harness = createDirectTranslatorTestHarness({
    ttsAutoComplete: true,
    streamTextTranslation: () => {
      streamTextCalls += 1;
      return new Promise<StreamLiveTextTranslationResult>((resolve) => {
        streamTextResolvers.push(resolve);
      });
    },
  });
  try {
    harness.translator.onTurnDispatched(
      makeDispatchedTurnTask(1, 'Hello there')
    );
    await waitForCondition(
      () => streamTextCalls === 1,
      1_000,
      'fallback translation start'
    );
    // Duplicate coordinator finalize for the same turn while fallback is still awaiting LLM text.
    harness.translator.onTurnDispatched(
      makeDispatchedTurnTask(1, 'Hello there')
    );
    await new Promise<void>((r) => setTimeout(r, 60));
    assert.equal(
      harness.completes.length,
      0,
      'in-flight fallback must not be finalized empty'
    );
    const resolveStreamText = streamTextResolvers[0];
    if (!resolveStreamText) throw new Error('Expected fallback resolver');
    resolveStreamText({
      producedOutput: true,
      fullText: 'สวัสดีครับ',
      model: 'gemini-4-helium',
      usedFallback: false,
      ttftMs: 5,
      durationMs: 10,
    });
    await waitForCondition(
      () => harness.completes.length === 1,
      1_000,
      'fallback turn completion'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.outputs.join(''), 'สวัสดีครับ');
    assert.equal(harness.finalOutputs.at(-1)?.text, 'สวัสดีครับ');
  } finally {
    harness.translator.dispose();
  }
});

test('soniox-direct onTurnEmpty: partial output already emitted is never finalized empty and pending TTS is finished cleanly', async () => {
  const harness = createDirectTranslatorTestHarness({
    ttsAutoComplete: false,
    streamTextTranslation: async () => ({
      producedOutput: true,
      fullText: 'สวัสดีครับ',
      model: 'gemini-4-helium',
      usedFallback: false,
      ttftMs: 5,
      durationMs: 10,
    }),
  });
  try {
    harness.translator.onTurnDispatched(
      makeDispatchedTurnTask(1, 'Hello there')
    );
    await waitForCondition(
      () => harness.ttsStarts.length === 1,
      1_000,
      'fallback TTS start'
    );
    assert.equal(harness.outputs.join(''), 'สวัสดีครับ');
    // Trailing empty settlement arrives after partial output + TTS already started.
    harness.translator.onTurnDispatched(
      makeDispatchedTurnTask(1, 'Hello there')
    );
    await new Promise<void>((r) => setTimeout(r, 60));
    assert.equal(
      harness.completes.length,
      0,
      'turn with emitted output must not be finalized early'
    );
    assert.deepEqual(harness.ttsFinishTextCalls, [1]);
    assert.equal(harness.outputs.join(''), 'สวัสดีครับ');
    const tts = harness.ttsStarts[0];
    if (!tts) throw new Error('Expected captured TTS start');
    tts.onAudio(makeFakePcmBase64(4800, 0x29));
    tts.onDone({ hadError: false, receivedAudio: true });
    await waitForCondition(
      () => harness.completes.length === 1,
      1_000,
      'turn completion after TTS done'
    );
    assert.equal(harness.completes[0]?.empty, false);
    assert.equal(harness.finalOutputs.at(-1)?.text, 'สวัสดีครับ');
  } finally {
    harness.translator.dispose();
  }
});

test('live bridge: hygiene-dropped turn emits dropReason on turn telemetry and increments session_end droppedTurns', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const sttServer = http.createServer();
  const sttWss = new WebSocketServer({ noServer: true });
  let sttSocket: WebSocket | null = null;
  sttServer.on('upgrade', (_req, socket, head) => {
    sttWss.handleUpgrade(_req, socket, head, (ws) => {
      sttSocket = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const sttPort = await listenEphemeral(sttServer);
  const port = await listenEphemeral(server);

  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry();
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => 'sk_test_valid',
    getGeminiApiKey: () => 'test_live_telemetry_key',
    connectUnified: async (opts) =>
      connectUnifiedLiveBridge({
        ...opts,
        sttCandidateUrls: [`ws://127.0.0.1:${sttPort}/transcribe-websocket`],
      }),
  });

  try {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate?liveModel=gemini-4-helium&liveTts=gemini-3.8-tts&direction=auto&turnMode=auto&binaryAudio=1&binaryTts=1`
    );
    let ready = false;
    ws.on('message', (raw) => {
      const text = wsRawDataToUtf8(raw);
      if (!text.startsWith('{')) return;
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.type === 'ready') ready = true;
    });
    await waitForCondition(() => ready, 2_000, 'ready frame');
    await waitForCondition(() => sttSocket !== null, 2_000, 'STT socket');
    const stt = requireWs(sttSocket, 'STT');

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'hmm',
            is_final: true,
            language: 'en',
            confidence: 0.96,
            start_ms: 0,
            end_ms: 600,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'turn').length >= 1,
      2_500,
      'hygiene drop turn telemetry'
    );
    const turns = telemetryEvents(telemetryLines, 'turn');
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.dropReason, 'hesitation-filler');
    assert.equal(turns[0]!.empty, true);
    assert.equal(turns[0]!.echoDrop, false);

    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
    await waitForCondition(
      () => telemetryEvents(telemetryLines, 'session_end').length === 1,
      2_000,
      'session_end telemetry'
    );
    const sessionEnd = telemetryEvents(telemetryLines, 'session_end')[0]!;
    assert.equal(sessionEnd.turns, 1);
    assert.equal(sessionEnd.emptyTurns, 1);
    assert.equal(sessionEnd.droppedTurns, 1);
    for (const line of telemetryLines) {
      assert.equal(/hmm/i.test(line), false);
      assert.equal(line.includes('"transcript"'), false);
    }
  } finally {
    restoreTelemetry();
    cleanup();
    for (const ws of sttWss.clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    sttWss.close();
    await closeServer(sttServer);
    await closeServer(server);
  }
});

test('Face-to-Face persistent enVoiceId speaks from turn #1 without ephemeral enrollment, is not deleted on close, while unset th slot still auto-clones ephemerally', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const pendingPosts = new Map<
    string,
    { name: string; resolve: (response: Response) => void }
  >();
  const postSlots: string[] = [];
  const deletedVoiceIds: string[] = [];

  const restoreMockFetch = withMockFetch(async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.endsWith('/v1/voices')) {
      const form = init?.body as FormData | undefined;
      const rawName = form?.get('name');
      const name = typeof rawName === 'string' ? rawName : '';
      const slot = name.includes('f2f-th')
        ? 'f2f-th'
        : name.includes('f2f-partner')
        ? 'f2f-partner'
        : 'unknown';
      postSlots.push(slot);
      return new Promise<Response>((resolve) => {
        pendingPosts.set(slot, { name, resolve });
      });
    }
    if (method === 'DELETE') {
      const id = url.split('/').pop() ?? '';
      deletedVoiceIds.push(decodeURIComponent(id));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  });

  const releaseClone = async (slot: string, id: string) => {
    await waitForCondition(
      () => pendingPosts.has(slot),
      2_000,
      `clone POST for ${slot}`
    );
    const pending = pendingPosts.get(slot)!;
    pendingPosts.delete(slot);
    pending.resolve(
      new Response(
        JSON.stringify({
          id,
          name: pending.name,
          models: [{ model: 'tts-rt-v2', status: 'ready' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
  };

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_persistent',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: true,
        enVoiceId: 'voice_saved_partner',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      voiceCloneClientOptions: {
        baseUrl: 'https://voice-persistent.test',
        pollIntervalMs: 15,
        pollTimeoutMs: 2_000,
      },
      streamTextTranslation: async (p) => {
        const source = p.sourceText ?? '';
        const out = /Täna on Tallinnas/.test(source)
          ? 'วันนี้อากาศที่ทาลลินน์ดีมากและเราทุกคนยินดีมากที่ได้อยู่ที่นี่ด้วยกันครับ'
          : /วันนี้อากาศดีมาก/.test(source)
          ? 'Täna on väga ilus ilm ja mul on väga hea meel, et sain siia kõigi teie juurde tulla.'
          : /ขอบคุณมากนะคะ/.test(source)
          ? 'Suur aitäh teile kõigile, et aitasite täna kõige selle juures nii hoolivalt kaasa.'
          : 'คืนนี้พวกเราไปทานอาหารเย็นที่ร้านอาหารด้วยกันไหมครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Persistent Face-to-Face STT');

    // Clean PCM for partner [0..5000ms] and Thai speaker [5000..10000ms].
    sendSinePcmAudio(controller, 125, 5000);
    sendSinePcmAudio(controller, 220, 5000);

    // Turn 1 (partner -> TH) MUST already use the saved persistent voice.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'turn 1');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 1,
      2_000,
      'turn 1 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[0]?.voice,
      'voice_saved_partner',
      'Turn #1 partner TTS must use the persistent saved voice UUID immediately'
    );
    // Partner slot is persistent and must never trigger ephemeral enrollment.
    assert.deepEqual(postSlots, []);

    // Turn 2 (TH -> partner): Thai slot is unset -> still auto-clones ephemerally.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 3_000, 'turn 2');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 2,
      2_000,
      'turn 2 TTS start'
    );
    assert.equal(harness.ttsStartConfigs[1]?.voice, 'Grace');
    assert.deepEqual(postSlots, ['f2f-th']);

    await releaseClone('f2f-th', 'voice_ephemeral_th');
    await waitForCondition(
      () => controller?.getUsageStats?.()?.gatheringClones === 1,
      2_000,
      'Thai ephemeral clone ready'
    );

    // Turn 3 (TH -> partner) must use the ephemeral Thai cloned voice UUID.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ขอบคุณมากนะคะที่ช่วยดูแลทุกอย่างวันนี้',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 10000,
            end_ms: 11500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 3_000, 'turn 3');
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 3,
      2_000,
      'turn 3 TTS start'
    );
    assert.equal(harness.ttsStartConfigs[2]?.voice, 'voice_ephemeral_th');
    assert.deepEqual(postSlots, ['f2f-th']);

    controller.close();
    controller = null;
    await waitForCondition(
      () => deletedVoiceIds.includes('voice_ephemeral_th'),
      2_000,
      'ephemeral Thai face-to-face voice deleted on close()'
    );
    assert.equal(
      deletedVoiceIds.includes('voice_saved_partner'),
      false,
      'Persistent saved voice must never be deleted by ephemeral cleanupAll()'
    );
    assert.deepEqual(deletedVoiceIds, ['voice_ephemeral_th']);
  } finally {
    restoreMockFetch();
    controller?.close();
    await harness.close();
  }
});

test('Unified Live Bridge keeps Estonian Auto Live turns tagged fi/en on Latin tokens and routes them et -> th', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_et_latin_tags',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        const out =
          'สวัสดีครับ ยินดีที่ได้รู้จักครับ วันนี้อากาศดีมากเลยนะครับ';
        p.onTextDelta(out);
        return {
          producedOutput: true,
          fullText: out,
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 1,
          durationMs: 2,
        };
      },
    });

    const ws = requireWs(sttWs, 'ET Latin-tag STT');
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere hommikust, ',
            is_final: true,
            language: 'fi',
            confidence: 0.55,
            start_ms: 0,
            end_ms: 600,
          },
          {
            text: 'Bolt tuleb varsti ',
            is_final: true,
            language: 'en',
            confidence: 0.55,
            start_ms: 600,
            end_ms: 1300,
          },
          {
            text: 'koju.',
            is_final: true,
            language: 'fi',
            confidence: 0.55,
            start_ms: 1300,
            end_ms: 1800,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );

    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'ET Latin-tag turn complete'
    );
    assert.equal(completes[0]?.empty, false);
    assert.equal(completes[0]?.meta?.sourceLang, 'et');
    assert.equal(completes[0]?.meta?.targetLang, 'th');
    assert.equal(streamCalls.length, 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Face-to-Face voiceMatch=1 locks acoustic Soniox preset voices per slot, emits zero-PII telemetry, and makes zero clone calls', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const enrollCalls: string[] = [];
  const fakeVoiceManager = {
    enrollSpeakerVoice: (speakerId: string) => {
      enrollCalls.push(speakerId);
      return true;
    },
    cleanupAll: async () => {},
  } as unknown as SonioxEphemeralVoiceManager;

  const { lines: telemetryLines, restore: restoreTelemetry } =
    captureKhuuTelemetry({ forwardOtherLogs: true });

  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    const completes: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_f2f_voice_match',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveTts: 'soniox-tts-rt-v2',
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: false,
        voiceAutoMatch: true,
      }),
      voiceManager: fakeVoiceManager,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.port}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out =
          p.targetLang === 'th'
            ? 'สวัสดีค่ะ วันนี้อากาศดีมากเลยค่ะ'
            : 'Tere, täna on väga ilus ilm.';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const stt = requireWs(harness.getSttWs(), 'Voice-match F2F STT');
    // Partner: 90 Hz low/calm male; Thai speaker: 220 Hz female.
    sendSinePcmAudio(controller, 90, 5000);
    sendSinePcmAudio(controller, 220, 5000);

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.',
            is_final: true,
            language: 'et',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 5000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'voice-match turn 1'
    );
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 1,
      2_000,
      'voice-match turn 1 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[0]?.voice,
      'Bohdan',
      'Estonian low/calm male speaker locks closest European preset Bohdan'
    );

    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 5000,
            end_ms: 10000,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 2,
      3_000,
      'voice-match turn 2'
    );
    await waitForCondition(
      () => harness.ttsStartConfigs.length === 2,
      2_000,
      'voice-match turn 2 TTS start'
    );
    assert.equal(
      harness.ttsStartConfigs[1]?.voice,
      'Mai',
      'Thai 220 Hz female speaker locks deterministic Southeast Asian preset'
    );
    assert.equal(enrollCalls.length, 0, 'No clone calls when autoClone is off');

    const presetEvents = telemetryEvents(telemetryLines, 'voice_preset_matched');
    assert.equal(presetEvents.length, 2);
    assert.equal(presetEvents[0]?.slot, 'f2f-partner');
    assert.equal(presetEvents[0]?.voice, 'Bohdan');
    assert.equal(presetEvents[0]?.src, 'et');
    assert.equal(presetEvents[1]?.slot, 'f2f-th');
    assert.equal(presetEvents[1]?.voice, 'Mai');
    assert.equal(presetEvents[1]?.src, 'th');
    for (const event of presetEvents) {
      const serialized = JSON.stringify(event);
      assert.equal(serialized.includes('Täna on'), false);
      assert.equal(serialized.includes('วันนี้อากาศ'), false);
      assert.equal(serialized.includes('Speaker'), false);
    }
  } finally {
    restoreTelemetry();
    controller?.close();
    await harness.close();
  }
});

test('playback_progress audioEnded with unknown turnId settles and clears open agent_text maps cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttFrames: Array<Record<string, unknown>> = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        sttFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_unknown_end',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttVerifyTimeoutMs: 100,
      sttPingIntervalMs: 10_000,
    });
    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');
    controller.onPlaybackProgress?.({
      turnId: 7,
      text: 'สวัสดีครับ',
      playedMs: 0,
      durationMs: 1000,
      characterIndex: 0,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length === 1,
      1_000,
      'agent_text progress chunk'
    );
    // Unknown turnId + audioEnded (no speakingTurnId because textOnly) settles all opens.
    controller.onPlaybackProgress?.({ audioEnded: true });
    await waitForCondition(
      () => agentFrames().length === 2,
      1_000,
      'agent_text settled end on unknown turnId audioEnded'
    );
    assert.deepEqual(agentFrames()[1], {
      type: 'agent_text',
      text: '',
      end_of_segment: true,
    });
    // Late progress for already-settled turn must not leak or reopen a segment.
    controller.onPlaybackProgress?.({
      turnId: 7,
      text: 'สวัสดีครับ',
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: 10,
      audioEnded: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(agentFrames().length, 2);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('parallel TTS prewarm opens the Soniox TTS socket during STT handshake (before onSttConnected)', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let ttsUpgradedAt = 0;
  let sttUpgradedAt = 0;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ttsUpgradedAt = Date.now();
        return;
      }
      sttUpgradedAt = Date.now();
      // Intentionally do not reply to the handshake ping so STT connect waits
      // for its verify timeout; TTS prewarm must still complete in parallel.
      ws.on('message', () => {});
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_parallel_tts_prewarm',
      params: makeBaseParams({
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        textOnly: false,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      sttVerifyTimeoutMs: 250,
      sttConnectTimeoutMs: 1_000,
    });
    assert.ok(sttUpgradedAt > 0, 'STT socket should have connected');
    assert.ok(
      ttsUpgradedAt > 0,
      'TTS socket must prewarm in parallel with the STT handshake'
    );
    assert.ok(
      ttsUpgradedAt <= Date.now(),
      'TTS connection should be established before connect returns'
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('soniox_sts_v6 Fast Direct deterministically audits and fixes Thai male elder register particles', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const mockStt = await createMockSonioxSttServer();
  const outputs: string[] = [];
  const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_fast_direct_thai_register',
      params: makeBaseParams({
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        partnerProfile: {
          politeParticle: 'kha',
          register: 'formal',
          customGlossary: {},
          relationshipPreset: 'elder',
        },
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text) => outputs.push(text),
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [mockStt.wsUrl],
      trailingSettleMs: 30,
      maxSettleMs: 100,
    });
    const sttWs = requireWs(mockStt.getClientSocket(), 'STT');
    // Male English speaker (elder preset) must never be emitted with female ค่ะ.
    sttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', translation_status: 'original' },
          {
            text: 'สวัสดีค่ะ',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'fast direct turn complete');
    assert.equal(outputs.join(''), 'สวัสดีครับ');
    assert.equal(completes[0]?.empty, false);
    const stats = controller.getUsageStats?.();
    assert.equal(stats?.sttLangHist?.en, 1);
    assert.equal(typeof stats?.sttProcLagMsMax, 'number');
  } finally {
    controller?.close();
    await mockStt.close();
  }
});

test('bridge counts stray explicit third-language noise tokens in usage stats', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const mockStt = await createMockSonioxSttServer();
  const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_stray_noise_stats',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [mockStt.wsUrl],
    });
    const sttWs = requireWs(mockStt.getClientSocket(), 'STT');
    sttWs.send(
      JSON.stringify({
        tokens: [
          { text: 'Xin chào', is_final: true, language: 'vi', confidence: 0.99 },
          { text: 'Gracias', is_final: true, language: 'es', confidence: 0.98 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => (controller?.getUsageStats?.()?.strayNoiseTokens ?? 0) >= 2,
      2_000,
      'stray noise counter increments'
    );
    assert.ok(
      (controller.getUsageStats?.()?.strayNoiseTokens ?? 0) >= 2,
      'explicit third-language noise tokens must increment strayNoiseTokens'
    );
    assert.equal(
      completes.length,
      0,
      'stray third-language noise must never complete a turn'
    );
  } finally {
    controller?.close();
    await mockStt.close();
  }
});

test('Tabletop Thai playback drops near-match mutated echo while genuine short human Thai replies (ได้ครับ / ครับ) dispatch cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) return;
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      echoFiltered?: boolean;
    }> = [];
    const inputTranscripts: Array<{ text: string; turnId: number }> = [];
    const mtInputs: string[] = [];
    const healthEvents: LiveHealthEvent[] = [];
    const ttsThaiOutput = 'วันนี้อากาศดีมากเลยนะ';
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_tabletop_echo',
      params: makeBaseParams({
        direction: 'auto',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId) =>
        inputTranscripts.push({ text, turnId }),
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, echoFiltered: meta?.echoFiltered }),
      onHealthEvent: (event) => healthEvents.push(event),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        const utterance = extractUtterance(p.turnPrompt);
        mtInputs.push(utterance);
        const out = /weather/i.test(utterance)
          ? ttsThaiOutput
          : /ได้/.test(utterance)
          ? 'Sure.'
          : 'Yes.';
        p.onTextDelta(out);
        return {
          producedOutput: true,
          fullText: out,
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(4800, 0x44));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });
    const stt = requireWs(sttWs, 'Tabletop STT');

    // Turn 1: English partner speaks; tabletop plays Thai TTS output.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'The weather is really nice today',
            is_final: true,
            language: 'en',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 1500,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 3_000, 'tabletop turn 1 complete');
    assert.equal(completes[0]?.empty, false);
    assert.ok(mtInputs.some((text) => /weather/i.test(text)));
    controller.onPlaybackState?.({
      state: 'started',
      turnId: completes[0].turnId,
      remainingMs: 2500,
      hardwareTailMs: 200,
    });

    // Mutated near-match echo of the Thai TTS (adds คะ) during playback must drop as echo.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: `${ttsThaiOutput}คะ`,
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 1500,
            end_ms: 2800,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => (controller?.getUsageStats?.()?.echoDrops ?? 0) >= 1,
      2_000,
      'tabletop mutated echo drop'
    );
    assert.equal(
      mtInputs.some((text) => text.includes(`${ttsThaiOutput}คะ`)),
      false,
      'mutated near-match echo must never reach MT'
    );

    // Genuine short human Thai reply during playback dispatches cleanly.
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ได้ครับ',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 2800,
            end_ms: 3400,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_500, 'tabletop ได้ครับ dispatch');
    assert.equal(completes[1]?.empty, false);
    assert.notEqual(completes[1]?.echoFiltered, true);
    assert.ok(
      mtInputs.some((text) => text.includes('ได้ครับ')),
      'genuine Thai reply ได้ครับ must reach MT'
    );

    // Another short polite reply right after playback ends must dispatch too.
    controller.onPlaybackState?.({
      state: 'ended',
      turnId: completes[0].turnId,
      hardwareTailMs: 200,
    });
    stt.send(
      JSON.stringify({
        tokens: [
          {
            text: 'ครับ',
            is_final: true,
            language: 'th',
            confidence: 0.95,
            start_ms: 3400,
            end_ms: 3900,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 3, 2_500, 'tabletop ครับ dispatch');
    assert.equal(completes[2]?.empty, false);
    assert.ok(
      mtInputs.some((text) => text.includes('ครับ') && !text.includes('ได้ครับ')),
      'genuine short Thai reply ครับ must reach MT'
    );
    assert.equal(
      healthEvents.some((event) => event.code === 'echo_leak'),
      false,
      'near-match echo and genuine short replies must not trip echo_leak'
    );
    assert.ok(inputTranscripts.length >= 2);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Auto-mode onEchoDropped settles held echo fragments via microtask cleanup and following turns continue cleanly', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const sttServer = await createMockSonioxSttServer();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    const inputTranscripts: Array<{
      text: string;
      turnId: number;
      meta?: LiveInputTranscriptMeta;
    }> = [];
    const mtUtterances: string[] = [];
    const echoOutput = 'อร่อยมาก';
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_echo_drop_microtask',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        direction: 'en-to-th',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId, meta) =>
        inputTranscripts.push({ text, turnId, meta }),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [sttServer.wsUrl],
      streamTextTranslation: async (p) => {
        mtUtterances.push(extractUtterance(p.turnPrompt));
        p.onTextDelta(echoOutput);
        return {
          producedOutput: true,
          fullText: echoOutput,
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
      streamNativeSpeech: async (p) => {
        p.onAudioChunk(makeFakePcmBase64(4800, 0x22));
        return {
          emittedAudio: true,
          totalBytes: 4800,
          chunkCount: 1,
          model: 'gemini-3.8-flash-tts',
        };
      },
    });
    const ws = requireWs(sttServer.getClientSocket(), 'Echo cleanup STT');

    // Turn 1 produces echo-tracked Thai audio.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'The soup is very delicious',
            is_final: true,
            language: 'en',
            confidence: 0.95,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'turn 1 complete with audio'
    );
    assert.equal(completes[0]?.empty, false);
    assert.ok(inputTranscripts.some((frame) => frame.text.includes('delicious')));
    controller.onPlaybackState?.({
      state: 'started',
      turnId: completes[0].turnId,
      remainingMs: 1500,
      hardwareTailMs: 250,
    });
    const mtCountAfterTurn1 = mtUtterances.length;
    const inputCountAfterTurn1 = inputTranscripts.length;
    assert.equal(mtCountAfterTurn1, 1);

    // Held echo fragment: playback is active so captions stay buffered and the
    // dropped echo emits no turnComplete; queueMicrotask clears per-turn state.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: echoOutput,
            is_final: true,
            language: 'th',
            confidence: 0.95,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => controller?.getUsageStats?.()?.echoDrops === 1,
      1_500,
      'held echo drop counted'
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(completes.length, 1, 'held echo fragment emits no turnComplete');
    assert.equal(mtUtterances.length, mtCountAfterTurn1, 'echo never reaches MT');
    assert.equal(
      inputTranscripts.length,
      inputCountAfterTurn1,
      'held echo captions are never emitted to the client'
    );
    const statsAfterHeld = controller.getUsageStats?.();
    assert.equal(statsAfterHeld?.echoDrops, 1);
    assert.equal(statsAfterHeld?.turns, 1);
    assert.equal(statsAfterHeld?.droppedTurns, 0);

    // Following genuine reply (while still in echo-risk hold) dispatches from its
    // buffered caption and still completes with its own turn id.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Thank you',
            is_final: true,
            language: 'en',
            confidence: 0.95,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 2,
      3_000,
      'genuine reply after held echo completes'
    );
    assert.equal(completes[1]?.empty, false);
    assert.notEqual(completes[1]?.meta?.echoFiltered, true);
    assert.ok(mtUtterances.some((utterance) => utterance.includes('Thank you')));
    assert.ok(inputTranscripts.some((frame) => frame.text.includes('Thank you')));
    const statsAfterReply = controller.getUsageStats?.();
    assert.equal(statsAfterReply?.echoDrops, 1);
    assert.equal(statsAfterReply?.turns, 2);
    assert.equal(statsAfterReply?.droppedTurns, 0);

    // A second held echo fragment after a following turn drops and cleans up
    // independently without corrupting per-turn maps or the earlier turn.
    controller.onPlaybackState?.({
      state: 'started',
      turnId: completes[1].turnId,
      remainingMs: 1500,
      hardwareTailMs: 250,
    });
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: echoOutput,
            is_final: true,
            language: 'th',
            confidence: 0.95,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => controller?.getUsageStats?.()?.echoDrops === 2,
      1_500,
      'second held echo drop counted'
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(completes.length, 2);
    assert.equal(controller.getUsageStats?.()?.echoDrops, 2);
    assert.equal(controller.getUsageStats?.()?.turns, 2);
    assert.equal(
      inputTranscripts.some((frame) => frame.text.includes(echoOutput)),
      false
    );
  } finally {
    controller?.close();
    await sttServer.close();
  }
});

test('agent_text missing audioEnded: safety timer fires exactly once, closes the segment cleanly, and clears per-turn state', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        sttFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_safety',
      params: makeBaseParams({
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      streamTextTranslation: async (p) => {
        p.onTextDelta('สวัสดีครับ');
        return {
          producedOutput: true,
          fullText: 'สวัสดีครับ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
    });
    const ws = requireWs(sttWs, 'Safety-timer STT');
    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');

    // Open an agent_text segment for turn 1 BEFORE server turnComplete so the
    // completion path schedules the safety timer (simulating a lost client audioEnded).
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 200,
      durationMs: 1000,
      characterIndex: 2,
      audioEnded: false,
    });
    await waitForCondition(() => agentFrames().length === 1, 1_000, 'open agent_text chunk');
    assert.equal(agentFrames()[0]?.end_of_segment, false);

    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Hello', is_final: true, language: 'en', confidence: 0.95 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 1, 2_000, 'turn 1 complete');
    assert.equal(completes[0]?.empty, false);
    assert.equal(
      agentFrames().some((frame) => frame.end_of_segment === true),
      false,
      'agent_text must stay open while the client audio has not ended'
    );

    // The safety timer fires after ~3s and closes the open segment once.
    await waitForCondition(
      () => agentFrames().some((frame) => frame.end_of_segment === true),
      4_500,
      'agent_text safety timer close'
    );
    const endFrames = () =>
      agentFrames().filter((frame) => frame.end_of_segment === true);
    assert.equal(endFrames().length, 1);
    assert.deepEqual(endFrames()[0], {
      type: 'agent_text',
      text: '',
      end_of_segment: true,
    });
    assert.equal(controller.getUsageStats?.()?.agentTextSafetyFires, 1);

    // Late progress after safety close must be ignored (per-turn maps cleaned up),
    // and must not emit another chunk/trailer or schedule a second safety timer.
    const framesAfterClose = agentFrames().length;
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 900,
      durationMs: 1000,
      characterIndex: 9,
      audioEnded: false,
    });
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'สวัสดีครับ',
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: 9,
      audioEnded: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(agentFrames().length, framesAfterClose);
    assert.equal(controller.getUsageStats?.()?.agentTextSafetyFires, 1);

    // A subsequent turn with no open agent_text completes without any extra trailer.
    ws.send(
      JSON.stringify({
        tokens: [
          { text: 'Thank you', is_final: true, language: 'en', confidence: 0.95 },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(() => completes.length === 2, 2_000, 'turn 2 complete');
    assert.equal(agentFrames().length, framesAfterClose);
    assert.equal(endFrames().length, 1);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('agent_text out-of-order playback_progress (turn 2 before turn 1, late frame after end) never leaks across turns or duplicates the final trailer', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return;
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        sttFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_ooo',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttVerifyTimeoutMs: 100,
      sttPingIntervalMs: 10_000,
    });
    requireWs(sttWs, 'Out-of-order STT');
    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');
    const turn1Text = 'one two three four five six seven eight nine ten';
    const turn2Text = 'alpha beta gamma delta epsilon zeta eta theta';
    const chunkFor = (
      text: string,
      playedMs: number,
      characterIndex: number
    ) => {
      const target = resolveAgentTextTargetChars({
        text,
        event: { playedMs, durationMs: 5000, audioEnded: false },
        playedChars: characterIndex,
        targetLang: 'en',
      });
      return text.slice(0, Math.min(text.length, target));
    };
    const turn2FirstChunk = chunkFor(turn2Text, 200, 2);
    const turn1FirstChunk = chunkFor(turn1Text, 300, 3);
    assert.ok(turn2FirstChunk.length < turn2Text.length);
    assert.ok(turn1FirstChunk.length < turn1Text.length);

    // Turn 2 reports playback progress BEFORE turn 1 (parallel pipeline completion order).
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: turn2Text,
      playedMs: 200,
      durationMs: 5000,
      characterIndex: 2,
      audioEnded: false,
    });
    await waitForCondition(() => agentFrames().length === 1, 1_000, 'turn 2 chunk');
    assert.equal(agentFrames()[0]?.text, turn2FirstChunk);
    assert.ok(!String(agentFrames()[0]?.text).includes('one'));

    // Turn 1 opens its own independent offset on the shared segment.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: turn1Text,
      playedMs: 300,
      durationMs: 5000,
      characterIndex: 3,
      audioEnded: false,
    });
    await waitForCondition(() => agentFrames().length === 2, 1_000, 'turn 1 chunk');
    const turn1First = agentFrames()[1]?.text;
    assert.equal(turn1First, turn1FirstChunk);
    assert.ok(!String(turn1First).includes('alpha'));

    // Turn 2 ends while turn 1 is still open: suffix must stream, but shared segment
    // must remain open (no premature end_of_segment).
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: turn2Text,
      playedMs: 5000,
      durationMs: 5000,
      characterIndex: turn2Text.length,
      audioEnded: true,
    });
    await waitForCondition(
      () => agentFrames().length === 3,
      1_000,
      'turn 2 suffix'
    );
    assert.equal(
      agentFrames()[2]?.text,
      turn2Text.slice(turn2FirstChunk.length)
    );
    assert.equal(
      agentFrames().some((frame) => frame.end_of_segment === true),
      false,
      'turn 2 end must not close the segment while turn 1 is still open'
    );

    // Turn 1 ends: remaining suffix flushed with end_of_segment=true closes once.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: turn1Text,
      playedMs: 5000,
      durationMs: 5000,
      characterIndex: turn1Text.length,
      audioEnded: true,
    });
    await waitForCondition(
      () => agentFrames().filter((frame) => frame.end_of_segment === true).length === 1,
      1_000,
      'single final closing frame'
    );
    assert.deepEqual(agentFrames()[3], {
      type: 'agent_text',
      text: turn1Text.slice(turn1FirstChunk.length),
      end_of_segment: true,
    });
    assert.equal(agentFrames().length, 4);

    // Late frames after both turns ended must be ignored with zero extra output.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: turn1Text,
      playedMs: 400,
      durationMs: 1000,
      characterIndex: 4,
      audioEnded: false,
    });
    controller.onPlaybackProgress?.({
      turnId: 1,
      text: turn1Text,
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: turn1Text.length,
      audioEnded: true,
    });
    controller.onPlaybackProgress?.({
      turnId: 2,
      text: turn2Text,
      playedMs: 1000,
      durationMs: 1000,
      characterIndex: turn2Text.length,
      audioEnded: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(agentFrames().length, 4);
    assert.equal(
      agentFrames().filter((frame) => frame.end_of_segment === true).length,
      1
    );
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('agent_text early audioEnded before server turnComplete closes once on non-simultaneous Pro and Fast pipelines', async () => {
  const runScenario = async (liveModel: 'gemini-4-helium' | 'soniox_sts_v6') => {
    resetSonioxSttRegionPreferenceForTests();
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    const sttFrames: Array<Record<string, unknown>> = [];
    let sttWs: WebSocket | null = null;
    server.on('upgrade', (_req, socket, head) => {
      wss.handleUpgrade(_req, socket, head, (ws) => {
        sttWs = ws;
        ws.on('message', (raw, isBinary) => {
          if (isBinary) return;
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          sttFrames.push(msg);
          handleSonioxSttPing(ws, msg);
        });
      });
    });
    const port = await listenEphemeral(server);
    let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
    try {
      const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
      const outputEvents: Array<{ turnId: number; text: string }> = [];
      const translationGate: { release?: () => void } = {};
      const isPro = liveModel === 'gemini-4-helium';
      controller = await connectUnifiedLiveBridge({
        apiKey: `sk_test_early_audio_ended_${liveModel}`,
        params: makeBaseParams({
          direction: 'en-to-th',
          turnMode: 'auto',
          liveModel,
          liveTts: 'gemini-3.8-tts',
          textOnly: true,
        }),
        isAborted: () => false,
        onInputTranscript: () => {},
        onOutputTranscript: (text, turnId) => {
          if (text) outputEvents.push({ turnId, text });
        },
        onAudioChunk: () => true,
        onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
        trailingSettleMs: isPro ? undefined : 140,
        maxSettleMs: isPro ? undefined : 400,
        ...(isPro
          ? {
              streamTextTranslation: async (p) => {
                p.onTextDelta('สวัสดีครับ');
                await new Promise<void>((resolve) => {
                  translationGate.release = resolve;
                });
                return {
                  producedOutput: true,
                  fullText: 'สวัสดีครับ',
                  model: 'gemini-4-helium',
                  usedFallback: false,
                  ttftMs: 2,
                  durationMs: 4,
                };
              },
            }
          : {}),
      });
      const ws = requireWs(sttWs, `${liveModel} STT`);
      const agentFrames = () =>
        sttFrames.filter((frame) => frame.type === 'agent_text');

      if (isPro) {
        ws.send(
          JSON.stringify({
            tokens: [
              { text: 'Hello', is_final: true, language: 'en', confidence: 0.95 },
              { text: '<end>', is_final: true },
            ],
          })
        );
      } else {
        // Fast (Soniox direct): <end> dispatches the turn, then the trailing
        // translation token emits output while the settle timer keeps turnComplete pending.
        ws.send(
          JSON.stringify({
            tokens: [
              {
                text: 'Hello',
                is_final: true,
                language: 'en',
                translation_status: 'original',
                confidence: 0.95,
              },
              { text: '<end>', is_final: true },
            ],
          })
        );
      }
      if (isPro) {
        await waitForCondition(
          () => typeof translationGate.release === 'function',
          2_000,
          `${liveModel} translation started`
        );
      } else {
        ws.send(
          JSON.stringify({
            tokens: [
              {
                text: 'สวัสดีครับ',
                is_final: true,
                language: 'th',
                source_language: 'en',
                translation_status: 'translation',
              },
            ],
          })
        );
        await waitForCondition(
          () => outputEvents.some((event) => event.text.includes('สวัสดีครับ')),
          2_000,
          `${liveModel} translation emitted before turnComplete`
        );
      }
      const turnId = outputEvents[0]!.turnId;
      assert.equal(completes.length, 0, 'output must arrive before server turnComplete');

      // Client drains playback before server turnComplete: close agent_text once.
      controller.onPlaybackProgress?.({
        turnId,
        text: 'สวัสดีครับ',
        playedMs: 1000,
        durationMs: 1000,
        characterIndex: 'สวัสดีครับ'.length,
        audioEnded: true,
      });
      await waitForCondition(
        () => agentFrames().some((frame) => frame.end_of_segment === true),
        1_000,
        `${liveModel} early audioEnded trailer`
      );
      assert.equal(
        agentFrames().filter((frame) => frame.end_of_segment === true).length,
        1
      );

      if (isPro) {
        translationGate.release?.();
      }
      await waitForCondition(() => completes.length === 1, 2_000, `${liveModel} turnComplete`);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(completes[0]?.turnId, turnId);
      assert.equal(completes[0]?.empty, false);
      assert.equal(
        agentFrames().filter((frame) => frame.end_of_segment === true).length,
        1,
        `${liveModel} must not emit a duplicate final agent_text trailer`
      );
      assert.equal(controller.getUsageStats?.()?.agentTextSafetyFires, 0);
      assert.deepEqual(agentFrames(), [
        {
          type: 'agent_text',
          text: 'สวัสดีครับ',
          end_of_segment: true,
        },
      ]);
    } finally {
      controller?.close();
      wss.close();
      await closeServer(server);
    }
  };

  await runScenario('gemini-4-helium');
  await runScenario('soniox_sts_v6');
});

type SonioxVoiceMatrixModel =
  | 'soniox-direct'
  | 'soniox_gemini_polish'
  | 'soniox_sts_v6';

function createFakeFaceToFaceVoiceManager(
  options: {
    enrollResult?: boolean;
    trackCleanup?: boolean;
  } = {}
) {
  const enrollResult = options.enrollResult ?? true;
  const enrollments: Array<{
    slot: string;
    pcmBytes: number;
    sampleRate: number;
    callbacks: SonioxVoiceEnrollCallbacks;
  }> = [];
  let cleanupCalls = 0;
  const manager = {
    enrollSpeakerVoice: (
      speakerId: string,
      pcm16: Buffer | Uint8Array,
      sampleRate: number,
      callbacks?: SonioxVoiceEnrollCallbacks
    ) => {
      enrollments.push({
        slot: speakerId,
        pcmBytes: pcm16.byteLength,
        sampleRate,
        callbacks: callbacks ?? {},
      });
      return enrollResult;
    },
    cleanupAll: async () => {
      if (options.trackCleanup) {
        cleanupCalls += 1;
      }
    },
  } as unknown as SonioxEphemeralVoiceManager;
  return {
    manager,
    enrollments,
    get cleanupCalls() {
      return cleanupCalls;
    },
  };
}

async function runSonioxFaceToFaceVoiceMatrixScenario(params: {
  liveModel: SonioxVoiceMatrixModel;
  gatheringAutoClone: boolean;
  voiceAutoMatch: boolean;
  enVoiceId?: string;
  thVoiceId?: string;
  withAudio?: boolean;
  combinedAutoClone?: boolean;
}): Promise<{
  voices: string[];
  enrollments: Array<{
    slot: string;
    pcmBytes: number;
    sampleRate: number;
    callbacks: SonioxVoiceEnrollCallbacks;
  }>;
  cloneReadyCount: () => number;
}> {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createFaceToFaceLiveHarness();
  const fakeVoice = createFakeFaceToFaceVoiceManager();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: `sk_test_voice_matrix_${params.liveModel}_${params.voiceAutoMatch}_${params.gatheringAutoClone}_${params.combinedAutoClone ? 'combined' : 'plain'}`,
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        liveModel: params.liveModel,
        liveTts: 'soniox-tts-rt-v2',
        enSpeakerGender: 'male',
        thSpeakerGender: 'female',
        gatheringMode: false,
        gatheringAutoClone: params.gatheringAutoClone,
        voiceAutoMatch: params.voiceAutoMatch,
        ...(params.enVoiceId ? { enVoiceId: params.enVoiceId } : {}),
        ...(params.thVoiceId ? { thVoiceId: params.thVoiceId } : {}),
      }),
      voiceManager: params.gatheringAutoClone ? fakeVoice.manager : undefined,
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${harness.port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.port}/tts-websocket`],
      canUseGeminiFallback: () => false,
    });
    const stt = requireWs(harness.getSttWs(), `${params.liveModel} F2F STT`);

    if (params.withAudio !== false) {
      // Clean partner male 90Hz [0..5000ms] and Thai female 220Hz [5000..10000ms].
      sendSinePcmAudio(controller, 90, 5000);
      sendSinePcmAudio(controller, 220, 5000);
    }

    const partnerTurn = async (variant = 0) => {
      const before = completes.length;
      const expectedTts = harness.ttsStartConfigs.length + 1;
      const original =
        variant === 0
          ? 'Täna on Tallinnas väga ilus ilm ja meil on hea meel siin olla.'
          : 'Homme lähme Tallinna ja siis vaatame, kuidas ilm on.';
      const translation =
        variant === 0
          ? 'วันนี้อากาศดีมากและฉันดีใจที่ได้มาเที่ยวที่นี่กับทุกคน'
          : 'พรุ่งนี้เราจะไปทาลลินน์แล้วค่อยดูว่าอากาศเป็นยังไง';
      stt.send(
        JSON.stringify({
          tokens: [
            {
              text: original,
              is_final: true,
              language: 'et',
              translation_status: 'original',
              confidence: 0.95,
              start_ms: variant === 0 ? 0 : 1000,
              end_ms: variant === 0 ? 5000 : 4000,
            },
            { text: '<end>', is_final: true },
            {
              text: translation,
              is_final: true,
              language: 'th',
              source_language: 'et',
              translation_status: 'translation',
            },
          ],
        })
      );
      await waitForCondition(
        () => completes.length > before,
        3_000,
        `${params.liveModel} partner turn ${variant + 1}`
      );
      assert.equal(completes[before]?.empty, false);
      await waitForCondition(
        () => harness.ttsStartConfigs.length >= expectedTts,
        2_000,
        `${params.liveModel} partner TTS start ${variant + 1}`
      );
    };

    const thaiTurn = async (variant = 0) => {
      const before = completes.length;
      const expectedTts = harness.ttsStartConfigs.length + 1;
      const original =
        variant === 0
          ? 'ฉันชอบไปเดินตลาดเช้าแล้วซื้อผลไม้กลับบ้านทุกวัน'
          : 'ขอบคุณมากนะคะที่ช่วยดูแลทุกอย่างวันนี้';
      const translation =
        variant === 0
          ? 'Mulle meeldib hommikul turul käia ja iga päev puuvilju koju tuua.'
          : 'Suur aitäh teile kõigile, et aitasite täna kõige selle juures nii hoolivalt kaasa.';
      stt.send(
        JSON.stringify({
          tokens: [
            {
              text: original,
              is_final: true,
              language: 'th',
              translation_status: 'original',
              confidence: 0.95,
              start_ms: variant === 0 ? 5000 : 6000,
              end_ms: variant === 0 ? 10000 : 9000,
            },
            { text: '<end>', is_final: true },
            {
              text: translation,
              is_final: true,
              language: 'et',
              source_language: 'th',
              translation_status: 'translation',
            },
          ],
        })
      );
      await waitForCondition(
        () => completes.length > before,
        3_000,
        `${params.liveModel} Thai turn ${variant + 1}`
      );
      assert.equal(completes[before]?.empty, false);
      await waitForCondition(
        () => harness.ttsStartConfigs.length >= expectedTts,
        2_000,
        `${params.liveModel} Thai TTS start ${variant + 1}`
      );
    };

    if (params.combinedAutoClone) {
      await partnerTurn(0);
      const partnerEnrollment = fakeVoice.enrollments.find(
        (entry) => entry.slot === 'f2f-partner'
      );
      assert.ok(partnerEnrollment, 'partner slot must begin auto-cloning');
      partnerEnrollment.callbacks.onReady?.('voice_clone_f2f_partner');
      await waitForCondition(
        () => controller?.getUsageStats?.()?.gatheringClones === 1,
        2_000,
        `${params.liveModel} partner clone ready`
      );
      await partnerTurn(1);

      await thaiTurn(0);
      const thEnrollment = fakeVoice.enrollments.find(
        (entry) => entry.slot === 'f2f-th'
      );
      assert.ok(thEnrollment, 'Thai slot must begin auto-cloning');
      thEnrollment.callbacks.onReady?.('voice_clone_f2f_th');
      await waitForCondition(
        () => controller?.getUsageStats?.()?.gatheringClones === 2,
        2_000,
        `${params.liveModel} Thai clone ready`
      );
      await thaiTurn(1);
    } else {
      await partnerTurn(0);
      await thaiTurn(0);
    }

    return {
      voices: harness.ttsStartConfigs.map((config) =>
        typeof config.voice === 'string' ? config.voice : ''
      ),
      enrollments: fakeVoice.enrollments,
      cloneReadyCount: () => controller?.getUsageStats?.()?.gatheringClones ?? 0,
    };
  } finally {
    controller?.close();
    await harness.close();
  }
}

const SONIOX_VOICE_MATRIX_MODELS: readonly SonioxVoiceMatrixModel[] = [
  'soniox-direct',
  'soniox_gemini_polish',
  'soniox_sts_v6',
];

test('Voice-selection matrix: Soniox pipelines use American default presets when voiceAutoMatch=false & autoClone=false', async () => {
  for (const liveModel of SONIOX_VOICE_MATRIX_MODELS) {
    const result = await runSonioxFaceToFaceVoiceMatrixScenario({
      liveModel,
      gatheringAutoClone: false,
      voiceAutoMatch: false,
      withAudio: false,
    });
    assert.deepEqual(
      result.voices,
      ['Adrian', 'Grace'],
      `${liveModel} default American male/female presets`
    );
    assert.equal(result.enrollments.length, 0);
    assert.equal(result.cloneReadyCount(), 0);
  }
});

test('Voice-selection matrix: Soniox pipelines match acoustic presets when voiceAutoMatch=true', async () => {
  for (const liveModel of SONIOX_VOICE_MATRIX_MODELS) {
    const result = await runSonioxFaceToFaceVoiceMatrixScenario({
      liveModel,
      gatheringAutoClone: false,
      voiceAutoMatch: true,
    });
    assert.deepEqual(
      result.voices,
      ['Bohdan', 'Mai'],
      `${liveModel} acoustic preset match for low male ET + 220Hz female TH`
    );
    assert.equal(result.enrollments.length, 0);
  }
});

test('Voice-selection matrix: Soniox pipelines prioritize saved/cloned voice IDs over acoustic presets and ephemeral cloning', async () => {
  for (const liveModel of SONIOX_VOICE_MATRIX_MODELS) {
    const result = await runSonioxFaceToFaceVoiceMatrixScenario({
      liveModel,
      gatheringAutoClone: true,
      voiceAutoMatch: true,
      enVoiceId: 'voice_saved_partner',
      thVoiceId: 'voice_saved_th',
    });
    assert.deepEqual(
      result.voices,
      ['voice_saved_partner', 'voice_saved_th'],
      `${liveModel} saved voice IDs must win from turn 1`
    );
    assert.equal(
      result.enrollments.length,
      0,
      `${liveModel} saved slots must never trigger ephemeral enrollment`
    );
    assert.equal(result.cloneReadyCount(), 0);
  }
});

test('Voice-selection matrix: Soniox pipelines with combined voiceAutoMatch=true & autoClone=true use matched presets first then cloned UUIDs', async () => {
  for (const liveModel of SONIOX_VOICE_MATRIX_MODELS) {
    const result = await runSonioxFaceToFaceVoiceMatrixScenario({
      liveModel,
      gatheringAutoClone: true,
      voiceAutoMatch: true,
      combinedAutoClone: true,
    });
    assert.deepEqual(
      result.voices,
      [
        'Bohdan',
        'voice_clone_f2f_partner',
        'Mai',
        'voice_clone_f2f_th',
      ],
      `${liveModel} combined auto-match + auto-clone priority`
    );
    assert.equal(result.enrollments.length, 2);
    assert.equal(result.cloneReadyCount(), 2);
  }
});

test('Unified Live opening agent_text pre-seed is grapheme-safe for Thai combining clusters and emoji surrogate pairs', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const thaiBases = 'กขฃคฅฆงจฉชซฌญฎฏฐ';
  assert.equal(thaiBases.length, 16);
  const cases: Array<{
    direction: 'en-to-th' | 'th-to-en';
    sourceText: string;
    sourceLang: 'en' | 'th';
    targetLang: 'en' | 'th';
    outputText: string;
    expectedPrefix: string;
  }> = [
    {
      direction: 'en-to-th',
      sourceText:
        'Please tell me everything that happened during the meeting this afternoon because I missed it.',
      sourceLang: 'en',
      targetLang: 'th',
      outputText: `${thaiBases}\u0E48ข้าวครับ`,
      expectedPrefix: `${thaiBases}\u0E48`,
    },
    {
      direction: 'th-to-en',
      sourceText:
        'วันนี้ฉันตื่นเช้ามากเพราะต้องไปส่งเพื่อนที่สนามบินแต่เช้าและจะกลับบ้านตอนเย็น',
      sourceLang: 'th',
      targetLang: 'en',
      outputText: 'abcdefghijklmno😀 hello',
      expectedPrefix: 'abcdefghijklmno',
    },
  ];

  for (const entry of cases) {
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    const sttFrames: Array<Record<string, unknown>> = [];
    let sttWs: WebSocket | null = null;
    server.on('upgrade', (_req, socket, head) => {
      wss.handleUpgrade(_req, socket, head, (ws) => {
        sttWs = ws;
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          sttFrames.push(msg);
          handleSonioxSttPing(ws, msg);
        });
      });
    });
    const port = await listenEphemeral(server);
    let controller: SonioxLiveBridgeController | null = null;
    try {
      controller = await connectUnifiedLiveBridge({
        apiKey: 'sk_test_grapheme_preseed',
        params: makeBaseParams({
          liveModel: 'soniox-direct',
          liveTts: 'gemini-3.8-tts',
          direction: entry.direction,
          partnerLang: 'en',
          turnMode: 'auto',
        }),
        isAborted: () => false,
        onInputTranscript: () => {},
        onOutputTranscript: () => {},
        onAudioChunk: () => true,
        onTurnComplete: () => {},
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
        trailingSettleMs: 30,
        maxSettleMs: 120,
        waitAfterEndMs: 30,
        canUseGeminiFallback: () => true,
        streamNativeSpeech: async (p) => {
          p.onAudioChunk(makeFakePcmBase64(480, 0x24));
          return {
            emittedAudio: true,
            totalBytes: 480,
            chunkCount: 1,
            model: 'gemini-3.8-flash-tts',
          };
        },
      });
      requireWs(sttWs, 'STT').send(
        JSON.stringify({
          tokens: [
            {
              text: entry.sourceText,
              is_final: true,
              language: entry.sourceLang,
              translation_status: 'original',
            },
            { text: '<end>', is_final: true },
            {
              text: entry.outputText,
              is_final: true,
              language: entry.targetLang,
              source_language: entry.sourceLang,
              translation_status: 'translation',
            },
          ],
        })
      );
      await waitForCondition(
        () => sttFrames.some((frame) => frame.type === 'agent_text'),
        2_000,
        `grapheme-safe agent_text pre-seed (${entry.targetLang})`
      );
      const preseed = sttFrames.find((frame) => frame.type === 'agent_text');
      assert.equal(preseed?.end_of_segment, false);
      assert.equal(preseed?.text, entry.expectedPrefix);
      const preseedText = String(preseed?.text ?? '');
      // 700ms pre-seed must remain grapheme-safe: no dangling surrogate or split cluster.
      assert.equal(/[\uD800-\uDBFF]$/.test(preseedText), false);
      const remainder = entry.outputText.slice(preseedText.length);
      assert.equal(
        entry.targetLang === 'th'
          ? /^[\u0E30-\u0E3A\u0E45-\u0E4E]/.test(remainder)
          : /^[\uDC00-\uDFFF]/.test(remainder),
        false,
        `pre-seed must not leave a combining mark/low surrogate dangling at the remainder`
      );
    } finally {
      controller?.close();
      wss.close();
      await closeServer(server);
    }
  }
});

test('Unified Live replaceOutputTranscript keeps a matching agent_text prefix cursor after guardrail rescue without duplicate resend', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttFrames: Array<Record<string, unknown>> = [];
  let sttWs: WebSocket | null = null;
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const msg = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
          if (
            typeof msg.text === 'string' &&
            typeof msg.stream_id === 'string'
          ) {
            ws.send(
              JSON.stringify({
                stream_id: msg.stream_id,
                audio: makeFakePcmBase64(480, 0x33),
                audio_end: msg.text_end === true,
              })
            );
          }
        });
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        sttFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const outputEvents: Array<{
      text: string;
      turnId: number;
      replaceText?: string;
    }> = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_replace_prefix_cursor',
      params: makeBaseParams({
        liveModel: 'soniox-direct',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: (text, turnId, _langs, options) =>
        outputEvents.push({ text, turnId, replaceText: options?.replaceText }),
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 120,
      maxSettleMs: 300,
      waitAfterEndMs: 100,
      canUseGeminiFallback: () => true,
      streamTextTranslation: async () => ({
        producedOutput: true,
        fullText: 'สวัสดีครับ',
        model: 'gemini-4-helium',
      }),
    });
    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'Hello okay okay okay',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
          { text: '<end>', is_final: true },
          {
            text: 'สวัสดี',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');
    await waitForCondition(
      () => agentFrames().length === 1,
      2_000,
      'opening agent_text pre-seed before rescue'
    );
    assert.equal(agentFrames()[0]?.text, 'สวัสดี');
    assert.equal(agentFrames()[0]?.end_of_segment, false);

    requireWs(sttWs, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: ' โอเค โอเค โอเค',
            is_final: true,
            language: 'th',
            source_language: 'en',
            translation_status: 'translation',
          },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 1,
      3_000,
      'guardrail rescue turn complete'
    );
    const replaceEvent = outputEvents.find(
      (event) => event.replaceText === 'สวัสดีครับ'
    );
    assert.ok(replaceEvent, 'Expected replaceOutputTranscript rescue event');
    assert.equal(completes[0]?.empty, false);
    // Matching prefix kept the cursor intact: no end_of_segment close and no
    // duplicate opening pre-seed for the rescued text.
    assert.equal(agentFrames().length, 1);
    assert.equal(
      agentFrames().some((frame) => frame.end_of_segment === true),
      false
    );

    controller.onPlaybackProgress?.({
      turnId: replaceEvent.turnId,
      playedMs: 1_000,
      durationMs: 1_000,
      characterIndex: 100,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length === 2,
      1_000,
      'suffix-only agent_text progress after rescue'
    );
    assert.deepEqual(agentFrames()[1], {
      type: 'agent_text',
      text: 'ครับ',
      end_of_segment: false,
    });
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});


test('Gathering Mode streaming inputTranscript carries live speakerId/label/colorIndex before turn completion and never tags Thai lane', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;

  try {
    const inputFrames: Array<{
      text: string;
      turnId: number;
      meta?: LiveInputTranscriptMeta;
    }> = [];
    const speakerEvents: GatheringSpeakerProfile[] = [];
    const completes: Array<{ turnId: number; empty?: boolean }> = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_gathering_live_meta',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'et',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
        gatheringAutoClone: false,
      }),
      isAborted: () => false,
      onInputTranscript: (text, turnId, meta) =>
        inputFrames.push({ text, turnId, meta }),
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onGatheringSpeaker: (speaker) => speakerEvents.push(speaker),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        const out = 'สวัสดีครับ';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const sttWs = requireWs(harness.getSttWs(), 'Gathering live-meta STT');

    // Streaming finalized Speaker 1 token WITHOUT <end> -> live input meta arrives immediately.
    sttWs.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Tere, ',
            is_final: true,
            language: 'et',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 400,
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        inputFrames.some(
          (f) => f.text.includes('Tere') && f.meta?.speakerId === '1'
        ),
      2_000,
      'live Speaker 1 input metadata'
    );
    const live1 = inputFrames.find(
      (f) => f.text.includes('Tere') && f.meta?.speakerId === '1'
    );
    assert.ok(live1?.meta);
    assert.equal(live1.meta?.speakerLabel, 'Speaker 1');
    assert.equal(live1.meta?.speakerColorIndex, 0);
    assert.equal(live1.meta?.speakerVoiceStatus, 'preset');
    assert.ok(
      speakerEvents.some((p) => p.speakerId === '1' && p.colorIndex === 0),
      'Expected live onGatheringSpeaker emission for newly seen Speaker 1'
    );

    // Streaming Speaker 2 token -> immediately splits and attaches live Speaker 2 metadata.
    sttWs.send(
      JSON.stringify({
        tokens: [
          {
            text: 'Kui tore!',
            is_final: true,
            language: 'et',
            speaker: '2',
            confidence: 0.95,
            start_ms: 400,
            end_ms: 900,
          },
        ],
      })
    );
    await waitForCondition(
      () =>
        inputFrames.some(
          (f) => f.text.includes('Kui tore') && f.meta?.speakerId === '2'
        ),
      2_000,
      'live Speaker 2 input metadata'
    );
    const live2 = inputFrames.find(
      (f) => f.text.includes('Kui tore') && f.meta?.speakerId === '2'
    );
    assert.ok(live2?.meta);
    assert.equal(live2.meta?.speakerLabel, 'Speaker 2');
    assert.equal(live2.meta?.speakerColorIndex, 1);
    assert.equal(live2.meta?.speakerVoiceStatus, 'preset');
    assert.ok(
      speakerEvents.some((p) => p.speakerId === '2' && p.colorIndex === 1),
      'Expected live onGatheringSpeaker emission for newly seen Speaker 2'
    );

    sttWs.send(
      JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] })
    );
    await waitForCondition(
      () => completes.length === 2,
      3_000,
      'two Gathering live turns complete'
    );

    // Thai lane live streaming must never attach a room speakerId or register the Thai speaker.
    sttWs.send(
      JSON.stringify({
        tokens: [
          {
            text: 'สวัสดีทุกคน',
            is_final: true,
            language: 'th',
            speaker: '3',
            confidence: 0.96,
            start_ms: 1000,
            end_ms: 2000,
          },
        ],
      })
    );
    await waitForCondition(
      () => inputFrames.some((f) => f.text.includes('สวัสดีทุกคน')),
      2_000,
      'live Thai input frame'
    );
    const thaiLive = inputFrames.find((f) =>
      f.text.includes('สวัสดีทุกคน')
    );
    assert.equal(thaiLive?.meta?.speakerId, undefined);
    assert.equal(
      speakerEvents.some((p) => p.speakerId === '3'),
      false
    );
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Gathering Mode enables speaker-change splitting for Thai-source directional auto live', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const harness = await createGatheringSttHarness();
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;

  try {
    const streamCalls: StreamLiveTextTranslationParams[] = [];
    const completes: number[] = [];

    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_gathering_th_source_split',
      params: makeBaseParams({
        direction: 'th-to-en',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
        gatheringMode: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (_empty, turnId) => completes.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [
        `ws://127.0.0.1:${harness.wsPort}/transcribe-websocket`,
      ],
      ttsCandidateUrls: [`ws://127.0.0.1:${harness.wsPort}/tts-websocket`],
      streamTextTranslation: async (p) => {
        streamCalls.push(p);
        const out = 'ok';
        p.onTextDelta(out);
        return { producedOutput: true, fullText: out };
      },
    });

    const sttWs = requireWs(harness.getSttWs(), 'Thai directional STT');
    sttWs.send(
      JSON.stringify({
        tokens: [
          {
            text: 'สวัสดี',
            is_final: true,
            language: 'th',
            speaker: '1',
            confidence: 0.95,
            start_ms: 0,
            end_ms: 400,
          },
          {
            text: 'ขอบคุณ',
            is_final: true,
            language: 'th',
            speaker: '2',
            confidence: 0.95,
            start_ms: 450,
            end_ms: 800,
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    await waitForCondition(
      () => completes.length === 2,
      3_000,
      'Thai-source directional Gathering turns complete'
    );
    assert.equal(streamCalls.length, 2);
    assert.match(streamCalls[0]?.turnPrompt ?? '', /สวัสดี/);
    assert.match(streamCalls[1]?.turnPrompt ?? '', /ขอบคุณ/);
  } finally {
    controller?.close();
    await harness.close();
  }
});

test('Fast Direct retracted provisional token on an idle lane allows periodic-session-refresh rotation', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets: WebSocket[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.model) {
          startPayloads.push(msg);
          return;
        }
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_retracted_provisional_rotation',
      params: makeBaseParams({
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'auto',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttMaxSessionMs: 90,
      sttPingIntervalMs: 25,
      sttRefreshIdleDelayMs: 1,
    });
    const ws1 = requireWs(sockets[0] ?? null, 'STT socket 1');
    // Provisional token activates the partner lane in FastLiveTranslationCoordinator;
    // explicit tokens: [] retraction must clear activity so isRouterIdle() becomes true
    // and the next due keepalive rotates onto a fresh STT stream.
    ws1.send(
      JSON.stringify({
        tokens: [{ text: 'Hel', is_final: false, language: 'en' }],
      })
    );
    ws1.send(JSON.stringify({ tokens: [] }));
    await waitForCondition(
      () => sockets.length >= 2 && startPayloads.length >= 2,
      2_500,
      'periodic rotation after retracted provisional token'
    );
    assert.equal(startPayloads[1]?.model, 'stt-rt-v6');
    assert.equal(startPayloads[1]?.reconnect_token, undefined);
    assert.equal(startPayloads[1]?.last_request, undefined);
    assert.equal(completes.length, 0);
  } finally {
    controller?.close();
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wss.close();
    await closeServer(server);
  }
});

test('Fast Direct dropped/empty turn cleans up turnStates so turnProgress stops firing', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  let pingCount = 0;

  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.type === 'ping') pingCount += 1;
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const progressTurnIds: number[] = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_empty_turn_progress_stop',
      params: makeBaseParams({
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onTurnProgress: (turnId) => progressTurnIds.push(turnId),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 25,
      sttStaleTimeoutMs: 10_000,
    });
    const ws = requireWs(sttWs, 'STT');
    // A finalized token creates a turnState via onInputTranscriptEmitted before <end>,
    // so keepalive ticks emit turnProgress while the turn is still open.
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'hmm',
            is_final: true,
            language: 'en',
            confidence: 0.96,
            start_ms: 0,
            end_ms: 600,
          },
        ],
      })
    );
    await waitForCondition(
      () => progressTurnIds.length >= 1,
      1_500,
      'turnProgress while finalized-turn state is open'
    );
    const droppedTurnId = progressTurnIds[0]!;
    // Completing <end> drops "hmm" as hesitation filler and emits empty turnComplete,
    // which must remove the turnState so progress heartbeats stop.
    ws.send(JSON.stringify({ tokens: [{ text: '<end>', is_final: true }] }));
    await waitForCondition(
      () => completes.length === 1,
      2_000,
      'dropped empty turn completion'
    );
    assert.equal(completes[0]?.empty, true);
    assert.equal(completes[0]?.turnId, droppedTurnId);
    const pingsBefore = pingCount;
    progressTurnIds.length = 0;
    await waitForCondition(
      () => pingCount >= pingsBefore + 3,
      1_500,
      'keepalive ticks after dropped turn'
    );
    assert.deepEqual(progressTurnIds, []);
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('Unified Live passes isAcceptedSpeechToken to SonioxSttSession rejecting stray third-language noise while accepting EN/TH/ET speech', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const captured: Array<Parameters<typeof SonioxSttSession.connect>[0]> = [];
  const fakeSession = createFakeLiveSttSession() as unknown as SonioxSttSession;
  SonioxSttSession.connect = async (options) => {
    captured.push(options);
    return fakeSession;
  };
  const connectWithPartnerLang = async (
    partnerLang: 'en' | 'et'
  ): Promise<Awaited<ReturnType<typeof connectUnifiedLiveBridge>>> =>
    connectUnifiedLiveBridge({
      apiKey: 'sk_test_accepted_speech_token',
      params: makeBaseParams({
        direction: partnerLang === 'et' ? 'et-to-th' : 'en-to-th',
        partnerLang,
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
  let enController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  let etController: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    enController = await connectWithPartnerLang('en');
    assert.equal(captured.length, 1);
    const enPredicate = captured[0]!.isAcceptedSpeechToken;
    assert.ok(enPredicate, 'Soniox session must receive isAcceptedSpeechToken');
    assert.equal(enPredicate({ text: 'hello there', language: 'en' }), true);
    assert.equal(enPredicate({ text: 'สวัสดีครับ', language: 'th' }), true);
    assert.equal(enPredicate({ text: 'привет', language: 'ru' }), false);
    assert.equal(enPredicate({ text: 'こんにちは', language: 'ja' }), false);
    assert.equal(enPredicate({ text: '<end>', is_final: true }), false);
    assert.equal(enPredicate({ text: '<fin>', is_final: true }), false);
    assert.equal(enPredicate({ text: '   ' }), false);
    assert.equal(
      enPredicate({ text: 'hello', translation_status: 'translation' }),
      false
    );
    assert.equal(enPredicate({ text: 'hello' }), true);

    etController = await connectWithPartnerLang('et');
    assert.equal(captured.length, 2);
    const etPredicate = captured[1]!.isAcceptedSpeechToken;
    assert.ok(etPredicate, 'Soniox session must receive isAcceptedSpeechToken');
    assert.equal(
      etPredicate({ text: 'Tere, kuidas läheb?', language: 'et' }),
      true
    );
    assert.equal(etPredicate({ text: 'สวัสดีค่ะ', language: 'th' }), true);
    assert.equal(etPredicate({ text: 'hello', language: 'en' }), true);
    assert.equal(etPredicate({ text: 'привет', language: 'ru' }), false);
    assert.equal(
      etPredicate({ text: 'hello', translation_status: 'translation' }),
      false
    );
  } finally {
    enController?.close();
    etController?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('Unified Live appends consecutiveStalls to asr_stall details, escalates local reset on the second stall, and resets after a non-empty turn', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const originalEchoResetDescriptor = Object.getOwnPropertyDescriptor(
    SpokenOutputEchoTracker.prototype,
    'reset'
  );
  const originalSequencerCancelAllDescriptor = Object.getOwnPropertyDescriptor(
    SpokenAudioTurnSequencer.prototype,
    'cancelAll'
  );
  assert.ok(originalEchoResetDescriptor, 'EchoTracker.reset must exist');
  assert.ok(
    originalSequencerCancelAllDescriptor,
    'AudioSequencer.cancelAll must exist'
  );
  const originalEchoReset = originalEchoResetDescriptor.value as (
    this: SpokenOutputEchoTracker
  ) => void;
  const originalSequencerCancelAll =
    originalSequencerCancelAllDescriptor.value as (
      this: SpokenAudioTurnSequencer
    ) => number[];
  let echoResetCalls = 0;
  let sequencerCancelAllCalls = 0;
  SpokenOutputEchoTracker.prototype.reset = function resetSpy(
    this: SpokenOutputEchoTracker
  ) {
    echoResetCalls += 1;
    originalEchoReset.call(this);
  };
  SpokenAudioTurnSequencer.prototype.cancelAll = function cancelAllSpy(
    this: SpokenAudioTurnSequencer
  ) {
    sequencerCancelAllCalls += 1;
    return originalSequencerCancelAll.call(this);
  };
  const captured: Array<Parameters<typeof SonioxSttSession.connect>[0]> = [];
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  let startedHandlers: LiveSttSessionHandlers | null = null;
  const fakeSession = createFakeLiveSttSession({
    agentTextFrames,
    onStart: (handlers) => {
      startedHandlers = handlers;
    },
  });
  SonioxSttSession.connect = async (options) => {
    captured.push(options);
    return fakeSession as unknown as SonioxSttSession;
  };
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    const healthEvents: LiveHealthEvent[] = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_consecutive_stalls',
      params: makeBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onHealthEvent: (event) => healthEvents.push(event),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      streamTextTranslation: async (params) => {
        params.onTextDelta('สวัสดีครับ');
        return {
          producedOutput: true,
          fullText: 'สวัสดีครับ',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 5,
          durationMs: 10,
        };
      },
    });
    assert.equal(captured.length, 1);
    assert.ok(startedHandlers, 'sttSession.start must register handlers');
    const handlers: LiveSttSessionHandlers = startedHandlers;

    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'hello world',
      playedMs: 360,
      durationMs: 1000,
      characterIndex: 4,
    });
    assert.deepEqual(agentTextFrames, [
      { text: 'hello world', endOfSegment: false },
    ]);

    handlers.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'stall',
      detail: 'silentProcGapMs=120',
    });
    assert.equal(
      healthEvents.at(-1)?.detail,
      'silentProcGapMs=120 consecutiveStalls=1'
    );
    assert.equal(echoResetCalls, 0);
    assert.equal(sequencerCancelAllCalls, 0);
    assert.equal(agentTextFrames.some((frame) => frame.endOfSegment), false);

    handlers.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'stall',
      detail: '',
    });
    assert.equal(healthEvents.at(-1)?.detail, 'consecutiveStalls=2');
    assert.equal(echoResetCalls, 1);
    assert.equal(sequencerCancelAllCalls, 1);
    assert.deepEqual(
      agentTextFrames.filter((frame) => frame.endOfSegment),
      [{ text: '', endOfSegment: true }]
    );

    const nonEmptyTurnMessage: SonioxStreamMessage = {
      tokens: [
        {
          text: 'hello there',
          is_final: true,
          language: 'en',
          confidence: 0.95,
        },
        { text: '<end>', is_final: true },
      ],
    };
    handlers.onMessage(nonEmptyTurnMessage);
    await waitForCondition(
      () => completes.some((entry) => entry.empty === false),
      3_000,
      'non-empty turn complete after stall escalation'
    );

    handlers.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'stall',
      detail: 'silentProcGapMs=50',
    });
    assert.equal(
      healthEvents.at(-1)?.detail,
      'silentProcGapMs=50 consecutiveStalls=1'
    );
    assert.equal(echoResetCalls, 1);
    assert.equal(sequencerCancelAllCalls, 1);

    handlers.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'stall',
      detail: 'already consecutiveStalls=42',
    });
    assert.equal(
      healthEvents.at(-1)?.detail,
      'already consecutiveStalls=42'
    );
    assert.equal(echoResetCalls, 2);
  } finally {
    controller?.close();
    Object.defineProperty(
      SpokenOutputEchoTracker.prototype,
      'reset',
      originalEchoResetDescriptor
    );
    Object.defineProperty(
      SpokenAudioTurnSequencer.prototype,
      'cancelAll',
      originalSequencerCancelAllDescriptor
    );
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('Unified Live settles open agent_text turns before asr_stall and periodic-session-refresh socket commits', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  let startedHandlers: LiveSttSessionHandlers | null = null;
  const fakeSession = createFakeLiveSttSession({
    agentTextFrames,
    onStart: (handlers) => {
      startedHandlers = handlers;
    },
  });
  SonioxSttSession.connect = async () =>
    fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null = null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_swap_settlement',
      params: makeBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    assert.ok(startedHandlers, 'sttSession.start must register handlers');
    const handlers: LiveSttSessionHandlers = startedHandlers;

    controller.onPlaybackProgress?.({
      turnId: 1,
      text: 'hello world',
      playedMs: 360,
      durationMs: 1000,
      characterIndex: 4,
    });
    handlers.onBeforeAsrStallSwap();
    assert.deepEqual(agentTextFrames, [
      { text: 'hello world', endOfSegment: false },
      { text: '', endOfSegment: true },
    ]);

    controller.onPlaybackProgress?.({
      turnId: 2,
      text: 'second turn',
      playedMs: 360,
      durationMs: 1000,
      characterIndex: 4,
    });
    handlers.onBeforeSocketCommit('periodic-session-refresh');
    assert.deepEqual(agentTextFrames, [
      { text: 'hello world', endOfSegment: false },
      { text: '', endOfSegment: true },
      { text: 'second turn', endOfSegment: false },
      { text: '', endOfSegment: true },
    ]);
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('attachBinaryAudioSupport validates KPA1 headers before burning rate-limit budget while enforcing 250 valid frames per second', () => {
  assert.equal(MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND, 250);
  const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const sent: Buffer[] = [];
  const controller: SonioxLiveBridgeController = {
    model: 'soniox-direct',
    sendAudioBase64: () => {},
    sendAudioPcm16: (data) => {
      sent.push(data);
    },
    onActivityEnd: () => {},
    onAudioStreamEnd: () => {},
    onToneUpdate: () => {},
    onGenderUpdate: () => {},
    onVoiceOutputUpdate: () => {},
    onContextSeed: () => {},
    onCancelPlayback: () => {},
    onPlaybackState: () => {},
    close: () => {},
  };
  const attached = attachBinaryAudioSupport(controller, {
    binaryAudio: true,
    sampleRate: 16_000,
    isClosed: () => false,
  });
  const malformedFrames: Array<{
    frame: Buffer | Uint8Array;
    reason: string;
  }> = [
    { frame: Buffer.alloc(0), reason: 'empty' },
    { frame: new Uint8Array(3), reason: 'truncated_header' },
    {
      frame: buildTestBinaryAudioFrame(pcm, { magic: 'BAD!' }),
      reason: 'invalid_magic',
    },
    {
      frame: buildTestBinaryAudioFrame(Buffer.alloc(3, 0x11)),
      reason: 'odd_pcm16_length',
    },
    {
      frame: buildTestBinaryAudioFrame(
        Buffer.alloc(MAX_LIVE_WS_BINARY_AUDIO_BYTES + 2, 0x11)
      ),
      reason: 'oversized_frame',
    },
    {
      frame: buildTestBinaryAudioFrame(pcm, { sampleRate: 8_000 }),
      reason: 'sample_rate_mismatch',
    },
  ];
  for (let i = 0; i < 300; i += 1) {
    const malformed = malformedFrames[i % malformedFrames.length]!;
    assert.deepEqual(attached.sendBinaryAudioFrame(malformed.frame), {
      accepted: false,
      reason: malformed.reason,
    });
  }
  assert.equal(sent.length, 0, 'malformed frames must never reach upstream');

  const validFrame = buildTestBinaryAudioFrame(pcm, { sequence: 1 });
  for (
    let i = 0;
    i < MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND;
    i += 1
  ) {
    assert.deepEqual(attached.sendBinaryAudioFrame(validFrame), {
      accepted: true,
      version: 1,
      payloadBytes: pcm.length,
      sampleRate: 16_000,
      sequence: 1,
    });
  }
  assert.equal(sent.length, MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND);
  const limited = attached.sendBinaryAudioFrame(validFrame);
  if (limited.accepted) throw new Error('Expected rate_limited result');
  assert.equal(limited.reason, 'rate_limited');
  assert.equal(sent.length, MAX_LIVE_BINARY_AUDIO_FRAMES_PER_SECOND);
});

test('sttProcLagMsMax updates continuously from total_audio_proc_ms lag telemetry even with zero turns', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  let startedHandlers: LiveSttSessionHandlers | null = null;
  let currentProcLagMs = 0;
  const fakeSession = {
    ...createFakeLiveSttSession({
      onStart: (handlers) => {
        startedHandlers = handlers;
      },
    }),
    getCurrentProcessingLagMs: () => currentProcLagMs,
  } as unknown as SonioxSttSession;
  SonioxSttSession.connect = async () => fakeSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_proc_lag_max_zero_turns',
      telemetrySid: 'proc-lag-sid',
      params: makeBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    assert.ok(startedHandlers, 'sttSession.start must register handlers');
    const handlers: LiveSttSessionHandlers = startedHandlers;
    currentProcLagMs = 777;
    handlers.onMessage({ tokens: [], total_audio_proc_ms: 500 });
    assert.equal(controller.getUsageStats?.()?.turns, 0);
    assert.ok(
      (controller.getUsageStats?.()?.sttProcLagMsMax ?? 0) >= 777,
      'sttProcLagMsMax must track processing lag on inbound proc telemetry before any turn completes'
    );
    currentProcLagMs = 1234;
    handlers.onKeepaliveTick();
    assert.ok(
      (controller.getUsageStats?.()?.sttProcLagMsMax ?? 0) >= 1234,
      'sttProcLagMsMax must track processing lag on keepalive ticks'
    );
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('turn-less playbackState ended does not close newer actively streaming agent_text and unknown playback_progress turnIds are ignored', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  let startedHandlers: LiveSttSessionHandlers | null = null;
  const fakeSession = createFakeLiveSttSession({
    agentTextFrames,
    onStart: (handlers) => {
      startedHandlers = handlers;
    },
  });
  SonioxSttSession.connect = async () => fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  const translationGate: { release?: () => void } = {};
  let resolveTranslationStarted: (() => void) | null = null;
  const translationStarted = new Promise<void>((resolve) => {
    resolveTranslationStarted = resolve;
  });
  let streamingTurnId = 0;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_turnless_playback_state_guard',
      telemetrySid: 'turnless-sid',
      params: makeBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      streamTextTranslation: async (p) => {
        streamingTurnId = p.turnId ?? 0;
        p.onTextDelta('second translation');
        resolveTranslationStarted?.();
        await new Promise<void>((resolve) => {
          translationGate.release = resolve;
        });
        return {
          producedOutput: true,
          fullText: 'second translation',
          model: 'gemini-4-helium',
          usedFallback: false,
          ttftMs: 2,
          durationMs: 4,
        };
      },
    });
    assert.ok(startedHandlers, 'sttSession.start must register handlers');
    const handlers: LiveSttSessionHandlers = startedHandlers;
    handlers.onMessage({
      tokens: [
        { text: 'Second streaming turn', is_final: true, language: 'en' },
        { text: '<end>', is_final: true },
      ],
    });
    await translationStarted;
    assert.ok(streamingTurnId > 0, 'expected active streaming turn id');
    controller.onPlaybackProgress?.({
      turnId: streamingTurnId,
      text: 'second translation',
      playedMs: 0,
      durationMs: 1000,
      characterIndex: 0,
      audioEnded: false,
    });
    assert.equal(agentTextFrames.length, 1);
    assert.equal(agentTextFrames[0]?.endOfSegment, false);

    const framesBeforeEnded = agentTextFrames.length;
    controller.onPlaybackState?.({ state: 'ended' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      agentTextFrames.length,
      framesBeforeEnded,
      'turn-less ended must not settle/close newer actively streaming agent_text segments'
    );
    assert.equal(
      agentTextFrames.some((frame) => frame.endOfSegment),
      false
    );

    // Unknown/stale client turn IDs must be ignored without leaking agent_text.
    controller.onPlaybackProgress?.({
      turnId: 9999,
      text: 'spoofed turn',
      playedMs: 500,
      durationMs: 1000,
      characterIndex: 5,
      audioEnded: false,
    });
    controller.onPlaybackProgress?.({ turnId: 9999, audioEnded: true });
    for (let i = 0; i < 100; i += 1) {
      controller.onPlaybackProgress?.({
        turnId: 10_000 + i,
        playedMs: 100,
        durationMs: 1000,
        characterIndex: 1,
        audioEnded: false,
      });
    }
    assert.equal(agentTextFrames.length, framesBeforeEnded);
  } finally {
    translationGate.release?.();
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('provisional idle expiry telemetry preserves lane languages and dropReason=provisional_timeout', async (t) => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  let startedHandlers: LiveSttSessionHandlers | null = null;
  const fakeSession = createFakeLiveSttSession({
    onStart: (handlers) => {
      startedHandlers = handlers;
    },
  });
  SonioxSttSession.connect = async () => fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  const telemetry = captureKhuuTelemetry();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  try {
    const completes: Array<{
      turnId: number;
      empty: boolean | undefined;
      meta?: LiveTurnCompleteMeta;
    }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_provisional_timeout_telemetry',
      telemetrySid: 'timeout-sid',
      params: makeBaseParams({
        direction: 'auto',
        partnerLang: 'en',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: (empty, turnId, meta) =>
        completes.push({ turnId, empty, meta }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    assert.ok(startedHandlers, 'sttSession.start must register handlers');
    const handlers: LiveSttSessionHandlers = startedHandlers;
    handlers.onMessage({
      tokens: [{ text: 'Hello', is_final: false, language: 'en' }],
    });
    t.mock.timers.tick(LANE_IDLE_STALE_EXPIRY_MS);
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.empty, true);
    assert.equal(completes[0]?.meta?.sourceLang, 'en');
    assert.equal(completes[0]?.meta?.targetLang, 'th');
    assert.equal(
      completes[0]?.meta?.telemetry?.dropReason,
      'provisional_timeout'
    );
    const turnEvents = telemetryEvents(telemetry.lines, 'turn');
    assert.equal(turnEvents.length, 1);
    assert.equal(turnEvents[0]?.src, 'en');
    assert.equal(turnEvents[0]?.tgt, 'th');
    assert.equal(turnEvents[0]?.dropReason, 'provisional_timeout');
    assert.equal(turnEvents[0]?.empty, true);
    assert.equal(turnEvents[0]?.inChars, 0);
  } finally {
    t.mock.timers.reset();
    telemetry.restore();
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('Unified Live emits concise zero-PII rate-limited stdout logs for asr_stall and stt_reconnect with sid/cause', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const infoLogs: string[] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => {
    infoLogs.push(args.map(String).join(' '));
  };
  let startedHandlers: LiveSttSessionHandlers | null = null;
  const fakeSession = {
    ...createFakeLiveSttSession({
      onStart: (handlers) => {
        startedHandlers = handlers;
      },
    }),
    getLastSttReconnectCause: () => 'deaf_asr_stray_noise_only',
  } as unknown as SonioxSttSession;
  SonioxSttSession.connect = async () => fakeSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_actionable_stdout_logs',
      telemetrySid: 'logsid01',
      params: makeBaseParams({
        direction: 'en-to-th',
        partnerLang: 'en',
        turnMode: 'auto',
        liveModel: 'gemini-4-helium',
        liveTts: 'gemini-3.8-tts',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    assert.ok(startedHandlers, 'sttSession.start must register handlers');
    const handlers: LiveSttSessionHandlers = startedHandlers;
    handlers.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'stall',
      detail: 'cause=deaf_asr_stray_noise_only voiceWithoutAcceptedMs=6000',
    });
    handlers.onHealthEvent({
      code: 'asr_stall',
      severity: 'warn',
      message: 'stall',
      detail: 'cause=deaf_asr_stray_noise_only voiceWithoutAcceptedMs=7000',
    });
    handlers.onSttReconnect?.();
    handlers.onSttReconnect?.();
    assert.ok(
      infoLogs.some(
        (line) =>
          line.includes('asr_stall') &&
          line.includes('sid=logsid01') &&
          line.includes('cause=deaf_asr_stray_noise_only')
      ),
      `expected asr_stall log with sid/cause, got ${infoLogs.join(' | ')}`
    );
    assert.ok(
      infoLogs.some(
        (line) =>
          line.includes('stt_reconnect') &&
          line.includes('sid=logsid01') &&
          line.includes('cause=deaf_asr_stray_noise_only')
      ),
      `expected stt_reconnect log with sid/cause, got ${infoLogs.join(' | ')}`
    );
    assert.equal(
      infoLogs.filter((line) => line.includes('asr_stall sid=logsid01')).length,
      1,
      'repeated identical asr_stall events must be rate-limited'
    );
    assert.equal(
      infoLogs.filter(
        (line) => line.includes('stt_reconnect sid=logsid01')
      ).length,
      1,
      'repeated identical stt_reconnect events must be rate-limited'
    );
    assert.equal(controller.getUsageStats?.()?.sttReconnects, 2);
  } finally {
    console.info = originalInfo;
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('Unified Live cuts off mid-stream input repetition loops, withholds looped input deltas, and requests loop_recovery fresh STT rotation', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sttSockets: WebSocket[] = [];
  const startPayloads: Array<Record<string, unknown>> = [];
  const finalizeFrames: Array<Record<string, unknown>> = [];
  server.on('upgrade', (_req, socket, head) => {
    wss.handleUpgrade(_req, socket, head, (ws) => {
      sttSockets.push(ws);
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (typeof msg.model === 'string') {
          startPayloads.push(msg);
          return;
        }
        if (msg.type === 'finalize') {
          finalizeFrames.push(msg);
          ws.send(
            JSON.stringify({
              tokens: [{ text: '<fin>', is_final: true }],
            })
          );
          return;
        }
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    const inputFrames: Array<{
      text: string;
      turnId: number;
      provisional?: boolean;
    }> = [];
    const completes: Array<{ turnId: number; empty: boolean | undefined }> = [];
    const guardrails: Array<{ reason: string; action: string }> = [];
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_input_loop_cutoff',
      params: makeBaseParams({
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
      }),
      isAborted: () => false,
      canUseGeminiFallback: () => false,
      onInputTranscript: (text, turnId, meta) =>
        inputFrames.push({
          text,
          turnId,
          ...(meta?.provisional ? { provisional: true } : {}),
        }),
      onOutputTranscript: () => {},
      onAudioChunk: () => true,
      onTurnComplete: (empty, turnId) => completes.push({ turnId, empty }),
      onGuardrailEvent: (event) =>
        guardrails.push({ reason: event.reason, action: event.action }),
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      sttPingIntervalMs: 30,
      sttConnectTimeoutMs: 500,
      sttVerifyTimeoutMs: 20,
      sttStaleTimeoutMs: 10_000,
      sttAsrStallTimeoutMs: 10_000,
      sttMaxSessionMs: 60_000,
      manualFinalizeFallbackMs: 120,
      trailingSettleMs: 30,
      maxSettleMs: 80,
      waitAfterEndMs: 20,
    });
    requireWs(sttSockets[0] ?? null, 'STT').send(
      JSON.stringify({
        tokens: [
          {
            text: 'like like like',
            is_final: true,
            language: 'en',
            translation_status: 'original',
          },
        ],
      })
    );
    await waitForCondition(
      () => guardrails.length === 1,
      2_000,
      'input repetition loop guardrail event'
    );
    assert.equal(guardrails[0]?.reason, 'repetition_loop');
    assert.equal(guardrails[0]?.action, 'rejected');
    assert.equal(
      inputFrames.some((frame) => frame.text.includes('like like like')),
      false,
      'looped input delta must never be forwarded to iOS'
    );
    await waitForCondition(
      () => finalizeFrames.length >= 1,
      1_000,
      'input loop STT finalize request'
    );
    await waitForCondition(
      () => completes.length >= 1,
      2_000,
      'input loop turn completion'
    );
    assert.equal(completes[0]?.empty, true);
    await waitForCondition(
      () => sttSockets.length >= 2 && startPayloads.length >= 2,
      2_500,
      'loop_recovery fresh STT rotation'
    );
    // Late router dispatch after <fin> must NOT emit a duplicate turnComplete.
    assert.equal(completes.length, 1);
    const rotated = startPayloads[1]!;
    assert.equal(rotated.reconnect_token, undefined);
    assert.equal(rotated.last_request, undefined);
    assert.equal(rotated.model, 'stt-rt-v6');
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});

test('agent_text lookahead honors live agentTextLookaheadMs dev config overrides', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  const fakeSession = createFakeLiveSttSession({ agentTextFrames });
  SonioxSttSession.connect = async () =>
    fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_lookahead_dev_override',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    const text = 'one two three four five six seven eight nine ten';

    controller.onPlaybackProgress?.({
      turnId: 1,
      text,
      playedMs: 0,
      durationMs: 4000,
      audioEnded: false,
    });
    assert.equal(agentTextFrames[0]?.text, 'one two three');
    assert.equal(agentTextFrames[0]?.endOfSegment, false);

    const lowered = controller.updateDevConfig?.({
      agentTextLookaheadMs: 80,
    });
    assert.ok(lowered);
    assert.equal(lowered.appliedDevConfig.agentTextLookaheadMs, 80);
    assert.deepEqual(lowered.pendingRestartKeys, []);
    controller.onPlaybackProgress?.({
      turnId: 2,
      text,
      playedMs: 0,
      durationMs: 4000,
      audioEnded: false,
    });
    assert.equal(agentTextFrames[1]?.text, 'one');
    assert.equal(agentTextFrames[1]?.endOfSegment, false);

    const raised = controller.updateDevConfig?.({
      agentTextLookaheadMs: 1200,
    });
    assert.ok(raised);
    assert.equal(raised.appliedDevConfig.agentTextLookaheadMs, 1200);
    controller.onPlaybackProgress?.({
      turnId: 3,
      text,
      playedMs: 0,
      durationMs: 4000,
      audioEnded: false,
    });
    assert.equal(agentTextFrames[2]?.text, 'one two three four');
    assert.equal(agentTextFrames[2]?.endOfSegment, false);
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('barge-in truncated audioEnded and onCancelPlayback flush only played unsent agent_text with end_of_segment and drop future words', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const originalConnect = Object.getOwnPropertyDescriptor(
    SonioxSttSession,
    'connect'
  );
  assert.ok(originalConnect, 'SonioxSttSession.connect must exist');
  const agentTextFrames: Array<{ text: string; endOfSegment: boolean }> = [];
  let failNextAgentText = false;
  const fakeSession = createFakeLiveSttSession({
    agentTextFrames,
    shouldFailAgentText: () => {
      if (!failNextAgentText) return false;
      failNextAgentText = false;
      return true;
    },
  });
  SonioxSttSession.connect = async () =>
    fakeSession as unknown as SonioxSttSession;
  let controller: Awaited<ReturnType<typeof connectUnifiedLiveBridge>> | null =
    null;
  try {
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_agent_text_bargein_flush',
      params: makeBaseParams({
        liveModel: 'soniox_gemini_polish',
        liveTts: 'soniox-tts-rt-v2',
        direction: 'en-to-th',
        turnMode: 'auto',
        textOnly: true,
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: () => {},
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
    });
    const text = 'one two three four';

    // Truncated playback first event: flush only the played slice (5 chars) with
    // end_of_segment=true; never send unplayed future words.
    controller.onPlaybackProgress?.({
      turnId: 1,
      text,
      playedMs: 200,
      durationMs: 4000,
      characterIndex: 5,
      audioEnded: true,
    });
    assert.deepEqual(agentTextFrames[0], {
      text: 'one t',
      endOfSegment: true,
    });
    assert.equal(agentTextFrames.length, 1);

    // Lookahead sent 3 chars; barge-in at 5 played chars flushes ONLY the played
    // unsent suffix ' t' with end_of_segment=true.
    controller.onPlaybackProgress?.({
      turnId: 2,
      text,
      playedMs: 0,
      durationMs: 4000,
      characterIndex: 0,
      audioEnded: false,
    });
    assert.deepEqual(agentTextFrames[1], {
      text: 'one',
      endOfSegment: false,
    });
    controller.onPlaybackProgress?.({
      turnId: 2,
      text,
      playedMs: 200,
      durationMs: 4000,
      characterIndex: 5,
      audioEnded: true,
    });
    assert.deepEqual(agentTextFrames[2], {
      text: ' t',
      endOfSegment: true,
    });

    // Cancel with lookahead already ahead of playback closes with an empty
    // end_of_segment frame and drops unplayed future words.
    controller.onPlaybackProgress?.({
      turnId: 3,
      text,
      playedMs: 0,
      durationMs: 4000,
      characterIndex: 0,
      audioEnded: false,
    });
    assert.deepEqual(agentTextFrames[3], {
      text: 'one',
      endOfSegment: false,
    });
    controller.onCancelPlayback?.(3);
    assert.deepEqual(agentTextFrames[4], {
      text: '',
      endOfSegment: true,
    });

    // Cancel with played-but-unsent chars (previous lookahead send failed) flushes
    // only text.slice(sentChars, lastPlayedChars) with end_of_segment=true.
    failNextAgentText = true;
    controller.onPlaybackProgress?.({
      turnId: 4,
      text,
      playedMs: 200,
      durationMs: 4000,
      characterIndex: 5,
      audioEnded: false,
    });
    assert.equal(agentTextFrames.length, 5);
    controller.onCancelPlayback?.(4);
    assert.deepEqual(agentTextFrames[5], {
      text: 'one t',
      endOfSegment: true,
    });
    assert.equal(agentTextFrames.length, 6);
  } finally {
    controller?.close();
    Object.defineProperty(SonioxSttSession, 'connect', originalConnect);
  }
});

test('Soniox TTS onAudio timestamps thread into agent_text word-start lookahead gating', async () => {
  resetSonioxSttRegionPreferenceForTests();
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  let sttWs: WebSocket | null = null;
  const sttFrames: Array<Record<string, unknown>> = [];
  const translatedText = 'one two three four';
  const startsSec = Array.from({ length: translatedText.length }, (_, i) =>
    i < 4
      ? i * 0.05
      : i < 8
        ? 2.0 + (i - 4) * 0.05
        : i < 13
          ? 4.0 + (i - 8) * 0.05
          : 6.0 + (i - 13) * 0.05
  );
  const endsSec = startsSec.map((value) => value + 0.05);

  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes('tts')) {
        ws.on('message', (raw) => {
          const text = wsRawDataToUtf8(raw);
          if (!text.startsWith('{')) return;
          const msg = JSON.parse(text) as Record<string, unknown>;
          if (
            typeof msg.stream_id !== 'string' ||
            typeof msg.text !== 'string' ||
            msg.text.length === 0
          ) {
            return;
          }
          ws.send(
            JSON.stringify({
              stream_id: msg.stream_id,
              audio: Buffer.alloc(4800, 0x22).toString('base64'),
              audio_end: msg.text_end === true,
              character_start_times_seconds: startsSec,
              character_end_times_seconds: endsSec,
            })
          );
        });
        return;
      }
      sttWs = ws;
      ws.on('message', (raw) => {
        const text = wsRawDataToUtf8(raw);
        if (!text.startsWith('{')) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        sttFrames.push(msg);
        handleSonioxSttPing(ws, msg);
      });
    });
  });
  const port = await listenEphemeral(server);
  let controller: SonioxLiveBridgeController | null = null;
  try {
    let audioTurnId = 0;
    controller = await connectUnifiedLiveBridge({
      apiKey: 'sk_test_tts_timestamps_agent_text',
      params: makeBaseParams({
        direction: 'th-to-en',
        partnerLang: 'en',
        turnMode: 'auto',
        liveModel: 'soniox_sts_v6',
        liveTts: 'soniox-tts-rt-v2',
      }),
      isAborted: () => false,
      onInputTranscript: () => {},
      onOutputTranscript: () => {},
      onAudioChunk: (_chunk, turnId) => {
        audioTurnId = turnId;
        return true;
      },
      onTurnComplete: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      sttCandidateUrls: [`ws://127.0.0.1:${port}/transcribe-websocket`],
      ttsCandidateUrls: [`ws://127.0.0.1:${port}/tts-websocket`],
      trailingSettleMs: 60,
      maxSettleMs: 200,
      manualFinalizeSettleMs: 40,
      manualFinalizeMaxSettleMs: 120,
      manualFinalizeWaitEmptyMs: 300,
    });
    const ws = requireWs(sttWs, 'STT');
    ws.send(
      JSON.stringify({
        tokens: [
          {
            text: 'สวัสดีครับ',
            is_final: true,
            language: 'th',
            translation_status: 'original',
          },
          {
            text: translatedText,
            is_final: true,
            language: 'en',
            source_language: 'th',
            translation_status: 'translation',
          },
          { text: '<end>', is_final: true },
        ],
      })
    );
    const agentFrames = () =>
      sttFrames.filter((frame) => frame.type === 'agent_text');
    await waitForCondition(
      () => audioTurnId > 0 && agentFrames().length >= 1,
      2_500,
      'timestamped TTS pre-seed agent_text'
    );
    // Aligned timestamps: word 'two' starts at 2000ms, outside the 700ms opening
    // horizon, so the pre-seed is only 'one' (proportional fallback would include
    // 'one two three').
    assert.deepEqual(agentFrames()[0], {
      type: 'agent_text',
      text: 'one',
      end_of_segment: false,
    });

    controller.onPlaybackProgress?.({
      turnId: audioTurnId,
      text: translatedText,
      playedMs: 2000,
      durationMs: 6000,
      audioEnded: false,
    });
    await waitForCondition(
      () => agentFrames().length >= 2,
      1_000,
      'timestamp-gated agent_text progress chunk'
    );
    assert.deepEqual(agentFrames()[1], {
      type: 'agent_text',
      text: ' two',
      end_of_segment: false,
    });
  } finally {
    controller?.close();
    wss.close();
    await closeServer(server);
  }
});
