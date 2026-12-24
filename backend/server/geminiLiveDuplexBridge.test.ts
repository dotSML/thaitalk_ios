import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  LanguageCode,
  LiveTurnTelemetry,
} from './shared/types/translator.ts';
import {
  connectGeminiLiveDuplexBridge,
  type DuplexSessionLike,
  type GeminiLiveDuplexBridgeOptions,
  type OpenGeminiLiveDuplexSessionParams,
} from './geminiLiveDuplexBridge.ts';
import { LIVE_AUDIO_HOLD_BUDGET_MS } from './liveOutputGate.ts';
import type { ConnectUnifiedLiveBridgeOptions } from './liveBridgeTypes.ts';

class FakeDuplexSession implements DuplexSessionLike {
  readonly interactionId: string;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly received: Array<Record<string, unknown>> = [];
  completeCalled = false;
  detachCalled = false;
  private queue: Record<string, unknown>[] = [];
  private waiter: ((value: IteratorResult<Record<string, unknown>>) => void) | null =
    null;
  private ended = false;

  constructor(interactionId = 'int_1') {
    this.interactionId = interactionId;
  }

  send(event: Record<string, unknown>): Promise<void> {
    this.sent.push(event);
    return Promise.resolve();
  }

  complete(): Promise<void> {
    this.completeCalled = true;
    return Promise.resolve();
  }

  detach(): void {
    this.detachCalled = true;
    this.end();
  }

  end(): void {
    this.ended = true;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter({ value: undefined, done: true });
    }
  }

  push(event: Record<string, unknown>): void {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter({ value: event, done: false });
      return;
    }
    this.queue.push(event);
  }

  async *receive(): AsyncIterableIterator<Record<string, unknown>> {
    while (true) {
      const queued = this.queue.shift();
      if (queued) {
        yield queued;
        continue;
      }
      if (this.ended) return;
      const next = await new Promise<IteratorResult<Record<string, unknown>>>(
        (resolve) => {
          this.waiter = resolve;
        }
      );
      if (next.done) return;
      yield next.value;
    }
  }
}

interface Captured {
  inputTranscripts: Array<{
    text: string;
    turnId: number;
    provisional?: boolean;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  }>;
  outputTranscripts: Array<{
    text: string;
    turnId: number;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  }>;
  audioChunks: Array<{
    data: string;
    turnId: number;
    targetLang?: LanguageCode;
  }>;
  turnCompletes: Array<{
    empty: boolean | undefined;
    turnId: number;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  }>;
  telemetry: LiveTurnTelemetry[];
  guardrail: Array<{
    turnId?: number;
    targetLang?: LanguageCode;
    reason: string;
    action: string;
  }>;
  runtimeErrors: string[];
  closes: Array<{ code: number; reason: string }>;
}

