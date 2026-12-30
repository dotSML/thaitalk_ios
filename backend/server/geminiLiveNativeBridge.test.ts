import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveServerMessage } from '@google/genai';
import type {
  LanguageCode,
  LiveTurnTelemetry,
} from './shared/types/translator.ts';
import {
  connectGeminiLiveNativeBridge,
  type GeminiLiveNativeBridgeOptions,
  type GeminiLiveNativeSessionLike,
  type OpenGeminiLiveNativeSessionParams,
} from './geminiLiveNativeBridge.ts';
import { LIVE_AUDIO_HOLD_BUDGET_MS } from './liveOutputGate.ts';

interface FakeNativeSession extends GeminiLiveNativeSessionLike {
  sent: Array<Record<string, unknown>>;
  closed: boolean;
}

function makeFakeSession(): FakeNativeSession {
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

interface Captured {
  input: Array<{
    text: string;
    turnId: number;
    provisional?: boolean;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  }>;
  output: Array<{
    text: string;
    turnId: number;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  }>;
  audio: Array<{ data: string; turnId: number; targetLang?: LanguageCode }>;
  completes: Array<{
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
    detail?: string;
    action: string;
  }>;
  errors: string[];
  closes: Array<{ code: number; reason: string }>;
}

function makeOptions(
  session: FakeNativeSession,
  opened: OpenGeminiLiveNativeSessionParams[],
  overrides?: Partial<GeminiLiveNativeBridgeOptions['params']>
): { options: GeminiLiveNativeBridgeOptions; captured: Captured } {
  const captured: Captured = {
    input: [],
    output: [],
    audio: [],
    completes: [],
    telemetry: [],
    guardrail: [],
    errors: [],
    closes: [],
  };
  const options: GeminiLiveNativeBridgeOptions = {
    apiKey: '',
    geminiApiKey: 'gm_test',
    params: {
      direction: 'auto',
      partnerLang: 'en',
      turnMode: 'auto',
      tone: 'couple',
      liveModel: 'gemini-live-1-full',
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
      captured.input.push({
        text,
        turnId,
        provisional: meta?.provisional,
        sourceLang: meta?.sourceLang,
        targetLang: meta?.targetLang,
      }),
    onOutputTranscript: (text, turnId, langs) =>
      captured.output.push({
        text,
        turnId,
        sourceLang: langs?.sourceLang,
        targetLang: langs?.targetLang,
      }),
    onAudioChunk: (data, turnId, targetLang) =>
      captured.audio.push({ data, turnId, targetLang }),
    onTurnComplete: (empty, turnId, meta) =>
      captured.completes.push({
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
        detail: event.detail,
        action: event.action,
      }),
    onRuntimeError: (message) => captured.errors.push(message),
    onRuntimeClose: (code, reason) => captured.closes.push({ code, reason }),
    openGeminiLiveNativeSession: async (params) => {
      opened.push(params);
      return session;
    },
  };
  return { options, captured };
}

function emit(
  callbacks: OpenGeminiLiveNativeSessionParams['callbacks'],
  content: Record<string, unknown>
): void {
  callbacks.onmessage({ serverContent: content } as unknown as LiveServerMessage);
}

type NativeSessionCallbacks = OpenGeminiLiveNativeSessionParams['callbacks'];

function emitInterimInput(
  callbacks: NativeSessionCallbacks,
  text: string
): void {
  emit(callbacks, { interimInputTranscription: { text } });
}

function emitInputTranscript(
  callbacks: NativeSessionCallbacks,
  text: string
): void {
  emit(callbacks, { inputTranscription: { text } });
}

function emitOutputTranscript(
  callbacks: NativeSessionCallbacks,
  text: string
): void {
  emit(callbacks, { outputTranscription: { text } });
}

function emitModelAudio(
  callbacks: NativeSessionCallbacks,
  data: string
): void {
  emit(callbacks, { modelTurn: { parts: [{ inlineData: { data } }] } });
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

test('Live 1 Full bridge config, audio forwarding, transcripts, audio, and turn completion', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened);
  const controller = await connectGeminiLiveNativeBridge(options);
  assert.equal(controller.model, 'gemini-live-1-full');
  assert.equal(controller.getSttRegion?.(), null);
  assert.equal(opened.length, 1);
  const openedParams = opened[0]!;
  assert.equal(openedParams.model, 'gemini-live-1');
  const config = openedParams.config as unknown as Record<string, unknown>;
  assert.deepEqual(config.responseModalities, ['AUDIO']);
  assert.deepEqual(config.outputAudioTranscription, {});
  assert.match(String(config.systemInstruction), /ONLY the translated speech/i);
  const speech = config.speechConfig as {
    voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
  };
  assert.equal(speech.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
  assert.equal(config.realtimeInputConfig, undefined);

  const pcm = Buffer.alloc(320, 4).toString('base64');
  controller.sendAudioBase64(pcm);
  assert.deepEqual(session.sent[0], {
    audio: { data: pcm, mimeType: 'audio/pcm;rate=16000' },
  });

  emitInterimInput(openedParams.callbacks, 'สวัสดี');
  emitInputTranscript(openedParams.callbacks, 'สวัสดีครับ');
  emitOutputTranscript(openedParams.callbacks, 'Hello');
  emitModelAudio(openedParams.callbacks, 'QUJD');
  emit(openedParams.callbacks, { turnComplete: true });

  assert.ok(
    captured.input.some(
      (item) =>
        item.turnId === 1 && item.provisional === true && item.text === 'สวัสดี'
    )
  );
  assert.ok(
    captured.input.some(
      (item) =>
        item.turnId === 1 &&
        item.provisional === true &&
        item.text === ''
    )
  );
  assert.ok(
    captured.input.some(
      (item) =>
        item.turnId === 1 && !item.provisional && item.text === 'สวัสดีครับ'
    )
  );
  assert.deepEqual(captured.output[0], {
    text: 'Hello',
    turnId: 1,
    sourceLang: 'th',
    targetLang: 'en',
  });
  assert.deepEqual(captured.audio[0], {
    data: 'QUJD',
    turnId: 1,
    targetLang: 'en',
  });
  assert.equal(captured.completes.length, 1);
  assert.equal(captured.completes[0]?.empty, false);
  assert.equal(captured.completes[0]?.turnId, 1);
  assert.equal(captured.completes[0]?.targetLang, 'en');

  controller.close();
});

test('Live 1 Full bridge holds audio until matching output transcript validates, drops unvalidated audio, and resamples 8 kHz input', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened, {
    inputSampleRate: 8000,
  });
  const controller = await connectGeminiLiveNativeBridge(options);
  const openedParams = opened[0]!;

  const pcm8k = Buffer.alloc(4);
  pcm8k.writeInt16LE(1000, 0);
  pcm8k.writeInt16LE(3000, 2);
  controller.sendAudioBase64(pcm8k.toString('base64'));
  const sentAudio = session.sent[0]?.audio as
    | { data: string }
    | undefined;
  if (!sentAudio) throw new Error('Expected forwarded audio.');
  const forwarded = Buffer.from(sentAudio.data, 'base64');
  assert.equal(forwarded.length, 8);
  assert.equal(forwarded.readInt16LE(4), 2000);

  // Output audio arrives before input/output transcript: held, never emitted unvalidated.
  emitModelAudio(openedParams.callbacks, 'RUFSTFk=');
  assert.equal(captured.audio.length, 0);
  emitInputTranscript(openedParams.callbacks, 'Hello there');
  assert.equal(captured.audio.length, 0);

  // Matching validated output transcript releases the held audio for the turn.
  emitOutputTranscript(openedParams.callbacks, 'สวัสดีครับ');
  assert.equal(captured.audio.length, 1);
  assert.equal(captured.audio[0]?.targetLang, 'th');
  assert.ok(
    captured.output.some((item) => item.text === 'สวัสดีครับ')
  );

  // Audio arriving with no transcript is dropped after the bounded hold budget.
  emit(openedParams.callbacks, { turnComplete: true });
  emitModelAudio(openedParams.callbacks, 'T1JPVw==');
  t.mock.timers.tick(LIVE_AUDIO_HOLD_BUDGET_MS);
  assert.equal(captured.audio.length, 1);
  controller.close();
});

