---
name: build-and-download-ipa
description: >-
  Cuts a fresh Khuu iOS + backend release: bumps MARKETING_VERSION in project.yml
  and backend version files, stages and commits all local changes, pushes
  origin/main, waits for ios-ci.yml to test/package/publish and downloads +
  SHA-256 verifies dist/Khuu.ipa, then checks whether the deployed backend
  needs updating; if backend image inputs changed it builds/pushes the immutable
  backend Docker image, rolls out deployment/khuu, and verifies rollout/health.
  Use when the user asks to build a new IPA, cut a release, bump the version and
  download the IPA, sideload the latest main Khuu.ipa, or build/deploy the
  backend with the release.
---

# Release, Build & Download Khuu IPA + Deploy Backend from `main`

Runs the release flow: bumps the patch `MARKETING_VERSION` in `project.yml` and
the backend version in `backend/package.json` (or uses an explicit `--version`),
commits **everything** currently staged and unstaged on `main`, pushes to
`origin/main`, dispatches the publishing run of `.github/workflows/ios-ci.yml`
(main pushes only build artifacts), waits for the Linux verification and macOS
build/test jobs to pass, publishes the Release/SideStore feed, and downloads +
SHA-256 verifies the exact IPA into `dist/Khuu.ipa`. It also checks whether the
backend image inputs changed since the image currently running in Kubernetes; if
they did, it builds/pushes the immutable `docker.io/stenml/khuu:sha-<short-sha>`
image (plus `latest`), pins `deployment/khuu` to that tag over SSH, waits for the
rollout, and verifies `/api/health` and `/api/ready`.

## Prerequisites

- Authenticated GitHub CLI (`gh auth status`) with `repo` and `workflow` scopes.
- `git`, `python3`, and `curl` available locally.
- Current branch is `main` (override with `KHUU_RELEASE_BRANCH` only when
  intentionally releasing another branch) and `origin/main` is not ahead of
  local `main`. The helper refuses to run if local `main` is behind; run
  `git pull --ff-only` first.
- Passwordless SSH access to the Kubernetes host (`stenmladm@10.73.20.20` by
  default) with `kubectl` permissions for `deployment/khuu` in namespace `khuu`.
  Override with `KHUU_BACKEND_DEPLOY_HOST` (plus `KHUU_BACKEND_NAMESPACE`,
  `KHUU_BACKEND_DEPLOYMENT`, `KHUU_BACKEND_CONTAINER` if needed).
- A running Docker daemon (`docker info`) authenticated to Docker Hub
  (`docker login`) with push access to `docker.io/stenml/khuu` (override with
  `KHUU_BACKEND_IMAGE_REPO`). The helper uses local Docker push so backend
  deployment does not depend on GitHub Actions Docker Hub secrets.
- The user understands the default flow commits all local changes and pushes
  them to `main`. Use `--dry-run` to preview the version bump/commit/push and
  backend check/deploy plan, or `--no-commit` to build the existing
  `origin/main` without committing or deploying the backend.

## Workflow

