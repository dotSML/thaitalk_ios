#!/usr/bin/env python3
"""Unit tests for scripts/ci/check_contracts.py."""

from __future__ import annotations

import json
import plistlib
import re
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
    for rel in (
        "contracts",
        "Khuu",
        "KhuuWidgets",
        "project.yml",
        "backend/package.json",
        "backend/package-lock.json",
    ):
        source = REPO_ROOT / rel
        target = copy_root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, target)
        else:
            shutil.copy2(source, target)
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

    def test_detects_project_and_backend_version_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            project_path = copy_root / "project.yml"
            text = project_path.read_text(encoding="utf-8")
            updated, count = re.subn(
                r'(MARKETING_VERSION:\s*)"[^"]+"',
                r'\g<1>"9.9.999"',
                text,
                count=1,
            )
            self.assertEqual(count, 1)
            project_path.write_text(updated, encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "Version drift" in err
                    and "project.yml settings.base.MARKETING_VERSION=9.9.999" in err
                    for err in errors
                ),
                errors,
            )

    def test_detects_backend_package_lock_version_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            lock_path = copy_root / "backend" / "package-lock.json"
            lock = json.loads(lock_path.read_text(encoding="utf-8"))
            lock["version"] = "0.0.0-top"
            lock["packages"][""]["version"] = "0.0.0-root"
            lock_path.write_text(json.dumps(lock), encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "Version drift" in err
                    and "backend/package-lock.json version=0.0.0-top" in err
                    and 'backend/package-lock.json packages[""].version=0.0.0-root' in err
                    for err in errors
                ),
                errors,
            )

    def test_detects_missing_project_yml_privacy_resource_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            project_path = copy_root / "project.yml"
            original = project_path.read_text(encoding="utf-8")
            broken = original.replace(
                "      - path: Khuu/App/PrivacyInfo.xcprivacy\n        buildPhase: resources",
                "      - path: Khuu/App/PrivacyInfo.xcprivacy",
                1,
            )
            self.assertNotEqual(original, broken)
            project_path.write_text(broken, encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "Khuu/App/PrivacyInfo.xcprivacy" in err
                    and "resources source entry" in err
                    for err in errors
                ),
                errors,
            )

        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            project_path = copy_root / "project.yml"
            original = project_path.read_text(encoding="utf-8")
            broken = original.replace(
                "      - path: KhuuWidgets/PrivacyInfo.xcprivacy\n        buildPhase: resources",
                "      - path: KhuuWidgets/PrivacyInfo.xcprivacy",
                1,
            )
            self.assertNotEqual(original, broken)
            project_path.write_text(broken, encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets/PrivacyInfo.xcprivacy" in err
                    and "resources source entry" in err
                    for err in errors
                ),
                errors,
            )

    def test_repo_scan_detects_widget_swift_default_arg_visibility_leak(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            probe = copy_root / "KhuuWidgets" / "WidgetDefaultArgLeakProbe.swift"
            probe.write_text(
                "internal enum WidgetProbeConfig {\n"
                "    static let timeout = 5\n"
                "}\n"
                "public func widgetProbe(x: Int = WidgetProbeConfig.timeout) {}\n",
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets/WidgetDefaultArgLeakProbe.swift:4" in err
                    and "WidgetProbeConfig.timeout" in err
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