function makeOptions(
  sessions: FakeDuplexSession[],
  opened: OpenGeminiLiveDuplexSessionParams[],
  overrides?: Partial<ConnectUnifiedLiveBridgeOptions['params']>
): { options: GeminiLiveDuplexBridgeOptions; captured: Captured } {
  const captured: Captured = {
    inputTranscripts: [],
    outputTranscripts: [],
    audioChunks: [],
    turnCompletes: [],
    telemetry: [],
    guardrail: [],
    runtimeErrors: [],
    closes: [],
  };
  const options: GeminiLiveDuplexBridgeOptions = {
    apiKey: '',
    geminiApiKey: 'gm_test',
    params: {
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      liveModel: 'gemini-live-duplex-1',
      liveTts: 'soniox-tts-rt-v2',
      enSpeakerGender: 'male',
      thSpeakerGender: 'female',
      enSpeakerName: 'Alex',
      thSpeakerName: 'Mali',
      recentContext: [],
      speakerMemory: { vocabulary: [], corrections: [] },
      ...overrides,
    },
    isAborted: () => false,
    onInputTranscript: (text, turnId, meta) =>
      captured.inputTranscripts.push({
        text,
        turnId,
        provisional: meta?.provisional,
        sourceLang: meta?.sourceLang,
        targetLang: meta?.targetLang,
      }),
    onOutputTranscript: (text, turnId, langs) =>
      captured.outputTranscripts.push({
        text,
        turnId,
        sourceLang: langs?.sourceLang,
        targetLang: langs?.targetLang,
      }),
    onAudioChunk: (data, turnId, targetLang) =>
      captured.audioChunks.push({ data, turnId, targetLang }),
    onTurnComplete: (empty, turnId, meta) =>
      captured.turnCompletes.push({
        empty,
        turnId,
        sourceLang: meta?.sourceLang,
        targetLang: meta?.targetLang,
      }),
    onTurnTelemetry: (telemetry) => captured.telemetry.push(telemetry),
    onGuardrailEvent: (event) =>
      captured.guardrail.push({
        turnId: event.turnId,
        targetLang: event.targetLang,
        reason: event.reason,
        action: event.action,
      }),
    onRuntimeError: (message) => captured.runtimeErrors.push(message),
    onRuntimeClose: (code, reason) => captured.closes.push({ code, reason }),
    openDuplexSession: async (params) => {
      opened.push(params);
      const session =
        sessions.length > 0
          ? sessions.shift()!
          : new FakeDuplexSession(params.interactionId ?? 'int_1');
      return session;
    },
  };
  return { options, captured };
}

async function flush(): Promise<void> {
  // Drain pending microtasks (async iterator delivery, send promises) without a fixed wall-clock sleep.
  await new Promise<void>((resolve) => setImmediate(resolve));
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
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

test('Duplex bridge forwards audio, maps transcripts/audio into turns, emits complete, and closes cleanly', async () => {
  const first = new FakeDuplexSession('int_1');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([first], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);
  assert.equal(controller.model, 'gemini-live-duplex-1');
  assert.equal(controller.getSttRegion?.(), null);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.inputSampleRate, 16000);
  assert.match(opened[0]?.instruction ?? '', /ONLY the translation/i);

  const pcm = Buffer.alloc(320, 2).toString('base64');
  controller.sendAudioBase64(pcm);
  await flush();
  assert.equal(first.sent.length, 1);
  assert.deepEqual(first.sent[0], {
    event_type: 'input.audio.append',
    data: pcm,
  });

  // User speaks Thai; interim provisional then final transcript.
  first.push({
    event_type: 'output.transcript.start',
    transcript_id: 'u1',
    source: 'user',
  });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'สวัสดี',
    transcription_type: 'interim',
  });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'สวัสดีครับ',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  await flush();

  assert.ok(
    captured.inputTranscripts.some(
      (item) =>
        item.turnId === 1 && item.provisional === true && item.text === 'สวัสดี'
    )
  );
  assert.ok(
    captured.inputTranscripts.some(
      (item) =>
        item.turnId === 1 && !item.provisional && item.text === 'สวัสดีครับ'
    )
  );

  // Model translates to English and streams audio on the same turn.
  first.push({
    event_type: 'output.transcript.start',
    transcript_id: 'm1',
    source: 'model',
  });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm1',
    text: 'Hello.',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  first.push({
    event_type: 'output.audio.start',
    stream_id: 's1',
    mime_type: 'audio/pcm;rate=24000',
  });
  first.push({
    event_type: 'output.audio.append',
    stream_id: 's1',
    data: 'QUJD',
  });
  first.push({ event_type: 'output.audio.stop', stream_id: 's1' });
  await flush();

  assert.deepEqual(captured.outputTranscripts[0], {
    text: 'Hello.',
    turnId: 1,
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.deepEqual(captured.audioChunks[0], {
    data: 'QUJD',
    turnId: 1,
    targetLang: 'en',
  });

  await waitForCondition(
    () => captured.turnCompletes.length === 1,
    2_000,
    'model turn completion'
  );
  assert.equal(captured.turnCompletes.length, 1);
  assert.equal(captured.turnCompletes[0]?.turnId, 1);
  assert.equal(captured.turnCompletes[0]?.empty, false);
  assert.equal(captured.turnCompletes[0]?.targetLang, 'en');

  controller.close();
  assert.equal(first.completeCalled, true);
  await flush();
  assert.equal(first.detachCalled, true);
});

