#!/usr/bin/env python3
"""Unit tests for scripts/ci/check_contracts.py."""

from __future__ import annotations

import shutil
import tempfile
import unittest
from pathlib import Path

from check_contracts import validate_repo

REPO_ROOT = Path(__file__).resolve().parents[2]


class CheckContractsTests(unittest.TestCase):
    def test_repo_contracts_pass(self) -> None:
        errors = validate_repo(REPO_ROOT)
        self.assertEqual(errors, [])

    def test_detects_missing_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            for rel in ("contracts", "ios", "server", "server.ts"):
                src = REPO_ROOT / rel
                dst = copy_root / rel
                if src.is_dir():
                    shutil.copytree(src, dst)
                else:
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
            (copy_root / "contracts" / "fixtures" / "v1" / "http_tts.json").unlink()
            errors = validate_repo(copy_root)
            self.assertTrue(any("http_tts.json" in err for err in errors))

    def test_detects_non_empty_entitlements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            for rel in ("contracts", "ios", "server", "server.ts"):
                src = REPO_ROOT / rel
                dst = copy_root / rel
                if src.is_dir():
                    shutil.copytree(src, dst)
                else:
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
            ent_file = copy_root / "ios" / "Khuu" / "App" / "Khuu.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict><key>aps-environment</key><string>production</string></dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(any("Khuu.entitlements" in err for err in errors))

    def test_detects_non_empty_widget_entitlements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            copy_root = Path(tmp) / "repo"
            for rel in ("contracts", "ios", "server", "server.ts"):
                src = REPO_ROOT / rel
                dst = copy_root / rel
                if src.is_dir():
                    shutil.copytree(src, dst)
                else:
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
            ent_file = copy_root / "ios" / "KhuuWidgets" / "KhuuWidgets.entitlements"
            ent_file.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<plist version="1.0"><dict><key>com.apple.security.application-groups</key><array><string>group.test</string></array></dict></plist>\n',
                encoding="utf-8",
            )
            errors = validate_repo(copy_root)
            self.assertTrue(any("KhuuWidgets.entitlements" in err for err in errors))


if __name__ == "__main__":
    unittest.main()
