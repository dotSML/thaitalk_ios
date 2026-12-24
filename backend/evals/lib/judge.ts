import { ThinkingLevel, Type } from '@google/genai';
import type { ResolvedEvalCase, JudgeScoreResult } from './types.ts';
import { withAbortableTimeout } from '../../server/shared/utils/requestResilience.ts';
import { getGeminiClient } from '../../server/geminiClient.ts';
import {
  openAnthropicTextStream,
  type OpenAnthropicTextStreamParams,
} from '../../server/anthropicClient.ts';

export const JUDGE_PROMPT_VERSION = 'v1';

const DEFAULT_JUDGE_TIMEOUT_MS = 25_000;
const JUDGE_MAX_OUTPUT_TOKENS = 1024;
const JUDGE_MAX_RESPONSE_CHARS = 32_000;

export type JudgeProvider = 'gemini' | 'anthropic';

export interface JudgeDeps {
  aiClient?: {
    models: {
      generateContent: (req: unknown) => Promise<{ text?: string }>;
    };
  };
  anthropicStreamOpener?: (
    params: OpenAnthropicTextStreamParams
  ) => Promise<AsyncIterable<string>>;
}

export const JUDGE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    accuracy: { type: Type.NUMBER },
    naturalness: { type: Type.NUMBER },
    toneFit: { type: Type.NUMBER },
    meaningPreserved: { type: Type.BOOLEAN },
    criticalError: { type: Type.BOOLEAN },
    issues: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    rationale: { type: Type.STRING },
  },
  required: [
    'accuracy',
    'naturalness',
    'toneFit',
    'meaningPreserved',
    'criticalError',
    'issues',
    'rationale',
  ],
} as const;

const JUDGE_SYSTEM_INSTRUCTION = `You are a strict bilingual translation evaluator for a personal Thai-English/Estonian live interpreter app.
You judge a CANDIDATE translation of a SOURCE utterance between Thai and the partner language (English or Estonian).
References are the user's preferred translations; they are guidance, not the only acceptable wording — natural alternative translations with the same meaning, tone, and named entities are valid.
Score each dimension from 1 (bad) to 5 (excellent):
- accuracy: semantic fidelity to the source (no added, omitted, or changed meaning)
- naturalness: idiomatic, natural spoken target-language phrasing (not stiff/literal/unnatural)
- toneFit: matches the requested register (couple / casual / polite), speaker gender, polite particles, glossary, and context
Set meaningPreserved=false if the candidate changes the core meaning.
Set criticalError=true if the candidate changes meaning, flips negation, alters a number/date/name/place/glossary entity, adds substantive content, or translates into the wrong language.
List concrete problems in issues (empty array if none) and briefly justify scores in rationale.
Respond with ONLY a JSON object matching the required schema.`;

function formatContext(evalCase: ResolvedEvalCase): string {
  if (evalCase.context.length === 0) return '(none)';
  return evalCase.context
    .map(
      (turn, idx) =>
        `${idx + 1}. [${turn.speaker}] "${turn.originalText}" -> "${turn.translatedText}"`
    )
    .join('\n');
}

function formatProfile(evalCase: ResolvedEvalCase): string {
  const lines: string[] = [];
  const profile = evalCase.partnerProfile;
  if (profile) {
    lines.push(`politeParticle=${profile.politeParticle}`);
    lines.push(`register=${profile.register}`);
    const glossary = Object.entries(profile.customGlossary);
    if (glossary.length > 0) {
      lines.push(
        `customGlossary=${glossary
          .map(([key, value]) => `"${key}" => "${value}"`)
          .join('; ')}`
      );
    }
  }
  if (evalCase.sessionGlossary?.trim()) {
    lines.push(`sessionGlossary=${evalCase.sessionGlossary.trim()}`);
  }
  if (evalCase.speakerMemory) {
    const vocab = evalCase.speakerMemory.vocabulary;
    if (vocab.length > 0) {
      lines.push(`vocabulary=${vocab.join(', ')}`);
    }
    if (evalCase.speakerMemory.corrections.length > 0) {
      lines.push(
        `corrections=${evalCase.speakerMemory.corrections
          .map((c) => `"${c.heard}" -> "${c.meant}" (${c.lang})`)
          .join('; ')}`
      );
    }
  }
  return lines.length > 0 ? lines.join('\n') : '(none)';
}

export function buildJudgePrompt(
  evalCase: ResolvedEvalCase,
  candidateText: string
): { systemInstruction: string; userContent: string } {
  const contexts = formatContext(evalCase);
  const profile = formatProfile(evalCase);
  const references = evalCase.references
    .map((ref, idx) => `${idx + 1}. "${ref}"`)
    .join('\n');
  const userContent = `SOURCE (${evalCase.sourceLang}): "${evalCase.sourceText}"
TARGET (${evalCase.targetLang})
TONE: ${evalCase.tone}
SOURCE SPEAKER GENDER: ${evalCase.speakerGender}
PARTNER PROFILE / GLOSSARY / MEMORY:
${profile}

CONTEXT (recent turns for pronoun/disambiguation only):
${contexts}

REFERENCE TRANSLATIONS (preferred):
${references}

REQUIRED TERMS (must appear if applicable): ${
    evalCase.requiredTerms.length > 0
      ? evalCase.requiredTerms.join(', ')
      : '(none)'
  }
FORBIDDEN TERMS: ${
    evalCase.forbiddenTerms.length > 0
      ? evalCase.forbiddenTerms.join(', ')
      : '(none)'
  }
EXPECTED STATUS: ${evalCase.expectedStatus ?? 'translated'}

CANDIDATE TRANSLATION:
"${candidateText}"

Evaluate the CANDIDATE translation and return the JSON object.`;
  return { systemInstruction: JUDGE_SYSTEM_INSTRUCTION, userContent };
}

