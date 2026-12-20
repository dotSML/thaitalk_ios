import 'dotenv/config';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  cliGetAll,
  cliGetBool,
  cliGetOne,
  parseIntFlag,
  parseCliArgs,
  splitCommaTokens,
} from './lib/cli.ts';
import { loadDataset } from './lib/dataset.ts';
import {
  listAllVariants,
  resolveVariantSelection,
  type ResolvedVariantSpec,
} from './lib/adapters/index.ts';
import { startLiveEvalServer } from './lib/adapters/liveAdapter.ts';
import { runEvaluations, type JudgeRunConfig } from './lib/runner.ts';
import {
  aggregateResults,
  compareWithBaseline,
  renderComparisonMarkdown,
  renderMarkdownReport,
} from './lib/report.ts';
import type {
  EvalTier,
  ProviderKeyName,
  ResolvedEvalCase,
  RunMetadata,
  RunReport,
} from './lib/types.ts';
import { isGeminiConfigured } from '../server/geminiClient.ts';
import { isAnthropicConfigured } from '../server/anthropicClient.ts';
import { isOpenRouterConfigured } from '../server/openrouterClient.ts';
import { isSonioxLiveEnabled } from '../server/shared/utils/sonioxLiveLogic.ts';
import { getLiveModelSpec } from '../server/shared/utils/liveModels.ts';
import { JUDGE_PROMPT_VERSION } from './lib/judge.ts';

const HARNESS_VERSION = '1.0.0';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

const BOOLEAN_FLAGS = [
  'judge',
  'with-tts',
  'fail-on-regression',
  'fail-fast',
  'list-variants',
  'help',
] as const;

const VALUE_FLAGS = [
  'tier',
  'variants',
  'dataset',
  'judge-model',
  'judge-provider',
  'filter-tag',
  'filter-id',
  'limit',
  'repeats',
  'out',
  'baseline',
  'turn-mode',
  'timeout-ms',
  'trailing-silence-ms',
  'ready-timeout-ms',
  'concurrency',
] as const;

const HELP_TEXT = `Khuu translation eval harness

Usage:
  npm run eval -- [options]

Options:
  --tier text|live              Evaluation tier (default: text)
  --variants a,b | default | all
                                Variant selection. Text: native[:model], polish[:model],
                                llm-tts:<liveModelId>. Live: live model ids.
  --list-variants               List available variants for the selected tier and exit
  --dataset <dir>               Dataset directory containing cases/*.jsonl and audio/
                                (default: backend/evals; or KHUU_EVAL_DATA_DIR)
  --filter-tag a,b              Only cases carrying at least one of these tags
  --filter-id a,b               Only cases whose id matches/contains one of these substrings
  --limit <n>                   Maximum number of cases after filtering
  --repeats <n>                 Repeat every case n times (default: 1, max: 10)
  --judge                       Enable LLM-as-judge scoring
  --judge-model <id>            Judge model id (implies --judge). Default prefers
                                claude-haiku-5-5 when ANTHROPIC_API_KEY is set,
                                otherwise gemini-4-helium.
  --judge-provider gemini|anthropic
                                Force judge provider (default: inferred from model id)
  --concurrency <n>             Parallel text-tier tasks (default: 1; live is always 1)
  --fail-fast                   Stop at the first attempt error
  --out <file.json>             Report path (default: evals/reports/<timestamp>-<tier>.json)
  --baseline <file.json>        Compare against a previous JSON report
  --fail-on-regression          Exit non-zero when the baseline comparison reports regressions
  --turn-mode manual|auto       Live replay turn mode (default: manual)
  --with-tts                    Live replay requests TTS audio and records latency
  --timeout-ms <ms>             Live replay per-turn timeout (default: 20000)
  --trailing-silence-ms <ms>    Auto-mode trailing silence before audioStreamEnd (default: 1200)
  --ready-timeout-ms <ms>       Live replay ready-frame timeout (default: 15000)
  --help                        Show this help

Audio cases must be 16 kHz mono 16-bit PCM WAV. Convert with:
  ffmpeg -i input -ac 1 -ar 16000 -sample_fmt s16 audio/<caseId>.wav
`;

function keyPresent(name: ProviderKeyName): boolean {
  if (name === 'gemini') return isGeminiConfigured();
  if (name === 'anthropic') return isAnthropicConfigured();
  if (name === 'openrouter') return isOpenRouterConfigured();
  return isSonioxLiveEnabled(process.env.SONIOX_API_KEY);
}

function keyEnvName(name: ProviderKeyName): string {
  return name === 'gemini'
    ? 'GEMINI_API_KEY'
    : name === 'anthropic'
    ? 'ANTHROPIC_API_KEY'
    : name === 'openrouter'
    ? 'OPENROUTER_API_KEY'
    : 'SONIOX_API_KEY';
}

