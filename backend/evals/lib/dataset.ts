import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  ContextMessage,
  LanguageCode,
  LiveScenePreset,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
} from '../../server/shared/types/translator.ts';
import type { PartnerProfile } from '../../server/shared/utils/translationPrompts.ts';
import type {
  EvalCase,
  EvalLang,
  ExpectedStatus,
  ResolvedEvalCase,
} from './types.ts';
import { directionFor } from './types.ts';

const ALLOWED_CASE_KEYS = new Set([
  'id',
  'sourceLang',
  'sourceText',
  'references',
  'targetLang',
  'partnerLanguage',
  'requiredTerms',
  'forbiddenTerms',
  'expectedStatus',
  'tone',
  'speakerGender',
  'enSpeakerGender',
  'thSpeakerGender',
  'enSpeakerName',
  'thSpeakerName',
  'tags',
  'context',
  'speakerMemory',
  'partnerProfile',
  'sessionGlossary',
  'scenePreset',
  'audio',
  'notes',
]);

const ALLOWED_CONTEXT_KEYS = new Set([
  'speaker',
  'originalText',
  'translatedText',
  'speakerLabel',
]);
const ALLOWED_MEMORY_KEYS = new Set(['vocabulary', 'corrections']);
const ALLOWED_CORRECTION_KEYS = new Set(['id', 'heard', 'meant', 'lang']);
const ALLOWED_PROFILE_KEYS = new Set([
  'politeParticle',
  'register',
  'customGlossary',
]);

const LANGS: readonly EvalLang[] = ['en', 'th', 'et'];
const TONES: readonly ToneRegister[] = ['couple', 'casual', 'polite'];
const GENDERS: readonly SpeakerGender[] = ['male', 'female', 'neutral'];
const EXPECTED_STATUSES: readonly ExpectedStatus[] = [
  'translated',
  'noop_noise',
  'noop_same_language',
];
const SCENE_PRESETS: readonly LiveScenePreset[] = [
  'everyday',
  'dining',
  'travel',
  'medical',
  'work',
];
const POLITE_PARTICLES = new Set(['khrap', 'kha', 'none']);
const REGISTERS = new Set(['polite', 'casual', 'formal']);
const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const AUDIO_RELATIVE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*\.wav$/;
const DEFAULT_STRING_ARRAY_MAX_ITEMS = 200;
const MAX_CONTEXT_TURNS = 8;
const MAX_SOURCE_TEXT_CHARS = 4000;
const MAX_REFERENCE_CHARS = 4000;
const MAX_REFERENCE_COUNT = 5;
const MAX_SPEAKER_MEMORY_ITEMS = 200;
const MAX_VOCABULARY_TERM_CHARS = 80;
const MAX_GLOSSARY_ENTRIES = 24;
const MAX_GLOSSARY_KEY_CHARS = 48;
const MAX_GLOSSARY_VALUE_CHARS = 80;
const MAX_SPEAKER_NAME_CHARS = 24;
const MAX_TAG_CHARS = 40;
const MAX_TAG_COUNT = 32;
const MAX_TERM_CHARS = 120;
const MAX_TERM_COUNT = 64;
const MAX_SESSION_GLOSSARY_CHARS = 2000;

export interface DatasetLoadResult {
  cases: ResolvedEvalCase[];
  errors: string[];
  hash: string;
  files: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function isOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[]
): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function validateStringArray(
  value: unknown,
  field: string,
  errors: string[],
  options?: { minLength?: number; maxLength?: number; maxItems?: number }
): string[] | undefined {
  if (!Array.isArray(value)) {
    errors.push(`${field}: expected an array of strings`);
    return undefined;
  }
  const maxItems = options?.maxItems ?? DEFAULT_STRING_ARRAY_MAX_ITEMS;
  if (value.length > maxItems) {
    errors.push(`${field}: too many items (${value.length} > ${maxItems})`);
    return undefined;
  }
  const out: string[] = [];
  value.forEach((item, idx) => {
    if (typeof item !== 'string') {
      errors.push(`${field}[${idx}]: expected a string`);
      return;
    }
    const trimmed = item.trim();
    if (!trimmed) {
      errors.push(`${field}[${idx}]: must not be empty`);
      return;
    }
    if (options?.maxLength !== undefined && trimmed.length > options.maxLength) {
      errors.push(`${field}[${idx}]: exceeds ${options.maxLength} characters`);
      return;
    }
    out.push(trimmed);
  });
  return out;
}

