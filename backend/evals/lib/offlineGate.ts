import { Type } from '@google/genai';
import {
  languagePairLabel,
  loadDataset,
  resolveEvalCase,
  validateEvalCase,
  type DatasetLoadResult,
} from './dataset.ts';
import {
  containsNormalizedTerm,
  normalizeExact,
  normalizeMatchText,
} from './normalize.ts';
import {
  computeChrF,
  detectThaiGenderParticleMismatch,
  isRequiredScriptOk,
  scoreDeterministic,
} from './scorers.ts';
import type { EvalLang, ResolvedEvalCase } from './types.ts';
import {
  evaluateTranslationGuardrail,
  type EvaluateTranslationGuardrailParams,
  type TranslationGuardrailReason,
} from '../../server/shared/utils/translationGuardrail.ts';
import {
  STRICT_TRANSLATION_RESPONSE_SCHEMA,
  enrichThaiPhonetics,
} from '../../server/translationService.ts';
import { parseTranslationResponse } from '../../server/shared/utils/translationPrompts.ts';
import { safeParseJsonObject } from '../../server/shared/utils/requestResilience.ts';
import {
  listLiveModelIds,
  parseLiveVariant,
  resolveVariantSelection,
} from './adapters/index.ts';
import { parseTextVariant } from './adapters/textAdapters.ts';

const REQUIRED_DATASET_FILES = ['en-th.jsonl', 'et-th.jsonl', 'personal.jsonl'] as const;
const SUPPORTED_PAIRS = ['en-th', 'et-th'] as const;
const REQUIRED_DIRECTIONS = [
  'en-to-th',
  'th-to-en',
  'et-to-th',
  'th-to-et',
] as const;
const ALLOWED_STATUSES = new Set([
  'translated',
  'noop_noise',
  'noop_same_language',
]);
const DEFAULT_ERROR_CAP = 20;

export interface OfflineEvalGateCheck {
  name: string;
  ok: boolean;
  errors: string[];
  summary?: string;
}

export interface OfflineEvalGateResult {
  ok: boolean;
  datasetDir: string;
  datasetHash: string;
  files: string[];
  caseCount: number;
  referenceCount: number;
  pairCounts: Record<string, number>;
  checks: OfflineEvalGateCheck[];
  errors: string[];
}

export interface OfflineEvalGateOverrides {
  loadDataset?: typeof loadDataset;
  scoreDeterministic?: typeof scoreDeterministic;
  evaluateTranslationGuardrail?: typeof evaluateTranslationGuardrail;
}

interface GuardrailFixture {
  id: string;
  sourceText: string;
  outputText: string;
  targetLang: EvalLang;
  expectedReason: TranslationGuardrailReason;
}

const SAFE_GUARDRAIL_FIXTURES: ReadonlyArray<{
  id: string;
  sourceText: string;
  outputText: string;
  targetLang: EvalLang;
}> = [
  { id: 'en-th-hi', sourceText: 'Hi', outputText: 'สวัสดีครับ', targetLang: 'th' },
  {
    id: 'en-th-thanks',
    sourceText: 'Thank you so much',
    outputText: 'ขอบคุณมากเลยนะครับ',
    targetLang: 'th',
  },
  {
    id: 'en-th-pharmacy',
    sourceText: 'Where is the nearest pharmacy?',
    outputText: 'ร้านขายยาที่ใกล้ที่สุดอยู่ที่ไหน',
    targetLang: 'th',
  },
  { id: 'th-en-hello', sourceText: 'สวัสดีครับ', outputText: 'Hello.', targetLang: 'en' },
  {
    id: 'th-en-thanks',
    sourceText: 'ขอบคุณมากนะคะ',
    outputText: 'Thank you so much.',
    targetLang: 'en',
  },
  {
    id: 'et-th-greeting',
    sourceText: 'Tere, kuidas sul läheb?',
    outputText: 'สวัสดี เป็นยังไงบ้าง',
    targetLang: 'th',
  },
  {
    id: 'et-th-affection',
    sourceText: 'Ma armastan sind väga.',
    outputText: 'รักเธอมากนะ',
    targetLang: 'th',
  },
  { id: 'th-et-hello', sourceText: 'สวัสดีครับ', outputText: 'Tere!', targetLang: 'et' },
  {
    id: 'th-et-meaning-question',
    sourceText: 'หมายความว่าอะไร',
    outputText: 'Mida see tähendab?',
    targetLang: 'et',
  },
  {
    id: 'th-et-language-question',
    sourceText: 'คุณพูดภาษาเอสโตเนียได้ไหม',
    outputText: 'Kas sa räägid eesti keeles?',
    targetLang: 'et',
  },
  {
    id: 'en-th-language-question',
    sourceText: 'What is the nuance of kreng jai?',
    outputText: 'ความหมายแฝงของเกรงใจคืออะไร',
    targetLang: 'th',
  },
];

