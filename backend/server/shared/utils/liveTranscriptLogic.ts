import type { LanguageCode, PartnerLanguage } from '../types/translator.ts';
import {
  DOMINANT_LOOP_STOPWORDS,
  dominantLoopToken,
  hasDominantTokenLoop,
  hasRepeatingNgramLoop,
  hasUnspacedThaiLoop,
  isFaithfulRepeatedInterjection,
} from './translationGuardrail.ts';

const THAI_CHAR_REGEX = /[\u0E00-\u0E7F]/g;
const LATIN_CHAR_REGEX = /[A-Za-zÄÖÜÕäöüõŠŽšž]/g;
const THAI_SCALAR_RE = /[\u0E00-\u0E7F]/;
const THAI_RUN_RE = /[\u0E00-\u0E7F]{2,}/;
const SCRIPT_LETTER_RE = /[A-Za-zÄÖÜÕäöüõŠŽšž\u0E00-\u0E7F]/;
const SCRIPT_LETTER_GLOBAL_RE = /[A-Za-zÄÖÜÕäöüõŠŽšž\u0E00-\u0E7F]/g;
const LETTER_OR_DIGIT_REGEX = /[A-Za-zÄÖÜÕäöüõŠŽšž\u0E00-\u0E7F0-9\u0E50-\u0E59]/;
const THAI_GRAMMAR_MARKER_REGEX =
  /(?:นะ|ครับ|ค่ะ|คะ|มั้ย|ไหม|ป่าว|เหรอ|หรือ|ยัง|แล้ว|อยู่|หน่อย|กัน|เลย|มาก|ไป|มา|ไม่|ได้|จะ|ให้|เอา|อยาก|ต้อง|ซื้อ|กิน|ดู|สั่ง|ส่ง|ชอบ|จอง|เจอ|ที่|ใช้|กำลัง|เพิ่ง|เปิด|ปิด|มี|เป็น|คือ|ว่า|ก็|กี่|เท่าไหร่|เท่าไร|ใคร|ไหน)/;
const EN_FUNCTION_WORD_REGEX =
  /\b(?:i|you|we|they|he|she|it|is|are|was|were|am|do|does|did|can|will|would|should|have|has|had|let|us|get|want|to|for|with|from|this|that|what|where|when|why|how)\b/i;
const ET_FUNCTION_WORD_REGEX =
  /\b(?:ma|sa|ta|me|te|nad|on|ei|kas|kui|et|ja|või|aga|see|seda|mul|sul)\b/i;
const LOWERCASE_THE_REGEX = /\bthe\b/;

const NON_EN_TH_SCRIPT_REGEX =
  /\p{Script=Cyrillic}|\p{Script=Hebrew}|\p{Script=Arabic}|\p{Script=Devanagari}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Han}|\p{Script=Lao}|\p{Script=Myanmar}|\p{Script=Khmer}|\p{Script=Tibetan}/u;

/** Returns true when text contains scripts outside Thai/English/Estonian (e.g. CJK, Cyrillic, Arabic, Hangul). */
export function hasNonConversationScript(text: string): boolean {
  return NON_EN_TH_SCRIPT_REGEX.test(text);
}

// Characters that never occur in Thai, English, or Estonian and reliably indicate 3rd-language ASR hallucinations.
const STRICT_FOREIGN_LATIN_REGEX =
  /[¿¡ßğĞşŞłŁżŻźŹąĄęĘćĆńŃśŚăâđêôơưĂÂĐÊÔƠƯảạấầẩẫậắằẳẵặẻẽẹếềểễệỉĩịỏọốồổỗộớờởỡợủũụứừửữựỳỷỹỵ]/;

// Soft European diacritics that can legitimately appear inside names/loanwords (e.g. "Pärnu", "jalapeño", "café", "Müller")
// in multi-word sentences, and should only be rejected as noise when they appear as short isolated non-Thai fragments.
const SOFT_NON_EN_DIACRITIC_REGEX = /[ñÑÄÖÜäöüçÇ]/;
const SOFT_NON_ET_DIACRITIC_REGEX = /[ñÑçÇ]/;

/**
 * Unconditional non-speech / subtitle / broadcast attribution markers that are never
 * legitimate face-to-face spoken turns regardless of ASR confidence.
 */
export const HARD_NON_SPEECH_PHANTOM_RE =
  /^(?:amara\.org|captioning\s+by.*|subtitles?\s+by.*|untertitel(?:\s+.*)?|subt[íi]tulos(?:\s+.*)?|mbc(?:\s+뉴스|\s+news)?|sbs(?:\s+뉴스|\s+news)?|no\s+speech|ซับไทยโดย.*|บรรยายไทย.*|ฝากกดติดตาม|กดไลค์กดแชร์|[♪♫\s]+)[.!?\s]*$/i;

/**
 * Bag-of-Hallucinations (BoH) phrases commonly emitted by streaming ASR on room silence
 * or background media, which may also occur in intentional speech when spoken clearly.
 * Must be gated on calibrated confidence / short-turn duration via `isConfidenceGatedPhantom`.
 */
export const CONFIDENCE_GATED_BOH_RE =
  /^(?:thanks?\s+for\s+watching|thank\s+you\s+for\s+watching|see\s+you\s+next\s+time|subscribe|please\s+subscribe|like\s+and\s+subscribe|gracias|muchas\s+gracias|bueno|por\s+favor|hola|sí|si|danke|vielen\s+dank|bitte|tschüss|guten\s+tag|merci|bonjour|salut|ciao|prego|subtiitrid|ขอบคุณที่รับชม|ขอบคุณสำหรับการรับชม|จบข่าว|โปรดติดตามตอนต่อไป)[.!?\s]*$/i;

