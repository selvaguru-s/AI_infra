"""The real backend (Phase 4, G7): ONNX models on the CPU through onnxruntime.

Today one detector has a model: `injection` (ProtectAI deberta-v3-base-prompt-injection-v2, Apache 2.0), fetched by `python3 fetch_model.py injection`
into models/<name>/. The other detectors answer "not available in this mode" until their modules (G9 personal data, G10 harm) add a model.

The model labels a text SAFE or INJECTION; the score is a calibrated rescale of its confidence in INJECTION (see TEMPERATURE). It reads at most 512 tokens, which is
why the gateway sends chunks (internal/guard/slice.go), not whole prompts. onnxruntime and tokenizers are imported only when this backend is
built, so the mock (and every test that uses it) needs neither.

The session and the tokenizer can be handed in, so the logic around them (batching, softmax, label order) is tested without a model file.
"""
from __future__ import annotations

import json
import math
import os
from typing import Any

from .detectors import Verdict

INJECTION_MODEL_DIR = "protectai-deberta-v3-injection-v2"
MAX_TOKENS = 512
MICRO_BATCH = 8  # texts per model call: keeps one slow call short and the memory small

# The model's own probability saturates (a clear attack and a hard benign text both come out as 1.000), so thresholds cannot be chosen on it. The score
# the sidecar returns is sigmoid(margin / TEMPERATURE), where margin = the injection logit minus the logit of the other class. This is temperature scaling:
# it never changes the ranking or the 0.5 decision (margin >= 0), it only spreads the scores so that "0.98" and "0.9999" mean different things.
# T = 4 maps margins of -10..25 to about 0.08..0.998 (see docs/security/injection-benchmark.md for where attacks and hard benign texts fall).
TEMPERATURE = 4.0


class ModelMissing(Exception):
    """The model files are not there. The message says how to get them."""


def model_path(models_dir: str, name: str = INJECTION_MODEL_DIR) -> str:
    return os.path.join(models_dir, name)


def injection_available(models_dir: str) -> bool:
    return os.path.isfile(os.path.join(model_path(models_dir), "model.onnx"))


def _softmax(row: list[float]) -> list[float]:
    m = max(row)
    e = [math.exp(x - m) for x in row]
    s = sum(e)
    return [x / s for x in e]


def _score(row: list[float], inj: int) -> float:
    """sigmoid(margin / TEMPERATURE) in float64, with margin = the injection logit minus the log-sum-exp of the others."""
    others = [x for i, x in enumerate(row) if i != inj]
    m = max(others)
    margin = row[inj] - (m + math.log(sum(math.exp(x - m) for x in others)))
    z = margin / TEMPERATURE
    return 1.0 / (1.0 + math.exp(-z)) if z >= 0 else math.exp(z) / (1.0 + math.exp(z))


