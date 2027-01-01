import type {
  EstonianQuantityTarget,
  TabletopLang,
  ThaiFiveToneTarget,
  ThaiStopVoicingTarget,
} from './types.ts';
import {
  containsNormalizedTerm,
  levenshteinDistance,
  normalizeExact,
  normalizeMatchText,
  normalizeWhitespace,
  tokenizeWords,
} from '../lib/normalize.ts';

const THAI_COMBINING_OR_TONE_RE = /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/u;
const THAI_CONSONANT_RE = /[\u0E01-\u0E2E]/u;
const LATIN_OR_DIGIT_RE = /[\p{Script=Latin}0-9]/u;

const THAI_PARTICLE_RE = /(นะครับ|นะค่ะ|นะคะ|ครับ|ค่ะ|คะ|นะ)/gu;
const THAI_PARTICLE_BOUNDARY_RE = /[\s.!?…,;:]/u;

/**
 * Common lexical words whose orthographic tail looks like the standalone
 * particle `นะ` (or contains it) but which are never sentence-final particles.
 */
const NON_PARTICLE_NA_WORDS: readonly string[] = [
  'ชนะ',
  'ลักษณะ',
  'คณะ',
  'สาธารณะ',
  'ฐานะ',
  'สถานะ',
  'ภาชนะ',
];

function isThaiCombiningOrToneScalar(ch: string): boolean {
  return THAI_COMBINING_OR_TONE_RE.test(ch);
}

function isThaiConsonantScalar(ch: string): boolean {
  return THAI_CONSONANT_RE.test(ch);
}

function isThaiBoundaryAfter(text: string, index: number): boolean {
  if (index >= text.length) return true;
  const next = text[index] ?? '';
  return THAI_PARTICLE_BOUNDARY_RE.test(next);
}

function isBoundaryParticle(text: string, matchIndex: number, particle: string): boolean {
  if (!isThaiBoundaryAfter(text, matchIndex + particle.length)) {
    return false;
  }
  if (particle !== 'นะ') return true;

  const previous = matchIndex > 0 ? (text[matchIndex - 1] ?? '') : '';
  if (!previous) return true;
  if (THAI_PARTICLE_BOUNDARY_RE.test(previous)) return true;
  // Guard common lexical words ending in the นะ grapheme sequence, including
  // ชนะ / ภาชนะ where the preceding consonant is ช.
  if (previous === 'ช') return false;
  const prefix = text.slice(0, matchIndex + particle.length);
  if (NON_PARTICLE_NA_WORDS.some((word) => prefix.endsWith(word))) {
    return false;
  }
  return true;
}

function expandParticleEntry(entry: string): string[] {
  const normalized = normalizeWhitespace(entry).trim();
  if (!normalized) return [];
  switch (normalized) {
    case 'นะครับ':
      return ['นะ', 'ครับ'];
    case 'นะค่ะ':
      return ['นะ', 'ค่ะ'];
    case 'นะคะ':
      return ['นะ', 'คะ'];
    default:
      return [normalized];
  }
}

/**
 * Extracts Thai polite/question particles (`ครับ`, `ค่ะ`, `คะ`, `นะ`) that sit
 * at clause or utterance boundaries. Compound endings such as `นะครับ` are
 * expanded into their component particles, while lexical words like `คะแนน`,
 * `ชนะ`, `สถานะ`, and `ภาชนะ` are never treated as particles.
 */
export function extractThaiFinalParticles(text: string): string[] {
  const normalized = normalizeWhitespace(text);
  if (!normalized) return [];
  const particles: string[] = [];
  THAI_PARTICLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = THAI_PARTICLE_RE.exec(normalized)) !== null) {
    const token = match[0];
    if (!isBoundaryParticle(normalized, match.index, token)) continue;
    if (token === 'นะครับ' || token === 'นะค่ะ' || token === 'นะคะ') {
      particles.push(...expandParticleEntry(token));
    } else {
      particles.push(token);
    }
  }
  return particles;
}

/**
 * Word error rate over `tokenizeWords` tokens (used for `en` and `et`).
 * Returns `wer: null` when the reference is empty but the hypothesis is not.
 */
