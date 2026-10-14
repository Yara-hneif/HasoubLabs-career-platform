# Implementation Plan

## Overview

Sequenced atomic implementation checklist for the Candidate Matching feature. Each task maps to one or more requirements and must satisfy its Definition of Done (DoD) before the next dependent task begins.

The work is split across seven phases — database foundation, API services, agent shared state, specialized agent nodes, real-time event wiring, frontend, and observability — each phase building on the outputs of the previous one. All phases target the `dev` integration branch; tasks within a phase that have no mutual dependencies may be parallelised across developers.

## Tasks

---

## Phase 1 — Database & Shared Foundation

- [ ] **T-01** Create Drizzle schema for `intake_applications` table
  - Columns: `id`, `email` (PII), `full_name` (PII), `phone` (PII), `cv_s3_key`, `prelim_score`, `status`, `calendar_event_id`, `auto_approved`, `created_at`, `deleted_at`
  - _Depends on:_ none
  - _DoD:_ Migration file committed to `packages/db/migrations/`; `pnpm typecheck` passes; all FK columns indexed.

- [ ] **T-02** Create Drizzle schema for `invite_tokens` table
  - Columns: `id`, `application_id` (FK → `intake_applications`), `token_hash`, `expires_at`, `consumed_at`, `created_at`
  - _Depends on:_ T-01
  - _DoD:_ Migration file committed; unique index on `token_hash`; FK index on `application_id`.

- [ ] **T-03** Create Drizzle schema for `candidates_profiles` table
  - Columns: `id`, `user_id`, `email` (PII), `phone` (PII), `cv_raw_text` (PII), `profile_entities`, `employment_status`, `placement_date`, `alumni_opt_in`, `created_at`, `deleted_at`
  - _Depends on:_ none
  - _DoD:_ Migration file committed; `// PII` comments on PII columns; `deleted_at` soft-delete column present.

- [ ] **T-04** Create Drizzle schema for `cv_embeddings` and `job_match_records` tables
  - `cv_embeddings`: `id`, `candidate_id` (FK), `embedding` (`vector(1536)`), `model_version`, `created_at`
  - `job_match_records`: `id`, `candidate_id` (FK), `job_listing_id`, `vector_score`, `skill_score`, `final_score`, `matched_skills`, `missing_skills`, `run_id`, `created_at`
  - _Depends on:_ T-03
  - _DoD:_ Migration file committed; `pgvector` extension enabled in migration; FK indexes present; `pnpm typecheck` passes.

- [ ] **T-05** Define Zod schemas in `packages/types/src/intake.ts`
  - Export: `IntakeApplicationSchema`, `InviteTokenSchema`, `SlotReservationSchema`, `JobMatchResultSchema`, `CoachRecommendationSchema` and their inferred TypeScript types
  - _Depends on:_ none
  - _DoD:_ All schemas compile under strict TypeScript; exported types are importable from `@hasoublabs/types`; `pnpm typecheck` passes.

---

## Phase 2 — API: Intake & Calendar Service

- [ ] **T-06** Implement `POST /v1/intake/applications` Fastify route
  - Validate body with `IntakeApplicationSchema`; upload CV to S3 via presigned URL; insert `intake_applications` record with `status = pending_review`; enqueue BullMQ job `cv.prelim_score`; call Google Calendar `freeBusy` and return available slots
  - _Depends on:_ T-01, T-05
  - _DoD:_ Returns HTTP 201 `{ application_id, available_slots[] }`; 422 on invalid payload or oversized file; integration-level test covers both paths.

- [ ] **T-07** Implement `POST /v1/intake/applications/:id/reserve-slot` Fastify route
  - Validate body with `SlotReservationSchema`; create Google Calendar event with Meet link; update `intake_applications.calendar_event_id`
  - _Depends on:_ T-06
  - _DoD:_ Returns HTTP 200 `{ event_id, invite_sent: true }`; calendar stub used in tests.

- [ ] **T-08** Implement BullMQ worker `intake.auto_approve`
  - Reads `auto_approval_enabled` config flag; if enabled and `prelim_score >= 0.75`, sets `status = approved` and `auto_approved = true`; otherwise emits Socket.IO notification to admin dashboard
  - _Depends on:_ T-06, T-10 (TokenService)
  - _DoD:_ Unit tests cover auto-approve path, manual-queue path, and threshold boundary (0.74 vs 0.75).

