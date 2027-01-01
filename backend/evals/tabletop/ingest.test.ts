import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  dbToLinearGain,
  encodeMonoPcm16Wav,
  encodeStereoPcm16Wav,
  ingestTabletopSource,
  loadScriptedManifest,
  loadStageESessionFolder,
  mixPcm16Tracks,
  parseMultiChannelWav,
  validateCorpusManifest,
} from './ingest.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.join(
  HERE,
  '..',
  'cases',
  'tabletop-manifest.template.json'
);
const STAGE_E_SAMPLE_DIR = path.join(HERE, 'fixtures', 'stage-e-sample');
const STAGE_E_SAMPLE_TURNS = path.join(STAGE_E_SAMPLE_DIR, 'turns.jsonl');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function u32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

function pcmFromSamples(samples: readonly number[]): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => {
    buf.writeInt16LE(sample, index * 2);
  });
  return buf;
}

function constPcm(sampleCount: number, value: number): Buffer {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(value, i * 2);
  }
  return buf;
}

function addRiffChunks(
  wav: Buffer,
  chunks: ReadonlyArray<{ id: string; data: Buffer }>
): Buffer {
  const fmtChunk = wav.subarray(12, 36);
  const dataChunk = wav.subarray(36);
  const parts: Buffer[] = [fmtChunk];
  for (const chunk of chunks) {
    parts.push(Buffer.from(chunk.id, 'ascii'));
    parts.push(u32(chunk.data.length));
    parts.push(chunk.data);
    if (chunk.data.length % 2 === 1) parts.push(Buffer.alloc(1));
  }
  parts.push(dataChunk);
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WAVE', 8, 'ascii');
  return Buffer.concat([header, body]);
}

function buildRawWav(options: {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  data: Buffer;
}): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + options.data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(options.audioFormat, 20);
  header.writeUInt16LE(options.channels, 22);
  header.writeUInt32LE(options.sampleRate, 24);
  header.writeUInt32LE(
    options.sampleRate * options.channels * (options.bitsPerSample / 8),
    28
  );
  header.writeUInt16LE(
    options.channels * (options.bitsPerSample / 8),
    32
  );
  header.writeUInt16LE(options.bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(options.data.length, 40);
  return Buffer.concat([header, options.data]);
}

