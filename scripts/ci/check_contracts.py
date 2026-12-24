#!/usr/bin/env python3
"""Contract & packaging validator for the Khuu iOS Swift app."""

from __future__ import annotations

import json
import plistlib
import re
import struct
import sys
from pathlib import Path
from typing import Any

try:
    import yaml
except ImportError:  # pragma: no cover - PyYAML is installed in CI/preflight
    yaml = None  # type: ignore[assignment]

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
APP_PRIVACY_MANIFEST_PATH = "Khuu/App/PrivacyInfo.xcprivacy"
WIDGET_PRIVACY_MANIFEST_PATH = "KhuuWidgets/PrivacyInfo.xcprivacy"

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

APP_GROUP_ENTITLEMENT_KEY = "com.apple.security.application-groups"
CARPLAY_ENTITLEMENT_KEY = "com.apple.developer.carplay-voice-based-conversation"
REQUIRED_APP_GROUP = "group.ee.personal.khuu"
ALLOWED_APP_ENTITLEMENT_KEYS = (
    CARPLAY_ENTITLEMENT_KEY,
    APP_GROUP_ENTITLEMENT_KEY,
)
ALLOWED_WIDGET_ENTITLEMENT_KEYS = (APP_GROUP_ENTITLEMENT_KEY,)

ALLOWED_PRIVACY_PURPOSES = (
    "NSPrivacyCollectedDataTypePurposeAppFunctionality",
    "NSPrivacyCollectedDataTypePurposeAnalytics",
    "NSPrivacyCollectedDataTypePurposeProductPersonalization",
    "NSPrivacyCollectedDataTypePurposeAdvertising",
    "NSPrivacyCollectedDataTypePurposeOther",
)
REQUIRED_APP_PRIVACY_API_REASONS = {
    "NSPrivacyAccessedAPICategoryUserDefaults": ("CA92.1",),
    "NSPrivacyAccessedAPICategorySystemBootTime": ("35F9.1",),
    "NSPrivacyAccessedAPICategoryFileTimestamp": ("C617.1",),
}

REQUIRED_FONT_FILES = (
    "NotoSansThai-Regular.ttf",
    "NotoSansThai-Medium.ttf",
    "NotoSansThai-SemiBold.ttf",
    "NotoSansThai-Bold.ttf",
)

