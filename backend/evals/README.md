# Khuu Translation Eval Harness

A local, single-user evaluation harness for measuring translation quality and latency across Khuu's translation paths before changing prompts, models, memory/glossary handling, or audio pipelines.

Everything lives in `backend/evals/` and reuses production code paths (`translationService.ts`, `liveTranslators/liveTurnPrompts.ts`, `liveBridge.ts`, `translationGuardrail.ts`, `liveModels.ts`). There is no server, database, or new npm dependency.

## Quick start

```bash
cd backend

# 1. Validate / inspect the dataset (no API keys needed)
npm run eval:validate
npm run eval:validate -- --dataset /path/to/my-evals --check-audio

# Offline deterministic regression gate (no API keys, network, or live models)
npx tsx evals/validate.ts --offline-gate
npm run eval:validate -- --offline-gate
npm run eval:validate -- --dataset /path/to/my-evals --offline-gate

# 2. List available variants for a tier
npm run eval -- --list-variants --tier text
npm run eval -- --list-variants --tier live

# 3. Run a fast text-tier baseline (requires GEMINI_API_KEY in env or backend/.env)
npm run eval -- --tier text --variants default --out evals/reports/baseline-text.json

# 4. Change a prompt / model / glossary, then run again and compare
npm run eval -- --tier text --variants polish,native,llm-tts:gemini-4-helium \
  --judge --baseline evals/reports/baseline-text.json \
  --out evals/reports/text-after.json

# 5. Smaller iteration loops
npm run eval -- --tier text --filter-tag numbers,glossary --limit 10 --judge

# 6. Live audio replay through /ws/live-translate (requires SONIOX_API_KEY / GEMINI_API_KEY)
npm run eval -- --tier live --variants soniox_gemini_polish,gemini_live_translate \
  --limit 10 --out evals/reports/live-baseline.json
```

`--variants` accepts comma-separated values and may be repeated. See `--help` for all flags.

## Offline deterministic gate

`evals/validate.ts --offline-gate` runs a fail-fast, network-free regression gate over all three seed datasets (`cases/en-th.jsonl`, `cases/et-th.jsonl`, `cases/personal.jsonl`):

- **dataset-schema**: strict `loadDataset` validation (unknown fields/types, duplicate IDs, references, expected statuses), deterministic reload/hash check, required file presence, pair/direction coverage (`en-th`, `et-th`, both directions), and pair counts.
- **guardrail-false-positive**: every dataset reference plus curated EN/TH/ET safe translations must pass `evaluateTranslationGuardrail`.
- **guardrail-rejections**: explicit fixtures must be rejected with each expected reason (`empty_output`, `length_ratio`, `script_purity`, `meta_commentary`, `parenthetical_gloss`, `repetition_loop`).
- **scorer-references**: every reference translation must deterministically score 1.0 chrF with exact match, script purity, and required/glossary/forbidden term checks passing.
- **scorer-invariants**: curated chrF/normalization/term/script/noop/ET-direction assertions catch scorer regressions independently of provider output.
- **phonetic-contract**: `STRICT_TRANSLATION_RESPONSE_SCHEMA` keeps the `phonetic`/`alternatives` fields, and `parseTranslationResponse`/`safeParseJsonObject` phonetic parsing stays deterministic; `enrichThaiPhonetics` remains exported without calling it.
- **adapter-registry**: default text/live variant selection, `apple_offline` rejection, and live model IDs stay intact.

The gate exits non-zero and lists all check failures in a deterministic format. Use it in CI as a fast, API-key-free prerequisite to any live provider eval run.

> **Scope of `eval:gate`:** it validates dataset schema/coverage, guardrail false-positive/rejection behavior, and deterministic scorer invariants (including SEA third-language/wrong-script rejection, Finnish-leakage rejection, and Thai gender-particle mismatches). It does **not** measure live translation quality or provider prompt/model regressions. Live translation quality requires the provider-backed eval with judging, e.g. `npm run eval -- --judge` (plus `--baseline` for regression gating).

## Tiers

