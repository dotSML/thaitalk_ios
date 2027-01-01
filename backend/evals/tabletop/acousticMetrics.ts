import type {
  GatheringTurnObservation,
  IngestedTabletopSession,
  IngestedTabletopTurn,
  LangSideErrorBucket,
  StageEAudioFrameEvent,
  StageETtsPlayoutEvent,
  TabletopMetricsSummary,
  TabletopReplayResult,
  TabletopThermalState,
  TurnReplayObservation,
} from './types.ts';
import {
  computeTurnErrorRate,
  detectFirstSyllableDeletion,
  isShortTurnDropped,
  scoreDoubleTalkFirstWordSurvival,
  scoreEstonianQuantityTarget,
  scoreThaiFinalParticleRecall,
  scoreThaiFiveToneTarget,
  scoreThaiStopVoicingTarget,
} from './phoneticScorers.ts';
import {
  SpeakerPcmRingBuffer,
  estimateSpeakerPitchHz,
  inferGenderFromPitchHz,
} from '../../server/shared/utils/gatheringLogic.ts';

const DEFAULT_SAMPLE_RATE_HZ = 16000;
const DEFAULT_ADAPTATION_WINDOW_MS = 5000;
const DEFAULT_MEASURE_WINDOW_MS = 12000;
const DEFAULT_MIN_RAW_DBFS = -65;
const FRAME_DURATION_MS = 20;
const VOICE_CLONE_HARVEST_TARGET_MS = 6000;

const THERMAL_RANK: Record<TabletopThermalState, number> = {
  nominal: 0,
  fair: 1,
  serious: 2,
  critical: 3,
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function meanOfFinite(values: readonly number[]): number | null {
  const finite = values.filter(isFiniteNumber);
  if (finite.length === 0) return null;
  let sum = 0;
  for (const value of finite) sum += value;
  return sum / finite.length;
}

function medianOrNull(
  values: readonly (number | null | undefined)[]
): number | null {
  const finite = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const mid = Math.floor(finite.length / 2);
  if (finite.length % 2 === 1) {
    return finite[mid] ?? null;
  }
  const left = finite[mid - 1];
  const right = finite[mid];
  if (left === undefined || right === undefined) return null;
  return (left + right) / 2;
}

/** Nearest-rank percentile; null when the input has no finite values. */
function percentileOrNull(values: readonly number[], p: number): number | null {
  const finite = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const clamped = Math.max(0, Math.min(100, p));
  const rank = Math.max(1, Math.ceil((clamped / 100) * finite.length));
  return finite[rank - 1] ?? null;
}

function sameDb(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

/**
 * Exact Float64 RMS of PCM16LE samples divided by 32768, plus dBFS
 * (`20 * log10(rms)` or null for digital silence).
 */
export function computePcm16RmsAndDbfs(pcm16: Buffer): {
  rms: number;
  dbfs: number | null;
} {
  const sampleCount = Math.floor(pcm16.byteLength / 2);
  if (sampleCount <= 0) {
    return { rms: 0, dbfs: null };
  }
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / sampleCount);
  return {
    rms,
    dbfs: rms > 0 ? 20 * Math.log10(rms) : null,
  };
}

/**
 * Single-talk Echo Return Loss Enhancement (ERLE) over the measurement window
 * following the adaptation window. Skips frames whose raw measurement level is
 * below `minRawDbfs` (silence), then compares mean active-frame powers:
 * `10 * log10(meanRawPower / max(meanAecPower, 1e-12))`.
 */
export function computeSingleTalkErle(params: {
  rawPcm16: Buffer;
  aecPcm16: Buffer;
  sampleRateHz?: number;
  adaptationWindowMs?: number;
  measureWindowMs?: number;
  minRawDbfs?: number;
}): {
  erleDb: number | null;
  activeFrames: number;
  adaptationWindowMs: number;
  measureWindowMs: number;
} {
  const sampleRateHz =
    params.sampleRateHz !== undefined &&
    isFiniteNumber(params.sampleRateHz) &&
    params.sampleRateHz > 0
      ? params.sampleRateHz
      : DEFAULT_SAMPLE_RATE_HZ;
  const adaptationWindowMs =
    params.adaptationWindowMs !== undefined &&
    isFiniteNumber(params.adaptationWindowMs) &&
    params.adaptationWindowMs >= 0
      ? params.adaptationWindowMs
      : DEFAULT_ADAPTATION_WINDOW_MS;
  const measureWindowMs =
    params.measureWindowMs !== undefined &&
    isFiniteNumber(params.measureWindowMs) &&
    params.measureWindowMs >= 0
      ? params.measureWindowMs
      : DEFAULT_MEASURE_WINDOW_MS;
  const minRawDbfs =
    params.minRawDbfs !== undefined && isFiniteNumber(params.minRawDbfs)
      ? params.minRawDbfs
      : DEFAULT_MIN_RAW_DBFS;

  const frameSamples = Math.max(1, Math.round((sampleRateHz * FRAME_DURATION_MS) / 1000));
  const totalAvailableSamples = Math.min(
    Math.floor(params.rawPcm16.byteLength / 2),
    Math.floor(params.aecPcm16.byteLength / 2)
  );
  const startSample = Math.round((adaptationWindowMs / 1000) * sampleRateHz);
  const measureSamples = Math.round((measureWindowMs / 1000) * sampleRateHz);
  const endSample = Math.min(
    totalAvailableSamples,
    startSample + Math.max(0, measureSamples)
  );

  let activeFrames = 0;
  let sumRawPower = 0;
  let sumAecPower = 0;

  if (
    startSample < totalAvailableSamples &&
    endSample - startSample >= frameSamples
  ) {
    for (
      let frameStart = startSample;
      frameStart + frameSamples <= endSample;
      frameStart += frameSamples
    ) {
      const byteStart = frameStart * 2;
      const byteEnd = (frameStart + frameSamples) * 2;
      const rawStats = computePcm16RmsAndDbfs(
        params.rawPcm16.subarray(byteStart, byteEnd)
      );
      if (rawStats.dbfs === null || rawStats.dbfs < minRawDbfs) continue;
      const aecStats = computePcm16RmsAndDbfs(
        params.aecPcm16.subarray(byteStart, byteEnd)
      );
      sumRawPower += rawStats.rms * rawStats.rms;
      sumAecPower += aecStats.rms * aecStats.rms;
      activeFrames += 1;
    }
  }

  let erleDb: number | null = null;
  if (activeFrames > 0) {
    const meanRawPower = sumRawPower / activeFrames;
    const meanAecPower = sumAecPower / activeFrames;
    erleDb = 10 * Math.log10(meanRawPower / Math.max(meanAecPower, 1e-12));
  }

  return {
    erleDb,
    activeFrames,
    adaptationWindowMs,
    measureWindowMs,
  };
}

function isUsablePcm(buffer: Buffer | undefined): buffer is Buffer {
  return buffer !== undefined && buffer.byteLength >= 2;
}

export function slicePcmByMs(
  buffer: Buffer,
  startMs: number,
  endMs: number,
  sampleRateHz: number
): Buffer {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return Buffer.alloc(0);
  }
  const totalSamples = Math.floor(buffer.byteLength / 2);
  const startSample = Math.max(
    0,
    Math.min(totalSamples, Math.floor((startMs * sampleRateHz) / 1000))
  );
  const endSample = Math.max(
    startSample,
    Math.min(totalSamples, Math.ceil((endMs * sampleRateHz) / 1000))
  );
  if (endSample <= startSample) return Buffer.alloc(0);
  return buffer.subarray(startSample * 2, endSample * 2);
}

