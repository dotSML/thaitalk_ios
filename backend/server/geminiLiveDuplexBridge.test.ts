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
