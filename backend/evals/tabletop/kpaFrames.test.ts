import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KPA1_MAGIC,
  KPA2_MAGIC,
  KPA2_FLAG_IMPULSE_CLAMPED,
  KPA2_FLAG_PLAYBACK_ACTIVE,
  KPA2_FLAG_VPIO_CONVERGED,
  KPA_FRAME_BYTES_16K,
  KPA_FRAME_SAMPLES_16K,
  KPA_FRAME_TYPE_PCM16LE,
  KPA_HEADER_BYTES,
  decodeKpaFrame,
  encodeKpa1Frame,
  encodeKpa2Frame,
  slicePcm16IntoFrames,
} from './kpaFrames.ts';
import { parseLiveBinaryAudioFrame } from '../../server/httpSecurity.ts';

function patternPcm(bytes: number, seed = 1): Buffer {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) {
    buf[i] = (i * 31 + seed) % 256;
  }
  return buf;
}

test('KPA framing constants match the frozen contract and httpSecurity KPA1 layout', () => {
  assert.equal(KPA1_MAGIC, 'KPA1');
  assert.equal(KPA2_MAGIC, 'KPA2');
  assert.equal(KPA_HEADER_BYTES, 20);
  assert.equal(KPA_FRAME_TYPE_PCM16LE, 1);
  assert.equal(KPA_FRAME_SAMPLES_16K, 320);
  assert.equal(KPA_FRAME_BYTES_16K, 640);
  assert.equal(KPA2_FLAG_PLAYBACK_ACTIVE, 0x01);
  assert.equal(KPA2_FLAG_VPIO_CONVERGED, 0x02);
  assert.equal(KPA2_FLAG_IMPULSE_CLAMPED, 0x04);
});

test('encodeKpa1Frame matches the production 20-byte LE header, round-trips, and is accepted by parseLiveBinaryAudioFrame', () => {
  const pcm = patternPcm(KPA_FRAME_BYTES_16K);
  const frame = encodeKpa1Frame({
    pcm,
    sampleRate: 16000,
    sequence: 0x01020304,
  });
  assert.equal(frame.length, KPA_HEADER_BYTES + pcm.length);
  assert.equal(frame.toString('ascii', 0, 4), 'KPA1');
  assert.equal(frame[4], 1);
  assert.equal(frame[5], 1);
  assert.equal(frame.readUInt16LE(6), 0);
  assert.equal(frame.readUInt32LE(8), 16000);
  assert.equal(frame.readUInt32LE(12), 0x01020304);
  assert.equal(frame.readUInt32LE(16), pcm.length);
  assert.deepEqual(frame.subarray(20), pcm);

  const decoded = decodeKpaFrame(frame);
  assert.equal(decoded.ok, true);
  if (!decoded.ok) return;
  assert.equal(decoded.frame.protocol, 'kpa1');
  assert.equal(decoded.frame.version, 1);
  assert.equal(decoded.frame.sampleRate, 16000);
  assert.equal(decoded.frame.sequence, 0x01020304);
  assert.equal(decoded.frame.payloadBytes, pcm.length);
  assert.deepEqual(decoded.frame.pcm, pcm);
  assert.equal(decoded.frame.telemetry, undefined);

  const prodParsed = parseLiveBinaryAudioFrame(frame);
  assert.equal(prodParsed.ok, true);
  if (!prodParsed.ok) return;
  assert.equal(prodParsed.sampleRate, 16000);
  assert.equal(prodParsed.sequence, 0x01020304);
  assert.equal(prodParsed.payloadBytes, pcm.length);
  assert.equal(prodParsed.totalBytes, frame.length);
  assert.deepEqual(prodParsed.pcm, pcm);

  const pcm8k = patternPcm(320, 7);
  const frame8k = encodeKpa1Frame({
    pcm: pcm8k,
    sampleRate: 8000,
    sequence: 42,
  });
  assert.equal(frame8k.readUInt32LE(8), 8000);
  const prodParsed8k = parseLiveBinaryAudioFrame(frame8k);
  assert.equal(prodParsed8k.ok, true);
  if (prodParsed8k.ok) {
    assert.equal(prodParsed8k.sampleRate, 8000);
    assert.equal(prodParsed8k.sequence, 42);
    assert.deepEqual(prodParsed8k.pcm, pcm8k);
  }
  const decoded8k = decodeKpaFrame(frame8k);
  assert.equal(decoded8k.ok, true);
  if (decoded8k.ok) assert.equal(decoded8k.frame.sampleRate, 8000);
});

