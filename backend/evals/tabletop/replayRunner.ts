import { WebSocket } from 'ws';
import type { LiveModelId } from '../../server/shared/types/translator.ts';
import type { AttachLiveTranslateOptions } from '../../server/liveBridge.ts';
import {
  DEFAULT_LIVE_MODEL,
  isLiveModelId,
} from '../../server/shared/utils/liveModels.ts';
import {
  KPA2_CLEAN_SPEECH_MIN_PROB,
  SpeakerPcmRingBuffer,
  estimateSpeakerPitchHz,
  inferGenderFromPitchHz,
} from '../../server/shared/utils/gatheringLogic.ts';
import {
  startLiveEvalServer,
  type LiveEvalRuntime,
} from '../lib/adapters/liveAdapter.ts';
import { computePcm16RmsAndDbfs } from './acousticMetrics.ts';
import {
  KPA_FRAME_BYTES_16K,
  encodeKpa1Frame,
  encodeKpa2Frame,
  slicePcm16IntoFrames,
} from './kpaFrames.ts';
import type {
  GatheringTurnObservation,
  IngestedTabletopSession,
  IngestedTabletopTurn,
  Kpa2FrameTelemetry,
  StageETtsPlayoutEvent,
  TabletopLang,
  TabletopReplayResult,
  TabletopWireProtocol,
  TurnReplayObservation,
} from './types.ts';

export interface TabletopReplayOptions {
  mode?: 'live_ws' | 'offline_jsonl';
  wireProtocol?: TabletopWireProtocol;
  liveModelId?: LiveModelId;
  turnMode?: 'auto' | 'manual';
  withTts?: boolean;
  chunkIntervalMs?: number;
  readyTimeoutMs?: number;
  turnTimeoutMs?: number;
  trailingSilenceMs?: number;
  sonioxApiKey?: string;
  geminiApiKey?: string;
  connectUnified?: AttachLiveTranslateOptions['connectUnified'];
  existingRuntime?: LiveEvalRuntime;
}

interface ResolvedReplaySettings {
  mode: 'live_ws' | 'offline_jsonl';
  wireProtocol: TabletopWireProtocol;
  liveModelId: LiveModelId;
  turnMode: 'auto' | 'manual';
  withTts: boolean;
  chunkIntervalMs: number;
  readyTimeoutMs: number;
  turnTimeoutMs: number;
  trailingSilenceMs: number;
}

interface GatheringAnalysis {
  observations: GatheringTurnObservation[];
  harvestBySpeaker: Record<string, number | null>;
}

interface ActiveTurnCollector {
  turnId: string;
  boundServerTurnId: number | null;
  isQuietRoomSingleTalk: boolean;
  provisionalTexts: string[];
  finalInputText: string;
  outputText: string;
  inputConfidence: number | null;
  bargeInReceived: boolean;
  guardrailRejectCount: number;
  telemetryGuardrailRejectCount: number | null;
  healthCodes: string[];
  phantomTokens: string[];
  sttLatencyMs: number | null;
  e2eLatencyMs: number | null;
  error: string | null;
  completed: boolean;
  resolveComplete:
    | ((info: { completed: boolean; timedOut: boolean }) => void)
    | null;
}

const HARVEST_TARGET_MS = 6000;
const SAMPLE_RATE_HZ = 16_000;
const BYTES_PER_MS_16K_MONO_PCM16 = 32;
const TURN_SCOPED_FRAME_TYPES: ReadonlySet<string> = new Set([
  'inputTranscript',
  'outputTranscript',
  'turnComplete',
  'bargeIn',
  'guardrail_event',
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function decodeWsMessageText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) {
    return Buffer.concat(raw as Buffer[]).toString('utf8');
  }
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return String(raw);
}

function resolveSettings(
  session: IngestedTabletopSession,
  options: TabletopReplayOptions
): ResolvedReplaySettings {
  const fallbackModel = session.metadata.defaultLiveModel ?? DEFAULT_LIVE_MODEL;
  const requestedModel = options.liveModelId ?? fallbackModel;
  const liveModelId: LiveModelId = isLiveModelId(requestedModel)
    ? requestedModel
    : DEFAULT_LIVE_MODEL;
  const chunkIntervalRaw = options.chunkIntervalMs ?? 20;
  const readyTimeoutRaw = options.readyTimeoutMs ?? 15_000;
  const turnTimeoutRaw = options.turnTimeoutMs ?? 20_000;
  const trailingSilenceRaw = options.trailingSilenceMs ?? 0;
  return {
    mode: options.mode ?? 'live_ws',
    wireProtocol: options.wireProtocol ?? 'kpa1',
    liveModelId,
    turnMode: options.turnMode ?? 'auto',
    withTts: options.withTts ?? false,
    chunkIntervalMs:
      Number.isFinite(chunkIntervalRaw) && chunkIntervalRaw >= 0
        ? chunkIntervalRaw
        : 20,
    readyTimeoutMs:
      Number.isFinite(readyTimeoutRaw) && readyTimeoutRaw > 0
        ? readyTimeoutRaw
        : 15_000,
    turnTimeoutMs:
      Number.isFinite(turnTimeoutRaw) && turnTimeoutRaw > 0
        ? turnTimeoutRaw
        : 20_000,
    trailingSilenceMs:
      Number.isFinite(trailingSilenceRaw) && trailingSilenceRaw > 0
        ? trailingSilenceRaw
        : 0,
  };
}

