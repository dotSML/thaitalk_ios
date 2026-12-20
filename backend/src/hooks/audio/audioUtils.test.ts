import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SPEECH_HPF_CUTOFF_HZ,
  SPEECH_HPF_Q,
  buildLiveWebSocketUrl,
  createSpeechFilterChain,
  createSpeechOutputBus,
  inspectAudioTrackDiagnostics,
  isConfirmedBargeInText,
  mergeGatheringSpeakerUpdate,
  parseGatheringSpeakerProfile,
  parseGatheringTurnSpeakerMeta,
  resolveLiveModelParam,
  resolveLiveSttParam,
  resolveLiveTtsParam,
  type GatheringSpeakerUpdateInput,
  type LiveStartParams,
} from './audioUtils.ts';

function withMockWindowLocation(
  location: { protocol: string; host: string; search: string },
  run: () => void
): void {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window: unknown }).window = { location };
  try {
    run();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = prevWindow;
    }
  }
}

const BASE_PARAMS: LiveStartParams = {
  speaker: 'auto',
  direction: 'auto',
  partnerLang: 'en',
  tone: 'couple',
  enSpeakerGender: 'male',
  thSpeakerGender: 'female',
};

test('resolveLiveModelParam resolves all canonical models, defaults cleanly when omitted, and honors new + legacy URL overrides', () => {
  // Saved models resolve cleanly (omitted defaults to zero-drift Soniox Gemini Polish)
  assert.equal(resolveLiveModelParam({}), 'soniox_gemini_polish');
  assert.equal(resolveLiveModelParam({ liveModel: 'soniox_sts_v6' }), 'soniox_sts_v6');
  assert.equal(resolveLiveModelParam({ liveModel: 'soniox_gemini_polish' }), 'soniox_gemini_polish');
  assert.equal(resolveLiveModelParam({ liveModel: 'gemini_live_translate' }), 'gemini_live_translate');
  assert.equal(resolveLiveModelParam({ liveModel: 'apple_offline' }), 'apple_offline');
  assert.equal(
    resolveLiveModelParam({ liveModel: 'soniox-direct' }),
    'soniox-direct'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'gemini-live-1' }),
    'gemini-live-1'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'gemini-live-duplex-1' }),
    'gemini-live-duplex-1'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'gemini-4-live' }),
    'gemini-live-1'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'gemini-4-helium' }),
    'gemini-4-helium'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'gemini-4-neon' }),
    'gemini-4-neon'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'claude-haiku-5-5' }),
    'claude-haiku-5-5'
  );
  assert.equal(
    resolveLiveModelParam({ liveModel: 'gpt-6-luna-fast' }),
    'gpt-6-luna-fast'
  );

  // Explicit ?liveModel= canonical IDs and aliases take highest precedence
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?liveModel=soniox-direct&liveEngine=regular'
    ),
    'soniox-direct'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'soniox-direct' },
      '?liveModel=  CLAUDE-HAIKU-5-5  '
    ),
    'claude-haiku-5-5'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-live' },
      '?liveModel=neon'
    ),
    'gemini-4-neon'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?liveModel=regular'
    ),
    'gemini_live_translate'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?liveModel=polish'
    ),
    'soniox_gemini_polish'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?liveModel=apple-offline'
    ),
    'apple_offline'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?liveModel=luna-fast'
    ),
    'gpt-6-luna-fast'
  );

  // Legacy ?liveEngine=fast|regular|pro maps cleanly
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?liveEngine=fast'
    ),
    'soniox_sts_v6'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'soniox-direct' },
      '?liveEngine=REGULAR'
    ),
    'gemini_live_translate'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'soniox-direct' },
      '?liveEngine=pro'
    ),
    'soniox_gemini_polish'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-live' },
      '?liveEngine=pro&proModel=  CLAUDE-HAIKU-5-5  '
    ),
    'claude-haiku-5-5'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'soniox-direct' },
      '?liveEngine=pro&proModel=gemini-4-neon'
    ),
    'gemini-4-neon'
  );
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'soniox-direct' },
      '?liveEngine=pro&proModel=luna-fast'
    ),
    'gpt-6-luna-fast'
  );
  // ?liveEngine=regular ignores legacy ?proModel=
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-neon' },
      '?liveEngine=regular&proModel=claude-haiku-5-5'
    ),
    'gemini_live_translate'
  );

  // Standalone legacy ?proModel= overrides saved model
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-helium' },
      '?proModel=gemini-4-neon'
    ),
    'gemini-4-neon'
  );

  // Unknown URL overrides fall back safely to saved params.liveModel
  assert.equal(
    resolveLiveModelParam(
      { liveModel: 'gemini-4-neon' },
      '?liveModel=bogus&liveEngine=turbo&proModel=gemini-4-argon'
    ),
    'gemini-4-neon'
  );
  assert.equal(
    resolveLiveModelParam({}, '?liveModel=not-real'),
    'soniox_gemini_polish'
  );
});

