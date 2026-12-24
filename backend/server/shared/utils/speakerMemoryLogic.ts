import type {
  ContextMessage,
  LanguageCode,
  LearnedCorrection,
  LiveDirection,
  PartnerLanguage,
  SpeakerMemory,
} from '../types/translator.ts';

const MAX_VOCABULARY = 40;
const MAX_CORRECTIONS = 12;
const MAX_VOCAB_TERM_LEN = 48;
const MAX_ASR_VOCAB_TERMS = 40;
const MAX_CORRECTION_INPUT_CHARS = 160;
const MAX_CORRECTION_TERM_CHARS = 40;
const MAX_CORRECTION_ID_CHARS = 64;
const MAX_PROMOTABLE_VOCAB_TERM_CHARS = 28;
const MAX_MEMORY_PROMPT_VOCAB_TERMS = 12;
const MAX_MEMORY_PROMPT_CORRECTIONS = 6;
const MAX_QUERY_VOCAB_TERMS = 10;
const MAX_QUERY_CORRECTIONS = 6;
const MAX_QUERY_VOCAB_TERM_CHARS = 32;
const MAX_QUERY_CORRECTION_CHARS = 28;
const MAX_QUERY_TRIM_ITERATIONS = 20;
const MAX_QUERY_MEMORY_JSON_CHARS = 950;
const MAX_QUERY_MEMORY_ENCODED_CHARS = 1500;
const DEFAULT_RECENT_CONTEXT_MAX_BYTES = 1100;
const MAX_QUERY_CONTEXT_TURNS = 4;
const MAX_QUERY_CONTEXT_TEXT_CHARS = 100;
const MAX_QUERY_MEMORY_RAW_CHARS = 1200;
const THAI_SCRIPT_RE = /[\u0E00-\u0E7F]/;
const THAI_COMBINING_RE = /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/;
const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const EDGE_PUNCTUATION_RE = /^[.,!?;:"'“”‘’()]+|[.,!?;:"'“”‘’()]+$/g;

const GENERIC_SKIP_WORDS = new Set([
  'you',
  'partner',
  'me',
  'her',
  'him',
  'hello',
  'hi',
  'hey',
  'okay',
  'ok',
  'yes',
  'no',
  'thanks',
  'thank you',
  'sorry',
  'please',
  'good',
  'bad',
  'food',
  'water',
  'home',
  'work',
  'today',
  'tomorrow',
  'สวัสดี',
  'ขอบคุณ',
  'ขอโทษ',
  'โอเค',
  'ครับ',
  'ค่ะ',
  'นะ',
  'tere',
  'aitäh',
  'jah',
  'ei',
]);

export function createEmptySpeakerMemory(): SpeakerMemory {
  return {
    vocabulary: [],
    corrections: [],
  };
}

export const EMPTY_SPEAKER_MEMORY: SpeakerMemory = createEmptySpeakerMemory();

function cleanShortTerm(raw: string, maxLen = MAX_VOCAB_TERM_LEN): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function hasWordChar(value: string): boolean {
  return HAS_WORD_CHAR_RE.test(value);
}

function stripPunct(word: string): string {
  return word.replace(EDGE_PUNCTUATION_RE, '');
}

function isValidCorrectionPair(heard: string, meant: string): boolean {
  return (
    Boolean(heard) &&
    Boolean(meant) &&
    hasWordChar(heard) &&
    hasWordChar(meant) &&
    heard.length <= MAX_CORRECTION_TERM_CHARS &&
    meant.length <= MAX_CORRECTION_TERM_CHARS &&
    heard.toLowerCase() !== meant.toLowerCase()
  );
}

function isUsefulVocabTerm(term: string): boolean {
  const cleaned = cleanShortTerm(term, MAX_VOCAB_TERM_LEN);
  if (cleaned.length < 2) return false;
  if (/^\d+$/.test(cleaned)) return false;
  if (GENERIC_SKIP_WORDS.has(cleaned.toLowerCase())) return false;
  return true;
}

export function sanitizeSpeakerMemory(raw: unknown): SpeakerMemory {
  if (!raw || typeof raw !== 'object') {
    return createEmptySpeakerMemory();
  }
  const obj = raw as Record<string, unknown>;

  const vocabSeen = new Set<string>();
  const vocabulary: string[] = [];
  if (Array.isArray(obj.vocabulary)) {
    for (const item of obj.vocabulary) {
      if (typeof item !== 'string') continue;
      const cleaned = cleanShortTerm(item, MAX_VOCAB_TERM_LEN);
      if (!isUsefulVocabTerm(cleaned)) continue;
      const key = cleaned.toLowerCase();
      if (vocabSeen.has(key)) continue;
      vocabSeen.add(key);
      vocabulary.push(cleaned);
      if (vocabulary.length >= MAX_VOCABULARY) break;
    }
  }

  const corrSeen = new Set<string>();
  const corrections: LearnedCorrection[] = [];
  if (Array.isArray(obj.corrections)) {
    for (const item of obj.corrections) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const heard =
        typeof rec.heard === 'string'
          ? cleanShortTerm(rec.heard, MAX_CORRECTION_TERM_CHARS)
          : '';
      const meant =
        typeof rec.meant === 'string'
          ? cleanShortTerm(rec.meant, MAX_CORRECTION_TERM_CHARS)
          : '';
      const lang: LanguageCode =
        rec.lang === 'th' ? 'th' : rec.lang === 'et' ? 'et' : 'en';
      if (!heard || !meant || heard.toLowerCase() === meant.toLowerCase()) {
        continue;
      }
      const key = `${lang}:${heard.toLowerCase()}`;
      if (corrSeen.has(key)) continue;
      corrSeen.add(key);
      const rawId =
        typeof rec.id === 'string'
          ? cleanShortTerm(rec.id, MAX_CORRECTION_ID_CHARS)
          : '';
      corrections.push({
        id: rawId || `corr-${corrections.length + 1}`,
        heard,
        meant,
        lang,
      });
      if (corrections.length >= MAX_CORRECTIONS) break;
    }
  }

  return { vocabulary, corrections };
}