test('Live 1 Full bridge rejects meta-commentary, echo, and guardrail-violating output with zero text/audio', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened, {
    direction: 'en-to-th',
  });
  const controller = await connectGeminiLiveNativeBridge(options);
  const openedParams = opened[0]!;

  emitInputTranscript(openedParams.callbacks, 'Hello');
  emit(openedParams.callbacks, {
    outputTranscription: {
      text: 'Sure, I can help you translate that! This phrase carries a warm nuance.',
    },
    modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
    turnComplete: true,
  });
  assert.equal(captured.output.length, 0);
  assert.equal(captured.audio.length, 0);
  assert.equal(captured.guardrail.length, 1);
  assert.equal(captured.guardrail[0]?.action, 'rejected');
  assert.equal(captured.completes.at(-1)?.empty, true);

  // Same-language echo of the source speech is rejected (no echo audio/text).
  emitInputTranscript(openedParams.callbacks, 'Good morning');
  emit(openedParams.callbacks, {
    outputTranscription: { text: 'Good morning' },
    modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
    turnComplete: true,
  });
  assert.equal(captured.output.length, 0);
  assert.equal(captured.audio.length, 0);
  assert.equal(captured.guardrail.length, 2);
  assert.equal(captured.guardrail[1]?.reason, 'echo');

  // Long guardrail-violating Thai output is rejected with no leaked output.
  emitInputTranscript(openedParams.callbacks, 'Hi');
  emit(openedParams.callbacks, {
    outputTranscription: {
      text: 'สวัสดีครับ '.repeat(4) + 'This phrase carries a warm Thai nuance and explanation.',
    },
    modelTurn: { parts: [{ inlineData: { data: 'QkFE' } }] },
    turnComplete: true,
  });
  assert.equal(captured.output.length, 0);
  assert.equal(captured.audio.length, 0);
  assert.equal(captured.guardrail.length, 3);
  controller.close();
});

