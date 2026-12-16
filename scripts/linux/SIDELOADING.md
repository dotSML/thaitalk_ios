# Zero-Mac iOS Sideloading Runbook for ThaiTalk Khuu (SideStore + GitHub Actions)

ThaiTalk **Khuu** (`ee.personal.khuu`) targets **iOS 26.2+** (iPhone & iPad) and builds completely without a Mac using GitHub Actions `macos-26` unsigned `Khuu.ipa` builds and wireless **SideStore + LocalDevVPN** refresh.

## 1. Prerequisites on Linux

- **`usbmuxd`**: USB multiplexing daemon (`sudo dnf install usbmuxd libimobiledevice-utils` on Fedora; `sudo apt install usbmuxd libimobiledevice-utils` on Debian/Ubuntu).
- **`pymobiledevice3`**: iOS USB lockdown & AMFI CLI (`uv tool install pymobiledevice3`).
- **`iloader`**: Cross-platform SideStore & pairing-file bootstrapper (`https://github.com/nab138/iloader/releases`).
- **`gh`**: GitHub CLI (`sudo dnf install gh`) for optional local IPA downloads.

Check your workstation and connected iOS device:

```bash
bash scripts/linux/check_ios_host.sh
```

## 2. One-Time USB Bootstrap (if SideStore is not already installed)

1. Connect iPhone/iPad via USB, unlock, and tap **Trust This Computer**.
2. Run:
   ```bash
   bash scripts/linux/bootstrap_sidestore.sh
   ```
3. In **iloader**, install **SideStore** + generate the pairing file (works with a free Apple Account because `Khuu.entitlements` has zero paid-only entitlements).
4. On your device:
   - **Settings → General → VPN & Device Management** → Trust your Apple Account.
   - **Settings → Privacy & Security → Developer Mode** → ON.
   - Install **LocalDevVPN** from the App Store, open it, and tap **Connect**.
   - Open **SideStore**, sign in, and refresh SideStore once.

## 3. Add the Khuu SideStore Source & Install

1. Open **LocalDevVPN** → ensure connected.
2. Open **SideStore → Sources → `+`**, and add:
   ```text
   https://dotSML.github.io/thaitalk/source.json
   ```
3. Tap **Khuu → Install**.
4. On first launch in **Khuu → Server & Audio**, verify the server URL (`https://khuu.sml.ee`) and enter your `KHUU_API_TOKEN`, then tap **Save & Test Connection**.

## 4. Wireless Updates & 7-Day Refreshes

Every push to `main` touching `ios/**` or `contracts/**` (or any `v*` tag) triggers `.github/workflows/ios-ci.yml`, runs `KhuuTests` on iOS 26 Simulator, builds an unsigned `Khuu.ipa`, uploads it to GitHub Releases, and updates `https://dotSML.github.io/thaitalk/source.json`. Open SideStore over Wi-Fi (with LocalDevVPN active) to install updates or refresh in one tap.
