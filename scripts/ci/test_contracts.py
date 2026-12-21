#!/usr/bin/env python3
"""Unit tests for scripts/ci/check_contracts.py."""

from __future__ import annotations

import json
import plistlib
import shutil
import tempfile
import unittest
from pathlib import Path

from check_contracts import (
    _swift_default_argument_visibility_errors,
    validate_repo,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def _copy_minimal_repo(tmp: str) -> Path:
    copy_root = Path(tmp) / "repo"
    for rel in ("contracts", "Khuu", "KhuuWidgets"):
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
                '<plist version="1.0"><dict>'
                '<key>com.apple.security.application-groups</key>'
                '<array><string>group.ee.personal.khuu</string></array>'
                '<key>com.apple.developer.carplay-voice-based-conversation</key><true/>'
                '<key>aps-environment</key><string>production</string>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "Khuu.entitlements" in err and "aps-environment" in err
                    for err in errors
                )
            )

    def test_requires_signed_app_group_and_carplay_entitlements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            ent_file = copy_root / "Khuu" / "App" / "Khuu.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>com.apple.security.application-groups</key>'
                '<array><string>group.ee.personal.khuu</string></array>'
                '<key>com.apple.developer.carplay-voice-based-conversation</key><true/>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertEqual(errors, [])

            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>com.apple.developer.carplay-voice-based-conversation</key><true/>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "Khuu.entitlements" in err
                    and "com.apple.security.application-groups" in err
                    for err in errors
                )
            )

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

    def test_widget_entitlements_require_app_group_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            ent_file = copy_root / "KhuuWidgets" / "KhuuWidgets.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict><key>com.apple.security.application-groups</key><array><string>group.test</string></array></dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets.entitlements" in err
                    and "group.ee.personal.khuu" in err
                    for err in errors
                )
            )

            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>com.apple.security.application-groups</key>'
                '<array><string>group.ee.personal.khuu</string></array>'
                '<key>aps-environment</key><string>development</string>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets.entitlements" in err and "aps-environment" in err
                    for err in errors
                )
            )

            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>com.apple.security.application-groups</key>'
                '<array><string>group.ee.personal.khuu</string></array>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            self.assertEqual(validate_repo(copy_root), [])

    def test_detects_missing_or_invalid_sideload_entitlements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            app_sideload = copy_root / "Khuu" / "App" / "Khuu.Sideload.entitlements"
            app_sideload.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>aps-environment</key><string>production</string>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("Khuu.Sideload.entitlements" in err for err in errors)
            )

            app_sideload.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("Khuu.Sideload.entitlements" in err for err in errors)
            )

        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            widget_sideload = (
                copy_root / "KhuuWidgets" / "KhuuWidgets.Sideload.entitlements"
            )
            widget_sideload.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict>'
                '<key>com.apple.security.application-groups</key>'
                '<array><string>group.ee.personal.khuu</string></array>'
                '</dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("KhuuWidgets.Sideload.entitlements" in err for err in errors)
            )

            widget_sideload.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("KhuuWidgets.Sideload.entitlements" in err for err in errors)
            )

    def test_detects_missing_or_malformed_privacy_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            privacy_path = copy_root / "Khuu" / "App" / "PrivacyInfo.xcprivacy"
            privacy_path.write_text("not a plist", encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("PrivacyInfo.xcprivacy" in err and "Invalid plist" in err for err in errors)
            )

            privacy_path.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("PrivacyInfo.xcprivacy" in err for err in errors)
            )

        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            widget_privacy = copy_root / "KhuuWidgets" / "PrivacyInfo.xcprivacy"
            widget_privacy.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets/PrivacyInfo.xcprivacy" in err
                    for err in errors
                )
            )

    def test_detects_invalid_privacy_manifest_declarations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            privacy_path = copy_root / "Khuu" / "App" / "PrivacyInfo.xcprivacy"
            privacy = plistlib.loads(privacy_path.read_bytes())
            privacy["NSPrivacyTracking"] = True
            privacy["NSPrivacyTrackingDomains"] = ["ads.example.com"]
            privacy["NSPrivacyCollectedDataTypes"][0]["NSPrivacyCollectedDataTypePurposes"] = [
                "NSPrivacyCollectedDataTypePurposeTracking"
            ]
            privacy_path.write_bytes(plistlib.dumps(privacy))
            errors = validate_repo(copy_root)
            self.assertTrue(any("NSPrivacyTracking" in err for err in errors))
            self.assertTrue(any("NSPrivacyTrackingDomains" in err for err in errors))
            self.assertTrue(any("invalid purpose" in err for err in errors))

        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            widget_privacy = copy_root / "KhuuWidgets" / "PrivacyInfo.xcprivacy"
            privacy = plistlib.loads(widget_privacy.read_bytes())
            privacy["NSPrivacyAccessedAPITypes"] = [
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryUserDefaults",
                    "NSPrivacyAccessedAPITypeReasons": ["CA92.1"],
                }
            ]
            widget_privacy.write_bytes(plistlib.dumps(privacy))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets/PrivacyInfo.xcprivacy" in err
                    and "NSPrivacyAccessedAPITypes" in err
                    for err in errors
                )
            )

    def test_detects_missing_required_privacy_api_reasons(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            privacy_path = copy_root / "Khuu" / "App" / "PrivacyInfo.xcprivacy"
            privacy = plistlib.loads(privacy_path.read_bytes())
            privacy["NSPrivacyAccessedAPITypes"] = [
                entry
                for entry in privacy["NSPrivacyAccessedAPITypes"]
                if entry["NSPrivacyAccessedAPIType"]
                != "NSPrivacyAccessedAPICategorySystemBootTime"
            ]
            privacy["NSPrivacyAccessedAPITypes"][0]["NSPrivacyAccessedAPITypeReasons"] = [
                "C56D.1"
            ]
            privacy_path.write_bytes(plistlib.dumps(privacy))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "NSPrivacyAccessedAPICategorySystemBootTime" in err
                    and "missing required category" in err
                    for err in errors
                )
            )
            self.assertTrue(
                any(
                    "NSPrivacyAccessedAPICategoryUserDefaults" in err
                    and "CA92.1" in err
                    for err in errors
                )
            )

    def test_detects_missing_encryption_compliance_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            plist_path = copy_root / "Khuu" / "App" / "Info.plist"
            info = plistlib.loads(plist_path.read_bytes())
            del info["ITSAppUsesNonExemptEncryption"]
            plist_path.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("ITSAppUsesNonExemptEncryption" in err for err in errors)
            )

            info["ITSAppUsesNonExemptEncryption"] = True
            plist_path.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("ITSAppUsesNonExemptEncryption" in err for err in errors)
            )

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

    def test_swift_public_default_arg_rejects_internal_type(self) -> None:
        source = (
            "internal enum InternalConfig {\n"
            "    static let timeout = 5\n"
            "}\n"
            "public func foo(x: Int = InternalConfig.timeout) {}\n"
        )
        errors = _swift_default_argument_visibility_errors(source, "Khuu/Test.swift")
        self.assertEqual(len(errors), 1)
        self.assertIn("Khuu/Test.swift:4", errors[0])
        self.assertIn("InternalConfig.timeout", errors[0])
        self.assertIn("non-public type 'InternalConfig'", errors[0])

    def test_swift_public_default_arg_rejects_multiline_public_init(self) -> None:
        source = (
            "fileprivate enum OfflineSpeechTiming {\n"
            "    static let downloadMs = 180_000\n"
            "}\n"
            "@discardableResult\n"
            "public init(\n"
            "    timeoutMs: Int = OfflineSpeechTiming.downloadMs\n"
            ") {}\n"
        )
        errors = _swift_default_argument_visibility_errors(source, "Khuu/Test.swift")
        self.assertEqual(len(errors), 1)
        self.assertIn("Khuu/Test.swift:6", errors[0])
        self.assertIn("public init default argument", errors[0])
        self.assertIn("OfflineSpeechTiming.downloadMs", errors[0])

    def test_swift_public_default_arg_allows_usable_from_inline(self) -> None:
        sources = (
            (
                "@usableFromInline internal enum InternalConfig {\n"
                "    static let timeout = 5\n"
                "}\n"
                "public func foo(x: Int = InternalConfig.timeout) {}\n"
            ),
            (
                "@usableFromInline\n"
                "internal enum InternalConfig {\n"
                "    static let timeout = 5\n"
                "}\n"
                "public func foo(x: Int = InternalConfig.timeout) {}\n"
            ),
        )
        for source in sources:
            self.assertEqual(
                _swift_default_argument_visibility_errors(source, "Khuu/Test.swift"),
                [],
            )

    def test_swift_public_default_arg_allows_public_type(self) -> None:
        source = (
            "public enum PublicConfig {\n"
            "    static let timeout = 5\n"
            "}\n"
            "public func foo(x: Int = PublicConfig.timeout) {}\n"
        )
        self.assertEqual(
            _swift_default_argument_visibility_errors(source, "Khuu/Test.swift"),
            [],
        )

    def test_repo_scan_detects_swift_default_arg_visibility_leak(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            probe = copy_root / "Khuu" / "Protocol" / "DefaultArgLeakProbe.swift"
            probe.write_text(
                "internal enum ProbeConfig {\n"
                "    static let timeout = 5\n"
                "}\n"
                "public func probe(x: Int = ProbeConfig.timeout) {}\n",
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "Khuu/Protocol/DefaultArgLeakProbe.swift:4" in err
                    and "ProbeConfig.timeout" in err
                    for err in errors
                ),
                errors,
            )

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
