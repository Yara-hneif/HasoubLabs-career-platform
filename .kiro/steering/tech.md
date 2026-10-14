# Tech Steering — HasoubLabs Career Platform

## Tech Stack Standards

### Frontend
| Layer | Choice | Rationale |
|-------|--------|-----------|
| Framework | Next.js 14 (App Router) | SSR/SSG, React Server Components, file-based routing |
| Language | TypeScript 5.x (strict mode) | End-to-end type safety across monorepo |
| Styling | Tailwind CSS + shadcn/ui | Utility-first, accessible primitives; RTL support for Hebrew |
| State | Zustand + TanStack Query | UI state / server-state separation |
| i18n | next-intl | EN + HE with RTL layout switching |
| Testing | Vitest + React Testing Library + Playwright | Unit → integration → E2E |

### Backend
| Layer | Choice | Rationale |
|-------|--------|-----------|
| Runtime | Node.js 20 LTS | Stability, native ESM |
| Framework | Fastify 4 | Schema-first via JSON Schema, low overhead |
| Language | TypeScript 5.x (strict mode) | Shared types via monorepo packages |
| ORM | Drizzle ORM | Type-safe SQL, migration-first workflow |
| Queue | BullMQ (Redis-backed) | Durable async job processing for agent pipelines |
| Auth | Auth.js v5 (OAuth 2.0 + JWT) | Provider-agnostic, session management |
| Validation | Zod | Runtime schema validation; shared with frontend |

### AI / Agent Layer
| Component | Choice | Notes |
|-----------|--------|-------|
| Orchestrator | LangGraph (Python 3.12) | StateGraph for multi-agent pipelines |
| LLM Gateway | LiteLLM | Provider-agnostic; supports Bedrock, Anthropic, OpenAI |
| Embeddings | `text-embedding-3-small` (OpenAI) | Default; swappable via LiteLLM config |
| Vector Store | pgvector (Postgres extension) | Co-located with primary DB; no external vector SaaS in MVP |
| CV Parsing | Unstructured.io (self-hosted) | PDF + DOCX extraction; multilingual token preservation |
| Observability | LangSmith + OpenTelemetry | Per-agent trace IDs required (NFR-3) |

### Infrastructure
| Concern | Choice |
|---------|--------|
| Cloud | AWS (primary) |
| Containers | Docker + ECS Fargate |
| IaC | Terraform (per-service modules) |
| CI/CD | GitHub Actions |
| Secrets | AWS Secrets Manager |
| CDN / Storage | CloudFront + S3 (CV file uploads) |

---

## Multi-Agent Orchestrator Rules

These rules are binding on all agent implementations in `apps/agents/`:

1. **Supervisor-first routing**: every user request enters via the Supervisor Agent, which classifies intent before delegating. No agent may be called directly from the API layer.
2. **Single responsibility**: each agent owns exactly one domain — CV Analysis, Job Matching, or Career Coach. Cross-domain logic belongs in a new agent, not an existing one.
3. **Stateless nodes**: agents read and write only through the shared `AgentState` object. No in-memory session state between invocations.
4. **Idempotent tool calls**: all tools must be safe to retry. Use idempotency keys for write operations.
5. **Timeout enforcement**: each specialized agent must respect an 8-second execution budget (per NFR-1 / §5.2). Implement a timeout wrapper at the node level.
6. **Graceful degradation**: on timeout or unhandled exception, the orchestrator must activate the fallback path, set `state.degraded = true`, and return a partial response — never a raw 500.
7. **PII sanitization gate**: a `pii_sanitizer` node must run before any state containing CV text or personal data is forwarded to an external LLM API (NFR-2).
8. **Mandatory trace ID**: every node execution must emit an OpenTelemetry span with `agent.name`, `run_id`, `session_id`, and `input_tokens` (NFR-3).

---

## API Paradigms

- **External API**: REST (OpenAPI 3.1, spec-first) — resource CRUD, file upload, webhook endpoints.
- **Internal (service mesh)**: tRPC — type-safe calls between Next.js and Fastify.
- **Agent ↔ Backend**: HTTP tool invocations via registered OpenAPI tool schemas in LangGraph.
- **Real-time**: Socket.IO over WebSockets — pipeline status events and match notifications.
- **Versioning**: URI prefix `/v1/` on all public REST endpoints; breaking changes require a new version.

---

## Database Guidelines

- **Primary DB**: PostgreSQL 16 with `pgvector` extension.
- **Migrations**: Drizzle Kit — migration SQL committed to `packages/db/migrations/`; never auto-applied in production without approval.
- **Naming**: `snake_case` for all tables and columns.
- **Soft deletes**: `deleted_at TIMESTAMPTZ` required on all user-facing entity tables.
- **Indexes**: mandatory on all FK columns and high-cardinality filter columns before merge to `main`.
- **No raw SQL** in application code; Drizzle query builder or prepared statements only.
- **Encryption at rest**: RDS storage encryption enabled (AES-256); enforced at infrastructure level (NFR-2).
- **PII columns**: `cv_raw_text`, `email`, `phone` must be marked in the schema with a `// PII` comment for audit tooling.

---

## Engineering Conventions

- **Monorepo**: Turborepo — `apps/` for runnable services, `packages/` for shared libraries.
- **Linting**: ESLint (flat config) + Prettier; enforced via Husky pre-commit + lint-staged.
- **Commits**: Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`).
- **PR size**: ≤ 400 lines changed per PR; split larger work into stacked PRs.
- **Secret hygiene**: no secrets in source; `.env.example` with placeholder values only.
- **Error handling**: never swallow exceptions; wrap in domain error classes with correlation ID attached.
- **Structured logging**: Pino JSON logger with `run_id`, `user_id`, and `agent_name` fields on every log line.
- **Metrics**: Prometheus counters/histograms exposed at `/metrics`; scraped by Grafana.
- **Accessibility**: UI components must meet WCAG 2.1 AA; RTL layout required for Hebrew (NFR-4).

---

<!-- TODO: Define LLM provider fallback chain and SLA thresholds (Q1) -->
<!-- TODO: Add GDPR / data-retention policy decision once legal review complete (Q1) -->
<!-- TODO: Benchmark pgvector HNSW index parameters on expected dataset size -->