function segmentThaiWords(text: string): string[] | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') {
    return null;
  }
  try {
    const segmenter = new Intl.Segmenter('th', { granularity: 'word' });
    const segments: string[] = [];
    for (const part of segmenter.segment(text)) {
      if (part.segment) {
        segments.push(part.segment);
      }
    }
    return segments.length > 1 ? segments : null;
  } catch {
    return null;
  }
}

function extractCharPrefixSuffixDiff(
  orig: string,
  next: string
): { heard: string; meant: string } | null {
  let prefix = 0;
  const minLen = Math.min(orig.length, next.length);
  while (prefix < minLen && orig[prefix] === next[prefix]) {
    prefix += 1;
  }
  // Never split right before a Thai combining vowel or tone mark
  while (prefix > 0 && THAI_COMBINING_RE.test(orig[prefix] ?? '')) {
    prefix -= 1;
  }

  let suffix = 0;
  while (
    suffix < orig.length - prefix &&
    suffix < next.length - prefix &&
    orig[orig.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  while (
    suffix > 0 &&
    THAI_COMBINING_RE.test(orig[orig.length - suffix] ?? '')
  ) {
    suffix -= 1;
  }

  const heard = orig.slice(prefix, orig.length - suffix).trim();
  const meant = next.slice(prefix, next.length - suffix).trim();
  if (!heard || !meant) return null;
  return { heard, meant };
}

/**
 * Extracts the narrowest changed word/phrase pair between an original transcript
 * and a user's edited correction so "Hey Laura are you ready" -> "Hey Laur are you ready"
 * learns the crisp pair ("Laura" -> "Laur") and unspaced Thai sentences (including > 40 chars)
 * segment cleanly via `Intl.Segmenter('th', { granularity: 'word' })`.
 */
export function extractCorrectionPair(
  originalText: string,
  correctedText: string
): { heard: string; meant: string } | null {
  const orig = cleanShortTerm(originalText, MAX_CORRECTION_INPUT_CHARS);
  const next = cleanShortTerm(correctedText, MAX_CORRECTION_INPUT_CHARS);
  if (!orig || !next || orig.toLowerCase() === next.toLowerCase()) {
    return null;
  }

  const origWords = orig.split(/\s+/).filter(Boolean);
  const nextWords = next.split(/\s+/).filter(Boolean);

  if (origWords.length > 1 && nextWords.length > 1) {
    let prefix = 0;
    while (prefix < origWords.length && prefix < nextWords.length) {
      const origWord = origWords[prefix];
      const nextWord = nextWords[prefix];
      if (
        origWord === undefined ||
        nextWord === undefined ||
        stripPunct(origWord).toLowerCase() !== stripPunct(nextWord).toLowerCase()
      ) {
        break;
      }
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < origWords.length - prefix &&
      suffix < nextWords.length - prefix
    ) {
      const origWord = origWords[origWords.length - 1 - suffix];
      const nextWord = nextWords[nextWords.length - 1 - suffix];
      if (
        origWord === undefined ||
        nextWord === undefined ||
        stripPunct(origWord).toLowerCase() !== stripPunct(nextWord).toLowerCase()
      ) {
        break;
      }
      suffix++;
    }
    const heardDiff = origWords
      .slice(prefix, origWords.length - suffix)
      .map(stripPunct)
      .filter(Boolean)
      .join(' ');
    const meantDiff = nextWords
      .slice(prefix, nextWords.length - suffix)
      .map(stripPunct)
      .filter(Boolean)
      .join(' ');
    if (isValidCorrectionPair(heardDiff, meantDiff)) {
      return { heard: heardDiff, meant: meantDiff };
    }
  }

  // Unspaced Thai (or mixed Thai without spaces): use Intl.Segmenter('th', word)
  // with common prefix/suffix fallback so edits in long Thai sentences learn crisp pairs.
  if (THAI_SCRIPT_RE.test(orig) || THAI_SCRIPT_RE.test(next)) {
    const origSegs = segmentThaiWords(orig);
    const nextSegs = segmentThaiWords(next);
    if (origSegs && nextSegs) {
      let prefix = 0;
      while (
        prefix < origSegs.length &&
        prefix < nextSegs.length &&
        origSegs[prefix]!.toLowerCase() === nextSegs[prefix]!.toLowerCase()
      ) {
        prefix += 1;
      }
      let suffix = 0;
      while (
        suffix < origSegs.length - prefix &&
        suffix < nextSegs.length - prefix &&
        origSegs[origSegs.length - 1 - suffix]!.toLowerCase() ===
          nextSegs[nextSegs.length - 1 - suffix]!.toLowerCase()
      ) {
        suffix += 1;
      }
      let heardSlice = origSegs.slice(prefix, origSegs.length - suffix).join('');
      const meantRem = nextSegs.slice(prefix, nextSegs.length - suffix);
      // Misheard Thai tokens can cause ICU's dictionary segmenter to glue the typo
      // to an adjacent word (e.g. "พอ"+"ยกัน" vs "พลอย"+"กัน"). Trim whole boundary
      // words from the user's corrected segments without ever splitting a single word.
      while (meantRem.length > 1) {
        const firstSeg = meantRem[0]!;
        if (
          firstSeg.length > 0 &&
          heardSlice.length > firstSeg.length &&
          heardSlice.toLowerCase().startsWith(firstSeg.toLowerCase()) &&
          !THAI_COMBINING_RE.test(heardSlice[firstSeg.length] ?? '')
        ) {
          heardSlice = heardSlice.slice(firstSeg.length);
          meantRem.shift();
          continue;
        }
        const lastSeg = meantRem[meantRem.length - 1]!;
        const remLen = heardSlice.length - lastSeg.length;
        if (
          lastSeg.length > 0 &&
          remLen > 0 &&
          heardSlice.toLowerCase().endsWith(lastSeg.toLowerCase()) &&
          !THAI_COMBINING_RE.test(heardSlice[remLen] ?? '')
        ) {
          heardSlice = heardSlice.slice(0, remLen);
          meantRem.pop();
          continue;
        }
        break;
      }
      const heardDiff = stripPunct(heardSlice.trim());
      const meantDiff = stripPunct(meantRem.join('').trim());
      if (isValidCorrectionPair(heardDiff, meantDiff)) {
        return { heard: heardDiff, meant: meantDiff };
      }
    }

    const charDiff = extractCharPrefixSuffixDiff(orig, next);
    if (charDiff) {
      const heardDiff = stripPunct(charDiff.heard);
      const meantDiff = stripPunct(charDiff.meant);
      if (isValidCorrectionPair(heardDiff, meantDiff)) {
        return { heard: heardDiff, meant: meantDiff };
      }
    }
  }

  if (
    orig.length <= MAX_CORRECTION_TERM_CHARS &&
    next.length <= MAX_CORRECTION_TERM_CHARS
  ) {
    const heard = stripPunct(orig);
    const meant = stripPunct(next);
    if (isValidCorrectionPair(heard, meant)) {
      return { heard, meant };
    }
  }
  return null;
}

export function addVocabularyTerm(
  memory: SpeakerMemory,
  term: string
): SpeakerMemory {
  const cleaned = cleanShortTerm(term, MAX_VOCAB_TERM_LEN);
  if (!isUsefulVocabTerm(cleaned)) return memory;
  const filtered = memory.vocabulary.filter(
    (v) => v.toLowerCase() !== cleaned.toLowerCase()
  );
  return {
    ...memory,
    vocabulary: [cleaned, ...filtered].slice(0, MAX_VOCABULARY),
  };
}

function countSegmentedWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const whitespaceWords = trimmed.split(/\s+/).filter(Boolean);
  if (!THAI_SCRIPT_RE.test(trimmed)) return whitespaceWords.length;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      const segmenter = new Intl.Segmenter('th', { granularity: 'word' });
      let count = 0;
      for (const part of segmenter.segment(trimmed)) {
        if (/[\p{L}\p{N}]/u.test(part.segment)) {
          count += 1;
        }
      }
      if (count > 0) return count;
    } catch {
      // Fall through to conservative fallback.
    }
  }
  return whitespaceWords.length > 1
    ? whitespaceWords.length
    : trimmed.length <= 10
    ? 1
    : 4;
}