// Everyday English polite replies must never be silently dropped at normal
// confidence; only treat them as phantoms below a very low confidence floor.
const EVERYDAY_POLITE_REPLY_RE = /^(?:thank\s+you|thanks|you)[.!?\s]*$/i;
const EVERYDAY_POLITE_REPLY_CONFIDENCE_CUTOFF = 0.42;

// Legacy confidence-less fallback subset (excludes everyday English "thank you"/"thanks"/"you"
// so 2-arg callers without token confidence never falsely reject clear English replies).
const LEGACY_UNCONFIDENT_BOH_RE =
  /^(?:thanks?\s+for\s+watching|thank\s+you\s+for\s+watching|see\s+you\s+next\s+time|subscribe|please\s+subscribe|like\s+and\s+subscribe|gracias|muchas\s+gracias|bueno|por\s+favor|hola|sí|si|danke|vielen\s+dank|bitte|tschüss|guten\s+tag|merci|bonjour|salut|ciao|prego|subtiitrid|ขอบคุณที่รับชม|ขอบคุณสำหรับการรับชม|จบข่าว|โปรดติดตามตอนต่อไป)[.!?\s]*$/i;

// Spanish filler "vale" is a real, common Estonian word ("wrong / false"); only treat as phantom when partnerLang !== 'et'.
const NON_ET_ASR_PHANTOM_REGEX = /^(?:vale)[.!?\s]*$/i;

const UNSPACED_THAI_LOOP_RE =
  /([\u0E00-\u0E7F]{2,16})(?:[\s,.;:!?…—–-]*\1){2,}/gu;
const UNSPACED_LATIN_LOOP_RE = /([A-Za-zÄÖÜÕäöüõŠŽšž]{3,16})\1{2,}/gi;
const UNSPACED_LOOP_PUNCTUATION_RE = /[\s.!?,;:"'“”‘’()…]+/g;
const DEFAULT_PHANTOM_FILTER_CONFIDENCE = 0.72;

function normalizeLoopWord(word: string): string {
  return word
    .toLowerCase()
    .replace(/^[.!?,;:"'“”‘’()[\]…]+|[.!?,;:"'“”‘’()[\]…]+$/g, '');
}

export interface DeloopResult {
  text: string;
  hadLoop: boolean;
  droppedEntirely: boolean;
}

const DOMINANT_LOOP_GLUED_SEP_RE = /([,;—–…])(?=\S)/gu;
const DOMINANT_LOOP_TRIM_RE =
  /^[.!?,;:"'“”‘’()[\]…—–]+|[.!?,;:"'“”‘’()[\]…—–]+$/gu;

function normalizeDominantLoopWord(word: string): string {
  return word.normalize('NFC').toLowerCase().replace(DOMINANT_LOOP_TRIM_RE, '');
}

function cleanupDominantTokenLoop(
  input: string,
  dominantToken: string
): { text: string; droppedEntirely: boolean } {
  const expanded = input.replace(DOMINANT_LOOP_GLUED_SEP_RE, '$1 ');
  const rawWords = expanded.split(/\s+/).filter(Boolean);
  const normalizedWords = rawWords.map(normalizeDominantLoopWord);
  const hasNonDominantWord = normalizedWords.some(
    (word) => word !== dominantToken
  );
  const keptWords: string[] = [];
  let keptFirstDominant = false;
  const distinctMeaningfulOthers = new Set<string>();

  for (let index = 0; index < rawWords.length; index += 1) {
    const word = rawWords[index]!;
    const normalized = normalizedWords[index]!;
    if (normalized === dominantToken) {
      if (!keptFirstDominant && hasNonDominantWord) {
        keptWords.push(word);
        keptFirstDominant = true;
      }
      continue;
    }
    keptWords.push(word);
    if (
      normalized &&
      LETTER_OR_DIGIT_REGEX.test(word) &&
      !DOMINANT_LOOP_STOPWORDS.has(normalized)
    ) {
      distinctMeaningfulOthers.add(normalized);
    }
  }

  const cleaned = keptWords
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,?!.:;])/g, '$1')
    .replace(/[,;:\s—–]+$/u, '')
    .trim();
  if (distinctMeaningfulOthers.size < 2 || !cleaned) {
    return { text: '', droppedEntirely: true };
  }
  return { text: cleaned, droppedEntirely: false };
}

/**
 * Detects and cleans ASR / LLM repetition hallucination loops:
 * - Unspaced Thai repeating chunks (`"ขอบคุณขอบคุณขอบคุณ"` -> dropped if whole turn,
 *   or stripped/collapsed when embedded after valid speech)
 * - Unspaced Latin repeating chunks (`"youyouyou"`)
 * - 1-to-8 word n-gram repetition loops (`"thank you thank you thank you"`, `"ค่ะ ค่ะ ค่ะ ค่ะ"`)
 * - Trailing hallucination loops after valid preceding speech (`"Let us go you you you"` -> `"Let us go"`).
 */
function processUnspacedLoops(
  input: string,
  regex: RegExp,
  acceptMatch?: (matchText: string) => boolean
): { text: string; hadLoop: boolean } {
  regex.lastIndex = 0;
  const matches = Array.from(input.matchAll(regex)).filter(
    (match) => !acceptMatch || acceptMatch(match[0])
  );
  if (matches.length === 0) return { text: input, hadLoop: false };

  // If a single unspaced loop spans the entire utterance (ignoring edge punctuation/whitespace)
  if (matches.length === 1) {
    const m = matches[0]!;
    const before = input
      .slice(0, m.index ?? 0)
      .replace(UNSPACED_LOOP_PUNCTUATION_RE, '');
    const after = input
      .slice((m.index ?? 0) + m[0].length)
      .replace(UNSPACED_LOOP_PUNCTUATION_RE, '');
    if (!before && !after) {
      return { text: '', hadLoop: true };
    }
  }

  // Strip trailing unspaced loops completely; collapse mid-sentence loops to 1 copy
  let out = '';
  let lastEnd = 0;
  for (const m of matches) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const afterClean = input
      .slice(end)
      .replace(UNSPACED_LOOP_PUNCTUATION_RE, '');
    const beforeClean = input
      .slice(0, start)
      .replace(UNSPACED_LOOP_PUNCTUATION_RE, '');
    out += input.slice(lastEnd, start);
    if (!afterClean && beforeClean) {
      // Trailing unspaced hallucination after valid speech -> strip loop tail
    } else {
      out += m[1]!;
    }
    lastEnd = end;
  }
  out += input.slice(lastEnd);
  return {
    text: out.replace(/\s+/g, ' ').replace(/\s+([,?!.:;])/g, '$1').trim(),
    hadLoop: true,
  };
}