function isQuietRoomSingleTalkTurn(turn: IngestedTabletopTurn): boolean {
  if (turn.isQuietRoomSingleTalk === true) return true;
  if (turn.isQuietRoomSingleTalk === false) return false;
  return turn.subcorpus === 'erle_single_talk';
}

/**
 * Adds ERLE samples for quiet-room single-talk turns and TTS playouts that
 * have both raw measurement PCM and post-VPIO/processed AEC PCM, without
 * duplicating turnIds already present in `replay.erleSamples`.
 */
export function enrichReplayWithErle(
  replay: TabletopReplayResult,
  session: IngestedTabletopSession
): TabletopReplayResult {
  const sampleRateHz = session.metadata.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  const seenTurnIds = new Set(replay.erleSamples.map((sample) => sample.turnId));
  const addedSamples: TabletopReplayResult['erleSamples'] = [];

  const playoutByTurnId = new Map<string, StageETtsPlayoutEvent>();
  for (const playout of session.ttsPlayouts) {
    if (!playoutByTurnId.has(playout.turnId)) {
      playoutByTurnId.set(playout.turnId, playout);
    }
  }
  for (const playout of replay.ttsPlayouts) {
    playoutByTurnId.set(playout.turnId, playout);
  }

  const addErleSample = (
    turnId: string,
    rawPcm16: Buffer,
    aecPcm16: Buffer,
    adaptationWindowMs?: number,
    measureWindowMs?: number
  ): void => {
    if (!turnId || seenTurnIds.has(turnId)) return;
    if (!isUsablePcm(rawPcm16) || !isUsablePcm(aecPcm16)) return;
    const result = computeSingleTalkErle({
      rawPcm16,
      aecPcm16,
      sampleRateHz,
      ...(adaptationWindowMs !== undefined ? { adaptationWindowMs } : {}),
      ...(measureWindowMs !== undefined ? { measureWindowMs } : {}),
    });
    if (result.erleDb === null || !Number.isFinite(result.erleDb)) return;
    addedSamples.push({
      turnId,
      erleDb: result.erleDb,
      activeFrames: result.activeFrames,
      adaptationWindowMs: result.adaptationWindowMs,
      measureWindowMs: result.measureWindowMs,
    });
    seenTurnIds.add(turnId);
  };

  const sessionRaw = session.sessionMeasurementRawPcm16;
  const sessionAec =
    session.sessionPostVpioRawPcm16 ?? session.sessionProcessedPcm16;

  for (const turn of session.turns) {
    if (!isQuietRoomSingleTalkTurn(turn)) continue;
    if (seenTurnIds.has(turn.turnId)) continue;
    const playout = playoutByTurnId.get(turn.turnId);
    const adaptationWindowMs =
      turn.adaptationWindowMs ?? playout?.adaptationWindowMs;
    const measureWindowMs = turn.measureWindowMs ?? playout?.measureWindowMs;
    const perTurnRaw = turn.measurementRawPcm16;
    const perTurnAec = turn.postVpioRawPcm16 ?? turn.pcm16;
    if (isUsablePcm(perTurnRaw) && isUsablePcm(perTurnAec)) {
      addErleSample(
        turn.turnId,
        perTurnRaw,
        perTurnAec,
        adaptationWindowMs,
        measureWindowMs
      );
      continue;
    }
    if (isUsablePcm(sessionRaw) && isUsablePcm(sessionAec)) {
      addErleSample(
        turn.turnId,
        slicePcmByMs(sessionRaw, turn.startMs, turn.endMs, sampleRateHz),
        slicePcmByMs(sessionAec, turn.startMs, turn.endMs, sampleRateHz),
        adaptationWindowMs,
        measureWindowMs
      );
    }
  }

  const sessionTurnById = new Map<string, IngestedTabletopTurn>();
  for (const turn of session.turns) {
    if (!sessionTurnById.has(turn.turnId)) {
      sessionTurnById.set(turn.turnId, turn);
    }
  }

  const playoutCandidates: StageETtsPlayoutEvent[] = [...replay.ttsPlayouts];
  const knownPlayoutKeys = new Set(
    playoutCandidates.map((playout) => `${playout.turnId}:${playout.startedAtMs}`)
  );
  for (const playout of session.ttsPlayouts) {
    const key = `${playout.turnId}:${playout.startedAtMs}`;
    if (knownPlayoutKeys.has(key)) continue;
    knownPlayoutKeys.add(key);
    playoutCandidates.push(playout);
  }

  for (const playout of playoutCandidates) {
    const matchingTurn = sessionTurnById.get(playout.turnId);
    const isQuietRoomSingleTalk =
      playout.isQuietRoomSingleTalk === true ||
      (matchingTurn !== undefined && isQuietRoomSingleTalkTurn(matchingTurn));
    if (!isQuietRoomSingleTalk) continue;
    if (seenTurnIds.has(playout.turnId)) continue;
    if (!isUsablePcm(sessionRaw) || !isUsablePcm(sessionAec)) continue;
    const rawSlice = slicePcmByMs(
      sessionRaw,
      playout.startedAtMs,
      playout.endedAtMs,
      sampleRateHz
    );
    const aecSlice = slicePcmByMs(
      sessionAec,
      playout.startedAtMs,
      playout.endedAtMs,
      sampleRateHz
    );
    addErleSample(
      playout.turnId,
      rawSlice,
      aecSlice,
      playout.adaptationWindowMs,
      playout.measureWindowMs
    );
  }

  return {
    ...replay,
    erleSamples: [...replay.erleSamples, ...addedSamples],
  };
}