test('resolveLiveTtsParam omits TTS for coupled native models, resolves both backends, and honors ?liveTts=, ?proTts=, and ?liveEngine=fast', () => {
  // Coupled native models always omit liveTts even if saved or URL-overridden
  for (const coupledModel of [
    'gemini-4-live',
    'gemini_live_translate',
    'apple_offline',
  ] as const) {
    assert.equal(
      resolveLiveTtsParam(
        { liveTts: 'soniox-tts-rt-v2' },
        coupledModel,
        '?liveTts=soniox&proTts=gemini-3.8-tts'
      ),
      undefined
    );
  }

  // Models supporting TTS selection resolve saved or default TTS
  assert.equal(resolveLiveTtsParam({}, 'gemini-4-helium'), 'soniox-tts-rt-v2');
  assert.equal(resolveLiveTtsParam({}, 'soniox_gemini_polish'), 'soniox-tts-rt-v2');
  assert.equal(
    resolveLiveTtsParam({ liveTts: 'gemini-3.8-tts' }, 'soniox-direct'),
    'gemini-3.8-tts'
  );
  assert.equal(
    resolveLiveTtsParam({ liveTts: 'soniox-tts-rt-v2' }, 'soniox-direct'),
    'soniox-tts-rt-v2'
  );
  assert.equal(
    resolveLiveTtsParam({ liveTts: 'soniox-tts-rt-v2' }, 'claude-haiku-5-5'),
    'soniox-tts-rt-v2'
  );

  // ?liveTts= canonical IDs & aliases take highest precedence over ?proTts= and saved liveTts
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'gemini-3.8-tts' },
      'gemini-4-helium',
      '?liveTts=soniox&proTts=gemini'
    ),
    'soniox-tts-rt-v2'
  );
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'soniox-tts-rt-v2' },
      'soniox-direct',
      '?liveTts=  GEMINI-3.8-TTS  '
    ),
    'gemini-3.8-tts'
  );

  // Legacy ?proTts= works cleanly as fallback override
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'gemini-3.8-tts' },
      'gemini-4-neon',
      '?proTts=soniox'
    ),
    'soniox-tts-rt-v2'
  );
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'soniox-tts-rt-v2' },
      'claude-haiku-5-5',
      '?proTts=gemini-3.8'
    ),
    'gemini-3.8-tts'
  );

  // Legacy ?liveEngine=fast selects soniox-tts-rt-v2 unless explicit TTS or liveModel override is present
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'gemini-3.8-tts' },
      'soniox-direct',
      '?liveEngine=fast'
    ),
    'soniox-tts-rt-v2'
  );
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'soniox-tts-rt-v2' },
      'soniox-direct',
      '?liveEngine=fast&liveTts=gemini'
    ),
    'gemini-3.8-tts'
  );

  // Unknown ?liveTts= / ?proTts= falls back to saved liveTts (or default)
  assert.equal(
    resolveLiveTtsParam(
      { liveTts: 'soniox-tts-rt-v2' },
      'gemini-4-helium',
      '?liveTts=bogus&proTts=nope'
    ),
    'soniox-tts-rt-v2'
  );
  assert.equal(
    resolveLiveTtsParam({}, 'gemini-4-helium', '?liveTts=bogus'),
    'soniox-tts-rt-v2'
  );
});

