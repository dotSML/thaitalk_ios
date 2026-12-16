#!/usr/bin/env bash
# Downloads and SHA-256 verifies the latest CI-built unsigned Khuu.ipa from GitHub Releases via gh CLI.
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT_DIR="${REPO_ROOT}/dist"
GH_REPO="${KHUU_GH_REPO:-dotSML/thaitalk_ios}"
CANONICAL_SIDESTORE_URL="https://dotSML.github.io/thaitalk_ios/source.json"

usage() {
  cat <<EOF
Usage: $(basename "$0") [RELEASE_TAG]

Downloads unsigned Khuu.ipa (and verifies SHA-256 against source.json) into:
  ${OUT_DIR}/Khuu.ipa

Environment overrides:
  KHUU_GH_REPO   GitHub repository in owner/name format (default: dotSML/thaitalk_ios)

Options:
  -h, --help     Show this help message
EOF
}

TAG=""
case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
  "")
    TAG=""
    ;;
  -*)
    echo "ERROR: Unknown option '${1}'." >&2
    usage >&2
    exit 1
    ;;
  *)
    TAG="${1}"
    ;;
esac

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: GitHub CLI (gh) is required." >&2
  echo "       Fedora:        sudo dnf install gh" >&2
  echo "       Debian/Ubuntu: sudo apt install gh" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

if [[ -n "${TAG}" ]]; then
  echo "==> Downloading Khuu.ipa & source.json from release tag '${TAG}' (${GH_REPO})..."
  gh release download "${TAG}" -R "${GH_REPO}" --pattern "Khuu.ipa" --dir "${TMP_DIR}" --clobber
  gh release download "${TAG}" -R "${GH_REPO}" --pattern "source.json" --dir "${TMP_DIR}" --clobber 2>/dev/null || true
else
  echo "==> Downloading latest Khuu.ipa & source.json release (${GH_REPO})..."
  gh release download -R "${GH_REPO}" --pattern "Khuu.ipa" --dir "${TMP_DIR}" --clobber
  gh release download -R "${GH_REPO}" --pattern "source.json" --dir "${TMP_DIR}" --clobber 2>/dev/null || true
fi

TMP_IPA="${TMP_DIR}/Khuu.ipa"
TMP_SOURCE="${TMP_DIR}/source.json"

if [[ ! -f "${TMP_IPA}" ]]; then
  echo "ERROR: Khuu.ipa was not downloaded into temporary directory." >&2
  exit 1
fi

ACTUAL_SHA="$(sha256sum "${TMP_IPA}" | awk '{print $1}')"

if [[ -s "${TMP_SOURCE}" ]] && command -v python3 >/dev/null 2>&1; then
  EXPECTED_SHA="$(python3 -c '
import json, sys
doc = json.load(open(sys.argv[1], encoding="utf-8"))
tag = sys.argv[2]
apps = doc.get("apps", [])
if not apps:
    sys.exit(0)
versions = apps[0].get("versions", [])
if tag:
    for v in versions:
        if f"/{tag}/" in str(v.get("downloadURL", "")):
            print(v.get("sha256", ""))
            sys.exit(0)
if versions:
    print(versions[0].get("sha256", ""))
' "${TMP_SOURCE}" "${TAG}")"

  if [[ -n "${EXPECTED_SHA}" ]]; then
    if [[ "${ACTUAL_SHA}" != "${EXPECTED_SHA}" ]]; then
      echo "ERROR: SHA-256 mismatch for Khuu.ipa!" >&2
      echo "  Expected: ${EXPECTED_SHA}" >&2
      echo "  Actual:   ${ACTUAL_SHA}" >&2
      exit 1
    fi
    echo "==> SHA-256 verified against source.json: ${ACTUAL_SHA}"
  else
    echo "[WARN] source.json did not contain a sha256 entry for verification; continuing."
  fi
else
  echo "[WARN] source.json not found on release; skipping SHA-256 manifest verification."
fi

mkdir -p "${OUT_DIR}"
IPA_PATH="${OUT_DIR}/Khuu.ipa"
mv -f "${TMP_IPA}" "${IPA_PATH}"

echo "==> Downloaded: ${IPA_PATH}"
echo "    SHA-256:    ${ACTUAL_SHA}"
ls -lh "${IPA_PATH}"

if command -v idevice_id >/dev/null 2>&1; then
  USB_DEVICES="$(idevice_id -l 2>/dev/null || true)"
  if [[ -n "${USB_DEVICES}" ]]; then
    echo "==> USB iOS device detected:"
    echo "${USB_DEVICES}" | sed 's/^/    /'
  else
    echo "==> No USB iOS device detected yet (connect iPhone/iPad via USB, unlock, and tap Trust)."
  fi
elif command -v pymobiledevice3 >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  if USB_JSON="$(pymobiledevice3 usbmux list 2>/dev/null)"; then
    USB_SUMMARY="$(python3 -c '
import json, sys
try:
    devs = json.load(sys.stdin)
except Exception:
    devs = []
for d in devs if isinstance(devs, list) else []:
    print(d.get("UniqueDeviceID") or d.get("Identifier") or str(d))
' <<< "${USB_JSON}")"
    if [[ -n "${USB_SUMMARY}" ]]; then
      echo "==> USB iOS device detected (pymobiledevice3):"
      echo "${USB_SUMMARY}" | sed 's/^/    /'
    else
      echo "==> No USB iOS device detected yet (connect iPhone/iPad via USB, unlock, and tap Trust)."
    fi
  fi
fi

cat <<EOF

Next step to install on iPhone/iPad:
  - USB via iloader (recommended): Open iloader, select your connected device, and install:
      ${IPA_PATH}
  - Optional wireless SideStore feed:
      ${CANONICAL_SIDESTORE_URL}
EOF
