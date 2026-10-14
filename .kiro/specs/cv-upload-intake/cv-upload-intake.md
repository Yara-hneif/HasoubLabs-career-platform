# Engineering Specification — CV Upload & Intake

> **Feature slug:** `cv-upload-intake`
> **Status:** Draft — awaiting approval. No application code to be written until the Implementation Checklist (§6) is approved.
> **Owner tier:** `apps/api` (Fastify 4) with schema in `packages/db` and shared contracts in `packages/types`.
> **Author role:** Lead Software Architect
> **Precedence:** Governed by `.kiro/steering/*.md` and `.kiro/rules.md`. Where this spec adds detail, those documents still win on conflict.

---

## 1. Overview & Business Context

### 1.1 Rationale

CV Upload & Intake is the **front door** of the HasoubLabs Career Platform. Before any candidate can receive explainable job matches or AI coaching, their CV must be submitted, stored durably, and queued for the multi-agent analysis pipeline. This feature owns the moment a raw PDF/DOCX enters the system and the moment the downstream `agent.run` job is dispatched.

It directly serves the **Candidate** persona (upload a CV, get the pipeline moving toward a first interview ≤ 30 days) and indirectly the **Admin/Mentor** persona (pipeline visibility starts the instant an intake record is created).

### 1.2 Scope

**In scope:**

- A REST `/v1/` endpoint pair to (a) request a presigned S3 upload URL and (b) register the completed upload as an intake application.
- Persistence of intake metadata to `intake_applications` with soft-delete support.
- Dispatch of a BullMQ `agent.run` job (idempotent) that hands off to the Supervisor-first agent pipeline.
- File-type, size, and MIME validation; PII-safe handling of candidate contact fields.
- Real-time `intake.status` events emitted over Socket.IO.

**Out of scope (explicit non-goals):**

- CV **parsing / entity extraction** — owned by `cv_analysis_node` in `apps/agents` (see `candidate-matching` spec).
- Job matching, scoring, and coaching output.
- Candidate account activation / `invite_tokens` issuance — owned by `TokenService` (separate spec).
- Any live job-board scraping.

### 1.3 Alignment with project constraints

- Fastify route handlers stay thin: validate → `IntakeService` → serialize (`rules.md §1.3`).
- The API tier **never buffers binary file content** — uploads use S3 presigned URLs exclusively (`rules.md §1.3`, system-design §6.5).
- API → agents handoff is **BullMQ `agent.run` only**; no direct node invocation (`rules.md §1.2`).
- All PII-annotated fields (`email`, `phone`, `full_name`, `cv_raw_text`) are marked `// PII` in the schema and stripped from recruiter-facing serializers.

---

## 2. API Contracts & Data Flow

All endpoints are external REST under the `/v1/` URI prefix, spec-first (OpenAPI 3.1). Request/response bodies are validated with Zod schemas imported from `packages/types` (parse, never cast — `rules.md §2.1`).

### 2.1 Data flow

```
Client (apps/web)
  │  1. POST /v1/intake/uploads        → request presigned PUT URL
  ▼
apps/api  IntakeService.createUploadTarget()
  │        - validate filename, contentType, declared size
  │        - generate S3 key: intake/{yyyy}/{mm}/{uuid}.{ext}
  │        - return presigned PUT URL (expires 300s) + upload_id
  ▼
Client  2. PUT <presigned-url>          → uploads bytes directly to S3 (API never sees bytes)
  │
  ▼
Client  3. POST /v1/intake/applications → register completed upload + candidate metadata
  ▼
apps/api  IntakeService.registerApplication()
  │        - validate payload (Zod)
  │        - HEAD S3 object to confirm existence + real size/content-type
  │        - INSERT intake_applications (status = 'received')
  │        - enqueue BullMQ 'agent.run' (idempotency key)
  │        - emit Socket.IO 'intake.status' { status: 'received' }
  ▼
Returns 201 Created { application_id, status, created_at }
```

### 2.2 Endpoint: request upload target

```
POST /v1/intake/uploads
Content-Type: application/json
```

Request body (`CreateUploadTargetSchema`):

| Field | Type | Constraints |
|-------|------|-------------|
| `file_name` | string | 1–255 chars; basename only (no path separators) |
| `content_type` | enum | `application/pdf` \| `application/vnd.openxmlformats-officedocument.wordprocessingml.document` |
| `declared_size_bytes` | integer | > 0 and ≤ 10 MB (10 × 1024 × 1024) |

