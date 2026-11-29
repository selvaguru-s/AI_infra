# Phase 4 Security plan (2026-11-29): small security models + platform security

## Context
The old Phase 4 (ROADMAP 4.1-4.7, then the Azure-only rewrite G0-G5 of 2026-11-22) was "Azure filters + Go regex masking + policies". The owner wants it more robust: small ML models that act as **security-only judges**, switchable by the customer, split into small modules that are easy to implement one per session. This session only writes the plan; no code.

Owner decisions (2026-11-29, this conversation):
- Small models run in a **CPU sidecar** first (Python + ONNX Runtime, no GPU). Customers switch each guardrail on/off in Settings.
- **Per-project mode**: default `flag` (runs in the background, adds no latency). A project can set a guardrail to `block` (inline, strict time budget, fail-open or fail-closed).
- Threats in scope: prompt injection/jailbreak (including indirect, through RAG and tool results), PII and secret leaks, harmful content, agent/tool abuse.
- **Security-only judge**: judges get only a security slice (latest user turn, tool results and retrieved text, the answer) with a size cap, never the whole history. They return a label and a score, never free text.
- English only for now.
- Settings: **org baseline + project override**. A project can be stricter, never weaker.
- **Keep Azure's filter results** as an extra layer (they are free and today they are dropped).
- Pricing: **decide later** (build free in dev).
- Streaming: flag after the stream ends by default. Projects in output-block mode can choose **hold-back** (text released in checked windows).
- Platform security (audit log screen, IP allowlist screen, 2FA, SSO) **first**.
- Grey zone: a bigger **LLM judge in the background, later**. It only flags and feeds the review queue, never blocks.

This replaces the 2026-11-22 line "Phase 4 uses Azure's built-in content filters and Prompt Shields; our own layer is only fast Go PII/secret masking plus policies". It also consciously relaxes the CLAUDE.md rule "nothing new in the request path": inline work runs **only** when a project opts into `block` or `mask`, under a time budget. Record both in `docs/decisions.md`.

## What already exists (reuse, don't rebuild)
- **Hook points (stubs)**:
  - `gateway/internal/server/budget.go` `admit()` emits `guardrails.input` (stub). It runs before money is reserved and before every provider call.
  - `server/chat.go` `respondOK()` (~l.394) has `guardrails.output` and `post_checks` stubs. They run before the cache store and before the write.
  - `server/stream.go` (~l.367) has the same stubs at the end of a stream.
- **Masker**: `gateway/internal/mask/mask.go` holds the `Masker` interface and the `Basic` implementation (email, phone, card with Luhn, IBAN, IPv4, secrets). Aadhaar, PAN, names and addresses are missing. Today it is used only by the training sink.
- **Background sink pattern**: `newClassifyingSink` / `newTrainingSink` in `server/usecase.go`, `server/training.go` (bounded queue, drop rather than block) plus a Redis stream and a worker (`training/publish.go` → `cmd/collectorworker`). This is the template for `flag` mode.
- **Judges**: `gateway/internal/judge` (strict JSON verdict, retry once) and `evals.HTTPGateway` (calls through the gateway with a system key, `no-store`, a tag). Reuse both for the grey-zone LLM judge.
- **Key cache**: `keystore.KeyInfo` (Redis JSON, `gw:key:<hash>`). Every new field must be JSON-serialized. It already has `IPAllowlist` (enforced in `server/limits.go`).
- **Data**:
  - `public.audit_log` (append-only, org RLS, no dashboard reader yet).
  - `api_keys.ip_allowlist`.
  - `orgs.security_policy_id` (no table yet).
  - `model_routes.region` / `trains_on_data` (loaded in `catalog.Route`, unused).
- **Azure filter results**: dropped at `providers/openai/stream.go:~106`. The `content_filter` finish reason is already mapped in some adapters.
- **Tests**: Go tests next to each package; `tests/e2e/*_e2e.py` (see `collect_latency.py`, `limits_e2e.py`, `trace_e2e.py` as models); SQL test per migration; Playwright + axe.

