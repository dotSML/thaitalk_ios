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

readonly -a SSH_OPTIONS=(-o BatchMode=yes -o ConnectTimeout=10)
readonly KUBECTL_ROLLOUT_TIMEOUT="240s"
readonly BACKEND_VERIFICATION_ATTEMPTS=15
readonly BACKEND_VERIFICATION_INTERVAL_SEC=2
readonly BACKEND_HTTP_TIMEOUT_SEC=10
readonly WORKFLOW_DISPATCH_WAIT_ATTEMPTS=30
readonly RECENT_RUN_LIST_LIMIT=20
readonly WORKFLOW_POLL_RUN_LIST_LIMIT=10
readonly WORKFLOW_ERROR_RUN_LIST_LIMIT=5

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
  1. Preflights gh auth, ssh, Docker daemon, curl, and kubectl patch permission
     before touching the repository.
  2. Bumps patch MARKETING_VERSION in project.yml and backend/package.json
     (unless --no-bump/--version).
  3. Stages and commits ALL local changes to '${BRANCH}'.
  4. Pushes '${BRANCH}' to origin, then dispatches ios-ci.yml with
     publish_release=true and build_profile=${BUILD_PROFILE} for the new commit.
  5. Waits for the dispatched workflow run, then downloads + SHA-256 verifies
     the resulting IPA into:
       ${OUT_DIR}/Khuu.ipa
  6. Only after CI and IPA verification succeed, checks whether the backend
     changed since the currently deployed image and, if so, builds/smoke-tests
     and pushes the immutable backend image and rolls out the Kubernetes
     deployment (verified via rollout status + image/health/ready checks, with
     automatic kubectl rollout undo on failure).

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

for cmd in git python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: Required command '${cmd}' not found in PATH." >&2
    exit 1
  fi
done

require_gh_auth() {
  if ! command -v gh >/dev/null 2>&1; then
    echo "ERROR: Required command 'gh' not found in PATH." >&2
    exit 1
  fi
  if ! gh auth status >/dev/null 2>&1; then
    echo "ERROR: GitHub CLI is not authenticated. Run 'gh auth login' first." >&2
    exit 1
  fi
}

list_recent_runs() {
  gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" \
    --limit "${RECENT_RUN_LIST_LIMIT}" \
    --json databaseId,number,status,conclusion,headSha,event,createdAt
}

require_backend_deploy_commands() {
  local required_cmd=""
  for required_cmd in ssh docker curl; do
    if ! command -v "${required_cmd}" >/dev/null 2>&1; then
      echo "ERROR: Required backend deployment command '${required_cmd}' not found in PATH." >&2
      exit 1
    fi
  done
}

cleanup_temp_dir() {
  local temp_dir="$1"
  rm -rf "${temp_dir}"
}

sha256_file() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file_path}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file_path}" | awk '{print $1}'
  else
    python3 - "${file_path}" <<'PY'
import hashlib
import sys

digest = hashlib.sha256()
with open(sys.argv[1], "rb") as fh:
    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
        digest.update(chunk)
print(digest.hexdigest())
PY
  fi
}

preflight_backend_release() {
  local can_i=""
  require_backend_deploy_commands

  echo "==> Preflight: checking Docker daemon..."
  if ! docker info >/dev/null 2>&1; then
    echo "ERROR: Docker daemon is not available. Run 'docker info' to diagnose." >&2
    exit 1
  fi

  echo "==> Preflight: checking SSH and kubectl permissions on ${BACKEND_DEPLOY_HOST}..."
  if ! can_i="$(ssh "${SSH_OPTIONS[@]}" "${BACKEND_DEPLOY_HOST}" \
    "kubectl -n ${BACKEND_NAMESPACE} auth can-i patch deployment" 2>/dev/null | tr -d '\r' | tail -n 1)"; then
    echo "ERROR: SSH preflight to ${BACKEND_DEPLOY_HOST} failed." >&2
    exit 1
  fi
  if [[ "${can_i}" != "yes" ]]; then
    echo "ERROR: Preflight 'kubectl -n ${BACKEND_NAMESPACE} auth can-i patch deployment' returned '${can_i:-<empty>}' (expected 'yes')." >&2
    exit 1
  fi
  echo "==> Preflight passed: ssh, docker, curl, and kubectl patch permission verified."
}

