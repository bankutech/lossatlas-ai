# LossAtlas AI

**Evidence-Grounded Industrial Incident Intelligence & Engineering Knowledge Graph**

[![CI](https://github.com/bankutech/lossatlas-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/bankutech/lossatlas-ai/actions/workflows/ci.yml)
![.NET 10 LTS](https://img.shields.io/badge/.NET-10.0_LTS-512BD4?logo=dotnet&logoColor=white)
![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111)
![PostgreSQL 16+ | pgvector](https://img.shields.io/badge/PostgreSQL-16%2B_%7C_pgvector-4169E1?logo=postgresql&logoColor=white)
![Zero Docker](https://img.shields.io/badge/Runtime-100%25_Native_%7C_Zero_Docker-0F766E)

LossAtlas AI converts unstructured industrial incident investigation PDFs into a citation-anchored engineering knowledge graph. Process-safety and loss-prevention teams can search cross-sector failure analogues, trace causal motifs across revisions, resolve quantitative or causal contradictions, and approve preventive checklists while keeping **human-in-the-loop (HITL)** verification strictly enforced at both application and database boundaries.

> [!NOTE]
> **Independent Open-Source Architecture (100% Native, Zero Docker):** LossAtlas AI is an independent engineering platform unrelated to FM (Factory Mutual) and uses **no** proprietary loss records or copyrighted datasheets. All sample documents under [`samples/generated/`](samples/generated/) are synthetic test PDFs generated locally by [`samples/generate_samples.py`](samples/generate_samples.py), and [`download_public_corpus.py`](ai-service/eval/download_public_corpus.py) restricts downloads to public U.S. agency hosts (`csb.gov`, `ntsb.gov`).

---

## Core Engineering & Epistemic Safety Guarantees

Every extracted finding is treated as an **unverified candidate** until an authorized human reviewer approves it against exact source evidence:

| Guarantee | Enforcement Mechanism | Primary Implementation |
| :--- | :--- | :--- |
| **No Autonomous `VERIFIED` Writes** | Worker persistence asserts `status != 'VERIFIED'`, domain state rules validate reviewer role/rationale, and PostgreSQL `BEFORE INSERT` trigger `trg_guard_ai_claim_insert` blocks any non-human `VERIFIED` claim insert. | [`ai-service/app/db.py`](ai-service/app/db.py), [`EpistemicWorkflow.cs`](backend/src/LossAtlas.Domain/EpistemicWorkflow.cs), [`003_production_guardrails.sql`](db/migrations/003_production_guardrails.sql) |
| **Deterministic Span Grounding** | Unanchored extractions are discarded before DB write; surviving claims retain `document_version_id`, `block_id`, `page_no`, `char_start..char_end`, `quote_verbatim`, and bounding boxes rendered cleanly in the dual-layer PDF viewer. | [`ai-service/app/alignment.py`](ai-service/app/alignment.py), [`PdfEvidenceViewer.tsx`](web/src/components/PdfEvidenceViewer.tsx) |
| **Split-Conformal Triage Gate** | Calibrated quantile thresholds (`tau_low`, `tau_high`) route claims into `AI_PROPOSED_HIGH`, `NEEDS_REVIEW`, or `ABSTAINED` bands for prioritized human inspection. | [`ai-service/app/conformal.py`](ai-service/app/conformal.py) |
| **Contradiction Preservation & Auto-Closure** | Conflicting quantitative or causal statements across revisions stay linked in `contradictions` after SI unit conversion and asset-tag alias clustering; rejecting or superseding a claim transactionally closes affected open conflicts (`AUTO_CLOSED_CLAIM_REJECTED`, `AUTO_CLOSED_SUPERSEDED`). | [`ai-service/app/contradictions.py`](ai-service/app/contradictions.py), [`ReviewAndInsightEndpoints.cs`](backend/src/LossAtlas.Api/Endpoints/ReviewAndInsightEndpoints.cs), [`006_production_hardening.sql`](db/migrations/006_production_hardening.sql) |
| **3-Channel Hybrid Search + Motif Explanation** | Combines PostgreSQL `tsvector` FTS, `pgvector` HNSW cosine similarity (`vector(384)`), and causal-motif Jaccard scoring via Reciprocal Rank Fusion (`RRF`), with date-range, agency, and cross-sector (`excludeSameNaics`) filters. | [`SearchEndpoints.cs`](backend/src/LossAtlas.Api/Endpoints/SearchEndpoints.cs), [`HybridRanker.cs`](backend/src/LossAtlas.Domain/HybridRanker.cs) |
| **Hostile Document & Upload Hardening** | Validates `%PDF-` magic headers, tracks uploads in a two-phase `upload_blobs` ledger (`PENDING` → `COMMITTED`) with background orphan reaping (`OrphanBlobReaperHostedService`), scrubs active PDF triggers (`/JS`, `/JavaScript`, `/OpenAction`, `/AA`, `/Launch`), wraps prompt inputs in per-call random-nonce delimiters, and supports optional `LOSSATLAS_REDACT_PII`. | [`DocumentEndpoints.cs`](backend/src/LossAtlas.Api/Endpoints/DocumentEndpoints.cs), [`parsing.py`](ai-service/app/parsing.py), [`extractors.py`](ai-service/app/extractors.py), [`Services.cs`](backend/src/LossAtlas.Api/Infrastructure/Services.cs) |
| **Tamper-Evident Audit & Safe Exports** | PostgreSQL trigger `trg_audit_immutable` rejects `UPDATE` and `DELETE` on `audit_log`; `GET /api/v1/audit/export` streams JSONL or spreadsheet-safe CSV with formula-prefix neutralization (`=`, `+`, `-`, `@`, tab, CR). | [`001_init_schema.sql`](db/migrations/001_init_schema.sql), [`ReviewAndInsightEndpoints.cs`](backend/src/LossAtlas.Api/Endpoints/ReviewAndInsightEndpoints.cs) |

---

## System Architecture

LossAtlas AI follows a **modular monolith + PostgreSQL single-queue architecture** requiring zero container runtime, Redis, or separate graph databases.

```mermaid
flowchart TB
    subgraph UI["Frontend (React 19 + TypeScript + Vite)"]
        WebApp["URL-Routed SPA + Responsive Drawer + Accessible DAG + PDF.js LRU Viewer"]
    end

    subgraph API["ASP.NET Core 10 API (LossAtlas.Api + LossAtlas.Domain)"]
        Auth["Auth & Invites (Cookie/Bearer + Conditional CSRF + Entra ID + Lockout)"]
        Docs["Documents & Blobs (Streaming Upload + PDF Scrub + 2-Phase Reaper + Idempotency)"]
        Search["Search (3-Channel Hybrid RRF + Date/Agency/NAICS Filters)"]
        Review["HITL Review (ETag + Batch Triage + Contradictions + Checklists)"]
        Admin["Admin & Ops (RBAC + Token Cache Eviction + Audit Export + System Status)"]
    end

    subgraph DB["PostgreSQL 16/17 + pgvector"]
        Tables["Relational Provenance, Text Blocks, Graph Edges & Upload Ledger"]
        Indexes["HNSW Vector + GIN FTS + Trigram & Keyset Cursor Indexes"]
        Queue["ingestion_jobs (FOR UPDATE SKIP LOCKED + Lease Fencing)"]
        Triggers["trg_guard_ai_claim_insert + trg_audit_immutable + pg_advisory_lock Migrations"]
    end

    subgraph AI["Python 3.12 AI Service & Worker (pg8000)"]
        FastAPI["FastAPI Internal Service (/internal/embed, /internal/sanitize-pdf, /internal/health/ready)"]
        Worker["Worker Polling Loop + Permanent vs Retryable Classifier + Lease Reaper"]
        Pipeline["PyMuPDF + Tesseract OCR -> Extractor -> Span Aligner -> Conformal Gate -> Embedder"]
    end

    WebApp -->|"HTTP /api/v1 (HttpOnly Cookie + CSRF or Bearer)"| API
    API -->|"Npgsql + Response Compression + OpenTelemetry"| DB
    Docs -->|"POST /internal/sanitize-pdf (X-Internal-Token)"| FastAPI
    Search -->|"POST /internal/embed (X-Internal-Token)"| FastAPI
    Worker -->|"SKIP LOCKED Claim + Fenced Status Updates"| DB
    Worker --> Pipeline
```

### Durable Background Job & Retry Lifecycle

```mermaid
flowchart LR
    Q["QUEUED (attempt = 0)"] -->|"claim_next_job SKIP LOCKED"| R["RUNNING (attempt += 1, lease_expires_at, progress_stage)"]
    R -->|"persist_pipeline_output fenced"| S["SUCCEEDED (claims: AI_PROPOSED_HIGH / NEEDS_REVIEW / ABSTAINED)"]
    R -->|"transient failure (attempt < max)"| FR["FAILED_RETRYABLE (exponential backoff next_run_at)"]
    FR -->|"next_run_at <= now()"| R
    R -->|"PermanentIngestionError OR attempt >= max"| FP["FAILED_PERMANENT + INGESTION_FAILED_PERMANENT audit"]
    R -->|"stale lease reaped & attempt >= max"| FP
    R -->|"stale lease reaped & attempt < max"| R
    FR -->|"POST /api/v1/jobs/{jobId}/retry"| Q
    FP -->|"POST /api/v1/jobs/{jobId}/retry"| Q
    S -->|"HITL POST /api/v1/claims/{id}/decision or /claims/batch-decision"| V["VERIFIED / REJECTED + audit_log"]
```

---

## REST API & Security Controls

All API endpoints are mounted under `/api/v1` (except `/health/live` and `/health/ready`) with strict security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store` on `/api/*`, and Content-Security-Policy). Startup fails closed if placeholder secret markers (`dev_only`, `change_me`) remain configured outside `Development`.

| Domain | Endpoints | Auth, Concurrency & Guardrails |
| :--- | :--- | :--- |
| **Auth & Onboarding** | `GET /auth/config`, `POST /auth/login`, `POST /auth/logout`, `POST /auth/refresh`, `POST /auth/logout-all`, `POST /auth/change-password`, `POST /auth/accept-invite`, `GET /auth/me` | Supports dual `HttpOnly; SameSite=Lax` cookie sessions (enforcing constant-time double-submit `X-CSRF-Token` checks) and explicit `Authorization: Bearer` tokens. Enforces `20/min` auth rate limit with RFC 9457 `ProblemDetails`, timing-equalized failed logins, 5-attempt lockout (`HTTP 423`), evictable `token_version` cache, first-login `must_change_password` gate, and optional Microsoft Entra ID (`Local \| EntraId \| Hybrid`). |
| **Documents & Jobs** | `POST /documents`, `GET /documents`, `GET /documents/{id}`, `PATCH /documents/{id}`, `GET /documents/{id}/versions/{versionId}/file`, `POST /documents/{id}/versions/{versionId}/reprocess`, `DELETE /documents/{id}`, `GET /jobs/{jobId}`, `POST /jobs/{jobId}/retry` | Database-backed `Idempotency-Key` replay (`409` on payload mismatch), two-phase `upload_blobs` orphan prevention, bounded streaming (`50 MB` default), `%PDF-` magic-byte check, PyMuPDF active-script scrubbing, SHA-256 duplicate `409` rejection, stage progress reporting, and admin soft-delete. |
| **Incidents & Graph** | `GET /incidents`, `GET /incidents/{id}`, `GET /incidents/{id}/graph` | Keyset cursor pagination, `includeAbstained` toggle, and bounded causal DAG extraction (`<= 100` nodes) separating verified relationships from AI proposals. |
| **Hybrid Search** | `POST /search/similar` | Supports `LEXICAL_ONLY`, `DENSE_ONLY`, `CLASSIC_RRF`, and `HYBRID_CAUSAL_RRF`, optional `DateFrom` / `DateTo` / agency / `excludeSameNaics` filters, and verbatim motif evidence pairs. |
| **HITL Review, Contradictions & Checklists** | `GET /reviews/queue`, `POST /claims/{id}/decision`, `POST /claims/batch-decision`, `GET /claims/{id}/provenance`, `GET /insights/patterns`, `GET /contradictions`, `POST /contradictions/{id}/resolve`, `POST /checklists`, `GET /checklists`, `GET /checklists/{id}`, `PATCH /checklists/{id}`, `DELETE /checklists/{id}`, `POST /checklists/{id}/approve` | `If-Match` / `ETag` optimistic concurrency (`428` missing, `412` stale), minimum 5-character decision rationale, Four-Eyes review check, batch triage (`1–50` items), auto-closed contradiction reconciliation on claim rejection, draft checklist editing/removal, and verified-claim approval guard. |
| **Admin, Audit & Ops** | `GET /audit/meta`, `GET /audit`, `GET /audit/export`, `GET /admin/users`, `POST /admin/users`, `POST /admin/users/invite`, `POST /admin/users/{id}/reset-password`, `PATCH /admin/users/{id}`, `GET /system/status`, `POST /admin/maintenance/reembed-mismatched` | Strict `ADMIN` RBAC, self-lockout and last-admin protection (`HTTP 409`), unbiased CSPRNG (`RandomNumberGenerator.GetInt32`) temporary password & invite generation, embedding dimension/model audit telemetry, batch re-embedding trigger, and formula-escaped CSV / JSONL audit export. |
| **Health Probes** | `GET /health/live`, `GET /health/ready` | Database `SELECT 1` and AI readiness check (including active `vector(N)` `pg_attribute` dimension compatibility and `neural_ready` / `degraded_fallback` indicators). |

---

## Frontend UX & Accessibility Highlights

- **URL-Synced Multi-Page SPA (`react-router-dom`)**: Bookmarkable routes across Dashboard, Documents, Incidents, Search, Review Queue, Insights/Contradictions, Checklists, Audit Log, and Admin Users, with a responsive mobile navigation drawer (`<= 768px`) and stacked card tables (`<= 640px`).
- **Accessible Dual-Layer Evidence & Graph Views**: [`PdfEvidenceViewer.tsx`](web/src/components/PdfEvidenceViewer.tsx) pairs byte-budgeted (`64 MB`) LRU `ArrayBuffer` caching with PDF.js canvas rendering, synchronized interactive text layer (`Find-in-PDF`), and a plain-text page transcript toggle. [`CausalGraphView.tsx`](web/src/components/CausalGraphView.tsx) provides topological DAG layout, arrow-key / `Home` / `End` roving focus, and a semantic HTML Edge Table toggle.
- **High-Throughput Triage & Contrast Safety**: Keyboard triage shortcuts (`J`/`K`) and batch review actions on `ReviewQueuePage`, side-by-side Claim A / Claim B PDF deep links on `InsightsPage`, `StatusBadge` icons/glyphs alongside color coding, modal password-rotation gating, and accessible global toast notifications.

---

## Repository Structure

```text
├── ai-service/
│   ├── app/                     FastAPI internal endpoints, SKIP LOCKED worker, PyMuPDF/OCR parsing,
│   │                            span aligner, conformal gate, alias/unit contradiction detector & pg8000 DB layer
│   ├── eval/                    Synthetic smoke evaluation harness (run_eval.py) & public corpus fetcher
│   ├── tests/                   Unit, pipeline, storage & live PostgreSQL concurrency/retry tests (38 total)
│   ├── pyproject.toml           PEP 621 config with optional [dev], [ml-cpu], [ml-gpu], [azure] groups
│   ├── requirements.txt         Zero-Docker CPU-safe runtime pins
│   ├── requirements-dev.txt     Test & pip-audit dependencies
│   └── requirements-ml-gpu.txt  Optional Linux/CUDA packages (Docling, BGE-M3, DeBERTa-v3)
├── backend/
│   ├── src/LossAtlas.Api/       Minimal API route modules, DI/background services, DTOs & OpenTelemetry
│   ├── src/LossAtlas.Domain/    Pure domain logic (connection normalizer, epistemic workflow, PDF validator, RRF)
│   └── tests/LossAtlas.Tests/   xUnit unit, RBAC, CSRF/security header, upload & cloud storage tests (46 total)
├── db/migrations/               Forward-only PostgreSQL + pgvector schema migrations (001–006)
├── infra/main.bicep             Azure App Service (DOTNETCORE|10.0 + PYTHON|3.12), Postgres Flexible, Blob, Key Vault
├── samples/                     Synthetic incident PDF generator & 5 test fixtures (versioned + prompt-injection)
├── scripts/                     Native Windows lifecycle scripts (dev-start.ps1, dev-stop.ps1, publish-native.ps1)
├── web/src/                     React 19 + TypeScript SPA, lazy route chunks, PDF.js viewer & Vitest suite
├── .github/workflows/ci.yml     GitHub Actions (gitleaks, .NET 10, Python 3.12, Node 22, single-host package)
└── .env.example                 Native configuration template
```

---

## Quick Start (100% Native — Zero Docker)

### Prerequisites

- **PostgreSQL 16+ (or 17) with `pgvector`** (`vector`, `pgcrypto`, `pg_trgm` extensions enabled)
- **.NET 10 SDK**
- **Python 3.12** (optional: `tesseract` binary on `PATH` for OCR fallback on scanned PDFs)
- **Node.js 22+**

### Setup & Local Run

1. **Create `.env` from [`.env.example`](.env.example) and set `DATABASE_URL`:**
   ```powershell
   Copy-Item .env.example .env
   ```
   Migrations `001`–`006` are verified and applied automatically at API startup under a PostgreSQL advisory lock (`pg_advisory_lock`).

2. **Install frontend and Python virtual environment dependencies (one-time):**
   ```powershell
   cd web
   npm ci
   cd ..

   py -3.12 -m venv ai-service/.venv
   ai-service/.venv/Scripts/python.exe -m pip install -r ai-service/requirements-dev.txt
   ```
   *(Optional neural models on Windows/CPU: `ai-service/.venv/Scripts/pip.exe install -e "./ai-service[dev,ml-cpu]"`.)*

3. **Start the entire native stack (`ai-service` `:8000`, `app.worker`, `.NET API` `:8080`, `Vite UI` `:5173`):**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\dev-start.ps1
   ```
   Browse to `http://127.0.0.1:5173`. When `ASPNETCORE_ENVIRONMENT=Development` and `SEED_DEMO_USERS=true`, demo accounts are provisioned with `SEED_DEMO_PASSWORD` from `.env`:
   - `viewer@lossatlas.local` (`VIEWER`)
   - `engineer@lossatlas.local` (`ENGINEER`)
   - `reviewer@lossatlas.local` (`REVIEWER`)
   - `admin@lossatlas.local` (`ADMIN`)

4. **Stop all background services cleanly:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\dev-stop.ps1
   ```

---

## Environment Configuration

Key variables documented in [`.env.example`](.env.example):

| Variable Group | Variables | Purpose |
| :--- | :--- | :--- |
| **Database & Ports** | `DATABASE_URL`, `API_PORT`, `AI_PORT`, `WEB_PORT` | Shared PostgreSQL + `pgvector` connection string normalized for `Npgsql` and `pg8000`, plus local service ports. |
| **Auth & Secrets** | `JWT_SIGNING_KEY`, `INTERNAL_SERVICE_TOKEN`, `IP_HASH_SALT`, `Auth__Mode`, `Auth__EntraId__*` | Local HMAC-SHA256 signing / Entra ID auth, internal service token, anonymized audit IP salt (non-dev startup rejects `dev_only` / `change_me` markers). |
| **Governance & Limits** | `FOUR_EYES_REVIEW_ENABLED`, `MAX_UPLOAD_BYTES`, `MAX_PDF_PAGES`, `SEED_DEMO_USERS`, `SEED_DEMO_PASSWORD` | Segregation-of-duties toggle, bounded upload (`50 MB`) & page limits (`250`), and dev seeding flags. |
| **AI & Document Safety** | `LOSSATLAS_PARSER`, `LOSSATLAS_EXTRACTOR`, `LOSSATLAS_EMBEDDER`, `LOSSATLAS_EMBED_MODEL`, `LOSSATLAS_EMBED_DIM`, `LOSSATLAS_VERIFIER`, `LOSSATLAS_REDACT_PII`, `LOSSATLAS_SANITIZE_PDF`, `LLM_*` | Select CPU fallbacks (`pymupdf`, `rule_schema`, `lexical_hash`, `heuristic`) or neural / OpenAI-compatible local endpoints, enable active PDF scrubbing (`true`), and toggle pre-index PII redaction (`false` default). |
| **Storage & Telemetry** | `STORAGE_PROVIDER`, `LOCAL_STORAGE_PATH`, `AZURE_BLOB_*`, `AZURE_STORAGE_ACCOUNT_URL`, `OTEL_EXPORTER_OTLP_ENDPOINT` | Local content-addressed storage or Azure Blob Storage via `DefaultAzureCredential` / connection string, plus OTLP tracing. |

---

## Testing, Verification & CI

| Layer | Command | Scope & Latest Verified Count |
| :--- | :--- | :--- |
| **.NET API & Domain** | `dotnet test backend/LossAtlas.slnx -c Release` | RBAC, CSRF/cookie-vs-Bearer auth, security headers, unbiased CSPRNG/CSV escaping, idempotency, upload validation, Four-Eyes workflow, hybrid RRF & cloud storage (`46` xUnit tests). |
| **Python AI & Worker** | `ai-service/.venv/Scripts/pytest.exe ai-service/tests -v` | FastAPI auth/readiness/sanitization, PII redaction, span grounding, conformal quantiles, unit/alias contradictions, SimHash, storage traversal, fenced worker retries (`28` offline tests + `10` live PostgreSQL concurrency/lease tests when `LOSSATLAS_RUN_PG_TESTS=1`; `38` total). |
| **Frontend UI & Build** | `cd web && npm test && npm run build` | Alert/accessibility compliance, routing, `tsc --noEmit` strict typecheck, and Vite production chunk build (`8` Vitest tests). |
| **Synthetic Smoke Eval** | `cd ai-service && .venv/Scripts/python.exe -m eval.run_eval` | Deterministic smoke check across [`samples/generated/`](samples/generated/) (`5` PDFs, `32` aligned claims, `2` contradictions detected — **not** a real-world benchmark). |
| **CI Pipeline** | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Runs `gitleaks`, `.NET` CVE audit/build/test, `pip-audit` + `pytest` + smoke eval, `npm audit` + Vitest + Vite build, and single-host `dist-native` packaging. |

### Opt-In Public-Domain Corpus Fetcher

Download verified public-domain U.S. agency investigation reports using a manifest modeled after [`csb_manifest.example.json`](ai-service/eval/fixtures/csb_manifest.example.json):

```powershell
ai-service/.venv/Scripts/python.exe ai-service/eval/download_public_corpus.py --manifest path/to/manifest.json --out data/public_pdfs
```

---

## Native Azure Deployment & Operations

- **Single-Host Bundle:** `powershell -ExecutionPolicy Bypass -File .\scripts\publish-native.ps1` compiles `web/dist` into `dist-native/api/wwwroot`, stages `db/migrations/*.sql`, and packages `dist-native/ai-service`.
- **Azure IaC:** [`infra/main.bicep`](infra/main.bicep) provisions Linux App Service (`DOTNETCORE|10.0` + `PYTHON|3.12`), PostgreSQL Flexible Server with `pgvector`, Private Blob Storage (`allowBlobPublicAccess: false`, TLS 1.2+), RBAC-backed Key Vault, and a monthly budget alert.
- **Production Operations Checklist:**
  - Set `ASPNETCORE_ENVIRONMENT=Production`, `LOSSATLAS_ENV=production`, `SEED_DEMO_USERS=false`, `LOSSATLAS_SANITIZE_PDF=true`, and unique random secrets (`JWT_SIGNING_KEY` `>= 48` bytes, `INTERNAL_SERVICE_TOKEN` `>= 32` chars, `IP_HASH_SALT`).
  - Use least-privilege database roles (`lossatlas_api_rw`, `lossatlas_worker_rw` referenced in [`003_production_guardrails.sql`](db/migrations/003_production_guardrails.sql)) with `sslmode=require`.
  - Monitor `/health/ready` and `/api/v1/system/status` after embedding model upgrades; trigger `POST /api/v1/admin/maintenance/reembed-mismatched` to queue mismatched blocks cleanly.
