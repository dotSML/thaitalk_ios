#!/usr/bin/env python3
"""Backend protocol contract validator for the Khuu TypeScript server."""

from __future__ import annotations

import json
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

REQUIRED_LIVE_MODELS = (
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
REQUIRED_LIVE_PROVIDERS = ("soniox", "gemini", "anthropic", "openrouter", "apple")
REQUIRED_WS_CLIENT_FRAME_TYPES = (
    "sessionInit",
    "playback_progress",
    "partner_profile",
)
REQUIRED_WS_SERVER_FRAME_TYPES = ("ready", "guardrail_event")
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

    # 2. Load TS backend protocol sources
    source_files = (
        "server.ts",
        "server/apiRoutes.ts",
        "server/liveBridge.ts",
        "server/walkieBridge.ts",
        "server/walkieStore.ts",
        "server/unifiedLiveBridge.ts",
        "server/geminiLiveTranslateBridge.ts",
        "server/translationService.ts",
        "server/sonioxSttSession.ts",
        "server/liveTranslators/sonioxDirectTurnTranslator.ts",
        "server/shared/types/translator.ts",
        "server/shared/utils/liveModels.ts",
        "server/shared/utils/liveProtocolLogic.ts",
        "server/shared/utils/sonioxLiveLogic.ts",
        "server/shared/utils/translationGuardrail.ts",
    )
    try:
        source_map = {
            rel: _read_text(repo_root / rel) for rel in source_files
        }
    except FileNotFoundError as exc:
        return [str(exc)]
    ts_sources = "\n".join(source_map.values())

    # 3. Verify HTTP + WS routes exist in backend
    for endpoint in REQUIRED_HTTP_PATHS:
        if endpoint not in ts_sources:
            errors.append(f"Backend missing HTTP route: {endpoint}")

    for ws_path in REQUIRED_WS_PATHS:
        if ws_path not in ts_sources:
            errors.append(f"Backend missing WS path: {ws_path}")

    # 4. Validate zero-drift capabilities and protocol fixtures against sources
    caps = loaded["http_live_capabilities.json"]
    providers = caps.get("providers", {})
    if not isinstance(providers, dict):
        errors.append("http_live_capabilities.json missing providers object")
        providers = {}
    for provider in REQUIRED_LIVE_PROVIDERS:
        if not isinstance(providers.get(provider), bool):
            errors.append(f"http_live_capabilities.json providers.{provider} must be boolean")
    if caps.get("defaultModel") != "soniox_gemini_polish":
        errors.append("http_live_capabilities.json defaultModel must be soniox_gemini_polish")
    if caps.get("defaultTts") != "soniox-tts-rt-v2":
        errors.append("http_live_capabilities.json defaultTts must be soniox-tts-rt-v2")
    tts_ids = {
        t.get("id")
        for t in (caps.get("ttsBackends") or [])
        if isinstance(t, dict)
    }
    for tts_id in ("gemini-3.8-tts", "soniox-tts-rt-v2"):
        if tts_id not in tts_ids:
            errors.append(f"http_live_capabilities.json missing TTS backend: {tts_id}")
    if caps.get("defaultStt") != "soniox-stt-rt-v6":
        errors.append("http_live_capabilities.json defaultStt must be soniox-stt-rt-v6")
    stt_ids = {
        s.get("id")
        for s in (caps.get("sttBackends") or [])
        if isinstance(s, dict)
    }
    for stt_id in ("soniox-stt-rt-v6", "gemini-transcribe-live-1"):
        if stt_id not in stt_ids:
            errors.append(f"http_live_capabilities.json missing STT backend: {stt_id}")
    model_ids = {m.get("id") for m in caps.get("models", []) if isinstance(m, dict)}
    for model_id in REQUIRED_LIVE_MODELS:
        if model_id not in model_ids:
            errors.append(f"http_live_capabilities.json missing model: {model_id}")
        if f"'{model_id}'" not in source_map["server/shared/utils/liveModels.ts"] and f'"{model_id}"' not in source_map["server/shared/utils/liveModels.ts"]:
            errors.append(f"liveModels.ts missing model catalog entry: {model_id}")
    for provider in REQUIRED_LIVE_PROVIDERS:
        if provider == "apple":
            if "'apple'" not in source_map["server/shared/types/translator.ts"] and '"apple"' not in source_map["server/shared/utils/liveModels.ts"]:
                errors.append("Backend missing apple provider support")
        elif f"'{provider}'" not in source_map["server/shared/utils/liveModels.ts"] and f'"{provider}"' not in source_map["server/shared/utils/liveModels.ts"]:
            errors.append(f"liveModels.ts missing provider support: {provider}")
    for tts_id in ("gemini-3.8-tts", "soniox-tts-rt-v2"):
        if f"'{tts_id}'" not in source_map["server/shared/utils/liveModels.ts"]:
            errors.append(f"liveModels.ts missing TTS backend: {tts_id}")
    blueprint_path = repo_root / "firebase-blueprint.json"
    if blueprint_path.is_file():
        try:
            blueprint = json.loads(blueprint_path.read_text(encoding="utf-8"))
            if not isinstance(blueprint, dict):
                errors.append("firebase-blueprint.json must contain a JSON object")
        except Exception as exc:  # noqa: BLE001
            errors.append(f"Invalid JSON in firebase-blueprint.json: {exc}")

    client_frames = loaded["ws_live_client_frames.json"].get("frames", [])
    client_types = {f.get("type") for f in client_frames if isinstance(f, dict)}
    for frame_type in REQUIRED_WS_CLIENT_FRAME_TYPES:
        if frame_type not in client_types:
            errors.append(f"ws_live_client_frames.json missing frame type: {frame_type}")
        if frame_type not in ts_sources:
            errors.append(f"Backend missing client frame handling: {frame_type}")
    server_frames = loaded["ws_live_server_frames.json"].get("frames", [])
    server_types = {f.get("type") for f in server_frames if isinstance(f, dict)}
    for frame_type in REQUIRED_WS_SERVER_FRAME_TYPES:
        if frame_type not in server_types:
            errors.append(f"ws_live_server_frames.json missing frame type: {frame_type}")
        if frame_type not in ts_sources:
            errors.append(f"Backend missing server frame emission: {frame_type}")

    if "enable_agent_text_input" not in source_map["server/shared/utils/sonioxLiveLogic.ts"]:
        errors.append("sonioxLiveLogic.ts missing enable_agent_text_input")
    if "type: 'agent_text'" not in source_map["server/sonioxSttSession.ts"]:
        errors.append("sonioxSttSession.ts missing agent_text frame emission")
    if "STRICT_TRANSLATION_RESPONSE_SCHEMA" not in source_map["server/translationService.ts"]:
        errors.append("translationService.ts missing schema-locked translation response schema")
    if "'gemini-3.5-flash-lite'" not in source_map["server/translationService.ts"] and '"gemini-3.5-flash-lite"' not in source_map["server/translationService.ts"]:
        errors.append("translationService.ts missing gemini-3.5-flash-lite polish model")
    if "polishRegisterTranslation" not in source_map["server/translationService.ts"] or "polishRegisterTranslation" not in source_map["server/liveTranslators/sonioxDirectTurnTranslator.ts"]:
        errors.append("Backend missing Soniox Gemini polish path")
    if "connectGeminiLiveTranslateBridge" not in source_map["server/unifiedLiveBridge.ts"]:
        errors.append("unifiedLiveBridge.ts missing Gemini Live Translate branch")
    for reason in REQUIRED_GUARDRAIL_REASONS:
        if f"'{reason}'" not in source_map["server/shared/utils/translationGuardrail.ts"] and f'"{reason}"' not in source_map["server/shared/utils/translationGuardrail.ts"]:
            errors.append(f"translationGuardrail.ts missing reason: {reason}")

    return errors


def main() -> int:
    repo_root = Path(__file__).resolve().parents[2]
    errors = validate_repo(repo_root)
    if errors:
        print("Contract validation FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print(f"Contract validation PASSED ({len(REQUIRED_FIXTURES)} fixtures + TS backend route checks).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
