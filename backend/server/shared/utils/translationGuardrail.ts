import { gzipSync } from 'node:zlib';

export type TranslationGuardrailReason =
  | 'empty_output'
  | 'length_ratio'
  | 'script_purity'
  | 'meta_commentary'
  | 'parenthetical_gloss'
  | 'repetition_loop';

export interface TranslationGuardrailResult {
  ok: boolean;
  reason?: TranslationGuardrailReason;
  detail?: string;
}

export interface EvaluateTranslationGuardrailParams {
  sourceText: string;
  outputText: string;
  /** Target language code (`th`, `en`, `et`, ...). Only EN<->TH thresholds are language-specific. */
  targetLang: string;
  sourceLang?: string;
}

const THAI_SCALAR_RE = /[\u0E00-\u0E7F]/gu;
const LATIN_LETTER_RE = /\p{Script=Latin}/gu;
const LATIN_SCRIPT_WORD_RE = /\p{Script=Latin}+/gu;

const EN_META_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'nuance', regex: /\bnuance\b/i },
  { label: 'in thai', regex: /\bin thai\b/i },
  { label: 'literally means', regex: /\bliterally means\b/i },
  { label: 'polite particle', regex: /\bpolite particle\b/i },
  {
    label: 'carries a nuance',
    regex: /\bcarries a (?:[A-Za-z]+[ ,]+){0,4}(?:nuance|connotation|tone)\b/i,
  },
  {
    label: 'cultural note',
    regex: /\bcultural (?:note|nuance|context|explanation|meaning)\b/i,
  },
  { label: 'as an ai', regex: /\bas an ai\b/i },
  { label: 'here is the translation', regex: /\bhere(?:'s| is) the translation\b/i },
  { label: 'this phrase means', regex: /\bthis phrase (?:means|carries)\b/i },
  { label: 'would you like me to', regex: /\bwould you like me to\b/i },
  { label: 'note:', regex: /^\s*note\s*:/i },
];

// Unambiguous Finnish-only markers absent from the source that indicate
// Finnish drift in Estonian output (TH -> ET production guardrail).
const FINNISH_ONLY_MARKERS: readonly string[] = [
  'minä',
  'sinä',
  'kyllä',
  'tämä',
  'tuo',
  'hyvä',
  'kiitos',
  'anteeksi',
  'en ole',
];

const ET_META_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'tõlge:', regex: /^\s*tõlge\s*:/iu },
  { label: 'märkus:', regex: /^\s*märkus\s*:/iu },
  { label: 'selgitus:', regex: /^\s*selgitus\s*:/iu },
  { label: 'tähendus:', regex: /^\s*tähendus\s*:/iu },
  {
    label: 'eesti keeles tähendab see',
    regex: /eesti\s+keeles\s+tähendab\s+see/iu,
  },
  { label: 'see väljend tähendab', regex: /see\s+väljend\s+tähendab/iu },
  { label: 'see sõna tähendab', regex: /see\s+sõna\s+tähendab/iu },
  { label: 'tai keeles tähendab', regex: /tai\s+keeles\s+tähendab/iu },
  { label: 'võib tõlkida kui', regex: /võib\s+tõlkida\s+kui/iu },
  { label: 'sõna-sõnalt tähendab', regex: /sõna-sõnalt\s+tähendab/iu },
  {
    label: 'quoted gloss',
    regex: /[„“"'][^„“"']+["“”']\s+tähendab\b/iu,
  },
];

const TH_META_PHRASES: ReadonlyArray<string> = [
  'ความหมายแฝง',
  'ในภาษาไทย',
  'คำลงท้าย',
  'ช่วยเน้นความหมาย',
  'ฟังดูสุภาพ',
  'แปลเป็นภาษาไทยว่า',
  'หมายเหตุ',
];

const UNSPACED_LATIN_LOOP_RE =
  /([A-Za-zÄÖÜÕŠŽäöüõšž]{3,16})\1{2,}/iu;
const TRAILING_PARENTHETICAL_RE = /\([^()]*\)\s*[.!?…]*$/u;
const TRAILING_DASH_GLOSS_RE = /(?:—|–|--|\s-\s)([^—–]*?)\s*[.!?…]*$/u;

const THAI_REPEAT_MIN_CHUNK_SCALARS = 2;
const THAI_REPEAT_MAX_CHUNK_SCALARS = 16;
const THAI_REPEAT_MIN_REPEATS = 3;
const THAI_REPEAT_UNCONDITIONAL_REPEATS = 4;
const THAI_REPEAT_SHORT_CHUNK_SCALARS = 2;
const THAI_RUN_SEPARATOR_PUNCT_CODES: ReadonlySet<number> = new Set([
  0x2c, 0x2e, 0x3b, 0x3a, 0x21, 0x3f, 0x2026, 0x2014, 0x2013, 0x2d,
]);
const MAX_FAITHFUL_REPEAT_COUNT = 4;
const MAX_FAITHFUL_SOURCE_EXTRA_TOKENS_PURE = 1;
const MAX_FAITHFUL_SOURCE_EXTRA_TOKENS_EMBEDDED = 2;
const MAX_FAITHFUL_OUTPUT_EXTRA_TOKENS_EMBEDDED = 3;

