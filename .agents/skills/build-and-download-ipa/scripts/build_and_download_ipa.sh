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
BACKEND_DEPLOY_HOST="${KHUU_BACKEND_DEPLOY_HOST:-stenmladm@10.73.20.20}"
BACKEND_NAMESPACE="${KHUU_BACKEND_NAMESPACE:-khuu}"
BACKEND_DEPLOYMENT="${KHUU_BACKEND_DEPLOYMENT:-khuu}"
BACKEND_CONTAINER="${KHUU_BACKEND_CONTAINER:-khuu}"
BACKEND_IMAGE_REPO="${KHUU_BACKEND_IMAGE_REPO:-docker.io/stenml/khuu}"
BACKEND_HEALTH_URL="${KHUU_BACKEND_HEALTH_URL:-https://khuu.sml.ee/api/health}"
BACKEND_READY_URL="${KHUU_BACKEND_READY_URL:-https://khuu.sml.ee/api/ready}"
BACKEND_UPDATE_STATUS="not checked"

RELEASE_MODE="true"
NO_BUMP="false"
EXPLICIT_VERSION=""
REUSE_LATEST="false"
PUBLISH_RELEASE="true"
DRY_RUN="false"
if [[ -n "${KHUU_BUILD_PROFILE:-}" ]]; then
  BUILD_PROFILE="${KHUU_BUILD_PROFILE}"
elif [[ -n "${SIDELOAD_PROFILE:-}" ]]; then
  case "$(printf '%s' "${SIDELOAD_PROFILE}" | tr '[:upper:]' '[:lower:]')" in
    true|1|yes|on) BUILD_PROFILE="sideload" ;;
    false|0|no|off) BUILD_PROFILE="signed" ;;
    *)
      echo "ERROR: SIDELOAD_PROFILE must be true|false (got '${SIDELOAD_PROFILE}')." >&2
      exit 1
      ;;
  esac
else
  BUILD_PROFILE="sideload"
fi