test('Live 1 Full bridge returns config restart acks and rotates session in place on goAway without closing the client', async () => {
  const firstSession = makeFakeSession();
  const secondSession = makeFakeSession();
  const sessions = [firstSession, secondSession];
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(firstSession, opened);
  options.openGeminiLiveNativeSession = async (params) => {
    opened.push(params);
    return sessions[opened.length - 1] ?? secondSession;
  };
  const controller = await connectGeminiLiveNativeBridge(options);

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
    speakerMemory: { vocabulary: [], corrections: [] },
  });
  assert.ok(memoryAck && 'pendingRestartKeys' in memoryAck);
  assert.ok(memoryAck.pendingRestartKeys.includes('memory'));

  // Start a turn on the first upstream session, then receive goAway mid-turn.
  emitInputTranscript(opened[0]!.callbacks, 'Hello');
  emitOutputTranscript(opened[0]!.callbacks, 'สวัสดีครับ');
  opened[0]!.callbacks.onmessage({
    goAway: { timeLeft: '10s' },
  } as unknown as import('@google/genai').LiveServerMessage);

  await waitForCondition(
    () => opened.length === 2 && firstSession.closed,
    2_000,
    'goAway session rotation'
  );
  assert.equal(captured.closes.length, 0, 'goAway must not close the client session');
  assert.equal(secondSession.closed, false);
  assert.ok(
    captured.completes.some((item) => item.turnId === 1),
    'goAway rotation must settle the active turn so the client never hangs'
  );

  // Subsequent audio and transcripts flow through the fresh upstream session.
  const pcm = Buffer.alloc(320, 7).toString('base64');
  controller.sendAudioBase64(pcm);
  assert.deepEqual(secondSession.sent[0], {
    audio: { data: pcm, mimeType: 'audio/pcm;rate=16000' },
  });
  emitInputTranscript(opened[1]!.callbacks, 'Good morning');
  emitOutputTranscript(opened[1]!.callbacks, 'อรุณสวัสดิ์ครับ');
  emit(opened[1]!.callbacks, {
    turnComplete: true,
  });
  assert.ok(
    captured.output.some((item) => item.text === 'อรุณสวัสดิ์ครับ'),
    'new session output must reach the still-connected client'
  );
  assert.equal(captured.closes.length, 0);

  controller.close();
  assert.equal(secondSession.closed, true);
});

