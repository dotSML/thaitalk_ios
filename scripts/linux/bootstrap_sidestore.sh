#!/usr/bin/env bash
# One-time Linux USB bootstrap helper for iOS 26.2+ Developer Mode + SideStore via iloader.
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

echo "=== ThaiTalk Khuu Zero-Mac iOS Bootstrap (Linux USB -> SideStore) ==="

if ! command -v pymobiledevice3 >/dev/null 2>&1; then
  echo "ERROR: pymobiledevice3 not found. Install via: uv tool install pymobiledevice3" >&2
  exit 1
fi

if command -v systemctl >/dev/null 2>&1 && ! systemctl is-active --quiet usbmuxd 2>/dev/null; then
  echo "[WARN] usbmuxd is not active. Attempting to verify USB connection anyway..."
  echo "       If no device appears, run: sudo systemctl enable --now usbmuxd"
fi

echo ""
echo "Step 1/3: Checking connected iPhone/iPad over USB..."
DEVICES_JSON="$(pymobiledevice3 usbmux list)"
echo "${DEVICES_JSON}"

if [[ "${DEVICES_JSON}" == "[]" ]]; then
  echo ""
  echo "No iOS device detected over USB. Connect cable, unlock device, tap Trust, and re-run."
  exit 1
fi

echo ""
echo "Step 2/3: Revealing Developer Mode toggle in iOS Settings -> Privacy & Security..."
pymobiledevice3 amfi reveal-developer-mode || {
  echo "[INFO] Developer Mode may already be revealed/enabled, or the screen is locked."
}

echo ""
echo "Step 3/3: Bootstrap SideStore + pairing file using iloader"
if command -v iloader >/dev/null 2>&1; then
  echo "Found iloader at $(command -v iloader). Launching iloader..."
  iloader &
else
  echo "iloader is not currently on PATH."
  echo "Download the latest Linux release (AppImage / .rpm / .deb) from:"
  echo "  https://github.com/nab138/iloader/releases"
  echo "Then launch iloader, sign in with your Apple Account, and install SideStore."
fi

cat <<'EOF'

=== On-Device One-Time Completion Steps ===
1. Settings -> General -> VPN & Device Management -> Trust your Developer App certificate.
2. Settings -> Privacy & Security -> Developer Mode -> ON (reboot when prompted).
3. Install "LocalDevVPN" from the App Store, open it, and tap Connect.
4. Open SideStore, sign in with the same Apple Account, and refresh SideStore once.
5. In SideStore -> Sources -> "+", add your GitHub Pages source URL:
     https://dotSML.github.io/thaitalk_ios/source.json
6. Install "Khuu". Future updates and 7-day refreshes happen wirelessly over Wi-Fi!
EOF
