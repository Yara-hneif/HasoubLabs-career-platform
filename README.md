# HasoubLabs Career Platform

> Empower every HasoubLabs candidate to land a meaningful tech role by unifying CV intelligence, explainable job matching, and AI-driven career coaching into a single platform — powered by a multi-agent orchestration layer.

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [Repository Map](#2-repository-map)
3. [Architecture at a Glance](#3-architecture-at-a-glance)
4. [Quick Start](#4-quick-start)
5. [Monorepo Commands](#5-monorepo-commands)
6. [Documentation & Steering](#6-documentation--steering)
7. [Branch Workflow](#7-branch-workflow)
8. [Contributing](#8-contributing)

---

## 1. Project Overview

The HasoubLabs Career Platform is a monorepo-based, multi-agent AI system serving three personas:

| Persona | Core Need | MVP Success Signal |
|---------|-----------|-------------------|
| **Candidate** | CV insights, gap analysis, tailored job recommendations | Time-to-first-interview ≤ 30 days |
| **Admin / Mentor** | Pipeline visibility, engagement tracking, coaching tools | ≥ 80% of active candidates have a coaching touchpoint/month |
| **Partner Recruiter** | Explainable candidate match summaries, fast shortlisting | Qualified applicant-to-shortlist rate ≥ 50% |

**Core MVP pillars:**
- **CV Intelligence** — Automated PDF/DOCX extraction; multilingual (EN + HE)
- **Explainable Matching** — Hybrid vector + skill-intersection ranking with match breakdowns
- **Agent-Driven Advisory** — Personalised CV improvement and gap-analysis recommendations
- **Recruiter Discovery** — Structured candidate search with PII-stripped match summaries

**Out of scope for MVP:** automated job applications, social feed/messaging hub, live job scraping from external boards.

---

## 2. Repository Map

```
HasoubLabs-career-platform/
├── apps/
│   ├── web/          # Next.js 14 (App Router) — Intake Portal, Candidate Dashboard,
│   │                 #   Recruiter Search, Admin Dashboard
│   ├── api/          # Fastify 4 + Auth.js v5 — REST /v1/, tRPC, BullMQ workers,
│   │                 #   Socket.IO server
│   └── agents/       # LangGraph StateGraph (Python 3.12) — Supervisor, CV Analysis,
│                     #   Job Matching, Career Coach, PII Sanitizer
├── packages/
│   ├── ui/           # Shared shadcn/ui component library (accessible, RTL-ready)
│   ├── db/           # Drizzle ORM schema, migrations, seed scripts
│   ├── types/        # Shared TypeScript domain types + Zod schemas
│   └── config/       # Shared ESLint flat config, tsconfig bases, Tailwind preset
├── infra/            # Terraform modules (per-service: web, api, agents, db, redis)
├── .kiro/
│   ├── steering/     # tech.md · structure.md · product.md  — binding project standards
│   └── specs/
│       └── candidate-matching/
│           ├── requirements.md   # EARS statements + Gherkin acceptance criteria
│           ├── design.md         # Architecture, data models, agent flow, error strategy
│           └── tasks.md          # Sequenced atomic implementation checklist (T-01…T-27)
├── docs/
│   └── system-design.md          # High-level architecture, protocols, ADRs
├── .github/
│   └── workflows/    # CI/CD — lint, typecheck, test, deploy
├── turbo.json
├── package.json      # pnpm workspace root
└── README.md
```

---

## 3. Architecture at a Glance

```
┌────────────────────────────────────────────────────────────────┐
│  apps/web  (Next.js 14 App Router, TypeScript, Tailwind)       │
└────────────────────────┬───────────────────────────────────────┘
                         │  tRPC (internal) / REST /v1/ (external)
                         │  Socket.IO (real-time events)
┌────────────────────────▼───────────────────────────────────────┐
│  apps/api  (Fastify 4, Auth.js v5, BullMQ, Socket.IO)          │
└────────────────────────┬───────────────────────────────────────┘
                         │  HTTP tool invocations / BullMQ jobs
┌────────────────────────▼───────────────────────────────────────┐
│  apps/agents  (LangGraph StateGraph, Python 3.12, LiteLLM)     │
│  Supervisor → PII Sanitizer → CV Analysis / Job Matching /     │
│  Career Coach → Response Aggregator                            │
└────────────────────────┬───────────────────────────────────────┘
                         │  Drizzle ORM / pgvector
┌────────────────────────▼───────────────────────────────────────┐
│  packages/db  (PostgreSQL 16 + pgvector, Drizzle migrations)   │
└────────────────────────────────────────────────────────────────┘
```

Full architecture details, protocol tables, ADR log, and deployment topology: [`docs/system-design.md`](docs/system-design.md)

---

## 4. Quick Start

### Prerequisites

| Tool | Version | Purpose |
|------|---------|---------|
| Node.js | 20 LTS | TypeScript apps (`apps/web`, `apps/api`) |
| pnpm | 9.x | Monorepo package manager |
| Python | 3.12 | Agent service (`apps/agents`) |
| Docker Desktop | latest | Local PostgreSQL + pgvector + Redis containers |

### 4.1 Clone and install

```bash
git clone https://github.com/HasoubLabs/career-platform.git
cd career-platform
pnpm install
```

### 4.2 Start infrastructure (Postgres + Redis)

```bash
# Starts PostgreSQL 16 with pgvector and Redis via Docker Compose
docker compose up -d
```

The `docker-compose.yml` in the repo root exposes:
- PostgreSQL on `localhost:5432`
- Redis on `localhost:6379`

### 4.3 Configure environment variables

```bash
# Copy placeholder files — fill in values from your local secrets store
cp apps/web/.env.example    apps/web/.env.local
cp apps/api/.env.example    apps/api/.env.local
cp apps/agents/.env.example apps/agents/.env
```

> **Secret hygiene:** Never commit real secrets. All runtime secrets in production are sourced from AWS Secrets Manager. `.env.*` files are git-ignored. `.env.example` files contain placeholder values only.

### 4.4 Run database migrations

```bash
pnpm --filter @hasoublabs/db db:migrate
```

### 4.5 Seed development data

```bash
pnpm --filter @hasoublabs/db db:seed
```

### 4.6 Set up the Python agent service

```bash
cd apps/agents
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m spacy download xx_ent_wiki_sm
```

### 4.7 Start all services

```bash
# In the repo root — starts apps/web and apps/api via Turborepo
pnpm dev

# In a separate terminal — start the agent service
cd apps/agents && python -m uvicorn main:app --reload --port 8001
```

The frontend is available at `http://localhost:3000`.
The API is available at `http://localhost:3001`.
The agent service is available at `http://localhost:8001`.

---

## 5. Monorepo Commands

All commands run from the repo root unless noted.

| Command | Action |
|---------|--------|
| `pnpm dev` | Start `apps/web` + `apps/api` in dev mode (hot reload) |
| `pnpm build` | Build all apps and packages |
| `pnpm lint` | ESLint across the entire monorepo |
| `pnpm typecheck` | TypeScript type-check across the entire monorepo |
| `pnpm test` | Run all unit + integration tests (Vitest) |
| `pnpm --filter @hasoublabs/db db:migrate` | Apply pending Drizzle migrations |
| `pnpm --filter @hasoublabs/db db:seed` | Load dev seed data |
| `pnpm --filter apps/web dev` | Start only the frontend |
| `pnpm --filter apps/api dev` | Start only the API |

**Agent service (Python):**

| Command | Action |
|---------|--------|
| `pytest` | Run all agent unit tests |
| `mypy --strict apps/agents` | Type-check agent code |
| `python -m uvicorn main:app --reload` | Start agent service in dev mode |

---

## 6. Documentation & Steering

### Steering Files (Binding Standards)

Steering files in `.kiro/steering/` apply to all implementation work. They take precedence over any conflicting guidance.

| File | Covers |
|------|--------|
| [`.kiro/steering/tech.md`](.kiro/steering/tech.md) | Tech stack, agent rules, API paradigms, DB guidelines, engineering conventions |
| [`.kiro/steering/structure.md`](.kiro/steering/structure.md) | Repo layout, naming conventions, branch workflow, PR checklist, spec file format |
| [`.kiro/steering/product.md`](.kiro/steering/product.md) | Vision, personas, value proposition, MVP pillars, success metrics |

### Feature Specifications

| File | Purpose |
|------|---------|
| [`.kiro/specs/candidate-matching/requirements.md`](.kiro/specs/candidate-matching/requirements.md) | EARS statements + Gherkin acceptance criteria |
| [`.kiro/specs/candidate-matching/design.md`](.kiro/specs/candidate-matching/design.md) | Architecture, data models, agent flow diagrams, error strategies |
| [`.kiro/specs/candidate-matching/tasks.md`](.kiro/specs/candidate-matching/tasks.md) | Sequenced atomic implementation checklist (T-01 through T-27) |

### System Documentation

| File | Purpose |
|------|---------|
| [`docs/system-design.md`](docs/system-design.md) | High-level architecture, communication protocols, cross-cutting concerns, ADR log |

---

## 7. Branch Workflow

```
main          ← production-ready; protected; requires 1 approval + CI green
  └── dev     ← integration target for all feature branches
        ├── feat/<ticket-id>-<short-description>
        ├── fix/<ticket-id>-<short-description>
        ├── chore/<short-description>
        └── docs/<short-description>
```

- Branch from `dev`; open PRs back to `dev`.
- `dev → main` via a release PR; tag as `vMAJOR.MINOR.PATCH` on merge.
- No direct pushes to `main` or `dev`.
- Delete feature branches immediately after merge.
- Hotfixes branch from `main`; merge to both `main` and `dev`.

---

## 8. Contributing

### PR Checklist

Before opening a PR, confirm:

- [ ] Conventional Commit message (`feat:`, `fix:`, `docs:`, `chore:`, `test:`)
- [ ] Ticket ID linked in PR description
- [ ] No secrets or `.env` values committed
- [ ] `pnpm lint && pnpm typecheck` pass locally
- [ ] Relevant tests added or updated
- [ ] Migration file included if schema changed (`packages/db/migrations/`)
- [ ] `CHANGELOG.md` entry for any user-facing change
- [ ] PR diff ≤ 400 lines (split larger work into stacked PRs)

### Commit Format

```
<type>(<scope>): <short summary>

feat(api): add POST /v1/intake/applications route
fix(agents): handle Unstructured.io timeout in cv_analysis_node
chore(db): add ivfflat index on cv_embeddings.embedding
docs(specs): update candidate-matching design with correctness properties
test(api): add integration tests for token redemption edge cases
```

### Code Standards

- **TypeScript:** strict mode; no `any`; wrap errors in domain error classes with `correlation_id`.
- **Python:** `mypy --strict`; no bare `except:`; PEP 8; type annotations on all public functions.
- **SQL:** Drizzle query builder only — no raw SQL strings in application code.
- **Secrets:** source from AWS Secrets Manager; never hardcode or commit.
- **Logging:** Pino JSON (TS) / structlog (Python) with `run_id`, `user_id`, `agent_name` on every line.
- **Accessibility:** UI components must meet WCAG 2.1 AA; RTL layout required for Hebrew.