const SHORT_SOURCE_MAX_LEN = 12;
const MEDIUM_SOURCE_MAX_LEN = 40;
const SHORT_SOURCE_THAI_ET_FACTOR = 4.0;
const SHORT_SOURCE_THAI_ET_OFFSET = 34;
const SHORT_SOURCE_DEFAULT_FACTOR = 3.5;
const SHORT_SOURCE_DEFAULT_OFFSET = 30;
const MEDIUM_SOURCE_THAI_MAX_RATIO = 2.2;
const MEDIUM_SOURCE_THAI_ET_MAX_RATIO = 3.0;
const MEDIUM_SOURCE_DEFAULT_MAX_RATIO = 2.5;
const LONG_SOURCE_THAI_MAX_RATIO = 1.8;
const LONG_SOURCE_THAI_ET_MAX_RATIO = 2.4;
const LONG_SOURCE_DEFAULT_MAX_RATIO = 2.0;
const MIN_THAI_SCRIPT_CHECK_LENGTH = 25;
const MAX_LATIN_SHARE_FOR_THAI = 0.35;
const MAX_THAI_SHARE_FOR_PARTNER = 0.2;
const MIN_COMPRESSION_CHECK_BYTES = 80;
const THAI_MAX_COMPRESSION_RATIO = 3.3;
const DEFAULT_MAX_COMPRESSION_RATIO = 2.4;
const MAX_TRAILING_GLOSS_SHARE = 0.3;
const META_QUESTION_MAX_EXPANSION = 2.5;
const META_QUESTION_MIN_CHARS = 80;
const THAI_META_QUESTION_MAX_EXPANSION = 1.8;
const THAI_META_QUESTION_MIN_CHARS = 60;
const TARGET_LANG_PREFIX_CHARS = 2;

function scalarLength(value: string): number {
  return Array.from(value).length;
}

function countMatches(value: string, regex: RegExp): number {
  const matches = value.match(regex);
  return matches ? matches.length : 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripSourceVerbatimLatinTokens(
  output: string,
  source: string
): string {
  if (!source) return output;
  const sourceTokens = new Set(
    (source.match(LATIN_SCRIPT_WORD_RE) ?? []).map((token) =>
      token.toLowerCase()
    )
  );
  if (sourceTokens.size === 0) return output;
  const tokens = output.match(LATIN_SCRIPT_WORD_RE);
  if (!tokens || tokens.length === 0) return output;
  let stripped = output;
  const seen = new Set<string>();
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (sourceTokens.has(key)) {
      stripped = stripped.replace(
        new RegExp(
          `(?<!\\p{Script=Latin})${escapeRegExp(token)}(?!\\p{Script=Latin})`,
          'giu'
        ),
        ' '
      );
    }
  }
  return stripped;
}

function stripSourceVerbatimThaiTokens(
  output: string,
  source: string
): string {
  if (!source) return output;
  // Mirror stripSourceVerbatimLatinTokens: only whitespace/punctuation-delimited
  // Thai tokens that appear verbatim in the source (e.g. สบายดี in
  // "คำว่า สบายดี หมายถึงอะไร") are treated as quoted source words.
  const sourceTokens = new Set<string>();
  for (const run of source.match(/[\u0E00-\u0E7F]+/gu) ?? []) {
    if (run.length >= 2) sourceTokens.add(run);
  }
  if (sourceTokens.size === 0) return output;
  let stripped = output;
  // Longest first so a full quoted phrase is stripped before shorter subwords.
  const sortedTokens = [...sourceTokens].sort((a, b) => b.length - a.length);
  for (const token of sortedTokens) {
    stripped = stripped.replace(new RegExp(escapeRegExp(token), 'g'), ' ');
  }
  return stripped;
}

const FINNISH_ONLY_MARKER_REGEXES: ReadonlyArray<{
  marker: string;
  regex: RegExp;
}> = FINNISH_ONLY_MARKERS.map((marker) => ({
  marker,
  regex: new RegExp(
    `(?<![\\p{L}])${escapeRegExp(marker)}(?![\\p{L}])`,
    'iu'
  ),
}));

function findFinnishLeakageMarker(
  output: string,
  source: string
): string | null {
  for (const { marker, regex } of FINNISH_ONLY_MARKER_REGEXES) {
    if (regex.test(output) && !regex.test(source)) {
      return marker;
    }
  }
  return null;
}

function hasMetaPhraseAbsentFromSource(
  outputLower: string,
  sourceLower: string,
  phrase: string
): boolean {
  if (!outputLower.includes(phrase)) return false;
  if (sourceLower.includes(phrase)) return false;
  return true;
}

function sourceAsksAboutLanguage(sourceLower: string): boolean {
  return (
    /\b(?:nuance|meaning|means|note|particle|translate|translation|thai|thailand|word|phrase|culture|cultural)\b/i.test(
      sourceLower
    ) ||
    /(?:หมายถึง|หมายความ|แปลว่า|แปลว่าอะไร|ความหมาย|คำว่า|ภาษาไทย|คำลงท้าย|หมายเหตุ)/u.test(
      sourceLower
    ) ||
    /\b(?:tõlge|tähendab|märkus|sõna|väljend|eesti keeles|tai keeles)\b/iu.test(
      sourceLower
    )
  );
}

const THAI_POLITE_PARTICLES: ReadonlySet<string> = new Set([
  'ครับ',
  'ค่ะ',
  'คะ',
  'นะ',
  'นะครับ',
  'นะคะ',
  'จ้า',
  'ครับผม',
]);

