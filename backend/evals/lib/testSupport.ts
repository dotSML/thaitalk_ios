import type {
  CaseResult,
  EvalVariantInfo,
  ResolvedEvalCase,
} from './types.ts';
import { resolveEvalCase } from './dataset.ts';
import { scoreDeterministic } from './scorers.ts';

export function buildTestWav(options?: {
  samples?: number;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  audioFormat?: number;
  extraChunk?: boolean;
  fill?: number;
}): Buffer {
  const samples = options?.samples ?? 320;
  const sampleRate = options?.sampleRate ?? 16_000;
  const channels = options?.channels ?? 1;
  const bitsPerSample = options?.bitsPerSample ?? 16;
  const audioFormat = options?.audioFormat ?? 1;
  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const pcm = Buffer.alloc(samples * channels * bytesPerSample, options?.fill ?? 0);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(audioFormat, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * channels * bytesPerSample, 8);
  fmt.writeUInt16LE(channels * bytesPerSample, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
  const chunks: Buffer[] = [
    Buffer.concat([
      Buffer.from('fmt ', 'ascii'),
      uint32(fmt.length),
      fmt,
    ]),
  ];
  if (options?.extraChunk) {
    const junk = Buffer.from('junk-data', 'ascii');
    chunks.push(
      Buffer.concat([
        Buffer.from('LIST', 'ascii'),
        uint32(junk.length),
        junk,
        junk.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0),
      ])
    );
  }
  chunks.push(
    Buffer.concat([
      Buffer.from('data', 'ascii'),
      uint32(pcm.length),
      pcm,
    ])
  );
  const body = Buffer.concat(chunks);
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    uint32(4 + body.length),
    Buffer.from('WAVE', 'ascii'),
    body,
  ]);
}

function uint32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value, 0);
  return buf;
}

export function makeResolvedCase(
  overrides: Partial<ResolvedEvalCase> = {}
): ResolvedEvalCase {
  const base = resolveEvalCase({
    id: 'test-case',
    sourceLang: 'en',
    sourceText: 'Hello',
    references: ['สวัสดี'],
    tone: 'couple',
    speakerGender: 'female',
    enSpeakerGender: 'female',
    thSpeakerGender: 'neutral',
    enSpeakerName: 'Sten',
    thSpeakerName: 'Ploy',
    tags: ['test'],
  });
  return { ...base, ...overrides };
}

export function makeVariantInfo(
  overrides: Partial<EvalVariantInfo> = {}
): EvalVariantInfo {
  return {
    id: 'native:gemini-3.5-flash-lite',
    tier: 'text',
    kind: 'native',
    label: 'Native translate (gemini-3.5-flash-lite)',
    stages: 'mt-native',
    requiresKeys: ['gemini'],
    apiModelId: 'gemini-3.5-flash-lite',
    ...overrides,
  };
}

export function makeCaseResult(
  overrides: {
    evalCase?: ResolvedEvalCase;
    variantId?: string;
    outputText?: string;
    status?: string;
    error?: CaseResult['attempt']['error'];
    durationMs?: number;
    judge?: Partial<NonNullable<CaseResult['judge']>>;
    asr?: CaseResult['asr'];
    live?: CaseResult['live'];
    expectedStatus?: string;
    repeatIndex?: number;
    withJudge?: boolean;
  } = {}
): CaseResult {
  const evalCase = overrides.evalCase ?? makeResolvedCase();
  const outputText = overrides.outputText ?? 'สวัสดี';
  const attempt = {
    outputText,
    status: overrides.status ?? 'translated',
    modelUsed: 'test-model',
    durationMs: overrides.durationMs ?? 100,
    ...(overrides.error ? { error: overrides.error } : {}),
  };
  const score = scoreDeterministic({
    evalCase,
    outputText,
    status: overrides.status,
  });
  return {
    caseId: evalCase.id,
    variantId: overrides.variantId ?? 'native:gemini-3.5-flash-lite',
    tier: 'text',
    repeatIndex: overrides.repeatIndex ?? 0,
    sourceLang: evalCase.sourceLang,
    targetLang: evalCase.targetLang,
    direction: `${evalCase.sourceLang}-to-${evalCase.targetLang}`,
    tone: evalCase.tone,
    expectedStatus: overrides.expectedStatus ?? 'translated',
    tags: evalCase.tags,
    attempt,
    score,
    ...(overrides.withJudge
      ? {
          judge: {
            model: 'judge-model',
            accuracy: 5,
            naturalness: 5,
            toneFit: 5,
            meaningPreserved: true,
            criticalError: false,
            issues: [],
            rationale: 'Good',
            passed: true,
            ...overrides.judge,
          },
        }
      : {}),
    ...(overrides.asr ? { asr: overrides.asr } : {}),
    ...(overrides.live ? { live: overrides.live } : {}),
    wallDurationMs: overrides.durationMs ?? 100,
  };
}
