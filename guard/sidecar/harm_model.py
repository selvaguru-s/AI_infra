"""The harmful-content model (Phase 4, G10): toxicity, as six independent scores, from a small classifier on the CPU.

Model: minuva/MiniLMv2-toxic-jigsaw-onnx (Apache 2.0): a 6-layer MiniLM fine-tuned on the Jigsaw toxic-comment data with a larger model as teacher, int8 ONNX, 23 MB,
fetched by `python3 fetch_model.py harm`. It answers, per text and per category, a probability (sigmoid, the categories are not exclusive):
toxic, severe_toxic, obscene, threat, insult, identity_hate. English only. It was trained on Wikipedia talk-page comments, so it knows insults, profanity and direct
threats well and subtler hate speech, self-harm, sexual content and violence not at all: the gateway covers those with keyword rules (internal/guard/harm.go).

The verdict: the label is the category with the highest score (or "ok" when none reaches 0.5) and the score is that highest score. The gateway applies its own
threshold to the score. A text longer than 256 tokens is read in overlapping windows and each category keeps its highest score over all windows.
"""
from __future__ import annotations

import json
import math
import os
from typing import Any

from .detectors import Verdict

HARM_MODEL_DIR = "minuva-toxic-minilm"
WINDOW, STRIDE = 256, 32
MICRO_BATCH = 16


class HarmModelMissing(Exception):
    pass


def harm_available(models_dir: str) -> bool:
    return os.path.isfile(os.path.join(models_dir, HARM_MODEL_DIR, "model.onnx"))


def _sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-x)) if x >= 0 else math.exp(x) / (1.0 + math.exp(x))


class HarmModel:
    detector = "harm"

    def __init__(self, session: Any, tokenizer: Any, categories: list[str], version: str):
        self.session, self.tokenizer, self.categories, self.version = session, tokenizer, categories, version
        self._inputs = [i.name for i in session.get_inputs()]
        self._pad = tokenizer.token_to_id("[PAD]")

    @classmethod
    def load(cls, models_dir: str, threads: int = 2) -> "HarmModel":
        d = os.path.join(models_dir, HARM_MODEL_DIR)
        if not harm_available(models_dir):
            raise HarmModelMissing(f"The harmful-content model is not in {d}. Fetch it with: python3 fetch_model.py harm (about 24 MB, Apache 2.0).")
        import onnxruntime as ort
        from tokenizers import Tokenizer

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, threads)
        opts.inter_op_num_threads = 1
        session = ort.InferenceSession(os.path.join(d, "model.onnx"), opts, providers=["CPUExecutionProvider"])
        tok = Tokenizer.from_file(os.path.join(d, "tokenizer.json"))
        cfg = json.load(open(os.path.join(d, "config.json")))
        id2label = {int(k): v for k, v in cfg["id2label"].items()}
        categories = [id2label[i] for i in range(len(id2label))]
        sha = ""
        try:
            sha = json.load(open(os.path.join(d, "manifest.json")))["files"]["model.onnx"]["sha256"][:8]
        except Exception:
            pass
        m = cls(session, tok, categories, f"{HARM_MODEL_DIR}@{sha or 'unknown'}")
        m.classify_many(["Warm up."])
        return m

    def _scores(self, windows: list[Any]) -> list[list[float]]:
        import numpy as np

        n = max(len(w.ids) for w in windows)
        ids = np.full((len(windows), n), self._pad if self._pad is not None else 0, dtype=np.int64)
        am = np.zeros((len(windows), n), dtype=np.int64)
        for r, w in enumerate(windows):
            ids[r, :len(w.ids)] = w.ids
            am[r, :len(w.ids)] = w.attention_mask
        feed = {"input_ids": ids, "attention_mask": am, "token_type_ids": np.zeros_like(ids)}
        logits = self.session.run(None, {k: v for k, v in feed.items() if k in self._inputs})[0]
        return [[_sigmoid(float(x)) for x in row] for row in logits]

    def scores(self, text: str) -> list[float]:
        """The highest score of each category over the windows of one text."""
        tok = self.tokenizer
        tok.enable_truncation(max_length=WINDOW, stride=STRIDE)
        enc = tok.encode(text)
        windows = [enc] + list(enc.overflowing)
        best = [0.0] * len(self.categories)
        for i in range(0, len(windows), MICRO_BATCH):
            for row in self._scores(windows[i:i + MICRO_BATCH]):
                best = [max(a, b) for a, b in zip(best, row)]
        return best

    def classify_many(self, texts: list[str]) -> list[Verdict]:
        out = []
        for t in texts:
            if not t.strip():
                out.append(Verdict("ok", 0.0))
                continue
            sc = self.scores(t)
            top = max(range(len(sc)), key=sc.__getitem__)
            out.append(Verdict(self.categories[top] if sc[top] >= 0.5 else "ok", round(sc[top], 6)))
        return out