test('buildLiveWebSocketUrl serializes unified liveModel & liveTts identically for auto and manual turns, omits liveTts for coupled models, and honors URL overrides', () => {
  const ttsSelectableModels = [
    'soniox_sts_v6',
    'soniox_gemini_polish',
    'soniox-direct',
    'gemini-4-helium',
    'gemini-4-neon',
    'claude-haiku-5-5',
    'gpt-6-luna-fast',
  ] as const;
  const allBackends = ['gemini-3.8-tts', 'soniox-tts-rt-v2'] as const;

  withMockWindowLocation(
    { protocol: 'https:', host: 'khuu.app', search: '' },
    () => {
      // All TTS-selectable models (including soniox-direct!) work identically in both auto AND manual turns
      for (const liveModel of ttsSelectableModels) {
        for (const liveTts of allBackends) {
          for (const turnMode of ['auto', 'manual'] as const) {
            const url = new URL(
              buildLiveWebSocketUrl({
                params: {
                  ...BASE_PARAMS,
                  liveModel,
                  liveTts,
                },
                turnMode,
                tone: 'couple',
                ambientNoisy: false,
              })
            );
            assert.equal(url.protocol, 'wss:');
            assert.equal(url.pathname, '/ws/live-translate');
            assert.equal(url.searchParams.get('liveModel'), liveModel);
            assert.equal(url.searchParams.get('liveTts'), liveTts);
            assert.equal(url.searchParams.get('turnMode'), turnMode);
            assert.equal(url.searchParams.get('engine'), null);
            assert.equal(url.searchParams.get('proModel'), null);
            assert.equal(url.searchParams.get('proTts'), null);
          }
        }
      }

      // Coupled native models emit their liveModel and omit liveTts across auto & manual
      for (const coupledModel of [
        'gemini-live-1',
        'gemini-live-1-full',
        'gemini-live-duplex-1',
        'gemini_live_translate',
        'apple_offline',
      ] as const) {
        for (const turnMode of ['auto', 'manual'] as const) {
          const url = new URL(
            buildLiveWebSocketUrl({
              params: {
                ...BASE_PARAMS,
                liveModel: coupledModel,
                liveTts: 'soniox-tts-rt-v2',
              },
              turnMode,
              tone: 'polite',
              ambientNoisy: true,
              voiceOutputMuted: true,
            })
          );
          assert.equal(url.searchParams.get('liveModel'), coupledModel);
          assert.equal(url.searchParams.get('liveTts'), null);
          assert.equal(url.searchParams.get('textOnly'), '1');
          assert.equal(url.searchParams.get('ambientNoisy'), '1');
        }
      }

      // Omitted liveModel/liveTts (e.g., Walkie-Talkie) defaults cleanly to DEFAULT_LIVE_MODEL + DEFAULT_LIVE_TTS
      const walkieUrl = new URL(
        buildLiveWebSocketUrl({
          params: { ...BASE_PARAMS, muteVoiceOutput: true },
          turnMode: 'manual',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(walkieUrl.searchParams.get('liveModel'), 'soniox_gemini_polish');
      assert.equal(walkieUrl.searchParams.get('liveTts'), 'soniox-tts-rt-v2');
      assert.equal(walkieUrl.searchParams.get('textOnly'), '1');
    }
  );

  // Canonical ?liveModel= & ?liveTts= overrides apply across http:// localhost
  withMockWindowLocation(
    {
      protocol: 'http:',
      host: 'localhost:3000',
      search: '?liveModel=soniox-direct&liveTts=gemini-3.8',
    },
    () => {
      const overridden = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-live',
            liveTts: 'soniox-tts-rt-v2',
          },
          turnMode: 'manual',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(overridden.protocol, 'ws:');
      assert.equal(overridden.searchParams.get('liveModel'), 'soniox-direct');
      assert.equal(overridden.searchParams.get('liveTts'), 'gemini-3.8-tts');
    }
  );

  // Legacy ?liveEngine=regular overrides saved model and omits liveTts
  withMockWindowLocation(
    {
      protocol: 'http:',
      host: 'localhost:3000',
      search: '?liveEngine=regular',
    },
    () => {
      const overridden = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'soniox-direct',
            liveTts: 'soniox-tts-rt-v2',
          },
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(overridden.searchParams.get('liveModel'), 'gemini_live_translate');
      assert.equal(overridden.searchParams.get('liveTts'), null);
    }
  );

  // Legacy ?liveEngine=pro&proModel=claude-haiku-5-5&proTts=soniox works across auto & manual
  withMockWindowLocation(
    {
      protocol: 'https:',
      host: 'khuu.app',
      search: '?liveEngine=pro&proModel=claude-haiku-5-5&proTts=soniox',
    },
    () => {
      for (const turnMode of ['auto', 'manual'] as const) {
        const url = new URL(
          buildLiveWebSocketUrl({
            params: {
              ...BASE_PARAMS,
              liveModel: 'gemini-4-live',
              liveTts: 'gemini-3.8-tts',
            },
            turnMode,
            tone: 'couple',
            ambientNoisy: false,
          })
        );
        assert.equal(url.searchParams.get('liveModel'), 'claude-haiku-5-5');
        assert.equal(url.searchParams.get('liveTts'), 'soniox-tts-rt-v2');
      }
    }
  );

  // Legacy ?liveEngine=fast maps to soniox-direct + soniox-tts-rt-v2 across auto & manual
  withMockWindowLocation(
    {
      protocol: 'https:',
      host: 'khuu.app',
      search: '?liveEngine=fast',
    },
    () => {
      const url = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            liveTts: 'gemini-3.8-tts',
          },
          turnMode: 'manual',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(url.searchParams.get('liveModel'), 'soniox_sts_v6');
      assert.equal(url.searchParams.get('liveTts'), 'soniox-tts-rt-v2');
    }
  );
});