test('Live 1 Full bridge manual mode sends activityStart/activityEnd around each turn', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options } = makeOptions(session, opened, { turnMode: 'manual' });
  const controller = await connectGeminiLiveNativeBridge(options);
  const config = opened[0]!.config as unknown as Record<string, unknown>;
  assert.deepEqual(config.realtimeInputConfig, {
    automaticActivityDetection: { disabled: true },
  });

  const pcm = Buffer.alloc(160, 1).toString('base64');
  controller.sendAudioBase64(pcm);
  assert.deepEqual(session.sent[0], { activityStart: {} });
  assert.equal(session.sent[1]?.audio !== undefined, true);
  controller.onActivityEnd();
  assert.deepEqual(session.sent.at(-1), { activityEnd: {} });

  controller.sendAudioBase64(pcm);
  assert.deepEqual(session.sent.at(-2), { activityStart: {} });
  controller.onAudioStreamEnd();
  assert.deepEqual(session.sent.at(-1), { activityEnd: {} });
  controller.close();
});

test('Live 1 Full bridge drops audio after client cancel and emits an empty completion for input-only turns', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened);
  const controller = await connectGeminiLiveNativeBridge(options);
  const openedParams = opened[0]!;

  // Input-only turn settles after timeout with empty=true.
  emitInputTranscript(openedParams.callbacks, 'Noise');
  await waitForCondition(
    () => captured.completes.length === 1,
    2_500,
    'input-only turn completion'
  );
  assert.equal(captured.completes.length, 1);
  assert.equal(captured.completes[0]?.empty, true);

  // Normal model turn, then client cancels playback; remaining audio is dropped.
  emitInterimInput(openedParams.callbacks, 'Hello');
  emitOutputTranscript(openedParams.callbacks, 'สวัสดีครับ');
  emitModelAudio(openedParams.callbacks, 'T25F');
  assert.equal(captured.audio.length, 1);
  const activeTurnId = captured.audio[0]!.turnId;
  controller.onCancelPlayback?.(activeTurnId);
  emitModelAudio(openedParams.callbacks, 'VFdP');
  assert.equal(captured.audio.length, 1);
  emit(openedParams.callbacks, { turnComplete: true });
  controller.close();
});

test('Live 1 Full bridge keeps output suppression across digital-silence PCM frames and clears it on audible speech', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened, {
    direction: 'en-to-th',
  });
  const controller = await connectGeminiLiveNativeBridge(options);
  const callbacks = opened[0]!.callbacks;

  // Guardrail rejection sets suppressOutputUntilTurnComplete.
  emitInputTranscript(callbacks, 'Hello');
  emitOutputTranscript(
    callbacks,
    'Sure, I can help you translate that! This phrase carries a warm nuance.'
  );
  assert.equal(captured.guardrail.length, 1);
  assert.equal(captured.guardrail[0]?.action, 'rejected');

  const silence = Buffer.alloc(640).toString('base64');
  controller.sendAudioBase64(silence);
  emitOutputTranscript(callbacks, 'สวัสดีครับ');
  assert.equal(
    captured.output.length,
    0,
    'digital-silence PCM frame must not clear output suppression'
  );

  const audible = Buffer.alloc(640);
  for (let i = 0; i + 1 < audible.length; i += 2) {
    audible.writeInt16LE(4000, i);
  }
  controller.sendAudioBase64(audible.toString('base64'));
  emitOutputTranscript(callbacks, 'สวัสดีครับ');
  assert.ok(
    captured.output.some((entry) => entry.text === 'สวัสดีครับ'),
    'audible speech PCM frame must clear output suppression'
  );
  controller.close();
});