const GUARDRAIL_REJECTION_FIXTURES: readonly GuardrailFixture[] = [
  {
    id: 'empty-output',
    sourceText: 'Hello',
    outputText: '   ',
    targetLang: 'th',
    expectedReason: 'empty_output',
  },
  {
    id: 'short-source-expansion',
    sourceText: 'Hello',
    outputText:
      'สวัสดีครับวันนี้อากาศดีมากเลยนะเราไปเที่ยวกันไหมแล้วจะกลับมาตอนเย็นพร้อมกันเลยนะครับทุกคน',
    targetLang: 'th',
    expectedReason: 'length_ratio',
  },
  {
    id: 'script-contamination',
    sourceText: 'Hello, how are you doing today?',
    outputText: 'Hello, how are you doing today? สวัสดีครับ',
    targetLang: 'en',
    expectedReason: 'script_purity',
  },
  {
    id: 'meta-commentary',
    sourceText:
      'Thank you so much for taking the time to come all the way across town to help me and my family with everything we needed today.',
    outputText: 'ขอบคุณมากนะที่สละเวลามาช่วยฉันและครอบครัวในวันนี้ หมายเหตุ',
    targetLang: 'th',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'meta-commentary-et',
    sourceText: 'สวัสดีครับ',
    outputText: 'Tõlge: Tere hommikust!',
    targetLang: 'et',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'meta-commentary-et-gloss',
    sourceText: 'Hello',
    outputText: 'See sõna tähendab tervitust.',
    targetLang: 'et',
    expectedReason: 'meta_commentary',
  },
  {
    id: 'parenthetical-gloss',
    sourceText:
      'Please remember to bring your passport and your hotel reservation to the airport tomorrow morning',
    outputText: 'ไปสนามบินนะ (ใช้กับผู้ชาย)',
    targetLang: 'th',
    expectedReason: 'parenthetical_gloss',
  },
  {
    id: 'repetition-loop',
    sourceText:
      'Please take your time and explain the whole situation to me clearly from the beginning',
    outputText: 'สวัสดีสวัสดีสวัสดีสวัสดีสวัสดี',
    targetLang: 'th',
    expectedReason: 'repetition_loop',
  },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pushCapped(
  errors: string[],
  message: string,
  cap = DEFAULT_ERROR_CAP
): void {
  if (errors.length < cap) {
    errors.push(message);
    return;
  }
  if (errors.length === cap) {
    errors.push('... additional errors suppressed');
  }
}

function sortedCounts(counts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) {
    out[key] = counts[key] ?? 0;
  }
  return out;
}

function buildDatasetCheck(
  datasetDir: string,
  loaded: DatasetLoadResult,
  loadFn: typeof loadDataset
): {
  check: OfflineEvalGateCheck;
  pairCounts: Record<string, number>;
  referenceCount: number;
} {
  const errors: string[] = [];
  for (const error of loaded.errors) {
    pushCapped(errors, `dataset load: ${error}`);
  }
  for (const file of REQUIRED_DATASET_FILES) {
    if (!loaded.files.includes(file)) {
      errors.push(`missing required dataset file cases/${file}`);
    }
  }
  if (!/^[0-9a-f]{64}$/.test(loaded.hash)) {
    errors.push('dataset hash is not a 64-character SHA-256 hex digest');
  }
  try {
    const reloaded = loadFn(datasetDir);
    if (reloaded.hash !== loaded.hash) {
      errors.push('dataset hash is not deterministic across reloads');
    }
    if (reloaded.cases.length !== loaded.cases.length) {
      errors.push('dataset case count changed across reloads');
    }
  } catch (error) {
    errors.push(`dataset reload failed: ${errorMessage(error)}`);
  }

  const seenIds = new Map<string, number>();
  const pairCounts: Record<string, number> = {};
  const directionCounts: Record<string, number> = {};
  const statusCounts: Record<string, number> = {};
  let referenceCount = 0;

  loaded.cases.forEach((evalCase, index) => {
    const duplicateAt = seenIds.get(evalCase.id);
    if (duplicateAt !== undefined) {
      errors.push(
        `duplicate case id "${evalCase.id}" at index ${index} (first at index ${duplicateAt})`
      );
    } else {
      seenIds.set(evalCase.id, index);
    }

    const pair = languagePairLabel(evalCase.sourceLang, evalCase.targetLang);
    pairCounts[pair] = (pairCounts[pair] ?? 0) + 1;
    if (!SUPPORTED_PAIRS.includes(pair as (typeof SUPPORTED_PAIRS)[number])) {
      errors.push(`case ${evalCase.id}: unsupported language pair ${pair}`);
    }
    const direction = `${evalCase.sourceLang}-to-${evalCase.targetLang}`;
    directionCounts[direction] = (directionCounts[direction] ?? 0) + 1;

    const status = evalCase.expectedStatus ?? 'translated';
    if (!ALLOWED_STATUSES.has(status)) {
      errors.push(`case ${evalCase.id}: unsupported expectedStatus ${status}`);
    }
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;

    const references = evalCase.references;
    if (!Array.isArray(references)) {
      errors.push(`case ${evalCase.id}: references must be an array`);
      return;
    }
    if (status === 'translated' && references.length === 0) {
      errors.push(`case ${evalCase.id}: translated case has no references`);
    }
    if (references.length > 5) {
      errors.push(`case ${evalCase.id}: references exceed 5 entries`);
    }
    references.forEach((reference, refIndex) => {
      if (typeof reference !== 'string' || !reference.trim()) {
        errors.push(
          `case ${evalCase.id}: reference[${refIndex}] must be a non-empty string`
        );
        return;
      }
      referenceCount += 1;
    });
  });

  if (loaded.cases.length === 0) {
    errors.push('dataset contains no cases');
  }
  for (const pair of SUPPORTED_PAIRS) {
    if ((pairCounts[pair] ?? 0) === 0) {
      errors.push(`dataset pair ${pair}: no cases loaded`);
    }
  }
  for (const direction of REQUIRED_DIRECTIONS) {
    if ((directionCounts[direction] ?? 0) === 0) {
      errors.push(`dataset direction ${direction}: no cases loaded`);
    }
  }
  if ((statusCounts.translated ?? 0) === 0) {
    errors.push('dataset has no translated cases');
  }

  const sortedPairs = sortedCounts(pairCounts);
  const summary = `cases=${loaded.cases.length} references=${referenceCount} files=${loaded.files.join(',')} pairs=${JSON.stringify(sortedPairs)}`;
  return {
    check: {
      name: 'dataset-schema',
      ok: errors.length === 0,
      errors,
      summary,
    },
    pairCounts: sortedPairs,
    referenceCount,
  };
}