| Tier | What it evaluates | Input | API keys |
|---|---|---|---|
| **text** (default) | MT stage with known transcript: native schema-locked translation, register polish, and LLM streaming turn translation (production prompt builder) | `sourceText` + context/profile/memory | Gemini (Anthropic for `claude-haiku-5-5`, OpenRouter for `gpt-6-luna-fast`) |
| **live** | End-to-end ASR → VAD/endpointing → MT (+ optional TTS latency) through the real `/ws/live-translate` server | 16 kHz mono PCM16 WAV streamed in real time | Soniox / Gemini / Anthropic / OpenRouter depending on variant |

Notes:

- **Audio-only server pipelines** (`soniox_sts_v6`, `soniox-direct`, `gemini_live_translate`, `gemini-4-live`) can only be evaluated in `--tier live`. In text tier they are rejected with a hint.
- `soniox_gemini_polish` in text tier is represented by the `polish:*` variant, which evaluates only the MT polish stage with a known source transcript; use `--tier live` for its full Soniox ASR + polish pipeline.
- **`apple_offline`** runs on-device in the iOS app (`Translation` / `SpeechAnalyzer`) and cannot run in this Node harness. It is rejected in both tiers with an explanation.

## Dataset format

Cases live in `cases/*.jsonl` (one JSON object per line). Every field is strictly validated — unknown fields and wrong types fail with `cases/<file>:<line>`.

```json
{
  "id": "th-014-curry-too-spicy",
  "sourceLang": "th",
  "sourceText": "อร่อยมากเลยนะ แต่ว่าผัดเผ็ดเผ็ดไปหน่อย",
  "references": ["It's really delicious, but the curry is a bit too spicy."],
  "requiredTerms": [],
  "forbiddenTerms": [],
  "tone": "couple",
  "speakerGender": "female",
  "tags": ["short", "particles", "dining"],
  "context": [
    { "speaker": "en", "originalText": "How is the food?", "translatedText": "อาหารเป็นยังไงบ้าง" }
  ],
  "speakerMemory": { "vocabulary": ["Ploy"], "corrections": [] },
  "partnerProfile": {
    "politeParticle": "kha",
    "register": "casual",
    "customGlossary": { "kreng jai": "เกรงใจ" }
  },
  "sessionGlossary": "",
  "scenePreset": "dining",
  "audio": "audio/th-014.wav",
  "notes": "Draft seed case — review wording."
}
```

Fields:

- **Required**: `id` (`[a-z0-9][a-z0-9-]{1,63}`), `sourceLang` (`en|th|et`), `sourceText`, `references` (1–5 strings for translated cases; optional/empty for `noop_*` cases).
- **Direction**: supported pairs are English↔Thai and Estonian↔Thai. `partnerLanguage` defaults to `et` for Estonian sources and `en` otherwise; Thai sources targeting Estonian must set `partnerLanguage: "et"` (or an explicit `targetLang`). `targetLang` is otherwise derived and validated for consistency.
- **Scoring hints**: `requiredTerms` (normalized boundary-aware matching; names, digits, glossary values), `forbiddenTerms`, `expectedStatus` (`translated` default, `noop_noise`, `noop_same_language`), `tags`.
- **Prompt context**: `tone` (`couple` default, `casual`, `polite`), `speakerGender` plus optional `enSpeakerGender`/`thSpeakerGender` (default: source speaker gender applies to their language, other side `neutral`), `enSpeakerName`/`thSpeakerName`, `context` (recent turns), `speakerMemory` (`vocabulary`, `corrections`; missing correction `id` gets `corr-N`), `partnerProfile` (defaults `politeParticle: none`, `register: casual`, empty `customGlossary`), `sessionGlossary`, `scenePreset`.
- **Live audio**: `audio` relative path inside the dataset directory (no `..`), `.wav`; must be 16 kHz mono 16-bit PCM WAV.

