#!/usr/bin/env python3
"""Generate or update an AltSource v2 / SideStore source.json for Khuu."""

from __future__ import annotations

import argparse
import hashlib
import json
import plistlib
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BUNDLE_ID = "ee.personal.khuu"
SOURCE_ID = "ee.personal.khuu.source"
DEFAULT_MIN_OS_VERSION = "26.2"
DEFAULT_ICON_URL = (
    "https://raw.githubusercontent.com/dotSML/thaitalk_ios/main/"
    "Khuu/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
)
MAX_VERSIONS = 20
DEFAULT_RELEASE_NOTES = "Automated unsigned iOS 26.2+ build for SideStore."
DEFAULT_DEVELOPER_NAME = "ThaiTalk Khuu Personal Build"

DEFAULT_PRIVACY: dict[str, str] = {
    "NSMicrophoneUsageDescription": (
        "Khuu captures live speech in English, Estonian, and Thai for real-time translation."
    ),
    "NSLocalNetworkUsageDescription": (
        "Khuu connects to your self-hosted translation server over local and private networks "
        "and discovers nearby Walkie rooms."
    ),
    "NSCameraUsageDescription": (
        "Khuu uses the camera to scan 2-Phone Walkie-Talkie room QR codes when pairing devices."
    ),
    "NSBluetoothAlwaysUsageDescription": (
        "Khuu uses Bluetooth headsets and earbuds for low-latency live translation and whispered dual-route audio."
    ),
    "NSSpeechRecognitionUsageDescription": (
        "Khuu uses on-device speech recognition for offline English and Thai fallback translation."
    ),
}


def load_privacy_descriptions(info_plist_path: Path | None = None) -> dict[str, str]:
    """Read NS*UsageDescription keys directly from Khuu/App/Info.plist, falling back to DEFAULT_PRIVACY."""
    candidate = info_plist_path or (Path(__file__).resolve().parents[2] / "Khuu" / "App" / "Info.plist")
    if candidate.is_file():
        try:
            plist = plistlib.loads(candidate.read_bytes())
            if isinstance(plist, dict):
                extracted = {
                    k: v.strip()
                    for k, v in plist.items()
                    if isinstance(k, str)
                    and k.startswith("NS")
                    and k.endswith("UsageDescription")
                    and isinstance(v, str)
                    and v.strip()
                }
                if extracted:
                    return dict(sorted(extracted.items()))
        except Exception as exc:  # noqa: BLE001
            print(f"[WARN] Could not read privacy descriptions from {candidate}: {exc}", file=sys.stderr)
    return dict(sorted(DEFAULT_PRIVACY.items()))


def _validate_https_url(url: str, label: str) -> None:
    if not isinstance(url, str) or not url.startswith("https://") or len(url) <= len("https://"):
        raise ValueError(f"{label} must be a valid https:// URL, got: {url!r}")


def compute_sha256_and_size(ipa_path: Path) -> tuple[str, int]:
    """Compute hex SHA-256 digest and exact byte size of a verified IPA ZIP archive."""
    if not ipa_path.is_file():
        raise FileNotFoundError(f"IPA file not found: {ipa_path}")
    if not zipfile.is_zipfile(ipa_path):
        raise ValueError(f"IPA file is not a valid ZIP archive: {ipa_path}")

    hasher = hashlib.sha256()
    total_bytes = 0
    with ipa_path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            hasher.update(chunk)
            total_bytes += len(chunk)
    return hasher.hexdigest(), total_bytes


def _extract_existing_versions_and_news(
    existing: dict[str, Any] | None,
    version: str,
    build_version: str,
) -> tuple[list[Any], list[dict[str, Any]]]:
    prior_versions: list[dict[str, Any]] = []
    preserved_news: list[Any] = []
    if existing:
        if isinstance(existing.get("news"), list):
            preserved_news = list(existing["news"])
        if isinstance(existing.get("apps"), list):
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
    return preserved_news, prior_versions


