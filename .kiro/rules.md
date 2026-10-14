# Engineering Standards & Constraints — HasoubLabs Career Platform

> **Status:** Binding. These rules are enforceable constraints for all human and AI contributors.
> **Precedence:** `.kiro/steering/*.md` > this file > personal preference. Where this file adds detail not covered by steering, it governs. Where it conflicts with steering, steering wins — open a PR to reconcile.
> **Scope:** Turborepo monorepo — `apps/web` (Next.js 14), `apps/api` (Fastify 4), `apps/agents` (LangGraph / Python 3.12), `packages/*`, `infra/` (Terraform).

These rules are **concrete and testable**. "Should" means a reviewer may block; "must"/"never" means CI or review **must** block. Vague advice ("write clean code") is intentionally absent — every rule below names an exact pattern, command, or threshold.

---

## 1. Architectural Philosophy & Patterns

### 1.1 Dependency direction (hard boundaries)

The monorepo dependency graph is acyclic and flows **inward toward shared packages**. The following imports are the only legal cross-boundary edges:

```
apps/web    ──► packages/{ui, types, config}
apps/api    ──► packages/{db, types, config}
apps/agents ──► packages/db (read models only, via generated schema) — no TS package imports
packages/db ──► packages/types
packages/ui ──► packages/types
```

- **Never** import `apps/*` from another `apps/*`. Cross-app communication happens only over the declared protocols (tRPC, REST `/v1/`, BullMQ, Socket.IO, HTTP tool invocations). A direct `import ... from '../../api/...'` is an automatic PR block.
- **Never** import a `packages/*` module from a sibling it does not depend on above (e.g., `packages/ui` must not import `packages/db`).
- `packages/types` is the dependency sink: it imports nothing from `apps/*` or other packages except (optionally) nothing. It holds Zod schemas + inferred types only — no runtime side effects, no I/O, no framework code.

### 1.2 Domain separation in the agent tier (binding — mirrors steering tech.md)

- **Supervisor-first routing.** Every agent request enters via `supervisor_node`. The API layer (`apps/api`) must **never** invoke `cv_analysis_node`, `job_matching_node`, or `career_coach_node` directly. API → agents is BullMQ (`agent.run`) only.
- **Single responsibility per agent.** `cv_analysis`, `job_matching`, and `career_coach` each own exactly one domain. Cross-domain logic is a **new** node under `apps/agents/<domain>/`, never a branch inside an existing node.
- **Stateless nodes.** Nodes read/write only through the shared `AgentState` object. No module-level mutable state, no in-memory caches that survive an invocation, no process-global session data.
- **PII gate is non-negotiable.** `pii_sanitizer_node` must run and populate `AgentState.cv_sanitized_text` before any state carrying CV text or PII reaches LiteLLM. Forwarding `cv_raw_text` (or any `// PII` field) to an external LLM is a release-blocking defect (NFR-2).

### 1.3 Service boundaries in the API tier

- Business logic lives in `apps/api/src/services/*.service.ts` (e.g., `intake.service.ts`, `token.service.ts`, `calendar.service.ts`). Route handlers and tRPC procedures are thin: validate → call service → serialize. **No DB queries, S3 calls, or BullMQ enqueues inside a route handler body** — delegate to a service.
- The API tier **never proxies binary file content.** CV uploads/downloads use S3 presigned URLs exclusively (see system-design §6.5). Buffering an uploaded file in API memory is prohibited.
- Recruiter-facing serializers must strip every `// PII`-annotated field at the Fastify serialization layer. A recruiter response containing `email`, `phone`, `full_name`, or `cv_raw_text` is a security defect.

### 1.4 Anti-patterns that block a PR

