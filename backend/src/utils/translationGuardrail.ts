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
const LATIN_LETTER_RE = /[A-Za-z]/g;
const LATIN_SCRIPT_LETTER_RE = /\p{Script=Latin}/gu;

const EN_META_PHRASES: ReadonlyArray<string> = [
  'nuance',
  'in thai',
  'literally means',
  'polite particle',
  'carries a',
  'cultural',
  'as an ai',
  'here is the translation',
  'this phrase means',
  'would you like me to',
  'note:',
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

const UNSPACED_THAI_LOOP_RE = /([\u0E00-\u0E7F]{2,16})(?:\s*\1){2,}/u;
const UNSPACED_LATIN_LOOP_RE = /([A-Za-z]{3,16})\1{2,}/i;
const TRAILING_PARENTHETICAL_RE = /\([^()]*\)\s*[.!?…]*$/u;
const TRAILING_DASH_GLOSS_RE = /(?:—|–|--|\s-\s)([^—–]*?)\s*[.!?…]*$/u;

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
  const tokens = output.match(/[A-Za-z]+/g);
  if (!tokens || tokens.length === 0) return output;
  let stripped = output;
  const seen = new Set<string>();
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (source.toLowerCase().includes(key)) {
      stripped = stripped.replace(
        new RegExp(`(?<![A-Za-z])${escapeRegExp(token)}(?![A-Za-z])`, 'gi'),
        ' '
      );
    }
  }
  return stripped;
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
    /(?:หมายถึง|แปลว่า|ความหมาย|คำว่า|ภาษาไทย|คำลงท้าย|หมายเหตุ)/u.test(
      sourceLower
    )
  );
}

