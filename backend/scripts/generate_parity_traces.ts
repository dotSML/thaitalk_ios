#!/usr/bin/env bun
/**
 * Deterministic seeded cross-language golden trace generator.
 * Drives the real TypeScript reference state machines and writes JSONL traces
 * for the Swift `KhuuCore` parity replay suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LiveTurnBuffer } from '../src/utils/liveTurnBuffer.ts';
import { SonioxLiveTurnAssembler } from '../src/utils/sonioxLiveLogic.ts';
import {
  SpokenOutputEchoTracker,
  SpokenAudioTurnSequencer,
  detectEchoOscillation,
  classifySonioxTokenLane,
  isStrayThirdLanguageNoiseToken,
} from '../src/utils/sonioxDuplexLogic.ts';
import {
  cleanLiveTranscript,
  resolveLiveTurnLanguages,
  detectPrimaryLanguage,
} from '../src/utils/liveTranscriptLogic.ts';
import {
  GatheringSpeakerRegistry,
  SpeakerPcmRingBuffer,
  estimateSpeakerPitchHz,
  inferGenderFromPitchHz,
} from '../src/utils/gatheringLogic.ts';
import {
  createEmptySpeakerMemory,
  sanitizeSpeakerMemory,
  addVocabularyTerm,
  recordCorrection,
  removeMemoryItem,
  extractLearnedVocabForAsr,
  buildSpeakerMemoryPromptBlock,
} from '../src/utils/speakerMemoryLogic.ts';
import {
  BoundedManualPcmBuffer,
  computePcm16FrameDurationMs,
  resolveManualReadyAction,
  isMicPermissionDeniedError,
  shouldRetryGetUserMediaError,
  formatMicStartErrorMessage,
  shouldSwitchManualTurnToLocalCapture,
  hasLiveUnmutedAudioTrack,
  shouldRecreateAudioContext,
  shouldRecreateAudioContextPostMic,
  shouldFallbackToScriptProcessor,
  shouldMarkAudioContextSuspectOnTurnEnd,
  shouldKeepManualAudioFrame,
  canRescueManualTurnWithAudio,
} from '../src/utils/manualTurnResilience.ts';
import {
  normalizeRoomCode,
  isValidRoomCode,
  parseWalkieDeepLink,
  buildWalkieInviteUrl,
  resolveWalkieLanguages,
  resolveWalkieTextDirection,
  shouldUseAutoLiveDirectionForWalkie,
  shouldSendWalkieOnRelease,
  isPartnerOnlineRecently,
  isValidDeviceId,
  buildRoomAllowedUids,
  resolveMyWalkieSlot,
  mergeWalkieMessages,
  formatWalkieActionError,
} from '../src/utils/walkieLogic.ts';
import {
  LiveSpeechGate,
  coalescePcm16Base64Chunks,
  applyPcm16FadeOutBase64,
} from '../src/utils/liveSpeechGate.ts';
import { AdaptiveEchoShield, isFullDuplexLiveSession } from '../src/utils/echoShieldLogic.ts';
import { evaluateTranslationGuardrail } from '../src/utils/translationGuardrail.ts';
import {
  segmentTextWithUncertainSpans,
  needsSpaceBetweenCommittedAndProvisional,
} from '../src/utils/faceToFaceLogic.ts';

// ---------------------------------------------------------------------------
// Seeded PRNG + output plumbing
// ---------------------------------------------------------------------------

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function randInt(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function chance(rng: Rng, p: number): boolean {
  return rng() < p;
}

const SCENARIO_COUNT = 50;
const VERSION = 1;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(
  ROOT,
  'Packages',
  'KhuuCore',
  'Tests',
  'KhuuCoreTests',
  'Fixtures'
);

type TraceLine = {
  version: number;
  scenarioId: string;
  category: string;
  seed: number;
  step: number;
  inputEvent: unknown;
  expectedSnapshot: unknown;
  expectedEffects: string[];
};

function writeCategory(category: string, lines: TraceLine[]): void {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${category}.jsonl`);
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
}

function pushStep(
  out: TraceLine[],
  category: string,
  scenarioId: string,
  seed: number,
  step: number,
  inputEvent: unknown,
  expectedSnapshot: unknown,
  expectedEffects: string[]
): void {
  out.push({
    version: VERSION,
    scenarioId,
    category,
    seed,
    step,
    inputEvent,
    expectedSnapshot,
    expectedEffects,
  });
}

function scenarioId(category: string, index: number): string {
  return `${category}_${String(index).padStart(3, '0')}`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

// Deterministic integer-only PCM16 generator shared with the Swift driver.
function synthPcm16(seed: number, samples: number, period: number): Buffer {
  const buf = Buffer.alloc(samples * 2);
  let state = seed >>> 0;
  for (let i = 0; i < samples; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const noise = ((state >>> 16) % 401) - 200;
    const phase = i % period;
    const wave = phase < period / 2 ? 3000 : -3000;
    let sample = wave + noise;
    if (sample > 32767) sample = 32767;
    if (sample < -32768) sample = -32768;
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

function synthPcmEvent(fill: { seed: number; samples: number; period: number }): Buffer {
  return synthPcm16(fill.seed, fill.samples, fill.period);
}

// ---------------------------------------------------------------------------
// 1. soniox_assembler
// ---------------------------------------------------------------------------

function projectCompletedTurn(turn: any): unknown {
  if (!turn) return null;
  return {
    text: turn.text,
    unemittedInputDelta: turn.unemittedInputDelta ?? null,
    detectedLangHint: turn.detectedLangHint ?? null,
    fallbackTranslation: turn.fallbackTranslation ?? null,
    reason: turn.reason,
  };
}

function projectAssembleResult(res: any): unknown {
  if (!res) return null;
  return {
    inputDelta: res.inputDelta,
    provisionalText: res.provisionalText === undefined ? null : res.provisionalText,
    postCompleteInputDelta: res.postCompleteInputDelta ?? null,
    postCompleteLangHint: res.postCompleteLangHint ?? null,
    postCompleteSpeaker: res.postCompleteSpeaker ?? null,
    completedTurn: projectCompletedTurn(res.completedTurn),
    additionalCompletedTurns: (res.additionalCompletedTurns ?? []).map((item: any) => ({
      inputDelta: item.inputDelta,
      completedTurn: projectCompletedTurn(item.completedTurn),
      activeSpeechText: item.activeSpeechText ?? null,
      activeSpeechLangHint: item.activeSpeechLangHint ?? null,
      activeSpeechSpeaker: item.activeSpeechSpeaker ?? null,
    })),
    receivedFinalizeAck: Boolean(res.receivedFinalizeAck),
    hasActiveSpeechTokens: Boolean(res.hasActiveSpeechTokens),
    activeSpeechText: res.activeSpeechText ?? null,
    activeSpeechLangHint: res.activeSpeechLangHint ?? null,
    activeSpeechSpeaker: res.activeSpeechSpeaker ?? null,
    error: res.error ?? null,
    finalAudioProcMs: res.finalAudioProcMs ?? null,
    totalAudioProcMs: res.totalAudioProcMs ?? null,
  };
}

function effectsAssembleResult(res: any): string[] {
  if (!res) return [];
  const effects: string[] = [];
  if (res.error) effects.push('emit_error');
  if (res.inputDelta) effects.push('emit_input_delta');
  if (res.provisionalText === '') effects.push('retract_provisional');
  else if (res.provisionalText) effects.push('emit_provisional');
  if (res.completedTurn) effects.push(`complete_turn:${res.completedTurn.reason}`);
  for (const item of res.additionalCompletedTurns ?? []) {
    effects.push(`complete_turn:${item.completedTurn.reason}`);
  }
  if (res.receivedFinalizeAck) effects.push('finalize_ack');
  return effects;
}

const ASSEMBLER_TEXT_POOL = [
  'Hello',
  ' there',
  '?',
  'สวัสดี',
  'ครับ',
  ' ',
  'Tere',
  '!',
  ' iPhone 15',
  'ไป',
  ' Starbucks',
  ' 500',
  'maybe ',
  'นะ',
  'yes',
  ' ei',
  '?',
];

const ASSEMBLER_LANGS = ['', 'th', 'en', 'et', 'es'];
const ASSEMBLER_SPEAKERS = ['', '1', '2'];

function makeAssemblerToken(rng: Rng, allowBoundary: boolean): any {
  const roll = rng();
  if (allowBoundary && roll < 0.12) return { text: '<end>', is_final: true };
  if (allowBoundary && roll < 0.22) return { text: '<fin>', is_final: true };
  const text = pick(rng, ASSEMBLER_TEXT_POOL);
  const isTranslation = chance(rng, 0.15);
  const token: any = {
    text: isTranslation ? pick(rng, ['Hola', 'สวัสดี', 'Hello', ' ', 'Tere']) : text,
    is_final: chance(rng, 0.55),
  };
  if (isTranslation) token.translation_status = 'translation';
  if (chance(rng, 0.7)) {
    const lang = pick(rng, ASSEMBLER_LANGS);
    if (lang) token.language = lang;
  }
  if (chance(rng, 0.3)) {
    const lang = pick(rng, ASSEMBLER_LANGS);
    if (lang) token.source_language = lang;
  }
  if (chance(rng, 0.45)) {
    const speaker = pick(rng, ASSEMBLER_SPEAKERS);
    if (speaker) token.speaker = speaker;
  }
  if (chance(rng, 0.5)) token.confidence = round1(rng() * 0.9 + 0.05);
  if (chance(rng, 0.3)) token.start_ms = randInt(rng, 0, 4000);
  if (chance(rng, 0.3)) token.end_ms = randInt(rng, 0, 5000);
  return token;
}

function generateAssemblerTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'soniox_assembler';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 1000 + i * 17;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const turnMode = chance(rng, 0.7) ? 'auto' : 'manual';
    const partnerLang = chance(rng, 0.7) ? 'en' : 'et';
    const initialSplit = chance(rng, 0.4);
    const assembler = new SonioxLiveTurnAssembler(turnMode, partnerLang, {
      splitOnSpeakerChange: false,
    });

    const steps = randInt(rng, 4, 7);
    for (let step = 0; step < steps; step++) {
      const event: any = {
        type: 'assemblerStep',
        turnMode,
        partnerLang,
      };
      const command = pick(rng, [
        'none',
        'none',
        'none',
        'markPendingFlush',
        'clearProvisional',
        'resetTurn',
        'flushFinalizedNow',
        'forceFlushNow',
      ]);
      if (command !== 'none') event.before = command;
      let nextSplit: boolean | undefined = undefined;
      if (step === 0) nextSplit = initialSplit;
      else if (chance(rng, 0.15)) nextSplit = chance(rng, 0.5);
      if (nextSplit !== undefined) event.splitOnSpeakerChange = nextSplit;
      let commandTurn: any = null;
      let result: any = null;

      if (event.before === 'markPendingFlush') assembler.markPendingFlush();
      if (event.before === 'clearProvisional') assembler.clearProvisional();
      if (event.before === 'resetTurn') assembler.resetTurn();
      if (event.before === 'flushFinalizedNow') commandTurn = assembler.flushFinalizedNow();
      if (event.before === 'forceFlushNow') commandTurn = assembler.forceFlushNow();
      if (event.splitOnSpeakerChange !== undefined) {
        assembler.setSplitOnSpeakerChange(Boolean(event.splitOnSpeakerChange));
      }

      if (step < steps - 1 || chance(rng, 0.5)) {
        // Occasionally emit a message; keep the last step often a frame.
        const tokenCount = chance(rng, 0.15) ? 0 : randInt(rng, 1, 3);
        const tokens: any[] = [];
        for (let t = 0; t < tokenCount; t++) {
          tokens.push(makeAssemblerToken(rng, step > 0));
        }
        const message: any = { tokens };
        if (chance(rng, 0.15)) message.final_audio_proc_ms = randInt(rng, 1, 500);
        if (chance(rng, 0.15)) message.total_audio_proc_ms = randInt(rng, 1, 900);
        if (chance(rng, 0.05)) {
          message.error_code = randInt(rng, 1, 9);
          if (chance(rng, 0.5)) message.error_message = 'upstream failed';
        }
        event.message = message;
        result = assembler.pushMessage(message);
      }

      const effects = effectsAssembleResult(result);
      if (commandTurn) effects.push(`complete_turn:${commandTurn.reason}`);
      const snapshot = {
        commandTurn: projectCompletedTurn(commandTurn),
        result: projectAssembleResult(result),
        state: {
          hasPendingText: assembler.hasPendingText(),
          hasFinalizedText: assembler.hasFinalizedText(),
          hasProvisionalText: assembler.hasProvisionalText(),
        },
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 2. duplex_echo_sequencer
// ---------------------------------------------------------------------------

function serializeLane(lane: string | null): string | null {
  return lane ?? null;
}

function generateDuplexTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'duplex_echo_sequencer';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 2000 + i * 23;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    let clock = 10_000;
    const trackerPartnerLang = chance(rng, 0.7) ? 'en' : 'et';
    const tracker = new SpokenOutputEchoTracker({
      now: () => clock,
      partnerLang: trackerPartnerLang,
      tailMs: 1800,
      dropMinScore: 0.55,
    });
    const emittedAudio: Array<[number, string]> = [];
    const emittedComplete: Array<{ turnId: number; empty: boolean | null }> = [];
    const sequencer = new SpokenAudioTurnSequencer({
      emitAudio: (turnId, chunk) => emittedAudio.push([turnId, chunk]),
      emitComplete: (turnId, empty) => emittedComplete.push({ turnId, empty: empty ?? null }),
    });
    const lanes = ['th', 'partner', 'all'] as const;
    const speechLanes = ['th', 'partner'] as const;
    const phrases = [
      'สวัสดีครับ',
      'Hello there',
      'Are you sure?',
      'Sure',
      'อร่อยมาก',
      'Do you want coffee?',
      'No thanks',
      'กาแฟไหม',
      'Coffee',
      'รอสักครู่',
      'Tere',
      'Jah',
      'ไป Starbucks กันมั้ย',
      'Starbucks',
      'ขอบคุณมากครับ',
    ];

    const steps = randInt(rng, 5, 8);
    for (let step = 0; step < steps; step++) {
      emittedAudio.length = 0;
      emittedComplete.length = 0;
      const kind = pick(rng, [
        'echo',
        'echo',
        'echo',
        'echo',
        'sequencer',
        'sequencer',
        'stateless',
      ]);
      const event: any = {
        type: kind,
        trackerPartnerLang,
        initialClock: 10_000,
      };
      let result: unknown = null;
      const effects: string[] = [];

      if (kind === 'echo') {
        const op = pick(rng, [
          'advanceClock',
          'noteOutputText',
          'noteAudioEmitted',
          'noteClientPlaybackStarted',
          'noteClientPlaybackEnded',
          'notePlaybackCancelled',
          'isEchoRisk',
          'hasUnpopulatedAudio',
          'echoScore',
          'shouldDropAsEcho',
          'shouldDropCrossLaneEcho',
          'updateTuning',
          'forget',
          'reset',
        ]);
        event.op = op;
        if (op === 'advanceClock') {
          const delta = randInt(rng, 50, 1200);
          clock += delta;
          event.deltaMs = delta;
          result = clock;
        } else if (op === 'noteOutputText') {
          event.turnId = randInt(rng, 1, 3);
          event.lane = pick(rng, speechLanes);
          event.text = pick(rng, phrases);
          tracker.noteOutputText(event.turnId, event.lane, event.text);
        } else if (op === 'noteAudioEmitted') {
          event.turnId = randInt(rng, 1, 3);
          event.lane = pick(rng, speechLanes);
          event.durationMs = randInt(rng, 100, 2500);
          tracker.noteAudioEmitted(event.turnId, event.lane, event.durationMs);
        } else if (op === 'noteClientPlaybackStarted') {
          if (chance(rng, 0.7)) event.turnId = randInt(rng, 1, 3);
          if (chance(rng, 0.7)) event.remainingMs = randInt(rng, 100, 3000);
          if (chance(rng, 0.5)) event.hardwareTailMs = randInt(rng, 80, 600);
          if (chance(rng, 0.4)) event.startsInMs = randInt(rng, 0, 200);
          tracker.noteClientPlaybackStarted({
            turnId: event.turnId,
            remainingMs: event.remainingMs,
            hardwareTailMs: event.hardwareTailMs,
            startsInMs: event.startsInMs,
          });
        } else if (op === 'noteClientPlaybackEnded') {
          if (chance(rng, 0.7)) event.turnId = randInt(rng, 1, 3);
          if (chance(rng, 0.5)) event.hardwareTailMs = randInt(rng, 80, 600);
          tracker.noteClientPlaybackEnded({
            turnId: event.turnId,
            hardwareTailMs: event.hardwareTailMs,
          });
        } else if (op === 'notePlaybackCancelled') {
          tracker.notePlaybackCancelled();
        } else if (op === 'isEchoRisk') {
          event.lane = pick(rng, lanes);
          event.now = clock + randInt(rng, -100, 800);
          event.hadProvisionalActivity = chance(rng, 0.4);
          result = tracker.isEchoRisk(event.lane, event.now, event.hadProvisionalActivity);
        } else if (op === 'hasUnpopulatedAudio') {
          event.lane = pick(rng, lanes);
          event.sinceMs = clock - randInt(rng, 0, 1500);
          result = tracker.hasUnpopulatedAudio(event.lane, event.sinceMs);
        } else if (op === 'echoScore') {
          event.lane = pick(rng, lanes);
          event.text = pick(rng, phrases);
          event.sinceMs = clock - randInt(rng, 0, 2000);
          result = tracker.echoScore(event.lane, event.text, event.sinceMs);
        } else if (op === 'shouldDropAsEcho') {
          event.lane = pick(rng, lanes);
          event.text = pick(rng, phrases);
          event.sinceMs = clock - randInt(rng, 0, 2000);
          event.hadProvisionalActivity = chance(rng, 0.4);
          if (chance(rng, 0.7)) event.untilMs = clock + randInt(rng, 0, 500);
          if (chance(rng, 0.6)) event.avgConfidence = round1(rng() * 0.6 + 0.35);
          event.confidenceIsCalibrated = chance(rng, 0.5);
          result = tracker.shouldDropAsEcho(
            event.lane,
            event.text,
            event.sinceMs,
            event.hadProvisionalActivity,
            event.untilMs,
            event.avgConfidence,
            event.confidenceIsCalibrated
          );
          if (result === true) effects.push('drop_echo');
        } else if (op === 'shouldDropCrossLaneEcho') {
          event.lane = pick(rng, speechLanes);
          event.text = pick(rng, phrases);
          event.sinceMs = clock - randInt(rng, 0, 2000);
          event.hadProvisionalActivity = chance(rng, 0.4);
          if (chance(rng, 0.7)) event.untilMs = clock + randInt(rng, 0, 500);
          result = tracker.shouldDropCrossLaneEcho(
            event.lane,
            event.text,
            event.sinceMs,
            event.hadProvisionalActivity,
            event.untilMs
          );
          if (result === true) effects.push('drop_cross_lane');
        } else if (op === 'updateTuning') {
          if (chance(rng, 0.7)) event.tailMs = randInt(rng, 0, 3000);
          if (chance(rng, 0.7)) event.dropMinScore = round1(rng() * 100) / 100;
          tracker.updateTuning({ tailMs: event.tailMs, dropMinScore: event.dropMinScore });
        } else if (op === 'forget') {
          event.turnId = randInt(rng, 1, 3);
          tracker.forget(event.turnId);
        } else if (op === 'reset') {
          tracker.reset();
        }
      } else if (kind === 'sequencer') {
        const op = pick(rng, ['pushAudio', 'pushAudio', 'complete', 'cancelAll', 'reset']);
        event.op = op;
        if (op === 'pushAudio') {
          event.turnId = randInt(rng, 1, 4);
          event.chunk = `chunk-${step}-${event.turnId}`;
          sequencer.pushAudio(event.turnId, event.chunk);
        } else if (op === 'complete') {
          event.turnId = randInt(rng, 1, 4);
          event.empty = chance(rng, 0.2) ? null : chance(rng, 0.5);
          sequencer.complete(event.turnId, event.empty === null ? undefined : Boolean(event.empty));
        } else if (op === 'cancelAll') {
          result = sequencer.cancelAll();
        } else {
          sequencer.reset();
        }
        for (const [turnId, chunk] of emittedAudio) effects.push(`emit_audio:${turnId}:${chunk}`);
        for (const item of emittedComplete) {
          effects.push(`emit_complete:${item.turnId}:${item.empty === null ? 'null' : item.empty}`);
        }
        if (op === 'cancelAll') {
          for (const cancelledId of result as number[]) effects.push(`cancelled:${cancelledId}`);
        }
      } else {
        const op = pick(rng, ['detectOscillation', 'classifyToken', 'strayThirdNoise']);
        event.op = op;
        if (op === 'detectOscillation') {
          event.prevOutputText = pick(rng, phrases);
          event.nextInputText = pick(rng, phrases);
          event.elapsedMs = randInt(rng, 0, 9000);
          result = detectEchoOscillation(event.prevOutputText, event.nextInputText, event.elapsedMs);
        } else {
          const token: any = {
            text: pick(rng, ['สวัสดี', 'Hello', 'Starbucks', 'Tere', ' ', '500', 'Bonjour']),
            language: pick(rng, ['', 'th', 'en', 'et', 'fr']),
          };
          if (chance(rng, 0.5)) token.confidence = round1(rng() * 0.8 + 0.1);
          if (chance(rng, 0.3)) token.source_language = pick(rng, ['', 'th', 'en', 'et']);
          event.token = token;
          event.partnerLang = chance(rng, 0.7) ? 'en' : 'et';
          if (op === 'classifyToken') {
            result = serializeLane(classifySonioxTokenLane(token, event.partnerLang));
          } else {
            result = isStrayThirdLanguageNoiseToken(token, event.partnerLang);
          }
        }
      }

      const snapshot = {
        result,
        speakingTurnId: sequencer.speakingTurnId ?? null,
        hasQueuedAudio: sequencer.hasQueuedAudio(),
        probeEchoRiskTh: tracker.isEchoRisk('th', clock, false),
        probeEchoRiskPartner: tracker.isEchoRisk('partner', clock, false),
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 3. session_lifecycle
// ---------------------------------------------------------------------------

type CommittedTurn = {
  turnId: number;
  originalText: string;
  translatedText: string;
  sourceLang: string;
  targetLang: string;
  phonetic: string | null;
};

class TsLifecycleReducer {
  private buffer = new LiveTurnBuffer();
  private mode = 'idle';
  private committed: CommittedTurn[] = [];
  private pendingPhonetics = new Set<number>();
  private latePhoneticsDropped = 0;

  apply(event: any): { snapshot: unknown; effects: string[] } {
    const effects: string[] = [];
    switch (event.type) {
      case 'start': {
        if (event.mode === 'auto' || event.mode === 'manual') {
          this.mode = event.mode;
          this.buffer = new LiveTurnBuffer();
          this.committed = [];
          this.pendingPhonetics = new Set();
          this.latePhoneticsDropped = 0;
          effects.push('session_started');
        } else {
          effects.push('noop');
        }
        break;
      }
      case 'input': {
        if (this.mode === 'idle') effects.push('ignore_idle');
        else {
          this.buffer.appendInput(event.text, event.turnId, 0);
          effects.push(event.text ? 'input_appended' : 'noop');
        }
        break;
      }
      case 'interim': {
        if (this.mode === 'idle') effects.push('ignore_idle');
        else {
          this.buffer.setProvisionalInput(event.turnId, event.text);
          effects.push('interim_updated');
        }
        break;
      }
      case 'output': {
        if (this.mode === 'idle') effects.push('ignore_idle');
        else {
          this.buffer.appendOutput(event.text, event.turnId, 0);
          effects.push(event.text ? 'output_appended' : 'noop');
        }
        break;
      }
      case 'complete': {
        if (this.mode === 'idle') {
          effects.push('ignore_idle');
        } else {
          const completed = this.buffer.completeTurnOrDrain(
            event.turnId ?? undefined,
            false
          );
          const cleanInput = cleanLiveTranscript(completed.input);
          const cleanOutput = cleanLiveTranscript(completed.output);
          if (!cleanOutput) {
            effects.push('drop_empty');
          } else {
            const resolved = resolveLiveTurnLanguages(
              event.speaker ?? 'auto',
              cleanInput,
              cleanOutput,
              'en',
              {
                sourceLang: event.sourceLang ?? completed.sourceLang,
                targetLang: event.targetLang ?? completed.targetLang,
              }
            );
            const id = event.turnId ?? 0;
            this.committed.push({
              turnId: id,
              originalText: cleanInput || '(Spoken turn)',
              translatedText: cleanOutput,
              sourceLang: resolved.sourceLang,
              targetLang: resolved.targetLang,
              phonetic: null,
            });
            effects.push('commit_turn');
            if (resolved.targetLang === 'th') {
              this.pendingPhonetics.add(id);
              effects.push('start_phonetic');
            }
          }
        }
        break;
      }
      case 'phoneticCompleted': {
        if (this.pendingPhonetics.has(event.turnId)) {
          this.pendingPhonetics.delete(event.turnId);
          const turn = this.committed.find((item) => item.turnId === event.turnId);
          if (turn) turn.phonetic = event.phonetic;
          effects.push('phonetic_applied');
        } else {
          this.latePhoneticsDropped += 1;
          effects.push('phonetic_dropped');
        }
        break;
      }
      case 'becameIdle': {
        if (this.mode === 'idle') {
          effects.push('noop');
        } else {
          const cancelled = this.pendingPhonetics.size;
          this.buffer = new LiveTurnBuffer();
          this.pendingPhonetics.clear();
          this.mode = 'idle';
          effects.push('clear_interim', `cancel_phonetic:${cancelled}`, 'became_idle');
        }
        break;
      }
      case 'stop': {
        if (this.mode === 'idle') {
          effects.push('noop');
        } else {
          const activeCount = this.buffer.getActiveTurns().length;
          const cancelled = this.pendingPhonetics.size;
          this.buffer = new LiveTurnBuffer();
          this.pendingPhonetics.clear();
          this.mode = 'idle';
          effects.push(`discard_buffered:${activeCount}`, `cancel_phonetic:${cancelled}`, 'stop_live');
        }
        break;
      }
    }
    return { snapshot: this.snapshot(), effects };
  }

  snapshot(): unknown {
    return {
      mode: this.mode,
      buffered: this.buffer.getActiveTurns().map((turn) => ({
        turnId: turn.turnId,
        input: turn.input,
        provisionalInput: turn.provisionalInput ?? null,
        output: turn.output,
      })),
      committed: this.committed.map((turn) => ({ ...turn })),
      pendingPhonetics: Array.from(this.pendingPhonetics).sort((a, b) => a - b),
      latePhoneticsDropped: this.latePhoneticsDropped,
    };
  }
}

const LIFECYCLE_INPUTS = [
  'Hello there',
  'สวัสดีครับ',
  'Where is the station?',
  'ไป Starbucks กันมั้ย',
  'Tere hommikust',
  '<noise>',
  '   ',
  'How much is this?',
];
const LIFECYCLE_OUTPUTS = [
  'สวัสดีครับ',
  'Hello there',
  'สถานีอยู่ที่ไหน',
  'Do you want to go to Starbucks?',
  'Tere hommikust',
  '  ',
  'ราคาเท่าไหร่',
  'Tere',
];

function generateSessionLifecycleTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'session_lifecycle';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 3000 + i * 29;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const reducer = new TsLifecycleReducer();
    let activeTurn = 1;
    let nextTurn = 1;

    const steps = randInt(rng, 5, 8);
    for (let step = 0; step < steps; step++) {
      const event: any = {};
      const op = pick(rng, [
        'start',
        'input',
        'interim',
        'output',
        'complete',
        'complete',
        'phoneticCompleted',
        'becameIdle',
        'stop',
      ]);
      event.type = op;
      if (op === 'start') {
        event.mode = pick(rng, ['auto', 'manual', 'auto', 'manual', 'bogus']);
        activeTurn = nextTurn;
      } else if (op === 'input') {
        event.turnId = activeTurn;
        event.text = pick(rng, LIFECYCLE_INPUTS);
      } else if (op === 'interim') {
        event.turnId = activeTurn;
        event.text = pick(rng, ['', ' partial', 'คำว่า', ' hello', ' приготов']);
      } else if (op === 'output') {
        event.turnId = activeTurn;
        event.text = pick(rng, LIFECYCLE_OUTPUTS);
      } else if (op === 'complete') {
        event.turnId = chance(rng, 0.85) ? activeTurn : null;
        if (chance(rng, 0.6)) event.sourceLang = pick(rng, [null, 'en', 'th', 'et']);
        if (chance(rng, 0.6)) event.targetLang = pick(rng, [null, 'en', 'th', 'et']);
        if (chance(rng, 0.5)) event.speaker = pick(rng, [null, 'auto', 'en', 'th', 'et']);
        activeTurn = ++nextTurn;
      } else if (op === 'phoneticCompleted') {
        event.turnId = chance(rng, 0.75) ? activeTurn - 1 : randInt(rng, 1, activeTurn);
        if (event.turnId < 1) event.turnId = 1;
        event.phonetic = pick(rng, ['สวัดดี', 'สะ-หวัด-ดี', 'khop-khun']);
      }

      const { snapshot, effects } = reducer.apply(event);
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 4. gathering_registry
// ---------------------------------------------------------------------------

function projectProfile(p: any): unknown {
  return {
    speakerId: p.speakerId,
    label: p.label,
    customName: p.customName ?? null,
    gender: p.gender,
    estimatedPitchHz: p.estimatedPitchHz ?? null,
    geminiVoiceName: p.geminiVoiceName,
    sonioxVoiceName: p.sonioxVoiceName,
    clonedVoiceId: p.clonedVoiceId ?? null,
    voiceStatus: p.voiceStatus,
    colorIndex: p.colorIndex,
    speechDurationMs: p.speechDurationMs,
  };
}

function generateGatheringTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'gathering_registry';
  const speakerIds = ['1', '2', 'spk_1', 'spk_2', 'Guest 1', '  ', 'astronaut-name-that-is-too-long'];
  const pcmSpecs = [
    { seed: 11, samples: 640, period: 40 },
    { seed: 23, samples: 640, period: 52 },
    { seed: 37, samples: 720, period: 30 },
    { seed: 41, samples: 480, period: 64 },
    { seed: 59, samples: 640, period: 45 },
    { seed: 71, samples: 800, period: 36 },
  ];

  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 4000 + i * 31;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    let clock = 50_000;
    const registry = new GatheringSpeakerRegistry({ now: () => clock });
    const ring = new SpeakerPcmRingBuffer({ maxDurationMs: 5000, sampleRate: 8000 });

    const steps = randInt(rng, 5, 8);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, [
        'ensure',
        'record',
        'record',
        'update',
        'update',
        'markCloning',
        'markCloned',
        'markCloneFailed',
        'resolveEffective',
        'setCloneMinSpeechMs',
        'estimatePitch',
        'inferGender',
        'ringPush',
        'ringPush',
        'ringExtract',
        'ringClear',
        'reset',
      ]);
      const event: any = {
        type: op,
        initialClock: 50_000,
        ringMaxDurationMs: 5000,
        ringSampleRate: 8000,
      };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'ensure') {
        event.speakerId = pick(rng, speakerIds);
        result = projectProfile(registry.ensureSpeaker(event.speakerId));
      } else if (op === 'record') {
        event.speakerId = pick(rng, speakerIds);
        const fill = pick(rng, pcmSpecs);
        event.pcmFill = fill;
        event.sampleRate = chance(rng, 0.8) ? 8000 : 16000;
        clock += randInt(rng, 200, 900);
        event.nowMs = clock;
        const pcm = synthPcmEvent(fill);
        const rec = registry.recordSpeakerSpeech(
          event.speakerId,
          pcm,
          event.sampleRate,
          event.nowMs
        );
        result = {
          profile: projectProfile(rec.profile),
          changed: rec.changed,
          readyForClone: rec.readyForClone,
          enrollmentPcmBytes: rec.enrollmentPcm?.byteLength ?? 0,
        };
        if (rec.changed) effects.push('speaker_changed');
        if (rec.readyForClone) effects.push('ready_for_clone');
      } else if (op === 'update') {
        event.speakerId = pick(rng, speakerIds);
        if (chance(rng, 0.7)) event.customName = pick(rng, ['', '  ', 'May', 'Guest — Two']);
        if (chance(rng, 0.7)) event.gender = pick(rng, ['male', 'female', 'neutral']);
        const update: any = {};
        if (event.customName !== undefined) update.customName = event.customName;
        if (event.gender !== undefined) update.gender = event.gender;
        result = projectProfile(registry.applyUserUpdate(event.speakerId, update));
      } else if (op === 'markCloning') {
        event.speakerId = pick(rng, speakerIds);
        result = registry.markCloning(event.speakerId);
        if (result) effects.push('cloning_started');
      } else if (op === 'markCloned') {
        event.speakerId = pick(rng, speakerIds);
        event.clonedVoiceId = pick(rng, ['', 'voice_123', '  voice_abc  ']);
        result = registry.markCloned(event.speakerId, event.clonedVoiceId);
        if (result) effects.push('cloned');
      } else if (op === 'markCloneFailed') {
        event.speakerId = pick(rng, speakerIds);
        result = registry.markCloneFailed(event.speakerId);
        if (result) effects.push('clone_failed');
      } else if (op === 'resolveEffective') {
        if (chance(rng, 0.6)) event.rawSpeaker = pick(rng, speakerIds);
        clock += randInt(rng, 0, 9000);
        event.nowMs = clock;
        result = registry.resolveEffectiveSpeakerId(event.rawSpeaker, event.nowMs);
      } else if (op === 'setCloneMinSpeechMs') {
        event.ms = randInt(rng, 200, 6000);
        registry.setCloneMinSpeechMs(event.ms);
        result = null;
      } else if (op === 'estimatePitch') {
        const fill = pick(rng, pcmSpecs);
        event.pcmFill = fill;
        event.sampleRate = chance(rng, 0.8) ? 8000 : 16000;
        result = estimateSpeakerPitchHz(synthPcmEvent(fill), event.sampleRate);
        if (result !== null) effects.push('pitch_estimated');
      } else if (op === 'inferGender') {
        event.pitchHz = chance(rng, 0.2) ? null : round1(rng() * 300);
        result = inferGenderFromPitchHz(event.pitchHz);
      } else if (op === 'ringPush') {
        const fill = pick(rng, pcmSpecs);
        event.pcmFill = fill;
        event.playbackActive = chance(rng, 0.25);
        ring.pushPcm(synthPcmEvent(fill), { playbackActive: event.playbackActive });
        result = null;
      } else if (op === 'ringExtract') {
        event.startMs = randInt(rng, 0, 4000);
        event.endMs = event.startMs + randInt(rng, -50, 3000);
        const extracted = ring.extractCleanRange(event.startMs, event.endMs);
        result = { pcmBytes: extracted.pcm.byteLength, durationMs: extracted.durationMs };
      } else if (op === 'ringClear') {
        ring.clear();
        result = null;
      } else if (op === 'reset') {
        registry.reset();
        result = null;
        effects.push('registry_reset');
      }

      const profiles = registry
        .getAllProfiles()
        .slice()
        .sort((a, b) => (a.speakerId < b.speakerId ? -1 : a.speakerId > b.speakerId ? 1 : 0))
        .map(projectProfile);
      const snapshot = {
        result,
        profiles,
        ring: { totalAudioMs: ring.totalAudioMs, maxDurationMs: ring.maxDurationMs, sampleRate: ring.sampleRate },
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 5. speaker_memory
// ---------------------------------------------------------------------------

function projectMemory(memory: any): unknown {
  return {
    vocabulary: [...memory.vocabulary],
    corrections: memory.corrections.map((c: any) => ({
      heard: c.heard,
      meant: c.meant,
      lang: c.lang,
    })),
  };
}

function generateSpeakerMemoryTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'speaker_memory';
  const terms = ['Ari', 'Starbucks', 'ส้มตำ', 'Laur', 'Khao Soi', 'ok', 'you', '123', 'Tere', '  ', 'น้องพลอย'];
  const langs = ['en', 'th', 'et', 'fr'];
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 5000 + i * 37;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    let memory = createEmptySpeakerMemory();
    const steps = randInt(rng, 4, 7);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, [
        'sanitize',
        'addVocab',
        'addVocab',
        'recordCorrection',
        'recordCorrection',
        'removeVocab',
        'extractAsr',
        'promptBlock',
      ]);
      const event: any = { type: op };
      let result: unknown = null;
      if (op === 'sanitize') {
        const raw: any = {};
        if (chance(rng, 0.9)) {
          raw.vocabulary = Array.from({ length: randInt(rng, 0, 5) }, () => pick(rng, terms));
        }
        if (chance(rng, 0.9)) {
          raw.corrections = Array.from({ length: randInt(rng, 0, 3) }, () => {
            const item: any = {};
            if (chance(rng, 0.5)) item.id = pick(rng, ['', 'corr-x ', '  custom-id  ']);
            if (chance(rng, 0.9)) item.heard = pick(rng, terms);
            if (chance(rng, 0.9)) item.meant = pick(rng, terms);
            if (chance(rng, 0.8)) item.lang = pick(rng, langs);
            return item;
          });
        }
        event.raw = raw;
        memory = sanitizeSpeakerMemory(raw);
      } else if (op === 'addVocab') {
        event.term = pick(rng, terms);
        memory = addVocabularyTerm(memory, event.term);
      } else if (op === 'recordCorrection') {
        event.heard = pick(rng, terms);
        event.meant = pick(rng, terms);
        event.lang = pick(rng, ['en', 'th', 'et']);
        memory = recordCorrection(memory, {
          heard: event.heard,
          meant: event.meant,
          lang: event.lang,
        });
      } else if (op === 'removeVocab') {
        event.value = pick(rng, terms);
        memory = removeMemoryItem(memory, { kind: 'vocabulary', value: event.value });
      } else if (op === 'extractAsr') {
        event.direction = pick(rng, ['auto', 'en-th', 'th-en']);
        event.partnerLang = pick(rng, ['en', 'et']);
        result = extractLearnedVocabForAsr(memory, event.direction, event.partnerLang);
      } else {
        result = buildSpeakerMemoryPromptBlock(memory);
      }
      const snapshot = {
        memory: projectMemory(memory),
        result,
      };
      pushStep(lines, category, id, seed, step, event, snapshot, []);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 6. manual_resilience
// ---------------------------------------------------------------------------

const MANUAL_B64 = [
  Buffer.from('abcd', 'utf8').toString('base64'),
  Buffer.from([0, 1, 2, 3, 4, 5]).toString('base64'),
  Buffer.from('hello-pcm', 'utf8').toString('base64'),
  'AAA=',
  '',
  'x'.repeat(64),
];

function generateManualResilienceTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'manual_resilience';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 6000 + i * 41;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const maxDuration = pick(rng, [1000, 2000, 3000]);
    const buffer = new BoundedManualPcmBuffer(maxDuration);
    const ops = [
      'bufPush',
      'bufPush',
      'bufDrain',
      'bufSnapshot',
      'bufClear',
      'frameDuration',
      'readyAction',
      'switchLocal',
      'micDenied',
      'shouldRetry',
      'formatMicError',
      'hasLiveTrack',
      'shouldRecreate',
      'shouldRecreatePostMic',
      'shouldFallbackScript',
      'shouldMarkSuspect',
      'shouldKeepFrame',
      'canRescue',
    ] as const;

    const steps = randInt(rng, 5, 8);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ops);
      const event: any = { type: op, maxDurationMs: maxDuration };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'bufPush') {
        event.base64 = pick(rng, MANUAL_B64);
        event.frameDurationMs = pick(rng, [0, -5, 20, 120, 450, 900]);
        const out = buffer.push(event.base64, event.frameDurationMs);
        result = out;
        effects.push(out.accepted ? 'accepted' : out.overflowed ? 'overflowed' : 'rejected');
      } else if (op === 'bufDrain') {
        result = buffer.drain();
        effects.push(`drained:${(result as string[]).length}`);
      } else if (op === 'bufSnapshot') {
        result = buffer.snapshot();
      } else if (op === 'bufClear') {
        buffer.clear();
        result = null;
      } else if (op === 'frameDuration') {
        event.sampleCount = pick(rng, [-10, 0, 160, 320, 800, 1024]);
        event.sampleRate = pick(rng, [0, 8000, 16000, 24000]);
        result = computePcm16FrameDurationMs(event.sampleCount, event.sampleRate);
      } else if (op === 'readyAction') {
        event.pendingFinishAfterReady = chance(rng, 0.7);
        event.drainingOrStartingMic = chance(rng, 0.3);
        event.queuedFramesCount = pick(rng, [-1, 0, 1, 5]);
        result = resolveManualReadyAction({
          pendingFinishAfterReady: event.pendingFinishAfterReady,
          drainingOrStartingMic: event.drainingOrStartingMic,
          queuedFramesCount: event.queuedFramesCount,
        });
      } else if (op === 'switchLocal') {
        event.turnMode = pick(rng, ['auto', 'manual']);
        event.manualStop = chance(rng, 0.4);
        event.finishingTurn = chance(rng, 0.3);
        event.micPipelineActive = chance(rng, 0.7);
        result = shouldSwitchManualTurnToLocalCapture(event);
      } else if (op === 'micDenied') {
        event.err = pick(rng, [
          null,
          { name: 'NotAllowedError', message: '' },
          { name: 'Other', message: 'Permission denied by user' },
          { name: 'AbortError', message: 'busy' },
        ]);
        result = isMicPermissionDeniedError(event.err ?? null);
      } else if (op === 'shouldRetry') {
        event.err = pick(rng, [
          null,
          { name: '', message: '' },
          { name: 'NotAllowedError', message: '' },
          { name: 'NotFoundError', message: '' },
          { name: 'AbortError', message: 'aborted' },
          { name: 'RequestTimeoutError', message: 'timeout' },
          { name: 'WeirdError', message: 'x' },
        ]);
        result = shouldRetryGetUserMediaError(event.err ?? null);
      } else if (op === 'formatMicError') {
        event.err = pick(rng, [
          null,
          { name: 'NotAllowedError', message: '' },
          { name: 'NotFoundError', message: '' },
          { name: 'RequestTimeoutError', message: '' },
          { name: 'AbortError', message: '' },
        ]);
        result = formatMicStartErrorMessage(event.err ?? null);
      } else if (op === 'hasLiveTrack') {
        event.tracks = pick(rng, [
          null,
          [],
          [{ readyState: 'ended', enabled: true, muted: false }],
          [{ readyState: 'live', enabled: false, muted: false }],
          [{ readyState: 'live', enabled: true, muted: true }],
          [{ readyState: 'live', enabled: true, muted: false }],
          [{ readyState: 'ended' }, { readyState: 'live', enabled: true }],
        ]);
        result = hasLiveUnmutedAudioTrack(event.tracks);
      } else if (op === 'shouldRecreate') {
        event.state = pick(rng, [null, '', 'running', 'suspended', 'closed', 'interrupted']);
        event.previousTurnStalled = chance(rng, 0.3);
        event.wasBackgrounded = chance(rng, 0.2);
        result = shouldRecreateAudioContext(event);
      } else if (op === 'shouldRecreatePostMic') {
        event.state = pick(rng, [null, '', 'running', 'suspended', 'closed', 'interrupted']);
        result = shouldRecreateAudioContextPostMic(event.state);
      } else if (op === 'shouldFallbackScript') {
        event.framesReceived = pick(rng, [-1, 0, 1, 12]);
        event.isWorkletMode = chance(rng, 0.6);
        result = shouldFallbackToScriptProcessor(event);
      } else if (op === 'shouldMarkSuspect') {
        event.turnMode = pick(rng, ['auto', 'manual']);
        event.framesReceived = pick(rng, [-1, 0, 5, 19, 20, 25]);
        event.nonZeroFrames = pick(rng, [-1, 0, 1, 10]);
        result = shouldMarkAudioContextSuspectOnTurnEnd(event);
      } else if (op === 'shouldKeepFrame') {
        event.turnMode = pick(rng, ['auto', 'manual']);
        event.manualStop = chance(rng, 0.5);
        result = shouldKeepManualAudioFrame(event);
      } else if (op === 'canRescue') {
        event.speaker = pick(rng, ['auto', 'en', 'th']);
        event.inputAudioBase64 = pick(rng, [null, '', 'short', 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(80)]);
        result = canRescueManualTurnWithAudio(event);
      }

      const snapshot = {
        result,
        buffer: {
          length: buffer.length,
          durationMs: buffer.getDurationMs(),
          overflowed: buffer.hasOverflowed(),
          snapshot: buffer.snapshot(),
        },
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 7. walkie_logic
// ---------------------------------------------------------------------------

type WalkieRecord = { id: string; clientCreatedAtMs: number; text: string };

function projectRecords(messages: WalkieRecord[]): unknown[] {
  return messages.map((m) => ({ id: m.id, clientCreatedAtMs: m.clientCreatedAtMs, text: m.text }));
}

class TsWalkieReconciler {
  private remote: WalkieRecord[] = [];
  private optimistic: WalkieRecord[] = [];
  slot: string | null = null;
  reconnectCount = 0;

  private current(): WalkieRecord[] {
    return mergeWalkieMessages(this.remote, this.optimistic);
  }

  receiveRemoteSnapshot(incoming: WalkieRecord[]): string[] {
    this.remote = incoming.map((m) => ({ ...m }));
    return ['merge_remote'];
  }
  receiveRealtime(message: WalkieRecord): string[] {
    this.remote = this.remote.filter((m) => m.id !== message.id);
    this.remote.push({ ...message });
    return ['merge_realtime'];
  }
  receiveOptimistic(message: WalkieRecord): string[] {
    this.optimistic = this.optimistic.filter((m) => m.id !== message.id);
    this.optimistic.push({ ...message });
    return ['append_optimistic'];
  }
  acknowledge(id: string): string[] {
    const before = this.optimistic.length;
    this.optimistic = this.optimistic.filter((m) => m.id !== id);
    return before === this.optimistic.length ? ['noop'] : ['acknowledged'];
  }
  reconnect(snapshot: WalkieRecord[], slotParams: any): string[] {
    this.remote = snapshot.map((m) => ({ ...m }));
    this.slot = resolveMyWalkieSlot(slotParams) ?? null;
    this.reconnectCount += 1;
    return ['reconnect', this.slot ? `slot_${this.slot}` : 'slot_unresolved'];
  }
  reset(): string[] {
    this.remote = [];
    this.optimistic = [];
    this.slot = null;
    this.reconnectCount = 0;
    return ['reset'];
  }
  snapshot() {
    return {
      messages: projectRecords(this.current()),
      slot: this.slot ?? null,
    };
  }
}

function randRecord(rng: Rng): WalkieRecord {
  const id = pick(rng, ['m1', 'm2', 'm3', 'msg_a', 'msg_b', 'mz']);
  return {
    id,
    clientCreatedAtMs: pick(rng, [1000, 1000, 1500, 2000, 2500, 3000]),
    text: pick(rng, ['hi', 'สวัสดี', 'Tere', 'ok', '']),
  };
}

function generateWalkieTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'walkie_logic';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 7000 + i * 43;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const reconciler = new TsWalkieReconciler();
    const ops = [
      'remoteSnapshot',
      'realtime',
      'optimistic',
      'optimistic',
      'ack',
      'reconnect',
      'reset',
      'normalizeRoom',
      'isValidRoom',
      'deepLink',
      'inviteUrl',
      'walkieLanguages',
      'textDirection',
      'textDirection',
      'autoDirection',
      'sendOnRelease',
      'partnerOnline',
      'deviceIdValid',
      'allowedUids',
      'slots',
      'mergeMessages',
      'actionError',
    ] as const;

    const steps = randInt(rng, 5, 8);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ops);
      const event: any = { type: op };
      let result: unknown = null;
      let effects: string[] = [];

      if (op === 'remoteSnapshot') {
        const count = randInt(rng, 0, 4);
        const list = Array.from({ length: count }, () => randRecord(rng));
        event.messages = list;
        effects = reconciler.receiveRemoteSnapshot(list);
      } else if (op === 'realtime') {
        const message = randRecord(rng);
        event.message = message;
        effects = reconciler.receiveRealtime(message);
      } else if (op === 'optimistic') {
        const message = randRecord(rng);
        event.message = message;
        effects = reconciler.receiveOptimistic(message);
      } else if (op === 'ack') {
        event.id = pick(rng, ['m1', 'm2', 'm3', 'msg_a', 'msg_b', 'mz']);
        effects = reconciler.acknowledge(event.id);
      } else if (op === 'reconnect') {
        const snapshot = Array.from({ length: randInt(rng, 0, 3) }, () => randRecord(rng));
        const slotParams = {
          myUid: pick(rng, ['', 'u1', 'u2']),
          myDeviceId: pick(rng, ['', 'dev_aaaaaaaaaa', 'dev_bbbbbbbbbb']),
          creatorUid: pick(rng, ['', 'u1', 'u2']),
          partnerUid: pick(rng, ['', 'u1', 'u2', 'u3']),
          creatorDeviceId: pick(rng, [undefined, '', 'dev_aaaaaaaaaa']),
          partnerDeviceId: pick(rng, [undefined, '', 'dev_bbbbbbbbbb']),
          savedSlotHint: pick(rng, [undefined, null, 'creator', 'partner']),
        };
        event.snapshot = snapshot;
        event.slotParams = slotParams;
        effects = reconciler.reconnect(snapshot, slotParams);
      } else if (op === 'reset') {
        effects = reconciler.reset();
      } else if (op === 'normalizeRoom') {
        event.raw = pick(rng, [' ab-cd 123 ', 'abc123', 'ZZZZZZ', '!!', 'a-b-c-d-e-f-g']);
        result = normalizeRoomCode(event.raw);
      } else if (op === 'isValidRoom') {
        event.code = pick(rng, ['ABCDEF', 'abc123', 'ABCDE', 'ABCDEFG', 'AB CDEF', '234567']);
        result = isValidRoomCode(event.code);
      } else if (op === 'deepLink') {
        event.search = pick(rng, [
          '?mode=walkie&room=ABCDEF',
          '?mode=WALKIE&room=ab-cd-ef',
          'room=ABCDEF',
          '?mode=walkie&room=ABCD',
          '?mode=other&room=ABCDEF',
          '?mode=other&room=ZZ',
        ]);
        result = parseWalkieDeepLink(event.search);
      } else if (op === 'inviteUrl') {
        event.origin = pick(rng, ['https://khuu.example.com', 'https://khuu.example.com/', 'https://x.test///']);
        event.roomCode = pick(rng, ['abcdef', 'AB-CD-EF', '']);
        result = buildWalkieInviteUrl(event.origin, event.roomCode);
      } else if (op === 'walkieLanguages') {
        event.myLang = pick(rng, ['en', 'th', 'et']);
        event.partnerNonThaiLang = pick(rng, ['en', 'et']);
        result = resolveWalkieLanguages(event.myLang, event.partnerNonThaiLang);
      } else if (op === 'textDirection') {
        event.text = pick(rng, [
          '',
          'Hello there',
          'สวัสดีครับ',
          'ไป Grab กัน',
          'Starbucks',
          'Tere hommikust',
          '12345',
          'Hello สวัสดี',
        ]);
        event.myLang = pick(rng, ['en', 'th', 'et']);
        event.partnerNonThaiLang = pick(rng, ['en', 'et']);
        result = resolveWalkieTextDirection(event);
      } else if (op === 'autoDirection') {
        event.myLang = pick(rng, ['en', 'th', 'et']);
        event.partnerMemberLang = pick(rng, [null, 'en', 'th', 'et']);
        result = shouldUseAutoLiveDirectionForWalkie(event.myLang, event.partnerMemberLang);
      } else if (op === 'sendOnRelease') {
        event.pressDurationMs = pick(rng, [-1, 0, 250, 499, 500, 900]);
        event.wasAlreadyRecordingOnPress = chance(rng, 0.3);
        result = shouldSendWalkieOnRelease(event.pressDurationMs, event.wasAlreadyRecordingOnPress);
      } else if (op === 'partnerOnline') {
        event.lastSeenMs = pick(rng, [null, 0, 100_000, 200_000]);
        event.nowMs = 200_000;
        event.thresholdMs = pick(rng, [100_000, 150_000]);
        result = isPartnerOnlineRecently(event.lastSeenMs, event.nowMs, event.thresholdMs);
      } else if (op === 'deviceIdValid') {
        event.id = pick(rng, ['dev_abcdefghij', 'dev_ABCdefghij', 'dev_short', 'xxx_abcdefghij']);
        result = isValidDeviceId(event.id);
      } else if (op === 'allowedUids') {
        event.creatorUid = pick(rng, ['', 'u1', ' u1 ']);
        event.partnerUid = pick(rng, ['', 'u1', 'u2', ' u2 ']);
        result = buildRoomAllowedUids(event.creatorUid, event.partnerUid);
      } else if (op === 'slots') {
        event.slotParams = {
          myUid: pick(rng, ['', 'u1', 'u2', 'u3']),
          myDeviceId: pick(rng, ['', 'dev_aaaaaaaaaa', 'dev_bbbbbbbbbb', 'dev_cccccccccc']),
          creatorUid: pick(rng, ['', 'u1', 'u2']),
          partnerUid: pick(rng, ['', 'u1', 'u2']),
          creatorDeviceId: pick(rng, [undefined, '', 'dev_aaaaaaaaaa']),
          partnerDeviceId: pick(rng, [undefined, '', 'dev_bbbbbbbbbb']),
          savedSlotHint: pick(rng, [undefined, null, 'creator', 'partner']),
        };
        result = resolveMyWalkieSlot(event.slotParams);
      } else if (op === 'mergeMessages') {
        const remote = Array.from({ length: randInt(rng, 0, 3) }, () => randRecord(rng));
        const optimistic = Array.from({ length: randInt(rng, 0, 3) }, () => randRecord(rng));
        event.remote = remote;
        event.optimistic = optimistic;
        result = projectRecords(mergeWalkieMessages(remote, optimistic));
      } else if (op === 'actionError') {
        event.message = pick(rng, [
          '',
          'plain failure',
          '{"error":"permission denied"}',
          '{"error":"room full"}',
          'missing or insufficient permissions',
          'permission-denied',
        ]);
        event.fallback = 'Could not send';
        result = formatWalkieActionError(event.message ? new Error(event.message) : null, event.fallback);
      }

      const snap = reconciler.snapshot();
      const snapshot = {
        result,
        messages: snap.messages,
        slot: snap.slot,
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 8. live_speech_gate
// ---------------------------------------------------------------------------

function makeFixedBase64(tag: number, samples: number): string {
  const buf = Buffer.alloc(samples * 2);
  let state = (tag * 2654435761) >>> 0;
  for (let i = 0; i < samples; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const v = ((state >>> 20) % 4000) - 2000;
    buf.writeInt16LE(v, i * 2);
  }
  return buf.toString('base64');
}

function generateSpeechGateTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'live_speech_gate';
  const pcmPool = [0, 1, 2, 3, 4].map((i) => makeFixedBase64(i + 1, 40 + i * 20));
  const silencePool = [0, 1, 2].map((i) => makeFixedBase64(i + 100, 40 + i * 20));

  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 8000 + i * 47;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const gate = new LiveSpeechGate();
    let clock = 100_000;

    const steps = randInt(rng, 5, 9);
    let forcePreRollClear = false;
    for (let step = 0; step < steps; step++) {
      const op = forcePreRollClear
        ? pick(rng, ['reset', 'shielded'] as const)
        : pick(rng, [
            'frame',
            'frame',
            'frame',
            'frame',
            'frame',
            'config',
            'reset',
            'shielded',
            'turnCompleted',
            'coalesce',
            'fade',
          ] as const);
      forcePreRollClear = false;
      const event: any = { type: op, initialClock: 100_000 };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'config') {
        const cfg: any = {};
        if (chance(rng, 0.7)) cfg.idleRmsMin = round1(rng() * 0.02);
        if (chance(rng, 0.7)) cfg.idleFloorMult = round1(rng() * 2.5 + 0.5);
        if (chance(rng, 0.7)) cfg.playbackRmsMin = round1(rng() * 0.05);
        if (chance(rng, 0.7)) cfg.hangoverMs = randInt(rng, 0, 2500);
        if (chance(rng, 0.7)) cfg.playbackHangoverMs = randInt(rng, 0, 1500);
        if (chance(rng, 0.7)) cfg.preRollMs = pick(rng, [0, 100, 250, 400, 600]);
        event.config = chance(rng, 0.15) ? null : cfg;
        gate.updateConfig(event.config ?? undefined);
      } else if (op === 'reset') {
        gate.reset();
      } else if (op === 'shielded') {
        gate.onShielded();
      } else if (op === 'turnCompleted') {
        gate.onTurnCompleted();
      } else if (op === 'coalesce') {
        const count = randInt(rng, 1, 4);
        event.chunks = Array.from({ length: count }, () => pick(rng, pcmPool));
        event.maxBytes = pick(rng, [2, 40, 6400]);
        result = coalescePcm16Base64Chunks(event.chunks, event.maxBytes);
        effects.push(`coalesced:${(result as string[]).length}`);
      } else if (op === 'fade') {
        event.base64 = pick(rng, pcmPool);
        event.fadeMs = pick(rng, [0, 5, 15, 30]);
        event.sampleRate = pick(rng, [8000, 16000, 24000]);
        result = applyPcm16FadeOutBase64(event.base64, event.fadeMs, event.sampleRate);
        effects.push('faded');
      } else {
        clock += randInt(rng, 15, 600);
        const rejectedNoise = chance(rng, 0.15);
        const frameInput: any = {
          pcmBase64: pick(rng, pcmPool),
          silenceBase64: pick(rng, silencePool),
          samplesLength: pick(rng, [160, 320, 480, 640]),
          frameRms: chance(rng, 0.25) ? 0 : round1(rng() * 0.12 * 1000) / 1000,
          noiseFloor: round1(rng() * 0.05 * 1000) / 1000,
          isProcessorSpeech: rejectedNoise ? false : chance(rng, 0.4),
          isRejectedNoise: rejectedNoise,
          playbackActive: chance(rng, 0.35),
          nowMs: clock,
          frameDurationMs: pick(rng, [undefined, 10, 20, 40]),
          sampleRate: pick(rng, [8000, 16000, 24000]),
          whisperSafe: chance(rng, 0.4),
          aecConfirmedOn: chance(rng, 0.5),
          coalescePreRoll: chance(rng, 0.5),
          applyBoundaryFade: chance(rng, 0.5),
        };
        if (chance(rng, 0.4)) {
          const cfg: any = {};
          if (chance(rng, 0.5)) cfg.idleRmsMin = round1(rng() * 0.01);
          if (chance(rng, 0.5)) cfg.hangoverMs = randInt(rng, 0, 1000);
          if (chance(rng, 0.5)) cfg.preRollMs = pick(rng, [0, 100, 400]);
          frameInput.config = cfg;
        }
        event.input = frameInput;
        const res = gate.evaluateFrame({
          pcmBase64: frameInput.pcmBase64,
          silenceBase64: frameInput.silenceBase64,
          samples16kLength: frameInput.samplesLength,
          frameRms: frameInput.frameRms,
          noiseFloor: frameInput.noiseFloor,
          isProcessorSpeech: frameInput.isProcessorSpeech,
          isRejectedNoise: frameInput.isRejectedNoise,
          playbackActive: frameInput.playbackActive,
          now: frameInput.nowMs,
          frameDurationMs: frameInput.frameDurationMs,
          sampleRate: frameInput.sampleRate,
          whisperSafe: frameInput.whisperSafe,
          aecConfirmedOn: frameInput.aecConfirmedOn,
          coalescePreRoll: frameInput.coalescePreRoll,
          applyBoundaryFade: frameInput.applyBoundaryFade,
          config: frameInput.config,
        });
        result = {
          framesToSend: res.framesToSend,
          gateOpen: res.gateOpen,
          hasSpeechInTurn: res.hasSpeechInTurn,
        };
        effects.push(`emit_frames:${res.framesToSend.length}`, res.gateOpen ? 'gate_open' : 'gate_closed');
        if (
          !res.gateOpen &&
          res.framesToSend[0] !== frameInput.silenceBase64 &&
          res.framesToSend[0] !== frameInput.pcmBase64
        ) {
          // Boundary fade emitted: clear pre-roll on the next step so the TS pre-roll
          // append quirk can never re-flush an already-sent closing frame.
          forcePreRollClear = true;
        }
      }

      const snapshot = {
        result,
        isGateOpen: gate.isGateOpen(),
        hasSentSpeech: gate.hasSentSpeechSinceTurnReset(),
        hasRecentSpeech: gate.hasRecentSpeechActivity(clock, 5000),
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 9. echo_shield
// ---------------------------------------------------------------------------

function generateEchoShieldTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'echo_shield';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 9000 + i * 53;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const shield = new AdaptiveEchoShield();
    let clock = 10_000;
    let playbackEndedAt = 0;
    let externalEndedAt = 0;

    const steps = randInt(rng, 5, 9);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ['evaluate', 'evaluate', 'evaluate', 'evaluate', 'config', 'reset', 'fullDuplex']);
      const event: any = { type: op, initialClock: 10_000 };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'config') {
        const cfg: any = {};
        if (chance(rng, 0.8)) cfg.decayMinMs = randInt(rng, 0, 1200);
        if (chance(rng, 0.8)) cfg.decayMaxMs = randInt(rng, 0, 1600);
        event.config = chance(rng, 0.15) ? null : cfg;
        shield.updateConfig(event.config ?? undefined);
      } else if (op === 'reset') {
        shield.reset();
      } else if (op === 'fullDuplex') {
        event.turnMode = pick(rng, ['auto', 'manual']);
        event.sessionModel = pick(rng, ['soniox-gemini-polish', 'soniox-sts-v6', 'gemini-live', 'apple-offline']);
        event.aecStatus = pick(rng, ['on', 'off', 'unknown']);
        event.runtimeEchoLeak = chance(rng, 0.25);
        event.duplexMode = pick(rng, ['auto', 'full-duplex', 'half-duplex']);
        result = isFullDuplexLiveSession(event.turnMode, event.sessionModel, {
          aecStatus: event.aecStatus,
          runtimeEchoLeak: event.runtimeEchoLeak,
          duplexMode: event.duplexMode,
        });
      } else {
        clock += randInt(rng, 20, 120);
        if (chance(rng, 0.15)) playbackEndedAt = clock - randInt(rng, 0, 1500);
        if (chance(rng, 0.12)) externalEndedAt = clock - randInt(rng, 0, 1500);
        const fullDuplex = chance(rng, 0.3);
        const input: any = {
          nowMs: clock,
          turnMode: pick(rng, ['auto', 'auto', 'auto', 'manual']),
          voiceOutputMuted: chance(rng, 0.3),
          modelResponding: chance(rng, 0.3),
          modelRespondingAtMs: clock - randInt(rng, 0, 5000),
          activeLiveSourcesCount: pick(rng, [0, 0, 0, 1, 2]),
          isExternalPlaybackActive: chance(rng, 0.25),
          playbackEndedAtMs: playbackEndedAt,
          forcedHoldUntilMs: chance(rng, 0.25) ? clock + randInt(rng, 0, 400) : 0,
          frameRms: round1(rng() * 0.08 * 1000) / 1000,
          noiseFloor: round1(rng() * 0.03 * 1000) / 1000,
          frameDurationMs: pick(rng, [10, 20, 20, 40]),
          fullDuplex,
          // Non-full-duplex uses playbackEndedAtMs only in TS; the iOS shell also honors
          // externalPlaybackEndedAtMs there, so keep the unused field neutral to avoid
          // intentionally diverging stale timestamps.
          externalPlaybackEndedAtMs: fullDuplex ? externalEndedAt : 0,
        };
        event.input = input;
        const decision = shield.evaluate({
          now: input.nowMs,
          turnMode: input.turnMode,
          voiceOutputMuted: input.voiceOutputMuted,
          modelResponding: input.modelResponding,
          modelRespondingAt: input.modelRespondingAtMs,
          activeLiveSourcesCount: input.activeLiveSourcesCount,
          isExternalPlaybackActive: input.isExternalPlaybackActive,
          playbackEndedAt: input.playbackEndedAtMs,
          forcedHoldUntil: input.forcedHoldUntilMs,
          frameRms: input.frameRms,
          noiseFloor: input.noiseFloor,
          frameDurationMs: input.frameDurationMs,
          fullDuplex: input.fullDuplex,
          externalPlaybackEndedAt: input.externalPlaybackEndedAtMs,
        });
        result = decision;
        if (decision.shielded) effects.push('shield');
        if (decision.justReopened) effects.push('reopen');
      }

      pushStep(lines, category, id, seed, step, event, { result }, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 10. translation_guardrail
// ---------------------------------------------------------------------------

const GUARD_EN = [
  'Hello',
  'Where is the station?',
  'Can I have the bill please?',
  'I would like to order pad thai with extra peanuts and a cold beer.',
  'This is my first time in Bangkok and I really love the food here.',
  'Sure',
  'No',
  'Thank you very much',
  'Meet me at Ari station at 7 pm.',
  'Do you want to go to Starbucks?',
];
const GUARD_TH = [
  'สวัสดี',
  'สถานีอยู่ที่ไหน',
  'ขอบคุณมากครับ',
  'ฉันอยากสั่งผัดไทยใส่ถั่วเยอะๆกับเบียร์เย็นๆ',
  'นี่เป็นครั้งแรกของฉันในกรุงเทพและฉันชอบอาหารที่นี่มาก',
  'ได้',
  'ไม่',
  'เจอกันที่สถานีอารีย์ตอนทุ่มนึง',
  'ไป Starbucks กันมั้ย',
  'ราคาเท่าไหร่',
];
const GUARD_ET = [
  'Tere',
  'Kus on jaam?',
  'Aitäh',
  'Ma tahan tellida pad thaid ja külma õlut.',
  'See on minu esimene kord Bangkokis ja mulle meeldib siinne toit.',
  'Jah',
  'Ei',
  'Väga hea',
];
const GUARD_META_SAMPLES = [
  'The nuance here is cultural politeness.',
  'In Thai, this phrase literally means hello.',
  'Note: this is a polite particle.',
  'As an AI, I would translate this as...',
  'This phrase means thank you very much (used politely).',
  'สวัสดีครับ (หมายเหตุ: คำทักทาย)',
  'ขอบคุณมากครับ — ความหมายแฝงคือความสุภาพ',
  'Hello hello hello hello',
  'สวัสดีสวัสดีสวัสดีสวัสดี',
  'Thank you thank you thank you thank you',
  'Hello there, (this is a greeting used in daily life)',
  'Yes — literally a polite way to accept the offer and show respect',
];

function generateGuardrailTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'translation_guardrail';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 10_000 + i * 59;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const steps = randInt(rng, 3, 5);
    for (let step = 0; step < steps; step++) {
      let sourceText: string;
      let outputText: string;
      const targetLang = pick(rng, ['th', 'en', 'et', 'th', 'en']);
      const mode = pick(rng, [
        'same',
        'empty',
        'long',
        'meta',
        'thai-in-latin',
        'latin-in-thai',
        'loop',
        'random',
        'paren',
      ]);
      if (targetLang === 'th') {
        sourceText = pick(rng, GUARD_EN);
        outputText = pick(rng, GUARD_TH);
      } else if (targetLang === 'et') {
        sourceText = pick(rng, GUARD_TH);
        outputText = pick(rng, GUARD_ET);
      } else {
        sourceText = pick(rng, GUARD_TH);
        outputText = pick(rng, GUARD_EN);
      }
      const event: any = { type: 'evaluate', sourceText, outputText, targetLang };
      if (mode === 'empty') event.outputText = pick(rng, ['', '   ']);
      else if (mode === 'long') event.outputText = `${outputText} ${pick(rng, GUARD_TH)} ${pick(rng, GUARD_EN)} ${pick(rng, GUARD_EN)}`;
      else if (mode === 'meta') event.outputText = pick(rng, GUARD_META_SAMPLES);
      else if (mode === 'thai-in-latin') event.outputText = `${pick(rng, GUARD_EN)} ${pick(rng, GUARD_TH)}`;
      else if (mode === 'latin-in-thai') event.outputText = `${pick(rng, GUARD_TH)} Starbucks 2026`;
      else if (mode === 'loop') event.outputText = pick(rng, ['hello hello hello', 'สวัสดีสวัสดีสวัสดี', 'ขอบคุณ ขอบคุณ ขอบคุณ']);
      else if (mode === 'random') {
        const a = pick(rng, [...GUARD_EN, ...GUARD_TH, ...GUARD_ET]);
        const b = pick(rng, [...GUARD_EN, ...GUARD_TH, ...GUARD_ET]);
        event.sourceText = a;
        event.outputText = chance(rng, 0.2) ? '' : `${b} ${chance(rng, 0.4) ? pick(rng, GUARD_META_SAMPLES) : ''}`.trim();
      } else if (mode === 'paren') {
        event.outputText = `${pick(rng, GUARD_TH)} (${pick(rng, GUARD_EN)})`;
      }
      const res = evaluateTranslationGuardrail(event);
      const snapshot = { ok: res.ok, reason: res.reason ?? null };
      pushStep(
        lines,
        category,
        id,
        seed,
        step,
        event,
        snapshot,
        res.ok ? ['accept'] : [`reject:${res.reason ?? 'unknown'}`]
      );
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 11. uncertain_text
// ---------------------------------------------------------------------------

const UNCERTAIN_TEXTS = [
  'ฉันชอบกินน้ำแข็งใสมากครับ',
  'Hello world, how are you today?',
  'Tere hommikust, kuidas läheb?',
  'ไป Starbucks กันมั้ย',
  'go go to go home',
  'The quick brown fox jumps over the lazy dog',
  'สวัสดีครับ ยินดีต้อนรับสู่กรุงเทพฯ',
  'Khao Soi at Ari is amazing',
  'กื้ขื้คื้',
  'no spaces here',
];

function makeSpansForText(rng: Rng, text: string): any[] {
  const spanCount = randInt(rng, 0, 3);
  const spans: any[] = [];
  const candidates = text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  for (let i = 0; i < spanCount; i++) {
    let start: number;
    let end: number;
    let exact: string;
    if (candidates.length > 0 && chance(rng, 0.8)) {
      const word = pick(rng, candidates);
      const idx = text.indexOf(word);
      start = idx >= 0 ? idx : 0;
      end = Math.min(text.length, start + word.length);
      exact = text.slice(start, end);
      if (chance(rng, 0.15)) {
        start = Math.max(0, start - 1);
      }
    } else {
      start = randInt(rng, 0, Math.max(0, text.length - 1));
      end = Math.min(text.length, start + randInt(rng, 1, Math.min(5, Math.max(1, text.length - start))));
      exact = text.slice(start, end);
    }
    spans.push({
      start,
      end,
      text: exact,
      confidence: pick(rng, [0.3, 0.5, 0.6, 0.7, 0.9]),
    });
  }
  return spans;
}

function generateUncertainTextTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'uncertain_text';
  const committedPool = ['Hello', 'Hello ', 'สวัสดี', 'Tere', '', 'ok!', 'ฉันชอบ'];
  const provisionalPool = ['world', ' world', 'ครับ', ' tere', '', '?', 'นะ'];
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 11_000 + i * 61;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const steps = randInt(rng, 3, 5);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ['segment', 'segment', 'segment', 'join']);
      if (op === 'segment') {
        const text = pick(rng, UNCERTAIN_TEXTS);
        const spans = makeSpansForText(rng, text);
        const event: any = { type: 'segment', text, spans };
        const segs = segmentTextWithUncertainSpans(text, spans).map((seg: any) => ({
          text: seg.text,
          uncertain: seg.uncertain
            ? { text: seg.uncertain.text, confidence: seg.uncertain.confidence }
            : null,
        }));
        pushStep(lines, category, id, seed, step, event, { result: segs }, []);
      } else {
        const committed = pick(rng, committedPool);
        const provisional = pick(rng, provisionalPool);
        const event: any = { type: 'join', committed, provisional };
        const needsSpace = needsSpaceBetweenCommittedAndProvisional(committed, provisional);
        pushStep(lines, category, id, seed, step, event, { result: needsSpace }, []);
      }
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 12. live_turn_buffer
// ---------------------------------------------------------------------------

function projectBufferSnapshot(t: any): unknown {
  if (!t) return null;
  return {
    turnId: t.turnId,
    input: t.input,
    provisionalInput: t.provisionalInput ?? null,
    output: t.output,
    sourceLang: t.sourceLang ?? null,
    targetLang: t.targetLang ?? null,
  };
}

function projectCompleted(r: any): unknown {
  if (!r) return null;
  return {
    input: r.input ?? '',
    output: r.output ?? '',
    sourceLang: r.sourceLang ?? null,
    targetLang: r.targetLang ?? null,
  };
}

function generateTurnBufferTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'live_turn_buffer';
  const texts = ['', 'Hello', ' there', 'สวัสดี', 'ครับ', 'Tere', '  ', 'abc'];
  const outputs = ['', 'Hi', 'สวัสดีครับ', 'Tere!', 'ok', '  '];
  const langPool = [undefined, 'en', 'th', 'et'];
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 12_000 + i * 67;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const buf = new LiveTurnBuffer();
    let clock = 1000;
    const ops = [
      'appendInput',
      'appendInput',
      'setProvisional',
      'appendOutput',
      'appendOutput',
      'touch',
      'complete',
      'completeOrDrain',
      'getPreview',
      'getActiveTurns',
      'drainAll',
      'prune',
      'interrupt',
      'discard',
      'expireStaleInputOnly',
      'hasPendingInputOnly',
      'state',
      'clear',
    ] as const;
    const steps = randInt(rng, 5, 9);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ops);
      const event: any = { type: op };
      const turnId = randInt(rng, 0, 3);
      let result: unknown = null;
      const effects: string[] = [];
      clock += randInt(rng, 0, 5000);

      if (op === 'appendInput') {
        event.text = pick(rng, texts);
        event.turnId = turnId;
        event.nowMs = clock;
        const src = pick(rng, langPool);
        const tgt = pick(rng, langPool);
        if (src !== undefined) event.sourceLang = src;
        if (tgt !== undefined) event.targetLang = tgt;
        buf.appendInput(event.text, event.turnId, event.nowMs, {
          sourceLang: event.sourceLang,
          targetLang: event.targetLang,
        });
      } else if (op === 'setProvisional') {
        event.text = pick(rng, texts);
        event.turnId = turnId;
        event.nowMs = clock;
        const src = pick(rng, langPool);
        const tgt = pick(rng, langPool);
        if (src !== undefined) event.sourceLang = src;
        if (tgt !== undefined) event.targetLang = tgt;
        buf.setProvisionalInput(event.turnId, event.text, {
          sourceLang: event.sourceLang,
          targetLang: event.targetLang,
        }, event.nowMs);
      } else if (op === 'appendOutput') {
        event.text = pick(rng, outputs);
        event.turnId = turnId;
        event.nowMs = clock;
        const src = pick(rng, langPool);
        const tgt = pick(rng, langPool);
        if (src !== undefined) event.sourceLang = src;
        if (tgt !== undefined) event.targetLang = tgt;
        buf.appendOutput(event.text, event.turnId, event.nowMs, {
          sourceLang: event.sourceLang,
          targetLang: event.targetLang,
        });
      } else if (op === 'touch') {
        event.turnId = turnId;
        event.nowMs = clock;
        buf.touchTurn(event.turnId, event.nowMs);
      } else if (op === 'complete') {
        event.turnId = turnId;
        const r = buf.completeTurn(event.turnId);
        result = projectCompleted(r);
        if (r.input || r.output) effects.push('completed');
      } else if (op === 'completeOrDrain') {
        const idArg = chance(rng, 0.75) ? turnId : null;
        const drainWhenMissing = chance(rng, 0.5);
        event.turnId = idArg;
        event.drainWhenMissing = drainWhenMissing;
        const r = buf.completeTurnOrDrain(idArg ?? undefined, drainWhenMissing);
        result = projectCompleted(r);
        if (r.input || r.output) effects.push('completed');
      } else if (op === 'getPreview') {
        result = projectBufferSnapshot(buf.getPreview());
      } else if (op === 'getActiveTurns') {
        result = buf.getActiveTurns().map(projectBufferSnapshot);
      } else if (op === 'drainAll') {
        result = buf.drainAll().map(projectBufferSnapshot);
      } else if (op === 'prune') {
        event.nowMs = clock + randInt(rng, 0, 40_000);
        event.maxAgeMs = pick(rng, [5000, 25_000, 100_000]);
        const ids = buf.pruneStaleTurnIds(event.nowMs, event.maxAgeMs);
        result = ids;
        if (ids.length > 0) effects.push(`pruned:${ids.length}`);
      } else if (op === 'interrupt') {
        event.turnId = chance(rng, 0.5) ? turnId : null;
        event.clearInput = chance(rng, 0.5);
        buf.interruptTurn(event.turnId ?? undefined, event.clearInput);
      } else if (op === 'discard') {
        event.turnId = turnId;
        buf.discardTurn(event.turnId);
      } else if (op === 'expireStaleInputOnly') {
        event.turnId = turnId;
        result = buf.expireStaleInputOnly(event.turnId);
        if (result === true) effects.push('expired');
      } else if (op === 'hasPendingInputOnly') {
        const arg = chance(rng, 0.6) ? turnId : null;
        event.turnId = arg;
        result = buf.hasPendingInputOnly(arg ?? undefined);
      } else if (op === 'clear') {
        buf.clear();
      }

      const snapshot = {
        result,
        preview: projectBufferSnapshot(buf.getPreview()),
        active: buf.getActiveTurns().map(projectBufferSnapshot),
        hasAnyContent: buf.hasAnyContent(),
        hasPendingInputOnly: buf.hasPendingInputOnly(),
        hasAnyOutput: buf.hasAnyOutput(),
      };
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 13. live_turn_language
// ---------------------------------------------------------------------------

const LANG_TEXTS = [
  '',
  '   ',
  'Hello',
  'Where is the station?',
  'สวัสดีครับ',
  'ไป Starbucks กันมั้ย',
  'Tere hommikust',
  '12345',
  'OK',
  'Hello สวัสดี',
  'น้ำแข็งใส',
  'Khao Soi',
  'Tere, kus on jaam?',
  'hello นะ',
  'ok นะ',
  'the นะ',
  'Tere นะ',
];

function generateLanguageResolverTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'live_turn_language';
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 13_000 + i * 71;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const steps = randInt(rng, 4, 7);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ['resolve', 'resolve', 'resolve', 'detect']);
      if (op === 'resolve') {
        const partnerLang = pick(rng, ['en', 'et']);
        const event: any = {
          type: 'resolve',
          speaker: pick(rng, ['auto', 'auto', 'en', 'et', 'th']),
          inputText: pick(rng, LANG_TEXTS),
          outputText: pick(rng, LANG_TEXTS),
          partnerLang,
        };
        if (chance(rng, 0.45)) {
          if (chance(rng, 0.5)) {
            event.hintSourceLang = 'th';
            event.hintTargetLang = partnerLang;
          } else {
            event.hintSourceLang = partnerLang;
            event.hintTargetLang = 'th';
          }
        }
        const hint =
          event.hintSourceLang || event.hintTargetLang
            ? { sourceLang: event.hintSourceLang, targetLang: event.hintTargetLang }
            : undefined;
        const res = resolveLiveTurnLanguages(
          event.speaker,
          event.inputText,
          event.outputText,
          event.partnerLang,
          hint
        );
        pushStep(
          lines,
          category,
          id,
          seed,
          step,
          event,
          { result: { sourceLang: res.sourceLang, targetLang: res.targetLang }, detected: null },
          []
        );
      } else {
        const event: any = {
          type: 'detect',
          text: pick(rng, LANG_TEXTS),
          partnerLang: pick(rng, ['en', 'et']),
        };
        const detected = detectPrimaryLanguage(event.text, event.partnerLang);
        pushStep(
          lines,
          category,
          id,
          seed,
          step,
          event,
          { result: null, detected },
          []
        );
      }
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const categories: Array<[string, () => TraceLine[]]> = [
  ['soniox_assembler', generateAssemblerTraces],
  ['duplex_echo_sequencer', generateDuplexTraces],
  ['session_lifecycle', generateSessionLifecycleTraces],
  ['gathering_registry', generateGatheringTraces],
  ['speaker_memory', generateSpeakerMemoryTraces],
  ['manual_resilience', generateManualResilienceTraces],
  ['walkie_logic', generateWalkieTraces],
  ['live_speech_gate', generateSpeechGateTraces],
  ['echo_shield', generateEchoShieldTraces],
  ['translation_guardrail', generateGuardrailTraces],
  ['uncertain_text', generateUncertainTextTraces],
  ['live_turn_buffer', generateTurnBufferTraces],
  ['live_turn_language', generateLanguageResolverTraces],
];

let totalLines = 0;
const scenarioIds = new Set<string>();
for (const [name, gen] of categories) {
  const lines = gen();
  for (const line of lines) scenarioIds.add(line.scenarioId);
  totalLines += lines.length;
  writeCategory(name, lines);
  console.log(`[parity] ${name}: ${lines.length} steps`);
}
if (scenarioIds.size < 500) {
  throw new Error(`Expected at least 500 scenarios, generated ${scenarioIds.size}`);
}
console.log(
  `[parity] wrote ${totalLines} steps / ${scenarioIds.size} scenarios to ${OUT_DIR}`
);
