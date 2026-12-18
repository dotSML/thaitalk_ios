import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_LIVE_STT,
  getLiveSttSessionPrefix,
  getLiveSttSpec,
  isLiveSttBackend,
  LIVE_STT_OPTIONS,
  parseLiveStt,
} from './liveSttModels.ts';

test('LIVE_STT_OPTIONS defines Soniox default and Gemini Transcribe Live 1 capabilities', () => {
  assert.equal(DEFAULT_LIVE_STT, 'soniox-stt-rt-v6');
  assert.deepEqual(
    LIVE_STT_OPTIONS.map((spec) => spec.id),
    ['soniox-stt-rt-v6', 'gemini-transcribe-live-1']
  );
  const soniox = getLiveSttSpec('soniox-stt-rt-v6');
  assert.equal(soniox.provider, 'soniox');
  assert.equal(soniox.supportsDiarization, true);
  assert.equal(soniox.supportsConfidence, true);
  assert.equal(soniox.supportsGathering, true);

  const gemini = getLiveSttSpec('gemini-transcribe-live-1');
  assert.equal(gemini.provider, 'gemini');
  assert.equal(gemini.apiModelId, 'gemini-transcribe-live-1');
  assert.equal(gemini.supportsDiarization, false);
  assert.equal(gemini.supportsConfidence, false);
  assert.equal(gemini.supportsGathering, false);
  assert.equal(gemini.maxSessionMs, 10 * 60 * 1000);
});

test('parseLiveStt validates canonical IDs and aliases safely', () => {
  assert.equal(isLiveSttBackend('soniox-stt-rt-v6'), true);
  assert.equal(isLiveSttBackend('gemini-transcribe-live-1'), true);
  assert.equal(isLiveSttBackend('gemini'), false);

  assert.equal(parseLiveStt('soniox-stt-rt-v6'), 'soniox-stt-rt-v6');
  assert.equal(parseLiveStt('gemini-transcribe-live-1'), 'gemini-transcribe-live-1');
  assert.equal(parseLiveStt('  GEMINI-STT  '), 'gemini-transcribe-live-1');
  assert.equal(parseLiveStt('soniox'), 'soniox-stt-rt-v6');
  assert.equal(parseLiveStt('unknown'), 'soniox-stt-rt-v6');
  assert.equal(parseLiveStt(undefined), 'soniox-stt-rt-v6');
  assert.equal(parseLiveStt(123), 'soniox-stt-rt-v6');
});

test('getLiveSttSessionPrefix preserves historical Soniox session prefix and uses Gemini model id', () => {
  assert.equal(getLiveSttSessionPrefix('soniox-stt-rt-v6'), 'soniox-stt-rt-v6');
  assert.equal(
    getLiveSttSessionPrefix('gemini-transcribe-live-1'),
    'gemini-transcribe-live-1'
  );
});