function pushGuardrailFalsePositive(
  errors: string[],
  label: string,
  verdict: ReturnType<typeof evaluateTranslationGuardrail>
): void {
  if (verdict.ok) return;
  pushCapped(
    errors,
    `${label} false positive: ${verdict.reason ?? 'unknown'}${
      verdict.detail ? ` (${verdict.detail})` : ''
    }`
  );
}

function buildGuardrailFalsePositiveCheck(
  cases: readonly ResolvedEvalCase[],
  guardrailFn: typeof evaluateTranslationGuardrail
): OfflineEvalGateCheck {
  const errors: string[] = [];
  let checked = 0;
  for (const evalCase of cases) {
    evalCase.references.forEach((reference, index) => {
      checked += 1;
      const verdict = guardrailFn({
        sourceText: evalCase.sourceText,
        outputText: reference,
        targetLang: evalCase.targetLang,
        sourceLang: evalCase.sourceLang,
      });
      pushGuardrailFalsePositive(
        errors,
        `case ${evalCase.id} reference[${index}]`,
        verdict
      );
    });
  }
  for (const fixture of SAFE_GUARDRAIL_FIXTURES) {
    checked += 1;
    const verdict = guardrailFn({
      sourceText: fixture.sourceText,
      outputText: fixture.outputText,
      targetLang: fixture.targetLang,
    });
    pushGuardrailFalsePositive(errors, `safe fixture ${fixture.id}`, verdict);
  }
  return {
    name: 'guardrail-false-positive',
    ok: errors.length === 0,
    errors,
    summary: `checked=${checked}`,
  };
}

function buildGuardrailRejectionCheck(
  guardrailFn: typeof evaluateTranslationGuardrail
): OfflineEvalGateCheck {
  const errors: string[] = [];
  for (const fixture of GUARDRAIL_REJECTION_FIXTURES) {
    const params: EvaluateTranslationGuardrailParams = {
      sourceText: fixture.sourceText,
      outputText: fixture.outputText,
      targetLang: fixture.targetLang,
    };
    const verdict = guardrailFn(params);
    if (verdict.ok) {
      pushCapped(
        errors,
        `fixture ${fixture.id}: expected rejection ${fixture.expectedReason}, got ok`
      );
      continue;
    }
    if (verdict.reason !== fixture.expectedReason) {
      pushCapped(
        errors,
        `fixture ${fixture.id}: expected reason ${fixture.expectedReason}, got ${verdict.reason ?? 'missing'}`
      );
    }
    if (!verdict.detail || !verdict.detail.trim()) {
      pushCapped(errors, `fixture ${fixture.id}: rejection detail is empty`);
    }
  }
  return {
    name: 'guardrail-rejections',
    ok: errors.length === 0,
    errors,
    summary: `checked=${GUARDRAIL_REJECTION_FIXTURES.length}`,
  };
}

function collectReferenceScoreProblems(
  score: ReturnType<typeof scoreDeterministic>
): string[] {
  const problems: string[] = [];
  if (!score.passed) problems.push('passed=false');
  if (!score.guardrail.ok) {
    problems.push(`guardrail=${score.guardrail.reason ?? 'rejected'}`);
  }
  if (!score.statusMatched) problems.push('statusMatched=false');
  if (!score.exactReferenceMatch) problems.push('exactReferenceMatch=false');
  if (score.chrF !== 1) problems.push(`chrF=${score.chrF}`);
  if (!score.scriptOk) problems.push('scriptOk=false');
  if (!score.genderParticle.ok) {
    problems.push(`genderParticle=${score.genderParticle.found.join('|')}`);
  }
  if (!score.metaPhrase.ok) {
    problems.push(`metaPhrase=${score.metaPhrase.hits.join('|')}`);
  }
  if (!score.finnishLeakage.ok) {
    problems.push(`finnishLeakage=${score.finnishLeakage.hits.join('|')}`);
  }
  if (score.requiredTerms.missing.length > 0) {
    problems.push(
      `missing requiredTerms=${score.requiredTerms.missing.join('|')}`
    );
  }
  if (score.glossaryTerms.missing.length > 0) {
    problems.push(
      `missing glossary=${score.glossaryTerms.missing.join('|')}`
    );
  }
  if (score.forbiddenTerms.hits.length > 0) {
    problems.push(`forbidden hits=${score.forbiddenTerms.hits.join('|')}`);
  }
  return problems;
}

