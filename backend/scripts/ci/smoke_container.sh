#!/usr/bin/env bash
# Smoke-tests the backend Docker image:
#   - builds the image from backend/
#   - verifies /api/health is 200 and unknown /api/* returns JSON 404
#   - verifies firebase-applet-config.json is present at /app
#   - verifies fail-closed /api/ready (503 with reason) when KHUU_API_TOKEN is blank
#     in production, and 200 when configured
#
# Usage: backend/scripts/ci/smoke_container.sh [image-tag]
# Optional env: SMOKE_PORT (default: auto-pick via python if available, else 18080)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
IMAGE_TAG="${1:-khuu-smoke:local}"
API_TOKEN="smoke-test-token"

pick_port() {
  if [[ -n "${SMOKE_PORT:-}" ]]; then
    printf '%s' "${SMOKE_PORT}"
    return
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - <<'PY'
import socket
s = socket.socket()
s.bind(('127.0.0.1', 0))
print(s.getsockname()[1])
s.close()
PY
  else
    printf '18080'
  fi
}

wait_for_health() {
  local base_url="$1"
  local attempts=60
  for ((i = 0; i < attempts; i += 1)); do
    if curl -fsS "${base_url}/api/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "Container did not become healthy at ${base_url}/api/health" >&2
  return 1
}

run_container() {
  local name="$1"
  local port="$2"
  local token="$3"
  local -a env_args=(
    -e NODE_ENV=production
    -e PORT=3000
    -e TRUST_PROXY=1
    -e KHUU_DATA_DIR=/app/data
    -e VAPID_KEYS_PATH=/app/data/.vapid-keys.json
    -e DISABLE_CLIENT_DEV_CONFIG=1
  )
  if [[ -n "${token}" ]]; then
    env_args+=(-e "KHUU_API_TOKEN=${token}")
  else
    env_args+=(-e KHUU_API_TOKEN=)
  fi
  docker run -d --rm --name "${name}" \
    -p "127.0.0.1:${port}:3000" \
    "${env_args[@]}" \
    "${IMAGE_TAG}"
}

cleanup() {
  for name in "${CONTAINER_NOAUTH:-}" "${CONTAINER_AUTH:-}"; do
    if [[ -n "${name}" ]]; then
      docker rm -f "${name}" >/dev/null 2>&1 || true
    fi
  done
}
trap cleanup EXIT

echo "==> Building ${IMAGE_TAG} from ${BACKEND_DIR}"
docker build -t "${IMAGE_TAG}" "${BACKEND_DIR}"

PORT_NOAUTH="$(pick_port)"
CONTAINER_NOAUTH="khuu-smoke-noauth-$$"
echo "==> Starting fail-closed container on 127.0.0.1:${PORT_NOAUTH}"
run_container "${CONTAINER_NOAUTH}" "${PORT_NOAUTH}" "" >/dev/null
BASE_NOAUTH="http://127.0.0.1:${PORT_NOAUTH}"
wait_for_health "${BASE_NOAUTH}"

HEALTH_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_NOAUTH}/api/health")"
[[ "${HEALTH_STATUS}" == "200" ]] || { echo "Expected /api/health 200, got ${HEALTH_STATUS}" >&2; exit 1; }

READY_NOAUTH_STATUS="$(curl -sS -o /tmp/khuu-smoke-ready-noauth.json -w '%{http_code}' "${BASE_NOAUTH}/api/ready")"
[[ "${READY_NOAUTH_STATUS}" == "503" ]] || { echo "Expected /api/ready 503 without token, got ${READY_NOAUTH_STATUS}" >&2; cat /tmp/khuu-smoke-ready-noauth.json >&2; exit 1; }
grep -q '"reason"' /tmp/khuu-smoke-ready-noauth.json || { echo "Expected /api/ready 503 reason field" >&2; cat /tmp/khuu-smoke-ready-noauth.json >&2; exit 1; }

PROTECTED_STATUS="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_NOAUTH}/api/live-capabilities")"
[[ "${PROTECTED_STATUS}" == "503" ]] || { echo "Expected protected route 503 without token, got ${PROTECTED_STATUS}" >&2; exit 1; }

NOT_FOUND_HEADERS="$(curl -sS -D - -o /tmp/khuu-smoke-404.json "${BASE_NOAUTH}/api/does-not-exist")"
echo "${NOT_FOUND_HEADERS}" | grep -qi '^HTTP/1.1 404'
echo "${NOT_FOUND_HEADERS}" | grep -qi '^content-type:.*application/json'
grep -q 'API route not found' /tmp/khuu-smoke-404.json || { echo "Expected JSON 404 body" >&2; cat /tmp/khuu-smoke-404.json >&2; exit 1; }

docker exec "${CONTAINER_NOAUTH}" test -f /app/firebase-applet-config.json || {
  echo "firebase-applet-config.json missing from runtime image /app" >&2
  exit 1
}
docker rm -f "${CONTAINER_NOAUTH}" >/dev/null
CONTAINER_NOAUTH=""

PORT_AUTH="$(pick_port)"
CONTAINER_AUTH="khuu-smoke-auth-$$"
echo "==> Starting authenticated container on 127.0.0.1:${PORT_AUTH}"
run_container "${CONTAINER_AUTH}" "${PORT_AUTH}" "${API_TOKEN}" >/dev/null
BASE_AUTH="http://127.0.0.1:${PORT_AUTH}"
wait_for_health "${BASE_AUTH}"

READY_AUTH_STATUS="$(curl -sS -o /tmp/khuu-smoke-ready-auth.json -w '%{http_code}' "${BASE_AUTH}/api/ready")"
[[ "${READY_AUTH_STATUS}" == "200" ]] || { echo "Expected /api/ready 200 with token, got ${READY_AUTH_STATUS}" >&2; cat /tmp/khuu-smoke-ready-auth.json >&2; exit 1; }

CAP_STATUS="$(curl -sS -o /tmp/khuu-smoke-cap.json -w '%{http_code}' -H "Authorization: Bearer ${API_TOKEN}" "${BASE_AUTH}/api/live-capabilities")"
[[ "${CAP_STATUS}" == "200" ]] || { echo "Expected /api/live-capabilities 200 with token, got ${CAP_STATUS}" >&2; exit 1; }
grep -q '"devConfigEnabled":false' /tmp/khuu-smoke-cap.json || { echo "Expected DISABLE_CLIENT_DEV_CONFIG=1 (devConfigEnabled false)" >&2; cat /tmp/khuu-smoke-cap.json >&2; exit 1; }

echo "Container smoke checks passed for ${IMAGE_TAG}"
