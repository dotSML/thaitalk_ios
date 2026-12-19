#!/usr/bin/env -S npx tsx
/**
 * Deterministic seeded cross-language golden trace generator.
 * Drives the real TypeScript reference state machines and writes JSONL traces
 * for the Swift `KhuuCore` parity replay suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SonioxLiveTurnAssembler } from '../src/utils/sonioxLiveLogic.ts';
import type {
  CompletedSonioxTurn,
  SonioxAdditionalCompletedTurn,
  SonioxAssembleResult,
  SonioxStreamMessage,
  SonioxStreamToken,
} from '../src/utils/sonioxLiveLogic.ts';
import type {
  GatheringSpeakerProfile,
  LearnedCorrection,
  SpeakerMemory,
} from '../src/types/translator.ts';
import {
  SpokenOutputEchoTracker,
  SpokenAudioTurnSequencer,
  detectEchoOscillation,
  classifySonioxTokenLane,
  isStrayThirdLanguageNoiseToken,
} from '../src/utils/sonioxDuplexLogic.ts';
import { cleanLiveTranscript } from '../src/utils/liveTranscriptLogic.ts';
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
  coalescePcm16Base64Chunks,
  applyPcm16FadeOutBase64,
} from '../src/utils/liveSpeechGate.ts';
import { AdaptiveEchoShield, isFullDuplexLiveSession } from '../src/utils/echoShieldLogic.ts';
import { evaluateTranslationGuardrail } from '../src/utils/translationGuardrail.ts';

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

function serializeCategory(lines: TraceLine[]): string {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

function writeCategory(outDir: string, category: string, lines: TraceLine[]): void {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${category}.jsonl`);
  fs.writeFileSync(file, serializeCategory(lines), 'utf8');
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
// Canonical cross-platform reference helpers (mirror KhuuCore Swift).
// These cover areas where the Swift core fixed behavior or assembled a single
// canonical algorithm; fixtures compare Swift against these exact semantics.
// ---------------------------------------------------------------------------

type CanonicalLang = 'en' | 'et' | 'th';
type CanonicalPartner = 'en' | 'et';

const THAI_GRAMMAR_MARKER = /(?:นะ|ครับ|ค่ะ|คะ|มั้ย|ไหม|ป่าว|เหรอ|หรือ|ยัง|แล้ว|อยู่|หน่อย|กัน|เลย|มาก|ไป|มา|ไม่|ได้|จะ|ให้|เอา|อยาก|ต้อง|ซื้อ|กิน|ดู|สั่ง|ส่ง|ชอบ|จอง|เจอ|ที่|ใช้|กำลัง|เพิ่ง)/;
const EN_FUNCTION_WORD = /\b(?:i|you|we|they|he|she|it|is|are|was|were|am|do|does|did|can|will|would|should|have|has|had|let|us|get|want|to|for|with|from|this|that|what|where|when|why|how)\b/i;
const ET_FUNCTION_WORD = /\b(?:ma|sa|ta|me|te|nad|on|ei|kas|kui|et|ja|või|aga|see|seda|mul|sul)\b/i;
const LOWERCASE_THE = /\bthe\b/;

function normalizeCanonicalPartner(value: string | null | undefined): CanonicalPartner {
  return value === 'et' ? 'et' : 'en';
}

function isThaiLetterCodePoint(cp: number): boolean {
  return (cp >= 0x0e01 && cp <= 0x0e3a) || (cp >= 0x0e40 && cp <= 0x0e4e);
}

function isLatinOrEstonianLetterCodePoint(cp: number): boolean {
  if (!/\p{Alphabetic}/u.test(String.fromCodePoint(cp))) return false;
  return (
    (cp >= 0x0041 && cp <= 0x005a) ||
    (cp >= 0x0061 && cp <= 0x007a) ||
    (cp >= 0x00c0 && cp <= 0x024f) ||
    (cp >= 0x1d00 && cp <= 0x1d7f) ||
    (cp >= 0x1e00 && cp <= 0x1eff) ||
    (cp >= 0x2c60 && cp <= 0x2c7f) ||
    (cp >= 0xa720 && cp <= 0xa7ff) ||
    (cp >= 0xab30 && cp <= 0xab6f) ||
    (cp >= 0xfb00 && cp <= 0xfb06)
  );
}

function hasCanonicalLetters(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (isThaiLetterCodePoint(cp) || isLatinOrEstonianLetterCodePoint(cp)) return true;
  }
  return false;
}

function detectCanonicalLanguage(text: string, partnerRaw: string): CanonicalLang {
  const safePartner = normalizeCanonicalPartner(partnerRaw);
  let thai = 0;
  let latin = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (isThaiLetterCodePoint(cp)) thai += 1;
    else if (isLatinOrEstonianLetterCodePoint(cp)) latin += 1;
  }
  if (thai === 0) return safePartner;
  if (latin === 0) return 'th';
  if (thai > latin) return 'th';
  const hasPartnerFunctionWord =
    EN_FUNCTION_WORD.test(text) ||
    LOWERCASE_THE.test(text) ||
    (safePartner === 'et' && ET_FUNCTION_WORD.test(text));
  if (thai >= 2 && THAI_GRAMMAR_MARKER.test(text) && !hasPartnerFunctionWord) {
    return 'th';
  }
  return safePartner;
}

function normalizeSpeakerCode(value: string | null | undefined): CanonicalLang | null {
  if (value === 'en' || value === 'et' || value === 'th') return value;
  return null;
}

function resolveCanonicalLanguages(
  input: string,
  output: string,
  hintSource: string | null | undefined,
  hintTarget: string | null | undefined,
  partnerRaw: string,
  speakerRaw: string | null | undefined
): { sourceLang: CanonicalLang; targetLang: CanonicalLang } {
  const safePartner = normalizeCanonicalPartner(partnerRaw);
  const speaker = normalizeSpeakerCode(speakerRaw);
  if (speaker) {
    if (speaker === 'th') {
      return { sourceLang: 'th', targetLang: safePartner };
    }
    return { sourceLang: speaker, targetLang: 'th' };
  }
  const hintS = normalizeSpeakerCode(hintSource);
  const hintT = normalizeSpeakerCode(hintTarget);
  if (hintS && hintT && (hintS === 'th') !== (hintT === 'th')) {
    return {
      sourceLang: hintS === 'th' ? 'th' : safePartner,
      targetLang: hintT === 'th' ? 'th' : safePartner,
    };
  }
  if (hintS && !hintT) {
    const normSource: CanonicalLang = hintS === 'th' ? 'th' : safePartner;
    return {
      sourceLang: normSource,
      targetLang: normSource === 'th' ? safePartner : 'th',
    };
  }
  if (hintT && !hintS) {
    const normTarget: CanonicalLang = hintT === 'th' ? 'th' : safePartner;
    return {
      sourceLang: normTarget === 'th' ? safePartner : 'th',
      targetLang: normTarget,
    };
  }
  if (hasCanonicalLetters(input)) {
    const source = detectCanonicalLanguage(input, safePartner);
    return {
      sourceLang: source,
      targetLang: source === 'th' ? safePartner : 'th',
    };
  }
  if (hasCanonicalLetters(output)) {
    const target = detectCanonicalLanguage(output, safePartner);
    return {
      sourceLang: target === 'th' ? safePartner : 'th',
      targetLang: target,
    };
  }
  return { sourceLang: safePartner, targetLang: 'th' };
}

function joinCanonicalCommittedProvisional(
  committed: string,
  provisional: string | null | undefined
): { committed: string; separator: string; provisional: string; joined: string } {
  const cleanProvisional = provisional ?? '';
  if (!committed || !cleanProvisional) {
    return {
      committed,
      separator: '',
      provisional: cleanProvisional,
      joined: committed + cleanProvisional,
    };
  }
  if (/\s$/.test(committed) || /^\s/.test(cleanProvisional)) {
    return { committed, separator: '', provisional: cleanProvisional, joined: committed + cleanProvisional };
  }
  if (/^[.,!?;:)\]}'"”’]/.test(cleanProvisional)) {
    return { committed, separator: '', provisional: cleanProvisional, joined: committed + cleanProvisional };
  }
  if (/[\u0E00-\u0E7F]$/.test(committed) && /^[\u0E00-\u0E7F]/.test(cleanProvisional)) {
    return { committed, separator: '', provisional: cleanProvisional, joined: committed + cleanProvisional };
  }
  return {
    committed,
    separator: ' ',
    provisional: cleanProvisional,
    joined: `${committed} ${cleanProvisional}`,
  };
}

interface CanonicalSegmentSpan {
  start: number;
  end: number;
  text: string;
  confidence: number;
  isEntityOrNumber?: boolean;
}

interface CanonicalSegment {
  text: string;
  start: number;
  end: number;
  span: CanonicalSegmentSpan | null;
}

function canonicalSegmentText(
  text: string,
  spans: CanonicalSegmentSpan[] | null | undefined,
  confidenceThreshold = 0.75
): CanonicalSegment[] {
  if (!text) return [];
  const full = (): CanonicalSegment[] => [{ text, start: 0, end: text.length, span: null }];
  if (!spans || spans.length === 0) return full();
  const threshold = Number.isFinite(confidenceThreshold)
    ? Math.max(0, Math.min(1, confidenceThreshold))
    : 0.75;
  const uncertainSpans = spans.filter((span) => span.confidence < threshold);
  if (uncertainSpans.length === 0) return full();

  const len = text.length;
  const normalized: Array<{
    rawStart: number;
    rawEnd: number;
    span: CanonicalSegmentSpan;
    order: number;
  }> = [];
  uncertainSpans.forEach((span, order) => {
    if (!span.text) return;
    if (span.end <= span.start) return;
    normalized.push({ rawStart: span.start, rawEnd: span.end, span, order });
  });
  if (normalized.length === 0) return full();
  normalized.sort((a, b) => {
    if (a.rawStart !== b.rawStart) return a.rawStart - b.rawStart;
    if (a.span.confidence !== b.span.confidence) return a.span.confidence - b.span.confidence;
    if (a.rawEnd !== b.rawEnd) return b.rawEnd - a.rawEnd;
    return a.order - b.order;
  });

  const matchesAt = (start: number, needle: string): boolean => {
    if (start < 0 || start > len || needle.length > len - start) return false;
    return text.slice(start, start + needle.length) === needle;
  };

  const segments: CanonicalSegment[] = [];
  let cursor = 0;
  for (const item of normalized) {
    const clampedStart = Math.max(0, Math.min(len, item.rawStart));
    const clampedEnd = Math.max(0, Math.min(len, item.rawEnd));
    const needle = item.span.text;
    let resolvedStart = -1;
    let resolvedEnd = -1;
    if (
      clampedEnd > clampedStart &&
      clampedEnd - clampedStart === needle.length &&
      matchesAt(clampedStart, needle)
    ) {
      resolvedStart = clampedStart;
      resolvedEnd = clampedEnd;
    } else {
      const driftAnchor = clampedStart;
      const minStart = Math.max(cursor, driftAnchor - 32);
      const maxStart = Math.min(len - needle.length, driftAnchor + 32);
      let bestStart = -1;
      let bestDist = Number.MAX_SAFE_INTEGER;
      if (minStart <= maxStart) {
        for (let idx = minStart; idx <= maxStart; idx += 1) {
          if (matchesAt(idx, needle)) {
            const dist = Math.abs(idx - driftAnchor);
            if (dist < bestDist) {
              bestDist = dist;
              bestStart = idx;
            }
          }
        }
      }
      if (bestStart !== -1) {
        resolvedStart = bestStart;
        resolvedEnd = bestStart + needle.length;
      }
    }
    if (resolvedStart === -1 || resolvedEnd <= cursor) continue;
    const effectiveStart = Math.max(cursor, resolvedStart);
    if (effectiveStart > cursor) {
      segments.push({
        text: text.slice(cursor, effectiveStart),
        start: cursor,
        end: effectiveStart,
        span: null,
      });
    }
    if (resolvedEnd > effectiveStart) {
      const spanStart = Math.max(0, Math.min(len, effectiveStart));
      const spanEnd = Math.max(spanStart, Math.min(len, resolvedEnd));
      if (spanEnd > spanStart) {
        const spanValue: CanonicalSegmentSpan = {
          start: spanStart,
          end: spanEnd,
          text: item.span.text,
          confidence: item.span.confidence,
        };
        if (item.span.isEntityOrNumber !== undefined) {
          spanValue.isEntityOrNumber = item.span.isEntityOrNumber;
        }
        segments.push({
          text: text.slice(spanStart, spanEnd),
          start: spanStart,
          end: spanEnd,
          span: spanValue,
        });
      }
    }
    cursor = resolvedEnd;
  }
  if (cursor < len) {
    segments.push({
      text: text.slice(cursor),
      start: cursor,
      end: len,
      span: null,
    });
  }
  if (segments.length === 0) return full();
  return segments;
}

function projectCanonicalSegment(segment: CanonicalSegment): Record<string, unknown> {
  const uncertain: unknown = segment.span
    ? {
        start: segment.span.start,
        end: segment.span.end,
        text: segment.span.text,
        confidence: segment.span.confidence,
        isEntityOrNumber: segment.span.isEntityOrNumber ?? null,
      }
    : null;
  return {
    text: segment.text,
    start: segment.start,
    end: segment.end,
    uncertain,
  };
}

interface CanonicalTurnRecord {
  turnId: number;
  input: string;
  provisionalInput?: string;
  committedText: string;
  volatileTailText: string;
  sourceLang?: CanonicalLang;
  targetLang?: CanonicalLang;
  avgConfidence?: number;
  uncertainSpans?: CanonicalSegmentSpan[];
  speakingRateWpm?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: string;
  updatedAtMs: number;
}

function canonicalTurnOutput(turn: CanonicalTurnRecord): string {
  return turn.committedText + turn.volatileTailText;
}

function cloneCanonicalTurn(turn: CanonicalTurnRecord): CanonicalTurnRecord {
  const clone: CanonicalTurnRecord = {
    turnId: turn.turnId,
    input: turn.input,
    committedText: turn.committedText,
    volatileTailText: turn.volatileTailText,
    updatedAtMs: turn.updatedAtMs,
  };
  if (turn.provisionalInput !== undefined) clone.provisionalInput = turn.provisionalInput;
  if (turn.sourceLang !== undefined) clone.sourceLang = turn.sourceLang;
  if (turn.targetLang !== undefined) clone.targetLang = turn.targetLang;
  if (turn.avgConfidence !== undefined) clone.avgConfidence = turn.avgConfidence;
  if (turn.uncertainSpans !== undefined) {
    clone.uncertainSpans = turn.uncertainSpans.map((span) => ({ ...span }));
  }
  if (turn.speakingRateWpm !== undefined) clone.speakingRateWpm = turn.speakingRateWpm;
  if (turn.speakerId !== undefined) clone.speakerId = turn.speakerId;
  if (turn.speakerLabel !== undefined) clone.speakerLabel = turn.speakerLabel;
  if (turn.speakerColorIndex !== undefined) clone.speakerColorIndex = turn.speakerColorIndex;
  if (turn.speakerVoiceStatus !== undefined) clone.speakerVoiceStatus = turn.speakerVoiceStatus;
  return clone;
}

function projectCanonicalTurn(turn: CanonicalTurnRecord | null | undefined): unknown {
  if (!turn) return null;
  return {
    turnId: turn.turnId,
    input: turn.input,
    provisionalInput: turn.provisionalInput ?? null,
    output: canonicalTurnOutput(turn),
    committedText: turn.committedText,
    volatileTailText: turn.volatileTailText,
    sourceLang: turn.sourceLang ?? null,
    targetLang: turn.targetLang ?? null,
    avgConfidence: turn.avgConfidence ?? null,
    uncertainSpans:
      turn.uncertainSpans && turn.uncertainSpans.length > 0
        ? turn.uncertainSpans.map((span) => ({
            start: span.start,
            end: span.end,
            text: span.text,
            confidence: span.confidence,
            isEntityOrNumber: span.isEntityOrNumber ?? null,
          }))
        : null,
    speakingRateWpm: turn.speakingRateWpm ?? null,
    speakerId: turn.speakerId ?? null,
    speakerLabel: turn.speakerLabel ?? null,
    speakerColorIndex: turn.speakerColorIndex ?? null,
    speakerVoiceStatus: turn.speakerVoiceStatus ?? null,
  };
}

class CanonicalLiveTurnBuffer {
  private static readonly maxBufferedTurns = 8;
  private turns = new Map<number, CanonicalTurnRecord>();
  private order: number[] = [];

  private getOrCreate(turnId: number, nowMs: number): CanonicalTurnRecord {
    const existing = this.turns.get(turnId);
    if (existing) {
      existing.updatedAtMs = nowMs;
      return existing;
    }
    const created: CanonicalTurnRecord = {
      turnId,
      input: '',
      committedText: '',
      volatileTailText: '',
      updatedAtMs: nowMs,
    };
    this.turns.set(turnId, created);
    this.order.push(turnId);
    while (this.order.length > CanonicalLiveTurnBuffer.maxBufferedTurns) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.turns.delete(oldest);
    }
    return created;
  }

  appendInput(
    text: string,
    turnId = 0,
    nowMs = Date.now(),
    langs?: { sourceLang?: string | null; targetLang?: string | null }
  ): void {
    const entry = this.getOrCreate(turnId, nowMs);
    if (text.length > 0) {
      entry.input += text;
      entry.provisionalInput = undefined;
    }
    if (langs?.sourceLang && langs?.targetLang) {
      entry.sourceLang = normalizeSpeakerCode(langs.sourceLang) ?? undefined;
      entry.targetLang = normalizeSpeakerCode(langs.targetLang) ?? undefined;
    }
  }

  setProvisionalInput(
    turnId = 0,
    text = '',
    langs?: { sourceLang?: string | null; targetLang?: string | null },
    nowMs = Date.now()
  ): void {
    const entry = this.getOrCreate(turnId, nowMs);
    entry.provisionalInput = text.length > 0 ? text : undefined;
    if (langs?.sourceLang && langs?.targetLang) {
      entry.sourceLang = normalizeSpeakerCode(langs.sourceLang) ?? undefined;
      entry.targetLang = normalizeSpeakerCode(langs.targetLang) ?? undefined;
    }
  }

  setInputMetadata(
    turnId: number,
    meta: {
      avgConfidence?: number | null;
      uncertainSpans?: CanonicalSegmentSpan[] | null;
      speakingRateWpm?: number | null;
      speakerId?: string | null;
      speakerLabel?: string | null;
      speakerColorIndex?: number | null;
      speakerVoiceStatus?: string | null;
    },
    nowMs = Date.now()
  ): void {
    const entry = this.getOrCreate(turnId, nowMs);
    if (typeof meta.avgConfidence === 'number' && Number.isFinite(meta.avgConfidence)) {
      entry.avgConfidence = meta.avgConfidence;
    }
    if (Array.isArray(meta.uncertainSpans)) {
      entry.uncertainSpans =
        meta.uncertainSpans.length > 0 ? meta.uncertainSpans.map((span) => ({ ...span })) : undefined;
    }
    if (typeof meta.speakingRateWpm === 'number' && Number.isFinite(meta.speakingRateWpm)) {
      entry.speakingRateWpm = meta.speakingRateWpm;
    }
    if (typeof meta.speakerId === 'string' && meta.speakerId.trim().length > 0) {
      entry.speakerId = meta.speakerId.trim();
    }
    if (typeof meta.speakerLabel === 'string' && meta.speakerLabel.trim().length > 0) {
      entry.speakerLabel = meta.speakerLabel.trim();
    }
    if (typeof meta.speakerColorIndex === 'number' && meta.speakerColorIndex >= 0) {
      entry.speakerColorIndex = meta.speakerColorIndex;
    }
    if (
      meta.speakerVoiceStatus === 'preset' ||
      meta.speakerVoiceStatus === 'cloning' ||
      meta.speakerVoiceStatus === 'cloned' ||
      meta.speakerVoiceStatus === 'failed'
    ) {
      entry.speakerVoiceStatus = meta.speakerVoiceStatus;
    }
  }

  appendOutput(
    text: string,
    turnId = 0,
    nowMs = Date.now(),
    langs?: { sourceLang?: string | null; targetLang?: string | null },
    isFinal = true
  ): void {
    const entry = this.getOrCreate(turnId, nowMs);
    if (isFinal) {
      entry.committedText += entry.volatileTailText + text;
      entry.volatileTailText = '';
    } else {
      entry.volatileTailText += text;
    }
    if (langs?.sourceLang && langs?.targetLang) {
      entry.sourceLang = normalizeSpeakerCode(langs.sourceLang) ?? undefined;
      entry.targetLang = normalizeSpeakerCode(langs.targetLang) ?? undefined;
    }
  }

  commitVolatileOutput(turnId = 0, nowMs = Date.now()): CanonicalTurnRecord | undefined {
    const entry = this.turns.get(turnId);
    if (!entry) return undefined;
    entry.committedText += entry.volatileTailText;
    entry.volatileTailText = '';
    entry.updatedAtMs = nowMs;
    return cloneCanonicalTurn(entry);
  }

  touchTurn(turnId = 0, nowMs = Date.now()): void {
    const entry = this.turns.get(turnId);
    if (entry) {
      entry.updatedAtMs = nowMs;
    } else if (turnId === 0) {
      for (const id of this.order) {
        const item = this.turns.get(id);
        if (item) item.updatedAtMs = nowMs;
      }
    }
  }

  getTurn(turnId = 0): CanonicalTurnRecord | undefined {
    const entry = this.turns.get(turnId);
    return entry ? cloneCanonicalTurn(entry) : undefined;
  }

  hasAnyContent(): boolean {
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (!entry) continue;
      if (
        entry.input.trim().length > 0 ||
        (entry.provisionalInput ?? '').trim().length > 0 ||
        canonicalTurnOutput(entry).trim().length > 0
      ) {
        return true;
      }
    }
    return false;
  }

  hasPendingInputOnly(turnId?: number): boolean {
    if (turnId !== undefined) {
      const entry = this.turns.get(turnId);
      if (!entry) return false;
      return (
        (entry.input.trim().length > 0 || (entry.provisionalInput ?? '').trim().length > 0) &&
        canonicalTurnOutput(entry).trim().length === 0
      );
    }
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (!entry) continue;
      if (
        (entry.input.trim().length > 0 || (entry.provisionalInput ?? '').trim().length > 0) &&
        canonicalTurnOutput(entry).trim().length === 0
      ) {
        return true;
      }
    }
    return false;
  }

  hasAnyOutput(): boolean {
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (entry && canonicalTurnOutput(entry).trim().length > 0) return true;
    }
    return false;
  }

  discardTurn(turnId = 0): void {
    this.turns.delete(turnId);
    this.order = this.order.filter((id) => id !== turnId);
  }

  expireStaleInputOnly(turnId: number): boolean {
    const entry = this.turns.get(turnId);
    if (!entry || canonicalTurnOutput(entry).trim().length > 0) return false;
    this.turns.delete(turnId);
    this.order = this.order.filter((id) => id !== turnId);
    return true;
  }

  completeTurn(turnId = 0): CanonicalTurnRecord {
    const entry = this.turns.get(turnId);
    if (!entry) {
      return {
        turnId,
        input: '',
        committedText: '',
        volatileTailText: '',
        updatedAtMs: 0,
      };
    }
    this.turns.delete(turnId);
    this.order = this.order.filter((id) => id !== turnId);
    return cloneCanonicalTurn(entry);
  }

  private static combinedInput(turn: CanonicalTurnRecord): {
    text: string;
    spanBase: string;
    trimmedBase: string;
  } {
    const rawInput = turn.input;
    const trimmedInput = rawInput.trim();
    const rawProvisional = turn.provisionalInput ?? '';
    const trimmedProvisional = rawProvisional.trim();
    if (trimmedInput.length === 0) {
      if (trimmedProvisional.length === 0) {
        return { text: '', spanBase: '', trimmedBase: '' };
      }
      return { text: trimmedProvisional, spanBase: rawProvisional, trimmedBase: trimmedProvisional };
    }
    if (trimmedProvisional.length === 0) {
      return { text: trimmedInput, spanBase: rawInput, trimmedBase: trimmedInput };
    }
    const separator = joinCanonicalCommittedProvisional(trimmedInput, trimmedProvisional).separator;
    return {
      text: trimmedInput + separator + trimmedProvisional,
      spanBase: rawInput,
      trimmedBase: trimmedInput,
    };
  }

  completeTurnOrDrain(turnId?: number, drainWhenMissing = false): CanonicalTurnRecord {
    if (typeof turnId === 'number' && Number.isFinite(turnId)) {
      if (this.turns.has(turnId)) {
        const done = this.completeTurn(turnId);
        return done;
      }
      if (!drainWhenMissing) {
        return {
          turnId,
          input: '',
          committedText: '',
          volatileTailText: '',
          updatedAtMs: 0,
        };
      }
    }

    const drained: CanonicalTurnRecord[] = [];
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (entry) drained.push(entry);
    }
    this.order = [];
    this.turns.clear();

    if (drained.length === 0) {
      return {
        turnId: turnId ?? 0,
        input: '',
        committedText: '',
        volatileTailText: '',
        updatedAtMs: 0,
      };
    }

    const combinedOutput = drained
      .map((turn) => canonicalTurnOutput(turn).trim())
      .filter((text) => text.length > 0)
      .join(' ');

    if (drained.length === 1) {
      const only = drained[0];
      if (!only) {
        return { turnId: turnId ?? 0, input: '', committedText: '', volatileTailText: '', updatedAtMs: 0 };
      }
      const combined = CanonicalLiveTurnBuffer.combinedInput(only);
      const snapshot = cloneCanonicalTurn(only);
      snapshot.input = combined.text;
      snapshot.provisionalInput = undefined;
      snapshot.committedText = combinedOutput;
      snapshot.volatileTailText = '';
      if (!snapshot.sourceLang || !snapshot.targetLang) {
        snapshot.sourceLang = undefined;
        snapshot.targetLang = undefined;
      }
      return snapshot;
    }

    const mergedSpans: CanonicalSegmentSpan[] = [];
    let utf16Cursor = 0;
    const inputParts: string[] = [];
    for (const turn of drained) {
      const rawInput = turn.input;
      const trimmedInput = rawInput.trim();
      const rawProvisional = turn.provisionalInput ?? '';
      const trimmedProvisional = rawProvisional.trim();
      let combinedText: string;
      let spanBase: string;
      let trimmedBase: string;
      if (trimmedInput.length === 0) {
        if (trimmedProvisional.length === 0) continue;
        combinedText = trimmedProvisional;
        spanBase = rawProvisional;
        trimmedBase = trimmedProvisional;
      } else if (trimmedProvisional.length === 0) {
        combinedText = trimmedInput;
        spanBase = rawInput;
        trimmedBase = trimmedInput;
      } else {
        const separator = joinCanonicalCommittedProvisional(trimmedInput, trimmedProvisional).separator;
        combinedText = trimmedInput + separator + trimmedProvisional;
        spanBase = rawInput;
        trimmedBase = trimmedInput;
      }
      const foundIndex = trimmedBase.length > 0 ? spanBase.indexOf(trimmedBase) : -1;
      const leadingTrimUtf16 = foundIndex >= 0 ? foundIndex : 0;
      if (inputParts.length > 0) utf16Cursor += 1;
      const segmentStart = utf16Cursor;
      const segmentLen = combinedText.length;
      const spanLimit = trimmedBase.length;
      inputParts.push(combinedText);
      if (turn.uncertainSpans) {
        for (const span of turn.uncertainSpans) {
          const clampedStart = Math.max(0, Math.min(spanLimit, span.start));
          const clampedEnd = Math.max(clampedStart, Math.min(spanLimit, span.end));
          const adjustedStart = Math.max(0, clampedStart - leadingTrimUtf16);
          const adjustedEnd = Math.max(adjustedStart, clampedEnd - leadingTrimUtf16);
          const merged: CanonicalSegmentSpan = {
            start: segmentStart + adjustedStart,
            end: segmentStart + adjustedEnd,
            text: span.text,
            confidence: span.confidence,
          };
          if (span.isEntityOrNumber !== undefined) {
            merged.isEntityOrNumber = span.isEntityOrNumber;
          }
          mergedSpans.push(merged);
        }
      }
      utf16Cursor += segmentLen;
    }
    const combinedInput = inputParts.join(' ');
    const confidences = drained
      .map((turn) => turn.avgConfidence)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const avgConfidence =
      confidences.length > 0 ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length : undefined;
    let speakingRateWpm: number | undefined;
    for (let i = drained.length - 1; i >= 0; i -= 1) {
      const turn = drained[i];
      if (turn?.speakingRateWpm !== undefined) {
        speakingRateWpm = turn.speakingRateWpm;
        break;
      }
    }
    let speakerTurn: CanonicalTurnRecord | undefined;
    for (let i = drained.length - 1; i >= 0; i -= 1) {
      const turn = drained[i];
      if (
        turn &&
        (turn.speakerId !== undefined ||
          turn.speakerLabel !== undefined ||
          turn.speakerColorIndex !== undefined ||
          turn.speakerVoiceStatus !== undefined)
      ) {
        speakerTurn = turn;
        break;
      }
    }
    const updatedAtMs = Math.max(...drained.map((turn) => turn.updatedAtMs));
    const lastTurn = drained[drained.length - 1];
    const result: CanonicalTurnRecord = {
      turnId: turnId ?? lastTurn?.turnId ?? 0,
      input: combinedInput,
      committedText: combinedOutput,
      volatileTailText: '',
      updatedAtMs,
    };
    if (avgConfidence !== undefined) result.avgConfidence = avgConfidence;
    if (mergedSpans.length > 0) result.uncertainSpans = mergedSpans;
    if (speakingRateWpm !== undefined) result.speakingRateWpm = speakingRateWpm;
    if (speakerTurn?.speakerId !== undefined) result.speakerId = speakerTurn.speakerId;
    if (speakerTurn?.speakerLabel !== undefined) result.speakerLabel = speakerTurn.speakerLabel;
    if (speakerTurn?.speakerColorIndex !== undefined) result.speakerColorIndex = speakerTurn.speakerColorIndex;
    if (speakerTurn?.speakerVoiceStatus !== undefined) result.speakerVoiceStatus = speakerTurn.speakerVoiceStatus;
    return result;
  }

  pruneStaleTurnIds(nowMs = Date.now(), maxAgeMs = 25_000): number[] {
    const pruned: number[] = [];
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (!entry) continue;
      if (canonicalTurnOutput(entry).trim().length === 0 && nowMs - entry.updatedAtMs >= maxAgeMs) {
        this.turns.delete(id);
        pruned.push(id);
      }
    }
    if (pruned.length > 0) {
      const set = new Set(pruned);
      this.order = this.order.filter((id) => !set.has(id));
    }
    return pruned;
  }

  pruneStaleTurns(nowMs = Date.now(), maxAgeMs = 25_000): number {
    return this.pruneStaleTurnIds(nowMs, maxAgeMs).length;
  }

  interruptTurn(turnId?: number, clearInput = false): void {
    const targetId = turnId ?? this.order[0];
    if (targetId === undefined) return;
    const entry = this.turns.get(targetId);
    if (!entry) return;
    entry.committedText = '';
    entry.volatileTailText = '';
    if (clearInput) {
      entry.input = '';
      entry.provisionalInput = undefined;
    }
    if (
      entry.input.trim().length === 0 &&
      (entry.provisionalInput ?? '').trim().length === 0 &&
      canonicalTurnOutput(entry).trim().length === 0
    ) {
      this.turns.delete(targetId);
      this.order = this.order.filter((id) => id !== targetId);
    }
  }

  getPreview(): CanonicalTurnRecord | undefined {
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (entry && canonicalTurnOutput(entry).trim().length > 0) return cloneCanonicalTurn(entry);
    }
    let latestWithInput: CanonicalTurnRecord | undefined;
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (
        entry &&
        (entry.input.trim().length > 0 || (entry.provisionalInput ?? '').trim().length > 0)
      ) {
        latestWithInput = entry;
      }
    }
    return latestWithInput ? cloneCanonicalTurn(latestWithInput) : undefined;
  }

  getActiveTurns(): CanonicalTurnRecord[] {
    const out: CanonicalTurnRecord[] = [];
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (!entry) continue;
      if (
        entry.input.trim().length > 0 ||
        (entry.provisionalInput ?? '').trim().length > 0 ||
        canonicalTurnOutput(entry).trim().length > 0
      ) {
        out.push(cloneCanonicalTurn(entry));
      }
    }
    return out;
  }

  drainAll(): CanonicalTurnRecord[] {
    const items: CanonicalTurnRecord[] = [];
    for (const id of this.order) {
      const entry = this.turns.get(id);
      if (entry) items.push(cloneCanonicalTurn(entry));
    }
    this.order = [];
    this.turns.clear();
    return items;
  }

  clear(): void {
    this.order = [];
    this.turns.clear();
  }
}

interface CanonicalGateConfig {
  idleRmsMin?: number;
  idleFloorMult?: number;
  playbackRmsMin?: number;
  hangoverMs?: number;
  playbackHangoverMs?: number;
  preRollMs?: number;
  minOnsetMs?: number;
}

interface CanonicalGateFrameInput {
  pcmBase64: string;
  silenceBase64: string;
  samplesLength: number;
  frameRms: number;
  noiseFloor: number;
  isProcessorSpeech: boolean;
  isRejectedNoise: boolean;
  playbackActive: boolean;
  nowMs: number;
  frameDurationMs?: number;
  sampleRate: number;
  whisperSafe: boolean;
  aecConfirmedOn: boolean;
  coalescePreRoll: boolean;
  applyBoundaryFade: boolean;
  config?: CanonicalGateConfig;
}

interface CanonicalGateFrameResult {
  framesToSend: string[];
  gateOpen: boolean;
  hasSpeechInTurn: boolean;
}

interface CanonicalPreRollEntry {
  pcmBase64: string;
  samples: number;
  sentAsSilence: boolean;
}

class CanonicalLiveSpeechGate {
  private config: CanonicalGateConfig = {};
  private preRoll: CanonicalPreRollEntry[] = [];
  private preRollSamples = 0;
  private pendingSilenceSkipSamples = 0;
  private hangoverRemainingMs = 0;
  private consecutiveSoftMs = 0;
  private gateOpen = false;
  private hasSpeechInTurn = false;
  private lastFrameActiveSpeech = false;
  private lastGateOpenAtMs = 0;
  private wasPlaybackActive = false;
  private readonly maxPlaybackPreRollSamples16k = Math.round((16000 * 100) / 1000);

  constructor(initialConfig?: CanonicalGateConfig) {
    if (initialConfig) this.updateConfig(initialConfig);
  }

  updateConfig(config?: CanonicalGateConfig): void {
    const next: CanonicalGateConfig = {};
    if (config) {
      if (typeof config.idleRmsMin === 'number' && Number.isFinite(config.idleRmsMin) && config.idleRmsMin >= 0) {
        next.idleRmsMin = config.idleRmsMin;
      }
      if (typeof config.idleFloorMult === 'number' && Number.isFinite(config.idleFloorMult) && config.idleFloorMult > 0) {
        next.idleFloorMult = config.idleFloorMult;
      }
      if (typeof config.playbackRmsMin === 'number' && Number.isFinite(config.playbackRmsMin) && config.playbackRmsMin >= 0) {
        next.playbackRmsMin = config.playbackRmsMin;
      }
      if (typeof config.hangoverMs === 'number' && Number.isFinite(config.hangoverMs) && config.hangoverMs >= 0) {
        next.hangoverMs = config.hangoverMs;
      }
      if (
        typeof config.playbackHangoverMs === 'number' &&
        Number.isFinite(config.playbackHangoverMs) &&
        config.playbackHangoverMs >= 0
      ) {
        next.playbackHangoverMs = config.playbackHangoverMs;
      }
      if (typeof config.preRollMs === 'number' && Number.isFinite(config.preRollMs) && config.preRollMs >= 0) {
        next.preRollMs = config.preRollMs;
      }
      if (typeof config.minOnsetMs === 'number' && Number.isFinite(config.minOnsetMs) && config.minOnsetMs >= 0) {
        next.minOnsetMs = config.minOnsetMs;
      }
    }
    this.config = next;
    if (next.preRollMs === 0) {
      this.preRoll = [];
      this.preRollSamples = 0;
    }
  }

  reset(): void {
    this.preRoll = [];
    this.preRollSamples = 0;
    this.pendingSilenceSkipSamples = 0;
    this.hangoverRemainingMs = 0;
    this.consecutiveSoftMs = 0;
    this.gateOpen = false;
    this.hasSpeechInTurn = false;
    this.lastFrameActiveSpeech = false;
    this.lastGateOpenAtMs = 0;
    this.wasPlaybackActive = false;
  }

  onShielded(): void {
    this.preRoll = [];
    this.preRollSamples = 0;
    this.pendingSilenceSkipSamples = 0;
    this.hangoverRemainingMs = 0;
    this.consecutiveSoftMs = 0;
    this.gateOpen = false;
    this.lastFrameActiveSpeech = false;
    this.wasPlaybackActive = false;
  }

  onTurnCompleted(): void {
    this.hasSpeechInTurn = this.lastFrameActiveSpeech;
  }

  isGateOpen(): boolean {
    return this.gateOpen;
  }

  hasSentSpeechSinceTurnReset(): boolean {
    return this.hasSpeechInTurn;
  }

  hasRecentSpeechActivity(nowMs: number, windowMs = 5000): boolean {
    if (this.hasSpeechInTurn || this.gateOpen) return true;
    if (this.lastGateOpenAtMs <= 0) return false;
    return nowMs - this.lastGateOpenAtMs <= windowMs;
  }

  evaluateFrame(input: CanonicalGateFrameInput): CanonicalGateFrameResult {
    const pickNonNeg = (a?: number, b?: number): number | undefined => {
      if (typeof a === 'number' && Number.isFinite(a) && a >= 0) return a;
      if (typeof b === 'number' && Number.isFinite(b) && b >= 0) return b;
      return undefined;
    };
    const pickPos = (a?: number, b?: number): number | undefined => {
      if (typeof a === 'number' && Number.isFinite(a) && a > 0) return a;
      if (typeof b === 'number' && Number.isFinite(b) && b > 0) return b;
      return undefined;
    };

    const overrideIdleRmsMin = pickNonNeg(input.config?.idleRmsMin, this.config.idleRmsMin);
    const overrideIdleFloorMult = pickPos(input.config?.idleFloorMult, this.config.idleFloorMult);
    const overridePlaybackRmsMin = pickNonNeg(input.config?.playbackRmsMin, this.config.playbackRmsMin);
    const effectiveHangoverMs = pickNonNeg(input.config?.hangoverMs, this.config.hangoverMs) ?? 1900;
    const effectivePlaybackHangoverMs = pickNonNeg(input.config?.playbackHangoverMs, this.config.playbackHangoverMs) ?? 700;
    const effectivePreRollMs = pickNonNeg(input.config?.preRollMs, this.config.preRollMs) ?? 400;
    const effectiveMinOnsetMs = pickNonNeg(input.config?.minOnsetMs, this.config.minOnsetMs) ?? 40;

    const safeNowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const frameRms = Number.isFinite(input.frameRms) ? input.frameRms : 0;
    const safeSampleRate = Number.isFinite(input.sampleRate) && input.sampleRate > 0 ? input.sampleRate : 16000;
    const safeSamples = Math.max(80, input.samplesLength > 0 ? input.samplesLength : 320);
    const hasExplicitDuration =
      typeof input.frameDurationMs === 'number' && Number.isFinite(input.frameDurationMs) && input.frameDurationMs > 0;
    const computedFrameDurationMs = (safeSamples / safeSampleRate) * 1000;
    const frameStepMs = hasExplicitDuration ? input.frameDurationMs ?? computedFrameDurationMs : computedFrameDurationMs;
    const onsetStepMs = frameStepMs;
    const hangoverStepMs = frameStepMs;

    const minFloor = input.whisperSafe || overrideIdleRmsMin !== undefined ? 0.0002 : 0.0015;
    const safeFloor = Number.isFinite(input.noiseFloor) ? Math.max(minFloor, input.noiseFloor) : 0.004;
    const playbackRmsMin = overridePlaybackRmsMin ?? (input.whisperSafe && input.aecConfirmedOn ? 0.004 : 0.022);
    const playbackFloorMult = input.whisperSafe && input.aecConfirmedOn ? 1.8 : 3.5;
    const idleRmsMin = overrideIdleRmsMin ?? (input.whisperSafe ? 0.0015 : 0.0055);
    const idleFloorMult = overrideIdleFloorMult ?? (input.whisperSafe ? 1.35 : 1.65);
    const activeThreshold = input.playbackActive
      ? Math.max(playbackRmsMin, safeFloor * playbackFloorMult)
      : Math.max(idleRmsMin, safeFloor * idleFloorMult);
    const preRollScale = safeSampleRate / 16000;
    const maxIdlePreRollSamples = Math.round(((16000 * effectivePreRollMs) / 1000) * preRollScale);
    const maxPlaybackPreRollSamples = Math.min(
      maxIdlePreRollSamples,
      Math.round(this.maxPlaybackPreRollSamples16k * preRollScale)
    );
    const wasOpenAtStart = this.gateOpen;

    if (input.playbackActive && !this.wasPlaybackActive) {
      this.consecutiveSoftMs = 0;
      while (this.preRoll.length > 0 && this.preRollSamples > maxPlaybackPreRollSamples) {
        const removed = this.preRoll.shift();
        if (removed) this.preRollSamples = Math.max(0, this.preRollSamples - removed.samples);
      }
      if (this.gateOpen) {
        const isLoudBargeIn = !input.isRejectedNoise && frameRms >= activeThreshold;
        if (isLoudBargeIn) {
          this.hangoverRemainingMs = Math.min(this.hangoverRemainingMs, effectivePlaybackHangoverMs);
        } else {
          this.hangoverRemainingMs = 0;
          this.gateOpen = false;
        }
      }
    }
    this.wasPlaybackActive = input.playbackActive;

    if (input.isRejectedNoise) {
      this.consecutiveSoftMs = 0;
    } else if (frameRms >= activeThreshold) {
      this.consecutiveSoftMs = Math.min(500, this.consecutiveSoftMs + onsetStepMs);
    } else {
      this.consecutiveSoftMs = 0;
    }

    let activeSpeechDetected: boolean;
    if (input.playbackActive) {
      activeSpeechDetected = this.gateOpen
        ? !input.isRejectedNoise && frameRms >= activeThreshold
        : this.consecutiveSoftMs >= 80;
    } else {
      activeSpeechDetected = (!input.isRejectedNoise && input.isProcessorSpeech) || this.consecutiveSoftMs >= effectiveMinOnsetMs;
    }

    if (activeSpeechDetected) {
      const wasClosed = !this.gateOpen;
      this.gateOpen = true;
      this.hasSpeechInTurn = true;
      this.lastFrameActiveSpeech = true;
      this.lastGateOpenAtMs = safeNowMs;
      this.hangoverRemainingMs = input.playbackActive ? effectivePlaybackHangoverMs : effectiveHangoverMs;
      if (wasClosed && this.preRoll.length > 0) {
        const flushed = this.preRoll.map((entry) => entry.pcmBase64);
        for (const entry of this.preRoll) {
          if (entry.sentAsSilence) this.pendingSilenceSkipSamples += entry.samples;
        }
        this.preRoll = [];
        this.preRollSamples = 0;
        flushed.push(input.pcmBase64);
        const frames = input.coalescePreRoll ? coalescePcm16Base64Chunks(flushed) : flushed;
        return { framesToSend: frames, gateOpen: true, hasSpeechInTurn: true };
      }
      return { framesToSend: [input.pcmBase64], gateOpen: true, hasSpeechInTurn: true };
    }

    if (this.hangoverRemainingMs > 0) {
      this.hangoverRemainingMs = Math.max(0, this.hangoverRemainingMs - hangoverStepMs);
      if (this.hangoverRemainingMs > 0) {
        this.gateOpen = true;
        this.lastGateOpenAtMs = safeNowMs;
        return { framesToSend: [input.pcmBase64], gateOpen: true, hasSpeechInTurn: this.hasSpeechInTurn };
      }
    }

    this.lastFrameActiveSpeech = false;
    const preRollLimitSamples = input.playbackActive ? maxPlaybackPreRollSamples : maxIdlePreRollSamples;
    this.gateOpen = false;
    const willApplyBoundaryFade = wasOpenAtStart && input.applyBoundaryFade;
    if (willApplyBoundaryFade) {
      const faded = applyPcm16FadeOutBase64(input.pcmBase64, 15, safeSampleRate);
      return { framesToSend: [faded], gateOpen: false, hasSpeechInTurn: this.hasSpeechInTurn };
    }

    const skipIdleSilence = this.pendingSilenceSkipSamples > 0;
    if (skipIdleSilence) {
      this.pendingSilenceSkipSamples = Math.max(0, this.pendingSilenceSkipSamples - safeSamples);
    }
    if (preRollLimitSamples <= 0) {
      this.preRoll = [];
      this.preRollSamples = 0;
    } else {
      this.preRoll.push({
        pcmBase64: input.pcmBase64,
        samples: safeSamples,
        sentAsSilence: !skipIdleSilence,
      });
      this.preRollSamples += safeSamples;
      while (this.preRoll.length > 1) {
        const oldest = this.preRoll[0];
        if (!oldest || this.preRollSamples - oldest.samples < preRollLimitSamples) break;
        const removed = this.preRoll.shift();
        if (removed) this.preRollSamples -= removed.samples;
      }
    }
    if (skipIdleSilence) {
      return { framesToSend: [], gateOpen: false, hasSpeechInTurn: this.hasSpeechInTurn };
    }
    return { framesToSend: [input.silenceBase64], gateOpen: false, hasSpeechInTurn: this.hasSpeechInTurn };
  }
}

// ---------------------------------------------------------------------------
// 1. soniox_assembler
// ---------------------------------------------------------------------------

function projectCompletedTurn(turn: CompletedSonioxTurn | null | undefined): unknown {
  if (!turn) return null;
  return {
    text: turn.text,
    unemittedInputDelta: turn.unemittedInputDelta ?? null,
    detectedLangHint: turn.detectedLangHint ?? null,
    fallbackTranslation: turn.fallbackTranslation ?? null,
    reason: turn.reason,
  };
}

function projectAssembleResult(res: SonioxAssembleResult | null | undefined): unknown {
  if (!res) return null;
  return {
    inputDelta: res.inputDelta,
    provisionalText: res.provisionalText === undefined ? null : res.provisionalText,
    postCompleteInputDelta: res.postCompleteInputDelta ?? null,
    postCompleteLangHint: res.postCompleteLangHint ?? null,
    postCompleteSpeaker: res.postCompleteSpeaker ?? null,
    completedTurn: projectCompletedTurn(res.completedTurn),
    additionalCompletedTurns: (res.additionalCompletedTurns ?? []).map(
      (item: SonioxAdditionalCompletedTurn) => ({
        inputDelta: item.inputDelta,
        completedTurn: projectCompletedTurn(item.completedTurn),
        activeSpeechText: item.activeSpeechText ?? null,
        activeSpeechLangHint: item.activeSpeechLangHint ?? null,
        activeSpeechSpeaker: item.activeSpeechSpeaker ?? null,
      })
    ),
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

function effectsAssembleResult(res: SonioxAssembleResult | null | undefined): string[] {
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

function makeAssemblerToken(rng: Rng, allowBoundary: boolean): SonioxStreamToken {
  const roll = rng();
  if (allowBoundary && roll < 0.12) return { text: '<end>', is_final: true };
  if (allowBoundary && roll < 0.22) return { text: '<fin>', is_final: true };
  const text = pick(rng, ASSEMBLER_TEXT_POOL);
  const isTranslation = chance(rng, 0.15);
  const token: SonioxStreamToken = {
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
      const event: Record<string, unknown> = {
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
      let commandTurn: CompletedSonioxTurn | null = null;
      let result: SonioxAssembleResult | null = null;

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
        const tokens: SonioxStreamToken[] = [];
        for (let t = 0; t < tokenCount; t++) {
          tokens.push(makeAssemblerToken(rng, step > 0));
        }
        const message: SonioxStreamMessage = { tokens };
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

type EchoLane = 'th' | 'partner' | 'all';

interface DuplexEvent {
  type: string;
  trackerPartnerLang: string;
  initialClock: number;
  op?: string;
  deltaMs?: number;
  turnId?: number;
  lane?: EchoLane;
  text?: string;
  durationMs?: number;
  remainingMs?: number;
  hardwareTailMs?: number;
  startsInMs?: number;
  now?: number;
  hadProvisionalActivity?: boolean;
  sinceMs?: number;
  untilMs?: number;
  avgConfidence?: number;
  confidenceIsCalibrated?: boolean;
  tailMs?: number;
  dropMinScore?: number;
  empty?: boolean | null;
  chunk?: string;
  prevOutputText?: string;
  nextInputText?: string;
  elapsedMs?: number;
  token?: SonioxStreamToken;
  partnerLang?: 'en' | 'et';
}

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
      const event: DuplexEvent = {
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
          const token: SonioxStreamToken = {
            text: pick(rng, ['สวัสดี', 'Hello', 'Starbucks', 'Tere', ' ', '500', 'Bonjour']),
            language: pick(rng, ['', 'th', 'en', 'et', 'fr']),
          };
          if (chance(rng, 0.5)) token.confidence = round1(rng() * 0.8 + 0.1);
          if (chance(rng, 0.3)) token.source_language = pick(rng, ['', 'th', 'en', 'et']);
          event.token = token;
          const partnerLang: 'en' | 'et' = chance(rng, 0.7) ? 'en' : 'et';
          event.partnerLang = partnerLang;
          if (op === 'classifyToken') {
            result = serializeLane(classifySonioxTokenLane(token, partnerLang));
          } else {
            result = isStrayThirdLanguageNoiseToken(token, partnerLang);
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
  private buffer = new CanonicalLiveTurnBuffer();
  private mode = 'idle';
  private partnerLang: CanonicalPartner;
  private committed: CommittedTurn[] = [];
  private pendingPhonetics = new Set<number>();
  private latePhoneticsDropped = 0;

  constructor(partnerLang = 'en') {
    this.partnerLang = normalizeCanonicalPartner(partnerLang);
  }

  apply(event: Record<string, unknown>): { snapshot: unknown; effects: string[] } {
    const effects: string[] = [];
    const type = typeof event.type === 'string' ? event.type : '';
    switch (type) {
      case 'start': {
        const mode = typeof event.mode === 'string' ? event.mode : 'idle';
        const partner = typeof event.partnerLang === 'string' ? normalizeCanonicalPartner(event.partnerLang) : null;
        if (mode === 'auto' || mode === 'manual') {
          this.mode = mode;
          if (partner) this.partnerLang = partner;
          this.buffer = new CanonicalLiveTurnBuffer();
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
          const turnId = typeof event.turnId === 'number' ? event.turnId : 0;
          const text = typeof event.text === 'string' ? event.text : '';
          if (text.length > 0 || this.buffer.getTurn(turnId) !== undefined) {
            this.buffer.appendInput(text, turnId, 0);
          }
          effects.push(text.length > 0 ? 'input_appended' : 'noop');
        }
        break;
      }
      case 'interim': {
        if (this.mode === 'idle') effects.push('ignore_idle');
        else {
          const turnId = typeof event.turnId === 'number' ? event.turnId : 0;
          const text = typeof event.text === 'string' ? event.text : '';
          if (text.length > 0 || this.buffer.getTurn(turnId) !== undefined) {
            this.buffer.setProvisionalInput(turnId, text, undefined, 0);
          }
          effects.push('interim_updated');
        }
        break;
      }
      case 'output': {
        if (this.mode === 'idle') effects.push('ignore_idle');
        else {
          const turnId = typeof event.turnId === 'number' ? event.turnId : 0;
          const text = typeof event.text === 'string' ? event.text : '';
          if (text.length > 0 || this.buffer.getTurn(turnId) !== undefined) {
            this.buffer.appendOutput(text, turnId, 0);
          }
          effects.push(text.length > 0 ? 'output_appended' : 'noop');
        }
        break;
      }
      case 'complete': {
        if (this.mode === 'idle') {
          effects.push('ignore_idle');
        } else {
          const turnIdArg = typeof event.turnId === 'number' ? event.turnId : undefined;
          const completed = this.buffer.completeTurnOrDrain(turnIdArg, false);
          const completedOutput = completed.committedText + completed.volatileTailText;
          const cleanInput = cleanLiveTranscript(completed.input);
          const cleanOutput = cleanLiveTranscript(completedOutput);
          if (!cleanOutput) {
            effects.push('drop_empty');
          } else {
            const resolved = resolveCanonicalLanguages(
              cleanInput,
              cleanOutput,
              typeof event.sourceLang === 'string' ? event.sourceLang : completed.sourceLang ?? null,
              typeof event.targetLang === 'string' ? event.targetLang : completed.targetLang ?? null,
              this.partnerLang,
              typeof event.speaker === 'string' ? event.speaker : null
            );
            const id = completed.turnId;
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
        const turnId = typeof event.turnId === 'number' ? event.turnId : 0;
        const phonetic = typeof event.phonetic === 'string' ? event.phonetic : '';
        if (this.pendingPhonetics.has(turnId)) {
          this.pendingPhonetics.delete(turnId);
          const turn = this.committed.find((item) => item.turnId === turnId);
          if (turn) turn.phonetic = phonetic;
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
          this.buffer = new CanonicalLiveTurnBuffer();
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
          this.buffer = new CanonicalLiveTurnBuffer();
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
        output: canonicalTurnOutput(turn),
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
  const lifecycleInputs = [
    'Hello there',
    'Where is the station?',
    'สวัสดีครับ',
    'ไป Starbucks กันมั้ย',
    'Tere hommikust',
    '<noise>',
    'How much is this?',
  ];
  const lifecycleOutputs = [
    'สวัสดีครับ',
    'Hello there',
    'สถานีอยู่ที่ไหน',
    'Do you want to go to Starbucks?',
    'Tere hommikust',
    'ราคาเท่าไหร่',
    'Tere',
  ];
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 3000 + i * 29;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const scenarioPartner = pick(rng, ['en', 'et'] as const);
    const reducer = new TsLifecycleReducer(scenarioPartner);
    let activeTurn = 1;
    let nextTurn = 1;

    const steps = randInt(rng, 6, 9);
    for (let step = 0; step < steps; step++) {
      // Scenario partner is carried on every event so the Swift driver can
      // initialize the reducer from the first event; scenario always begins with
      // a start event and reaches a committing complete sequence.
      const event: Record<string, unknown> = { partnerLang: scenarioPartner };
      let op: string;
      if (step === 0) {
        op = 'start';
        event.mode = pick(rng, ['auto', 'manual'] as const);
      } else if (step === 1) {
        op = 'input';
        event.turnId = activeTurn;
        event.text = pick(rng, lifecycleInputs);
      } else if (step === 2) {
        const useInterim = chance(rng, 0.6);
        if (useInterim) {
          op = 'interim';
          event.text = pick(rng, ['', ' partial', ' hello', 'ครับ']);
        } else {
          op = 'output';
          event.text = pick(rng, lifecycleOutputs);
        }
        event.turnId = activeTurn;
      } else if (step === 3) {
        op = 'output';
        event.turnId = activeTurn;
        event.text = pick(rng, lifecycleOutputs);
      } else if (step === 4) {
        op = 'complete';
        event.turnId = chance(rng, 0.65) ? activeTurn : null;
        if (chance(rng, 0.6)) event.sourceLang = pick(rng, [null, 'en', 'th', 'et']);
        if (chance(rng, 0.6)) event.targetLang = pick(rng, [null, 'en', 'th', 'et']);
        if (chance(rng, 0.5)) event.speaker = pick(rng, [null, 'auto', 'en', 'th', 'et']);
        activeTurn = ++nextTurn;
      } else {
        op = pick(rng, [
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
        if (op === 'start') {
          event.mode = pick(rng, ['auto', 'manual', 'auto', 'manual', 'bogus']);
          if (chance(rng, 0.5)) {
            event.partnerLang = chance(rng, 0.7) ? scenarioPartner : pick(rng, ['en', 'et']);
          } else {
            delete event.partnerLang;
          }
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
          if (typeof event.turnId === 'number' && event.turnId < 1) event.turnId = 1;
          event.phonetic = pick(rng, ['สวัดดี', 'สะ-หวัด-ดี', 'khop-khun']);
        }
      }
      event.type = op;

      const { snapshot, effects } = reducer.apply(event);
      pushStep(lines, category, id, seed, step, event, snapshot, effects);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 4. gathering_registry
// ---------------------------------------------------------------------------

type PcmFillSpec = { seed: number; samples: number; period: number };

function projectProfile(p: GatheringSpeakerProfile): unknown {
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
      const event: Record<string, unknown> = {
        type: op,
        initialClock: 50_000,
        ringMaxDurationMs: 5000,
        ringSampleRate: 8000,
      };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'ensure') {
        const speakerId = pick(rng, speakerIds);
        event.speakerId = speakerId;
        result = projectProfile(registry.ensureSpeaker(speakerId));
      } else if (op === 'record') {
        const speakerId = pick(rng, speakerIds);
        const fill: PcmFillSpec = pick(rng, pcmSpecs);
        const sampleRate = chance(rng, 0.8) ? 8000 : 16000;
        clock += randInt(rng, 200, 900);
        event.speakerId = speakerId;
        event.pcmFill = fill;
        event.sampleRate = sampleRate;
        event.nowMs = clock;
        const pcm = synthPcmEvent(fill);
        const rec = registry.recordSpeakerSpeech(speakerId, pcm, sampleRate, clock);
        result = {
          profile: projectProfile(rec.profile),
          changed: rec.changed,
          readyForClone: rec.readyForClone,
          enrollmentPcmBytes: rec.enrollmentPcm?.byteLength ?? 0,
        };
        if (rec.changed) effects.push('speaker_changed');
        if (rec.readyForClone) effects.push('ready_for_clone');
      } else if (op === 'update') {
        const speakerId = pick(rng, speakerIds);
        event.speakerId = speakerId;
        const customName = chance(rng, 0.7) ? pick(rng, ['', '  ', 'May', 'Guest — Two']) : undefined;
        const gender = chance(rng, 0.7) ? pick(rng, ['male', 'female', 'neutral'] as const) : undefined;
        if (customName !== undefined) event.customName = customName;
        if (gender !== undefined) event.gender = gender;
        const update: Parameters<GatheringSpeakerRegistry['applyUserUpdate']>[1] = {};
        if (customName !== undefined) update.customName = customName;
        if (gender !== undefined) update.gender = gender;
        result = projectProfile(registry.applyUserUpdate(speakerId, update));
      } else if (op === 'markCloning') {
        const speakerId = pick(rng, speakerIds);
        event.speakerId = speakerId;
        result = registry.markCloning(speakerId);
        if (result) effects.push('cloning_started');
      } else if (op === 'markCloned') {
        const speakerId = pick(rng, speakerIds);
        const clonedVoiceId = pick(rng, ['', 'voice_123', '  voice_abc  ']);
        event.speakerId = speakerId;
        event.clonedVoiceId = clonedVoiceId;
        result = registry.markCloned(speakerId, clonedVoiceId);
        if (result) effects.push('cloned');
      } else if (op === 'markCloneFailed') {
        const speakerId = pick(rng, speakerIds);
        event.speakerId = speakerId;
        result = registry.markCloneFailed(speakerId);
        if (result) effects.push('clone_failed');
      } else if (op === 'resolveEffective') {
        const rawSpeaker = chance(rng, 0.6) ? pick(rng, speakerIds) : undefined;
        if (rawSpeaker !== undefined) event.rawSpeaker = rawSpeaker;
        clock += randInt(rng, 0, 9000);
        event.nowMs = clock;
        result = registry.resolveEffectiveSpeakerId(rawSpeaker, clock);
      } else if (op === 'setCloneMinSpeechMs') {
        const ms = randInt(rng, 200, 6000);
        event.ms = ms;
        registry.setCloneMinSpeechMs(ms);
        result = null;
      } else if (op === 'estimatePitch') {
        const fill: PcmFillSpec = pick(rng, pcmSpecs);
        const sampleRate = chance(rng, 0.8) ? 8000 : 16000;
        event.pcmFill = fill;
        event.sampleRate = sampleRate;
        result = estimateSpeakerPitchHz(synthPcmEvent(fill), sampleRate);
        if (result !== null) effects.push('pitch_estimated');
      } else if (op === 'inferGender') {
        const pitchHz = chance(rng, 0.2) ? null : round1(rng() * 300);
        event.pitchHz = pitchHz;
        result = inferGenderFromPitchHz(pitchHz);
      } else if (op === 'ringPush') {
        const fill: PcmFillSpec = pick(rng, pcmSpecs);
        const playbackActive = chance(rng, 0.25);
        event.pcmFill = fill;
        event.playbackActive = playbackActive;
        ring.pushPcm(synthPcmEvent(fill), { playbackActive });
        result = null;
      } else if (op === 'ringExtract') {
        const startMs = randInt(rng, 0, 4000);
        const endMs = startMs + randInt(rng, -50, 3000);
        event.startMs = startMs;
        event.endMs = endMs;
        const extracted = ring.extractCleanRange(startMs, endMs);
        result = {
          pcmBytes: extracted.pcm.byteLength,
          durationMs: extracted.durationMs,
          pcmBase64: Buffer.from(extracted.pcm).toString('base64'),
        };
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

function projectMemory(memory: SpeakerMemory): unknown {
  return {
    vocabulary: [...memory.vocabulary],
    corrections: memory.corrections.map((c: LearnedCorrection) => ({
      heard: c.heard,
      meant: c.meant,
      lang: c.lang,
    })),
  };
}

interface RawCorrectionInput {
  id?: string;
  heard?: string;
  meant?: string;
  lang?: string;
}

interface RawMemoryInput {
  vocabulary?: string[];
  corrections?: RawCorrectionInput[];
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
      const event: Record<string, unknown> = { type: op };
      let result: unknown = null;
      if (op === 'sanitize') {
        const raw: RawMemoryInput = {};
        if (chance(rng, 0.9)) {
          raw.vocabulary = Array.from({ length: randInt(rng, 0, 5) }, () => pick(rng, terms));
        }
        if (chance(rng, 0.9)) {
          raw.corrections = Array.from({ length: randInt(rng, 0, 3) }, () => {
            const item: RawCorrectionInput = {};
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
        const term = pick(rng, terms);
        event.term = term;
        memory = addVocabularyTerm(memory, term);
      } else if (op === 'recordCorrection') {
        const heard = pick(rng, terms);
        const meant = pick(rng, terms);
        const lang = pick(rng, ['en', 'th', 'et'] as const);
        event.heard = heard;
        event.meant = meant;
        event.lang = lang;
        memory = recordCorrection(memory, { heard, meant, lang });
      } else if (op === 'removeVocab') {
        const rawValue = pick(rng, terms);
        const value = chance(rng, 0.25) ? rawValue.toUpperCase() : rawValue;
        event.value = value;
        const target = value.trim().toLowerCase();
        memory = {
          ...memory,
          vocabulary: memory.vocabulary.filter(
            (v) => v.trim().toLowerCase() !== target
          ),
        };
      } else if (op === 'extractAsr') {
        const direction = pick(rng, ['auto', 'en-to-th', 'th-to-en'] as const);
        const partnerLang = pick(rng, ['en', 'et'] as const);
        event.direction = direction;
        event.partnerLang = partnerLang;
        result = extractLearnedVocabForAsr(memory, direction, partnerLang);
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
      const event: Record<string, unknown> = { type: op, maxDurationMs: maxDuration };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'bufPush') {
        const base64 = pick(rng, MANUAL_B64);
        const frameDurationMs = pick(rng, [0, -5, 20, 120, 450, 900]);
        event.base64 = base64;
        event.frameDurationMs = frameDurationMs;
        const out = buffer.push(base64, frameDurationMs);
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
        const sampleCount = pick(rng, [-10, 0, 160, 320, 800, 1024]);
        const sampleRate = pick(rng, [0, 8000, 16000, 24000]);
        event.sampleCount = sampleCount;
        event.sampleRate = sampleRate;
        result = computePcm16FrameDurationMs(sampleCount, sampleRate);
      } else if (op === 'readyAction') {
        const pendingFinishAfterReady = chance(rng, 0.7);
        const drainingOrStartingMic = chance(rng, 0.3);
        const queuedFramesCount = pick(rng, [-1, 0, 1, 5]);
        event.pendingFinishAfterReady = pendingFinishAfterReady;
        event.drainingOrStartingMic = drainingOrStartingMic;
        event.queuedFramesCount = queuedFramesCount;
        result = resolveManualReadyAction({
          pendingFinishAfterReady,
          drainingOrStartingMic,
          queuedFramesCount,
        });
      } else if (op === 'switchLocal') {
        const turnMode = pick(rng, ['auto', 'manual'] as const);
        const manualStop = chance(rng, 0.4);
        const finishingTurn = chance(rng, 0.3);
        const micPipelineActive = chance(rng, 0.7);
        event.turnMode = turnMode;
        event.manualStop = manualStop;
        event.finishingTurn = finishingTurn;
        event.micPipelineActive = micPipelineActive;
        result = shouldSwitchManualTurnToLocalCapture({
          turnMode,
          manualStop,
          finishingTurn,
          micPipelineActive,
        });
      } else if (op === 'micDenied') {
        const err: unknown = pick(rng, [
          null,
          { name: 'NotAllowedError', message: '' },
          { name: 'Other', message: 'Permission denied by user' },
          { name: 'AbortError', message: 'busy' },
        ]);
        event.err = err;
        result = isMicPermissionDeniedError(err);
      } else if (op === 'shouldRetry') {
        const err: unknown = pick(rng, [
          null,
          { name: '', message: '' },
          { name: 'NotAllowedError', message: '' },
          { name: 'NotFoundError', message: '' },
          { name: 'AbortError', message: 'aborted' },
          { name: 'RequestTimeoutError', message: 'timeout' },
          { name: 'WeirdError', message: 'x' },
        ]);
        event.err = err;
        result = shouldRetryGetUserMediaError(err);
      } else if (op === 'formatMicError') {
        const err: unknown = pick(rng, [
          null,
          { name: 'NotAllowedError', message: '' },
          { name: 'NotFoundError', message: '' },
          { name: 'RequestTimeoutError', message: '' },
          { name: 'AbortError', message: '' },
        ]);
        event.err = err;
        result = formatMicStartErrorMessage(err);
      } else if (op === 'hasLiveTrack') {
        const trackOptions: Array<Parameters<typeof hasLiveUnmutedAudioTrack>[0]> = [
          null,
          [],
          [{ readyState: 'ended', enabled: true, muted: false }],
          [{ readyState: 'live', enabled: false, muted: false }],
          [{ readyState: 'live', enabled: true, muted: true }],
          [{ readyState: 'live', enabled: true, muted: false }],
          [{ readyState: 'ended' }, { readyState: 'live', enabled: true }],
        ];
        const tracks = pick(rng, trackOptions);
        event.tracks = tracks;
        result = hasLiveUnmutedAudioTrack(tracks);
      } else if (op === 'shouldRecreate') {
        const state = pick(rng, [null, '', 'running', 'suspended', 'closed', 'interrupted'] as const);
        const previousTurnStalled = chance(rng, 0.3);
        const wasBackgrounded = chance(rng, 0.2);
        event.state = state;
        event.previousTurnStalled = previousTurnStalled;
        event.wasBackgrounded = wasBackgrounded;
        result = shouldRecreateAudioContext({
          state: state as Parameters<typeof shouldRecreateAudioContext>[0]['state'],
          previousTurnStalled,
          wasBackgrounded,
        });
      } else if (op === 'shouldRecreatePostMic') {
        const state = pick(rng, [null, '', 'running', 'suspended', 'closed', 'interrupted'] as const);
        event.state = state;
        result = shouldRecreateAudioContextPostMic(
          state as Parameters<typeof shouldRecreateAudioContextPostMic>[0]
        );
      } else if (op === 'shouldFallbackScript') {
        const framesReceived = pick(rng, [-1, 0, 1, 12]);
        const isWorkletMode = chance(rng, 0.6);
        event.framesReceived = framesReceived;
        event.isWorkletMode = isWorkletMode;
        result = shouldFallbackToScriptProcessor({ framesReceived, isWorkletMode });
      } else if (op === 'shouldMarkSuspect') {
        const turnMode = pick(rng, ['auto', 'manual'] as const);
        const framesReceived = pick(rng, [-1, 0, 5, 19, 20, 25]);
        const nonZeroFrames = pick(rng, [-1, 0, 1, 10]);
        event.turnMode = turnMode;
        event.framesReceived = framesReceived;
        event.nonZeroFrames = nonZeroFrames;
        result = shouldMarkAudioContextSuspectOnTurnEnd({
          turnMode,
          framesReceived,
          nonZeroFrames,
        });
      } else if (op === 'shouldKeepFrame') {
        const turnMode = pick(rng, ['auto', 'manual'] as const);
        const manualStop = chance(rng, 0.5);
        event.turnMode = turnMode;
        event.manualStop = manualStop;
        result = shouldKeepManualAudioFrame({ turnMode, manualStop });
      } else if (op === 'canRescue') {
        const speaker = pick(rng, ['auto', 'en', 'th']);
        const inputAudioBase64 = pick(rng, [
          null,
          '',
          'short',
          'x'.repeat(63),
          'x'.repeat(64),
          'x'.repeat(80),
        ]);
        event.speaker = speaker;
        event.inputAudioBase64 = inputAudioBase64;
        result = canRescueManualTurnWithAudio({
          speaker,
          inputAudioBase64: inputAudioBase64 ?? undefined,
        });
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
type WalkieSlotParams = {
  myUid: string;
  myDeviceId: string;
  creatorUid: string;
  partnerUid: string;
  creatorDeviceId?: string;
  partnerDeviceId?: string;
  savedSlotHint?: 'creator' | 'partner' | null;
};

function projectRecords(messages: WalkieRecord[]): unknown[] {
  return messages.map((m) => ({ id: m.id, clientCreatedAtMs: m.clientCreatedAtMs, text: m.text }));
}

class TsWalkieReconciler {
  private remote: WalkieRecord[] = [];
  private optimistic: WalkieRecord[] = [];
  private static readonly maxOptimisticCount = 32;
  slot: string | null = null;
  reconnectCount = 0;

  private current(): WalkieRecord[] {
    return mergeWalkieMessages(this.remote, this.optimistic);
  }

  private boundOptimistic(): void {
    if (this.optimistic.length > TsWalkieReconciler.maxOptimisticCount) {
      this.optimistic = this.optimistic.slice(
        this.optimistic.length - TsWalkieReconciler.maxOptimisticCount
      );
    }
  }

  receiveRemoteSnapshot(incoming: WalkieRecord[]): string[] {
    this.remote = incoming.map((m) => ({ ...m }));
    this.optimistic = [];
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
    this.boundOptimistic();
    return ['append_optimistic'];
  }
  acknowledge(id: string): string[] {
    const before = this.optimistic.length;
    this.optimistic = this.optimistic.filter((m) => m.id !== id);
    return before === this.optimistic.length ? ['noop'] : ['acknowledged'];
  }
  reconnect(snapshot: WalkieRecord[], slotParams: WalkieSlotParams): string[] {
    this.remote = snapshot.map((m) => ({ ...m }));
    this.optimistic = [];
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

type WalkieLanguage = 'en' | 'th' | 'et';
type WalkiePartner = 'en' | 'et';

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
      const event: Record<string, unknown> = { type: op };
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
        const targetId = pick(rng, ['m1', 'm2', 'm3', 'msg_a', 'msg_b', 'mz']);
        event.id = targetId;
        effects = reconciler.acknowledge(targetId);
      } else if (op === 'reconnect') {
        const snapshot = Array.from({ length: randInt(rng, 0, 3) }, () => randRecord(rng));
        const slotParams: WalkieSlotParams = {
          myUid: pick(rng, ['', 'u1', 'u2']),
          myDeviceId: pick(rng, ['', 'dev_aaaaaaaaaa', 'dev_bbbbbbbbbb']),
          creatorUid: pick(rng, ['', 'u1', 'u2']),
          partnerUid: pick(rng, ['', 'u1', 'u2', 'u3']),
          creatorDeviceId: pick(rng, [undefined, '', 'dev_aaaaaaaaaa']),
          partnerDeviceId: pick(rng, [undefined, '', 'dev_bbbbbbbbbb']),
          savedSlotHint: pick(rng, [undefined, null, 'creator', 'partner'] as const),
        };
        event.snapshot = snapshot;
        event.slotParams = slotParams;
        effects = reconciler.reconnect(snapshot, slotParams);
      } else if (op === 'reset') {
        effects = reconciler.reset();
      } else if (op === 'normalizeRoom') {
        const raw = pick(rng, [' ab-cd 123 ', 'abc123', 'ZZZZZZ', '!!', 'a-b-c-d-e-f-g']);
        event.raw = raw;
        result = normalizeRoomCode(raw);
      } else if (op === 'isValidRoom') {
        const code = pick(rng, ['ABCDEF', 'abc123', 'ABCDE', 'ABCDEFG', 'AB CDEF', '234567']);
        event.code = code;
        result = isValidRoomCode(code);
      } else if (op === 'deepLink') {
        const search = pick(rng, [
          '?mode=walkie&room=ABCDEF',
          '?mode=WALKIE&room=ab-cd-ef',
          'room=ABCDEF',
          '?mode=walkie&room=ABCD',
          '?mode=other&room=ABCDEF',
          '?mode=other&room=ZZ',
        ]);
        event.search = search;
        result = parseWalkieDeepLink(search);
      } else if (op === 'inviteUrl') {
        const origin = pick(rng, [
          'https://khuu.example.com',
          'https://khuu.example.com/',
          'https://x.test///',
        ]);
        const roomCode = pick(rng, ['abcdef', 'AB-CD-EF', '']);
        event.origin = origin;
        event.roomCode = roomCode;
        result = buildWalkieInviteUrl(origin, roomCode);
      } else if (op === 'walkieLanguages') {
        const myLang: WalkieLanguage = pick(rng, ['en', 'th', 'et'] as const);
        const partnerNonThaiLang: WalkiePartner = pick(rng, ['en', 'et'] as const);
        event.myLang = myLang;
        event.partnerNonThaiLang = partnerNonThaiLang;
        result = resolveWalkieLanguages(myLang, partnerNonThaiLang);
      } else if (op === 'textDirection') {
        const text = pick(rng, [
          '',
          'Hello there',
          'สวัสดีครับ',
          'ไป Grab กัน',
          'Starbucks',
          'Tere hommikust',
          '12345',
          'Hello สวัสดี',
        ]);
        const myLang: WalkieLanguage = pick(rng, ['en', 'th', 'et'] as const);
        const partnerNonThaiLang: WalkiePartner = pick(rng, ['en', 'et'] as const);
        event.text = text;
        event.myLang = myLang;
        event.partnerNonThaiLang = partnerNonThaiLang;
        result = resolveWalkieTextDirection({ text, myLang, partnerNonThaiLang });
      } else if (op === 'autoDirection') {
        const myLang: WalkieLanguage = pick(rng, ['en', 'th', 'et'] as const);
        const partnerMemberLang = pick(rng, [null, 'en', 'th', 'et'] as const);
        event.myLang = myLang;
        event.partnerMemberLang = partnerMemberLang;
        result = shouldUseAutoLiveDirectionForWalkie(myLang, partnerMemberLang);
      } else if (op === 'sendOnRelease') {
        const pressDurationMs = pick(rng, [-1, 0, 250, 499, 500, 900]);
        const wasAlreadyRecordingOnPress = chance(rng, 0.3);
        event.pressDurationMs = pressDurationMs;
        event.wasAlreadyRecordingOnPress = wasAlreadyRecordingOnPress;
        result = shouldSendWalkieOnRelease(pressDurationMs, wasAlreadyRecordingOnPress);
      } else if (op === 'partnerOnline') {
        const lastSeenMs = pick(rng, [null, 0, 100_000, 200_000]);
        const nowMs = 200_000;
        const thresholdMs = pick(rng, [100_000, 150_000]);
        event.lastSeenMs = lastSeenMs;
        event.nowMs = nowMs;
        event.thresholdMs = thresholdMs;
        result = isPartnerOnlineRecently(lastSeenMs, nowMs, thresholdMs);
      } else if (op === 'deviceIdValid') {
        const deviceId = pick(rng, [
          'dev_abcdefghij',
          'dev_ABCdefghij',
          'dev_short',
          'xxx_abcdefghij',
        ]);
        event.id = deviceId;
        result = isValidDeviceId(deviceId);
      } else if (op === 'allowedUids') {
        const creatorUid = pick(rng, ['', 'u1', ' u1 ']);
        const partnerUid = pick(rng, ['', 'u1', 'u2', ' u2 ']);
        event.creatorUid = creatorUid;
        event.partnerUid = partnerUid;
        result = buildRoomAllowedUids(creatorUid, partnerUid);
      } else if (op === 'slots') {
        const slotParams: WalkieSlotParams = {
          myUid: pick(rng, ['', 'u1', 'u2', 'u3']),
          myDeviceId: pick(rng, ['', 'dev_aaaaaaaaaa', 'dev_bbbbbbbbbb', 'dev_cccccccccc']),
          creatorUid: pick(rng, ['', 'u1', 'u2']),
          partnerUid: pick(rng, ['', 'u1', 'u2']),
          creatorDeviceId: pick(rng, [undefined, '', 'dev_aaaaaaaaaa']),
          partnerDeviceId: pick(rng, [undefined, '', 'dev_bbbbbbbbbb']),
          savedSlotHint: pick(rng, [undefined, null, 'creator', 'partner'] as const),
        };
        event.slotParams = slotParams;
        result = resolveMyWalkieSlot(slotParams);
      } else if (op === 'mergeMessages') {
        const remote = Array.from({ length: randInt(rng, 0, 3) }, () => randRecord(rng));
        const optimistic = Array.from({ length: randInt(rng, 0, 3) }, () => randRecord(rng));
        event.remote = remote;
        event.optimistic = optimistic;
        result = projectRecords(mergeWalkieMessages(remote, optimistic));
      } else if (op === 'actionError') {
        const message = pick(rng, [
          '',
          'plain failure',
          '{"error":"permission denied"}',
          '{"error":"room full"}',
          'missing or insufficient permissions',
          'permission-denied',
        ]);
        const fallback = 'Could not send';
        event.message = message;
        event.fallback = fallback;
        result = formatWalkieActionError(message ? new Error(message) : null, fallback);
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
    const gate = new CanonicalLiveSpeechGate();
    let clock = 100_000;

    const steps = randInt(rng, 5, 9);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, [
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
      const event: Record<string, unknown> = { type: op, initialClock: 100_000 };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'config') {
        const cfg: CanonicalGateConfig = {};
        if (chance(rng, 0.7)) cfg.idleRmsMin = round1(rng() * 0.02);
        if (chance(rng, 0.7)) cfg.idleFloorMult = round1(rng() * 2.5 + 0.5);
        if (chance(rng, 0.7)) cfg.playbackRmsMin = round1(rng() * 0.05);
        if (chance(rng, 0.7)) cfg.hangoverMs = randInt(rng, 0, 2500);
        if (chance(rng, 0.7)) cfg.playbackHangoverMs = randInt(rng, 0, 1500);
        if (chance(rng, 0.7)) cfg.preRollMs = pick(rng, [0, 100, 250, 400, 600]);
        if (chance(rng, 0.4)) cfg.minOnsetMs = pick(rng, [0, 20, 40, 80, 120]);
        event.config = chance(rng, 0.15) ? null : cfg;
        gate.updateConfig(event.config === null ? undefined : cfg);
      } else if (op === 'reset') {
        gate.reset();
      } else if (op === 'shielded') {
        gate.onShielded();
      } else if (op === 'turnCompleted') {
        gate.onTurnCompleted();
      } else if (op === 'coalesce') {
        const count = randInt(rng, 1, 4);
        const chunks = Array.from({ length: count }, () => pick(rng, pcmPool));
        event.chunks = chunks;
        event.maxBytes = pick(rng, [2, 40, 6400]);
        result = coalescePcm16Base64Chunks(chunks, Number(event.maxBytes));
        effects.push(`coalesced:${(result as string[]).length}`);
      } else if (op === 'fade') {
        const base64 = pick(rng, pcmPool);
        const fadeMs = pick(rng, [0, 5, 15, 30]);
        const sampleRate = pick(rng, [8000, 16000, 24000]);
        event.base64 = base64;
        event.fadeMs = fadeMs;
        event.sampleRate = sampleRate;
        result = applyPcm16FadeOutBase64(base64, fadeMs, sampleRate);
        effects.push('faded');
      } else {
        clock += randInt(rng, 15, 600);
        const rejectedNoise = chance(rng, 0.15);
        const frameInput: CanonicalGateFrameInput = {
          pcmBase64: pick(rng, pcmPool),
          silenceBase64: pick(rng, silencePool),
          samplesLength: pick(rng, [160, 320, 480, 640]),
          frameRms: chance(rng, 0.25) ? 0 : round1(rng() * 0.12 * 1000) / 1000,
          noiseFloor: round1(rng() * 0.05 * 1000) / 1000,
          isProcessorSpeech: rejectedNoise ? false : chance(rng, 0.4),
          isRejectedNoise: rejectedNoise,
          playbackActive: chance(rng, 0.35),
          nowMs: clock,
          sampleRate: pick(rng, [8000, 16000, 24000]),
          whisperSafe: chance(rng, 0.4),
          aecConfirmedOn: chance(rng, 0.5),
          coalescePreRoll: chance(rng, 0.5),
          applyBoundaryFade: chance(rng, 0.5),
        };
        const duration = pick(rng, [undefined, 10, 20, 40]);
        if (duration !== undefined) frameInput.frameDurationMs = duration;
        if (chance(rng, 0.4)) {
          const cfg: CanonicalGateConfig = {};
          if (chance(rng, 0.5)) cfg.idleRmsMin = round1(rng() * 0.01);
          if (chance(rng, 0.5)) cfg.hangoverMs = randInt(rng, 0, 1000);
          if (chance(rng, 0.5)) cfg.preRollMs = pick(rng, [0, 100, 400]);
          if (chance(rng, 0.4)) cfg.minOnsetMs = pick(rng, [0, 20, 40, 80]);
          frameInput.config = cfg;
        }
        event.input = frameInput;
        const res = gate.evaluateFrame(frameInput);
        result = {
          framesToSend: res.framesToSend,
          gateOpen: res.gateOpen,
          hasSpeechInTurn: res.hasSpeechInTurn,
        };
        effects.push(`emit_frames:${res.framesToSend.length}`, res.gateOpen ? 'gate_open' : 'gate_closed');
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
    let lastObservedPlaybackEndedAt = 0;

    const steps = randInt(rng, 5, 9);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, [
        'evaluate',
        'evaluate',
        'evaluate',
        'evaluate',
        'config',
        'reset',
        'fullDuplex',
        'disarm',
      ]);
      const event: Record<string, unknown> = { type: op, initialClock: 10_000 };
      let result: unknown = null;
      const effects: string[] = [];

      if (op === 'config') {
        const cfg: { decayMinMs?: number; decayMaxMs?: number } = {};
        if (chance(rng, 0.8)) cfg.decayMinMs = randInt(rng, 0, 1200);
        if (chance(rng, 0.8)) cfg.decayMaxMs = randInt(rng, 0, 1600);
        event.config = chance(rng, 0.15) ? null : cfg;
        shield.updateConfig(event.config === null ? undefined : cfg);
      } else if (op === 'reset') {
        shield.reset();
        lastObservedPlaybackEndedAt = 0;
      } else if (op === 'fullDuplex') {
        const turnMode = pick(rng, ['auto', 'manual'] as const);
        const sessionModel = pick(rng, [
          'soniox-gemini-polish',
          'soniox-sts-v6',
          'gemini-live',
          'apple-offline',
        ]);
        const aecStatus = pick(rng, ['on', 'off', 'unknown'] as const);
        const runtimeEchoLeak = chance(rng, 0.25);
        const duplexMode = pick(rng, ['auto', 'full-duplex', 'half-duplex'] as const);
        event.turnMode = turnMode;
        event.sessionModel = sessionModel;
        event.aecStatus = aecStatus;
        event.runtimeEchoLeak = runtimeEchoLeak;
        event.duplexMode = duplexMode;
        result = isFullDuplexLiveSession(turnMode, sessionModel, {
          aecStatus,
          runtimeEchoLeak,
          duplexMode,
        });
      } else if (op === 'disarm') {
        const rawObserved = chance(rng, 0.5)
          ? pick(rng, [0, clock - randInt(rng, 0, 2000), clock + randInt(rng, 0, 500)])
          : null;
        event.playbackEndedAtMs = rawObserved;
        const internals = shield as unknown as {
          quietMsAfterPlayback: number;
          wasShielded: boolean;
          clearedPlaybackEndedAt: number;
        };
        const observed = rawObserved ?? lastObservedPlaybackEndedAt;
        internals.quietMsAfterPlayback = 0;
        internals.wasShielded = false;
        internals.clearedPlaybackEndedAt = Math.max(
          internals.clearedPlaybackEndedAt,
          Number.isFinite(observed) ? observed : 0
        );
      } else if (op === 'evaluate') {
        clock += randInt(rng, 20, 120);
        if (chance(rng, 0.15)) playbackEndedAt = clock - randInt(rng, 0, 1500);
        if (chance(rng, 0.12)) externalEndedAt = clock - randInt(rng, 0, 1500);
        const fullDuplex = chance(rng, 0.3);
        const turnMode = pick(rng, ['auto', 'auto', 'auto', 'manual'] as const);
        const voiceOutputMuted = chance(rng, 0.3);
        const modelResponding = chance(rng, 0.3);
        const modelRespondingAtMs = clock - randInt(rng, 0, 5000);
        const activeLiveSourcesCount = pick(rng, [0, 0, 0, 1, 2]);
        const isExternalPlaybackActive = chance(rng, 0.25);
        const forcedHoldUntilMs = chance(rng, 0.25) ? clock + randInt(rng, 0, 400) : 0;
        const frameRms = round1(rng() * 0.08 * 1000) / 1000;
        const noiseFloor = round1(rng() * 0.03 * 1000) / 1000;
        const frameDurationMs = pick(rng, [10, 20, 20, 40]);
        const externalPlaybackEndedAtMs = fullDuplex ? externalEndedAt : 0;
        const input = {
          nowMs: clock,
          turnMode,
          voiceOutputMuted,
          modelResponding,
          modelRespondingAtMs,
          activeLiveSourcesCount,
          isExternalPlaybackActive,
          playbackEndedAtMs: playbackEndedAt,
          forcedHoldUntilMs,
          frameRms,
          noiseFloor,
          frameDurationMs,
          fullDuplex,
          // Non-full-duplex uses playbackEndedAtMs only in TS; the iOS shell also honors
          // externalPlaybackEndedAtMs there, so keep the unused field neutral to avoid
          // intentionally diverging stale timestamps.
          externalPlaybackEndedAtMs,
        };
        event.input = input;
        const observedPlaybackEndedAt = fullDuplex
          ? externalPlaybackEndedAtMs
          : Math.max(playbackEndedAt, externalPlaybackEndedAtMs);
        if (Number.isFinite(observedPlaybackEndedAt) && observedPlaybackEndedAt > 0) {
          lastObservedPlaybackEndedAt = observedPlaybackEndedAt;
        }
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
      let finalSource = sourceText;
      let finalOutput = outputText;
      if (mode === 'empty') finalOutput = pick(rng, ['', '   ']);
      else if (mode === 'long') finalOutput = `${outputText} ${pick(rng, GUARD_TH)} ${pick(rng, GUARD_EN)} ${pick(rng, GUARD_EN)}`;
      else if (mode === 'meta') finalOutput = pick(rng, GUARD_META_SAMPLES);
      else if (mode === 'thai-in-latin') finalOutput = `${pick(rng, GUARD_EN)} ${pick(rng, GUARD_TH)}`;
      else if (mode === 'latin-in-thai') finalOutput = `${pick(rng, GUARD_TH)} Starbucks 2026`;
      else if (mode === 'loop') finalOutput = pick(rng, ['hello hello hello', 'สวัสดีสวัสดีสวัสดี', 'ขอบคุณ ขอบคุณ ขอบคุณ']);
      else if (mode === 'random') {
        const a = pick(rng, [...GUARD_EN, ...GUARD_TH, ...GUARD_ET]);
        const b = pick(rng, [...GUARD_EN, ...GUARD_TH, ...GUARD_ET]);
        finalSource = a;
        finalOutput = chance(rng, 0.2) ? '' : `${b} ${chance(rng, 0.4) ? pick(rng, GUARD_META_SAMPLES) : ''}`.trim();
      } else if (mode === 'paren') {
        finalOutput = `${pick(rng, GUARD_TH)} (${pick(rng, GUARD_EN)})`;
      }
      const event: Record<string, unknown> = {
        type: 'evaluate',
        sourceText: finalSource,
        outputText: finalOutput,
        targetLang,
      };
      const res = evaluateTranslationGuardrail({
        sourceText: finalSource,
        outputText: finalOutput,
        targetLang,
      });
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

interface GeneratedUncertainSpan {
  start: number;
  end: number;
  text: string;
  confidence: number;
  isEntityOrNumber?: boolean;
}

function makeSpansForText(rng: Rng, text: string): GeneratedUncertainSpan[] {
  const spanCount = randInt(rng, 0, 3);
  const spans: GeneratedUncertainSpan[] = [];
  const candidates = text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  for (let i = 0; i < spanCount; i++) {
    let start: number;
    let end: number;
    let exact: string;
    if (candidates.length > 0 && chance(rng, 0.85)) {
      const word = pick(rng, candidates);
      const idx = text.indexOf(word);
      start = idx >= 0 ? idx : 0;
      end = Math.min(text.length, start + word.length);
      if (chance(rng, 0.2)) {
        start = Math.max(0, start - 1);
      }
      // Exercise clamped exact-match spans: negative raw start at text start and
      // raw end past text length at the end.
      if (start === 0 && chance(rng, 0.35)) {
        start = -randInt(rng, 1, 3);
      }
      if (end === text.length && chance(rng, 0.35)) {
        end = text.length + randInt(rng, 1, 4);
      }
      const clampedStart = Math.max(0, Math.min(text.length, start));
      const clampedEnd = Math.max(clampedStart, Math.min(text.length, end));
      exact = text.slice(clampedStart, clampedEnd) || word;
    } else {
      start = randInt(rng, -3, Math.max(0, text.length - 1));
      end = start + randInt(rng, 1, 6);
      if (chance(rng, 0.2)) end = text.length + randInt(rng, 1, 4);
      const clampedStart = Math.max(0, Math.min(text.length, start));
      const clampedEnd = Math.max(clampedStart, Math.min(text.length, Math.max(end, start + 1)));
      exact = text.slice(clampedStart, clampedEnd);
      if (!exact) exact = text.slice(0, Math.min(text.length, 1));
    }
    // Occasionally create an overlapping span targeting the previous span's tail.
    if (spans.length > 0 && chance(rng, 0.3)) {
      const prev = spans[spans.length - 1];
      if (prev) {
        start = Math.max(-2, prev.start + randInt(rng, 0, 2));
        end = Math.max(start + 1, prev.end + randInt(rng, 1, 3));
        const clampedStart = Math.max(0, Math.min(text.length, start));
        const clampedEnd = Math.max(clampedStart, Math.min(text.length, end));
        exact = text.slice(clampedStart, clampedEnd) || prev.text;
      }
    }
    const span: GeneratedUncertainSpan = {
      start,
      end,
      text: exact,
      confidence: pick(rng, [0.3, 0.5, 0.6, 0.7, 0.9]),
    };
    if (chance(rng, 0.3)) span.isEntityOrNumber = chance(rng, 0.5);
    spans.push(span);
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
      const op = pick(rng, ['segment', 'segment', 'segment', 'join'] as const);
      if (op === 'segment') {
        const text = pick(rng, UNCERTAIN_TEXTS);
        const spans = makeSpansForText(rng, text);
        const event: Record<string, unknown> = { type: 'segment', text, spans };
        const segs = canonicalSegmentText(text, spans, 1.01).map(projectCanonicalSegment);
        pushStep(lines, category, id, seed, step, event, { result: segs }, []);
      } else {
        const committed = pick(rng, committedPool);
        const provisional = pick(rng, provisionalPool);
        const event: Record<string, unknown> = { type: 'join', committed, provisional };
        const joined = joinCanonicalCommittedProvisional(committed, provisional);
        pushStep(
          lines,
          category,
          id,
          seed,
          step,
          event,
          { result: { separator: joined.separator, joined: joined.joined } },
          []
        );
      }
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 12. live_turn_buffer
// ---------------------------------------------------------------------------

function projectBufferSnapshot(t: CanonicalTurnRecord | null | undefined): unknown {
  return projectCanonicalTurn(t);
}

function projectCompleted(t: CanonicalTurnRecord | null | undefined): unknown {
  return projectCanonicalTurn(t);
}

function projectPreRoll(
  sampleRate: number,
  maxDurationMs: number,
  capacitySamples: number,
  samples: number[]
): unknown {
  return {
    sampleRate,
    maxDurationMs,
    capacitySamples,
    count: samples.length,
    samples: [...samples],
  };
}

function generateTurnBufferTraces(): TraceLine[] {
  const lines: TraceLine[] = [];
  const category = 'live_turn_buffer';
  const texts = ['', 'Hello', ' there', 'สวัสดี', 'ครับ', 'Tere', '  ', 'abc'];
  const outputs = ['', 'Hi', 'สวัสดีครับ', 'Tere!', 'ok', '  '];
  const langPool = [undefined, 'en', 'th', 'et'] as const;
  const samplePool = [-2, -1, -0.5, 0, 0.25, 0.5, 1, 1.5, 2.25];
  const voiceStatuses = ['preset', 'cloning', 'cloned', 'failed', 'future_status'];
  const spanTexts = ['Hel', 'Hello', ' world', 'สวัสดี', 'Tere'];
  for (let i = 0; i < SCENARIO_COUNT; i++) {
    const seed = 12_000 + i * 67;
    const rng = makeRng(seed);
    const id = scenarioId(category, i);
    const buf = new CanonicalLiveTurnBuffer();
    let clock = 1000;
    const preRollSampleRate = pick(rng, [8000, 16000, 24000]);
    const preRollMaxDurationMs = pick(rng, [100, 125, 250]);
    const preRollCapacity = Math.round((preRollSampleRate * preRollMaxDurationMs) / 1000);
    let preRollSamples: number[] = [];
    const preRollSnapshot = (): unknown =>
      projectPreRoll(preRollSampleRate, preRollMaxDurationMs, preRollCapacity, preRollSamples);
    const preRollAppend = (values: number[]): void => {
      if (values.length === 0 || preRollCapacity <= 0) return;
      preRollSamples.push(...values);
      const overflow = preRollSamples.length - preRollCapacity;
      if (overflow > 0) preRollSamples.splice(0, overflow);
    };
    const ops = [
      'appendInput',
      'appendInput',
      'setProvisional',
      'setInputMetadata',
      'setInputMetadata',
      'appendOutput',
      'appendOutput',
      'commitVolatile',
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
      'preRollAppend',
      'preRollAppend',
      'preRollSnapshot',
      'preRollClear',
    ] as const;
    const steps = randInt(rng, 5, 10);
    for (let step = 0; step < steps; step++) {
      const op = pick(rng, ops);
      const event: Record<string, unknown> = {
        type: op,
        preRollSampleRate,
        preRollMaxDurationMs,
      };
      const turnId = randInt(rng, 0, 3);
      let result: unknown = null;
      const effects: string[] = [];
      clock += randInt(rng, 0, 5000);

      if (op === 'appendInput') {
        const text = pick(rng, texts);
        event.text = text;
        event.turnId = turnId;
        event.nowMs = clock;
        const src = pick(rng, langPool);
        const tgt = pick(rng, langPool);
        if (src !== undefined) event.sourceLang = src;
        if (tgt !== undefined) event.targetLang = tgt;
        buf.appendInput(text, turnId, clock, {
          sourceLang: event.sourceLang as string | undefined,
          targetLang: event.targetLang as string | undefined,
        });
      } else if (op === 'setProvisional') {
        const text = pick(rng, texts);
        event.text = text;
        event.turnId = turnId;
        event.nowMs = clock;
        const src = pick(rng, langPool);
        const tgt = pick(rng, langPool);
        if (src !== undefined) event.sourceLang = src;
        if (tgt !== undefined) event.targetLang = tgt;
        buf.setProvisionalInput(
          turnId,
          text,
          {
            sourceLang: event.sourceLang as string | undefined,
            targetLang: event.targetLang as string | undefined,
          },
          clock
        );
      } else if (op === 'setInputMetadata') {
        event.turnId = turnId;
        event.nowMs = clock;
        const meta: {
          avgConfidence?: number;
          uncertainSpans?: CanonicalSegmentSpan[];
          speakingRateWpm?: number;
          speakerId?: string;
          speakerLabel?: string;
          speakerColorIndex?: number;
          speakerVoiceStatus?: string;
        } = {};
        if (chance(rng, 0.7)) {
          const avg = round1(rng() * 100) / 100;
          event.avgConfidence = avg;
          meta.avgConfidence = avg;
        }
        if (chance(rng, 0.7)) {
          const spanCount = randInt(rng, 0, 2);
          const spans: CanonicalSegmentSpan[] = Array.from({ length: spanCount }, () => {
            const start = randInt(rng, -2, 5);
            const end = start + randInt(rng, 1, 4);
            const span: CanonicalSegmentSpan = {
              start,
              end,
              text: pick(rng, spanTexts),
              confidence: round1(rng() * 100) / 100,
            };
            if (chance(rng, 0.5)) span.isEntityOrNumber = chance(rng, 0.5);
            return span;
          });
          event.uncertainSpans = spans;
          meta.uncertainSpans = spans;
        }
        if (chance(rng, 0.6)) {
          const wpm = randInt(rng, 60, 220);
          event.speakingRateWpm = wpm;
          meta.speakingRateWpm = wpm;
        }
        if (chance(rng, 0.7)) {
          const speakerId = pick(rng, ['', '  ', 'spk_1', 'spk_2']);
          event.speakerId = speakerId;
          meta.speakerId = speakerId;
        }
        if (chance(rng, 0.7)) {
          const speakerLabel = pick(rng, ['', '  ', 'May', 'Guest 1']);
          event.speakerLabel = speakerLabel;
          meta.speakerLabel = speakerLabel;
        }
        if (chance(rng, 0.7)) {
          const color = pick(rng, [-1, 0, 1, 3]);
          event.speakerColorIndex = color;
          meta.speakerColorIndex = color;
        }
        if (chance(rng, 0.7)) {
          const status = pick(rng, voiceStatuses);
          event.speakerVoiceStatus = status;
          meta.speakerVoiceStatus = status;
        }
        buf.setInputMetadata(turnId, meta, clock);
      } else if (op === 'appendOutput') {
        const text = pick(rng, outputs);
        const isFinal = chance(rng, 0.6);
        event.text = text;
        event.turnId = turnId;
        event.nowMs = clock;
        event.isFinal = isFinal;
        const src = pick(rng, langPool);
        const tgt = pick(rng, langPool);
        if (src !== undefined) event.sourceLang = src;
        if (tgt !== undefined) event.targetLang = tgt;
        buf.appendOutput(
          text,
          turnId,
          clock,
          {
            sourceLang: event.sourceLang as string | undefined,
            targetLang: event.targetLang as string | undefined,
          },
          isFinal
        );
      } else if (op === 'commitVolatile') {
        event.turnId = turnId;
        event.nowMs = clock;
        result = projectCanonicalTurn(buf.commitVolatileOutput(turnId, clock));
      } else if (op === 'touch') {
        event.turnId = turnId;
        event.nowMs = clock;
        buf.touchTurn(turnId, clock);
      } else if (op === 'complete') {
        event.turnId = turnId;
        const r = buf.completeTurn(turnId);
        result = projectCompleted(r);
        if (r.input || canonicalTurnOutput(r)) effects.push('completed');
      } else if (op === 'completeOrDrain') {
        const idArg = chance(rng, 0.75) ? turnId : undefined;
        const drainWhenMissing = chance(rng, 0.5);
        event.turnId = idArg ?? null;
        event.drainWhenMissing = drainWhenMissing;
        const r = buf.completeTurnOrDrain(idArg, drainWhenMissing);
        result = projectCompleted(r);
        if (r.input || canonicalTurnOutput(r)) effects.push('completed');
      } else if (op === 'getPreview') {
        result = projectBufferSnapshot(buf.getPreview());
      } else if (op === 'getActiveTurns') {
        result = buf.getActiveTurns().map((turn) => projectBufferSnapshot(turn));
      } else if (op === 'drainAll') {
        result = buf.drainAll().map((turn) => projectBufferSnapshot(turn));
      } else if (op === 'prune') {
        event.nowMs = clock + randInt(rng, 0, 40_000);
        event.maxAgeMs = pick(rng, [5000, 25_000, 100_000]);
        const nowMs = Number(event.nowMs);
        const maxAgeMs = Number(event.maxAgeMs);
        const ids = buf.pruneStaleTurnIds(nowMs, maxAgeMs);
        result = ids;
        if (ids.length > 0) effects.push(`pruned:${ids.length}`);
      } else if (op === 'interrupt') {
        const idArg = chance(rng, 0.5) ? turnId : undefined;
        const clearInput = chance(rng, 0.5);
        event.turnId = idArg ?? null;
        event.clearInput = clearInput;
        buf.interruptTurn(idArg, clearInput);
      } else if (op === 'discard') {
        event.turnId = turnId;
        buf.discardTurn(turnId);
      } else if (op === 'expireStaleInputOnly') {
        event.turnId = turnId;
        result = buf.expireStaleInputOnly(turnId);
        if (result === true) effects.push('expired');
      } else if (op === 'hasPendingInputOnly') {
        const arg = chance(rng, 0.6) ? turnId : undefined;
        event.turnId = arg ?? null;
        result = buf.hasPendingInputOnly(arg);
      } else if (op === 'clear') {
        buf.clear();
      } else if (op === 'preRollAppend') {
        const samples = Array.from({ length: randInt(rng, 1, 6) }, () => pick(rng, samplePool));
        event.samples = samples;
        preRollAppend(samples);
        result = preRollSnapshot();
      } else if (op === 'preRollSnapshot') {
        result = preRollSnapshot();
      } else if (op === 'preRollClear') {
        preRollSamples = [];
        result = preRollSnapshot();
      }

      const snapshot = {
        result,
        preview: projectBufferSnapshot(buf.getPreview()),
        active: buf.getActiveTurns().map((turn) => projectBufferSnapshot(turn)),
        hasAnyContent: buf.hasAnyContent(),
        hasPendingInputOnly: buf.hasPendingInputOnly(),
        hasAnyOutput: buf.hasAnyOutput(),
        preRoll: preRollSnapshot(),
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
      const op = pick(rng, ['resolve', 'resolve', 'resolve', 'detect'] as const);
      if (op === 'resolve') {
        const partnerLang = pick(rng, ['en', 'et'] as const);
        const speaker = pick(rng, ['auto', 'auto', 'en', 'et', 'th'] as const);
        const inputText = pick(rng, LANG_TEXTS);
        const outputText = pick(rng, LANG_TEXTS);
        const event: Record<string, unknown> = {
          type: 'resolve',
          speaker,
          inputText,
          outputText,
          partnerLang,
        };
        let hintSource: string | null = null;
        let hintTarget: string | null = null;
        const hintMode = pick(rng, [
          'none',
          'both',
          'both',
          'sourceOnly',
          'targetOnly',
          'nonThaiPair',
        ] as const);
        if (hintMode === 'both') {
          if (chance(rng, 0.5)) {
            hintSource = 'th';
            hintTarget = partnerLang;
          } else {
            hintSource = partnerLang;
            hintTarget = 'th';
          }
        } else if (hintMode === 'sourceOnly') {
          hintSource = pick(rng, ['th', partnerLang, 'en', 'et']);
        } else if (hintMode === 'targetOnly') {
          hintTarget = pick(rng, ['th', partnerLang, 'en', 'et']);
        } else if (hintMode === 'nonThaiPair') {
          hintSource = pick(rng, ['en', 'et']);
          hintTarget = pick(rng, ['en', 'et']);
        }
        if (hintSource !== null) event.hintSourceLang = hintSource;
        if (hintTarget !== null) event.hintTargetLang = hintTarget;
        const res = resolveCanonicalLanguages(
          inputText,
          outputText,
          hintSource,
          hintTarget,
          partnerLang,
          speaker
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
        const text = pick(rng, LANG_TEXTS);
        const partnerLang = pick(rng, ['en', 'et'] as const);
        const event: Record<string, unknown> = {
          type: 'detect',
          text,
          partnerLang,
        };
        const detected = detectCanonicalLanguage(text, partnerLang);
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

const args = process.argv.slice(2);
let checkOnly = false;
let outDir = OUT_DIR;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--check') {
    checkOnly = true;
  } else if (arg === '--out') {
    const next = args[index + 1];
    if (!next) throw new Error('--out requires a directory argument');
    outDir = path.resolve(process.cwd(), next);
    index += 1;
  } else if (arg?.startsWith('--out=')) {
    outDir = path.resolve(process.cwd(), arg.slice('--out='.length));
  } else {
    throw new Error(`Unknown argument: ${String(arg)}`);
  }
}

const generated = categories.map(([name, gen]) => ({ name, lines: gen() }));
let totalLines = 0;
const scenarioIds = new Set<string>();
for (const { lines } of generated) {
  for (const line of lines) scenarioIds.add(line.scenarioId);
  totalLines += lines.length;
}
if (scenarioIds.size < 500) {
  throw new Error(`Expected at least 500 scenarios, generated ${scenarioIds.size}`);
}

if (checkOnly) {
  const drift: string[] = [];
  for (const { name, lines } of generated) {
    const file = path.join(outDir, `${name}.jsonl`);
    const expected = serializeCategory(lines);
    if (!fs.existsSync(file)) {
      drift.push(`${name}.jsonl: missing (run npm run parity:generate)`);
      continue;
    }
    const actual = fs.readFileSync(file, 'utf8');
    if (actual !== expected) {
      drift.push(`${name}.jsonl: stale (run npm run parity:generate)`);
    }
  }
  if (drift.length > 0) {
    console.error('[parity] drift detected:\n' + drift.map((item) => `  - ${item}`).join('\n'));
    process.exit(1);
  }
  console.log(
    `[parity] drift check passed: ${totalLines} steps / ${scenarioIds.size} scenarios match ${outDir}`
  );
} else {
  for (const { name, lines } of generated) {
    writeCategory(outDir, name, lines);
    console.log(`[parity] ${name}: ${lines.length} steps`);
  }
  console.log(
    `[parity] wrote ${totalLines} steps / ${scenarioIds.size} scenarios to ${outDir}`
  );
}
