import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveServerMessage } from '@google/genai';
import {
  GeminiTranscribeSttSession,
  type GeminiTranscribeSessionLike,
  type OpenGeminiTranscribeSessionParams,
} from './geminiTranscribeSttSession.ts';
import type {
  LiveSttSessionHandlers,
} from './liveBridgeTypes.ts';
import type { SonioxStreamMessage } from './shared/utils/sonioxLiveLogic.ts';

interface FakeRealtimeSession extends GeminiTranscribeSessionLike {
  sent: Array<Record<string, unknown>>;
  closed: boolean;
}

function makeFakeSession(): FakeRealtimeSession {
  return {
    sent: [],
    closed: false,
    sendRealtimeInput(params) {
      this.sent.push(params);
    },
    close() {
      this.closed = true;
    },
  };
}

function makeHandlers(): {
  handlers: LiveSttSessionHandlers;
  messages: SonioxStreamMessage[];
  errors: string[];
  health: unknown[];
} {
  const messages: SonioxStreamMessage[] = [];
  const errors: string[] = [];
  const health: unknown[] = [];
  return {
    messages,
    errors,
    health,
    handlers: {
      onMessage: (msg) => messages.push(msg),
      onHealthEvent: (event) => health.push(event),
      onRuntimeError: (msg) => errors.push(msg),
      onRuntimeClose: () => {},
      onKeepaliveTick: () => {},
      isRouterIdle: () => true,
      onBeforeAsrStallSwap: () => {},
      onBeforeSocketCommit: () => {},
    },
  };
}

function emitServerContent(
  callbacks: OpenGeminiTranscribeSessionParams['callbacks'],
  content: Record<string, unknown>
): void {
  callbacks.onmessage({
    serverContent: content,
  } as unknown as LiveServerMessage);
}

test('Gemini Transcribe Live 1 auto mode config, audio forwarding, interim/final token mapping, and finalize', async () => {
  const opened: Array<{
    params: OpenGeminiTranscribeSessionParams;
    session: FakeRealtimeSession;
  }> = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({
      languageCodes: ['en-US', 'th-TH'],
      customVocabulary: ['Somchai', 'Somchai', '  ', 'penicillin'],
    }),
    openSession: async (params) => {
      const session = makeFakeSession();
      opened.push({ params, session });
      return session;
    },
  });
  assert.equal(opened.length, 1);
  const params = opened[0]!.params;
  const session = opened[0]!.session;
  const config = params.config as unknown as Record<string, unknown>;
  assert.equal(params.model, 'gemini-transcribe-live-1');
  assert.deepEqual(config.responseModalities, ['TEXT']);
  const transcription = config.inputAudioTranscription as Record<string, unknown>;
  assert.equal(transcription.mode, 'VERBATIM');
  assert.deepEqual(transcription.languageCodes, ['en-US', 'th-TH']);
  assert.deepEqual(transcription.customVocabulary, ['Somchai', 'penicillin']);
  assert.equal(config.realtimeInputConfig, undefined);

  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);

  const pcm = Buffer.alloc(320, 1);
  const sentPcm: Buffer[] = [];
  adapter.sendAudioBase64(pcm.toString('base64'), (buffer) => sentPcm.push(buffer));
  assert.equal(sentPcm.length, 1);
  assert.equal(session.sent.length, 1);
  assert.deepEqual(session.sent[0], {
    audio: {
      data: pcm.toString('base64'),
      mimeType: 'audio/pcm;rate=16000',
    },
  });

  // Interim hypotheses arrive as replacement non-final tokens.
  emitServerContent(params.callbacks, {
    interimInputTranscription: { text: 'Hello' },
  });
  emitServerContent(params.callbacks, {
    interimInputTranscription: { text: 'Hello world' },
  });
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0]?.tokens, [{ text: 'Hello', is_final: false }]);
  assert.deepEqual(messages[1]?.tokens, [
    { text: 'Hello world', is_final: false },
  ]);

  // Final VERBATIM turn emits a final token plus <end> for auto endpoint completion.
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'Hello world.', languageCode: 'en-US' },
  });
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2]?.tokens, [
    { text: 'Hello world.', is_final: true, language: 'en' },
    { text: '<end>', is_final: true },
  ]);

  // A fresh interim then empty text retracts provisional text.
  emitServerContent(params.callbacks, {
    interimInputTranscription: { text: 'Again' },
  });
  emitServerContent(params.callbacks, {
    interimInputTranscription: { text: '' },
  });
  assert.deepEqual(messages[4]?.tokens, []);

  assert.equal(adapter.sendFinalize(), true);
  assert.deepEqual(session.sent.at(-1), { audioStreamEnd: true });
  assert.equal(adapter.sendAgentText('x', true), false);
  adapter.close();
  assert.equal(session.closed, true);
});