Success — `200 OK`:

```json
{
  "upload_id": "9f2c…",
  "s3_key": "intake/2026/10/9f2c….pdf",
  "upload_url": "https://s3…X-Amz-Signature=…",
  "method": "PUT",
  "expires_in": 300,
  "max_size_bytes": 10485760
}
```

### 2.3 Endpoint: register application

```
POST /v1/intake/applications
Content-Type: application/json
```

Request body (`RegisterIntakeApplicationSchema`):

| Field | Type | Constraints | PII |
|-------|------|-------------|-----|
| `upload_id` | string (uuid) | must match an issued, unconsumed upload target | — |
| `full_name` | string | 1–120 chars, trimmed | `// PII` |
| `email` | string | RFC 5322 email, lowercased | `// PII` |
| `phone` | string \| null | E.164 if present | `// PII` |
| `preferred_locale` | enum | `en` \| `he` (default `en`) | — |
| `consent_to_process` | boolean | must be `true` | — |

Success — `201 Created`:

```json
{
  "application_id": "a71b…",
  "status": "received",
  "created_at": "2026-10-14T10:12:03.000Z"
}
```

### 2.4 Status codes

| Code | Condition |
|------|-----------|
| `200 OK` | Upload target issued (`/uploads`) |
| `201 Created` | Intake application registered and job enqueued |
| `400 Bad Request` | Zod validation failure (bad MIME, size, email, missing consent) |
| `404 Not Found` | `upload_id` unknown or object missing in S3 on HEAD |
| `409 Conflict` | `upload_id` already registered (duplicate `registerApplication`) |
| `413 Payload Too Large` | Actual S3 object size exceeds `max_size_bytes` on HEAD check |
| `415 Unsupported Media Type` | Real S3 `Content-Type` not in the PDF/DOCX allowlist |
| `429 Too Many Requests` | Rate limit exceeded (see §4.1) |
| `200 OK` + degradation envelope | Downstream agent dispatch soft-fails — never a raw `500` (`rules.md §2.3`) |
| `500 Internal Server Error` | Only for truly unexpected API-tier faults; carries `correlation_id`, no PII |

### 2.5 Error response shape

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "content_type is not an accepted CV format",
    "correlation_id": "run_…",
    "details": [{ "path": "content_type", "issue": "invalid_enum_value" }]
  }
}
```

`correlation_id` equals `run_id` where available. **No PII values** appear in any error message or `details` entry (`rules.md §6`).

---

## 3. Data Schema / Model Changes

Target file: `packages/db/schema.ts` (Drizzle, `snake_case` tables/columns). Migration SQL committed to `packages/db/migrations/`; **never auto-applied in production** (`rules.md §4.4`).

### 3.1 Table: `intake_applications`

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | `uuid` | PK, default `gen_random_uuid()` | |
| `upload_id` | `uuid` | NOT NULL, UNIQUE | enforces one application per upload (`409`) |
| `s3_key` | `text` | NOT NULL | object location, not a URL |
| `file_name` | `text` | NOT NULL | original basename |
| `content_type` | `text` | NOT NULL | validated against allowlist |
| `size_bytes` | `integer` | NOT NULL, CHECK > 0 AND ≤ 10485760 | actual size from S3 HEAD |
| `full_name` | `text` | NOT NULL | `// PII` |
| `email` | `text` | NOT NULL | `// PII` |
| `phone` | `text` | NULL | `// PII` |
| `preferred_locale` | `text` | NOT NULL, default `'en'` | `en` \| `he` |
| `consent_to_process` | `boolean` | NOT NULL | must be `true` to insert |
| `status` | `text` | NOT NULL, default `'received'` | lifecycle enum (§3.3) |
| `run_id` | `text` | NULL | correlation to agent pipeline run |
| `created_at` | `timestamptz` | NOT NULL, default `now()` | |
| `updated_at` | `timestamptz` | NOT NULL, default `now()` | |
| `deleted_at` | `timestamptz` | NULL | soft delete (mandatory per `rules.md §6`) |

### 3.2 Indexes (created in the same migration — `rules.md §6`)

- `UNIQUE (upload_id)` — dedupe + the `409` guard.
- `INDEX (status)` — pipeline dashboards filter by lifecycle state.
- `INDEX (email)` — candidate lookup (high-cardinality filter column).
- `INDEX (created_at)` — time-range queries for admin reporting.
- Partial filter convention: dashboard queries always add `WHERE deleted_at IS NULL`.