The seed dataset is intentionally marked as editable drafts and currently contains **171 cases / 175 references**: `cases/en-th.jsonl` (63 cases), `cases/et-th.jsonl` (67 cases), and `cases/personal.jsonl` (41 cases). It includes EN/ET↔TH dialogue, colloquial Thai particles (`อ่ะ`, `เหรอ`, `จริงดิ`, `ป่ะ`, `หรอก`, `เนอะ`, `นะคะ`/`นะครับ`), short conversational Thai replies (`ได้`, `ไม่เอา`, `เดี๋ยวมา`, `อิ่มแล้ว`, `ไม่เป็นไร`, `รอแป๊บ`, `ครับ`), and Thai+English code-switching (`location`, `Starbucks`, `เช็กบิล`) for both TH→EN and TH→ET. Replace `references` with your preferred wording and add real phrases from your conversations; real cases are the most valuable.

### Personal datasets and privacy

Use `--dataset <dir>` or `KHUU_EVAL_DATA_DIR` to keep personal cases and recordings outside the repo:

```
my-evals/
  cases/*.jsonl
  audio/*.wav
```

Reports are written to `backend/evals/reports/` by default (gitignored) and contain transcripts and model outputs. Audio/transcripts are sent only to the providers configured for the selected variants/judge.

### Audio fixtures

See `audio/README.md`. Convert recordings with:

```bash
ffmpeg -i input.m4a -ac 1 -ar 16000 -sample_fmt s16 audio/<caseId>.wav
```

Validate with `npm run eval:validate -- --check-audio`.

## Variants

Text tier:

- `native[:model]` — `generateNativeTranslation` (REST translate / fallback path; default model `gemini-3.5-flash-lite`).
- `polish[:model]` — `polishRegisterTranslation` (register-polish stage; default model `gemini-3.5-flash-lite`).
- `llm-tts:<liveModelId>` — production `buildLiveLlmTurnPrompts` + `streamLiveTextTranslation` for `gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`.
- Aliases: `default` = `polish`, `native`, `llm-tts:gemini-4-helium`; `all` = native/polish + every `llm-tts` model.

Live tier: any server-runnable `LiveModelId` (`soniox_gemini_polish`, `soniox_sts_v6`, `soniox-direct`, `gemini_live_translate`, `gemini-4-live`, `gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`). Alias `default` = `soniox_gemini_polish`; `all` = all except `apple_offline`.

## Scoring

Deterministic checks (always on, per case):

- **Guardrail**: production `evaluateTranslationGuardrail` (plus captured server `guardrail_event`s in live tier).
- **Status**: must match `expectedStatus`; translated cases require non-empty output.
- **Required terms / glossary terms**: NFC normalization, lowercase, Thai digit normalization, Latin/digit boundary-aware matching, Thai substring matching. `partnerProfile.customGlossary` values are checked separately as glossary recall.
- **Forbidden terms / meta phrases**: must be absent.
- **Target script**: Thai output must contain Thai script; English/Estonian output must contain Latin letters.
- **Reference similarity**: normalized exact match + **chrF** (character n-gram F-score, order 6, beta=2) against the best reference. Reported over translated cases only.
- **Live ASR** (translated live cases): normalized WER and CER against `sourceText`.
- **Latency/telemetry**: wall duration per call, streaming TTFT, live end-of-speech-to-first-output/complete latency, server telemetry (`sttLagMs`, `mtTtftMs`, `e2eMs`, `firstAudioLatencyMs`, `rtf`, etc.), error/timeout/empty-turn rates.

Optional LLM judge (`--judge`, or implied by `--judge-model` / `--judge-provider`):

- Default model prefers cross-family `claude-haiku-5-5` when `ANTHROPIC_API_KEY` is configured, otherwise `gemini-4-helium`; override with `--judge-model <apiModelId>` and `--judge-provider gemini|anthropic`.
- Schema-locked JSON with `temperature: 0`: `accuracy`, `naturalness`, `toneFit` (1–5), `meaningPreserved`, `criticalError`, `issues[]`, `rationale`. `passed = !criticalError && accuracy >= 4`.
- Judge sees the full case context (tone, profile, glossary, memory, context, required/forbidden terms) and reference translations.
- Malformed judge responses are recorded as `judgeError`, never as translation failures.
- Judge scores are model opinions and can be noisy; spot-check rationales, avoid judging a model with itself when possible, and prefer `--repeats` or cross-family judging for close decisions. `--judge` is skipped for `noop_*` cases and empty/guardrail-rejected attempts.