function normalizeGuardrailLoopTokens(value: string): string[] {
  return value
    .trim()
    .split(/(?:\s|[,;—–…]|\.{2,})+/u)
    .map((token) =>
      token
        .toLowerCase()
        .replace(
          /^[.!?,;:"'“”‘’()[\]…—–-]+|[.!?,;:"'“”‘’()[\]…—–-]+$/g,
          ''
        )
    )
    .filter(Boolean);
}

function isThaiScalarChar(value: string): boolean {
  const code = value.codePointAt(0);
  return code !== undefined && code >= 0x0e00 && code <= 0x0e7f;
}

function isThaiRunSeparatorChar(value: string): boolean {
  if (/\s/u.test(value)) return true;
  const code = value.codePointAt(0);
  return (
    code !== undefined && THAI_RUN_SEPARATOR_PUNCT_CODES.has(code)
  );
}

interface ThaiRepeatMeasurement {
  repeats: number;
  hadSeparatorBetweenCopies: boolean;
  end: number;
}

function measureThaiRepeat(
  scalars: readonly string[],
  start: number,
  length: number
): ThaiRepeatMeasurement {
  let cursor = start + length;
  let repeats = 1;
  let hadSeparatorBetweenCopies = false;
  for (;;) {
    let probe = cursor;
    let skippedSeparator = false;
    while (
      probe < scalars.length &&
      isThaiRunSeparatorChar(scalars[probe]!)
    ) {
      probe += 1;
      skippedSeparator = true;
    }
    const probeEnd = probe + length;
    if (probeEnd > scalars.length) break;
    let same = true;
    for (let offset = 0; offset < length; offset += 1) {
      if (scalars[probe + offset] !== scalars[start + offset]) {
        same = false;
        break;
      }
    }
    if (!same) break;
    repeats += 1;
    if (skippedSeparator) hadSeparatorBetweenCopies = true;
    cursor = probeEnd;
  }
  return { repeats, hadSeparatorBetweenCopies, end: cursor };
}

function hasNonSeparatorAfter(
  scalars: readonly string[],
  index: number
): boolean {
  let probe = index;
  while (
    probe < scalars.length &&
    isThaiRunSeparatorChar(scalars[probe]!)
  ) {
    probe += 1;
  }
  return probe < scalars.length;
}

/**
 * Tightened unspaced Thai loop detector shared by the guardrail and transcript
 * delooping. Rejects >=4 contiguous repeats of any 2..16-scalar chunk, >=3
 * repeats of a >=3-scalar chunk, or >=3 separated repeats of a 2-scalar chunk;
 * an unspaced 2-scalar triple is treated as natural/accidental overlap.
 */
export function hasUnspacedThaiLoop(output: string): boolean {
  const scalars = Array.from(output);
  if (
    scalars.length <
    THAI_REPEAT_MIN_CHUNK_SCALARS * THAI_REPEAT_MIN_REPEATS
  ) {
    return false;
  }
  for (let start = 0; start < scalars.length; start += 1) {
    if (!isThaiScalarChar(scalars[start]!)) continue;
    const maxLength = Math.min(
      THAI_REPEAT_MAX_CHUNK_SCALARS,
      scalars.length - start
    );
    for (
      let length = THAI_REPEAT_MIN_CHUNK_SCALARS;
      length <= maxLength;
      length += 1
    ) {
      if (!isThaiScalarChar(scalars[start + length - 1]!)) break;
      const measurement = measureThaiRepeat(scalars, start, length);
      if (measurement.repeats >= THAI_REPEAT_UNCONDITIONAL_REPEATS) {
        return true;
      }
      if (measurement.repeats >= THAI_REPEAT_MIN_REPEATS) {
        if (length > THAI_REPEAT_SHORT_CHUNK_SCALARS) return true;
        if (
          length === THAI_REPEAT_SHORT_CHUNK_SCALARS &&
          measurement.hadSeparatorBetweenCopies
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

interface ThaiRepeatAnalysis {
  maxRepeats: number;
  hasTrailingContent: boolean;
}

function analyzeThaiRepeatSource(source: string): ThaiRepeatAnalysis {
  const scalars = Array.from(source);
  let maxRepeats = 0;
  let hasTrailingContent = false;
  if (
    scalars.length <
    THAI_REPEAT_MIN_CHUNK_SCALARS * THAI_REPEAT_MIN_REPEATS
  ) {
    return { maxRepeats, hasTrailingContent };
  }
  for (let start = 0; start < scalars.length; start += 1) {
    if (!isThaiScalarChar(scalars[start]!)) continue;
    const maxLength = Math.min(
      THAI_REPEAT_MAX_CHUNK_SCALARS,
      scalars.length - start
    );
    for (
      let length = THAI_REPEAT_MIN_CHUNK_SCALARS;
      length <= maxLength;
      length += 1
    ) {
      if (!isThaiScalarChar(scalars[start + length - 1]!)) break;
      const measurement = measureThaiRepeat(scalars, start, length);
      if (measurement.repeats < THAI_REPEAT_MIN_REPEATS) continue;
      const trailing = hasNonSeparatorAfter(scalars, measurement.end);
      if (measurement.repeats > maxRepeats) {
        maxRepeats = measurement.repeats;
        hasTrailingContent = trailing;
      } else if (measurement.repeats === maxRepeats && trailing) {
        hasTrailingContent = true;
      }
    }
  }
  return { maxRepeats, hasTrailingContent };
}

interface TokenRepeatAnalysis {
  maxRun: number;
  hasTrailingContent: boolean;
}

function analyzeTokenRepeatSource(
  tokens: readonly string[]
): TokenRepeatAnalysis {
  let maxRun = 0;
  let hasTrailingContent = false;
  let index = 0;
  while (index < tokens.length) {
    let end = index + 1;
    while (end < tokens.length && tokens[end] === tokens[index]) {
      end += 1;
    }
    const runLength = end - index;
    const trailing = end < tokens.length;
    if (runLength > maxRun) {
      maxRun = runLength;
      hasTrailingContent = trailing;
    } else if (runLength === maxRun && trailing) {
      hasTrailingContent = true;
    }
    index = end;
  }
  return { maxRun, hasTrailingContent };
}

interface SourceRepeatProfile {
  maxRepeatCount: number;
  tokenCount: number;
  hasTrailingContent: boolean;
}

function resolveSourceRepeatProfile(
  source: string
): SourceRepeatProfile | null {
  if (!source.trim()) return null;
  const sourceTokens = normalizeGuardrailLoopTokens(source);
  const tokenProfile = analyzeTokenRepeatSource(sourceTokens);
  const thaiProfile = analyzeThaiRepeatSource(source);
  const maxRepeatCount = Math.max(
    tokenProfile.maxRun,
    thaiProfile.maxRepeats
  );
  if (
    maxRepeatCount < 3 ||
    maxRepeatCount > MAX_FAITHFUL_REPEAT_COUNT
  ) {
    return null;
  }
  let hasTrailingContent = false;
  if (tokenProfile.maxRun === maxRepeatCount) {
    hasTrailingContent =
      hasTrailingContent || tokenProfile.hasTrailingContent;
  }
  if (thaiProfile.maxRepeats === maxRepeatCount) {
    hasTrailingContent =
      hasTrailingContent || thaiProfile.hasTrailingContent;
  }
  return {
    maxRepeatCount,
    tokenCount: sourceTokens.length,
    hasTrailingContent,
  };
}

function pureUnspacedThaiRepeatCount(token: string): number | null {
  const scalars = Array.from(token);
  if (
    scalars.length <
      THAI_REPEAT_MIN_CHUNK_SCALARS * THAI_REPEAT_MIN_REPEATS ||
    !scalars.every((scalar) => isThaiScalarChar(scalar))
  ) {
    return null;
  }
  const maxPeriod = Math.min(
    THAI_REPEAT_MAX_CHUNK_SCALARS,
    Math.floor(scalars.length / THAI_REPEAT_MIN_REPEATS)
  );
  for (let period = THAI_REPEAT_MIN_CHUNK_SCALARS; period <= maxPeriod; period += 1) {
    if (scalars.length % period !== 0) continue;
    const repeatCount = scalars.length / period;
    if (repeatCount < THAI_REPEAT_MIN_REPEATS) continue;
    let matches = true;
    for (let index = 0; index < scalars.length; index += 1) {
      if (scalars[index] !== scalars[index % period]) {
        matches = false;
        break;
      }
    }
    if (matches) return repeatCount;
  }
  return null;
}

function hasRepeatingTokenSpanLoop(tokens: readonly string[]): boolean {
  if (tokens.length < 3) return false;

  const maxSpan = Math.min(8, Math.floor(tokens.length / 3));
  for (let span = 1; span <= maxSpan; span += 1) {
    for (let start = 0; start + span * 3 <= tokens.length; start += 1) {
      let repeats = 1;
      while (
        start + (repeats + 1) * span <= tokens.length &&
        tokens
          .slice(start + repeats * span, start + (repeats + 1) * span)
          .every((tok, idx) => tok === tokens[start + idx])
      ) {
        repeats += 1;
      }
      if (span >= 2) {
        if (repeats >= 3) return true;
        continue;
      }
      if (repeats >= 4) return true;
      if (
        repeats >= 3 &&
        (scalarLength(tokens[start]!) >= 2 ||
          /[\u0E00-\u0E7F]/u.test(tokens[start]!))
      ) {
        return true;
      }
    }
  }
  return false;
}

export const DOMINANT_LOOP_STOPWORDS: ReadonlySet<string> = new Set([
  'the',
  'a',
  'an',
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'and',
  'or',
  'i',
  'you',
  'it',
  'is',
  'are',
  'be',
  'my',
  'me',
  'we',
  'he',
  'she',
  'they',
  'that',
  'this',
  'ja',
  'et',
  'ma',
  'sa',
  'ta',
  'ei',
  'see',
  'kui',
  'และ',
  'ที่',
  'ของ',
  'ใน',
  'ก็',
  'จะ',
  'ได้',
  'มี',
  'ไป',
  'มา',
  'ไม่',
  'ผม',
  'ฉัน',
  'คุณ',
  'เขา',
  'มัน',
  'เรา',
]);

function isEligibleDominantLoopToken(token: string): boolean {
  if (DOMINANT_LOOP_STOPWORDS.has(token)) return false;
  if (scalarLength(token) >= 2) return true;
  return /[\u0E00-\u0E7F]/u.test(token);
}

/**
 * Returns the dominant eligible non-consecutive token when an output is a
 * high-frequency token loop (e.g. interleaved "like" or "แบบว่า" decoder
 * drift), or `null` when no loop is present. Structural stopwords are excluded
 * from dominance counting because natural sentences repeat them.
 */
export function dominantLoopToken(output: string): string | null {
  const tokens = normalizeGuardrailLoopTokens(output);
  const total = tokens.length;
  if (total < 5) return null;
  const eligible = tokens.filter(isEligibleDominantLoopToken);
  if (eligible.length === 0) return null;
  const counts = new Map<string, number>();
  for (const token of eligible) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  let dominant: string | null = null;
  let maxCount = 0;
  for (const token of eligible) {
    const count = counts.get(token) ?? 0;
    if (count > maxCount) {
      maxCount = count;
      dominant = token;
    }
  }
  if (dominant === null) return null;
  const isDominantLoop =
    (total >= 8 && maxCount >= 5 && maxCount / total >= 0.45) ||
    (total >= 5 && total <= 7 && maxCount >= 4);
  return isDominantLoop ? dominant : null;
}

export function hasDominantTokenLoop(output: string): boolean {
  return dominantLoopToken(output) !== null;
}

function hasRawRepetitionLoop(output: string): boolean {
  if (hasUnspacedThaiLoop(output)) return true;
  if (UNSPACED_LATIN_LOOP_RE.test(output)) return true;
  if (hasDominantTokenLoop(output)) return true;
  return hasRepeatingTokenSpanLoop(normalizeGuardrailLoopTokens(output));
}

/**
 * Strictly recognizes a literal 3x/4x repeated interjection translation (e.g.
 * "No, no, no!" -> "ไม่ ไม่ ไม่!", "No, no, no!" -> "ไม่ไม่ไม่", or a short
 * embedded repeat such as "Wait, wait, wait, I'm coming" ->
 * "รอเดี๋ยว รอเดี๋ยว รอเดี๋ยว ฉันกำลังไป"). The source must itself contain a
 * genuine 3x/4x repeated token or unspaced Thai chunk; the output may contain
 * exactly one bounded matching repeat no longer than the source run (capped at
 * 4), with at most one distinct trailing Thai polite particle. No 5+ repeats,
 * multi-span loops, or secondary loops are allowed.
 */
export function isFaithfulRepeatedInterjection(
  output: string,
  source: string
): boolean {
  const sourceProfile = resolveSourceRepeatProfile(source);
  if (!sourceProfile) return false;

  const outputTokens = normalizeGuardrailLoopTokens(output);
  if (outputTokens.length === 0) return false;

  const lastIndex = outputTokens.length - 1;
  const lastToken = outputTokens[lastIndex];
  const previousToken = outputTokens[lastIndex - 1];
  const coreOutput =
    outputTokens.length >= 4 &&
    lastToken !== undefined &&
    previousToken !== undefined &&
    THAI_POLITE_PARTICLES.has(lastToken) &&
    lastToken !== previousToken
      ? outputTokens.slice(0, -1)
      : outputTokens;

  const maxCount = sourceProfile.maxRepeatCount;
  const pureSourceBound =
    sourceProfile.tokenCount <=
    maxCount + MAX_FAITHFUL_SOURCE_EXTRA_TOKENS_PURE;

  if (coreOutput.length >= 3 && coreOutput.length <= maxCount) {
    const firstToken = coreOutput[0]!;
    if (
      coreOutput.every((token) => token === firstToken) &&
      pureSourceBound &&
      !hasRawRepetitionLoop(firstToken) &&
      pureUnspacedThaiRepeatCount(firstToken) === null
    ) {
      return true;
    }
  }

  if (outputTokens.length === 1 && pureSourceBound) {
    const repeatCount = pureUnspacedThaiRepeatCount(outputTokens[0]!);
    if (
      repeatCount !== null &&
      repeatCount >= 3 &&
      repeatCount <= maxCount
    ) {
      return true;
    }
  }

  if (
    !sourceProfile.hasTrailingContent ||
    sourceProfile.tokenCount >
      maxCount + MAX_FAITHFUL_SOURCE_EXTRA_TOKENS_EMBEDDED
  ) {
    return false;
  }

  const firstToken = outputTokens[0]!;
  let runCount = 0;
  while (
    runCount < outputTokens.length &&
    outputTokens[runCount] === firstToken
  ) {
    runCount += 1;
  }
  if (
    runCount >= 3 &&
    runCount <= maxCount &&
    runCount < outputTokens.length &&
    outputTokens.length <=
      runCount + MAX_FAITHFUL_OUTPUT_EXTRA_TOKENS_EMBEDDED &&
    !hasRawRepetitionLoop(firstToken) &&
    pureUnspacedThaiRepeatCount(firstToken) === null
  ) {
    const trailingTokens = outputTokens.slice(runCount);
    if (!hasRawRepetitionLoop(trailingTokens.join(' '))) {
      return true;
    }
  }

  if (outputTokens.length >= 2) {
    const repeatCount = pureUnspacedThaiRepeatCount(firstToken);
    if (
      repeatCount !== null &&
      repeatCount >= 3 &&
      repeatCount <= maxCount &&
      outputTokens.length <=
        repeatCount + MAX_FAITHFUL_OUTPUT_EXTRA_TOKENS_EMBEDDED
    ) {
      const trailingTokens = outputTokens.slice(1);
      if (!hasRawRepetitionLoop(trailingTokens.join(' '))) {
        return true;
      }
    }
  }

  return false;
}

export function hasRepeatingNgramLoop(
  output: string,
  source = ''
): boolean {
  if (isFaithfulRepeatedInterjection(output, source)) return false;
  return hasRawRepetitionLoop(output);
}

export interface EstonianMetaCheckParams {
  sourceText: string;
  outputText: string;
  targetLang?: string;
  sourceLang?: string;
}

/**
 * Returns the matched English meta-commentary label for an `en` target, or
 * `null` when the output is clean or is an allowed literal translation of a
 * question *about* language/meaning (e.g. "Do you speak in Thai?").
 * Only applies when `targetLang === 'en'` so Thai/Estonian outputs are never
 * false-rejected by English helper phrases.
 */
export function detectEnglishMetaPhrase(
  params: EstonianMetaCheckParams
): string | null {
  const output = params.outputText.trim();
  const source = params.sourceText.trim();
  const target = (params.targetLang || '')
    .trim()
    .toLowerCase()
    .slice(0, TARGET_LANG_PREFIX_CHARS);
  if (target !== 'en') return null;
  const sourceLower = source.toLowerCase();
  const srcLen = scalarLength(source);
  const outLen = scalarLength(output);
  const matchedEnMeta = EN_META_PATTERNS.filter(({ regex }) => {
    const match = regex.exec(output);
    if (!match) return false;
    return !sourceLower.includes(match[0].toLowerCase());
  });
  if (matchedEnMeta.length === 0) return null;
  // Allow a literal translation of a Thai/English question *about* language.
  const isQuestionLike = /\?\s*$/u.test(output);
  const shortEnough =
    outLen <=
    Math.max(srcLen * META_QUESTION_MAX_EXPANSION, META_QUESTION_MIN_CHARS);
  const allowedLiteralQuestion =
    sourceAsksAboutLanguage(sourceLower) &&
    matchedEnMeta.length === 1 &&
    shortEnough &&
    isQuestionLike;
  if (allowedLiteralQuestion) return null;
  return matchedEnMeta[0]?.label ?? 'en';
}

/**
 * Returns the violated Estonian meta-commentary label, or `null` if the output
 * is clean or is an allowed literal translation of a language question.
 * Shared by the deterministic guardrail and the offline eval scorer.
 */
export function detectEstonianMetaPhrase(
  params: EstonianMetaCheckParams
): string | null {
  const output = params.outputText.trim();
  const source = params.sourceText.trim();
  const target = (params.targetLang || '')
    .trim()
    .toLowerCase()
    .slice(0, TARGET_LANG_PREFIX_CHARS);
  const sourceLower = source.toLowerCase();
  const srcLen = scalarLength(source);
  const outLen = scalarLength(output);
  const matchedEtMeta = ET_META_PATTERNS.filter(({ regex }) => {
    const match = regex.exec(output);
    if (!match) return false;
    return !sourceLower.includes(match[0].toLowerCase());
  });
  if (matchedEtMeta.length === 0) return null;
  // Allow a literal translation of an Estonian question *about* language.
  const isQuestionLike = /\?\s*$/u.test(output);
  const shortEnough =
    outLen <=
    Math.max(srcLen * META_QUESTION_MAX_EXPANSION, META_QUESTION_MIN_CHARS);
  const allowedLiteralQuestion =
    target === 'et' &&
    sourceAsksAboutLanguage(sourceLower) &&
    matchedEtMeta.length === 1 &&
    shortEnough &&
    isQuestionLike;
  if (allowedLiteralQuestion) return null;
  return matchedEtMeta[0]?.label ?? 'et';
}

/**
 * Deterministic, sub-millisecond rejection gate for LLM-generated translation
 * output, calibrated for EN<->TH expansion and script purity. Mirrored on iOS
 * in `Packages/KhuuCore/Sources/KhuuCore/Core/TranslationGuardrail.swift`.
 */
function checkLengthRatio(params: {
  sourceLength: number;
  outputLength: number;
  target: string;
  isThaiToEstonian: boolean;
}): TranslationGuardrailResult | null {
  const {
    sourceLength: srcLen,
    outputLength: outLen,
    target,
    isThaiToEstonian,
  } = params;
  if (srcLen > 0) {
    if (srcLen <= SHORT_SOURCE_MAX_LEN) {
      const limit = isThaiToEstonian
        ? Math.max(
            SHORT_SOURCE_THAI_ET_FACTOR * srcLen,
            srcLen + SHORT_SOURCE_THAI_ET_OFFSET
          )
        : Math.max(
            SHORT_SOURCE_DEFAULT_FACTOR * srcLen,
            srcLen + SHORT_SOURCE_DEFAULT_OFFSET
          );
      if (outLen > limit) {
        return {
          ok: false,
          reason: 'length_ratio',
          detail: `short-source expansion ${outLen}>${limit}`,
        };
      }
    } else if (srcLen <= MEDIUM_SOURCE_MAX_LEN) {
      const ratio = outLen / srcLen;
      const maxRatio =
        target === 'th'
          ? MEDIUM_SOURCE_THAI_MAX_RATIO
          : isThaiToEstonian
          ? MEDIUM_SOURCE_THAI_ET_MAX_RATIO
          : MEDIUM_SOURCE_DEFAULT_MAX_RATIO;
      if (ratio > maxRatio) {
        return {
          ok: false,
          reason: 'length_ratio',
          detail: `medium-source ratio ${ratio.toFixed(2)}>${maxRatio}`,
        };
      }
    } else {
      const ratio = outLen / srcLen;
      const maxRatio =
        target === 'th'
          ? LONG_SOURCE_THAI_MAX_RATIO
          : isThaiToEstonian
          ? LONG_SOURCE_THAI_ET_MAX_RATIO
          : LONG_SOURCE_DEFAULT_MAX_RATIO;
      if (ratio > maxRatio) {
        return {
          ok: false,
          reason: 'length_ratio',
          detail: `long-source ratio ${ratio.toFixed(2)}>${maxRatio}`,
        };
      }
    }
  }
  return null;
}

function checkScriptPurity(params: {
  source: string;
  output: string;
  outputLength: number;
  target: string;
}): TranslationGuardrailResult | null {
  const { source, output, outputLength: outLen, target } = params;
  if (target === 'th') {
    if (outLen > MIN_THAI_SCRIPT_CHECK_LENGTH) {
      const stripped = stripSourceVerbatimLatinTokens(output, source);
      const thaiCount = countMatches(stripped, THAI_SCALAR_RE);
      const latinCount = countMatches(stripped, LATIN_LETTER_RE);
      const alphaTotal = thaiCount + latinCount;
      if (alphaTotal > 0 && latinCount / alphaTotal > MAX_LATIN_SHARE_FOR_THAI) {
        return {
          ok: false,
          reason: 'script_purity',
          detail: `latin share ${(latinCount / alphaTotal).toFixed(2)}>0.35`,
        };
      }
    }
  } else if (target === 'en' || target === 'et') {
    // Thai source words quoted inside an EN/ET answer (e.g. "What does สบายดี mean?")
    // are legitimate and must not count toward script contamination.
    const strippedOutput = stripSourceVerbatimThaiTokens(output, source);
    const thaiCount = countMatches(strippedOutput, THAI_SCALAR_RE);
    const latinCount = countMatches(output, LATIN_LETTER_RE);
    const alphaTotal = thaiCount + latinCount;
    if (alphaTotal > 0 && thaiCount / alphaTotal > MAX_THAI_SHARE_FOR_PARTNER) {
      return {
        ok: false,
        reason: 'script_purity',
        detail: `thai share ${(thaiCount / alphaTotal).toFixed(2)}>0.20`,
      };
    }
  }
  // 2b. Production Finnish-leakage detector for Estonian targets.
  if (target === 'et') {
    const finnishMarker = findFinnishLeakageMarker(output, source);
    if (finnishMarker !== null) {
      return {
        ok: false,
        reason: 'script_purity',
        detail: `finnish leakage: ${finnishMarker}`,
      };
    }
  }
  return null;
}

function checkMetaCommentary(params: {
  guardrailParams: EvaluateTranslationGuardrailParams;
  source: string;
  output: string;
  outputLength: number;
  sourceLength: number;
  target: string;
}): TranslationGuardrailResult | null {
  const {
    guardrailParams,
    source,
    output,
    outputLength: outLen,
    sourceLength: srcLen,
    target,
  } = params;
  const outputLower = output.toLowerCase();
  const sourceLower = source.toLowerCase();
  const metaLabel = detectEnglishMetaPhrase({
    sourceText: guardrailParams.sourceText,
    outputText: guardrailParams.outputText,
    targetLang: guardrailParams.targetLang,
    sourceLang: guardrailParams.sourceLang,
  });
  if (metaLabel !== null) {
    return {
      ok: false,
      reason: 'meta_commentary',
      detail: `meta phrase: ${metaLabel}`,
    };
  }
  const etMetaLabel = detectEstonianMetaPhrase({
    sourceText: guardrailParams.sourceText,
    outputText: guardrailParams.outputText,
    targetLang: guardrailParams.targetLang,
    sourceLang: guardrailParams.sourceLang,
  });
  if (etMetaLabel !== null) {
    return {
      ok: false,
      reason: 'meta_commentary',
      detail: `meta phrase: ${etMetaLabel}`,
    };
  }
  const matchedThaiMeta = TH_META_PHRASES.filter((phrase) =>
    hasMetaPhraseAbsentFromSource(outputLower, sourceLower, phrase)
  );
  if (matchedThaiMeta.length > 0) {
    // A literal translation of a question *about* language can legitimately
    // contain "ความหมายแฝง" etc. ("What's the nuance of kreng jai?" ->
    // "ความหมายแฝงของเกรงใจคืออะไร"). Only allow that narrow case when the
    // output remains short/question-shaped and contains no assistant preface.
    const isQuestionLike =
      /(?:อะไร|ไหม|มั้ย|หรือเปล่า|อย่างไร|ยังไง|\?)\s*(?:นะครับ|นะคะ|ครับ|ค่ะ|คะ|นะ|จ๊ะ|จ้ะ)?\s*$/u.test(
        output
      );
    const shortEnough =
      outLen <=
      Math.max(
        srcLen * THAI_META_QUESTION_MAX_EXPANSION,
        THAI_META_QUESTION_MIN_CHARS
      );
    const allowedLiteralQuestion =
      target === 'th' &&
      sourceAsksAboutLanguage(sourceLower) &&
      matchedThaiMeta.length === 1 &&
      shortEnough &&
      isQuestionLike;
    if (!allowedLiteralQuestion) {
      return {
        ok: false,
        reason: 'meta_commentary',
        detail: `meta phrase: ${matchedThaiMeta[0]}`,
      };
    }
  }
  return null;
}

function checkTrailingGlosses(params: {
  source: string;
  output: string;
  outputLength: number;
}): TranslationGuardrailResult | null {
  const { source, output, outputLength: outLen } = params;
  // Trailing parenthetical / em-dash glosses > 30% of output length when source has none.
  if (!source.includes('(')) {
    const match = output.match(TRAILING_PARENTHETICAL_RE);
    if (match) {
      const trailingLen = scalarLength(match[0]);
      if (trailingLen / Math.max(1, outLen) > MAX_TRAILING_GLOSS_SHARE) {
        return {
          ok: false,
          reason: 'parenthetical_gloss',
          detail: `trailing parenthetical ${trailingLen}/${outLen}`,
        };
      }
    }
  }
  if (!source.includes('—') && !source.includes('–') && !/\s-\s/.test(source)) {
    const match = output.match(TRAILING_DASH_GLOSS_RE);
    if (match) {
      const trailingLen = scalarLength(match[0]);
      if (trailingLen / Math.max(1, outLen) > MAX_TRAILING_GLOSS_SHARE) {
        return {
          ok: false,
          reason: 'parenthetical_gloss',
          detail: `dash gloss ${trailingLen}/${outLen}`,
        };
      }
    }
  }
  return null;
}

function checkRepetitionLoop(params: {
  output: string;
  source: string;
  target: string;
}): TranslationGuardrailResult | null {
  const { output, source, target } = params;
  // 4. Decoder-loop guard: compression ratio + repeated >=4-token spans.
  // Thai UTF-8 uses 3-byte scalars over a narrow range, so natural Thai has
  // higher gzip ratios than Latin; keep the ceiling calibrated per target.
  const utf8Bytes = Buffer.byteLength(output, 'utf8');
  const maxCompressionRatio =
    target === 'th' ? THAI_MAX_COMPRESSION_RATIO : DEFAULT_MAX_COMPRESSION_RATIO;
  if (utf8Bytes > MIN_COMPRESSION_CHECK_BYTES) {
    try {
      const compressedBytes = gzipSync(Buffer.from(output, 'utf8')).length;
      if (
        compressedBytes > 0 &&
        utf8Bytes / compressedBytes > maxCompressionRatio
      ) {
        return {
          ok: false,
          reason: 'repetition_loop',
          detail: `compression ratio ${(
            utf8Bytes / compressedBytes
          ).toFixed(2)}>${maxCompressionRatio}`,
        };
      }
    } catch {
      // Compression is unavailable in some runtimes; n-gram loop check still runs.
    }
  }
  if (hasRepeatingNgramLoop(output, source)) {
    return {
      ok: false,
      reason: 'repetition_loop',
      detail: 'repeated token span',
    };
  }
  return null;
}

/**
 * Deterministic, sub-millisecond rejection gate for LLM-generated translation
 * output, calibrated for EN<->TH expansion and script purity. Mirrored on iOS
 * in `Packages/KhuuCore/Sources/KhuuCore/Core/TranslationGuardrail.swift`.
 */
export function evaluateTranslationGuardrail(
  params: EvaluateTranslationGuardrailParams
): TranslationGuardrailResult {
  const source = params.sourceText.trim();
  const output = params.outputText.trim();
  if (!output) {
    return { ok: false, reason: 'empty_output', detail: 'empty output' };
  }

  const srcLen = scalarLength(source);
  const outLen = scalarLength(output);
  const target = (params.targetLang || '')
    .trim()
    .toLowerCase()
    .slice(0, TARGET_LANG_PREFIX_CHARS);
  const sourceLang = (params.sourceLang || '')
    .trim()
    .toLowerCase()
    .slice(0, TARGET_LANG_PREFIX_CHARS);
  const isThaiToEstonian =
    target === 'et' &&
    (sourceLang === 'th' ||
      (!sourceLang && /[\u0E00-\u0E7F]/u.test(source)));

  // 1. Piecewise length-ratio ceiling (EN->TH / TH->EN calibrated).
  // Thai is compact and unspaced while Estonian is agglutinative with longer
  // Latin words, so TH->ET legitimately expands more than TH->EN.
  const lengthRatioResult = checkLengthRatio({
    sourceLength: srcLen,
    outputLength: outLen,
    target,
    isThaiToEstonian,
  });
  if (lengthRatioResult) return lengthRatioResult;

  // 2. Target-script purity.
  const scriptPurityResult = checkScriptPurity({
    source,
    output,
    outputLength: outLen,
    target,
  });
  if (scriptPurityResult) return scriptPurityResult;

  // 3. Bilingual meta-commentary blacklist (absent from source).
  const metaCommentaryResult = checkMetaCommentary({
    guardrailParams: params,
    source,
    output,
    outputLength: outLen,
    sourceLength: srcLen,
    target,
  });
  if (metaCommentaryResult) return metaCommentaryResult;

  const repetitionLoopResult = checkRepetitionLoop({ output, source, target });
  if (repetitionLoopResult) return repetitionLoopResult;

  const trailingGlossResult = checkTrailingGlosses({
    source,
    output,
    outputLength: outLen,
  });
  if (trailingGlossResult) return trailingGlossResult;

  return { ok: true };
}

export function describeGuardrailRejection(
  result: TranslationGuardrailResult
): string {
  return result.reason
    ? `${result.reason}${result.detail ? ` (${result.detail})` : ''}`
    : 'unknown';
}