function clampScore(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Judge response field "${field}" must be a number.`);
  }
  if (value < 1 || value > 5) {
    throw new Error(`Judge response field "${field}" must be between 1 and 5.`);
  }
  return value;
}

export function parseJudgeResponse(
  rawText: string
): Omit<JudgeScoreResult, 'model' | 'passed'> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) {
    throw new Error('Empty judge response.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('Judge response is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Judge response must be a JSON object.');
  }
  const obj = parsed as Record<string, unknown>;
  const accuracy = clampScore(obj.accuracy, 'accuracy');
  const naturalness = clampScore(obj.naturalness, 'naturalness');
  const toneFit = clampScore(obj.toneFit, 'toneFit');
  if (typeof obj.meaningPreserved !== 'boolean') {
    throw new Error('Judge response field "meaningPreserved" must be a boolean.');
  }
  if (typeof obj.criticalError !== 'boolean') {
    throw new Error('Judge response field "criticalError" must be a boolean.');
  }
  if (!Array.isArray(obj.issues) || obj.issues.some((i) => typeof i !== 'string')) {
    throw new Error('Judge response field "issues" must be an array of strings.');
  }
  if (typeof obj.rationale !== 'string') {
    throw new Error('Judge response field "rationale" must be a string.');
  }
  return {
    accuracy,
    naturalness,
    toneFit,
    meaningPreserved: obj.meaningPreserved,
    criticalError: obj.criticalError,
    issues: obj.issues
      .map((issue) => issue.trim())
      .filter(Boolean)
      .slice(0, 12),
    rationale: obj.rationale.trim(),
  };
}

function judgeTimeoutMessage(model: string): string {
  return `Judge request (${model}) timed out.`;
}

async function requestAnthropicJudgeRawText(params: {
  model: string;
  systemInstruction: string;
  userContent: string;
  timeoutMs: number;
  signal?: AbortSignal;
  deps?: JudgeDeps;
}): Promise<string> {
  const opener = params.deps?.anthropicStreamOpener ?? openAnthropicTextStream;
  return withAbortableTimeout(
    async (abortSignal) => {
      const stream = await opener({
        model: params.model,
        systemInstruction: params.systemInstruction,
        userPrompt: params.userContent,
        maxTokens: JUDGE_MAX_OUTPUT_TOKENS,
        signal: abortSignal,
      });
      let out = '';
      for await (const delta of stream) {
        out += delta;
        if (out.length > JUDGE_MAX_RESPONSE_CHARS) {
          throw new Error('Judge response exceeded maximum length.');
        }
      }
      return out;
    },
    params.timeoutMs,
    judgeTimeoutMessage(params.model),
    params.signal
  );
}

async function requestGeminiJudgeRawText(params: {
  model: string;
  systemInstruction: string;
  userContent: string;
  timeoutMs: number;
  signal?: AbortSignal;
  deps?: JudgeDeps;
}): Promise<string> {
  const ai = params.deps?.aiClient ?? getGeminiClient();
  const response = await withAbortableTimeout(
    (abortSignal) =>
      ai.models.generateContent({
        model: params.model,
        contents: params.userContent,
        config: {
          systemInstruction: params.systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: JUDGE_RESPONSE_SCHEMA,
          temperature: 0,
          abortSignal,
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.LOW,
          },
        },
      }),
    params.timeoutMs,
    judgeTimeoutMessage(params.model),
    params.signal
  );
  return response.text ?? '';
}

export async function judgeTranslation(params: {
  evalCase: ResolvedEvalCase;
  candidateText: string;
  provider: JudgeProvider;
  model: string;
  deps?: JudgeDeps;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<JudgeScoreResult> {
  const { systemInstruction, userContent } = buildJudgePrompt(
    params.evalCase,
    params.candidateText
  );
  const timeoutMs = params.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  let rawText: string;

  if (params.provider === 'anthropic') {
    rawText = await requestAnthropicJudgeRawText({
      model: params.model,
      systemInstruction,
      userContent,
      timeoutMs,
      signal: params.signal,
      deps: params.deps,
    });
  } else {
    rawText = await requestGeminiJudgeRawText({
      model: params.model,
      systemInstruction,
      userContent,
      timeoutMs,
      signal: params.signal,
      deps: params.deps,
    });
  }

  const parsed = parseJudgeResponse(rawText);
  return {
    model: params.model,
    ...parsed,
    passed: !parsed.criticalError && parsed.accuracy >= 4,
  };
}
