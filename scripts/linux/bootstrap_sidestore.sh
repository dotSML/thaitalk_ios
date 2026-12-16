#!/usr/bin/env bash
# One-time Linux USB bootstrap helper for iOS 26.2+ Developer Mode + SideStore via iloader.
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"
CANONICAL_SIDESTORE_URL="https://dotSML.github.io/thaitalk_ios/source.json"

echo "=== ThaiTalk Khuu Zero-Mac iOS Bootstrap (Linux USB -> SideStore) ==="

if ! command -v pymobiledevice3 >/dev/null 2>&1; then
  echo "ERROR: pymobiledevice3 not found. Install via: uv tool install pymobiledevice3" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "ERROR: python3 is required to parse USB device output." >&2
  exit 1
fi

if command -v systemctl >/dev/null 2>&1 && ! systemctl is-active --quiet usbmuxd 2>/dev/null; then
  echo "[WARN] usbmuxd is not active. Attempting to verify USB connection anyway..."
  echo "       If no device appears, run: sudo systemctl enable --now usbmuxd"
fi

echo ""
echo "Step 1/3: Checking connected iPhone/iPad over USB..."
if ! DEVICES_JSON="$(pymobiledevice3 usbmux list)"; then
  echo "ERROR: 'pymobiledevice3 usbmux list' failed. Ensure usbmuxd is running and USB cable is connected." >&2
  exit 1
fi
echo "${DEVICES_JSON}"

DEVICE_COUNT="$(python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception as exc:
    sys.stderr.write(f"ERROR: Failed to parse usbmux JSON: {exc}\n")
    sys.exit(2)
print(len(data) if isinstance(data, list) else 0)
' <<< "${DEVICES_JSON}")"

if [[ "${DEVICE_COUNT}" -eq 0 ]]; then
  echo ""
  echo "No iOS device detected over USB. Connect cable, unlock device, tap Trust, and re-run."
  exit 1
fi

echo ""
echo "Step 2/3: Revealing Developer Mode toggle in iOS Settings -> Privacy & Security..."
AMFI_STDERR_FILE="$(mktemp)"
trap 'rm -f "${AMFI_STDERR_FILE}"' EXIT
if ! pymobiledevice3 amfi reveal-developer-mode 2>"${AMFI_STDERR_FILE}"; then
  echo "[INFO] Developer Mode reveal returned non-zero (it may already be revealed/enabled, or the screen is locked)."
  if [[ -s "${AMFI_STDERR_FILE}" ]]; then
    echo "       amfi stderr:"
    sed 's/^/         /' "${AMFI_STDERR_FILE}"
  fi
fi

echo ""
echo "Step 3/3: Bootstrap SideStore + pairing file using iloader"
if command -v iloader >/dev/null 2>&1; then
  ILOADER_BIN="$(command -v iloader)"
  echo "Found iloader at ${ILOADER_BIN}. Launching iloader in background..."
  nohup "${ILOADER_BIN}" >/dev/null 2>&1 &
  disown || true
else
  echo "iloader is not currently on PATH."
  echo "Download the latest Linux release (AppImage / .rpm / .deb) from:"
  echo "  https://github.com/nab138/iloader/releases"
  echo "Then launch iloader, sign in with your Apple Account, and install SideStore."
fi

cat <<EOF

=== On-Device One-Time Completion Steps ===
1. Settings -> General -> VPN & Device Management -> Trust your Developer App certificate.
2. Settings -> Privacy & Security -> Developer Mode -> ON (reboot when prompted).
3. Install "LocalDevVPN" from the App Store, open it, and tap Connect.
4. Open SideStore, sign in with the same Apple Account, and refresh SideStore once.
5. In SideStore -> Sources -> "+", add your SideStore source URL:
     ${CANONICAL_SIDESTORE_URL}
6. Install "Khuu". Future updates and 7-day refreshes happen wirelessly over Wi-Fi!
EOF
