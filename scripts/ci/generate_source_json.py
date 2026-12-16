#!/usr/bin/env python3
"""Generate or update an AltSource v2 / SideStore source.json for Khuu."""

from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BUNDLE_ID = "ee.personal.khuu"
SOURCE_ID = "ee.personal.khuu.source"
DEFAULT_MIN_OS_VERSION = "26.2"
DEFAULT_ICON_URL = (
    "https://raw.githubusercontent.com/dotSML/thaitalk/main/"
    "ios/Khuu/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
)
MAX_VERSIONS = 20

DEFAULT_PRIVACY: dict[str, str] = {
    "NSMicrophoneUsageDescription": (
        "Khuu captures live speech in English, Estonian, and Thai for real-time translation."
    ),
    "NSLocalNetworkUsageDescription": (
        "Khuu connects to your self-hosted translation server over local and private networks."
    ),
    "NSCameraUsageDescription": (
        "Khuu uses the camera to scan 2-Phone Walkie-Talkie room QR codes when pairing devices."
    ),
    "NSBluetoothAlwaysUsageDescription": (
        "Khuu uses Bluetooth headsets and earbuds for low-latency live translation and whispered dual-route audio."
    ),
}


def compute_sha256_and_size(ipa_path: Path) -> tuple[str, int]:
    """Compute hex SHA-256 digest and exact byte size of an IPA archive."""
    hasher = hashlib.sha256()
    total_bytes = 0
    with ipa_path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            hasher.update(chunk)
            total_bytes += len(chunk)
    return hasher.hexdigest(), total_bytes


def build_source_document(
    *,
    ipa_path: Path,
    version: str,
    build_version: str,
    download_url: str,
    min_os_version: str = DEFAULT_MIN_OS_VERSION,
    release_notes: str = "Automated unsigned iOS 26.2+ build for SideStore.",
    developer_name: str = "ThaiTalk Khuu Personal Build",
    icon_url: str = DEFAULT_ICON_URL,
    existing: dict[str, Any] | None = None,
    release_date_iso: str | None = None,
) -> dict[str, Any]:
    """Build or update an AltSource v2 JSON document with the newest IPA at versions[0]."""
    sha256_hex, size_bytes = compute_sha256_and_size(ipa_path)
    timestamp = release_date_iso or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    new_version_entry: dict[str, Any] = {
        "version": version,
        "buildVersion": str(build_version),
        "date": timestamp,
        "localizedDescription": release_notes,
        "downloadURL": download_url,
        "size": size_bytes,
        "sha256": sha256_hex,
        "minOSVersion": min_os_version,
    }

    prior_versions: list[dict[str, Any]] = []
    if existing and isinstance(existing.get("apps"), list):
        for app in existing["apps"]:
            if isinstance(app, dict) and app.get("bundleIdentifier") == BUNDLE_ID:
                existing_versions = app.get("versions", [])
                if isinstance(existing_versions, list):
                    prior_versions = [
                        v
                        for v in existing_versions
                        if isinstance(v, dict)
                        and not (
                            v.get("version") == version
                            and str(v.get("buildVersion", "")) == str(build_version)
                        )
                    ]
                break

    merged_versions = [new_version_entry, *prior_versions][:MAX_VERSIONS]

    app_entry: dict[str, Any] = {
        "name": "Khuu",
        "bundleIdentifier": BUNDLE_ID,
        "developerName": developer_name,
        "subtitle": "Live Thai / English / Estonian Translator",
        "localizedDescription": (
            "Native iOS Thai-English-Estonian real-time voice translator with Face-to-Face "
            "180-degree split view, multi-speaker Gathering Mode, 2-Phone Walkie-Talkie rooms, "
            "and hardware VPIO echo cancellation."
        ),
        "iconURL": icon_url,
        "tintColor": "#0D9488",
        "versions": merged_versions,
        "appPermissions": {
            "entitlements": [],
            "privacy": DEFAULT_PRIVACY,
        },
    }

    return {
        "name": "ThaiTalk Khuu Releases",
        "identifier": SOURCE_ID,
        "subtitle": "Personal SideStore Source for Khuu (iOS 26.2+)",
        "description": "Zero-Mac CI unsigned IPA feed for ThaiTalk Khuu live speech translator.",
        "iconURL": icon_url,
        "tintColor": "#0D9488",
        "apps": [app_entry],
        "news": [],
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate SideStore AltSource v2 source.json for Khuu")
    parser.add_argument("--ipa", required=True, type=Path, help="Path to unsigned Khuu.ipa")
    parser.add_argument("--version", required=True, help="CFBundleShortVersionString (e.g. 1.9.4)")
    parser.add_argument("--build-version", required=True, help="CFBundleVersion (e.g. 42)")
    parser.add_argument("--download-url", required=True, help="Direct HTTPS URL to Khuu.ipa")
    parser.add_argument("--output", required=True, type=Path, help="Output path for source.json")
    parser.add_argument("--existing", type=Path, default=None, help="Optional existing source.json to merge")
    parser.add_argument("--min-os-version", default=DEFAULT_MIN_OS_VERSION, help="Minimum iOS version (default 26.2)")
    parser.add_argument("--release-notes", default="Automated unsigned iOS 26.2+ build for SideStore.")
    parser.add_argument("--developer-name", default="ThaiTalk Khuu Personal Build")
    parser.add_argument("--icon-url", default=DEFAULT_ICON_URL, help="Direct HTTPS URL to 1024x1024 PNG app icon")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not args.ipa.is_file():
        raise FileNotFoundError(f"IPA file not found: {args.ipa}")

    existing_doc: dict[str, Any] | None = None
    existing_path = args.existing or (args.output if args.output.is_file() else None)
    if existing_path and existing_path.is_file():
        try:
            existing_doc = json.loads(existing_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            existing_doc = None

    doc = build_source_document(
        ipa_path=args.ipa,
        version=args.version,
        build_version=args.build_version,
        download_url=args.download_url,
        min_os_version=args.min_os_version,
        release_notes=args.release_notes,
        developer_name=args.developer_name,
        icon_url=args.icon_url,
        existing=existing_doc,
    )

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote SideStore source.json -> {args.output} ({len(doc['apps'][0]['versions'])} version(s))")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