### 3.3 Status lifecycle enum

```
received → queued → processing → completed
                 ↘ failed
```

Only `received` and `queued` are owned by this feature; `processing`/`completed`/`failed` are written by the agent pipeline. Transitions are forward-only.

### 3.4 Shared contracts (`packages/types/src/intake.ts`)

- `CreateUploadTargetSchema` + `UploadTargetResponseSchema`
- `RegisterIntakeApplicationSchema` + `IntakeApplicationResponseSchema`
- `IntakeStatus` enum shared by API, workers, and the Socket.IO event payload.
- All types derived via `z.infer` — single source of truth for web + api (`rules.md §2.1`).

### 3.5 Migration

- One Drizzle Kit migration creating `intake_applications` + all §3.2 indexes.
- Must pass the §3.3 round-trip migration test against a disposable Postgres (`pgvector` extension present) before merge (`rules.md §3.3`).

---

## 4. Edge Cases & Security

### 4.1 Rate limiting

- `POST /v1/intake/uploads`: **10 requests / 10 min / IP** (presigned-URL mint abuse guard).
- `POST /v1/intake/applications`: **5 requests / 10 min / IP**.
- Exceeding returns `429` with a `Retry-After` header. Limits are enforced at the Fastify plugin layer, backed by Redis so limits hold across horizontally-scaled API instances.

### 4.2 Input sanitization & validation

