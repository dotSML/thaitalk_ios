# Zero-Mac iOS Sideloading Runbook for ThaiTalk Khuu (USB via `iloader` + GitHub Actions)

ThaiTalk **Khuu** (`ee.personal.khuu`) targets **iOS 26.2+** (iPhone & iPad) and builds completely without a Mac using GitHub Actions `macos-26` unsigned `Khuu.ipa` builds installed over USB via **`iloader`** (with optional wireless SideStore OTA support).

## 1. Prerequisites on Linux

- **`usbmuxd`**: USB multiplexing daemon (`sudo dnf install usbmuxd libimobiledevice-utils` on Fedora; `sudo apt install usbmuxd libimobiledevice-utils` on Debian/Ubuntu).
- **`pymobiledevice3`**: iOS USB lockdown & AMFI CLI (`uv tool install pymobiledevice3`).
- **`iloader`**: Cross-platform USB IPA installer & pairing-file tool (`https://github.com/nab138/iloader/releases`).
- **`gh`**: GitHub CLI (`sudo dnf install gh` on Fedora; `sudo apt install gh` on Debian/Ubuntu) for downloading CI-built IPAs from GitHub Releases.

Check your workstation and connected iOS device:

```bash
bash scripts/linux/check_ios_host.sh
```

## 2. Install or Update Khuu over USB (`iloader` — Primary Workflow)

1. Connect your iPhone/iPad via USB, unlock it, and tap **Trust This Computer**.
2. Download and SHA-256 verify the latest CI-built `Khuu.ipa` into `dist/Khuu.ipa`:
   ```bash
   bash scripts/linux/install_local_ipa.sh
   ```
   (Pass a specific release tag as the first argument if needed, e.g. `bash scripts/linux/install_local_ipa.sh v1.9.4-build.5`, or `--help` for options.)
3. In **iloader**, sign in with your Apple Account. Default CI builds use the **`sideload`** profile (`build_profile=sideload`, default in `.github/workflows/ios-ci.yml`; the release helper accepts `--profile sideload|signed` or `KHUU_BUILD_PROFILE`): the app and widget are built with empty sideload entitlements (`Khuu/App/Khuu.Sideload.entitlements` and `KhuuWidgets/KhuuWidgets.Sideload.entitlements`, no restricted App Groups, no CarPlay entitlement, and no `aps-environment`). Free Apple ID profiles cannot include restricted entitlements, so `iloader` automatically provisions the dynamic App Group using 1 App ID via `ReuseMain` (e.g. `group.ee.personal.khuu.<TEAM>`); at runtime `KhuuSharedWidgetState.swift` tries `ALTAppGroups`, then `group.<hostBundleID>`, then `group.ee.personal.khuu`, and falls back to the shared Keychain when no shared container is available. The **`signed`** profile (`build_profile=signed` / `--profile signed`) keeps the full paid-profile entitlements (`Khuu/App/Khuu.entitlements`: App Group `group.ee.personal.khuu` + CarPlay voice-based conversation; `KhuuWidgets/KhuuWidgets.entitlements`: App Group `group.ee.personal.khuu`) and requires a paid provisioning profile containing those capabilities; CI still archives unsigned for packaging and verification. Select your USB-connected device, and install `dist/Khuu.ipa` with **App Extensions enabled** (uses 2 of your 10 weekly Free Apple ID App IDs: `ee.personal.khuu` + `ee.personal.khuu.widgets`).
4. First time only on iPhone/iPad:
   - **Settings → General → VPN & Device Management** → Trust your Apple Account.
   - **Settings → Privacy & Security → Developer Mode** → ON (reboot if prompted).
   - **Settings → Apps → Khuu → Live Activities** → ON (enables iOS 26 CarPlay Dashboard & Lock Screen Live Activity).
5. On first launch in **Khuu → Server & Audio**, verify the server URL (`https://khuu.sml.ee`) and enter your `KHUU_API_TOKEN`, then tap **Save & Test Connection**.

### Entitlements profiles, privacy manifests & widget sideloading

