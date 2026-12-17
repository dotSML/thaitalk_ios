# Eval audio fixtures

Audio cases are optional and only needed for `--tier live` replay. Each case's `audio` field points to a relative `.wav` path inside the dataset directory (for example `audio/th-001.wav`).

Requirements enforced by the harness:

- 16 kHz sample rate
- mono (1 channel)
- 16-bit PCM (`audioFormat = 1`)
- RIFF/WAVE container; extra chunks (LIST/fact/JUNK) are tolerated

Convert an iPhone/m4a/webm recording with ffmpeg:

```bash
ffmpeg -i input.m4a -ac 1 -ar 16000 -sample_fmt s16 audio/<caseId>.wav
```

Recommendations:

- Trim clips to a single utterance with ~100–200 ms of leading/trailing room silence; avoid clipping and normalize volume consistently.
- In manual turn mode (`--turn-mode manual`, default), the harness sends `activityEnd` after the clip; trailing silence inside the clip is optional.
- In auto mode (`--turn-mode auto`), the harness appends `trailingSilenceMs` (default 1200 ms) of silence before `audioStreamEnd` so server-side endpointing can complete the turn.
- Name the WAV after the case `id` so cases and recordings stay easy to match.
- For noise / false-trigger tests, use `"expectedStatus": "noop_noise"` with `"references": []` and a silence/background-noise-only clip.

Verify the dataset and all referenced audio files:

```bash
cd backend
npm run eval:validate -- --check-audio
```
