# Zero-Mac iOS Sideloading Runbook for ThaiTalk Khuu (USB via `iloader` + GitHub Actions)

ThaiTalk **Khuu** (`ee.personal.khuu`) targets **iOS 26.2+** (iPhone & iPad) and builds completely without a Mac using GitHub Actions `macos-26` unsigned `Khuu.ipa` builds installed over USB via **`iloader`** (with optional wireless SideStore OTA support).

## 1. Prerequisites on Linux

- **`usbmuxd`**: USB multiplexing daemon (`sudo dnf install usbmuxd libimobiledevice-utils` on Fedora; `sudo apt install usbmuxd libimobiledevice-utils` on Debian/Ubuntu).
- **`pymobiledevice3`**: iOS USB lockdown & AMFI CLI (`uv tool install pymobiledevice3`).
- **`iloader`**: Cross-platform USB IPA installer & pairing-file tool (`https://github.com/nab138/iloader/releases`).
- **`gh`**: GitHub CLI (`sudo dnf install gh`) for downloading CI-built IPAs from GitHub Releases.

Check your workstation and connected iOS device:

```bash
bash scripts/linux/check_ios_host.sh
```

## 2. Install or Update Khuu over USB (`iloader` — Primary Workflow)

1. Connect your iPhone/iPad via USB, unlock it, and tap **Trust This Computer**.
2. Download the latest CI-built `Khuu.ipa` into `dist/Khuu.ipa`:
   ```bash
   bash scripts/linux/install_local_ipa.sh
   ```
   (Pass a specific release tag as the first argument if needed, e.g. `bash scripts/linux/install_local_ipa.sh v1.9.4-build.5`.)
3. In **iloader**, sign in with your Apple Account (a free Apple Account works because `Khuu.entitlements` has zero paid-only entitlements), select your USB-connected device, and install `dist/Khuu.ipa`.
4. First time only on iPhone/iPad:
   - **Settings → General → VPN & Device Management** → Trust your Apple Account.
   - **Settings → Privacy & Security → Developer Mode** → ON (reboot if prompted).
5. On first launch in **Khuu → Server & Audio**, verify the server URL (`https://khuu.sml.ee`) and enter your `KHUU_API_TOKEN`, then tap **Save & Test Connection**.

Every push to `main` touching `ios/**` or `contracts/**` (or any `v*` tag) triggers `.github/workflows/ios-ci.yml`, runs `KhuuTests` on iOS 26 Simulator, builds an unsigned `Khuu.ipa`, and uploads it to GitHub Releases. Re-run `bash scripts/linux/install_local_ipa.sh` and install `dist/Khuu.ipa` in **iloader** whenever you want to update or refresh over USB.

## 3. Optional Wireless SideStore Alternative

If you prefer wireless 7-day refreshes later:

1. Bootstrap SideStore via USB once with `bash scripts/linux/bootstrap_sidestore.sh` and install **LocalDevVPN** from the App Store.
2. Connect **LocalDevVPN**, open **SideStore → Sources → `+`**, and add:
   ```text
   https://khuu.sml.ee/sidestore/source.json
   ```
3. Tap **Khuu → Install / Update**.