function validateContext(
  value: unknown,
  errors: string[]
): ContextMessage[] | undefined {
  if (!Array.isArray(value)) {
    errors.push('context: expected an array of context turns');
    return undefined;
  }
  if (value.length > MAX_CONTEXT_TURNS) {
    errors.push(`context: at most ${MAX_CONTEXT_TURNS} recent turns are supported`);
    return undefined;
  }
  const turns: ContextMessage[] = [];
  value.forEach((raw, idx) => {
    const prefix = `context[${idx}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${prefix}: expected an object`);
      return;
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_CONTEXT_KEYS.has(key)) {
        errors.push(`${prefix}: unknown field "${key}"`);
      }
    }
    if (!isOneOf(raw.speaker, LANGS)) {
      errors.push(`${prefix}.speaker: must be one of ${LANGS.join(', ')}`);
      return;
    }
    if (typeof raw.originalText !== 'string' || !raw.originalText.trim()) {
      errors.push(`${prefix}.originalText: must be a non-empty string`);
      return;
    }
    if (typeof raw.translatedText !== 'string' || !raw.translatedText.trim()) {
      errors.push(`${prefix}.translatedText: must be a non-empty string`);
      return;
    }
    let speakerLabel: string | undefined;
    if (raw.speakerLabel !== undefined) {
      if (typeof raw.speakerLabel !== 'string') {
        errors.push(`${prefix}.speakerLabel: must be a string`);
        return;
      }
      speakerLabel = raw.speakerLabel.trim();
    }
    turns.push({
      speaker: raw.speaker,
      originalText: raw.originalText.trim(),
      translatedText: raw.translatedText.trim(),
      ...(speakerLabel ? { speakerLabel } : {}),
    });
  });
  return turns;
}

function validateSpeakerMemory(
  value: unknown,
  errors: string[]
): SpeakerMemory | undefined {
  if (!isPlainObject(value)) {
    errors.push('speakerMemory: expected an object');
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_MEMORY_KEYS.has(key)) {
      errors.push(`speakerMemory: unknown field "${key}"`);
    }
  }
  let vocabulary: string[] = [];
  if (value.vocabulary !== undefined) {
    vocabulary =
      validateStringArray(value.vocabulary, 'speakerMemory.vocabulary', errors, {
        maxLength: MAX_VOCABULARY_TERM_CHARS,
        maxItems: MAX_SPEAKER_MEMORY_ITEMS,
      }) ?? [];
  }
  const corrections: SpeakerMemory['corrections'] = [];
  if (value.corrections !== undefined) {
    if (!Array.isArray(value.corrections)) {
      errors.push('speakerMemory.corrections: expected an array');
    } else if (value.corrections.length > MAX_SPEAKER_MEMORY_ITEMS) {
      errors.push(
        `speakerMemory.corrections: too many entries (max ${MAX_SPEAKER_MEMORY_ITEMS})`
      );
    } else {
      value.corrections.forEach((raw, idx) => {
        const prefix = `speakerMemory.corrections[${idx}]`;
        if (!isPlainObject(raw)) {
          errors.push(`${prefix}: expected an object`);
          return;
        }
        for (const key of Object.keys(raw)) {
          if (!ALLOWED_CORRECTION_KEYS.has(key)) {
            errors.push(`${prefix}: unknown field "${key}"`);
          }
        }
        if (typeof raw.heard !== 'string' || !raw.heard.trim()) {
          errors.push(`${prefix}.heard: must be a non-empty string`);
          return;
        }
        if (typeof raw.meant !== 'string' || !raw.meant.trim()) {
          errors.push(`${prefix}.meant: must be a non-empty string`);
          return;
        }
        if (!isOneOf(raw.lang, LANGS)) {
          errors.push(`${prefix}.lang: must be one of ${LANGS.join(', ')}`);
          return;
        }
        if (raw.id !== undefined && typeof raw.id !== 'string') {
          errors.push(`${prefix}.id: must be a string when provided`);
          return;
        }
        const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
        corrections.push({
          id: rawId || `corr-${idx + 1}`,
          heard: raw.heard.trim(),
          meant: raw.meant.trim(),
          lang: raw.lang,
        });
      });
    }
  }
  return { vocabulary, corrections };
}