test('encodeKpa1Frame rejects invalid pcm payloads and sequences', () => {
  assert.throws(
    () =>
      encodeKpa1Frame({
        pcm: Buffer.alloc(0),
        sampleRate: 16000,
        sequence: 1,
      }),
    /non-empty|empty/
  );
  assert.throws(
    () =>
      encodeKpa1Frame({
        pcm: Buffer.alloc(3),
        sampleRate: 16000,
        sequence: 1,
      }),
    /even/
  );
  assert.throws(
    () =>
      encodeKpa1Frame({
        pcm: Buffer.alloc(2),
        sampleRate: 16000,
        sequence: -1,
      }),
    /sequence/
  );
  assert.throws(
    () =>
      encodeKpa1Frame({
        pcm: Buffer.alloc(2),
        sampleRate: 16000,
        sequence: 0x100000000,
      }),
    /sequence/
  );
});

test('decodeKpaFrame rejects corrupted KPA1 frames for every header/payload guard', () => {
  const valid = encodeKpa1Frame({
    pcm: patternPcm(640),
    sampleRate: 16000,
    sequence: 7,
  });
  assert.equal(decodeKpaFrame(Buffer.alloc(0)).ok, false);
  assert.equal(decodeKpaFrame(valid.subarray(0, 19)).ok, false);

  const badMagic = Buffer.from(valid);
  badMagic.write('NOPE', 0, 'ascii');
  assert.deepEqual(decodeKpaFrame(badMagic), {
    ok: false,
    reason: 'invalid_magic',
  });

  const badVersion = Buffer.from(valid);
  badVersion[4] = 2;
  assert.deepEqual(decodeKpaFrame(badVersion), {
    ok: false,
    reason: 'unsupported_version',
  });

  const badType = Buffer.from(valid);
  badType[5] = 2;
  assert.deepEqual(decodeKpaFrame(badType), {
    ok: false,
    reason: 'unsupported_type',
  });

  const badFlags = Buffer.from(valid);
  badFlags.writeUInt16LE(1, 6);
  assert.deepEqual(decodeKpaFrame(badFlags), {
    ok: false,
    reason: 'unsupported_flags',
  });

  const badRate = Buffer.from(valid);
  badRate.writeUInt32LE(44100, 8);
  assert.deepEqual(decodeKpaFrame(badRate), {
    ok: false,
    reason: 'unsupported_sample_rate',
  });

  const zeroPayload = Buffer.from(valid);
  zeroPayload.writeUInt32LE(0, 16);
  assert.deepEqual(decodeKpaFrame(zeroPayload), {
    ok: false,
    reason: 'invalid_payload_length',
  });

  const oddPayload = Buffer.from(valid);
  oddPayload.writeUInt32LE(639, 16);
  assert.deepEqual(decodeKpaFrame(oddPayload), {
    ok: false,
    reason: 'odd_pcm16_length',
  });

  const oversizedPayload = Buffer.from(valid);
  oversizedPayload.writeUInt32LE(300_000, 16);
  assert.deepEqual(decodeKpaFrame(oversizedPayload), {
    ok: false,
    reason: 'oversized_payload',
  });

  const mismatchedPayload = Buffer.from(valid);
  mismatchedPayload.writeUInt32LE(638, 16);
  assert.deepEqual(decodeKpaFrame(mismatchedPayload), {
    ok: false,
    reason: 'payload_length_mismatch',
  });
});