test('Duplex bridge converts 8 kHz input to 16 kHz before forwarding', async () => {
  const first = new FakeDuplexSession('int_8k');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options } = makeOptions([first], opened, { inputSampleRate: 8000 });
  const controller = await connectGeminiLiveDuplexBridge(options);
  const pcm8k = Buffer.alloc(4);
  pcm8k.writeInt16LE(1000, 0);
  pcm8k.writeInt16LE(3000, 2);
  controller.sendAudioBase64(pcm8k.toString('base64'));
  await flush();
  const data = first.sent[0]?.data as string;
  const out = Buffer.from(data, 'base64');
  assert.equal(out.length, 8);
  assert.equal(out.readInt16LE(2), 1000);
  assert.equal(out.readInt16LE(4), 2000);
  controller.close();
});

test('Duplex bridge drops trailing audio for a cancelled turn and starts fresh audio on a new stream', async () => {
  const first = new FakeDuplexSession('int_cancel');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([first], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);

  first.push({
    event_type: 'output.transcript.start',
    transcript_id: 'u1',
    source: 'user',
  });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'Hello',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  // Matching output transcript validates the turn before audio is released.
  first.push({
    event_type: 'output.transcript.start',
    transcript_id: 'm1',
    source: 'model',
  });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm1',
    text: 'สวัสดี',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  first.push({ event_type: 'output.audio.start', stream_id: 's1' });
  first.push({
    event_type: 'output.audio.append',
    stream_id: 's1',
    data: 'TURB',
  });
  await flush();
  assert.equal(captured.audioChunks.length, 1);
  const firstTurnId = captured.audioChunks[0]!.turnId;

  controller.onCancelPlayback?.(firstTurnId);
  first.push({
    event_type: 'output.audio.append',
    stream_id: 's1',
    data: 'RFJPUA==',
  });
  first.push({ event_type: 'output.audio.stop', stream_id: 's1' });
  await flush();
  assert.equal(captured.audioChunks.length, 1);

  // A new validated output stream after the cancelled one plays on a fresh turn.
  first.push({
    event_type: 'output.transcript.start',
    transcript_id: 'm2',
    source: 'model',
  });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm2',
    text: 'ขอบคุณ',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'm2' });
  first.push({ event_type: 'output.audio.start', stream_id: 's2' });
  first.push({
    event_type: 'output.audio.append',
    stream_id: 's2',
    data: 'TkVX',
  });
  await waitForCondition(
    () => captured.audioChunks.length === 2,
    1_500,
    'fresh-turn audio chunk'
  );
  assert.equal(captured.audioChunks.length, 2);
  assert.notEqual(captured.audioChunks[1]?.turnId, firstTurnId);
  controller.close();
});

