# LossAtlas AI

**Evidence-Grounded Industrial Incident Intelligence & Engineering Knowledge Graph**

[![CI](https://github.com/bankutech/lossatlas-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/bankutech/lossatlas-ai/actions/workflows/ci.yml)
![.NET 10](https://img.shields.io/badge/.NET-10.0_LTS-512BD4?logo=dotnet&logoColor=white)
![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111)
![PostgreSQL + pgvector](https://img.shields.io/badge/PostgreSQL-16%2B_%7C_pgvector-4169E1?logo=postgresql&logoColor=white)
![Runtime](https://img.shields.io/badge/Runtime-100%25_Native_%7C_Zero_Docker-0F766E)

LossAtlas AI transforms unstructured industrial incident investigation PDFs into a structured, citation-anchored knowledge graph for loss-prevention and process-safety analysis—helping engineers discover recurring causal patterns, cross-report contradictions, and evidence-linked preventive checklists while enforcing strict human-in-the-loop (HITL) verification.

> [!NOTE]
> **Independent Engineering Prototype (Zero Docker):** LossAtlas AI is an independent portfolio platform. It is not affiliated with FM (Factory Mutual) and uses **no** confidential loss data or copyrighted FM Property Loss Prevention Data Sheets. All bundled fixtures under `samples/generated/` are explicitly labeled synthetic PDFs created for reproducible local testing, and the opt-in corpus downloader allows only U.S. public-domain federal agency hosts (`csb.gov`, `ntsb.gov`).

---

## Core Engineering & Epistemic Safety Principles

AI-extracted claims are treated strictly as **unverified proposals** until an authorized human reviewer approves them against verbatim source evidence:

| Guarantee | Mechanism & Enforcement | Implementation |
| :--- | :--- | :--- |
| **No Autonomous `VERIFIED` Writes** | Worker persistence asserts `status != 'VERIFIED'`, domain workflow checks reviewer role/rationale, and PostgreSQL `BEFORE INSERT` trigger `trg_guard_ai_claim_insert` blocks any non-human `VERIFIED` insert. | [`ai-service/app/db.py`](ai-service/app/db.py), [`EpistemicWorkflow.cs`](backend/src/LossAtlas.Domain/EpistemicWorkflow.cs), [`003_production_guardrails.sql`](db/migrations/003_production_guardrails.sql) |
| **Hard Deterministic Span Grounding** | Unanchored extractions are dropped prior to database write; every persisted claim stores `document_version_id`, `block_id`, `page_no`, `char_start..char_end`, `quote_verbatim`, and PDF bounding boxes (`bbox_json`). | [`ai-service/app/alignment.py`](ai-service/app/alignment.py), [`PdfEvidenceViewer.tsx`](web/src/components/PdfEvidenceViewer.tsx) |
| **Split-Conformal Uncertainty Gate** | Claims are routed by calibrated nonconformity score (`tau_low`, `tau_high`) into `AI_PROPOSED_HIGH`, `NEEDS_REVIEW`, or `ABSTAINED` bands for prioritized human triage. | [`ai-service/app/conformal.py`](ai-service/app/conformal.py) |
| **Contradiction Preservation** | Conflicting assertions across revisions or documents are never overwritten in place; reified claims stay linked via `contradictions` (`NUMERIC_MISMATCH`, `CAUSAL_DISAGREEMENT`, `POLARITY_REVERSAL`, `SUPERSEDED_REVISION`, `NLI_CONTRADICTION`). | [`ai-service/app/contradictions.py`](ai-service/app/contradictions.py) |
| **3-Channel Hybrid Retrieval + Motif Explanation** | Fuses PostgreSQL `tsvector` FTS, `pgvector` HNSW cosine similarity (`vector(384)`), and confidence-weighted causal-motif Jaccard similarity via Reciprocal Rank Fusion (`RRF`), surfacing shared failed barriers and cited motifs. | [`SearchEndpoints.cs`](backend/src/LossAtlas.Api/Endpoints/SearchEndpoints.cs), [`HybridRanker.cs`](backend/src/LossAtlas.Domain/HybridRanker.cs) |
| **Tamper-Evident Audit Trail** | PostgreSQL trigger `trg_audit_immutable` rejects all `UPDATE` and `DELETE` operations on `audit_log`; includes hashed client IPs and W3C `traceId` correlation. | [`001_init_schema.sql`](db/migrations/001_init_schema.sql), [`Services.cs`](backend/src/LossAtlas.Api/Infrastructure/Services.cs) |

---

## System Architecture

LossAtlas AI uses a **modular monolith + single-queue database architecture** designed to run natively on Windows (x64/ARM64) and Linux without container orchestration, Redis, or Neo4j.

```mermaid
flowchart TB
    subgraph UI["Frontend (React 19 + TypeScript + Vite)"]
        WebApp["Lazy-Loaded SPA + SVG Causal Subgraph + PDF.js LRU Cache"]
    end

    subgraph API["ASP.NET Core 10 Modular API (LossAtlas.Api + LossAtlas.Domain)"]
        Auth["AuthEndpoints (JWT + Entra ID + Lockout)"]
        Docs["DocumentEndpoints (Streaming Upload + Dedup + Retry)"]
        Search["SearchEndpoints (3-Channel Hybrid RRF)"]
        Review["ReviewAndInsightEndpoints (HITL ETag + Checklists)"]
        Admin["AdminEndpoints (RBAC + User Admin)"]
    end

    subgraph DB["PostgreSQL 16/17 + pgvector"]
        Tables["Relational Provenance, Blocks, Graph Edges & Contradictions"]
        Indexes["HNSW Vector Index + GIN FTS / Trigram Indexes"]
        Queue["ingestion_jobs (FOR UPDATE SKIP LOCKED)"]
        Triggers["trg_guard_ai_claim_insert + trg_audit_immutable"]
    end

    subgraph AI["Python 3.12 AI Service & Background Worker (pg8000)"]
        FastAPI["FastAPI Internal Service (/internal/embed, /internal/health/ready)"]
        Worker["Worker Loop + Fenced Heartbeat + Lease Reaper"]
        Pipeline["PyMuPDF/Docling -> Rule/LLM Extractor -> Span Aligner -> Conformal Gate -> Embedder"]
    end

    WebApp -->|"HTTP /api/v1 (JWT Bearer, If-Match ETag)"| API
    API -->|"Npgsql + Response Compression + OpenTelemetry"| DB
    Search -->|"POST /internal/embed (X-Internal-Token)"| FastAPI
    Worker -->|"SKIP LOCKED Claim + Batch Upserts"| DB
    Worker --> Pipeline
```

### Background Job Retry & Lease-Fencing Lifecycle

```mermaid
flowchart LR
    Q["QUEUED (attempt = 0)"] -->|claim_next_job SKIP LOCKED| R["RUNNING (attempt += 1, lease_expires_at)"]
    R -->|persist_pipeline_output fenced| S["SUCCEEDED (claims: AI_PROPOSED_HIGH / NEEDS_REVIEW / ABSTAINED)"]
    R -->|"transient failure (attempt < max)"| FR["FAILED_RETRYABLE (exponential backoff next_run_at)"]
    FR -->|"next_run_at <= now()"| R
    R -->|"permanent error OR attempt >= max"| FP["FAILED_PERMANENT + INGESTION_FAILED_PERMANENT audit"]
    R -->|"lease_expires_at < now() & attempt >= max"| FP
    R -->|"lease_expires_at < now() & attempt < max"| R
    FR -->|"POST /api/v1/jobs/{jobId}/retry"| Q
    FP -->|"POST /api/v1/jobs/{jobId}/retry"| Q
    S -->|"HITL POST /api/v1/claims/{id}/decision"| V["VERIFIED / REJECTED (audit_log)"]
```

---

## REST API & Security Controls

All endpoints are served under `/api/v1` (except `/health/live` and `/health/ready`) with `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` on `/api/*`, and strict `Content-Security-Policy`:

| Domain | Endpoints | Auth / Concurrency / Guardrails |
| :--- | :--- | :--- |
| **Auth** | `POST /auth/login`, `POST /auth/logout-all`, `GET /auth/me` | Fixed-window rate limit (`20/min`), timing-equalized failure response, 5-attempt lockout (`HTTP 423`), immediate revocation via `token_version`, optional Microsoft Entra ID (`Local \| EntraId \| Hybrid`). |
| **Documents & Jobs** | `POST /documents`, `GET /documents`, `GET /documents/{id}`, `GET /documents/{id}/versions/{versionId}/file`, `POST /documents/{id}/versions/{versionId}/reprocess`, `DELETE /documents/{id}`, `GET /jobs/{jobId}`, `POST /jobs/{jobId}/retry` | `Idempotency-Key` replay safety, disk-spilled bounded streaming (`50 MB` default), `%PDF-` magic-byte & filename sanitization, SHA-256 duplicate `409` rejection, admin-only soft delete, retry counter reset. |
| **Incidents & Graph** | `GET /incidents`, `GET /incidents/{id}`, `GET /incidents/{id}/graph` | Cursor pagination, optional `includeAbstained` filter, bounded causal subgraph (`<= 100` nodes) separating `VERIFIED` edges from AI proposals. |
| **Hybrid Search** | `POST /search/similar` | Supports `LEXICAL_ONLY`, `DENSE_ONLY`, `CLASSIC_RRF`, and `HYBRID_CAUSAL_RRF`, `excludeSameNaics` cross-sector analogue filter, and verbatim citation pairs for shared motifs. |
| **HITL Review, Conflicts & Checklists** | `GET /reviews/queue`, `POST /claims/{id}/decision`, `GET /claims/{id}/provenance`, `GET /insights/patterns`, `GET /contradictions`, `POST /contradictions/{id}/resolve`, `POST /checklists`, `GET /checklists`, `GET /checklists/{id}`, `POST /checklists/{id}/approve` | `If-Match` / `ETag` optimistic concurrency (`428` missing, `412` mismatch), minimum 5-character rationale, Four-Eyes review check, batched checklist creation (`ANY` + `unnest`), and unverified-claim approval guard. |
| **Admin & Audit** | `GET /audit`, `GET /admin/users`, `POST /admin/users`, `PATCH /admin/users/{id}` | Role-restricted (`ADMIN`), self-lockout and last-admin protection (`HTTP 409`), admin account unlock, automatic `token_version` bump on role/active status changes. |
| **Health Probes** | `GET /health/live`, `GET /health/ready` | Database `SELECT 1` readiness probe without leaking exception details. |

---

## Repository Structure

```text
├── ai-service/
│   ├── app/                     FastAPI service, SKIP LOCKED worker, PDF parsing, alignment, conformal gate,
│   │                            canonicalization, contradiction detection, embeddings, Pg8000 persistence
│   ├── eval/                    Offline synthetic evaluation harness (run_eval.py) & public corpus downloader
│   ├── tests/                   Unit, pipeline, storage & live PostgreSQL concurrency/retry regression tests
│   ├── requirements.txt         Zero-Docker CPU-safe runtime dependencies
│   ├── requirements-dev.txt     Test & pip-audit dependencies
│   └── requirements-ml-gpu.txt  Optional Linux/CUDA dependencies (Docling, BGE-M3, DeBERTa-v3)
├── backend/
│   ├── src/LossAtlas.Api/       Modular Minimal API endpoints, DI services, contracts & OpenTelemetry setup
│   ├── src/LossAtlas.Domain/    Connection string normalizer, epistemic workflow, PDF validator, HybridRanker
│   └── tests/LossAtlas.Tests/   xUnit domain, RBAC, security header, upload & cloud storage tests
├── db/migrations/               Forward-only PostgreSQL + pgvector migrations (001–005)
├── infra/main.bicep             Azure App Service (DOTNETCORE|10.0 + PYTHON|3.12), Postgres Flexible, Blob, Key Vault
├── samples/                     Synthetic incident PDF generator + 5 test fixtures (versioned & prompt-injection)
├── scripts/                     Native Windows lifecycle helpers (dev-start.ps1, dev-stop.ps1, publish-native.ps1)
├── web/src/                     React 19 + TypeScript SPA, lazy route chunks, PDF.js bounding-box viewer & Vitest
├── .github/workflows/ci.yml     GitHub Actions (gitleaks, .NET 10, Python 3.12, Node 22, single-host package)
└── .env.example                 Environment configuration template
```

---

## Quick Start (100% Native — Zero Docker)

### Prerequisites

- **PostgreSQL 16+ (or 17) with `pgvector`** (local native/WSL2 cluster, Neon, Supabase, or Azure PostgreSQL Flexible Server)
- **.NET 10 SDK**
- **Python 3.12**
- **Node.js 22+**

### Setup & Launch

1. **Create `.env` from template and set `DATABASE_URL`:**
   ```powershell
   Copy-Item .env.example .env
   ```
   Ensure the target PostgreSQL database supports the `vector`, `pgcrypto`, and `pg_trgm` extensions (migrations `001`–`005` run automatically on API startup).

2. **Install Node & Python dependencies (one-time):**
   ```powershell
   cd web
   npm ci
   cd ..

   py -3.12 -m venv ai-service/.venv
   ai-service/.venv/Scripts/python.exe -m pip install -r ai-service/requirements-dev.txt
   ```

3. **Start the entire native stack (`ai-service` `:8000`, `app.worker`, `.NET API` `:8080`, `Vite UI` `:5173`):**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\dev-start.ps1
   ```
   Open `http://127.0.0.1:5173`. When `ASPNETCORE_ENVIRONMENT=Development` and `SEED_DEMO_USERS=true`, development accounts are provisioned using `SEED_DEMO_PASSWORD` from `.env`:
   - `viewer@lossatlas.local` (`VIEWER`)
   - `engineer@lossatlas.local` (`ENGINEER`)
   - `reviewer@lossatlas.local` (`REVIEWER`)
   - `admin@lossatlas.local` (`ADMIN`)

4. **Stop all background processes cleanly:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\dev-stop.ps1
   ```

---

## Environment Configuration

Key settings defined in [`.env.example`](.env.example):

| Variable Group | Variables | Purpose |
| :--- | :--- | :--- |
| **Database & Ports** | `DATABASE_URL`, `API_PORT`, `AI_PORT`, `WEB_PORT` | Shared PostgreSQL + `pgvector` URI normalized for both `Npgsql` and `pg8000`, plus local service ports. |
| **Auth & Secrets** | `JWT_SIGNING_KEY`, `INTERNAL_SERVICE_TOKEN`, `IP_HASH_SALT`, `Auth__Mode`, `Auth__EntraId__*` | Local HMAC-SHA256 JWT / Microsoft Entra ID configuration, internal API↔AI token, and anonymized audit IP salt. |
| **Governance & Limits** | `FOUR_EYES_REVIEW_ENABLED`, `MAX_UPLOAD_BYTES`, `MAX_PDF_PAGES`, `SEED_DEMO_USERS`, `SEED_DEMO_PASSWORD` | Review segregation of duties, bounded upload size (`50 MB`) and page cap (`250`), and dev-only user seeding. |
| **AI Backends** | `LOSSATLAS_PARSER`, `LOSSATLAS_EXTRACTOR`, `LOSSATLAS_EMBEDDER`, `LOSSATLAS_EMBED_MODEL`, `LOSSATLAS_EMBED_DIM`, `LOSSATLAS_VERIFIER`, `LLM_*` | Switch seamlessly between local CPU-safe fallbacks (`pymupdf`, `rule_schema`, `lexical_hash`, `heuristic`) and optional `docling`, local Ollama/vLLM OpenAI-compatible endpoints, `BAAI/bge-small-en-v1.5` (`384d`), or `DeBERTa-v3`. |
| **Storage & Telemetry** | `STORAGE_PROVIDER`, `LOCAL_STORAGE_PATH`, `AZURE_BLOB_*`, `AZURE_STORAGE_ACCOUNT_URL`, `OTEL_EXPORTER_OTLP_ENDPOINT` | Local content-addressed storage or Azure Blob Storage via connection string / `DefaultAzureCredential`, plus OTLP tracing. |

---

## Testing, Regression Suite & CI

| Layer | Command | Coverage |
| :--- | :--- | :--- |
| **.NET API & Domain** | `dotnet test backend/LossAtlas.slnx -c Release` | RBAC, security headers, upload validation, Four-Eyes epistemic workflow, hybrid ranking, cloud storage & auth config checks (`42` xUnit tests). |
| **Python AI & Worker** | `ai-service/.venv/Scripts/pytest.exe ai-service/tests -v` | FastAPI internal auth/health, alignment gate, conformal quantiles, unit-normalized contradiction detection, SimHash, storage traversal, worker retry fencing (`25` offline tests + `10` live PostgreSQL concurrency/lease/restart regression tests when `LOSSATLAS_RUN_PG_TESTS=1`). |
| **Frontend UI** | `cd web && npm test && npm run build` | Epistemic UI badges, keyboard graph accessibility, RBAC alerts, `tsc --noEmit` strict typecheck, and code-split Vite bundle build (`8` Vitest tests). |
| **Synthetic Smoke Eval** | `cd ai-service && .venv/Scripts/python.exe -m eval.run_eval` | Deterministic smoke-test diagnostics across the 5 synthetic PDFs in `samples/generated/` (**not** a benchmark over real CSB/NTSB ground-truth corpora). |
| **CI Pipeline** | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Runs `gitleaks` secret scanning, `.NET` restore/CVE/build/test, `pip-audit` + `pytest` + smoke eval, `npm audit` + Vitest + Vite build, and single-host `dist-native` packaging. |

### Opt-In Public-Domain Corpus Download

To evaluate on public-domain U.S. agency investigation PDFs without bundling third-party reports in Git, add verified URLs to a manifest following [`csb_manifest.example.json`](ai-service/eval/fixtures/csb_manifest.example.json):

```powershell
ai-service/.venv/Scripts/python.exe ai-service/eval/download_public_corpus.py --manifest path/to/manifest.json --out data/public_pdfs
```

---

## Native Azure Deployment & Operations

- **Single-Host Release Bundle:** Run `powershell -ExecutionPolicy Bypass -File .\scripts\publish-native.ps1` to build `web/dist` into `dist-native/api/wwwroot`, stage `db/migrations/*.sql`, and assemble `dist-native/ai-service`.
- **Infrastructure Provisioning:** [`infra/main.bicep`](infra/main.bicep) deploys an Azure App Service Plan (`B1` Linux) running ASP.NET Core `10.0` + Python `3.12` via code/zip deploy, Azure Database for PostgreSQL Flexible Server (`Standard_B1ms` with `pgvector`), Private Blob Storage (`allowBlobPublicAccess: false`, TLS 1.2+), RBAC-enabled Azure Key Vault, and a configurable monthly spend budget alert.
- **Production Hardening Checklist:**
  - Enforce `ASPNETCORE_ENVIRONMENT=Production`, `LOSSATLAS_ENV=production`, and `SEED_DEMO_USERS=false`.
  - Store strong random `JWT_SIGNING_KEY` (`>= 48` bytes), `INTERNAL_SERVICE_TOKEN` (`>= 32` chars), and `IP_HASH_SALT` in Key Vault; configure `sslmode=require` and least-privilege DB roles (`lossatlas_api_rw`, `lossatlas_worker_rw` documented in [`003_production_guardrails.sql`](db/migrations/003_production_guardrails.sql)).
  - Verify `trg_audit_immutable` and `trg_guard_ai_claim_insert` after database restores; triage terminal jobs via `ingestion_jobs WHERE status = 'FAILED_PERMANENT'` and requeue cleanly with `POST /api/v1/jobs/{jobId}/retry`.