## Architecture (target)
```
request ─► auth/limits ─► [G-in] ─► cache/route/provider ─► [G-out] ─► client
             ▲              │ inline only if a guardrail is in block/mask mode
             │              ├─ L0 Go rules (regex, checksums, tool/URL rules)   < 2 ms
             │              └─ L1 sidecar classifiers (ONNX, CPU)               < 30 ms p95, budget + fail-open/closed
             │
          policy (org baseline ∧ project override, compact, in KeyInfo)
                            └─ flag mode: security sink (background) ─► gw:security ─► securityworker ─► ClickHouse security_events
                                                                                         └─ grey zone ─► L2 LLM judge (background, later)
Azure prompt/content filter results ─► same security_events (as source "azure")
```
- **Judge view**: one pure Go function builds the security slice per check type (input: last user turn + tool results + system or retrieved text, capped at about 2k tokens, chunked; output: the answer and tool calls). It is the only thing sent to any model.
- **Verdict**: `{guardrail, source (rules|model|azure|llm), label, score, action (allow|flag|mask|block), latency_ms, model_version}`. It is written to the trace, the request log (`guardrail_flags`) and `security_events`.
- **Dev/test**: the sidecar has a deterministic **mock mode** (trigger phrases → fixed labels). So dev-up, e2e and CI never need model weights. Real weights are downloaded only after the owner says yes (CLAUDE.md rule 4).

## Modules (one per session, in this order)

### Part A: Platform security (no ML)
- **P1 Audit log screen**: dashboard Settings → Audit log (read `audit_log` as the user under RLS; filters, actor, action, time). Accept: Playwright + axe (light/dark/390 px), and a member of another org sees nothing.
- **P2 IP allowlist screen**: edit `ip_allowlist` on the Keys page (validated by `private.valid_ip_list`). Accept: e2e shows a blocked IP gets 403 and an allowed one works.
- **P3 Two-factor login (TOTP)**: Supabase MFA for the dashboard; optional per user, org owner can require it. Required for the operator app. Accept: login with 2FA works; a member without 2FA in a 2FA-required org is asked to enrol.
- **P4 SSO (SAML)**: Supabase SSO. **Ask first** (it may need a paid Supabase plan and a dev identity provider). Accept: SSO login tested with a dev IdP.

### Part B: Foundation
- **S0 Model shortlist and decision (no code)**: candidate small models per threat with license, size, CPU latency and English quality, for example:
  - injection: Llama Prompt Guard 2 22M or 86M, ProtectAI DeBERTa-v3 injection
  - PII names and addresses: a small NER / GLiNER-PII
  - harm: a small toxicity classifier
  Also covers the ONNX export plan and the latency budget. Record the decision and ask before any download.
- **G1 Azure filter results**: keep `prompt_filter_results` / `content_filter_results`; map `content_filter` and Azure filter 400s to a clear gateway error; ClickHouse column `filtered`; show it in the Logs drawer. Accept: Go tests, and the mock LLM can emit filter results; e2e.
- **G2 Policy data model**:
  - Tables: `security_policies` (org baseline) plus a project override; a SQL function that merges them so the result is never weaker than the baseline.
  - Each guardrail gets mode (`off`/`flag`/`mask`/`block`), threshold, fail-open/closed and stage (in/out). Streaming gets `hold_back`.
  - RLS and grants; add the tables to the generic RLS suite.
  - The effective policy is embedded compactly in the key lookup and `KeyInfo` (JSON-serialized).
  Accept: SQL test (`TESTS PASSED`), RLS suite, Go keystore test for a cache round-trip.
- **G3 Security settings screens**: org Settings → Security (baseline) and the project Security tab. Switches with aria-label and visible On/Off, the mode chosen per guardrail, a plain-words explanation, a "never weaker than the org" hint. Accept: vitest for the merge display, Playwright + axe.
- **G4 Guard engine + L0 rules + flag sink**:
  - Code: a Go `guard` package (`Check(ctx, view, policy) []Verdict`); the `admit`/`respondOK`/stream stubs replaced; `securitySink` (background) → `gw:security` → `cmd/securityworker` → ClickHouse `security_events`.
  - L0 rules: extend `mask.Basic` with Aadhaar (Verhoeff checksum) and PAN, and add per-guardrail actions log/mask/block.
  Accept: Go `-race` tests; e2e that flag mode adds no latency (`collect_latency.py` style) and a block-mode secret is refused with a clear 4xx.
- **G5 Judge view**: the pure function that builds the security slice (what is included, caps, chunking, the tool-result and RAG text extraction for all three formats: chat, messages, responses). Accept: table-driven Go tests; nothing outside the slice reaches a judge.
- **G6 Sidecar skeleton**:
  - Code: `guard/` Python service (FastAPI + ONNX Runtime) with `POST /v1/classify` (batch, several detectors per call), `/healthz` and mock mode; a Go client with timeout, circuit breaker, fail-open/closed and a p95 metric. `dev-up.sh` starts it in mock mode, plus the switch to turn it off.
  - Supporting: `setup` deps and a `make guard-test` target.
  Accept: Python unit tests, Go client tests, and an e2e through the mock.