export function deloopTranscript(
  text: string,
  sourceText?: string
): DeloopResult {
  if (
    sourceText !== undefined &&
    isFaithfulRepeatedInterjection(text, sourceText)
  ) {
    return { text: text.trim(), hadLoop: false, droppedEntirely: false };
  }
  const initial = text.replace(/\s+/g, ' ').trim();
  if (!initial) {
    return { text: '', hadLoop: false, droppedEntirely: false };
  }

  let current = initial;
  let hadLoop = false;

  // Step 1: Check unspaced repeating Thai / Latin chunks (3+ consecutive copies)
  const thaiLoops = processUnspacedLoops(
    current,
    UNSPACED_THAI_LOOP_RE,
    (matchText) => hasUnspacedThaiLoop(matchText)
  );
  current = thaiLoops.text;
  if (thaiLoops.hadLoop) hadLoop = true;
  if (!current && hadLoop) {
    return { text: '', hadLoop: true, droppedEntirely: true };
  }
  const latinLoops = processUnspacedLoops(current, UNSPACED_LATIN_LOOP_RE);
  current = latinLoops.text;
  if (latinLoops.hadLoop) hadLoop = true;
  if (!current && hadLoop) {
    return { text: '', hadLoop: true, droppedEntirely: true };
  }

  // Step 3: non-consecutive dominant-token loop (e.g. interleaved filler drift).
  // Runs before the consecutive n-gram pass so dense loops like
  // "like, yeah, like, like, like" are dropped as a whole instead of being
  // partially trimmed as a trailing n-gram.
  if (hasDominantTokenLoop(current)) {
    const dominant = dominantLoopToken(current);
    if (dominant !== null) {
      hadLoop = true;
      const cleaned = cleanupDominantTokenLoop(current, dominant);
      if (cleaned.droppedEntirely) {
        return { text: '', hadLoop: true, droppedEntirely: true };
      }
      current = cleaned.text;
    }
  }

  // Step 2: Check 1..8 word consecutive n-gram repetition loops (>= 3 consecutive occurrences)
  const rawWords = current.split(/\s+/).filter(Boolean);
  if (rawWords.length >= 3) {
    const normWords = rawWords.map(normalizeLoopWord);
    const keptWords: string[] = [];
    let i = 0;
    let wordLoopFound = false;
    let wholeUtteranceWasLoop = false;

    while (i < rawWords.length) {
      let matchedN = 0;
      let matchedRepeats = 0;
      const maxN = Math.min(8, Math.floor((rawWords.length - i) / 3));

      for (let n = 1; n <= maxN; n++) {
        // Require at least one non-empty normalized word in the n-gram
        const gram = normWords.slice(i, i + n);
        if (gram.some((w) => !w || w.length > 24)) continue;

        let reps = 1;
        while (i + (reps + 1) * n <= rawWords.length) {
          let same = true;
          for (let k = 0; k < n; k++) {
            if (normWords[i + reps * n + k] !== gram[k]) {
              same = false;
              break;
            }
          }
          if (!same) break;
          reps += 1;
        }
        if (reps >= 3) {
          matchedN = n;
          matchedRepeats = reps;
          break;
        }
      }

      if (matchedN > 0) {
        wordLoopFound = true;
        hadLoop = true;
        const runEnd = i + matchedN * matchedRepeats;
        const coversWhole = i === 0 && runEnd === rawWords.length;
        const isTrailingTail = runEnd === rawWords.length && keptWords.length > 0;
        if (coversWhole) {
          wholeUtteranceWasLoop = true;
          break;
        }
        if (!isTrailingTail) {
          // Mid-sentence loop -> keep 1 copy
          for (let k = 0; k < matchedN; k++) {
            keptWords.push(rawWords[i + k]!);
          }
        }
        // Trailing loop after valid preceding speech -> strip completely
        i = runEnd;
      } else {
        keptWords.push(rawWords[i]!);
        i += 1;
      }
    }

    if (wholeUtteranceWasLoop) {
      return { text: '', hadLoop: true, droppedEntirely: true };
    }
    if (wordLoopFound) {
      current = keptWords
        .join(' ')
        .replace(/\s+/g, ' ')
        .replace(/[,;:\s]+$/, '')
        .trim();
      if (!current) {
        return { text: '', hadLoop: true, droppedEntirely: true };
      }
    }
  }

  return {
    text: current,
    hadLoop,
    droppedEntirely: false,
  };
}

