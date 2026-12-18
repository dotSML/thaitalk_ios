#!/usr/bin/env python3
"""Unit tests for scripts/ci/check_contracts.py."""

from __future__ import annotations

import json
import plistlib
import shutil
import tempfile
import unittest
from pathlib import Path

from check_contracts import validate_repo

REPO_ROOT = Path(__file__).resolve().parents[2]


def _copy_minimal_repo(tmp: str) -> Path:
    copy_root = Path(tmp) / "repo"
    for rel in ("contracts", "Khuu", "KhuuWidgets", "backend/contracts"):
        shutil.copytree(REPO_ROOT / rel, copy_root / rel)
    package_root = REPO_ROOT / "Packages" / "KhuuCore"
    target_root = copy_root / "Packages" / "KhuuCore"
    target_root.mkdir(parents=True, exist_ok=True)
    shutil.copy2(package_root / "Package.swift", target_root / "Package.swift")
    shutil.copytree(package_root / "Sources", target_root / "Sources")
    return copy_root


class CheckContractsTests(unittest.TestCase):
    def test_repo_contracts_pass(self) -> None:
        errors = validate_repo(REPO_ROOT)
        self.assertEqual(errors, [])

    def test_detects_missing_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            (copy_root / "contracts" / "fixtures" / "v1" / "http_tts.json").unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(any("http_tts.json" in err for err in errors))

    def test_detects_non_empty_entitlements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            ent_file = copy_root / "Khuu" / "App" / "Khuu.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict><key>aps-environment</key><string>production</string></dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(any("Khuu.entitlements" in err for err in errors))

    def test_allows_carplay_voice_entitlement_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            ent_file = copy_root / "Khuu" / "App" / "Khuu.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>com.apple.developer.carplay-voice-based-conversation</key><true/>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertEqual(errors, [])

    def test_detects_missing_carplay_scene_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            plist_path = copy_root / "Khuu" / "App" / "Info.plist"
            info = plistlib.loads(plist_path.read_bytes())
            info["UIApplicationSceneManifest"] = {"UIApplicationSupportsMultipleScenes": False}
            plist_path.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("CPTemplateApplicationSceneSessionRoleApplication" in err for err in errors)
            )

    def test_detects_non_empty_widget_entitlements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            ent_file = copy_root / "KhuuWidgets" / "KhuuWidgets.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict><key>com.apple.security.application-groups</key><array><string>group.test</string></array></dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(any("KhuuWidgets.entitlements" in err for err in errors))

    def test_detects_missing_udp_bonjour_service(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            plist_path = copy_root / "Khuu" / "App" / "Info.plist"
            info = plistlib.loads(plist_path.read_bytes())
            info["NSBonjourServices"] = ["_khuu-walkie._tcp"]
            plist_path.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            self.assertTrue(any("_khuu-walkie._udp" in err for err in errors))

    def test_detects_missing_speech_recognition_privacy_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            plist_path = copy_root / "Khuu" / "App" / "Info.plist"
            info = plistlib.loads(plist_path.read_bytes())
            del info["NSSpeechRecognitionUsageDescription"]
            plist_path.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            self.assertTrue(any("NSSpeechRecognitionUsageDescription" in err for err in errors))

    def test_detects_missing_url_scheme_and_font_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            plist_path = copy_root / "Khuu" / "App" / "Info.plist"
            info = plistlib.loads(plist_path.read_bytes())
            info["CFBundleURLTypes"] = []
            plist_path.write_bytes(plistlib.dumps(info))
            (copy_root / "Khuu" / "Resources" / "Fonts" / "NotoSansThai-Bold.ttf").unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(any("khuu" in err and "scheme" in err for err in errors))
            self.assertTrue(any("NotoSansThai-Bold.ttf" in err for err in errors))

    def test_detects_missing_colorset(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            (
                copy_root
                / "Khuu"
                / "Resources"
                / "Assets.xcassets"
                / "LaunchBackground.colorset"
                / "Contents.json"
            ).unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(any("LaunchBackground.colorset" in err for err in errors))

    def test_detects_backend_fixture_drift_and_missing_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            backend_fixtures = copy_root / "backend" / "contracts" / "fixtures" / "v1"
            tts_path = backend_fixtures / "http_tts.json"
            tts_data = json.loads(tts_path.read_text(encoding="utf-8"))
            tts_data["response"]["mimeType"] = "audio/mpeg"
            tts_path.write_text(json.dumps(tts_data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("Backend contract fixture drift" in err and "http_tts.json" in err for err in errors)
            )

            tts_path.unlink()
            (backend_fixtures / "extra_fixture.json").write_text("{}", encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("Backend contract fixture missing" in err and "http_tts.json" in err for err in errors)
            )
            self.assertTrue(any("extra_fixture.json" in err for err in errors))

    def test_detects_missing_backend_fixtures_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            shutil.rmtree(copy_root / "backend")
            errors = validate_repo(copy_root)
            self.assertTrue(any("Backend contract fixtures directory missing" in err for err in errors))

    def test_detects_zero_drift_contract_regressions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            caps_path = copy_root / "contracts" / "fixtures" / "v1" / "http_live_capabilities.json"
            caps = json.loads(caps_path.read_text(encoding="utf-8"))
            caps["providers"].pop("apple", None)
            caps_path.write_text(json.dumps(caps), encoding="utf-8")
            ws_path = copy_root / "contracts" / "fixtures" / "v1" / "ws_live_server_frames.json"
            ws_data = json.loads(ws_path.read_text(encoding="utf-8"))
            ws_data["frames"] = [
                f for f in ws_data["frames"] if f.get("type") != "guardrail_event"
            ]
            ws_path.write_text(json.dumps(ws_data), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(any("providers.apple" in err for err in errors))
            self.assertTrue(any("guardrail_event" in err for err in errors))


if __name__ == "__main__":
    unittest.main()