## Reports and baseline workflow

Each run writes:

- `*.json` — full metadata (git SHA/dirty flag, dataset hash, variant specs, judge config, flags, key presence booleans), per-case attempts/scores, and aggregates.
- `*.md` — summary tables (overall + slices by language pair, direction, tone, tag), error lists, failed deterministic checks, judge critical errors, skipped cases.
- `*-comparison.json` when `--baseline` is supplied.

Baseline comparison flags regressions (deterministic pass → fail, new attempt error, judge accuracy drop ≥ 1 point, new judge critical error, chrF drop ≥ 0.03, newly missing required term) and improvements (mirror cases), plus added/removed cases. `--fail-on-regression` exits non-zero if any regression is reported.

Notes on interpretation:

- `--concurrency` only parallelizes text-tier tasks (live replay is always sequential and real-time for latency fidelity).
- `--repeats` repeats each case; multi-repeat outcomes are aggregated per case in baseline comparison (pass = all repeats pass).
- Providers are non-deterministic; small chrF/judge differences can be noise. Prefer meaningful deltas and multiple runs before changing defaults.
- Report `metadata` records model specs and dataset hash so runs are comparable.

## Live audio replay details

- Starts an in-process HTTP + WebSocket server on `127.0.0.1` using production `attachLiveTranslateWebSocket` with auth verification disabled for local replay.
- Connects with the real protocol (`sessionInit`, audio frames, `activityStart`/`activityEnd`, `audioStreamEnd`) and streams WAV PCM16 in 20 ms chunks at real-time pace.
- Defaults: `turnMode=manual` (deterministic single-utterance turns), `textOnly=1` (no TTS generation). Use `--with-tts` to measure TTS first-audio latency; use `--turn-mode auto` with `--trailing-silence-ms` to exercise endpointing and noise/false-trigger cases (`expectedStatus: noop_noise` with silence/noise-only WAV).
- Per-case timeout (`--timeout-ms`, default 20 s) waits for `turnComplete`; fatal server `error` frames are classified as `config`/`timeout`/`provider_error`.
- Cases without an audio file are listed under `Skipped`.
- `--with-tts` and live models consume paid API calls and real time; use `--filter-tag`/`--limit` for quick loops.

## Outcome categories

Attempt errors are recorded per case and never abort the run unless `--fail-fast`:

`guardrail`, `config` (missing/invalid key), `timeout`, `provider_error`, `missing_audio`, `protocol_error`, `unknown`.

## Harness layout

```
backend/evals/
  run.ts                    # main CLI
  validate.ts               # dataset validator / coverage summary / --offline-gate
  cases/*.jsonl             # seed dataset
  audio/README.md           # recording conversion instructions
  lib/
    cli.ts                  # argument parsing
    types.ts
    normalize.ts            # NFC, Thai digits, boundary-aware matching, tokenization, edit distance
    audio.ts                # RIFF/WAVE validation
    dataset.ts              # strict JSONL validation + hashing
    scorers.ts              # chrF, deterministic checks, WER/CER
    offlineGate.ts          # fail-fast offline dataset/scorer/guardrail/phonetic gate
    judge.ts                # LLM judge prompt/schema/parser
    report.ts               # aggregates, slices, markdown, baseline diff
    runner.ts               # orchestration (variants/cases/repeats/errors)
    adapters/
      index.ts              # variant registry & selection
      textAdapters.ts       # native / polish / llm-tts adapters
      liveAdapter.ts        # in-process server + real-time WAV replay
    *.test.ts               # harness unit tests (mocked clients + scripted WS server)
  reports/                  # generated reports (gitignored)
```

Run harness checks with the backend suite:

```bash
cd backend
npm run lint
npm test
```

All deterministic harness tests run without API keys. Real-provider evals are manual only and are not part of CI.

## Not in v1

- `apple_offline` / iOS device-side evaluation.
- `/api/translate`, `/api/voice-turn` HTTP transport adapters (Tier 1 already calls the same underlying functions).
- Deterministic provider record/replay fixtures and blind pairwise judge mode.