function directionForTurn(turn: {
  lang: TabletopLang;
  partnerLang: 'en' | 'et';
}): string {
  if (turn.lang === 'en') return 'en-to-th';
  if (turn.lang === 'et') return 'et-to-th';
  return turn.partnerLang === 'et' ? 'th-to-et' : 'th-to-en';
}

function resolveSessionDirection(turns: readonly IngestedTabletopTurn[]): string {
  if (turns.length === 0) return 'auto';
  const directions = new Set(turns.map((turn) => directionForTurn(turn)));
  if (directions.size === 1) {
    const only = directions.values().next().value;
    return only ?? 'auto';
  }
  return 'auto';
}

function meanSquareNormalized(pcm16: Buffer): number {
  const sampleCount = Math.floor(pcm16.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = pcm16.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return sumSq / sampleCount;
}

function slicePcmByMs(pcm: Buffer, startMs: number, endMs: number): Buffer {
  const totalSamples = Math.floor(pcm.length / 2);
  const startSample = Math.max(
    0,
    Math.min(totalSamples, Math.round((startMs / 1000) * SAMPLE_RATE_HZ))
  );
  const endSample = Math.max(
    startSample,
    Math.min(totalSamples, Math.round((endMs / 1000) * SAMPLE_RATE_HZ))
  );
  return Buffer.from(pcm.subarray(startSample * 2, endSample * 2));
}

function analyzeGathering(session: IngestedTabletopSession): GatheringAnalysis {
  const ring = new SpeakerPcmRingBuffer({ sampleRate: SAMPLE_RATE_HZ });
  const harvestBySpeaker: Record<string, number | null> = {};
  const accumulatedCleanMs = new Map<string, number>();
  for (const turn of session.turns) {
    if (!(turn.speakerId in harvestBySpeaker)) {
      harvestBySpeaker[turn.speakerId] = null;
    }
    if (!accumulatedCleanMs.has(turn.speakerId)) {
      accumulatedCleanMs.set(turn.speakerId, 0);
    }
  }
  const activePlayouts = session.ttsPlayouts.filter(
    (playout) => playout.endedAtMs > playout.startedAtMs
  );
  const observations: GatheringTurnObservation[] = [];
  for (const turn of session.turns) {
    const evenPcm = turn.pcm16.subarray(
      0,
      turn.pcm16.length - (turn.pcm16.length % 2)
    );
    const turnStartRingMs = ring.totalAudioMs;
    let frameIndex = 0;
    for (
      let offset = 0;
      offset < evenPcm.length;
      offset += KPA_FRAME_BYTES_16K
    ) {
      const chunk = evenPcm.subarray(
        offset,
        Math.min(offset + KPA_FRAME_BYTES_16K, evenPcm.length)
      );
      const frameDurationMs = chunk.length / BYTES_PER_MS_16K_MONO_PCM16;
      const frameGlobalMidMs =
        turn.startMs + offset / BYTES_PER_MS_16K_MONO_PCM16 + frameDurationMs / 2;
      const telemetry = turn.frameTelemetry?.[frameIndex];
      const overlapsPlayout = activePlayouts.some(
        (playout) =>
          frameGlobalMidMs >= playout.startedAtMs &&
          frameGlobalMidMs < playout.endedAtMs
      );
      const playbackActive = telemetry
        ? telemetry.isPlaybackActive
        : overlapsPlayout;
      ring.pushPcm(chunk, {
        playbackActive,
        ...(telemetry ? { telemetry } : {}),
      });
      const cleanForHarvest = telemetry
        ? !telemetry.isPlaybackActive &&
          !telemetry.isImpulseClamped &&
          telemetry.sileroSpeechProb >= KPA2_CLEAN_SPEECH_MIN_PROB
        : !playbackActive;
      if (cleanForHarvest) {
        const speakerId = turn.speakerId;
        const nextCleanMs =
          (accumulatedCleanMs.get(speakerId) ?? 0) + frameDurationMs;
        accumulatedCleanMs.set(speakerId, nextCleanMs);
        if (
          harvestBySpeaker[speakerId] === null &&
          nextCleanMs >= HARVEST_TARGET_MS
        ) {
          harvestBySpeaker[speakerId] = Math.round(ring.totalAudioMs);
        }
      }
      frameIndex += 1;
    }
    const turnEndRingMs = ring.totalAudioMs;
    const cleanRange = ring.extractCleanRange(turnStartRingMs, turnEndRingMs);
    const cleanStats = computePcm16RmsAndDbfs(cleanRange.pcm);
    const estimatedF0Hz = estimateSpeakerPitchHz(
      cleanRange.pcm,
      SAMPLE_RATE_HZ
    );
    const groundTruthF0Hz = turn.groundTruthF0Hz ?? null;
    const expectedGender = turn.expectedSpeakerGender ?? null;
    const inferredGender = inferGenderFromPitchHz(estimatedF0Hz);
    const f0AbsErrorHz =
      estimatedF0Hz !== null && groundTruthF0Hz !== null
        ? Math.round(Math.abs(estimatedF0Hz - groundTruthF0Hz) * 100) / 100
        : null;
    observations.push({
      speakerId: turn.speakerId,
      estimatedF0Hz,
      groundTruthF0Hz,
      f0AbsErrorHz,
      inferredGender,
      expectedGender,
      genderCorrect:
        expectedGender !== null ? inferredGender === expectedGender : null,
      rmsDbfs: cleanStats.dbfs,
      cleanDurationMs: Math.round(cleanRange.durationMs),
    });
  }
  return { observations, harvestBySpeaker };
}

function computeErleSamples(
  session: IngestedTabletopSession
): TabletopReplayResult['erleSamples'] {
  const samples: TabletopReplayResult['erleSamples'] = [];
  for (const turn of session.turns) {
    if (!turn.measurementRawPcm16 || !turn.postVpioRawPcm16) continue;
    const playout = session.ttsPlayouts.find(
      (entry) => entry.turnId === turn.turnId
    );
    const adaptationWindowMs =
      turn.adaptationWindowMs ?? playout?.adaptationWindowMs ?? 0;
    const measureWindowMs =
      turn.measureWindowMs ??
      playout?.measureWindowMs ??
      Math.max(
        0,
        turn.measurementRawPcm16.length / BYTES_PER_MS_16K_MONO_PCM16 -
          adaptationWindowMs
      );
    if (measureWindowMs <= 0) continue;
    const startMs = Math.max(0, adaptationWindowMs);
    const endMs = startMs + measureWindowMs;
    const measurementWindow = slicePcmByMs(
      turn.measurementRawPcm16,
      startMs,
      endMs
    );
    const postVpioWindow = slicePcmByMs(
      turn.postVpioRawPcm16,
      startMs,
      endMs
    );
    if (measurementWindow.length === 0 || postVpioWindow.length === 0) {
      continue;
    }
    const measurementPower = meanSquareNormalized(measurementWindow);
    const postVpioPower = meanSquareNormalized(postVpioWindow);
    if (measurementPower <= 0) continue;
    const erleDb =
      postVpioPower <= 0
        ? 120
        : Math.round(10 * Math.log10(measurementPower / postVpioPower) * 100) /
          100;
    let activeFrames = 0;
    for (
      let offset = 0;
      offset < measurementWindow.length;
      offset += KPA_FRAME_BYTES_16K
    ) {
      const chunk = measurementWindow.subarray(
        offset,
        Math.min(offset + KPA_FRAME_BYTES_16K, measurementWindow.length)
      );
      if (meanSquareNormalized(chunk) > 1e-10) activeFrames += 1;
    }
    samples.push({
      turnId: turn.turnId,
      erleDb,
      activeFrames,
      adaptationWindowMs,
      measureWindowMs,
    });
  }
  return samples;
}

function copySessionTimeline(session: IngestedTabletopSession): {
  ttsPlayouts: StageETtsPlayoutEvent[];
  bargeInDucks: TabletopReplayResult['bargeInDucks'];
  echoShieldEvents: TabletopReplayResult['echoShieldEvents'];
  systemSamples: TabletopReplayResult['systemSamples'];
} {
  return {
    ttsPlayouts: session.ttsPlayouts.map((playout) => ({
      ...playout,
      ...(playout.phantomSttTokens
        ? { phantomSttTokens: [...playout.phantomSttTokens] }
        : {}),
    })),
    bargeInDucks: session.bargeInDucks.map((event) => ({ ...event })),
    echoShieldEvents: session.echoShieldEvents.map((event) => ({ ...event })),
    systemSamples: session.systemSamples.map((event) => ({ ...event })),
  };
}

function runOfflineReplay(
  session: IngestedTabletopSession,
  settings: ResolvedReplaySettings,
  gatheringAnalysis: GatheringAnalysis,
  erleSamples: TabletopReplayResult['erleSamples']
): TabletopReplayResult {
  const observations: TurnReplayObservation[] = session.turns.map(
    (turn, index) => {
      const playout = session.ttsPlayouts.find(
        (entry) => entry.turnId === turn.turnId
      );
      const phantomTokens = playout?.phantomSttTokens
        ? [...playout.phantomSttTokens]
        : [];
      const quiet = turn.isQuietRoomSingleTalk === true;
      const hypothesisText = turn.recordedHypothesisText ?? '';
      const echoLeakDetected =
        quiet &&
        (phantomTokens.some((token) => token.trim().length > 0) ||
          hypothesisText.trim().length > 0);
      const bargeInReceived = session.bargeInDucks.some(
        (event) => event.turnId === turn.turnId
      );
      const gathering = gatheringAnalysis.observations[index];
      return {
        turnId: turn.turnId,
        subcorpus: turn.subcorpus,
        lang: turn.lang,
        side: turn.side,
        asymmetryDb: turn.asymmetryDb,
        ambientDba: turn.ambientDba,
        durationMs: turn.durationMs,
        ...(turn.expectedDbfs !== undefined
          ? { expectedDbfs: turn.expectedDbfs }
          : {}),
        overlapOffsetMs: turn.overlapOffsetMs ?? null,
        isQuietRoomSingleTalk: quiet,
        referenceText: turn.referenceText,
        hypothesisText,
        provisionalTexts: [],
        outputText: '',
        inputConfidence: null,
        sttLatencyMs: turn.recordedSttLatencyMs ?? null,
        e2eLatencyMs: turn.recordedE2eLatencyMs ?? null,
        bargeInReceived,
        guardrailRejectCount: 0,
        echoLeakDetected,
        phantomTokens,
        healthCodes: [],
        ...(turn.phoneticMeta ? { phoneticMeta: turn.phoneticMeta } : {}),
        ...(gathering ? { gathering } : {}),
      };
    }
  );
  const timeline = copySessionTimeline(session);
  return {
    metadata: session.metadata,
    replayMode: 'offline_jsonl',
    wireProtocol: settings.wireProtocol,
    liveModelId: settings.liveModelId,
    observations,
    voiceCloneHarvest6sMsBySpeaker: gatheringAnalysis.harvestBySpeaker,
    ttsPlayouts: timeline.ttsPlayouts,
    bargeInDucks: timeline.bargeInDucks,
    echoShieldEvents: timeline.echoShieldEvents,
    systemSamples: timeline.systemSamples,
    erleSamples,
    warnings: [...session.warnings],
  };
}

export function buildReplayUrl(
  baseWsUrl: string,
  session: IngestedTabletopSession,
  settings: ResolvedReplaySettings
): string {
  const url = new URL(baseWsUrl);
  url.pathname = '/ws/live-translate';
  url.protocol =
    url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:';
  const firstTurn = session.turns[0];
  const partnerLang = firstTurn?.partnerLang ?? 'en';
  const direction = resolveSessionDirection(session.turns);
  const gathering = session.turns.some(
    (turn) => turn.subcorpus === 'gathering_f0'
  );
  const query = new URLSearchParams({
    liveModel: settings.liveModelId,
    binaryAudio: '1',
    partnerLang,
    direction,
    turnMode: settings.turnMode,
    awaitInit: '1',
    ...(gathering ? { gathering: '1' } : {}),
    ...(settings.withTts ? {} : { textOnly: '1' }),
  });
  url.search = query.toString();
  return url.toString();
}

async function createReplayRuntime(
  options: TabletopReplayOptions
): Promise<LiveEvalRuntime> {
  const injected = Boolean(options.connectUnified);
  const sonioxApiKey =
    options.sonioxApiKey ??
    (injected
      ? process.env.SONIOX_API_KEY ?? 'eval-local-soniox-key'
      : undefined);
  const geminiApiKey =
    options.geminiApiKey ??
    (injected
      ? process.env.GEMINI_API_KEY ?? 'eval-local-gemini-key'
      : undefined);
  return startLiveEvalServer({
    ...(sonioxApiKey !== undefined ? { sonioxApiKey } : {}),
    ...(geminiApiKey !== undefined ? { geminiApiKey } : {}),
    ...(options.connectUnified
      ? { connectUnified: options.connectUnified }
      : {}),
  });
}

function sendJsonIfOpen(
  socket: WebSocket,
  payload: Record<string, unknown>
): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function sendBinaryIfOpen(socket: WebSocket, frame: Buffer): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(frame, { binary: true });
    return true;
  } catch {
    return false;
  }
}

