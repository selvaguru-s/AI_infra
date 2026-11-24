# AI Gateway

One API key for every model. A multi-tenant gateway with an OpenAI- and Anthropic-compatible endpoint that routes to the models on Azure AI Foundry (one or several Azure resources, with failover between them), with budgets and limits, caching, logs and analytics, evals, an advisor and auto-router that finds cheaper models, prepaid billing, and a dashboard. A separate operator app manages the model catalog and platform pricing.

| Part | Folder | Stack |
|---|---|---|
| Gateway and workers | `gateway/` | Go |
| Customer dashboard + public Models/Docs/Status | `dashboard/` | Next.js 15, shadcn/ui |
| Operator admin app (owner only) | `admin/` | Next.js 15, own port and session |
| Database, auth, vault | `supabase/` | hosted Supabase (Postgres, RLS) |
| Logs and analytics | `infra/clickhouse/` | ClickHouse (local binary) |

## Start here
- **Install and run:** [docs/team-guide/SETUP.md](docs/team-guide/SETUP.md)
- **How the project is organised, how we work, what is open:** [docs/team-guide/DEVELOPMENT.md](docs/team-guide/DEVELOPMENT.md)
- **Prompts to start a work session (also for AI assistants):** [docs/team-guide/PROMPTS.md](docs/team-guide/PROMPTS.md) and [CLAUDE.md](CLAUDE.md)
- Product spec [product_plan.md](product_plan.md) · build plan [ROADMAP.md](ROADMAP.md) · live checklist [PROGRESS.md](PROGRESS.md) · decisions [docs/decisions.md](docs/decisions.md)

## Quick start (after the setup guide)
```bash
scripts/dev-up.sh                         # dashboard :3000, operator app :3100, gateway :8086, mock LLM
scripts/operator.sh add you@example.com   # your operator login for :3100
make e2e                                  # (stack stopped) ~690 checks against the real stack with a mock Azure
```
Azure AI Foundry is the only provider. Everything is verified against a mock Azure; no real Azure key has been used yet.