test('Duplex bridge rejects meta-commentary, echo, and unvalidated audio with zero output/audio', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = new FakeDuplexSession('int_guard');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([first], opened, {
    direction: 'en-to-th',
  });
  const controller = await connectGeminiLiveDuplexBridge(options);

  // Turn 1: meta-commentary transcript + audio -> zero output/audio + guardrail event.
  first.push({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'Hello',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  first.push({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm1',
    text: 'Sure, I can help you translate that! This phrase carries a warm nuance.',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  first.push({ event_type: 'output.audio.start', stream_id: 's1' });
  first.push({ event_type: 'output.audio.append', stream_id: 's1', data: 'QkFE' });
  first.push({ event_type: 'output.audio.stop', stream_id: 's1' });
  await flush();
  assert.equal(captured.outputTranscripts.length, 0);
  assert.equal(captured.audioChunks.length, 0);
  assert.equal(captured.guardrail.length, 1);
  assert.equal(captured.guardrail[0]?.action, 'rejected');

  // Turn 2 (new user input clears rejection suppression): same-language echo rejected.
  first.push({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u2',
    text: 'Good morning',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'u2' });
  first.push({ event_type: 'output.transcript.start', transcript_id: 'm2', source: 'model' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm2',
    text: 'Good morning',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'm2' });
  first.push({ event_type: 'output.audio.start', stream_id: 's2' });
  first.push({ event_type: 'output.audio.append', stream_id: 's2', data: 'QkFE' });
  first.push({ event_type: 'output.audio.stop', stream_id: 's2' });
  await flush();
  assert.equal(captured.outputTranscripts.length, 0);
  assert.equal(captured.audioChunks.length, 0);
  assert.equal(captured.guardrail.length, 2);
  assert.equal(captured.guardrail[1]?.reason, 'echo');

  // Turn 3: audio-only output without a transcript is dropped rather than spoken.
  first.push({ event_type: 'output.transcript.start', transcript_id: 'u3', source: 'user' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u3',
    text: 'Thank you',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'u3' });
  first.push({ event_type: 'output.audio.start', stream_id: 's3' });
  first.push({ event_type: 'output.audio.append', stream_id: 's3', data: 'T1JQ' });
  first.push({ event_type: 'output.audio.stop', stream_id: 's3' });
  t.mock.timers.tick(LIVE_AUDIO_HOLD_BUDGET_MS);
  assert.equal(captured.audioChunks.length, 0);
  controller.close();
});

test('Duplex bridge returns restart acks for config updates and reconnects on goAway', async () => {
  const first = new FakeDuplexSession('int_cfg');
  const second = new FakeDuplexSession('int_cfg');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([first, second], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);

  const toneAck = controller.onToneUpdate('polite');
  assert.ok(toneAck && 'pendingRestartKeys' in toneAck);
  assert.ok(toneAck.pendingRestartKeys.includes('tone'));
  const genderAck = controller.onGenderUpdate('female', 'male');
  assert.ok(genderAck && 'pendingRestartKeys' in genderAck);
  assert.ok(genderAck.pendingRestartKeys.includes('gender'));
  const profileAck = controller.updatePartnerProfile?.({
    politeParticle: 'khrap',
    register: 'formal',
    customGlossary: { Siam: 'สยาม' },
  });
  assert.ok(profileAck && 'pendingRestartKeys' in profileAck);
  assert.ok(profileAck.pendingRestartKeys.includes('partnerProfile'));
  const memoryAck = controller.updateMemory?.({
    speakerMemory: { vocabulary: ['Siam'], corrections: [] },
  });
  assert.ok(memoryAck && 'pendingRestartKeys' in memoryAck);
  assert.ok(memoryAck.pendingRestartKeys.includes('memory'));

  first.push({ goAway: { timeLeft: '10s' } });
  await waitForCondition(
    () => opened.length === 2,
    1_500,
    'goAway reconnect opening'
  );
  await flush();
  assert.equal(opened.length, 2);
  assert.equal(opened[1]?.interactionId, 'int_cfg');
  assert.equal(captured.closes.length, 0);
  controller.close();
});

test('Duplex bridge reconnects to the same interaction id on requires_reconnection and resumes audio', async () => {
  const first = new FakeDuplexSession('int_resume');
  const second = new FakeDuplexSession('int_resume');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([first, second], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);

  first.push({ event_type: 'interaction.requires_reconnection' });
  await flush();
  await waitForCondition(
    () => opened.length === 2,
    1_500,
    'requires_reconnection reopen'
  );
  await flush();
  assert.equal(opened.length, 2);
  assert.equal(opened[1]?.interactionId, 'int_resume');
  assert.equal(captured.runtimeErrors.length, 0);

  const pcm = Buffer.alloc(320, 3).toString('base64');
  controller.sendAudioBase64(pcm);
  await flush();
  assert.ok(
    second.sent.some(
      (event) =>
        event.event_type === 'input.audio.append' && event.data === pcm
    )
  );
  controller.close();
});

test('Duplex bridge sends silence keepalive while connected and idle', async () => {
  const first = new FakeDuplexSession('int_keepalive');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options } = makeOptions([first], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);
  await waitForCondition(
    () =>
      first.sent.some(
        (event) =>
          event.event_type === 'input.audio.append' &&
          typeof event.data === 'string'
      ),
    1_500,
    'silence keepalive frame'
  );
  const keepalive = first.sent.find(
    (event) =>
      event.event_type === 'input.audio.append' &&
      typeof event.data === 'string'
  );
  const keepaliveData = keepalive?.data;
  if (typeof keepaliveData !== 'string') {
    throw new Error('Expected a base64 keepalive payload.');
  }
  const silence = Buffer.from(keepaliveData, 'base64');
  assert.equal(silence.length, 3200);
  assert.ok(silence.every((byte) => byte === 0));
  controller.close();
});

test('Duplex bridge cleans input transcripts, rejects foreign noise, and reports echoFiltered: false', async () => {
  const second = new FakeDuplexSession('int_hygiene');
  const opened2: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options: hygieneOptions, captured } = makeOptions([second], opened2);
  const metas: Array<{ text: string; echoFiltered?: boolean; turnId: number }> =
    [];
  const baseOnInput = hygieneOptions.onInputTranscript;
  hygieneOptions.onInputTranscript = (text, turnId, meta) => {
    metas.push({ text, turnId, echoFiltered: meta?.echoFiltered });
    baseOnInput(text, turnId, meta);
  };
  const bridge = await connectGeminiLiveDuplexBridge(hygieneOptions);
  second.push({
    event_type: 'output.transcript.start',
    transcript_id: 'u1',
    source: 'user',
  });
  second.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: '  Hello   there  ',
    transcription_type: 'final',
  });
  second.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  await flush();
  const finalHello = metas.find((entry) => entry.text === 'Hello there');
  assert.ok(finalHello, 'Expected cleaned final transcript');
  assert.equal(finalHello?.echoFiltered, false);

  // Third-language foreign noise (Cyrillic) is rejected and suppresses model output.
  second.push({
    event_type: 'output.transcript.start',
    transcript_id: 'u2',
    source: 'user',
  });
  second.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u2',
    text: 'Привет',
    transcription_type: 'final',
  });
  second.push({ event_type: 'output.transcript.stop', transcript_id: 'u2' });
  second.push({
    event_type: 'output.transcript.start',
    transcript_id: 'm2',
    source: 'model',
  });
  second.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm2',
    text: 'สวัสดี',
    transcription_type: 'final',
  });
  second.push({ event_type: 'output.transcript.stop', transcript_id: 'm2' });
  await flush();
  assert.equal(
    metas.some((entry) => entry.text.includes('Привет')),
    false,
    'foreign noise must not be emitted as an input caption'
  );
  assert.equal(
    captured.outputTranscripts.some((entry) => entry.text === 'สวัสดี'),
    false,
    'model output for foreign noise turn must stay suppressed'
  );
  bridge.close();
});