def _load_existing_source_document(
    existing_arg: Path | None,
    output_path: Path,
) -> tuple[dict[str, Any] | None, bool]:
    explicit_existing = existing_arg is not None
    existing_path = existing_arg or (output_path if output_path.is_file() else None)
    existing_doc: dict[str, Any] | None = None
    if existing_path and existing_path.is_file():
        try:
            parsed: Any = json.loads(existing_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            print(f"ERROR: Corrupt JSON in existing source file {existing_path}: {exc}", file=sys.stderr)
            if explicit_existing:
                return None, True
            parsed = None
        if parsed is not None:
            if not isinstance(parsed, dict):
                print(f"ERROR: Existing source file {existing_path} must contain a JSON object.", file=sys.stderr)
                if explicit_existing:
                    return None, True
            else:
                existing_doc = parsed
    return existing_doc, False


def build_source_document(
    *,
    ipa_path: Path,
    version: str,
    build_version: str,
    download_url: str,
    min_os_version: str = DEFAULT_MIN_OS_VERSION,
    release_notes: str = DEFAULT_RELEASE_NOTES,
    developer_name: str = DEFAULT_DEVELOPER_NAME,
    icon_url: str = DEFAULT_ICON_URL,
    existing: dict[str, Any] | None = None,
    release_date_iso: str | None = None,
    info_plist_path: Path | None = None,
) -> dict[str, Any]:
    """Build or update an AltSource v2 JSON document with the newest IPA at versions[0]."""
    _validate_https_url(download_url, "download_url")
    _validate_https_url(icon_url, "icon_url")
    if existing is not None and not isinstance(existing, dict):
        raise ValueError("existing source document must be a JSON object (dict)")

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

    preserved_news, prior_versions = _extract_existing_versions_and_news(
        existing, version, build_version
    )

    merged_versions = [new_version_entry, *prior_versions][:MAX_VERSIONS]
    privacy = load_privacy_descriptions(info_plist_path)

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
            "privacy": privacy,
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
        "news": preserved_news,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate SideStore AltSource v2 source.json for Khuu")
    parser.add_argument("--ipa", required=True, type=Path, help="Path to unsigned Khuu.ipa")
    parser.add_argument("--version", required=True, help="CFBundleShortVersionString (e.g. 1.9.4)")
    parser.add_argument("--build-version", required=True, help="CFBundleVersion (e.g. 42)")
    parser.add_argument("--download-url", required=True, help="Direct HTTPS URL to Khuu.ipa")
    parser.add_argument("--output", required=True, type=Path, help="Output path for source.json")
    parser.add_argument("--existing", type=Path, default=None, help="Optional existing source.json to merge")
    parser.add_argument("--info-plist", type=Path, default=None, help="Optional Info.plist path for privacy keys")
    parser.add_argument("--min-os-version", default=DEFAULT_MIN_OS_VERSION, help="Minimum iOS version (default 26.2)")
    parser.add_argument("--release-notes", default=DEFAULT_RELEASE_NOTES)
    parser.add_argument("--developer-name", default=DEFAULT_DEVELOPER_NAME)
    parser.add_argument("--icon-url", default=DEFAULT_ICON_URL, help="Direct HTTPS URL to 1024x1024 PNG app icon")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,2}", args.version):
        print(f"ERROR: Invalid --version '{args.version}' (expected 1-3 numeric components, e.g. 1.9.69).", file=sys.stderr)
        return 1
    if not re.fullmatch(r"[0-9]+", args.build_version) or int(args.build_version) <= 0:
        print(f"ERROR: Invalid --build-version '{args.build_version}' (expected a positive integer).", file=sys.stderr)
        return 1
    if not args.ipa.is_file():
        print(f"ERROR: IPA file not found: {args.ipa}", file=sys.stderr)
        return 1

    existing_doc, existing_failed = _load_existing_source_document(
        args.existing, args.output
    )
    if existing_failed:
        return 1

    try:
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
            info_plist_path=args.info_plist,
        )
    except (FileNotFoundError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote SideStore source.json -> {args.output} ({len(doc['apps'][0]['versions'])} version(s))")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
