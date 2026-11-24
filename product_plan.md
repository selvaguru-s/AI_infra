# AI Gateway Product Spec

Nov 14, 2026 · @Mr\_wick

> **Direction change (2026-11-22): Azure AI Foundry is the only provider.** Where this spec names other providers (OpenAI, Anthropic, Google, DeepSeek, Bedrock and aggregators), read "the models on Azure AI Foundry, from one or several Azure resources". OpenAI- and Anthropic-compatible CALLER formats stay. The current plan is `docs/plans/2026-11-22-azure-only.md`; decisions are in `docs/decisions.md`.

## Overview

We are building a multi-tenant AI platform: an OpenRouter-style marketplace where one API key from us reaches every model on Azure AI Foundry. Our endpoint replaces the OpenAI and Anthropic (Claude) API endpoints with no code change, only a new base URL and key. Tenants either bring their own provider keys or use our plan. Around the gateway sit caching, a model advisor, AI security, analytics, monitoring, and a pipeline that turns each company's traffic into its own fine-tuned model.

The gateway gets customers in the door; the moat is the data loop. Every request a tenant sends (with consent) becomes training and eval data, so the platform gets more useful and harder to leave over time. We build all of it under our own name, design, and copy.

**Target users:** SaaS companies and enterprises shipping AI features, with many teams or end customers under one account, who need cost control, safety, and eventually a cheaper model trained on their own data.

**In scope:**

- Multi-tenant platform on Supabase: organizations, projects, roles, isolated data
- One API key for every model in the marketplace (100+ models, multi-provider routing, failover)
- Drop-in replacement for the OpenAI and Anthropic APIs: change base URL and key, no code
- Access modes: bring your own provider keys (BYOK), use our plan, or both
- API keys with budgets, allowlists, rate limits, and customer tags
- Logs, analytics, and usage dashboard
- Evals: replay traffic on other models with an LLM judge
- Caching: exact, semantic, and provider prompt caching
- Model advisor: recommends and auto-routes to the best model per use case
- AI security: PII redaction, prompt-injection and jailbreak detection, content policies
- Monitoring and alerts
- Own-model pipeline: collect, curate, fine-tune, deploy

**Out of scope for now:** running our own GPU clusters (fine-tuning and hosting go through managed providers first), uncensored-model hosting, and flat "unlimited" plans until provider volume pricing is negotiated.

## Architecture

A stateless Go gateway handles every request in a fixed order: auth and limits, guardrails, cache, router, provider. Logging happens after the response, so analytics, evals, and training never add latency.

&#91;embedded content: gateway architecture · request path and data path\]

The left column is the request path. Logs flow to ClickHouse for dashboards and evals, which tune the model advisor; opted-in traffic becomes datasets that train each tenant's own models, which then appear as providers.

## Multi-tenancy on Supabase

Every row carries an `org_id`, and Postgres row-level security (RLS) in Supabase makes it impossible for one tenant to read another tenant's data, even through a buggy query.

**Tenant hierarchy:**

- **Organization** (the paying company): billing, plan, data and security policies
- **Project** (an app or environment inside the org, e.g. "Support bot – prod"): API keys, routing rules, cache settings, datasets
- **Member**: a user in the org with a role
- **End customer tag**: the org's own customers, tracked through the tags header (no login)

**Roles:** Owner (billing, delete org), Admin (keys, policies, members), Developer (keys, logs, evals), Analyst (read-only dashboards), Billing (invoices only).

**What Supabase gives us for free:**

| Need | Supabase feature |
| --- | --- |
| Sign-up, login, SSO, magic links, invites | Supabase Auth (Google, GitHub, SAML SSO on paid tiers) |
| Tenant isolation | Postgres RLS policies on `org_id` from the user's JWT claims |
| Config and metadata database | Supabase Postgres |
| Prompt and response bodies, datasets, model files | Supabase Storage (S3-compatible), one folder per org |
| Semantic cache and similarity search | `pgvector` extension |
| Live dashboard updates, alert badges | Supabase Realtime |
| Background jobs, cron (rollups, budget resets, eval runs) | `pg_cron`, Supabase Queues (`pgmq`), Edge Functions |
| Secrets (provider keys, BYOK) | Supabase Vault |
| Admin APIs for the dashboard | Auto-generated REST (PostgREST) |

**What stays outside Supabase:** the hot request path. The gateway is its own service that reads config from a Redis cache (refreshed from Supabase), so a Supabase slowdown never blocks inference. Raw request logs go to ClickHouse, because Postgres slows down at hundreds of millions of rows.

