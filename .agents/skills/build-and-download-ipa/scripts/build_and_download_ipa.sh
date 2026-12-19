#!/usr/bin/env bash
# Release flow: bumps MARKETING_VERSION in project.yml and backend/package.json,
# commits all local changes, pushes to origin/main, dispatches the publishing
# ios-ci.yml run, and downloads + SHA-256 verifies dist/Khuu.ipa.
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
GH_REPO="${KHUU_GH_REPO:-dotSML/thaitalk_ios}"
BRANCH="${KHUU_RELEASE_BRANCH:-main}"
WORKFLOW_FILE="ios-ci.yml"
OUT_DIR="${REPO_ROOT}/dist"

RELEASE_MODE="true"
NO_BUMP="false"
EXPLICIT_VERSION=""
REUSE_LATEST="false"
PUBLISH_RELEASE="true"
DRY_RUN="false"

usage() {
  cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Default release flow:
  1. Bumps patch MARKETING_VERSION in project.yml and backend/package.json
     (unless --no-bump/--version).
  2. Stages and commits ALL local changes to '${BRANCH}'.
  3. Pushes '${BRANCH}' to origin, then dispatches ios-ci.yml with
     publish_release=true for the new commit.
  4. Waits for the dispatched workflow run, then downloads + SHA-256 verifies
     the resulting IPA into:
       ${OUT_DIR}/Khuu.ipa

Options:
  --version X.Y.Z   Use an explicit release version instead of bumping the patch
  --no-bump         Commit/push local changes without changing MARKETING_VERSION
  --no-commit       Legacy build-only mode: do not bump, commit, or push; build
                    the current origin/${BRANCH} instead
  --no-publish      Build without publishing a GitHub Release/SideStore feed
                    (implies --no-commit; dispatches workflow_dispatch artifact build)
  --reuse-latest    Reuse the latest succeeded ios-ci.yml run for the target commit
                    instead of dispatching a new build
  --dry-run         Print the release/build plan without committing, pushing,
                    dispatching, or downloading anything
  -h, --help        Show this help message

Environment overrides:
  KHUU_GH_REPO        GitHub repository in owner/name format (default: dotSML/thaitalk_ios)
  KHUU_RELEASE_BRANCH Release branch to commit/push and build (default: main)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-commit)
      RELEASE_MODE="false"
      shift
      ;;
    --no-bump)
      NO_BUMP="true"
      shift
      ;;
    --version)
      if [[ $# -lt 2 || -z "${2}" ]]; then
        echo "ERROR: --version requires a value like 1.9.62." >&2
        exit 1
      fi
      EXPLICIT_VERSION="$2"
      shift 2
      ;;
    --no-publish)
      PUBLISH_RELEASE="false"
      RELEASE_MODE="false"
      shift
      ;;
    --reuse-latest)
      REUSE_LATEST="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option '$1'." >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -n "${EXPLICIT_VERSION}" && ! "${EXPLICIT_VERSION}" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
  echo "ERROR: --version must be 1-3 dot-separated numeric components (e.g. 1.9.62)." >&2
  exit 1
fi
if [[ -n "${EXPLICIT_VERSION}" && "${NO_BUMP}" == "true" ]]; then
  echo "ERROR: --version and --no-bump cannot be combined." >&2
  exit 1
fi
if [[ "${RELEASE_MODE}" != "true" && ( -n "${EXPLICIT_VERSION}" || "${NO_BUMP}" == "true" ) ]]; then
  echo "ERROR: --version/--no-bump require the release flow (do not combine with --no-commit/--no-publish)." >&2
  exit 1
fi

for cmd in git gh python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: Required command '${cmd}' not found in PATH." >&2
    exit 1
  fi
done

if ! gh auth status >/dev/null 2>&1; then
  echo "ERROR: GitHub CLI is not authenticated. Run 'gh auth login' first." >&2
  exit 1
fi

read_marketing_version() {
  python3 - "$1" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
m = re.search(
    r'^\s*MARKETING_VERSION:\s*"?([0-9]+(?:\.[0-9]+){0,2})"?',
    text,
    re.M,
)
if not m:
    raise SystemExit(f"ERROR: Could not parse MARKETING_VERSION from {path}")
print(m.group(1))
PY
}