### Part C: The small models (each: real model behind the sidecar, labeled English test set in `tests/security/`, threshold calibrated, benchmark recorded in `docs/`)
- **G7 Prompt injection / jailbreak**: on user input and on tool results and retrieved text (indirect). Accept: the agreed precision/recall on the test set, and p95 under budget on CPU.
- **G8 Inline block mode, hardened**: parallel L0+L1 calls, time budget, fail-open/closed per guardrail, clear error body, trace spans, a p95 added-latency report. Accept: an e2e latency test with the sidecar slowed down or killed (fail-open lets the request through; fail-closed refuses it).
- **G9 PII by model (names, addresses, organisations)**: masks to `[NAME]`, `[ADDRESS]` and so on before sending. Optional restore in the answer (round-trip). The training masker can use it too (Phase 5 hand-off). Accept: precision/recall on the test set, and a correct mask round-trip.
- **G10 Harmful content**: toxicity, self-harm, sexual, violence on input and output. Accept: test-set results recorded; flag and block both work.
- **G11 Agent and tool abuse (mostly rules, plus G7 on tool results)**:
  - per-project deny/allow list of tool names, and dangerous argument patterns (shell, SQL, paths);
  - system-prompt leak detection by overlap with the answer;
  - data exfiltration via markdown images or links to unknown domains (strip or flag).
  Accept: Go tests plus an e2e with tool calls through the mock.
- **G12 Streaming hold-back**: checked windows in the stream front's chunk loop; the stream is cut with a clear error event on a fail. Accept: e2e for all three stream formats, and a latency report.

### Part D: Policies, visibility, learning
- **G13 Topic/keyword rules + output JSON schema** (the old 4.4): fallback message rewrite; schema check with one retry, then fail. Accept: tests for rewrite, block, and retry-once-then-fail.
- **G14 Routing policy** (the old 4.5): skip routes with `trains_on_data` or the wrong `region` when the policy forbids them. Accept: such a provider is skipped (Go test + e2e).
- **G15 Security dashboard**: blocked and flagged events by type over time, top keys and end users, our verdicts vs Azure's. Accept: Playwright + axe; numbers match `security_events`.
- **G16 Review queue**: mark false positive or false negative. This stores labeled examples (new table, RLS) for detector tuning, and suggests a threshold. Accept: marking stores a labeled example; RLS test.
- **G17 Security spike alert**: blocked requests above 5x normal → alertworker (email, Slack). Accept: alert e2e.
- **G18 Grey-zone LLM judge (background)**: scores between the two thresholds go to an LLM judge. That is an Azure model through the gateway (`judge` + `evals.HTTPGateway`, system key, daily budget like monitors) until the GPU host exists, then Llama Guard or a small Qwen via selfhost. It only flags and adds to the review queue. Accept: e2e with the mock judge; the budget is respected.
- **G19 (later) Retrain detectors from review labels**: fine-tune the small classifiers on CPU with the training kit style. This needs enough labels, so ask before starting.
- **Pricing (open)**: decide before any real customer uses it. It may become a billing module.

Order: P1 → P2 → P3 → P4 (ask) → S0 → G1 → G2 → G3 → G4 → G5 → G6 → G7 → G8 → G9 → G10 → G11 → G12 → G13 → G14 → G15 → G16 → G17 → G18 → (G19).
Phase 5 hand-off: G4's Aadhaar/PAN and G9's model PII can replace `mask.Basic` in the training sink behind the same `Masker` interface.

## What the planning session changed
1. Write `docs/plans/2026-11-29-phase4-security.md` (the plan above, in the style of the other plans).
2. `ROADMAP.md`: replace the Phase 4 section with a short pointer and the module list.
3. `PROGRESS.md`: replace the Phase 4 checklist with P1-P4, S0, G1-G19 (unticked); add a short note to the log.
4. `docs/decisions.md`: a 2026-11-29 entry with the owner decisions above. It also says the 2026-11-22 Azure-only Phase 4 line is replaced, and records the relaxed request-path rule (inline only on opt-in block/mask, with a time budget).
No code, no migrations, no downloads. Commit only if the owner says so.

## Verification (for this planning session)
- `git diff --stat` shows only those four docs files.
- PROGRESS module ids match the plan; the ROADMAP pointer resolves.
- Each later module has its own Accept check, using the suites named in CLAUDE.md rule 6.