**Isolation rules:**

1. The gateway resolves `org_id` and `project_id` from the API key hash, never from a request field.
2. Cache keys, vector rows, logs, datasets, and fine-tuned models are all namespaced by `org_id`; nothing is shared across tenants unless the org opts in.
3. Per-org data region (e.g. India, US, EU) is set at org creation for enterprise plans.
4. Deleting an org purges its logs, bodies, datasets, cache entries, and models within 30 days.

## Feature 1: Drop-in gateway, BYOK and failover

One API key from us reaches every model in our marketplace. Our endpoint is a drop-in replacement for both the OpenAI API and the Anthropic (Claude) API: an existing app changes only its base URL and API key, usually two environment variables, and no code.

**How a user switches (no code change):**

| User's app uses | They change | To |
| --- | --- | --- |
| OpenAI SDK or REST | `OPENAI_BASE_URL`, `OPENAI_API_KEY` | `https://api.<our-domain>/v1`, our key |
| Anthropic SDK or REST | `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | `https://api.<our-domain>`, our key |
| LangChain, LlamaIndex, Vercel AI SDK, Cursor, Claude Code, n8n, etc. | Their base URL and key setting | Same as above |

Both official SDKs read these environment variables, so apps that use them need no code change. Apps that hard-code the base URL need a one-line change; the docs should say so honestly.

**Both formats reach all models.** A request in OpenAI format can call any Azure-hosted model (GPT, Llama, Mistral, DeepSeek, Grok and others), and a request in Anthropic format can call the same models. The gateway translates the request and the response (including streaming events, tool calls, images, and usage) to whatever format the caller used. Native model names work unchanged (`gpt-5`, `gpt-4.1`), so existing code keeps its model strings.

**Endpoints (v1):**

| Endpoint | Compatible with | Purpose |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI | Chat, streaming, tools, JSON mode, vision |
| `POST /v1/responses` | OpenAI | Newer OpenAI Responses API |
| `POST /v1/embeddings` | OpenAI | Embeddings |
| `GET /v1/models` | OpenAI and Anthropic | Models this key may use |
| `POST /v1/messages` | Anthropic | Messages format for callers that use the Anthropic SDK, streaming, tools, vision (translated, any model answers) |
| `POST /v1/messages/count_tokens` | Anthropic | Token counting |
| Later: `/v1/images`, `/v1/audio` (the Gemini-native endpoint is dropped with the Azure-only pivot) | OpenAI, Google | Multimodal |

Auth accepts both header styles: `Authorization: Bearer <key>` (OpenAI) and `x-api-key: <key>` (Anthropic), and ignores or passes through `anthropic-version` and `OpenAI-Organization` headers.

**Model catalog:** each public model name (e.g. `claude-sonnet-5.5`) maps to an ordered list of provider routes. Each route holds the provider, the provider's model id, input and output price per million tokens, context length, and supported features (tools, vision, JSON).

**Provider adapters:** one adapter: Azure (OpenAI wire format), instantiated once per Azure resource or region. Each adapter maps OpenAI request fields to the provider format and maps responses, errors, usage, and stream chunks back.

**Failover rules:**

1. Try routes in the order configured for the model (a key or org may override the order).
2. Fail over on 429, 5xx, timeouts, and connection errors. Do not fail over on 400-class request errors; return them to the caller.
3. For streams, fail over only before the first token is sent. After that, end the stream with an error event.
4. Retry at most 3 routes per request, with a 60 s overall timeout.
5. Track provider health with a circuit breaker: after 5 failures in 30 s, skip that route for 60 s, then send one probe request.
6. Return the route actually used in a response header, so customers can see failovers.

**Edge cases:** a feature the fallback provider lacks (e.g. vision) skips that route; token counts differ between providers, so cost always uses the provider's reported usage; a request id header makes each request traceable in Logs.

**Access modes: our plan or bring your own key (BYOK).** Each org, project, or key picks a mode:

| Mode | Who pays the provider | How it works |
| --- | --- | --- |
| Platform | We do; tenant pays us | Requests use our provider accounts; tenant gets every model in the marketplace |
| BYOK | Tenant pays the provider directly | Tenant saves their Azure key and endpoint in our dashboard (encrypted in Supabase Vault); requests to Azure models use their key |
| Hybrid | Both | BYOK where the tenant has a key, platform for every other model, optionally platform as fallback when their key is rate-limited |

