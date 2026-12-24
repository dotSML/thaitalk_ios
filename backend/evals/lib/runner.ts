import fs from 'fs';
import path from 'path';
import type {
  CaseResult,
  EvalTier,
  LiveExtras,
  ResolvedEvalCase,
  SkippedResult,
  TranslationAttemptResult,
} from './types.ts';
import { directionFor } from './types.ts';
import type { ResolvedVariantSpec } from './adapters/index.ts';
import {
  runTextVariant,
  type TextAdapterDeps,
} from './adapters/textAdapters.ts';
import {
  runLiveCase,
  type LiveEvalRuntime,
  type LiveRunOptions,
} from './adapters/liveAdapter.ts';
import { scoreDeterministic, computeAsrScore } from './scorers.ts';
import {
  judgeTranslation,
  type JudgeDeps,
  type JudgeProvider,
} from './judge.ts';

export interface JudgeRunConfig {
  provider: JudgeProvider;
  model: string;
  aiClient?: JudgeDeps['aiClient'];
  anthropicStreamOpener?: JudgeDeps['anthropicStreamOpener'];
  timeoutMs?: number;
}

export interface RunEvalOptions {
  tier: EvalTier;
  variants: readonly ResolvedVariantSpec[];
  cases: readonly ResolvedEvalCase[];
  datasetDir: string;
  repeats: number;
  judge?: JudgeRunConfig;
  textDeps?: TextAdapterDeps;
  live?: {
    runtime: LiveEvalRuntime;
    options?: Partial<LiveRunOptions>;
  };
  concurrency?: number;
  failFast?: boolean;
  progress?: (message: string) => void;
}

export interface RunEvalOutput {
  results: CaseResult[];
  skipped: SkippedResult[];
}