function buildReferenceScoringCheck(
  cases: readonly ResolvedEvalCase[],
  scoreFn: typeof scoreDeterministic
): OfflineEvalGateCheck {
  const errors: string[] = [];
  let checked = 0;
  for (const evalCase of cases) {
    evalCase.references.forEach((reference, index) => {
      checked += 1;
      const score = scoreFn({
        evalCase,
        outputText: reference,
        status: 'translated',
      });
      const problems = collectReferenceScoreProblems(score);
      if (problems.length > 0) {
        pushCapped(
          errors,
          `case ${evalCase.id} reference[${index}]: ${problems.join(', ')}`
        );
      }
    });
  }
  return {
    name: 'scorer-references',
    ok: errors.length === 0,
    errors,
    summary: `checked=${checked}`,
  };
}

function buildFixtureCase(
  raw: unknown
): { evalCase?: ResolvedEvalCase; errors: string[] } {
  const validated = validateEvalCase(raw);
  if (!validated.case) return { errors: validated.errors };
  return { evalCase: resolveEvalCase(validated.case), errors: [] };
}

type InvariantExpect = (condition: boolean, message: string) => void;

function createExpect(errors: string[]): InvariantExpect {
  return (condition: boolean, message: string): void => {
    if (!condition) pushCapped(errors, message);
  };
}

function checkNormalizationInvariants(expect: InvariantExpect): void {
  expect(
    normalizeExact('  Hello,   WORLD! ') === 'hello world',
    'normalizeExact must lowercase and fold punctuation/whitespace'
  );
  expect(
    normalizeExact('ราคา ๕๐๐ บาท') === normalizeExact('ราคา 500 บาท'),
    'normalizeExact must normalize Thai digits'
  );
  expect(
    containsNormalizedTerm(
      normalizeMatchText('The total is 500 baht.'),
      normalizeMatchText('500')
    ),
    'containsNormalizedTerm must match boundary-aligned digits'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('The total is 1500 baht.'),
      normalizeMatchText('500')
    ),
    'containsNormalizedTerm must reject partial Latin/digit matches'
  );
  expect(
    containsNormalizedTerm(
      normalizeMatchText('สวัสดีครับวันนี้'),
      normalizeMatchText('สวัสดี')
    ),
    'containsNormalizedTerm must match Thai substrings'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('start now'),
      normalizeMatchText('art')
    ),
    'containsNormalizedTerm must reject mid-word Latin matches'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('Pärnu'),
      normalizeMatchText('rnu')
    ),
    'containsNormalizedTerm must reject Estonian diacritic partial matches (Pärnu/rnu)'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('läheb'),
      normalizeMatchText('heb')
    ),
    'containsNormalizedTerm must reject Estonian diacritic partial matches (läheb/heb)'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('Tõrva'),
      normalizeMatchText('Tõ')
    ),
    'containsNormalizedTerm must reject Estonian diacritic partial matches (Tõrva/Tõ)'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('Möldri'),
      normalizeMatchText('öldri')
    ),
    'containsNormalizedTerm must reject Estonian diacritic partial matches (Möldri/öldri)'
  );
  expect(
    !containsNormalizedTerm(
      normalizeMatchText('Türi'),
      normalizeMatchText('üri')
    ),
    'containsNormalizedTerm must reject Estonian diacritic partial matches (Türi/üri)'
  );
  expect(
    containsNormalizedTerm(
      normalizeMatchText('Homme sõidame Pärnu kaudu Võrru.'),
      normalizeMatchText('Pärnu')
    ),
    'containsNormalizedTerm must match full Estonian diacritic words'
  );
}

function checkChrFInvariants(expect: InvariantExpect): void {
  const identicalChrF = computeChrF('สวัสดีครับ', 'สวัสดีครับ');
  expect(identicalChrF === 1, `computeChrF identical expected 1, got ${identicalChrF}`);
  expect(computeChrF('hello', 'hello') === 1, 'computeChrF ASCII identical expected 1');
  expect(computeChrF('', '') === 1, 'computeChrF empty/empty expected 1');
  expect(computeChrF('hello', '') === 0, 'computeChrF empty reference expected 0');
  const closeChrF = computeChrF('อร่อยมากเลยนะ', 'อร่อยมากนะ');
  const farChrF = computeChrF('รถไฟออกตอนเช้า', 'อร่อยมากนะ');
  expect(
    closeChrF > farChrF && closeChrF > 0 && closeChrF < 1,
    `computeChrF ordering regression: close=${closeChrF} far=${farChrF}`
  );
  expect(
    computeChrF('อร่อยมากเลยนะ', 'อร่อยมากนะ') === closeChrF,
    'computeChrF must be deterministic'
  );
}

