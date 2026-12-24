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

  // Final VERBATIM turn buffers until Gemini's separate turnComplete, then emits one final token + one <end>.
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'Hello world.', languageCode: 'en-US' },
  });
  assert.equal(messages.length, 2, 'final transcript buffers until turnComplete');
  emitServerContent(params.callbacks, { turnComplete: true });
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2]?.tokens, [
    { text: 'Hello world.', is_final: true, language: 'en' },
    { text: '<end>', is_final: true },
  ]);

  // Interim hypotheses without languageCodes keep their two-field token shape.
  assert.deepEqual(messages[0]?.tokens, [{ text: 'Hello', is_final: false }]);

  // A fresh interim then empty text retracts provisional text; languageCode is attached when present.
  emitServerContent(params.callbacks, {
    interimInputTranscription: { text: 'Again', languageCode: 'en-US' },
  });
  emitServerContent(params.callbacks, {
    interimInputTranscription: { text: '' },
  });
  assert.deepEqual(messages[3]?.tokens, [
    { text: 'Again', is_final: false, language: 'en' },
  ]);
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

test('Gemini Transcribe Live 1 preserves onPcmSent callbacks through deferred audio replay and replays deferred audio before queued messages', async () => {
  const sessions: FakeRealtimeSession[] = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async (params) => {
      const session = makeFakeSession();
      sessions.push(session);
      if (sessions.length === 2) {
        // Queue a fresh-session server message while rotation is still unwinding.
        emitServerContent(params.callbacks, {
          inputTranscription: { text: 'rotated', languageCode: 'en-US' },
          turnComplete: true,
        });
      }
      return session;
    },
  });
  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);
  adapter.scheduleMemoryRefresh();
  // Rotation starts on the 250ms poll; send audio while rotating/reconnecting.
  await new Promise((resolve) => setTimeout(resolve, 270));
  const pcm = Buffer.alloc(320, 2);
  const callbacks: Array<{ length: number; at: number }> = [];
  adapter.sendAudioBase64(pcm.toString('base64'), (buf, now) =>
    callbacks.push({ length: buf.length, at: now })
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sessions.length, 2);
  assert.equal(callbacks.length, 1, 'deferred audio replay must preserve onPcmSent');
  assert.equal(callbacks[0]?.length, pcm.length);
  assert.equal(callbacks.every((entry) => entry.at > 0), true);
  // The audio frame must be replayed before queued fresh-session messages.
  const freshSent = sessions[1]!.sent;
  const audioIndex = freshSent.findIndex((entry) => Boolean(entry.audio));
  assert.ok(audioIndex >= 0, 'Expected deferred audio forwarded to fresh session');
  assert.ok(
    messages.some((msg) =>
      (msg.tokens ?? []).some(
        (token) => token.text === 'rotated' && token.is_final === true
      )
    ),
    'Expected queued fresh-session transcript to replay after deferred audio'
  );
  adapter.close();
});

test('Gemini Transcribe Live 1 buffers multi-chunk final transcription and emits one combined final token at turnComplete', async () => {
  let callbacks: OpenGeminiTranscribeSessionParams['callbacks'] | null = null;
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US', 'th-TH'], customVocabulary: [] }),
    openSession: async (params) => {
      callbacks = params.callbacks;
      return makeFakeSession();
    },
  });
  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);
  emitServerContent(callbacks!, {
    inputTranscription: { text: 'Hello', languageCode: 'en-US' },
  });
  emitServerContent(callbacks!, {
    inputTranscription: { text: ' world', languageCode: 'en-US' },
  });
  assert.equal(messages.length, 0, 'no final transcript or premature <end> per chunk');
  emitServerContent(callbacks!, { turnComplete: true });
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0]?.tokens, [
    { text: 'Hello world', is_final: true, language: 'en' },
    { text: '<end>', is_final: true },
  ]);
  adapter.close();
});

async function flushImmediate(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('Gemini Transcribe Live abortBeforeStart stops a connected adapter before start and reports unavailable/aborted health', async () => {
  const opened: Array<{ params: OpenGeminiTranscribeSessionParams; session: FakeRealtimeSession }> = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async (params) => {
      const session = makeFakeSession();
      opened.push({ params, session });
      return session;
    },
  });
  const { handlers } = makeHandlers();
  adapter.abortBeforeStart();
  assert.equal(opened[0]?.session.closed, true);
  adapter.start(handlers);
  adapter.sendAudioBase64(Buffer.alloc(320, 1).toString('base64'));
  assert.equal(opened[0]?.session.sent.length, 0, 'aborted adapter must not send audio');
  assert.equal(adapter.sendFinalize(), false);
  assert.equal(adapter.sendAgentText('x', true), false);
  assert.equal(adapter.getCurrentSttLagMs(), 0);
  assert.throws(
    () => adapter.assertPostHandshakeHealthy(),
    /Gemini Transcribe Live session is unavailable\./
  );
  adapter.close();
  assert.equal(opened.length, 1);

  // When isAborted() flips true, the post-handshake error names client disconnect and closes the session.
  const abortedOpened: FakeRealtimeSession[] = [];
  let aborted = false;
  const abortedAdapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => aborted,
    buildSessionHints: () => ({ languageCodes: [], customVocabulary: [] }),
    openSession: async () => {
      const session = makeFakeSession();
      abortedOpened.push(session);
      return session;
    },
  });
  aborted = true;
  assert.throws(
    () => abortedAdapter.assertPostHandshakeHealthy(),
    /Client disconnected during Gemini Transcribe Live setup\./
  );
  assert.equal(abortedOpened[0]?.closed, true);
});