In every mode the tenant keeps one API key from us and gets the same logs, caching, security, analytics, and routing. BYOK keys are validated on save, never shown again, and usable only by that tenant. Pricing for each mode is decided later.

## Feature 2: API keys, budgets and customer tags

Each org can create many API keys, and each key carries its own limits, so one key per environment, team, or end customer is possible.

**Key settings:**

| Setting | Behavior when exceeded or not matched |
| --- | --- |
| Name, environment, created by | Shown in Logs and the dashboard |
| Monthly budget (USD) | Requests rejected with 402 and a clear error; alert email at 80% and 100% |
| Daily budget (USD), optional | Same as monthly, resets at 00:00 UTC |
| Model allowlist | Request for any other model returns 403 |
| Rate limits: requests/min and tokens/min | 429 with a `Retry-After` header |
| Expiry date, optional | 401 after the date |
| Default tags | Added to every request made with the key |

**Customer attribution:** callers send a tags header (our own name, e.g. `X-Gateway-Tags: customer=acme,feature=summarize`). Tags are stored on each log row and power per-customer cost and usage views. Optionally, a per-tag budget caps spend for a single end customer.

**Key security:** show the secret once at creation, store only a hash (SHA-256 plus a visible prefix such as `gw_live_ab12`), allow rotation with an overlap window, and record every create, edit, and revoke in an audit log.

**Enforcement:** limits are checked before the provider call using counters in Redis. Spend is reserved from an estimate before the call and corrected with real usage after it, so parallel requests cannot overspend by much.

## Feature 3: Logs and usage dashboard

Every request becomes one log row with its cost and outcome, and the dashboard rolls those rows up by time, model, key, and customer tag.

**Logs page:**

- Columns: time, status, model, provider route used, key, tags, input and output tokens, cost (USD), latency, time to first token, failover count
- Filters: last 24 hours, 7 days, 30 days, custom range; model; key; status; tag; cost above a threshold
- Detail drawer: full request and response bodies (if the org enables body storage), headers, every route attempted with its error
- Export to CSV; retention 30 days by default, configurable per plan
- Privacy switch per org: store metadata only, or metadata plus bodies

**Dashboard metrics:**

| Metric | Breakdown |
| --- | --- |
| Spend this month, and projected month-end spend | By day, model, key, tag |
| Requests and error rate | By day, model, provider |
| Input and output tokens | By day, model |
| Latency p50 / p95 and time to first token | By model, provider |
| Failover rate | By provider |
| Top customers by spend | By tag value |

**Per-model table:** requests, tokens, spend, average cost per request, and error rate for each model, sorted by spend.

**Data path:** the gateway writes log events to a queue after each response, so logging never slows a request. A worker inserts them into ClickHouse; dashboard charts query hourly rollups.

## Feature 4: Evals and traffic replay

Evals answer one question before a customer switches models: would a cheaper or faster model answer our real traffic about as well? They need body storage on, because replay uses logged prompts.

**Flow:**

1. Pick a dataset: a sample of logs filtered by model, tag, date range, and size (e.g. 500 requests), or an uploaded JSONL file.
2. Pick one or more candidate models.
3. Pick a judge model and a rubric: a built-in one (correctness, helpfulness, format match) or a custom prompt.
4. Run: each prompt goes to every candidate through the normal gateway path; the judge compares each candidate's answer with the original answer and returns a 0 to 1 score plus a one-line reason.
5. Report: average score, win/tie/loss against the original, cost per request, latency p50/p95, and the 20 lowest-scoring examples side by side.

**Rules:**

- Eval runs are billed like normal traffic and shown as a cost estimate before they start
- Runs execute in a background job queue with concurrency limits per org
- A run can be cancelled; partial results are kept
- Tool-call requests are replayed without executing the tools; only the model's first reply is judged

**Later:** pairwise judging (A vs B), human spot-check labels, and scheduled weekly evals that alert when a cheaper model catches up.

## Feature 5: Caching

Caching cuts cost and latency for repeated or similar prompts, and the dashboard shows the money it saved, which is a strong selling point.

| Layer | How it works | Best for |
| --- | --- | --- |
| Exact cache | Hash of model + messages + parameters; hit returns the stored answer in \~5 ms | FAQ bots, retries, test suites |
| Semantic cache | Embed the last user message; if a past prompt in the same project is above a similarity threshold (default 0.95), return its answer | Support and search assistants with rephrased questions |
| Provider prompt caching | Azure's own prompt caching applies on its own; keep long system prompts stable | Long system prompts and RAG context |

