---
name: build-and-download-ipa
description: >-
  Cuts a fresh Khuu iOS release: bumps MARKETING_VERSION in project.yml, stages
  and commits all local changes, pushes origin/main, waits for the GitHub Actions
  ios-ci.yml run to pass KhuuTests and package the Release IPA, publishes the
  GitHub Release / SideStore feed, and downloads and SHA-256 verifies the
  resulting Khuu.ipa into dist/Khuu.ipa. Use when the user asks to build a new
  IPA, cut a release, bump the version and download the IPA, or sideload the
  latest main Khuu.ipa.
---

# Release, Build & Download Khuu IPA from `main`

Runs the release flow: bumps the patch `MARKETING_VERSION` in `project.yml` and
the backend version in `backend/package.json` (or uses an explicit `--version`),
commits **everything** currently staged and unstaged on `main`, pushes to
`origin/main`, dispatches the publishing run of `.github/workflows/ios-ci.yml`
(main pushes only build artifacts), waits for the Linux verification and macOS
build/test jobs to pass, publishes the Release/SideStore feed, and downloads +
SHA-256 verifies the exact IPA into `dist/Khuu.ipa`.

## Prerequisites

- Authenticated GitHub CLI (`gh auth status`) with `repo` and `workflow` scopes.
- `git` and `python3` available locally.
- Current branch is `main` (override with `KHUU_RELEASE_BRANCH` only when
  intentionally releasing another branch) and `origin/main` is not ahead of
  local `main`. The helper refuses to run if local `main` is behind; run
  `git pull --ff-only` first.
- The user understands the default flow commits all local changes and pushes
  them to `main`. Use `--dry-run` to preview the version bump/commit/push plan,
  or `--no-commit` to build the existing `origin/main` without committing.

## Workflow

1. **Check prerequisites and working tree briefly.**
   ```bash
   gh auth status
   git status -s
   git rev-parse --abbrev-ref HEAD
   ```
   Ensure you are on `main`. The helper commits every local change (tracked,
   unstaged, and untracked but non-ignored) under a release commit, so surface
   anything unexpected before running.

2. **Run the release + build + download helper script.**
   Run [build_and_download_ipa.sh](./scripts/build_and_download_ipa.sh) as a
   single background-capable command with `NotificationTimeoutSeconds: 1500`
   (macOS Xcode 26 CI runs typically take 8–15 minutes):
   ```bash
   ./.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh
   ```
   Do **not** poll in a loop while it runs; stop calling tools and wait for the
   task completion notification.

   Useful flags:
   - `--version 1.9.62` — use an explicit release version instead of bumping the
     patch component.
   - `--no-bump` — commit/push local changes without changing `MARKETING_VERSION`.
   - `--no-commit` — legacy build-only mode: skip bump/commit/push and build the
     current `origin/main`.
   - `--no-publish` — build without publishing a GitHub Release/SideStore feed;
     implies `--no-commit` and downloads the `Khuu-ipa` workflow artifact.
   - `--reuse-latest` — reuse a successful `ios-ci.yml` run for the target commit
     when available.
   - `--dry-run` — print the release/build plan without bumping, committing,
     pushing, dispatching, or downloading anything.

   What the script does automatically (default release mode):
   - Parses `MARKETING_VERSION` from `project.yml` and bumps the patch component
     (e.g. `1.9.61` → `1.9.62`), syncing `backend/package.json` and
     `backend/package-lock.json`, or applies `--version`/`--no-bump`.
   - Stages all local changes with `git add -A`, commits with
     `chore(release): v<new-version>`, and pushes `HEAD:main` to `origin`.
   - Dispatches `ios-ci.yml` via `workflow_dispatch` with
     `publish_release=true` for the new commit; main pushes alone only build and
     upload the IPA artifact, and publishing is gated on the Linux contract /
     backend verification job plus macOS build/test jobs.
   - Waits for the dispatched run and downloads the exact release tag
     `v<MARKETING_VERSION>-build.<RUN_NUMBER>` via
     `scripts/linux/install_local_ipa.sh` (strict SHA-256 verification against
     `source.json`), saving it to `dist/Khuu.ipa`.

3. **Verify and report.**
   Confirm `dist/Khuu.ipa` exists and report:
   - Bumped version and release commit SHA (and that the working tree is clean)
   - GitHub Actions run ID and release tag (e.g. `v1.9.62-build.20`)
   - Local file path (`dist/Khuu.ipa`) with clickable `file://` link, file size,
     and verified SHA-256
   - SideStore feed URL (`https://dotSML.github.io/thaitalk_ios/source.json`)
     when published

## Troubleshooting

- **Push rejected / local `main` behind `origin/main`:** run
  `git pull --ff-only` and rerun the helper; it will bump from the updated
  version and create a new release commit.
- **Workflow run fails (`KhuuTests` or archive error):** the release commit has
  already been pushed. Inspect logs with:
  ```bash
  gh run view <RUN_ID> --log-failed
  ```
  Report the failing test/compiler error rather than retrying blindly. After
  fixing, rerun the helper to bump again and push the fix.
- **No `gh` auth / missing `workflow` scope:** run `gh auth status` and ask the
  user to refresh auth with `gh auth refresh -s workflow`.