test('Duplex bridge maps interaction.failed/error to fatal 1011 closes and interaction.cancelled/completed to fatal 1000', async () => {
  const cases: Array<{
    event: Record<string, unknown>;
    expectedReason: string;
    expectedRuntimeErrors: string[];
    expectedCode: number;
  }> = [
    {
      event: {
        event_type: 'interaction.failed',
        error: { message: 'quota exceeded' },
      },
      expectedReason: 'quota exceeded',
      expectedRuntimeErrors: ['quota exceeded'],
      expectedCode: 1011,
    },
    {
      event: { event_type: 'error' },
      expectedReason: 'Gemini Live Duplex reported an error.',
      expectedRuntimeErrors: ['Gemini Live Duplex reported an error.'],
      expectedCode: 1011,
    },
    {
      event: { event_type: 'interaction.cancelled' },
      expectedReason: 'Gemini Live Duplex interaction ended.',
      expectedRuntimeErrors: [],
      expectedCode: 1000,
    },
    {
      event: { event_type: 'interaction.completed' },
      expectedReason: 'Gemini Live Duplex interaction ended.',
      expectedRuntimeErrors: [],
      expectedCode: 1000,
    },
  ];

  for (const entry of cases) {
    const session = new FakeDuplexSession('int_fatal_case');
    const opened: OpenGeminiLiveDuplexSessionParams[] = [];
    const { options, captured } = makeOptions([session], opened);
    const controller = await connectGeminiLiveDuplexBridge(options);
    session.push(entry.event);
    await flush();

    assert.deepEqual(captured.runtimeErrors, entry.expectedRuntimeErrors, `runtime errors for ${String(entry.event.event_type)}`);
    assert.deepEqual(captured.closes, [
      { code: entry.expectedCode, reason: entry.expectedReason },
    ]);
    assert.equal(session.detachCalled, true, 'fatal close must detach the active session');

    // Once closed, subsequent terminal events are ignored.
    session.push({ event_type: 'interaction.failed', error: { message: 'late' } });
    await flush();
    assert.equal(captured.closes.length, 1);
    controller.close();
  }
});