test('Gemini Transcribe Live 1 manual mode uses manual VAD activity signals and <fin> only after finalize', async () => {
  const opened: Array<{
    params: OpenGeminiTranscribeSessionParams;
    session: FakeRealtimeSession;
  }> = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 8000,
    turnMode: 'manual',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: [], customVocabulary: [] }),
    openSession: async (params) => {
      const session = makeFakeSession();
      opened.push({ params, session });
      return session;
    },
  });
  assert.equal(opened.length, 1);
  const params = opened[0]!.params;
  const session = opened[0]!.session;
  const config = params.config as unknown as Record<string, unknown>;
  assert.deepEqual(config.realtimeInputConfig, {
    automaticActivityDetection: { disabled: true },
  });
  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);

  adapter.sendAudioBase64(Buffer.alloc(160, 1).toString('base64'));
  assert.deepEqual(session.sent[0], { activityStart: {} });
  const audioCall = session.sent[1]?.audio as
    | { mimeType: string }
    | undefined;
  assert.equal(audioCall?.mimeType, 'audio/pcm;rate=8000');

  // A final transcript before sendFinalize is buffered, not emitted.
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'ทดสอบ', languageCode: 'th-TH' },
  });
  assert.equal(messages.length, 0);
  assert.equal(adapter.sendFinalize(), true);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0]?.tokens, [
    { text: 'ทดสอบ', is_final: true, language: 'th' },
    { text: '<fin>', is_final: true },
  ]);

  // Next turn sends activityStart lazily and activityEnd when finalize has no buffered transcript.
  session.sent.length = 0;
  adapter.sendAudioBase64(Buffer.alloc(160, 1).toString('base64'));
  assert.deepEqual(session.sent[0], { activityStart: {} });
  assert.equal(adapter.sendFinalize(), true);
  assert.deepEqual(session.sent.at(-1), { activityEnd: {} });
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'Second', languageCode: 'en-US' },
  });
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1]?.tokens, [
    { text: 'Second', is_final: true, language: 'en' },
    { text: '<fin>', is_final: true },
  ]);
  adapter.close();
});

test('Gemini Transcribe Live 1 memory refresh rotates the underlying session at an idle boundary with fresh hints', async () => {
  const sessions: FakeRealtimeSession[] = [];
  const configs: OpenGeminiTranscribeSessionParams[] = [];
  let vocabulary = ['first'];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ customVocabulary: vocabulary }),
    openSession: async (params) => {
      const session = makeFakeSession();
      sessions.push(session);
      configs.push(params);
      return session;
    },
  });
  const { handlers } = makeHandlers();
  adapter.start(handlers);
  vocabulary = ['second'];
  adapter.scheduleMemoryRefresh();
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0]?.closed, true);
  const firstConfig = configs[0]?.config as unknown as {
    inputAudioTranscription: { customVocabulary?: string[] };
  };
  const secondConfig = configs[1]?.config as unknown as {
    inputAudioTranscription: { customVocabulary?: string[] };
  };
  assert.deepEqual(firstConfig.inputAudioTranscription.customVocabulary, ['first']);
  assert.deepEqual(secondConfig.inputAudioTranscription.customVocabulary, ['second']);
  adapter.close();
});

test('Gemini Transcribe Live 1 replays messages delivered by the fresh session during rotation instead of dropping them', async () => {
  const sessions: FakeRealtimeSession[] = [];
  let openCount = 0;
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async (params) => {
      const session = makeFakeSession();
      sessions.push(session);
      openCount += 1;
      if (openCount === 2) {
        // Early message from the fresh session arrives while rotation is still unwinding.
        emitServerContent(params.callbacks, {
          inputTranscription: { text: 'During rotation', languageCode: 'en-US' },
        });
      }
      return session;
    },
  });
  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);
  adapter.scheduleMemoryRefresh();
  await new Promise((resolve) => setTimeout(resolve, 380));
  assert.equal(sessions.length, 2);
  assert.ok(
    messages.some((msg) =>
      Array.isArray(msg.tokens)
        ? msg.tokens.some(
            (token) =>
              token.text === 'During rotation' && token.is_final === true
          )
        : false
    ),
    'Expected early fresh-session message to be queued and replayed after rotation'
  );
  adapter.close();
});

test('Gemini Transcribe Live 1 bounds deferred audio by decoded bytes across rotation/reconnect', async () => {
  const sentBySession: FakeRealtimeSession[] = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async () => {
      const session = makeFakeSession();
      sentBySession.push(session);
      return session;
    },
  });
  const { handlers } = makeHandlers();
  adapter.start(handlers);
  // Simulate a slow reconnect/rotation window by terminating then sending many large frames
  // before the reconnect timer fires.
  adapter.terminateActiveSocket();
  const large = Buffer.alloc(120_000, 1).toString('base64');
  adapter.sendAudioBase64(large);
  adapter.sendAudioBase64(large);
  adapter.sendAudioBase64(large);
  adapter.sendAudioBase64(large);
  adapter.sendAudioBase64(large);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(sentBySession.length, 2);
  const forwardBytes = sentBySession[1]!.sent.reduce((sum, entry) => {
    const audio = entry.audio as { data?: string } | undefined;
    return sum + (audio?.data ? Buffer.from(audio.data, 'base64').length : 0);
  }, 0);
  assert.ok(
    forwardBytes <= 384_000,
    `Expected deferred audio bytes bounded, got ${forwardBytes}`
  );
  adapter.close();
});