test('resolveLiveSttParam selects STT only for STT-based models, forces Soniox in Gathering, and serializes liveStt in the WS URL', () => {
  assert.equal(resolveLiveSttParam({ liveStt: 'gemini-transcribe-live-1' }, 'gemini-4-helium', false), 'gemini-transcribe-live-1');
  assert.equal(resolveLiveSttParam({ liveStt: 'gemini-transcribe-live-1' }, 'gemini-4-helium', true), 'soniox-stt-rt-v6');
  assert.equal(resolveLiveSttParam({ liveStt: 'gemini-transcribe-live-1' }, 'gemini-live-1', false), 'gemini-transcribe-live-1');
  assert.equal(resolveLiveSttParam({ liveStt: 'gemini-transcribe-live-1' }, 'soniox_gemini_polish', false), undefined);
  assert.equal(resolveLiveSttParam({ liveStt: 'gemini-transcribe-live-1' }, 'gemini_live_translate', false), undefined);
  assert.equal(resolveLiveSttParam({ liveStt: 'gemini-transcribe-live-1' }, 'gemini-live-duplex-1', false), undefined);
  assert.equal(
    resolveLiveSttParam({ liveStt: 'soniox-stt-rt-v6' }, 'gemini-4-helium', false, '?liveStt=gemini'),
    'gemini-transcribe-live-1'
  );
  withMockWindowLocation(
    { protocol: 'https:', host: 'khuu.app', search: '' },
    () => {
      const params = { ...BASE_PARAMS, liveModel: 'gemini-live-1' as const, liveStt: 'gemini-transcribe-live-1' as const };
      const directUrl = new URL(buildLiveWebSocketUrl({
        params,
        turnMode: 'auto',
        tone: 'couple',
        ambientNoisy: false,
      }));
      assert.equal(directUrl.searchParams.get('liveStt'), 'gemini-transcribe-live-1');
      const gatheringUrl = new URL(buildLiveWebSocketUrl({
        params: { ...BASE_PARAMS, liveModel: 'gemini-4-helium' as const, liveStt: 'gemini-transcribe-live-1' as const },
        turnMode: 'auto',
        tone: 'couple',
        ambientNoisy: false,
        gatheringMode: true,
      }));
      assert.equal(gatheringUrl.searchParams.get('liveStt'), 'soniox-stt-rt-v6');
      const polishUrl = new URL(buildLiveWebSocketUrl({
        params: { ...BASE_PARAMS, liveModel: 'soniox_gemini_polish' as const },
        turnMode: 'auto',
        tone: 'couple',
        ambientNoisy: false,
      }));
      assert.equal(polishUrl.searchParams.get('liveStt'), null);
    }
  );
});

test('buildLiveWebSocketUrl forwards inputSampleRate, scene, and pausePacing query parameters cleanly', () => {
  withMockWindowLocation(
    { protocol: 'https:', host: 'khuu.app', search: '' },
    () => {
      const btUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            scenePreset: 'dining',
            pausePacing: 'relaxed',
          },
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
          inputSampleRate: 8000,
        })
      );
      assert.equal(btUrl.searchParams.get('inputSampleRate'), '8000');
      assert.equal(btUrl.searchParams.get('scene'), 'dining');
      assert.equal(btUrl.searchParams.get('pausePacing'), 'relaxed');

      // Explicit option overrides take precedence over params (e.g., mid-session update before reconnect)
      const overrideUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            scenePreset: 'everyday',
            pausePacing: 'normal',
          },
          turnMode: 'auto',
          tone: 'polite',
          ambientNoisy: true,
          inputSampleRate: 16000,
          scenePreset: 'medical',
          pausePacing: 'relaxed',
        })
      );
      assert.equal(overrideUrl.searchParams.get('inputSampleRate'), '16000');
      assert.equal(overrideUrl.searchParams.get('scene'), 'medical');
      assert.equal(overrideUrl.searchParams.get('pausePacing'), 'relaxed');

      // Omitted when not provided
      const plainUrl = new URL(
        buildLiveWebSocketUrl({
          params: BASE_PARAMS,
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(plainUrl.searchParams.get('inputSampleRate'), null);
      assert.equal(plainUrl.searchParams.get('scene'), null);
      assert.equal(plainUrl.searchParams.get('pausePacing'), null);
    }
  );
});

function createMockStream(options: {
  label?: string;
  readyState?: MediaStreamTrackState;
  settings?: Partial<MediaTrackSettings>;
}): MediaStream {
  const track = {
    label: options.label ?? '',
    readyState: options.readyState ?? 'live',
    getSettings: () => options.settings ?? {},
  } as unknown as MediaStreamTrack;
  return {
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
}

function createMockAudioCtx(options: {
  sampleRate?: number;
  outputLatency?: number;
}): AudioContext {
  return {
    sampleRate: options.sampleRate ?? 48000,
    ...(options.outputLatency !== undefined
      ? { outputLatency: options.outputLatency }
      : {}),
  } as unknown as AudioContext;
}

test('inspectAudioTrackDiagnostics maps AEC on/off/unknown, NS/AGC booleans, and outputLatency', () => {
  const aecOn = inspectAudioTrackDiagnostics(
    createMockStream({
      label: 'MacBook Pro Microphone',
      settings: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        sampleRate: 48000,
        channelCount: 1,
      },
    }),
    createMockAudioCtx({ sampleRate: 48000, outputLatency: 0.032 })
  );
  assert.deepEqual(aecOn, {
    aecStatus: 'on',
    noiseSuppression: false,
    autoGainControl: false,
    sampleRateHz: 48000,
    channelCount: 1,
    isBluetoothLabel: false,
    narrowbandDetected: false,
    outputLatencyMs: 32,
  });

  const aecOff = inspectAudioTrackDiagnostics(
    createMockStream({
      label: 'USB Interface Line In',
      settings: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        sampleRate: 44100,
        channelCount: 2,
      },
    }),
    createMockAudioCtx({ sampleRate: 44100 })
  );
  assert.equal(aecOff.aecStatus, 'off');
  assert.equal(aecOff.channelCount, 2);
  assert.equal(aecOff.outputLatencyMs, null);
  assert.equal(aecOff.isBluetoothLabel, false);
  assert.equal(aecOff.narrowbandDetected, false);

  const aecUnknown = inspectAudioTrackDiagnostics(
    createMockStream({
      label: 'iPhone Microphone',
      settings: {},
    }),
    createMockAudioCtx({ sampleRate: 48000 })
  );
  assert.equal(aecUnknown.aecStatus, 'unknown');
  assert.equal(aecUnknown.noiseSuppression, null);
  assert.equal(aecUnknown.autoGainControl, null);
  assert.equal(aecUnknown.sampleRateHz, 48000);

  const empty = inspectAudioTrackDiagnostics(null, null);
  assert.deepEqual(empty, {
    aecStatus: 'unknown',
    noiseSuppression: null,
    autoGainControl: null,
    sampleRateHz: 0,
    channelCount: 0,
    isBluetoothLabel: false,
    narrowbandDetected: false,
    outputLatencyMs: null,
  });
});

