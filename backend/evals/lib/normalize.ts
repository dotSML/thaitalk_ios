import type { EvalLang } from './types.ts';

const THAI_DIGITS = '๐๑๒๓๔๕๖๗๘๙';
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

export function normalizeDigits(text: string): string {
  let out = text;
  for (let i = 0; i < THAI_DIGITS.length; i += 1) {
    const digit = THAI_DIGITS[i]!;
    if (out.includes(digit)) {
      out = out.replaceAll(digit, String(i));
    }
  }
  return out;
}

/** NFC, digit normalization, zero-width stripping, whitespace collapse. Preserves case. */
export function normalizeWhitespace(text: string): string {
  return normalizeDigits(text.normalize('NFC'))
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lowercased normalized text for exact-match comparisons. */
export function normalizeExact(text: string): string {
  return normalizeWhitespace(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalized for term/script matching: lowercase + punctuation folded to spaces. */
export function normalizeMatchText(text: string): string {
  return normalizeExact(text);
}

const LATIN_OR_DIGIT_RE = /[\p{Script=Latin}0-9]/u;

export function isThaiScalar(ch: string): boolean {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return code !== undefined && code >= 0x0e00 && code <= 0x0e7f;
}

export function hasThaiScript(text: string): boolean {
  for (const ch of text) {
    if (isThaiScalar(ch)) return true;
  }
  return false;
}

export function hasLatinLetter(text: string): boolean {
  return /\p{Script=Latin}/u.test(text);
}

/**
 * Boundary-aware normalized substring match.
 * Latin/digit edges require the adjacent character to differ (so `"500"` does not
 * match `"1500"` and `"Art"` does not match `"start"`), while Thai edges match as
 * plain substrings because Thai has no word spaces.
 */
export function containsNormalizedTerm(
  normalizedHaystack: string,
  normalizedTerm: string
): boolean {
  if (!normalizedTerm) return false;
  let from = 0;
  while (from <= normalizedHaystack.length - normalizedTerm.length) {
    const idx = normalizedHaystack.indexOf(normalizedTerm, from);
    if (idx < 0) return false;
    const before = idx > 0 ? normalizedHaystack[idx - 1]! : '';
    const after =
      idx + normalizedTerm.length < normalizedHaystack.length
        ? normalizedHaystack[idx + normalizedTerm.length]!
        : '';
    const first = normalizedTerm[0]!;
    const last = normalizedTerm[normalizedTerm.length - 1]!;
    const leftOk =
      !LATIN_OR_DIGIT_RE.test(first) || !before || !LATIN_OR_DIGIT_RE.test(before);
    const rightOk =
      !LATIN_OR_DIGIT_RE.test(last) || !after || !LATIN_OR_DIGIT_RE.test(after);
    if (leftOk && rightOk) return true;
    from = idx + 1;
  }
  return false;
}

export function tokenizeWords(text: string, lang: EvalLang = 'en'): string[] {
  const normalized = normalizeExact(text);
  if (!normalized) return [];
  const locale = lang === 'th' ? 'th' : lang === 'et' ? 'et' : 'en';
  try {
    const segmenter = new Intl.Segmenter(locale, { granularity: 'word' });
    const tokens: string[] = [];
    for (const segment of segmenter.segment(normalized)) {
      if (segment.isWordLike) tokens.push(segment.segment);
    }
    if (tokens.length > 0) return tokens;
  } catch {
    // Fall through to whitespace split when Intl.Segmenter is unavailable.
  }
  return normalized.split(/\s+/).filter(Boolean);
}

export function splitCharacters(text: string): string[] {
  return Array.from(normalizeExact(text).replace(/\s+/g, ''));
}

export function levenshteinDistance<T>(
  reference: readonly T[],
  hypothesis: readonly T[]
): number {
  if (reference.length === 0) return hypothesis.length;
  if (hypothesis.length === 0) return reference.length;
  let prev = new Array<number>(hypothesis.length + 1);
  let curr = new Array<number>(hypothesis.length + 1);
  for (let j = 0; j <= hypothesis.length; j += 1) prev[j] = j;
  for (let i = 1; i <= reference.length; i += 1) {
    curr[0] = i;
    const refItem = reference[i - 1];
    for (let j = 1; j <= hypothesis.length; j += 1) {
      const cost = refItem === hypothesis[j - 1] ? 0 : 1;
      const deletion = prev[j]! + 1;
      const insertion = curr[j - 1]! + 1;
      const substitution = prev[j - 1]! + cost;
      curr[j] = Math.min(deletion, insertion, substitution);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[hypothesis.length]!;
}
