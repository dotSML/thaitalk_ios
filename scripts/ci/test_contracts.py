#!/usr/bin/env python3
"""Unit tests for scripts/ci/check_contracts.py."""

from __future__ import annotations

import json
import plistlib
import re
import shutil
import struct
import tempfile
import unittest
from pathlib import Path

from check_contracts import (
    _find_swift_default_expression,
    _load_project_yml,
    _split_swift_params,
    _strip_swift_comments_and_strings,
    _swift_default_argument_visibility_errors,
    _validate_app_entitlements,
    _validate_png_icon,
    _validate_privacy_manifest,
    _validate_project_yml_packaging,
    _validate_version_sync,
    _validate_widget_entitlements,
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

    def test_png_validator_reports_missing_signature_ihdr_dimensions_depth_and_color_type(self) -> None:
        valid = bytearray()
        valid += b"\x89PNG\r\n\x1a\n"
        valid += struct.pack(">I", 13)
        valid += b"IHDR"
        valid += struct.pack(">IIBB", 1024, 1024, 8, 2)
        valid += b"\x00\x00\x00"
        assert len(valid) == 29

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "AppIcon-1024.png"
            self.assertTrue(
                any("Missing AppIcon PNG" in err for err in _validate_png_icon(path))
            )

            path.write_bytes(b"not-a-png")
            self.assertTrue(
                any("Invalid PNG signature" in err for err in _validate_png_icon(path))
            )

            # Signature valid but truncated before the 29-byte IHDR minimum.
            path.write_bytes(b"\x89PNG\r\n\x1a\n")
            self.assertTrue(
                any("Invalid PNG signature" in err for err in _validate_png_icon(path))
            )

            path.write_bytes(bytes(valid))
            self.assertEqual(_validate_png_icon(path), [])

            bad_type = bytearray(valid)
            bad_type[12:16] = b"IDAT"
            path.write_bytes(bytes(bad_type))
            self.assertTrue(
                any("Invalid PNG IHDR chunk" in err for err in _validate_png_icon(path))
            )

            bad_len = bytearray(valid)
            bad_len[8:12] = struct.pack(">I", 12)
            path.write_bytes(bytes(bad_len))
            self.assertTrue(
                any("Invalid PNG IHDR chunk" in err for err in _validate_png_icon(path))
            )

            wrong_shape = bytearray(valid)
            wrong_shape[16:26] = struct.pack(">IIBB", 512, 1024, 16, 6)
            path.write_bytes(bytes(wrong_shape))
            errors = _validate_png_icon(path)
            self.assertEqual(len(errors), 3)
            self.assertTrue(any("1024x1024" in err for err in errors))
            self.assertTrue(any("8-bit depth" in err for err in errors))
            self.assertTrue(any("opaque RGB" in err for err in errors))

    def test_swift_comment_and_string_stripping_handles_nested_raw_multiline_and_escaped_strings(self) -> None:
        source = (
            'let a = "https://example.com /* not comment */ \\"escaped\\""\n'
            'let b = #"raw // not comment \\"ok\\""# // real comment\n'
            'let c = #"""raw multiline\n'
            '/* still string */\n'
            '"""#\n'
            '/* outer /* nested */ still comment */\n'
            'let d = """\n'
            'multiline " // /*\n'
            '"""\n'
            'let e = "line\\\n'
            'continued // still string"\n'
            'let f = 42\n'
        )
        stripped = _strip_swift_comments_and_strings(source)
        self.assertEqual(stripped.count("\n"), source.count("\n"))
        for marker in (
            "https://",
            "not comment",
            "escaped",
            "raw //",
            "real comment",
            "raw multiline",
            "still string",
            "outer",
            "nested",
            "still comment",
            "multiline",
            "continued",
        ):
            self.assertNotIn(marker, stripped, marker)
        self.assertIn("let a =", stripped)
        self.assertIn("let b =", stripped)
        self.assertIn("let f = 42", stripped)

    def test_swift_default_expression_detection_handles_nested_and_comparisons(self) -> None:
        fragment = 'x: [String: Int] = ["a": 1, "b": (2, 3)]'
        found = _find_swift_default_expression(fragment)
        self.assertIsNotNone(found)
        expr, offset = found  # type: ignore[misc]
        self.assertEqual(expr, '["a": 1, "b": (2, 3)]')
        self.assertEqual(fragment[offset:], expr)

        nested = "handler: (Int, String) = Foo(bar: [1, 2], baz: (3, 4))"
        nested_found = _find_swift_default_expression(nested)
        self.assertIsNotNone(nested_found)
        nested_expr, _ = nested_found  # type: ignore[misc]
        self.assertEqual(nested_expr, "Foo(bar: [1, 2], baz: (3, 4))")

        for comparison in (
            "x: Bool == true",
            "x: Bool != false",
            "x: Int <= 4",
            "x: Int >= 4",
        ):
            self.assertIsNone(_find_swift_default_expression(comparison))
        self.assertIsNone(_find_swift_default_expression("x: Int ="))
        negative = _find_swift_default_expression("x: Int = -1")
        self.assertIsNotNone(negative)
        self.assertEqual(negative[0], "-1")  # type: ignore[index]
        plus = _find_swift_default_expression("x: Int=+1")
        self.assertIsNotNone(plus)
        self.assertEqual(plus[0], "+1")  # type: ignore[index]

        params = 'a: [String: Int] = ["x": 1, "y": 2], b: (Int, Int) = (1, 2)'
        fragments = _split_swift_params(params, 0, len(params))
        self.assertEqual(len(fragments), 2)
        self.assertTrue(fragments[0][0].strip().startswith("a:"))
        self.assertTrue(fragments[1][0].strip().startswith("b:"))

    def test_swift_visibility_check_ignores_comments_strings_and_flags_nested_default_types(self) -> None:
        safe = (
            "internal enum InternalConfig {\n"
            "    static let timeout = 5\n"
            "}\n"
            '// public func ignored(x: Int = InternalConfig.timeout) {}\n'
            '/* public func ignored2(x: InternalConfig = InternalConfig()) {} */\n'
            'public func ok(x: String = make("InternalConfig.timeout")) {}\n'
        )
        self.assertEqual(
            _swift_default_argument_visibility_errors(safe, "Khuu/Test.swift"), []
        )

        leaked = (
            "internal enum InternalConfig {\n"
            "    static let timeout = 5\n"
            "}\n"
            "public func leaky(x: [InternalConfig] = [InternalConfig.timeout]) {}\n"
        )
        errors = _swift_default_argument_visibility_errors(leaked, "Khuu/Test.swift")
        self.assertEqual(len(errors), 1)
        self.assertIn("InternalConfig.timeout", errors[0])

    def test_privacy_manifest_validator_covers_malformed_entries_and_reason_types(self) -> None:
        valid = {
            "NSPrivacyTracking": False,
            "NSPrivacyTrackingDomains": [],
            "NSPrivacyCollectedDataTypes": [
                {
                    "NSPrivacyCollectedDataType": "NSPrivacyCollectedDataTypeEmailAddress",
                    "NSPrivacyCollectedDataTypeLinked": False,
                    "NSPrivacyCollectedDataTypeTracking": False,
                    "NSPrivacyCollectedDataTypePurposes": [
                        "NSPrivacyCollectedDataTypePurposeAppFunctionality"
                    ],
                }
            ],
            "NSPrivacyAccessedAPITypes": [
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryUserDefaults",
                    "NSPrivacyAccessedAPITypeReasons": ["CA92.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategorySystemBootTime",
                    "NSPrivacyAccessedAPITypeReasons": ["35F9.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryFileTimestamp",
                    "NSPrivacyAccessedAPITypeReasons": ["C617.1"],
                },
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "PrivacyInfo.xcprivacy"
            path.write_bytes(plistlib.dumps(valid))
            self.assertEqual(
                _validate_privacy_manifest(path, "App Privacy", is_widget=False), []
            )

            path.write_bytes(plistlib.dumps(["not", "a", "dict"]))
            errors = _validate_privacy_manifest(path, "App Privacy", is_widget=False)
            self.assertTrue(any("must be a plist <dict/>" in err for err in errors))

            broken = dict(valid)
            broken["NSPrivacyTracking"] = True
            broken["NSPrivacyTrackingDomains"] = "not-a-list"
            broken["NSPrivacyCollectedDataTypes"] = [
                "not-a-dict",
                {
                    "NSPrivacyCollectedDataType": "   ",
                    "NSPrivacyCollectedDataTypeLinked": "no",
                    "NSPrivacyCollectedDataTypeTracking": True,
                    "NSPrivacyCollectedDataTypePurposes": [],
                },
                {
                    "NSPrivacyCollectedDataType": "ValidType",
                    "NSPrivacyCollectedDataTypeLinked": False,
                    "NSPrivacyCollectedDataTypeTracking": False,
                    "NSPrivacyCollectedDataTypePurposes": ["BadPurpose", 7],
                },
            ]
            broken["NSPrivacyAccessedAPITypes"] = [
                "not-a-dict",
                {
                    "NSPrivacyAccessedAPIType": " ",
                    "NSPrivacyAccessedAPITypeReasons": ["CA92.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryUserDefaults",
                    "NSPrivacyAccessedAPITypeReasons": [],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategorySystemBootTime",
                    "NSPrivacyAccessedAPITypeReasons": ["  ", 4],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryFileTimestamp",
                    "NSPrivacyAccessedAPITypeReasons": "not-a-list",
                },
            ]
            path.write_bytes(plistlib.dumps(broken))
            errors = _validate_privacy_manifest(path, "App Privacy", is_widget=False)
            joined = "\n".join(errors)
            self.assertIn("NSPrivacyTracking must be boolean false", joined)
            self.assertIn("NSPrivacyTrackingDomains must be an array", joined)
            self.assertIn("NSPrivacyCollectedDataTypes[0] must be a dictionary", joined)
            self.assertIn("missing NSPrivacyCollectedDataType", joined)
            self.assertIn("NSPrivacyCollectedDataTypeLinked must be boolean", joined)
            self.assertIn(
                "NSPrivacyCollectedDataTypeTracking must be false", joined
            )
            self.assertIn(
                "missing non-empty NSPrivacyCollectedDataTypePurposes array", joined
            )
            self.assertIn("has invalid purpose: 'BadPurpose'", joined)
            self.assertIn("has invalid purpose: 7", joined)
            self.assertIn("NSPrivacyAccessedAPITypes[0] must be a dictionary", joined)
            self.assertIn("missing NSPrivacyAccessedAPIType", joined)
            self.assertIn(
                "NSPrivacyAccessedAPITypeReasons must be a non-empty list of strings",
                joined,
            )
            self.assertIn(
                "NSPrivacyAccessedAPITypes missing required category: NSPrivacyAccessedAPICategoryUserDefaults",
                joined,
            )
            self.assertIn(
                "NSPrivacyAccessedAPITypes missing required category: NSPrivacyAccessedAPICategorySystemBootTime",
                joined,
            )
            self.assertIn(
                "NSPrivacyAccessedAPITypes missing required category: NSPrivacyAccessedAPICategoryFileTimestamp",
                joined,
            )

            wrong_reason = dict(valid)
            wrong_reason["NSPrivacyAccessedAPITypes"] = [
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryUserDefaults",
                    "NSPrivacyAccessedAPITypeReasons": ["CA92.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategorySystemBootTime",
                    "NSPrivacyAccessedAPITypeReasons": ["XXXX.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryFileTimestamp",
                    "NSPrivacyAccessedAPITypeReasons": ["C617.1"],
                },
            ]
            path.write_bytes(plistlib.dumps(wrong_reason))
            wrong_reason_errors = _validate_privacy_manifest(
                path, "App Privacy", is_widget=False
            )
            self.assertTrue(
                any(
                    "NSPrivacyAccessedAPICategorySystemBootTime missing required reason: 35F9.1"
                    in err
                    for err in wrong_reason_errors
                )
            )

            widget_doc = dict(valid)
            widget_doc["NSPrivacyCollectedDataTypes"] = valid[
                "NSPrivacyCollectedDataTypes"
            ]
            widget_doc["NSPrivacyAccessedAPITypes"] = valid[
                "NSPrivacyAccessedAPITypes"
            ]
            path.write_bytes(plistlib.dumps(widget_doc))
            widget_errors = _validate_privacy_manifest(
                path, "Widget Privacy", is_widget=True
            )
            self.assertTrue(
                any(
                    "NSPrivacyCollectedDataTypes must be empty for the widget extension"
                    in err
                    for err in widget_errors
                )
            )
            self.assertTrue(
                any(
                    "NSPrivacyAccessedAPITypes must be empty for the widget extension"
                    in err
                    for err in widget_errors
                )
            )

            widget_empty = dict(valid)
            widget_empty["NSPrivacyCollectedDataTypes"] = []
            widget_empty["NSPrivacyAccessedAPITypes"] = []
            path.write_bytes(plistlib.dumps(widget_empty))
            self.assertEqual(
                _validate_privacy_manifest(path, "Widget Privacy", is_widget=True), []
            )

    def test_project_yml_loading_and_packaging_failure_branches(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project, errors = _load_project_yml(root)
            self.assertIsNone(project)
            self.assertTrue(any("Missing project.yml" in err for err in errors))

            (root / "project.yml").write_text("targets: [unclosed", encoding="utf-8")
            project, errors = _load_project_yml(root)
            self.assertIsNone(project)
            self.assertTrue(any("Invalid YAML in project.yml" in err for err in errors))

            (root / "project.yml").write_text("- just\n- a list\n", encoding="utf-8")
            project, errors = _load_project_yml(root)
            self.assertIsNone(project)
            self.assertEqual(errors, ["project.yml must be a YAML mapping"])

            (root / "project.yml").write_text("", encoding="utf-8")
            project, errors = _load_project_yml(root)
            self.assertIsNone(project)
            self.assertEqual(errors, ["project.yml must be a YAML mapping"])

        self.assertEqual(
            _validate_project_yml_packaging({}),
            ["project.yml missing targets mapping"],
        )
        missing_targets = _validate_project_yml_packaging(
            {"targets": {"Khuu": {}}}
        )
        self.assertIn("project.yml missing target: KhuuWidgets", missing_targets)
        self.assertIn(
            "project.yml target Khuu missing sources list", missing_targets
        )
        missing_entries = _validate_project_yml_packaging(
            {
                "targets": {
                    "Khuu": {"sources": []},
                    "KhuuWidgets": {
                        "sources": [
                            {
                                "path": "KhuuWidgets/PrivacyInfo.xcprivacy",
                                "buildPhase": "sources",
                            }
                        ]
                    },
                }
            }
        )
        self.assertTrue(
            any(
                "project.yml target Khuu must include Khuu/App/PrivacyInfo.xcprivacy"
                in err
                for err in missing_entries
            )
        )
        self.assertTrue(
            any(
                "project.yml target KhuuWidgets must include KhuuWidgets/PrivacyInfo.xcprivacy"
                in err
                for err in missing_entries
            )
        )
        valid_packaging = {
            "targets": {
                "Khuu": {
                    "sources": [
                        {
                            "path": "Khuu/App/PrivacyInfo.xcprivacy",
                            "buildPhase": "resources",
                        }
                    ]
                },
                "KhuuWidgets": {
                    "sources": [
                        {
                            "path": "KhuuWidgets/PrivacyInfo.xcprivacy",
                            "buildPhase": "resources",
                        }
                    ]
                },
            }
        }
        self.assertEqual(_validate_project_yml_packaging(valid_packaging), [])

    def test_version_sync_reports_missing_invalid_and_drifted_version_files(self) -> None:
        project = {"settings": {"base": {"MARKETING_VERSION": "1.2.3"}}}

        def write_backend(
            root: Path,
            package_text: str | None,
            lock_text: str | None,
        ) -> None:
            backend = root / "backend"
            backend.mkdir(parents=True, exist_ok=True)
            if package_text is None:
                (backend / "package.json").unlink(missing_ok=True)
            else:
                (backend / "package.json").write_text(package_text, encoding="utf-8")
            if lock_text is None:
                (backend / "package-lock.json").unlink(missing_ok=True)
            else:
                (backend / "package-lock.json").write_text(lock_text, encoding="utf-8")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_backend(root, None, None)
            errors = _validate_version_sync(root, project)
            self.assertTrue(
                any("Missing backend/package.json" in err for err in errors)
            )
            self.assertTrue(
                any("Missing backend/package-lock.json" in err for err in errors)
            )

            write_backend(root, "{bad json", "{bad lock")
            errors = _validate_version_sync(root, project)
            self.assertTrue(
                any("Invalid JSON in backend/package.json" in err for err in errors)
            )
            self.assertTrue(
                any("Invalid JSON in backend/package-lock.json" in err for err in errors)
            )

            write_backend(root, "[]", "[]")
            errors = _validate_version_sync(root, project)
            self.assertTrue(
                any(
                    "backend/package.json must contain a JSON object" in err
                    for err in errors
                )
            )
            self.assertTrue(
                any(
                    "backend/package-lock.json must contain a JSON object" in err
                    for err in errors
                )
            )

            write_backend(root, '{"name":"x"}', '{"version":"   ","packages":{}}')
            errors = _validate_version_sync(root, project)
            self.assertTrue(
                any(
                    "backend/package.json missing string version" in err
                    for err in errors
                )
            )
            self.assertTrue(
                any(
                    "backend/package-lock.json missing string version" in err
                    for err in errors
                )
            )
            self.assertTrue(
                any(
                    'backend/package-lock.json missing packages[""].version' in err
                    for err in errors
                )
            )

            write_backend(
                root,
                '{"name":"x","version":"1.2.3"}',
                '{"name":"x","version":"1.2.3","packages":[]}',
            )
            errors = _validate_version_sync(root, project)
            self.assertTrue(
                any(
                    'backend/package-lock.json missing packages[""].version' in err
                    for err in errors
                )
            )

            write_backend(
                root,
                '{"name":"x","version":"1.2.3"}',
                '{"name":"x","version":"1.2.3","packages":{"":{"version":"1.2.3"}}}',
            )
            self.assertEqual(_validate_version_sync(root, project), [])

            errors = _validate_version_sync(root, {})
            self.assertTrue(
                any(
                    "project.yml missing settings.base.MARKETING_VERSION" in err
                    for err in errors
                )
            )

            errors = _validate_version_sync(
                root, {"settings": {"base": {"MARKETING_VERSION": "  "}}}
            )
            self.assertTrue(
                any(
                    "project.yml missing settings.base.MARKETING_VERSION" in err
                    for err in errors
                )
            )

    def test_widget_info_plist_and_font_failure_branches(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            widget_info = copy_root / "KhuuWidgets" / "Info.plist"
            original_bytes = widget_info.read_bytes()

            widget_info.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(any("Missing widget Info.plist" in err for err in errors))

            info = plistlib.loads(original_bytes)
            info["NSExtension"] = {"NSExtensionPointIdentifier": "com.apple.wrong"}
            info["NSSupportsLiveActivities"] = False
            info["UIAppFonts"] = [
                "NotoSansThai-Regular.ttf",
                123,
                "",
                "MissingFont.ttf",
            ]
            widget_info.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            joined = "\n".join(errors)
            self.assertIn(
                "NSExtensionPointIdentifier must be com.apple.widgetkit-extension",
                joined,
            )
            self.assertIn("must set NSSupportsLiveActivities=true", joined)
            self.assertIn("KhuuWidgets/Info.plist UIAppFonts missing NotoSansThai-Medium.ttf", joined)
            self.assertIn("UIAppFonts contains invalid entry: 123", joined)
            self.assertIn("UIAppFonts contains invalid entry: ''", joined)
            self.assertIn("references missing font file on disk", joined)
            self.assertIn("MissingFont.ttf", joined)

            info = plistlib.loads(original_bytes)
            info["UIAppFonts"] = "not-a-list"
            widget_info.write_bytes(plistlib.dumps(info))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets/Info.plist missing UIAppFonts array" in err
                    for err in errors
                )
            )
            widget_info.write_bytes(original_bytes)

            app_plist = copy_root / "Khuu" / "App" / "Info.plist"
            app_info = plistlib.loads(app_plist.read_bytes())
            app_info["UIAppFonts"] = [
                "NotoSansThai-Regular.ttf",
                "NotoSansThai-Medium.ttf",
                "NotoSansThai-SemiBold.ttf",
                "NotoSansThai-Bold.ttf",
                False,
                "  ",
                "GoneFont.ttf",
            ]
            app_plist.write_bytes(plistlib.dumps(app_info))
            errors = validate_repo(copy_root)
            joined = "\n".join(errors)
            self.assertIn(
                "Khuu/App/Info.plist UIAppFonts contains invalid entry: False",
                joined,
            )
            self.assertIn(
                "Khuu/App/Info.plist UIAppFonts contains invalid entry: '  '",
                joined,
            )
            self.assertIn("GoneFont.ttf", joined)

    def test_asset_catalog_and_entitlement_failure_branches(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = _copy_minimal_repo(tmp)
            colorset = (
                copy_root
                / "Khuu"
                / "Resources"
                / "Assets.xcassets"
                / "LaunchBackground.colorset"
                / "Contents.json"
            )
            colorset.write_text("{broken json", encoding="utf-8")
            icon = (
                copy_root
                / "Khuu"
                / "Resources"
                / "Assets.xcassets"
                / "AppIcon.appiconset"
                / "AppIcon-1024.png"
            )
            icon.write_bytes(b"not-png")
            errors = validate_repo(copy_root)
            joined = "\n".join(errors)
            self.assertIn("Invalid JSON in", joined)
            self.assertIn("LaunchBackground.colorset", joined)
            self.assertIn("Invalid PNG signature", joined)

            icon.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("Missing AppIcon PNG" in err for err in errors)
            )

            widget_ent = copy_root / "KhuuWidgets" / "KhuuWidgets.entitlements"
            widget_ent.unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(
                any("Missing KhuuWidgets.entitlements" in err for err in errors)
            )

            widget_ent.write_text("not a plist", encoding="utf-8")
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets.entitlements" in err and "Invalid plist" in err
                    for err in errors
                )
            )

            widget_ent.write_bytes(plistlib.dumps(["not", "dict"]))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets.entitlements must be a plist <dict/>" in err
                    for err in errors
                )
            )

            widget_ent.write_bytes(plistlib.dumps({}))
            errors = validate_repo(copy_root)
            self.assertTrue(
                any(
                    "KhuuWidgets.entitlements missing required App Group entitlement"
                    in err
                    for err in errors
                )
            )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "ent.plist"
            path.write_bytes(
                plistlib.dumps(
                    {
                        "com.apple.developer.carplay-voice-based-conversation": False,
                        "com.apple.security.application-groups": [
                            "group.one",
                            "group.two",
                        ],
                    }
                )
            )
            app_errors = _validate_app_entitlements(path, "Khuu.entitlements")
            self.assertTrue(
                any("must be boolean true" in err for err in app_errors)
            )
            self.assertTrue(
                any("must be exactly" in err for err in app_errors)
            )
            widget_errors = _validate_widget_entitlements(
                path, "KhuuWidgets.entitlements"
            )
            self.assertTrue(
                any("may only contain" in err for err in widget_errors)
            )
            self.assertTrue(
                any("must be exactly" in err for err in widget_errors)
            )


if __name__ == "__main__":
    unittest.main()
