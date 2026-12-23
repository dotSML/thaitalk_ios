import {
  detectEstonianMetaPhrase,
  evaluateTranslationGuardrail,
} from '../../server/shared/utils/translationGuardrail.ts';
import type { SpeakerGender } from '../../server/shared/types/translator.ts';
import type {
  AsrScoreResult,
  DeterministicScoreResult,
  EvalLang,
  ResolvedEvalCase,
} from './types.ts';
import {
  containsNormalizedTerm,
  hasLatinLetter,
  hasThaiScript,
  levenshteinDistance,
  normalizeExact,
  normalizeMatchText,
  normalizeWhitespace,
  splitCharacters,
  tokenizeWords,
} from './normalize.ts';

function collectNgramCounts(
  text: string,
  order: number
): Array<Map<string, number>> {
  const chars = Array.from(text);
  const countsByOrder: Array<Map<string, number>> = [];
  for (let n = 1; n <= order; n += 1) {
    const counts = new Map<string, number>();
    if (chars.length >= n) {
      for (let i = 0; i <= chars.length - n; i += 1) {
        const gram = chars.slice(i, i + n).join('');
        counts.set(gram, (counts.get(gram) ?? 0) + 1);
      }
    }
    countsByOrder.push(counts);
  }
  return countsByOrder;
}

/**
 * Character n-gram F-score (chrF): precision/recall over character n-grams
 * up to `order` (default 6), combined with F_beta (default beta=2). Uses the
 * effective order min(order, max(hypLen, refLen)) so short utterances are not
 * averaged against empty higher-order buckets. Range [0, 1].
 */
export function computeChrF(
  hypothesis: string,
  reference: string,
  options?: { order?: number; beta?: number }
): number {
  const hyp = normalizeWhitespace(hypothesis);
  const ref = normalizeWhitespace(reference);
  if (!hyp && !ref) return 1;
  if (!hyp || !ref) return 0;
  const order = Math.max(1, Math.floor(options?.order ?? 6));
  const beta = options?.beta ?? 2;
  const hypChars = Array.from(hyp);
  const refChars = Array.from(ref);
  const maxLen = Math.max(hypChars.length, refChars.length);
  const effOrder = Math.min(order, maxLen);
  const hypCounts = collectNgramCounts(hyp, effOrder);
  const refCounts = collectNgramCounts(ref, effOrder);

  let precSum = 0;
  let recSum = 0;
  for (let idx = 0; idx < effOrder; idx += 1) {
    const hc = hypCounts[idx]!;
    const rc = refCounts[idx]!;
    let hypTotal = 0;
    for (const count of hc.values()) hypTotal += count;
    let refTotal = 0;
    for (const count of rc.values()) refTotal += count;
    let matches = 0;
    for (const [gram, hypCount] of hc) {
      const refCount = rc.get(gram) ?? 0;
      matches += Math.min(hypCount, refCount);
    }
    precSum += hypTotal > 0 ? matches / hypTotal : 0;
    recSum += refTotal > 0 ? matches / refTotal : 0;
  }
  const avgPrec = precSum / effOrder;
  const avgRec = recSum / effOrder;
  if (avgPrec === 0 && avgRec === 0) return 0;
  const betaSq = beta * beta;
  const denom = betaSq * avgPrec + avgRec;
  if (denom === 0) return 0;
  return ((1 + betaSq) * avgPrec * avgRec) / denom;
}

const THAI_FEMALE_PARTICLES_AT_BOUNDARY_RE = /(?:ค่ะ|คะ)(?=\s|[.!?…,;:]|$)/gu;
const THAI_MALE_PARTICLE_AT_BOUNDARY_RE = /ครับ(?=\s|[.!?…,;:]|$)/gu;

/**
 * Deterministic Thai gender-particle mismatch detector. Uses a boundary
 * lookahead so `คะแนน` (คะ + แนน) is never a false positive; mid-sentence
 * particles like `ได้ไหมคะพี่` are intentionally not detected (precision over
 * recall).
 */
export function detectThaiGenderParticleMismatch(
  outputText: string,
  expected: SpeakerGender
): string[] {
  if (expected === 'neutral') return [];
  const normalized = normalizeWhitespace(outputText);
  if (expected === 'male') {
    return normalized.match(THAI_FEMALE_PARTICLES_AT_BOUNDARY_RE) ?? [];
  }
  if (expected === 'female') {
    return normalized.match(THAI_MALE_PARTICLE_AT_BOUNDARY_RE) ?? [];
  }
  return [];
}