test('Gemini Transcribe Live manual pending finals coalesce with language precedence and send activityEnd only when activity is open', async () => {
  const opened: Array<{ params: OpenGeminiTranscribeSessionParams; session: FakeRealtimeSession }> = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'manual',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: [], customVocabulary: [] }),
    openSession: async (params) => {
      const session = makeFakeSession();
      opened.push({ params, session });
      return session;
    },
  });
  const session = opened[0]!.session;
  const params = opened[0]!.params;
  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);

  // Activity open + multi-chunk pending final: last explicit language wins, undefined preserves.
  adapter.sendAudioBase64(Buffer.alloc(160, 1).toString('base64'));
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'Hello', languageCode: 'en-US' },
  });
  emitServerContent(params.callbacks, {
    inputTranscription: { text: ' world' },
  });
  emitServerContent(params.callbacks, {
    inputTranscription: { text: ' again', languageCode: 'th-TH' },
  });
  assert.equal(messages.length, 0, 'manual final transcripts buffer before finalize');
  assert.equal(adapter.sendFinalize(), true);
  assert.deepEqual(session.sent.at(-1), { activityEnd: {} });
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0]?.tokens, [
    { text: 'Hello world again', is_final: true, language: 'th' },
    { text: '<fin>', is_final: true },
  ]);

  // Pending final with no open manual activity emits without sending activityEnd.
  session.sent.length = 0;
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'No', languageCode: 'en-US' },
  });
  emitServerContent(params.callbacks, {
    inputTranscription: { text: ' audio' },
  });
  assert.equal(adapter.sendFinalize(), true);
  assert.equal(session.sent.length, 0, 'no activityEnd when activity was never opened');
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1]?.tokens, [
    { text: 'No audio', is_final: true, language: 'en' },
    { text: '<fin>', is_final: true },
  ]);

  // Empty finalize requests remote finalize; a later final emits immediately with <fin>.
  assert.equal(adapter.sendFinalize(), true);
  assert.deepEqual(session.sent, [{ activityEnd: {} }]);
  emitServerContent(params.callbacks, {
    inputTranscription: { text: 'After finalize', languageCode: 'en-US' },
  });
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2]?.tokens, [
    { text: 'After finalize', is_final: true, language: 'en' },
    { text: '<fin>', is_final: true },
  ]);
  adapter.close();
});

test('Gemini Transcribe Live auto final fallback emits after 80ms, resets on new chunks, and turnComplete flushes immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let callbacks: OpenGeminiTranscribeSessionParams['callbacks'] | null = null;
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async (params) => {
      callbacks = params.callbacks;
      return makeFakeSession();
    },
  });
  const { handlers, messages } = makeHandlers();
  adapter.start(handlers);

  emitServerContent(callbacks!, { inputTranscription: { text: 'Hello' } });
  t.mock.timers.tick(79);
  assert.equal(messages.length, 0);
  emitServerContent(callbacks!, { inputTranscription: { text: ' there' } });
  t.mock.timers.tick(79);
  assert.equal(messages.length, 0, 'second chunk resets the 80ms fallback timer');
  t.mock.timers.tick(1);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0]?.tokens, [
    { text: 'Hello there', is_final: true },
    { text: '<end>', is_final: true },
  ]);

  emitServerContent(callbacks!, {
    inputTranscription: { text: 'Third', languageCode: 'en-US' },
  });
  t.mock.timers.tick(50);
  emitServerContent(callbacks!, { turnComplete: true });
  assert.equal(messages.length, 2, 'turnComplete flushes buffered final immediately');
  assert.deepEqual(messages[1]?.tokens, [
    { text: 'Third', is_final: true, language: 'en' },
    { text: '<end>', is_final: true },
  ]);
  t.mock.timers.tick(100);
  assert.equal(messages.length, 2, 'cleared fallback timer must not double-emit');
  adapter.close();
});