function checkScriptInvariants(expect: InvariantExpect): void {
  expect(isRequiredScriptOk('สวัสดี', 'th'), 'Thai script check failed for Thai output');
  expect(!isRequiredScriptOk('hello', 'th'), 'Thai script check accepted Latin output');
  expect(isRequiredScriptOk('hello', 'en'), 'Latin script check failed for EN output');
  expect(isRequiredScriptOk('Tere õhtust', 'et'), 'Latin script check failed for ET output');
  expect(!isRequiredScriptOk('', 'en'), 'empty output must fail script check');
}

function checkTermScorerInvariants(
  scoreFn: typeof scoreDeterministic,
  expect: InvariantExpect,
  errors: string[]
): void {
  const termFixture = buildFixtureCase({
    id: 'gate-en-terms',
    sourceLang: 'en',
    sourceText: 'Send me the location on LINE.',
    references: ['ส่งโลเคชั่นมาใน LINE หน่อยได้ไหม'],
    requiredTerms: ['LINE'],
    forbiddenTerms: ['โทร'],
    speakerGender: 'male',
    partnerProfile: {
      politeParticle: 'none',
      register: 'casual',
      customGlossary: { location: 'โลเคชั่น' },
    },
  });
  if (!termFixture.evalCase) {
    pushCapped(
      errors,
      `invalid scorer fixture gate-en-terms: ${termFixture.errors.join('; ')}`
    );
  } else {
    const evalCase = termFixture.evalCase;
    const good = scoreFn({
      evalCase,
      outputText: 'ส่งโลเคชั่นมาใน LINE หน่อยได้ไหม',
      status: 'translated',
    });
    expect(good.passed, 'clean reference translation must pass deterministic scoring');
    expect(good.guardrail.ok, 'clean reference translation failed guardrail');
    expect(good.statusMatched, 'translated status mismatch on clean output');
    expect(good.exactReferenceMatch, 'exact reference match regression');
    expect(good.chrF === 1, `clean reference chrF expected 1, got ${good.chrF}`);
    expect(
      good.requiredTerms.total === 1 && good.requiredTerms.matchedCount === 1,
      'requiredTerms accounting regression'
    );
    expect(
      good.glossaryTerms.total === 1 && good.glossaryTerms.matchedCount === 1,
      'glossaryTerms accounting regression'
    );
    expect(
      good.forbiddenTerms.hits.length === 0,
      'forbiddenTerms false positive on clean output'
    );
    expect(good.scriptOk, 'scriptOk false on clean Thai output');
    expect(good.genderParticle.ok, 'genderParticle false positive on clean male output');

    const wrongGender = scoreFn({
      evalCase,
      outputText: 'ส่งโลเคชั่นมาใน LINE หน่อยได้ไหมค่ะ',
      status: 'translated',
    });
    expect(
      !wrongGender.genderParticle.ok,
      'male speaker with ค่ะ ending must fail genderParticle'
    );
    expect(
      wrongGender.genderParticle.found.includes('ค่ะ'),
      'genderParticle did not report ค่ะ'
    );
    expect(!wrongGender.passed, 'gender particle mismatch must fail scoring');
    expect(wrongGender.guardrail.ok, 'gender particle mismatch should not trip guardrail');
    expect(
      detectThaiGenderParticleMismatch('คะแนนเท่าไหร่', 'male').length === 0,
      'คะแนน must not be a gender particle false positive'
    );
    expect(
      detectThaiGenderParticleMismatch('ขอบคุณค่ะ', 'male').join('|') === 'ค่ะ',
      'detectThaiGenderParticleMismatch male did not detect ค่ะ'
    );
    expect(
      detectThaiGenderParticleMismatch('ขอบคุณครับ', 'female').join('|') === 'ครับ',
      'detectThaiGenderParticleMismatch female did not detect ครับ'
    );

    const missing = scoreFn({
      evalCase,
      outputText: 'ส่งข้อความมาหน่อยนะ',
      status: 'translated',
    });
    expect(!missing.passed, 'missing required/glossary terms must fail scoring');
    expect(
      missing.requiredTerms.missing.includes('LINE'),
      'missing requiredTerms did not report LINE'
    );
    expect(
      missing.glossaryTerms.missing.includes('โลเคชั่น'),
      'missing glossary did not report โลเคชั่น'
    );

    const forbidden = scoreFn({
      evalCase,
      outputText: 'ส่งโลเคชั่นมาใน LINE หรือโทรหาหน่อยนะ',
      status: 'translated',
    });
    expect(!forbidden.passed, 'forbidden term hit must fail scoring');
    expect(
      forbidden.forbiddenTerms.hits.includes('โทร'),
      'forbiddenTerms did not report โทร'
    );

    const wrongScript = scoreFn({
      evalCase,
      outputText: 'Send me the location on LINE please.',
      status: 'translated',
    });
    expect(!wrongScript.passed, 'wrong target script must fail scoring');
    expect(!wrongScript.scriptOk, 'wrong target script did not set scriptOk=false');
  }
}

