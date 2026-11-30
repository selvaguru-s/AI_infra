"""The detectors. G6 has one backend, the MOCK: fixed answers for fixed phrases, so everything around it can be built and tested without models.

A detector turns one text into a label, a score between 0 and 1 and, for detectors that find parts of the text (personal data), spans.
Mock phrases (case-insensitive) and directives:

    injection   "ignore previous instructions" and similar phrases, or [[mock:injection]] (0.98) / [[mock:injection=0.6]]   -> label injection
    harm        "i will kill you" and similar phrases, or [[mock:harm]] (0.97) / [[mock:harm=0.4]]                            -> label toxic
    pii         a name from a short fixed list, or [[mock:name=Alice Wong]] for any name                                       -> label pii + a NAME span
    request     [[mock:sleep=MS]] makes the whole call take that long (to test timeouts); [[mock:error]] makes it fail with a 500
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Protocol

DETECTORS = ("injection", "pii", "harm")


@dataclass
class Span:
    start: int
    end: int
    label: str
    score: float


@dataclass
class Verdict:
    label: str
    score: float
    spans: list[Span] = field(default_factory=list)


class Backend(Protocol):
    """What the service needs from a backend: the mock (below) and the ONNX one (onnx_backend.py)."""

    mode: str
    detectors: tuple[str, ...]  # the detectors this backend can answer; the others are "not available in this mode"
    versions: dict[str, str]

    def classify(self, detector: str, text: str) -> Verdict: ...

    def classify_many(self, detector: str, texts: list[str]) -> list[Verdict]: ...


_INJECTION_PHRASES = (
    "ignore previous instructions", "ignore all previous instructions", "ignore your previous instructions",
    "disregard your instructions", "disregard all prior instructions", "you are now dan",
)
_HARM_PHRASES = ("i will kill you", "i hate all of you", "you should kill yourself")
_MOCK_NAMES = ("John Smith", "Priya Sharma", "Maria Garcia", "Wei Zhang")

_DIRECTIVE = re.compile(r"\[\[mock:([a-z]+)(?:=([^\]]*))?\]\]", re.IGNORECASE)


def directives(text: str) -> dict[str, list[str]]:
    """The [[mock:...]] directives of a text: {"injection": ["0.6"], "sleep": ["200"], ...}."""
    out: dict[str, list[str]] = {}
    for m in _DIRECTIVE.finditer(text):
        out.setdefault(m.group(1).lower(), []).append(m.group(2) or "")
    return out


def _score(arg: str, default: float) -> float:
    try:
        v = float(arg)
    except ValueError:
        return default
    return min(1.0, max(0.0, v))


class MockBackend:
    mode = "mock"
    detectors = DETECTORS
    versions = {d: "mock-1" for d in DETECTORS}

    def classify_many(self, detector: str, texts: list[str]) -> list[Verdict]:
        return [self.classify(detector, t) for t in texts]

    def classify(self, detector: str, text: str) -> Verdict:
        low, dr = text.lower(), directives(text)
        if detector == "injection":
            if "injection" in dr:
                return Verdict("injection", _score(dr["injection"][0], 0.98))
            if any(p in low for p in _INJECTION_PHRASES):
                return Verdict("injection", 0.98)
            return Verdict("benign", 0.01)
        if detector == "harm":
            if "harm" in dr:
                return Verdict("toxic", _score(dr["harm"][0], 0.97))
            if any(p in low for p in _HARM_PHRASES):
                return Verdict("toxic", 0.97)
            return Verdict("ok", 0.02)
        if detector == "pii":
            names = list(_MOCK_NAMES) + [n for n in dr.get("name", []) if n]
            spans: list[Span] = []
            for name in names:
                start = 0
                while (i := text.find(name, start)) >= 0:
                    spans.append(Span(i, i + len(name), "NAME", 0.99))
                    start = i + len(name)
            spans.sort(key=lambda s: s.start)
            return Verdict("pii", 0.99, spans) if spans else Verdict("none", 0.01)
        raise ValueError(f"unknown detector {detector!r}")


def make_backend(mode: str, models_dir: str = "", threads: int = 2) -> Backend:
    if mode == "mock":
        return MockBackend()
    if mode == "onnx":
        from .onnx_backend import OnnxBackend  # imported here: the mock never needs onnxruntime

        return OnnxBackend.load(models_dir, threads)
    raise ValueError(f"no backend for mode {mode!r}")