- Raw SQL strings in application code (TS or Python). Use the Drizzle query builder; parameterized/prepared statements only.
- `any`, `as any`, `@ts-ignore`, or `@ts-expect-error` without an adjacent one-line justification comment and a linked ticket.
- Direct agent-to-API HTTP calls that bypass the registered OpenAPI tool schemas.
- In-process async agent execution bypassing BullMQ (violates ADR-003).
- New vector-store SaaS dependency — MVP uses pgvector co-located with Postgres (ADR-001). Introducing Pinecone/Weaviate/etc. requires a new accepted ADR first.
- Swallowed errors (`catch {}`, bare `except:`, `.catch(() => {})`). See §2.3.
- Mutating `AgentState.cv_raw_text`. It is append-only source data; sanitized output goes to a separate field.

---

## 2. Code Quality & Typing

### 2.1 TypeScript (`apps/web`, `apps/api`, `packages/*`)

- **Strict mode is mandatory.** `tsconfig` bases in `packages/config` must set `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitOverride": true`, `"exactOptionalPropertyTypes": true`. Loosening any of these in a leaf `tsconfig` requires reviewer sign-off in the PR.
- **No `any`.** Use `unknown` at boundaries and narrow with a Zod parse. `pnpm typecheck` must pass with zero errors before merge.
- **Explicit return types** on all exported functions and all public class/service methods. Inference is allowed for local, non-exported helpers only.
- **Boundary validation with Zod — always.** Every value crossing a trust boundary (HTTP body/query/params, tRPC input, BullMQ job payload, env vars, S3/webhook callbacks, LLM tool arguments) must be validated with a Zod schema from `packages/types` before use. Parse, do not cast. Env access goes through a single validated config module per app — no scattered `process.env.X`.
- **Shared schemas live in `packages/types`.** Frontend and backend import the same `*Schema` and derive types via `z.infer`. Do not redefine a domain shape in two places.

### 2.2 Python (`apps/agents`)

- **`mypy --strict apps/agents` must pass** with zero errors before merge. Type annotations are required on every public function signature and every `AgentState` field.
- **Boundary validation with Pydantic.** `AgentState`, node inputs/outputs, tool arguments, and LiteLLM responses are typed Pydantic models (or TypedDict where a model is overkill). Parse external data; never trust an untyped dict.
- **No bare `except:`.** Catch specific exception types. The only broad catch permitted is the node-level degradation wrapper (§1.2 / system-design §4.4), which must set `state.degraded = True`, record `degradation_reason`, and re-emit the span — never silently continue.
- **PEP 8**, enforced by the project formatter/linter (ruff or black + ruff). Line length and import order follow the committed `pyproject.toml` config.

### 2.3 Error handling (all tiers)

- **Never swallow exceptions.** Every caught error is either rethrown, wrapped in a domain error class, or routed to the degradation path with a logged reason.
- **Domain error classes with correlation IDs.** TS errors extend a shared base carrying `correlation_id` (= `run_id` where available). Python raises typed domain exceptions carrying `run_id`.
- **No unhandled promise rejections.** Every `Promise` is `await`ed or has an attached handler. Floating promises are a lint error (`@typescript-eslint/no-floating-promises` must be enabled). Fire-and-forget work goes through BullMQ, not a detached promise.
- **No raw 500 from the agent pipeline.** On timeout or unhandled exception the API returns HTTP 200 with the degradation envelope (system-design §4.4). A raw 500 escaping the agent path is a defect.
- **Timeout budgets are enforced in code,** not assumed: specialized nodes wrap execution in `asyncio.wait_for(..., timeout=8.0)`; `cv_analysis_node` total ≤ 5000 ms; the Unstructured.io sub-call ≤ 4000 ms (system-design §4.3).

### 2.4 Immutability & data flow

- Treat function inputs as immutable. In TS, prefer `readonly` fields and `ReadonlyArray`; return new objects rather than mutating arguments. In Python, do not mutate caller-owned collections.
- `AgentState` is updated by returning a new/merged state from a node, following the LangGraph reducer pattern — not by in-place mutation of shared references.
- Configuration objects (parsed env, scoring weights `MATCHING_ALPHA` / `MATCHING_BETA`) are read-only at runtime after load.

### 2.5 Naming (binding — mirrors structure.md; repeated for enforceability)