bump_version() {
  python3 - "$1" <<'PY'
import sys
parts = [int(p) for p in sys.argv[1].split(".")]
while len(parts) < 3:
    parts.append(0)
parts[2] += 1
print(".".join(str(p) for p in parts[:3]))
PY
}

set_marketing_version() {
  python3 - "$1" "$2" <<'PY'
import re, sys
path, version = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
pattern = r'^(\s*MARKETING_VERSION:\s*)"?[0-9]+(?:\.[0-9]+){0,2}"?'
updated, count = re.subn(
    pattern,
    lambda m: f'{m.group(1)}"{version}"',
    text,
    count=1,
    flags=re.M,
)
if count != 1:
    raise SystemExit(f"ERROR: Could not update MARKETING_VERSION in {path}")
open(path, "w", encoding="utf-8").write(updated)
PY
}

set_backend_version() {
  local repo_root="$1"
  local version="$2"
  python3 - "${repo_root}/backend/package.json" "${repo_root}/backend/package-lock.json" "${version}" <<'PY'
import json, pathlib, sys

pkg_path = pathlib.Path(sys.argv[1])
lock_path = pathlib.Path(sys.argv[2])
version = sys.argv[3]

if pkg_path.is_file():
    doc = json.loads(pkg_path.read_text(encoding="utf-8"))
    doc["version"] = version
    pkg_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")

if lock_path.is_file():
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    lock["version"] = version
    packages = lock.get("packages")
    if isinstance(packages, dict) and isinstance(packages.get(""), dict):
        packages[""]["version"] = version
    lock_path.write_text(json.dumps(lock, indent=2) + "\n", encoding="utf-8")
PY
}

if [[ "${RELEASE_MODE}" == "true" ]]; then
  CURRENT_BRANCH="$(git -C "${REPO_ROOT}" symbolic-ref --quiet --short HEAD || true)"
  if [[ "${CURRENT_BRANCH}" != "${BRANCH}" ]]; then
    echo "ERROR: Release flow must run on branch '${BRANCH}' (currently '${CURRENT_BRANCH:-detached HEAD}')." >&2
    exit 1
  fi

  CURRENT_VERSION="$(read_marketing_version "${REPO_ROOT}/project.yml")"
  if [[ "${NO_BUMP}" == "true" ]]; then
    NEW_VERSION="${CURRENT_VERSION}"
  elif [[ -n "${EXPLICIT_VERSION}" ]]; then
    NEW_VERSION="${EXPLICIT_VERSION}"
  else
    NEW_VERSION="$(bump_version "${CURRENT_VERSION}")"
  fi

  echo "==> Release mode: MARKETING_VERSION ${CURRENT_VERSION} -> ${NEW_VERSION} on ${BRANCH}"

  if [[ "${DRY_RUN}" == "true" ]]; then
    if [[ "${NO_BUMP}" == "true" ]]; then
      echo "[DRY-RUN] Would keep MARKETING_VERSION=${CURRENT_VERSION}."
    else
      echo "[DRY-RUN] Would update MARKETING_VERSION in project.yml to ${NEW_VERSION}."
    fi
    echo "[DRY-RUN] Would stage ALL local changes: git add -A"
    echo "[DRY-RUN] Would commit with message: chore(release): v${NEW_VERSION}"
    echo "[DRY-RUN] Would push: git push origin HEAD:${BRANCH}"
    echo "[DRY-RUN] Would dispatch workflow_dispatch (publish_release=true) and download dist/Khuu.ipa."
    exit 0
  fi

  echo "==> Fetching origin/${BRANCH}..."
  git -C "${REPO_ROOT}" fetch origin "${BRANCH}" --quiet
  if ! git -C "${REPO_ROOT}" merge-base --is-ancestor "origin/${BRANCH}" HEAD; then
    echo "ERROR: Local ${BRANCH} is behind origin/${BRANCH}. Run 'git pull --ff-only' and retry." >&2
    exit 1
  fi

  if [[ "${NO_BUMP}" != "true" ]]; then
    set_marketing_version "${REPO_ROOT}/project.yml" "${NEW_VERSION}"
    set_backend_version "${REPO_ROOT}" "${NEW_VERSION}"
    echo "==> Bumped MARKETING_VERSION and backend version to ${NEW_VERSION}."
  fi

  git -C "${REPO_ROOT}" add -A
  if git -C "${REPO_ROOT}" diff --cached --quiet; then
    echo "==> No working-tree changes to commit; using existing HEAD."
  else
    git -C "${REPO_ROOT}" commit -m "chore(release): v${NEW_VERSION}"
  fi

  echo "==> Pushing ${BRANCH} to origin..."
  git -C "${REPO_ROOT}" push origin "HEAD:${BRANCH}"
  git -C "${REPO_ROOT}" fetch origin "${BRANCH}" --quiet
  MAIN_SHA="$(git -C "${REPO_ROOT}" rev-parse HEAD)"