function hasRepeatingNgramLoop(output: string): boolean {
  if (UNSPACED_THAI_LOOP_RE.test(output)) return true;
  if (UNSPACED_LATIN_LOOP_RE.test(output)) return true;

  const tokens = output
    .trim()
    .split(/\s+/)
    .map((token) =>
      token
        .toLowerCase()
        .replace(/^[.!?,;:"'“”‘’()[\]…]+|[.!?,;:"'“”‘’()[\]…]+$/g, '')
    )
    .filter(Boolean);
  if (tokens.length < 12) return false;

  const maxSpan = Math.min(8, Math.floor(tokens.length / 3));
  for (let span = 4; span <= maxSpan; span += 1) {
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
      if (repeats >= 3) return true;
    }
  }
  return false;
}

/**
 * Deterministic, sub-millisecond rejection gate for LLM-generated translation
 * output, calibrated for EN<->TH expansion and script purity. Mirrored on iOS
 * in `Khuu/Protocol/TranslationGuardrail.swift`.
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
  const target = (params.targetLang || '').trim().toLowerCase().slice(0, 2);

  // 1. Piecewise length-ratio ceiling (EN->TH / TH->EN calibrated).
  if (srcLen > 0) {
    if (srcLen <= 12) {
      const limit = Math.max(3.5 * srcLen, srcLen + 30);
      if (outLen > limit) {
        return {
          ok: false,
          reason: 'length_ratio',
          detail: `short-source expansion ${outLen}>${limit}`,
        };
      }
    } else if (srcLen <= 40) {
      const ratio = outLen / srcLen;
      const maxRatio = target === 'th' ? 2.2 : 2.5;
      if (ratio > maxRatio) {
        return {
          ok: false,
          reason: 'length_ratio',
          detail: `medium-source ratio ${ratio.toFixed(2)}>${maxRatio}`,
        };
      }
    } else {
      const ratio = outLen / srcLen;
      const maxRatio = target === 'th' ? 1.8 : 2.0;
      if (ratio > maxRatio) {
        return {
          ok: false,
          reason: 'length_ratio',
          detail: `long-source ratio ${ratio.toFixed(2)}>${maxRatio}`,
        };
      }
    }
  }

  // 2. Target-script purity.
  if (target === 'th') {
    if (outLen > 25) {
      const stripped = stripSourceVerbatimLatinTokens(output, source);
      const thaiCount = countMatches(stripped, THAI_SCALAR_RE);
      const latinCount = countMatches(stripped, LATIN_LETTER_RE);
      const alphaTotal = thaiCount + latinCount;
      if (alphaTotal > 0 && latinCount / alphaTotal > 0.35) {
        return {
          ok: false,
          reason: 'script_purity',
          detail: `latin share ${(latinCount / alphaTotal).toFixed(2)}>0.35`,
        };
      }
    }
  } else if (target === 'en') {
    const thaiCount = countMatches(output, THAI_SCALAR_RE);
    const latinCount = countMatches(output, LATIN_SCRIPT_LETTER_RE);
    const alphaTotal = thaiCount + latinCount;
    if (alphaTotal > 0 && thaiCount / alphaTotal > 0.2) {
      return {
        ok: false,
        reason: 'script_purity',
        detail: `thai share ${(thaiCount / alphaTotal).toFixed(2)}>0.20`,
      };
    }
  }

  // 3. Bilingual meta-commentary blacklist (absent from source).
  const outputLower = output.toLowerCase();
  const sourceLower = source.toLowerCase();
  for (const phrase of EN_META_PHRASES) {
    if (hasMetaPhraseAbsentFromSource(outputLower, sourceLower, phrase)) {
      return {
        ok: false,
        reason: 'meta_commentary',
        detail: `meta phrase: ${phrase}`,
      };
    }
  }
  const matchedThaiMeta = TH_META_PHRASES.filter((phrase) =>
    hasMetaPhraseAbsentFromSource(outputLower, sourceLower, phrase)
  );
  if (matchedThaiMeta.length > 0) {
    // A literal translation of a question *about* language can legitimately
    // contain "ความหมายแฝง" etc. ("What's the nuance of kreng jai?" ->
    // "ความหมายแฝงของเกรงใจคืออะไร"). Only allow that narrow case when the
    // output remains short/question-shaped and contains no assistant preface.
    const isQuestionLike = /(?:อะไร|ไหม|มั้ย|หรือเปล่า|อย่างไร|ยังไง|\?)\s*$/u.test(
      output
    );
    const shortEnough = outLen <= Math.max(srcLen * 1.8, 60);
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

  // Trailing parenthetical / em-dash glosses > 30% of output length when source has none.
  if (!source.includes('(')) {
    const match = output.match(TRAILING_PARENTHETICAL_RE);
    if (match) {
      const trailingLen = scalarLength(match[0]);
      if (trailingLen / Math.max(1, outLen) > 0.3) {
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
      if (trailingLen / Math.max(1, outLen) > 0.3) {
        return {
          ok: false,
          reason: 'parenthetical_gloss',
          detail: `dash gloss ${trailingLen}/${outLen}`,
        };
      }
    }
  }

  // 4. Decoder-loop guard: compression ratio + repeated >=4-token spans.
  const utf8Bytes = Buffer.byteLength(output, 'utf8');
  if (utf8Bytes > 80) {
    try {
      const compressedBytes = gzipSync(Buffer.from(output, 'utf8')).length;
      if (compressedBytes > 0 && utf8Bytes / compressedBytes > 2.4) {
        return {
          ok: false,
          reason: 'repetition_loop',
          detail: `compression ratio ${(utf8Bytes / compressedBytes).toFixed(2)}>2.4`,
        };
      }
    } catch {
      // Compression is unavailable in some runtimes; n-gram loop check still runs.
    }
  }
  if (hasRepeatingNgramLoop(output)) {
    return {
      ok: false,
      reason: 'repetition_loop',
      detail: 'repeated token span',
    };
  }

  return { ok: true };
}

export function describeGuardrailRejection(
  result: TranslationGuardrailResult
): string {
  return result.reason
    ? `${result.reason}${result.detail ? ` (${result.detail})` : ''}`
    : 'unknown';
}
