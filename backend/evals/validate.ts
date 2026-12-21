import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  cliGetBool,
  cliGetOne,
  parseCliArgs,
} from './lib/cli.ts';
import { loadDataset } from './lib/dataset.ts';
import { loadEvalWavBuffer } from './lib/audio.ts';
import {
  formatOfflineEvalGateResult,
  runOfflineEvalGate,
} from './lib/offlineGate.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const HELP_TEXT = `Khuu eval dataset validator

Usage:
  npm run eval:validate -- [--dataset <dir>] [--check-audio] [--offline-gate]

Options:
  --dataset <dir>   Dataset directory containing cases/*.jsonl and audio/
                    (default: backend/evals; or KHUU_EVAL_DATA_DIR)
  --check-audio     Require every case with an audio path to have a valid
                    16 kHz mono 16-bit PCM WAV file
  --offline-gate    Run the deterministic offline regression gate (dataset
                    schema/hash/pair checks, reference scoring, guardrail
                    false-positive/rejection fixtures, phonetic contracts,
                    adapter invariants; no API keys or network calls)
  --help            Show this help
`;

function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2), {
    booleans: ['check-audio', 'offline-gate', 'help'],
    values: ['dataset'],
  });
  if (cliGetBool(parsed, 'help')) {
    console.log(HELP_TEXT);
    return;
  }
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) console.error(`error: ${error}`);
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
  const datasetDirRaw =
    cliGetOne(parsed, 'dataset') ??
    process.env.KHUU_EVAL_DATA_DIR?.trim() ??
    SCRIPT_DIR;
  const datasetDir = path.resolve(process.cwd(), datasetDirRaw);
  const loaded = loadDataset(datasetDir);
  const errors = [...loaded.errors];

  if (cliGetBool(parsed, 'check-audio')) {
    for (const evalCase of loaded.cases) {
      if (!evalCase.audio) continue;
      const audioPath = path.resolve(datasetDir, evalCase.audio);
      if (!fs.existsSync(audioPath)) {
        errors.push(
          `cases/${evalCase.id}: audio file not found: ${evalCase.audio}`
        );
        continue;
      }
      try {
        loadEvalWavBuffer(fs.readFileSync(audioPath));
      } catch (err) {
        errors.push(
          `cases/${evalCase.id}: invalid audio ${evalCase.audio}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  if (errors.length > 0) {
    console.error(`Dataset validation FAILED for ${datasetDir}:`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exitCode = 1;
    return;
  }

  if (cliGetBool(parsed, 'offline-gate')) {
    const gateResult = runOfflineEvalGate(datasetDir);
    if (!gateResult.ok) {
      console.error(formatOfflineEvalGateResult(gateResult));
      process.exitCode = 1;
      return;
    }
    console.log(formatOfflineEvalGateResult(gateResult));
    return;
  }

  const countBy = (values: string[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const value of values) out[value] = (out[value] ?? 0) + 1;
    return out;
  };
  const pairs = loaded.cases.map((c) =>
    [c.sourceLang, c.targetLang].sort().join('-')
  );
  const directions = loaded.cases.map(
    (c) => `${c.sourceLang}-to-${c.targetLang}`
  );
  const tones = loaded.cases.map((c) => c.tone);
  const statuses = loaded.cases.map((c) => c.expectedStatus ?? 'translated');
  const tags = loaded.cases.flatMap((c) => c.tags);
  const audioCases = loaded.cases.filter((c) => Boolean(c.audio));

  console.log(`Dataset OK: ${datasetDir}`);
  console.log(`Files: ${loaded.files.join(', ')}`);
  console.log(`Cases: ${loaded.cases.length}`);
  console.log(`Hash: ${loaded.hash}`);
  console.log(`Language pairs: ${JSON.stringify(countBy(pairs))}`);
  console.log(`Directions: ${JSON.stringify(countBy(directions))}`);
  console.log(`Tones: ${JSON.stringify(countBy(tones))}`);
  console.log(`Expected status: ${JSON.stringify(countBy(statuses))}`);
  console.log(`Tags: ${JSON.stringify(countBy(tags))}`);
  console.log(`Audio cases: ${audioCases.length}`);
  console.log(
    `Judge-able translated cases: ${
      loaded.cases.filter((c) => (c.expectedStatus ?? 'translated') === 'translated').length
    }`
  );
}

main();
