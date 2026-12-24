#!/usr/bin/env python3
"""Unit tests for backend/scripts/ci/check_contracts.py."""

from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path

from check_contracts import validate_repo

REPO_ROOT = Path(__file__).resolve().parents[3]


class CheckContractsTests(unittest.TestCase):
    def _copy_backend_subset(self, dst_root: Path) -> None:
        # Contract fixtures live only at the repo root (contracts/fixtures/v1).
        shutil.copytree(REPO_ROOT / "contracts", dst_root / "contracts")
        backend_root = REPO_ROOT / "backend"
        for rel in ("server", "server.ts"):
            src = backend_root / rel
            dst = dst_root / "backend" / rel
            if src.is_dir():
                shutil.copytree(src, dst)
            else:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)

    def test_repo_contracts_pass(self) -> None:
        errors = validate_repo(REPO_ROOT)
        self.assertEqual(errors, [])

    def test_detects_missing_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            (copy_root / "contracts" / "fixtures" / "v1" / "http_tts.json").unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(any("http_tts.json" in err for err in errors))

    def test_detects_missing_backend_route(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            for rel in ("backend/server.ts", "backend/server/apiRoutes.ts"):
                path = copy_root / rel
                path.write_text(
                    path.read_text(encoding="utf-8").replace("/api/health", "/api/removed"),
                    encoding="utf-8",
                )
            errors = validate_repo(copy_root)
            self.assertTrue(any("/api/health" in err for err in errors))

    def test_detects_missing_guardrail_server_frame(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = copy_root / "contracts" / "fixtures" / "v1" / "ws_live_server_frames.json"
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data["frames"] = [f for f in data["frames"] if f.get("type") != "guardrail_event"]
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(any("guardrail_event" in err for err in errors))

    def test_detects_wrong_default_model_in_capabilities_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = copy_root / "contracts" / "fixtures" / "v1" / "http_live_capabilities.json"
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data["defaultModel"] = "gemini-4-helium"
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(any("defaultModel" in err for err in errors))

    def test_detects_missing_openrouter_provider_in_capabilities(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = copy_root / "contracts" / "fixtures" / "v1" / "http_live_capabilities.json"
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data.get("providers", {}).pop("openrouter", None)
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(any("openrouter" in err for err in errors))

    def test_detects_missing_default_stt_in_capabilities(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = copy_root / "contracts" / "fixtures" / "v1" / "http_live_capabilities.json"
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data["defaultStt"] = "soniox-stt-wrong"
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(any("defaultStt" in err for err in errors))

    def test_detects_missing_backend_guardrail_reason(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            path = copy_root / "backend" / "server" / "shared" / "utils" / "translationGuardrail.ts"
            path.write_text(
                path.read_text(encoding="utf-8").replace("meta_commentary", "meta_removed"),
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(any("meta_commentary" in err for err in errors))

    def test_detects_malformed_json_fixture_and_returns_early(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = copy_root / "contracts" / "fixtures" / "v1" / "http_translate.json"
            fixture.write_text("{broken json", encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertEqual(len(errors), 1)
            self.assertIn("Invalid JSON in http_translate.json", errors[0])

    def test_detects_missing_typescript_source_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            missing = copy_root / "backend" / "server.ts"
            missing.unlink()
            errors = validate_repo(copy_root)
            self.assertEqual(errors, [f"Missing expected file: {missing}"])

    def test_detects_missing_tts_and_stt_backend_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = copy_root / "contracts" / "fixtures" / "v1" / "http_live_capabilities.json"
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data["ttsBackends"] = [
                entry
                for entry in data["ttsBackends"]
                if entry.get("id") != "gemini-3.8-tts"
            ]
            data["sttBackends"] = [
                entry
                for entry in data["sttBackends"]
                if entry.get("id") != "gemini-transcribe-live-1"
            ]
            data["providers"]["gemini"] = "yes"
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("missing TTS backend: gemini-3.8-tts" in err for err in errors)
            )
            self.assertTrue(
                any(
                    "missing STT backend: gemini-transcribe-live-1" in err
                    for err in errors
                )
            )
            self.assertTrue(
                any("providers.gemini must be boolean" in err for err in errors)
            )

    def test_detects_missing_client_frame_types_and_ignores_non_dict_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = (
                copy_root
                / "contracts"
                / "fixtures"
                / "v1"
                / "ws_live_client_frames.json"
            )
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data["frames"] = [
                frame
                for frame in data["frames"]
                if frame.get("type") != "sessionInit"
            ] + [None, "not-a-frame", {"missingType": True}]
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("missing frame type: sessionInit" in err for err in errors)
            )
            self.assertFalse(
                any("Backend missing client frame handling: sessionInit" in err for err in errors)
            )

    def test_detects_missing_server_frame_types(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            fixture = (
                copy_root
                / "contracts"
                / "fixtures"
                / "v1"
                / "ws_live_server_frames.json"
            )
            data = json.loads(fixture.read_text(encoding="utf-8"))
            data["frames"] = [
                frame
                for frame in data["frames"]
                if frame.get("type") not in ("ready", "guardrail_event")
            ]
            fixture.write_text(json.dumps(data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("missing frame type: ready" in err for err in errors)
            )
            self.assertTrue(
                any(
                    "missing frame type: guardrail_event" in err for err in errors
                )
            )

    def test_detects_another_missing_guardrail_reason(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            self._copy_backend_subset(copy_root)
            path = (
                copy_root
                / "backend"
                / "server"
                / "shared"
                / "utils"
                / "translationGuardrail.ts"
            )
            path.write_text(
                path.read_text(encoding="utf-8").replace(
                    "repetition_loop", "repetition_removed"
                ),
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("missing reason: repetition_loop" in err for err in errors)
            )


if __name__ == "__main__":
    unittest.main()
