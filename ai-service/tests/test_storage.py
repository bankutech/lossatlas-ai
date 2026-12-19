from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.config import settings
from app.storage import open_pdf_for_processing, resolve_local_blob_path


def test_local_storage_blocks_path_traversal():
    with pytest.raises(ValueError, match="INVALID_BLOB_KEY"):
        resolve_local_blob_path("../../etc/passwd")
    with pytest.raises(ValueError, match="INVALID_BLOB_KEY"):
        resolve_local_blob_path("/absolute/path.pdf")


def test_azure_blob_provider_requires_config_when_enabled(monkeypatch):
    monkeypatch.setenv("STORAGE_PROVIDER", "azure_blob")
    monkeypatch.delenv("AZURE_BLOB_CONNECTION_STRING", raising=False)
    monkeypatch.delenv("AZURE_STORAGE_ACCOUNT_URL", raising=False)
    try:
        with pytest.raises((RuntimeError, ImportError)):
            with open_pdf_for_processing("pdfs/aa/sample.pdf"):
                pass
    finally:
        monkeypatch.setenv("STORAGE_PROVIDER", "local")


def test_local_storage_opens_valid_sample_pdf():
    sample_dir = Path(__file__).resolve().parents[2] / "samples" / "generated"
    pdf = sample_dir / "synthetic_01_reactor_overpressure_prelim.pdf"
    if not pdf.exists():
        return
    prev = settings.local_storage_path
    object.__setattr__(settings, "local_storage_path", str(sample_dir))
    try:
        with open_pdf_for_processing("synthetic_01_reactor_overpressure_prelim.pdf") as resolved:
            assert resolved.is_file()
            assert resolved.read_bytes().startswith(b"%PDF-")
    finally:
        object.__setattr__(settings, "local_storage_path", prev)
        os.environ["STORAGE_PROVIDER"] = "local"
