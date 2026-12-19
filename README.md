# LossAtlas AI

**Evidence-Grounded Industrial Incident Intelligence & Engineering Knowledge Graph**

> **Independent Engineering Prototype (Native Runtime, Zero Docker):** LossAtlas AI is an independent portfolio platform. It is not affiliated with FM (Factory Mutual) and uses **no** confidential loss data or copyrighted FM Data Sheets. Included fixtures in `samples/generated/` are synthetic test documents generated for offline reproducible testing.

---

## Key Capabilities & Epistemic Safety Design

LossAtlas AI converts unstructured industrial incident PDFs into a searchable, citation-linked knowledge graph while enforcing strict separation between **AI-proposed claims** and **human-verified engineering findings**:

- **No Autonomous Verification:** Worker persistence (`ai-service/app/db.py`), .NET domain workflow rules (`EpistemicWorkflow.cs`), and PostgreSQL trigger `trg_guard_ai_claim_insert` ensure AI outputs **never** enter as `VERIFIED`.
- **Mandatory Verbatim Span Grounding:** `alignment.py` drops unanchored extractions before storage; `claim_evidence_spans` enforces exact PDF page + character span + bounding-box coordinates rendered interactively in `pdfjs-dist`.
- **Split-Conformal Uncertainty Gate:** `conformal.py` routes extracted claims into `PROPOSED_HIGH`, `NEEDS_REVIEW`, or `ABSTAINED` bands before human triage.
- **3-Channel Hybrid Retrieval + Motif Explanation:** `SearchEndpoints.cs` and `HybridRanker.cs` combine PostgreSQL `tsvector` FTS, `pgvector` HNSW cosine similarity, and confidence-weighted causal-motif Jaccard via Reciprocal Rank Fusion (`RRF`).
- **Contradiction Preservation:** `contradictions.py` flags `NUMERIC_MISMATCH` (with unit normalization), `CAUSAL_DISAGREEMENT`, `POLARITY_REVERSAL`, `SUPERSEDED_REVISION`, and optional bidirectional NLI conflicts across document versions instead of overwriting prior assertions.
- **Enterprise Controls:** JWT auth (`Local`, `EntraId`, or `Hybrid`), immediate session revocation (`token_version`), 5-strike account lockout (`HTTP 423`), RBAC (`VIEWER`, `ENGINEER`, `REVIEWER`, `ADMIN`), `%PDF-` magic-byte & bounded disk-spilled uploads, `Idempotency-Key`, `If-Match` / `ETag` (`412`) optimistic concurrency, Four-Eyes review rules, security headers (`COOP`, `CORP`, strict `CSP`), and immutable `audit_log` trigger `trg_audit_immutable`.

---

## System Architecture

```text
React 19 + TypeScript (Vite + Lazy Route Chunks + PDF.js LRU Cache + SVG Causal Graph)
  ├── Local dev: Vite (:5173) proxying /api & /health -> :8080
  └── Production: Static bundle served from ASP.NET Core wwwroot/
        │  HTTPS + JWT Bearer (Local / Microsoft Entra ID)
        ▼
ASP.NET Core 10 Modular API (backend/src/LossAtlas.Api & LossAtlas.Domain)
  ├── AuthEndpoints · DocumentEndpoints · IncidentEndpoints
  ├── SearchEndpoints · ReviewAndInsightEndpoints · AdminEndpoints
  └── Npgsql + TLS · OpenTelemetry W3C tracing · RFC 9457 ProblemDetails
        │                                   │
        ▼                                   ▼  X-Internal-Token
PostgreSQL 16/17 + pgvector           Python 3.12 FastAPI + Background Worker (pg8000)
  ├── Relational + JSONB + HNSW         ├── PyMuPDF bbox/layout parser (optional Docling)
  ├── GIN tsvector FTS & graph_edges    ├── RuleSchemaExtractor (optional OpenAI-compat local LLM)
  ├── FOR UPDATE SKIP LOCKED queue      ├── Conformal gate + Heuristic/DeBERTa NLI verifier
  └── Immutability & AI-guard triggers  └── BGE / lexical-hash-fallback-384 embedder
```

### Architectural Decisions Summary