- [ ] **T-09** Implement `calendar.service.ts` — Google Calendar integration
  - `getAvailableSlots(adminCalendarId, windowDays)` → ISO 8601 slot list
  - `reserveSlot(slotStart, slotEnd, attendees)` → `{ eventId }`
  - _Depends on:_ none
  - _DoD:_ Service-account credentials read from AWS Secrets Manager (never hardcoded); unit tests mock the Google Calendar API client.

- [ ] **T-10** Implement `TokenService` — invite token generation and validation
  - `issue(applicationId, expiresInHours)`: generates HMAC-SHA256 token, persists hash to `invite_tokens`, dispatches activation email via SES
  - `redeem(rawToken)`: recomputes HMAC, constant-time comparison, asserts `expires_at > now` and `consumed_at IS NULL`, returns `application_id`; sets `consumed_at`
  - _Depends on:_ T-02
  - _DoD:_ `SECRET_KEY` sourced from AWS Secrets Manager only; unit tests cover: successful redemption, expired token (410), already-consumed token (409), invalid token (401).

- [ ] **T-11** Implement `POST /v1/auth/activate` Fastify route
  - Accept `{ token, password }`; call `TokenService.redeem()`; create `candidates` record; return JWT access token
  - _Depends on:_ T-03, T-10
  - _DoD:_ Returns HTTP 200 `{ access_token, candidate_id }` on success; all token-rejection scenarios return correct HTTP status codes per REQ-2 Gherkin scenarios.

---

## Phase 3 — Agent Layer: Shared State & Supervisor

- [ ] **T-12** Define `AgentState` TypedDict in `apps/agents/shared/state.py`
  - All fields from §3.1 of design; include `degraded`, `error_context`, `cv_sanitized_text`
  - _Depends on:_ none
  - _DoD:_ Module importable from all agent nodes; type annotations complete; `mypy --strict` passes.

- [ ] **T-13** Implement `pii_sanitizer_node` in `apps/agents/shared/pii_sanitizer_node.py`
  - Regex + spaCy `xx_ent_wiki_sm` NER pass; redact `[NAME]`, `[EMAIL]`, `[PHONE]`, `[ADDRESS]`; write to `state.cv_sanitized_text`; never mutate `cv_raw_text`
  - _Depends on:_ T-12
  - _DoD:_ Unit tests confirm PII tokens are replaced; `cv_raw_text` is unchanged in state; OTel span emitted with `pii_sanitized=true`.

- [ ] **T-14** Implement `supervisor_node` in `apps/agents/supervisor/supervisor_node.py`
  - LLM intent classifier → one of `cv_analysis | job_matching | career_coaching | intake_status`; conditional edges to specialized nodes; `asyncio.wait_for(node_fn, timeout=8.0)` wrapper; on `TimeoutError`: set `state.degraded = True`, route to `response_aggregator_node`
  - _Depends on:_ T-12, T-13
  - _DoD:_ Each intent routes to exactly one specialized node; timeout triggers degradation (unit test with mocked slow node); OTel span `supervisor.route` emitted with required attributes.

- [ ] **T-15** Implement `response_aggregator_node` in `apps/agents/shared/response_aggregator_node.py`
  - Constructs `final_response` or `partial_response` (when `state.degraded`) from available `AgentState` fields; applies degradation envelope schema from §5.2
  - _Depends on:_ T-12
  - _DoD:_ Degraded response always includes `run_id` and `degradation_reason`; non-degraded response includes all available result fields; unit tests cover both paths.

---

## Phase 4 — Agent Layer: Specialized Agents

- [ ] **T-16** Implement `cv_analysis_node` in `apps/agents/cv_analysis/cv_analysis_node.py`
  - Fetch CV from S3 presigned URL → Unstructured.io HTTP API (4 s sub-timeout) → LLM entity tagging prompt → bilingual entity schema → `text-embedding-3-small` embedding via LiteLLM → write to `AgentState` and persist to `candidates.profile_entities` + `cv_embeddings`
  - _Depends on:_ T-12, T-13, T-04
  - _DoD:_ Total node execution ≤ 5 s; Unstructured.io timeout sets `state.degraded = True`; Hebrew entity language tag preserved; OTel span `cv_analysis.extract` emitted; unit tests mock S3, Unstructured.io, and LiteLLM.