/** Detects ASR/LLM silence/noise hallucination loops (unspaced Thai, single-word, or 1-8 word n-gram loops). */
export function isRepeatedTokenHallucinationLoop(cleaned: string): boolean {
  return deloopTranscript(cleaned).droppedEntirely;
}

/**
 * Returns true when text contains any ASR/LLM repetition loop — either a whole
 * utterance loop or an embedded/trailing loop after valid speech (e.g.
 * `"ครับ โอเค โอเค โอเค"`).
 */
export function hasTranscriptRepetitionLoop(
  text: string,
  sourceText?: string
): boolean {
  if (
    sourceText !== undefined &&
    isFaithfulRepeatedInterjection(text, sourceText)
  ) {
    return false;
  }
  if (hasRepeatingNgramLoop(text, sourceText ?? '')) return true;
  return deloopTranscript(text).hadLoop;
}

export interface ConfidenceGatedPhantomOptions {
  calibratedConfidence?: number;
  durationMs?: number;
  isAuto?: boolean;
  phantomFilterConfidence?: number;
}

function resolvePhantomFilterConfidence(
  options?: ConfidenceGatedPhantomOptions
): number {
  return typeof options?.phantomFilterConfidence === 'number' &&
    Number.isFinite(options.phantomFilterConfidence)
    ? options.phantomFilterConfidence
    : DEFAULT_PHANTOM_FILTER_CONFIDENCE;
}

function hasConfidenceAtLeast(
  options: ConfidenceGatedPhantomOptions | undefined,
  threshold: number
): boolean {
  return (
    typeof options?.calibratedConfidence === 'number' &&
    Number.isFinite(options.calibratedConfidence) &&
    options.calibratedConfidence >= threshold
  );
}

/**
 * Evaluates Bag-of-Hallucinations (BoH) phrases gated by calibrated ASR confidence and
 * utterance duration so clear intentional speech (e.g. "Gracias" at 0.95) survives while
 * low-confidence (< 0.72) or short auto-mode (< 2000ms && < 0.85) silence phantoms drop.
 */
export function isConfidenceGatedPhantom(
  text: string,
  options?: ConfidenceGatedPhantomOptions
): boolean {
  const cleaned = cleanLiveTranscript(text);
  if (!cleaned) return false;
  const isEverydayPoliteReply = EVERYDAY_POLITE_REPLY_RE.test(cleaned);
  if (!isEverydayPoliteReply && !CONFIDENCE_GATED_BOH_RE.test(cleaned)) {
    return false;
  }

  const threshold = resolvePhantomFilterConfidence(options);
  if (threshold <= 0) return false;

  const conf = options?.calibratedConfidence;
  if (isEverydayPoliteReply) {
    if (typeof conf === 'number' && Number.isFinite(conf)) {
      return (
        conf <
        Math.min(threshold, EVERYDAY_POLITE_REPLY_CONFIDENCE_CUTOFF)
      );
    }
    return false;
  }
  if (typeof conf === 'number' && Number.isFinite(conf)) {
    if (conf < threshold) return true;
    const shortAutoThreshold = Math.min(
      0.98,
      Math.max(threshold, threshold + 0.13)
    );
    if (
      options?.isAuto &&
      typeof options.durationMs === 'number' &&
      Number.isFinite(options.durationMs) &&
      options.durationMs < 2000 &&
      conf < shortAutoThreshold
    ) {
      return true;
    }
    return false;
  }

  if (
    options?.isAuto &&
    typeof options.durationMs === 'number' &&
    Number.isFinite(options.durationMs) &&
    options.durationMs < 2000
  ) {
    return true;
  }
  return LEGACY_UNCONFIDENT_BOH_RE.test(cleaned);
}

/**
 * Catches < 2000ms ASR noise bursts that cram an impossible token/character rate into a
 * tiny audio span with low calibrated confidence (< 0.72).
 */