function validatePartnerProfile(
  value: unknown,
  errors: string[]
): PartnerProfile | undefined {
  if (!isPlainObject(value)) {
    errors.push('partnerProfile: expected an object');
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      errors.push(`partnerProfile: unknown field "${key}"`);
    }
  }
  let politeParticle: PartnerProfile['politeParticle'] = 'none';
  if (value.politeParticle !== undefined) {
    if (
      typeof value.politeParticle !== 'string' ||
      !POLITE_PARTICLES.has(value.politeParticle)
    ) {
      errors.push('partnerProfile.politeParticle: must be khrap, kha, or none');
    } else {
      politeParticle = value.politeParticle as PartnerProfile['politeParticle'];
    }
  }
  let register: PartnerProfile['register'] = 'casual';
  if (value.register !== undefined) {
    if (typeof value.register !== 'string' || !REGISTERS.has(value.register)) {
      errors.push('partnerProfile.register: must be polite, casual, or formal');
    } else {
      register = value.register as PartnerProfile['register'];
    }
  }
  const customGlossary: Record<string, string> = {};
  if (value.customGlossary !== undefined) {
    if (!isPlainObject(value.customGlossary)) {
      errors.push('partnerProfile.customGlossary: expected an object');
    } else {
      const entries = Object.entries(value.customGlossary);
      if (entries.length > MAX_GLOSSARY_ENTRIES) {
        errors.push(
          `partnerProfile.customGlossary: at most ${MAX_GLOSSARY_ENTRIES} entries`
        );
      } else {
        for (const [rawKey, rawValue] of entries) {
          const key = rawKey.trim();
          if (!key || key.length > MAX_GLOSSARY_KEY_CHARS) {
            errors.push(
              `partnerProfile.customGlossary: keys must be 1-${MAX_GLOSSARY_KEY_CHARS} characters`
            );
            continue;
          }
          if (typeof rawValue !== 'string') {
            errors.push(
              `partnerProfile.customGlossary["${key}"]: must be a string`
            );
            continue;
          }
          const val = rawValue.trim();
          if (!val || val.length > MAX_GLOSSARY_VALUE_CHARS) {
            errors.push(
              `partnerProfile.customGlossary["${key}"]: values must be 1-${MAX_GLOSSARY_VALUE_CHARS} characters`
            );
            continue;
          }
          customGlossary[key] = val;
        }
      }
    }
  }
  return { politeParticle, register, customGlossary };
}

/**
 * Strictly validates one decoded JSONL case. Returns either a fully populated
 * case or a list of human-readable field errors (no silent coercion).
 */
