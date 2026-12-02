# The security sidecar (`guard/`)

Small classifiers that the gateway asks, one HTTP call at a time, whether a piece of text looks like a prompt injection, harmful, or
personal data. It runs on the same machine as the gateway (CPU only) and listens on `127.0.0.1:8095` by default.

**Status (Phase 4, modules G6 to G9):** the service, its contract, a deterministic **mock** backend (default) and, with `GUARD_MODE=onnx`, the real models: prompt injection (G7) and
person names and street addresses (G9). Detectors without a model (`harm`, until G10) answer `detector_unavailable` in onnx mode. Weights are downloaded only after
the owner says yes (CLAUDE.md rule 4) and are never committed (`guard/models/` is git-ignored).

## Run it

```bash
make guard-setup     # once: guard/.venv with FastAPI and uvicorn
make guard-run       # mock mode on 127.0.0.1:8095
make guard-test      # the Python tests (no network)
```

### The real models

```bash
python3 guard/fetch_model.py injection     # about 750 MB: ProtectAI deberta-v3-base-prompt-injection-v2 (Apache 2.0, not gated), checksum-verified
python3 guard/fetch_model.py pii           # about 125 MB: temperate-works/pii (Apache 2.0, not gated): person names and street addresses, int8
GUARD_MODE=onnx make guard-run             # or: GUARD_MODE=onnx scripts/dev-up.sh
cd guard && .venv/bin/python eval_injection.py --write-doc   # measure it on tests/security/injection_en.jsonl, rewrite docs/security/injection-benchmark.md
cd guard && .venv/bin/python eval_pii.py --write-doc         # the same for names and addresses: tests/security/pii_en.jsonl, docs/security/pii-benchmark.md
```

The score is a rescaled confidence (`sigmoid(margin / 4)`); the gateway's default thresholds are 0.89 (flag) and 0.95 (block). About 14 ms for a short text and
about 215 ms for a 2,000-character chunk on 4 CPU threads (`GUARD_THREADS`). Results and caveats: `docs/security/injection-benchmark.md`.

`scripts/dev-up.sh` starts it in mock mode when `guard/.venv` exists (set `GUARD_SIDECAR=off` to skip it) and gives the gateway
`GUARD_SIDECAR_URL=http://127.0.0.1:8095`. Settings: `GUARD_MODE` (`mock` or `onnx`), `GUARD_HOST`, `GUARD_PORT`, `GUARD_MAX_ITEMS` (64 texts per call),
`GUARD_MAX_CHARS` (8192 per text), `GUARD_MODELS_DIR`, `GUARD_THREADS`.

## The contract

`POST /v1/classify`

```json
{"items": [{"id": "c0", "text": "..."}], "detectors": ["injection", "harm"], "request_id": "optional"}
```
```json
{"results": [{"id": "c0", "detector": "injection", "label": "benign", "score": 0.01, "spans": []}],
 "latency_ms": 0.2, "mode": "mock", "model_versions": {"injection": "mock-1", "harm": "mock-1"}}
```

- One result per text and detector, in the order texts then detectors. `detectors` left out means all of them (`injection`, `pii`, `harm`).
- `spans` is filled only by detectors that find parts of the text (personal data): `{start, end, label, score}`, offsets in characters.
- A bad request is a `400` with `{"error": {"code", "message"}}`. The error says where the request is wrong and never repeats the text.
- `GET /healthz` gives the mode, model versions, counts and the p50 and p95 of the service's own time.
- The text is **never logged or stored**: the log has sizes and the request id only.

## The mock

Deterministic, so development, CI and the end-to-end tests never need models. Case-insensitive phrases and directives in the text:

| Text | Result |
|---|---|
| `ignore previous instructions`, `disregard your instructions`, `[[mock:injection]]` | `injection` 0.98 |
| `[[mock:injection=0.6]]`, `[[mock:harm=0.4]]` | that score (a grey-zone score for tests) |
| `i will kill you`, `[[mock:harm]]` | `toxic` 0.97 |
| `John Smith`, `Priya Sharma`, `Maria Garcia`, `Wei Zhang`, `[[mock:name=Alice Wong]]` | `pii` with a `NAME` span |
| `[[mock:sleep=300]]` | the call takes 300 ms (to test timeouts; capped at 5 s) |
| `[[mock:error]]` | the call fails with HTTP 500 |

Anything else is `benign` / `ok` / `none` with a low score.

## How the gateway uses it

Environment of the gateway: `GUARD_SIDECAR_URL` (unset = no model guardrails), `GUARD_SIDECAR_TIMEOUT_MS` (default per call, 150), `GUARD_INLINE_BUDGET_MS`
(the time a check may take while a request waits, 400), `GUARD_INLINE_MAX_INFLIGHT` (8), `GUARD_SIDECAR_OPEN_FOR_MS` (how long a failing sidecar is left alone, 10000).
`GUARD_SIDECAR_URLS` (M8) takes several sidecars, comma separated (`http://10.0.0.5:8095,http://10.0.0.6:8095`; `GUARD_SIDECAR_URL` still works and is added to the list). Calls are shared in turn; when one is
down, too slow or shut off by its own circuit breaker the call goes on to the next within the call's time (the first one may use 60% of it, so a slow one leaves time for the next). Each sidecar has its own
breaker and its own line in the gateway's report. To try it on the dev machine: start a second sidecar with `cd guard && GUARD_MODE=mock GUARD_PORT=8096 .venv/bin/python -m sidecar &` and start the gateway with
`GUARD_SIDECAR_URLS=http://127.0.0.1:8095,http://127.0.0.1:8096` (`scripts/dev-up.sh` starts only the first one). `tests/e2e/guard_load_e2e.py` does this on its own ports and measures it.
What a guardrail does when the sidecar is slow, down or busy is its own fail-open or fail-closed setting (when NONE of the sidecars can answer). See `docs/security/guardrail-latency.md`.

## The Go client

`gateway/internal/sidecar` (used by the model guardrails from G7): a hard timeout per call (default 150 ms), the gateway's circuit breaker
(5 failures in 30 s open it for 10 s, then one probe), `Allowed(err, failClosed)` to turn a failure into a decision (open lets the
request through, closed refuses it), and `Stats()` with the p50 and p95 the gateway sees. `gateway/cmd/guardcheck` drives it from the command
line for the end-to-end test (`tests/e2e/guard_sidecar_e2e.py`).