| Artefact | Convention | Example |
|----------|-----------|---------|
| Directories | `kebab-case` | `candidate-matching/` |
| TS files | `kebab-case` | `cv-analysis.service.ts` |
| React component file + export | `PascalCase` | `CandidateCard.tsx` |
| Python modules | `snake_case` | `cv_analysis_node.py` |
| DB tables & columns | `snake_case` | `candidates_profiles`, `created_at` |
| Env vars | `SCREAMING_SNAKE_CASE` | `DATABASE_URL` |
| REST route segments | `kebab-case` | `/v1/candidate-profiles` |
| Zod schemas | `PascalCase` + `Schema` | `CandidateProfileSchema` |
| Drizzle table const | `camelCase` const / `snake_case` table | `candidateProfiles = pgTable('candidates_profiles', …)` |

---

## 3. Testing & Verification Protocols

### 3.1 Frameworks (use these, do not introduce alternatives)

| Tier | Unit / Integration | E2E |
|------|--------------------|-----|
| `apps/web` | Vitest + React Testing Library | Playwright |
| `apps/api` | Vitest | Playwright (API flows) / supertest-style HTTP tests |
| `apps/agents` | pytest | pytest (graph-level) |
| `packages/*` | Vitest | — |

### 3.2 Coverage thresholds (CI-enforced minimums)

- **Overall line + branch coverage: ≥ 80%** per package/app. CI fails below threshold.
- **Domain services, agent nodes, scoring logic, PII sanitizer, token logic: ≥ 90%.** These carry correctness and security weight.
- New code may not lower the coverage of the file it touches. A PR that drops a file below its prior coverage is blocked.

### 3.3 What must have tests

- Every new REST `/v1/` endpoint: at least one happy-path and one validation-failure integration test.
- Every agent node: a unit test for the success path **and** a test for the timeout/degradation path (asserting `state.degraded` and the partial envelope).
- `pii_sanitizer_node`: tests proving `[NAME]`, `[EMAIL]`, `[PHONE]`, `[ADDRESS]` redaction in **both EN and HE**, and proving `cv_raw_text` is never forwarded (assert on the sanitized field only).
- `token.service.ts`: tests for issuance, single-use enforcement, expiry, and constant-time redemption (success/expired/consumed/invalid).
- Hybrid scoring: a deterministic test pinning `final_score` for known `α`/`β`, vector score, and skill overlap.
- Any schema change: a migration test or a round-trip test against a disposable Postgres (Docker) with the `pgvector` extension.

### 3.4 Mocking rules

- **Mock at the boundary, not the internals.** Stub external services (LiteLLM, Unstructured.io, S3, SES, Google Calendar, Redis) at their client interface. Do not mock your own domain services inside their own unit tests.
- **No network calls in unit tests.** Integration tests that need Postgres/Redis use the Docker Compose services or testcontainers — never a shared or production instance.
- **Deterministic LLM tests.** Agent tests use a stubbed LiteLLM gateway returning fixtures. Never call a live provider from the test suite.
- Prefer real Zod/Pydantic parsing in tests over mocking validation — validation bugs must surface.

### 3.5 Pre-commit & pre-merge gates

Pre-commit (Husky + lint-staged) runs on staged files:
- ESLint (flat config) + Prettier on TS/TSX/JSON/MD.
- ruff/black on Python.
- Commit-message lint (Conventional Commits — §5.1).

CI gate (must be green before merge to `dev`), mirroring system-design §7.2:
```
pnpm lint  →  pnpm typecheck  →  pnpm test  →  mypy --strict apps/agents  →  migration-file check
```
Additionally: Playwright accessibility scan on user-facing pages (WCAG 2.1 AA, RTL for Hebrew — NFR-4), and a CI test asserting every agent span carries the required OTel attributes (NFR-3).

---

## 4. Tool Execution & Agent Behavior

Rules for any automated agent (including AI contributors) and for humans running the toolchain.

### 4.1 Finishing a task — mandatory verification