async function streamTurnFrames(params: {
  socket: WebSocket;
  turn: IngestedTabletopTurn;
  ordinal: number;
  playout: StageETtsPlayoutEvent | null;
  wireProtocol: TabletopWireProtocol;
  startSequence: number;
  chunkIntervalMs: number;
  turnMode: 'auto' | 'manual';
  trailingSilenceMs: number;
}): Promise<number> {
  const {
    socket,
    turn,
    ordinal,
    playout,
    wireProtocol,
    turnMode,
  } = params;
  const frames = slicePcm16IntoFrames(turn.pcm16, SAMPLE_RATE_HZ);
  const interval = Math.max(0, params.chunkIntervalMs);
  const streamStartAt = Date.now();
  let sequence = params.startSequence;
  const hasPlayback =
    playout !== null ||
    turn.ttsText !== undefined ||
    turn.isQuietRoomSingleTalk === true;
  const playbackText =
    playout?.ttsText ??
    turn.ttsText ??
    (turn.isQuietRoomSingleTalk ? turn.referenceText : '');
  const relStartMs = playout ? playout.startedAtMs - turn.startMs : 0;
  const relEndMs = playout ? playout.endedAtMs - turn.startMs : turn.durationMs;
  const playoutDurationMs = playout
    ? Math.max(1, playout.endedAtMs - playout.startedAtMs)
    : Math.max(1, turn.durationMs);
  let playbackStarted = false;
  let playbackEnded = false;
  let audioElapsedMs = 0;

  const currentPlayedMs = (): number =>
    Math.min(playoutDurationMs, Math.max(0, audioElapsedMs - relStartMs));

  const playbackReachedEnd = (): boolean =>
    currentPlayedMs() >= playoutDurationMs - 0.001 ||
    audioElapsedMs + 0.001 >= relEndMs;

  const sendPlaybackStarted = () => {
    if (!hasPlayback || playbackStarted || playbackEnded) return;
    playbackStarted = true;
    const remainingMs =
      relStartMs <= 0
        ? Math.max(0, Math.round(relEndMs))
        : Math.max(1, Math.round(playoutDurationMs));
    sendJsonIfOpen(socket, {
      type: 'playbackState',
      state: 'started',
      turnId: ordinal,
      remainingMs,
      hardwareTailMs: 0,
    });
  };
  const sendPlaybackProgress = () => {
    if (!hasPlayback || !playbackStarted || playbackEnded) return;
    const playedMs = currentPlayedMs();
    const ratio =
      playoutDurationMs > 0 ? playedMs / playoutDurationMs : 1;
    const characterIndex = Math.round(
      Math.max(
        0,
        Math.min(playbackText.length, ratio * playbackText.length)
      )
    );
    const audioEnded = playbackReachedEnd();
    sendJsonIfOpen(socket, {
      type: 'playback_progress',
      turnId: ordinal,
      playedMs: Math.round(playedMs),
      durationMs: Math.round(playoutDurationMs),
      text: playbackText,
      characterIndex,
      audioEnded,
    });
    if (audioEnded) {
      playbackEnded = true;
      sendJsonIfOpen(socket, {
        type: 'playbackState',
        state: 'ended',
        turnId: ordinal,
        remainingMs: 0,
      });
    }
  };
  const maybeStartPlayback = () => {
    if (!hasPlayback || playbackStarted) return;
    if (audioElapsedMs + 0.001 >= relStartMs) {
      sendPlaybackStarted();
    }
  };
  const maybeFinishPlayback = () => {
    if (!hasPlayback || !playbackStarted || playbackEnded) return;
    if (playbackReachedEnd()) {
      sendPlaybackProgress();
    }
  };
  maybeStartPlayback();
  maybeFinishPlayback();
  const resolveTelemetry = (
    frameIndex: number,
    playbackActive: boolean,
    pcmFrame: Buffer
  ): Kpa2FrameTelemetry => {
    const provided = turn.frameTelemetry?.[frameIndex];
    if (provided) return provided;
    const frameRms = computePcm16RmsAndDbfs(pcmFrame).rms;
    return {
      sileroSpeechProb: playbackActive
        ? 0.05
        : frameRms >= 0.003
          ? 0.85
          : 0.1,
      levelerGainDb: 0,
      isPlaybackActive: playbackActive,
      isVpioConverged: false,
      isImpulseClamped: false,
    };
  };
  const waitForPacing = async (index: number) => {
    if (interval <= 0) return;
    const targetAt = streamStartAt + index * interval;
    const wait = targetAt - Date.now();
    if (wait > 0) await sleep(wait);
  };

  for (let i = 0; i < frames.length; i += 1) {
    await waitForPacing(i);
    if (socket.readyState !== WebSocket.OPEN) {
      throw new Error('Live WebSocket closed while streaming audio.');
    }
    maybeStartPlayback();
    const pcmFrame = frames[i];
    if (!pcmFrame) continue;
    const frameGlobalMidMs = turn.startMs + i * 20 + 10;
    const playbackActive =
      playout !== null
        ? frameGlobalMidMs >= playout.startedAtMs &&
          frameGlobalMidMs < playout.endedAtMs
        : hasPlayback && frameGlobalMidMs >= turn.startMs;
    const telemetry = resolveTelemetry(i, playbackActive, pcmFrame);
    const frame =
      wireProtocol === 'kpa2'
        ? encodeKpa2Frame({
            pcm: pcmFrame,
            sampleRate: SAMPLE_RATE_HZ,
            sequence,
            telemetry,
          })
        : encodeKpa1Frame({
            pcm: pcmFrame,
            sampleRate: SAMPLE_RATE_HZ,
            sequence,
          });
    sequence += 1;
    if (!sendBinaryIfOpen(socket, frame)) {
      throw new Error('Failed to send binary audio frame.');
    }
    audioElapsedMs +=
      pcmFrame.length / BYTES_PER_MS_16K_MONO_PCM16;
    if (hasPlayback) {
      maybeStartPlayback();
      maybeFinishPlayback();
      if (
        !playbackEnded &&
        playbackStarted &&
        (i === frames.length - 1 || (i + 1) % 5 === 0)
      ) {
        sendPlaybackProgress();
      }
    }
  }
  if (hasPlayback) {
    maybeStartPlayback();
    maybeFinishPlayback();
  }

  if (turnMode === 'auto' && params.trailingSilenceMs > 0) {
    const silencePcm = Buffer.alloc(KPA_FRAME_BYTES_16K);
    const silenceFrames = Math.ceil(params.trailingSilenceMs / 20);
    const silenceTelemetry: Kpa2FrameTelemetry = {
      sileroSpeechProb: 0,
      levelerGainDb: 0,
      isPlaybackActive: false,
      isVpioConverged: false,
      isImpulseClamped: false,
    };
    for (let i = 0; i < silenceFrames; i += 1) {
      await waitForPacing(frames.length + i);
      if (socket.readyState !== WebSocket.OPEN) {
        throw new Error(
          'Live WebSocket closed while streaming trailing silence.'
        );
      }
      const frame =
        wireProtocol === 'kpa2'
          ? encodeKpa2Frame({
              pcm: silencePcm,
              sampleRate: SAMPLE_RATE_HZ,
              sequence,
              telemetry: silenceTelemetry,
            })
          : encodeKpa1Frame({
              pcm: silencePcm,
              sampleRate: SAMPLE_RATE_HZ,
              sequence,
            });
      sequence += 1;
      if (!sendBinaryIfOpen(socket, frame)) {
        throw new Error('Failed to send trailing silence frame.');
      }
    }
  }

  if (
    !sendJsonIfOpen(socket, {
      type: turnMode === 'manual' ? 'activityEnd' : 'audioStreamEnd',
    })
  ) {
    throw new Error('Failed to send end-of-turn frame.');
  }
  return sequence;
}

