from __future__ import annotations

import os
import secrets
import socket
from dataclasses import dataclass


def _default_worker_id() -> str:
    env_id = os.getenv("WORKER_ID", "").strip()
    if env_id:
        return env_id
    return f"worker-{socket.gethostname()}-{os.getpid()}-{secrets.token_hex(3)}"


@dataclass(frozen=True)
class Settings:
    env: str = os.getenv("LOSSATLAS_ENV", "development").lower()
    database_url: str = os.getenv("DATABASE_URL", "postgresql://lossatlas_admin:change_me_local_dev_only_2026@localhost:5432/lossatlas")
    internal_token: str = os.getenv("INTERNAL_SERVICE_TOKEN", "")
    local_storage_path: str = os.getenv("LOCAL_STORAGE_PATH", "./storage")
    parser_backend: str = os.getenv("LOSSATLAS_PARSER", "pymupdf").lower()
    extractor_backend: str = os.getenv("LOSSATLAS_EXTRACTOR", "rule_schema").lower()
    embedder_backend: str = os.getenv("LOSSATLAS_EMBEDDER", "auto").lower()
    embed_model_name: str = os.getenv("LOSSATLAS_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
    embed_dim: int = int(os.getenv("LOSSATLAS_EMBED_DIM", "384"))
    verifier_backend: str = os.getenv("LOSSATLAS_VERIFIER", "auto").lower()
    nli_model_name: str = os.getenv("LOSSATLAS_NLI_MODEL", "MoritzLaurer/DeBERTa-v3-small-mnli-fever-anli-ling-wanli")
    llm_base_url: str = os.getenv("LLM_BASE_URL", "").strip()
    llm_model: str = os.getenv("LLM_MODEL", "qwen2.5:7b-instruct-q4_K_M").strip()
    llm_api_key: str = os.getenv("LLM_API_KEY", "").strip()
    worker_id: str = _default_worker_id()
    max_pdf_bytes: int = int(os.getenv("MAX_UPLOAD_BYTES", "52428800"))
    max_pdf_pages: int = int(os.getenv("MAX_PDF_PAGES", "250"))
    lease_seconds: int = int(os.getenv("JOB_LEASE_SECONDS", "180"))
    poll_interval_seconds: float = float(os.getenv("JOB_POLL_INTERVAL_SECONDS", "2.0"))
    pipeline_version: str = os.getenv("PIPELINE_VERSION", "0.1.0-prod")


settings = Settings()