usage() {
  cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Default release flow:
  1. Bumps patch MARKETING_VERSION in project.yml and backend/package.json
     (unless --no-bump/--version).
  2. Stages and commits ALL local changes to '${BRANCH}'.
  3. Pushes '${BRANCH}' to origin, then dispatches ios-ci.yml with
     publish_release=true and build_profile=${BUILD_PROFILE} for the new commit.
  4. Waits for the dispatched workflow run, then downloads + SHA-256 verifies
     the resulting IPA into:
       ${OUT_DIR}/Khuu.ipa
  5. Checks whether the backend changed since the currently deployed image and,
     if so, builds/pushes the immutable backend image and rolls out the
     Kubernetes deployment (verified via rollout status + health/ready checks).

Options:
  --version X.Y.Z   Use an explicit release version instead of bumping the patch
  --no-bump         Commit/push local changes without changing MARKETING_VERSION
  --no-commit       Legacy build-only mode: do not bump, commit, push, or deploy
                    backend; build the current origin/${BRANCH} instead
  --no-publish      Build without publishing a GitHub Release/SideStore feed
                    (implies --no-commit and skips backend deploy; dispatches
                    workflow_dispatch artifact build)
  --profile PROFILE Entitlements profile: sideload (Free Apple ID/SideStore/
                    iloader; empty Khuu.Sideload.entitlements) or signed (full
                    Khuu.entitlements App Groups + CarPlay). Default: sideload
  --reuse-latest    Reuse the latest succeeded ios-ci.yml run for the target commit
                    instead of dispatching a new build
  --dry-run         Print the release/build plan without committing, pushing,
                    dispatching, or downloading anything
  -h, --help        Show this help message

Environment overrides:
  KHUU_GH_REPO              GitHub repository in owner/name format (default: dotSML/thaitalk_ios)
  KHUU_RELEASE_BRANCH       Release branch to commit/push and build (default: main)
  KHUU_BUILD_PROFILE        Entitlements profile: sideload|signed (default: sideload)
  SIDELOAD_PROFILE          Boolean alias when KHUU_BUILD_PROFILE is unset: true=sideload, false=signed
  KHUU_BACKEND_DEPLOY_HOST  SSH target for kubectl (default: stenmladm@10.73.20.20)
  KHUU_BACKEND_NAMESPACE    Kubernetes namespace (default: khuu)
  KHUU_BACKEND_DEPLOYMENT   Kubernetes deployment (default: khuu)
  KHUU_BACKEND_CONTAINER    Container name in deployment (default: khuu)
  KHUU_BACKEND_IMAGE_REPO   Image repository (default: docker.io/stenml/khuu)
  KHUU_BACKEND_HEALTH_URL   Post-rollout health URL (default: https://khuu.sml.ee/api/health)
  KHUU_BACKEND_READY_URL    Post-rollout readiness URL (default: https://khuu.sml.ee/api/ready)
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
    --profile)
      if [[ $# -lt 2 || -z "${2}" ]]; then
        echo "ERROR: --profile requires 'sideload' or 'signed'." >&2
        exit 1
      fi
      BUILD_PROFILE="$2"
      shift 2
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
if [[ "${BUILD_PROFILE}" != "sideload" && "${BUILD_PROFILE}" != "signed" ]]; then
  echo "ERROR: --profile must be 'sideload' or 'signed' (got '${BUILD_PROFILE}')." >&2
  exit 1
fi
if [[ "${BUILD_PROFILE}" == "signed" ]]; then
  PROFILE_ENTITLEMENTS="Khuu/App/Khuu.entitlements"
else
  PROFILE_ENTITLEMENTS="Khuu/App/Khuu.Sideload.entitlements"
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
    echo "[DRY-RUN] Build profile: ${BUILD_PROFILE} (${PROFILE_ENTITLEMENTS})."
    echo "[DRY-RUN] Would stage ALL local changes: git add -A"
    echo "[DRY-RUN] Would commit with message: chore(release): v${NEW_VERSION}"
    echo "[DRY-RUN] Would push: git push origin HEAD:${BRANCH}"
    echo "[DRY-RUN] Would dispatch workflow_dispatch (publish_release=true, build_profile=${BUILD_PROFILE}) and download dist/Khuu.ipa."
    echo "[DRY-RUN] Would check the deployed backend image on ${BACKEND_DEPLOY_HOST}; if backend image inputs changed, would build/push ${BACKEND_IMAGE_REPO}:sha-<new-short> and roll out deployment/${BACKEND_DEPLOYMENT} in namespace ${BACKEND_NAMESPACE}."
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
  echo "==> Target: pushed ${BRANCH} @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}, build_profile=${BUILD_PROFILE} (${PROFILE_ENTITLEMENTS})"
else
  echo "==> Target: origin/${BRANCH} @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}, build_profile=${BUILD_PROFILE} (${PROFILE_ENTITLEMENTS})"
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

get_deployed_backend_image() {
  ssh -o BatchMode=yes -o ConnectTimeout=10 "${BACKEND_DEPLOY_HOST}" \
    "kubectl -n ${BACKEND_NAMESPACE} get deployment ${BACKEND_DEPLOYMENT} -o json" \
    | python3 -c '
import json, sys
data = json.load(sys.stdin)
containers = (
    data.get("spec", {})
    .get("template", {})
    .get("spec", {})
    .get("containers", [])
)
wanted = sys.argv[1]
image = ""
for container in containers:
    if container.get("name") == wanted:
        image = container.get("image", "")
        break
if not image and containers:
    image = containers[0].get("image", "")
print(image)
' "${BACKEND_CONTAINER}"
}

resolve_deployed_backend_commit() {
  local image="$1"
  local tag="${image##*:}"
  local short=""
  local candidate=""
  if [[ "${tag}" == sha-* ]]; then
    short="${tag#sha-}"
    if git -C "${REPO_ROOT}" rev-parse --verify --quiet "${short}^{commit}" >/dev/null; then
      git -C "${REPO_ROOT}" rev-parse --verify "${short}^{commit}"
      return 0
    fi
  fi
  for candidate in "${tag}" "v${tag}"; do
    if git -C "${REPO_ROOT}" rev-parse --verify --quiet "refs/tags/${candidate}^{commit}" >/dev/null; then
      git -C "${REPO_ROOT}" rev-parse --verify "refs/tags/${candidate}^{commit}"
      return 0
    fi
  done
  return 1
}

backend_requires_update() {
  local base_commit="$1"
  local target_commit="$2"
  if [[ -z "${base_commit}" || -z "${target_commit}" ]]; then
    return 0
  fi
  if [[ "${base_commit}" == "${target_commit}" ]]; then
    return 1
  fi
  python3 - "${REPO_ROOT}" "${base_commit}" "${target_commit}" <<'PY'
import json
import subprocess
import sys

root, base, target = sys.argv[1], sys.argv[2], sys.argv[3]

def git(*args):
    return subprocess.check_output(["git", "-C", root, *args], text=True)

try:
    changed = [p for p in git("diff", "--name-only", base, target, "--", "backend").splitlines() if p]
except subprocess.CalledProcessError:
    sys.exit(0)

image_exact_paths = {
    "backend/Dockerfile",
    "backend/.dockerignore",
    "backend/package.json",
    "backend/package-lock.json",
    "backend/server.ts",
    "backend/tsconfig.json",
}
image_prefixes = ("backend/server/",)

def affects_image(path):
    return path in image_exact_paths or path.startswith(image_prefixes)

changed = [path for path in changed if affects_image(path)]
if not changed:
    sys.exit(1)

version_only_paths = {"backend/package.json", "backend/package-lock.json"}
if any(path not in version_only_paths for path in changed):
    sys.exit(0)

def load(ref, path):
    try:
        return json.loads(git("show", f"{ref}:{path}"))
    except Exception:
        return None

def without_version(document, path):
    if not isinstance(document, dict):
        return document
    clone = json.loads(json.dumps(document))
    clone.pop("version", None)
    if path.endswith("package-lock.json"):
        packages = clone.get("packages")
        if isinstance(packages, dict):
            root_package = packages.get("")
            if isinstance(root_package, dict):
                root_package.pop("version", None)
    return clone

for path in changed:
    before = load(base, path)
    after = load(target, path)
    if before is None or after is None or without_version(before, path) != without_version(after, path):
        sys.exit(0)

sys.exit(1)
PY
}

build_backend_image() {
  local target_sha="$1"
  local image_tag="$2"
  local head_sha=""
  local dirty=""
  local temp_context=""
  head_sha="$(git -C "${REPO_ROOT}" rev-parse HEAD)"
  dirty="$(git -C "${REPO_ROOT}" status --porcelain --untracked-files=no)"
  if [[ "${head_sha}" == "${target_sha}" && -z "${dirty}" ]]; then
    echo "==> Building and smoke-testing ${image_tag} from ${REPO_ROOT}..."
    bash "${REPO_ROOT}/backend/scripts/ci/smoke_container.sh" "${image_tag}"
  else
    temp_context="$(mktemp -d)"
    echo "==> Building ${image_tag} from commit ${target_sha:0:7}..."
    if ! git -C "${REPO_ROOT}" archive "${target_sha}" backend | tar -x -C "${temp_context}"; then
      rm -rf "${temp_context}"
      echo "ERROR: Failed to export backend sources from ${target_sha}." >&2
      exit 1
    fi
    if ! docker build -t "${image_tag}" "${temp_context}/backend"; then
      rm -rf "${temp_context}"
      echo "ERROR: Failed to build backend image ${image_tag}." >&2
      exit 1
    fi
    rm -rf "${temp_context}"
  fi
  echo "==> Pushing ${image_tag}..."
  docker push "${image_tag}"
  echo "==> Pushing ${BACKEND_IMAGE_REPO}:latest..."
  docker tag "${image_tag}" "${BACKEND_IMAGE_REPO}:latest"
  docker push "${BACKEND_IMAGE_REPO}:latest"
}

deploy_backend_image() {
  local image_tag="$1"
  local previous_image="$2"
  local rollout_command=""
  echo "==> Deploying ${image_tag} to ${BACKEND_DEPLOY_HOST} (${BACKEND_NAMESPACE}/${BACKEND_DEPLOYMENT})..."
  rollout_command="kubectl -n ${BACKEND_NAMESPACE} set image deployment/${BACKEND_DEPLOYMENT} ${BACKEND_CONTAINER}=${image_tag} && kubectl -n ${BACKEND_NAMESPACE} rollout status deployment/${BACKEND_DEPLOYMENT} --timeout=240s"
  if ! ssh -o BatchMode=yes -o ConnectTimeout=10 "${BACKEND_DEPLOY_HOST}" "${rollout_command}"; then
    echo "ERROR: Backend rollout failed for ${image_tag}. Previous image: ${previous_image}" >&2
    echo "Rollback: ssh ${BACKEND_DEPLOY_HOST} \"kubectl -n ${BACKEND_NAMESPACE} set image deployment/${BACKEND_DEPLOYMENT} ${BACKEND_CONTAINER}=${previous_image}\"" >&2
    exit 1
  fi
  echo "==> Verifying backend health (${BACKEND_HEALTH_URL}) and readiness (${BACKEND_READY_URL})..."
  for _ in $(seq 1 15); do
    if curl -fsS --max-time 10 "${BACKEND_HEALTH_URL}" >/dev/null 2>&1 &&
      curl -fsS --max-time 10 "${BACKEND_READY_URL}" >/dev/null 2>&1; then
      echo "==> Backend health and readiness checks passed."
      return 0
    fi
    sleep 2
  done
  echo "ERROR: Backend image ${image_tag} rolled out, but health/readiness checks timed out." >&2
  echo "Inspect: ssh ${BACKEND_DEPLOY_HOST} \"kubectl -n ${BACKEND_NAMESPACE} get pods,deploy -o wide\"" >&2
  exit 1
}

release_backend_if_needed() {
  local target_sha="$1"
  local target_short="$2"
  local required_cmd=""
  local target_image="${BACKEND_IMAGE_REPO}:sha-${target_short}"
  local deployed_image=""
  local deployed_commit=""

  for required_cmd in ssh docker curl; do
    if ! command -v "${required_cmd}" >/dev/null 2>&1; then
      echo "ERROR: Required backend deployment command '${required_cmd}' not found in PATH." >&2
      exit 1
    fi
  done

  echo "==> Checking whether backend needs updating..."
  if ! deployed_image="$(get_deployed_backend_image)"; then
    echo "ERROR: Failed to read deployed backend image from ${BACKEND_DEPLOY_HOST} (namespace ${BACKEND_NAMESPACE})." >&2
    exit 1
  fi
  deployed_image="${deployed_image//$'\r'/}"
  if [[ -z "${deployed_image}" ]]; then
    echo "ERROR: Deployment ${BACKEND_NAMESPACE}/${BACKEND_DEPLOYMENT} has no container image." >&2
    exit 1
  fi
  echo "    Deployed image: ${deployed_image}"

  if [[ "${deployed_image}" == "${target_image}" ]]; then
    BACKEND_UPDATE_STATUS="skipped (already deployed ${target_image})"
    echo "==> Backend already runs ${target_image}; skipping backend build/deploy."
    return 0
  fi

  if deployed_commit="$(resolve_deployed_backend_commit "${deployed_image}")"; then
    echo "    Deployed commit: ${deployed_commit:0:7}"
  else
    deployed_commit=""
    echo "    Deployed commit: unknown (will fail safe and deploy)"
  fi

  if ! backend_requires_update "${deployed_commit}" "${target_sha}"; then
    BACKEND_UPDATE_STATUS="skipped (no image-affecting backend changes since ${deployed_image})"
    echo "==> Backend image inputs are unchanged since ${deployed_image}; skipping backend build/deploy."
    return 0
  fi

  echo "==> Backend image inputs changed; preparing ${target_image}..."
  if docker manifest inspect "${target_image}" >/dev/null 2>&1; then
    echo "==> Backend image ${target_image} is already published; reusing it."
  else
    build_backend_image "${target_sha}" "${target_image}"
  fi
  deploy_backend_image "${target_image}" "${deployed_image}"
  BACKEND_UPDATE_STATUS="deployed ${target_image} (replaced ${deployed_image})"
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
    echo "[DRY-RUN] Would use existing run #${RUN_NUMBER} (ID ${RUN_ID}, tag v${BASE_VERSION}-build.${RUN_NUMBER}, build_profile=${BUILD_PROFILE})."
  else
    echo "[DRY-RUN] Would dispatch: gh workflow run ${WORKFLOW_FILE} -R ${GH_REPO} --ref ${BRANCH} -f publish_release=${PUBLISH_RELEASE} -f build_profile=${BUILD_PROFILE}"
  fi
  exit 0
fi

if [[ -z "${RUN_ID}" ]]; then
  RUNS_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" --limit 20 --json databaseId,number,status,conclusion,headSha,event,createdAt)"
  PREV_MAX_ID="$(find_run max_id)"
  echo "==> Dispatching fresh ${WORKFLOW_FILE} build on ${BRANCH} (publish_release=${PUBLISH_RELEASE}, build_profile=${BUILD_PROFILE})..."
  gh workflow run "${WORKFLOW_FILE}" -R "${GH_REPO}" --ref "${BRANCH}" -f "publish_release=${PUBLISH_RELEASE}" -f "build_profile=${BUILD_PROFILE}"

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

if [[ "${RELEASE_MODE}" == "true" ]]; then
  release_backend_if_needed "${MAIN_SHA}" "${SHORT_SHA}"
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

if [[ "${RELEASE_MODE}" == "true" ]]; then
  echo "==> Backend: ${BACKEND_UPDATE_STATUS}"
else
  echo "==> Backend: skipped (build-only mode)"
fi
echo "==> Done! Commit ${SHORT_SHA} | Run #${RUN_NUMBER} (${RUN_ID}) | Tag ${TAG} | Profile ${BUILD_PROFILE} | IPA: ${OUT_DIR}/Khuu.ipa"