test('Duplex bridge exhausts reconnect delays and reports a fatal 1011 close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = new FakeDuplexSession('int_reconnect_exhaust');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  let openCount = 0;
  const { options, captured } = makeOptions([first], opened);
  const health: Array<{ code: string; detail?: string }> = [];
  options.openDuplexSession = async (params) => {
    opened.push(params);
    openCount += 1;
    if (openCount === 1) return first;
    throw new Error('reconnect failed');
  };
  options.onHealthEvent = (event) => health.push({ code: event.code, detail: event.detail });
  const controller = await connectGeminiLiveDuplexBridge(options);

  first.push({ event_type: 'interaction.requires_reconnection' });
  await flush();
  assert.equal(opened.length, 1);
  assert.equal(health.length, 1);
  assert.equal(health[0]?.code, 'asr_stall');
  assert.equal(health[0]?.detail, 'server requested reconnection');

  t.mock.timers.tick(200);
  await flush();
  await flush();
  assert.equal(opened.length, 2);
  assert.equal(health.length, 2);
  assert.equal(health[1]?.detail, 'reconnect failed');

  t.mock.timers.tick(600);
  await flush();
  await flush();
  assert.equal(opened.length, 3);
  assert.equal(health.length, 3);
  assert.equal(health[2]?.detail, 'reconnect failed');

  t.mock.timers.tick(1200);
  await flush();
  await flush();
  assert.equal(opened.length, 4);
  assert.equal(health.length, 3, JSON.stringify({ health, opened: opened.length }));
  assert.equal(captured.runtimeErrors.length, 1);
  assert.match(captured.runtimeErrors[0] ?? '', /Gemini Live Duplex connection lost: reconnect failed/);
  assert.deepEqual(captured.closes, [
    { code: 1011, reason: 'reconnect failed' },
  ]);
  controller.close();
});

