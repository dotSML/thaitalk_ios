import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  isLiveModelId,
  type LiveModelId,
} from '../server/shared/utils/liveModels.ts';
import {
  cliGetBool,
  cliGetOne,
  parseIntFlag,
  parseCliArgs,
  type ParsedCli,
} from './lib/cli.ts';
import { enrichReplayWithErle } from './tabletop/acousticMetrics.ts';
import {
  ingestTabletopSource,
  validateCorpusManifest,
} from './tabletop/ingest.ts';
import {
  runTabletopReplay,
  type TabletopReplayOptions,
} from './tabletop/replayRunner.ts';
import {
  buildTabletopScorecard,
  compareScorecards,
  renderComparisonMarkdown,
  renderScorecardMarkdown,
} from './tabletop/scorecard.ts';
import type {
  ScorecardVerdict,
  TabletopComparisonReport,
  TabletopCorpusManifest,
  TabletopScorecard,
  TabletopWireProtocol,
} from './tabletop/types.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST_PATH = path.join(
  SCRIPT_DIR,
  'cases',
  'tabletop-manifest.template.json'
);
const DEFAULT_LIVE_MODEL_FALLBACK: LiveModelId = 'soniox_gemini_polish';

export interface TabletopCliDeps {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  replayOptionsOverride?: Partial<TabletopReplayOptions>;
}

const HELP_TEXT = `Khuu tabletop audio evaluation CLI

Usage:
  npm run eval:tabletop -- <command> [options]

Commands:
  run [sourcePath]                 Replay a Stage E session folder or scripted manifest
    --source <path>                Source path alternative to positional <sourcePath>
    --mode live_ws|offline_jsonl   Replay mode (default: live_ws)
    --wire-protocol kpa1|kpa2      Binary wire protocol (default: kpa1)
    --live-model <id>              Live model id (default: session default or soniox_gemini_polish)
    --turn-mode auto|manual        Live turn boundary mode (default: auto)
    --with-tts                     Request TTS output during live replay
    --chunk-interval-ms <ms>       Live frame pacing interval, 1..200 (default: 20)
    --ready-timeout-ms <ms>        Live ready timeout, 1000..120000 (default: 15000)
    --turn-timeout-ms <ms>         Live per-turn timeout, 1000..180000 (default: 20000)
    --trailing-silence-ms <ms>     Auto-mode trailing silence, 0..10000 (default: 1200)
    --turns <rig-script.jsonl>     Merge desk-rig turn_marker lines into Stage E telemetry
    --turns-offset-ms <ms>         Offset applied to --turns startMs/endMs (default: 0)
    --baseline <scorecard.json>    Baseline scorecard for A/B ship-gate evaluation
    --out <file.json>              Write candidate scorecard JSON
    --markdown-out <file.md>       Write rendered Markdown report
    --comparison-out <file.json>   Write comparison report JSON (requires --baseline)
    --fail-on-block                Exit 2 when the verdict is BLOCK
    --fail-on-incomplete           Exit 2 when the verdict is BLOCK or INCOMPLETE

  compare <base.json> <cand.json>
    --baseline <base.json>         Baseline scorecard JSON
    --candidate <cand.json>        Candidate scorecard JSON
    --out <file.json>              Write comparison report JSON
    --markdown-out <file.md>       Write comparison Markdown
    --fail-on-block                Exit 2 when the verdict is BLOCK
    --fail-on-incomplete           Exit 2 when the verdict is BLOCK or INCOMPLETE

  validate-manifest [manifest.json]
                                   Validate a corpus manifest (default: shipped template)

  init-manifest <dest.json>
    --out <dest.json>              Destination path alternative to positional <dest.json>
    --force                        Overwrite an existing destination file

Options:
  --help, -h                       Show this help
`;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function writeTextFile(filePath: string, contents: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents, 'utf8');
}