function writeTelemetry(
  folder: string,
  events: ReadonlyArray<Record<string, unknown>>
): void {
  fs.writeFileSync(
    path.join(folder, 'telemetry.jsonl'),
    `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    'utf8'
  );
}

function baseManifest(
  turns: ReadonlyArray<Record<string, unknown>>
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    name: 'test-manifest',
    sampleRateHz: 16000,
    turns,
  };
}

function baseTurn(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    turnId: 'turn-1',
    subcorpus: 'fleurs',
    lang: 'en',
    side: 'near',
    asymmetryDb: 0,
    referenceText: 'Hello world',
    sourceMode: 'mono_wav',
    monoWav: 'audio/hello.wav',
    ...overrides,
  };
}

test('parseMultiChannelWav de-interleaves 16 kHz stereo and tolerates extra chunks', () => {
  const left = pcmFromSamples([100, -200, 300, 400]);
  const right = pcmFromSamples([-1, 2, -3, 4]);
  const stereoWav = addRiffChunks(encodeStereoPcm16Wav(left, right), [
    { id: 'JUNK', data: Buffer.from('abc', 'ascii') },
    { id: 'LIST', data: Buffer.from('INFOjunk', 'ascii') },
  ]);
  const stereo = parseMultiChannelWav(stereoWav);
  assert.equal(stereo.channels, 2);
  assert.equal(stereo.sampleRate, 16000);
  assert.equal(stereo.bitsPerSample, 16);
  assert.equal(stereo.durationMs, (4 / 16000) * 1000);
  assert.equal(stereo.channelPcm16.length, 2);
  assert.deepEqual(stereo.channelPcm16[0], left);
  assert.deepEqual(stereo.channelPcm16[1], right);

  const monoPcm = pcmFromSamples([7, -8, 9]);
  const monoWav = addRiffChunks(encodeMonoPcm16Wav(monoPcm), [
    { id: 'fact', data: Buffer.from([1, 2, 3, 4]) },
  ]);
  const mono = parseMultiChannelWav(monoWav);
  assert.equal(mono.channels, 1);
  assert.equal(mono.channelPcm16.length, 1);
  assert.deepEqual(mono.channelPcm16[0], monoPcm);
});

test('parseMultiChannelWav rejects unsupported format, rate, channel count, and bit depth', () => {
  assert.throws(
    () => parseMultiChannelWav(encodeMonoPcm16Wav(pcmFromSamples([1]), 8000)),
    /16000/
  );
  assert.throws(
    () =>
      parseMultiChannelWav(
        buildRawWav({
          audioFormat: 3,
          channels: 1,
          sampleRate: 16000,
          bitsPerSample: 16,
          data: Buffer.alloc(4),
        })
      ),
    /PCM/
  );
  assert.throws(
    () =>
      parseMultiChannelWav(
        buildRawWav({
          audioFormat: 1,
          channels: 3,
          sampleRate: 16000,
          bitsPerSample: 16,
          data: Buffer.alloc(12),
        })
      ),
    /channel/
  );
  assert.throws(
    () =>
      parseMultiChannelWav(
        buildRawWav({
          audioFormat: 1,
          channels: 1,
          sampleRate: 16000,
          bitsPerSample: 8,
          data: Buffer.alloc(4),
        })
      ),
    /16-bit/
  );
  assert.throws(() => parseMultiChannelWav(Buffer.alloc(4)), /WAV/);
});

test('WAV encoders round-trip mono and stereo PCM16 deterministically', () => {
  const left = pcmFromSamples([1, 2, 3]);
  const right = pcmFromSamples([-1, -2, -3]);
  const monoWav = encodeMonoPcm16Wav(left);
  assert.equal(monoWav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(monoWav.toString('ascii', 8, 12), 'WAVE');
  assert.deepEqual(parseMultiChannelWav(monoWav).channelPcm16[0], left);

  const stereoWav = encodeStereoPcm16Wav(left, right);
  const parsed = parseMultiChannelWav(stereoWav);
  assert.deepEqual(parsed.channelPcm16, [left, right]);

  assert.throws(() => encodeMonoPcm16Wav(Buffer.alloc(3)), /even/);
  assert.throws(
    () => encodeStereoPcm16Wav(Buffer.alloc(4), Buffer.alloc(6)),
    /same byte length/
  );
});

test('dbToLinearGain and mixPcm16Tracks apply gain, offsets, negative shift, and clipping counts', () => {
  assert.equal(dbToLinearGain(0), 1);
  assert.ok(Math.abs(dbToLinearGain(-20) - 0.1) < 1e-12);
  assert.ok(Math.abs(dbToLinearGain(-12) - 0.251188643150958) < 1e-12);
  assert.ok(Math.abs(dbToLinearGain(-18) - 0.12589254117941673) < 1e-12);

  // Two aligned constant tracks: 1000 + 2000 * 0.1 = 1200.
  const mixed = mixPcm16Tracks([
    { pcm16: constPcm(4, 1000) },
    { pcm16: constPcm(4, 2000), gainDb: -20 },
  ]);
  assert.equal(mixed.clippedSamples, 0);
  assert.deepEqual(
    mixed.pcm16,
    pcmFromSamples([1200, 1200, 1200, 1200])
  );

  // Positive 1 ms offset at 16 kHz = 16 samples of leading silence.
  const offsetMixed = mixPcm16Tracks(
    [
      { pcm16: constPcm(20, 1000) },
      { pcm16: constPcm(4, 2000), offsetMs: 1 },
    ],
    16000
  );
  assert.equal(offsetMixed.pcm16.length / 2, 20);
  assert.equal(offsetMixed.pcm16.readInt16LE(0), 1000);
  assert.equal(offsetMixed.pcm16.readInt16LE(15 * 2), 1000);
  assert.equal(offsetMixed.pcm16.readInt16LE(16 * 2), 3000);
  assert.equal(offsetMixed.pcm16.readInt16LE(19 * 2), 3000);

  // Negative offsets shift all tracks relative to the earliest track.
  const shifted = mixPcm16Tracks(
    [
      { pcm16: pcmFromSamples([100, 100, 100]), offsetMs: -2 },
      { pcm16: pcmFromSamples([200, 200, 200]), offsetMs: 0 },
    ],
    1000
  );
  assert.deepEqual(
    shifted.pcm16,
    pcmFromSamples([100, 100, 300, 200, 200])
  );
  assert.equal(shifted.clippedSamples, 0);

  // Clipping counts both positive and negative saturated samples.
  const clipped = mixPcm16Tracks([
    { pcm16: constPcm(2, 30000) },
    { pcm16: constPcm(2, 30000) },
  ]);
  assert.equal(clipped.clippedSamples, 2);
  assert.deepEqual(clipped.pcm16, pcmFromSamples([32767, 32767]));
  const clippedNegative = mixPcm16Tracks([
    { pcm16: constPcm(1, -30000) },
    { pcm16: constPcm(1, -30000) },
  ]);
  assert.equal(clippedNegative.clippedSamples, 1);
  assert.deepEqual(clippedNegative.pcm16, pcmFromSamples([-32768]));
  assert.equal(mixPcm16Tracks([]).pcm16.length, 0);
});

test('validateCorpusManifest accepts the shipped bilingual template covering every subcorpus', () => {
  const raw: unknown = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
  const result = validateCorpusManifest(raw);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const manifest = result.manifest;
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.sampleRateHz, 16000);
  assert.ok(manifest.turns.length >= 50);
  const subcorpora = new Set(manifest.turns.map((turn) => turn.subcorpus));
  assert.deepEqual(
    [...subcorpora].sort(),
    [
      'barge_in_double_talk',
      'erle_single_talk',
      'estonian_quantity',
      'fleurs',
      'gathering_f0',
      'thai_stress',
    ]
  );
  const json = JSON.stringify(manifest);
  for (const thaiWord of [
    'ปา',
    'ป่า',
    'ป้า',
    'ป๊า',
    'ป๋า',
    'คา',
    'ข่า',
    'ค่า',
    'ค้า',
    'ขา',
    'ข่าว',
    'ข้าว',
    'บา',
    'พา',
    'ดา',
    'ตา',
    'ทา',
    'ใบ',
    'ไป',
    'ไพ',
    'ดู',
    'ตู',
    'ทู',
    'ครับ',
    'ค่ะ',
    'คะ',
    'นะ',
    'นะครับ',
    'นะคะ',
    'นะค่ะ',
  ]) {
    assert.ok(json.includes(thaiWord), `template missing Thai item ${thaiWord}`);
  }
  for (const estonianWord of [
    'kala',
    'kalla',
    'saada',
    'sade',
    'saate',
  ]) {
    assert.ok(json.includes(estonianWord), `template missing Estonian form ${estonianWord}`);
  }
  assert.ok(!json.includes('(Q2)'), 'Estonian referenceText/forms must not include (Q2)');
  assert.ok(!json.includes('(Q3)'), 'Estonian referenceText/forms must not include (Q3)');
  assert.ok(!json.includes('[Q3]'), 'Estonian referenceText/forms must not include [Q3]');
  for (const phrase of ['ใช่ค่ะ', 'ครับ', 'เดี๋ยวก่อน', 'Oota', 'Jah', 'Wait']) {
    assert.ok(
      manifest.turns.some(
        (turn) =>
          turn.subcorpus === 'barge_in_double_talk' &&
          (turn.referenceText === phrase || turn.ttsText === phrase)
      ),
      `template missing barge-in phrase ${phrase}`
    );
  }
  const erle = manifest.turns.find(
    (turn) => turn.subcorpus === 'erle_single_talk'
  );
  assert.ok(erle);
  assert.equal(erle.durationMs, 17000);
  assert.equal(erle.ambientDba, 35);
  assert.equal(erle.adaptationWindowMs, 5000);
  assert.equal(erle.measureWindowMs, 12000);
  assert.equal(erle.isQuietRoomSingleTalk, true);
  for (const erleTurn of manifest.turns.filter(
    (turn) => turn.subcorpus === 'erle_single_talk'
  )) {
    assert.equal(erleTurn.ambientDba, 35);
    assert.equal(erleTurn.isQuietRoomSingleTalk, true);
    assert.equal(erleTurn.adaptationWindowMs, 5000);
    assert.equal(erleTurn.measureWindowMs, 12000);
  }
  const bargeIns = manifest.turns.filter(
    (turn) => turn.subcorpus === 'barge_in_double_talk'
  );
  assert.ok(bargeIns.every((turn) => turn.overlapOffsetMs === -250));
  assert.ok(
    bargeIns.every(
      (turn) => turn.side === 'far' && turn.asymmetryDb === -12
    )
  );

  const thaiStress = manifest.turns.filter(
    (turn) => turn.subcorpus === 'thai_stress'
  );
  assert.ok(thaiStress.length >= 40);
  assert.ok(
    thaiStress.every(
      (turn) =>
        turn.side === 'far' &&
        (turn.asymmetryDb === -12 || turn.asymmetryDb === -18) &&
        turn.ambientDba === 60
    )
  );
  assert.ok(thaiStress.some((turn) => turn.asymmetryDb === -12));
  assert.ok(thaiStress.some((turn) => turn.asymmetryDb === -18));
  for (const turn of thaiStress) {
    const tone = turn.phoneticMeta?.thaiFiveTone;
    if (tone) {
      assert.notEqual(turn.referenceText, tone.targetWord);
      assert.ok(turn.referenceText.includes(tone.targetWord));
      assert.ok(turn.referenceText.length > tone.targetWord.length + 5);
    }
    const stop = turn.phoneticMeta?.thaiStopVoicing;
    if (stop) {
      assert.notEqual(turn.referenceText, stop.targetWord);
      assert.ok(turn.referenceText.includes(stop.targetWord));
      assert.ok(turn.referenceText.length > stop.targetWord.length + 5);
    }
    if (turn.phoneticMeta?.expectedThaiFinalParticles) {
      assert.ok(turn.notes?.includes('-8 dB'), `missing -8 dB note on ${turn.turnId}`);
      assert.match(turn.notes ?? '', /trailing particle/i);
    }
  }
  const stopTargets = new Set(
    thaiStress
      .map((turn) => turn.phoneticMeta?.thaiStopVoicing?.targetWord)
      .filter((word): word is string => Boolean(word))
  );
  for (const stopWord of ['บา', 'ปา', 'พา', 'ดา', 'ตา', 'ทา', 'ใบ', 'ไป', 'ไพ', 'ดู', 'ตู', 'ทู']) {
    assert.ok(stopTargets.has(stopWord), `missing stop voicing target ${stopWord}`);
  }

  const estonianTurns = manifest.turns.filter(
    (turn) => turn.subcorpus === 'estonian_quantity'
  );
  assert.ok(estonianTurns.length >= 7);
  for (const turn of estonianTurns) {
    assert.equal(turn.side, 'far');
    assert.equal(turn.asymmetryDb, -12);
    assert.equal(turn.ambientDba, 60);
    assert.ok(!turn.referenceText.includes('(Q2)'));
    assert.ok(!turn.referenceText.includes('(Q3)'));
    assert.ok(!turn.referenceText.includes('[Q3]'));
    const quantity = turn.phoneticMeta?.estonianQuantity;
    assert.ok(quantity);
    if (quantity) {
      assert.ok(!quantity.targetForm.includes('('));
      assert.ok(quantity.distractorForms.every((form) => !form.includes('(')));
    }
  }

  const fleursTurns = manifest.turns.filter(
    (turn) => turn.subcorpus === 'fleurs'
  );
  assert.ok(fleursTurns.length >= 12);
  const genderCounts = new Map<string, number>();
  for (const turn of fleursTurns) {
    assert.ok(
      turn.expectedSpeakerGender === 'male' ||
        turn.expectedSpeakerGender === 'female',
      `missing explicit gender on ${turn.turnId}`
    );
    if (
      turn.expectedSpeakerGender === 'male' ||
      turn.expectedSpeakerGender === 'female'
    ) {
      genderCounts.set(
        turn.expectedSpeakerGender,
        (genderCounts.get(turn.expectedSpeakerGender) ?? 0) + 1
      );
    }
    if (turn.side === 'near' && turn.asymmetryDb === 0) {
      assert.equal(turn.ambientDba, 35);
    } else {
      assert.equal(turn.ambientDba, 60);
    }
  }
  assert.equal(
    genderCounts.get('male'),
    genderCounts.get('female'),
    'FLEURS expectedSpeakerGender must be balanced male/female'
  );
  assert.ok(fleursTurns.some((turn) => turn.ambientDba === 60));
  assert.ok(
    fleursTurns.some(
      (turn) =>
        turn.side === 'near' &&
        turn.asymmetryDb === 0 &&
        turn.ambientDba === 35
    )
  );
  const gathering = manifest.turns.filter(
    (turn) => turn.subcorpus === 'gathering_f0'
  );
  assert.ok(gathering.some((turn) => turn.expectedDbfs === -46));
  assert.ok(gathering.some((turn) => turn.expectedDbfs === -48));
  assert.ok(
    gathering.some((turn) => turn.expectedSpeakerGender === 'male')
  );
  assert.ok(
    gathering.some((turn) => turn.expectedSpeakerGender === 'female')
  );
  assert.ok(
    gathering.every(
      (turn) =>
        turn.side === 'far' &&
        typeof turn.groundTruthF0Hz === 'number' &&
        turn.groundTruthF0Hz > 0
    )
  );
  for (const lang of ['en', 'th', 'et'] as const) {
    const fleurs = manifest.turns.filter(
      (turn) => turn.subcorpus === 'fleurs' && turn.lang === lang
    );
    assert.ok(fleurs.some((turn) => turn.side === 'near' && turn.asymmetryDb === 0));
    assert.ok(fleurs.some((turn) => turn.side === 'far' && turn.asymmetryDb === 0));
    assert.ok(fleurs.some((turn) => turn.side === 'far' && turn.asymmetryDb === -12));
    assert.ok(fleurs.some((turn) => turn.side === 'far' && turn.asymmetryDb === -18));
  }
  for (const turn of manifest.turns) {
    assert.ok(turn.monoWav || turn.stereoWav || (turn.nearWav && turn.farWav));
    for (const candidate of [
      turn.stereoWav,
      turn.nearWav,
      turn.farWav,
      turn.monoWav,
      turn.ambientWav,
      turn.ttsReferenceWav,
      turn.measurementRawWav,
      turn.postVpioRawWav,
    ]) {
      if (candidate !== undefined) {
        assert.ok(candidate.startsWith('audio/tabletop/'), candidate);
        assert.ok(!candidate.includes('..'), candidate);
      }
    }
  }
});

test('validateCorpusManifest rejects schema errors, missing mode fields, duplicates, and path traversal', () => {
  assert.equal(validateCorpusManifest(null).ok, false);
  assert.equal(validateCorpusManifest({ ...baseManifest([baseTurn()]), schemaVersion: 2 }).ok, false);
  assert.equal(
    validateCorpusManifest({ ...baseManifest([baseTurn()]), sampleRateHz: 8000 }).ok,
    false
  );
  assert.equal(validateCorpusManifest(baseManifest([])).ok, false);
  assert.equal(
    validateCorpusManifest(
      baseManifest([baseTurn({ subcorpus: 'invalid_subcorpus' })])
    ).ok,
    false
  );
  assert.equal(
    validateCorpusManifest(baseManifest([baseTurn({ lang: 'fr' })])).ok,
    false
  );
  assert.equal(
    validateCorpusManifest(baseManifest([baseTurn({ side: 'center' })])).ok,
    false
  );
  assert.equal(
    validateCorpusManifest(baseManifest([baseTurn({ sourceMode: 'webm' })])).ok,
    false
  );
  assert.equal(
    validateCorpusManifest(
      baseManifest([baseTurn({ sourceMode: 'stereo_wav', monoWav: undefined })])
    ).ok,
    false
  );
  assert.equal(
    validateCorpusManifest(
      baseManifest([
        baseTurn({
          sourceMode: 'dual_mono_wavs',
          monoWav: undefined,
          nearWav: 'audio/near.wav',
        }),
      ])
    ).ok,
    false
  );
  assert.equal(
    validateCorpusManifest(
      baseManifest([
        baseTurn(),
        baseTurn({ turnId: 'turn-1', monoWav: 'audio/two.wav' }),
      ])
    ).ok,
    false
  );
  for (const badPath of [
    '../escape.wav',
    'audio/../../escape.wav',
    '/etc/passwd',
    'C:\\temp\\escape.wav',
    'audio\\..\\..\\escape.wav',
    '',
  ]) {
    const result = validateCorpusManifest(
      baseManifest([baseTurn({ monoWav: badPath })])
    );
    assert.equal(result.ok, false, `expected rejection for ${badPath}`);
  }
  const errorsResult = validateCorpusManifest(
    baseManifest([baseTurn({ monoWav: '../escape.wav' })])
  );
  assert.equal(errorsResult.ok, false);
  if (!errorsResult.ok) {
    assert.ok(errorsResult.errors.some((error) => /safe relative path/.test(error)));
  }
  // Relative paths that stay inside the manifest directory are valid.
  assert.equal(
    validateCorpusManifest(
      baseManifest([baseTurn({ monoWav: 'audio/sub/../hello.wav' })])
    ).ok,
    true
  );
});

test('loadStageESessionFolder slices turns, aligns audio_frame telemetry, and preserves timeline events', (t) => {
  const dir = makeTempDir('khuu-stage-e-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const processedSamples = new Array<number>(32000);
  for (let i = 0; i < 16000; i += 1) processedSamples[i] = 1000;
  for (let i = 16000; i < 32000; i += 1) processedSamples[i] = 2000;
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(pcmFromSamples(processedSamples))
  );
  fs.writeFileSync(
    path.join(dir, 'post_vpio.wav'),
    encodeMonoPcm16Wav(constPcm(32000, 500))
  );
  fs.writeFileSync(
    path.join(dir, 'measurement.wav'),
    encodeMonoPcm16Wav(constPcm(32000, 100))
  );
  fs.writeFileSync(
    path.join(dir, 'tts.wav'),
    encodeMonoPcm16Wav(constPcm(32000, 300))
  );

  writeTelemetry(dir, [
    {
      type: 'session_header',
      schemaVersion: 1,
      sessionId: 'session-e-1',
      recordedAt: '2026-12-30T10:00:00.000Z',
      buildVersion: 'build-42',
      stageLabel: 'stage_e',
      deviceModel: 'iPhone17,1',
      iosVersion: '26.1',
      aecBackend: 'vpio_videoChat',
      captureProfile: 'voiceChat',
      sampleRateHz: 16000,
      dspDelayMs: 12.5,
      files: {
        processedWav: 'processed.wav',
        postVpioRawWav: 'post_vpio.wav',
        measurementRawWav: 'measurement.wav',
        ttsReferenceWav: 'tts.wav',
      },
    },
    {
      type: 'turn_marker',
      turnId: 'turn-1',
      subcorpus: 'fleurs',
      lang: 'en',
      side: 'near',
      asymmetryDb: 0,
      ambientDba: 31,
      startMs: 0,
      endMs: 1000,
      referenceText: 'Hello world',
      hypothesisText: 'hello word',
      speakerId: 'speaker-a',
      expectedSpeakerGender: 'female',
      groundTruthF0Hz: 210,
      expectedDbfs: -46,
      overlapOffsetMs: -250,
      phoneticMeta: { expectedFirstWord: 'Hello' },
      sttLatencyMs: 123,
      e2eLatencyMs: 456,
    },
    {
      type: 'turn_marker',
      turnId: 'turn-2',
      subcorpus: 'erle_single_talk',
      lang: 'th',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: -12,
      startMs: 1000,
      endMs: 2000,
      referenceText: 'สวัสดี',
    },
    {
      type: 'audio_frame',
      seq: 1,
      tsMs: 0,
      rms: 0.1,
      medRms: 0.09,
      sileroProb: 0.5,
      levelerGainDb: -3.5,
      isPlaybackActive: false,
      isVpioConverged: true,
      isImpulseClamped: false,
    },
    {
      type: 'audio_frame',
      seq: 2,
      tsMs: 980,
      rms: 0.2,
      sileroProb: 0.75,
      levelerGainDb: 2,
      isPlaybackActive: false,
      isVpioConverged: false,
      isImpulseClamped: true,
    },
    {
      type: 'audio_frame',
      seq: 3,
      tsMs: 1000,
      rms: 0.3,
      sileroProb: 0.9,
      levelerGainDb: 1.25,
      isPlaybackActive: true,
      isVpioConverged: false,
      isImpulseClamped: false,
    },
    {
      type: 'audio_frame',
      seq: 4,
      tsMs: 1020,
      rms: 0.4,
      sileroProb: 0.25,
      levelerGainDb: -12,
      isPlaybackActive: true,
      isVpioConverged: true,
      isImpulseClamped: true,
    },
    {
      type: 'tts_playout',
      turnId: 'turn-2',
      ttsText: 'สวัสดี',
      startedAtMs: 1000,
      endedAtMs: 2000,
      isQuietRoomSingleTalk: true,
      adaptationWindowMs: 500,
      measureWindowMs: 500,
      phantomSttTokens: ['ครับ'],
    },
    {
      type: 'barge_in_duck',
      turnId: 'turn-1',
      speechOnsetMs: 100,
      duckAppliedMs: 120,
      latencyMs: 20,
      tier: 'A',
    },
    {
      type: 'echo_shield_event',
      tsMs: 1500,
      turnId: 'turn-2',
      halfDuplexFallbackEngaged: true,
      reason: 'echo_leak',
    },
    {
      type: 'system_sample',
      tsMs: 500,
      cpuPct: 12.5,
      thermalState: 'nominal',
    },
  ]);

  const session = loadStageESessionFolder(dir);
  assert.equal(session.metadata.sourceKind, 'stage_e_folder');
  assert.equal(session.metadata.sessionId, 'session-e-1');
  assert.equal(session.metadata.buildVersion, 'build-42');
  assert.equal(session.metadata.stageLabel, 'stage_e');
  assert.equal(session.metadata.aecBackend, 'vpio_videoChat');
  assert.equal(session.metadata.sampleRateHz, 16000);
  assert.equal(session.metadata.dspDelayMs, 12.5);
  assert.equal(session.metadata.deviceModel, 'iPhone17,1');
  assert.equal(session.turns.length, 2);
  assert.equal(session.sessionProcessedPcm16?.length, 64000);
  assert.equal(session.sessionPostVpioRawPcm16?.length, 64000);
  assert.equal(session.sessionMeasurementRawPcm16?.length, 64000);
  assert.equal(session.sessionAudioFrames?.length, 4);
  assert.equal(session.ttsPlayouts.length, 1);
  assert.equal(session.bargeInDucks.length, 1);
  assert.equal(session.echoShieldEvents.length, 1);
  assert.equal(session.systemSamples.length, 1);
  assert.equal(session.echoShieldEvents[0]?.reason, 'echo_leak');
  assert.equal(session.systemSamples[0]?.cpuPct, 12.5);
  assert.equal(session.bargeInDucks[0]?.tier, 'A');
  assert.equal(session.warnings.length, 0);

  const turn1 = session.turns[0];
  assert.ok(turn1);
  assert.equal(turn1.turnId, 'turn-1');
  assert.equal(turn1.partnerLang, 'en');
  assert.equal(turn1.speakerId, 'speaker-a');
  assert.equal(turn1.ambientDba, 31);
  assert.equal(turn1.startMs, 0);
  assert.equal(turn1.endMs, 1000);
  assert.equal(turn1.durationMs, 1000);
  assert.equal(turn1.referenceText, 'Hello world');
  assert.equal(turn1.recordedHypothesisText, 'hello word');
  assert.equal(turn1.recordedSttLatencyMs, 123);
  assert.equal(turn1.recordedE2eLatencyMs, 456);
  assert.equal(turn1.expectedSpeakerGender, 'female');
  assert.equal(turn1.groundTruthF0Hz, 210);
  assert.equal(turn1.expectedDbfs, -46);
  assert.equal(turn1.overlapOffsetMs, -250);
  assert.deepEqual(turn1.phoneticMeta, { expectedFirstWord: 'Hello' });
  assert.equal(turn1.pcm16.length, 32000);
  assert.equal(turn1.pcm16.readInt16LE(0), 1000);
  assert.equal(turn1.pcm16.readInt16LE(31998), 1000);
  assert.equal(turn1.postVpioRawPcm16?.readInt16LE(0), 500);
  assert.equal(turn1.measurementRawPcm16?.readInt16LE(0), 100);
  assert.equal(turn1.ttsReferencePcm16?.readInt16LE(0), 300);
  assert.equal(turn1.frameTelemetry?.length, 50);
  assert.equal(turn1.frameTelemetry?.[0]?.sileroSpeechProb, 0.5);
  assert.equal(turn1.frameTelemetry?.[0]?.levelerGainDb, -3.5);
  assert.equal(turn1.frameTelemetry?.[0]?.isVpioConverged, true);
  assert.equal(turn1.frameTelemetry?.[49]?.sileroSpeechProb, 0.75);
  assert.equal(turn1.frameTelemetry?.[49]?.isImpulseClamped, true);

  const turn2 = session.turns[1];
  assert.ok(turn2);
  assert.equal(turn2.turnId, 'turn-2');
  assert.equal(turn2.speakerId, 'far');
  assert.equal(turn2.ambientDba, null);
  assert.equal(turn2.pcm16.length, 32000);
  assert.equal(turn2.pcm16.readInt16LE(0), 2000);
  assert.equal(turn2.postVpioRawPcm16?.readInt16LE(0), 500);
  assert.equal(turn2.ttsText, 'สวัสดี');
  assert.equal(turn2.isQuietRoomSingleTalk, true);
  assert.equal(turn2.adaptationWindowMs, 500);
  assert.equal(turn2.measureWindowMs, 500);
  assert.equal(turn2.frameTelemetry?.length, 50);
  assert.equal(turn2.frameTelemetry?.[0]?.isPlaybackActive, true);
  assert.equal(turn2.frameTelemetry?.[1]?.isVpioConverged, true);
  assert.equal(turn2.frameTelemetry?.[1]?.isImpulseClamped, true);
  assert.equal(turn2.frameTelemetry?.[49]?.levelerGainDb, -12);
});

test('loadStageESessionFolder rejects path traversal, bad headers, and malformed telemetry', (t) => {
  const parent = makeTempDir('khuu-stage-e-bad-');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dir = path.join(parent, 'session');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(parent, 'outside.wav'),
    encodeMonoPcm16Wav(constPcm(160, 100))
  );
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(constPcm(160, 100))
  );
  const header = {
    type: 'session_header',
    schemaVersion: 1,
    sessionId: 'bad-session',
    recordedAt: '2026-12-30T10:00:00.000Z',
    buildVersion: 'b1',
    stageLabel: 'stage_e',
    aecBackend: 'none',
    sampleRateHz: 16000,
    files: { processedWav: 'processed.wav' },
  };

  writeTelemetry(dir, [{ ...header, files: { processedWav: '../outside.wav' } }]);
  assert.throws(() => loadStageESessionFolder(dir), /escape|traversal/i);

  writeTelemetry(dir, [
    { ...header, files: { processedWav: path.join(parent, 'outside.wav') } },
  ]);
  assert.throws(() => loadStageESessionFolder(dir), /escape|traversal/i);

  writeTelemetry(dir, [{ ...header, schemaVersion: 2 }]);
  assert.throws(() => loadStageESessionFolder(dir), /schemaVersion/);

  writeTelemetry(dir, [
    { type: 'turn_marker', turnId: 'x', subcorpus: 'fleurs', lang: 'en', side: 'near', asymmetryDb: 0, startMs: 0, endMs: 100, referenceText: 'x' },
  ]);
  assert.throws(() => loadStageESessionFolder(dir), /session_header/);

  writeTelemetry(dir, [header]);
  fs.appendFileSync(path.join(dir, 'telemetry.jsonl'), '{not-json}\n');
  assert.throws(() => loadStageESessionFolder(dir), /invalid JSON/);

  writeTelemetry(dir, [
    header,
    { type: 'unknown_event', foo: 'bar' },
  ]);
  assert.throws(() => loadStageESessionFolder(dir), /unknown telemetry event/);

  fs.rmSync(path.join(dir, 'telemetry.jsonl'));
  assert.throws(() => loadStageESessionFolder(dir), /telemetry\.jsonl/);
});

test('loadScriptedManifest mixes stereo/dual-mono/mono + ambient tracks and synthesizes TTS playouts', (t) => {
  const dir = makeTempDir('khuu-scripted-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audioDir = path.join(dir, 'audio');
  fs.mkdirSync(audioDir);

  const stereoNear = constPcm(8, 1000);
  const stereoFar = constPcm(8, 2000);
  fs.writeFileSync(
    path.join(audioDir, 'stereo.wav'),
    encodeStereoPcm16Wav(stereoNear, stereoFar)
  );
  fs.writeFileSync(
    path.join(audioDir, 'near.wav'),
    encodeMonoPcm16Wav(constPcm(8, 100))
  );
  fs.writeFileSync(
    path.join(audioDir, 'far.wav'),
    encodeMonoPcm16Wav(constPcm(8, 1000))
  );
  fs.writeFileSync(
    path.join(audioDir, 'mono.wav'),
    encodeMonoPcm16Wav(constPcm(8, 300))
  );
  fs.writeFileSync(
    path.join(audioDir, 'ambient.wav'),
    encodeMonoPcm16Wav(constPcm(8, 100))
  );
  fs.writeFileSync(
    path.join(audioDir, 'tts.wav'),
    encodeMonoPcm16Wav(constPcm(16000, 500))
  );
  fs.writeFileSync(
    path.join(audioDir, 'measurement.wav'),
    encodeMonoPcm16Wav(constPcm(8, 700))
  );
  fs.writeFileSync(
    path.join(audioDir, 'post_vpio.wav'),
    encodeMonoPcm16Wav(constPcm(8, 70))
  );

  const manifest = {
    schemaVersion: 1,
    name: 'scripted-session',
    sampleRateHz: 16000,
    buildVersion: 'scripted-b1',
    stageLabel: 'scripted_stage',
    aecBackend: 'vpio_voiceChat',
    defaultLiveModel: 'soniox-direct',
    defaultAmbientDba: 34,
    turns: [
      {
        turnId: 'stereo-turn',
        subcorpus: 'fleurs',
        lang: 'en',
        side: 'near',
        asymmetryDb: -12,
        referenceText: 'stereo text',
        durationMs: 1000,
        sourceMode: 'stereo_wav',
        stereoWav: 'audio/stereo.wav',
        ttsReferenceWav: 'audio/tts.wav',
        ttsText: 'stereo tts',
      },
      {
        turnId: 'dual-turn',
        subcorpus: 'barge_in_double_talk',
        lang: 'th',
        partnerLang: 'en',
        side: 'far',
        asymmetryDb: -18,
        referenceText: 'dual text',
        durationMs: 500,
        sourceMode: 'dual_mono_wavs',
        nearWav: 'audio/near.wav',
        farWav: 'audio/far.wav',
        ttsText: 'dual tts',
        overlapOffsetMs: -250,
      },
      {
        turnId: 'mono-turn',
        subcorpus: 'erle_single_talk',
        lang: 'et',
        partnerLang: 'et',
        side: 'far',
        asymmetryDb: -18,
        referenceText: 'mono quiet',
        durationMs: 1000,
        sourceMode: 'mono_wav',
        monoWav: 'audio/mono.wav',
        ambientWav: 'audio/ambient.wav',
        ambientGainDb: -20,
        measurementRawWav: 'audio/measurement.wav',
        postVpioRawWav: 'audio/post_vpio.wav',
        isQuietRoomSingleTalk: true,
        adaptationWindowMs: 400,
        measureWindowMs: 600,
      },
    ],
  };
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const session = loadScriptedManifest(manifestPath);
  assert.equal(session.metadata.sourceKind, 'scripted_manifest');
  assert.equal(session.metadata.sessionId, 'scripted-session');
  assert.equal(session.metadata.buildVersion, 'scripted-b1');
  assert.equal(session.metadata.stageLabel, 'scripted_stage');
  assert.equal(session.metadata.aecBackend, 'vpio_voiceChat');
  assert.equal(session.metadata.defaultLiveModel, 'soniox-direct');
  assert.equal(session.metadata.sampleRateHz, 16000);
  assert.equal(session.turns.length, 3);

  const expectedStereo = Math.round(1000 + 2000 * dbToLinearGain(-12));
  const turn1 = session.turns[0];
  assert.ok(turn1);
  assert.equal(turn1.startMs, 0);
  assert.equal(turn1.endMs, 1000);
  assert.equal(turn1.ambientDba, 34);
  assert.equal(turn1.speakerId, 'near');
  assert.equal(turn1.pcm16.readInt16LE(0), expectedStereo);
  assert.equal(turn1.pcm16.readInt16LE(14), expectedStereo);
  assert.equal(turn1.ttsReferencePcm16?.length, 32000);
  assert.equal(turn1.ttsReferencePcm16?.readInt16LE(0), 500);

  const expectedDual = Math.round(100 + 1000 * dbToLinearGain(-18));
  const turn2 = session.turns[1];
  assert.ok(turn2);
  assert.equal(turn2.startMs, 1000);
  assert.equal(turn2.endMs, 1500);
  assert.equal(turn2.speakerId, 'far');
  assert.equal(turn2.ambientDba, 34);
  assert.equal(turn2.pcm16.readInt16LE(0), expectedDual);

  // mono_wav keeps raw capture level; ambient is mixed at ambientGainDb.
  const expectedMono = Math.round(300 + 100 * dbToLinearGain(-20));
  const turn3 = session.turns[2];
  assert.ok(turn3);
  assert.equal(turn3.startMs, 1500);
  assert.equal(turn3.endMs, 2500);
  assert.equal(turn3.ambientDba, 34);
  assert.equal(turn3.pcm16.readInt16LE(0), expectedMono);
  assert.equal(turn3.measurementRawPcm16?.readInt16LE(0), 700);
  assert.equal(turn3.postVpioRawPcm16?.readInt16LE(0), 70);
  assert.equal(turn3.isQuietRoomSingleTalk, true);

  assert.equal(session.ttsPlayouts.length, 3);
  const playout1 = session.ttsPlayouts[0];
  assert.ok(playout1);
  assert.equal(playout1.turnId, 'stereo-turn');
  assert.equal(playout1.ttsText, 'stereo tts');
  assert.equal(playout1.startedAtMs, 0);
  assert.equal(playout1.endedAtMs, 1000);
  const playout2 = session.ttsPlayouts[1];
  assert.ok(playout2);
  assert.equal(playout2.turnId, 'dual-turn');
  assert.equal(playout2.ttsText, 'dual tts');
  assert.equal(playout2.startedAtMs, 750);
  assert.equal(playout2.endedAtMs, 1250);
  const playout3 = session.ttsPlayouts[2];
  assert.ok(playout3);
  assert.equal(playout3.turnId, 'mono-turn');
  assert.equal(playout3.ttsText, 'mono quiet');
  assert.equal(playout3.startedAtMs, 1500);
  assert.equal(playout3.endedAtMs, 2500);
  assert.equal(playout3.isQuietRoomSingleTalk, true);
  assert.equal(playout3.adaptationWindowMs, 400);
  assert.equal(playout3.measureWindowMs, 600);
});

test('loadScriptedManifest rejects traversal, missing files, and clipping warnings are recorded', (t) => {
  const dir = makeTempDir('khuu-scripted-bad-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'clip.wav'),
    encodeStereoPcm16Wav(constPcm(4, 30000), constPcm(4, 30000))
  );
  const traversalPath = path.join(dir, 'traversal.json');
  fs.writeFileSync(
    traversalPath,
    JSON.stringify(
      baseManifest([
        baseTurn({ monoWav: '../outside.wav' }),
      ])
    )
  );
  assert.throws(() => loadScriptedManifest(traversalPath), /Invalid tabletop manifest/);

  const missingPath = path.join(dir, 'missing.json');
  fs.writeFileSync(
    missingPath,
    JSON.stringify(baseManifest([baseTurn({ monoWav: 'audio/missing.wav' })]))
  );
  assert.throws(() => loadScriptedManifest(missingPath), /Failed to read/);

  const clippingPath = path.join(dir, 'clipping.json');
  fs.writeFileSync(
    clippingPath,
    JSON.stringify(
      baseManifest([
        baseTurn({
          turnId: 'clip-turn',
          sourceMode: 'stereo_wav',
          stereoWav: 'clip.wav',
          monoWav: undefined,
          asymmetryDb: 0,
        }),
      ])
    )
  );
  const clippedSession = loadScriptedManifest(clippingPath);
  assert.equal(clippedSession.turns[0]?.pcm16.readInt16LE(0), 32767);
  assert.ok(
    clippedSession.warnings.some((warning) => /clipped 4 sample/.test(warning))
  );
});

test('ingestTabletopSource auto-detects Stage E folders and JSON manifests', (t) => {
  const dir = makeTempDir('khuu-ingest-detect-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'stage-e');
  fs.mkdirSync(folder);
  fs.writeFileSync(
    path.join(folder, 'processed.wav'),
    encodeMonoPcm16Wav(constPcm(320, 100))
  );
  writeTelemetry(folder, [
    {
      type: 'session_header',
      schemaVersion: 1,
      sessionId: 'detect-session',
      recordedAt: '2026-12-30T10:00:00.000Z',
      buildVersion: 'b1',
      stageLabel: 'stage_e',
      aecBackend: 'none',
      sampleRateHz: 16000,
      files: { processedWav: 'processed.wav' },
    },
    {
      type: 'turn_marker',
      turnId: 'detect-turn',
      subcorpus: 'fleurs',
      lang: 'en',
      side: 'near',
      asymmetryDb: 0,
      startMs: 0,
      endMs: 20,
      referenceText: 'hello',
    },
  ]);
  const folderSession = ingestTabletopSource(folder);
  assert.equal(folderSession.metadata.sourceKind, 'stage_e_folder');
  assert.equal(folderSession.metadata.sessionId, 'detect-session');

  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(
    path.join(dir, 'audio.wav'),
    encodeMonoPcm16Wav(constPcm(320, 50))
  );
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      baseManifest([
        baseTurn({ monoWav: 'audio.wav', durationMs: 20 }),
      ])
    )
  );
  const scriptedSession = ingestTabletopSource(manifestPath);
  assert.equal(scriptedSession.metadata.sourceKind, 'scripted_manifest');
  assert.equal(scriptedSession.turns[0]?.pcm16.readInt16LE(0), 50);

  const notJson = path.join(dir, 'manifest.txt');
  fs.writeFileSync(notJson, '{}');
  assert.throws(() => ingestTabletopSource(notJson), /Unsupported tabletop source/);
  assert.throws(
    () => ingestTabletopSource(path.join(dir, 'missing')),
    /not found/
  );
});

test('loadStageESessionFolder rejects a telemetry.jsonl symlink that escapes the session folder', (t) => {
  const parent = makeTempDir('khuu-stage-e-telemetry-symlink-');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dir = path.join(parent, 'session');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(constPcm(160, 100))
  );
  const outsideTelemetry = path.join(parent, 'outside-telemetry.jsonl');
  const header = {
    type: 'session_header',
    schemaVersion: 1,
    sessionId: 'symlink-session',
    recordedAt: '2026-12-30T10:00:00.000Z',
    buildVersion: 'b1',
    stageLabel: 'stage_e',
    aecBackend: 'none',
    sampleRateHz: 16000,
    files: { processedWav: 'processed.wav' },
  };
  fs.writeFileSync(outsideTelemetry, `${JSON.stringify(header)}\n`, 'utf8');
  fs.symlinkSync(outsideTelemetry, path.join(dir, 'telemetry.jsonl'));
  assert.throws(
    () => loadStageESessionFolder(dir),
    /outside|traversal|rejected/i
  );
});

test('loadStageESessionFolder clamps out-of-range turn endMs across slicing, duration, and frameTelemetry filtering', (t) => {
  const dir = makeTempDir('khuu-stage-e-clamp-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(constPcm(16000, 100))
  );
  writeTelemetry(dir, [
    {
      type: 'session_header',
      schemaVersion: 1,
      sessionId: 'clamp-session',
      recordedAt: '2026-12-30T10:00:00.000Z',
      buildVersion: 'b1',
      stageLabel: 'stage_e',
      aecBackend: 'none',
      sampleRateHz: 16000,
      files: { processedWav: 'processed.wav' },
    },
    {
      type: 'turn_marker',
      turnId: 'clamped-turn',
      subcorpus: 'fleurs',
      lang: 'en',
      side: 'near',
      asymmetryDb: 0,
      startMs: 500,
      endMs: 2000,
      referenceText: 'clamped',
    },
    {
      type: 'audio_frame',
      seq: 1,
      tsMs: 500,
      rms: 0.1,
      sileroProb: 0.25,
      levelerGainDb: -1,
      isPlaybackActive: false,
    },
    {
      type: 'audio_frame',
      seq: 2,
      tsMs: 520,
      rms: 0.2,
      sileroProb: 0.5,
      levelerGainDb: -2,
      isPlaybackActive: false,
    },
    {
      type: 'audio_frame',
      seq: 3,
      tsMs: 980,
      rms: 0.3,
      sileroProb: 0.75,
      levelerGainDb: -3,
      isPlaybackActive: false,
    },
    {
      type: 'audio_frame',
      seq: 4,
      tsMs: 1010,
      rms: 0.4,
      sileroProb: 0.9,
      levelerGainDb: 4,
      isPlaybackActive: true,
    },
  ]);

  const session = loadStageESessionFolder(dir);
  const turn = session.turns[0];
  assert.ok(turn);
  assert.equal(turn.startMs, 500);
  assert.equal(turn.endMs, 1000);
  assert.equal(turn.durationMs, 500);
  assert.equal(turn.pcm16.length, 16000);
  assert.equal(turn.frameTelemetry?.length, 25);
  assert.equal(turn.frameTelemetry?.[0]?.sileroSpeechProb, 0.25);
  assert.equal(turn.frameTelemetry?.[24]?.sileroSpeechProb, 0.75);
  assert.equal(turn.frameTelemetry?.[24]?.levelerGainDb, -3);
  assert.equal(
    turn.frameTelemetry?.some((entry) => entry.isPlaybackActive),
    false
  );
  assert.ok(
    session.warnings.some((warning) =>
      /clamped to available audio \(1000 ms\)/.test(warning)
    )
  );
});

test('loadScriptedManifest synthesizes signed overlapOffsetMs TTS playout timing without clamping distortion', (t) => {
  const dir = makeTempDir('khuu-scripted-overlap-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'mono.wav'),
    encodeMonoPcm16Wav(constPcm(1600, 100))
  );
  fs.writeFileSync(
    path.join(dir, 'tts.wav'),
    encodeMonoPcm16Wav(constPcm(16000, 200))
  );
  const turnBase = (turnId: string, overlapOffsetMs?: number) => ({
    turnId,
    subcorpus: 'barge_in_double_talk',
    lang: 'th',
    partnerLang: 'en',
    side: 'far',
    asymmetryDb: -12,
    referenceText: 'ใช่ค่ะ',
    durationMs: 100,
    sourceMode: 'mono_wav',
    monoWav: 'mono.wav',
    ttsReferenceWav: 'tts.wav',
    ttsText: 'ทดสอบเสียง',
    ...(overlapOffsetMs !== undefined ? { overlapOffsetMs } : {}),
  });
  const manifest = baseManifest([
    turnBase('neg-overlap', -250),
    turnBase('zero-overlap', 0),
    turnBase('positive-gap', 150),
    turnBase('default-timing'),
  ]);
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const session = loadScriptedManifest(manifestPath);
  assert.equal(session.turns.length, 4);
  assert.equal(session.ttsPlayouts.length, 4);
  const byTurnId = new Map(session.turns.map((turn) => [turn.turnId, turn]));
  const playoutByTurnId = new Map(
    session.ttsPlayouts.map((playout) => [playout.turnId, playout])
  );

  const negTurn = byTurnId.get('neg-overlap');
  const negPlayout = playoutByTurnId.get('neg-overlap');
  assert.ok(negTurn);
  assert.ok(negPlayout);
  assert.equal(negTurn.startMs, 750);
  assert.equal(negPlayout.startedAtMs, 0);
  assert.equal(negPlayout.endedAtMs, 1000);
  assert.equal(negPlayout.endedAtMs - negTurn.startMs, 250);
  assert.equal(negPlayout.startedAtMs - negTurn.startMs, -750);

  const zeroTurn = byTurnId.get('zero-overlap');
  const zeroPlayout = playoutByTurnId.get('zero-overlap');
  assert.ok(zeroTurn);
  assert.ok(zeroPlayout);
  assert.equal(zeroTurn.startMs, 1000);
  assert.equal(zeroPlayout.endedAtMs, zeroTurn.startMs);
  assert.equal(zeroPlayout.startedAtMs, zeroPlayout.endedAtMs - 1000);
  assert.equal(zeroPlayout.startedAtMs, 0);

  const positiveTurn = byTurnId.get('positive-gap');
  const positivePlayout = playoutByTurnId.get('positive-gap');
  assert.ok(positiveTurn);
  assert.ok(positivePlayout);
  assert.equal(positivePlayout.endedAtMs, positiveTurn.startMs - 150);
  assert.equal(positivePlayout.startedAtMs, positivePlayout.endedAtMs - 1000);
  assert.ok(positivePlayout.startedAtMs >= 0);
  assert.ok(positiveTurn.startMs >= 1000 + 150);

  const defaultTurn = byTurnId.get('default-timing');
  const defaultPlayout = playoutByTurnId.get('default-timing');
  assert.ok(defaultTurn);
  assert.ok(defaultPlayout);
  assert.equal(defaultPlayout.startedAtMs, defaultTurn.startMs);
  assert.equal(defaultPlayout.endedAtMs, defaultTurn.startMs + 1000);
  assert.ok(
    session.ttsPlayouts.every((playout) => playout.startedAtMs >= 0)
  );
  assert.ok(
    session.warnings.some((warning) =>
      /overlapOffsetMs -250 keeps ttsStartedAtMs >= 0/.test(warning)
    )
  );
});

test('loadScriptedManifest reconciles explicit durationMs by padding silence or truncating mixed PCM', (t) => {
  const dir = makeTempDir('khuu-scripted-duration-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'short.wav'),
    encodeMonoPcm16Wav(constPcm(320, 1000))
  );
  fs.writeFileSync(
    path.join(dir, 'long.wav'),
    encodeMonoPcm16Wav(constPcm(3200, 1000))
  );
  const manifest = baseManifest([
    baseTurn({
      turnId: 'pad-turn',
      monoWav: 'short.wav',
      durationMs: 100,
    }),
    baseTurn({
      turnId: 'truncate-turn',
      monoWav: 'long.wav',
      durationMs: 50,
    }),
    baseTurn({
      turnId: 'small-diff-turn',
      monoWav: 'short.wav',
      durationMs: 25,
    }),
  ]);
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const session = loadScriptedManifest(manifestPath);
  const padTurn = session.turns[0];
  const truncateTurn = session.turns[1];
  const smallDiffTurn = session.turns[2];
  assert.ok(padTurn);
  assert.ok(truncateTurn);
  assert.ok(smallDiffTurn);

  assert.equal(padTurn.durationMs, 100);
  assert.equal(padTurn.endMs, 100);
  assert.equal(
    padTurn.pcm16.byteLength,
    Math.round((100 * 16000) / 1000) * 2
  );
  assert.equal(padTurn.pcm16.readInt16LE(0), 1000);
  assert.equal(padTurn.pcm16.readInt16LE(319 * 2), 1000);
  assert.equal(padTurn.pcm16.readInt16LE(320 * 2), 0);

  assert.equal(truncateTurn.startMs, 100);
  assert.equal(truncateTurn.durationMs, 50);
  assert.equal(truncateTurn.endMs, 150);
  assert.equal(
    truncateTurn.pcm16.byteLength,
    Math.round((50 * 16000) / 1000) * 2
  );
  assert.equal(truncateTurn.pcm16.readInt16LE(799 * 2), 1000);

  // Sub-frame mismatch still reconciles exact sample count without a >20 ms warning.
  assert.equal(smallDiffTurn.startMs, 150);
  assert.equal(smallDiffTurn.durationMs, 25);
  assert.equal(smallDiffTurn.endMs, 175);
  assert.equal(
    smallDiffTurn.pcm16.byteLength,
    Math.round((25 * 16000) / 1000) * 2
  );

  assert.ok(
    session.warnings.some(
      (warning) =>
        /pad-turn/.test(warning) &&
        /explicit durationMs 100/.test(warning) &&
        /padded with silence/.test(warning)
    )
  );
  assert.ok(
    session.warnings.some(
      (warning) =>
        /truncate-turn/.test(warning) &&
        /explicit durationMs 50/.test(warning) &&
        /truncated/.test(warning)
    )
  );
  assert.equal(
    session.warnings.some((warning) => /small-diff-turn/.test(warning)),
    false
  );
});

test('loadStageESessionFolder and ingestTabletopSource merge the golden Stage E sample turns', () => {
  const session = loadStageESessionFolder(STAGE_E_SAMPLE_DIR, {
    turnsPath: STAGE_E_SAMPLE_TURNS,
  });
  assert.equal(session.metadata.sourceKind, 'stage_e_folder');
  assert.equal(session.metadata.sessionId, 'stage-e-sample-001');
  assert.equal(session.metadata.recordedAt, '2026-12-30T10:00:00.000Z');
  assert.equal(session.metadata.buildVersion, '1.9.134-stage-e');
  assert.equal(session.metadata.stageLabel, 'Stage E Benchmark');
  assert.equal(session.metadata.aecBackend, 'vpio_videoChat');
  assert.equal(session.metadata.deviceModel, 'iPhone17,1');
  assert.equal(session.metadata.iosVersion, '26.2');
  assert.equal(session.metadata.captureProfile, 'voiceChat');
  assert.equal(session.metadata.sampleRateHz, 16000);
  assert.equal(session.metadata.dspDelayMs, 12.5);
  assert.equal(session.warnings.length, 0);
  assert.equal(session.sessionProcessedPcm16?.length, 32000);
  assert.equal(session.sessionPostVpioRawPcm16?.length, 32000);
  assert.equal(session.sessionAudioFrames?.length, 50);
  assert.ok(
    session.sessionAudioFrames?.some((frame) => frame.isPlaybackActive)
  );
  assert.ok(
    session.sessionAudioFrames?.some(
      (frame) =>
        !frame.isPlaybackActive &&
        !frame.isImpulseClamped &&
        (frame.sileroProb ?? 0) > 0.5
    )
  );
  assert.ok(
    session.sessionAudioFrames?.some((frame) => frame.isImpulseClamped)
  );
  assert.equal(session.ttsPlayouts.length, 1);
  assert.equal(session.ttsPlayouts[0]?.turnId, 'turn-near-en');
  assert.equal(session.ttsPlayouts[0]?.ttsText, 'สวัสดีจากผู้พูดฝั่งใกล้');
  assert.equal(session.ttsPlayouts[0]?.startedAtMs, 0);
  assert.equal(session.ttsPlayouts[0]?.endedAtMs, 400);
  assert.equal(session.ttsPlayouts[0]?.isQuietRoomSingleTalk, false);
  assert.equal(session.ttsPlayouts[0]?.adaptationWindowMs, 120);
  assert.equal(session.ttsPlayouts[0]?.measureWindowMs, 280);
  assert.deepEqual(session.ttsPlayouts[0]?.phantomSttTokens, ['ครับ']);
  assert.equal(session.bargeInDucks.length, 1);
  assert.equal(session.bargeInDucks[0]?.turnId, 'turn-far-th');
  assert.equal(session.bargeInDucks[0]?.speechOnsetMs, 520);
  assert.equal(session.bargeInDucks[0]?.duckAppliedMs, 550);
  assert.equal(session.bargeInDucks[0]?.latencyMs, 30);
  assert.equal(session.bargeInDucks[0]?.tier, 'A');
  assert.equal(session.echoShieldEvents.length, 1);
  assert.equal(session.echoShieldEvents[0]?.tsMs, 720);
  assert.equal(session.echoShieldEvents[0]?.turnId, 'turn-far-th');
  assert.equal(
    session.echoShieldEvents[0]?.halfDuplexFallbackEngaged,
    false
  );
  assert.equal(
    session.echoShieldEvents[0]?.reason,
    'echo_residual_below_threshold'
  );
  assert.equal(session.systemSamples.length, 2);
  assert.equal(session.systemSamples[0]?.tsMs, 0);
  assert.equal(session.systemSamples[0]?.cpuPct, 12.5);
  assert.equal(session.systemSamples[0]?.thermalState, 'nominal');
  assert.equal(session.systemSamples[1]?.tsMs, 500);
  assert.equal(session.systemSamples[1]?.cpuPct, 18.75);
  assert.equal(session.systemSamples[1]?.thermalState, 'fair');

  assert.equal(session.turns.length, 2);
  const nearTurn = session.turns[0];
  assert.ok(nearTurn);
  assert.equal(nearTurn.turnId, 'turn-near-en');
  assert.equal(nearTurn.subcorpus, 'fleurs');
  assert.equal(nearTurn.lang, 'en');
  assert.equal(nearTurn.partnerLang, 'en');
  assert.equal(nearTurn.side, 'near');
  assert.equal(nearTurn.asymmetryDb, 0);
  assert.equal(nearTurn.ambientDba, 32);
  assert.equal(nearTurn.startMs, 0);
  assert.equal(nearTurn.endMs, 500);
  assert.equal(nearTurn.durationMs, 500);
  assert.equal(
    nearTurn.referenceText,
    'The quick brown fox jumps over the lazy dog.'
  );
  assert.equal(
    nearTurn.recordedHypothesisText,
    'The quick brown fox jumps over the lazy dog.'
  );
  assert.equal(nearTurn.speakerId, 'near');
  assert.equal(nearTurn.recordedSttLatencyMs, 120);
  assert.equal(nearTurn.recordedE2eLatencyMs, 320);
  assert.equal(nearTurn.pcm16.length, 16000);
  assert.equal(nearTurn.postVpioRawPcm16?.length, 16000);
  assert.equal(nearTurn.ttsText, 'สวัสดีจากผู้พูดฝั่งใกล้');
  assert.equal(nearTurn.isQuietRoomSingleTalk, false);
  assert.equal(nearTurn.adaptationWindowMs, 120);
  assert.equal(nearTurn.measureWindowMs, 280);
  assert.equal(nearTurn.frameTelemetry?.length, 25);
  assert.equal(nearTurn.frameTelemetry?.[0]?.isPlaybackActive, true);
  assert.equal(nearTurn.frameTelemetry?.[0]?.sileroSpeechProb, 0.05);
  assert.equal(nearTurn.frameTelemetry?.[0]?.levelerGainDb, -1.5);
  assert.equal(nearTurn.frameTelemetry?.[0]?.isVpioConverged, true);

  const farTurn = session.turns[1];
  assert.ok(farTurn);
  assert.equal(farTurn.turnId, 'turn-far-th');
  assert.equal(farTurn.subcorpus, 'thai_stress');
  assert.equal(farTurn.lang, 'th');
  assert.equal(farTurn.partnerLang, 'en');
  assert.equal(farTurn.side, 'far');
  assert.equal(farTurn.asymmetryDb, -12);
  assert.equal(farTurn.ambientDba, 60);
  assert.equal(farTurn.startMs, 500);
  assert.equal(farTurn.endMs, 1000);
  assert.equal(farTurn.durationMs, 500);
  assert.equal(farTurn.referenceText, 'ขอบคุณครับ');
  assert.equal(farTurn.recordedHypothesisText, 'ขอบคุณครับ');
  assert.equal(farTurn.speakerId, 'far');
  assert.deepEqual(farTurn.phoneticMeta, {
    expectedThaiFinalParticles: ['ครับ'],
  });
  assert.equal(farTurn.pcm16.length, 16000);
  assert.equal(farTurn.postVpioRawPcm16?.length, 16000);
  assert.equal(farTurn.frameTelemetry?.length, 25);
  assert.equal(farTurn.frameTelemetry?.[0]?.isPlaybackActive, false);
  assert.equal(farTurn.frameTelemetry?.[0]?.sileroSpeechProb, 0.85);
  assert.equal(farTurn.frameTelemetry?.[20]?.isImpulseClamped, true);
  assert.equal(farTurn.frameTelemetry?.[20]?.levelerGainDb, -8);
  assert.equal(farTurn.frameTelemetry?.[21]?.isImpulseClamped, true);
  assert.equal(farTurn.frameTelemetry?.[24]?.sileroSpeechProb, 0.06);

  const viaSource = ingestTabletopSource(STAGE_E_SAMPLE_DIR, {
    turnsPath: STAGE_E_SAMPLE_TURNS,
    turnsOffsetMs: 0,
  });
  assert.equal(viaSource.turns.length, 2);
  assert.equal(viaSource.metadata.sessionId, 'stage-e-sample-001');

  const folderRelativeTurns = loadStageESessionFolder(STAGE_E_SAMPLE_DIR, {
    turnsPath: 'turns.jsonl',
  });
  assert.equal(folderRelativeTurns.turns.length, 2);
});

test('loadStageESessionFolder throws when telemetry has zero turn_markers and --turns is omitted', () => {
  assert.throws(
    () => loadStageESessionFolder(STAGE_E_SAMPLE_DIR),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes('--turns <rig-script.jsonl>')
  );
  assert.throws(
    () => ingestTabletopSource(STAGE_E_SAMPLE_DIR),
    /--turns <rig-script\.jsonl>/
  );
});

test('loadStageESessionFolder merges --turns markers with telemetry markers and applies turnsOffsetMs', (t) => {
  const dir = makeTempDir('khuu-stage-e-turns-offset-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(constPcm(32000, 1000))
  );
  writeTelemetry(dir, [
    {
      type: 'session_header',
      schemaVersion: 1,
      sessionId: 'turns-offset-session',
      recordedAt: '2026-12-30T10:00:00.000Z',
      buildVersion: 'b1',
      stageLabel: 'stage_e',
      aecBackend: 'none',
      sampleRateHz: 16000,
      files: { processedWav: 'processed.wav' },
    },
    {
      type: 'turn_marker',
      turnId: 'from-telemetry',
      subcorpus: 'fleurs',
      lang: 'en',
      side: 'near',
      asymmetryDb: 0,
      startMs: 0,
      endMs: 400,
      referenceText: 'telemetry turn',
    },
  ]);
  const turnsPath = path.join(dir, 'turns.jsonl');
  fs.writeFileSync(
    turnsPath,
    `${JSON.stringify({
      type: 'turn_marker',
      turnId: 'from-rig',
      subcorpus: 'fleurs',
      lang: 'th',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: -12,
      startMs: 100,
      endMs: 500,
      referenceText: 'ข้อความจากริก',
    })}\n`,
    'utf8'
  );

  const session = loadStageESessionFolder(dir, {
    turnsPath,
    turnsOffsetMs: 300,
  });
  assert.equal(session.turns.length, 2);
  assert.equal(session.turns[0]?.turnId, 'from-telemetry');
  assert.equal(session.turns[0]?.startMs, 0);
  assert.equal(session.turns[0]?.endMs, 400);
  const rigTurn = session.turns[1];
  assert.ok(rigTurn);
  assert.equal(rigTurn.turnId, 'from-rig');
  assert.equal(rigTurn.startMs, 400);
  assert.equal(rigTurn.endMs, 800);
  assert.equal(rigTurn.durationMs, 400);
  assert.equal(rigTurn.pcm16.length, 12800);
  assert.equal(rigTurn.speakerId, 'far');

  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath, turnsOffsetMs: -200 }),
    /startMs -100 must be >= 0 after applying turnsOffsetMs -200/
  );
  assert.throws(
    () =>
      loadStageESessionFolder(dir, {
        turnsPath: path.join(dir, 'missing-turns.jsonl'),
      }),
    /Turns file not found/
  );
});

test('loadStageESessionFolder rejects duplicate turnIds and invalid turns.jsonl lines', (t) => {
  const dir = makeTempDir('khuu-stage-e-turns-invalid-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(constPcm(32000, 1000))
  );
  const header = {
    type: 'session_header',
    schemaVersion: 1,
    sessionId: 'turns-invalid-session',
    recordedAt: '2026-12-30T10:00:00.000Z',
    buildVersion: 'b1',
    stageLabel: 'stage_e',
    aecBackend: 'none',
    sampleRateHz: 16000,
    files: { processedWav: 'processed.wav' },
  };
  const marker = (overrides: Record<string, unknown> = {}) => ({
    type: 'turn_marker',
    turnId: 'rig-turn',
    subcorpus: 'fleurs',
    lang: 'en',
    side: 'near',
    asymmetryDb: 0,
    startMs: 0,
    endMs: 400,
    referenceText: 'hello',
    ...overrides,
  });
  const turnsPath = path.join(dir, 'turns.jsonl');
  const writeTurns = (lines: readonly string[]): void => {
    fs.writeFileSync(turnsPath, `${lines.join('\n')}\n`, 'utf8');
  };

  writeTelemetry(dir, [header]);
  writeTurns([
    JSON.stringify(marker()),
    JSON.stringify(marker({ endMs: 800 })),
  ]);
  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath }),
    /duplicate turn_marker turnId "rig-turn"/
  );

  writeTelemetry(dir, [header, marker({ turnId: 'shared-turn' })]);
  writeTurns([JSON.stringify(marker({ turnId: 'shared-turn' }))]);
  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath }),
    /Duplicate turn_marker turnId "shared-turn"/
  );

  writeTelemetry(dir, [header]);
  writeTurns(['{not-json}']);
  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath }),
    /turns\.jsonl line 1: invalid JSON/
  );

  writeTurns([
    JSON.stringify({ type: 'audio_frame', seq: 1, tsMs: 0, rms: 0.1 }),
  ]);
  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath }),
    /turns\.jsonl line 1: turn_marker event type must be "turn_marker"/
  );

  writeTurns([
    JSON.stringify(marker({ referenceText: undefined })),
  ]);
  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath }),
    /turns\.jsonl line 1: turn_marker referenceText must be a string/
  );

  writeTurns([JSON.stringify(marker({ startMs: 500, endMs: 400 }))]);
  assert.throws(
    () => loadStageESessionFolder(dir, { turnsPath }),
    /turns\.jsonl line 1: turn_marker endMs must be > startMs/
  );

  // Blank lines in turns.jsonl are ignored.
  writeTurns(['', JSON.stringify(marker())]);
  const okSession = loadStageESessionFolder(dir, { turnsPath });
  assert.equal(okSession.turns.length, 1);
  assert.equal(okSession.turns[0]?.turnId, 'rig-turn');
});