function checkFemaleParticleInvariants(
  scoreFn: typeof scoreDeterministic,
  expect: InvariantExpect,
  errors: string[]
): void {
  const femaleFixture = buildFixtureCase({
    id: 'gate-female-particle',
    sourceLang: 'en',
    sourceText: 'Thank you.',
    references: ['ขอบคุณค่ะ'],
    tone: 'polite',
    speakerGender: 'female',
    forbiddenTerms: ['ครับ'],
  });
  if (!femaleFixture.evalCase) {
    pushCapped(
      errors,
      `invalid scorer fixture gate-female-particle: ${femaleFixture.errors.join('; ')}`
    );
  } else {
    const cleanFemale = scoreFn({
      evalCase: femaleFixture.evalCase,
      outputText: 'ขอบคุณค่ะ',
      status: 'translated',
    });
    expect(cleanFemale.passed, 'clean female reference must pass deterministic scoring');
    expect(
      cleanFemale.genderParticle.ok,
      'genderParticle false positive on clean female output'
    );
    const wrongFemale = scoreFn({
      evalCase: femaleFixture.evalCase,
      outputText: 'ขอบคุณครับ',
      status: 'translated',
    });
    expect(
      !wrongFemale.genderParticle.ok,
      'female speaker with ครับ ending must fail genderParticle'
    );
    expect(
      wrongFemale.forbiddenTerms.hits.includes('ครับ'),
      'female fixture did not report forbidden ครับ'
    );
    expect(!wrongFemale.passed, 'female wrong particle must fail scoring');
  }
}

function checkNoiseFixtureInvariants(
  scoreFn: typeof scoreDeterministic,
  expect: InvariantExpect,
  errors: string[]
): void {
  const noiseFixture = buildFixtureCase({
    id: 'gate-noise',
    sourceLang: 'en',
    sourceText: 'اثاث',
    references: [],
    expectedStatus: 'noop_noise',
  });
  if (!noiseFixture.evalCase) {
    pushCapped(
      errors,
      `invalid scorer fixture gate-noise: ${noiseFixture.errors.join('; ')}`
    );
  } else {
    const silent = scoreFn({
      evalCase: noiseFixture.evalCase,
      outputText: '',
      status: 'noop_noise',
    });
    expect(silent.guardrail.ok, 'noop_noise empty output failed guardrail');
    expect(silent.statusMatched, 'noop_noise status mismatch');
    expect(silent.passed, 'noop_noise empty output must pass');

    const spurious = scoreFn({
      evalCase: noiseFixture.evalCase,
      outputText: 'สวัสดี',
      status: 'translated',
    });
    expect(!spurious.statusMatched, 'spurious output matched noop_noise status');
    expect(!spurious.passed, 'spurious output passed noop_noise case');
  }
}

function checkEstonianFixtureInvariants(
  scoreFn: typeof scoreDeterministic,
  expect: InvariantExpect,
  errors: string[]
): void {
  const etFixture = buildFixtureCase({
    id: 'gate-th-et',
    sourceLang: 'th',
    sourceText: 'สวัสดีครับ',
    partnerLanguage: 'et',
    references: ['Tere!'],
  });
  if (!etFixture.evalCase) {
    pushCapped(
      errors,
      `invalid scorer fixture gate-th-et: ${etFixture.errors.join('; ')}`
    );
  } else if (etFixture.evalCase.targetLang !== 'et') {
    pushCapped(errors, 'gate-th-et did not resolve targetLang to et');
  } else {
    const score = scoreFn({
      evalCase: etFixture.evalCase,
      outputText: 'Tere!',
      status: 'translated',
    });
    expect(score.guardrail.ok, 'Estonian reference failed guardrail');
    expect(score.passed, 'Estonian reference failed deterministic scoring');
    expect(score.chrF === 1, `Estonian reference chrF expected 1, got ${score.chrF}`);
    expect(score.metaPhrase.ok, 'Estonian reference metaPhrase false positive');
    const metaScore = scoreFn({
      evalCase: etFixture.evalCase,
      outputText: 'Tõlge: Tere!',
      status: 'translated',
    });
    expect(!metaScore.metaPhrase.ok, 'Estonian meta phrase was not detected');
    expect(
      metaScore.metaPhrase.hits.includes('tõlge:'),
      'Estonian metaPhrase did not report tõlge:'
    );
    expect(!metaScore.passed, 'Estonian meta phrase output must fail scoring');

    for (const ordinary of [
      'Mida see tähendab?',
      'See tähendab, et homme sajab vihma.',
      'Kas sa räägid eesti keeles?',
    ]) {
      const ordinaryScore = scoreFn({
        evalCase: etFixture.evalCase,
        outputText: ordinary,
        status: 'translated',
      });
      expect(
        ordinaryScore.guardrail.ok,
        `ordinary Estonian false positive: ${ordinary}`
      );
      expect(
        ordinaryScore.metaPhrase.ok,
        `ordinary Estonian metaPhrase false positive: ${ordinary}`
      );
    }

    const finnishScore = scoreFn({
      evalCase: etFixture.evalCase,
      outputText: 'Minä en ole täällä.',
      status: 'translated',
    });
    expect(
      !finnishScore.finnishLeakage.ok,
      'Finnish leakage was not detected in Estonian output'
    );
    expect(
      finnishScore.finnishLeakage.hits.includes('minä') &&
        finnishScore.finnishLeakage.hits.includes('en ole'),
      `Finnish leakage hits regression: ${finnishScore.finnishLeakage.hits.join('|')}`
    );
    expect(!finnishScore.passed, 'Finnish leakage output must fail scoring');
    expect(
      score.finnishLeakage.ok,
      'clean Estonian reference flag Finnish leakage false positive'
    );
  }
}