function writeJsonFile(filePath: string, value: unknown): void {
  writeTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

const VALID_SCORECARD_VERDICTS: ReadonlySet<string> = new Set([
  'SHIP',
  'BLOCK',
  'INCOMPLETE',
]);
const VALID_GATE_STATUSES: ReadonlySet<string> = new Set([
  'PASS',
  'FAIL',
  'NA',
]);
const VALID_THERMAL_STATES: ReadonlySet<string> = new Set([
  'nominal',
  'fair',
  'serious',
  'critical',
]);
const REQUIRED_SCORECARD_METADATA_FIELDS = [
  'sessionId',
  'stageLabel',
  'buildVersion',
  'aecBackend',
] as const;
const REQUIRED_NULLABLE_METRIC_FIELDS = [
  'nearErrorRateAt0Db',
  'cleanSpeechErrorRate',
  'farErrorRateAtMinus12Db',
  'farErrorRateAtMinus18Db',
  'farSideAsymmetryDelta',
  'thaiFiveToneAccuracy',
  'thaiVoicedStopSurvival',
  'thaiVoicedStopDevoicingRate',
  'thaiFinalParticleRecallAtMinus12Db',
  'estonianQ2Q3Accuracy',
  'estonianQ2Q3ErrorRate',
  'firstSyllableDeletionRate',
  'shortTurnDropRateAtMinus12Db',
  'shortTurnDropRateAtMinus18Db',
  'singleTalkErleDb',
  'quietRoomEchoLeakRate',
  'halfDuplexFallbackRate',
  'doubleTalkFirstWordSurvival',
  'localTierADuckingLatencyP50Ms',
  'localTierADuckingLatencyP95Ms',
  'sttLatencyP50Ms',
  'sttLatencyP95Ms',
  'e2eLatencyP50Ms',
  'e2eLatencyP95Ms',
  'gatheringF0ValidCoverage',
  'gatheringF0MaeHz',
  'gatheringGenderAccuracy',
  'voiceCloneHarvest6sMedianMs',
  'dspDelayMs',
  'clientCpuMeanPct',
  'clientCpuP95Pct',
  'nominalThermalRate',
] as const;
const REQUIRED_NUMBER_METRIC_FIELDS = [
  'thaiFiveToneCount',
  'thaiVoicedStopCount',
  'thaiFinalParticleExpectedCount',
  'thaiFinalParticleMatchedCount',
  'estonianQ2Q3Count',
  'firstSyllableTurnCount',
  'shortTurnCountAtMinus12Db',
  'shortTurnCountAtMinus18Db',
  'erleIntervalCount',
  'quietRoomTtsTurnCount',
  'quietRoomEchoLeakCount',
  'halfDuplexFallbackEventCount',
  'doubleTalkTurnCount',
  'localTierADuckingCount',
  'gatheringF0EligibleCount',
  'gatheringGenderCount',
  'systemSampleCount',
] as const;

function validateScorecardShape(
  parsed: Record<string, unknown>,
  filePath: string
): void {
  const fail = (detail: string): never => {
    throw new Error(`Invalid scorecard "${filePath}": ${detail}`);
  };
  if (parsed.schemaVersion !== 1) {
    fail('schemaVersion must equal 1.');
  }
  const metadata = parsed.metadata;
  if (!isRecord(metadata)) {
    fail('metadata must be an object.');
  }
  if (isRecord(metadata)) {
    for (const field of REQUIRED_SCORECARD_METADATA_FIELDS) {
      const value = metadata[field];
      if (typeof value !== 'string' || value.trim().length === 0) {
        fail(`metadata.${field} must be a non-empty string.`);
      }
    }
  }
  const verdict = parsed.verdict;
  if (typeof verdict !== 'string' || !VALID_SCORECARD_VERDICTS.has(verdict)) {
    fail('verdict must be one of "SHIP", "BLOCK", or "INCOMPLETE".');
  }
  const summaryCounts = parsed.summaryCounts;
  if (!isRecord(summaryCounts)) {
    fail('summaryCounts must be an object.');
  }
  if (isRecord(summaryCounts)) {
    for (const field of ['passed', 'failed', 'na'] as const) {
      const value = summaryCounts[field];
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        !Number.isInteger(value) ||
        value < 0
      ) {
        fail(`summaryCounts.${field} must be a non-negative integer.`);
      }
    }
  }
  const metrics = parsed.metrics;
  if (!isRecord(metrics)) {
    fail('metrics must be an object.');
  }
  if (isRecord(metrics)) {
    const perLangSide = metrics.perLangSide;
    if (!Array.isArray(perLangSide)) {
      fail('metrics.perLangSide must be an array.');
    }
    if (Array.isArray(perLangSide)) {
      for (let i = 0; i < perLangSide.length; i += 1) {
        if (!isRecord(perLangSide[i])) {
          fail(`metrics.perLangSide[${i}] must be an object.`);
        }
      }
    }
    for (const field of REQUIRED_NULLABLE_METRIC_FIELDS) {
      const value = metrics[field];
      if (
        value !== null &&
        (typeof value !== 'number' || !Number.isFinite(value))
      ) {
        fail(`metrics.${field} must be a finite number or null.`);
      }
    }
    for (const field of REQUIRED_NUMBER_METRIC_FIELDS) {
      const value = metrics[field];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`metrics.${field} must be a finite number.`);
      }
    }
    const worstThermalState = metrics.worstThermalState;
    if (
      worstThermalState !== null &&
      (typeof worstThermalState !== 'string' ||
        !VALID_THERMAL_STATES.has(worstThermalState))
    ) {
      fail(
        'metrics.worstThermalState must be null or one of "nominal", "fair", "serious", or "critical".'
      );
    }
  }
  const gates = parsed.gates;
  if (!Array.isArray(gates)) {
    fail('gates must be an array.');
  }
  if (Array.isArray(gates)) {
    for (let i = 0; i < gates.length; i += 1) {
      const gate = gates[i];
      if (!isRecord(gate)) {
        fail(`gates[${i}] must be an object.`);
      }
      if (isRecord(gate)) {
        if (typeof gate.id !== 'string' || gate.id.trim().length === 0) {
          fail(`gates[${i}].id must be a non-empty string.`);
        }
        if (typeof gate.label !== 'string' || gate.label.trim().length === 0) {
          fail(`gates[${i}].label must be a non-empty string.`);
        }
        if (
          typeof gate.status !== 'string' ||
          !VALID_GATE_STATUSES.has(gate.status)
        ) {
          fail(
            `gates[${i}].status must be one of "PASS", "FAIL", or "NA".`
          );
        }
      }
    }
  }
}