interface EvalTask {
  variant: ResolvedVariantSpec;
  evalCase: ResolvedEvalCase;
  repeatIndex: number;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(
    1,
    Math.min(Math.max(1, Math.floor(concurrency)), items.length)
  );
  const runWorker = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function judgeIfEligible(params: {
  judge: JudgeRunConfig | undefined;
  evalCase: ResolvedEvalCase;
  expectedStatus: string;
  attempt: TranslationAttemptResult;
}): Promise<{
  judgeResult?: CaseResult['judge'];
  judgeError?: string;
}> {
  const { judge, evalCase, expectedStatus, attempt } = params;
  if (
    !judge ||
    expectedStatus !== 'translated' ||
    attempt.outputText.trim().length === 0 ||
    attempt.error?.category === 'guardrail'
  ) {
    return {};
  }
  try {
    const judgeResult = await judgeTranslation({
      evalCase,
      candidateText: attempt.outputText,
      provider: judge.provider,
      model: judge.model,
      timeoutMs: judge.timeoutMs,
      deps: {
        aiClient: judge.aiClient,
        anthropicStreamOpener: judge.anthropicStreamOpener,
      },
    });
    return { judgeResult };
  } catch (err) {
    return { judgeError: err instanceof Error ? err.message : String(err) };
  }
}

function formatProgressMessage(params: {
  completedCount: number;
  totalCount: number;
  variant: ResolvedVariantSpec;
  evalCase: ResolvedEvalCase;
  repeatIndex: number;
  repeats: number;
  attempt: TranslationAttemptResult;
  score: CaseResult['score'];
}): string {
  const {
    completedCount,
    totalCount,
    variant,
    evalCase,
    repeatIndex,
    repeats,
    attempt,
    score,
  } = params;
  return `[${completedCount}/${totalCount}] ${variant.info.id} ${evalCase.id}${
    repeats > 1 ? ` (repeat ${repeatIndex + 1})` : ''
  } — ${attempt.error ? `error:${attempt.error.category}` : `chrF=${score.chrF.toFixed(2)}${score.passed ? ' pass' : ' fail'}`}${
    attempt.durationMs !== undefined
      ? ` ${Math.round(attempt.durationMs)}ms`
      : ''
  }`;
}

export async function runEvaluations(
  options: RunEvalOptions
): Promise<RunEvalOutput> {
  const skipped: SkippedResult[] = [];
  const skippedKeys = new Set<string>();
  const tasks: EvalTask[] = [];

  for (const variant of options.variants) {
    for (const evalCase of options.cases) {
      if (options.tier === 'live') {
        const audioPath = evalCase.audio
          ? path.resolve(options.datasetDir, evalCase.audio)
          : null;
        if (audioPath === null || !fs.existsSync(audioPath)) {
          const key = `${variant.info.id}\0${evalCase.id}`;
          if (!skippedKeys.has(key)) {
            skippedKeys.add(key);
            skipped.push({
              caseId: evalCase.id,
              variantId: variant.info.id,
              reason: evalCase.audio
                ? `audio file not found: ${evalCase.audio}`
                : 'no audio file configured for live tier',
            });
          }
          continue;
        }
      }
      for (let repeatIndex = 0; repeatIndex < options.repeats; repeatIndex += 1) {
        tasks.push({ variant, evalCase, repeatIndex });
      }
    }
  }

  if (options.tier === 'live' && !options.live?.runtime) {
    throw new Error('Live tier requires options.live.runtime.');
  }
  if (!options.failFast && tasks.length === 0) {
    return { results: [], skipped };
  }

  let completedCount = 0;

  const processTask = async (task: EvalTask): Promise<CaseResult> => {
    const { variant, evalCase, repeatIndex } = task;
    const wallStart = Date.now();
    let attempt: TranslationAttemptResult;
    let liveExtras: LiveExtras | undefined;
    let inputTranscript: string | undefined;

    if (options.tier === 'text') {
      if (!variant.text) {
        attempt = {
          outputText: '',
          error: {
            category: 'config',
            message: `Variant "${variant.info.id}" is not a text variant.`,
          },
          durationMs: 0,
        };
      } else {
        attempt = await runTextVariant({
          variant: variant.text,
          evalCase,
          deps: options.textDeps,
        });
      }
    } else {
      const liveResult = await runLiveCase({
        variant: variant.info,
        evalCase,
        datasetDir: options.datasetDir,
        runtime: options.live!.runtime,
        options: options.live!.options,
      });
      attempt = liveResult.attempt;
      liveExtras = liveResult.live;
      inputTranscript = liveResult.inputTranscript;
    }

    const score = scoreDeterministic({
      evalCase,
      outputText: attempt.outputText,
      status: attempt.status,
      guardrailRejection: attempt.guardrailRejection,
    });

    const expectedStatus = evalCase.expectedStatus ?? 'translated';
    const { judgeResult, judgeError } = await judgeIfEligible({
      judge: options.judge,
      evalCase,
      expectedStatus,
      attempt,
    });

    let asr: CaseResult['asr'];
    if (options.tier === 'live' && expectedStatus === 'translated') {
      asr = computeAsrScore({
        referenceText: evalCase.sourceText,
        hypothesisText: inputTranscript ?? '',
        lang: evalCase.sourceLang,
      });
    }

    const result: CaseResult = {
      caseId: evalCase.id,
      variantId: variant.info.id,
      tier: options.tier,
      repeatIndex,
      sourceLang: evalCase.sourceLang,
      targetLang: evalCase.targetLang,
      direction: directionFor(evalCase.sourceLang, evalCase.targetLang),
      tone: evalCase.tone,
      expectedStatus,
      tags: evalCase.tags,
      attempt,
      score,
      ...(judgeResult ? { judge: judgeResult } : {}),
      ...(judgeError ? { judgeError } : {}),
      ...(asr ? { asr } : {}),
      ...(liveExtras ? { live: liveExtras } : {}),
      wallDurationMs: Date.now() - wallStart,
    };
    completedCount += 1;
    options.progress?.(
      formatProgressMessage({
        completedCount,
        totalCount: tasks.length,
        variant,
        evalCase,
        repeatIndex,
        repeats: options.repeats,
        attempt,
        score,
      })
    );
    return result;
  };

  const results: CaseResult[] = [];
  if (options.failFast) {
    for (const task of tasks) {
      const result = await processTask(task);
      results.push(result);
      if (result.attempt.error) {
        throw new Error(
          `Fail-fast: ${result.variantId} ${result.caseId} failed with ${result.attempt.error.category}: ${result.attempt.error.message}`
        );
      }
    }
    return { results, skipped };
  }

  const concurrency =
    options.tier === 'live' ? 1 : Math.max(1, options.concurrency ?? 1);
  const collected = await mapWithConcurrency(tasks, concurrency, processTask);
  results.push(...collected);
  return { results, skipped };
}
