import type {
  RelationshipPreset,
  SpeakerGender,
  ThaiPoliteParticle,
  ThaiSpeechRegister,
} from '../types/translator.ts';

/**
 * Deterministic Thai register audit issue codes. Mirrored 1:1 in Swift
 * `KhuuCore/RegisterAudit.swift` (`RegisterAuditIssue` raw values).
 */
export type RegisterAuditIssue =
  | 'maleFemaleParticle'
  | 'femaleMaleParticle'
  | 'mixedGenderParticles'
  | 'missingPoliteEnding'
  | 'intimateParticleInFormalPreset'
  | 'politeParticleMismatch';

export interface RegisterAuditFinding {
  issue: RegisterAuditIssue;
  token: string;
  /** UTF-16 offset of `token` in the NFC-normalized input text. */
  offset: number;
}

export interface RegisterAuditInput {
  thaiText: string;
  speakerGender: SpeakerGender;
  relationshipPreset?: RelationshipPreset | null;
  register: ThaiSpeechRegister;
  politeParticle: ThaiPoliteParticle;
}

const MALE_ONLY_PARTICLES: readonly string[] = ['ครับ', 'นะครับ', 'ครับผม'];
const FEMALE_ONLY_PARTICLES: readonly string[] = ['ค่ะ', 'คะ', 'นะคะ', 'นะค่ะ'];
const INTIMATE_PARTICLES: readonly string[] = [
  'จ๊ะ',
  'จ้า',
  'อ่ะ',
  'อะ',
  'ว่ะ',
  'มึง',
  'กู',
];
const POLITE_SUFFIXES: readonly string[] = [
  'ครับ',
  'นะครับ',
  'ครับผม',
  'ค่ะ',
  'คะ',
  'นะคะ',
  'นะค่ะ',
];

const THAI_LETTER_RE = /[\u0E01-\u0E2E]/gu;
const MIN_TRIVIAL_THAI_LETTERS = 6;
const MIN_TRIVIAL_TOKENS = 2;

interface ThaiToken {
  token: string;
  offset: number;
}

/**
 * Splits on whitespace and characters outside the Thai block (U+0E00–U+0E7F),
 * preserving UTF-16 offsets for each remaining Thai token.
 */
function tokenizeThai(text: string): ThaiToken[] {
  const tokens: ThaiToken[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isThai = code >= 0x0e00 && code <= 0x0e7f;
    if (isThai) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      tokens.push({ token: text.slice(start, i), offset: start });
      start = -1;
    }
  }
  if (start >= 0) tokens.push({ token: text.slice(start), offset: start });
  return tokens;
}

interface QuotedRange {
  start: number;
  end: number;
}

/**
 * Finds quoted/reported speech ranges (`"..."`, `“...”`, `'...'`, `‘...’`)
 * so particles inside a quoted partner's speech are never audited as the
 * active speaker's own particle usage.
 */
function findQuotedRanges(text: string): QuotedRange[] {
  const ranges: QuotedRange[] = [];
  let openIndex = -1;
  let openChar = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (openIndex < 0) {
      if (ch === '"' || ch === "'" || ch === '“' || ch === '‘') {
        openIndex = i;
        openChar = ch;
      }
      continue;
    }
    const isClosing =
      (openChar === '"' && ch === '"') ||
      (openChar === "'" && ch === "'") ||
      (openChar === '“' && ch === '”') ||
      (openChar === '‘' && ch === '’');
    if (isClosing) {
      ranges.push({ start: openIndex, end: i });
      openIndex = -1;
      openChar = '';
    }
  }
  return ranges;
}

function filterUnquotedTokens(
  tokens: readonly ThaiToken[],
  ranges: readonly QuotedRange[]
): ThaiToken[] {
  if (ranges.length === 0) return [...tokens];
  return tokens.filter((token) => {
    const tokenStart = token.offset;
    const tokenEnd = token.offset + token.token.length;
    return !ranges.some(
      (range) => tokenStart < range.end && tokenEnd > range.start
    );
  });
}

function matchesParticleSet(
  token: string,
  particles: readonly string[]
): boolean {
  for (const particle of particles) {
    if (token === particle || token.endsWith(particle)) return true;
  }
  return false;
}