test('encodeKpa2Frame keeps shared offsets 8..19, packs telemetry, and round-trips quantized values', () => {
  const pcm = patternPcm(KPA_FRAME_BYTES_16K, 5);
  const kpa1 = encodeKpa1Frame({ pcm, sampleRate: 16000, sequence: 99 });
  const frame = encodeKpa2Frame({
    pcm,
    sampleRate: 16000,
    sequence: 99,
    telemetry: {
      sileroSpeechProb: 0.5,
      levelerGainDb: 3.3,
      isPlaybackActive: true,
      isVpioConverged: true,
      isImpulseClamped: false,
    },
  });
  assert.equal(frame.length, 660);
  assert.equal(frame.toString('ascii', 0, 4), 'KPA2');
  assert.equal(frame[4], 2);
  assert.equal(frame[5], (KPA_FRAME_TYPE_PCM16LE << 4) | 0x03);
  assert.equal(frame[5] & 0x0f, 0x03);
  assert.equal(frame[6], 128);
  assert.equal(frame.readInt8(7), 13);
  // Offsets 8..19 stay byte-identical to KPA1.
  assert.deepEqual(frame.subarray(8, 20), kpa1.subarray(8, 20));
  assert.deepEqual(frame.subarray(20), pcm);

  const decoded = decodeKpaFrame(frame);
  assert.equal(decoded.ok, true);
  if (!decoded.ok) return;
  assert.equal(decoded.frame.protocol, 'kpa2');
  assert.equal(decoded.frame.version, 2);
  assert.equal(decoded.frame.sampleRate, 16000);
  assert.equal(decoded.frame.sequence, 99);
  assert.equal(decoded.frame.payloadBytes, 640);
  assert.deepEqual(decoded.frame.pcm, pcm);
  assert.ok(decoded.frame.telemetry);
  if (!decoded.frame.telemetry) return;
  assert.ok(
    Math.abs(decoded.frame.telemetry.sileroSpeechProb - 128 / 255) < 1e-12
  );
  assert.equal(decoded.frame.telemetry.levelerGainDb, 3.25);
  assert.equal(decoded.frame.telemetry.isPlaybackActive, true);
  assert.equal(decoded.frame.telemetry.isVpioConverged, true);
  assert.equal(decoded.frame.telemetry.isImpulseClamped, false);

  // Clamping and flag mapping.
  const clamped = encodeKpa2Frame({
    pcm,
    sampleRate: 8000,
    sequence: 5,
    telemetry: {
      sileroSpeechProb: 2,
      levelerGainDb: -100,
      isPlaybackActive: false,
      isVpioConverged: false,
      isImpulseClamped: true,
    },
  });
  assert.equal(clamped[5], (KPA_FRAME_TYPE_PCM16LE << 4) | 0x04);
  assert.equal(clamped[6], 255);
  assert.equal(clamped.readInt8(7), -128);
  const decodedClamped = decodeKpaFrame(clamped);
  assert.equal(decodedClamped.ok, true);
  if (decodedClamped.ok && decodedClamped.frame.telemetry) {
    assert.equal(decodedClamped.frame.telemetry.sileroSpeechProb, 1);
    assert.equal(decodedClamped.frame.telemetry.levelerGainDb, -32);
    assert.equal(decodedClamped.frame.telemetry.isPlaybackActive, false);
    assert.equal(decodedClamped.frame.telemetry.isVpioConverged, false);
    assert.equal(decodedClamped.frame.telemetry.isImpulseClamped, true);
    assert.equal(decodedClamped.frame.sampleRate, 8000);
  }

  const clampedHigh = encodeKpa2Frame({
    pcm,
    sampleRate: 16000,
    sequence: 6,
    telemetry: {
      sileroSpeechProb: -1,
      levelerGainDb: 100,
      isPlaybackActive: true,
      isVpioConverged: false,
      isImpulseClamped: false,
    },
  });
  assert.equal(clampedHigh[5], (KPA_FRAME_TYPE_PCM16LE << 4) | 0x01);
  assert.equal(clampedHigh[6], 0);
  assert.equal(clampedHigh.readInt8(7), 127);
  const decodedHigh = decodeKpaFrame(clampedHigh);
  assert.equal(decodedHigh.ok, true);
  if (decodedHigh.ok && decodedHigh.frame.telemetry) {
    assert.equal(decodedHigh.frame.telemetry.sileroSpeechProb, 0);
    assert.equal(decodedHigh.frame.telemetry.levelerGainDb, 31.75);
    assert.equal(decodedHigh.frame.telemetry.isPlaybackActive, true);
    assert.equal(decodedHigh.frame.telemetry.isImpulseClamped, false);
  }
});