test('Gemini Transcribe Live caps deferred audio at 250 frames during rotation and preserves callback order', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessions: FakeRealtimeSession[] = [];
  const commits: string[] = [];
  let rotatedCount = 0;
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async () => {
      const session = makeFakeSession();
      sessions.push(session);
      return session;
    },
  });
  const { handlers } = makeHandlers();
  handlers.onBeforeSocketCommit = (reason) => commits.push(reason);
  handlers.onSessionRotated = () => {
    rotatedCount += 1;
  };
  adapter.start(handlers);
  adapter.scheduleMemoryRefresh();
  t.mock.timers.tick(250); // poll triggers rotation and suspends while opening fresh session

  const callbackValues: number[] = [];
  for (let i = 1; i <= 251; i += 1) {
    adapter.sendAudioBase64(
      Buffer.from([i & 0xff, 0, 0, 0]).toString('base64'),
      (pcm) => callbackValues.push(pcm[0] ?? -1)
    );
  }
  await flushImmediate();
  await flushImmediate();
  assert.deepEqual(commits, ['memory_refresh']);
  assert.equal(rotatedCount, 1);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0]?.closed, true);
  assert.equal(callbackValues.length, 250);
  assert.equal(callbackValues[0], 2, 'oldest deferred frame is dropped by count cap');
  assert.equal(callbackValues[249], 251);
  const forwarded = sessions[1]!.sent.filter((entry) => 'audio' in entry);
  assert.equal(forwarded.length, 250);
  const firstAudio = forwarded[0]?.audio as { data: string } | undefined;
  assert.equal(firstAudio?.data, Buffer.from([2, 0, 0, 0]).toString('base64'));
  adapter.close();
});

test('Gemini Transcribe Live defers audio during reconnect, drops oldest over 250 frames, and replays in order after reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessions: FakeRealtimeSession[] = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async () => {
      const session = makeFakeSession();
      sessions.push(session);
      return session;
    },
  });
  const { handlers } = makeHandlers();
  adapter.start(handlers);
  adapter.terminateActiveSocket();
  assert.equal(sessions[0]?.closed, true);

  const callbackValues: number[] = [];
  for (let i = 1; i <= 251; i += 1) {
    adapter.sendAudioBase64(
      Buffer.from([i & 0xff, 0, 0, 0]).toString('base64'),
      (pcm) => callbackValues.push(pcm[0] ?? -1)
    );
  }
  assert.equal(sessions.length, 1, 'reconnect waits for the 250ms timer');
  t.mock.timers.tick(250);
  await flushImmediate();
  await flushImmediate();
  assert.equal(sessions.length, 2);
  assert.equal(callbackValues.length, 250);
  assert.equal(callbackValues[0], 2);
  assert.equal(callbackValues[249], 251);
  const forwarded = sessions[1]!.sent.filter((entry) => 'audio' in entry);
  assert.equal(forwarded.length, 250);
  const firstAudio = forwarded[0]?.audio as { data: string } | undefined;
  assert.equal(firstAudio?.data, Buffer.from([2, 0, 0, 0]).toString('base64'));
  const lastAudio = forwarded[249]?.audio as { data: string } | undefined;
  assert.equal(lastAudio?.data, Buffer.from([251, 0, 0, 0]).toString('base64'));
  adapter.close();
});

test('Gemini Transcribe Live reconnect exhaustion reports runtime error and 1011 close after two failed reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let openCalls = 0;
  const errors: string[] = [];
  const closes: Array<{ code: number; reason: string }> = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async () => {
      openCalls += 1;
      if (openCalls === 1) return makeFakeSession();
      throw new Error('reconnect down');
    },
  });
  const { handlers, health } = makeHandlers();
  handlers.onRuntimeError = (msg) => errors.push(msg);
  handlers.onRuntimeClose = (code, reason) => closes.push({ code, reason });
  adapter.start(handlers);

  adapter.terminateActiveSocket();
  t.mock.timers.tick(250);
  await flushImmediate();
  await flushImmediate();
  assert.equal(openCalls, 2);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(750);
  await flushImmediate();
  await flushImmediate();
  assert.equal(openCalls, 3);
  assert.deepEqual(errors, [
    'Gemini Transcribe Live connection lost: reconnect down',
  ]);
  assert.deepEqual(closes, [{ code: 1011, reason: 'reconnect down' }]);
  const healthDetails = health as Array<{ code?: string; detail?: string }>;
  assert.equal(healthDetails.length, 2);
  assert.equal(healthDetails[0]?.code, 'asr_stall');
  assert.equal(healthDetails[0]?.detail, 'terminated');
  assert.equal(healthDetails[1]?.detail, 'reconnect down');
  adapter.close();
});