REQUIRED_LIVE_PROVIDERS = ("soniox", "gemini", "anthropic", "openrouter", "apple")
REQUIRED_LIVE_MODEL_IDS = (
    "soniox_sts_v6",
    "soniox_gemini_polish",
    "gemini_live_translate",
    "apple_offline",
    "soniox-direct",
    "gemini-live-1",
    "gemini-live-1-full",
    "gemini-live-duplex-1",
    "gemini-4-helium",
    "gemini-4-neon",
    "claude-haiku-5-5",
    "gpt-6-luna-fast",
)
REQUIRED_LIVE_PIPELINES = (
    "soniox-direct",
    "soniox-gemini-polish",
    "gemini-live-native",
    "gemini-live-native-full",
    "gemini-live-translate",
    "gemini-live-duplex",
    "llm-tts",
    "apple-offline",
)
REQUIRED_CLIENT_FRAME_TYPES = ("sessionInit", "playback_progress", "partner_profile")
REQUIRED_SERVER_FRAME_TYPES = ("ready", "guardrail_event")
REQUIRED_SWIFT_FRAME_FIELDS = (
    "partnerProfile",
    "turnSeq",
    "segmentId",
    "guardrailEvent",
    "engineSubMode",
    "playbackProgress",
    "characterIndex",
    "audioEnded",
)
REQUIRED_GUARDRAIL_REASONS = (
    "empty_output",
    "length_ratio",
    "script_purity",
    "meta_commentary",
    "parenthetical_gloss",
    "repetition_loop",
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


def _load_plist_dict(path: Path, label: str) -> tuple[dict[str, Any] | None, list[str]]:
    if not path.is_file():
        return None, [f"Missing {label}: {path}"]
    try:
        data = plistlib.loads(path.read_bytes())
    except Exception as exc:  # noqa: BLE001
        return None, [f"Invalid plist in {label}: {exc}"]
    if not isinstance(data, dict):
        return None, [f"{label} must be a plist <dict/>"]
    return data, []


def _append_app_group_entitlement_errors(
    ent: dict[str, Any], label: str, errors: list[str]
) -> None:
    if APP_GROUP_ENTITLEMENT_KEY not in ent:
        errors.append(
            f"{label} missing required App Group entitlement: {APP_GROUP_ENTITLEMENT_KEY}"
        )
    elif ent[APP_GROUP_ENTITLEMENT_KEY] != [REQUIRED_APP_GROUP]:
        errors.append(
            f"{label} {APP_GROUP_ENTITLEMENT_KEY} must be exactly "
            f'["{REQUIRED_APP_GROUP}"]'
        )


def _validate_app_entitlements(path: Path, label: str) -> list[str]:
    ent, errors = _load_plist_dict(path, label)
    if ent is None:
        return errors
    unexpected = sorted(set(ent.keys()) - set(ALLOWED_APP_ENTITLEMENT_KEYS))
    if unexpected:
        errors.append(
            f"{label} may only contain {CARPLAY_ENTITLEMENT_KEY} and "
            f"{APP_GROUP_ENTITLEMENT_KEY}; remove: {', '.join(unexpected)}"
        )
    if CARPLAY_ENTITLEMENT_KEY not in ent:
        errors.append(
            f"{label} missing required CarPlay entitlement: {CARPLAY_ENTITLEMENT_KEY}"
        )
    elif ent[CARPLAY_ENTITLEMENT_KEY] is not True:
        errors.append(f"{label} {CARPLAY_ENTITLEMENT_KEY} must be boolean true")
    _append_app_group_entitlement_errors(ent, label, errors)
    return errors


def _validate_widget_entitlements(path: Path, label: str) -> list[str]:
    ent, errors = _load_plist_dict(path, label)
    if ent is None:
        return errors
    unexpected = sorted(set(ent.keys()) - set(ALLOWED_WIDGET_ENTITLEMENT_KEYS))
    if unexpected:
        errors.append(
            f"{label} may only contain {APP_GROUP_ENTITLEMENT_KEY}; "
            f"remove: {', '.join(unexpected)}"
        )
    _append_app_group_entitlement_errors(ent, label, errors)
    return errors


def _validate_empty_entitlements(path: Path, label: str) -> list[str]:
    ent, errors = _load_plist_dict(path, label)
    if ent is None:
        return errors
    if len(ent) != 0:
        keys = ", ".join(sorted(ent.keys()))
        errors.append(f"{label} must be an empty <dict/>; remove: {keys}")
    return errors


def _validate_privacy_manifest(
    path: Path,
    label: str,
    *,
    is_widget: bool,
) -> list[str]:
    manifest, errors = _load_plist_dict(path, label)
    if manifest is None:
        return errors

    if manifest.get("NSPrivacyTracking") is not False:
        errors.append(f"{label} NSPrivacyTracking must be boolean false")
    tracking_domains = manifest.get("NSPrivacyTrackingDomains")
    if not isinstance(tracking_domains, list):
        errors.append(f"{label} NSPrivacyTrackingDomains must be an array")
    elif len(tracking_domains) != 0:
        errors.append(f"{label} NSPrivacyTrackingDomains must be empty")

    collected = manifest.get("NSPrivacyCollectedDataTypes")
    if not isinstance(collected, list):
        errors.append(f"{label} NSPrivacyCollectedDataTypes must be an array")
    else:
        if is_widget and len(collected) != 0:
            errors.append(
                f"{label} NSPrivacyCollectedDataTypes must be empty for the widget extension"
            )
        for index, entry in enumerate(collected):
            prefix = f"{label} NSPrivacyCollectedDataTypes[{index}]"
            if not isinstance(entry, dict):
                errors.append(f"{prefix} must be a dictionary")
                continue
            data_type = entry.get("NSPrivacyCollectedDataType")
            if not isinstance(data_type, str) or not data_type.strip():
                errors.append(f"{prefix} missing NSPrivacyCollectedDataType")
            for bool_key in (
                "NSPrivacyCollectedDataTypeLinked",
                "NSPrivacyCollectedDataTypeTracking",
            ):
                if not isinstance(entry.get(bool_key), bool):
                    errors.append(f"{prefix} {bool_key} must be boolean")
            if entry.get("NSPrivacyCollectedDataTypeTracking") is True:
                errors.append(
                    f"{prefix} NSPrivacyCollectedDataTypeTracking must be false "
                    "when NSPrivacyTracking is false"
                )
            purposes = entry.get("NSPrivacyCollectedDataTypePurposes")
            if not isinstance(purposes, list) or not purposes:
                errors.append(
                    f"{prefix} missing non-empty NSPrivacyCollectedDataTypePurposes array"
                )
                continue
            for purpose in purposes:
                if not isinstance(purpose, str) or purpose not in ALLOWED_PRIVACY_PURPOSES:
                    errors.append(f"{prefix} has invalid purpose: {purpose!r}")

    accessed = manifest.get("NSPrivacyAccessedAPITypes")
    if not isinstance(accessed, list):
        errors.append(f"{label} NSPrivacyAccessedAPITypes must be an array")
        accessed = []
    else:
        if is_widget and len(accessed) != 0:
            errors.append(
                f"{label} NSPrivacyAccessedAPITypes must be empty for the widget extension"
            )
        reasons_by_category: dict[str, set[str]] = {}
        for index, entry in enumerate(accessed):
            prefix = f"{label} NSPrivacyAccessedAPITypes[{index}]"
            if not isinstance(entry, dict):
                errors.append(f"{prefix} must be a dictionary")
                continue
            api_type = entry.get("NSPrivacyAccessedAPIType")
            if not isinstance(api_type, str) or not api_type.strip():
                errors.append(f"{prefix} missing NSPrivacyAccessedAPIType")
                continue
            reasons = entry.get("NSPrivacyAccessedAPITypeReasons")
            if (
                not isinstance(reasons, list)
                or not reasons
                or not all(isinstance(reason, str) and reason.strip() for reason in reasons)
            ):
                errors.append(
                    f"{prefix} NSPrivacyAccessedAPITypeReasons must be a non-empty list of strings"
                )
                continue
            reasons_by_category.setdefault(api_type, set()).update(reasons)
        if not is_widget:
            for category, required_reasons in REQUIRED_APP_PRIVACY_API_REASONS.items():
                if category not in reasons_by_category:
                    errors.append(
                        f"{label} NSPrivacyAccessedAPITypes missing required category: {category}"
                    )
                    continue
                for reason in required_reasons:
                    if reason not in reasons_by_category[category]:
                        errors.append(
                            f"{label} NSPrivacyAccessedAPITypes {category} missing required reason: {reason}"
                        )
    return errors


def _validate_zero_drift_fixtures(loaded: dict[str, Any]) -> list[str]:
    errors: list[str] = []

    caps = loaded.get("http_live_capabilities.json", {})
    providers = caps.get("providers") if isinstance(caps, dict) else None
    if not isinstance(providers, dict):
        errors.append("http_live_capabilities.json missing providers object")
        providers = {}
    for provider in REQUIRED_LIVE_PROVIDERS:
        if not isinstance(providers.get(provider), bool):
            errors.append(f"http_live_capabilities.json providers.{provider} must be boolean")

    models = caps.get("models") if isinstance(caps, dict) else None
    if not isinstance(models, list) or not models:
        errors.append("http_live_capabilities.json missing models array")
        models = []
    model_ids = [m.get("id") for m in models if isinstance(m, dict)]
    for model_id in REQUIRED_LIVE_MODEL_IDS:
        if model_id not in model_ids:
            errors.append(f"http_live_capabilities.json missing model: {model_id}")
    for model in models:
        if not isinstance(model, dict):
            errors.append("http_live_capabilities.json contains non-object model entry")
            continue
        if model.get("provider") not in REQUIRED_LIVE_PROVIDERS:
            errors.append(f"http_live_capabilities.json invalid provider: {model.get('provider')!r}")
        if model.get("pipeline") not in REQUIRED_LIVE_PIPELINES:
            errors.append(f"http_live_capabilities.json invalid pipeline: {model.get('pipeline')!r}")
        for key in ("available", "supportsGathering", "supportsTtsSelection", "supportsSttSelection"):
            if not isinstance(model.get(key), bool):
                errors.append(f"http_live_capabilities.json model {model.get('id')} missing boolean {key}")

    if caps.get("defaultModel") != "soniox_gemini_polish":
        errors.append("http_live_capabilities.json defaultModel must be soniox_gemini_polish")
    if caps.get("defaultTts") != "soniox-tts-rt-v2":
        errors.append("http_live_capabilities.json defaultTts must be soniox-tts-rt-v2")
    tts_ids = [
        t.get("id")
        for t in (caps.get("ttsBackends") or [])
        if isinstance(t, dict)
    ]
    for tts_id in ("gemini-3.8-tts", "soniox-tts-rt-v2"):
        if tts_id not in tts_ids:
            errors.append(f"http_live_capabilities.json missing TTS backend: {tts_id}")
    if caps.get("defaultStt") != "soniox-stt-rt-v6":
        errors.append("http_live_capabilities.json defaultStt must be soniox-stt-rt-v6")
    stt_ids = [
        s.get("id")
        for s in (caps.get("sttBackends") or [])
        if isinstance(s, dict)
    ]
    for stt_id in ("soniox-stt-rt-v6", "gemini-transcribe-live-1"):
        if stt_id not in stt_ids:
            errors.append(f"http_live_capabilities.json missing STT backend: {stt_id}")

    client_frames = loaded.get("ws_live_client_frames.json", {}).get("frames", [])
    client_types = {f.get("type") for f in client_frames if isinstance(f, dict)}
    for frame_type in REQUIRED_CLIENT_FRAME_TYPES:
        if frame_type not in client_types:
            errors.append(f"ws_live_client_frames.json missing frame type: {frame_type}")
    for frame in client_frames:
        if not isinstance(frame, dict):
            continue
        if frame.get("type") == "sessionInit" and not isinstance(frame.get("partnerProfile"), dict):
            errors.append("ws_live_client_frames.json sessionInit missing partnerProfile")
        if frame.get("type") == "playback_progress":
            for key in ("turnId", "playedMs", "characterIndex"):
                if key not in frame:
                    errors.append(f"ws_live_client_frames.json playback_progress missing {key}")
        if frame.get("type") == "partner_profile" and not isinstance(frame.get("partnerProfile"), (dict, type(None))):
            errors.append("ws_live_client_frames.json partner_profile missing partnerProfile payload")

    server_frames = loaded.get("ws_live_server_frames.json", {}).get("frames", [])
    server_types = {f.get("type") for f in server_frames if isinstance(f, dict)}
    for frame_type in REQUIRED_SERVER_FRAME_TYPES:
        if frame_type not in server_types:
            errors.append(f"ws_live_server_frames.json missing frame type: {frame_type}")
    ready_frames = [f for f in server_frames if isinstance(f, dict) and f.get("type") == "ready"]
    if not ready_frames:
        errors.append("ws_live_server_frames.json ready frame missing")
    else:
        ready = ready_frames[0]
        if ready.get("engine") != "soniox_gemini_polish" or ready.get("engineSubMode") != "register_polished":
            errors.append("ws_live_server_frames.json ready must expose engine=soniox_gemini_polish + engineSubMode=register_polished")
        if ready.get("liveModel") != "soniox_gemini_polish" or ready.get("liveTts") != "soniox-tts-rt-v2":
            errors.append("ws_live_server_frames.json ready must expose liveModel/liveTts defaults")
    input_frames = [f for f in server_frames if isinstance(f, dict) and f.get("type") == "inputTranscript"]
    if not input_frames or "turn_seq" not in input_frames[0] or "segment_id" not in input_frames[0]:
        errors.append("ws_live_server_frames.json inputTranscript missing turn_seq/segment_id")
    guardrail_frames = [f for f in server_frames if isinstance(f, dict) and f.get("type") == "guardrail_event"]
    if not guardrail_frames or not isinstance(guardrail_frames[0].get("reason"), str) or guardrail_frames[0].get("action") not in ("rejected", "fallback"):
        errors.append("ws_live_server_frames.json guardrail_event missing reason/action")
    turn_complete_frames = [f for f in server_frames if isinstance(f, dict) and f.get("type") == "turnComplete"]
    telemetry = turn_complete_frames[0].get("telemetry") if turn_complete_frames else None
    if not isinstance(telemetry, dict) or not {"engine", "engineSubMode", "guardrailRejectCount"}.issubset(telemetry):
        errors.append("ws_live_server_frames.json turnComplete.telemetry missing engine/engineSubMode/guardrailRejectCount")

    translate_fixture = loaded.get("http_translate.json", {})
    request = translate_fixture.get("request") if isinstance(translate_fixture, dict) else None
    if not isinstance(request, dict) or not isinstance(request.get("partnerProfile"), dict):
        errors.append("http_translate.json request missing structured partnerProfile")

    return errors


SWIFT_DEFAULT_ARG_SCAN_DIRS = (
    ("Khuu",),
    ("KhuuWidgets",),
    ("Packages", "KhuuCore", "Sources"),
)

_SWIFT_DECL_MODIFIERS = (
    "public",
    "open",
    "package",
    "internal",
    "private",
    "fileprivate",
    "final",
    "indirect",
    "nonisolated",
    "distributed",
    "frozen",
)

_SWIFT_TYPE_DECL_RE = re.compile(
    r"(?m)^[ \t]*(?P<attrs>(?:@[A-Za-z_]\w*(?:\([^)]*\))?\s+)*)"
    r"(?P<mods>(?:(?:"
    + "|".join(_SWIFT_DECL_MODIFIERS)
    + r")\b\s+)*)"
    r"(?P<kind>enum|struct|class|actor)\b"
    r"(?![ \t]+(?:func|var|let|subscript|init)\b)"
    r"[ \t]+(?P<name>[A-Za-z_]\w*)"
)

_SWIFT_PUBLIC_CALLABLE_RE = re.compile(
    r"\bpublic\s+"
    r"(?:(?:static|final|mutating|nonmutating|class|override|convenience|required|dynamic|"
    r"nonisolated|distributed|async|rethrows)\s+)*"
    r"(?P<kind>func|init)\b"
)


def _strip_swift_comments_and_strings(source: str) -> str:
    """Blank out Swift comments and string literals while preserving newlines."""
    out = list(source)
    length = len(source)
    i = 0

    def blank(start: int, end: int) -> None:
        for idx in range(start, min(end, length)):
            if out[idx] != "\n":
                out[idx] = " "

    while i < length:
        ch = source[i]
        if ch == "/" and i + 1 < length and source[i + 1] == "/":
            start = i
            while i < length and source[i] != "\n":
                i += 1
            blank(start, i)
            continue
        if ch == "/" and i + 1 < length and source[i + 1] == "*":
            start = i
            depth = 1
            i += 2
            while i < length and depth > 0:
                if source.startswith("/*", i):
                    depth += 1
                    i += 2
                elif source.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            blank(start, i)
            continue
        if ch == "#":
            j = i
            while j < length and source[j] == "#":
                j += 1
            if j < length and source[j] == '"':
                hashes = j - i
                start = i
                quote_pos = j
                multiline = source.startswith('"""', quote_pos)
                body_start = quote_pos + (3 if multiline else 1)
                delimiter = ('"""' if multiline else '"') + "#" * hashes
                end = source.find(delimiter, body_start)
                i = length if end == -1 else end + len(delimiter)
                blank(start, i)
                continue
            i += 1
            continue
        if ch == '"':
            start = i
            multiline = source.startswith('"""', i)
            if multiline:
                i += 3
                while i < length:
                    if source.startswith('"""', i):
                        i += 3
                        break
                    if source[i] == "\\":
                        i += 2
                        continue
                    i += 1
            else:
                i += 1
                while i < length:
                    if source[i] == "\\":
                        i += 2
                        continue
                    if source[i] == '"':
                        i += 1
                        break
                    if source[i] == "\n":
                        break
                    i += 1
            blank(start, i)
            continue
        i += 1
    return "".join(out)


def _line_number_at(source: str, offset: int) -> int:
    return source.count("\n", 0, offset) + 1


def _split_swift_params(
    stripped: str, start: int, end: int
) -> list[tuple[str, int]]:
    """Split a Swift parameter list on top-level commas.

    Returns (fragment, absolute_offset) pairs.
    """
    params: list[tuple[str, int]] = []
    depth = 0
    frag_start = start
    for idx in range(start, end):
        ch = stripped[idx]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            params.append((stripped[frag_start:idx], frag_start))
            frag_start = idx + 1
    params.append((stripped[frag_start:end], frag_start))
    return params


def _find_swift_default_expression(
    fragment: str,
) -> tuple[str, int] | None:
    """Return (expression, relative_offset_in_fragment) for a parameter default."""
    depth = 0
    for idx, ch in enumerate(fragment):
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "=" and depth == 0:
            prev_ch = fragment[idx - 1] if idx > 0 else ""
            next_ch = fragment[idx + 1] if idx + 1 < len(fragment) else ""
            if next_ch == "=" or prev_ch in "=!<>":
                continue
            if prev_ch == "-" or prev_ch == "+":
                continue
            expr = fragment[idx + 1 :].lstrip()
            if not expr:
                continue
            leading = len(fragment[idx + 1 :]) - len(expr)
            return expr, idx + 1 + leading
    return None


def _swift_default_argument_visibility_errors(source: str, label: str) -> list[str]:
    """Flag public func/init defaults referencing non-public same-file types.

    `swiftc -parse` on Linux does not enforce access-level checks for default
    argument expressions, so macOS CI fails later with errors like
    `public func` referencing an `internal enum`. This check catches those
    before push.
    """
    stripped = _strip_swift_comments_and_strings(source)
    errors: list[str] = []

    public_types: set[str] = set()
    usable_from_inline_types: set[str] = set()
    non_public_types: set[str] = set()

    for match in _SWIFT_TYPE_DECL_RE.finditer(stripped):
        attrs = " ".join(match.group("attrs").split())
        mods = set(match.group("mods").split())
        name = match.group("name")
        if mods & {"public", "open"}:
            public_types.add(name)
        elif mods & {"internal", "private", "fileprivate"}:
            if "@usableFromInline" in attrs:
                usable_from_inline_types.add(name)
            else:
                non_public_types.add(name)

    blocked_types = non_public_types - public_types - usable_from_inline_types
    if not blocked_types:
        return errors

    for match in _SWIFT_PUBLIC_CALLABLE_RE.finditer(stripped):
        paren_start = stripped.find("(", match.end())
        if paren_start == -1:
            continue
        header_between = stripped[match.end() : paren_start]
        if any(ch in header_between for ch in "{};\n"):
            continue
        depth = 0
        paren_end = -1
        for idx in range(paren_start, len(stripped)):
            ch = stripped[idx]
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    paren_end = idx
                    break
        if paren_end == -1:
            continue

        for fragment, fragment_offset in _split_swift_params(
            stripped, paren_start + 1, paren_end
        ):
            default = _find_swift_default_expression(fragment)
            if default is None:
                continue
            expr, rel_offset = default
            expr_offset = fragment_offset + rel_offset
            line = _line_number_at(stripped, expr_offset)
            snippet = " ".join(expr.split())
            if len(snippet) > 80:
                snippet = snippet[:77] + "..."
            for ref in re.finditer(
                r"(?<![\w.])([A-Za-z_]\w*)\s*(?=[.(])", expr
            ):
                type_name = ref.group(1)
                if type_name not in blocked_types:
                    continue
                errors.append(
                    f"{label}:{line}: public {match.group('kind')} default argument "
                    f"'{snippet}' references non-public type '{type_name}' "
                    f"(declare it public/open or @usableFromInline)"
                )

    return errors


def _validate_swift_default_argument_visibility(repo_root: Path) -> list[str]:
    errors: list[str] = []
    for parts in SWIFT_DEFAULT_ARG_SCAN_DIRS:
        scan_root = repo_root.joinpath(*parts)
        if not scan_root.is_dir():
            continue
        for path in sorted(scan_root.rglob("*.swift")):
            try:
                source = path.read_text(encoding="utf-8")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"Cannot read Swift source {path}: {exc}")
                continue
            label = path.relative_to(repo_root).as_posix()
            errors.extend(_swift_default_argument_visibility_errors(source, label))
    return errors