Before declaring any code task complete, the author/agent **must**, from the repo root:
1. Run `pnpm lint` and fix all errors (warnings addressed or explicitly justified).
2. Run `pnpm typecheck` — zero errors.
3. Run `pnpm test` for affected packages (and `mypy --strict apps/agents` + `pytest` if `apps/agents` changed).
4. Build the affected app/package (`pnpm build --filter <target>`) when the change could affect the build.
5. Report exactly what was run and the result. A command exiting 0 is necessary but **not** sufficient evidence — confirm the change satisfies the stated requirement.

Never claim success on verification you did not run. If the environment blocks a step (missing service, no network), say so explicitly rather than asserting it passed.

### 4.2 Running shell commands

- This repo runs on **pnpm + Turborepo**. Use `pnpm` and `pnpm --filter <pkg>` — never `npm` or `yarn` (lockfile is `pnpm-lock.yaml`).
- **Never start long-running processes** (`pnpm dev`, `uvicorn --reload`, `--watch`, Playwright UI) in an automated/blocking context. Use `--run` for Vitest and a single-shot pytest invocation. If a dev server is needed, instruct the user to start it manually.
- Prefer dedicated file tools over shell for reading/searching/editing files.
- Quote all paths (this workspace path contains spaces). On the Windows/pwsh dev environment, use `;` as the separator, not `&&`, and `$env:VAR` for env vars.

### 4.3 Dependency installation

- Add dependencies to the correct workspace with `pnpm --filter <pkg> add <dep>` (TS) or by editing `apps/agents/requirements.txt` + pinning (Python). Do not hand-edit `package.json` dependency blocks without re-running install to update the lockfile.
- **Pin versions.** Use exact or tightly-ranged versions; avoid unbounded `^`/`*` for anything load-bearing. Python deps are pinned (`==`) in `requirements.txt`.
- Stay on the approved stack. Node 20 LTS, Python 3.12, pnpm 9.x. A new runtime, framework, ORM, test runner, or vector store requires an ADR and reviewer approval before it lands.
- Flag unfamiliar or typosquat-looking package names before adding. Prefer well-maintained, widely-used packages.

### 4.4 Preventing destructive operations

- **Never** run against production or shared infrastructure from a dev/CI task: no `terraform apply` to prod, no `drizzle-kit push`/migrate against a non-local database, no `DROP`/`TRUNCATE`, no `redis FLUSHALL`, no S3 bucket deletes.
- **Migrations are never auto-applied in production** without explicit human approval (system-design §5.3). Local migrate (`pnpm --filter @hasoublabs/db db:migrate`) targets the Docker Postgres only.
- Destructive git operations (`push --force`, `reset --hard`, `clean -fd`, `branch -D`) require explicit human instruction. Never skip hooks (`--no-verify`) unless explicitly asked. Leave `git config` unchanged.
- Treat anything that deletes data, touches live resources, or has broad blast radius as high-risk: state the action, its reversibility, and wait for confirmation.
- **Secrets:** never read, echo, or commit real secret values. Source runtime secrets from AWS Secrets Manager; `.env.example` holds placeholders only; `.env.*` is git-ignored. Reference secrets by key name (e.g., `platform/jwt-private-key`), never by value.

### 4.5 Idempotency

All agent tool calls that write must be safe to retry and carry an idempotency key (BullMQ jobs use `sha256(candidate_id + intent + date_hour)` per system-design §3.4). A write tool that is not retry-safe is a defect.

---

## 5. Git & Workflow Discipline

### 5.0 Core repository guarantees (non-negotiable)

- **Never push directly to `main` or `master`.** These branches are protected and accept changes only through a reviewed PR. Always create a descriptive branch (`feat/`, `fix/`, `chore/`, `docs/` per §5.2) for every change — no exceptions, even for one-line fixes.
- **Conventional Commits are mandatory.** Every commit uses a Conventional Commit prefix — at minimum `feat:`, `fix:`, `chore:`, `refactor:` (full allowed set and schema in §5.1).
- **Never commit `.env` files or sensitive credentials.** Before staging, confirm `.env`, `.env.*`, and any credential/secret file are covered by `.gitignore`; if a path is not ignored, add it to `.gitignore` first and only then stage. Commit `.env.example` with placeholder values only. A real secret value reaching a commit is a release-blocking security defect (see §4.4).