test('inspectAudioTrackDiagnostics detects Bluetooth labels and 8 kHz narrowband tracks', () => {
  const btLabels = [
    'AirPods Pro (Hands-Free AG Audio)',
    'Bluetooth Headset Microphone',
    'Galaxy Buds2 Pro',
    'Sony WH-1000XM5 Hands-Free',
    'Sony WF-1000XM5',
    'Bose QuietComfort 45',
    'Jabra Elite 85t',
    'Beats Studio Pro',
    'Pixel Earbuds',
    'HFP Audio Input',
  ];
  for (const label of btLabels) {
    const diag = inspectAudioTrackDiagnostics(
      createMockStream({ label, settings: { sampleRate: 16000 } }),
      createMockAudioCtx({ sampleRate: 48000 })
    );
    assert.equal(diag.isBluetoothLabel, true, `Expected BT detection for "${label}"`);
    assert.equal(diag.narrowbandDetected, false);
  }

  const nonBtLabels = [
    'Built-in Microphone',
    'MacBook Pro Microphone',
    'iPhone Microphone',
    'Shure MV7 USB Microphone',
  ];
  for (const label of nonBtLabels) {
    const diag = inspectAudioTrackDiagnostics(
      createMockStream({ label, settings: { sampleRate: 48000 } }),
      createMockAudioCtx({ sampleRate: 48000 })
    );
    assert.equal(diag.isBluetoothLabel, false, `Unexpected BT detection for "${label}"`);
  }

  // Native 8 kHz track on 48 kHz AudioContext -> narrowbandDetected = true
  const native8k = inspectAudioTrackDiagnostics(
    createMockStream({
      label: 'AirPods Hands-Free',
      settings: { sampleRate: 8000, echoCancellation: true, channelCount: 1 },
    }),
    createMockAudioCtx({ sampleRate: 48000 })
  );
  assert.equal(native8k.sampleRateHz, 8000);
  assert.equal(native8k.narrowbandDetected, true);
  assert.equal(native8k.isBluetoothLabel, true);

  // Safari omitting track.getSettings().sampleRate while ctx.sampleRate is 8000 Hz
  const ctx8k = inspectAudioTrackDiagnostics(
    createMockStream({ label: 'Bluetooth Audio', settings: {} }),
    createMockAudioCtx({ sampleRate: 8000 })
  );
  assert.equal(ctx8k.sampleRateHz, 8000);
  assert.equal(ctx8k.narrowbandDetected, true);
});

test('createSpeechFilterChain uses fixed 65 Hz (Q = 0.707) high-pass filter untouched by ambient adaptation', () => {
  let connectedTarget: unknown = null;
  let sourceDisconnected = false;
  let hpfDisconnected = false;
  let setTargetCalled = false;

  const mockHighPass = {
    type: '' as BiquadFilterType,
    frequency: {
      value: 0,
      setTargetAtTime: () => {
        setTargetCalled = true;
      },
    },
    Q: { value: 0 },
    disconnect: () => {
      hpfDisconnected = true;
    },
  };
  const mockCtx = {
    currentTime: 1.5,
    createBiquadFilter: () => mockHighPass,
  } as unknown as AudioContext;
  const mockSource = {
    connect: (node: unknown) => {
      connectedTarget = node;
    },
    disconnect: () => {
      sourceDisconnected = true;
    },
  } as unknown as MediaStreamAudioSourceNode;

  const chain = createSpeechFilterChain(mockCtx, mockSource, 0.02);
  assert.equal(connectedTarget, mockHighPass);
  assert.equal(chain.outputNode, mockHighPass);
  assert.equal(mockHighPass.type, 'highpass');
  assert.equal(mockHighPass.frequency.value, SPEECH_HPF_CUTOFF_HZ);
  assert.equal(mockHighPass.frequency.value, 65);
  assert.equal(mockHighPass.Q.value, SPEECH_HPF_Q);
  assert.equal(mockHighPass.Q.value, 0.707);

  // Loud ambient noise must NOT sweep the 65 Hz HPF into deep male Thai tones
  chain.adaptToAmbient(0.03);
  assert.equal(mockHighPass.frequency.value, 65);
  assert.equal(setTargetCalled, false);

  chain.disconnect();
  assert.equal(sourceDisconnected, true);
  assert.equal(hpfDisconnected, true);
});