1. **PostgreSQL + `pgvector` over dedicated graph DB:** Keeps relational provenance, HNSW vector search, FTS, ACID transactions, and graph edges inside a single operational database.
2. **PostgreSQL `FOR UPDATE SKIP LOCKED` queue:** Avoids Redis/RabbitMQ operational overhead while providing atomic multi-worker claims, exponential backoff, stale-lease reaper (`LEASE_EXPIRED_MAX_ATTEMPTS`), heartbeat extension, and attempt-level fencing.
3. **100% Native Zero-Docker Stack:** Pure-Python `pg8000`, `PyMuPDF`, CPU-safe heuristic/lexical fallbacks (`BAAI/bge-small-en-v1.5` or `lexical-hash-fallback-384`), `.NET 10` LTS, and `Vite` run cleanly on Windows (x64/ARM64) and Linux without containers, with optional GPU scaling (`VECTOR(384)` -> `VECTOR(1024)` / `BAAI/bge-m3`).

---

## Repository Layout

```text
├── ai-service/          Python 3.12 FastAPI inference service, async worker & Pytest suites
├── backend/             ASP.NET Core 10 API, domain models & xUnit security/domain tests
├── db/migrations/       PostgreSQL + pgvector DDL, seed taxonomy & security triggers (001–005)
├── infra/main.bicep     Azure App Service (DOTNETCORE|10.0, PYTHON|3.12), Postgres, Blob, Key Vault
├── samples/             Synthetic PDF generator & 5 test fixtures (CSB/FM-style adversarial & versioned)
├── scripts/             dev-start.ps1, dev-stop.ps1, publish-native.ps1
├── web/                 React 19 + TypeScript SPA, PDF.js evidence viewer & Vitest tests
├── .github/workflows/   GitHub Actions CI (gitleaks, .NET, Python, React, native bundle)
└── .env.example         Environment configuration template
```

---

## Quick Start (Native — Zero Docker)

### Prerequisites

- PostgreSQL 16+ (or 17) with `pgvector` installed (local PostgreSQL, WSL2, Neon, Supabase, or Azure Postgres)
- .NET 10 SDK
- Python 3.12
- Node.js 22+

### Setup & Launch

1. **Configure environment:**
   ```powershell
   Copy-Item .env.example .env
   # Set DATABASE_URL (with pgvector) and strong secrets for non-dev environments
   ```
2. **Install dependencies (one-time):**
   ```powershell
   cd web; npm ci; cd ..
   py -3.12 -m venv ai-service/.venv
   ai-service/.venv/Scripts/python.exe -m pip install -r ai-service/requirements-dev.txt
   ```
3. **Start all services (`ai-service` `:8000`, `app.worker`, `.NET API` `:8080`, `Vite UI` `:5173`):**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\dev-start.ps1
   ```
   Development seed accounts (created only when `ASPNETCORE_ENVIRONMENT=Development` and `SEED_DEMO_USERS=true`, using `SEED_DEMO_PASSWORD`):
   - `viewer@lossatlas.local` (`VIEWER`)
   - `engineer@lossatlas.local` (`ENGINEER`)
   - `reviewer@lossatlas.local` (`REVIEWER`)
   - `admin@lossatlas.local` (`ADMIN`)

4. **Stop all background processes cleanly:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\dev-stop.ps1
   ```

---

## Testing & Verification

```powershell
# .NET backend & security tests
dotnet test backend/LossAtlas.slnx -c Release --verbosity normal

# Python AI & worker tests (set LOSSATLAS_RUN_PG_TESTS=1 when PostgreSQL is running)
python samples/generate_samples.py
ai-service/.venv/Scripts/pytest.exe ai-service/tests -v
cd ai-service; .\.venv\Scripts\python.exe -m eval.run_eval --out eval/results_smoke.json; cd ..

# React tests, typecheck & production build
cd web; npm test; npm run build; cd ..
```

---

## Native Azure Deployment & Security Baseline

- **Single-Host Package:** `powershell -ExecutionPolicy Bypass -File .\scripts\publish-native.ps1` compiles `web/dist` into `dist-native/api/wwwroot`, stages `db/migrations/`, and packages `dist-native/ai-service`.
- **Infrastructure as Code:** `infra/main.bicep` provisions Azure App Service Plan (`B1` Linux), Azure Database for PostgreSQL Flexible Server (`pgvector`), Private Azure Blob Storage, Azure Key Vault, and budget alerts.
- **Production Hardening:** Set `ASPNETCORE_ENVIRONMENT=Production`, `LOSSATLAS_ENV=production`, `SEED_DEMO_USERS=false`, store `JWT_SIGNING_KEY` / `INTERNAL_SERVICE_TOKEN` / `IP_HASH_SALT` in Key Vault, connect over `sslmode=require` with least-privilege roles (`lossatlas_api_rw`, `lossatlas_worker_rw` defined in `db/migrations/003_production_guardrails.sql`), and verify `trg_audit_immutable` + `trg_guard_ai_claim_insert` during restore drills.
