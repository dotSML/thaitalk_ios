#!/usr/bin/env python3
"""Unit tests for scripts/ci/generate_source_json.py."""

from __future__ import annotations

import hashlib
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from generate_source_json import (
    BUNDLE_ID,
    MAX_VERSIONS,
    SOURCE_ID,
    build_source_document,
    main,
)


def _create_dummy_ipa(path: Path, payload: bytes = b"dummy-khuu-binary") -> bytes:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("Payload/Khuu.app/Info.plist", payload)
    return path.read_bytes()


class GenerateSourceJsonTests(unittest.TestCase):
    def test_generates_valid_altsource_v2_document_with_info_plist_privacy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "Khuu.ipa"
            raw_zip = _create_dummy_ipa(ipa)

            doc = build_source_document(
                ipa_path=ipa,
                version="1.9.4",
                build_version="12",
                download_url="https://github.com/dotSML/thaitalk_ios/releases/download/v1.9.4-build.12/Khuu.ipa",
                release_date_iso="2026-12-16T10:00:00Z",
            )

            self.assertEqual(doc["identifier"], SOURCE_ID)
            self.assertEqual(doc["tintColor"], "#0D9488")
            self.assertEqual(len(doc["apps"]), 1)
            app = doc["apps"][0]
            self.assertEqual(app["bundleIdentifier"], BUNDLE_ID)
            self.assertEqual(app["appPermissions"]["entitlements"], [])
            privacy = app["appPermissions"]["privacy"]
            self.assertIn("NSMicrophoneUsageDescription", privacy)
            self.assertIn("NSSpeechRecognitionUsageDescription", privacy)
            v0 = app["versions"][0]
            self.assertEqual(v0["version"], "1.9.4")
            self.assertEqual(v0["buildVersion"], "12")
            self.assertEqual(v0["size"], len(raw_zip))
            self.assertEqual(v0["sha256"], hashlib.sha256(raw_zip).hexdigest())
            self.assertEqual(v0["minOSVersion"], "26.2")

    def test_merges_existing_dedups_caps_versions_and_preserves_news(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "Khuu.ipa"
            _create_dummy_ipa(ipa)

            existing = {
                "apps": [
                    {
                        "bundleIdentifier": BUNDLE_ID,
                        "versions": [
                            {"version": "1.9.4", "buildVersion": str(i)}
                            for i in range(1, MAX_VERSIONS + 5)
                        ],
                    }
                ],
                "news": [
                    {
                        "identifier": "news-1",
                        "title": "CarPlay Live Activity",
                        "caption": "Now mirrors live translations.",
                    }
                ],
            }

            doc = build_source_document(
                ipa_path=ipa,
                version="1.9.4",
                build_version="2",
                download_url="https://example.com/Khuu.ipa",
                existing=existing,
            )

            versions = doc["apps"][0]["versions"]
            self.assertEqual(len(versions), MAX_VERSIONS)
            self.assertEqual(versions[0]["buildVersion"], "2")
            build_nums = [v["buildVersion"] for v in versions]
            self.assertEqual(build_nums.count("2"), 1)
            self.assertEqual(len(doc["news"]), 1)
            self.assertEqual(doc["news"][0]["identifier"], "news-1")

    def test_rejects_non_zip_ipa_and_non_https_urls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad_ipa = Path(tmp) / "not_a_zip.ipa"
            bad_ipa.write_bytes(b"definitely-not-a-zip")

            with self.assertRaises(ValueError):
                build_source_document(
                    ipa_path=bad_ipa,
                    version="1.9.4",
                    build_version="1",
                    download_url="https://example.com/Khuu.ipa",
                )

            good_ipa = Path(tmp) / "Khuu.ipa"
            _create_dummy_ipa(good_ipa)
            with self.assertRaises(ValueError):
                build_source_document(
                    ipa_path=good_ipa,
                    version="1.9.4",
                    build_version="1",
                    download_url="http://insecure.example.com/Khuu.ipa",
                )
            with self.assertRaises(ValueError):
                build_source_document(
                    ipa_path=good_ipa,
                    version="1.9.4",
                    build_version="1",
                    download_url="https://example.com/Khuu.ipa",
                    icon_url="http://insecure.example.com/icon.png",
                )

    def test_cli_main_succeeds_and_fails_cleanly_on_bad_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ipa = tmp_path / "Khuu.ipa"
            _create_dummy_ipa(ipa)
            output = tmp_path / "out" / "source.json"

            # Valid CLI invocation
            rc = main(
                [
                    "--ipa",
                    str(ipa),
                    "--version",
                    "1.9.4",
                    "--build-version",
                    "77",
                    "--download-url",
                    "https://example.com/Khuu.ipa",
                    "--output",
                    str(output),
                ]
            )
            self.assertEqual(rc, 0)
            written = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(written["apps"][0]["versions"][0]["buildVersion"], "77")

            # Missing IPA -> returns 1
            rc_missing = main(
                [
                    "--ipa",
                    str(tmp_path / "missing.ipa"),
                    "--version",
                    "1.9.4",
                    "--build-version",
                    "78",
                    "--download-url",
                    "https://example.com/Khuu.ipa",
                    "--output",
                    str(output),
                ]
            )
            self.assertEqual(rc_missing, 1)

            # Corrupt explicit --existing JSON -> returns 1
            corrupt = tmp_path / "corrupt.json"
            corrupt.write_text("{not valid json", encoding="utf-8")
            rc_corrupt = main(
                [
                    "--ipa",
                    str(ipa),
                    "--version",
                    "1.9.4",
                    "--build-version",
                    "79",
                    "--download-url",
                    "https://example.com/Khuu.ipa",
                    "--existing",
                    str(corrupt),
                    "--output",
                    str(output),
                ]
            )
            self.assertEqual(rc_corrupt, 1)

            # Non-dict JSON in --existing -> returns 1
            list_json = tmp_path / "list.json"
            list_json.write_text("[]", encoding="utf-8")
            rc_list = main(
                [
                    "--ipa",
                    str(ipa),
                    "--version",
                    "1.9.4",
                    "--build-version",
                    "80",
                    "--download-url",
                    "https://example.com/Khuu.ipa",
                    "--existing",
                    str(list_json),
                    "--output",
                    str(output),
                ]
            )
            self.assertEqual(rc_list, 1)


if __name__ == "__main__":
    unittest.main()