test('createSpeechOutputBus supports dynamic gain and soft-limiter reconfiguration', () => {
  let cancelScheduledCalls = 0;
  const gainNode = {
    gain: {
      value: 1,
      cancelScheduledValues() {
        cancelScheduledCalls += 1;
      },
      setValueAtTime(val: number) {
        this.value = val;
      },
    },
    connect: () => {},
    disconnect: () => {},
  };
  const limiterNode = {
    threshold: {
      value: 0,
      setValueAtTime(val: number) {
        this.value = val;
      },
    },
    knee: { value: 0 },
    ratio: {
      value: 1,
      setValueAtTime(val: number) {
        this.value = val;
      },
    },
    attack: { value: 0 },
    release: { value: 0 },
    connect: () => {},
    disconnect: () => {},
  };
  const mockCtx = {
    currentTime: 0,
    destination: {},
    createGain: () => gainNode,
    createDynamicsCompressor: () => limiterNode,
  } as unknown as AudioContext;

  const bus = createSpeechOutputBus(mockCtx, 1.35, { thresholdDb: -3, ratio: 12 });
  assert.equal(gainNode.gain.value, 1.35);
  assert.equal(limiterNode.threshold.value, -3);
  assert.equal(limiterNode.ratio.value, 12);

  bus.setGain(1.05);
  assert.equal(gainNode.gain.value, 1.05);
  bus.configure({ gain: 1.1, limiterThresholdDb: -1.5, limiterRatio: 6 });
  assert.equal(gainNode.gain.value, 1.1);
  assert.equal(limiterNode.threshold.value, -1.5);
  assert.equal(limiterNode.ratio.value, 6);
  assert.ok(
    cancelScheduledCalls >= 2,
    'setGain/configure must cancel any stale ducking ramp before applying a new gain'
  );
});

test('isConfirmedBargeInText triggers on >= 2 words or >= 6 non-punctuation chars and honors custom thresholds', () => {
  assert.equal(isConfirmedBargeInText('wait stop'), true);
  assert.equal(isConfirmedBargeInText('Oh, no!'), true);
  assert.equal(isConfirmedBargeInText('Excuse'), true);
  assert.equal(isConfirmedBargeInText('เดี๋ยวก่อน'), true);
  assert.equal(isConfirmedBargeInText('yes'), false);
  assert.equal(isConfirmedBargeInText('uh...'), false);
  assert.equal(isConfirmedBargeInText('... !?'), false);
  assert.equal(isConfirmedBargeInText('   '), false);
  assert.equal(isConfirmedBargeInText('wait stop', 3, 12), false);
  assert.equal(isConfirmedBargeInText('wait a second', 3, 12), true);
  assert.equal(isConfirmedBargeInText('เดี๋ยวก่อนนะ', 3, 10), true);
});