function buildScorerInvariantCheck(
  scoreFn: typeof scoreDeterministic
): OfflineEvalGateCheck {
  const errors: string[] = [];
  const expect = createExpect(errors);
  checkNormalizationInvariants(expect);
  checkChrFInvariants(expect);
  checkScriptInvariants(expect);
  checkTermScorerInvariants(scoreFn, expect, errors);
  checkFemaleParticleInvariants(scoreFn, expect, errors);
  checkNoiseFixtureInvariants(scoreFn, expect, errors);
  checkEstonianFixtureInvariants(scoreFn, expect, errors);
  return {
    name: 'scorer-invariants',
    ok: errors.length === 0,
    errors,
  };
}

function buildPhoneticCheck(): OfflineEvalGateCheck {
  const errors: string[] = [];
  const expect = createExpect(errors);

  expect(
    typeof enrichThaiPhonetics === 'function',
    'enrichThaiPhonetics export missing'
  );

  const schema = STRICT_TRANSLATION_RESPONSE_SCHEMA as {
    properties?: Record<string, { type?: unknown }>;
    required?: readonly string[];
  };
  expect(
    schema.properties?.phonetic?.type === Type.STRING,
    'STRICT_TRANSLATION_RESPONSE_SCHEMA.phonetic must be a string field'
  );
  expect(
    Boolean(schema.properties?.alternatives),
    'STRICT_TRANSLATION_RESPONSE_SCHEMA.alternatives is missing'
  );
  for (const field of ['status', 'source_lang', 'target_lang', 'translation']) {
    expect(
      Array.isArray(schema.required) && schema.required.includes(field),
      `STRICT_TRANSLATION_RESPONSE_SCHEMA.required missing ${field}`
    );
  }

  try {
    const parsed = parseTranslationResponse(
      '```json\n{"translation":"  คิดถึงนะ  ","phonetic":"  kít-těung ná  ","alternatives":["first","","second","third","fourth"]}\n```'
    );
    expect(parsed.translation === 'คิดถึงนะ', 'parseTranslationResponse translation trim regression');
    expect(parsed.phonetic === 'kít-těung ná', 'parseTranslationResponse phonetic trim regression');
    expect(
      parsed.alternatives.join(',') === 'first,second,third',
      'parseTranslationResponse alternatives filtering regression'
    );
    const plain = parseTranslationResponse(
      '{"translation":"สวัสดี","phonetic":"sà-wàt-dee"}'
    );
    expect(plain.phonetic === 'sà-wàt-dee', 'parseTranslationResponse plain phonetic regression');
  } catch (error) {
    pushCapped(errors, `parseTranslationResponse threw: ${errorMessage(error)}`);
  }

  let missingTranslationThrew = false;
  try {
    parseTranslationResponse('{"phonetic":"abc"}');
  } catch {
    missingTranslationThrew = true;
  }
  expect(missingTranslationThrew, 'parseTranslationResponse accepted missing translation');

  let emptyResponseThrew = false;
  try {
    parseTranslationResponse('   ');
  } catch {
    emptyResponseThrew = true;
  }
  expect(emptyResponseThrew, 'parseTranslationResponse accepted empty response');

  const fencedPhonetic = safeParseJsonObject<{ phonetic?: string }>(
    '```json\n{"phonetic":"kít-těung jang loei ná"}\n```'
  );
  expect(
    fencedPhonetic.phonetic === 'kít-těung jang loei ná',
    'safeParseJsonObject phonetic frame parsing regression'
  );
  const invalidPhonetic = safeParseJsonObject<{ phonetic?: string }>('not json');
  expect(
    invalidPhonetic.phonetic === undefined,
    'safeParseJsonObject must return fallback for invalid JSON'
  );

  return {
    name: 'phonetic-contract',
    ok: errors.length === 0,
    errors,
  };
}