test('Live 1 Full bridge applies live updateMemory by rotating idle sessions and defers active turns', async () => {
  const sessions = [makeFakeSession(), makeFakeSession(), makeFakeSession()];
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  let openIndex = 0;
  const { options } = makeOptions(sessions[0]!, opened, {
    direction: 'en-to-th',
  });
  options.openGeminiLiveNativeSession = async (params) => {
    opened.push(params);
    return sessions[openIndex++] ?? makeFakeSession();
  };
  const controller = await connectGeminiLiveNativeBridge(options);
  assert.equal(opened.length, 1);
  const initialInstruction = String(
    (opened[0]!.config as Record<string, unknown>).systemInstruction
  );
  assert.doesNotMatch(initialInstruction, /Siam/);

  const memoryAck = controller.updateMemory?.({
    speakerMemory: { vocabulary: ['Siam'], corrections: [] },
    sessionGlossary: 'GlossaryTerm',
    scenePreset: 'travel',
    pausePacing: 'relaxed',
    simultaneousSpeech: true,
  });
  assert.ok(memoryAck && 'pendingRestartKeys' in memoryAck);
  assert.ok(memoryAck.pendingRestartKeys.includes('memory'));
  await waitForCondition(
    () => opened.length === 2 && sessions[0]!.closed,
    2_000,
    'idle memory rotation'
  );
  const secondInstruction = String(
    (opened[1]!.config as Record<string, unknown>).systemInstruction
  );
  assert.match(secondInstruction, /Siam/);
  assert.match(secondInstruction, /GlossaryTerm/);
  assert.match(secondInstruction, /Scene: travel/);
  assert.deepEqual(options.params.speakerMemory.vocabulary, ['Siam']);
  assert.equal(options.params.sessionGlossary, 'GlossaryTerm');
  assert.equal(options.params.scenePreset, 'travel');
  assert.equal(options.params.pausePacing, 'relaxed');
  assert.equal(options.params.simultaneousSpeech, true);

  // Active turn defers the next memory rotation until turn completion.
  const callbacks = opened[1]!.callbacks;
  emitInputTranscript(callbacks, 'Hello');
  emitOutputTranscript(callbacks, 'สวัสดีครับ');
  controller.updateMemory?.({
    speakerMemory: { vocabulary: ['Beta'], corrections: [] },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 2, 'active turn must defer memory rotation');
  emit(callbacks, { turnComplete: true });
  await waitForCondition(
    () => opened.length === 3 && sessions[1]!.closed,
    2_000,
    'active-turn deferred memory rotation'
  );
  const thirdInstruction = String(
    (opened[2]!.config as Record<string, unknown>).systemInstruction
  );
  assert.match(thirdInstruction, /Beta/);
  assert.doesNotMatch(thirdInstruction, /Siam/);
  controller.close();
});

test('Live 1 Full bridge interrupted content cancels the active turn, drops pending/held audio, and settles on the interrupted timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened);
  const controller = await connectGeminiLiveNativeBridge(options);
  const callbacks = opened[0]!.callbacks;

  // Audio arriving before output text is held; interrupted clears it and cancels the turn.
  emitInputTranscript(callbacks, 'Hello');
  emitModelAudio(callbacks, 'QkFE');
  assert.equal(captured.audio.length, 0);
  emit(callbacks, { interrupted: true });
  emitOutputTranscript(callbacks, 'สวัสดีครับ');
  emitModelAudio(callbacks, 'TURE');
  assert.equal(captured.output.length, 0);
  assert.equal(captured.audio.length, 0);
  assert.equal(captured.completes.length, 0);

  t.mock.timers.tick(499);
  assert.equal(captured.completes.length, 0);
  t.mock.timers.tick(1);
  assert.equal(captured.completes.length, 1);
  assert.equal(captured.completes[0]?.turnId, 1);
  assert.equal(captured.completes[0]?.empty, false, 'held audio marks model activity even though it is dropped');

  // Interrupted after validated output settles with empty=false preserving emitted turn.
  emitInputTranscript(callbacks, 'Again');
  emitOutputTranscript(callbacks, 'อีกครั้งครับ');
  emitModelAudio(callbacks, 'QUJD');
  const audioBefore = captured.audio.length;
  assert.equal(captured.audio.length, audioBefore);
  emit(callbacks, { interrupted: true });
  emitModelAudio(callbacks, 'TkVX');
  assert.equal(captured.audio.length, audioBefore, 'post-interrupt audio must be dropped');
  t.mock.timers.tick(500);
  assert.equal(captured.completes.length, 2);
  assert.equal(captured.completes[1]?.empty, false);

  // Interrupted input-only turn with no model activity settles empty after 500ms.
  emitInputTranscript(callbacks, 'Third input');
  emit(callbacks, { interrupted: true });
  t.mock.timers.tick(500);
  assert.equal(captured.completes.length, 3);
  assert.equal(captured.completes[2]?.empty, true);
  controller.close();
});