**Controls (per project, overridable per request with a header):** on/off per layer, TTL (default 1 hour), similarity threshold, skip when `temperature > 0` unless forced, and never cache requests with tools or flagged PII.

**Storage:** exact cache in Redis; semantic cache in `pgvector`, namespaced by `org_id` and `project_id`. Never shared across tenants.

**Analytics:** hit rate, tokens saved, and USD saved per day, project, and model. Responses carry a `cache: hit | miss | semantic` header.

## Feature 6: Model advisor and smart routing

The advisor tells each tenant which model to use for each use case, backed by their own traffic and eval scores rather than public leaderboards.

**Three modes:**

1. **Recommend (dashboard):** the system groups a project's traffic into use cases (classification, extraction, summarization, coding, chat, RAG answers) using a small, cheap classifier model. For each group it shows the current model, cost, and quality, plus 2–3 cheaper or better options with eval scores and projected monthly savings, e.g. "Ticket tagging: switch from a frontier model to a small one, quality 0.93 vs 0.94, save about 80%".
2. **Auto-route (opt-in):** callers send `model: "auto"` with an optional goal (`cost`, `quality`, `speed`, or a max price). A lightweight router picks the model per request from the prompt's use case, length, and the tenant's eval history.
3. **Cascade:** try a cheap model first; if a confidence check or judge fails, retry on a stronger model. Tenants set the rule and see how often each step answered.

**Inputs:** eval results (Feature 4), production error and latency data, user feedback sent back through a `/v1/feedback` endpoint (thumbs up/down by request id), and a public baseline score table we maintain per model and task.

**Guardrails:** auto-route never picks a model outside the key's allowlist or the org's data-region and security policy, and the chosen model is always returned in the response.

## Model selection logic

Every request resolves to exactly one model through a fixed order of rules. Users control that order from the dashboard, per org, project, or agent, without changing their code.

**Three selection modes:**

| Mode | What the user sets | What happens |
| --- | --- | --- |
| Default | One default model per scope | Requests with `model: "default"` (or remapped to default) use the nearest default: agent, then project, then org, then platform |
| Auto | A goal (cost, balanced, quality, speed) and optional limits (max price per 1M tokens, max latency, allowed models) | The auto router detects the task and picks the best model per request |
| Specific | An exact model, e.g. `claude-sonnet-5-5` | That model is used, with optional fallback models if it is down |

**Agent profiles.** An agent profile is a named setting such as "support-bot" or "code-reviewer", holding: mode, fixed model or auto goal and limits, fallback models, a lock switch, and a budget. A request is matched to an agent in one of three ways, first match wins:

1. **Its API key** (recommended, zero code change): create one key per agent and attach the profile to the key.
2. **A header:** `X-Agent: support-bot`.
3. **The model string:** `model: "@support-bot"`.

**Lock switch.** When a profile is locked, it ignores the model name written in the user's code. This is how a user changes the model of an existing agent from the dashboard without touching code.

**Override rules.** Rules remap a requested model name to something else, e.g. "when code asks for `gpt-4o`, use auto (goal: cost)" or "`claude-*` → `claude-sonnet-5-5`". Rules exist at key, agent, project, and org scope; the most specific matching rule wins. Wildcards are allowed.

**Resolution order (runs on every request, target under 5 ms excluding auto-router task detection):**

1. **Identify scope:** org and project from the API key; agent profile from the key, then the `X-Agent` header, then an `@name` model string.
2. **Read the requested model** from the request body.
3. **Apply override rules:** key, then agent, then project, then org; first match rewrites the requested model.
4. **Apply the lock:** if the agent profile is locked, the profile's mode replaces whatever the request asked for.
5. **Resolve the mode:** an exact model name → Specific; `default` → Default; `auto` → Auto router; an unknown name → error, unless the project setting "unknown model → default" is on.
6. **Policy check:** org allowlist, data region, security policy, a usable key (BYOK key or platform plan), and required capabilities (tools, images, JSON, context length). Org policy always wins over every lower setting.
7. **On a failed check:** a model the user picked explicitly returns a clear 403 or 400 error with the reason; it is never silently swapped. Default and Auto move to the next candidate.
8. **Route and fail over:** providers for that model in order; if all fail, the profile's fallback models; otherwise 503.
9. **Report:** response headers `x-model-requested`, `x-model-used`, `x-selection-mode`, `x-selection-reason`, `x-agent`, and a row in `routing_decisions`.