- Every field validated by Zod before use; `file_name` reduced to a basename (strip `/`, `\`, `..`) to prevent S3 key traversal.
- `content_type` restricted to the PDF/DOCX allowlist at **both** mint time (declared) and register time (actual S3 `Content-Type` from HEAD) — defends against a client lying at step 1.
- `declared_size_bytes` is advisory; the authoritative size is the S3 HEAD result, re-checked against `max_size_bytes` (`413` if exceeded).
- `email` lowercased and normalized; `phone` validated to E.164 or rejected.
- `consent_to_process` must be literal `true`; a missing/false consent is a `400`, never a silent default.

### 4.3 File & storage safety

- API never buffers file bytes — presigned PUT only (`rules.md §1.3`).
- S3 keys are opaque UUIDs under a dated prefix; original `file_name` is stored as metadata only, never used as the key.
- Presigned PUT URLs expire in **300s** and are single-purpose (one `upload_id`).
- Server-side encryption at rest (AES-256) is enforced at the bucket/infra level (NFR-2); the spec assumes it and does not re-implement it.

### 4.4 PII handling

- `full_name`, `email`, `phone` are `// PII` columns; **recruiter-facing serializers must strip them** at the Fastify serialization layer (`rules.md §1.3`).
- No PII in logs, traces, error messages, or Socket.IO payloads — the `intake.status` event carries `application_id` + `status` only (`rules.md §6`).
- `cv_raw_text` is **not** written by this feature; it is produced downstream after the PII-sanitizer gate.

### 4.5 Failure & degradation

- If BullMQ enqueue fails after the DB insert, respond `201` with `status: received` and a `degraded: true` envelope flag, then retry enqueue via an outbox/retry path — never lose the intake record and never surface a raw `500` (`rules.md §2.3`).
- Duplicate `registerApplication` for the same `upload_id` → `409`, no second job enqueued (idempotency).
- S3 HEAD returns 404 (client never completed the PUT) → `404`, no record created.

### 4.6 Idempotency

- BullMQ `agent.run` job uses idempotency key `sha256(application_id + 'intake' + date_hour)` (`rules.md §4.5`, system-design §3.4) so retries never double-dispatch the pipeline.

### 4.7 Observability

- One OTel span per boundary with `run_id`, `session_id`, `event.type`, `pii_sanitized=false` at this tier (`rules.md §6`).
- Structured Pino JSON logs with `run_id`, `user_id`, `agent_name`; a Prometheus counter `intake_applications_total{status}` and a histogram for presign + register latency exposed at `GET /metrics`.

---

## 5. Non-Functional Targets

| Target | Value | Source |
|--------|-------|--------|
| Register endpoint p95 latency | ≤ 400 ms (excludes async pipeline) | derived from product §4s p95 budget |
| Upload-target mint p95 | ≤ 150 ms | |
| Max CV size | 10 MB | §2.2 |
| Accepted formats | PDF, DOCX | product pillar 1 |
| Test coverage (service + routes) | ≥ 90% (domain service) | `rules.md §3.2` |
| Accessibility (upload UI, out of this tier) | WCAG 2.1 AA, RTL for HE | NFR-4 |

---

## 6. Implementation Checklist

> Ordered by dependency: **Schema → Shared Types → Core Logic → API/Routes → Observability → Tests**. Do not start a group until the one above is merged and green. No application code until this checklist is approved.

### 6.1 Schema (`packages/db`)

- [ ] Add `intake_applications` table to `packages/db/schema.ts` with all §3.1 columns, `// PII` annotations on `full_name` / `email` / `phone`, and `deleted_at` soft-delete.
- [ ] Add all §3.2 indexes (UNIQUE `upload_id`, `status`, `email`, `created_at`) in the same definition.
- [ ] Generate the Drizzle Kit migration into `packages/db/migrations/`.
- [ ] Add a migration round-trip test against a disposable Postgres (with `pgvector`); confirm up/down applies cleanly.

### 6.2 Shared contracts (`packages/types`)

- [ ] Define `CreateUploadTargetSchema` + `UploadTargetResponseSchema` in `packages/types/src/intake.ts`.
- [ ] Define `RegisterIntakeApplicationSchema` + `IntakeApplicationResponseSchema`.
- [ ] Define the `IntakeStatus` enum and the `intake.status` Socket.IO payload type.
- [ ] Export inferred TS types via `z.infer`; confirm `pnpm typecheck` is clean.

### 6.3 Core logic (`apps/api/services/intake.service.ts`)

- [ ] Implement `createUploadTarget()` — validate, build dated S3 key, mint 300s presigned PUT URL, persist/track the issued `upload_id`.
- [ ] Implement `registerApplication()` — Zod-parse payload, S3 HEAD (existence + size + content-type), insert `intake_applications` (`status='received'`), handle the `409` duplicate path.
- [ ] Implement BullMQ `agent.run` enqueue with the §4.6 idempotency key and the enqueue-failure degradation/outbox path.
- [ ] Define domain error classes carrying `correlation_id`; map them to the §2.4 status codes.

### 6.4 API / routes (`apps/api`)

- [ ] Add `POST /v1/intake/uploads` route — thin handler: validate → `createUploadTarget` → serialize `200`.
- [ ] Add `POST /v1/intake/applications` route — thin handler: validate → `registerApplication` → serialize `201`.
- [ ] Register the Redis-backed rate-limit plugin with the §4.1 limits and `Retry-After`.
- [ ] Add the recruiter-facing serializer that strips all `// PII` fields.
- [ ] Emit the `intake.status` Socket.IO event (`application_id` + `status` only — no PII).
- [ ] Add/extend the OpenAPI 3.1 spec entries for both endpoints.

### 6.5 Observability (`apps/api`)

- [ ] Emit the OTel span per boundary with the required attributes (§4.7).
- [ ] Add Pino structured logs (`run_id`, `user_id`, `agent_name`); assert no PII in log output.
- [ ] Register the `intake_applications_total{status}` counter and latency histogram at `GET /metrics`.

### 6.6 Tests (`apps/api`, `packages/db`)

- [ ] `/v1/intake/uploads`: happy-path + validation-failure integration tests.
- [ ] `/v1/intake/applications`: happy-path, bad-MIME `415`, oversize `413`, missing-consent `400`, duplicate `409`, missing-object `404`.
- [ ] `IntakeService`: unit tests mocking S3/BullMQ **at the client boundary** (not internals), including the enqueue-failure degradation path.
- [ ] Idempotency test: duplicate dispatch produces exactly one job.
- [ ] PII test: recruiter serializer output contains no `email` / `phone` / `full_name`; logs/traces/Socket.IO payloads carry no PII.
- [ ] Confirm the §3.2 CI gate: `pnpm lint → pnpm typecheck → pnpm test → migration-file check`, coverage ≥ 90% on the service.

---

## 7. Open Questions (resolve before implementation)

- [ ] Should `preferred_locale` default to the request `Accept-Language` header instead of hardcoded `en`?
- [ ] Retention policy for `intake_applications` rows whose upload is never registered (orphan uploads) — tie to ADR-006 (GDPR / data-retention).
- [ ] Is an authenticated candidate session required at intake, or is anonymous pre-activation intake allowed? (Affects `user_id` on logs/spans.)

---

*End of specification. No application code has been written. Please review §6 and approve, amend, or reject before implementation begins.*