test('Duplex bridge output.interrupted cancels the active turn, drops its stream tail, and releases a fresh stream', async () => {
  const session = new FakeDuplexSession('int_interrupt_event');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([session], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);

  session.push({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  session.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'Hello',
    transcription_type: 'final',
  });
  session.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  session.push({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  session.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm1',
    text: 'สวัสดีครับ',
    transcription_type: 'final',
  });
  session.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  session.push({ event_type: 'output.audio.start', stream_id: 's1' });
  session.push({ event_type: 'output.audio.append', stream_id: 's1', data: 'QUJD' });
  session.push({ event_type: 'output.audio.stop', stream_id: 's1' });
  await flush();
  assert.equal(captured.audioChunks.length, 1);
  const firstTurnId = captured.audioChunks[0]!.turnId;

  session.push({ event_type: 'output.interrupted' });
  session.push({ event_type: 'output.audio.append', stream_id: 's1', data: 'RFJPUA==' });
  session.push({ event_type: 'output.audio.stop', stream_id: 's1' });
  await flush();
  assert.equal(captured.audioChunks.length, 1, 'trailing bytes on the interrupted stream must be dropped');

  // After the interrupted stream is released, the same stream id can carry a fresh turn.
  session.push({ event_type: 'output.transcript.start', transcript_id: 'm2', source: 'model' });
  session.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm2',
    text: 'ขอบคุณครับ',
    transcription_type: 'final',
  });
  session.push({ event_type: 'output.transcript.stop', transcript_id: 'm2' });
  session.push({ event_type: 'output.audio.start', stream_id: 's1' });
  session.push({ event_type: 'output.audio.append', stream_id: 's1', data: 'TkVX' });
  await flush();
  assert.equal(captured.audioChunks.length, 2);
  assert.notEqual(captured.audioChunks[1]?.turnId, firstTurnId);
  assert.equal(captured.audioChunks[1]?.data, 'TkVX');
  assert.equal(captured.outputTranscripts.length, 2);
  assert.equal(captured.outputTranscripts[1]?.text, 'ขอบคุณครับ');
  controller.close();
});

test('Duplex bridge onVoiceOutputUpdate(true) clears held pending audio and later unmute resumes emission', async () => {
  const session = new FakeDuplexSession('int_mute_pending');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  const { options, captured } = makeOptions([session], opened);
  const controller = await connectGeminiLiveDuplexBridge(options);

  session.push({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  session.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'Hello',
    transcription_type: 'final',
  });
  session.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  // Audio arrives before the matching output transcript, so it is held.
  session.push({ event_type: 'output.audio.start', stream_id: 's1' });
  session.push({ event_type: 'output.audio.append', stream_id: 's1', data: 'QUJD' });
  await flush();
  assert.equal(captured.audioChunks.length, 0);

  controller.onVoiceOutputUpdate(true);
  session.push({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  session.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm1',
    text: 'สวัสดีครับ',
    transcription_type: 'final',
  });
  session.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  await flush();
  assert.equal(captured.audioChunks.length, 0, 'muted turn must never flush pre-mute held audio');

  controller.onVoiceOutputUpdate(false);
  session.push({ event_type: 'output.audio.append', stream_id: 's1', data: 'TkVX' });
  await flush();
  assert.equal(captured.audioChunks.length, 1);
  assert.equal(captured.audioChunks[0]?.data, 'TkVX');
  controller.close();
});

test('Duplex bridge idle rotation triggers after 10 minutes only when no turn is incomplete', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const first = new FakeDuplexSession('int_idle');
  const second = new FakeDuplexSession('int_idle_next');
  const opened: OpenGeminiLiveDuplexSessionParams[] = [];
  let count = 0;
  const { options, captured } = makeOptions([first], opened);
  const health: Array<{ code: string; detail?: string }> = [];
  options.openDuplexSession = async (params) => {
    opened.push(params);
    count += 1;
    return count === 1 ? first : second;
  };
  options.onHealthEvent = (event) => health.push({ code: event.code, detail: event.detail });
  const controller = await connectGeminiLiveDuplexBridge(options);

  // Complete a short turn so it is not left active before the idle window.
  first.push({ event_type: 'output.transcript.start', transcript_id: 'u1', source: 'user' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u1',
    text: 'Hello',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'u1' });
  first.push({ event_type: 'output.transcript.start', transcript_id: 'm1', source: 'model' });
  first.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'm1',
    text: 'สวัสดีครับ',
    transcription_type: 'final',
  });
  first.push({ event_type: 'output.transcript.stop', transcript_id: 'm1' });
  await flush();

  t.mock.timers.tick(10 * 60 * 1000);
  await flush();
  t.mock.timers.tick(200);
  await flush();
  await flush();
  assert.equal(opened.length, 2, 'idle rotation opens a fresh session');
  assert.equal(opened[1]?.interactionId, undefined, 'idle rotation must not resume the old interaction');
  assert.equal(captured.closes.length, 0);
  assert.ok(health.some((event) => event.detail === 'idle session rotation'));
  controller.close();

  // Active/incomplete turn blocks idle rotation.
  const activeSession = new FakeDuplexSession('int_idle_blocked');
  const blockedOpened: OpenGeminiLiveDuplexSessionParams[] = [];
  const blocked = makeOptions([activeSession], blockedOpened);
  const blockedController = await connectGeminiLiveDuplexBridge(blocked.options);
  activeSession.push({ event_type: 'output.transcript.start', transcript_id: 'u2', source: 'user' });
  activeSession.push({
    event_type: 'output.transcript.delta',
    transcript_id: 'u2',
    text: 'Hello',
    transcription_type: 'interim',
  });
  await flush();
  t.mock.timers.tick(10 * 60 * 1000 + 2_000);
  await flush();
  assert.equal(blockedOpened.length, 1, 'incomplete turn must defer idle rotation');
  assert.equal(blocked.captured.closes.length, 0);
  blockedController.close();
});