- [ ] **T-17** Implement `job_matching_node` in `apps/agents/job_matching/job_matching_node.py`
  - pgvector `ivfflat` ANN query (LIMIT 50) → skill intersection scoring → hybrid formula (`α=0.6`, `β=0.4`, configurable via env) → top-10 `JobMatchResult[]` with `ExplainabilityBreakdown` → write to `AgentState` and insert `job_match_records`
  - _Depends on:_ T-12, T-04, T-16
  - _DoD:_ Results sorted by `final_score` descending; `MATCHING_ALPHA` / `MATCHING_BETA` env vars respected; 10 rows inserted in `job_match_records`; OTel span `job_matching.rank` emitted; unit tests cover scoring formula and ranking order.

- [ ] **T-18** Implement `career_coach_node` in `apps/agents/career_coach/career_coach_node.py`
  - Receives top-ranked `JobMatchResult` + `CVAnalysisResult` from state; LLM prompt for `keyword_gaps`, `formatting_fixes`, `skill_gaps`, `upskilling_resources`; write `CoachRecommendation` to `AgentState.coach_recommendation`
  - _Depends on:_ T-12, T-13, T-17
  - _DoD:_ Output matches `CoachRecommendationSchema`; PII sanitizer ran before LLM call; OTel span `career_coach.advise` emitted; unit test mocks LiteLLM response.

---

## Phase 5 — API: Agent Invocation & Real-time Events

- [ ] **T-19** Implement `POST /v1/agents/run` Fastify route + BullMQ worker
  - Accepts `{ candidate_id, intent }`; enqueues agent job with idempotency key `sha256(candidate_id + intent + date_hour)`; worker invokes `supervisor_node` via LangGraph; streams status via Socket.IO
  - _Depends on:_ T-14, T-11
  - _DoD:_ Idempotent within the same hour window; Socket.IO emits pipeline status events; HTTP 202 returned immediately; integration test verifies job deduplication.

- [ ] **T-20** Implement candidate lifecycle endpoints
  - `PATCH /v1/candidates/:id/status` — update `employment_status` to `employed_placed`; set `placement_date`; suspend job alert notifications
  - `PATCH /v1/candidates/:id/alumni-opt-in` — set `alumni_opt_in = true`; enable referral link
  - _Depends on:_ T-11
  - _DoD:_ Status update reflects in DB; alumni directory listing query includes opted-in candidates; RBAC: only `candidate` role (own record) or `admin` may update status.

---

## Phase 6 — Frontend (Intake Portal & Candidate Dashboard)

- [ ] **T-21** Build Intake Portal pages in `apps/web`
  - `/intake` — multi-step form (personal details, CV upload, slot picker); calls `POST /v1/intake/applications` and `POST /v1/intake/applications/:id/reserve-slot`
  - _Depends on:_ T-06, T-07
  - _DoD:_ WCAG 2.1 AA; RTL layout switches for Hebrew; file size validated client-side before upload; error states render descriptive messages.

- [ ] **T-22** Build Activation page in `apps/web`
  - `/activate?token=<raw>` — password-set form; calls `POST /v1/auth/activate`; redirects to candidate dashboard on success
  - _Depends on:_ T-11
  - _DoD:_ Expired/consumed/invalid token states render correct error messages matching REQ-2 Gherkin scenarios; WCAG 2.1 AA.

- [ ] **T-23** Build Candidate Dashboard — Job Matches panel
  - Displays `JobMatchResult[]` with `ExplainabilityBreakdown`; matched skills highlighted; missing skills listed with gap-close suggestions from `CoachRecommendation`
  - _Depends on:_ T-17, T-18, T-19
  - _DoD:_ RTL layout for Hebrew; match score and skill breakdowns visible per result; loading and degraded-state UI handled.

- [ ] **T-24** Build Admin Dashboard — Intake review panel
  - Lists `pending_review` applications; approve / reject actions; auto-approval toggle; Socket.IO subscription for real-time new-application notifications
  - _Depends on:_ T-08, T-19
  - _DoD:_ RBAC enforced (admin role only); auto-approval toggle persists config; real-time notification renders without page refresh.

---

## Phase 7 — Observability & Security Hardening

- [ ] **T-25** Add OpenTelemetry instrumentation to all agent nodes
  - Each node must emit a span with: `agent.name`, `run_id`, `session_id`, `input_tokens`, and node-specific attributes per §6.4 of design
  - _Depends on:_ T-14, T-16, T-17, T-18
  - _DoD:_ Spans visible in LangSmith; `pii_sanitized` attribute present on all spans that follow `pii_sanitizer_node`; no PII values appear in span attributes.