interface TurnPcmSegment {
  pcm: Buffer;
  playbackActive: boolean;
  startMs: number;
  endMs: number;
  durationMs: number;
}

function findNearestFramePlaybackActive(
  frames: readonly StageEAudioFrameEvent[],
  tsMs: number,
  toleranceMs: number
): boolean | undefined {
  if (frames.length === 0) return undefined;
  let low = 0;
  let high = frames.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const frame = frames[mid];
    if (!frame) break;
    if (frame.tsMs <= tsMs) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const previous = high >= 0 ? frames[high] : undefined;
  const next = low < frames.length ? frames[low] : undefined;
  let best: StageEAudioFrameEvent | undefined;
  let bestDistance = Infinity;
  for (const candidate of [previous, next]) {
    if (!candidate) continue;
    const distance = Math.abs(candidate.tsMs - tsMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  if (!best || bestDistance > toleranceMs) return undefined;
  return best.isPlaybackActive;
}

function buildTurnSegments(
  turn: IngestedTabletopTurn,
  sessionAudioFrames: readonly StageEAudioFrameEvent[],
  sampleRateHz: number
): TurnPcmSegment[] {
  const totalSamples = Math.floor(turn.pcm16.byteLength / 2);
  if (totalSamples <= 0) return [];
  const frameSamples = Math.max(
    1,
    Math.round((sampleRateHz * FRAME_DURATION_MS) / 1000)
  );
  const toleranceMs = FRAME_DURATION_MS * 1.5;
  const telemetry = turn.frameTelemetry;
  const segments: TurnPcmSegment[] = [];

  const resolvePlaybackActive = (frameIndex: number, frameStart: number): boolean => {
    if (telemetry && telemetry.length > 0) {
      const entry = telemetry[frameIndex];
      if (entry !== undefined) return entry.isPlaybackActive;
    }
    if (sessionAudioFrames.length > 0) {
      const tsMs = turn.startMs + (frameStart / sampleRateHz) * 1000;
      return (
        findNearestFramePlaybackActive(sessionAudioFrames, tsMs, toleranceMs) ??
        false
      );
    }
    return false;
  };

  const pushSegment = (
    startSample: number,
    endSample: number,
    playbackActive: boolean
  ): void => {
    if (endSample <= startSample) return;
    const startMs = turn.startMs + (startSample / sampleRateHz) * 1000;
    const endMs = turn.startMs + (endSample / sampleRateHz) * 1000;
    segments.push({
      pcm: turn.pcm16.subarray(startSample * 2, endSample * 2),
      playbackActive,
      startMs,
      endMs,
      durationMs: ((endSample - startSample) / sampleRateHz) * 1000,
    });
  };

  let segmentStartSample = 0;
  let segmentActive: boolean | null = null;
  let frameIndex = 0;
  for (
    let frameStart = 0;
    frameStart < totalSamples;
    frameStart += frameSamples
  ) {
    const active = resolvePlaybackActive(frameIndex, frameStart);
    if (segmentActive === null) {
      segmentActive = active;
      segmentStartSample = frameStart;
    } else if (active !== segmentActive) {
      pushSegment(segmentStartSample, frameStart, segmentActive);
      segmentStartSample = frameStart;
      segmentActive = active;
    }
    frameIndex += 1;
  }
  if (segmentActive !== null) {
    pushSegment(segmentStartSample, totalSamples, segmentActive);
  }
  return segments;
}

/**
 * Runs production Gathering YIN F0 estimation, gender inference, and clean PCM
 * ring-buffer harvesting across every session turn. Harvest time is wall-clock
 * ms when cumulative clean (`!isPlaybackActive`) audio first reaches 6,000 ms
 * for a speaker (null if not reached).
 */
export function evaluateGatheringForSession(session: IngestedTabletopSession): {
  observationsByTurnId: Map<string, GatheringTurnObservation>;
  voiceCloneHarvest6sMsBySpeaker: Record<string, number | null>;
} {
  const sampleRateHz = session.metadata.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  const observationsByTurnId = new Map<string, GatheringTurnObservation>();
  const sessionAudioFrames = [...(session.sessionAudioFrames ?? [])].sort(
    (a, b) => a.tsMs - b.tsMs
  );
  const orderedTurns = [...session.turns].sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs
  );
  const ringBuffers = new Map<string, SpeakerPcmRingBuffer>();
  const cumulativeCleanMs = new Map<string, number>();
  const harvestMs = new Map<string, number | null>();

  const getRingBuffer = (speakerId: string): SpeakerPcmRingBuffer => {
    let ring = ringBuffers.get(speakerId);
    if (!ring) {
      ring = new SpeakerPcmRingBuffer({
        sampleRate: 16000,
        maxDurationMs: 300_000,
      });
      ringBuffers.set(speakerId, ring);
    }
    return ring;
  };

  for (const turn of orderedTurns) {
    if (!harvestMs.has(turn.speakerId)) {
      harvestMs.set(turn.speakerId, null);
    }

    const segments = buildTurnSegments(turn, sessionAudioFrames, sampleRateHz);
    const ring = getRingBuffer(turn.speakerId);
    const ringStartMs = ring.totalAudioMs;
    for (const segment of segments) {
      ring.pushPcm(segment.pcm, { playbackActive: segment.playbackActive });
    }
    const ringEndMs = ring.totalAudioMs;
    const cleanRange = ring.extractCleanRange(ringStartMs, ringEndMs);
    const cleanDurationMs =
      Math.round(cleanRange.durationMs * 1000) / 1000;

    for (const segment of segments) {
      if (segment.playbackActive) continue;
      const previousClean = cumulativeCleanMs.get(turn.speakerId) ?? 0;
      const nextClean = previousClean + segment.durationMs;
      const currentHarvest = harvestMs.get(turn.speakerId) ?? null;
      if (
        currentHarvest === null &&
        previousClean < VOICE_CLONE_HARVEST_TARGET_MS &&
        nextClean >= VOICE_CLONE_HARVEST_TARGET_MS
      ) {
        const neededMs = VOICE_CLONE_HARVEST_TARGET_MS - previousClean;
        const harvestTimeMs = segment.startMs + neededMs;
        harvestMs.set(
          turn.speakerId,
          Math.round(harvestTimeMs * 1000) / 1000
        );
      }
      cumulativeCleanMs.set(turn.speakerId, nextClean);
    }

    const cleanPcm = cleanRange.pcm;
    const hasCleanPcm = cleanPcm.byteLength >= 2;
    const stats = hasCleanPcm
      ? computePcm16RmsAndDbfs(cleanPcm)
      : { rms: 0, dbfs: null };
    const estimatedF0Hz = hasCleanPcm
      ? estimateSpeakerPitchHz(cleanPcm, sampleRateHz)
      : null;
    const groundTruthF0Hz =
      turn.groundTruthF0Hz !== undefined &&
      isFiniteNumber(turn.groundTruthF0Hz)
        ? turn.groundTruthF0Hz
        : null;
    const f0AbsErrorHz =
      estimatedF0Hz !== null && groundTruthF0Hz !== null
        ? Math.abs(estimatedF0Hz - groundTruthF0Hz)
        : null;
    const inferredGender = inferGenderFromPitchHz(estimatedF0Hz);
    const expectedGender = turn.expectedSpeakerGender ?? null;

    observationsByTurnId.set(turn.turnId, {
      speakerId: turn.speakerId,
      estimatedF0Hz,
      groundTruthF0Hz,
      f0AbsErrorHz,
      inferredGender,
      expectedGender,
      genderCorrect:
        expectedGender === null ? null : inferredGender === expectedGender,
      rmsDbfs: stats.dbfs,
      cleanDurationMs,
    });
  }

  const voiceCloneHarvest6sMsBySpeaker: Record<string, number | null> = {};
  for (const [speakerId, value] of harvestMs) {
    voiceCloneHarvest6sMsBySpeaker[speakerId] = value;
  }

  return { observationsByTurnId, voiceCloneHarvest6sMsBySpeaker };
}

function resolveQuietRoomEchoLeak(
  replay: TabletopReplayResult,
  observationsByTurnId: Map<string, TurnReplayObservation>
): { count: number; leakCount: number; rate: number | null } {
  const representedTurnIds = new Set<string>();
  let count = 0;
  let leakCount = 0;

  for (const playout of replay.ttsPlayouts) {
    const observation = observationsByTurnId.get(playout.turnId);
    const isQuiet =
      playout.isQuietRoomSingleTalk !== false &&
      (playout.isQuietRoomSingleTalk === true ||
        observation?.isQuietRoomSingleTalk === true);
    if (!isQuiet) continue;
    count += 1;
    if (playout.turnId) representedTurnIds.add(playout.turnId);
    const hasPhantomFromPlayout =
      (playout.phantomSttTokens?.length ?? 0) > 0;
    const hasPhantomFromObservation =
      observation?.echoLeakDetected === true ||
      (observation?.phantomTokens.length ?? 0) > 0;
    if (hasPhantomFromPlayout || hasPhantomFromObservation) {
      leakCount += 1;
    }
  }

  for (const observation of replay.observations) {
    if (!observation.isQuietRoomSingleTalk) continue;
    if (representedTurnIds.has(observation.turnId)) continue;
    count += 1;
    if (
      observation.echoLeakDetected ||
      observation.phantomTokens.length > 0
    ) {
      leakCount += 1;
    }
  }

  return {
    count,
    leakCount,
    rate: count > 0 ? leakCount / count : null,
  };
}

/**
 * Aggregates all Section 4.3 metrics from a replay result. Rates/accuracies are
 * fractions in [0, 1] unless the field name explicitly ends in `Pct`.
 */
export function computeTabletopMetricsSummary(
  replay: TabletopReplayResult
): TabletopMetricsSummary {
  const observations = replay.observations;

  interface BucketAccumulator {
    lang: LangSideErrorBucket['lang'];
    side: LangSideErrorBucket['side'];
    asymmetryDb: number;
    ambientDba: number | null;
    metric: LangSideErrorBucket['metric'];
    turnCount: number;
    totalEdits: number;
    totalUnits: number;
  }

  const bucketMap = new Map<string, BucketAccumulator>();
  let cleanSpeechEdits = 0;
  let cleanSpeechUnits = 0;
  let fiveToneCount = 0;
  let fiveToneCorrect = 0;
  let voicedStopCount = 0;
  let voicedStopSurvived = 0;
  let voicedStopDevoiced = 0;
  let particleExpected = 0;
  let particleMatched = 0;
  let estonianCount = 0;
  let estonianCorrect = 0;
  let firstSyllableTurnCount = 0;
  let firstSyllableDeletedCount = 0;
  let shortTurnCountAtMinus12Db = 0;
  let shortTurnDroppedAtMinus12Db = 0;
  let shortTurnCountAtMinus18Db = 0;
  let shortTurnDroppedAtMinus18Db = 0;
  let doubleTalkTurnCount = 0;
  let doubleTalkSurvivedCount = 0;
  const sttLatencies: number[] = [];
  const e2eLatencies: number[] = [];
  let gatheringF0EligibleCount = 0;
  let gatheringF0ValidCount = 0;
  const gatheringF0Errors: number[] = [];
  let gatheringGenderCount = 0;
  let gatheringGenderCorrect = 0;

  for (const observation of observations) {
    const ambientDba = observation.ambientDba ?? null;
    const errorResult = computeTurnErrorRate({
      referenceText: observation.referenceText,
      hypothesisText: observation.hypothesisText,
      lang: observation.lang,
    });
    const bucketKey = `${observation.lang}|${observation.side}|${observation.asymmetryDb}|${
      ambientDba === null ? 'null' : ambientDba
    }`;
    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      bucket = {
        lang: observation.lang,
        side: observation.side,
        asymmetryDb: observation.asymmetryDb,
        ambientDba,
        metric: errorResult.metric,
        turnCount: 0,
        totalEdits: 0,
        totalUnits: 0,
      };
      bucketMap.set(bucketKey, bucket);
    }
    bucket.turnCount += 1;
    bucket.totalEdits += errorResult.edits;
    bucket.totalUnits += errorResult.units;

    if (
      !observation.isQuietRoomSingleTalk &&
      observation.side === 'near' &&
      sameDb(observation.asymmetryDb, 0) &&
      (ambientDba === null || ambientDba <= 45)
    ) {
      cleanSpeechEdits += errorResult.edits;
      cleanSpeechUnits += errorResult.units;
    }

    const meta = observation.phoneticMeta;
    if (meta?.thaiFiveTone) {
      fiveToneCount += 1;
      if (
        scoreThaiFiveToneTarget(observation.hypothesisText, meta.thaiFiveTone)
          .correct
      ) {
        fiveToneCorrect += 1;
      }
    }

    if (
      meta?.thaiStopVoicing &&
      meta.thaiStopVoicing.category === 'voiced'
    ) {
      voicedStopCount += 1;
      const stopResult = scoreThaiStopVoicingTarget(
        observation.hypothesisText,
        meta.thaiStopVoicing
      );
      if (stopResult.survived) voicedStopSurvived += 1;
      if (stopResult.devoicedToUnaspirated) voicedStopDevoiced += 1;
    }

    // Strictly -12 dB (any side) for final-particle recall; turns without
    // expected particles are skipped, and no cross-level fallback is applied.
    if (observation.lang === 'th' && sameDb(observation.asymmetryDb, -12)) {
      const particleResult = scoreThaiFinalParticleRecall(
        observation.referenceText,
        observation.hypothesisText,
        meta?.expectedThaiFinalParticles
      );
      if (particleResult.expected.length > 0) {
        particleExpected += particleResult.expected.length;
        particleMatched += particleResult.matched.length;
      }
    }

    if (
      meta?.estonianQuantity &&
      (meta.estonianQuantity.expectedQuantity === 'Q2' ||
        meta.estonianQuantity.expectedQuantity === 'Q3')
    ) {
      estonianCount += 1;
      if (
        scoreEstonianQuantityTarget(
          observation.hypothesisText,
          meta.estonianQuantity
        ).correct
      ) {
        estonianCorrect += 1;
      }
    }

    const deletion = detectFirstSyllableDeletion(
      observation.referenceText,
      observation.hypothesisText,
      observation.lang
    );
    if (deletion.expectedOnset !== null) {
      firstSyllableTurnCount += 1;
      if (deletion.deleted) firstSyllableDeletedCount += 1;
    }

    const shortTurn = isShortTurnDropped(
      observation.durationMs,
      observation.hypothesisText
    );
    if (shortTurn.eligible) {
      if (sameDb(observation.asymmetryDb, -12)) {
        shortTurnCountAtMinus12Db += 1;
        if (shortTurn.dropped) shortTurnDroppedAtMinus12Db += 1;
      }
      if (sameDb(observation.asymmetryDb, -18)) {
        shortTurnCountAtMinus18Db += 1;
        if (shortTurn.dropped) shortTurnDroppedAtMinus18Db += 1;
      }
    }

    if (
      observation.overlapOffsetMs !== null &&
      observation.overlapOffsetMs <= -200
    ) {
      doubleTalkTurnCount += 1;
      const survival = scoreDoubleTalkFirstWordSurvival(
        observation.referenceText,
        observation.hypothesisText,
        observation.lang,
        meta?.expectedFirstWord
      );
      if (survival.survived) doubleTalkSurvivedCount += 1;
    }

    if (
      observation.sttLatencyMs !== null &&
      isFiniteNumber(observation.sttLatencyMs)
    ) {
      sttLatencies.push(observation.sttLatencyMs);
    }
    if (
      observation.e2eLatencyMs !== null &&
      isFiniteNumber(observation.e2eLatencyMs)
    ) {
      e2eLatencies.push(observation.e2eLatencyMs);
    }

    const gathering = observation.gathering;
    if (gathering) {
      const expectedDbfs = observation.expectedDbfs;
      const eligibleByRms =
        gathering.rmsDbfs !== null &&
        isFiniteNumber(gathering.rmsDbfs) &&
        gathering.rmsDbfs >= -48.5;
      const eligibleByExpected =
        expectedDbfs !== undefined &&
        isFiniteNumber(expectedDbfs) &&
        expectedDbfs >= -48;
      if (eligibleByRms || eligibleByExpected) {
        gatheringF0EligibleCount += 1;
        if (
          gathering.estimatedF0Hz !== null &&
          isFiniteNumber(gathering.estimatedF0Hz)
        ) {
          gatheringF0ValidCount += 1;
        }
        let absError: number | null = null;
        if (
          gathering.f0AbsErrorHz !== null &&
          isFiniteNumber(gathering.f0AbsErrorHz)
        ) {
          absError = gathering.f0AbsErrorHz;
        } else if (
          gathering.estimatedF0Hz !== null &&
          isFiniteNumber(gathering.estimatedF0Hz) &&
          gathering.groundTruthF0Hz !== null &&
          isFiniteNumber(gathering.groundTruthF0Hz)
        ) {
          absError = Math.abs(
            gathering.estimatedF0Hz - gathering.groundTruthF0Hz
          );
        }
        if (absError !== null) gatheringF0Errors.push(absError);

        if (gathering.expectedGender !== null) {
          gatheringGenderCount += 1;
          const correct =
            gathering.genderCorrect !== null
              ? gathering.genderCorrect
              : gathering.inferredGender === gathering.expectedGender;
          if (correct) gatheringGenderCorrect += 1;
        }
      }
    }
  }

  const perLangSide: LangSideErrorBucket[] = [];
  for (const bucket of bucketMap.values()) {
    perLangSide.push({
      lang: bucket.lang,
      side: bucket.side,
      asymmetryDb: bucket.asymmetryDb,
      ambientDba: bucket.ambientDba,
      metric: bucket.metric,
      turnCount: bucket.turnCount,
      totalEdits: bucket.totalEdits,
      totalUnits: bucket.totalUnits,
      errorRate:
        bucket.totalUnits > 0 ? bucket.totalEdits / bucket.totalUnits : null,
    });
  }

  const errorRateFor = (
    predicate: (bucket: LangSideErrorBucket) => boolean
  ): number | null => {
    let totalEdits = 0;
    let totalUnits = 0;
    for (const bucket of perLangSide) {
      if (!predicate(bucket)) continue;
      totalEdits += bucket.totalEdits;
      totalUnits += bucket.totalUnits;
    }
    return totalUnits > 0 ? totalEdits / totalUnits : null;
  };

  const nearErrorRateAt0Db = errorRateFor(
    (bucket) => bucket.side === 'near' && sameDb(bucket.asymmetryDb, 0)
  );
  const cleanSpeechErrorRate =
    cleanSpeechUnits > 0 ? cleanSpeechEdits / cleanSpeechUnits : null;
  const farErrorRateAtMinus12Db = errorRateFor(
    (bucket) => bucket.side === 'far' && sameDb(bucket.asymmetryDb, -12)
  );
  const farErrorRateAtMinus18Db = errorRateFor(
    (bucket) => bucket.side === 'far' && sameDb(bucket.asymmetryDb, -18)
  );
  const farSideAsymmetryDelta =
    nearErrorRateAt0Db !== null && farErrorRateAtMinus18Db !== null
      ? farErrorRateAtMinus18Db - nearErrorRateAt0Db
      : null;

  const erleValues = replay.erleSamples
    .map((sample) => sample.erleDb)
    .filter(isFiniteNumber);
  const singleTalkErleDb = meanOfFinite(erleValues);
  const erleIntervalCount = replay.erleSamples.length;

  const quietRoomEchoLeak = resolveQuietRoomEchoLeak(
    replay,
    new Map(observations.map((observation) => [observation.turnId, observation]))
  );

  const fallbackEvents = replay.echoShieldEvents.filter(
    (event) => event.halfDuplexFallbackEngaged === true
  ).length;
  let halfDuplexFallbackRate: number | null = null;
  if (replay.echoShieldEvents.length > 0) {
    halfDuplexFallbackRate =
      fallbackEvents / replay.echoShieldEvents.length;
  } else if (observations.length > 0 || replay.ttsPlayouts.length > 0) {
    halfDuplexFallbackRate = 0;
  }

  const tierAEvents = replay.bargeInDucks.filter(
    (duck) => duck.tier === 'A'
  );
  const tierALatencies = tierAEvents
    .map((duck) => duck.latencyMs)
    .filter(isFiniteNumber);

  const harvestValues = Object.values(replay.voiceCloneHarvest6sMsBySpeaker);
  const voiceCloneHarvest6sMedianMs = medianOrNull(harvestValues);

  const cpuValues = replay.systemSamples
    .map((sample) => sample.cpuPct)
    .filter(isFiniteNumber);
  const clientCpuMeanPct = meanOfFinite(cpuValues);
  const clientCpuP95Pct = percentileOrNull(cpuValues, 95);
  let worstThermalState: TabletopThermalState | null = null;
  let nominalCount = 0;
  for (const sample of replay.systemSamples) {
    if (sample.thermalState === 'nominal') nominalCount += 1;
    if (
      worstThermalState === null ||
      THERMAL_RANK[sample.thermalState] > THERMAL_RANK[worstThermalState]
    ) {
      worstThermalState = sample.thermalState;
    }
  }
  const nominalThermalRate =
    replay.systemSamples.length > 0
      ? nominalCount / replay.systemSamples.length
      : null;
  const dspDelayMs = isFiniteNumber(replay.metadata.dspDelayMs)
    ? replay.metadata.dspDelayMs
    : null;

  return {
    perLangSide,
    nearErrorRateAt0Db,
    cleanSpeechErrorRate,
    farErrorRateAtMinus12Db,
    farErrorRateAtMinus18Db,
    farSideAsymmetryDelta,

    thaiFiveToneAccuracy:
      fiveToneCount > 0 ? fiveToneCorrect / fiveToneCount : null,
    thaiFiveToneCount: fiveToneCount,
    thaiVoicedStopSurvival:
      voicedStopCount > 0 ? voicedStopSurvived / voicedStopCount : null,
    thaiVoicedStopDevoicingRate:
      voicedStopCount > 0 ? voicedStopDevoiced / voicedStopCount : null,
    thaiVoicedStopCount: voicedStopCount,
    thaiFinalParticleRecallAtMinus12Db:
      particleExpected > 0 ? particleMatched / particleExpected : null,
    thaiFinalParticleExpectedCount: particleExpected,
    thaiFinalParticleMatchedCount: particleMatched,

    estonianQ2Q3Accuracy:
      estonianCount > 0 ? estonianCorrect / estonianCount : null,
    estonianQ2Q3ErrorRate:
      estonianCount > 0 ? (estonianCount - estonianCorrect) / estonianCount : null,
    estonianQ2Q3Count: estonianCount,

    firstSyllableDeletionRate:
      firstSyllableTurnCount > 0
        ? firstSyllableDeletedCount / firstSyllableTurnCount
        : null,
    firstSyllableTurnCount,
    shortTurnDropRateAtMinus12Db:
      shortTurnCountAtMinus12Db > 0
        ? shortTurnDroppedAtMinus12Db / shortTurnCountAtMinus12Db
        : null,
    shortTurnCountAtMinus12Db,
    shortTurnDropRateAtMinus18Db:
      shortTurnCountAtMinus18Db > 0
        ? shortTurnDroppedAtMinus18Db / shortTurnCountAtMinus18Db
        : null,
    shortTurnCountAtMinus18Db,

    singleTalkErleDb,
    erleIntervalCount,
    quietRoomEchoLeakRate: quietRoomEchoLeak.rate,
    quietRoomTtsTurnCount: quietRoomEchoLeak.count,
    quietRoomEchoLeakCount: quietRoomEchoLeak.leakCount,
    halfDuplexFallbackRate,
    halfDuplexFallbackEventCount: fallbackEvents,

    doubleTalkFirstWordSurvival:
      doubleTalkTurnCount > 0
        ? doubleTalkSurvivedCount / doubleTalkTurnCount
        : null,
    doubleTalkTurnCount,
    localTierADuckingLatencyP50Ms: percentileOrNull(tierALatencies, 50),
    localTierADuckingLatencyP95Ms: percentileOrNull(tierALatencies, 95),
    localTierADuckingCount: tierAEvents.length,
    sttLatencyP50Ms: percentileOrNull(sttLatencies, 50),
    sttLatencyP95Ms: percentileOrNull(sttLatencies, 95),
    e2eLatencyP50Ms: percentileOrNull(e2eLatencies, 50),
    e2eLatencyP95Ms: percentileOrNull(e2eLatencies, 95),

    gatheringF0ValidCoverage:
      gatheringF0EligibleCount > 0
        ? gatheringF0ValidCount / gatheringF0EligibleCount
        : null,
    gatheringF0EligibleCount,
    gatheringF0MaeHz: meanOfFinite(gatheringF0Errors),
    gatheringGenderAccuracy:
      gatheringGenderCount > 0
        ? gatheringGenderCorrect / gatheringGenderCount
        : null,
    gatheringGenderCount,
    voiceCloneHarvest6sMedianMs,

    dspDelayMs,
    clientCpuMeanPct,
    clientCpuP95Pct,
    worstThermalState,
    nominalThermalRate,
    systemSampleCount: replay.systemSamples.length,
  };
}
