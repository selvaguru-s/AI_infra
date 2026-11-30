"""The HTTP service. POST /v1/classify takes a batch of short texts and a list of detectors and returns one result per text and detector.

    request   {"items": [{"id": "c0", "text": "..."}], "detectors": ["injection", "harm"], "request_id": "optional, only echoed in logs"}
    response  {"results": [{"id": "c0", "detector": "injection", "label": "benign", "score": 0.01, "spans": []}], "latency_ms": 0.2,
               "mode": "mock", "model_versions": {"injection": "mock-1", "harm": "mock-1"}}

Rules: at most max_items texts of at most max_chars characters; detectors default to all; an unknown detector, a bad shape or a limit hit is a 400
with {"error": {"code", "message"}} (never a 422 with the offending text echoed back). The text is NEVER logged or stored.
"""
from __future__ import annotations

import logging
import time
from collections import deque
from threading import Lock

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .detectors import DETECTORS, Backend, directives, make_backend
from .settings import Settings

log = logging.getLogger("guard")


class Item(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    text: str


class ClassifyRequest(BaseModel):
    items: list[Item]
    detectors: list[str] | None = None
    request_id: str | None = Field(default=None, max_length=128)


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message}})


class Stats:
    """Counters for /healthz. Latencies are kept for the last 512 calls."""

    def __init__(self) -> None:
        self.started = time.time()
        self.calls = 0
        self.items = 0
        self.errors = 0
        self._lat: deque[float] = deque(maxlen=512)
        self._lock = Lock()

    def record(self, items: int, ms: float, error: bool = False) -> None:
        with self._lock:
            self.calls += 1
            self.items += items
            self.errors += 1 if error else 0
            self._lat.append(ms)

    def percentile(self, q: float) -> float:
        with self._lock:
            if not self._lat:
                return 0.0
            s = sorted(self._lat)
            return round(s[min(len(s) - 1, int(q * len(s)))], 3)


def create_app(settings: Settings, backend: Backend | None = None) -> FastAPI:
    settings.validate()
    backend = backend or make_backend(settings.mode, settings.models_dir, settings.threads)
    stats = Stats()
    app = FastAPI(title="Security sidecar", docs_url=None, redoc_url=None, openapi_url=None)

    @app.exception_handler(RequestValidationError)
    async def _bad_shape(_: Request, exc: RequestValidationError) -> JSONResponse:
        # say WHERE the request is wrong, never what it contained (the text must not come back in an error)
        where = ".".join(str(p) for p in exc.errors()[0]["loc"][1:]) if exc.errors() else "body"
        return _error(400, "invalid_request", f"The request is not valid ({where or 'body'}). Send {{items: [{{id, text}}], detectors: [...]}}.")

    @app.get("/healthz")
    def healthz() -> dict:
        return {
            "status": "ok", "mode": backend.mode, "detectors": list(backend.detectors), "model_versions": backend.versions,
            "uptime_s": round(time.time() - stats.started, 1), "calls": stats.calls, "items": stats.items, "errors": stats.errors,
            "p50_ms": stats.percentile(0.5), "p95_ms": stats.percentile(0.95),
        }

    @app.post("/v1/classify")
    def classify(req: ClassifyRequest) -> JSONResponse:
        t0 = time.perf_counter()
        detectors = list(dict.fromkeys(req.detectors)) if req.detectors is not None else list(backend.detectors)
        unknown = [d for d in detectors if d not in DETECTORS]
        if unknown:
            return _error(400, "unknown_detector", f"Unknown detector {unknown[0][:40]!r}. Known: {', '.join(DETECTORS)}.")
        missing = [d for d in detectors if d not in backend.detectors]
        if missing:
            return _error(400, "detector_unavailable", f"The {missing[0]} detector is not available in {backend.mode} mode. Available: {', '.join(backend.detectors)}.")
        if not detectors:
            return _error(400, "invalid_request", "detectors must not be empty (leave it out for all of them).")
        if not req.items:
            return _error(400, "invalid_request", "items must not be empty.")
        if len(req.items) > settings.max_items:
            return _error(400, "too_many_items", f"At most {settings.max_items} texts per call.")
        if len({i.id for i in req.items}) != len(req.items):
            return _error(400, "invalid_request", "Item ids must be different from each other.")
        for i in req.items:
            if len(i.text) > settings.max_chars:
                return _error(400, "text_too_long", f"A text is longer than {settings.max_chars} characters (item {i.id[:20]!r}). Send chunks.")

        # mock-only directives that act on the whole call
        sleep_ms, fail = 0, False
        for i in req.items:
            dr = directives(i.text)
            if "error" in dr:
                fail = True
            for v in dr.get("sleep", []):
                if v.isdigit():
                    sleep_ms = max(sleep_ms, min(int(v), settings.max_sleep_ms))
        if backend.mode == "mock":
            if sleep_ms:
                time.sleep(sleep_ms / 1000)
            if fail:
                stats.record(len(req.items), (time.perf_counter() - t0) * 1000, error=True)
                return _error(500, "mock_error", "The mock was asked to fail ([[mock:error]]).")

        # one model call per detector over all texts (the model batches them), results ordered texts first, then detectors
        verdicts = {d: backend.classify_many(d, [i.text for i in req.items]) for d in detectors}
        results = []
        for n, i in enumerate(req.items):
            for d in detectors:
                v = verdicts[d][n]
                results.append({"id": i.id, "detector": d, "label": v.label, "score": round(v.score, 4),
                                "spans": [{"start": s.start, "end": s.end, "label": s.label, "score": round(s.score, 4)} for s in v.spans]})
        ms = (time.perf_counter() - t0) * 1000
        stats.record(len(req.items), ms)
        log.info("classify request_id=%s items=%d detectors=%d ms=%.2f", (req.request_id or "-")[:40], len(req.items), len(detectors), ms)  # sizes only
        return JSONResponse(content=jsonable_encoder({"results": results, "latency_ms": round(ms, 3), "mode": backend.mode,
                                                      "model_versions": {d: backend.versions[d] for d in detectors}}))

    return app