else
  echo "==> Fetching latest origin/${BRANCH}..."
  git -C "${REPO_ROOT}" fetch origin "${BRANCH}" --quiet
  MAIN_SHA="$(git -C "${REPO_ROOT}" rev-parse "origin/${BRANCH}")"
fi

SHORT_SHA="${MAIN_SHA:0:7}"

BASE_VERSION="$(git -C "${REPO_ROOT}" show "${MAIN_SHA}:project.yml" | python3 -c '
import re, sys
text = sys.stdin.read()
m = re.search(r"^\s*MARKETING_VERSION:\s*\"?([0-9]+(?:\.[0-9]+){0,2})\"?", text, re.M)
if not m:
    raise SystemExit("ERROR: Could not parse MARKETING_VERSION from target project.yml")
print(m.group(1))
')"

if [[ "${RELEASE_MODE}" == "true" ]]; then
  echo "==> Target: pushed ${BRANCH} @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}"
else
  echo "==> Target: origin/${BRANCH} @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}"
fi

RUNS_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" --limit 20 --json databaseId,number,status,conclusion,headSha,event,createdAt)"

find_run() {
  local mode="$1"
  python3 -c '
import json, sys
mode, sha = sys.argv[1], sys.argv[2]
runs = json.load(sys.stdin)
active_statuses = {"queued", "in_progress", "waiting", "requested", "pending"}
if mode == "active":
    for r in runs:
        if r.get("headSha") == sha and r.get("status") in active_statuses:
            print(r["databaseId"], r["number"], r["status"])
            sys.exit(0)
elif mode == "latest_success":
    for r in runs:
        if r.get("headSha") == sha and r.get("status") == "completed" and r.get("conclusion") == "success":
            print(r["databaseId"], r["number"], r["status"])
            sys.exit(0)
elif mode == "any_sha":
    for r in runs:
        if r.get("headSha") == sha and r.get("event") in ("push", "workflow_dispatch"):
            print(r["databaseId"], r["number"], r.get("status", ""), r.get("conclusion", "") or "")
            sys.exit(0)
elif mode == "max_id":
    print(max((int(r.get("databaseId", 0)) for r in runs), default=0))
' "${mode}" "${MAIN_SHA}" <<< "${RUNS_JSON}"
}

RUN_ID=""
RUN_NUMBER=""
RUN_STATUS=""

if [[ "${RELEASE_MODE}" == "true" ]]; then
  echo "==> Main pushes only build artifacts now; a workflow_dispatch publishing run will be triggered for ${SHORT_SHA}."
else
  ACTIVE_MATCH="$(find_run active)"
  if [[ -n "${ACTIVE_MATCH}" ]]; then
    read -r RUN_ID RUN_NUMBER RUN_STATUS <<< "${ACTIVE_MATCH}"
    echo "==> Reusing active ${WORKFLOW_FILE} run #${RUN_NUMBER} (ID ${RUN_ID}, status=${RUN_STATUS}) for ${SHORT_SHA}."
  elif [[ "${REUSE_LATEST}" == "true" ]]; then
    SUCCESS_MATCH="$(find_run latest_success)"
    if [[ -n "${SUCCESS_MATCH}" ]]; then
      read -r RUN_ID RUN_NUMBER RUN_STATUS <<< "${SUCCESS_MATCH}"
      echo "==> Reusing succeeded ${WORKFLOW_FILE} run #${RUN_NUMBER} (ID ${RUN_ID}) for ${SHORT_SHA}."
    fi
  fi
fi