export function isShortTurnRatePhantom(
  text: string,
  durationMs: number | undefined,
  calibratedConfidence: number | undefined,
  lang: LanguageCode,
  options?: { confidenceThreshold?: number }
): boolean {
  if (
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    durationMs >= 2000
  ) {
    return false;
  }
  const confThreshold =
    typeof options?.confidenceThreshold === 'number' &&
    Number.isFinite(options.confidenceThreshold) &&
    options.confidenceThreshold > 0
      ? options.confidenceThreshold
      : DEFAULT_PHANTOM_FILTER_CONFIDENCE;
  if (
    typeof calibratedConfidence !== 'number' ||
    !Number.isFinite(calibratedConfidence) ||
    calibratedConfidence >= confThreshold
  ) {
    return false;
  }
  const cleaned = cleanLiveTranscript(text);
  if (!cleaned) return false;

  const durationSec = Math.max(0.15, durationMs / 1000);
  const thaiChars = cleaned.match(THAI_CHAR_REGEX)?.length ?? 0;
  // Count Thai base graphemes (excluding combining vowel/tone marks) so normal
  // short replies like "ไม่เป็นไรค่ะ" are never flagged as rate phantoms.
  const thaiBaseChars =
    cleaned
      .replace(/[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/g, '')
      .match(THAI_CHAR_REGEX)?.length ?? 0;

  if (lang === 'th' || (thaiChars > 0 && thaiChars >= cleaned.length * 0.4)) {
    const charsPerSec = thaiBaseChars / durationSec;
    return (
      (thaiBaseChars >= 12 && charsPerSec > 32) ||
      (durationMs < 350 && thaiBaseChars >= 10)
    );
  }

  const words = cleaned
    .split(/\s+/)
    .filter((w) => LETTER_OR_DIGIT_REGEX.test(w)).length;
  const wordsPerSec = words / durationSec;
  const charsPerSec = cleaned.length / durationSec;
  return (
    (words >= 5 && wordsPerSec > 6.5) ||
    (cleaned.length >= 24 && charsPerSec > 38)
  );
}

const SHORT_NATURAL_REPLY_REGEX =
  /^(?:ใช่|ไม่|ได้|โอเค|yes|yeah|no|ok|okay|jah|jaa|ei)$/i;

const INPUT_WORD_MEANING_INTENT_REGEX =
  /(?:แปลว่า|หมายถึง|คำว่า|ภาษาไทย|ภาษาอังกฤษ|\bmean(?:s|ing)?\b|\btranslate\b|\bword\s+for\b|\btähendab\b|\bsõna\b)/i;

const TRANSLATOR_PREFACE_OR_REFUSAL_REGEX =
  /^(?:(?:literal\s+)?translation|translated|meaning|note|tõlge)\s*:|^(?:here(?:'s|\s+is)\s+the\s+translation\b|as\s+an?\s+(?:ai|interpreter|translator)\b)|^(?:(?:(?:i(?:'m|\s+am)\s+)?sorry,?\s+)?i\s+(?:cannot|can't|am\s+unable\s+to)\s+translate\b|i(?:'m|\s+am)\s+(?:sorry,?\s+)?unable\s+to\s+translate\b|please\s+provide\s+(?:the\s+)?(?:text|phrase|sentence|utterance)\s+to\s+translate\b|there\s+is\s+no\s+(?:text|speech|utterance)\s+to\s+translate\b)/i;

const QUOTED_TERM_DEFINITION_REGEX =
  /^["'“”‘’„][^"'“”‘’„]{1,36}["'“”‘’„]\s+(?:is\s+(?:a|an|the)\s+(?:(?:thai|english|estonian|polite|casual|affectionate|endearing|cute|common|colloquial|informal|formal|slang|spoken|gendered|feminine|masculine|warm|intimate)\s+)*(?:term|word|phrase|particle|pronoun|expression|nickname|ending|interjection|greeting|slang)\b|means\b|literally\s+means\b|refers\s+to\b|translates?\s+(?:to|as)\b|can\s+mean\b|is\s+used\s+(?:by|between|for|to|as|in)\b|on\s+(?:(?:tai(?:\s+keeles)?|eesti(?:\s+keeles)?|inglise(?:\s+keeles)?|hellitav|viisakas|kõnekeelne|armas)\s+)*(?:sõna|väljend|termin|asesõna|partikkel)\b|tähendab\b)/i;

