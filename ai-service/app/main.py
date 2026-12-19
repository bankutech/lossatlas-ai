from __future__ import annotations

import hmac
import os
from functools import lru_cache

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

try:
    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
except ImportError:
    FastAPIInstrumentor = None

from app.config import settings
from app.db_conn import open_pg_connection
from app.embeddings import build_embedder

if settings.env in ("production", "prod") and len(settings.internal_token) < 16:
    raise RuntimeError("INTERNAL_SERVICE_TOKEN (>=16 chars) is required when LOSSATLAS_ENV=production.")

app = FastAPI(
    title="LossAtlas AI Internal Inference Service",
    version=settings.pipeline_version,
    docs_url=None if settings.env == "production" else "/docs",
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


@lru_cache(maxsize=1)
def _get_embedder():
    return build_embedder(settings.embedder_backend, settings.embed_model_name, settings.embed_dim)


def _check_internal_token(x_internal_token: str | None) -> None:
    expected = settings.internal_token
    if not expected:
        if settings.env == "production":
            raise HTTPException(status_code=401, detail="Internal authentication required.")
        return
    if not x_internal_token or not hmac.compare_digest(x_internal_token, expected):
        raise HTTPException(status_code=401, detail="Unauthorized internal service call.")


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
    emb = _get_embedder()
    return {
        "status": "ok",
        "env": settings.env,
        "pipeline_version": settings.pipeline_version,
        "parser_backend": settings.parser_backend,
        "extractor_backend": settings.extractor_backend,
        "embedder_model": emb.model_name,
        "embed_dim": emb.dim,
        "verifier_backend": settings.verifier_backend,
    }


@app.get("/internal/health/ready")
def ready():
    try:
        emb = _get_embedder()
        vec = emb.embed(["readiness"])[0]
        if len(vec) != settings.embed_dim:
            return JSONResponse(status_code=503, content={"status": "not_ready", "reason": "embed_dim_mismatch"})

        db_status = "skipped"
        check_db = settings.env in ("production", "prod") or os.getenv("LOSSATLAS_CHECK_DB_READY", "").lower() == "true"
        if check_db:
            pg_conn = open_pg_connection(settings.database_url, timeout=3.0)
            try:
                cur = pg_conn.cursor()
                cur.execute("SELECT 1")
                cur.fetchone()
                cur.close()
                db_status = "ok"
            finally:
                pg_conn.close()

        return {"status": "ready", "embedder_model": emb.model_name, "dim": len(vec), "database": db_status}
    except Exception:
        return JSONResponse(status_code=503, content={"status": "not_ready"})


@app.post("/internal/embed", response_model=EmbedResponse)
def embed(req: EmbedRequest, x_internal_token: str | None = Header(default=None)) -> EmbedResponse:
    _check_internal_token(x_internal_token)
    embedder = _get_embedder()
    vec = embedder.embed([req.text])[0]
    return EmbedResponse(embedding=vec, model=embedder.model_name, dim=len(vec))
