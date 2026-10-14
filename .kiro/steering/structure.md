# Structure Steering — HasoubLabs Career Platform

## Repository Layout

```
HasoubLabs-career-platform/
├── apps/
│   ├── web/                  # Next.js 14 frontend (App Router)
│   ├── api/                  # Fastify REST + tRPC backend
│   └── agents/               # LangGraph multi-agent service (Python 3.12)
├── packages/
│   ├── ui/                   # Shared shadcn/ui component library
│   ├── db/                   # Drizzle schema, migrations, seed scripts
│   ├── types/                # Shared TypeScript domain types + Zod schemas
│   └── config/               # Shared ESLint, TS, Tailwind configs
├── infra/                    # Terraform modules (per service)
├── .kiro/
│   ├── steering/             # product.md · tech.md · structure.md
│   └── specs/                # Per-feature: requirements / design / tasks
│       └── candidate-matching/
├── docs/                     # System design, ADRs, runbooks
├── .github/
│   └── workflows/            # CI/CD pipeline definitions
├── turbo.json
├── package.json              # Root pnpm workspace
└── README.md
```

---

## Naming Conventions

| Artefact | Convention | Example |
|----------|-----------|---------|
| Directories | `kebab-case` | `candidate-matching/` |
| TypeScript files | `kebab-case` | `cv-analysis.service.ts` |
| React components (file + export) | `PascalCase` | `CandidateCard.tsx` |
| Python modules | `snake_case` | `cv_analysis_agent.py` |
| DB tables | `snake_case` | `candidate_profiles` |
| DB columns | `snake_case` | `created_at` |
| Environment variables | `SCREAMING_SNAKE_CASE` | `DATABASE_URL` |
| REST API route segments | `kebab-case` | `/v1/candidate-profiles` |
| Zod schemas | `PascalCase` + `Schema` suffix | `CandidateProfileSchema` |
| Drizzle table definitions | `camelCase` const + `snake_case` table name | `export const candidateProfiles = pgTable('candidate_profiles', ...)` |

---

## Branch Workflow (GitHub Flow + release branches)

```
main          ← production-ready; protected; requires 1 approval + CI green
  └── dev     ← integration branch; all feature branches target here
        ├── feat/<ticket-id>-<short-description>   e.g. feat/CP-12-cv-upload-endpoint
        ├── fix/<ticket-id>-<short-description>    e.g. fix/CP-34-hebrew-parse-null
        ├── chore/<short-description>              e.g. chore/upgrade-langchain
        └── docs/<short-description>               e.g. docs/adr-vector-store
```

**Rules:**
- Always branch from `dev`; open PRs back to `dev`.
- `dev` → `main` via a release PR; tag as `vMAJOR.MINOR.PATCH` on merge.
- No direct pushes to `main` or `dev`.
- Delete feature branches immediately after merge.
- Hotfixes branch from `main`, merge to both `main` and `dev`.

---

## Folder Responsibilities

| Folder | Owner | Contains |
|--------|-------|---------|
| `apps/web` | Frontend | Pages, layouts, route handlers, client components, i18n strings |
| `apps/api` | Backend | Fastify routes, tRPC routers, domain services, BullMQ workers |
| `apps/agents` | AI/ML | LangGraph graphs, agent nodes, tool definitions, PII sanitizer |
| `packages/db` | Backend | Drizzle schema, migration files, seed scripts |
| `packages/types` | Full-stack | Zod schemas + inferred TS types shared across apps |
| `packages/ui` | Frontend | Reusable accessible components (shadcn/ui wrappers) |
| `packages/config` | Platform | Shared ESLint flat config, tsconfig bases, Tailwind preset |
| `infra/` | Platform | Terraform root modules, variable definitions, remote state config |
| `.kiro/specs/` | Feature leads | Per-feature requirements, design, and task files |
| `docs/` | All | System design doc, ADRs, runbooks |

---

## Spec File Conventions

Every feature spec lives under `.kiro/specs/<feature-slug>/` and **must** contain exactly three files:

| File | Purpose |
|------|---------|
| `requirements.md` | EARS statements + Gherkin acceptance criteria |
| `design.md` | Architecture, data models, agent flow diagrams, error strategies |
| `tasks.md` | Sequenced atomic checklist (`[ ]`) with task dependencies and DoD |

Spec files are the source of truth for feature scope. Implementation may not exceed what is specified without updating the spec first.

---

## PR & Commit Checklist

- [ ] Conventional Commit message (`feat:`, `fix:`, `docs:`, `chore:`, `test:`)
- [ ] Ticket ID linked in PR description
- [ ] No secrets or `.env` values committed
- [ ] `pnpm lint && pnpm typecheck` pass locally
- [ ] Relevant tests added or updated
- [ ] Migration file included if schema changed
- [ ] `CHANGELOG.md` entry for any user-facing change

---

## Monorepo Commands (Turborepo)

| Command | Action |
|---------|--------|
| `pnpm dev` | Start all apps in dev mode (web + api) |
| `pnpm build` | Build all apps and packages |
| `pnpm lint` | Lint entire monorepo |
| `pnpm typecheck` | Type-check entire monorepo |
| `pnpm test` | Run all unit + integration tests |
| `pnpm --filter @hasoublabs/db db:migrate` | Apply pending migrations |
| `pnpm --filter @hasoublabs/db db:seed` | Load dev seed data |

---

<!-- TODO: Add CODEOWNERS file mapping folders to teams (Q1) -->
<!-- TODO: Configure branch protection rules on GitHub (Q1) -->
<!-- TODO: Add ADR template to docs/adr/ (Q1) -->