test('Live 1 Full bridge input-only settle timer fires after 1500ms and is cancelled by later model activity', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened);
  const controller = await connectGeminiLiveNativeBridge(options);
  const callbacks = opened[0]!.callbacks;

  // Final input without model activity arms the 1500ms input-only settle.
  emitInterimInput(callbacks, 'Only');
  emitInputTranscript(callbacks, 'Only input');
  t.mock.timers.tick(1499);
  assert.equal(captured.completes.length, 0);
  t.mock.timers.tick(1);
  assert.equal(captured.completes.length, 1);
  assert.equal(captured.completes[0]?.empty, true);

  // A provisional interim input clears the pending input-only settle timer.
  emitInputTranscript(callbacks, 'Second input');
  t.mock.timers.tick(1000);
  emitInterimInput(callbacks, 'partial');
  t.mock.timers.tick(2000);
  assert.equal(captured.completes.length, 1, 'interim input must clear input-only settle timer');
  emit(callbacks, { turnComplete: true });
  assert.equal(captured.completes.length, 2);
  assert.equal(captured.completes[1]?.empty, true);

  // Model activity cancels the input-only settle and later finalizes normally.
  emitInputTranscript(callbacks, 'Third input');
  t.mock.timers.tick(1000);
  emitOutputTranscript(callbacks, 'สวัสดีครับ');
  t.mock.timers.tick(500);
  assert.equal(captured.completes.length, 2, 'input-only timer must be cancelled by output activity');
  t.mock.timers.tick(1500);
  assert.equal(captured.completes.length, 3);
  assert.equal(captured.completes[2]?.empty, false);
  controller.close();
});

