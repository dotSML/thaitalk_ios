#!/usr/bin/env bash
# Triggers (or attaches to) a GitHub Actions iOS build on latest origin/main,
# waits for completion, and downloads + SHA-256 verifies dist/Khuu.ipa.
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(git rev-parse --show-toplevel)"
GH_REPO="${KHUU_GH_REPO:-dotSML/thaitalk_ios}"
WORKFLOW_FILE="ios-ci.yml"
OUT_DIR="${REPO_ROOT}/dist"

REUSE_LATEST="false"
PUBLISH_RELEASE="true"
DRY_RUN="false"

usage() {
  cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Triggers a fresh '${WORKFLOW_FILE}' build on latest origin/main (unless one is
already active for that commit), waits for completion, and downloads + verifies
the resulting Khuu.ipa into:
  ${OUT_DIR}/Khuu.ipa

Options:
  --reuse-latest  Reuse the latest succeeded ios-ci.yml run for origin/main
                  instead of dispatching a new build
  --no-publish    Run workflow_dispatch with publish_release=false and download
                  the Khuu-ipa workflow artifact directly
  --dry-run       Resolve origin/main and inspect runs without dispatching or
                  downloading anything
  -h, --help      Show this help message

Environment overrides:
  KHUU_GH_REPO    GitHub repository in owner/name format (default: dotSML/thaitalk_ios)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --reuse-latest)
      REUSE_LATEST="true"
      shift
      ;;
    --no-publish)
      PUBLISH_RELEASE="false"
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

echo "==> Fetching latest origin/main..."
git -C "${REPO_ROOT}" fetch origin main --quiet
MAIN_SHA="$(git -C "${REPO_ROOT}" rev-parse origin/main)"
SHORT_SHA="${MAIN_SHA:0:7}"

BASE_VERSION="$(git -C "${REPO_ROOT}" show "origin/main:project.yml" | python3 -c '
import re, sys
text = sys.stdin.read()
m = re.search(r"^\s*MARKETING_VERSION:\s*\"?([0-9]+(?:\.[0-9]+){0,2})\"?", text, re.M)
if not m:
    raise SystemExit("ERROR: Could not parse MARKETING_VERSION from origin/main:project.yml")
print(m.group(1))
')"

echo "==> Target: origin/main @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}"

RUNS_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch main --limit 20 --json databaseId,number,status,conclusion,headSha,event,createdAt)"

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
elif mode == "max_id":
    print(max((int(r.get("databaseId", 0)) for r in runs), default=0))
' "${mode}" "${MAIN_SHA}" <<< "${RUNS_JSON}"
}

ACTIVE_MATCH="$(find_run active)"
RUN_ID=""
RUN_NUMBER=""
RUN_STATUS=""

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

if [[ "${DRY_RUN}" == "true" ]]; then
  if [[ -n "${RUN_ID}" ]]; then
    echo "[DRY-RUN] Would use existing run #${RUN_NUMBER} (ID ${RUN_ID}, tag v${BASE_VERSION}-build.${RUN_NUMBER})."
  else
    echo "[DRY-RUN] Would dispatch: gh workflow run ${WORKFLOW_FILE} -R ${GH_REPO} --ref main -f publish_release=${PUBLISH_RELEASE}"
  fi
  exit 0
fi

if [[ -z "${RUN_ID}" ]]; then
  PREV_MAX_ID="$(find_run max_id)"
  echo "==> Dispatching fresh ${WORKFLOW_FILE} build on main (publish_release=${PUBLISH_RELEASE})..."
  gh workflow run "${WORKFLOW_FILE}" -R "${GH_REPO}" --ref main -f "publish_release=${PUBLISH_RELEASE}"

  echo "==> Waiting for GitHub Actions to create the new run..."
  for _ in $(seq 1 30); do
    POLL_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch main --limit 10 --json databaseId,number,status,headSha,event)"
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
