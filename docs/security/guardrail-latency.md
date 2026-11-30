# What the security guardrails add to a request (G4 to G8)

Measured with `tests/e2e/guard_inline_e2e.py` (alternating requests through a real gateway with and without the check, so drift hits both; every request has a different text, because the
gateway remembers what the personal-data model said about a text it has seen and a repeated text would measure that memory) on the
development machine, 4 CPU threads for the model, the mock LLM answering in about 1 ms. Re-run it to refresh the numbers:

```bash
cd gateway && go build -o /tmp/gateway-bin . && go build -o /tmp/logworker-bin ./cmd/logworker && go build -o /tmp/securityworker-bin ./cmd/securityworker
GUARD_INLINE_MODE=onnx tests/e2e/.venv/bin/python tests/e2e/guard_inline_e2e.py      # the real model (needs guard/fetch_model.py injection)
tests/e2e/.venv/bin/python tests/e2e/guard_inline_e2e.py                              # the mock sidecar: the slow and dead scenarios
```

| Guardrail and mode | What the request waits for | Added latency (this machine) |
|---|---|---|
| any guardrail in **watch** (flag) mode | nothing: the bytes are copied and the check runs after the response | none measurable (median 1.9 ms with and without, `security_e2e.py`) |
| `secrets` / `pii` rules, **hide** or **refuse** | the rule scan, inline | well under 1 ms for ordinary prompts |
| `injection` model, **refuse**, short prompt (about 90 characters) | one model call | **about 24 ms** (p95 27 ms) |
| `injection` model, **refuse**, long prompt (about 4,000 characters) | the model reads the first and last 1,000 characters | **about 180 ms** (p95 202 ms) |
| `pii` model (names and addresses), **hide** or **refuse**, short prompt | one model call | **about 4.5 ms** (p95 5 ms) |
| `pii` model, long prompt (about 4,000 characters) | the whole text, in 64-token windows | **about 46 ms** (p95 48 ms) |
| `harm` (rules + toxicity model), **refuse**, short prompt | the rules, then one model call | **about 4 ms** (p95 4.5 ms) |
| `harm`, **refuse**, long prompt (about 4,000 characters) | the newest message in chunks of at most 2,000 characters | **about 45 ms** (p95 49 ms) |
| `injection` model, sidecar **slow** | at most the budget (default 400 ms, `GUARD_INLINE_BUDGET_MS`), then fail open or closed | up to the budget, once per failing request until the circuit opens |
| `injection` model, sidecar **dead** | the first failures; once the circuit is open, nothing | about 1 ms |

What bounds the cost of an unhealthy sidecar:

1. a **time budget** per check (default 400 ms); going over it is a timeout and counts against the sidecar;
2. a **circuit breaker** (5 failures in 30 s open it; `GUARD_SIDECAR_OPEN_FOR_MS`, default 10 s, then one probe): while it is open a request fails fast;
3. **at most 8 checks at once** (`GUARD_INLINE_MAX_INFLIGHT`): a busy sidecar is not queued behind, the request follows its fail setting at once;
4. the guardrail's own **fail setting**: *open* lets the request through (recorded as `skipped` in `security_events` and in the request log's `guardrail_flags`),
   *closed* refuses it with HTTP 503, code `security_check_unavailable` and `Retry-After: 2`.

The gateway logs a `security sidecar report` line every 10 seconds while checks happen: sidecar calls, errors, timeouts, circuit state, and the p50 and p95 of the
checks that made requests wait.

Two things about the personal-data model that are not in the table: the gateway remembers its answer for every text it has asked about (up to 2,048 texts), so the earlier turns of a
chat, which every request repeats, cost nothing after the first request; and a long prompt costs about 1 ms per 100 characters, so the inline budget (400 ms) is reached only by prompts of
several tens of thousands of characters, which are cut into pieces of 8,000 characters.
