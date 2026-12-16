#!/usr/bin/env bash
# Downloads the latest CI-built unsigned Khuu.ipa from GitHub Releases via gh CLI.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT_DIR="${REPO_ROOT}/dist"
TAG="${1:-}"

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: GitHub CLI (gh) is required. Install with: sudo dnf install gh" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"

if [[ -n "${TAG}" ]]; then
  echo "==> Downloading Khuu.ipa from release tag '${TAG}'..."
  gh release download "${TAG}" -R dotSML/thaitalk_ios --pattern "Khuu.ipa" --dir "${OUT_DIR}" --clobber
else
  echo "==> Downloading latest Khuu.ipa release..."
  gh release download -R dotSML/thaitalk_ios --pattern "Khuu.ipa" --dir "${OUT_DIR}" --clobber
fi

IPA_PATH="${OUT_DIR}/Khuu.ipa"
if [[ ! -f "${IPA_PATH}" ]]; then
  echo "ERROR: Khuu.ipa was not downloaded into ${OUT_DIR}." >&2
  exit 1
fi

echo "==> Downloaded: ${IPA_PATH}"
sha256sum "${IPA_PATH}"
ls -lh "${IPA_PATH}"

if command -v idevice_id >/dev/null 2>&1; then
  USB_DEVICES="$(idevice_id -l 2>/dev/null || true)"
  if [[ -n "${USB_DEVICES}" ]]; then
    echo "==> USB iOS device detected:"
    echo "${USB_DEVICES}" | sed 's/^/    /'
  else
    echo "==> No USB iOS device detected yet (connect iPhone/iPad via USB, unlock, and tap Trust)."
  fi
fi

cat <<EOF

Next step to install on iPhone/iPad:
  - USB via iloader (recommended): Open iloader, select your connected device, and install:
      ${IPA_PATH}
  - Optional wireless SideStore feed:
      https://khuu.sml.ee/sidestore/source.json
EOF