export function computeWer(
  referenceText: string,
  hypothesisText: string,
  lang: 'en' | 'et'
): { edits: number; refWords: number; wer: number | null } {
  const refWords = tokenizeWords(referenceText, lang);
  const hypWords = tokenizeWords(hypothesisText, lang);
  const edits = levenshteinDistance(refWords, hypWords);
  let wer: number | null = null;
  if (refWords.length > 0) {
    wer = edits / refWords.length;
  } else if (normalizeExact(hypothesisText).length === 0) {
    wer = 0;
  }
  return { edits, refWords: refWords.length, wer };
}

/**
 * Space-normalized Thai CER: NFC + Thai-digit normalized text with all
 * whitespace/punctuation removed, Levenshtein-edited over Unicode scalars so
 * tone marks and vowels are strictly counted while spacing differences never
 * inflate the distance.
 */
export function computeSpaceNormalizedThaiCer(
  referenceText: string,
  hypothesisText: string
): { edits: number; refChars: number; cer: number | null } {
  const refScalars = Array.from(
    normalizeExact(referenceText).replace(/\s+/g, '')
  );
  const hypScalars = Array.from(
    normalizeExact(hypothesisText).replace(/\s+/g, '')
  );
  const edits = levenshteinDistance(refScalars, hypScalars);
  let cer: number | null = null;
  if (refScalars.length > 0) {
    cer = edits / refScalars.length;
  } else if (hypScalars.length === 0) {
    cer = 0;
  }
  return { edits, refChars: refScalars.length, cer };
}

/**
 * Dispatches turn-level error rate: WER for `en`/`et`, space-normalized CER
 * for `th`.
 */
export function computeTurnErrorRate(params: {
  referenceText: string;
  hypothesisText: string;
  lang: TabletopLang;
}): {
  metric: 'wer' | 'cer';
  edits: number;
  units: number;
  errorRate: number | null;
} {
  if (params.lang === 'th') {
    const cer = computeSpaceNormalizedThaiCer(
      params.referenceText,
      params.hypothesisText
    );
    return {
      metric: 'cer',
      edits: cer.edits,
      units: cer.refChars,
      errorRate: cer.cer,
    };
  }
  const wer = computeWer(
    params.referenceText,
    params.hypothesisText,
    params.lang
  );
  return {
    metric: 'wer',
    edits: wer.edits,
    units: wer.refWords,
    errorRate: wer.wer,
  };
}

/**
 * Scores Thai sentence-final particle recall. If `expectedParticles` is given
 * and non-empty it is used (with compound entries such as `นะครับ` expanded
 * into `นะ`, `ครับ`); otherwise expected particles are extracted from the
 * reference text.
 */
export function scoreThaiFinalParticleRecall(
  referenceText: string,
  hypothesisText: string,
  expectedParticles?: readonly string[]
): {
  expected: string[];
  matched: string[];
  missing: string[];
  recall: number | null;
} {
  const expected: string[] =
    expectedParticles && expectedParticles.length > 0
      ? expectedParticles.flatMap((entry) => expandParticleEntry(entry))
      : extractThaiFinalParticles(referenceText);

  if (expected.length === 0) {
    return { expected: [], matched: [], missing: [], recall: null };
  }

  const hypothesisCounts = new Map<string, number>();
  for (const particle of extractThaiFinalParticles(hypothesisText)) {
    hypothesisCounts.set(particle, (hypothesisCounts.get(particle) ?? 0) + 1);
  }

  const matched: string[] = [];
  const missing: string[] = [];
  for (const particle of expected) {
    const available = hypothesisCounts.get(particle) ?? 0;
    if (available > 0) {
      matched.push(particle);
      hypothesisCounts.set(particle, available - 1);
    } else {
      missing.push(particle);
    }
  }

  return {
    expected,
    matched,
    missing,
    recall: matched.length / expected.length,
  };
}

