import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  PartnerLanguage,
  SpeakerGender,
} from '../server/shared/types/translator.ts';
import type {
  UnifiedLiveBridgeController,
  UnifiedLiveBridgeOptions,
} from '../server/unifiedLiveBridge.ts';
import { runTabletopCli } from './tabletop.ts';
import {
  encodeMonoPcm16Wav,
  validateCorpusManifest,
} from './tabletop/ingest.ts';
import type { TabletopReplayOptions } from './tabletop/replayRunner.ts';
import type {
  IngestedSessionMetadata,
  StageEBargeInDuckEvent,
  StageETtsPlayoutEvent,
  StageETurnMarkerEvent,
  TabletopAecBackend,
  TabletopComparisonReport,
  TabletopLang,
  TabletopMetricsSummary,
  TabletopPhoneticMeta,
  TabletopScorecard,
  TabletopSpeakerSide,
  TabletopSubcorpus,
} from './tabletop/types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.join(
  HERE,
  'cases',
  'tabletop-manifest.template.json'
);
const STAGE_E_SAMPLE_DIR = path.join(
  HERE,
  'tabletop',
  'fixtures',
  'stage-e-sample'
);
const STAGE_E_SAMPLE_TURNS = path.join(STAGE_E_SAMPLE_DIR, 'turns.jsonl');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function synthSinePcm16(
  freqHz: number,
  durationMs: number,
  rmsDbfs: number,
  sampleRate = 16000
): Buffer {
  const sampleCount = Math.round((durationMs / 1000) * sampleRate);
  const buffer = Buffer.alloc(sampleCount * 2);
  const amplitude = Math.SQRT2 * Math.pow(10, rmsDbfs / 20);
  for (let i = 0; i < sampleCount; i += 1) {
    const t = i / sampleRate;
    const value = Math.max(
      -1,
      Math.min(1, amplitude * Math.sin(2 * Math.PI * freqHz * t))
    );
    buffer.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return buffer;
}

async function invokeCli(
  args: string[],
  replayOptionsOverride?: Partial<TabletopReplayOptions>
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runTabletopCli(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...(replayOptionsOverride ? { replayOptionsOverride } : {}),
  });
  return { code, stdout, stderr };
}

function readJsonFile(filePath: string): unknown {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return parsed;
}

const PASSING_METRICS: TabletopMetricsSummary = {
  perLangSide: [],
  nearErrorRateAt0Db: 0.01,
  cleanSpeechErrorRate: 0.01,
  farErrorRateAtMinus12Db: 0.05,
  farErrorRateAtMinus18Db: 0.1,
  farSideAsymmetryDelta: 0.09,
  thaiFiveToneAccuracy: 1,
  thaiFiveToneCount: 10,
  thaiVoicedStopSurvival: 1,
  thaiVoicedStopDevoicingRate: 0,
  thaiVoicedStopCount: 10,
  thaiFinalParticleRecallAtMinus12Db: 0.95,
  thaiFinalParticleExpectedCount: 20,
  thaiFinalParticleMatchedCount: 19,
  estonianQ2Q3Accuracy: 0.9,
  estonianQ2Q3ErrorRate: 0.1,
  estonianQ2Q3Count: 10,
  firstSyllableDeletionRate: 0,
  firstSyllableTurnCount: 10,
  shortTurnDropRateAtMinus12Db: 0.01,
  shortTurnCountAtMinus12Db: 10,
  shortTurnDropRateAtMinus18Db: 0.02,
  shortTurnCountAtMinus18Db: 10,
  singleTalkErleDb: 40,
  erleIntervalCount: 2,
  quietRoomEchoLeakRate: 0,
  quietRoomTtsTurnCount: 4,
  quietRoomEchoLeakCount: 0,
  halfDuplexFallbackRate: 0,
  halfDuplexFallbackEventCount: 0,
  doubleTalkFirstWordSurvival: 0.95,
  doubleTalkTurnCount: 20,
  localTierADuckingLatencyP50Ms: 30,
  localTierADuckingLatencyP95Ms: 50,
  localTierADuckingCount: 5,
  sttLatencyP50Ms: 250,
  sttLatencyP95Ms: 500,
  e2eLatencyP50Ms: 600,
  e2eLatencyP95Ms: 900,
  gatheringF0ValidCoverage: 0.95,
  gatheringF0EligibleCount: 20,
  gatheringF0MaeHz: 1.5,
  gatheringGenderAccuracy: 0.97,
  gatheringGenderCount: 20,
  voiceCloneHarvest6sMedianMs: 8000,
  dspDelayMs: 1.0,
  clientCpuMeanPct: 2.0,
  clientCpuP95Pct: 2.8,
  worstThermalState: 'nominal',
  nominalThermalRate: 1,
  systemSampleCount: 30,
};

function makeScorecardFixture(options: {
  sessionId: string;
  stageLabel: string;
  buildVersion: string;
  aecBackend: TabletopAecBackend;
  metrics?: Partial<TabletopMetricsSummary>;
}): TabletopScorecard {
  const metadata: IngestedSessionMetadata = {
    sourceKind: 'stage_e_folder',
    sourcePath: `/tmp/${options.sessionId}`,
    sessionId: options.sessionId,
    recordedAt: '2026-12-30T00:00:00.000Z',
    buildVersion: options.buildVersion,
    stageLabel: options.stageLabel,
    aecBackend: options.aecBackend,
    sampleRateHz: 16000,
  };
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
    replayMode: 'offline_jsonl',
    wireProtocol: 'kpa2',
    liveModelId: 'soniox_gemini_polish',
    metrics: {
      ...PASSING_METRICS,
      ...(options.metrics ?? {}),
    },
    gates: [],
    verdict: 'INCOMPLETE',
    summaryCounts: { passed: 0, failed: 0, na: 0 },
    warnings: [],
  };
}

