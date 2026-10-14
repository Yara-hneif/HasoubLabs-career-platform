# System Design — HasoubLabs Career Platform

> **Status:** Living document — updated as architectural decisions are made.
> **Spec source of truth:** `.kiro/specs/candidate-matching/design.md`
> **Steering constraints:** `.kiro/steering/tech.md` · `.kiro/steering/structure.md`

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Runtime Tiers](#2-runtime-tiers)
3. [Communication Protocols](#3-communication-protocols)
4. [Multi-Agent Pipeline](#4-multi-agent-pipeline)
5. [Data Architecture](#5-data-architecture)
6. [Cross-Cutting Concerns](#6-cross-cutting-concerns)
7. [Deployment Topology](#7-deployment-topology)
8. [Non-Functional Requirements](#8-non-functional-requirements)
9. [Architecture Decision Records](#9-architecture-decision-records)

---

## 1. System Overview

The HasoubLabs Career Platform is a multi-tier, multi-agent system that transforms a raw CV into ranked, explainable job recommendations and personalised coaching advice. The platform serves three personas — **Candidates**, **Admin/Mentors**, and **Partner Recruiters** — through a single unified interface backed by a LangGraph orchestration layer.

```
┌──────────────────────────────────────────────────────────────────┐
│  apps/web  —  Next.js 14 (App Router, RSC)                       │
│  Intake Portal · Candidate Dashboard · Recruiter Search          │
│  Admin Dashboard · Activation Flow                               │
└───────────────────────┬──────────────────────────────────────────┘
                        │  tRPC (internal) / REST /v1/ (external)
                        │  Socket.IO (real-time events)
┌───────────────────────▼──────────────────────────────────────────┐
│  apps/api  —  Fastify 4 + Auth.js v5                             │
│  Intake Service · Token Service · Calendar Service               │
│  BullMQ Workers (async job producer + consumer)                  │
│  tRPC router · OpenAPI /v1/ routes · Socket.IO server            │
└───────────────────────┬──────────────────────────────────────────┘
                        │  HTTP tool invocations (OpenAPI schemas)
                        │  BullMQ job queue (Redis)
┌───────────────────────▼──────────────────────────────────────────┐
│  apps/agents  —  LangGraph StateGraph (Python 3.12)              │
│  Supervisor → PII Sanitizer → CV Analysis                        │
│                            → Job Matching                        │
│                            → Career Coach                        │
│                            → Response Aggregator                 │
└───────────────────────┬──────────────────────────────────────────┘
                        │  Drizzle ORM / pgvector queries
┌───────────────────────▼──────────────────────────────────────────┐
│  packages/db  —  PostgreSQL 16 + pgvector extension              │
│  intake_applications · invite_tokens · candidates_profiles       │
│  cv_embeddings · job_match_records · job_listings                │
└──────────────────────────────────────────────────────────────────┘
```

Real-time pipeline status events flow `apps/agents` → `apps/api` → `apps/web` via Socket.IO.
File I/O (CV uploads, downloads) flows through AWS S3 presigned URLs directly between the client/agent and S3 — the API tier never proxies binary file content.

---

## 2. Runtime Tiers

### 2.1 `apps/web` — Frontend

| Attribute | Value |
|-----------|-------|
| Framework | Next.js 14, App Router, React Server Components |
| Language | TypeScript 5.x strict mode |
| Styling | Tailwind CSS + shadcn/ui |
| State | Zustand (UI) + TanStack Query (server state) |
| i18n | next-intl — EN + HE with RTL layout switching |
| Auth session | Auth.js v5 client — reads JWT from cookie |

**Key page routes:**

| Route | Purpose | Auth |
|-------|---------|------|
| `/intake` | Multi-step intake form + CV upload + slot picker | Public |
| `/activate` | Token redemption + password set | Token-gated |
| `/dashboard` | Candidate job matches + coach recommendations | `candidate` |
| `/admin` | Intake review, approval queue, auto-approve toggle | `admin` |
| `/recruiter` | Candidate search + explainability panel | `recruiter` |

### 2.2 `apps/api` — API Gateway

| Attribute | Value |
|-----------|-------|
| Framework | Fastify 4 |
| Language | TypeScript 5.x strict mode |
| Auth | Auth.js v5 — OAuth 2.0 + JWT (RS256, 1h access / 7d refresh) |
| Validation | Zod (shared from `packages/types`) |
| Queue | BullMQ producer + workers (Redis-backed) |
| Real-time | Socket.IO server (Redis adapter for multi-instance) |
| Logging | Pino JSON — `run_id`, `user_id`, `agent_name` on every line |
| Metrics | Prometheus `/metrics` — counters + histograms via `prom-client` |

**Primary service boundaries:**

| Service | File | Responsibility |
|---------|------|---------------|
| `IntakeService` | `services/intake.service.ts` | Form validation, S3 key management, DB persistence, BullMQ enqueue |
| `CalendarService` | `services/calendar.service.ts` | Google Calendar `freeBusy` + `events.insert` via service account |
| `TokenService` | `services/token.service.ts` | HMAC-SHA256 token issuance, constant-time redemption, SES dispatch |

### 2.3 `apps/agents` — Multi-Agent Service

| Attribute | Value |
|-----------|-------|
| Runtime | Python 3.12 |
| Orchestrator | LangGraph `StateGraph` (supervisor pattern) |
| LLM gateway | LiteLLM — provider-agnostic (Bedrock / Anthropic / OpenAI) |
| Embeddings | `text-embedding-3-small` (OpenAI) via LiteLLM |
| CV extraction | Unstructured.io (self-hosted) HTTP API |
| PII detection | spaCy `xx_ent_wiki_sm` + deterministic regex |
| Tracing | OpenTelemetry → LangSmith (agent traces) + OTel Collector sidecar |

**Agent nodes:**

| Node | Module | Role |
|------|--------|------|
| `supervisor_node` | `supervisor/supervisor_node.py` | Intent classification, conditional routing, timeout watchdog |
| `pii_sanitizer_node` | `shared/pii_sanitizer_node.py` | Redact PII before any external LLM call |
| `cv_analysis_node` | `cv_analysis/cv_analysis_node.py` | Document extraction, entity tagging, embedding generation |
| `job_matching_node` | `job_matching/job_matching_node.py` | pgvector ANN query, skill intersection, hybrid scoring |
| `career_coach_node` | `career_coach/career_coach_node.py` | Gap analysis, upskilling recommendations |
| `response_aggregator_node` | `shared/response_aggregator_node.py` | Assemble final or partial (degraded) response |

### 2.4 `packages/db` — Data Layer

| Attribute | Value |
|-----------|-------|
| Database | PostgreSQL 16 + `pgvector` extension |
| ORM | Drizzle ORM (query builder only — no raw SQL in application code) |
| Migrations | Drizzle Kit — SQL committed to `packages/db/migrations/` |
| Vector index | `ivfflat` with `lists = 100` on `cv_embeddings.embedding` |
| Naming | `snake_case` tables and columns |
| Soft deletes | `deleted_at TIMESTAMPTZ` on all user-facing entity tables |
| Encryption | RDS AES-256 at rest (enforced at Terraform level) |

---

## 3. Communication Protocols

### 3.1 Protocol Map

| Channel | Direction | Protocol | Used For |
|---------|-----------|----------|---------|
| Browser ↔ `apps/api` | External | REST `/v1/` (OpenAPI 3.1) | Intake submission, token activation, candidate/recruiter CRUD |
| `apps/web` ↔ `apps/api` | Internal | tRPC | Type-safe calls from Next.js RSC and route handlers to Fastify |
| `apps/api` → `apps/agents` | Async | BullMQ (Redis) | Dispatch CV analysis, job matching, and coaching jobs |
| `apps/agents` → `apps/api` | Callback | HTTP tool invocations | Agents call back into the API via registered OpenAPI tool schemas |
| `apps/api` → `apps/web` | Real-time | Socket.IO (WebSocket) | Pipeline status events, match notifications, admin alerts |
| All services | Internal | OpenTelemetry (OTLP/gRPC) | Distributed tracing → OTel Collector → Grafana / LangSmith |

### 3.2 REST API (`/v1/`)

All public endpoints use URI prefix `/v1/`. Route segments are `kebab-case`. Breaking changes require a new version prefix.

**Intake & Auth endpoints:**

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/v1/intake/applications` | Public | Submit intake form, get available calendar slots |
| `POST` | `/v1/intake/applications/:id/reserve-slot` | Public | Reserve an interview slot |
| `POST` | `/v1/auth/activate` | Token | Redeem invite token, set password, create candidate account |

**Agent & Candidate endpoints:**

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/v1/agents/run` | `candidate` | Enqueue an agent job (CV analysis, matching, coaching) |
| `GET` | `/v1/candidates/:id/matches` | `candidate` | Retrieve ranked `JobMatchResult[]` with explainability |
| `PATCH` | `/v1/candidates/:id/status` | `candidate`, `admin` | Update employment status |
| `PATCH` | `/v1/candidates/:id/alumni-opt-in` | `candidate` | Enable alumni peer network |

**Admin endpoints:**

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/v1/admin/intake-applications` | `admin` | List all intake records with filter/sort |
| `PATCH` | `/v1/admin/intake-applications/:id/approve` | `admin` | Manually approve an application |
| `PATCH` | `/v1/admin/intake-applications/:id/reject` | `admin` | Reject an application |
| `PUT` | `/v1/admin/config/auto-approval` | `admin` | Toggle auto-approval flag and threshold |

**Recruiter endpoints:**

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/v1/recruiter/candidates` | `recruiter` | Search active candidates (PII fields stripped) |
| `GET` | `/v1/recruiter/candidates/:id/match-summary` | `recruiter` | View explainability breakdown for a candidate |

### 3.3 tRPC (Internal)

tRPC routers are co-located in `apps/api/src/routers/` and consumed from `apps/web` via a typed client. Used for all server-to-server calls that do not cross the public API boundary (e.g., session hydration, internal config reads, admin dashboard data).

### 3.4 BullMQ (Async Message Broker)

| Queue / Job Name | Producer | Consumer | Payload |
|-----------------|---------|---------|---------|
| `cv.prelim_score` | `IntakeService` | `apps/agents` `cv_analysis_node` (prelim mode) | `{ application_id, cv_s3_key }` |
| `intake.auto_approve` | `cv.prelim_score` worker | `IntakeService` worker | `{ application_id, prelim_score }` |
| `agent.run` | `POST /v1/agents/run` | `supervisor_node` | `{ candidate_id, intent, run_id }` |

All jobs carry `idempotency_key = sha256(candidate_id + intent + date_hour)`. Duplicate enqueues within the same hour window are dropped at the queue layer.

### 3.5 Socket.IO (Real-Time)

Socket.IO runs on `apps/api` with a Redis adapter (ElastiCache) for multi-instance pub/sub.

| Event | Direction | Payload | Subscriber |
|-------|-----------|---------|-----------|
| `pipeline:status` | Server → Client | `{ run_id, stage, status, degraded }` | Candidate dashboard |
| `match:ready` | Server → Client | `{ run_id, match_count }` | Candidate dashboard |
| `intake:new-application` | Server → Admin | `{ application_id, email }` | Admin dashboard |
| `intake:prelim-score` | Server → Admin | `{ application_id, prelim_score }` | Admin dashboard |

---

## 4. Multi-Agent Pipeline

### 4.1 LangGraph StateGraph

```
API request
    │
    ▼
┌─────────────────┐
│  supervisor_node │  ← intent classification (LLM)
└────────┬────────┘    └─ asyncio.wait_for(node, timeout=8.0)
         │
         │ conditional edges (intent)
         ├──────────────────┬──────────────────┐
         ▼                  ▼                  ▼
┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│ cv_analysis  │  │ job_matching │  │ career_coach │
│    _node     │  │    _node     │  │    _node     │
└──────┬───────┘  └──────┬───────┘  └──────┬───────┘
       └──────────────────┴──────────────────┘
                          │
                          ▼
              ┌────────────────────┐
              │  pii_sanitizer     │  ← runs before ANY external LLM call
              │     _node          │
              └────────┬───────────┘
                       │
                       ▼
              ┌────────────────────┐
              │  LiteLLM Gateway   │  (Bedrock / Anthropic / OpenAI)
              └────────┬───────────┘
                       │
                       ▼
              ┌────────────────────┐
              │ response_aggregator│  ← builds final_response or partial_response
              └────────────────────┘
```

### 4.2 Hybrid Scoring Formula (Job Matching)

```
final_score = α × cosine_similarity(cv_embedding, job_embedding)
            + β × (|matched_skills| / |required_skills|)
```

- Default: `α = 0.6`, `β = 0.4` (configurable via `MATCHING_ALPHA` / `MATCHING_BETA` env vars)
- Vector retrieval: `ivfflat`-indexed pgvector ANN query, `LIMIT 50`
- Final ranking: top-10 results persisted to `job_match_records`

### 4.3 Execution Budgets

| Node | Budget | On Breach |
|------|--------|-----------|
| Any specialized node | 8 000 ms | `state.degraded = True` → partial response |
| `cv_analysis_node` total | 5 000 ms | Abort, `state.degraded = True` |
| Unstructured.io sub-call | 4 000 ms | Abort upstream node |

### 4.4 Graceful Degradation

On any timeout or unhandled exception, the pipeline sets `state.degraded = True` and routes to the response aggregator. The API tier returns HTTP 200 with a degradation envelope — never a raw 500:

```json
{
  "degraded": true,
  "degradation_reason": "<node_name>: execution timeout",
  "partial_data": {
    "cv_analysis": null,
    "job_matches": [],
    "coach_recommendation": null
  },
  "run_id": "<W3C traceparent id>"
}
```

---

## 5. Data Architecture

### 5.1 Primary Tables

| Table | Key Columns | Notes |
|-------|------------|-------|
| `intake_applications` | `id`, `email` ¹, `full_name` ¹, `phone` ¹, `cv_s3_key`, `prelim_score`, `status`, `calendar_event_id`, `auto_approved` | Soft-delete: `deleted_at` |
| `invite_tokens` | `id`, `application_id` (FK), `token_hash`, `expires_at`, `consumed_at` | Unique index on `token_hash`; single-use enforced |
| `candidates_profiles` | `id`, `user_id`, `email` ¹, `phone` ¹, `cv_raw_text` ¹, `profile_entities` (JSONB), `employment_status`, `placement_date`, `alumni_opt_in` | Soft-delete: `deleted_at` |
| `cv_embeddings` | `id`, `candidate_id` (FK), `embedding` `vector(1536)`, `model_version` | `ivfflat` index; FK indexed |
| `job_match_records` | `id`, `candidate_id` (FK), `job_listing_id`, `vector_score`, `skill_score`, `final_score`, `matched_skills` (JSONB), `missing_skills` (JSONB), `run_id` | FK indexed |
| `job_listings` | `id`, `title`, `company`, `required_skills` (JSONB), `embedding` `vector(1536)` | Populated via admin/import tooling |

¹ PII column — annotated `// PII` in Drizzle schema; stripped from recruiter-facing API responses; sanitized before LLM forwarding.

### 5.2 pgvector Index Strategy

```sql
-- Applied via Drizzle migration
CREATE INDEX cv_embeddings_ivfflat_idx
  ON cv_embeddings
  USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100);
```

`lists = 100` is a starting point. Benchmark required against production CV corpus size before merge to `main` (tracked as TODO in `tech.md`).

### 5.3 Migration Workflow

All schema changes go through Drizzle Kit:

```
packages/db/
├── schema.ts          # Single source of truth for all table definitions
├── migrations/        # Generated SQL files — committed to source control
└── seed/              # Dev seed scripts (pnpm --filter @hasoublabs/db db:seed)
```

Migrations are **never auto-applied in production** without explicit approval. The CI pipeline validates that migration files exist for any schema-affecting PR.

---

## 6. Cross-Cutting Concerns

### 6.1 Authentication & Authorization

| Layer | Mechanism |
|-------|-----------|
| Session management | Auth.js v5 — OAuth 2.0 providers + JWT (RS256) |
| Access token | 1-hour lifetime; RS256-signed |
| Refresh token | 7-day rotating; stored server-side |
| RBAC enforcement | Fastify route middleware — reads Auth.js session claims |
| Invite tokens | HMAC-SHA256 (64-char hex); only digest stored; raw token transmitted once via SES |

**Role capabilities:**

| Role | Permitted Scope |
|------|----------------|
| `applicant` (unauthed) | Submit intake form; reserve slot; redeem own invite token |
| `candidate` | Own profile CRUD; request agent runs; update placement status |
| `admin` | All intake records; approve/reject; auto-approval config; token revocation |
| `recruiter` | Search active candidates (PII-stripped); view explainability breakdowns |
| `alumni` | Candidate read-only + peer network opt-in + referral links |

### 6.2 Secrets Management

All runtime secrets are sourced from **AWS Secrets Manager**. No secrets in source, `.env` files, or ECS task definition environment variable plaintext.

| Secret | Key Name Pattern | Consumer |
|--------|-----------------|---------|
| JWT signing key (RS256 private key) | `platform/jwt-private-key` | `apps/api` — Auth.js |
| Token HMAC secret | `platform/token-hmac-secret` | `apps/api` — TokenService |
| Google Calendar service account JSON | `platform/google-calendar-sa` | `apps/api` — CalendarService |
| LiteLLM provider API keys | `platform/litellm-api-keys` | `apps/agents` — LiteLLM GW |
| Database connection string | `platform/db-url` | `apps/api`, `apps/agents` |
| Redis (ElastiCache) connection string | `platform/redis-url` | `apps/api`, `apps/agents` |

`.env.example` files in each app contain placeholder values only and are the only permitted form of local environment documentation.

### 6.3 OpenTelemetry Tracing

Every node and service boundary emits an OTel span. Spans are exported to:
- **LangSmith** — agent-tier traces (per-agent trace IDs)
- **OTel Collector sidecar** → **Grafana** — infrastructure and API-tier traces

**Mandatory span attributes:**

| Attribute | Source |
|-----------|--------|
| `agent.name` | Node identifier string |
| `run_id` | `AgentState.run_id` (W3C `traceparent`, propagated via HTTP headers) |
| `session_id` | `AgentState.session_id` |
| `input_tokens` | LiteLLM usage callback |
| `event.type` | One of: `agent_invoke`, `intake_submit`, `status_transition`, `token_redeem` |
| `pii_sanitized` | Boolean — whether `pii_sanitizer_node` ran before this span |

**Audit spans** are emitted for every status transition (`pending_review → approved → activated → employed_placed`) and token redemption with `event.type = status_transition` or `event.type = token_redeem`.

### 6.4 PII Handling

PII fields are identified by `// PII` annotations in `packages/db/schema.ts`:

| Field | Table | Masking (before external LLM) |
|-------|-------|-------------------------------|
| `cv_raw_text` | `candidates_profiles` | NER replacement: `[NAME]`, `[EMAIL]`, `[PHONE]`, `[ADDRESS]` |
| `email` | multiple | Replaced with `[EMAIL_REDACTED]` |
| `phone` | multiple | Replaced with `[PHONE_REDACTED]` |
| `full_name` | `intake_applications` | Replaced with `[NAME_REDACTED]` |

The `pii_sanitizer_node` uses spaCy `xx_ent_wiki_sm` (multilingual) + deterministic regex. Sanitized output is written to `AgentState.cv_sanitized_text` — the only text field forwarded to external LLM APIs. The source `cv_raw_text` field is never mutated.

Recruiter-facing API endpoints strip all `// PII`-annotated fields from serialized responses at the Fastify serialization layer.

### 6.5 S3 File Pipeline

CV files flow through S3 via presigned URLs — the API tier never holds binary file content in memory.

```
Client                  apps/api              S3                   apps/agents
  │                        │                   │                        │
  │── POST /intake ────────▶│                   │                        │
  │                        │── generatePresignedPutUrl ──────────────────▶│
  │◀── 201 { presigned_url }│                   │                        │
  │                        │                   │                        │
  │── PUT (binary) ─────────────────────────────▶│                        │
  │                        │                   │                        │
  │                        │                   │  (agent reads via      │
  │                        │                   │   generatePresignedGetUrl)
```

S3 bucket policy enforces HTTPS-only access. All objects use SSE-S3 (AES-256) encryption at rest.

### 6.6 Structured Logging

All services use **Pino** JSON logger. Every log line includes:

```json
{
  "level": "info",
  "time": 1700000000000,
  "run_id": "01HABCDEF...",
  "user_id": "uuid",
  "agent_name": "job_matching_node",
  "msg": "..."
}
```

Logs are shipped to CloudWatch Logs via the ECS Fargate log driver. No PII values appear in log output.

### 6.7 Metrics

Prometheus metrics are exposed at `GET /metrics` on `apps/api` and scraped by Grafana.

| Metric | Type | Description |
|--------|------|-------------|
| `intake_submissions_total` | Counter | Intake form submissions by status |
| `agent_run_duration_seconds` | Histogram | End-to-end agent pipeline latency (p50/p95/p99) |
| `agent_errors_total` | Counter | Agent failures by node and error type |
| `token_activations_total` | Counter | Token redemptions by outcome (success/expired/consumed/invalid) |
| `job_match_score_distribution` | Histogram | Distribution of `final_score` values across match runs |

---

## 7. Deployment Topology

### 7.1 AWS Infrastructure

| Component | AWS Service | Notes |
|-----------|-------------|-------|
| `apps/web` | ECS Fargate | Task def: `hasoublabs-web`; CloudFront CDN in front |
| `apps/api` | ECS Fargate | Task def: `hasoublabs-api`; behind ALB; autoscales on CPU |
| `apps/agents` | ECS Fargate | Task def: `hasoublabs-agents`; autoscales on BullMQ queue depth (target: < 50 jobs/instance) |
| PostgreSQL + pgvector | Amazon RDS (Postgres 16) | Multi-AZ; AES-256 encryption at rest |
| Redis (BullMQ + Socket.IO) | ElastiCache Serverless | TLS-enabled |
| CV file storage | Amazon S3 + CloudFront | SSE-S3; HTTPS-only bucket policy |
| Secrets | AWS Secrets Manager | Rotated; never in source or env vars |
| Container images | Amazon ECR | One repo per app (`web`, `api`, `agents`) |
| IaC | Terraform | Per-service modules under `infra/`; remote state in S3 + DynamoDB lock |

### 7.2 CI/CD Pipeline

GitHub Actions workflows live in `.github/workflows/`.

```
Push to feature branch
    │
    ▼
┌──────────────────────────────────────────────┐
│  CI Gate                                     │
│  pnpm lint → pnpm typecheck → pnpm test      │
│  mypy --strict (agents)                      │
│  Migration file check (schema changes)       │
└────────────────────┬─────────────────────────┘
                     │ green
                     ▼
               PR to dev branch
                     │ 1 approval + CI green
                     ▼
               Merge to dev
                     │
                     ▼
               Release PR: dev → main
                     │ tag vMAJOR.MINOR.PATCH
                     ▼
               Deploy to production
               (ECS rolling update per service)
```

---

## 8. Non-Functional Requirements

| ID | Requirement | Target | Enforcement Point |
|----|-------------|--------|------------------|
| NFR-1 | Agent p95 latency (CV → recommendations) | ≤ 4 s | Prometheus histogram; 8 s per-node timeout |
| NFR-2 | PII never forwarded to external LLM | 100% | `pii_sanitizer_node` + OTel `pii_sanitized` attribute audit |
| NFR-3 | Every node emits OTel span with required attributes | 100% coverage | LangSmith trace review; CI span attribute test |
| NFR-4 | UI meets WCAG 2.1 AA; RTL layout for Hebrew | All user-facing pages | Playwright accessibility scan + manual review |
| NFR-5 | CV parse success rate | ≥ 95% of valid uploads | Prometheus `agent_errors_total` counter |
| NFR-6 | Agent orchestration error rate | < 2% of requests | Prometheus + Grafana alert |
| NFR-7 | Hebrew entity extraction accuracy | ≥ 90% | Offline eval dataset (tracked separately) |
| NFR-8 | Recruiter shortlist conversion | ≥ 50% of viewed profiles | Product analytics |

---

## 9. Architecture Decision Records

ADR files live in `docs/adr/`. A template is tracked as TODO in `structure.md`.

| ID | Decision | Status |
|----|----------|--------|
| ADR-001 | Use pgvector (co-located with primary DB) over an external vector SaaS for MVP | Accepted |
| ADR-002 | Use LangGraph StateGraph with supervisor-first routing; no direct agent-to-API calls | Accepted |
| ADR-003 | Use BullMQ (Redis-backed) for async agent dispatch; no in-process async | Accepted |
| ADR-004 | Use LiteLLM as the provider-agnostic LLM gateway | Accepted |
| ADR-005 | LLM provider fallback chain and SLA thresholds | Pending (Q1) |
| ADR-006 | GDPR / data-retention policy | Pending — legal review (Q1) |
| ADR-007 | pgvector HNSW vs ivfflat index selection for production corpus | Pending — benchmark (Q1) |
