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


if __name__ == "__main__":
    unittest.main()
