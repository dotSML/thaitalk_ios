import type { LanguageCode, UncertainSpan } from '../types/translator.ts';

/**
 * Per-language temperature scaling constants for calibrating overconfident
 * streaming neural ASR token probabilities via `sigmoid(logit(p) / T)`.
 */
export const DEFAULT_LANG_TEMPERATURES: Record<LanguageCode, number> = {
  th: 1.3,
  en: 1.25,
  et: 1.35,
};

export const DEFAULT_UNCERTAIN_THRESHOLD = 0.58;
export const DEFAULT_ENTITY_UNCERTAIN_THRESHOLD = 0.68;
export const DEFAULT_ENTITY_MIN_SUBWORD_CONFIDENCE = 0.55;
export const FAST_SPEAKING_RATE_WPM_THRESHOLD = 180;
export const MIN_SPEAKING_RATE_DURATION_MS = 1200;

const PROB_EPSILON = 1e-4;
const DEFAULT_TOKEN_TEMPERATURE = 1.3;
const SENTENCE_END_RE = /[.!?]["'”’)\]]*$/;
const WORD_EDGE_PUNCT_RE = /^[.,!?;:"'“”‘’()[\]]+|[.,!?;:"'“”‘’()[\]]+$/g;
const ALPHANUM_RE = /[\p{L}\p{N}]/u;
const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;
const THAI_CHAR_GLOBAL_RE = /[\u0E00-\u0E7F]/g;
const THAI_COMBINING_MARK_GLOBAL_RE = /[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/g;
const THAI_COMBINING_MARK_ONLY_RE = /^[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]+$/;
const DIGIT_RE = /[0-9\u0E50-\u0E59]/;
const CURRENCY_OR_UNIT_RE =
  /[฿$€£¥%]|\b(?:baht|thb|usd|eur|dollars?|euros?|cents?|percent|pm|am|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|eurot?|senti|tuhat|sada|miljon|poolteist|paar|kümmend)\b/i;
const THAI_ENTITY_OR_MAGNITUDE_RE =
  /(?:บาท|สตางค์|ร้อย|พัน|หมื่น|แสน|ล้าน|โมง|นาที|ทุ่ม|ชั่วโมง|ครึ่ง|เท่าไหร่|กี่|มกราคม|กุมภาพันธ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม)/;
const TIME_OR_DATE_RE = /\d{1,2}[:.]\d{2}|\d{1,2}\/\d{1,2}/;
const CAPITALIZED_WORD_RE = /^[A-ZÄÖÜÕŠŽ][A-Za-zÄÖÜÕäöüõŠŽšž0-9'’-]{1,}$/;
const CAMEL_OR_ACRONYM_RE = /^(?:[A-Z]{2,}|[a-z]+[A-Z][A-Za-z0-9]*)$/;

const COMMON_CAPITALIZED_NON_ENTITIES = new Set([
  'the',
  'this',
  'that',
  'these',
  'those',
  'what',
  'where',
  'when',
  'why',
  'how',
  'who',
  'which',
  'yes',
  'yeah',
  'yep',
  'no',
  'nope',
  'ok',
  'okay',
  'sure',
  'please',
  'sorry',
  'thanks',
  'thank',
  'hello',
  'hey',
  'hi',
  'bye',
  'goodbye',
  'good',
  'great',
  'nice',
  'fine',
  'well',
  'just',
  'maybe',
  'really',
  'wait',
  'let',
  'lets',
  "let's",
  'can',
  'could',
  'would',
  'should',
  'will',
  'shall',
  'may',
  'might',
  'are',
  'is',
  'am',
  'was',
  'were',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'we',
  'you',
  'they',
  'he',
  'she',
  'it',
  'my',
  'your',
  'our',
  'their',
  'his',
  'her',
  'here',
  'there',
  'now',
  'then',
  'so',
  'but',
  'and',
  'or',
  'if',
  'because',
  'today',
  'tomorrow',
  'yesterday',
  'tonight',
  'home',
  'work',
  'tere',
  'jah',
  'jaa',
  'ei',
  'okei',
  'kas',
  'kui',
  'aga',
  'ma',
  'sa',
  'ta',
  'me',
  'te',
  'nad',
  'see',
  'seda',
  'palun',
  'aitäh',
  'tänan',
  'vabandust',
]);

export interface ConfidenceTokenInput {
  text: string;
  confidence?: number;
  rawConfidence?: number;
  calibratedConfidence?: number;
  startMs?: number;
  endMs?: number;
  language?: string;
  speaker?: string;
}

/**
 * Calibrates a raw ASR token probability using temperature scaling in logit space:
 * `sigmoid(logit(clamp(p, 1e-4, 1 - 1e-4)) / T)`.
 */
export function calibrateTokenConfidence(
  rawProb: number,
  lang: string,
  temperature?: number
): number {
  if (typeof rawProb !== 'number' || !Number.isFinite(rawProb)) {
    return 0.5;
  }
  const clamped = Math.max(PROB_EPSILON, Math.min(1 - PROB_EPSILON, rawProb));
  const temp =
    typeof temperature === 'number' && Number.isFinite(temperature) && temperature > 0
      ? temperature
      : DEFAULT_LANG_TEMPERATURES[lang as LanguageCode] ?? DEFAULT_TOKEN_TEMPERATURE;
  const logit = Math.log(clamped / (1 - clamped));
  return 1 / (1 + Math.exp(-logit / temp));
}

/**
 * Identifies tokens or phrases containing high-stakes entities or numeric values
 * (digits, currencies, Thai magnitude words, times/dates, acronyms, or proper nouns)
 * that warrant stricter confidence thresholds before trusting ASR output.
 *
 * When `options?.isSentenceStart` is true, plain single Title-Case words at sentence
 * start are not treated as proper nouns (while digits, currencies, times/dates, Thai
 * magnitude words, and ALL-CAPS/CamelCase acronyms like `ICU`/`iPhone`/`฿500` still are).
 */
export function isEntityOrNumericText(
  text: string,
  options?: { isSentenceStart?: boolean }
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    DIGIT_RE.test(trimmed) ||
    TIME_OR_DATE_RE.test(trimmed) ||
    CURRENCY_OR_UNIT_RE.test(trimmed) ||
    THAI_ENTITY_OR_MAGNITUDE_RE.test(trimmed)
  ) {
    return true;
  }
  const rawWords = trimmed.split(/\s+/).filter(Boolean);
  let atSentenceStart = Boolean(options?.isSentenceStart);
  for (const rawWord of rawWords) {
    const word = rawWord.replace(WORD_EDGE_PUNCT_RE, '');
    const isCurrentSentenceStart = atSentenceStart;
    atSentenceStart = SENTENCE_END_RE.test(rawWord);
    if (!word) continue;
    if (CAMEL_OR_ACRONYM_RE.test(word)) {
      if (!COMMON_CAPITALIZED_NON_ENTITIES.has(word.toLowerCase())) {
        return true;
      }
      continue;
    }
    if (
      !isCurrentSentenceStart &&
      CAPITALIZED_WORD_RE.test(word) &&
      !COMMON_CAPITALIZED_NON_ENTITIES.has(word.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

function isPositionAtSentenceStart(fullText: string, charOffset: number): boolean {
  if (charOffset <= 0) return true;
  const preceding = fullText.slice(0, charOffset).trimEnd();
  return preceding.length === 0 || SENTENCE_END_RE.test(preceding);
}

function resolveTokenLang(
  tokenLang: string | undefined,
  text: string,
  fallbackLang: string
): string {
  const norm = (tokenLang ?? '').trim().toLowerCase().slice(0, 2);
  if (norm === 'th' || norm === 'en' || norm === 'et') {
    return norm;
  }
  if (/[\u0E00-\u0E7F]/.test(text)) {
    return 'th';
  }
  return norm || fallbackLang;
}

interface PositionedToken {
  text: string;
  start: number;
  end: number;
  calibrated?: number;
  hasSpeech: boolean;
}

/**
 * Extracts merged uncertain character spans from a sequence of streaming ASR tokens.
 * Uses calibrated probabilities averaged at the word-group level and applies a stricter
 * threshold (`entityThreshold`, default `0.68`) to numbers, currencies, times/dates,
 * and proper nouns compared to ordinary words (`threshold`, default `0.58`).
 *
 * All returned `{ start, end }` offsets slice cleanly into the concatenated token string
 * (`tokens.map((t) => t.text).join('').slice(span.start, span.end) === span.text`).
 */
interface UncertainWordGroup {
  start: number;
  end: number;
  calibrated: number;
  weight: number;
  isEntity: boolean;
}

function positionTokens(
  tokens: ConfidenceTokenInput[],
  lang: string
): { fullText: string; positioned: PositionedToken[] } {
  let fullText = '';
  const positioned: PositionedToken[] = [];
  for (const tok of tokens) {
    const text = typeof tok?.text === 'string' ? tok.text : '';
    if (!text) continue;
    const start = fullText.length;
    fullText += text;
    const end = fullText.length;
    const hasSpeech = ALPHANUM_RE.test(text);
    let calibrated: number | undefined;
    if (hasSpeech) {
      if (
        typeof tok.calibratedConfidence === 'number' &&
        Number.isFinite(tok.calibratedConfidence)
      ) {
        calibrated = Math.max(0, Math.min(1, tok.calibratedConfidence));
      } else {
        const raw =
          typeof tok.confidence === 'number' && Number.isFinite(tok.confidence)
            ? tok.confidence
            : typeof tok.rawConfidence === 'number' &&
              Number.isFinite(tok.rawConfidence)
            ? tok.rawConfidence
            : undefined;
        if (raw !== undefined) {
          const tokLang = resolveTokenLang(tok.language, text, lang);
          calibrated = calibrateTokenConfidence(raw, tokLang);
        }
      }
    }
    positioned.push({ text, start, end, calibrated, hasSpeech });
  }
  return { fullText, positioned };
}

function findWordRunEnd(
  positioned: PositionedToken[],
  startIdx: number
): number {
  const cur = positioned[startIdx]!;
  let groupEnd = startIdx;
  let groupText = cur.text;
  while (groupEnd + 1 < positioned.length) {
    const next = positioned[groupEnd + 1]!;
    const prevHasThai = THAI_CHAR_RE.test(groupText);
    const nextHasThai = THAI_CHAR_RE.test(next.text);
    const canContinueWord =
      !/\s$/.test(groupText) &&
      !/^\s/.test(next.text) &&
      /\S/.test(next.text) &&
      ((!prevHasThai && !nextHasThai) ||
        (prevHasThai && THAI_COMBINING_MARK_ONLY_RE.test(next.text)));
    if (canContinueWord) {
      groupEnd += 1;
      groupText += next.text;
    } else {
      break;
    }
  }
  return groupEnd;
}

function scoreWordGroup(
  positioned: PositionedToken[],
  startIdx: number,
  groupEnd: number,
  fullText: string,
  threshold: number,
  entityThreshold: number
): UncertainWordGroup | null {
  const cur = positioned[startIdx]!;
  let groupText = '';
  for (let k = startIdx; k <= groupEnd; k++) {
    groupText += positioned[k]!.text;
  }
  const firstLeadingSpaces = cur.text.length - cur.text.trimStart().length;
  const groupStartChar = cur.start + firstLeadingSpaces;
  const isSentenceStart = isPositionAtSentenceStart(fullText, groupStartChar);
  const groupIsEntity = isEntityOrNumericText(groupText, { isSentenceStart });

  let groupConfSum = 0;
  let groupConfWeight = 0;
  let minSubwordConf = Infinity;
  let groupSpanStart = -1;
  let groupSpanEnd = -1;

  for (let k = startIdx; k <= groupEnd; k++) {
    const p = positioned[k]!;
    if (!p.hasSpeech || p.calibrated === undefined) continue;
    const leadingSpaces = p.text.length - p.text.trimStart().length;
    const trailingSpaces = p.text.length - p.text.trimEnd().length;
    const trimmedStart = p.start + leadingSpaces;
    const trimmedEnd = p.end - trailingSpaces;
    if (trimmedEnd <= trimmedStart) continue;
    const weight = Math.max(1, trimmedEnd - trimmedStart);
    groupConfSum += p.calibrated * weight;
    groupConfWeight += weight;
    if (p.calibrated < minSubwordConf) {
      minSubwordConf = p.calibrated;
    }
    if (groupSpanStart === -1) {
      groupSpanStart = trimmedStart;
    }
    groupSpanEnd = trimmedEnd;
  }

  if (groupConfWeight > 0 && groupSpanStart >= 0 && groupSpanEnd > groupSpanStart) {
    const weightedConf = groupConfSum / groupConfWeight;
    const cutoff = groupIsEntity ? entityThreshold : threshold;
    const belowEntitySubwordFloor =
      groupIsEntity && minSubwordConf < DEFAULT_ENTITY_MIN_SUBWORD_CONFIDENCE;
    if (weightedConf < cutoff || belowEntitySubwordFloor) {
      return {
        start: groupSpanStart,
        end: groupSpanEnd,
        calibrated:
          weightedConf < cutoff
            ? weightedConf
            : Math.min(weightedConf, minSubwordConf),
        weight: groupConfWeight,
        isEntity: groupIsEntity,
      };
    }
  }
  return null;
}

function mergeUncertainGroups(
  fullText: string,
  uncertainWordGroups: UncertainWordGroup[]
): UncertainSpan[] {
  const spans: UncertainSpan[] = [];
  let runStart = uncertainWordGroups[0]!.start;
  let runEnd = uncertainWordGroups[0]!.end;
  let confSum =
    uncertainWordGroups[0]!.calibrated * uncertainWordGroups[0]!.weight;
  let confWeight = uncertainWordGroups[0]!.weight;
  let runIsEntity = uncertainWordGroups[0]!.isEntity;

  const flushRun = () => {
    const rawSlice = fullText.slice(runStart, runEnd);
    const leadTrim = rawSlice.length - rawSlice.trimStart().length;
    const trailTrim = rawSlice.length - rawSlice.trimEnd().length;
    const finalStart = runStart + leadTrim;
    const finalEnd = runEnd - trailTrim;
    if (finalEnd <= finalStart) return;
    const spanText = fullText.slice(finalStart, finalEnd);
    const isEntityOrNumber =
      runIsEntity ||
      isEntityOrNumericText(spanText, {
        isSentenceStart: isPositionAtSentenceStart(fullText, finalStart),
      });
    spans.push({
      start: finalStart,
      end: finalEnd,
      text: spanText,
      confidence: confWeight > 0 ? confSum / confWeight : 0,
      ...(isEntityOrNumber ? { isEntityOrNumber: true } : {}),
    });
  };

  for (let i = 1; i < uncertainWordGroups.length; i++) {
    const cur = uncertainWordGroups[i]!;
    const gap = fullText.slice(runEnd, cur.start);
    const isTightConnector =
      gap.length === 0 || /^[-/:.,฿$€]+$/.test(gap);
    const isSameClassSpaceGap =
      /^\s+$/.test(gap) && runIsEntity === cur.isEntity;
    const canMerge = isTightConnector || isSameClassSpaceGap;
    if (canMerge) {
      runEnd = Math.max(runEnd, cur.end);
      confSum += cur.calibrated * cur.weight;
      confWeight += cur.weight;
      runIsEntity = runIsEntity || cur.isEntity;
    } else {
      flushRun();
      runStart = cur.start;
      runEnd = cur.end;
      confSum = cur.calibrated * cur.weight;
      confWeight = cur.weight;
      runIsEntity = cur.isEntity;
    }
  }
  flushRun();

  return spans;
}

/**
 * Extracts merged uncertain character spans from a sequence of streaming ASR tokens.
 * Uses calibrated probabilities averaged at the word-group level and applies a stricter
 * threshold (`entityThreshold`, default `0.68`) to numbers, currencies, times/dates,
 * and proper nouns compared to ordinary words (`threshold`, default `0.58`).
 *
 * All returned `{ start, end }` offsets slice cleanly into the concatenated token string
 * (`tokens.map((t) => t.text).join('').slice(span.start, span.end) === span.text`).
 */
export function extractUncertainSpans(
  tokens: ConfidenceTokenInput[],
  lang: string,
  options?: { threshold?: number; entityThreshold?: number }
): UncertainSpan[] {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];

  const threshold =
    typeof options?.threshold === 'number' && Number.isFinite(options.threshold)
      ? options.threshold
      : DEFAULT_UNCERTAIN_THRESHOLD;
  const entityThreshold =
    typeof options?.entityThreshold === 'number' &&
    Number.isFinite(options.entityThreshold)
      ? options.entityThreshold
      : DEFAULT_ENTITY_UNCERTAIN_THRESHOLD;

  const { fullText, positioned } = positionTokens(tokens, lang);
  if (positioned.length === 0) return [];

  // Group contiguous non-whitespace tokens into words so subword pieces like
  // "Star" + "bucks", "un" + "derstand", or "5" + "00" share entity classification
  // and char-weighted confidence (avoiding false alarms when one short BPE subword
  // dips slightly). Thai tokens have no inter-word spaces, so adjacent Thai tokens
  // stay separate groups unless the next token is a pure Thai combining mark.
  const uncertainWordGroups: UncertainWordGroup[] = [];

  let idx = 0;
  while (idx < positioned.length) {
    const cur = positioned[idx]!;
    if (!/\S/.test(cur.text)) {
      idx += 1;
      continue;
    }
    const groupEnd = findWordRunEnd(positioned, idx);
    const group = scoreWordGroup(
      positioned,
      idx,
      groupEnd,
      fullText,
      threshold,
      entityThreshold
    );
    if (group) {
      uncertainWordGroups.push(group);
    }
    idx = groupEnd + 1;
  }

  if (uncertainWordGroups.length === 0) return [];
  return mergeUncertainGroups(fullText, uncertainWordGroups);
}

/**
 * Estimates speaking rate (WPM equivalent) from timestamped ASR tokens.
 * Returns `null` when active speech duration is below 1200 ms or timestamps are missing.
 * - EN/ET: words per minute (`> 180` triggers `isFast`).
 * - TH: syllable-equivalent rate (`thaiChars / 3.5` per sec, mapped `syllablesPerSec * 40`
 *   so `> 4.5` syllables/sec corresponds directly to `> 180` WPM equivalent).
 */
export function computeSpeakingRate(
  tokens: Array<{ text: string; startMs?: number; endMs?: number }>,
  lang: string
): { wpm: number; durationMs: number; isFast: boolean } | null {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;

  let minStart = Infinity;
  let maxEnd = -Infinity;
  let joined = '';

  for (const tok of tokens) {
    const text = typeof tok?.text === 'string' ? tok.text : '';
    if (!text) continue;
    joined += text;
    if (!ALPHANUM_RE.test(text)) continue;
    if (
      typeof tok.startMs === 'number' &&
      Number.isFinite(tok.startMs) &&
      typeof tok.endMs === 'number' &&
      Number.isFinite(tok.endMs) &&
      tok.endMs >= tok.startMs
    ) {
      if (tok.startMs < minStart) minStart = tok.startMs;
      if (tok.endMs > maxEnd) maxEnd = tok.endMs;
    }
  }

  if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) return null;
  const durationMs = maxEnd - minStart;
  if (durationMs < MIN_SPEAKING_RATE_DURATION_MS) return null;

  const durationSec = durationMs / 1000;
  const thaiChars = joined.match(THAI_CHAR_GLOBAL_RE)?.length ?? 0;
  // Exclude Thai combining vowel/tone marks so syllable counts reflect base
  // consonant/vowel graphemes rather than inflating spoken rate.
  const thaiBaseChars =
    joined
      .replace(THAI_COMBINING_MARK_GLOBAL_RE, '')
      .match(THAI_CHAR_GLOBAL_RE)?.length ?? 0;

  if (lang === 'th' || (thaiChars > 0 && thaiChars >= joined.trim().length * 0.4)) {
    const nonThaiWords = joined
      .replace(/[\u0E00-\u0E7F]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => ALPHANUM_RE.test(w)).length;
    const syllables = thaiBaseChars / 3.5 + nonThaiWords * 1.5;
    if (syllables <= 0) return null;
    const syllablesPerSec = syllables / durationSec;
    const wpm = Math.round(syllablesPerSec * 40);
    return {
      wpm,
      durationMs,
      isFast: wpm > FAST_SPEAKING_RATE_WPM_THRESHOLD,
    };
  }

  const words = joined
    .trim()
    .split(/\s+/)
    .filter((w) => ALPHANUM_RE.test(w)).length;
  if (words <= 0) return null;
  const wpm = Math.round((words / durationSec) * 60);
  return {
    wpm,
    durationMs,
    isFast: wpm > FAST_SPEAKING_RATE_WPM_THRESHOLD,
  };
}
