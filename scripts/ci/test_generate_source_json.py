#!/usr/bin/env python3
"""Unit tests for scripts/ci/generate_source_json.py."""

from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path

from generate_source_json import (
    BUNDLE_ID,
    MAX_VERSIONS,
    SOURCE_ID,
    build_source_document,
)


class GenerateSourceJsonTests(unittest.TestCase):
    def test_generates_valid_altsource_v2_document(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "Khuu.ipa"
            payload = b"PK\x03\x04fake-khuu-ipa-payload"
            ipa.write_bytes(payload)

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
            v0 = app["versions"][0]
            self.assertEqual(v0["version"], "1.9.4")
            self.assertEqual(v0["buildVersion"], "12")
            self.assertEqual(v0["size"], len(payload))
            self.assertEqual(v0["sha256"], hashlib.sha256(payload).hexdigest())
            self.assertEqual(v0["minOSVersion"], "26.2")

    def test_merges_existing_dedups_and_caps_versions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "Khuu.ipa"
            ipa.write_bytes(b"zip-bytes")

            existing = {
                "apps": [
                    {
                        "bundleIdentifier": BUNDLE_ID,
                        "versions": [
                            {"version": "1.9.4", "buildVersion": str(i)}
                            for i in range(1, MAX_VERSIONS + 5)
                        ],
                    }
                ]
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


if __name__ == "__main__":
    unittest.main()