/**
 * Unambiguous Finnish-only tokens that must never leak into Estonian output.
 * Ordinary Estonian uses "mina", "sina", "küll", "see", "hea", "aitäh",
 * "vabandust", and "ma ei ole", so these tokens are safe high-precision flags.
 */
const FINNISH_LEAKAGE_TERMS: readonly string[] = [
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

/**
 * Lightweight deterministic Finnish-leakage detector for Estonian targets.
 * Flags tokens present in the output but absent from the source, so a
 * deliberate source loanword is never a false positive.
 */
export function detectFinnishLeakageInEstonian(
  outputText: string,
  sourceText: string,
  targetLang?: EvalLang
): string[] {
  if (targetLang !== undefined && targetLang !== 'et') return [];
  const normalizedOutput = normalizeMatchText(outputText);
  if (!normalizedOutput) return [];
  const normalizedSource = normalizeMatchText(sourceText);
  const hits: string[] = [];
  for (const term of FINNISH_LEAKAGE_TERMS) {
    const normalizedTerm = normalizeMatchText(term);
    if (!normalizedTerm) continue;
    if (!containsNormalizedTerm(normalizedOutput, normalizedTerm)) continue;
    if (
      normalizedSource &&
      containsNormalizedTerm(normalizedSource, normalizedTerm)
    ) {
      continue;
    }
    hits.push(term);
  }
  return hits;
}

export function isRequiredScriptOk(
  outputText: string,
  targetLang: EvalLang
): boolean {
  const trimmed = outputText.trim();
  if (!trimmed) return false;
  if (targetLang === 'th') return hasThaiScript(trimmed);
  return hasLatinLetter(trimmed);
}

export function scoreDeterministic(params: {
  evalCase: ResolvedEvalCase;
  outputText: string;
  status?: string;
  guardrailRejection?: { reason: string; detail?: string };
}): DeterministicScoreResult {
  const { evalCase } = params;
  const output = params.outputText.trim();
  const expectedStatus = evalCase.expectedStatus ?? 'translated';
  const isNoopCase = expectedStatus !== 'translated';

  let guardrail: DeterministicScoreResult['guardrail'];
  if (params.guardrailRejection) {
    guardrail = {
      ok: false,
      reason: params.guardrailRejection.reason,
      ...(params.guardrailRejection.detail
        ? { detail: params.guardrailRejection.detail }
        : {}),
    };
  } else if (isNoopCase && !output) {
    guardrail = { ok: true };
  } else {
    const verdict = evaluateTranslationGuardrail({
      sourceText: evalCase.sourceText,
      outputText: output,
      targetLang: evalCase.targetLang,
      sourceLang: evalCase.sourceLang,
    });
    guardrail = verdict.ok
      ? { ok: true }
      : {
          ok: false,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          ...(verdict.detail ? { detail: verdict.detail } : {}),
        };
  }

  const status = params.status?.trim();
  let statusMatched: boolean;
  if (isNoopCase) {
    statusMatched =
      status === expectedStatus ||
      (status === undefined && output.length === 0);
  } else if (status === 'noop_noise' || status === 'noop_same_language') {
    statusMatched = false;
  } else {
    statusMatched =
      output.length > 0 && (status === undefined || status === 'translated');
  }

  const normalizedOutput = normalizeMatchText(output);
  const normalizedExact = normalizeExact(output);

  const requiredTerms = evalCase.requiredTerms;
  const missingRequired: string[] = [];
  for (const term of requiredTerms) {
    const normalizedTerm = normalizeMatchText(term);
    if (!normalizedTerm) continue;
    if (!containsNormalizedTerm(normalizedOutput, normalizedTerm)) {
      missingRequired.push(term);
    }
  }

  const glossaryValues = Array.from(
    new Set(
      Object.values(evalCase.partnerProfile?.customGlossary ?? {})
        .map((value) => value.trim())
        .filter(Boolean)
    )
  );
  const missingGlossary: string[] = [];
  for (const term of glossaryValues) {
    const normalizedTerm = normalizeMatchText(term);
    if (!normalizedTerm) continue;
    if (!containsNormalizedTerm(normalizedOutput, normalizedTerm)) {
      missingGlossary.push(term);
    }
  }

  const forbiddenHits = evalCase.forbiddenTerms.filter((term) => {
    const normalizedTerm = normalizeMatchText(term);
    return Boolean(normalizedTerm) &&
      containsNormalizedTerm(normalizedOutput, normalizedTerm);
  });

  let exactReferenceMatch = false;
  let bestChrF = 0;
  if (isNoopCase && output.length === 0) {
    exactReferenceMatch = true;
    bestChrF = 1;
  } else if (output.length > 0) {
    for (const reference of evalCase.references) {
      if (normalizedExact && normalizeExact(reference) === normalizedExact) {
        exactReferenceMatch = true;
      }
      const score = computeChrF(output, reference);
      if (score > bestChrF) bestChrF = score;
    }
  }

  const scriptOk = isNoopCase && output.length === 0
    ? true
    : isRequiredScriptOk(output, evalCase.targetLang);

  const expectedThaiGender: SpeakerGender =
    evalCase.targetLang === 'th'
      ? evalCase.speakerGender !== 'neutral'
        ? evalCase.speakerGender
        : evalCase.enSpeakerGender
      : 'neutral';
  const genderFound = detectThaiGenderParticleMismatch(
    output,
    expectedThaiGender
  );
  const genderParticle = {
    ok: genderFound.length === 0,
    expected: expectedThaiGender,
    found: genderFound,
  };
  const metaHit = detectEstonianMetaPhrase({
    sourceText: evalCase.sourceText,
    outputText: output,
    targetLang: evalCase.targetLang,
    sourceLang: evalCase.sourceLang,
  });
  const metaPhrase = {
    ok: metaHit === null,
    hits: metaHit === null ? [] : [metaHit],
  };
  const finnishLeakageHits =
    evalCase.targetLang === 'et'
      ? detectFinnishLeakageInEstonian(
          output,
          evalCase.sourceText,
          evalCase.targetLang
        )
      : [];
  const finnishLeakage = {
    ok: finnishLeakageHits.length === 0,
    hits: finnishLeakageHits,
  };

  const passed =
    guardrail.ok &&
    statusMatched &&
    missingRequired.length === 0 &&
    forbiddenHits.length === 0 &&
    scriptOk &&
    genderParticle.ok &&
    metaPhrase.ok &&
    finnishLeakage.ok;

  return {
    guardrail,
    statusMatched,
    exactReferenceMatch,
    chrF: bestChrF,
    requiredTerms: {
      total: requiredTerms.length,
      matchedCount: requiredTerms.length - missingRequired.length,
      missing: missingRequired,
    },
    glossaryTerms: {
      total: glossaryValues.length,
      matchedCount: glossaryValues.length - missingGlossary.length,
      missing: missingGlossary,
    },
    forbiddenTerms: { hits: forbiddenHits },
    scriptOk,
    genderParticle,
    metaPhrase,
    finnishLeakage,
    passed,
  };
}

export function computeAsrScore(params: {
  referenceText: string;
  hypothesisText: string;
  lang: EvalLang;
}): AsrScoreResult {
  const ref = params.referenceText;
  const hyp = params.hypothesisText;
  const normalizedExactMatch =
    normalizeExact(ref) === normalizeExact(hyp) &&
    normalizeExact(ref).length > 0;
  const refWords = tokenizeWords(ref, params.lang);
  const hypWords = tokenizeWords(hyp, params.lang);
  let wer: number | null = null;
  if (refWords.length > 0) {
    wer =
      levenshteinDistance(refWords, hypWords) / Math.max(1, refWords.length);
  } else if (normalizeExact(hyp).length === 0) {
    wer = 0;
  }
  const refChars = splitCharacters(ref);
  const hypChars = splitCharacters(hyp);
  let cer: number | null = null;
  if (refChars.length > 0) {
    cer =
      levenshteinDistance(refChars, hypChars) /
      Math.max(1, refChars.length);
  } else if (hypChars.length === 0) {
    cer = 0;
  }
  return {
    referenceText: ref,
    hypothesisText: hyp,
    normalizedExactMatch,
    wer,
    cer,
  };
}

export function referenceSimilarity(
  outputText: string,
  references: readonly string[]
): { exactMatch: boolean; chrF: number } {
  if (outputText.trim().length === 0) return { exactMatch: false, chrF: 0 };
  const normalized = normalizeExact(outputText);
  let exactMatch = false;
  let chrF = 0;
  for (const reference of references) {
    if (normalized && normalizeExact(reference) === normalized) {
      exactMatch = true;
    }
    chrF = Math.max(chrF, computeChrF(outputText, reference));
  }
  return { exactMatch, chrF };
}