**Auto router logic:**

1. **Filter candidates:** keep only models that pass the policy check in step 6, are healthy (circuit breaker closed), and fit the request's token count.
2. **Detect the task:** first fixed rules (tools present → tool use; images → vision; `response_format` set → extraction), then a small embedding classifier on the system prompt and last user message. Output: task type (chat, classification, extraction, summarization, coding, reasoning, RAG answer, translation, creative), difficulty 1–5, and language. Cache the result by system-prompt hash, since an agent reuses one system prompt.
3. **Score each candidate** with the formula below and pick the highest.
4. **Keep sessions sticky:** requests with the same session id (header, or hash of system prompt + first user message) stay on the chosen model for 30 minutes unless it fails. This keeps behavior consistent and prompt caches warm.
5. **Optional cascade:** try the top cheap model first; if a format check or a quick judge fails, retry once on the best high-quality model.
6. **Optional exploration:** with the tenant's opt-in, 2% of auto traffic goes to the runner-up and is judged in the background, so scores stay current.

```latex
\text{score}(m) = w_q \cdot Q(m,t) - w_c \cdot C(m) - w_l \cdot L(m)
```

Q is the quality of model m on task t (0 to 1). C is the estimated cost of this request (known input tokens + expected output tokens), scaled 0 to 1 across candidates. L is the model's recent p95 latency, scaled the same way. Models with Q below a floor (default: 90% of the best candidate's Q, higher for difficulty 4–5) are dropped before scoring.

```latex
Q(m,t) = \frac{n \cdot Q_{\text{tenant}} + k \cdot Q_{\text{global}}}{n + k}, \quad k = 50
```

Q blends the tenant's own judged results (n samples from evals, the background judge, and thumbs up/down) with our global baseline table, so new tenants get sensible picks and established tenants get picks tuned to their data.

| Goal | w\_q (quality) | w\_c (cost) | w\_l (latency) |
| --- | --- | --- | --- |
| Cost | 0.40 | 0.50 | 0.10 |
| Balanced (default) | 0.60 | 0.30 | 0.10 |
| Quality | 0.85 | 0.10 | 0.05 |
| Speed | 0.50 | 0.10 | 0.40 |

