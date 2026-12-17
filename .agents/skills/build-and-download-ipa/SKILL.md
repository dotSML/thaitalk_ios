---
name: build-and-download-ipa
description: >-
  Triggers a fresh GitHub Actions iOS build (ios-ci.yml) on latest origin/main,
  waits for KhuuTests and Release IPA packaging to succeed, publishes the GitHub
  Release / SideStore feed, and downloads and SHA-256 verifies the resulting
  Khuu.ipa into dist/Khuu.ipa. Use when the user asks to build a new IPA, cut a
  fresh iOS build from main, or download the latest main Khuu.ipa for phone
  sideloading.
---

# Build & Download Khuu IPA from Latest `main`

Builds a fresh unsigned Release `Khuu.ipa` from `origin/main` via GitHub Actions
(`.github/workflows/ios-ci.yml`), waits for tests and release publishing to finish,
and downloads + SHA-256 verifies the exact resulting IPA into `dist/Khuu.ipa`.

## Prerequisites

- Authenticated GitHub CLI (`gh auth status`) with `repo` and `workflow` scopes.
- `git` and `python3` available locally.

## Workflow

1. **Check local git state vs. `origin/main`.**
   Run:
   ```bash
   git fetch origin main --quiet
   git status -s
   git rev-list --left-right --count HEAD...origin/main
   ```
   - If the user has uncommitted edits or unpushed commits touching iOS sources
     (`Khuu/`, `KhuuWidgets/`, `KhuuTests/`, `project.yml`) and did not explicitly
     ask to ignore local changes, warn them and ask whether to commit & push
     first or build strictly from `origin/main`.
   - If the user explicitly asked for a build from latest `main` (or the tree
     has no relevant unpushed iOS changes), proceed immediately.

2. **Trigger, watch, and download the IPA with the helper script.**
   Run [build_and_download_ipa.sh](./scripts/build_and_download_ipa.sh) as a
   single background-capable command with `NotificationTimeoutSeconds: 1500`
   (macOS Xcode 26 CI runs typically take 8–15 minutes):
   ```bash
   ./.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh
   ```
   Do **not** poll in a loop while it runs; stop calling tools and wait for the
   task completion notification.

   Useful flags:
   - `--reuse-latest` — skip triggering a new build if a successful `ios-ci.yml`
     run already exists for `origin/main`, and just download its verified IPA.
   - `--no-publish` — build with `publish_release=false` and download the
     `Khuu-ipa` workflow artifact directly without creating a GitHub Release or
     updating SideStore `source.json`.
   - `--dry-run` — inspect `origin/main` and existing workflow runs without
     dispatching or downloading anything.

   What the script does automatically:
   - Fetches `origin/main` and resolves its full 40-char commit SHA and
     `MARKETING_VERSION` directly from `origin/main:project.yml`.
   - Reuses an already-running (`queued`/`in_progress`) `ios-ci.yml` run for
     `origin/main` so it never cancels an active macOS build.
   - Otherwise dispatches `gh workflow run ios-ci.yml --ref main -f publish_release=true`,
     locates the newly created run ID safely (`databaseId` strictly greater than
     pre-dispatch max), and watches it with `gh run watch --interval 15 --exit-status`.
   - Downloads the exact release tag `v<MARKETING_VERSION>-build.<RUN_NUMBER>`
     via `scripts/linux/install_local_ipa.sh` and verifies its SHA-256 against
     `source.json`, saving it to `dist/Khuu.ipa`.

3. **Verify and report.**
   Confirm `dist/Khuu.ipa` exists and report:
   - Built commit SHA (`origin/main`) and GitHub Actions run ID
   - Release tag (e.g. `v1.9.4-build.19`)
   - Local file path (`dist/Khuu.ipa`) with clickable `file://` link, file size,
     and verified SHA-256
   - SideStore feed URL (`https://dotSML.github.io/thaitalk_ios/source.json`)
     when published

## Troubleshooting

- **Workflow run fails (`KhuuTests` or archive error):** inspect the failed step
  logs with:
  ```bash
  gh run view <RUN_ID> --log-failed
  ```
  Report the failing test/compiler error rather than retrying blindly.
- **No `gh` auth / missing `workflow` scope:** run `gh auth status` and ask the
  user to refresh auth with `gh auth refresh -s workflow`.