test('encodeKpa2Frame clamps +/-Infinity to min/max and NaN to zero for speechProb and levelerGainDb', () => {
  const pcm = patternPcm(KPA_FRAME_BYTES_16K, 11);
  const cases: Array<{
    label: string;
    sileroSpeechProb: number;
    levelerGainDb: number;
    expectedProbByte: number;
    expectedGainQuarterDb: number;
  }> = [
    {
      label: 'positive infinity',
      sileroSpeechProb: Infinity,
      levelerGainDb: Infinity,
      expectedProbByte: 255,
      expectedGainQuarterDb: 127,
    },
    {
      label: 'negative infinity',
      sileroSpeechProb: -Infinity,
      levelerGainDb: -Infinity,
      expectedProbByte: 0,
      expectedGainQuarterDb: -128,
    },
    {
      label: 'NaN',
      sileroSpeechProb: Number.NaN,
      levelerGainDb: Number.NaN,
      expectedProbByte: 0,
      expectedGainQuarterDb: 0,
    },
  ];
  for (const testCase of cases) {
    const frame = encodeKpa2Frame({
      pcm,
      sampleRate: 16000,
      sequence: 12,
      telemetry: {
        sileroSpeechProb: testCase.sileroSpeechProb,
        levelerGainDb: testCase.levelerGainDb,
        isPlaybackActive: false,
        isVpioConverged: false,
        isImpulseClamped: false,
      },
    });
    assert.equal(frame[6], testCase.expectedProbByte, testCase.label);
    assert.equal(
      frame.readInt8(7),
      testCase.expectedGainQuarterDb,
      testCase.label
    );
    const decoded = decodeKpaFrame(frame);
    assert.equal(decoded.ok, true, testCase.label);
    if (!decoded.ok || !decoded.frame.telemetry) continue;
    assert.equal(
      decoded.frame.telemetry.sileroSpeechProb,
      testCase.expectedProbByte / 255,
      testCase.label
    );
    assert.equal(
      decoded.frame.telemetry.levelerGainDb,
      testCase.expectedGainQuarterDb / 4,
      testCase.label
    );
  }
});