**Suggestions.** A weekly job compares, for every agent and task type, the current model with other candidates. It suggests a switch when another model scores within 0.02 on quality and costs at least 30% less, or scores 0.05 higher at similar cost. Each suggestion has **Apply** (sets the agent's model or adds a rule) and **Try on 10% of traffic** (a canary judged for a week before full switch).

**Worked examples:**

| Request | Settings | Model used and reason |
| --- | --- | --- |
| `model: "gpt-4o"`, key of agent support-bot | support-bot: Specific `claude-haiku-5-5`, locked | `claude-haiku-5-5`: agent is locked |
| `model: "gpt-4o"` | Project rule `gpt-4o` → auto, goal cost; task detected as classification | Cheapest model above the quality floor for classification |
| `model: "default"` | Project default `gpt-5-mini` | `gpt-5-mini`: project default |
| `model: "auto"`, message contains an image | Goal balanced | Best-scoring vision-capable model |
| `model: "@code-reviewer"` | code-reviewer: Auto, goal quality, max $15 per 1M output tokens | Highest-quality coding model under the price cap |
| `model: "claude-opus-5-5"` | Org allowlist excludes it | 403 error: "model not allowed by org policy" |

**Dashboard screens:** Models (org default, allowlist, platform or BYOK per provider), Agents (list of profiles with mode, model, goal, lock, fallbacks, spend), Rules (requested → used, with scope and hit count), Suggestions, and a "Why this model?" tester that shows the full decision for a sample prompt.

**New tables:** `model_profiles` (org\_id, project\_id, name, mode, fixed\_model, goal, limits, fallbacks, locked), `model_rules` (scope, scope\_id, pattern, action, target, priority), `routing_decisions` (request\_id, profile, rule\_id, mode, candidates with scores, chosen, reason), and `model_task_scores` (org\_id or global, model, task, quality, samples, updated\_at).

&#91;embedded content: model selection · resolution order on every request\]

Rules and the lock run before the mode is chosen, so a dashboard setting can change an agent's model without touching code. Only Default and Auto ever fall through to another model.

## Feature 7: AI security

Security runs as guardrails before and after each model call, configured per project as a policy, so companies can prove to their own customers that AI use is controlled.

| Guardrail | Stage | Action options |
| --- | --- | --- |
| PII detection (email, phone, Aadhaar, PAN, card numbers, names) | Input and output | Log, mask before sending, block |
| Secrets detection (API keys, passwords, tokens) | Input | Mask, block |
| Prompt injection and jailbreak detection | Input, and retrieved RAG content | Flag, block |
| Content moderation (toxicity, self-harm, sexual, violence) | Input and output | Flag, block |
| Topic and keyword rules (e.g. no legal advice, no competitor names) | Output | Rewrite with a fallback message, block |
| Output format check (valid JSON, schema match) | Output | Retry once, fail |
| Data residency and provider allowlist (e.g. no providers that train on data) | Routing | Skip route |

**Engines:** start with open-source checks (Microsoft Presidio for PII, regex packs for secrets, Llama Guard or a similar classifier for moderation, a fine-tuned small model for injection). Run fast checks inline (target under 30 ms added) and slow ones asynchronously in "flag" mode.

**Security dashboard:** blocked and flagged requests by type, top offending keys and end customers, and a review queue where admins mark false positives (which also becomes training data for the detectors).

**Platform security:** keys hashed, provider keys in Supabase Vault, audit log of every admin action, IP allowlists per key, SSO and 2FA, encryption at rest, and SOC 2 controls planned from day one.

## Feature 8: Monitoring and alerts

Monitoring watches three things for each tenant (money, health, and quality) and alerts before customers notice a problem.

| Alert | Default trigger | Channels |
| --- | --- | --- |
| Budget | 50%, 80%, 100% of key, project, or customer-tag budget | Email, Slack, webhook |
| Spend anomaly | Hourly spend above 3x the 7-day average for that hour | Email, Slack |
| Error rate | Above 5% for 5 minutes on a project or model | Slack, webhook, PagerDuty |
| Latency | p95 above the project's target for 10 minutes | Slack, webhook |
| Provider outage | Circuit breaker open on a route | Status page, Slack |
| Quality drift | Average judge score or thumbs-down rate drops 10% week over week | Email |
| Security spike | Blocked requests above 5x normal | Email, Slack |

**Tracing:** each request gets a trace with spans for auth, guardrails, cache, routing, each provider attempt, and post-checks. Tenants can send their own `trace_id` and session id to group multi-step agent runs.

**Public status page:** live health per provider and model, built from our own traffic.

**Export:** OpenTelemetry export so enterprises can pipe traces into Datadog, Grafana, or their own stack.

## Feature 9: Own-model pipeline

Each tenant can turn its own traffic into a smaller fine-tuned model that serves its main use cases at a fraction of the cost, with the frontier model kept as a fallback. The data belongs to the tenant and is used only for that tenant's models.

**Pipeline stages:**

1. **Collect (opt-in per project):** store prompt, response, model, judge score, user feedback, and use-case label for each request. Off by default; an admin turns it on and accepts a data-use agreement.
2. **Clean:** strip or mask PII and secrets with the Feature 7 detectors, drop blocked and errored requests, and deduplicate near-identical prompts.
3. **Curate:** keep high-quality examples (thumbs up, judge score above 0.8, no follow-up correction), balance across use cases, and let the tenant review and edit samples in a dataset editor. Datasets are versioned.
4. **Audit:** before training, a report shows dataset size, use-case mix, PII scan results, and a held-out test set (10%).
5. **Train:** LoRA or full fine-tune of an open-weight base model (e.g. Llama, Qwen, Mistral, Gemma families) through a managed service such as Together, Fireworks, or Modal first. Self-hosted GPUs come later.
6. **Evaluate:** run the held-out set and a slice of live traffic through Feature 4 against the current model. Ship only if quality is within the tenant's set tolerance.
7. **Deploy:** the model appears in the tenant's catalog as `org/<name>-v1`, served on a managed endpoint, routed by the model advisor, with automatic fallback to the frontier model on low confidence or errors.
8. **Improve:** retrain monthly or when enough new data arrives; compare each version and roll back with one click.

**Legal and trust requirements:**

- Explicit opt-in, a clear data processing agreement, and export and deletion of all collected data on request
- Never pool one tenant's data into another tenant's model or a shared model without written consent
- Check provider terms: several model providers forbid using their outputs to train competing models, so the default training source must be outputs from models whose licence allows it, or the tenant's own human-written data
- Data stays in the tenant's chosen region

## More features to add later

These fit the same platform and reuse the same data, ranked by value against effort.

| Idea | What it does | Effort |
| --- | --- | --- |
| Prompt management | Versioned prompt templates with variables, A/B tests, and rollback, called by id from code | Medium |
| Batch API | Cheap async jobs on provider batch endpoints (often \~50% cheaper) | Medium |
| Playground | Compare 2–4 models side by side on one prompt with cost and latency | Low |
| Usage-based rebilling | Export per-customer cost so SaaS tenants can invoice their own customers, with markup | Low |
| (Dropped, Azure-only) Gemini-native endpoint | Drop-in for apps written with Google's Gemini SDK | Medium |
| RAG as a service | Upload documents, auto-chunk and embed into `pgvector`, query through the gateway | High |
| Agent and tool tracing | Visual timeline of multi-step agent runs with tool calls | Medium |
| Multimodal endpoints | Images, speech-to-text, text-to-speech, and video routed the same way | Medium |
| Self-hosted edition | Docker / Kubernetes package for banks and governments | High |
| Model marketplace for tenant models | Tenants publish their fine-tuned models for others to use, with revenue share | High |
| SDKs and integrations | Python and TypeScript SDKs, LangChain, LlamaIndex, Vercel AI SDK, n8n | Low |
| INR billing and UPI | Local payments through Razorpay alongside Stripe | Low |

## Data model

Configuration lives in Supabase Postgres with RLS on `org_id`; high-volume request logs live in ClickHouse; bodies, datasets, and model files live in Supabase Storage.

| Table | Store | Key fields |
| --- | --- | --- |
| `orgs` | Supabase | id, name, plan, region, data\_collection\_enabled, retention\_days, security\_policy\_id |
| `projects` | Supabase | id, org\_id, name, environment, cache\_settings, routing\_settings |
| `org_members` | Supabase | org\_id, user\_id (Supabase Auth), role |
| `api_keys` | Supabase | id, org\_id, project\_id, prefix, secret\_hash, budgets, rpm, tpm, allowed\_models\[\], ip\_allowlist, default\_tags, expires\_at, revoked\_at |
| `models` | Supabase | id, public\_name, owner\_org\_id (null = public, set = tenant's own model), capabilities, context\_length |
| `model_routes` | Supabase | model\_id, provider, provider\_model\_id, priority, input\_price, output\_price, region, trains\_on\_data, enabled |
| `provider_credentials` | Supabase Vault | provider, secret, org\_id (null = platform, set = BYOK) |
| `security_policies` | Supabase | id, org\_id, rules (JSON: guardrail, stage, action) |
| `tag_budgets` | Supabase | org\_id, tag\_key, tag\_value, monthly\_budget\_usd |
| `alert_rules` / `alerts` | Supabase | org\_id, type, threshold, channels / rule\_id, fired\_at, resolved\_at |
| `semantic_cache` | Supabase (`pgvector`) | org\_id, project\_id, model, embedding, prompt\_hash, response\_ref, expires\_at |
| `requests` | ClickHouse | id, ts, org\_id, project\_id, key\_id, model, provider, status, cache\_status, guardrail\_flags, use\_case, tokens, cost\_usd, latency\_ms, ttft\_ms, attempts, tags, trace\_id |
| `request_bodies` | Supabase Storage | org\_id/request\_id.json |
| `feedback` | Supabase | request\_id, org\_id, rating, comment |
| `eval_runs` / `eval_results` | Supabase | run settings and status / per-request score, reason, cost |
| `datasets` / `dataset_items` | Supabase + Storage | org\_id, version, source filter, size, pii\_scan / item, label, included |
| `training_jobs` | Supabase | org\_id, dataset\_version, base\_model, method, provider, status, metrics, output\_model\_id |
| `audit_log` | Supabase | org\_id, actor, action, target, ts |

## Tech stack and build plan

Use Supabase for everything except the hot request path and log analytics. Use Go for the gateway and Python for the ML services. A team of 3 to 4 engineers can ship the full scope in about 6 months (rough estimate), with a sellable gateway in the first 6 weeks.

**Recommended stack:**

| Layer | Choice | Why |
| --- | --- | --- |
| Gateway (hot path) | Go, stateless, behind Cloudflare | Low memory and latency for thousands of concurrent streams; easy to scale horizontally |
| Auth, tenants, config DB | Supabase (Auth, Postgres + RLS, Vault) | Multi-tenant login, roles, and isolation with little custom code |
| Files, datasets, bodies | Supabase Storage | S3-compatible, per-org folders with RLS |
| Vector search (semantic cache, RAG later) | Supabase `pgvector` | No extra vector database to run |
| Jobs and schedules | Supabase Queues (`pgmq`) + `pg_cron` + Edge Functions | Rollups, budget resets, alert checks, eval and training jobs |
| Hot config, counters, exact cache | Redis (Upstash or managed Valkey) | Microsecond reads for keys, limits, and cache hits |
| Log pipeline | Redis Streams first, Kafka or Redpanda at scale, into ClickHouse Cloud | Billions of log rows, fast dashboards |
| ML services | Python + FastAPI | Presidio PII, injection and moderation classifiers, embeddings, use-case classifier, router |
| Fine-tuning and custom-model hosting | Together, Fireworks, or Modal APIs first | No GPU operations until volume justifies it |
| Dashboard | Next.js + TypeScript, Tailwind, shadcn/ui, Recharts, on Vercel | Fast to build, Supabase client SDK built in |
| Billing | Stripe (global) + Razorpay (India, INR, UPI), metering through Stripe Meters or Lago | Usage-based plans and credits |
| Observability | OpenTelemetry, Grafana + Prometheus, Sentry | Our own monitoring, and the export path for tenants |
| Hosting | Gateway on Fly.io or Railway at first, then AWS (ECS) in Mumbai, US, and EU regions | Low latency per region; data residency |
| Infra and CI | Terraform, GitHub Actions, Docker | Repeatable environments |
| Head start | Study or fork an open-source gateway (LiteLLM, Portkey gateway) for provider adapters | Hundreds of adapters already written; check each licence first |

**Phases:**

1. **Weeks 1–6: Core gateway + tenancy.** Supabase setup (orgs, projects, roles, RLS), Go gateway with OpenAI- and Anthropic-compatible endpoints and format translation, BYOK and platform modes, 5 providers and 50+ models, streaming, failover, API keys with budgets and limits, exact cache, basic logs. Launch to first design partners.
2. **Weeks 7–10: Analytics and monitoring.** ClickHouse pipeline, usage dashboard, per-customer views, alerts, tracing, status page, Stripe and Razorpay billing.
3. **Weeks 11–14: Security.** Guardrail service (PII, secrets, injection, moderation), policies per project, security dashboard, audit log, SSO.
4. **Weeks 15–18: Intelligence.** Semantic cache, evals with LLM judge, feedback endpoint, use-case classifier, model advisor recommendations.
5. **Weeks 19–24: Own-model pipeline.** Opt-in data collection, cleaning, dataset editor, managed fine-tuning, eval gate, deploy with fallback; `model: "auto"` routing.
6. **After launch:** items from the backlog table above, ordered by what paying tenants ask for.

**Risks:**

- Provider terms: some providers restrict reselling access or using outputs to train other models; review each before launch and before training
- Trust: data collection must be opt-in and visible, or enterprises will not sign
- Margins: pass-through pricing plus markup is safe; caching savings and own models raise margins later
- RLS mistakes leak tenant data; add automated cross-tenant tests to CI
- Supabase limits at scale (connections, row counts); keep logs out of Postgres and use connection pooling
- Compliance work (DPA, SOC 2, India's DPDP Act, GDPR) takes months; start early

## Open questions

- [ ] Pricing model: pass-through cost plus a percentage markup, or flat monthly plans with included credit? And the platform fee for BYOK. Deferred: decide after the build.
- [ ] When a tenant's own key is rate-limited, should BYOK traffic fall back to our platform keys by default, or only if they opt in?
- [ ] Which 5 providers come first?
- [ ] Self-hosted / on-prem option for enterprise customers, or cloud only?
- [ ] Product name, domain, and visual identity (must be our own, not modelled on the reference site)

* [ ] Which regions at launch: India (Mumbai) only, or India + US?
* [ ] Should tenants be able to pool anonymized data into a shared model for a discount, or keep strict per-tenant only?
* [ ] Is auto-routing priced the same as the chosen model, or does it carry a small fee?
* [ ] Which base model families to offer for fine-tuning first?

Sources: [Experiential Labs homepage](https://www.experientiallabs.ai/), read 14 Nov 2026. OpenRouter is referenced as a product model only; its details were not checked for this revision.
