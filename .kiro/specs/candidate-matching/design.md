# Design Document — Unified Multi-Agent AI Career Platform (Core MVP)

## Overview

The Candidate Matching feature is the core intelligence layer of the HasoubLabs Career Platform. It accepts a candidate's parsed CV, runs it through a multi-agent LangGraph pipeline (Supervisor → CV Analysis → Job Matching → Career Coach), and returns ranked job recommendations with explainable match breakdowns and personalised improvement advice — all within a 4-second p95 latency target.

The feature spans four runtime tiers: the Next.js frontend (`apps/web`), the Fastify API and BullMQ workers (`apps/api`), the LangGraph agent service (`apps/agents`), and the PostgreSQL + pgvector database (`packages/db`). Real-time pipeline status is pushed to clients via Socket.IO.

---

## Architecture

See [§1 Architecture Overview](#1-architecture-overview) for the full system topology diagram and LangGraph StateGraph pipeline.

Key architectural decisions:
- **Supervisor-first routing** — every request enters through `supervisor_node`; no specialized agent is callable directly from the API layer.
- **Hybrid scoring** — job ranking combines cosine similarity on `text-embedding-3-small` vectors (weight α = 0.6) with skill-intersection ratio (weight β = 0.4).
- **PII sanitization gate** — `pii_sanitizer_node` runs before any state slice is forwarded to an external LLM API, using spaCy NER + deterministic regex.
- **Graceful degradation** — on any node timeout or unhandled exception, `state.degraded = True` is set and a partial response is returned (HTTP 200) rather than a 500.
- **Async pipeline** — heavy CV parsing and matching work is dispatched via BullMQ so the HTTP response is never blocked.

---

## Components and Interfaces

See [§2 Agent Topology & Responsibilities](#2-agent-topology--responsibilities) for detailed per-agent responsibility tables.

| Component | Location | Interface |
|-----------|----------|-----------|
| `supervisor_node` | `apps/agents/supervisor/supervisor_node.py` | LangGraph node; receives/returns `AgentState` |
| `cv_analysis_node` | `apps/agents/cv_analysis/cv_analysis_node.py` | LangGraph node; calls Unstructured.io + LiteLLM |
| `job_matching_node` | `apps/agents/job_matching/job_matching_node.py` | LangGraph node; queries pgvector + computes hybrid score |
| `career_coach_node` | `apps/agents/career_coach/career_coach_node.py` | LangGraph node; calls LiteLLM for gap analysis |
| `pii_sanitizer_node` | `apps/agents/shared/pii_sanitizer_node.py` | LangGraph node; runs before every external LLM call |
| `IntakeService` | `apps/api/services/intake.service.ts` | Fastify service; REST + BullMQ producer |
| `CalendarService` | `apps/api/services/calendar.service.ts` | Fastify service; Google Calendar OAuth 2.0 client |
| `TokenService` | `apps/api/services/token.service.ts` | Fastify service; HMAC-SHA256 token issuance + validation |
| Agent job queue | BullMQ (Redis-backed) | Async bridge between `apps/api` and `apps/agents` |
| Socket.IO server | `apps/api` | Real-time pipeline status events to `apps/web` |

External interfaces consumed:
- **Unstructured.io** (self-hosted) — PDF/DOCX extraction via HTTP API
- **LiteLLM Gateway** — provider-agnostic LLM calls (Bedrock / Anthropic / OpenAI)
- **OpenAI `text-embedding-3-small`** — 1536-dimension CV embeddings
- **Google Calendar API** — `freeBusy` queries and `events.insert`
- **AWS SES** — activation email dispatch
- **AWS S3** — CV file storage; presigned URL access

---

## Data Models

See [§3 Data Contracts & State Management](#3-data-contracts--state-management) for the full `AgentState` definition, Drizzle schema excerpts, and Zod schemas.

Summary of primary entities:

| Entity / Type | Location | Purpose |
|---------------|----------|---------|
| `AgentState` | `apps/agents/shared/state.py` | Shared pipeline state passed through all LangGraph nodes |
| `intake_applications` | `packages/db/schema.ts` | Stores raw intake form submissions and screening lifecycle |
| `invite_tokens` | `packages/db/schema.ts` | Single-use HMAC-SHA256 tokens for candidate activation |
| `candidates_profiles` | `packages/db/schema.ts` | Activated candidate profiles with CV entities (JSONB) |
| `cv_embeddings` | `packages/db/schema.ts` | pgvector `vector(1536)` embeddings per candidate |
| `job_match_records` | `packages/db/schema.ts` | Persisted match scores and explainability breakdowns |
| `IntakeApplicationSchema` | `packages/types/src/intake.ts` | Zod — validated intake form payload |
| `JobMatchResultSchema` | `packages/types/src/intake.ts` | Zod — match result with scores and skill arrays |
| `CoachRecommendationSchema` | `packages/types/src/intake.ts` | Zod — structured coaching output |

PII-annotated columns (`email`, `phone`, `cv_raw_text`, `full_name`) are marked with `// PII` in the Drizzle schema and are subject to sanitization before any external LLM forwarding.

---

## 1. Architecture Overview

### 1.1 System Topology

The platform is composed of four runtime tiers communicating over defined contracts:

```
┌─────────────────────────────────────────────────────────────┐
│  apps/web  (Next.js 14 App Router)                          │
│  Intake Portal · Candidate Dashboard · Recruiter Search     │
└──────────────────────┬──────────────────────────────────────┘
                       │ tRPC (internal) / REST /v1 (external)
┌──────────────────────▼──────────────────────────────────────┐
│  apps/api  (Fastify 4 + Auth.js v5)                         │
│  Intake Service · Token Service · Calendar Service          │
│  BullMQ workers → agent job queue                           │
└──────────────────────┬──────────────────────────────────────┘
                       │ HTTP tool invocations (OpenAPI schemas)
┌──────────────────────▼──────────────────────────────────────┐
│  apps/agents  (LangGraph StateGraph — Python 3.12)          │
│  Supervisor → PII Sanitizer → Specialized Agents            │
└──────────────────────┬──────────────────────────────────────┘
                       │ Drizzle ORM / pgvector
┌──────────────────────▼──────────────────────────────────────┐
│  packages/db  (PostgreSQL 16 + pgvector)                    │
│  intake_applications · invite_tokens · candidates           │
│  job_listings · job_match_records · cv_embeddings           │
└─────────────────────────────────────────────────────────────┘
```

Real-time pipeline status events flow from `apps/agents` → `apps/api` → `apps/web` via Socket.IO.

---

### 1.2 LangGraph StateGraph Pipeline (Supervisor Pattern)

Every user-initiated career query enters and exits through the Supervisor Agent. No specialized agent is addressable directly from the API layer.

```
                     ┌──────────────────┐
  API request ──────▶│  supervisor_node  │
                     └────────┬─────────┘
                              │ intent classification
              ┌───────────────┼───────────────┐
              ▼               ▼               ▼
    ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
    │  cv_analysis  │  │ job_matching │  │ career_coach │
    │     _node     │  │    _node     │  │    _node     │
    └──────┬───────┘  └──────┬───────┘  └──────┬───────┘
           │                 │                  │
           └─────────────────┴──────────────────┘
                             │
                     ┌───────▼────────┐
                     │  pii_sanitizer │  ← runs before ANY external LLM call
                     │     _node      │
                     └───────┬────────┘
                             │
                     ┌───────▼────────┐
                     │  LiteLLM GW    │  (Bedrock / Anthropic / OpenAI)
                     └───────┬────────┘
                             │
                     ┌───────▼────────┐
                     │  response      │
                     │  aggregator    │
                     └────────────────┘
```

**Execution budget:** Each specialized node is wrapped in a timeout decorator enforcing an 8-second ceiling (REQ-4 / NFR-1). On breach the supervisor activates the fallback path and sets `state.degraded = True`.

**PII Sanitization gate (NFR-2):** `pii_sanitizer_node` executes after every specialized agent completes and before the LiteLLM gateway is invoked. It redacts fields tagged `// PII` in the schema (see §3.2).

---

## 2. Agent Topology & Responsibilities

### 2.1 Supervisor Agent

**Module:** `apps/agents/supervisor/supervisor_node.py`

| Concern | Detail |
|---------|--------|
| Intent classification | Calls an LLM classifier with a structured prompt to emit one of: `cv_analysis`, `job_matching`, `career_coaching`, `intake_status`. |
| Routing | Conditionally edges to the target specialized node via `StateGraph.add_conditional_edges`. |
| Timeout watchdog | Each delegated node invocation is wrapped with `asyncio.wait_for(node_fn(state), timeout=8.0)`. On `asyncio.TimeoutError` the supervisor catches, sets `state.degraded = True`, records `state.error_context`, and routes to the response aggregator. |
| Fallback path | On timeout or unhandled exception: constructs a partial response from whatever partial data exists in `AgentState`, emits a degradation log, and returns. Never surfaces a raw exception to the API layer. |
| OpenTelemetry | Emits a root span `supervisor.route` with attributes: `agent.name`, `run_id`, `session_id`, `input_tokens`, `intent`. |

---

### 2.2 Intake & Calendar Integration Service

**Module:** `apps/api/services/intake.service.ts` + `apps/api/services/calendar.service.ts`

This boundary lives in the API tier, not the agent tier — it is a Fastify service, not a LangGraph node.

| Concern | Detail |
|---------|--------|
| Intake submission | Validates intake form payload via Zod `IntakeApplicationSchema`. Persists record with status `pending_review`. Enqueues a BullMQ job `cv.prelim_score` for async pre-screening. |
| Calendar slot fetch | Calls Google Calendar API (OAuth 2.0 service account) to query `freeBusy` for the admin's calendar within a configurable `SCREENING_WINDOW_DAYS`. Returns ISO 8601 slot list. |
| Slot reservation | Creates a Google Calendar event with `attendees: [applicant_email, admin_email]` and a Google Meet link. Stores `calendar_event_id` on the `intake_applications` record. |
| Auto-approval worker | BullMQ worker `intake.auto_approve`: reads `auto_approval_enabled` config flag. If enabled and `prelim_score >= 0.75`, transitions application to `approved` and triggers token generation. |
| Token issuance | Calls `TokenService.issue()` which generates an HMAC-SHA256 token, stores a hashed copy with a 72-hour expiry in `invite_tokens`, and dispatches an activation email via SES. |

---

### 2.3 CV Analysis Agent

**Module:** `apps/agents/cv_analysis/cv_analysis_node.py`

| Concern | Detail |
|---------|--------|
| Document extraction | Calls Unstructured.io (self-hosted) HTTP API with the raw S3 presigned URL. Receives chunked element objects (Title, NarrativeText, ListItem). |
| Entity tagging | Sends extracted text through an LLM prompt requesting structured JSON with keys: `skills[]`, `experience[]`, `education[]`. Prompt instructs the model to preserve Hebrew tokens as-is and tag language per entity. |
| Bilingual schema | Each entity carries `{ value: string, language: "en" | "he" | "mixed" }`. |
| Embedding generation | Calls `text-embedding-3-small` via LiteLLM. Stores the resulting vector in `cv_embeddings.embedding` (pgvector `vector(1536)`). |
| Output | Writes `CVAnalysisResult` into `AgentState.cv_analysis_result` and persists structured entities to `candidates.profile_entities` (JSONB). |
| SLA | Total node execution must complete within 5 seconds. If Unstructured.io exceeds 4 seconds, the node aborts and sets `state.degraded = True`. |
| OpenTelemetry | Span `cv_analysis.extract` with `agent.name=cv_analysis`, `run_id`, `session_id`, `input_tokens`, `file_size_bytes`. |

---

### 2.4 Job Matching Agent

**Module:** `apps/agents/job_matching/job_matching_node.py`

**Hybrid scoring formula:**

```
final_score = α × cosine_similarity(cv_embedding, job_embedding)
            + β × (|matched_skills| / |required_skills|)
```

Default weights: `α = 0.6`, `β = 0.4`. Configurable via environment variable `MATCHING_ALPHA` / `MATCHING_BETA`.

| Concern | Detail |
|---------|--------|
| Vector retrieval | Issues an `ivfflat`-indexed pgvector query: `ORDER BY embedding <=> $cv_vec LIMIT 50`. |
| Skill intersection | For the top-50 candidates, computes set intersection of `candidate.skills[]` vs `job.required_skills[]`. |
| Final ranking | Applies hybrid formula, sorts descending, returns top-N (default 10). |
| Explainability | For each result constructs `ExplainabilityBreakdown`: `matched_skills[]`, `missing_skills[]`, `vector_score`, `skill_score`, `final_score`. |
| Output | Writes `JobMatchResult[]` into `AgentState.job_match_results`. |
| OpenTelemetry | Span `job_matching.rank` with `agent.name=job_matching`, `run_id`, `session_id`, `input_tokens`, `candidates_evaluated`. |

---

### 2.5 Career Coach Agent

**Module:** `apps/agents/career_coach/career_coach_node.py`

| Concern | Detail |
|---------|--------|
| Gap analysis | Receives `AgentState.job_match_results[0]` (highest-ranked job) and `AgentState.cv_analysis_result`. Constructs a structured LLM prompt requesting: keyword gaps, formatting recommendations, and technology upskilling paths. |
| Output schema | `CoachRecommendation`: `keyword_gaps[]`, `formatting_fixes[]`, `skill_gaps[]`, `upskilling_resources[]`. |
| State write | Writes result into `AgentState.coach_recommendation`. |
| OpenTelemetry | Span `career_coach.advise` with `agent.name=career_coach`, `run_id`, `session_id`, `input_tokens`. |

---

## 3. Data Contracts & State Management

### 3.1 AgentState (shared pipeline state)

```python
# apps/agents/shared/state.py
from typing import TypedDict, Optional
from dataclasses import dataclass, field

class AgentState(TypedDict):
    # --- Request context ---
    run_id: str                          # OpenTelemetry correlation ID
    session_id: str
    user_id: str
    intent: str                          # "cv_analysis" | "job_matching" | "career_coaching"

    # --- Pipeline control ---
    degraded: bool                       # True if any node timed out or failed
    error_context: Optional[str]         # Human-readable degradation reason

    # --- CV Analysis ---
    cv_s3_key: Optional[str]             # S3 object key for raw CV file
    cv_raw_text: Optional[str]           # PII — sanitized before LLM forwarding
    cv_analysis_result: Optional[dict]   # CVAnalysisResult

    # --- Job Matching ---
    job_match_results: list[dict]        # JobMatchResult[]

    # --- Career Coach ---
    coach_recommendation: Optional[dict] # CoachRecommendation

    # --- Response ---
    final_response: Optional[dict]       # Aggregated output to API layer
    partial_response: Optional[dict]     # Populated when degraded=True
```

---

### 3.2 Drizzle Schema — `packages/db/schema.ts` (excerpts)

```typescript
// intake_applications
export const intakeApplications = pgTable('intake_applications', {
  id:               uuid('id').primaryKey().defaultRandom(),
  email:            text('email').notNull(),                     // PII
  full_name:        text('full_name').notNull(),                 // PII
  phone:            text('phone'),                               // PII
  cv_s3_key:        text('cv_s3_key').notNull(),
  prelim_score:     numeric('prelim_score', { precision: 5, scale: 4 }),
  status:           text('status').notNull().default('pending_review'),
  // status enum: 'pending_review' | 'approved' | 'rejected'
  calendar_event_id: text('calendar_event_id'),
  auto_approved:    boolean('auto_approved').notNull().default(false),
  created_at:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deleted_at:       timestamp('deleted_at', { withTimezone: true }),
});

// invite_tokens
export const inviteTokens = pgTable('invite_tokens', {
  id:               uuid('id').primaryKey().defaultRandom(),
  application_id:   uuid('application_id').notNull()
                      .references(() => intakeApplications.id),
  token_hash:       text('token_hash').notNull().unique(), // HMAC-SHA256 hex digest
  expires_at:       timestamp('expires_at', { withTimezone: true }).notNull(),
  consumed_at:      timestamp('consumed_at', { withTimezone: true }),
  created_at:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// candidates
export const candidates = pgTable('candidates_profiles', {
  id:               uuid('id').primaryKey().defaultRandom(),
  user_id:          uuid('user_id').notNull().unique(),
  email:            text('email').notNull().unique(),             // PII
  phone:            text('phone'),                               // PII
  cv_raw_text:      text('cv_raw_text'),                         // PII
  profile_entities: jsonb('profile_entities'),                   // CVAnalysisResult
  employment_status: text('employment_status').notNull().default('actively_seeking'),
  // status enum: 'actively_seeking' | 'employed_placed' | 'alumni_peer'
  placement_date:   timestamp('placement_date', { withTimezone: true }),
  alumni_opt_in:    boolean('alumni_opt_in').notNull().default(false),
  created_at:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deleted_at:       timestamp('deleted_at', { withTimezone: true }),
});

// cv_embeddings
export const cvEmbeddings = pgTable('cv_embeddings', {
  id:               uuid('id').primaryKey().defaultRandom(),
  candidate_id:     uuid('candidate_id').notNull()
                      .references(() => candidates.id),
  embedding:        vector('embedding', { dimensions: 1536 }).notNull(),
  model_version:    text('model_version').notNull().default('text-embedding-3-small'),
  created_at:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// job_match_records
export const jobMatchRecords = pgTable('job_match_records', {
  id:               uuid('id').primaryKey().defaultRandom(),
  candidate_id:     uuid('candidate_id').notNull()
                      .references(() => candidates.id),
  job_listing_id:   uuid('job_listing_id').notNull(),
  vector_score:     numeric('vector_score', { precision: 6, scale: 5 }).notNull(),
  skill_score:      numeric('skill_score',  { precision: 6, scale: 5 }).notNull(),
  final_score:      numeric('final_score',  { precision: 6, scale: 5 }).notNull(),
  matched_skills:   jsonb('matched_skills').notNull().default([]),
  missing_skills:   jsonb('missing_skills').notNull().default([]),
  run_id:           text('run_id').notNull(),
  created_at:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
```

---

### 3.3 Zod Schemas — `packages/types/src/intake.ts`

```typescript
import { z } from 'zod';

export const IntakeApplicationSchema = z.object({
  full_name:  z.string().min(2).max(120),
  email:      z.string().email(),
  phone:      z.string().regex(/^\+?[0-9\s\-]{7,20}$/).optional(),
  cv_file:    z.object({
    mime_type: z.enum(['application/pdf',
                       'application/vnd.openxmlformats-officedocument'
                       + '.wordprocessingml.document']),
    size_bytes: z.number().int().max(10 * 1024 * 1024), // 10 MB ceiling
    s3_key:    z.string(),
  }),
  domain_tags: z.array(z.string()).max(10).optional(),
});

export const InviteTokenSchema = z.object({
  token_hash:     z.string().length(64),    // 256-bit hex
  application_id: z.string().uuid(),
  expires_at:     z.string().datetime(),
  consumed_at:    z.string().datetime().nullable(),
});

export const SlotReservationSchema = z.object({
  application_id: z.string().uuid(),
  slot_start:     z.string().datetime(),    // ISO 8601
  slot_end:       z.string().datetime(),
  timezone:       z.string(),              // IANA tz string
});

export const JobMatchResultSchema = z.object({
  job_listing_id:  z.string().uuid(),
  job_title:       z.string(),
  company_name:    z.string(),
  vector_score:    z.number().min(0).max(1),
  skill_score:     z.number().min(0).max(1),
  final_score:     z.number().min(0).max(1),
  matched_skills:  z.array(z.string()),
  missing_skills:  z.array(z.string()),
});

export const CoachRecommendationSchema = z.object({
  keyword_gaps:         z.array(z.string()),
  formatting_fixes:     z.array(z.string()),
  skill_gaps:           z.array(z.string()),
  upskilling_resources: z.array(z.object({
    skill:  z.string(),
    url:    z.string().url().optional(),
    label:  z.string(),
  })),
});

export type IntakeApplication   = z.infer<typeof IntakeApplicationSchema>;
export type InviteToken         = z.infer<typeof InviteTokenSchema>;
export type SlotReservation     = z.infer<typeof SlotReservationSchema>;
export type JobMatchResult      = z.infer<typeof JobMatchResultSchema>;
export type CoachRecommendation = z.infer<typeof CoachRecommendationSchema>;
```

---

## 4. Sequence Flow

End-to-end trace: Candidate Intake → Screening Approval → Magic Token → CV Parsing → Hybrid Matching.

```mermaid
sequenceDiagram
    actor Applicant
    participant Portal as apps/web<br/>(Intake Portal)
    participant API as apps/api<br/>(Fastify)
    participant GCal as Google Calendar API
    participant Queue as BullMQ
    participant S3 as AWS S3
    participant Agents as apps/agents<br/>(LangGraph)
    participant LLM as LiteLLM Gateway
    participant DB as PostgreSQL + pgvector

    Applicant->>Portal: Submit intake form + CV upload
    Portal->>S3: PUT cv file (presigned URL)
    Portal->>API: POST /v1/intake/applications
    API->>DB: INSERT intake_applications (status=pending_review)
    API->>GCal: freeBusy query → available slots
    API-->>Portal: 201 { application_id, available_slots[] }
    Applicant->>Portal: Select interview slot
    Portal->>API: POST /v1/intake/applications/:id/reserve-slot
    API->>GCal: events.insert (applicant + admin, Meet link)
    API->>DB: UPDATE intake_applications SET calendar_event_id
    API-->>Portal: 200 { event_id, invite_sent: true }

    Note over API,Queue: Async pre-screening worker

    API->>Queue: Enqueue job cv.prelim_score { application_id }
    Queue->>Agents: invoke cv_analysis_node (prelim mode)
    Agents->>S3: GET cv file
    Agents->>LLM: embed CV text → vector
    Agents->>DB: SELECT job_listings (top-5 prelim match)
    Agents-->>Queue: prelim_score (0.0–1.0)
    Queue->>DB: UPDATE intake_applications SET prelim_score

    alt auto_approval_enabled AND prelim_score >= 0.75
        Queue->>DB: UPDATE status = approved, auto_approved = true
    else
        Queue-->>API: Notify admin dashboard (Socket.IO)
        Note over API: Admin reviews → manual approve/reject
        API->>DB: UPDATE status = approved | rejected
    end

    DB-->>API: status = approved (trigger)
    API->>DB: INSERT invite_tokens (HMAC-SHA256, expires_at = now+72h)
    API->>Applicant: Email: activation link + token

    Applicant->>Portal: GET /activate?token=<raw_token>
    Portal->>API: POST /v1/auth/activate { token, password }
    API->>DB: SELECT invite_tokens WHERE token_hash = HMAC(token)
    API->>DB: ASSERT expires_at > now AND consumed_at IS NULL
    API->>DB: INSERT candidates (user_id, email, status=actively_seeking)
    API->>DB: UPDATE invite_tokens SET consumed_at = now
    API-->>Portal: 200 { access_token (JWT), candidate_id }

    Note over Portal,Agents: Full CV analysis on activation

    Portal->>API: POST /v1/agents/run { intent: cv_analysis }
    API->>Queue: Enqueue agent job { candidate_id, intent }
    Queue->>Agents: invoke supervisor_node
    Agents->>Agents: pii_sanitizer_node (redact cv_raw_text fields)
    Agents->>S3: GET cv file
    Agents->>LLM: Unstructured.io extract → entity tagging prompt
    LLM-->>Agents: { skills[], experience[], education[] }
    Agents->>LLM: text-embedding-3-small → vector(1536)
    Agents->>DB: INSERT cv_embeddings
    Agents->>DB: UPDATE candidates SET profile_entities

    Note over Agents,DB: Hybrid job matching

    Agents->>DB: pgvector ANN query (LIMIT 50) → top-50 jobs
    Agents->>Agents: skill intersection scoring (α=0.6, β=0.4)
    Agents->>DB: INSERT job_match_records (top-10)
    Agents-->>API: JobMatchResult[] + ExplainabilityBreakdown[]
    API-->>Portal: Render matched jobs with skill gap breakdown
```

---

## 5. Error Handling & Graceful Degradation

### 5.1 Timeout Circuit Breaker

Every specialized agent node is wrapped at the LangGraph node level:

```
node execution budget = 8 000 ms
│
├── 0 ms        Node invoked, OTel span started
├── < 8 000 ms  Node completes → result written to AgentState
└── ≥ 8 000 ms  asyncio.TimeoutError raised
                  → state.degraded = True
                  → state.error_context = "<node_name>: execution timeout"
                  → OTel span status = ERROR, attribute degraded=true
                  → route to response_aggregator_node
```

The response aggregator constructs a `partial_response` from whatever fields in `AgentState` are non-null at the time of degradation.

### 5.2 Partial Response Contract

When `state.degraded = True` the API layer returns HTTP 200 with a degradation envelope rather than a 500:

```
{
  "degraded": true,
  "degradation_reason": "<human-readable context>",
  "partial_data": {
    "cv_analysis":        <result if available, else null>,
    "job_matches":        <result if available, else []>,
    "coach_recommendation": <result if available, else null>
  },
  "run_id": "<trace correlation id>"
}
```

### 5.3 Error Classification Table

| Error Condition | State Mutation | HTTP Response | Retry Eligible |
|-----------------|---------------|---------------|----------------|
| Specialized agent timeout | `degraded=True`, `error_context` set | 200 (partial) | Yes — via BullMQ retry |
| Unstructured.io unavailable | `degraded=True` | 200 (partial, no CV analysis) | Yes |
| pgvector query failure | `degraded=True` | 200 (partial, no matches) | Yes |
| LiteLLM all providers fail | `degraded=True` | 200 (partial) | Yes |
| Invalid invite token | No state mutation | 401 Unauthorized | No |
| CV file exceeds 10 MB | No state mutation | 422 Unprocessable Entity | No — user action required |
| Token already consumed | No state mutation | 409 Conflict | No |
| Token expired | No state mutation | 410 Gone | No — re-issue required |

### 5.4 Idempotency

All BullMQ jobs carry an `idempotency_key = sha256(candidate_id + intent + date_hour)`. Re-enqueued jobs within the same hour window are deduplicated at the queue layer.

---

## 6. Security, PII & Audit

### 6.1 Encryption Layers

| Layer | Mechanism |
|-------|-----------|
| Data at rest | RDS AES-256 storage encryption (enforced at Terraform module level) |
| Data in transit | TLS 1.3 enforced on all ALB listeners and inter-service calls |
| S3 CV files | SSE-S3 (AES-256) on all objects; bucket policy denies non-HTTPS access |
| Invite tokens | Only the HMAC-SHA256 digest is persisted; raw token never stored |
| JWT sessions | RS256-signed, 1-hour access token + 7-day rotating refresh token |

### 6.2 PII Masking Rules

PII fields are defined by the `// PII` annotation in the Drizzle schema. The `pii_sanitizer_node` applies the following transforms before any `AgentState` slice is forwarded to an external LLM API:

| Field | Masking Strategy |
|-------|-----------------|
| `cv_raw_text` | Named-entity replacement: `[NAME]`, `[EMAIL]`, `[PHONE]`, `[ADDRESS]` |
| `email` | Replace with `[EMAIL_REDACTED]` |
| `phone` | Replace with `[PHONE_REDACTED]` |
| `full_name` | Replace with `[NAME_REDACTED]` |

The sanitizer uses a deterministic regex + spaCy NER pass (multilingual `xx_ent_wiki_sm` model). Sanitized output is written to a separate `AgentState` field (`cv_sanitized_text`) and is the only text field forwarded externally.

### 6.3 Token Security

- Token generation: `hmac.new(SECRET_KEY, uuid4().bytes + expires_at_bytes, sha256).hexdigest()`.
- `SECRET_KEY` sourced exclusively from AWS Secrets Manager; never in environment variables or source.
- Token stored in `invite_tokens.token_hash` (64-char hex); raw token transmitted once via SES and discarded.
- On activation: server recomputes the HMAC from the submitted raw token and performs a constant-time comparison against the stored hash.
- Single-use enforced: DB UPDATE sets `consumed_at`; subsequent requests receive 409 Conflict.

### 6.4 OpenTelemetry Trace Propagation (NFR-3)

Every node and service boundary emits a structured OTel span. Minimum required attributes per span:

| Attribute | Source |
|-----------|--------|
| `agent.name` | Node identifier string |
| `run_id` | `AgentState.run_id` (W3C `traceparent` propagated via HTTP headers) |
| `session_id` | `AgentState.session_id` |
| `input_tokens` | LiteLLM callback |
| `event.type` | One of: `agent_invoke`, `intake_submit`, `status_transition`, `token_redeem` |
| `pii_sanitized` | Boolean — whether PII sanitizer ran before this span |

Spans are exported to LangSmith (agent traces) and an OpenTelemetry Collector sidecar (infrastructure traces → Grafana). All intake submissions, status transitions (`pending_review → approved → activated → employed_placed`), and token redemptions emit a dedicated audit span with `event.type=status_transition` or `event.type=token_redeem`.

### 6.5 Role-Based Access Control Boundaries

| Role | Permitted Operations |
|------|---------------------|
| `applicant` (unauthenticated) | Submit intake form; view own slot calendar; consume own invite token |
| `candidate` | Read/update own profile; request matching and coaching; update placement status |
| `admin` | Read all intake records; approve/reject; toggle auto-approval; issue/revoke tokens |
| `recruiter` | Search active candidate profiles; view explainability breakdowns (no PII) |
| `alumni` | Same as `candidate` (read-only job panel); opt into peer network; share referral links |

RBAC is enforced at the Fastify route middleware layer using Auth.js v5 session claims. Recruiter-facing endpoints strip all `// PII`-annotated fields from serialized responses before transmission.

---

## 7. Deployment & Infrastructure Notes

| Concern | Decision |
|---------|----------|
| Container runtime | Docker + ECS Fargate — separate task definitions for `web`, `api`, `agents` |
| Agent service scaling | `apps/agents` scales on BullMQ queue depth (target: < 50 jobs per instance) |
| Google Calendar integration | Service-account credentials stored in AWS Secrets Manager; scoped to `calendar.events` and `calendar.freebusy` |
| pgvector index | `ivfflat` with `lists = 100`; benchmark against expected CV corpus size before `main` merge |
| Redis (BullMQ) | ElastiCache Serverless; TLS-enabled; used for job queue and Socket.IO adapter |
| Secrets | All runtime secrets via AWS Secrets Manager; zero secrets in source or environment variable plaintext |
| CI gate | `pnpm lint && pnpm typecheck && pnpm test` must pass; migration files required on schema changes |


---

## Correctness Properties

These invariants must hold at all times across the pipeline:

### Property 1: Supervisor Exclusivity

**Validates: Requirements 4.1**

Every agent request enters through `supervisor_node`. No specialized node (`cv_analysis_node`, `job_matching_node`, `career_coach_node`) is invoked directly from the API layer. Conditional edges in the LangGraph `StateGraph` are the only permitted routing mechanism.

### Property 2: PII Gate

**Validates: Requirements 4.3**

`pii_sanitizer_node` runs before any `AgentState` slice containing `cv_raw_text`, `email`, or `phone` is forwarded to an external LLM API. `cv_sanitized_text` is the only text field transmitted externally; `cv_raw_text` is never included in any LiteLLM payload.

### Property 3: Execution Budget

**Validates: Requirements 4.2**

Each specialized node completes within 8 000 ms. On timeout, `state.degraded = True` is set and a partial response is returned — never a raw 500. The CV analysis node has a tighter 5 000 ms ceiling; the Unstructured.io sub-call is aborted at 4 000 ms.

### Property 4: Score Bounds

**Validates: Requirements 5.1**

`vector_score`, `skill_score`, and `final_score` are always in [0.0, 1.0]. Hybrid weights must sum to 1.0 (`α + β = 1`). Any configuration where `α + β ≠ 1` is rejected at startup via environment variable validation.

### Property 5: Single-Use Tokens

**Validates: Requirements 2.3**

An invite token may be consumed exactly once. After consumption, `consumed_at` is non-null and subsequent redemption attempts return 409 Conflict. The `consumed_at` timestamp is set atomically in the same DB transaction that creates the `candidates_profiles` record.

### Property 6: Token Expiry

**Validates: Requirements 2.4**

Tokens with `expires_at < now()` are rejected with 410 Gone regardless of `consumed_at`. Expiry is evaluated server-side using the database clock, not the client's submitted timestamp.

### Property 7: Idempotent Jobs

**Validates: Requirements 4.2**

BullMQ jobs are deduplicated within the same hour window via `idempotency_key = sha256(candidate_id + intent + date_hour)`. Duplicate enqueues within that window do not produce duplicate agent runs.

### Property 8: Soft Deletes

**Validates: Requirements 5.2, 6.1**

No user-facing entity row is hard-deleted; `deleted_at` is set instead. All queries on `intake_applications` and `candidates_profiles` must include a `WHERE deleted_at IS NULL` predicate by default. The Drizzle query builder base queries must enforce this filter.

### Property 9: No Raw SQL

**Validates: Requirements 1.1, 2.1, 3.1, 4.1, 5.1**

All database access uses the Drizzle query builder or prepared statements. No template-string SQL appears in application code. This is enforced via code review and an ESLint rule that flags template-literal usage in DB service files.

### Property 10: Placement Status Transition

**Validates: Requirements 6.1, 6.2**

When a candidate's `employment_status` is updated to `employed_placed`, the `placement_date` is set atomically in the same DB transaction. Active job alert notifications are suspended for that candidate, and the profile reflects the "Hasoub Alumni" badge. If `alumni_opt_in` is true, the candidate appears in the community directory and referral link sharing is enabled. Status transitions are one-directional for the placement step — a placed candidate cannot revert to `actively_seeking` without an explicit admin action.

---

## Error Handling

See [§5 Error Handling & Graceful Degradation](#5-error-handling--graceful-degradation) for the full timeout circuit breaker design, partial response contract, and error classification table.

Summary of the strategy:

- **Timeout → degraded partial response.** Any node that exceeds its budget sets `state.degraded = True` and populates `state.error_context`. The `response_aggregator_node` assembles whatever partial results exist and the API returns HTTP 200 with a `degraded: true` envelope — never a 500.
- **Infrastructure failures (Unstructured.io, pgvector, LiteLLM).** All treated as transient; the degradation path activates and BullMQ retries the job automatically.
- **Client errors (invalid token, file too large, expired token, already-consumed token).** Returned as 4xx with no state mutation and no retry.
- **Error domain classes.** All thrown errors are wrapped in typed domain error classes carrying a `correlation_id` (`run_id`) for structured logging and OTel span correlation.
- **Structured logging.** Every error log line includes `run_id`, `user_id`, `agent_name`, and `error.type` (Pino JSON format).
- **No swallowed exceptions.** Catch blocks either re-throw wrapped errors or route to the graceful degradation path; they never silently discard the exception.

---

## Testing Strategy

| Layer | Tool | Scope |
|-------|------|-------|
| Unit | Vitest (TS) / pytest (Python) | Individual service methods, Zod schema validation, hybrid scoring formula, token HMAC logic, PII sanitizer regex |
| Integration | Vitest + testcontainers (Postgres) | Drizzle query builder against a real Postgres instance; BullMQ worker enqueue/consume cycle; intake service end-to-end |
| Agent node | pytest + LangGraph test harness | Each LangGraph node in isolation with a mocked `AgentState`; assert correct state mutations, degraded-path activation, OTel span emission |
| API contract | Vitest + Fastify `inject` | All REST `/v1/` endpoints; assert response shapes, status codes, and RBAC enforcement per role |
| E2E | Playwright | Candidate intake form submission → slot selection → activation email link → CV analysis dashboard render |
| Load / SLA | k6 | CV-to-recommendations p95 latency ≤ 4 s under sustained concurrency; agent error rate < 2 % |

**Key test scenarios:**

1. Happy-path intake → auto-approval (prelim_score ≥ 0.75) → token email → activation → CV analysis → top-10 job matches rendered.
2. Manual-approval path: prelim_score < 0.75 → admin dashboard notification → admin approves → token issued.
3. Timeout degradation: mock `cv_analysis_node` to sleep > 8 s; assert `state.degraded = True`, HTTP 200 partial envelope, OTel span `status = ERROR`.
4. Token edge cases: expired token → 410; already-consumed token → 409; tampered token (HMAC mismatch) → 401.
5. PII gate: assert `cv_raw_text` is never present in the payload captured by the LiteLLM mock; only `cv_sanitized_text` is forwarded.
6. Hybrid score bounds: parametric tests across α/β weight configurations assert `final_score ∈ [0, 1]` for all inputs.
7. Bilingual CV: Hebrew-only and mixed EN/HE CVs; assert entity language tags are `"he"` or `"mixed"` and Hebrew tokens are preserved verbatim.
