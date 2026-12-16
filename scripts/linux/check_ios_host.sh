#!/usr/bin/env bash
# Read-only diagnostic checking Linux USB sideloading prerequisites for iPhone/iPad (iOS 26.2+).
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

echo "=== ThaiTalk Khuu Linux iOS Host Diagnostic ==="
echo "OS: $(uname -srm)"

check_cmd() {
  local name="$1"
  if command -v "${name}" >/dev/null 2>&1; then
    echo "[OK]   ${name}: $(command -v "${name}")"
    return 0
  else
    echo "[MISS] ${name}: not found in PATH"
    return 1
  fi
}

echo ""
echo "--- Toolchain ---"
if ! check_cmd usbmuxd; then
  echo "       Fedora:        sudo dnf install usbmuxd libimobiledevice-utils"
  echo "       Debian/Ubuntu: sudo apt install usbmuxd libimobiledevice-utils"
fi
if ! check_cmd pymobiledevice3; then
  echo "       Install:       uv tool install pymobiledevice3 (or pipx install pymobiledevice3)"
fi
if ! check_cmd gh; then
  echo "       Fedora:        sudo dnf install gh"
  echo "       Debian/Ubuntu: sudo apt install gh"
fi
if ! check_cmd iloader; then
  echo "       Download:      https://github.com/nab138/iloader/releases"
fi

echo ""
echo "--- usbmuxd service ---"
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet usbmuxd 2>/dev/null; then
    echo "[OK]   usbmuxd systemd unit is active"
  else
    echo "[WARN] usbmuxd systemd unit is not active (start via: sudo systemctl enable --now usbmuxd)"
  fi
elif pgrep -x usbmuxd >/dev/null 2>&1; then
  echo "[OK]   usbmuxd process is running"
else
  echo "[WARN] usbmuxd does not appear to be running"
fi

echo ""
echo "--- Connected USB iOS Devices ---"
if command -v pymobiledevice3 >/dev/null 2>&1; then
  pymobiledevice3 usbmux list || true
  echo ""
  echo "--- Lockdown Version Check ---"
  LOCKDOWN_ERR="$(mktemp)"
  trap 'rm -f "${LOCKDOWN_ERR}"' EXIT
  if LOCKDOWN_OUT="$(pymobiledevice3 lockdown info 2>"${LOCKDOWN_ERR}")"; then
    echo "${LOCKDOWN_OUT}" | grep -E 'DeviceName|ProductType|ProductVersion|UniqueDeviceID' || true
  else
    echo "[INFO] No trusted/unlocked iPhone/iPad detected over USB right now."
    if [[ -s "${LOCKDOWN_ERR}" ]]; then
      echo "       lockdown stderr:"
      sed 's/^/         /' "${LOCKDOWN_ERR}"
    fi
    echo "       Plug in iPhone/iPad via USB, unlock it, and tap 'Trust This Computer'."
  fi
else
  echo "[SKIP] pymobiledevice3 not installed."
fi