function isPromotableVocabularyTerm(term: string): boolean {
  const cleaned = cleanShortTerm(term, MAX_VOCAB_TERM_LEN);
  if (!cleaned || cleaned.length > MAX_PROMOTABLE_VOCAB_TERM_CHARS) {
    return false;
  }
  if (!isUsefulVocabTerm(cleaned)) return false;
  if (cleaned.split(/\s+/).filter(Boolean).length > 3) return false;
  return countSegmentedWords(cleaned) <= 3;
}

export function recordCorrection(
  memory: SpeakerMemory,
  params: { heard: string; meant: string; lang: LanguageCode }
): SpeakerMemory {
  // Resolve the narrow changed word/phrase BEFORE truncating long unspaced Thai
  // sentences to 40 chars.
  const correctionPair = extractCorrectionPair(params.heard, params.meant);
  const heard = cleanShortTerm(params.heard, MAX_CORRECTION_TERM_CHARS);
  const meant = cleanShortTerm(params.meant, MAX_CORRECTION_TERM_CHARS);
  if (!heard || !meant || heard.toLowerCase() === meant.toLowerCase()) {
    return memory;
  }

  const nextCorrection: LearnedCorrection = {
    id: `corr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    heard,
    meant,
    lang: params.lang,
  };
  const deduped = memory.corrections.filter(
    (c) =>
      !(
        c.lang === params.lang &&
        c.heard.toLowerCase() === heard.toLowerCase()
      )
  );
  let updated: SpeakerMemory = {
    ...memory,
    corrections: [nextCorrection, ...deduped].slice(0, MAX_CORRECTIONS),
  };

  // Promote only the narrow corrected proper noun/short phrase (never a full
  // unspaced Thai sentence that splits as "one word" on whitespace).
  const vocabCandidateRaw = correctionPair?.meant ?? params.meant;
  const vocabCandidate = cleanShortTerm(
    vocabCandidateRaw,
    MAX_CORRECTION_TERM_CHARS
  );
  if (isPromotableVocabularyTerm(vocabCandidate)) {
    updated = addVocabularyTerm(updated, vocabCandidate);
  }
  return updated;
}

export type MemoryRemovalTarget =
  | { kind: 'vocabulary'; value: string }
  | { kind: 'correction'; id: string };

export function removeMemoryItem(
  memory: SpeakerMemory,
  target: MemoryRemovalTarget
): SpeakerMemory {
  switch (target.kind) {
    case 'vocabulary':
      return {
        ...memory,
        vocabulary: memory.vocabulary.filter((v) => v !== target.value),
      };
    case 'correction':
      return {
        ...memory,
        corrections: memory.corrections.filter((c) => c.id !== target.id),
      };
  }
}

/**
 * Returns learned vocabulary hints (including cross-script proper nouns, brands,
 * places, and up to 4-word phrases) for Live ASR contextual biasing (`context.terms`).
 * Preserves cross-script terms even in directional turns so code-switched names/venues
 * (e.g. "Starbucks" or "Laur" in Thai speech, "ส้มตำ" or "พลอย" in English speech) stay boosted.
 */
export function extractLearnedVocabForAsr(
  memory: SpeakerMemory | undefined,
  _direction: LiveDirection,
  _partnerLang: PartnerLanguage
): string[] {
  if (!memory) return [];
  const candidates = [
    ...memory.corrections.map((c) => c.meant),
    ...memory.vocabulary,
  ];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of candidates) {
    const cleaned = cleanShortTerm(raw, MAX_VOCAB_TERM_LEN);
    if (!isUsefulVocabTerm(cleaned)) continue;
    if (cleaned.split(/\s+/).length > 4) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_ASR_VOCAB_TERMS) break;
  }
  return out;
}

/**
 * Formats a compact prompt instruction block from SpeakerMemory.
 * Returns empty string when nothing has been saved so prompts stay zero-overhead.
 */
export function buildSpeakerMemoryPromptBlock(
  memory?: SpeakerMemory | null
): string {
  if (!memory) return '';
  const lines: string[] = [];

  if (memory.vocabulary.length > 0) {
    lines.push(
      `- Known names, nicknames & favorite terms: ${memory.vocabulary
        .slice(0, MAX_MEMORY_PROMPT_VOCAB_TERMS)
        .join(', ')}`
    );
  }
  if (memory.corrections.length > 0) {
    const pairs = memory.corrections
      .slice(0, MAX_MEMORY_PROMPT_CORRECTIONS)
      .map((c) => `"${c.heard}" → "${c.meant}"`)
      .join('; ');
    lines.push(`- Frequent speech mishearings to auto-fix: ${pairs}`);
  }

  if (lines.length === 0) return '';
  return `LEARNED COUPLE MEMORY (apply ONLY when heard in the current turn—never insert unprompted):\n${lines.join('\n')}`;
}

/**
 * Compact wire format for passing SpeakerMemory over WebSocket query strings.
 */
export function serializeSpeakerMemoryForQuery(
  memory?: SpeakerMemory | null
): string {
  if (!memory) return '';
  const nextVocab = memory.vocabulary
    .slice(0, MAX_QUERY_VOCAB_TERMS)
    .map((v) => v.slice(0, MAX_QUERY_VOCAB_TERM_CHARS));
  const nextCorr = memory.corrections
    .slice(0, MAX_QUERY_CORRECTIONS)
    .map(
      (c) =>
        [
          c.heard.slice(0, MAX_QUERY_CORRECTION_CHARS),
          c.meant.slice(0, MAX_QUERY_CORRECTION_CHARS),
          c.lang,
        ] as const
    );

  if (nextVocab.length === 0 && nextCorr.length === 0) {
    return '';
  }

  for (let guard = 0; guard < MAX_QUERY_TRIM_ITERATIONS; guard++) {
    const encoded = JSON.stringify({ v: nextVocab, c: nextCorr });
    if (
      encoded.length <= MAX_QUERY_MEMORY_JSON_CHARS &&
      encodeURIComponent(encoded).length <= MAX_QUERY_MEMORY_ENCODED_CHARS
    ) {
      return encoded;
    }
    if (nextCorr.length > 0) {
      nextCorr.pop();
    } else if (nextVocab.length > 0) {
      nextVocab.pop();
    } else {
      break;
    }
  }
  return '';
}

export function serializeRecentContextForQuery(
  recentContext?: ContextMessage[] | null,
  maxBytes = DEFAULT_RECENT_CONTEXT_MAX_BYTES
): string {
  if (!Array.isArray(recentContext) || recentContext.length === 0) {
    return '';
  }
  const normalized = recentContext
    .filter(
      (item): item is ContextMessage =>
        Boolean(item) &&
        (item.speaker === 'en' || item.speaker === 'et' || item.speaker === 'th') &&
        typeof item.originalText === 'string' &&
        typeof item.translatedText === 'string' &&
        item.originalText.trim().length > 0 &&
        item.originalText.trim() !== '(Spoken turn)' &&
        item.translatedText.trim().length > 0
    )
    .slice(-MAX_QUERY_CONTEXT_TURNS)
    .map((item) => ({
      speaker: item.speaker,
      originalText: item.originalText
        .trim()
        .slice(0, MAX_QUERY_CONTEXT_TEXT_CHARS),
      translatedText: item.translatedText
        .trim()
        .slice(0, MAX_QUERY_CONTEXT_TEXT_CHARS),
    }));

  while (normalized.length > 0) {
    const encoded = JSON.stringify(normalized);
    if (
      encoded.length <= maxBytes &&
      encodeURIComponent(encoded).length <= maxBytes
    ) {
      return encoded;
    }
    normalized.shift();
  }
  return '';
}

export function parseSpeakerMemoryFromQuery(raw: string): SpeakerMemory {
  if (!raw || raw.length > MAX_QUERY_MEMORY_RAW_CHARS) {
    return createEmptySpeakerMemory();
  }
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; c?: unknown };
    const corrections: LearnedCorrection[] = Array.isArray(parsed.c)
      ? parsed.c
          .filter((row): row is [string, string, string?] => Array.isArray(row))
          .map((row, idx) => ({
            id: `q-${idx}`,
            heard: typeof row[0] === 'string' ? row[0] : '',
            meant: typeof row[1] === 'string' ? row[1] : '',
            lang: row[2] === 'th' ? 'th' : row[2] === 'et' ? 'et' : 'en',
          }))
      : [];

    return sanitizeSpeakerMemory({
      vocabulary: Array.isArray(parsed.v) ? parsed.v : [],
      corrections,
    });
  } catch {
    return createEmptySpeakerMemory();
  }
}
