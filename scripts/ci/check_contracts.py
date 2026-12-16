#!/usr/bin/env python3
"""Contract & packaging validator for the Khuu iOS Swift app."""

from __future__ import annotations

import json
import plistlib
import struct
import sys
from pathlib import Path
from typing import Any

REQUIRED_FIXTURES = (
    "http_live_capabilities.json",
    "http_translate.json",
    "http_voice_turn.json",
    "http_tts.json",
    "http_phonetic_enrich.json",
    "http_walkie_room.json",
    "ws_live_client_frames.json",
    "ws_live_server_frames.json",
    "ws_walkie_frames.json",
)

REQUIRED_HTTP_PATHS = (
    "/api/health",
    "/api/live-capabilities",
    "/api/translate",
    "/api/voice-turn",
    "/api/tts",
    "/api/phonetic-enrich",
    "/api/walkie/rooms",
)

REQUIRED_PRIVACY_KEYS = (
    "NSMicrophoneUsageDescription",
    "NSCameraUsageDescription",
    "NSLocalNetworkUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
    "NSSpeechRecognitionUsageDescription",
)

REQUIRED_BONJOUR_SERVICES = (
    "_khuu-walkie._tcp",
    "_khuu-walkie._udp",
)

REQUIRED_FONT_FILES = (
    "NotoSansThai-Regular.ttf",
    "NotoSansThai-Medium.ttf",
    "NotoSansThai-SemiBold.ttf",
    "NotoSansThai-Bold.ttf",
)


def _read_text(path: Path) -> str:
    if not path.is_file():
        raise FileNotFoundError(f"Missing expected file: {path}")
    return path.read_text(encoding="utf-8")


def _validate_png_icon(icon_path: Path) -> list[str]:
    errors: list[str] = []
    if not icon_path.is_file():
        return [f"Missing AppIcon PNG at {icon_path}"]
    raw = icon_path.read_bytes()
    if len(raw) < 29 or raw[:8] != b"\x89PNG\r\n\x1a\n":
        return [f"Invalid PNG signature in {icon_path}"]
    ihdr_len = struct.unpack(">I", raw[8:12])[0]
    ihdr_type = raw[12:16]
    if ihdr_type != b"IHDR" or ihdr_len != 13:
        return [f"Invalid PNG IHDR chunk in {icon_path}"]
    width, height, bit_depth, color_type = struct.unpack(">IIBB", raw[16:26])
    if (width, height) != (1024, 1024):
        errors.append(f"AppIcon must be 1024x1024, got {width}x{height}")
    if bit_depth != 8:
        errors.append(f"AppIcon must be 8-bit depth, got {bit_depth}")
    if color_type != 2:
        errors.append(f"AppIcon must be opaque RGB (color_type=2, no alpha), got {color_type}")
    return errors


def _validate_ui_app_fonts(plist_data: dict[str, Any], plist_label: str, fonts_dir: Path) -> list[str]:
    errors: list[str] = []
    ui_fonts = plist_data.get("UIAppFonts")
    if not isinstance(ui_fonts, list):
        return [f"{plist_label} missing UIAppFonts array"]
    for font_name in REQUIRED_FONT_FILES:
        if font_name not in ui_fonts:
            errors.append(f"{plist_label} UIAppFonts missing {font_name}")
    for entry in ui_fonts:
        if not isinstance(entry, str) or not entry.strip():
            errors.append(f"{plist_label} UIAppFonts contains invalid entry: {entry!r}")
            continue
        if not (fonts_dir / entry).is_file():
            errors.append(f"{plist_label} references missing font file on disk: {fonts_dir / entry}")
    return errors


