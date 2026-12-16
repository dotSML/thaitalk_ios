#!/usr/bin/env python3
"""Cross-boundary contract validator for Khuu TypeScript backend <-> Swift iOS app."""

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
    "/api/ready",
    "/api/live-capabilities",
    "/api/translate",
    "/api/voice-turn",
    "/api/tts",
    "/api/phonetic-enrich",
    "/api/walkie/rooms",
)

REQUIRED_WS_PATHS = (
    "/ws/live-translate",
    "/ws/walkie",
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

    # 2. Load TS backend + Swift protocol sources
    try:
        ts_sources = "\n".join(
            _read_text(repo_root / rel)
            for rel in (
                "server.ts",
                "server/apiRoutes.ts",
                "server/liveBridge.ts",
                "server/walkieBridge.ts",
                "server/walkieStore.ts",
            )
        )
        swift_sources = "\n".join(
            _read_text(repo_root / rel)
            for rel in (
                "ios/Khuu/Protocol/KhuuModels.swift",
                "ios/Khuu/Protocol/LiveWireFrames.swift",
                "ios/Khuu/Protocol/KhuuAPIClient.swift",
                "ios/Khuu/Protocol/LiveWebSocketClient.swift",
                "ios/Khuu/Protocol/WalkieWebSocketClient.swift",
            )
        )
    except FileNotFoundError as exc:
        return [str(exc)]

    # 3. Verify HTTP + WS route parity across backend and Swift client
    for endpoint in REQUIRED_HTTP_PATHS:
        if endpoint not in ts_sources:
            errors.append(f"Backend missing HTTP route: {endpoint}")
        if endpoint != "/api/ready" and endpoint not in swift_sources:
            errors.append(f"iOS Swift client missing HTTP route: {endpoint}")

    for ws_path in REQUIRED_WS_PATHS:
        if ws_path not in ts_sources:
            errors.append(f"Backend missing WS path: {ws_path}")
        if ws_path not in swift_sources:
            errors.append(f"iOS Swift client missing WS path: {ws_path}")

    # 4. Verify live client & server frame types exist in Swift codec
    client_frames = loaded["ws_live_client_frames.json"].get("frames", [])
    for frame in client_frames:
        ftype = frame.get("type")
        if isinstance(ftype, str) and f'"{ftype}"' not in swift_sources:
            errors.append(f"Swift LiveWireFrames missing client frame type: {ftype}")

    server_frames = loaded["ws_live_server_frames.json"].get("frames", [])
    for frame in server_frames:
        ftype = frame.get("type")
        if isinstance(ftype, str) and f'"{ftype}"' not in swift_sources:
            errors.append(f"Swift LiveWireFrames missing server frame type: {ftype}")

    walkie_events = loaded["ws_walkie_frames.json"].get("events", [])
    for ev in walkie_events:
        etype = ev.get("type")
        if isinstance(etype, str) and f'"{etype}"' not in swift_sources:
            errors.append(f"Swift WalkieServerEvent missing event type: {etype}")

    # 5. Verify live model & TTS IDs from capabilities fixture exist in Swift enums
    caps = loaded["http_live_capabilities.json"]
    for model in caps.get("models", []):
        mid = model.get("id")
        if isinstance(mid, str) and f'"{mid}"' not in swift_sources:
            errors.append(f"Swift LiveModelId missing model id: {mid}")
    for tts in caps.get("ttsBackends", []):
        tid = tts.get("id")
        if isinstance(tid, str) and f'"{tid}"' not in swift_sources:
            errors.append(f"Swift LiveTtsBackend missing backend id: {tid}")

    # 6. Verify Walkie DTO keys exist in Swift KhuuModels.swift
    walkie_fixture = loaded["http_walkie_room.json"]
    for section in ("room", "member", "message"):
        obj = walkie_fixture.get(section, {})
        for key in obj.keys():
            if key not in swift_sources:
                errors.append(f"Swift KhuuModels missing Walkie {section} key: {key}")

    # 7. Verify iOS packaging invariants for Free Apple ID / SideStore
    entitlements_path = repo_root / "ios" / "Khuu" / "App" / "Khuu.entitlements"
    if not entitlements_path.is_file():
        errors.append(f"Missing entitlements file: {entitlements_path}")
    else:
        ent = plistlib.loads(entitlements_path.read_bytes())
        if not isinstance(ent, dict) or len(ent) != 0:
            errors.append("Khuu.entitlements must be an empty <dict/> for Free Apple ID / SideStore")

    info_plist_path = repo_root / "ios" / "Khuu" / "App" / "Info.plist"
    if not info_plist_path.is_file():
        errors.append(f"Missing Info.plist: {info_plist_path}")
    else:
        info = plistlib.loads(info_plist_path.read_bytes())
        for key in (
            "NSMicrophoneUsageDescription",
            "NSCameraUsageDescription",
            "NSLocalNetworkUsageDescription",
            "NSBluetoothAlwaysUsageDescription",
        ):
            if not isinstance(info.get(key), str) or not info[key].strip():
                errors.append(f"Info.plist missing privacy key: {key}")
        bg_modes = info.get("UIBackgroundModes", [])
        if "audio" not in bg_modes:
            errors.append("Info.plist UIBackgroundModes must include 'audio'")
        if info.get("NSSupportsLiveActivities") is not True:
            errors.append("Info.plist must set NSSupportsLiveActivities=true for CarPlay Live Activities")
        if info.get("NSSupportsLiveActivitiesFrequentUpdates") is not True:
            errors.append("Info.plist must set NSSupportsLiveActivitiesFrequentUpdates=true for real-time updates")

    widget_ent_path = repo_root / "ios" / "KhuuWidgets" / "KhuuWidgets.entitlements"
    if not widget_ent_path.is_file():
        errors.append(f"Missing widget entitlements file: {widget_ent_path}")
    else:
        w_ent = plistlib.loads(widget_ent_path.read_bytes())
        if not isinstance(w_ent, dict) or len(w_ent) != 0:
            errors.append("KhuuWidgets.entitlements must be an empty <dict/> for Free Apple ID / SideStore")

    widget_info_path = repo_root / "ios" / "KhuuWidgets" / "Info.plist"
    if not widget_info_path.is_file():
        errors.append(f"Missing widget Info.plist: {widget_info_path}")
    else:
        w_info = plistlib.loads(widget_info_path.read_bytes())
        ext_point = (w_info.get("NSExtension") or {}).get("NSExtensionPointIdentifier")
        if ext_point != "com.apple.widgetkit-extension":
            errors.append("KhuuWidgets/Info.plist NSExtensionPointIdentifier must be com.apple.widgetkit-extension")
        if w_info.get("NSSupportsLiveActivities") is not True:
            errors.append("KhuuWidgets/Info.plist must set NSSupportsLiveActivities=true")

    icon_path = (
        repo_root
        / "ios"
        / "Khuu"
        / "Resources"
        / "Assets.xcassets"
        / "AppIcon.appiconset"
        / "AppIcon-1024.png"
    )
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
    print(f"Contract validation PASSED ({len(REQUIRED_FIXTURES)} fixtures + TS/Swift/iOS packaging checks).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