function getGitInfo(): { sha: string | null; dirty: boolean | null } {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return { sha: sha || null, dirty: status.trim().length > 0 };
  } catch {
    return { sha: null, dirty: null };
  }
}

function printVariantList(tier: EvalTier): void {
  const variants = listAllVariants(tier);
  console.log(`Available ${tier} variants:\n`);
  console.log('| Id | Stages | Required keys | Label |');
  console.log('|---|---|---|---|');
  for (const variant of variants) {
    console.log(
      `| ${variant.id} | ${variant.stages} | ${
        variant.requiresKeys.length > 0
          ? variant.requiresKeys.join(', ')
          : 'none'
      } | ${variant.label} |`
    );
  }
  if (tier === 'text') {
    console.log(
      '\nAliases: `default` = polish, native, llm-tts:gemini-4-helium; `all` = all native/polish + every llm-tts model.'
    );
  } else {
    console.log(
      '\nAliases: `default` = soniox_gemini_polish; `all` = every server-runnable live model (apple_offline is device-only).'
    );
  }
}

function filterCases(
  cases: readonly ResolvedEvalCase[],
  tagTokens: readonly string[],
  idTokens: readonly string[]
): ResolvedEvalCase[] {
  return cases.filter((evalCase) => {
    if (tagTokens.length > 0) {
      const lowered = new Set(evalCase.tags.map((tag) => tag.toLowerCase()));
      const matched = tagTokens.some((tag) =>
        lowered.has(tag.toLowerCase())
      );
      if (!matched) return false;
    }
    if (idTokens.length > 0) {
      const id = evalCase.id.toLowerCase();
      const matched = idTokens.some((token) =>
        id.includes(token.toLowerCase())
      );
      if (!matched) return false;
    }
    return true;
  });
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2), {
    booleans: BOOLEAN_FLAGS,
    values: VALUE_FLAGS,
  });
  if (cliGetBool(parsed, 'help')) {
    console.log(HELP_TEXT);
    return;
  }
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) console.error(`error: ${error}`);
    console.error('\nRun with --help for usage.');
    process.exitCode = 1;
    return;
  }
  if (parsed.positionals.length > 0) {
    console.error(
      `error: unexpected positional arguments: ${parsed.positionals.join(' ')}`
    );
    process.exitCode = 1;
    return;
  }

  const tierRaw = (cliGetOne(parsed, 'tier') ?? 'text').trim();
  if (tierRaw !== 'text' && tierRaw !== 'live') {
    console.error(`error: --tier must be "text" or "live" (got "${tierRaw}")`);
    process.exitCode = 1;
    return;
  }
  const tier: EvalTier = tierRaw;

  if (cliGetBool(parsed, 'list-variants')) {
    printVariantList(tier);
    return;
  }

  const variantTokens = splitCommaTokens(cliGetAll(parsed, 'variants'));
  const selection = resolveVariantSelection(
    tier,
    variantTokens.length > 0 ? variantTokens : ['default']
  );
  if (selection.errors.length > 0) {
    for (const error of selection.errors) console.error(`error: ${error}`);
    console.error(`\nRun with --list-variants --tier ${tier} to see options.`);
    process.exitCode = 1;
    return;
  }
  const variants: ResolvedVariantSpec[] = selection.variants;

  const datasetDirRaw =
    cliGetOne(parsed, 'dataset') ??
    process.env.KHUU_EVAL_DATA_DIR?.trim() ??
    SCRIPT_DIR;
  const datasetDir = path.resolve(process.cwd(), datasetDirRaw);
  const dataset = loadDataset(datasetDir);
  if (dataset.errors.length > 0) {
    console.error(`Dataset validation failed for ${datasetDir}:`);
    for (const error of dataset.errors) console.error(`  - ${error}`);
    process.exitCode = 1;
    return;
  }

  const repeatParse = parseIntFlag(parsed, 'repeats', {
    fallback: 1,
    min: 1,
    max: 10,
  });
  const limitParse = parseIntFlag(parsed, 'limit', {
    fallback: 0,
    min: 0,
    max: 1_000_000,
  });
  const concurrencyParse = parseIntFlag(parsed, 'concurrency', {
    fallback: 1,
    min: 1,
    max: 16,
  });
  const timeoutParse = parseIntFlag(parsed, 'timeout-ms', {
    fallback: 20_000,
    min: 1_000,
    max: 180_000,
  });
  const trailingParse = parseIntFlag(parsed, 'trailing-silence-ms', {
    fallback: 1200,
    min: 0,
    max: 10_000,
  });
  const readyTimeoutParse = parseIntFlag(parsed, 'ready-timeout-ms', {
    fallback: 15_000,
    min: 1_000,
    max: 120_000,
  });
  const numErrors = [
    repeatParse.error,
    limitParse.error,
    concurrencyParse.error,
    timeoutParse.error,
    trailingParse.error,
    readyTimeoutParse.error,
  ].filter((error): error is string => Boolean(error));
  if (numErrors.length > 0) {
    for (const error of numErrors) console.error(`error: ${error}`);
    process.exitCode = 1;
    return;
  }

  const turnModeRaw = (cliGetOne(parsed, 'turn-mode') ?? 'manual').trim();
  if (turnModeRaw !== 'manual' && turnModeRaw !== 'auto') {
    console.error(
      `error: --turn-mode must be "manual" or "auto" (got "${turnModeRaw}")`
    );
    process.exitCode = 1;
    return;
  }
  const turnMode: 'manual' | 'auto' = turnModeRaw;
  const withTts = cliGetBool(parsed, 'with-tts');
  const failFast = cliGetBool(parsed, 'fail-fast');
  const failOnRegression = cliGetBool(parsed, 'fail-on-regression');

  // Validate judge configuration.
  const judgeModelFlag = cliGetOne(parsed, 'judge-model');
  const judgeProviderFlag = cliGetOne(parsed, 'judge-provider');
  const judgeEnabled =
    cliGetBool(parsed, 'judge') ||
    judgeModelFlag !== undefined ||
    judgeProviderFlag !== undefined;
  let judgeConfig: JudgeRunConfig | undefined;
  let judgeProvider: 'gemini' | 'anthropic' | null = null;
  let judgeModel: string | null = null;
  if (judgeEnabled) {
    if (
      judgeProviderFlag !== undefined &&
      judgeProviderFlag !== 'gemini' &&
      judgeProviderFlag !== 'anthropic'
    ) {
      console.error('error: --judge-provider must be "gemini" or "anthropic"');
      process.exitCode = 1;
      return;
    }
    judgeModel =
      judgeModelFlag ??
      (isAnthropicConfigured()
        ? getLiveModelSpec('claude-haiku-5-5').apiModelId
        : 'gemini-4-helium');
    judgeProvider =
      judgeProviderFlag === 'gemini' || judgeProviderFlag === 'anthropic'
        ? judgeProviderFlag
        : judgeModel.toLowerCase().startsWith('claude')
        ? 'anthropic'
        : 'gemini';
    if (!keyPresent(judgeProvider)) {
      console.error(
        `error: judge provider "${judgeProvider}" requires ${keyEnvName(judgeProvider)}.`
      );
      process.exitCode = 1;
      return;
    }
    judgeConfig = {
      provider: judgeProvider,
      model: judgeModel,
      timeoutMs: 25_000,
    };
  }

  // Validate provider keys required by selected variants.
  const missingKeys = new Set<ProviderKeyName>();
  for (const variant of variants) {
    for (const key of variant.info.requiresKeys) {
      if (!keyPresent(key)) missingKeys.add(key);
    }
  }
  if (missingKeys.size > 0) {
    console.error(
      `error: missing API key(s): ${[...missingKeys]
        .map((key) => `${key} (${keyEnvName(key)})`)
        .join(', ')}.`
    );
    console.error('Set them in your environment or in backend/.env.');
    process.exitCode = 1;
    return;
  }

  const tagTokens = splitCommaTokens(cliGetAll(parsed, 'filter-tag'));
  const idTokens = splitCommaTokens(cliGetAll(parsed, 'filter-id'));
  let cases = filterCases(dataset.cases, tagTokens, idTokens);
  if (limitParse.value > 0) {
    cases = cases.slice(0, limitParse.value);
  }
  if (cases.length === 0) {
    console.error('error: no cases matched the selected filters.');
    process.exitCode = 1;
    return;
  }

  const baselinePathRaw = cliGetOne(parsed, 'baseline');
  const baselinePath = baselinePathRaw
    ? path.resolve(process.cwd(), baselinePathRaw)
    : undefined;
  if (baselinePath && !fs.existsSync(baselinePath)) {
    console.error(`error: baseline report not found: ${baselinePath}`);
    process.exitCode = 1;
    return;
  }
  if (failOnRegression && !baselinePath) {
    console.error('error: --fail-on-regression requires --baseline <file.json>.');
    process.exitCode = 1;
    return;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = cliGetOne(parsed, 'out')
    ? path.resolve(process.cwd(), cliGetOne(parsed, 'out')!)
    : path.resolve(SCRIPT_DIR, 'reports', `${timestamp}-${tier}.json`);
  const mdPath = outPath.endsWith('.json')
    ? `${outPath.slice(0, -5)}.md`
    : `${outPath}.md`;

  const startedAt = new Date();
  const { sha: gitSha, dirty: gitDirty } = getGitInfo();

  let runtime: Awaited<ReturnType<typeof startLiveEvalServer>> | undefined;
  if (tier === 'live') {
    runtime = await startLiveEvalServer();
  }

  console.error(
    `[eval] tier=${tier} cases=${cases.length} variants=${variants
      .map((variant) => variant.info.id)
      .join(',')} repeats=${repeatParse.value}${
      judgeConfig ? ` judge=${judgeConfig.model}` : ''
    }`
  );

  let output;
  try {
    output = await runEvaluations({
      tier,
      variants,
      cases,
      datasetDir,
      repeats: repeatParse.value,
      ...(judgeConfig ? { judge: judgeConfig } : {}),
      ...(tier === 'live' && runtime
        ? {
            live: {
              runtime,
              options: {
                turnMode,
                withTts,
                timeoutMs: timeoutParse.value,
                trailingSilenceMs: trailingParse.value,
                readyTimeoutMs: readyTimeoutParse.value,
              },
            },
          }
        : {}),
      concurrency: concurrencyParse.value,
      failFast,
      progress: (message) => console.error(message),
    });
  } finally {
    if (runtime) {
      await runtime.close();
    }
  }

  const finishedAt = new Date();
  const metadata: RunMetadata = {
    harnessVersion: HARNESS_VERSION,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    gitSha,
    gitDirty,
    tier,
    datasetDir,
    datasetHash: dataset.hash,
    caseCount: cases.length,
    variants: variants.map((variant) => ({
      ...variant.info,
      requiresKeys: [...variant.info.requiresKeys],
    })),
    repeats: repeatParse.value,
    judge: {
      enabled: Boolean(judgeConfig),
      model: judgeConfig?.model ?? null,
      provider: judgeConfig?.provider ?? null,
      promptVersion: JUDGE_PROMPT_VERSION,
    },
    live:
      tier === 'live'
        ? {
            turnMode,
            withTts,
            timeoutMs: timeoutParse.value,
            trailingSilenceMs: trailingParse.value,
          }
        : null,
    flags: {
      variants: variantTokens.length > 0 ? variantTokens.join(',') : 'default',
      filterTag: tagTokens.length > 0 ? tagTokens.join(',') : null,
      filterId: idTokens.length > 0 ? idTokens.join(',') : null,
      limit: limitParse.value > 0 ? limitParse.value : null,
      concurrency:
        tier === 'live' ? 1 : concurrencyParse.value,
      failFast,
      withTts: tier === 'live' ? withTts : null,
      turnMode: tier === 'live' ? turnMode : null,
      baseline: baselinePath ?? null,
    },
    keyPresence: {
      gemini: keyPresent('gemini'),
      soniox: keyPresent('soniox'),
      anthropic: keyPresent('anthropic'),
      openrouter: keyPresent('openrouter'),
    },
  };

  const report: RunReport = {
    metadata,
    results: output.results,
    skipped: output.skipped,
    aggregates: aggregateResults(output.results),
  };

  let markdown = renderMarkdownReport(report);
  let comparison:
    | ReturnType<typeof compareWithBaseline>
    | undefined;
  if (baselinePath) {
    let baseline: RunReport;
    try {
      baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as RunReport;
    } catch (err) {
      console.error(
        `error: failed to parse baseline report ${baselinePath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      process.exitCode = 1;
      return;
    }
    if (
      !baseline ||
      typeof baseline !== 'object' ||
      !baseline.aggregates ||
      !Array.isArray(baseline.results)
    ) {
      console.error(
        `error: baseline report ${baselinePath} does not look like a Khuu eval report.`
      );
      process.exitCode = 1;
      return;
    }
    comparison = compareWithBaseline(
      report,
      baseline,
      baselinePath,
      outPath
    );
    markdown += `\n\n${renderComparisonMarkdown(comparison)}`;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, `${markdown}\n`, 'utf8');
  if (comparison) {
    const comparisonPath = outPath.endsWith('.json')
      ? `${outPath.slice(0, -5)}-comparison.json`
      : `${outPath}-comparison.json`;
    fs.writeFileSync(
      comparisonPath,
      `${JSON.stringify(comparison, null, 2)}\n`,
      'utf8'
    );
  }
  console.log(markdown);
  console.error(`[eval] JSON report: ${outPath}`);
  console.error(`[eval] Markdown report: ${mdPath}`);

  if (failOnRegression && comparison) {
    const regressionCount = comparison.variants.reduce(
      (sum, variant) => sum + variant.regressed.length,
      0
    );
    if (regressionCount > 0) {
      console.error(
        `[eval] ${regressionCount} regression(s) detected against baseline.`
      );
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(
    `error: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exitCode = 1;
});