def validate_repo(repo_root: Path) -> list[str]:
    errors: list[str] = []
    fixtures_dir = repo_root / "contracts" / "fixtures" / "v1"

    # 1. Validate all JSON fixtures exist and parse cleanly
    loaded: dict[str, Any] = {}
    for name in REQUIRED_FIXTURES:
        path = fixtures_dir / name
        if not path.is_file():
            errors.append(f"Missing contract fixture: {path}")
            continue
        try:
            loaded[name] = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"Invalid JSON in {name}: {exc}")

    if errors:
        return errors

    # 2. Load Swift protocol sources individually for per-file validation
    try:
        models_src = _read_text(repo_root / "Khuu/Protocol/KhuuModels.swift")
        frames_src = _read_text(repo_root / "Khuu/Protocol/LiveWireFrames.swift")
        api_src = _read_text(repo_root / "Khuu/Protocol/KhuuAPIClient.swift")
        live_ws_src = _read_text(repo_root / "Khuu/Protocol/LiveWebSocketClient.swift")
        walkie_ws_src = _read_text(repo_root / "Khuu/Protocol/WalkieWebSocketClient.swift")
    except FileNotFoundError as exc:
        return [str(exc)]

    # 3. Verify HTTP + WS routes exist in their dedicated Swift clients
    for endpoint in REQUIRED_HTTP_PATHS:
        if endpoint not in api_src:
            errors.append(f"KhuuAPIClient.swift missing HTTP route: {endpoint}")

    if "/ws/live-translate" not in live_ws_src:
        errors.append("LiveWebSocketClient.swift missing WS path: /ws/live-translate")
    if "/ws/walkie" not in walkie_ws_src:
        errors.append("WalkieWebSocketClient.swift missing WS path: /ws/walkie")

    # 4. Verify live client & server frame types exist in LiveWireFrames.swift
    client_frames = loaded["ws_live_client_frames.json"].get("frames", [])
    for frame in client_frames:
        ftype = frame.get("type")
        if isinstance(ftype, str) and f'"{ftype}"' not in frames_src:
            errors.append(f"LiveWireFrames.swift missing client frame type: {ftype}")

    server_frames = loaded["ws_live_server_frames.json"].get("frames", [])
    for frame in server_frames:
        ftype = frame.get("type")
        if isinstance(ftype, str) and f'"{ftype}"' not in frames_src:
            errors.append(f"LiveWireFrames.swift missing server frame type: {ftype}")

    walkie_events = loaded["ws_walkie_frames.json"].get("events", [])
    for ev in walkie_events:
        etype = ev.get("type")
        if isinstance(etype, str) and f'"{etype}"' not in frames_src:
            errors.append(f"LiveWireFrames.swift missing WalkieServerEvent type: {etype}")

    # 5. Verify live model & TTS IDs from capabilities fixture exist in KhuuModels.swift
    caps = loaded["http_live_capabilities.json"]
    for model in caps.get("models", []):
        mid = model.get("id")
        if isinstance(mid, str) and f'"{mid}"' not in models_src:
            errors.append(f"KhuuModels.swift missing LiveModelId: {mid}")
    for tts in caps.get("ttsBackends", []):
        tid = tts.get("id")
        if isinstance(tid, str) and f'"{tid}"' not in models_src:
            errors.append(f"KhuuModels.swift missing LiveTtsBackend: {tid}")

    # 6. Verify Walkie DTO keys exist in KhuuModels.swift
    walkie_fixture = loaded["http_walkie_room.json"]
    for section in ("room", "member", "message"):
        obj = walkie_fixture.get(section, {})
        for key in obj.keys():
            if key not in models_src:
                errors.append(f"KhuuModels.swift missing Walkie {section} key: {key}")

    # 7. Verify iOS packaging invariants for Free Apple ID / SideStore
    fonts_dir = repo_root / "Khuu" / "Resources" / "Fonts"

    entitlements_path = repo_root / "Khuu" / "App" / "Khuu.entitlements"
    if not entitlements_path.is_file():
        errors.append(f"Missing entitlements file: {entitlements_path}")
    else:
        ent = plistlib.loads(entitlements_path.read_bytes())
        if not isinstance(ent, dict) or len(ent) != 0:
            errors.append("Khuu.entitlements must be an empty <dict/> for Free Apple ID / SideStore")

    info_plist_path = repo_root / "Khuu" / "App" / "Info.plist"
    if not info_plist_path.is_file():
        errors.append(f"Missing Info.plist: {info_plist_path}")
    else:
        info = plistlib.loads(info_plist_path.read_bytes())
        for key in REQUIRED_PRIVACY_KEYS:
            if not isinstance(info.get(key), str) or not info[key].strip():
                errors.append(f"Info.plist missing privacy key: {key}")

        bonjour = info.get("NSBonjourServices", [])
        if not isinstance(bonjour, list):
            errors.append("Info.plist NSBonjourServices must be an array")
        else:
            for svc in REQUIRED_BONJOUR_SERVICES:
                if svc not in bonjour:
                    errors.append(f"Info.plist NSBonjourServices missing required service: {svc}")

        url_types = info.get("CFBundleURLTypes", [])
        schemes: set[str] = set()
        if isinstance(url_types, list):
            for entry in url_types:
                if isinstance(entry, dict) and isinstance(entry.get("CFBundleURLSchemes"), list):
                    schemes.update(s for s in entry["CFBundleURLSchemes"] if isinstance(s, str))
        if "khuu" not in schemes:
            errors.append("Info.plist CFBundleURLTypes must register URL scheme 'khuu'")

        errors.extend(_validate_ui_app_fonts(info, "Khuu/App/Info.plist", fonts_dir))

        bg_modes = info.get("UIBackgroundModes", [])
        if "audio" not in bg_modes:
            errors.append("Info.plist UIBackgroundModes must include 'audio'")
        if info.get("NSSupportsLiveActivities") is not True:
            errors.append("Info.plist must set NSSupportsLiveActivities=true for CarPlay Live Activities")
        if info.get("NSSupportsLiveActivitiesFrequentUpdates") is not True:
            errors.append("Info.plist must set NSSupportsLiveActivitiesFrequentUpdates=true for real-time updates")

    widget_ent_path = repo_root / "KhuuWidgets" / "KhuuWidgets.entitlements"
    if not widget_ent_path.is_file():
        errors.append(f"Missing widget entitlements file: {widget_ent_path}")
    else:
        w_ent = plistlib.loads(widget_ent_path.read_bytes())
        if not isinstance(w_ent, dict) or len(w_ent) != 0:
            errors.append("KhuuWidgets.entitlements must be an empty <dict/> for Free Apple ID / SideStore")

    widget_info_path = repo_root / "KhuuWidgets" / "Info.plist"
    if not widget_info_path.is_file():
        errors.append(f"Missing widget Info.plist: {widget_info_path}")
    else:
        w_info = plistlib.loads(widget_info_path.read_bytes())
        ext_point = (w_info.get("NSExtension") or {}).get("NSExtensionPointIdentifier")
        if ext_point != "com.apple.widgetkit-extension":
            errors.append("KhuuWidgets/Info.plist NSExtensionPointIdentifier must be com.apple.widgetkit-extension")
        if w_info.get("NSSupportsLiveActivities") is not True:
            errors.append("KhuuWidgets/Info.plist must set NSSupportsLiveActivities=true")
        errors.extend(_validate_ui_app_fonts(w_info, "KhuuWidgets/Info.plist", fonts_dir))

    # 8. Verify required asset catalog entries
    assets_root = repo_root / "Khuu" / "Resources" / "Assets.xcassets"
    for colorset in ("LaunchBackground.colorset", "AccentColor.colorset"):
        contents_path = assets_root / colorset / "Contents.json"
        if not contents_path.is_file():
            errors.append(f"Missing required colorset Contents.json: {contents_path}")
        else:
            try:
                json.loads(contents_path.read_text(encoding="utf-8"))
            except Exception as exc:  # noqa: BLE001
                errors.append(f"Invalid JSON in {contents_path}: {exc}")

    icon_path = assets_root / "AppIcon.appiconset" / "AppIcon-1024.png"
    errors.extend(_validate_png_icon(icon_path))

    return errors


def main() -> int:
    repo_root = Path(__file__).resolve().parents[2]
    errors = validate_repo(repo_root)
    if errors:
        print("Contract validation FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print(f"Contract validation PASSED ({len(REQUIRED_FIXTURES)} fixtures + Swift/iOS packaging checks).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