test('Live 1 Full bridge rotates after 10 completed turns and after 8 minutes idle, but defers on active turn or playback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 500_000 });
  const sessions = [makeFakeSession(), makeFakeSession(), makeFakeSession()];
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  let openIndex = 0;
  const { options } = makeOptions(sessions[0]!, opened);
  const health: Array<{ code: string; detail?: string }> = [];
  options.openGeminiLiveNativeSession = async (params) => {
    opened.push(params);
    return sessions[openIndex++] ?? makeFakeSession();
  };
  options.onHealthEvent = (event) => health.push({ code: event.code, detail: event.detail });
  const controller = await connectGeminiLiveNativeBridge(options);
  const callbacks = opened[0]!.callbacks;

  // 9 completed turns does not rotate; the 10th triggers an idle rotation.
  for (let i = 0; i < 9; i += 1) {
    emitInputTranscript(callbacks, `Turn ${i + 1}`);
    emit(callbacks, { turnComplete: true });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 1);
  emitInputTranscript(callbacks, 'Turn 10');
  emit(opened[0]!.callbacks, { turnComplete: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 2);
  assert.equal(sessions[0]!.closed, true);
  assert.equal(sessions[1]!.closed, false);

  // Active turn blocks the 8-minute idle rotation until it completes.
  const secondCallbacks = opened[1]!.callbacks;
  emitInterimInput(secondCallbacks, 'Still speaking');
  t.mock.timers.tick(8 * 60 * 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 2, 'active currentTurn must defer idle rotation');
  emit(secondCallbacks, { turnComplete: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 3);
  assert.equal(sessions[1]!.closed, true);

  // Playback-active state also defers idle rotation and ending playback triggers it.
  controller.onPlaybackState({ state: 'started' });
  t.mock.timers.tick(8 * 60 * 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 3, 'active playback must defer idle rotation');
  controller.onPlaybackState({ state: 'ended' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(opened.length, 4);
  controller.close();
});

test('Live 1 Full bridge voice mute clears held pending audio and unmute resumes emission', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened);
  const controller = await connectGeminiLiveNativeBridge(options);
  const callbacks = opened[0]!.callbacks;

  emitInputTranscript(callbacks, 'Hello');
  emitModelAudio(callbacks, 'QkFE');
  assert.equal(captured.audio.length, 0);

  controller.onVoiceOutputUpdate(true);
  emitOutputTranscript(callbacks, 'สวัสดีครับ');
  assert.equal(captured.audio.length, 0, 'muted turn must not flush pre-mute held audio');
  controller.onVoiceOutputUpdate(false);
  emitModelAudio(callbacks, 'TkVX');
  assert.equal(captured.audio.length, 1);
  assert.equal(captured.audio[0]?.data, 'TkVX');
  controller.close();
});

test('Live 1 Full bridge accumulates config restart keys across updates and only marks changed dev config values', async () => {
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options } = makeOptions(session, opened, {
    devConfig: { maxContextTurns: 2 },
  });
  const controller = await connectGeminiLiveNativeBridge(options);

  assert.deepEqual(controller.onToneUpdate('polite'), {
    appliedDevConfig: {},
    pendingRestartKeys: ['tone'],
  });
  assert.deepEqual(controller.onToneUpdate('polite'), {
    appliedDevConfig: {},
    pendingRestartKeys: ['tone'],
  });
  assert.deepEqual(controller.onGenderUpdate('female', 'male'), {
    appliedDevConfig: {},
    pendingRestartKeys: ['tone', 'gender'],
  });
  assert.deepEqual(controller.updatePartnerProfile?.(null), {
    appliedDevConfig: {},
    pendingRestartKeys: ['tone', 'gender', 'partnerProfile'],
  });
  assert.deepEqual(
    controller.updateMemory?.({ speakerMemory: { vocabulary: [], corrections: [] } }),
    {
      appliedDevConfig: {},
      pendingRestartKeys: ['tone', 'gender', 'partnerProfile', 'memory'],
    }
  );
  assert.deepEqual(controller.updateDevConfig?.({ maxContextTurns: 2, allowModelFallback: false }), {
    appliedDevConfig: {},
    pendingRestartKeys: [
      'tone',
      'gender',
      'partnerProfile',
      'memory',
      'allowModelFallback',
    ],
  });
  assert.deepEqual(controller.updateDevConfig?.({ maxContextTurns: 2, allowModelFallback: false }), {
    appliedDevConfig: {},
    pendingRestartKeys: [
      'tone',
      'gender',
      'partnerProfile',
      'memory',
      'allowModelFallback',
    ],
  });
  assert.deepEqual(controller.getAppliedDevConfig?.(), {});
  controller.close();
});

test('Live 1 Full bridge onclose defaults missing code/reason to 1006 cleanup and clears turn timers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = makeFakeSession();
  const opened: OpenGeminiLiveNativeSessionParams[] = [];
  const { options, captured } = makeOptions(session, opened);
  const controller = await connectGeminiLiveNativeBridge(options);
  const callbacks = opened[0]!.callbacks;

  emitInputTranscript(callbacks, 'Pending input');
  callbacks.onclose?.({});
  assert.deepEqual(captured.closes, [
    { code: 1006, reason: 'Gemini Live 1 Full closed.' },
  ]);
  t.mock.timers.tick(3000);
  assert.equal(captured.completes.length, 0, 'onclose must clear active turn timers');
  emitInputTranscript(callbacks, 'After close');
  assert.equal(captured.input.length, 1);
  controller.close();
});