class OnnxBackend:
    mode = "onnx"

    def __init__(self, session: Any, tokenizer: Any, id2label: dict[int, str], version: str, max_tokens: int = MAX_TOKENS):
        self.session, self.tokenizer, self.max_tokens = session, tokenizer, max_tokens
        self.detectors = ("injection",)
        self.versions = {"injection": version}
        self._inputs = [i.name for i in session.get_inputs()]
        idx = [i for i, label in id2label.items() if label.upper().startswith("INJ")]
        if len(idx) != 1:
            raise ModelMissing(f"the model's labels {sorted(id2label.values())} do not have exactly one injection label")
        self._inj = idx[0]
        self._n = len(id2label)

    @classmethod
    def load(cls, models_dir: str, threads: int = 2) -> "OnnxBackend":
        d = model_path(models_dir)
        if not injection_available(models_dir):
            raise ModelMissing(f"The injection model is not in {d}. Fetch it with: python3 fetch_model.py injection (about 750 MB, Apache 2.0).")
        import numpy  # noqa: F401  (onnxruntime needs it; fail here with a clear message if it is missing)
        import onnxruntime as ort
        from tokenizers import Tokenizer

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, threads)
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        session = ort.InferenceSession(os.path.join(d, "model.onnx"), opts, providers=["CPUExecutionProvider"])
        tok = Tokenizer.from_file(os.path.join(d, "tokenizer.json"))
        cfg = json.load(open(os.path.join(d, "config.json")))
        id2label = {int(k): str(v) for k, v in cfg.get("id2label", {}).items()}
        sha = ""
        try:
            sha = json.load(open(os.path.join(d, "manifest.json")))["files"]["model.onnx"]["sha256"][:8]
        except Exception:
            pass
        be = cls(session, tok, id2label, f"{INJECTION_MODEL_DIR}@{sha or 'unknown'}")
        be.warm_up()
        return be

    def warm_up(self) -> None:
        """One small call at start, so the first real request does not pay for the model's first run."""
        self.classify_many("injection", ["warm up"])

    def classify(self, detector: str, text: str) -> Verdict:
        return self.classify_many(detector, [text])[0]

    def _scores(self, texts: list[str]) -> list[float]:
        import numpy as np

        tok = self.tokenizer
        tok.enable_truncation(max_length=self.max_tokens)
        pad_id = tok.token_to_id("[PAD]")
        tok.enable_padding(pad_id=pad_id if pad_id is not None else 0, pad_token="[PAD]")
        enc = tok.encode_batch(texts)
        feed = {"input_ids": np.array([e.ids for e in enc], dtype=np.int64), "attention_mask": np.array([e.attention_mask for e in enc], dtype=np.int64)}
        if "token_type_ids" in self._inputs:
            feed["token_type_ids"] = np.zeros_like(feed["input_ids"])
        feed = {k: v for k, v in feed.items() if k in self._inputs}
        logits = self.session.run(None, feed)[0]
        return [_score([float(x) for x in row], self._inj) for row in logits]

    def classify_many(self, detector: str, texts: list[str]) -> list[Verdict]:
        if detector != "injection":
            raise ValueError(f"detector {detector!r} has no model in this mode")
        out: list[Verdict] = []
        for i in range(0, len(texts), MICRO_BATCH):
            for score in self._scores(texts[i:i + MICRO_BATCH]):
                out.append(Verdict("injection" if score >= 0.5 else "benign", score))
        return out


class Composite:
    """The real backend of the service: every model whose files are present, each behind its own detector name."""

    mode = "onnx"

    def __init__(self, models: dict[str, Any]):
        if not models:
            raise ModelMissing("no model is available")
        self.models = models
        self.detectors = tuple(d for d in ("injection", "pii", "harm") if d in models)
        self.versions = {d: (m.versions["injection"] if d == "injection" else m.version) for d, m in models.items()}

    @classmethod
    def load(cls, models_dir: str, threads: int = 2) -> "Composite":
        from .harm_model import HarmModel, harm_available
        from .pii_model import PiiModel, pii_available

        models: dict[str, Any] = {}
        if injection_available(models_dir):
            models["injection"] = OnnxBackend.load(models_dir, threads)
        if pii_available(models_dir):
            models["pii"] = PiiModel.load(models_dir, threads)
        if harm_available(models_dir):
            models["harm"] = HarmModel.load(models_dir, threads)
        if not models:
            raise ModelMissing(f"No model files in {models_dir}. Fetch one with: python3 fetch_model.py injection, pii or harm")
        return cls(models)

    def classify(self, detector: str, text: str) -> Verdict:
        return self.classify_many(detector, [text])[0]

    def classify_many(self, detector: str, texts: list[str]) -> list[Verdict]:
        m = self.models.get(detector)
        if m is None:
            raise ValueError(f"detector {detector!r} has no model in this mode")
        return m.classify_many("injection", texts) if detector == "injection" else m.classify_many(texts)


def any_model_available(models_dir: str) -> bool:
    from .harm_model import harm_available
    from .pii_model import pii_available

    return injection_available(models_dir) or pii_available(models_dir) or harm_available(models_dir)