export function validateEvalCase(
  raw: unknown
): { case?: EvalCase; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { errors: ['case: expected a JSON object'] };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CASE_KEYS.has(key)) {
      errors.push(`unknown field "${key}"`);
    }
  }

  let id = '';
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) {
    errors.push('id: must match /^[a-z0-9][a-z0-9-]{1,63}$/');
  } else {
    id = raw.id;
  }

  let sourceLang: EvalLang | undefined;
  if (!isOneOf(raw.sourceLang, LANGS)) {
    errors.push(`sourceLang: must be one of ${LANGS.join(', ')}`);
  } else {
    sourceLang = raw.sourceLang;
  }

  let sourceText = '';
  if (typeof raw.sourceText !== 'string' || !raw.sourceText.trim()) {
    errors.push('sourceText: must be a non-empty string');
  } else if (raw.sourceText.length > MAX_SOURCE_TEXT_CHARS) {
    errors.push(`sourceText: exceeds ${MAX_SOURCE_TEXT_CHARS} characters`);
  } else {
    sourceText = raw.sourceText.trim();
  }

  let expectedStatus: ExpectedStatus = 'translated';
  if (raw.expectedStatus !== undefined) {
    if (!isOneOf(raw.expectedStatus, EXPECTED_STATUSES)) {
      errors.push(
        `expectedStatus: must be one of ${EXPECTED_STATUSES.join(', ')}`
      );
    } else {
      expectedStatus = raw.expectedStatus;
    }
  }

  let references: string[] = [];
  if (raw.references === undefined) {
    if (expectedStatus === 'translated') {
      errors.push('references: must be a non-empty array of strings');
    } else {
      references = [];
    }
  } else {
    references =
      validateStringArray(raw.references, 'references', errors, {
        maxLength: MAX_REFERENCE_CHARS,
        maxItems: MAX_REFERENCE_COUNT,
      }) ?? [];
    if (expectedStatus === 'translated' && references.length === 0) {
      errors.push('references: must contain at least one reference translation');
    }
  }

  let partnerLanguage: PartnerLanguage | undefined;
  if (raw.partnerLanguage !== undefined) {
    if (raw.partnerLanguage !== 'en' && raw.partnerLanguage !== 'et') {
      errors.push('partnerLanguage: must be "en" or "et"');
    } else {
      partnerLanguage = raw.partnerLanguage;
    }
  }
  let targetLang: EvalLang | undefined;
  if (raw.targetLang !== undefined) {
    if (!isOneOf(raw.targetLang, LANGS)) {
      errors.push(`targetLang: must be one of ${LANGS.join(', ')}`);
    } else {
      targetLang = raw.targetLang;
    }
  }

  if (sourceLang && !errors.some((e) => e.startsWith('targetLang'))) {
    const effectivePartner: PartnerLanguage =
      partnerLanguage ?? (sourceLang === 'et' ? 'et' : 'en');
    const expectedTarget: EvalLang =
      sourceLang === 'th' ? effectivePartner : 'th';
    if (sourceLang === 'en' && effectivePartner !== 'en') {
      errors.push('partnerLanguage: English source requires partnerLanguage "en"');
    } else if (sourceLang === 'et' && effectivePartner !== 'et') {
      errors.push('partnerLanguage: Estonian source requires partnerLanguage "et"');
    } else if (sourceLang === 'th' && targetLang && targetLang !== effectivePartner) {
      errors.push(
        `targetLang: Thai source with partnerLanguage "${effectivePartner}" requires targetLang "${effectivePartner}"`
      );
    } else if (sourceLang !== 'th' && targetLang && targetLang !== 'th') {
      errors.push(`targetLang: ${sourceLang} source requires targetLang "th"`);
    }
    if (targetLang === undefined) targetLang = expectedTarget;
    partnerLanguage = effectivePartner;
  }

  let tone: ToneRegister = 'couple';
  if (raw.tone !== undefined) {
    if (!isOneOf(raw.tone, TONES)) {
      errors.push(`tone: must be one of ${TONES.join(', ')}`);
    } else {
      tone = raw.tone;
    }
  }

  let speakerGender: SpeakerGender = 'neutral';
  if (raw.speakerGender !== undefined) {
    if (!isOneOf(raw.speakerGender, GENDERS)) {
      errors.push(`speakerGender: must be one of ${GENDERS.join(', ')}`);
    } else {
      speakerGender = raw.speakerGender;
    }
  }
  let enSpeakerGender: SpeakerGender =
    sourceLang === 'th' ? 'neutral' : speakerGender;
  if (raw.enSpeakerGender !== undefined) {
    if (!isOneOf(raw.enSpeakerGender, GENDERS)) {
      errors.push(`enSpeakerGender: must be one of ${GENDERS.join(', ')}`);
    } else {
      enSpeakerGender = raw.enSpeakerGender;
    }
  }
  let thSpeakerGender: SpeakerGender =
    sourceLang === 'th' ? speakerGender : 'neutral';
  if (raw.thSpeakerGender !== undefined) {
    if (!isOneOf(raw.thSpeakerGender, GENDERS)) {
      errors.push(`thSpeakerGender: must be one of ${GENDERS.join(', ')}`);
    } else {
      thSpeakerGender = raw.thSpeakerGender;
    }
  }

  const validateOptionalName = (field: string): string => {
    const value = raw[field];
    if (value === undefined) return '';
    if (typeof value !== 'string') {
      errors.push(`${field}: must be a string`);
      return '';
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_SPEAKER_NAME_CHARS) {
      errors.push(`${field}: exceeds ${MAX_SPEAKER_NAME_CHARS} characters`);
      return '';
    }
    return trimmed;
  };
  const enSpeakerName = validateOptionalName('enSpeakerName');
  const thSpeakerName = validateOptionalName('thSpeakerName');

  let tags: string[] = [];
  if (raw.tags !== undefined) {
    tags =
      validateStringArray(raw.tags, 'tags', errors, {
        maxLength: MAX_TAG_CHARS,
        maxItems: MAX_TAG_COUNT,
      }) ?? [];
  }
  const requiredTerms =
    raw.requiredTerms !== undefined
      ? validateStringArray(raw.requiredTerms, 'requiredTerms', errors, {
          maxLength: MAX_TERM_CHARS,
          maxItems: MAX_TERM_COUNT,
        }) ?? []
      : [];
  const forbiddenTerms =
    raw.forbiddenTerms !== undefined
      ? validateStringArray(raw.forbiddenTerms, 'forbiddenTerms', errors, {
          maxLength: MAX_TERM_CHARS,
          maxItems: MAX_TERM_COUNT,
        }) ?? []
      : [];

  const context =
    raw.context !== undefined ? validateContext(raw.context, errors) : [];
  const speakerMemory =
    raw.speakerMemory !== undefined
      ? validateSpeakerMemory(raw.speakerMemory, errors)
      : undefined;
  const partnerProfile =
    raw.partnerProfile !== undefined
      ? validatePartnerProfile(raw.partnerProfile, errors)
      : undefined;

  let sessionGlossary: string | undefined;
  if (raw.sessionGlossary !== undefined) {
    if (typeof raw.sessionGlossary !== 'string') {
      errors.push('sessionGlossary: must be a string');
    } else if (raw.sessionGlossary.length > MAX_SESSION_GLOSSARY_CHARS) {
      errors.push(
        `sessionGlossary: exceeds ${MAX_SESSION_GLOSSARY_CHARS} characters`
      );
    } else {
      sessionGlossary = raw.sessionGlossary;
    }
  }

  let scenePreset: LiveScenePreset | undefined;
  if (raw.scenePreset !== undefined) {
    if (!isOneOf(raw.scenePreset, SCENE_PRESETS)) {
      errors.push(
        `scenePreset: must be one of ${SCENE_PRESETS.join(', ')}`
      );
    } else {
      scenePreset = raw.scenePreset;
    }
  }

  let audio: string | undefined;
  if (raw.audio !== undefined) {
    if (
      typeof raw.audio !== 'string' ||
      !AUDIO_RELATIVE_RE.test(raw.audio) ||
      raw.audio.includes('..') ||
      raw.audio.startsWith('/')
    ) {
      errors.push(
        'audio: must be a relative .wav path without ".." (e.g. "audio/th-001.wav")'
      );
    } else {
      audio = raw.audio;
    }
  }

  let notes: string | undefined;
  if (raw.notes !== undefined) {
    if (typeof raw.notes !== 'string') {
      errors.push('notes: must be a string');
    } else {
      notes = raw.notes;
    }
  }

  if (errors.length > 0) return { errors };

  const validated: EvalCase = {
    id,
    sourceLang: sourceLang!,
    sourceText,
    references,
    targetLang: targetLang!,
    partnerLanguage: partnerLanguage!,
    requiredTerms,
    forbiddenTerms,
    expectedStatus,
    tone,
    speakerGender,
    enSpeakerGender,
    thSpeakerGender,
    enSpeakerName,
    thSpeakerName,
    tags,
    context: context ?? [],
    ...(speakerMemory ? { speakerMemory } : {}),
    ...(partnerProfile ? { partnerProfile } : {}),
    ...(sessionGlossary !== undefined ? { sessionGlossary } : {}),
    ...(scenePreset ? { scenePreset } : {}),
    ...(audio ? { audio } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
  return { case: validated, errors: [] };
}

/** Fills runtime defaults + derived fields on a validated case. */
export function resolveEvalCase(raw: EvalCase): ResolvedEvalCase {
  const sourceLang = raw.sourceLang;
  const partnerLanguage: PartnerLanguage =
    raw.partnerLanguage ?? (sourceLang === 'et' || raw.targetLang === 'et' ? 'et' : 'en');
  const targetLang: EvalLang =
    raw.targetLang ?? (sourceLang === 'th' ? partnerLanguage : 'th');
  const tone: ToneRegister = raw.tone ?? 'couple';
  const speakerGender: SpeakerGender = raw.speakerGender ?? 'neutral';
  const enSpeakerGender: SpeakerGender =
    raw.enSpeakerGender ?? (sourceLang === 'th' ? 'neutral' : speakerGender);
  const thSpeakerGender: SpeakerGender =
    raw.thSpeakerGender ?? (sourceLang === 'th' ? speakerGender : 'neutral');
  return {
    ...raw,
    targetLang,
    partnerLanguage,
    tone,
    speakerGender,
    enSpeakerGender,
    thSpeakerGender,
    enSpeakerName: raw.enSpeakerName ?? '',
    thSpeakerName: raw.thSpeakerName ?? '',
    tags: raw.tags ?? [],
    references: raw.references,
    context: raw.context ?? [],
    requiredTerms: raw.requiredTerms ?? [],
    forbiddenTerms: raw.forbiddenTerms ?? [],
  };
}

export function loadDataset(dir: string): DatasetLoadResult {
  const casesDir = path.join(dir, 'cases');
  const errors: string[] = [];
  if (!fs.existsSync(casesDir) || !fs.statSync(casesDir).isDirectory()) {
    return {
      cases: [],
      errors: [`cases directory not found: ${casesDir}`],
      hash: '',
      files: [],
    };
  }
  const files = fs
    .readdirSync(casesDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  if (files.length === 0) {
    errors.push(`no .jsonl case files found in ${casesDir}`);
  }

  const hash = crypto.createHash('sha256');
  const seenIds = new Map<string, string>();
  const cases: ResolvedEvalCase[] = [];

  for (const fileName of files) {
    const fullPath = path.join(casesDir, fileName);
    const content = fs.readFileSync(fullPath, 'utf8');
    hash.update(`\0file:${fileName}\0`);
    hash.update(content);
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const lineNo = idx + 1;
      const trimmed = line.trim();
      if (!trimmed) return;
      const location = `cases/${fileName}:${lineNo}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        errors.push(
          `${location}: invalid JSON (${
            err instanceof Error ? err.message : String(err)
          })`
        );
        return;
      }
      const { case: validated, errors: fieldErrors } =
        validateEvalCase(parsed);
      if (!validated) {
        for (const fieldError of fieldErrors) {
          errors.push(`${location}: ${fieldError}`);
        }
        return;
      }
      const existing = seenIds.get(validated.id);
      if (existing) {
        errors.push(
          `${location}: duplicate case id "${validated.id}" (already defined at ${existing})`
        );
        return;
      }
      seenIds.set(validated.id, location);
      cases.push(resolveEvalCase(validated));
    });
  }

  return {
    cases,
    errors,
    hash: hash.digest('hex'),
    files,
  };
}

export function describeCaseDirection(evalCase: ResolvedEvalCase): string {
  return directionFor(evalCase.sourceLang, evalCase.targetLang);
}

export function languagePairLabel(
  sourceLang: LanguageCode,
  targetLang: LanguageCode
): string {
  return [sourceLang, targetLang].sort().join('-');
}

export function rawCaseToResolvedForTests(raw: EvalCase): ResolvedEvalCase {
  return resolveEvalCase(raw);
}