function waitForTurnCompletion(
  collector: ActiveTurnCollector,
  timeoutMs: number
): Promise<{ completed: boolean; timedOut: boolean }> {
  if (collector.completed) {
    return Promise.resolve({ completed: true, timedOut: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      collector.resolveComplete = null;
      resolve({ completed: false, timedOut: true });
    }, Math.max(1, timeoutMs));
    collector.resolveComplete = (info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      collector.resolveComplete = null;
      resolve(info);
    };
  });
}

async function closeWebSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  if (socket.readyState === WebSocket.CONNECTING) {
    try {
      socket.terminate();
    } catch {
      // ignore terminate race
    }
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch {
        // ignore terminate race
      }
      done();
    }, 500);
    timer.unref?.();
    socket.once('close', done);
    try {
      socket.close(1000, 'replay complete');
    } catch {
      try {
        socket.terminate();
      } catch {
        // ignore terminate race
      }
      done();
    }
  });
}

function applyTelemetry(
  collector: ActiveTurnCollector,
  telemetry: unknown
): void {
  if (!isRecord(telemetry)) return;
  if (
    typeof telemetry.sttLagMs === 'number' &&
    Number.isFinite(telemetry.sttLagMs)
  ) {
    collector.sttLatencyMs = telemetry.sttLagMs;
  }
  if (
    typeof telemetry.e2eMs === 'number' &&
    Number.isFinite(telemetry.e2eMs)
  ) {
    collector.e2eLatencyMs = telemetry.e2eMs;
  }
  if (
    typeof telemetry.guardrailRejectCount === 'number' &&
    Number.isFinite(telemetry.guardrailRejectCount)
  ) {
    collector.telemetryGuardrailRejectCount = Math.max(
      collector.telemetryGuardrailRejectCount ?? 0,
      Math.trunc(telemetry.guardrailRejectCount)
    );
  }
}