1. **Check prerequisites and working tree briefly.**
   ```bash
   gh auth status
   git status -s
   git rev-parse --abbrev-ref HEAD
   ```
   Ensure you are on `main`. The helper commits every local change (tracked,
   unstaged, and untracked but non-ignored) under a release commit, so surface
   anything unexpected before running. Confirm backend access before running:

   ```bash
   ssh -o BatchMode=yes stenmladm@10.73.20.20 \
     'kubectl -n khuu get deployment khuu -o jsonpath="{.spec.template.spec.containers[0].image}"; echo'
   docker info >/dev/null
   ```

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
   - `--no-commit` — legacy build-only mode: skip bump/commit/push and backend
     deploy, and build the current `origin/main`.
   - `--no-publish` — build without publishing a GitHub Release/SideStore feed;
     implies `--no-commit` and skips backend deploy; downloads the `Khuu-ipa`
     workflow artifact.
   - `--profile sideload|signed` — choose the entitlements profile forwarded to
     `ios-ci.yml` as `build_profile` (default: `sideload`). `sideload` applies the
     empty `Khuu/App/Khuu.Sideload.entitlements` (Free Apple ID / SideStore /
     iloader safe); `signed` keeps the full `Khuu/App/Khuu.entitlements` App
     Groups + CarPlay entitlements and `KhuuWidgets/KhuuWidgets.entitlements`.
     Can also be set with `KHUU_BUILD_PROFILE`, or `SIDELOAD_PROFILE=true|false`
     when `KHUU_BUILD_PROFILE` is unset (`true` → sideload, `false` → signed).
   - `--reuse-latest` — reuse a successful `ios-ci.yml` run for the target commit
     when available.
   - `--dry-run` — print the release/build plan (including the backend check and
     conditional build/deploy) without bumping, committing, pushing, dispatching,
     or downloading anything.

   What the script does automatically (default release mode):
   - Parses `MARKETING_VERSION` from `project.yml` and bumps the patch component
     (e.g. `1.9.61` → `1.9.62`), syncing `backend/package.json` and
     `backend/package-lock.json`, or applies `--version`/`--no-bump`.
   - Stages all local changes with `git add -A`, commits with
     `chore(release): v<new-version>`, and pushes `HEAD:main` to `origin`.
   - Dispatches `ios-ci.yml` via `workflow_dispatch` with
     `publish_release=true` and `build_profile=<sideload|signed>` (default
     `sideload`) for the new commit; main pushes alone only build and upload the
     IPA artifact, and publishing is gated on the Linux contract / backend
     verification job plus macOS build/test jobs. Sideload builds override
     `CODE_SIGN_ENTITLEMENTS` with the empty sideload plist; signed builds leave
     the full signed entitlements in place while CI still archives unsigned for
     packaging/verification.
   - Waits for the dispatched run and downloads the exact release tag
     `v<MARKETING_VERSION>-build.<RUN_NUMBER>` via
     `scripts/linux/install_local_ipa.sh` (strict SHA-256 verification against
     `source.json`), saving it to `dist/Khuu.ipa`.
   - In default release mode, checks the backend after dispatching the iOS
     run: queries the currently deployed image from
     `deployment/khuu` on the Kubernetes host, resolves its `sha-<short>` (or
     release tag) to a git commit, and compares backend image-affecting paths
     (`Dockerfile`, `.dockerignore`, `server.ts`, `server/**`,
     `tsconfig.json`, and `package.json`/`package-lock.json` ignoring
     version-only sync) between that deployed commit and the release
     commit. If the deployed commit cannot be resolved, it fails safe and
     treats the backend as needing an update.
   - If the backend is unchanged, skips backend build/deploy and reports why. If
     it changed, reuses the immutable `docker.io/stenml/khuu:sha-<short-sha>`
     image if already published; otherwise builds locally from the release
     commit (using `backend/scripts/ci/smoke_container.sh` when the worktree is
     clean at the target commit for full container smoke checks) and pushes the
     immutable `sha-<short-sha>` tag plus `latest` to Docker Hub.
   - Pins `deployment/khuu` container `khuu` to the immutable image tag over
     SSH, waits for `kubectl rollout status`, and verifies both
     `https://khuu.sml.ee/api/health` and `https://khuu.sml.ee/api/ready`. The
     previous immutable image tag is printed for rollback if rollout or health
     verification fails.

3. **Verify and report.**
   Confirm `dist/Khuu.ipa` exists and report:
   - Bumped version and release commit SHA (and that the working tree is clean)
   - Build profile used (`sideload` or `signed`) and entitlement file
   - GitHub Actions run ID and release tag (e.g. `v1.9.62-build.20`)
   - Local file path (`dist/Khuu.ipa`) with clickable `file://` link, file size,
     and verified SHA-256
   - SideStore feed URL (`https://dotSML.github.io/thaitalk_ios/source.json`)
     when published
   - Backend result: either skipped with reason (already deployed / no
     image-affecting backend changes) or deployed immutable image tag, previous
     image, and rollout/health verification status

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
- **Backend SSH/kubectl check fails:** verify
  `ssh -o BatchMode=yes stenmladm@10.73.20.20 'kubectl -n khuu get deploy/khuu'`
  and override `KHUU_BACKEND_DEPLOY_HOST` / namespace / deployment env vars if
  the cluster location changed. The release commit may already be pushed.
- **Docker build/push fails:** confirm `docker info` works and run
  `docker login` with push access to `stenml/khuu`; test the image locally with
  `bash backend/scripts/ci/smoke_container.sh docker.io/stenml/khuu:sha-<short-sha>`
  before rerunning the helper.
- **Backend rollout or health/readiness check fails:** inspect
  `ssh stenmladm@10.73.20.20 'kubectl -n khuu get pods,deploy -o wide'` and pod
  logs. Roll back by pinning the deployment to the previous immutable image:
  ```bash
  ssh stenmladm@10.73.20.20 \
    'kubectl -n khuu set image deployment/khuu khuu=docker.io/stenml/khuu:sha-<previous-short> && kubectl -n khuu rollout status deployment/khuu'
  ```
- **No `gh` auth / missing `workflow` scope:** run `gh auth status` and ask the
  user to refresh auth with `gh auth refresh -s workflow`.