test('decodeKpaFrame rejects invalid KPA2 magic/version/type/flags/rate/payload combinations', () => {
  const valid = encodeKpa2Frame({
    pcm: patternPcm(640),
    sampleRate: 16000,
    sequence: 1,
    telemetry: {
      sileroSpeechProb: 0.3,
      levelerGainDb: 1,
      isPlaybackActive: true,
      isVpioConverged: false,
      isImpulseClamped: false,
    },
  });

  const wrongVersion = Buffer.from(valid);
  wrongVersion[4] = 1;
  assert.equal(decodeKpaFrame(wrongVersion).ok, false);
  const wrongVersionResult = decodeKpaFrame(wrongVersion);
  assert.equal(
    !wrongVersionResult.ok ? wrongVersionResult.reason : '',
    'unsupported_version'
  );

  const wrongType = Buffer.from(valid);
  wrongType[5] = 0x07;
  assert.equal(decodeKpaFrame(wrongType).ok, false);
  const wrongTypeResult = decodeKpaFrame(wrongType);
  assert.equal(
    !wrongTypeResult.ok ? wrongTypeResult.reason : '',
    'unsupported_type'
  );

  const reservedFlag = Buffer.from(valid);
  reservedFlag[5] = (reservedFlag[5] ?? 0) | 0x08;
  assert.equal(decodeKpaFrame(reservedFlag).ok, false);
  const reservedFlagResult = decodeKpaFrame(reservedFlag);
  assert.equal(
    !reservedFlagResult.ok ? reservedFlagResult.reason : '',
    'unsupported_flags'
  );

  const wrongRate = Buffer.from(valid);
  wrongRate.writeUInt32LE(44100, 8);
  const wrongRateResult = decodeKpaFrame(wrongRate);
  assert.equal(!wrongRateResult.ok && wrongRateResult.reason, 'unsupported_sample_rate');

  const oddPayload = Buffer.from(valid);
  oddPayload.writeUInt32LE(639, 16);
  const oddResult = decodeKpaFrame(oddPayload);
  assert.equal(!oddResult.ok && oddResult.reason, 'odd_pcm16_length');

  const mismatchPayload = Buffer.from(valid);
  mismatchPayload.writeUInt32LE(638, 16);
  const mismatchResult = decodeKpaFrame(mismatchPayload);
  assert.equal(!mismatchResult.ok && mismatchResult.reason, 'payload_length_mismatch');

  // KPA1 magic with KPA2 version is rejected rather than misparsed.
  const mixedMagic = Buffer.from(valid);
  mixedMagic.write('KPA1', 0, 'ascii');
  const mixedResult = decodeKpaFrame(mixedMagic);
  assert.equal(!mixedResult.ok && mixedResult.reason, 'unsupported_version');
});