- [ ] **T-26** Add Prometheus metrics endpoint to `apps/api`
  - Expose `/metrics`; instrument: `intake_submissions_total`, `agent_run_duration_seconds` (histogram), `agent_errors_total`, `token_activations_total`
  - _Depends on:_ T-06, T-19
  - _DoD:_ Metrics endpoint returns valid Prometheus text format; Grafana dashboard definition committed under `infra/grafana/`.

- [ ] **T-27** Security review: RBAC middleware, PII stripping, and token hardening
  - Verify Auth.js v5 session claims enforced on all protected routes; confirm recruiter endpoints strip PII-annotated fields; validate constant-time token comparison; confirm `SECRET_KEY` sourced from Secrets Manager in all environments
  - _Depends on:_ T-10, T-11, T-20
  - _DoD:_ No PII fields present in recruiter API responses (confirmed by test); constant-time comparison verified in code review; `SECRET_KEY` not present in any `.env` or source file.

---

## Notes

- **Parallelisation within phases.** Inside each phase, tasks with no shared dependency (e.g. T-01 and T-03 in Phase 1, T-09 and T-10 in Phase 2) can be worked on concurrently by different developers.
- **Cross-phase forward references.** T-08 depends on T-10 (TokenService), which lives in Phase 2. The BullMQ worker must not be merged until T-10 is ready.
- **Migration hygiene.** Each Drizzle migration file must be committed alongside the schema change that produces it. Never apply auto-migrations to production without an explicit approval step.
- **Secrets.** `SECRET_KEY` and Google Calendar credentials are sourced exclusively from AWS Secrets Manager. No environment variable or `.env` file may carry live secret values.
- **Feature flags.** The `auto_approval_enabled` flag should default to `false` in all non-production environments to prevent accidental activations during development.
- **PR size.** Per engineering conventions, each task should target ≤ 400 lines changed per PR. Split larger tasks (e.g. T-16, T-21) into stacked PRs if needed.

---

## Task Dependency Graph

```json
{
  "waves": [
    {
      "wave": 1,
      "label": "No-dependency foundations",
      "tasks": ["T-01", "T-03", "T-05", "T-09", "T-12"],
      "notes": "All five tasks have no upstream dependencies and can start immediately in parallel."
    },
    {
      "wave": 2,
      "label": "First-order dependents",
      "tasks": ["T-02", "T-04", "T-13", "T-15"],
      "dependencies": {
        "T-02": ["T-01"],
        "T-04": ["T-03"],
        "T-13": ["T-12"],
        "T-15": ["T-12"]
      }
    },
    {
      "wave": 3,
      "label": "API services and supervisor",
      "tasks": ["T-06", "T-10", "T-14"],
      "dependencies": {
        "T-06": ["T-01", "T-05"],
        "T-10": ["T-02"],
        "T-14": ["T-12", "T-13"]
      }
    },
    {
      "wave": 4,
      "label": "Calendar, token activation, and auto-approval wiring",
      "tasks": ["T-07", "T-08", "T-11", "T-16"],
      "dependencies": {
        "T-07": ["T-06"],
        "T-08": ["T-06", "T-10"],
        "T-11": ["T-03", "T-10"],
        "T-16": ["T-12", "T-13", "T-04"]
      }
    },
    {
      "wave": 5,
      "label": "Matching, agent invocation, and lifecycle endpoints",
      "tasks": ["T-17", "T-19", "T-20"],
      "dependencies": {
        "T-17": ["T-12", "T-04", "T-16"],
        "T-19": ["T-14", "T-11"],
        "T-20": ["T-11"]
      }
    },
    {
      "wave": 6,
      "label": "Career coach and frontend pages",
      "tasks": ["T-18", "T-21", "T-22", "T-23", "T-24"],
      "dependencies": {
        "T-18": ["T-12", "T-13", "T-17"],
        "T-21": ["T-06", "T-07"],
        "T-22": ["T-11"],
        "T-23": ["T-17", "T-18", "T-19"],
        "T-24": ["T-08", "T-19"]
      }
    },
    {
      "wave": 7,
      "label": "Observability and security hardening",
      "tasks": ["T-25", "T-26", "T-27"],
      "dependencies": {
        "T-25": ["T-14", "T-16", "T-17", "T-18"],
        "T-26": ["T-06", "T-19"],
        "T-27": ["T-10", "T-11", "T-20"]
      }
    }
  ]
}
```