parse_marketing_version() {
  local source_label="$1"
  local source_path="${2:-}"
  python3 -c '
import re, sys
label = sys.argv[1]
path = sys.argv[2]
text = open(path, encoding="utf-8").read() if path else sys.stdin.read()
m = re.search(r"^\s*MARKETING_VERSION:\s*\"?([0-9]+(?:\.[0-9]+){0,2})\"?", text, re.M)
if not m:
    raise SystemExit(f"ERROR: Could not parse MARKETING_VERSION from {label}")
print(m.group(1))
' "${source_label}" "${source_path}"
}

read_marketing_version() {
  parse_marketing_version "$1" "$1"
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
    echo "[DRY-RUN] Current branch: ${CURRENT_BRANCH:-detached HEAD} (release target branch: ${BRANCH})."
    if [[ "${NO_BUMP}" == "true" ]]; then
      echo "[DRY-RUN] Would keep MARKETING_VERSION=${CURRENT_VERSION}."
    else
      echo "[DRY-RUN] Would update MARKETING_VERSION in project.yml to ${NEW_VERSION}."
    fi
    echo "[DRY-RUN] Build profile: ${BUILD_PROFILE} (${PROFILE_ENTITLEMENTS})."
    echo "[DRY-RUN] Would preflight gh auth, ssh, docker info, curl, and kubectl patch permission before bumping/committing/pushing."
    echo "[DRY-RUN] Would stage ALL local changes: git add -A"
    echo "[DRY-RUN] Would commit with message: chore(release): v${NEW_VERSION}"
    echo "[DRY-RUN] Would push: git push origin HEAD:${BRANCH}"
    echo "[DRY-RUN] Would dispatch workflow_dispatch (publish_release=true, build_profile=${BUILD_PROFILE}), wait for CI, and download + SHA-256 verify dist/Khuu.ipa."
    echo "[DRY-RUN] Only after CI and IPA verification pass, would check the deployed backend image on ${BACKEND_DEPLOY_HOST}; if backend image inputs changed, would smoke-test, build/push ${BACKEND_IMAGE_REPO}:sha-<new-short>, and roll out deployment/${BACKEND_DEPLOYMENT} in namespace ${BACKEND_NAMESPACE} (with automatic rollback on failure)."
    exit 0
  fi

  if [[ "${CURRENT_BRANCH}" != "${BRANCH}" ]]; then
    echo "ERROR: Release flow must run on branch '${BRANCH}' (currently '${CURRENT_BRANCH:-detached HEAD}')." >&2
    exit 1
  fi

  require_gh_auth
  preflight_backend_release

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

BASE_VERSION="$(git -C "${REPO_ROOT}" show "${MAIN_SHA}:project.yml" | parse_marketing_version "target project.yml")"

if [[ "${RELEASE_MODE}" == "true" ]]; then
  echo "==> Target: pushed ${BRANCH} @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}, build_profile=${BUILD_PROFILE} (${PROFILE_ENTITLEMENTS})"
else
  echo "==> Target: origin/${BRANCH} @ ${SHORT_SHA} (${MAIN_SHA}), MARKETING_VERSION=${BASE_VERSION}, build_profile=${BUILD_PROFILE} (${PROFILE_ENTITLEMENTS})"
  if [[ "${DRY_RUN}" == "true" ]]; then
    if [[ "${REUSE_LATEST}" == "true" ]]; then
      echo "[DRY-RUN] Would check for an active or latest succeeded ${WORKFLOW_FILE} run for ${SHORT_SHA} before dispatching."
    fi
    echo "[DRY-RUN] Would dispatch: gh workflow run ${WORKFLOW_FILE} -R ${GH_REPO} --ref ${BRANCH} -f publish_release=${PUBLISH_RELEASE} -f build_profile=${BUILD_PROFILE}"
    echo "[DRY-RUN] Would wait for the run and download Khuu.ipa to ${OUT_DIR}/Khuu.ipa."
    exit 0
  fi
  require_gh_auth
fi

RUNS_JSON="$(list_recent_runs)"

find_run() {
  local mode="$1"
  python3 -c '
import json, sys
mode, sha, publish = sys.argv[1], sys.argv[2], sys.argv[3] == "true"
runs = json.load(sys.stdin)
active_statuses = {"queued", "in_progress", "waiting", "requested", "pending"}

def event_matches(run):
    return (not publish) or run.get("event") == "workflow_dispatch"

if mode == "active":
    for r in runs:
        if r.get("headSha") == sha and r.get("status") in active_statuses and event_matches(r):
            print(r["databaseId"], r["number"], r["status"])
            sys.exit(0)
elif mode == "latest_success":
    for r in runs:
        if r.get("headSha") == sha and r.get("status") == "completed" and r.get("conclusion") == "success" and event_matches(r):
            print(r["databaseId"], r["number"], r["status"])
            sys.exit(0)
elif mode == "max_id":
    print(max((int(r.get("databaseId", 0)) for r in runs), default=0))
' "${mode}" "${MAIN_SHA}" "${PUBLISH_RELEASE}" <<< "${RUNS_JSON}"
}

get_deployed_backend_image() {
  ssh "${SSH_OPTIONS[@]}" "${BACKEND_DEPLOY_HOST}" \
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
    if ! bash "${REPO_ROOT}/backend/scripts/ci/smoke_container.sh" "${image_tag}"; then
      echo "ERROR: Container smoke checks failed for ${image_tag}." >&2
      exit 1
    fi
  else
    temp_context="$(mktemp -d)"
    echo "==> Building and smoke-testing ${image_tag} from commit ${target_sha:0:7}..."
    if ! git -C "${REPO_ROOT}" archive "${target_sha}" backend | tar -x -C "${temp_context}"; then
      cleanup_temp_dir "${temp_context}"
      echo "ERROR: Failed to export backend sources from ${target_sha}." >&2
      exit 1
    fi
    if [[ ! -f "${temp_context}/backend/scripts/ci/smoke_container.sh" ]]; then
      cleanup_temp_dir "${temp_context}"
      echo "ERROR: Archived backend from ${target_sha:0:7} is missing scripts/ci/smoke_container.sh; refusing to push untested image." >&2
      exit 1
    fi
    if ! bash "${temp_context}/backend/scripts/ci/smoke_container.sh" "${image_tag}"; then
      cleanup_temp_dir "${temp_context}"
      echo "ERROR: Container smoke checks failed for ${image_tag}." >&2
      exit 1
    fi
    cleanup_temp_dir "${temp_context}"
  fi
  echo "==> Pushing ${image_tag}..."
  docker push "${image_tag}"
  echo "==> Pushing ${BACKEND_IMAGE_REPO}:latest..."
  docker tag "${image_tag}" "${BACKEND_IMAGE_REPO}:latest"
  docker push "${BACKEND_IMAGE_REPO}:latest"
}

get_deployed_backend_container_image() {
  ssh "${SSH_OPTIONS[@]}" "${BACKEND_DEPLOY_HOST}" \
    "kubectl -n ${BACKEND_NAMESPACE} get deployment ${BACKEND_DEPLOYMENT} -o jsonpath='{.spec.template.spec.containers[0].image}'"
}

validate_ready_json() {
  local body="$1"
  python3 - "${body}" <<'PY'
import json
import sys

raw = sys.argv[1]
try:
    doc = json.loads(raw)
except Exception as exc:
    print(f"invalid JSON: {exc}", file=sys.stderr)
    sys.exit(1)
if not isinstance(doc, dict):
    print("readiness response must be a JSON object", file=sys.stderr)
    sys.exit(1)
problems = []
if doc.get("ok") is not True:
    problems.append(f"ok={doc.get('ok')!r}")
if doc.get("walkieDb") is not True:
    problems.append(f"walkieDb={doc.get('walkieDb')!r}")
providers = doc.get("providers")
if not isinstance(providers, dict):
    problems.append("providers missing or not an object")
    providers = {}
for provider in ("soniox", "gemini"):
    if providers.get(provider) is not True:
        problems.append(f"providers.{provider}={providers.get(provider)!r}")
if problems:
    print("; ".join(problems), file=sys.stderr)
    sys.exit(1)
PY
}

rollback_backend_image() {
  local reason="$1"
  local previous_image="$2"
  local rollback_command=""
  echo "ERROR: ${reason}" >&2
  echo "Inspect: ssh ${BACKEND_DEPLOY_HOST} \"kubectl -n ${BACKEND_NAMESPACE} get pods,deploy -o wide\"" >&2
  echo "==> Rolling back deployment/${BACKEND_DEPLOYMENT} via kubectl rollout undo..." >&2
  rollback_command="kubectl -n ${BACKEND_NAMESPACE} rollout undo deployment/${BACKEND_DEPLOYMENT} && kubectl -n ${BACKEND_NAMESPACE} rollout status deployment/${BACKEND_DEPLOYMENT} --timeout=${KUBECTL_ROLLOUT_TIMEOUT}"
  if ssh "${SSH_OPTIONS[@]}" "${BACKEND_DEPLOY_HOST}" "${rollback_command}"; then
    echo "==> Rollback completed (expected previous image: ${previous_image})." >&2
  else
    echo "WARNING: automatic kubectl rollout undo failed; manually restore:" >&2
    echo "  ssh ${BACKEND_DEPLOY_HOST} \"kubectl -n ${BACKEND_NAMESPACE} set image deployment/${BACKEND_DEPLOYMENT} ${BACKEND_CONTAINER}=${previous_image} && kubectl -n ${BACKEND_NAMESPACE} rollout status deployment/${BACKEND_DEPLOYMENT} --timeout=${KUBECTL_ROLLOUT_TIMEOUT}\"" >&2
  fi
  exit 1
}

deploy_backend_image() {
  local image_tag="$1"
  local previous_image="$2"
  local rollout_command=""
  local deployed_now_image=""
  local ready_body=""
  local ready_error=""
  local verify_error="unable to verify backend rollout"
  echo "==> Deploying ${image_tag} to ${BACKEND_DEPLOY_HOST} (${BACKEND_NAMESPACE}/${BACKEND_DEPLOYMENT})..."
  rollout_command="kubectl -n ${BACKEND_NAMESPACE} set image deployment/${BACKEND_DEPLOYMENT} ${BACKEND_CONTAINER}=${image_tag} && kubectl -n ${BACKEND_NAMESPACE} rollout status deployment/${BACKEND_DEPLOYMENT} --timeout=${KUBECTL_ROLLOUT_TIMEOUT}"
  if ! ssh "${SSH_OPTIONS[@]}" "${BACKEND_DEPLOY_HOST}" "${rollout_command}"; then
    rollback_backend_image "Backend rollout failed for ${image_tag}." "${previous_image}"
  fi
  echo "==> Verifying deployment image, backend health (${BACKEND_HEALTH_URL}), and readiness (${BACKEND_READY_URL})..."
  for _ in $(seq 1 "${BACKEND_VERIFICATION_ATTEMPTS}"); do
    if ! deployed_now_image="$(get_deployed_backend_container_image)"; then
      verify_error="failed to query deployment image from ${BACKEND_DEPLOY_HOST}"
      sleep "${BACKEND_VERIFICATION_INTERVAL_SEC}"
      continue
    fi
    deployed_now_image="${deployed_now_image//$'\r'/}"
    if [[ "${deployed_now_image}" != "${image_tag}" ]]; then
      verify_error="deployment image is '${deployed_now_image}', expected '${image_tag}'"
      sleep "${BACKEND_VERIFICATION_INTERVAL_SEC}"
      continue
    fi
    if ! curl -fsS --max-time "${BACKEND_HTTP_TIMEOUT_SEC}" "${BACKEND_HEALTH_URL}" >/dev/null; then
      verify_error="health endpoint ${BACKEND_HEALTH_URL} did not return HTTP 200"
      sleep "${BACKEND_VERIFICATION_INTERVAL_SEC}"
      continue
    fi
    if ! ready_body="$(curl -fsS --max-time "${BACKEND_HTTP_TIMEOUT_SEC}" "${BACKEND_READY_URL}")"; then
      verify_error="readiness endpoint ${BACKEND_READY_URL} did not return HTTP 200"
      sleep "${BACKEND_VERIFICATION_INTERVAL_SEC}"
      continue
    fi
    if ! ready_error="$(validate_ready_json "${ready_body}" 2>&1)"; then
      verify_error="readiness payload check failed: ${ready_error}"
      sleep "${BACKEND_VERIFICATION_INTERVAL_SEC}"
      continue
    fi
    echo "==> Backend deployment image, health, and readiness checks passed (${image_tag})."
    return 0
  done
  rollback_backend_image "Backend image ${image_tag} rolled out but verification failed: ${verify_error}" "${previous_image}"
}

release_backend_if_needed() {
  local target_sha="$1"
  local target_short="$2"
  local target_image="${BACKEND_IMAGE_REPO}:sha-${target_short}"
  local deployed_image=""
  local deployed_commit=""

  require_backend_deploy_commands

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
  RUNS_JSON="$(list_recent_runs)"
  SUCCESS_MATCH="$(find_run latest_success)"
  if [[ -n "${SUCCESS_MATCH}" ]]; then
    read -r RUN_ID RUN_NUMBER RUN_STATUS <<< "${SUCCESS_MATCH}"
    echo "==> Reusing succeeded ${WORKFLOW_FILE} run #${RUN_NUMBER} (ID ${RUN_ID}) for ${SHORT_SHA}."
  fi
fi

if [[ -z "${RUN_ID}" ]]; then
  RUNS_JSON="$(list_recent_runs)"
  PREV_MAX_ID="$(find_run max_id)"
  echo "==> Dispatching fresh ${WORKFLOW_FILE} build on ${BRANCH} (publish_release=${PUBLISH_RELEASE}, build_profile=${BUILD_PROFILE})..."
  gh workflow run "${WORKFLOW_FILE}" -R "${GH_REPO}" --ref "${BRANCH}" -f "publish_release=${PUBLISH_RELEASE}" -f "build_profile=${BUILD_PROFILE}"

  echo "==> Waiting for GitHub Actions to create the new run..."
  for _ in $(seq 1 "${WORKFLOW_DISPATCH_WAIT_ATTEMPTS}"); do
    POLL_JSON="$(gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --branch "${BRANCH}" --limit "${WORKFLOW_POLL_RUN_LIST_LIMIT}" --json databaseId,number,status,headSha,event)"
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
    sleep "${BACKEND_VERIFICATION_INTERVAL_SEC}"
  done

  if [[ -z "${RUN_ID}" ]]; then
    echo "ERROR: Timed out waiting for workflow_dispatch run on ${SHORT_SHA} to appear." >&2
    gh run list -R "${GH_REPO}" --workflow="${WORKFLOW_FILE}" --limit "${WORKFLOW_ERROR_RUN_LIST_LIMIT}"
    exit 1
  fi
  echo "==> Created ${WORKFLOW_FILE} run #${RUN_NUMBER} (ID ${RUN_ID}, status=${RUN_STATUS})."
fi

if [[ "${RUN_STATUS}" == "completed" ]]; then
  RUN_CONCLUSION="$(gh run view "${RUN_ID}" -R "${GH_REPO}" --json conclusion | python3 -c '
import json, sys
print(json.load(sys.stdin).get("conclusion") or "")
')"
  if [[ "${RUN_CONCLUSION}" != "success" ]]; then
    echo "ERROR: Run #${RUN_NUMBER} (ID ${RUN_ID}) completed with conclusion '${RUN_CONCLUSION}', not success." >&2
    exit 1
  fi
else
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
  ACTUAL_SHA="$(sha256_file "${OUT_DIR}/Khuu.ipa")"
  echo "==> Downloaded: ${OUT_DIR}/Khuu.ipa"
  echo "    SHA-256:    ${ACTUAL_SHA}"
  ls -lh "${OUT_DIR}/Khuu.ipa"
fi

if [[ "${RELEASE_MODE}" == "true" ]]; then
  echo "==> CI and IPA verification passed; checking/deploying backend..."
  release_backend_if_needed "${MAIN_SHA}" "${SHORT_SHA}"
  echo "==> Backend: ${BACKEND_UPDATE_STATUS}"
else
  echo "==> Backend: skipped (build-only mode)"
fi
echo "==> Done! Commit ${SHORT_SHA} | Run #${RUN_NUMBER} (${RUN_ID}) | Tag ${TAG} | Profile ${BUILD_PROFILE} | IPA: ${OUT_DIR}/Khuu.ipa"