const LANGUAGE_TUTOR_LEADIN_REGEX =
  /^(?:the\s+(?:thai|english|estonian)\s+(?:word|term|phrase|particle|pronoun|expression)\b)|^in\s+(?:thai|english|estonian)\s*,\s*(?:["'“”‘’]|(?:this|that|it)\s+(?:is|means|refers|translates)\b|.*\b(?:term|word|particle|pronoun|literally|used\s+(?:by|between)|means)\b)|^(?:this|that|it)\s+(?:word|term|phrase|particle|pronoun|expression)?\s*(?:is\s+(?:a|an)\s+(?:(?:thai|english|estonian|polite|casual|affectionate|endearing|common|colloquial|informal|formal)\s+)+(?:term|word|phrase|particle|pronoun|expression)\b|literally\s+means\b|translates?\s+(?:to|as)\b|means\s+["'“”‘’])/i;

const THAI_DICTIONARY_LEADIN_REGEX =
  /^คำว่า\s*["'“”]?[^\s"'“”]+["'“”]?\s*(?:หมายถึง|แปลว่า|เป็นคำ|ใช้เรียก)/;

const SHORT_INPUT_EXPLAINER_CUE_REGEX =
  /\b(?:affectionate\s+term|term\s+of\s+endearment|polite\s+particle|ending\s+particle|pronoun\s+used|used\s+(?:between|by)\s+(?:couples|speakers|women|men|thai)|literally\s+means|translates?\s+(?:to|as)|means\s+["'“”‘’]|refers\s+to\s+(?:a|an|the|oneself)|hellitav\s+sõna|viisakas\s+partikkel)\b/i;

const CHAIN_OF_THOUGHT_LEAK_REGEX =
  /\b(?:let\s+me\s+think|wait,\s*let\s+me|hmm,?\s*let\s+me|uncertain\s+span|low-confidence\s+asr|asr\s+span|marked\s+span|best\s+guess\s*:|keeping\s+it\s+natural|in\s+context\s+of\s+(?:a\s+couple|the\s+conversation))\b|<\/?(?:uncertain|utterance|context)>/i;

/**
 * Detects when a live translation model breaks out of simultaneous interpreter
 * mode into dictionary-definition, cultural-tutor, chain-of-thought, or AI-assistant commentary
 * (e.g. '"Nu" is an affectionate term often used between couples...' or '"Mino" ... let me think:').
 */
export function isInterpreterMetaCommentary(
  outputText: string,
  inputText = '',
  partnerLang: PartnerLanguage = 'en'
): boolean {
  const outClean = cleanLiveTranscript(outputText);
  if (!outClean) return false;

  const inClean = cleanLiveTranscript(inputText);
  const inputAsksOrExplainsWord =
    Boolean(inClean) && INPUT_WORD_MEANING_INTENT_REGEX.test(inClean);

  if (
    TRANSLATOR_PREFACE_OR_REFUSAL_REGEX.test(outClean) ||
    CHAIN_OF_THOUGHT_LEAK_REGEX.test(outClean)
  ) {
    return true;
  }

  if (inputAsksOrExplainsWord) {
    return false;
  }

  if (
    QUOTED_TERM_DEFINITION_REGEX.test(outClean) ||
    LANGUAGE_TUTOR_LEADIN_REGEX.test(outClean) ||
    THAI_DICTIONARY_LEADIN_REGEX.test(outClean)
  ) {
    return true;
  }

  if (partnerLang === 'et' && /^(?:tai\s+keeles\b|sõna\s+["'“”„])/i.test(outClean)) {
    return true;
  }

  const inCompactLen = inClean.replace(/[^\p{L}\p{M}\p{N}]/gu, '').length;
  if (
    inCompactLen > 0 &&
    inCompactLen <= 5 &&
    !/\s/.test(inClean) &&
    outClean.length >= 42 &&
    SHORT_INPUT_EXPLAINER_CUE_REGEX.test(outClean)
  ) {
    return true;
  }

  return false;
}

/**
 * Detects whether text is predominantly Thai or the configured partner language (English or Estonian),
 * handling Thai code-switching with English brand/loanwords (e.g. "ไป Starbucks กัน", "order Grab Food มั้ย").
 */
export function detectPrimaryLanguage(
  text: string,
  partnerLang: PartnerLanguage = 'en'
): LanguageCode {
  const thaiMatches = text.match(THAI_CHAR_REGEX)?.length ?? 0;
  const latinMatches = text.match(LATIN_CHAR_REGEX)?.length ?? 0;
  if (thaiMatches === 0) return partnerLang;
  if (latinMatches === 0) return 'th';
  if (thaiMatches > latinMatches) return 'th';
  // Thai script is compact and unspaced; when Thai grammar/particles frame English loanwords
  // without an English/Estonian sentence structure, classify the matrix utterance as Thai.
  const hasPartnerFunctionWord =
    partnerLang === 'et'
      ? ET_FUNCTION_WORD_REGEX.test(text)
      : EN_FUNCTION_WORD_REGEX.test(text) || LOWERCASE_THE_REGEX.test(text);
  if (
    thaiMatches >= 2 &&
    THAI_GRAMMAR_MARKER_REGEX.test(text) &&
    !hasPartnerFunctionWord
  ) {
    return 'th';
  }
  return partnerLang;
}

/**
 * Resolves the source and target language for a completed live interpreter turn.
 * Prevents language inversion when input transcription is empty and only output arrived.
 */
export function resolveLiveTurnLanguages(
  speaker: LanguageCode | 'auto',
  inputText: string,
  outputText: string,
  partnerLang: PartnerLanguage = 'en',
  hint?: { sourceLang?: LanguageCode; targetLang?: LanguageCode }
): { sourceLang: LanguageCode; targetLang: LanguageCode } {
  if (speaker === 'en' || speaker === 'et') {
    return {
      sourceLang: speaker,
      targetLang: 'th',
    };
  }
  if (speaker === 'th') {
    return {
      sourceLang: 'th',
      targetLang: partnerLang,
    };
  }

  if (
    hint?.sourceLang &&
    hint?.targetLang &&
    hint.sourceLang !== hint.targetLang
  ) {
    return {
      sourceLang: hint.sourceLang,
      targetLang: hint.targetLang,
    };
  }

  const hasInputLetters = SCRIPT_LETTER_RE.test(inputText);
  if (hasInputLetters) {
    const sourceLang = detectPrimaryLanguage(inputText, partnerLang);
    return {
      sourceLang,
      targetLang: sourceLang === 'th' ? partnerLang : 'th',
    };
  }

  const hasOutputLetters = SCRIPT_LETTER_RE.test(outputText);
  if (hasOutputLetters) {
    const targetLang = detectPrimaryLanguage(outputText, partnerLang);
    return {
      sourceLang: targetLang === 'th' ? partnerLang : 'th',
      targetLang,
    };
  }

  return { sourceLang: partnerLang, targetLang: 'th' };
}

/**
 * Normalizes streamed ASR/output transcript chunks into clean, readable text,
 * stripping non-speech ASR markers like <noise>, <no speech>, [music], {pause}, or <unk>.
 */
export function cleanLiveTranscript(text: string): string {
  return text
    .replace(/<(thought|thinking|meta)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(
      /<\/?(?:speaker(?::[^>]*)?|partial|thought|thinking|meta)>/gi,
      ' '
    )
    .replace(
      /<(?:no[\s_-]?speech|noise|unk|inaudible|silence|music|laughter|pause)>/gi,
      ' '
    )
    .replace(
      /\[(?:no[\s_-]?speech|noise|inaudible|music|silence|applause|laughter|blank_audio|pause)\]/gi,
      ' '
    )
    .replace(
      /\{(?:no[\s_-]?speech|noise|inaudible|music|silence|pause|laughter)\}/gi,
      ' '
    )
    .replace(
      /\((?:noise|inaudible|music|cough|sigh|laughter|background noise|pause)\)/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .replace(/\s+([,?!.:;])/g, '$1')
    .trim();
}

function hasSuspiciousForeignLatin(
  cleaned: string,
  partnerLang: PartnerLanguage,
  options?: ConfidenceGatedPhantomOptions
): boolean {
  if (STRICT_FOREIGN_LATIN_REGEX.test(cleaned)) {
    return true;
  }
  const softRegex =
    partnerLang === 'et'
      ? SOFT_NON_ET_DIACRITIC_REGEX
      : SOFT_NON_EN_DIACRITIC_REGEX;
  if (!softRegex.test(cleaned)) {
    return false;
  }
  // Permit names/loanwords with diacritics (e.g. "Pärnu", "jalapeño", "Müller") when embedded in
  // Thai speech or a multi-word English/Estonian sentence; reject only short isolated fragments.
  if (THAI_SCALAR_RE.test(cleaned)) {
    return false;
  }
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  if (wordCount > 2) {
    return false;
  }
  // High-confidence proper names/loanwords like "Müller" must survive.
  const threshold = resolvePhantomFilterConfidence(options);
  if (threshold > 0 && hasConfidenceAtLeast(options, threshold)) {
    return false;
  }
  return true;
}

/**
 * Detects whether a transcript snippet is clearly a third-language or
 * background-noise ASR hallucination (e.g. Spanish/German/Russian/CJK/Korean),
 * while preserving valid numeric utterances (e.g. "500", "7:30") and proper names/loanwords.
 */
export function isForeignOrNoiseHallucination(
  text: string,
  partnerLang: PartnerLanguage = 'en',
  options?: ConfidenceGatedPhantomOptions
): boolean {
  const cleaned = cleanLiveTranscript(text);
  if (!cleaned) return true;
  if (!LETTER_OR_DIGIT_REGEX.test(cleaned)) {
    return true;
  }
  if (NON_EN_TH_SCRIPT_REGEX.test(cleaned)) {
    return true;
  }
  if (hasSuspiciousForeignLatin(cleaned, partnerLang, options)) {
    return true;
  }
  if (HARD_NON_SPEECH_PHANTOM_RE.test(cleaned)) {
    return true;
  }
  if (isConfidenceGatedPhantom(cleaned, options)) {
    return true;
  }
  if (partnerLang !== 'et' && NON_ET_ASR_PHANTOM_REGEX.test(cleaned)) {
    const threshold = resolvePhantomFilterConfidence(options);
    if (threshold > 0) {
      const hasHighConf = hasConfidenceAtLeast(options, threshold);
      if (!hasHighConf) {
        return true;
      }
    }
  }
  if (isRepeatedTokenHallucinationLoop(cleaned)) {
    return true;
  }
  return false;
}

/**
 * Sanitizes live streaming input text for on-screen preview so third-language
 * noise hallucinations do not flash on Face-to-Face screens.
 */
export function sanitizeLivePreviewInput(
  rawIn: string,
  partnerLang: PartnerLanguage = 'en'
): string {
  const cleaned = cleanLiveTranscript(rawIn);
  if (!cleaned) return '';
  if (
    NON_EN_TH_SCRIPT_REGEX.test(cleaned) ||
    hasSuspiciousForeignLatin(cleaned, partnerLang)
  ) {
    return '';
  }
  return cleaned;
}

/**
 * Detects when Gemini Live accidentally echoed or answered in the SAME language
 * as the speaker instead of translating to the opposite language (EN/ET <-> TH).
 */
export function isSameLanguageEcho(
  inputText: string,
  outputText: string,
  partnerLang: PartnerLanguage = 'en'
): boolean {
  const inClean = cleanLiveTranscript(inputText);
  const outClean = cleanLiveTranscript(outputText);
  const inLetters = inClean.match(SCRIPT_LETTER_GLOBAL_RE);
  const outLetters = outClean.match(SCRIPT_LETTER_GLOBAL_RE);
  if (
    !inLetters ||
    inLetters.length < 2 ||
    !outLetters ||
    outLetters.length < 2
  ) {
    return false;
  }
  const inThai = inClean.match(THAI_CHAR_REGEX)?.length ?? 0;
  const outThai = outClean.match(THAI_CHAR_REGEX)?.length ?? 0;
  if (inThai === 0 && outThai >= 2) {
    return false;
  }
  const inLang = detectPrimaryLanguage(inClean, partnerLang);
  const outLang = detectPrimaryLanguage(outClean, partnerLang);
  return inLang === outLang;
}

function normalizeEchoText(text: string): string {
  return cleanLiveTranscript(text)
    .toLowerCase()
    .replace(/เค้า/g, 'เขา')
    .replace(/มั้ย/g, 'ไหม')
    .replace(/คับ/g, 'ครับ')
    .replace(/อ่ะ/g, 'อะ')
    .replace(/ป่าว/g, 'เปล่า')
    .replace(/รึ/g, 'หรือ')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Detects whether an incoming Auto Live transcript is likely an acoustic echo
 * of the interpreter's own just-spoken translation leaking back into the mic.
 */
export function isLikelyPlaybackEcho(
  incomingInput: string,
  lastModelOutput: string,
  elapsedMs: number
): boolean {
  if (elapsedMs < 0 || elapsedMs > 5000) return false;
  const normIn = normalizeEchoText(incomingInput);
  const normPrev = normalizeEchoText(lastModelOutput);
  if (normIn.length < 2 || normPrev.length < 3) return false;

  // Compact comparison without spaces catches Thai syllable spacing & colloquial variants
  const compactIn = normIn.replace(/\s+/g, '');
  const compactPrev = normPrev.replace(/\s+/g, '');

  // Short natural conversational replies ("ใช่", "ไม่", "OK", "Yes", "Jah") are only speaker
  // echo inside a tight hardware reverb window (<= 900ms), never after a human reply pause.
  if (SHORT_NATURAL_REPLY_REGEX.test(normIn)) {
    return elapsedMs <= 900 && compactPrev.endsWith(compactIn);
  }

  // Catch short 2-3 char trailing particle echoes (e.g. "นะ", "ค่ะ", "ล่ะ", "ไหม") right after playback
  if (
    compactIn.length >= 2 &&
    compactIn.length < 4 &&
    elapsedMs <= 2500 &&
    compactPrev.endsWith(compactIn)
  ) {
    return true;
  }

  if (normIn.length < 3) return false;

  // Word overlap check for multi-word Latin-script phrases (English / Estonian)
  const hasThai = THAI_SCALAR_RE.test(normIn) || THAI_SCALAR_RE.test(normPrev);
  const inWords = normIn.split(' ').filter((w) => w.length >= 2);
  const prevWords = new Set(normPrev.split(' ').filter((w) => w.length >= 2));

  // Single-word Latin utterances (e.g. "Coffee?") are only speaker echo if they match the very end of playback within 2.2s
  if (!hasThai && inWords.length <= 1) {
    return elapsedMs <= 2200 && compactPrev.endsWith(compactIn);
  }

  if (
    compactIn.length >= 4 &&
    (compactPrev.includes(compactIn) ||
      (compactIn.includes(compactPrev) &&
        compactPrev.length >= Math.max(6, Math.ceil(compactIn.length * 0.55))))
  ) {
    return true;
  }

  if (inWords.length >= 2 && prevWords.size >= 2) {
    let matches = 0;
    for (const w of inWords) {
      if (prevWords.has(w)) matches += 1;
    }
    if (matches / inWords.length >= 0.65) {
      return true;
    }
  }

  return false;
}

function recoverThaiPrefix(
  outClean: string,
  partnerLang: PartnerLanguage
): string {
  // If a target Thai translation was prefixed with stray third-language meta text (e.g. "البحث عن: สวัสดี"),
  // recover the clean Thai substring rather than dropping the entire spoken translation.
  if (
    outClean &&
    isForeignOrNoiseHallucination(outClean, partnerLang) &&
    THAI_RUN_RE.test(outClean)
  ) {
    const thaiStart = outClean.search(THAI_SCALAR_RE);
    if (thaiStart >= 0) {
      const candidate = outClean.slice(thaiStart).trim();
      if (candidate && !isForeignOrNoiseHallucination(candidate, partnerLang)) {
        return candidate;
      }
    }
  }
  return outClean;
}

function isIdenticalEchoText(inputText: string, outputText: string): boolean {
  return (
    /\p{L}/u.test(inputText) &&
    inputText.toLowerCase() === outputText.toLowerCase() &&
    inputText.length >= 4
  );
}

function hasOutputScriptMismatch(
  outClean: string,
  targetLang: LanguageCode
): boolean {
  const outThaiCount = outClean.match(THAI_CHAR_REGEX)?.length ?? 0;
  const outLatinCount = outClean.match(LATIN_CHAR_REGEX)?.length ?? 0;
  if (targetLang === 'th' && outThaiCount === 0 && outLatinCount > 0) {
    return true;
  }
  if (targetLang !== 'th' && outThaiCount > outLatinCount) {
    return true;
  }
  return false;
}

/**
 * Validates and prepares a completed Gemini Live turn before committing it to
 * conversation history. Returns null if the turn was background noise, a
 * phantom third-language ASR hallucination, or a same-language echo.
 */
export function prepareLiveTurnCommit(params: {
  speaker: LanguageCode | 'auto';
  rawIn: string;
  rawOut: string;
  partnerLang?: PartnerLanguage;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
}): {
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  originalText: string;
  translatedText: string;
} | null {
  const partnerLang: PartnerLanguage =
    params.partnerLang === 'et' || params.speaker === 'et' ? 'et' : 'en';
  const inClean = cleanLiveTranscript(params.rawIn);
  const outClean = recoverThaiPrefix(
    cleanLiveTranscript(params.rawOut),
    partnerLang
  );

  // If Gemini's interpreter stayed silent (no translated output), drop phantom ASR noise
  if (!outClean || isForeignOrNoiseHallucination(outClean, partnerLang)) {
    return null;
  }

  const usableInput =
    inClean && !isForeignOrNoiseHallucination(inClean, partnerLang)
      ? inClean
      : '';

  if (isInterpreterMetaCommentary(outClean, usableInput, partnerLang)) {
    return null;
  }

  const hasAuthoritativeServerLang = Boolean(
    params.sourceLang &&
      params.targetLang &&
      params.sourceLang !== params.targetLang
  );

  // Reject same-language echoes (e.g. EN -> EN or TH -> TH) so the caller can rescue via translation.
  // When the server provided authoritative Soniox lane languages (e.g. Thai code-switched "ซื้อ iPhone" -> "Buy iPhone"),
  // trust the server direction unless input and output are literally identical text.
  if (usableInput) {
    if (hasAuthoritativeServerLang) {
      if (isIdenticalEchoText(usableInput, outClean)) {
        return null;
      }
    } else if (isSameLanguageEcho(usableInput, outClean, partnerLang)) {
      return null;
    }
  }

  const { sourceLang, targetLang } = resolveLiveTurnLanguages(
    params.speaker,
    usableInput,
    outClean,
    partnerLang,
    hasAuthoritativeServerLang
      ? { sourceLang: params.sourceLang, targetLang: params.targetLang }
      : undefined
  );

  // Even when input transcription was empty, never accept output in the wrong language/script
  // (e.g., Thai echo when translating TH -> EN/ET, or pure Latin echo when translating EN/ET -> TH).
  if (hasOutputScriptMismatch(outClean, targetLang)) {
    return null;
  }

  return {
    sourceLang,
    targetLang,
    originalText: usableInput || '(Spoken turn)',
    translatedText: outClean,
  };
}
