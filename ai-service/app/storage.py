from __future__ import annotations

import os
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from app.config import settings
from app.schemas import PermanentIngestionError


def resolve_local_blob_path(blob_key: str) -> Path:
    root = Path(settings.local_storage_path).resolve()
    if ".." in blob_key or blob_key.startswith(("/", "\\")):
        raise PermanentIngestionError("INVALID_BLOB_KEY: Path traversal rejected.")
    target = (root / blob_key).resolve()
    if not target.is_relative_to(root):
        raise PermanentIngestionError("INVALID_BLOB_KEY: Escaped storage root.")
    return target


@contextmanager
def open_pdf_for_processing(blob_key: str) -> Iterator[Path]:
    provider = os.getenv("STORAGE_PROVIDER", "local").lower()
    if provider == "local":
        path = resolve_local_blob_path(blob_key)
        if not path.is_file():
            raise PermanentIngestionError(f"BLOB_NOT_FOUND: Missing file {blob_key}")
        if path.stat().st_size > settings.max_pdf_bytes:
            raise PermanentIngestionError(f"FILE_TOO_LARGE: Exceeds {settings.max_pdf_bytes} byte limit.")
        yield path
        return

    if provider == "azure_blob":
        try:
            from azure.identity import DefaultAzureCredential
            from azure.storage.blob import BlobServiceClient
        except ImportError as exc:
            raise RuntimeError("STORAGE_PROVIDER=azure_blob requires azure-storage-blob and azure-identity packages.") from exc

        container_name = os.getenv("AZURE_BLOB_CONTAINER", "incident-pdfs")
        conn_str = os.getenv("AZURE_BLOB_CONNECTION_STRING", "").strip()
        account_url = os.getenv("AZURE_STORAGE_ACCOUNT_URL", "").strip()

        if conn_str:
            svc = BlobServiceClient.from_connection_string(conn_str)
        elif account_url:
            svc = BlobServiceClient(account_url=account_url, credential=DefaultAzureCredential())
        else:
            raise RuntimeError("AZURE_BLOB_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_URL is required for azure_blob.")

        blob_client = svc.get_blob_client(container=container_name, blob=blob_key)
        props = blob_client.get_blob_properties()
        if props.size > settings.max_pdf_bytes:
            raise PermanentIngestionError(f"FILE_TOO_LARGE: Exceeds {settings.max_pdf_bytes} byte limit.")

        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        try:
            with tmp_path.open("wb") as fh:
                blob_client.download_blob().readinto(fh)
            yield tmp_path
        finally:
            tmp_path.unlink(missing_ok=True)
        return

    raise PermanentIngestionError(f"UNSUPPORTED_STORAGE_PROVIDER: {provider}")