test('Gemini Transcribe Live idle memory-refresh polls every 250ms until router is idle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessions: FakeRealtimeSession[] = [];
  const commits: string[] = [];
  let rotatedCount = 0;
  let routerIdle = false;
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async () => {
      const session = makeFakeSession();
      sessions.push(session);
      return session;
    },
  });
  const { handlers } = makeHandlers();
  handlers.isRouterIdle = () => routerIdle;
  handlers.onBeforeSocketCommit = (reason) => commits.push(reason);
  handlers.onSessionRotated = () => {
    rotatedCount += 1;
  };
  adapter.start(handlers);
  adapter.scheduleMemoryRefresh();

  t.mock.timers.tick(250);
  await flushImmediate();
  assert.equal(sessions.length, 1, 'busy router defers memory refresh');
  t.mock.timers.tick(250);
  await flushImmediate();
  assert.equal(sessions.length, 1);
  assert.deepEqual(commits, []);

  routerIdle = true;
  t.mock.timers.tick(250);
  await flushImmediate();
  await flushImmediate();
  assert.equal(sessions.length, 2);
  assert.deepEqual(commits, ['memory_refresh']);
  assert.equal(rotatedCount, 1);
  assert.equal(sessions[0]?.closed, true);
  assert.equal(sessions[1]?.closed, false);
  // One-shot: once consumed, further polls must not rotate again.
  t.mock.timers.tick(500);
  await flushImmediate();
  assert.equal(sessions.length, 2);
  adapter.close();
});

test('Gemini Transcribe Live ignores invalid/oversized audio, truncates odd PCM16 bytes, and computes STT lag', async () => {
  const opened: Array<{ params: OpenGeminiTranscribeSessionParams; session: FakeRealtimeSession }> = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'auto',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: ['en-US'], customVocabulary: [] }),
    openSession: async (params) => {
      const session = makeFakeSession();
      opened.push({ params, session });
      return session;
    },
  });
  const session = opened[0]!.session;
  const { handlers } = makeHandlers();
  adapter.start(handlers);

  adapter.sendAudioBase64('');
  adapter.sendAudioBase64('A'.repeat(262_145));
  assert.equal(session.sent.length, 0, 'empty and oversized base64 audio are ignored');

  const callbacks: Array<{ length: number; at: number }> = [];
  const odd = Buffer.from([1, 2, 3]);
  adapter.sendAudioBase64(odd.toString('base64'), (pcm, now) =>
    callbacks.push({ length: pcm.length, at: now })
  );
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0]?.length, 2, 'odd trailing PCM byte is truncated');
  adapter.sendAudioBase64(Buffer.alloc(318, 5).toString('base64'));
  const sentAudio = session.sent[0]?.audio as { data: string } | undefined;
  assert.equal(sentAudio?.data, Buffer.from([1, 2]).toString('base64'));
  assert.equal(adapter.getCurrentSttLagMs(), 0, 'no proc time recorded yet');

  // Add 318 more bytes so total forwarded = 320 bytes.
  // bytesPerMs = (16000*2)/1000 = 32 bytes/ms => 10ms sent.
  adapter.noteFinalAudioProcMs(Number.NaN);
  adapter.noteFinalAudioProcMs(-3);
  adapter.noteFinalAudioProcMs(4);
  assert.equal(adapter.getCurrentSttLagMs(), 6);
  adapter.noteFinalAudioProcMs(3); // lower value ignored
  assert.equal(adapter.getCurrentSttLagMs(), 6);
  adapter.noteFinalAudioProcMs(Number.POSITIVE_INFINITY);
  assert.equal(adapter.getCurrentSttLagMs(), 6);
  adapter.noteFinalAudioProcMs(20);
  assert.equal(adapter.getCurrentSttLagMs(), 0, 'lag clamps at zero');
  adapter.close();
});

test('Gemini Transcribe Live manual memory-refresh poll waits until manual activityEnd clears activity', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessions: FakeRealtimeSession[] = [];
  const commits: string[] = [];
  const adapter = await GeminiTranscribeSttSession.connect({
    inputSampleRate: 16000,
    turnMode: 'manual',
    isAborted: () => false,
    buildSessionHints: () => ({ languageCodes: [], customVocabulary: [] }),
    openSession: async () => {
      const session = makeFakeSession();
      sessions.push(session);
      return session;
    },
  });
  const { handlers } = makeHandlers();
  handlers.onBeforeSocketCommit = (reason) => commits.push(reason);
  adapter.start(handlers);
  adapter.sendAudioBase64(Buffer.alloc(160, 1).toString('base64'));
  adapter.scheduleMemoryRefresh();

  t.mock.timers.tick(250);
  await flushImmediate();
  t.mock.timers.tick(250);
  await flushImmediate();
  assert.equal(sessions.length, 1, 'open manual activity defers memory refresh');
  assert.deepEqual(commits, []);

  adapter.sendFinalize();
  t.mock.timers.tick(250);
  await flushImmediate();
  await flushImmediate();
  assert.equal(sessions.length, 2);
  assert.deepEqual(commits, ['memory_refresh']);
  adapter.close();
});