test('Duplex bridge close waits for complete() to settle before detach and falls back when completion fails', async () => {
  const pendingSession = new FakeDuplexSession('int_close_pending');
  const completeResolvers: Array<() => void> = [];
  let completeCalls = 0;
  let detachCalls = 0;
  pendingSession.complete = () => {
    completeCalls += 1;
    return new Promise<void>((resolve) => {
      completeResolvers.push(resolve);
    });
  };
  const baseDetach = pendingSession.detach.bind(pendingSession);
  pendingSession.detach = () => {
    detachCalls += 1;
    baseDetach();
  };
  const openedPending: OpenGeminiLiveDuplexSessionParams[] = [];
  const pendingOpts = makeOptions([pendingSession], openedPending);
  const pendingController = await connectGeminiLiveDuplexBridge(pendingOpts.options);
  pendingController.close();
  assert.equal(completeCalls, 1);
  assert.equal(detachCalls, 0, 'detach must wait for completion promise to settle');
  assert.equal(completeResolvers.length, 1);
  completeResolvers[0]!();
  await flush();
  await flush();
  assert.equal(detachCalls, 1);
  pendingController.close();
  assert.equal(completeCalls, 1, 'second close is a no-op');
  assert.equal(detachCalls, 1);

  // Rejecting completion still detaches via .finally().
  const rejecting = new FakeDuplexSession('int_close_reject');
  let rejectDetachCalls = 0;
  rejecting.complete = () => Promise.reject(new Error('complete failed'));
  const baseRejectDetach = rejecting.detach.bind(rejecting);
  rejecting.detach = () => {
    rejectDetachCalls += 1;
    baseRejectDetach();
  };
  const openedReject: OpenGeminiLiveDuplexSessionParams[] = [];
  const rejectOptions = makeOptions([rejecting], openedReject).options;
  const rejectController = await connectGeminiLiveDuplexBridge(rejectOptions);
  rejectController.close();
  await flush();
  await flush();
  assert.equal(rejectDetachCalls, 1);

  // Synchronous throw from complete() falls back to detach immediately.
  const throwing = new FakeDuplexSession('int_close_throw');
  let throwDetachCalls = 0;
  throwing.complete = () => {
    throw new Error('complete threw');
  };
  const baseThrowDetach = throwing.detach.bind(throwing);
  throwing.detach = () => {
    throwDetachCalls += 1;
    baseThrowDetach();
  };
  const openedThrow: OpenGeminiLiveDuplexSessionParams[] = [];
  const throwOptions = makeOptions([throwing], openedThrow).options;
  const throwController = await connectGeminiLiveDuplexBridge(throwOptions);
  throwController.close();
  assert.equal(throwDetachCalls, 1);
});
