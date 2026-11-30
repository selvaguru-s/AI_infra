# The security sidecar (`guard/`)

Small classifiers that the gateway asks, one HTTP call at a time, whether a piece of text looks like a prompt injection, harmful, or
personal data. It runs on the same machine as the gateway (CPU only) and listens on `127.0.0.1:8095` by default.

**Status (Phase 4, module G6):** the service, its contract and a deterministic **mock** backend. There are no model weights yet: they
arrive with G7 (and are downloaded only after the owner says yes). `GUARD_MODE=onnx` is refused until then.

## Run it

```bash
make guard-setup     # once: guard/.venv with FastAPI and uvicorn
make guard-run       # mock mode on 127.0.0.1:8095
make guard-test      # the Python tests (no network)
```

`scripts/dev-up.sh` starts it in mock mode when `guard/.venv` exists (set `GUARD_SIDECAR=off` to skip it) and gives the gateway
`GUARD_SIDECAR_URL=http://127.0.0.1:8095`. Settings: `GUARD_MODE`, `GUARD_HOST`, `GUARD_PORT`, `GUARD_MAX_ITEMS` (64 texts per call),
`GUARD_MAX_CHARS` (8192 per text).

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

## The Go client

`gateway/internal/sidecar` (used by the model guardrails from G7): a hard timeout per call (default 150 ms), the gateway's circuit breaker
(5 failures in 30 s open it for 10 s, then one probe), `Allowed(err, failClosed)` to turn a failure into a decision (open lets the
request through, closed refuses it), and `Stats()` with the p50 and p95 the gateway sees. `gateway/cmd/guardcheck` drives it from the command
line for the end-to-end test (`tests/e2e/guard_sidecar_e2e.py`).