test('buildLiveWebSocketUrl emits gathering=1 and autoClone=1|0 when gatheringMode is true and omits them otherwise', () => {
  withMockWindowLocation(
    { protocol: 'https:', host: 'khuu.app', search: '' },
    () => {
      // gatheringMode: true with omitted gatheringAutoClone defaults to autoClone=1
      const defaultAutoCloneUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            gatheringMode: true,
          },
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(defaultAutoCloneUrl.searchParams.get('liveModel'), 'gemini-4-helium');
      assert.equal(defaultAutoCloneUrl.searchParams.get('gathering'), '1');
      assert.equal(defaultAutoCloneUrl.searchParams.get('autoClone'), '1');

      // gatheringMode: true with explicit gatheringAutoClone: true -> gathering=1&autoClone=1
      const explicitAutoCloneOnUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            gatheringMode: true,
            gatheringAutoClone: true,
          },
          turnMode: 'auto',
          tone: 'casual',
          ambientNoisy: false,
        })
      );
      assert.equal(explicitAutoCloneOnUrl.searchParams.get('gathering'), '1');
      assert.equal(explicitAutoCloneOnUrl.searchParams.get('autoClone'), '1');

      // gatheringMode: true with explicit gatheringAutoClone: false -> gathering=1&autoClone=0
      const autoCloneOffUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            gatheringMode: true,
            gatheringAutoClone: false,
          },
          turnMode: 'auto',
          tone: 'polite',
          ambientNoisy: true,
        })
      );
      assert.equal(autoCloneOffUrl.searchParams.get('gathering'), '1');
      assert.equal(autoCloneOffUrl.searchParams.get('autoClone'), '0');

      // gatheringMode: false omits both gathering and autoClone even if gatheringAutoClone is set
      const gatheringFalseUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            gatheringMode: false,
            gatheringAutoClone: false,
          },
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(gatheringFalseUrl.searchParams.get('gathering'), null);
      assert.equal(gatheringFalseUrl.searchParams.get('autoClone'), null);

      // gatheringMode omitted omits both gathering and autoClone
      const gatheringOmittedUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            gatheringAutoClone: false,
          },
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
        })
      );
      assert.equal(gatheringOmittedUrl.searchParams.get('gathering'), null);
      assert.equal(gatheringOmittedUrl.searchParams.get('autoClone'), null);

      // Top-level option overrides take precedence over params
      const optionOverrideUrl = new URL(
        buildLiveWebSocketUrl({
          params: {
            ...BASE_PARAMS,
            liveModel: 'gemini-4-helium',
            gatheringMode: false,
            gatheringAutoClone: true,
          },
          turnMode: 'auto',
          tone: 'couple',
          ambientNoisy: false,
          gatheringMode: true,
          gatheringAutoClone: false,
        })
      );
      assert.equal(optionOverrideUrl.searchParams.get('gathering'), '1');
      assert.equal(optionOverrideUrl.searchParams.get('autoClone'), '0');
    }
  );
});

test('parseGatheringTurnSpeakerMeta extracts valid speaker fields and drops invalid values', () => {
  assert.deepEqual(
    parseGatheringTurnSpeakerMeta({
      speakerId: ' 2 ',
      speakerLabel: ' Somchai ',
      speakerColorIndex: 0,
      speakerVoiceStatus: 'cloned',
    }),
    {
      speakerId: '2',
      speakerLabel: 'Somchai',
      speakerColorIndex: 0,
      speakerVoiceStatus: 'cloned',
    }
  );

  assert.deepEqual(
    parseGatheringTurnSpeakerMeta({
      speakerId: '   ',
      speakerLabel: 123,
      speakerColorIndex: -1,
      speakerVoiceStatus: 'invalid-status',
    }),
    {}
  );

  assert.deepEqual(
    parseGatheringTurnSpeakerMeta({
      speakerId: '3',
      speakerColorIndex: 1.5,
      speakerVoiceStatus: 'cloning',
    }),
    {
      speakerId: '3',
      speakerVoiceStatus: 'cloning',
    }
  );

  assert.deepEqual(parseGatheringTurnSpeakerMeta(null), {});
  assert.deepEqual(parseGatheringTurnSpeakerMeta([]), {});
});

test('parseGatheringSpeakerProfile validates incoming gatheringSpeaker profile frames cleanly', () => {
  const validFull = parseGatheringSpeakerProfile({
    speakerId: ' 1 ',
    label: ' Alice ',
    customName: ' Alice ',
    gender: 'female',
    estimatedPitchHz: 218.5,
    geminiVoiceName: 'Kore',
    sonioxVoiceName: 'Emma',
    clonedVoiceId: 'clone_123',
    voiceStatus: 'cloned',
    colorIndex: 0,
    speechDurationMs: 5400,
  });
  assert.deepEqual(validFull, {
    speakerId: '1',
    label: 'Alice',
    customName: 'Alice',
    gender: 'female',
    estimatedPitchHz: 218.5,
    geminiVoiceName: 'Kore',
    sonioxVoiceName: 'Emma',
    clonedVoiceId: 'clone_123',
    voiceStatus: 'cloned',
    colorIndex: 0,
    speechDurationMs: 5400,
  });

  // Optional fields dropped cleanly when empty or invalid while preserving valid profile
  const validMinimal = parseGatheringSpeakerProfile({
    speakerId: '2',
    label: 'Speaker 2',
    customName: '   ',
    gender: 'neutral',
    estimatedPitchHz: -10,
    geminiVoiceName: 'Zephyr',
    sonioxVoiceName: 'Grace',
    clonedVoiceId: '',
    voiceStatus: 'preset',
    colorIndex: 1,
    speechDurationMs: 0,
  });
  assert.deepEqual(validMinimal, {
    speakerId: '2',
    label: 'Speaker 2',
    gender: 'neutral',
    geminiVoiceName: 'Zephyr',
    sonioxVoiceName: 'Grace',
    voiceStatus: 'preset',
    colorIndex: 1,
    speechDurationMs: 0,
  });

  // Invalid / missing required fields return undefined
  assert.equal(parseGatheringSpeakerProfile(null), undefined);
  assert.equal(parseGatheringSpeakerProfile([]), undefined);
  assert.equal(
    parseGatheringSpeakerProfile({
      speakerId: '',
      label: 'Speaker 1',
      gender: 'male',
      geminiVoiceName: 'Puck',
      sonioxVoiceName: 'Adrian',
      voiceStatus: 'preset',
      colorIndex: 0,
      speechDurationMs: 0,
    }),
    undefined
  );
  assert.equal(
    parseGatheringSpeakerProfile({
      speakerId: '1',
      label: 'Speaker 1',
      gender: 'unknown',
      geminiVoiceName: 'Puck',
      sonioxVoiceName: 'Adrian',
      voiceStatus: 'preset',
      colorIndex: 0,
      speechDurationMs: 0,
    }),
    undefined
  );
  assert.equal(
    parseGatheringSpeakerProfile({
      speakerId: '1',
      label: 'Speaker 1',
      gender: 'male',
      geminiVoiceName: 'Puck',
      sonioxVoiceName: 'Adrian',
      voiceStatus: 'bogus',
      colorIndex: 0,
      speechDurationMs: 0,
    }),
    undefined
  );
  assert.equal(
    parseGatheringSpeakerProfile({
      speakerId: '1',
      label: 'Speaker 1',
      gender: 'male',
      geminiVoiceName: 'Puck',
      sonioxVoiceName: 'Adrian',
      voiceStatus: 'preset',
      colorIndex: -1,
      speechDurationMs: 0,
    }),
    undefined
  );
});