function endsWithAnyPoliteSuffix(token: string): boolean {
  return matchesParticleSet(token, POLITE_SUFFIXES);
}

function countThaiLetters(text: string): number {
  const matches = text.match(THAI_LETTER_RE);
  return matches ? matches.length : 0;
}

function findFirstMatch(
  tokens: readonly ThaiToken[],
  particles: readonly string[]
): { index: number; token: ThaiToken } | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (matchesParticleSet(token.token, particles)) {
      return { index: i, token };
    }
  }
  return null;
}

/**
 * Pure, deterministic Thai register audit (no mutation, no throws). Flags
 * wrong-gender polite particles, mixed particle families, missing polite
 * endings for `elder`/`service` presets, intimate particles in formal presets,
 * and explicit neutral-gender particle mismatches.
 *
 * Never flags when `relationshipPreset` is absent (`null`/`undefined`), keeping
 * legacy prompt/translation behavior unchanged.
 */
export function auditThaiRegister(
  input: RegisterAuditInput
): RegisterAuditFinding[] {
  const preset = input.relationshipPreset ?? undefined;
  if (preset === undefined) return [];

  const text = input.thaiText.normalize('NFC');
  if (!text.trim()) return [];
  const tokens = filterUnquotedTokens(
    tokenizeThai(text),
    findQuotedRanges(text)
  );
  if (tokens.length === 0) return [];

  const findings: RegisterAuditFinding[] = [];
  const push = (issue: RegisterAuditIssue, token: ThaiToken): void => {
    findings.push({ issue, token: token.token, offset: token.offset });
  };

  const firstMale = findFirstMatch(tokens, MALE_ONLY_PARTICLES);
  const firstFemale = findFirstMatch(tokens, FEMALE_ONLY_PARTICLES);

  // 1. Gender mismatch (only for known genders).
  if (input.speakerGender === 'male' && firstFemale) {
    push('maleFemaleParticle', firstFemale.token);
  } else if (input.speakerGender === 'female' && firstMale) {
    push('femaleMaleParticle', firstMale.token);
  }

  // 2. Mixed gender particles (all genders, including neutral).
  if (firstMale && firstFemale) {
    const offender =
      firstMale.index > firstFemale.index ? firstMale.token : firstFemale.token;
    push('mixedGenderParticles', offender);
  }

  const lastToken = tokens[tokens.length - 1]!;
  const isTrivial =
    countThaiLetters(text) < MIN_TRIVIAL_THAI_LETTERS &&
    tokens.length < MIN_TRIVIAL_TOKENS;

  // 3. Missing polite ending for elder/service presets (preset policy mandates
  // polite endings even when the raw profile register says 'casual').
  const requiresPoliteEnding = preset === 'elder' || preset === 'service';
  if (requiresPoliteEnding && !isTrivial) {
    if (!endsWithAnyPoliteSuffix(lastToken.token)) {
      push('missingPoliteEnding', lastToken);
    }
  }

  // 4. Intimate particles in formal presets.
  if (preset === 'elder' || preset === 'service') {
    const firstIntimate = findFirstMatch(tokens, INTIMATE_PARTICLES);
    if (firstIntimate) {
      push('intimateParticleInFormalPreset', firstIntimate.token);
    }
  }

  // 5. Explicit neutral-gender particle mismatch (non-trivial sentences only).
  if (
    input.speakerGender === 'neutral' &&
    (input.politeParticle === 'khrap' || input.politeParticle === 'kha') &&
    !isTrivial
  ) {
    const last = lastToken.token;
    if (input.politeParticle === 'khrap') {
      if (matchesParticleSet(last, FEMALE_ONLY_PARTICLES)) {
        push('politeParticleMismatch', lastToken);
      }
    } else if (matchesParticleSet(last, MALE_ONLY_PARTICLES)) {
      push('politeParticleMismatch', lastToken);
    }
  }

  return findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) =>
      a.finding.offset === b.finding.offset
        ? a.index - b.index
        : a.finding.offset - b.finding.offset
    )
    .map(({ finding }) => finding);
}

export function isThaiRegisterClean(input: RegisterAuditInput): boolean {
  return auditThaiRegister(input).length === 0;
}
