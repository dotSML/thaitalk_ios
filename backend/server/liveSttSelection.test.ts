import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { attachLiveTranslateWebSocket } from './liveBridge.ts';
import type { SonioxLiveBridgeController } from './liveBridgeTypes.ts';
import { wsRawDataToUtf8 } from './httpSecurity.ts';
import { buildLiveSessionModelName } from './shared/utils/liveModels.ts';
import { resolveGeminiTranscribeLanguageCodes } from './liveSttSession.ts';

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
  return new Promise((resolve) => server.close(() => resolve()));
}

function openForReady(
  port: number,
  query: string
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate${query ? `?${query}` : ''}`
    );
    ws.on('message', (raw) => {
      const parsed = JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>;
      if (parsed.type === 'ready') {
        ws.close(1000);
        resolve(parsed);
      }
    });
    ws.on('error', reject);
  });
}

function errorText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function openForClose(
  port: number,
  query: string
): Promise<{
  code: number;
  reason: string;
  messages: Array<Record<string, unknown>>;
}> {
  return new Promise((resolve, reject) => {
    const messages: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/live-translate${query ? `?${query}` : ''}`
    );
    ws.on('message', (raw) => {
      messages.push(JSON.parse(wsRawDataToUtf8(raw)) as Record<string, unknown>);
    });
    ws.on('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8'), messages });
    });
    ws.on('error', reject);
  });
}

function mockController(model: string): SonioxLiveBridgeController {
  return {
    model,
    sendAudioBase64: () => {},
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
}

test('resolveGeminiTranscribeLanguageCodes sends Estonian + Thai hints in auto and locks directional sessions to source language', () => {
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('auto', 'et'), [
    'et-EE',
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('auto', 'en'), [
    'en-US',
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('et-to-th', 'et'), [
    'et-EE',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('en-to-th', 'en'), [
    'en-US',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('th-to-en', 'en'), [
    'th-TH',
  ]);
  assert.deepEqual(resolveGeminiTranscribeLanguageCodes('th-to-et', 'et'), [
    'th-TH',
  ]);
});

test('liveBridge resolves Gemini STT, Live 1 legacy alias, and Duplex without requiring Soniox', async () => {
  const prevDisable = process.env.DISABLE_GEMINI_LIVE_DUPLEX;
  delete process.env.DISABLE_GEMINI_LIVE_DUPLEX;
  const server = http.createServer();
  const captured: Array<{
    liveModel: string;
    liveTts: string;
    liveStt?: string;
    sonioxKey: string;
    geminiKey?: string;
  }> = [];
  const cleanup = attachLiveTranslateWebSocket(server, {
    getSonioxApiKey: () => '',
    getGeminiApiKey: () => 'gm_test_valid',
    getAnthropicApiKey: () => '',
    getOpenRouterApiKey: () => '',
    connectUnified: async (opts) => {
      captured.push({
        liveModel: opts.params.liveModel,
        liveTts: opts.params.liveTts,
        liveStt: opts.params.liveStt,
        sonioxKey: opts.apiKey,
        geminiKey: opts.geminiApiKey,
      });
      return mockController(
        buildLiveSessionModelName(
          opts.params.liveModel,
          Boolean(opts.params.textOnly),
          opts.params.liveTts,
          opts.params.liveStt
        )
      );
    },
  });
  const port = await listenEphemeral(server);

  try {
    const geminiLlm = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveStt=gemini&liveTts=gemini-3.8-tts'
    );
    assert.equal(geminiLlm.liveModel, 'gemini-4-helium');
    assert.equal(geminiLlm.liveTts, 'gemini-3.8-tts');
    assert.equal(geminiLlm.liveStt, 'gemini-transcribe-live-1');
    assert.equal(
      geminiLlm.model,
      'gemini-transcribe-live-1+gemini-4-helium+gemini-3.8-tts'
    );

    // Missing Soniox STT falls back to Gemini STT and TTS.
    const fallback = await openForReady(
      port,
      'liveModel=gemini-4-helium&liveStt=soniox&liveTts=soniox-tts-rt-v2'
    );
    assert.equal(fallback.liveStt, 'gemini-transcribe-live-1');
    assert.equal(fallback.liveTts, 'gemini-3.8-tts');

    const liveOne = await openForReady(
      port,
      'liveModel=gemini-4-live&liveStt=gemini'
    );
    assert.equal(liveOne.liveModel, 'gemini-live-1');
    assert.equal(liveOne.liveStt, 'gemini-transcribe-live-1');
    assert.equal(liveOne.model, 'gemini-transcribe-live-1+gemini-live-1');

    const liveFull = await openForReady(
      port,
      'liveModel=gemini-live-1-full&turnMode=manual'
    );
    assert.equal(liveFull.liveModel, 'gemini-live-1-full');
    assert.equal(liveFull.model, 'gemini-live-1-full');
    assert.equal(liveFull.liveStt, undefined);

    const duplex = await openForReady(port, 'liveModel=gemini-live-duplex-1');
    assert.equal(duplex.liveModel, 'gemini-live-duplex-1');
    assert.equal(duplex.engineSubMode, 'full_duplex_beta');
    assert.equal(duplex.liveStt, undefined);
    assert.equal(duplex.model, 'gemini-live-duplex-1');

    const duplexManual = await openForClose(
      port,
      'liveModel=gemini-live-duplex-1&turnMode=manual'
    );
    assert.equal(duplexManual.code, 1008);
    assert.match(
      errorText(duplexManual.messages[0]?.error),
      /Auto mode/i
    );

    const gatheringNoSoniox = await openForClose(
      port,
      'liveModel=gemini-4-helium&gathering=1&liveStt=gemini'
    );
    assert.equal(gatheringNoSoniox.code, 1008);
    assert.match(
      errorText(gatheringNoSoniox.messages[0]?.error),
      /Gathering Mode requires Soniox/i
    );

    process.env.DISABLE_GEMINI_LIVE_DUPLEX = '1';
    const duplexDisabled = await openForClose(port, 'liveModel=gemini-live-duplex-1');
    assert.equal(duplexDisabled.code, 1008);
    assert.match(
      errorText(duplexDisabled.messages[0]?.error),
      /disabled/i
    );

    assert.equal(captured.length, 5);
    assert.ok(captured.every((entry) => entry.sonioxKey === ''));
    assert.ok(captured.every((entry) => entry.geminiKey === 'gm_test_valid'));
    assert.equal(captured[0]?.liveStt, 'gemini-transcribe-live-1');
    assert.equal(captured[1]?.liveStt, 'gemini-transcribe-live-1');
    assert.equal(captured[2]?.liveStt, 'gemini-transcribe-live-1');
    assert.equal(captured[3]?.liveStt, undefined);
    assert.equal(captured[4]?.liveStt, undefined);
  } finally {
    if (prevDisable === undefined) delete process.env.DISABLE_GEMINI_LIVE_DUPLEX;
    else process.env.DISABLE_GEMINI_LIVE_DUPLEX = prevDisable;
    cleanup();
    await closeServer(server);
  }
});