- Signed/full entitlements: `Khuu/App/Khuu.entitlements` contains exactly `com.apple.security.application-groups = ["group.ee.personal.khuu"]` and `com.apple.developer.carplay-voice-based-conversation = true` (no `aps-environment`). `KhuuWidgets/KhuuWidgets.entitlements` contains only the matching App Group. Use these with a paid Apple Developer provisioning profile (`--profile signed` / CI `build_profile=signed`).
- Sideload entitlements: `Khuu/App/Khuu.Sideload.entitlements` and `KhuuWidgets/KhuuWidgets.Sideload.entitlements` are intentionally empty `<dict/>` plists for Free Apple ID / SideStore / iloader / Linux builds (`--profile sideload`, the default). CI overrides `CODE_SIGN_ENTITLEMENTS` globally with the empty app plist for sideload builds, which applies to both the app and widget targets; the empty widget plist is kept for per-target signing setups.
- Privacy: both `Khuu/App/PrivacyInfo.xcprivacy` and `KhuuWidgets/PrivacyInfo.xcprivacy` are bundled as resources. The app manifest declares no tracking, no tracking domains, collected-data purposes for app functionality, and required-reason APIs UserDefaults (`CA92.1`), SystemBootTime (`35F9.1`), and FileTimestamp (`C617.1`); the widget manifest declares empty collected-data and API arrays. `Khuu/App/Info.plist` sets `ITSAppUsesNonExemptEncryption=false`.
- CI validation: `ios-ci.yml` lints all four entitlement plists and both privacy manifests with `plutil -lint`, and `scripts/ci/check_contracts.py` enforces the exact entitlement keys, empty sideload plists, privacy-manifest declarations, and encryption-compliance key. Windows for `signed` builds still need a paid provisioning profile (see `SIG-01`/`SIG-04` in `PRIORITIZED_BACKLOG.md`).

## 3. Using Khuu in CarPlay (Dashboard Live Activity + Big CarPlay Widget, Zero Paid Entitlements)

- **CarPlay Dashboard Live Activity (iOS 26+):** When you start Live mode in Khuu, a glanceable high-contrast bilingual translation card automatically mirrors onto the CarPlay Dashboard beside Maps. Ensure **Settings → General → CarPlay → [Your Car] → Live Activities** is ON (and keep App Extensions enabled when signing in `iloader` / SideStore).
- **Big CarPlay Widget (`Khuu Live`):** For a full-height, touchscreen-interactive translation card, add the widget on iPhone/iPad in **Settings → General → CarPlay → [Your Car] → Widgets → `+` → Khuu Live** (it also works in StandBy and on the Home Screen). Then swipe left from the CarPlay Dashboard to the CarPlay Widgets screen. The widget updates live while Khuu is running (including while the iPhone stays locked) via the dynamic App Group that `iloader` provisions automatically, and its **Mute/Resume**, **Replay**, **Stop**, and **Start Live** buttons run directly in Khuu without unlocking the phone.
- **Automatic CarPlay Audio Routing:** When CarPlay connects, Khuu automatically switches to the **CarPlay / Car Audio** profile (preferring the vehicle's cabin mic with automotive AEC and tuning echo-shield tail latency for car speakers) and restores your previous profile when disconnected. You can toggle this in **Server & Audio** or **Live Settings**.
- **Full-screen CarPlay app (requires Apple approval):** Khuu also ships a CarPlay template app scene (`KhuuCarPlaySceneDelegate`) with a **Live** tab (current translation, pronunciation, status, and Mute/Unmute, Replay, Stop — or Start Live when idle) and a **Recent** tab (history with detail views). It uses `com.apple.developer.carplay-voice-based-conversation` (minimum iOS 26.4). To enable it:
  1. Request the CarPlay voice-based conversational entitlement at `https://developer.apple.com/carplay` (requires a paid Apple Developer account and Apple review).
  2. Enable the matching CarPlay capability on the `ee.personal.khuu` App ID and create a provisioning profile that includes it.
  3. Sign the build with that provisioning profile (the entitlement key is present in `Khuu/App/Khuu.entitlements`; use the `signed` build profile so the sideload override does not strip it).
  Without that entitlement the Khuu app icon will not appear on the CarPlay Home Screen; the Dashboard Live Activity and CarPlay Widget surfaces remain available regardless. Note: Apple's voice-based conversational guidelines require a voice-first experience and may reject a text-first translation UI during review.

Every push to `main` touching `Khuu/**`, `KhuuTests/**`, `KhuuWidgets/**`, `project.yml`, or `contracts/**` (or any `v*` tag) triggers `.github/workflows/ios-ci.yml`, runs `KhuuTests` on iOS 26.2+ Simulator, builds an unsigned `Khuu.ipa`, and uploads it to GitHub Releases. Re-run `bash scripts/linux/install_local_ipa.sh` and install `dist/Khuu.ipa` in **iloader** whenever you want to update or refresh over USB.

## 4. Optional Wireless SideStore Alternative

If you prefer wireless 7-day refreshes later:

1. Bootstrap SideStore via USB once with `bash scripts/linux/bootstrap_sidestore.sh` and install **LocalDevVPN** from the App Store.
2. Connect **LocalDevVPN**, open **SideStore → Sources → `+`**, and add:
   ```text
   https://dotSML.github.io/thaitalk_ios/source.json
   ```
3. Tap **Khuu → Install / Update**.