### 5.1 Commit message schema — Conventional Commits (enforced)

```
<type>(<scope>): <imperative summary ≤ 72 chars>

[optional body — what & why, wrapped at 100 cols]
[optional footer — BREAKING CHANGE:, Refs: CP-<id>]
```

- Allowed `type`: `feat`, `fix`, `chore`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`.
- `scope` names the touched area: `web`, `api`, `agents`, `db`, `ui`, `types`, `config`, `infra`, `specs`.
- Examples:
  - `feat(api): add POST /v1/intake/applications route`
  - `fix(agents): handle Unstructured.io timeout in cv_analysis_node`
  - `chore(db): add ivfflat index on cv_embeddings.embedding`
- Breaking public API changes require a `BREAKING CHANGE:` footer **and** a new `/vN/` URI prefix.

### 5.2 Branch hygiene (GitHub Flow + release branches)

```
main   ← production-ready; protected; 1 approval + CI green; no direct pushes
 └ dev ← integration target for all feature branches; no direct pushes
     ├ feat/CP-<id>-<short-description>
     ├ fix/CP-<id>-<short-description>
     ├ chore/<short-description>
     └ docs/<short-description>
```

- Always branch from `dev`; open PRs back to `dev`. `dev → main` only via a release PR, tagged `vMAJOR.MINOR.PATCH`.
- Hotfixes branch from `main` and merge to **both** `main` and `dev`.
- Delete the feature branch immediately after merge.
- Rebase or squash to keep history linear; no merge commits from `dev` back into a feature branch mid-review unless resolving conflicts.

### 5.3 PR discipline

- **PR size ≤ 400 lines changed.** Split larger work into stacked PRs.
- PR description links the ticket ID and summarizes change / test evidence / blocked items.
- A PR must not merge unless the full §3.5 CI gate is green and it carries any required migration file.
- Add a `CHANGELOG.md` entry for every user-facing change.
- PR checklist (must all be true):
  - [ ] Conventional Commit messages
  - [ ] Ticket ID linked
  - [ ] No secrets / `.env` values committed
  - [ ] `pnpm lint && pnpm typecheck` pass locally
  - [ ] Tests added/updated; coverage thresholds met (§3.2)
  - [ ] Migration file included if schema changed
  - [ ] Accessibility checked for UI changes (WCAG 2.1 AA, RTL)
  - [ ] Diff ≤ 400 lines

---

## 6. Observability & Data Rules (cross-cutting, enforceable)

- **Mandatory OTel span per node/boundary** with `agent.name`, `run_id`, `session_id`, `input_tokens`, `event.type`, and `pii_sanitized` (system-design §6.3, NFR-3). A node emitting no span fails the CI span-attribute test.
- **Structured logging only.** Pino JSON (TS) / structlog (Python); every line carries `run_id`, `user_id`, `agent_name`. **No PII values in logs, traces, or error messages.** No `console.log` / bare `print` in committed code.
- **DB conventions:** `snake_case`; `deleted_at TIMESTAMPTZ` soft-delete on all user-facing entity tables; index every FK and high-cardinality filter column before merge to `main`; mark `cv_raw_text`, `email`, `phone` with a `// PII` comment in `packages/db/schema.ts` for audit tooling.
- **Metrics** exposed at `GET /metrics` (Prometheus) on `apps/api`; new user-impacting flows add a counter/histogram.

---

<!-- Open items inherited from steering (resolve before GA): -->
<!-- - ADR-005: LLM provider fallback chain + SLA thresholds (Q1) -->
<!-- - ADR-006: GDPR / data-retention policy (legal review, Q1) -->
<!-- - ADR-007: pgvector HNSW vs ivfflat parameters — benchmark on production corpus (Q1) -->
<!-- - Add CODEOWNERS mapping folders → teams; configure branch protection on main/dev -->
