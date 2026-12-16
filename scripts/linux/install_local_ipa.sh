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
  gh release download "${TAG}" -R dotSML/thaitalk --pattern "Khuu.ipa" --dir "${OUT_DIR}" --clobber
else
  echo "==> Downloading latest Khuu.ipa release..."
  gh release download -R dotSML/thaitalk --pattern "Khuu.ipa" --dir "${OUT_DIR}" --clobber
fi

IPA_PATH="${OUT_DIR}/Khuu.ipa"
if [[ ! -f "${IPA_PATH}" ]]; then
  echo "ERROR: Khuu.ipa was not downloaded into ${OUT_DIR}." >&2
  exit 1
fi

echo "==> Downloaded: ${IPA_PATH}"
sha256sum "${IPA_PATH}"
ls -lh "${IPA_PATH}"

cat <<EOF

Next step to install on iPhone/iPad:
  - Wireless (recommended): Open LocalDevVPN -> Connect -> Open SideStore -> Install/Update Khuu from:
      https://dotSML.github.io/thaitalk/source.json
  - Direct local IPA import: Transfer ${IPA_PATH} to device and open in SideStore, or install via iloader over USB.
EOF