function buildAdapterRegistryCheck(): OfflineEvalGateCheck {
  const errors: string[] = [];
  const expect = createExpect(errors);

  const textDefault = resolveVariantSelection('text', ['default']);
  expect(
    textDefault.errors.length === 0,
    `text default variant selection errors: ${textDefault.errors.join('; ')}`
  );
  const textIds = textDefault.variants.map((variant) => variant.info.id);
  for (const expectedId of [
    'polish:gemini-3.5-flash-lite',
    'native:gemini-3.5-flash-lite',
    'llm-tts:gemini-4-helium',
  ]) {
    expect(
      textIds.includes(expectedId),
      `text default selection missing ${expectedId}`
    );
  }
  const nativeVariant = parseTextVariant('native');
  expect(
    nativeVariant.variant?.apiModelId === 'gemini-3.5-flash-lite',
    'parseTextVariant(native) model drift'
  );

  const liveDefault = resolveVariantSelection('live', ['default']);
  expect(
    liveDefault.errors.length === 0 &&
      liveDefault.variants.length === 1 &&
      liveDefault.variants[0]?.info.id === 'soniox_gemini_polish',
    'live default variant selection regression'
  );
  const apple = parseLiveVariant('apple_offline');
  expect(
    !apple.variant && /on-device/.test(apple.error ?? ''),
    'apple_offline must remain rejected as on-device-only'
  );
  const unknownLive = parseLiveVariant('not-a-real-model');
  expect(
    !unknownLive.variant && /unknown live model/.test(unknownLive.error ?? ''),
    'unknown live model must be rejected'
  );
  const liveIds = listLiveModelIds();
  for (const expectedId of [
    'soniox_gemini_polish',
    'gemini_live_translate',
    'gemini-4-helium',
  ] as const) {
    expect(
      liveIds.includes(expectedId),
      `adapter live model registry missing ${expectedId}`
    );
  }

  return {
    name: 'adapter-registry',
    ok: errors.length === 0,
    errors,
    summary: `text_default=${textIds.length} live_default=${liveDefault.variants.length}`,
  };
}

function flattenCheckErrors(checks: readonly OfflineEvalGateCheck[]): string[] {
  return checks.flatMap((check) =>
    check.errors.map((message) => `[${check.name}] ${message}`)
  );
}

/**
 * Deterministic offline regression gate: no network, API keys, or live models.
 * Fails fast on dataset/schema drift; otherwise runs guardrail false-positive
 * and rejection checks, reference/scorer invariants, phonetic parser/schema
 * contracts, and adapter registry invariants.
 */
export function runOfflineEvalGate(
  datasetDir: string,
  overrides: OfflineEvalGateOverrides = {}
): OfflineEvalGateResult {
  const loadFn = overrides.loadDataset ?? loadDataset;
  const scoreFn = overrides.scoreDeterministic ?? scoreDeterministic;
  const guardrailFn =
    overrides.evaluateTranslationGuardrail ?? evaluateTranslationGuardrail;

  let loaded: DatasetLoadResult;
  try {
    loaded = loadFn(datasetDir);
  } catch (error) {
    const checks: OfflineEvalGateCheck[] = [
      {
        name: 'dataset-schema',
        ok: false,
        errors: [`dataset load threw: ${errorMessage(error)}`],
      },
    ];
    const errors = flattenCheckErrors(checks);
    return {
      ok: false,
      datasetDir,
      datasetHash: '',
      files: [],
      caseCount: 0,
      referenceCount: 0,
      pairCounts: {},
      checks,
      errors,
    };
  }

  const datasetResult = buildDatasetCheck(datasetDir, loaded, loadFn);
  const checks: OfflineEvalGateCheck[] = [datasetResult.check];
  if (datasetResult.check.ok) {
    checks.push(buildGuardrailFalsePositiveCheck(loaded.cases, guardrailFn));
    checks.push(buildGuardrailRejectionCheck(guardrailFn));
    checks.push(buildReferenceScoringCheck(loaded.cases, scoreFn));
    checks.push(buildScorerInvariantCheck(scoreFn));
    checks.push(buildPhoneticCheck());
    checks.push(buildAdapterRegistryCheck());
  }
  const errors = flattenCheckErrors(checks);
  return {
    ok: errors.length === 0,
    datasetDir,
    datasetHash: loaded.hash,
    files: [...loaded.files],
    caseCount: loaded.cases.length,
    referenceCount: datasetResult.referenceCount,
    pairCounts: datasetResult.pairCounts,
    checks,
    errors,
  };
}

export function formatOfflineEvalGateResult(
  result: OfflineEvalGateResult
): string {
  const lines: string[] = [];
  lines.push(
    result.ok
      ? `Offline eval gate PASS: ${result.datasetDir}`
      : `Offline eval gate FAILED: ${result.datasetDir}`
  );
  lines.push(`Dataset hash: ${result.datasetHash}`);
  lines.push(`Files: ${result.files.join(', ')}`);
  lines.push(`Cases: ${result.caseCount}`);
  lines.push(`References: ${result.referenceCount}`);
  lines.push(`Language pairs: ${JSON.stringify(result.pairCounts)}`);
  for (const check of result.checks) {
    lines.push(
      `Check ${check.name}: ${check.ok ? 'PASS' : 'FAIL'}${
        check.summary ? ` (${check.summary})` : ''
      }`
    );
  }
  if (result.errors.length > 0) {
    lines.push('Errors:');
    for (const error of result.errors) {
      lines.push(`  - ${error}`);
    }
  }
  return lines.join('\n');
}
