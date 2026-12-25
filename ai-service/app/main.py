from __future__ import annotations

import hmac
import os
import re
from contextlib import asynccontextmanager
from functools import lru_cache

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field, field_validator

try:
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
except ImportError:
    FastAPIInstrumentor = None

from app.config import is_placeholder_secret, settings
from app.conformal import build_verifier
from app.db_conn import open_pg_connection
from app.embeddings import build_embedder
from app.parsing import is_ocr_available, sanitize_pdf_active_content

if settings.env in ("production", "prod", "staging"):
    if len(settings.internal_token) < 16 or is_placeholder_secret(settings.internal_token):
        raise RuntimeError("INTERNAL_SERVICE_TOKEN (>=16 random non-placeholder chars) is required in production/staging.")


@lru_cache(maxsize=1)
def _get_embedder():
    return build_embedder(settings.embedder_backend, settings.embed_model_name, settings.embed_dim)


@lru_cache(maxsize=1)
def _get_verifier():
    return build_verifier(settings.verifier_backend, settings.nli_model_name)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        _get_embedder()
    except Exception:
        pass
    yield


app = FastAPI(
    title="LossAtlas AI Internal Inference Service",
    version=settings.pipeline_version,
    lifespan=lifespan,
    docs_url=None if settings.env in ("production", "prod") else "/docs",
    redoc_url=None,
)
if FastAPIInstrumentor is not None:
    FastAPIInstrumentor.instrument_app(app)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Cache-Control"] = "no-store"
    return response


def _check_internal_token(x_internal_token: str | None) -> None:
    expected = settings.internal_token
    if not expected:
        if settings.env in ("production", "prod", "staging"):
            raise HTTPException(status_code=401, detail="Internal authentication required.")
        return
    if not x_internal_token or not hmac.compare_digest(x_internal_token, expected):
        raise HTTPException(status_code=401, detail="Unauthorized internal service call.")


def _runtime_capabilities() -> dict:
    emb = _get_embedder()
    ver = _get_verifier()
    is_hash_fallback = emb.model_name.startswith("lexical-hash-fallback")
    is_heuristic_nli = ver.model_name.startswith("heuristic-")
    return {
        "embedder_model": emb.model_name,
        "embed_dim": emb.dim,
        "verifier_model": ver.model_name,
        "neural_ready": (not is_hash_fallback) and (not is_heuristic_nli),
        "degraded_fallback": is_hash_fallback or is_heuristic_nli,
        "ocr_available": is_ocr_available(),
    }


class EmbedRequest(BaseModel):
    text: str = Field(min_length=1, max_length=10000)

    @field_validator("text")
    @classmethod
    def _reject_blank(cls, v: str) -> str:
        stripped = v.strip()
        if not stripped:
            raise ValueError("text must contain non-whitespace characters.")
        return stripped


class EmbedResponse(BaseModel):
    embedding: list[float]
    model: str
    dim: int


@app.get("/internal/health")
def health() -> dict:
    caps = _runtime_capabilities()
    return {
        "status": "ok",
        "env": settings.env,
        "pipeline_version": settings.pipeline_version,
        "parser_backend": settings.parser_backend,
        "extractor_backend": settings.extractor_backend,
        "verifier_backend": settings.verifier_backend,
        "redact_pii": settings.redact_pii,
        **caps,
    }


_VEC_DIM_RE = re.compile(r"vector\((\d+)\)", re.IGNORECASE)


@app.get("/internal/health/ready")
def ready():
    try:
        emb = _get_embedder()
        caps = _runtime_capabilities()
        vec = emb.embed(["readiness"])[0]
        if len(vec) != settings.embed_dim:
            return JSONResponse(status_code=503, content={"status": "not_ready", "reason": "embed_dim_mismatch"})

        db_status = "skipped"
        db_vec_dim: int | None = None
        check_db = settings.env in ("production", "prod", "staging") or os.getenv("LOSSATLAS_CHECK_DB_READY", "").lower() == "true"
        if check_db:
            pg_conn = open_pg_connection(settings.database_url, timeout=3.0)
            try:
                cur = pg_conn.cursor()
                cur.execute("SELECT 1")
                cur.fetchone()
                try:
                    cur.execute(
                        """
                        SELECT format_type(a.atttypid, a.atttypmod)
                        FROM pg_attribute a
                        WHERE a.attrelid = 'incidents'::regclass
                          AND a.attname = 'summary_embedding'
                        """
                    )
                    dim_row = cur.fetchone()
                    if dim_row and dim_row[0]:
                        m = _VEC_DIM_RE.search(str(dim_row[0]))
                        if m:
                            db_vec_dim = int(m.group(1))
                except Exception:
                    db_vec_dim = None
                cur.close()
                db_status = "ok"
            finally:
                pg_conn.close()

        if db_vec_dim is not None and db_vec_dim != settings.embed_dim:
            return JSONResponse(
                status_code=503,
                content={
                    "status": "not_ready",
                    "reason": "embed_dim_db_mismatch",
                    "configured_dim": settings.embed_dim,
                    "database_vector_dim": db_vec_dim,
                },
            )

        return {
            "status": "ready",
            "dim": len(vec),
            "database": db_status,
            "parser_backend": settings.parser_backend,
            "extractor_backend": settings.extractor_backend,
            "verifier_backend": settings.verifier_backend,
            **caps,
        }
    except Exception:
        return JSONResponse(status_code=503, content={"status": "not_ready"})


@app.post("/internal/embed", response_model=EmbedResponse)
def embed(req: EmbedRequest, x_internal_token: str | None = Header(default=None)) -> EmbedResponse:
    _check_internal_token(x_internal_token)
    embedder = _get_embedder()
    vec = embedder.embed([req.text])[0]
    return EmbedResponse(embedding=vec, model=embedder.model_name, dim=len(vec))


@app.post("/internal/sanitize-pdf")
async def sanitize_pdf(request: Request, x_internal_token: str | None = Header(default=None)) -> Response:
    _check_internal_token(x_internal_token)
    raw = await request.body()
    if not raw or not raw.startswith(b"%PDF-"):
        raise HTTPException(status_code=400, detail="Valid PDF byte payload required.")
    if len(raw) > settings.max_pdf_bytes:
        raise HTTPException(status_code=413, detail="PDF payload exceeds configured max upload limit.")
    try:
        clean_bytes, stripped = sanitize_pdf_active_content(raw)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Unable to parse PDF payload: {type(exc).__name__}") from exc
    return Response(
        content=clean_bytes,
        media_type="application/pdf",
        headers={"X-Sanitized-Actions": str(stripped)},
    )