def _load_project_yml(repo_root: Path) -> tuple[dict[str, Any] | None, list[str]]:
    path = repo_root / "project.yml"
    if not path.is_file():
        return None, [f"Missing project.yml: {path}"]
    if yaml is None:
        return None, ["PyYAML is required to validate project.yml structure"]
    try:
        document = yaml.safe_load(path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        return None, [f"Invalid YAML in project.yml: {exc}"]
    if not isinstance(document, dict):
        return None, ["project.yml must be a YAML mapping"]
    return document, []


def _validate_project_yml_packaging(project: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    targets = project.get("targets")
    if not isinstance(targets, dict):
        return ["project.yml missing targets mapping"]
    required_resources = (
        ("Khuu", APP_PRIVACY_MANIFEST_PATH),
        ("KhuuWidgets", WIDGET_PRIVACY_MANIFEST_PATH),
    )
    for target_name, resource_path in required_resources:
        target = targets.get(target_name)
        if not isinstance(target, dict):
            errors.append(f"project.yml missing target: {target_name}")
            continue
        sources = target.get("sources")
        if not isinstance(sources, list):
            errors.append(f"project.yml target {target_name} missing sources list")
            continue
        if not any(
            isinstance(entry, dict)
            and entry.get("path") == resource_path
            and entry.get("buildPhase") == "resources"
            for entry in sources
        ):
            errors.append(
                f"project.yml target {target_name} must include {resource_path} "
                "as a resources source entry"
            )
    return errors


def _validate_version_sync(
    repo_root: Path, project: dict[str, Any] | None
) -> list[str]:
    errors: list[str] = []

    project_version: str | None = None
    if project is not None:
        settings = project.get("settings")
        base = settings.get("base") if isinstance(settings, dict) else None
        raw_marketing = base.get("MARKETING_VERSION") if isinstance(base, dict) else None
        if raw_marketing is None or not str(raw_marketing).strip():
            errors.append("project.yml missing settings.base.MARKETING_VERSION")
        else:
            project_version = str(raw_marketing).strip()

    pkg_version: str | None = None
    pkg_path = repo_root / "backend" / "package.json"
    if not pkg_path.is_file():
        errors.append(f"Missing backend/package.json: {pkg_path}")
    else:
        try:
            pkg_doc = json.loads(pkg_path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"Invalid JSON in backend/package.json: {exc}")
            pkg_doc = None
        if isinstance(pkg_doc, dict):
            raw_pkg = pkg_doc.get("version")
            if isinstance(raw_pkg, str) and raw_pkg.strip():
                pkg_version = raw_pkg.strip()
            else:
                errors.append("backend/package.json missing string version")
        elif pkg_doc is not None:
            errors.append("backend/package.json must contain a JSON object")

    lock_top_version: str | None = None
    lock_root_version: str | None = None
    lock_path = repo_root / "backend" / "package-lock.json"
    if not lock_path.is_file():
        errors.append(f"Missing backend/package-lock.json: {lock_path}")
    else:
        try:
            lock_doc = json.loads(lock_path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"Invalid JSON in backend/package-lock.json: {exc}")
            lock_doc = None
        if isinstance(lock_doc, dict):
            raw_lock = lock_doc.get("version")
            if isinstance(raw_lock, str) and raw_lock.strip():
                lock_top_version = raw_lock.strip()
            else:
                errors.append("backend/package-lock.json missing string version")
            packages = lock_doc.get("packages")
            root_package = packages.get("") if isinstance(packages, dict) else None
            raw_root = (
                root_package.get("version") if isinstance(root_package, dict) else None
            )
            if isinstance(raw_root, str) and raw_root.strip():
                lock_root_version = raw_root.strip()
            else:
                errors.append('backend/package-lock.json missing packages[""].version')
        elif lock_doc is not None:
            errors.append("backend/package-lock.json must contain a JSON object")

    versions = {
        "project.yml settings.base.MARKETING_VERSION": project_version,
        "backend/package.json version": pkg_version,
        "backend/package-lock.json version": lock_top_version,
        'backend/package-lock.json packages[""].version': lock_root_version,
    }
    present = {label: value for label, value in versions.items() if value is not None}
    if len(set(present.values())) > 1:
        details = ", ".join(f"{label}={value}" for label, value in present.items())
        errors.append(f"Version drift detected: {details}")

    return errors


def _load_swift_protocol_sources(
    repo_root: Path, core_dir: Path
) -> dict[str, str]:
    return {
        "models": _read_text(core_dir / "KhuuModels.swift"),
        "frames": _read_text(core_dir / "LiveWireFrames.swift"),
        "api": _read_text(repo_root / "Khuu/Protocol/KhuuAPIClient.swift"),
        "live_ws": _read_text(
            repo_root / "Khuu/Protocol/LiveWebSocketClient.swift"
        ),
        "walkie_ws": _read_text(
            repo_root / "Khuu/Protocol/WalkieWebSocketClient.swift"
        ),
    }


def _validate_swift_protocol_sources(
    loaded: dict[str, Any],
    swift_sources: dict[str, str],
    core_dir: Path,
) -> list[str]:
    errors: list[str] = []
    models_src = swift_sources["models"]
    frames_src = swift_sources["frames"]
    api_src = swift_sources["api"]
    live_ws_src = swift_sources["live_ws"]
    walkie_ws_src = swift_sources["walkie_ws"]

    # 3. Verify HTTP + WS routes exist in their dedicated Swift clients
    for endpoint in REQUIRED_HTTP_PATHS:
        if endpoint not in api_src:
            errors.append(f"KhuuAPIClient.swift missing HTTP route: {endpoint}")

    if "/ws/live-translate" not in live_ws_src:
        errors.append("LiveWebSocketClient.swift missing WS path: /ws/live-translate")
    if "/ws/walkie" not in walkie_ws_src:
        errors.append("WalkieWebSocketClient.swift missing WS path: /ws/walkie")

    for field in REQUIRED_SWIFT_FRAME_FIELDS:
        if field not in frames_src:
            errors.append(f"LiveWireFrames.swift missing zero-drift frame field: {field}")

    guardrail_path = core_dir / "TranslationGuardrail.swift"
    if not guardrail_path.is_file():
        errors.append("Missing Packages/KhuuCore/Sources/KhuuCore/Core/TranslationGuardrail.swift")
    else:
        guardrail_src = guardrail_path.read_text(encoding="utf-8")
        for reason in REQUIRED_GUARDRAIL_REASONS:
            if f'"{reason}"' not in guardrail_src:
                errors.append(f"TranslationGuardrail.swift missing reason: {reason}")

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

    return errors


def _validate_ios_plists_and_entitlements(
    repo_root: Path, fonts_dir: Path
) -> list[str]:
    errors: list[str] = []
    entitlements_path = repo_root / "Khuu" / "App" / "Khuu.entitlements"
    errors.extend(_validate_app_entitlements(entitlements_path, "Khuu.entitlements"))

    sideload_entitlements_path = (
        repo_root / "Khuu" / "App" / "Khuu.Sideload.entitlements"
    )
    errors.extend(
        _validate_empty_entitlements(
            sideload_entitlements_path, "Khuu/App/Khuu.Sideload.entitlements"
        )
    )

    info_plist_path = repo_root / "Khuu" / "App" / "Info.plist"
    if not info_plist_path.is_file():
        errors.append(f"Missing Info.plist: {info_plist_path}")
    else:
        info = plistlib.loads(info_plist_path.read_bytes())
        for key in REQUIRED_PRIVACY_KEYS:
            if not isinstance(info.get(key), str) or not info[key].strip():
                errors.append(f"Info.plist missing privacy key: {key}")
        if info.get("ITSAppUsesNonExemptEncryption") is not False:
            errors.append(
                "Info.plist must set ITSAppUsesNonExemptEncryption=false"
            )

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

        scene_manifest = info.get("UIApplicationSceneManifest")
        if not isinstance(scene_manifest, dict):
            errors.append("Info.plist must declare UIApplicationSceneManifest with a CarPlay scene")
        else:
            if scene_manifest.get("UIApplicationSupportsMultipleScenes") is not True:
                errors.append("Info.plist UIApplicationSceneManifest must set UIApplicationSupportsMultipleScenes=true for CarPlay")
            scene_configs = scene_manifest.get("UISceneConfigurations")
            carplay_scenes = (
                scene_configs.get("CPTemplateApplicationSceneSessionRoleApplication")
                if isinstance(scene_configs, dict)
                else None
            )
            if not isinstance(carplay_scenes, list) or not carplay_scenes:
                errors.append(
                    "Info.plist UIApplicationSceneManifest must declare "
                    "CPTemplateApplicationSceneSessionRoleApplication for the CarPlay app"
                )
            elif not any(
                isinstance(entry, dict)
                and isinstance(entry.get("UISceneDelegateClassName"), str)
                and entry["UISceneDelegateClassName"].endswith("KhuuCarPlaySceneDelegate")
                for entry in carplay_scenes
            ):
                errors.append(
                    "Info.plist CarPlay scene must reference KhuuCarPlaySceneDelegate as UISceneDelegateClassName"
                )

    widget_ent_path = repo_root / "KhuuWidgets" / "KhuuWidgets.entitlements"
    errors.extend(
        _validate_widget_entitlements(widget_ent_path, "KhuuWidgets.entitlements")
    )

    widget_sideload_entitlements_path = (
        repo_root / "KhuuWidgets" / "KhuuWidgets.Sideload.entitlements"
    )
    errors.extend(
        _validate_empty_entitlements(
            widget_sideload_entitlements_path,
            "KhuuWidgets/KhuuWidgets.Sideload.entitlements",
        )
    )

    errors.extend(
        _validate_privacy_manifest(
            repo_root / APP_PRIVACY_MANIFEST_PATH,
            APP_PRIVACY_MANIFEST_PATH,
            is_widget=False,
        )
    )
    errors.extend(
        _validate_privacy_manifest(
            repo_root / WIDGET_PRIVACY_MANIFEST_PATH,
            WIDGET_PRIVACY_MANIFEST_PATH,
            is_widget=True,
        )
    )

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

    return errors


def _validate_asset_catalog(repo_root: Path) -> list[str]:
    errors: list[str] = []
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


def _validate_project_and_version(repo_root: Path) -> list[str]:
    errors: list[str] = []
    project_doc, project_errors = _load_project_yml(repo_root)
    errors.extend(project_errors)
    if project_doc is not None:
        errors.extend(_validate_project_yml_packaging(project_doc))
    errors.extend(_validate_version_sync(repo_root, project_doc))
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

    errors.extend(_validate_zero_drift_fixtures(loaded))
    if errors:
        return errors

    # 2. Load Swift protocol sources individually for per-file validation.
    # Pure DTOs, wire frames, URL builders and the guardrail live in the KhuuCore SwiftPM
    # package; platform networking clients remain in the app target.
    core_dir = repo_root / "Packages" / "KhuuCore" / "Sources" / "KhuuCore" / "Core"
    try:
        swift_sources = _load_swift_protocol_sources(repo_root, core_dir)
    except FileNotFoundError as exc:
        return [str(exc)]

    errors.extend(
        _validate_swift_protocol_sources(loaded, swift_sources, core_dir)
    )

    # 7. Verify iOS packaging invariants for Free Apple ID / SideStore and CarPlay scene wiring
    fonts_dir = repo_root / "Khuu" / "Resources" / "Fonts"
    errors.extend(_validate_ios_plists_and_entitlements(repo_root, fonts_dir))

    # 8. Verify required asset catalog entries
    errors.extend(_validate_asset_catalog(repo_root))

    # 9. Verify project.yml packaging resources and version sync across project/backend.
    errors.extend(_validate_project_and_version(repo_root))

    # 10. Verify public default arguments do not reference non-public Swift types.
    # Linux `swiftc -parse` cannot catch Swift 6 access-level leaks in default args.
    errors.extend(_validate_swift_default_argument_visibility(repo_root))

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