test('mergeGatheringSpeakerUpdate merges rename and gender overrides for WS reconnect replay', () => {
  const store = new Map<string, GatheringSpeakerUpdateInput>();

  const first = mergeGatheringSpeakerUpdate(store, {
    speakerId: ' 1 ',
    customName: '  Somchai\n',
  });
  assert.deepEqual(first, {
    sentUpdate: { speakerId: '1', customName: 'Somchai' },
    storedUpdate: { speakerId: '1', customName: 'Somchai' },
  });

  const second = mergeGatheringSpeakerUpdate(store, {
    speakerId: '1',
    gender: 'male',
  });
  assert.deepEqual(second, {
    sentUpdate: { speakerId: '1', gender: 'male' },
    storedUpdate: { speakerId: '1', customName: 'Somchai', gender: 'male' },
  });
  assert.deepEqual(store.get('1'), {
    speakerId: '1',
    customName: 'Somchai',
    gender: 'male',
  });

  // Clearing customName keeps gender intact
  const cleared = mergeGatheringSpeakerUpdate(store, {
    speakerId: '1',
    customName: '',
  });
  assert.deepEqual(cleared, {
    sentUpdate: { speakerId: '1', customName: '' },
    storedUpdate: { speakerId: '1', customName: '', gender: 'male' },
  });

  // Invalid updates are rejected without mutating the store
  assert.equal(
    mergeGatheringSpeakerUpdate(store, { speakerId: '   ', customName: 'X' }),
    undefined
  );
  assert.equal(
    mergeGatheringSpeakerUpdate(store, { speakerId: '2' }),
    undefined
  );
  assert.equal(store.size, 1);

  // Bounded capacity evicts oldest entries
  mergeGatheringSpeakerUpdate(store, { speakerId: '2', customName: 'Ploy' }, 2);
  mergeGatheringSpeakerUpdate(store, { speakerId: '3', customName: 'Kati' }, 2);
  assert.equal(store.size, 2);
  assert.equal(store.has('1'), false);
  assert.deepEqual(store.get('2'), { speakerId: '2', customName: 'Ploy' });
  assert.deepEqual(store.get('3'), { speakerId: '3', customName: 'Kati' });
});

test('createSpeechFilterChain.setHighPassHz updates frequency smoothly and maps <=0 to 1 Hz bypass', () => {
  const calls: Array<{ val: number; time: number }> = [];
  const mockHighPass = {
    type: '' as BiquadFilterType,
    frequency: {
      value: 0,
      setValueAtTime(val: number, time: number) {
        calls.push({ val, time });
        this.value = val;
      },
    },
    Q: { value: 0 },
    disconnect: () => {},
  };
  const mockCtx = {
    currentTime: 2.5,
    createBiquadFilter: () => mockHighPass,
  } as unknown as AudioContext;
  const mockSource = {
    connect: () => {},
    disconnect: () => {},
  } as unknown as MediaStreamAudioSourceNode;

  const chain = createSpeechFilterChain(mockCtx, mockSource, 0.005, 85);
  assert.equal(mockHighPass.frequency.value, 85);

  chain.setHighPassHz(120);
  assert.equal(mockHighPass.frequency.value, 120);
  assert.deepEqual(calls.at(-1), { val: 120, time: 2.5 });

  // <= 0 bypasses cleanly via 1 Hz
  chain.setHighPassHz(0);
  assert.equal(mockHighPass.frequency.value, 1);
  assert.deepEqual(calls.at(-1), { val: 1, time: 2.5 });

  // Above 250 clamps cleanly to 250 Hz
  chain.setHighPassHz(400);
  assert.equal(mockHighPass.frequency.value, 250);
});