async function runLiveReplay(
  session: IngestedTabletopSession,
  options: TabletopReplayOptions,
  settings: ResolvedReplaySettings,
  gatheringAnalysis: GatheringAnalysis,
  erleSamples: TabletopReplayResult['erleSamples']
): Promise<TabletopReplayResult> {
  const warnings = [...session.warnings];
  const runtimeOwned = !options.existingRuntime;
  let runtime: LiveEvalRuntime | null = options.existingRuntime ?? null;
  let ws: WebSocket | null = null;
  try {
    if (!runtime) {
      runtime = await createReplayRuntime(options);
    }
    const url = buildReplayUrl(runtime.baseWsUrl, session, settings);
    ws = new WebSocket(url);
    const socket = ws;

    let readySettled = false;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    let readyResolve: (() => void) | null = null;
    let readyReject: ((err: Error) => void) | null = null;
    const readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const finishReadySuccess = () => {
      if (readySettled) return;
      readySettled = true;
      if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      readyResolve?.();
    };
    const finishReadyFailure = (message: string) => {
      if (readySettled) return;
      readySettled = true;
      if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      readyReject?.(new Error(message));
    };
    readyTimer = setTimeout(() => {
      finishReadyFailure(
        `Timed out waiting for ready frame after ${settings.readyTimeoutMs}ms.`
      );
    }, settings.readyTimeoutMs);

    let active: ActiveTurnCollector | null = null;
    let fatalError: string | null = null;
    let socketClosedError: string | null = null;
    const expiredServerTurnIds = new Set<number>();

    const resolveActiveCompletion = (info: {
      completed: boolean;
      timedOut: boolean;
    }) => {
      const collector = active;
      if (!collector) return;
      if (info.completed) collector.completed = true;
      const resolver = collector.resolveComplete;
      collector.resolveComplete = null;
      if (resolver) resolver(info);
    };

    const handleIncomingFrame = (parsed: Record<string, unknown>) => {
      const type = typeof parsed.type === 'string' ? parsed.type : '';
      if (type === 'ready') {
        finishReadySuccess();
        return;
      }
      if (type === 'error') {
        const message =
          typeof parsed.error === 'string'
            ? parsed.error
            : 'Live session error';
        const fatal = parsed.fatal === true;
        if (fatal) {
          fatalError = message;
          if (!readySettled) finishReadyFailure(message);
        }
        if (active) {
          active.error = message;
          if (fatal) {
            resolveActiveCompletion({ completed: false, timedOut: false });
          }
        }
        return;
      }
      if (type === 'health') {
        const code = typeof parsed.code === 'string' ? parsed.code : '';
        if (active && code) active.healthCodes.push(code);
        return;
      }
      if (type === 'devTelemetry') {
        if (active) applyTelemetry(active, parsed.telemetry);
        return;
      }
      if (!active) return;
      if (TURN_SCOPED_FRAME_TYPES.has(type)) {
        const rawTurnId = parsed.turnId;
        if (
          typeof rawTurnId === 'number' &&
          Number.isFinite(rawTurnId) &&
          Number.isInteger(rawTurnId) &&
          rawTurnId > 0
        ) {
          if (expiredServerTurnIds.has(rawTurnId)) return;
          if (active.boundServerTurnId === null) {
            active.boundServerTurnId = rawTurnId;
          } else if (active.boundServerTurnId !== rawTurnId) {
            return;
          }
        }
      }
      if (type === 'inputTranscript') {
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        const provisional = parsed.provisional === true;
        if (provisional) {
          if (text.trim().length > 0) {
            active.provisionalTexts.push(text);
            if (active.isQuietRoomSingleTalk) {
              active.phantomTokens.push(text);
            }
          }
        } else {
          if (text.length > 0) active.finalInputText += text;
          if (active.isQuietRoomSingleTalk && text.trim().length > 0) {
            active.phantomTokens.push(text);
          }
        }
        if (
          typeof parsed.avgConfidence === 'number' &&
          Number.isFinite(parsed.avgConfidence)
        ) {
          active.inputConfidence = parsed.avgConfidence;
        }
        return;
      }
      if (type === 'outputTranscript') {
        const replaceText = parsed.replaceText;
        if (typeof replaceText === 'string' && replaceText.length > 0) {
          active.outputText = replaceText;
        } else {
          const text = typeof parsed.text === 'string' ? parsed.text : '';
          if (text.length > 0) active.outputText += text;
        }
        return;
      }
      if (type === 'turnComplete') {
        if (
          typeof parsed.avgConfidence === 'number' &&
          Number.isFinite(parsed.avgConfidence) &&
          active.inputConfidence === null
        ) {
          active.inputConfidence = parsed.avgConfidence;
        }
        applyTelemetry(active, parsed.telemetry);
        active.completed = true;
        resolveActiveCompletion({ completed: true, timedOut: false });
        return;
      }
      if (type === 'bargeIn') {
        active.bargeInReceived = true;
        return;
      }
      if (type === 'guardrail_event') {
        const action =
          typeof parsed.action === 'string' ? parsed.action : '';
        if (action !== 'fallback') active.guardrailRejectCount += 1;
        return;
      }
    };

    socket.on('open', () => {
      sendJsonIfOpen(socket, {
        type: 'sessionInit',
        recentContext: [],
        devConfig: { emitTurnTelemetry: true },
      });
    });
    socket.on('message', (raw: unknown, isBinary: boolean) => {
      if (isBinary) return;
      let parsedUnknown: unknown;
      try {
        parsedUnknown = JSON.parse(decodeWsMessageText(raw));
      } catch {
        return;
      }
      if (!isRecord(parsedUnknown)) return;
      handleIncomingFrame(parsedUnknown);
    });
    socket.on('error', (err: Error) => {
      const message = `Live WebSocket error: ${err.message}`;
      socketClosedError = message;
      if (!readySettled) finishReadyFailure(message);
      if (active) {
        if (!active.error) active.error = message;
        resolveActiveCompletion({ completed: false, timedOut: false });
      }
    });
    socket.on('close', (code: number, reason: Buffer) => {
      const reasonText = reason.length > 0 ? reason.toString('utf8') : '';
      const message = `Live WebSocket closed (code=${code}${
        reasonText ? `, reason=${reasonText}` : ''
      })`;
      if (!socketClosedError) socketClosedError = message;
      if (!readySettled) {
        finishReadyFailure(fatalError ?? socketClosedError);
      }
      if (active) {
        if (!active.error) {
          active.error = fatalError ?? socketClosedError;
        }
        resolveActiveCompletion({ completed: false, timedOut: false });
      }
    });

    await readyPromise;

    const observations: TurnReplayObservation[] = [];
    let sequence = 1;
    for (let index = 0; index < session.turns.length; index += 1) {
      const turn = session.turns[index];
      if (!turn) continue;
      const ordinal = index + 1;
      const collector: ActiveTurnCollector = {
        turnId: turn.turnId,
        boundServerTurnId: null,
        isQuietRoomSingleTalk: turn.isQuietRoomSingleTalk === true,
        provisionalTexts: [],
        finalInputText: '',
        outputText: '',
        inputConfidence: null,
        bargeInReceived: false,
        guardrailRejectCount: 0,
        telemetryGuardrailRejectCount: null,
        healthCodes: [],
        phantomTokens: [],
        sttLatencyMs: null,
        e2eLatencyMs: null,
        error: null,
        completed: false,
        resolveComplete: null,
      };
      active = collector;
      if (fatalError !== null) {
        collector.error = fatalError;
      } else if (
        socketClosedError !== null ||
        socket.readyState !== WebSocket.OPEN
      ) {
        collector.error =
          collector.error ??
          socketClosedError ??
          'Live WebSocket is not open.';
      } else {
        const playout =
          session.ttsPlayouts.find(
            (entry) => entry.turnId === turn.turnId
          ) ?? null;
        try {
          sequence = await streamTurnFrames({
            socket,
            turn,
            ordinal,
            playout,
            wireProtocol: settings.wireProtocol,
            startSequence: sequence,
            chunkIntervalMs: settings.chunkIntervalMs,
            turnMode: settings.turnMode,
            trailingSilenceMs: settings.trailingSilenceMs,
          });
        } catch (err) {
          collector.error =
            err instanceof Error ? err.message : String(err);
        }
        if (
          !collector.completed &&
          socket.readyState === WebSocket.OPEN &&
          fatalError === null
        ) {
          const completion = await waitForTurnCompletion(
            collector,
            settings.turnTimeoutMs
          );
          if (completion.timedOut) {
            collector.error = `Timed out waiting for turnComplete after ${settings.turnTimeoutMs}ms.`;
            warnings.push(`turn "${turn.turnId}": ${collector.error}`);
            if (collector.boundServerTurnId !== null) {
              expiredServerTurnIds.add(collector.boundServerTurnId);
            }
          }
        }
      }
      const gathering = gatheringAnalysis.observations[index];
      const quiet = turn.isQuietRoomSingleTalk === true;
      const phantomTokens = quiet
        ? collector.phantomTokens.filter(
            (token) => token.trim().length > 0
          )
        : [];
      const echoLeakDetected =
        quiet &&
        (phantomTokens.length > 0 ||
          collector.healthCodes.includes('echo_leak'));
      const guardrailRejectCount = Math.max(
        collector.guardrailRejectCount,
        collector.telemetryGuardrailRejectCount ?? 0
      );
      observations.push({
        turnId: turn.turnId,
        subcorpus: turn.subcorpus,
        lang: turn.lang,
        side: turn.side,
        asymmetryDb: turn.asymmetryDb,
        ambientDba: turn.ambientDba,
        durationMs: turn.durationMs,
        ...(turn.expectedDbfs !== undefined
          ? { expectedDbfs: turn.expectedDbfs }
          : {}),
        overlapOffsetMs: turn.overlapOffsetMs ?? null,
        isQuietRoomSingleTalk: quiet,
        referenceText: turn.referenceText,
        hypothesisText: collector.finalInputText,
        provisionalTexts: collector.provisionalTexts,
        outputText: collector.outputText,
        inputConfidence: collector.inputConfidence,
        sttLatencyMs: collector.sttLatencyMs,
        e2eLatencyMs: collector.e2eLatencyMs,
        bargeInReceived: collector.bargeInReceived,
        guardrailRejectCount,
        echoLeakDetected,
        phantomTokens,
        healthCodes: collector.healthCodes,
        ...(collector.error ? { error: collector.error } : {}),
        ...(turn.phoneticMeta ? { phoneticMeta: turn.phoneticMeta } : {}),
        ...(gathering ? { gathering } : {}),
      });
      active = null;
    }
    await closeWebSocket(socket);
    const timeline = copySessionTimeline(session);
    return {
      metadata: session.metadata,
      replayMode: 'live_ws',
      wireProtocol: settings.wireProtocol,
      liveModelId: settings.liveModelId,
      observations,
      voiceCloneHarvest6sMsBySpeaker: gatheringAnalysis.harvestBySpeaker,
      ttsPlayouts: timeline.ttsPlayouts,
      bargeInDucks: timeline.bargeInDucks,
      echoShieldEvents: timeline.echoShieldEvents,
      systemSamples: timeline.systemSamples,
      erleSamples,
      warnings,
    };
  } finally {
    if (ws) await closeWebSocket(ws);
    if (runtimeOwned && runtime) await runtime.close();
  }
}

export async function runTabletopReplay(
  session: IngestedTabletopSession,
  options: TabletopReplayOptions = {}
): Promise<TabletopReplayResult> {
  const settings = resolveSettings(session, options);
  const gatheringAnalysis = analyzeGathering(session);
  const erleSamples = computeErleSamples(session);
  if (settings.mode === 'offline_jsonl') {
    return runOfflineReplay(session, settings, gatheringAnalysis, erleSamples);
  }
  return runLiveReplay(
    session,
    options,
    settings,
    gatheringAnalysis,
    erleSamples
  );
}