function readScorecardFile(filePath: string): TabletopScorecard {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read scorecard "${filePath}": ${errorMessage(err)}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Invalid scorecard JSON "${filePath}": ${errorMessage(err)}`
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `Invalid scorecard "${filePath}": expected a JSON object.`
    );
  }
  validateScorecardShape(parsed, filePath);
  return parsed as unknown as TabletopScorecard;
}

function formatManifestSummary(
  manifestPath: string,
  manifest: TabletopCorpusManifest
): string {
  const bySubcorpus = new Map<string, number>();
  const byLang = new Map<string, number>();
  const bySubcorpusLang = new Map<string, number>();
  for (const turn of manifest.turns) {
    bySubcorpus.set(turn.subcorpus, (bySubcorpus.get(turn.subcorpus) ?? 0) + 1);
    byLang.set(turn.lang, (byLang.get(turn.lang) ?? 0) + 1);
    const pairKey = `${turn.subcorpus}/${turn.lang}`;
    bySubcorpusLang.set(pairKey, (bySubcorpusLang.get(pairKey) ?? 0) + 1);
  }
  const sortedEntries = (
    counts: ReadonlyMap<string, number>
  ): Array<[string, number]> =>
    [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    `Manifest OK: ${manifestPath}`,
    `Name: ${manifest.name}`,
    `Turns: ${manifest.turns.length}`,
    'By subcorpus:',
    ...sortedEntries(bySubcorpus).map(
      ([key, count]) => `  ${key}: ${count}`
    ),
    'By language:',
    ...sortedEntries(byLang).map(([key, count]) => `  ${key}: ${count}`),
    'By subcorpus/language:',
    ...sortedEntries(bySubcorpusLang).map(
      ([key, count]) => `  ${key}: ${count}`
    ),
  ];
  return `${lines.join('\n')}\n`;
}

function exitCodeForVerdict(
  verdict: ScorecardVerdict,
  failOnBlock: boolean,
  failOnIncomplete: boolean
): number {
  if (verdict === 'BLOCK' && (failOnBlock || failOnIncomplete)) return 2;
  if (verdict === 'INCOMPLETE' && failOnIncomplete) return 2;
  return 0;
}

function reportParseErrors(
  parsed: ParsedCli,
  stderr: (text: string) => void
): number | null {
  if (parsed.errors.length === 0) return null;
  for (const error of parsed.errors) {
    stderr(`error: ${error}\n`);
  }
  return 1;
}

function runValidateManifest(
  positionals: readonly string[],
  stdout: (text: string) => void,
  stderr: (text: string) => void
): number {
  if (positionals.length > 1) {
    stderr(
      `error: validate-manifest accepts at most one manifest path (got ${positionals.length}).\n`
    );
    return 1;
  }
  const rawPath = positionals[0];
  const manifestPath = rawPath
    ? path.resolve(process.cwd(), rawPath)
    : DEFAULT_MANIFEST_PATH;
  let text: string;
  try {
    text = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    stderr(
      `error: failed to read manifest "${manifestPath}": ${errorMessage(err)}\n`
    );
    return 1;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (err) {
    stderr(
      `error: invalid manifest JSON "${manifestPath}": ${errorMessage(err)}\n`
    );
    return 1;
  }
  const validation = validateCorpusManifest(parsedJson);
  if (!validation.ok) {
    stderr(`Manifest validation FAILED for ${manifestPath}:\n`);
    for (const error of validation.errors) {
      stderr(`  - ${error}\n`);
    }
    return 1;
  }
  stdout(formatManifestSummary(manifestPath, validation.manifest));
  return 0;
}

function runInitManifest(
  parsed: ParsedCli,
  positionals: readonly string[],
  stdout: (text: string) => void,
  stderr: (text: string) => void
): number {
  if (positionals.length > 1) {
    stderr(
      `error: init-manifest accepts at most one destination path (got ${positionals.length}).\n`
    );
    return 1;
  }
  const destinationRaw = cliGetOne(parsed, 'out') ?? positionals[0];
  if (!destinationRaw) {
    stderr(
      'error: init-manifest requires <dest.json> or --out <dest.json>.\n'
    );
    return 1;
  }
  const destinationPath = path.resolve(process.cwd(), destinationRaw);
  const force = cliGetBool(parsed, 'force');
  if (fs.existsSync(destinationPath) && !force) {
    stderr(
      `error: destination already exists: ${destinationPath} (use --force to overwrite)\n`
    );
    return 1;
  }
  try {
    const templateText = fs.readFileSync(DEFAULT_MANIFEST_PATH, 'utf8');
    writeTextFile(destinationPath, templateText);
  } catch (err) {
    stderr(
      `error: failed to initialize manifest at "${destinationPath}": ${errorMessage(err)}\n`
    );
    return 1;
  }
  stdout(`Initialized tabletop manifest at ${destinationPath}\n`);
  return 0;
}

function runCompare(
  parsed: ParsedCli,
  positionals: readonly string[],
  stdout: (text: string) => void,
  stderr: (text: string) => void
): number {
  if (positionals.length !== 0 && positionals.length !== 2) {
    stderr(
      'error: compare requires two scorecard paths, either as --baseline/--candidate or two positionals.\n'
    );
    return 1;
  }
  let baselineRaw = cliGetOne(parsed, 'baseline');
  let candidateRaw = cliGetOne(parsed, 'candidate');
  if (positionals.length === 2) {
    baselineRaw ??= positionals[0];
    candidateRaw ??= positionals[1];
  }
  if (!baselineRaw || !candidateRaw) {
    stderr(
      'error: compare requires both --baseline <base.json> and --candidate <cand.json>.\n'
    );
    return 1;
  }
  const baselinePath = path.resolve(process.cwd(), baselineRaw);
  const candidatePath = path.resolve(process.cwd(), candidateRaw);
  let baseline: TabletopScorecard;
  let candidate: TabletopScorecard;
  try {
    baseline = readScorecardFile(baselinePath);
    candidate = readScorecardFile(candidatePath);
  } catch (err) {
    stderr(`error: ${errorMessage(err)}\n`);
    return 1;
  }

  let report: TabletopComparisonReport;
  let markdown: string;
  try {
    report = compareScorecards(baseline, candidate);
    markdown = renderComparisonMarkdown(report);
  } catch (err) {
    stderr(`error: failed to compare scorecards: ${errorMessage(err)}\n`);
    return 1;
  }

  const outRaw = cliGetOne(parsed, 'out');
  if (outRaw) {
    const outPath = path.resolve(process.cwd(), outRaw);
    try {
      writeJsonFile(outPath, report);
    } catch (err) {
      stderr(
        `error: failed to write comparison JSON "${outPath}": ${errorMessage(err)}\n`
      );
      return 1;
    }
  }
  const markdownOutRaw = cliGetOne(parsed, 'markdown-out');
  if (markdownOutRaw) {
    const markdownPath = path.resolve(process.cwd(), markdownOutRaw);
    try {
      writeTextFile(markdownPath, markdown);
    } catch (err) {
      stderr(
        `error: failed to write comparison Markdown "${markdownPath}": ${errorMessage(err)}\n`
      );
      return 1;
    }
  }
  stdout(markdown);
  return exitCodeForVerdict(
    report.verdict,
    cliGetBool(parsed, 'fail-on-block'),
    cliGetBool(parsed, 'fail-on-incomplete')
  );
}

async function runRun(
  parsed: ParsedCli,
  positionals: readonly string[],
  deps: TabletopCliDeps,
  stdout: (text: string) => void,
  stderr: (text: string) => void
): Promise<number> {
  const sourceFlag = cliGetOne(parsed, 'source');
  if (positionals.length > 1) {
    stderr(
      `error: run accepts at most one source path (got ${positionals.length}).\n`
    );
    return 1;
  }
  if (sourceFlag !== undefined && positionals.length > 0) {
    stderr(
      'error: specify the source path either positionally or with --source, not both.\n'
    );
    return 1;
  }
  const sourceRaw = sourceFlag ?? positionals[0];
  if (!sourceRaw) {
    stderr('error: run requires <sourcePath> or --source <path>.\n');
    return 1;
  }

  const modeRaw = (cliGetOne(parsed, 'mode') ?? 'live_ws').trim();
  if (modeRaw !== 'live_ws' && modeRaw !== 'offline_jsonl') {
    stderr(
      `error: --mode must be "live_ws" or "offline_jsonl" (got "${modeRaw}").\n`
    );
    return 1;
  }
  const mode: 'live_ws' | 'offline_jsonl' =
    modeRaw === 'offline_jsonl' ? 'offline_jsonl' : 'live_ws';

  const wireProtocolRaw = (cliGetOne(parsed, 'wire-protocol') ?? 'kpa1').trim();
  if (wireProtocolRaw !== 'kpa1' && wireProtocolRaw !== 'kpa2') {
    stderr(
      `error: --wire-protocol must be "kpa1" or "kpa2" (got "${wireProtocolRaw}").\n`
    );
    return 1;
  }
  const wireProtocol: TabletopWireProtocol =
    wireProtocolRaw === 'kpa2' ? 'kpa2' : 'kpa1';

  const turnModeRaw = (cliGetOne(parsed, 'turn-mode') ?? 'auto').trim();
  if (turnModeRaw !== 'auto' && turnModeRaw !== 'manual') {
    stderr(
      `error: --turn-mode must be "auto" or "manual" (got "${turnModeRaw}").\n`
    );
    return 1;
  }
  const turnMode: 'auto' | 'manual' =
    turnModeRaw === 'manual' ? 'manual' : 'auto';

  const chunkParse = parseIntFlag(parsed, 'chunk-interval-ms', {
    fallback: 20,
    min: 1,
    max: 200,
  });
  const readyParse = parseIntFlag(parsed, 'ready-timeout-ms', {
    fallback: 15_000,
    min: 1_000,
    max: 120_000,
  });
  const turnTimeoutParse = parseIntFlag(parsed, 'turn-timeout-ms', {
    fallback: 20_000,
    min: 1_000,
    max: 180_000,
  });
  const trailingParse = parseIntFlag(parsed, 'trailing-silence-ms', {
    fallback: 1_200,
    min: 0,
    max: 10_000,
  });
  const turnsOffsetParse = parseIntFlag(parsed, 'turns-offset-ms', {
    fallback: 0,
    min: -3_600_000,
    max: 3_600_000,
  });
  const integerErrors = [
    chunkParse.error,
    readyParse.error,
    turnTimeoutParse.error,
    trailingParse.error,
    turnsOffsetParse.error,
  ].filter((error): error is string => Boolean(error));
  if (integerErrors.length > 0) {
    for (const error of integerErrors) {
      stderr(`error: ${error}\n`);
    }
    return 1;
  }

  const liveModelRaw = cliGetOne(parsed, 'live-model');
  let explicitLiveModel: LiveModelId | undefined;
  if (liveModelRaw !== undefined) {
    const trimmedModel = liveModelRaw.trim();
    if (!isLiveModelId(trimmedModel)) {
      stderr(
        `error: invalid --live-model "${liveModelRaw}"; expected a configured live model id.\n`
      );
      return 1;
    }
    explicitLiveModel = trimmedModel;
  }

  const baselineRaw = cliGetOne(parsed, 'baseline');
  let baselineScorecard: TabletopScorecard | undefined;
  if (baselineRaw !== undefined) {
    const baselinePath = path.resolve(process.cwd(), baselineRaw);
    try {
      baselineScorecard = readScorecardFile(baselinePath);
    } catch (err) {
      stderr(`error: ${errorMessage(err)}\n`);
      return 1;
    }
  }
  const comparisonOutRaw = cliGetOne(parsed, 'comparison-out');
  if (comparisonOutRaw !== undefined && baselineRaw === undefined) {
    stderr(
      'error: --comparison-out requires --baseline <scorecard.json>.\n'
    );
    return 1;
  }

  const turnsRaw = cliGetOne(parsed, 'turns');
  const turnsPath =
    turnsRaw !== undefined ? path.resolve(process.cwd(), turnsRaw) : undefined;
  const sourcePath = path.resolve(process.cwd(), sourceRaw);
  let session;
  try {
    session = ingestTabletopSource(sourcePath, {
      ...(turnsPath !== undefined ? { turnsPath } : {}),
      turnsOffsetMs: turnsOffsetParse.value,
    });
  } catch (err) {
    stderr(`error: ${errorMessage(err)}\n`);
    return 1;
  }

  const liveModelId: LiveModelId =
    explicitLiveModel ??
    session.metadata.defaultLiveModel ??
    DEFAULT_LIVE_MODEL_FALLBACK;

  let scorecard: TabletopScorecard;
  let comparison: TabletopComparisonReport | undefined;
  let markdown: string;
  try {
    const replay = await runTabletopReplay(session, {
      mode,
      wireProtocol,
      liveModelId,
      turnMode,
      withTts: cliGetBool(parsed, 'with-tts'),
      chunkIntervalMs: chunkParse.value,
      readyTimeoutMs: readyParse.value,
      turnTimeoutMs: turnTimeoutParse.value,
      trailingSilenceMs: trailingParse.value,
      ...(deps.replayOptionsOverride ?? {}),
    });
    const enriched = enrichReplayWithErle(replay, session);
    scorecard = buildTabletopScorecard(enriched, baselineScorecard);
    if (baselineScorecard) {
      comparison = compareScorecards(baselineScorecard, scorecard);
    }
    markdown = comparison
      ? renderComparisonMarkdown(comparison)
      : renderScorecardMarkdown(scorecard);
  } catch (err) {
    stderr(`error: ${errorMessage(err)}\n`);
    return 1;
  }

  const outRaw = cliGetOne(parsed, 'out');
  if (outRaw) {
    const outPath = path.resolve(process.cwd(), outRaw);
    try {
      writeJsonFile(outPath, scorecard);
    } catch (err) {
      stderr(
        `error: failed to write scorecard JSON "${outPath}": ${errorMessage(err)}\n`
      );
      return 1;
    }
  }
  const markdownOutRaw = cliGetOne(parsed, 'markdown-out');
  if (markdownOutRaw) {
    const markdownPath = path.resolve(process.cwd(), markdownOutRaw);
    try {
      writeTextFile(markdownPath, markdown);
    } catch (err) {
      stderr(
        `error: failed to write Markdown report "${markdownPath}": ${errorMessage(err)}\n`
      );
      return 1;
    }
  }
  if (comparisonOutRaw && comparison) {
    const comparisonOutPath = path.resolve(process.cwd(), comparisonOutRaw);
    try {
      writeJsonFile(comparisonOutPath, comparison);
    } catch (err) {
      stderr(
        `error: failed to write comparison JSON "${comparisonOutPath}": ${errorMessage(err)}\n`
      );
      return 1;
    }
  }

  stdout(markdown);
  return exitCodeForVerdict(
    comparison?.verdict ?? scorecard.verdict,
    cliGetBool(parsed, 'fail-on-block'),
    cliGetBool(parsed, 'fail-on-incomplete')
  );
}

export async function runTabletopCli(
  argv: string[],
  deps: TabletopCliDeps = {}
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  const command = argv[0];
  if (command === undefined) {
    stderr('error: missing command.\n\nRun with --help for usage.\n');
    return 1;
  }
  if (command === '--help' || command === '-h') {
    stdout(HELP_TEXT);
    return 0;
  }
  const rest = argv.slice(1);

  if (command === 'run') {
    const parsed = parseCliArgs(rest, {
      booleans: [
        'with-tts',
        'fail-on-block',
        'fail-on-incomplete',
        'help',
      ],
      values: [
        'source',
        'mode',
        'wire-protocol',
        'live-model',
        'turn-mode',
        'chunk-interval-ms',
        'ready-timeout-ms',
        'turn-timeout-ms',
        'trailing-silence-ms',
        'turns',
        'turns-offset-ms',
        'baseline',
        'out',
        'markdown-out',
        'comparison-out',
      ],
    });
    if (cliGetBool(parsed, 'help')) {
      stdout(HELP_TEXT);
      return 0;
    }
    const parseErrorCode = reportParseErrors(parsed, stderr);
    if (parseErrorCode !== null) return parseErrorCode;
    return runRun(parsed, parsed.positionals, deps, stdout, stderr);
  }

  if (command === 'compare') {
    const parsed = parseCliArgs(rest, {
      booleans: ['fail-on-block', 'fail-on-incomplete', 'help'],
      values: ['baseline', 'candidate', 'out', 'markdown-out'],
    });
    if (cliGetBool(parsed, 'help')) {
      stdout(HELP_TEXT);
      return 0;
    }
    const parseErrorCode = reportParseErrors(parsed, stderr);
    if (parseErrorCode !== null) return parseErrorCode;
    return runCompare(parsed, parsed.positionals, stdout, stderr);
  }

  if (command === 'validate-manifest') {
    const parsed = parseCliArgs(rest, {
      booleans: ['help'],
      values: [],
    });
    if (cliGetBool(parsed, 'help')) {
      stdout(HELP_TEXT);
      return 0;
    }
    const parseErrorCode = reportParseErrors(parsed, stderr);
    if (parseErrorCode !== null) return parseErrorCode;
    return runValidateManifest(parsed.positionals, stdout, stderr);
  }

  if (command === 'init-manifest') {
    const parsed = parseCliArgs(rest, {
      booleans: ['force', 'help'],
      values: ['out'],
    });
    if (cliGetBool(parsed, 'help')) {
      stdout(HELP_TEXT);
      return 0;
    }
    const parseErrorCode = reportParseErrors(parsed, stderr);
    if (parseErrorCode !== null) return parseErrorCode;
    return runInitManifest(parsed, parsed.positionals, stdout, stderr);
  }

  stderr(
    `error: unknown command "${command}".\n\nRun with --help for usage.\n`
  );
  return 1;
}

async function main(): Promise<void> {
  const code = await runTabletopCli(process.argv.slice(2));
  process.exitCode = code;
}

const isEntryModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryModule) {
  main().catch((err: unknown) => {
    process.stderr.write(`error: ${errorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
