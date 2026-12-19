"""
Opt-in public-domain industrial incident report downloader.
Respects rate limits, logs SHA-256 checksums, and NEVER downloads copyrighted FM Data Sheets.

Usage:
    py -3.12 ai-service/eval/download_public_corpus.py --manifest ai-service/eval/fixtures/csb_manifest.json --out data/public_pdfs
"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx

ALLOWED_DOMAINS = {"www.csb.gov", "csb.gov", "www.ntsb.gov", "ntsb.gov"}


def download_manifest(manifest_path: Path, out_dir: Path, delay_seconds: float = 2.0) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    items = json.loads(manifest_path.read_text(encoding="utf-8"))
    results = []

    with httpx.Client(timeout=60.0, follow_redirects=True, headers={"User-Agent": "LossAtlasAI-ResearchDownloader/0.1"}) as client:
        for item in items:
            url = item["url"]
            host = (urlparse(url).hostname or "").lower()
            if host not in ALLOWED_DOMAINS:
                raise ValueError(f"Blocked non-allowlisted domain '{host}'. Only public-domain US agency hosts are permitted.")

            dest = out_dir / item["filename"]
            if dest.exists():
                sha = hashlib.sha256(dest.read_bytes()).hexdigest()
                print(f"[SKIP] {dest.name} exists (sha256={sha[:12]}...)")
                results.append({"id": item["id"], "filename": dest.name, "sha256": sha, "status": "cached"})
                continue

            print(f"[GET ] {url}")
            resp = client.get(url)
            resp.raise_for_status()
            if not resp.content.startswith(b"%PDF-"):
                raise ValueError(f"Downloaded content from {url} is not a valid PDF (%PDF- header missing).")

            dest.write_bytes(resp.content)
            sha = hashlib.sha256(resp.content).hexdigest()
            results.append({"id": item["id"], "filename": dest.name, "sha256": sha, "bytes": len(resp.content), "status": "downloaded"})
            time.sleep(delay_seconds)

    checksum_file = out_dir / "checksums.json"
    checksum_file.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"Saved checksum manifest to {checksum_file}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=Path("data/public_pdfs"))
    parser.add_argument("--delay", type=float, default=2.0)
    args = parser.parse_args()
    download_manifest(args.manifest, args.out, args.delay)