if [[ -z "${RUN_ID}" && "${REUSE_LATEST}" == "true" ]]; then
  RUNS_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" --limit 20 --json databaseId,number,status,conclusion,headSha,event,createdAt)"
  SUCCESS_MATCH="$(find_run latest_success)"
  if [[ -n "${SUCCESS_MATCH}" ]]; then
    read -r RUN_ID RUN_NUMBER RUN_STATUS <<< "${SUCCESS_MATCH}"
    echo "==> Reusing succeeded ${WORKFLOW_FILE} run #${RUN_NUMBER} (ID ${RUN_ID}) for ${SHORT_SHA}."
  fi
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  if [[ -n "${RUN_ID}" ]]; then
    echo "[DRY-RUN] Would use existing run #${RUN_NUMBER} (ID ${RUN_ID}, tag v${BASE_VERSION}-build.${RUN_NUMBER})."
  else
    echo "[DRY-RUN] Would dispatch: gh workflow run ${WORKFLOW_FILE} -R ${GH_REPO} --ref ${BRANCH} -f publish_release=${PUBLISH_RELEASE}"
  fi
  exit 0
fi

if [[ -z "${RUN_ID}" ]]; then
  RUNS_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" --limit 20 --json databaseId,number,status,conclusion,headSha,event,createdAt)"
  PREV_MAX_ID="$(find_run max_id)"
  echo "==> Dispatching fresh ${WORKFLOW_FILE} build on ${BRANCH} (publish_release=${PUBLISH_RELEASE})..."
  gh workflow run "${WORKFLOW_FILE}" -R "${GH_REPO}" --ref "${BRANCH}" -f "publish_release=${PUBLISH_RELEASE}"

  echo "==> Waiting for GitHub Actions to create the new run..."
  for _ in $(seq 1 30); do
    POLL_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" --limit 10 --json databaseId,number,status,headSha,event)"
    FOUND="$(python3 -c '
import json, sys
prev_max, sha = int(sys.argv[1]), sys.argv[2]
for r in json.load(sys.stdin):
    rid = int(r.get("databaseId", 0))
    if rid > prev_max and r.get("headSha") == sha and r.get("event") == "workflow_dispatch":
        print(rid, r["number"], r["status"])
        sys.exit(0)
' "${PREV_MAX_ID}" "${MAIN_SHA}" <<< "${POLL_JSON}")"
    if [[ -n "${FOUND}" ]]; then
      read -r RUN_ID RUN_NUMBER RUN_STATUS <<< "${FOUND}"
      break
    fi
    sleep 2
  done

  if [[ -z "${RUN_ID}" ]]; then
    echo "ERROR: Timed out waiting for workflow_dispatch run on ${SHORT_SHA} to appear." >&2
    gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --limit 5
    exit 1
  fi
  echo "==> Created ${WORKFLOW_FILE} run #${RUN_NUMBER} (ID ${RUN_ID}, status=${RUN_STATUS})."
fi

if [[ "${RUN_STATUS}" != "completed" ]]; then
  echo "==> Watching run #${RUN_NUMBER} (ID ${RUN_ID}) until completion..."
  gh run watch "${RUN_ID}" -R "${GH_REPO}" --interval 15 --exit-status
fi

TAG="v${BASE_VERSION}-build.${RUN_NUMBER}"

if [[ "${PUBLISH_RELEASE}" == "true" ]]; then
  echo "==> Downloading and SHA-256 verifying release ${TAG}..."
  "${REPO_ROOT}/scripts/linux/install_local_ipa.sh" "${TAG}"
else
  echo "==> Downloading Khuu-ipa workflow artifact from run ${RUN_ID}..."
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR}"' EXIT
  gh run download "${RUN_ID}" -R "${GH_REPO}" --name "Khuu-ipa" --dir "${TMP_DIR}"
  if [[ ! -f "${TMP_DIR}/Khuu.ipa" ]]; then
    echo "ERROR: Artifact Khuu-ipa did not contain Khuu.ipa." >&2
    exit 1
  fi
  mkdir -p "${OUT_DIR}"
  mv -f "${TMP_DIR}/Khuu.ipa" "${OUT_DIR}/Khuu.ipa"
  ACTUAL_SHA="$(sha256sum "${OUT_DIR}/Khuu.ipa" | awk '{print $1}')"
  echo "==> Downloaded: ${OUT_DIR}/Khuu.ipa"
  echo "    SHA-256:    ${ACTUAL_SHA}"
  ls -lh "${OUT_DIR}/Khuu.ipa"
fi

echo "==> Done! Commit ${SHORT_SHA} | Run #${RUN_NUMBER} (${RUN_ID}) | Tag ${TAG} | IPA: ${OUT_DIR}/Khuu.ipa"
