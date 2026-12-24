#!/usr/bin/env python3
"""Unit tests for scripts/ci/generate_source_json.py."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import plistlib
import tempfile
import unittest
import zipfile
from pathlib import Path

from generate_source_json import (
    BUNDLE_ID,
    DEFAULT_PRIVACY,
    MAX_VERSIONS,
    SOURCE_ID,
    build_source_document,
    compute_sha256_and_size,
    load_privacy_descriptions,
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

    def test_load_privacy_descriptions_custom_corrupt_non_dict_and_missing_plist(self) -> None:
        defaults_sorted = dict(sorted(DEFAULT_PRIVACY.items()))
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            custom = tmp_path / "custom.plist"
            custom.write_bytes(
                plistlib.dumps(
                    {
                        "NSMicrophoneUsageDescription": "  Custom mic copy  ",
                        "NSCameraUsageDescription": "   ",
                        "CFBundleName": "Khuu",
                        "UnrelatedKey": "ignored",
                    }
                )
            )
            loaded = load_privacy_descriptions(custom)
            self.assertEqual(
                loaded,
                {"NSMicrophoneUsageDescription": "Custom mic copy"},
            )

            corrupt = tmp_path / "corrupt.plist"
            corrupt.write_bytes(b"not a valid plist")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                fallback = load_privacy_descriptions(corrupt)
            self.assertEqual(fallback, defaults_sorted)
            self.assertIn("[WARN] Could not read privacy descriptions", stderr.getvalue())

            non_dict = tmp_path / "array.plist"
            non_dict.write_bytes(plistlib.dumps(["not", "a", "dict"]))
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                non_dict_result = load_privacy_descriptions(non_dict)
            self.assertEqual(non_dict_result, defaults_sorted)
            self.assertEqual(stderr.getvalue(), "")

            missing_result = load_privacy_descriptions(tmp_path / "missing.plist")
            self.assertEqual(missing_result, defaults_sorted)

    def test_build_source_document_handles_existing_non_object_and_missing_shapes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "Khuu.ipa"
            _create_dummy_ipa(ipa)

            for invalid_existing in ([], ["x"], "string"):
                with self.assertRaises(ValueError):
                    build_source_document(
                        ipa_path=ipa,
                        version="1.9.4",
                        build_version="1",
                        download_url="https://example.com/Khuu.ipa",
                        existing=invalid_existing,  # type: ignore[arg-type]
                    )

            missing_lists = build_source_document(
                ipa_path=ipa,
                version="1.9.4",
                build_version="1",
                download_url="https://example.com/Khuu.ipa",
                existing={"apps": "not-a-list", "news": "not-a-list"},
            )
            self.assertEqual(len(missing_lists["apps"][0]["versions"]), 1)
            self.assertEqual(missing_lists["news"], [])

            stripped = build_source_document(
                ipa_path=ipa,
                version="1.9.4",
                build_version="2",
                download_url="https://example.com/Khuu.ipa",
                existing={
                    "apps": [
                        "not-an-app",
                        {"bundleIdentifier": "other.bundle", "versions": []},
                        {
                            "bundleIdentifier": BUNDLE_ID,
                            "versions": "not-a-list",
                        },
                    ],
                    "news": ["news-1", {"identifier": "news-2"}],
                },
            )
            versions = stripped["apps"][0]["versions"]
            self.assertEqual([entry["buildVersion"] for entry in versions], ["2"])
            self.assertEqual(
                stripped["news"], ["news-1", {"identifier": "news-2"}]
            )

            filtered = build_source_document(
                ipa_path=ipa,
                version="1.9.4",
                build_version="3",
                download_url="https://example.com/Khuu.ipa",
                existing={
                    "apps": [
                        {
                            "bundleIdentifier": BUNDLE_ID,
                            "versions": [
                                "bad-entry",
                                {"version": "1.9.4", "buildVersion": "3"},
                                {"version": "1.9.4", "buildVersion": "2"},
                                None,
                            ],
                        }
                    ]
                },
            )
            filtered_versions = filtered["apps"][0]["versions"]
            self.assertEqual(
                [entry["buildVersion"] for entry in filtered_versions],
                ["3", "2"],
            )
            self.assertEqual(filtered["news"], [])

    def test_cli_explicit_missing_existing_is_ignored_and_corrupt_output_recovers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ipa = tmp_path / "Khuu.ipa"
            _create_dummy_ipa(ipa)
            output = tmp_path / "out" / "source.json"
            common = [
                "--ipa",
                str(ipa),
                "--version",
                "1.9.4",
                "--build-version",
                "9",
                "--download-url",
                "https://example.com/Khuu.ipa",
                "--output",
                str(output),
            ]

            rc_missing_existing = main(
                common + ["--existing", str(tmp_path / "missing.json")]
            )
            self.assertEqual(rc_missing_existing, 0)
            written = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(len(written["apps"][0]["versions"]), 1)

            # Corrupt implicit output file: warn and overwrite cleanly.
            output.write_text("{corrupt", encoding="utf-8")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                rc_corrupt_output = main(common)
            self.assertEqual(rc_corrupt_output, 0)
            self.assertIn("Corrupt JSON in existing source file", stderr.getvalue())
            recovered = json.loads(output.read_text(encoding="utf-8"))
            self.assertIsInstance(recovered, dict)
            self.assertEqual(len(recovered["apps"][0]["versions"]), 1)

            # Non-object implicit output file: warn and overwrite cleanly.
            output.write_text("[]", encoding="utf-8")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                rc_list_output = main(common + ["--build-version", "10"])
            self.assertEqual(rc_list_output, 0)
            self.assertIn(
                "must contain a JSON object", stderr.getvalue()
            )
            recovered_list = json.loads(output.read_text(encoding="utf-8"))
            self.assertIsInstance(recovered_list, dict)

    def test_cli_rejects_invalid_version_and_build_version_formats(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ipa = tmp_path / "Khuu.ipa"
            _create_dummy_ipa(ipa)
            output = tmp_path / "out" / "source.json"

            for bad_version in ["", "abc", "1.2.3.4", "1..2", "v1.2.3", "1.2.x"]:
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    rc = main(
                        [
                            "--ipa",
                            str(ipa),
                            "--version",
                            bad_version,
                            "--build-version",
                            "1",
                            "--download-url",
                            "https://example.com/Khuu.ipa",
                            "--output",
                            str(output),
                        ]
                    )
                self.assertEqual(rc, 1, bad_version)
                self.assertIn("Invalid --version", stderr.getvalue())
                self.assertFalse(output.exists())

            for bad_build in ["", "abc", "0", "-1", "1.5", " 1"]:
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    rc = main(
                        [
                            "--ipa",
                            str(ipa),
                            "--version",
                            "1.9.4",
                            "--build-version",
                            bad_build,
                            "--download-url",
                            "https://example.com/Khuu.ipa",
                            "--output",
                            str(output),
                        ]
                    )
                self.assertEqual(rc, 1, bad_build)
                self.assertIn("Invalid --build-version", stderr.getvalue())
                self.assertFalse(output.exists())

    def test_compute_sha256_and_size_raises_file_not_found_and_invalid_zip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            missing = tmp_path / "missing.ipa"
            with self.assertRaises(FileNotFoundError) as raised:
                compute_sha256_and_size(missing)
            self.assertIn("IPA file not found", str(raised.exception))

            with self.assertRaises(FileNotFoundError):
                build_source_document(
                    ipa_path=missing,
                    version="1.9.4",
                    build_version="1",
                    download_url="https://example.com/Khuu.ipa",
                )

            not_zip = tmp_path / "not_zip.ipa"
            not_zip.write_bytes(b"not a zip")
            with self.assertRaises(ValueError) as invalid_zip:
                compute_sha256_and_size(not_zip)
            self.assertIn("not a valid ZIP archive", str(invalid_zip.exception))


if __name__ == "__main__":
    unittest.main()