test('KPA2 cross-language golden byte vector matches Swift/TS encode and decode with telemetry', () => {
  const pcm = Buffer.from([0x01, 0x02, 0xfe, 0xff]);
  const telemetry = {
    sileroSpeechProb: 0.75,
    levelerGainDb: 9.25,
    isPlaybackActive: true,
    isVpioConverged: true,
    isImpulseClamped: false,
  };
  const goldenHex = '4b5041320213bf25803e00002a000000040000000102feff';
  const encoded = encodeKpa2Frame({
    pcm,
    sampleRate: 16000,
    sequence: 42,
    telemetry,
  });
  assert.equal(encoded.length, 24);
  assert.equal(encoded.toString('hex'), goldenHex);
  assert.equal(encoded[5], 0x13);

  const golden = Buffer.from(goldenHex, 'hex');
  for (const input of [encoded, golden]) {
    const decoded = decodeKpaFrame(input);
    assert.equal(decoded.ok, true);
    if (!decoded.ok) continue;
    assert.equal(decoded.frame.protocol, 'kpa2');
    assert.equal(decoded.frame.version, 2);
    assert.equal(decoded.frame.sampleRate, 16000);
    assert.equal(decoded.frame.sequence, 42);
    assert.equal(decoded.frame.payloadBytes, 4);
    assert.deepEqual(decoded.frame.pcm, pcm);
    assert.deepEqual(decoded.frame.telemetry, {
      sileroSpeechProb: 191 / 255,
      levelerGainDb: 9.25,
      isPlaybackActive: true,
      isVpioConverged: true,
      isImpulseClamped: false,
    });

    const prodParsed = parseLiveBinaryAudioFrame(input);
    assert.equal(prodParsed.ok, true);
    if (!prodParsed.ok) continue;
    assert.equal(prodParsed.version, 2);
    assert.equal(prodParsed.sequence, 42);
    assert.deepEqual(prodParsed.pcm, pcm);
    assert.deepEqual(prodParsed.telemetry, decoded.frame.telemetry);
  }

  // Negative gain: -2.5 dB -> Int8(-10) = 0xF6.
  const negativeGain = encodeKpa2Frame({
    pcm,
    sampleRate: 16000,
    sequence: 43,
    telemetry: { ...telemetry, levelerGainDb: -2.5 },
  });
  assert.equal(negativeGain.readInt8(7), -10);
  assert.equal(negativeGain[7], 0xf6);
  const decodedNegative = decodeKpaFrame(negativeGain);
  assert.equal(decodedNegative.ok, true);
  if (decodedNegative.ok) {
    assert.equal(decodedNegative.frame.telemetry?.levelerGainDb, -2.5);
  }

  // Out-of-range telemetry clamps.
  const clamped = encodeKpa2Frame({
    pcm,
    sampleRate: 16000,
    sequence: 44,
    telemetry: {
      sileroSpeechProb: 2,
      levelerGainDb: -100,
      isPlaybackActive: false,
      isVpioConverged: false,
      isImpulseClamped: true,
    },
  });
  assert.equal(clamped[5], 0x14);
  assert.equal(clamped[6], 255);
  assert.equal(clamped.readInt8(7), -128);

  // Reserved flag bit 3 is rejected by both decoders.
  const reservedFlags = Buffer.from(goldenHex, 'hex');
  reservedFlags[5] = (reservedFlags[5] ?? 0) | 0x08;
  const reservedDecoded = decodeKpaFrame(reservedFlags);
  assert.equal(reservedDecoded.ok, false);
  if (!reservedDecoded.ok) assert.equal(reservedDecoded.reason, 'unsupported_flags');
  const reservedProd = parseLiveBinaryAudioFrame(reservedFlags);
  assert.equal(reservedProd.ok, false);
  if (!reservedProd.ok) assert.equal(reservedProd.reason, 'unsupported_flags');

  // KPA1 backward compatibility remains byte-identical and telemetry-free.
  const kpa1 = encodeKpa1Frame({ pcm, sampleRate: 16000, sequence: 42 });
  const decodedKpa1 = decodeKpaFrame(kpa1);
  assert.equal(decodedKpa1.ok, true);
  if (decodedKpa1.ok) {
    assert.equal(decodedKpa1.frame.protocol, 'kpa1');
    assert.equal(decodedKpa1.frame.version, 1);
    assert.equal(decodedKpa1.frame.telemetry, undefined);
  }
});

test('slicePcm16IntoFrames splits exact 20 ms frames and zero-pads a non-empty tail', () => {
  const input = patternPcm(640 + 100, 3);
  const frames16 = slicePcm16IntoFrames(input, 16000);
  assert.equal(frames16.length, 2);
  assert.deepEqual(frames16[0], input.subarray(0, 640));
  assert.equal(frames16[1]?.length, 640);
  assert.deepEqual(frames16[1]?.subarray(0, 100), input.subarray(640));
  assert.deepEqual(frames16[1]?.subarray(100), Buffer.alloc(540));

  const exact = slicePcm16IntoFrames(patternPcm(1280, 4), 16000);
  assert.equal(exact.length, 2);
  assert.equal(exact[0]?.length, 640);
  assert.equal(exact[1]?.length, 640);

  const frames8k = slicePcm16IntoFrames(patternPcm(320 + 10, 2), 8000);
  assert.equal(frames8k.length, 2);
  assert.equal(frames8k[0]?.length, 320);
  assert.equal(frames8k[1]?.length, 320);
  assert.deepEqual(frames8k[1]?.subarray(0, 10), patternPcm(330, 2).subarray(320));

  const exact8k = slicePcm16IntoFrames(patternPcm(320, 8), 8000);
  assert.equal(exact8k.length, 1);
  assert.equal(exact8k[0]?.length, 320);

  assert.deepEqual(slicePcm16IntoFrames(Buffer.alloc(0), 16000), []);
  // Trailing odd byte is dropped before framing.
  const odd = slicePcm16IntoFrames(patternPcm(641, 1), 16000);
  assert.equal(odd.length, 1);
  assert.equal(odd[0]?.length, 640);
});