function scanThaiTermAtIsolatedBoundary(
  haystack: string,
  termScalars: readonly string[]
): boolean {
  if (termScalars.length === 0) return false;
  const hayScalars = Array.from(haystack);
  if (hayScalars.length < termScalars.length) return false;
  for (let i = 0; i + termScalars.length <= hayScalars.length; i += 1) {
    let isMatch = true;
    for (let j = 0; j < termScalars.length; j += 1) {
      if (hayScalars[i + j] !== termScalars[j]) {
        isMatch = false;
        break;
      }
    }
    if (!isMatch) continue;
    const previous = i > 0 ? hayScalars[i - 1] : undefined;
    const next = hayScalars[i + termScalars.length];
    if (
      previous !== undefined &&
      (isThaiConsonantScalar(previous) ||
        isThaiCombiningOrToneScalar(previous))
    ) {
      continue;
    }
    if (
      next !== undefined &&
      (isThaiConsonantScalar(next) || isThaiCombiningOrToneScalar(next))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Exact NFC tone-marked Thai term match with grapheme/syllable boundaries.
 * Uses both `Intl.Segmenter` word tokens and boundary-checked scalar scans so
 * `ปา` never matches `ป่า` (a following tone mark blocks the match) and
 * `ปา` never matches inside `ปาท่องโก๋`.
 */
function hasThaiTermMatch(hypothesisText: string, term: string): boolean {
  const normalizedTerm = normalizeExact(term);
  if (!normalizedTerm) return false;
  const termScalars = Array.from(normalizedTerm.replace(/\s+/g, ''));
  if (termScalars.length === 0) return false;

  const termTokens = tokenizeWords(term, 'th');
  if (termTokens.length > 0) {
    const hypTokens = tokenizeWords(hypothesisText, 'th');
    if (termTokens.length === 1) {
      const token = termTokens[0];
      if (token !== undefined && hypTokens.includes(token)) return true;
    } else {
      for (let i = 0; i + termTokens.length <= hypTokens.length; i += 1) {
        let allMatch = true;
        for (let j = 0; j < termTokens.length; j += 1) {
          if (hypTokens[i + j] !== termTokens[j]) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) return true;
      }
    }
  }

  const normalizedHypothesis = normalizeExact(hypothesisText);
  if (
    scanThaiTermAtIsolatedBoundary(normalizedHypothesis, termScalars) ||
    scanThaiTermAtIsolatedBoundary(
      normalizedHypothesis.replace(/\s+/g, ''),
      termScalars
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Scores a Thai five-tone minimal-set target. Tone marks are compared exactly
 * after NFC normalization, and a distractor hit invalidates `correct`.
 */
export function scoreThaiFiveToneTarget(
  hypothesisText: string,
  target: ThaiFiveToneTarget
): { correct: boolean; matchedTarget: boolean; distractorHit: string | null } {
  const matchedTarget = hasThaiTermMatch(hypothesisText, target.targetWord);
  const normalizedTarget = normalizeExact(target.targetWord);
  let distractorHit: string | null = null;
  for (const distractor of target.distractors) {
    if (normalizeExact(distractor) === normalizedTarget) continue;
    if (hasThaiTermMatch(hypothesisText, distractor)) {
      distractorHit = distractor;
      break;
    }
  }
  return {
    correct: matchedTarget && distractorHit === null,
    matchedTarget,
    distractorHit,
  };
}

/**
 * Scores Thai voiced-stop survival (`/b, d/`) and checks whether the target
 * collapsed to its unaspirated `/p, t/` confusable or aspirated counterpart.
 */
export function scoreThaiStopVoicingTarget(
  hypothesisText: string,
  target: ThaiStopVoicingTarget
): {
  survived: boolean;
  devoicedToUnaspirated: boolean;
  aspiratedHit: boolean;
} {
  const survived = hasThaiTermMatch(hypothesisText, target.targetWord);
  const devoicedToUnaspirated =
    target.devoicedConfusable !== undefined &&
    hasThaiTermMatch(hypothesisText, target.devoicedConfusable);
  const aspiratedHit =
    target.aspiratedConfusable !== undefined &&
    hasThaiTermMatch(hypothesisText, target.aspiratedConfusable);
  return { survived, devoicedToUnaspirated, aspiratedHit };
}

const ESTONIAN_QUANTITY_ANNOTATION_RE = /[([]\s*q[123]\s*[)\]]/gi;

function stripEstonianQuantityAnnotations(text: string): string {
  return text.replace(ESTONIAN_QUANTITY_ANNOTATION_RE, ' ');
}

/**
 * Boundary-aware normalized match for Estonian Q1/Q2/Q3 quantity forms.
 * Parenthesized/bracketed quantity annotations such as `(Q2)` or `[Q3]` are
 * stripped before normalization, and homographic distractor forms that reduce
 * to the same normalized string as the target are not treated as competing
 * distractors. `correct` requires the target form to be present and no
 * competing distractor to appear in its place.
 */
export function scoreEstonianQuantityTarget(
  hypothesisText: string,
  target: EstonianQuantityTarget
): { correct: boolean; distractorHit: string | null } {
  const normalizedHypothesis = normalizeMatchText(
    stripEstonianQuantityAnnotations(hypothesisText)
  );
  const normalizedTarget = normalizeMatchText(
    stripEstonianQuantityAnnotations(target.targetForm)
  );
  const matchedTarget =
    normalizedTarget.length > 0 &&
    containsNormalizedTerm(normalizedHypothesis, normalizedTarget);
  let distractorHit: string | null = null;
  for (const distractor of target.distractorForms) {
    const normalizedDistractor = normalizeMatchText(
      stripEstonianQuantityAnnotations(distractor)
    );
    if (!normalizedDistractor || normalizedDistractor === normalizedTarget) {
      continue;
    }
    if (containsNormalizedTerm(normalizedHypothesis, normalizedDistractor)) {
      distractorHit = distractor;
      break;
    }
  }
  return {
    correct: matchedTarget && distractorHit === null,
    distractorHit,
  };
}

/**
 * Detects whether the leading reference token is missing from the first two
 * hypothesis tokens / leading prefix. An empty hypothesis is always a deletion
 * when the reference has a leading token.
 */
export function detectFirstSyllableDeletion(
  referenceText: string,
  hypothesisText: string,
  lang: TabletopLang
): { deleted: boolean; expectedOnset: string | null } {
  const expectedOnset = tokenizeWords(referenceText, lang)[0] ?? null;
  if (expectedOnset === null) {
    return { deleted: false, expectedOnset: null };
  }

  const normalizedHypothesis = normalizeExact(hypothesisText);
  if (!normalizedHypothesis) {
    return { deleted: true, expectedOnset };
  }

  const hypTokens = tokenizeWords(hypothesisText, lang);
  const leadingWindow = normalizeExact(hypTokens.slice(0, 2).join(' '));
  const normalizedOnset = normalizeExact(expectedOnset);
  if (
    normalizedOnset &&
    containsNormalizedTerm(leadingWindow, normalizedOnset)
  ) {
    return { deleted: false, expectedOnset };
  }

  if (normalizedOnset && normalizedHypothesis.startsWith(normalizedOnset)) {
    const next =
      normalizedHypothesis[normalizedOnset.length] ?? '';
    if (!next || !LATIN_OR_DIGIT_RE.test(next)) {
      return { deleted: false, expectedOnset };
    }
  }

  return { deleted: true, expectedOnset };
}

/**
 * Short-turn (`<= 1500 ms`) dropped-utterance classifier. Only eligible turns
 * can be dropped; empty normalized hypotheses count as drops.
 */
export function isShortTurnDropped(
  durationMs: number,
  hypothesisText: string,
  maxShortTurnMs = 1500
): { eligible: boolean; dropped: boolean } {
  const eligible =
    Number.isFinite(durationMs) &&
    durationMs > 0 &&
    durationMs <= maxShortTurnMs;
  const dropped = eligible && normalizeExact(hypothesisText).length === 0;
  return { eligible, dropped };
}

/**
 * Checks whether the first word/phrase of a double-talk barge-in turn survives
 * intact in the hypothesis (used for `-250 ms` TTS overlap turns).
 */
export function scoreDoubleTalkFirstWordSurvival(
  referenceText: string,
  hypothesisText: string,
  lang: TabletopLang,
  expectedFirstWord?: string
): { survived: boolean; expectedWord: string | null } {
  const provided = expectedFirstWord?.trim();
  const providedNormalized = provided ? normalizeExact(provided) : '';
  const expectedWord =
    provided && providedNormalized
      ? provided
      : (tokenizeWords(referenceText, lang)[0] ?? null);
  if (expectedWord === null) {
    return { survived: false, expectedWord: null };
  }

  const normalizedExpected = normalizeExact(expectedWord);
  const normalizedHypothesis = normalizeExact(hypothesisText);
  if (!normalizedExpected || !normalizedHypothesis) {
    return { survived: false, expectedWord };
  }

  if (lang === 'th') {
    const expectedNoSpace = normalizedExpected.replace(/\s+/g, '');
    const hypothesisNoSpace = normalizedHypothesis.replace(/\s+/g, '');
    return {
      survived:
        expectedNoSpace.length > 0 &&
        hypothesisNoSpace.includes(expectedNoSpace),
      expectedWord,
    };
  }

  return {
    survived: containsNormalizedTerm(normalizedHypothesis, normalizedExpected),
    expectedWord,
  };
}