function writeBaselineFixture(filePath: string): void {
  const fixture = makeScorecardFixture({
    sessionId: 'baseline-session',
    stageLabel: 'Stage E Baseline',
    buildVersion: '1.9.128',
    aecBackend: 'vpio_voiceChat',
    metrics: {
      nearErrorRateAt0Db: 1,
      cleanSpeechErrorRate: 1,
      farErrorRateAtMinus18Db: 0.5,
      estonianQ2Q3ErrorRate: 0.5,
      singleTalkErleDb: 20,
    },
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
}

interface SyntheticStageETurn {
  turnId: string;
  subcorpus: TabletopSubcorpus;
  lang: TabletopLang;
  partnerLang?: PartnerLanguage;
  side: TabletopSpeakerSide;
  asymmetryDb: number;
  ambientDba?: number;
  referenceText: string;
  hypothesisText?: string;
  durationMs: number;
  freqHz?: number;
  rmsDbfs?: number;
  speakerId?: string;
  expectedSpeakerGender?: SpeakerGender;
  groundTruthF0Hz?: number;
  expectedDbfs?: number;
  overlapOffsetMs?: number;
  phoneticMeta?: TabletopPhoneticMeta;
  sttLatencyMs?: number;
  e2eLatencyMs?: number;
  tts?: {
    ttsText: string;
    isQuietRoomSingleTalk?: boolean;
    adaptationWindowMs?: number;
    measureWindowMs?: number;
  };
  bargeDuckLatencyMs?: number;
}

function createSyntheticStageESession(rootDir: string): string {
  const dir = path.join(rootDir, 'stage-e-session');
  fs.mkdirSync(dir, { recursive: true });

  const specs: SyntheticStageETurn[] = [
    {
      turnId: 'fleurs_en_near_0db',
      subcorpus: 'fleurs',
      lang: 'en',
      partnerLang: 'en',
      side: 'near',
      asymmetryDb: 0,
      ambientDba: 32,
      referenceText: 'The quick brown fox jumps over the lazy dog.',
      hypothesisText: 'The quick brown fox jumps over the lazy dog.',
      durationMs: 2000,
      sttLatencyMs: 120,
      e2eLatencyMs: 320,
    },
    {
      turnId: 'fleurs_en_far_m12db',
      subcorpus: 'fleurs',
      lang: 'en',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: -12,
      ambientDba: 32,
      referenceText: 'The quick brown fox jumps over the lazy dog.',
      hypothesisText: 'The quick brown fox jumps over the lazy dog.',
      durationMs: 2000,
    },
    {
      turnId: 'fleurs_et_far_m18db',
      subcorpus: 'fleurs',
      lang: 'et',
      partnerLang: 'et',
      side: 'far',
      asymmetryDb: -18,
      ambientDba: 32,
      referenceText: 'Täna on ilus päikeseline päev ja me läheme mere äärde.',
      hypothesisText: 'Täna on ilus päikeseline päev ja me läheme mere äärde.',
      durationMs: 2000,
    },
    {
      turnId: 'thai_five_tone_pa',
      subcorpus: 'thai_stress',
      lang: 'th',
      partnerLang: 'en',
      side: 'near',
      asymmetryDb: 0,
      ambientDba: 30,
      referenceText: 'ปา',
      hypothesisText: 'ปา',
      durationMs: 900,
      phoneticMeta: {
        thaiFiveTone: {
          setId: 'pa_five_tone',
          targetWord: 'ปา',
          distractors: ['ป่า', 'ป้า', 'ป๊า', 'ป๋า'],
        },
      },
    },
    {
      turnId: 'thai_stop_voicing_ba',
      subcorpus: 'thai_stress',
      lang: 'th',
      partnerLang: 'en',
      side: 'near',
      asymmetryDb: 0,
      ambientDba: 30,
      referenceText: 'บา',
      hypothesisText: 'บา',
      durationMs: 900,
      phoneticMeta: {
        thaiStopVoicing: {
          targetWord: 'บา',
          category: 'voiced',
          devoicedConfusable: 'ปา',
          aspiratedConfusable: 'พา',
        },
      },
    },
    {
      turnId: 'thai_particle_khrap_m12',
      subcorpus: 'thai_stress',
      lang: 'th',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: -12,
      ambientDba: 30,
      referenceText: 'ขอบคุณครับ',
      hypothesisText: 'ขอบคุณครับ',
      durationMs: 1100,
      phoneticMeta: {
        expectedThaiFinalParticles: ['ครับ'],
      },
    },
    {
      turnId: 'estonian_q2_kalla_m12',
      subcorpus: 'estonian_quantity',
      lang: 'et',
      partnerLang: 'et',
      side: 'far',
      asymmetryDb: -12,
      ambientDba: 30,
      referenceText: 'Ta kutsus kalla õue mängima.',
      hypothesisText: 'Ta kutsus kalla õue mängima.',
      durationMs: 1500,
      phoneticMeta: {
        estonianQuantity: {
          pairId: 'kala_kalla',
          expectedQuantity: 'Q2',
          targetForm: 'kalla',
          distractorForms: ['kala'],
        },
      },
    },
    {
      turnId: 'estonian_q3_kalla_m18',
      subcorpus: 'estonian_quantity',
      lang: 'et',
      partnerLang: 'et',
      side: 'far',
      asymmetryDb: -18,
      ambientDba: 30,
      referenceText: 'Me jalutasime kalla tänaval.',
      hypothesisText: 'Me jalutasime kalla tänaval.',
      durationMs: 1500,
      phoneticMeta: {
        estonianQuantity: {
          pairId: 'kala_kalla',
          expectedQuantity: 'Q3',
          targetForm: 'kalla',
          distractorForms: ['kala'],
        },
      },
    },
    {
      turnId: 'erle_quiet_room_17s',
      subcorpus: 'erle_single_talk',
      lang: 'th',
      partnerLang: 'en',
      side: 'near',
      asymmetryDb: 0,
      ambientDba: 26,
      referenceText: 'สวัสดีค่ะ นี่คือการทดสอบเสียงพูดเดี่ยวในห้องเงียบ',
      hypothesisText: '',
      durationMs: 17000,
      speakerId: 'near_quiet',
      tts: {
        ttsText: 'สวัสดีค่ะ นี่คือการทดสอบเสียงพูดเดี่ยวในห้องเงียบ',
        isQuietRoomSingleTalk: true,
        adaptationWindowMs: 5000,
        measureWindowMs: 12000,
      },
    },
    {
      turnId: 'bargein_th_yes_kha',
      subcorpus: 'barge_in_double_talk',
      lang: 'th',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: -12,
      ambientDba: 32,
      referenceText: 'ใช่ค่ะ',
      hypothesisText: 'ใช่ค่ะ',
      durationMs: 1600,
      overlapOffsetMs: -250,
      phoneticMeta: { expectedFirstWord: 'ใช่ค่ะ' },
      tts: {
        ttsText: 'สวัสดีค่ะ ยินดีต้อนรับสู่การทดสอบเสียงแบบเต็มดูเพล็กซ์',
      },
      bargeDuckLatencyMs: 35,
    },
    {
      turnId: 'gathering_male_120hz_m46dbfs',
      subcorpus: 'gathering_f0',
      lang: 'en',
      partnerLang: 'en',
      side: 'far',
      asymmetryDb: 0,
      ambientDba: 26,
      referenceText:
        'This is a quiet gathering speaker sample for male pitch estimation at minus forty six dBFS.',
      hypothesisText:
        'This is a quiet gathering speaker sample for male pitch estimation at minus forty six dBFS.',
      durationMs: 6000,
      freqHz: 120,
      rmsDbfs: -46,
      speakerId: 'far_male_120hz',
      expectedSpeakerGender: 'male',
      groundTruthF0Hz: 120,
      expectedDbfs: -46,
    },
  ];

  const events: unknown[] = [
    {
      type: 'session_header',
      schemaVersion: 1,
      sessionId: 'stage-e-synthetic-1',
      recordedAt: '2026-12-30T10:00:00.000Z',
      buildVersion: '1.9.134-stage-f',
      stageLabel: 'Stage E Benchmark',
      deviceModel: 'iPhone17,1',
      iosVersion: '26.2',
      aecBackend: 'vpio_videoChat',
      captureProfile: 'videoChat',
      sampleRateHz: 16000,
      dspDelayMs: 1.0,
      files: {
        processedWav: 'processed.wav',
        measurementRawWav: 'measurement_raw.wav',
      },
    },
  ];
  const processedChunks: Buffer[] = [];
  let cursorMs = 0;
  for (const spec of specs) {
    const startMs = cursorMs;
    const endMs = startMs + spec.durationMs;
    processedChunks.push(
      synthSinePcm16(
        spec.freqHz ?? 440,
        spec.durationMs,
        spec.rmsDbfs ?? -55
      )
    );
    const marker: StageETurnMarkerEvent = {
      type: 'turn_marker',
      turnId: spec.turnId,
      subcorpus: spec.subcorpus,
      lang: spec.lang,
      side: spec.side,
      asymmetryDb: spec.asymmetryDb,
      startMs,
      endMs,
      referenceText: spec.referenceText,
      ...(spec.partnerLang !== undefined
        ? { partnerLang: spec.partnerLang }
        : {}),
      ...(spec.ambientDba !== undefined
        ? { ambientDba: spec.ambientDba }
        : {}),
      ...(spec.hypothesisText !== undefined
        ? { hypothesisText: spec.hypothesisText }
        : {}),
      ...(spec.speakerId !== undefined ? { speakerId: spec.speakerId } : {}),
      ...(spec.expectedSpeakerGender !== undefined
        ? { expectedSpeakerGender: spec.expectedSpeakerGender }
        : {}),
      ...(spec.groundTruthF0Hz !== undefined
        ? { groundTruthF0Hz: spec.groundTruthF0Hz }
        : {}),
      ...(spec.expectedDbfs !== undefined
        ? { expectedDbfs: spec.expectedDbfs }
        : {}),
      ...(spec.overlapOffsetMs !== undefined
        ? { overlapOffsetMs: spec.overlapOffsetMs }
        : {}),
      ...(spec.phoneticMeta !== undefined
        ? { phoneticMeta: spec.phoneticMeta }
        : {}),
      ...(spec.sttLatencyMs !== undefined
        ? { sttLatencyMs: spec.sttLatencyMs }
        : {}),
      ...(spec.e2eLatencyMs !== undefined
        ? { e2eLatencyMs: spec.e2eLatencyMs }
        : {}),
    };
    events.push(marker);
    if (spec.tts) {
      const playout: StageETtsPlayoutEvent = {
        type: 'tts_playout',
        turnId: spec.turnId,
        ttsText: spec.tts.ttsText,
        startedAtMs: startMs,
        endedAtMs: endMs,
        ...(spec.tts.isQuietRoomSingleTalk !== undefined
          ? { isQuietRoomSingleTalk: spec.tts.isQuietRoomSingleTalk }
          : {}),
        ...(spec.tts.adaptationWindowMs !== undefined
          ? { adaptationWindowMs: spec.tts.adaptationWindowMs }
          : {}),
        ...(spec.tts.measureWindowMs !== undefined
          ? { measureWindowMs: spec.tts.measureWindowMs }
          : {}),
      };
      events.push(playout);
    }
    if (spec.bargeDuckLatencyMs !== undefined) {
      const duck: StageEBargeInDuckEvent = {
        type: 'barge_in_duck',
        turnId: spec.turnId,
        speechOnsetMs: startMs + 300,
        duckAppliedMs: startMs + 300 + spec.bargeDuckLatencyMs,
        latencyMs: spec.bargeDuckLatencyMs,
        tier: 'A',
      };
      events.push(duck);
    }
    cursorMs = endMs;
  }
  events.push(
    {
      type: 'system_sample',
      tsMs: 1000,
      cpuPct: 1.6,
      thermalState: 'nominal',
    },
    {
      type: 'system_sample',
      tsMs: 5000,
      cpuPct: 2.0,
      thermalState: 'nominal',
    },
    {
      type: 'system_sample',
      tsMs: 20000,
      cpuPct: 2.4,
      thermalState: 'nominal',
    }
  );

  const processed = Buffer.concat(processedChunks);
  const measurementRaw = synthSinePcm16(440, cursorMs, -6);
  fs.writeFileSync(
    path.join(dir, 'processed.wav'),
    encodeMonoPcm16Wav(processed)
  );
  fs.writeFileSync(
    path.join(dir, 'measurement_raw.wav'),
    encodeMonoPcm16Wav(measurementRaw)
  );
  fs.writeFileSync(
    path.join(dir, 'telemetry.jsonl'),
    `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    'utf8'
  );
  return dir;
}

function createScriptedLiveManifest(rootDir: string): string {
  const dir = path.join(rootDir, 'scripted-live');
  const audioDir = path.join(dir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  const basicPcm = synthSinePcm16(440, 800, -55);
  const quietPcm = synthSinePcm16(440, 1000, -55);
  const rawPcm = synthSinePcm16(440, 1000, -6);
  const aecPcm = synthSinePcm16(440, 1000, -46);
  fs.writeFileSync(
    path.join(audioDir, 'basic.wav'),
    encodeMonoPcm16Wav(basicPcm)
  );
  fs.writeFileSync(
    path.join(audioDir, 'quiet.wav'),
    encodeMonoPcm16Wav(quietPcm)
  );
  fs.writeFileSync(
    path.join(audioDir, 'quiet_raw.wav'),
    encodeMonoPcm16Wav(rawPcm)
  );
  fs.writeFileSync(
    path.join(audioDir, 'quiet_aec.wav'),
    encodeMonoPcm16Wav(aecPcm)
  );

  const manifest = {
    schemaVersion: 1,
    name: 'tabletop-live-cli-test',
    sampleRateHz: 16000,
    buildVersion: 'cli-live-test',
    stageLabel: 'Stage F CLI Live',
    aecBackend: 'vpio_videoChat',
    defaultLiveModel: 'soniox_gemini_polish',
    turns: [
      {
        turnId: 'live_en_far_m18',
        subcorpus: 'fleurs',
        lang: 'en',
        partnerLang: 'en',
        side: 'far',
        asymmetryDb: -18,
        ambientDba: 32,
        referenceText: 'The quick brown fox jumps over the lazy dog.',
        durationMs: 800,
        sourceMode: 'mono_wav',
        monoWav: 'audio/basic.wav',
      },
      {
        turnId: 'live_th_particle_m12',
        subcorpus: 'thai_stress',
        lang: 'th',
        partnerLang: 'en',
        side: 'far',
        asymmetryDb: -12,
        ambientDba: 30,
        referenceText: 'ขอบคุณครับ',
        durationMs: 800,
        sourceMode: 'mono_wav',
        monoWav: 'audio/basic.wav',
        phoneticMeta: {
          expectedThaiFinalParticles: ['ครับ'],
        },
      },
      {
        turnId: 'live_th_bargein_m12',
        subcorpus: 'barge_in_double_talk',
        lang: 'th',
        partnerLang: 'en',
        side: 'far',
        asymmetryDb: -12,
        ambientDba: 32,
        referenceText: 'ใช่ค่ะ',
        durationMs: 800,
        sourceMode: 'mono_wav',
        monoWav: 'audio/basic.wav',
        ttsText: 'กรุณาฟังข้อความแปลนี้ให้จบก่อนนะคะ',
        overlapOffsetMs: -250,
        phoneticMeta: { expectedFirstWord: 'ใช่ค่ะ' },
      },
      {
        turnId: 'live_et_q2_m12',
        subcorpus: 'estonian_quantity',
        lang: 'et',
        partnerLang: 'et',
        side: 'far',
        asymmetryDb: -12,
        ambientDba: 30,
        referenceText: 'Ta kutsus kalla õue mängima.',
        durationMs: 800,
        sourceMode: 'mono_wav',
        monoWav: 'audio/basic.wav',
        phoneticMeta: {
          estonianQuantity: {
            pairId: 'kala_kalla',
            expectedQuantity: 'Q2',
            targetForm: 'kalla',
            distractorForms: ['kala'],
          },
        },
      },
      {
        turnId: 'live_erle_quiet',
        subcorpus: 'erle_single_talk',
        lang: 'en',
        partnerLang: 'en',
        side: 'near',
        asymmetryDb: 0,
        ambientDba: 26,
        referenceText: 'Hello quiet room echo cancellation.',
        durationMs: 1000,
        sourceMode: 'mono_wav',
        monoWav: 'audio/quiet.wav',
        measurementRawWav: 'audio/quiet_raw.wav',
        postVpioRawWav: 'audio/quiet_aec.wav',
        ttsText: 'Hello quiet room echo cancellation.',
        isQuietRoomSingleTalk: true,
        adaptationWindowMs: 200,
        measureWindowMs: 500,
      },
    ],
  };
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );
  return manifestPath;
}

function createMockConnectUnified(
  onTurnEnd: (turnOrdinal: number, opts: UnifiedLiveBridgeOptions) => void
): NonNullable<TabletopReplayOptions['connectUnified']> {
  return async (opts: UnifiedLiveBridgeOptions) => {
    let endedTurns = 0;
    let sequence = 0;
    const emitTurnEnd = () => {
      endedTurns += 1;
      onTurnEnd(endedTurns, opts);
    };
    const controller: UnifiedLiveBridgeController = {
      model: 'mock-unified-model',
      binaryAudio: opts.binaryAudio === true,
      binaryAudioCapability: {
        protocol: 'kpa1',
        version: 1,
        negotiated: opts.binaryAudio === true,
        sampleRate: 16000,
        frameHeaderBytes: 20,
        maxFrameBytes: 262164,
        maxPayloadBytes: 262144,
        maxBase64Chars: 349528,
      },
      sendBinaryAudioFrame: () => {
        sequence += 1;
        return {
          accepted: true,
          payloadBytes: 640,
          sampleRate: 16000,
          sequence,
        };
      },
      sendAudioBase64: () => {
        // no-op
      },
      sendAudioPcm16: () => {
        // no-op
      },
      onActivityEnd: () => {
        emitTurnEnd();
      },
      onAudioStreamEnd: () => {
        emitTurnEnd();
      },
      onToneUpdate: () => {
        // no-op
      },
      onGenderUpdate: () => {
        // no-op
      },
      onVoiceOutputUpdate: () => {
        // no-op
      },
      onContextSeed: () => {
        // no-op
      },
      onCancelPlayback: () => {
        // no-op
      },
      onPlaybackState: () => {
        // no-op
      },
      onPlaybackProgress: () => {
        // no-op
      },
      close: () => {
        // no-op
      },
    };
    return controller;
  };
}

function liveTranscripts(options: {
  dropThaiParticle: boolean;
}): Record<number, string | undefined> {
  return {
    1: 'The quick brown fox jumps over the lazy dog.',
    ...(options.dropThaiParticle ? {} : { 2: 'ขอบคุณครับ' }),
    3: 'ใช่ค่ะ',
    4: 'Ta kutsus kalla õue mängima.',
  };
}

function createMockForScriptedManifest(options: {
  dropThaiParticle: boolean;
}): NonNullable<TabletopReplayOptions['connectUnified']> {
  const transcripts = liveTranscripts(options);
  return createMockConnectUnified((turnOrdinal, opts) => {
    const text = transcripts[turnOrdinal];
    if (text !== undefined) {
      opts.onInputTranscript(text, turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
      opts.onOutputTranscript('translated output', turnOrdinal, {
        sourceLang: 'en',
        targetLang: 'th',
      });
    }
    opts.onTurnComplete(false, turnOrdinal, {
      sourceLang: 'en',
      targetLang: 'th',
      telemetry: { turnId: turnOrdinal, sttLagMs: 110, e2eMs: 380 },
    });
  });
}

test('run --turns and --turns-offset-ms merge rig-script turns into a Stage E folder', async (t) => {
  const dir = makeTempDir('khuu-tabletop-turns-cli-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outPath = path.join(dir, 'scorecard.json');

  const result = await invokeCli([
    'run',
    STAGE_E_SAMPLE_DIR,
    '--mode',
    'offline_jsonl',
    '--wire-protocol',
    'kpa2',
    '--turns',
    STAGE_E_SAMPLE_TURNS,
    '--turns-offset-ms',
    '0',
    '--out',
    outPath,
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const scorecard = readJsonFile(outPath) as TabletopScorecard;
  assert.equal(scorecard.metadata.sourceKind, 'stage_e_folder');
  assert.equal(scorecard.metadata.sessionId, 'stage-e-sample-001');
  assert.equal(scorecard.metadata.aecBackend, 'vpio_videoChat');
  assert.equal(scorecard.metrics.systemSampleCount, 2);
  assert.equal(scorecard.metrics.dspDelayMs, 12.5);
  assert.equal(scorecard.metrics.localTierADuckingCount, 1);
  assert.equal(scorecard.metrics.localTierADuckingLatencyP95Ms, 30);

  const offsetOutPath = path.join(dir, 'scorecard-offset.json');
  const offsetResult = await invokeCli([
    'run',
    STAGE_E_SAMPLE_DIR,
    '--mode',
    'offline_jsonl',
    '--turns',
    STAGE_E_SAMPLE_TURNS,
    '--turns-offset-ms',
    '100',
    '--out',
    offsetOutPath,
  ]);
  assert.equal(offsetResult.code, 0, offsetResult.stderr);
  const offsetScorecard = readJsonFile(offsetOutPath) as TabletopScorecard;
  assert.equal(offsetScorecard.metadata.sessionId, 'stage-e-sample-001');

  const negativeOffset = await invokeCli([
    'run',
    STAGE_E_SAMPLE_DIR,
    '--mode',
    'offline_jsonl',
    '--turns',
    STAGE_E_SAMPLE_TURNS,
    '--turns-offset-ms',
    '-1',
  ]);
  assert.equal(negativeOffset.code, 1);
  assert.equal(negativeOffset.stdout, '');
  assert.match(negativeOffset.stderr, /turns\.jsonl.*startMs -1.*>= 0/);

  const missingTurns = await invokeCli([
    'run',
    STAGE_E_SAMPLE_DIR,
    '--mode',
    'offline_jsonl',
    '--turns',
    path.join(dir, 'missing-turns.jsonl'),
  ]);
  assert.equal(missingTurns.code, 1);
  assert.ok(missingTurns.stderr.includes('Turns file not found'));

  const badOffset = await invokeCli([
    'run',
    STAGE_E_SAMPLE_DIR,
    '--mode',
    'offline_jsonl',
    '--turns',
    STAGE_E_SAMPLE_TURNS,
    '--turns-offset-ms',
    'not-a-number',
  ]);
  assert.equal(badOffset.code, 1);
  assert.equal(badOffset.stdout, '');
  assert.ok(
    badOffset.stderr.includes('--turns-offset-ms must be an integer')
  );

  const noTurns = await invokeCli([
    'run',
    STAGE_E_SAMPLE_DIR,
    '--mode',
    'offline_jsonl',
  ]);
  assert.equal(noTurns.code, 1);
  assert.ok(noTurns.stderr.includes('--turns <rig-script.jsonl>'));
});

test('--help prints CLI usage and exits 0', async () => {
  for (const args of [['--help'], ['-h'], ['run', '--help']]) {
    const result = await invokeCli(args);
    assert.equal(result.code, 0, `args=${args.join(' ')}`);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Usage:/);
    for (const token of ['run', 'compare', 'validate-manifest', 'init-manifest']) {
      assert.ok(result.stdout.includes(token), `missing ${token}`);
    }
    assert.ok(result.stdout.includes('--turns <rig-script.jsonl>'));
    assert.ok(result.stdout.includes('--turns-offset-ms <ms>'));
  }
});

test('validate-manifest validates shipped template and rejects invalid manifests', async (t) => {
  const dir = makeTempDir('khuu-tabletop-validate-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const shippedRaw: unknown = JSON.parse(
    fs.readFileSync(TEMPLATE_PATH, 'utf8')
  );
  const shippedValidation = validateCorpusManifest(shippedRaw);
  assert.equal(shippedValidation.ok, true);
  if (!shippedValidation.ok) return;
  const expectedTurnCount = shippedValidation.manifest.turns.length;

  const okResult = await invokeCli(['validate-manifest']);
  assert.equal(okResult.code, 0, okResult.stderr);
  assert.equal(okResult.stderr, '');
  assert.ok(okResult.stdout.includes('Manifest OK'));
  assert.ok(okResult.stdout.includes(`Turns: ${expectedTurnCount}`));
  assert.ok(okResult.stdout.includes('fleurs'));
  assert.ok(okResult.stdout.includes('thai_stress'));
  assert.ok(okResult.stdout.includes('fleurs/th'));

  const invalidPath = path.join(dir, 'invalid.json');
  fs.writeFileSync(
    invalidPath,
    JSON.stringify({
      schemaVersion: 2,
      name: 'bad-manifest',
      sampleRateHz: 8000,
      turns: [],
    }),
    'utf8'
  );
  const badResult = await invokeCli(['validate-manifest', invalidPath]);
  assert.equal(badResult.code, 1);
  assert.equal(badResult.stdout, '');
  assert.ok(badResult.stderr.includes('FAILED'));
  assert.ok(badResult.stderr.includes('schemaVersion'));
  assert.ok(badResult.stderr.includes('sampleRateHz'));
});

test('init-manifest writes template, refuses overwrite without --force, and overwrites with --force', async (t) => {
  const dir = makeTempDir('khuu-tabletop-init-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'nested', 'deeper', 'manifest.json');

  const initResult = await invokeCli(['init-manifest', destination]);
  assert.equal(initResult.code, 0, initResult.stderr);
  assert.equal(initResult.stderr, '');
  assert.ok(fs.existsSync(destination));
  assert.equal(
    fs.readFileSync(destination, 'utf8'),
    fs.readFileSync(TEMPLATE_PATH, 'utf8')
  );
  const initParsed: unknown = readJsonFile(destination);
  assert.equal(validateCorpusManifest(initParsed).ok, true);

  fs.writeFileSync(destination, '{"replaced":"by-user"}\n', 'utf8');
  const overwriteDenied = await invokeCli(['init-manifest', destination]);
  assert.equal(overwriteDenied.code, 1);
  assert.ok(overwriteDenied.stderr.includes('already exists'));
  assert.ok(overwriteDenied.stderr.includes('--force'));
  assert.equal(
    fs.readFileSync(destination, 'utf8'),
    '{"replaced":"by-user"}\n'
  );

  const overwriteForced = await invokeCli([
    'init-manifest',
    '--out',
    destination,
    '--force',
  ]);
  assert.equal(overwriteForced.code, 0, overwriteForced.stderr);
  assert.equal(
    fs.readFileSync(destination, 'utf8'),
    fs.readFileSync(TEMPLATE_PATH, 'utf8')
  );
});

test('run offline_jsonl ingests a synthetic Stage E folder, enriches ERLE, writes scorecard and markdown, and enforces fail-on-incomplete', async (t) => {
  const dir = makeTempDir('khuu-tabletop-offline-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionDir = createSyntheticStageESession(dir);
  const outPath = path.join(dir, 'reports', 'nested', 'scorecard.json');
  const markdownPath = path.join(dir, 'reports', 'nested', 'scorecard.md');

  const result = await invokeCli([
    'run',
    sessionDir,
    '--mode',
    'offline_jsonl',
    '--wire-protocol',
    'kpa2',
    '--out',
    outPath,
    '--markdown-out',
    markdownPath,
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.startsWith('# Khuu Tabletop Audio Scorecard'));
  assert.ok(result.stdout.includes('Verdict:'));
  assert.ok(fs.existsSync(outPath));
  assert.ok(fs.existsSync(markdownPath));
  assert.equal(fs.readFileSync(markdownPath, 'utf8'), result.stdout);

  const scorecard = readJsonFile(outPath) as TabletopScorecard;
  assert.equal(scorecard.schemaVersion, 1);
  assert.equal(scorecard.metadata.sourceKind, 'stage_e_folder');
  assert.equal(scorecard.metadata.sessionId, 'stage-e-synthetic-1');
  assert.equal(scorecard.replayMode, 'offline_jsonl');
  assert.equal(scorecard.wireProtocol, 'kpa2');
  assert.equal(scorecard.liveModelId, 'soniox_gemini_polish');
  assert.equal(scorecard.verdict, 'INCOMPLETE');
  assert.equal(scorecard.summaryCounts.failed, 0);

  assert.equal(scorecard.metrics.thaiFiveToneAccuracy, 1);
  assert.equal(scorecard.metrics.thaiVoicedStopSurvival, 1);
  assert.equal(scorecard.metrics.thaiFinalParticleRecallAtMinus12Db, 1);
  assert.equal(scorecard.metrics.estonianQ2Q3Accuracy, 1);
  assert.equal(scorecard.metrics.quietRoomEchoLeakRate, 0);
  assert.equal(scorecard.metrics.halfDuplexFallbackRate, 0);
  assert.equal(scorecard.metrics.doubleTalkFirstWordSurvival, 1);
  assert.equal(scorecard.metrics.localTierADuckingCount, 1);
  assert.equal(scorecard.metrics.localTierADuckingLatencyP95Ms, 35);
  assert.equal(scorecard.metrics.gatheringF0EligibleCount, 1);
  assert.ok(
    scorecard.metrics.gatheringF0MaeHz !== null &&
      scorecard.metrics.gatheringF0MaeHz < 3
  );
  assert.equal(scorecard.metrics.gatheringGenderAccuracy, 1);
  assert.equal(scorecard.metrics.worstThermalState, 'nominal');
  assert.equal(scorecard.metrics.nominalThermalRate, 1);
  assert.equal(scorecard.metrics.systemSampleCount, 3);
  assert.equal(scorecard.metrics.dspDelayMs, 1);

  // ERLE is added by enrichReplayWithErle from the 17 s quiet-room raw/AEC slices.
  assert.equal(scorecard.metrics.erleIntervalCount, 1);
  assert.ok(
    scorecard.metrics.singleTalkErleDb !== null &&
      scorecard.metrics.singleTalkErleDb > 40 &&
      scorecard.metrics.singleTalkErleDb < 56,
    `unexpected ERLE ${String(scorecard.metrics.singleTalkErleDb)}`
  );
  const erleGate = scorecard.gates.find(
    (gate) => gate.id === 'single_talk_erle'
  );
  assert.ok(erleGate);
  assert.equal(erleGate.status, 'PASS');

  const failIncompleteResult = await invokeCli([
    'run',
    '--source',
    sessionDir,
    '--mode',
    'offline_jsonl',
    '--fail-on-incomplete',
  ]);
  assert.equal(failIncompleteResult.code, 2);
});

test('run live_ws with mocked connectUnified evaluates baseline comparison and fail-on-block exit codes', async (t) => {
  const dir = makeTempDir('khuu-tabletop-live-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifestPath = createScriptedLiveManifest(dir);
  const baselinePath = path.join(dir, 'baseline.json');
  writeBaselineFixture(baselinePath);

  const passOutPath = path.join(dir, 'pass', 'scorecard.json');
  const passMarkdownPath = path.join(dir, 'pass', 'report.md');
  const passComparisonPath = path.join(dir, 'pass', 'comparison.json');
  const passResult = await invokeCli(
    [
      'run',
      manifestPath,
      '--mode',
      'live_ws',
      '--wire-protocol',
      'kpa1',
      '--live-model',
      'soniox_gemini_polish',
      '--turn-mode',
      'auto',
      '--trailing-silence-ms',
      '0',
      '--ready-timeout-ms',
      '3000',
      '--turn-timeout-ms',
      '1000',
      '--baseline',
      baselinePath,
      '--out',
      passOutPath,
      '--markdown-out',
      passMarkdownPath,
      '--comparison-out',
      passComparisonPath,
      '--fail-on-block',
    ],
    {
      connectUnified: createMockForScriptedManifest({
        dropThaiParticle: false,
      }),
      chunkIntervalMs: 0,
    }
  );
  assert.equal(passResult.code, 0, passResult.stderr);
  assert.ok(
    passResult.stdout.startsWith('# Khuu Tabletop A/B Scorecard Comparison')
  );
  const passScorecard = readJsonFile(passOutPath) as TabletopScorecard;
  assert.equal(passScorecard.metadata.sourceKind, 'scripted_manifest');
  assert.equal(passScorecard.replayMode, 'live_ws');
  assert.equal(passScorecard.liveModelId, 'soniox_gemini_polish');
  assert.notEqual(passScorecard.verdict, 'BLOCK');
  assert.equal(passScorecard.metrics.thaiFinalParticleRecallAtMinus12Db, 1);
  assert.equal(passScorecard.metrics.estonianQ2Q3Accuracy, 1);
  assert.equal(passScorecard.metrics.farErrorRateAtMinus18Db, 0);
  assert.equal(passScorecard.metrics.doubleTalkFirstWordSurvival, 1);
  assert.equal(passScorecard.metrics.quietRoomEchoLeakRate, 0);
  assert.equal(passScorecard.metrics.erleIntervalCount, 1);
  assert.ok(
    passScorecard.metrics.singleTalkErleDb !== null &&
      passScorecard.metrics.singleTalkErleDb > 36
  );
  const passComparison = readJsonFile(
    passComparisonPath
  ) as TabletopComparisonReport;
  assert.equal(passComparison.schemaVersion, 1);
  assert.equal(passComparison.verdict, passScorecard.verdict);
  assert.equal(passComparison.baseline.stageLabel, 'Stage E Baseline');
  assert.equal(passComparison.candidate.stageLabel, 'Stage F CLI Live');
  assert.equal(fs.readFileSync(passMarkdownPath, 'utf8'), passResult.stdout);

  const failOutPath = path.join(dir, 'fail', 'scorecard.json');
  const failComparisonPath = path.join(dir, 'fail', 'comparison.json');
  const failResult = await invokeCli(
    [
      'run',
      manifestPath,
      '--mode',
      'live_ws',
      '--trailing-silence-ms',
      '0',
      '--ready-timeout-ms',
      '3000',
      '--turn-timeout-ms',
      '1000',
      '--baseline',
      baselinePath,
      '--out',
      failOutPath,
      '--comparison-out',
      failComparisonPath,
      '--fail-on-block',
    ],
    {
      connectUnified: createMockForScriptedManifest({
        dropThaiParticle: true,
      }),
      chunkIntervalMs: 0,
    }
  );
  assert.equal(failResult.code, 2, failResult.stderr);
  assert.ok(failResult.stdout.includes('Verdict: BLOCK'));
  const failScorecard = readJsonFile(failOutPath) as TabletopScorecard;
  assert.equal(failScorecard.verdict, 'BLOCK');
  assert.ok(failScorecard.summaryCounts.failed > 0);
  const particleGate = failScorecard.gates.find(
    (gate) => gate.id === 'thai_final_particle_recall'
  );
  assert.ok(particleGate);
  assert.equal(particleGate.status, 'FAIL');
  const failComparison = readJsonFile(
    failComparisonPath
  ) as TabletopComparisonReport;
  assert.equal(failComparison.verdict, 'BLOCK');
});

test('compare loads saved scorecards, renders A/B markdown, writes JSON, and enforces verdict exit codes', async (t) => {
  const dir = makeTempDir('khuu-tabletop-compare-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baselinePath = path.join(dir, 'baseline.json');
  writeBaselineFixture(baselinePath);
  const passingPath = path.join(dir, 'passing.json');
  const incompletePath = path.join(dir, 'incomplete.json');
  const blockedPath = path.join(dir, 'blocked.json');

  fs.writeFileSync(
    passingPath,
    `${JSON.stringify(
      makeScorecardFixture({
        sessionId: 'candidate-pass',
        stageLabel: 'Stage F Candidate',
        buildVersion: '1.9.134-f',
        aecBackend: 'vpio_videoChat',
      }),
      null,
      2
    )}\n`,
    'utf8'
  );
  fs.writeFileSync(
    incompletePath,
    `${JSON.stringify(
      makeScorecardFixture({
        sessionId: 'candidate-incomplete',
        stageLabel: 'Stage F Incomplete',
        buildVersion: '1.9.134-f',
        aecBackend: 'vpio_videoChat',
        metrics: { singleTalkErleDb: null, erleIntervalCount: 0 },
      }),
      null,
      2
    )}\n`,
    'utf8'
  );
  fs.writeFileSync(
    blockedPath,
    `${JSON.stringify(
      makeScorecardFixture({
        sessionId: 'candidate-blocked',
        stageLabel: 'Stage F Blocked',
        buildVersion: '1.9.134-f',
        aecBackend: 'vpio_videoChat',
        metrics: { shortTurnDropRateAtMinus12Db: 0.5 },
      }),
      null,
      2
    )}\n`,
    'utf8'
  );

  const outPath = path.join(dir, 'compare-out', 'comparison.json');
  const markdownPath = path.join(dir, 'compare-out', 'comparison.md');
  const passResult = await invokeCli([
    'compare',
    '--baseline',
    baselinePath,
    '--candidate',
    passingPath,
    '--out',
    outPath,
    '--markdown-out',
    markdownPath,
    '--fail-on-block',
    '--fail-on-incomplete',
  ]);
  assert.equal(passResult.code, 0, passResult.stderr);
  assert.equal(passResult.stderr, '');
  for (const header of [
    'Baseline',
    'Candidate',
    'Delta',
    'Ship Gate',
    'Status',
  ]) {
    assert.ok(passResult.stdout.includes(header), `missing header ${header}`);
  }
  assert.ok(passResult.stdout.includes('# Khuu Tabletop A/B Scorecard Comparison'));
  assert.ok(passResult.stdout.includes('Verdict: SHIP'));
  assert.equal(fs.readFileSync(markdownPath, 'utf8'), passResult.stdout);
  const report = readJsonFile(outPath) as TabletopComparisonReport;
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.verdict, 'SHIP');
  assert.deepEqual(report.summaryCounts, { passed: 21, failed: 0, na: 0 });
  assert.equal(report.baseline.stageLabel, 'Stage E Baseline');
  assert.equal(report.candidate.stageLabel, 'Stage F Candidate');
  assert.ok(
    report.farSideRelativeErrorReduction !== null &&
      Math.abs(report.farSideRelativeErrorReduction - 0.8) < 1e-9
  );
  assert.ok(
    report.estonianQ2Q3RelativeErrorReduction !== null &&
      Math.abs(report.estonianQ2Q3RelativeErrorReduction - 0.8) < 1e-9
  );
  assert.equal(report.erleGainDb, 20);

  const positionalPass = await invokeCli([
    'compare',
    baselinePath,
    passingPath,
  ]);
  assert.equal(positionalPass.code, 0, positionalPass.stderr);
  assert.ok(positionalPass.stdout.includes('Verdict: SHIP'));

  const incompleteFailOnIncomplete = await invokeCli([
    'compare',
    baselinePath,
    incompletePath,
    '--fail-on-incomplete',
  ]);
  assert.equal(incompleteFailOnIncomplete.code, 2);
  assert.ok(incompleteFailOnIncomplete.stdout.includes('Verdict: INCOMPLETE'));
  const incompleteFailOnBlock = await invokeCli([
    'compare',
    baselinePath,
    incompletePath,
    '--fail-on-block',
  ]);
  assert.equal(incompleteFailOnBlock.code, 0);

  const blockedFailOnBlock = await invokeCli([
    'compare',
    baselinePath,
    blockedPath,
    '--fail-on-block',
  ]);
  assert.equal(blockedFailOnBlock.code, 2);
  assert.ok(blockedFailOnBlock.stdout.includes('Verdict: BLOCK'));
  const blockedFailOnIncomplete = await invokeCli([
    'compare',
    '--baseline',
    baselinePath,
    '--candidate',
    blockedPath,
    '--fail-on-incomplete',
  ]);
  assert.equal(blockedFailOnIncomplete.code, 2);

  const invalidScorecardPath = path.join(dir, 'invalid-scorecard.json');
  fs.writeFileSync(
    invalidScorecardPath,
    JSON.stringify({ schemaVersion: 2, metadata: {}, metrics: {} }),
    'utf8'
  );
  const invalidResult = await invokeCli([
    'compare',
    baselinePath,
    invalidScorecardPath,
  ]);
  assert.equal(invalidResult.code, 1);
  assert.ok(invalidResult.stderr.includes('schemaVersion'));
});

test('CLI reports clean errors and exit code 1 for unknown commands, unknown flags, bad live models, and missing paths', async (t) => {
  const dir = makeTempDir('khuu-tabletop-errors-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifestPath = createScriptedLiveManifest(dir);

  const unknownCommand = await invokeCli(['frobnicate']);
  assert.equal(unknownCommand.code, 1);
  assert.equal(unknownCommand.stdout, '');
  assert.ok(unknownCommand.stderr.includes('unknown command'));

  const unknownFlag = await invokeCli(['validate-manifest', '--bogus']);
  assert.equal(unknownFlag.code, 1);
  assert.equal(unknownFlag.stdout, '');
  assert.ok(unknownFlag.stderr.includes('unknown flag --bogus'));

  const badLiveModel = await invokeCli([
    'run',
    manifestPath,
    '--mode',
    'offline_jsonl',
    '--live-model',
    'not-a-real-model',
  ]);
  assert.equal(badLiveModel.code, 1);
  assert.equal(badLiveModel.stdout, '');
  assert.ok(badLiveModel.stderr.includes('--live-model'));
  assert.ok(badLiveModel.stderr.includes('not-a-real-model'));

  const missingManifest = path.join(dir, 'does-not-exist.json');
  const missingSource = await invokeCli(['run', missingManifest]);
  assert.equal(missingSource.code, 1);
  assert.equal(missingSource.stdout, '');
  assert.match(missingSource.stderr, /not found|Failed|does-not-exist/);

  const missingValidate = await invokeCli([
    'validate-manifest',
    missingManifest,
  ]);
  assert.equal(missingValidate.code, 1);
  assert.equal(missingValidate.stdout, '');
  assert.ok(missingValidate.stderr.includes('failed to read manifest'));

  const missingCompare = await invokeCli([
    'compare',
    missingManifest,
    missingManifest,
  ]);
  assert.equal(missingCompare.code, 1);
  assert.equal(missingCompare.stdout, '');
  assert.ok(missingCompare.stderr.includes('Failed to read scorecard'));

  const missingBaseline = await invokeCli([
    'run',
    manifestPath,
    '--mode',
    'offline_jsonl',
    '--baseline',
    missingManifest,
  ]);
  assert.equal(missingBaseline.code, 1);
  assert.equal(missingBaseline.stdout, '');
  assert.ok(missingBaseline.stderr.includes('Failed to read scorecard'));

  const badInteger = await invokeCli([
    'run',
    manifestPath,
    '--mode',
    'offline_jsonl',
    '--chunk-interval-ms',
    '0',
  ]);
  assert.equal(badInteger.code, 1);
  assert.equal(badInteger.stdout, '');
  assert.match(badInteger.stderr, /chunk-interval-ms must be between 1 and 200/);

  const badWire = await invokeCli([
    'run',
    manifestPath,
    '--mode',
    'offline_jsonl',
    '--wire-protocol',
    'kpa9',
  ]);
  assert.equal(badWire.code, 1);
  assert.ok(badWire.stderr.includes('--wire-protocol'));
});

test('run and compare cleanly reject shallow or malformed baseline scorecard JSON with exit code 1', async (t) => {
  const dir = makeTempDir('khuu-tabletop-bad-scorecard-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifestPath = createScriptedLiveManifest(dir);

  const validFixture = makeScorecardFixture({
    sessionId: 'valid-baseline',
    stageLabel: 'Valid Baseline',
    buildVersion: '1.9.128',
    aecBackend: 'vpio_voiceChat',
  });
  const cases: Array<{ name: string; content: unknown; pattern: RegExp }> = [
    {
      name: 'shallow',
      content: {
        schemaVersion: 1,
        metadata: {},
        metrics: {},
        gates: [],
      },
      pattern: /metadata\.sessionId|summaryCounts|verdict/,
    },
    {
      name: 'wrong-metadata-type',
      content: {
        ...validFixture,
        metadata: { ...validFixture.metadata, stageLabel: 42 },
      },
      pattern: /metadata\.stageLabel/,
    },
    {
      name: 'invalid-verdict',
      content: { ...validFixture, verdict: 'MAYBE' },
      pattern: /verdict/,
    },
    {
      name: 'invalid-summary-counts',
      content: { ...validFixture, summaryCounts: { passed: -1, failed: 0, na: 0 } },
      pattern: /summaryCounts\.passed/,
    },
    {
      name: 'non-integer-summary-counts',
      content: { ...validFixture, summaryCounts: { passed: 1.5, failed: 0, na: 0 } },
      pattern: /summaryCounts\.passed/,
    },
    {
      name: 'string-clean-speech-error-rate',
      content: {
        ...validFixture,
        metrics: { ...validFixture.metrics, cleanSpeechErrorRate: '0.01' },
      },
      pattern: /metrics\.cleanSpeechErrorRate/,
    },
    {
      name: 'object-metric-value',
      content: {
        ...validFixture,
        metrics: { ...validFixture.metrics, singleTalkErleDb: { db: 40 } },
      },
      pattern: /metrics\.singleTalkErleDb/,
    },
    {
      name: 'invalid-gate-status',
      content: {
        ...validFixture,
        gates: [
          {
            id: 'single_talk_erle',
            category: 'ERLE & Echo-Leak Health',
            label: 'Single-Talk ERLE',
            targetDescription: '>= 32 dB',
            baselineValue: null,
            candidateValue: 40,
            deltaFormatted: '—',
            status: 'MAYBE',
          },
        ],
      },
      pattern: /gates\[0\]\.status/,
    },
    {
      name: 'missing-gate-label',
      content: {
        ...validFixture,
        gates: [
          {
            id: 'single_talk_erle',
            category: 'ERLE & Echo-Leak Health',
            targetDescription: '>= 32 dB',
            baselineValue: null,
            candidateValue: 40,
            deltaFormatted: '—',
            status: 'PASS',
          },
        ],
      },
      pattern: /gates\[0\]\.label/,
    },
  ];

  for (const testCase of cases) {
    const baselinePath = path.join(dir, `${testCase.name}.json`);
    fs.writeFileSync(
      baselinePath,
      `${JSON.stringify(testCase.content, null, 2)}\n`,
      'utf8'
    );
    const runResult = await invokeCli([
      'run',
      manifestPath,
      '--mode',
      'offline_jsonl',
      '--baseline',
      baselinePath,
    ]);
    assert.equal(runResult.code, 1, testCase.name);
    assert.equal(runResult.stdout, '', testCase.name);
    assert.match(runResult.stderr, testCase.pattern, testCase.name);

    const compareResult = await invokeCli([
      'compare',
      '--baseline',
      baselinePath,
      '--candidate',
      baselinePath,
    ]);
    assert.equal(compareResult.code, 1, testCase.name);
    assert.equal(compareResult.stdout, '', testCase.name);
    assert.match(compareResult.stderr, testCase.pattern, testCase.name);
  }
});
