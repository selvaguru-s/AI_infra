"""The personal-data model (Phase 4, G9): person names and street addresses, found by a small token classifier on the CPU.

Model: temperate-works/pii (Apache 2.0): a 6-layer student of Multilingual-MiniLM, int8 ONNX, 107 MB, fetched by `python3 fetch_model.py pii`. It labels every
token with BIO tags for 12 kinds of data, but the authors use it only for PERSON and STREET_ADDRESS (rules find the structured kinds such as IBANs and
phone numbers, and this gateway has those rules already: internal/mask). So this backend returns only names and addresses, as spans:
    NAME     (the model's PERSON)
    ADDRESS  (the model's STREET_ADDRESS)
Offsets are in characters (Python string positions); the gateway converts them for its own strings.

How a text is read: the tokenizer cuts it into windows of 64 tokens that overlap by 16; every window goes through the model; a token that sits in two windows
keeps the more confident reading; neighbouring tokens of the same kind make one span; an address that the model cut at a comma or a space (street, number,
postcode) is joined into one span. Like the injection backend, onnxruntime and tokenizers are imported only when a model is loaded, and the session and tokenizer
can be handed in so the logic is tested without a model file.
"""
from __future__ import annotations

import json
import math
import os
import re
from typing import Any

from .detectors import Span, Verdict

PII_MODEL_DIR = "temperate-pii"
# The model's authors read 256-token windows. Smaller ones find more in text longer than a few sentences: on 12 realistic long documents (about 1,400 characters,
# 177 entities, built from the labelled set) 256 gave recall 0.75 and precision 0.90, 64 gave 0.89 and 0.93, and on short texts nothing changes (the numbers and the
# script are in docs/security/pii-benchmark.md, guard/eval_pii.py). 64 tokens with an overlap of 16 keeps any entity of up to 16 tokens whole in some window.
WINDOW, STRIDE = 64, 16
MICRO_BATCH = 16  # windows per model call
# the model's tag group -> the label the sidecar returns
KINDS = {"PERSON": "NAME", "STREET_ADDRESS": "ADDRESS"}
_GAP = re.compile(r"^[\s,.\-/]{0,3}$")  # what may sit between two pieces of one address ("Main Street 4, 28014")


class PiiModelMissing(Exception):
    pass


def pii_available(models_dir: str) -> bool:
    return os.path.isfile(os.path.join(models_dir, PII_MODEL_DIR, "model.onnx"))


class PiiModel:
    detector = "pii"

    def __init__(self, session: Any, tokenizer: Any, labels: list[str], thresholds: dict[str, float], version: str):
        self.session, self.tokenizer, self.version = session, tokenizer, version
        self._inputs = [i.name for i in session.get_inputs()]
        self.thresholds = {k: float(thresholds.get(k, 0.5)) for k in KINDS}
        # indexes of the B- and I- tags of each kind we use
        self._idx = {k: [i for i, name in enumerate(labels) if name in (f"B-{k}", f"I-{k}")] for k in KINDS}
        self._b = {k: labels.index(f"B-{k}") for k in KINDS if f"B-{k}" in labels}
        self._i = {k: labels.index(f"I-{k}") for k in KINDS if f"I-{k}" in labels}
        missing = [k for k in KINDS if k not in self._b or k not in self._i]
        if missing:
            raise PiiModelMissing(f"the model has no tags for {missing}")
        self._pad = tokenizer.token_to_id("<pad>")

    @classmethod
    def load(cls, models_dir: str, threads: int = 2) -> "PiiModel":
        d = os.path.join(models_dir, PII_MODEL_DIR)
        if not pii_available(models_dir):
            raise PiiModelMissing(f"The personal-data model is not in {d}. Fetch it with: python3 fetch_model.py pii (about 125 MB, Apache 2.0).")
        import onnxruntime as ort
        from tokenizers import Tokenizer

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, threads)
        opts.inter_op_num_threads = 1
        session = ort.InferenceSession(os.path.join(d, "model.onnx"), opts, providers=["CPUExecutionProvider"])
        tok = Tokenizer.from_file(os.path.join(d, "tokenizer.json"))
        labels = list(json.load(open(os.path.join(d, "labels.json"))).keys())
        try:
            thr = json.load(open(os.path.join(d, "calibration.json"))).get("default", {})
        except Exception:
            thr = {}
        sha = ""
        try:
            sha = json.load(open(os.path.join(d, "manifest.json")))["files"]["model.onnx"]["sha256"][:8]
        except Exception:
            pass
        m = cls(session, tok, labels, thr, f"{PII_MODEL_DIR}@{sha or 'unknown'}")
        m.classify_many(["Warm up: John Smith lives at 1 Main Street."])
        return m

    # ---- the model

    def _probs(self, windows: list[Any]) -> list[list[list[float]]]:
        """Per window, per token: the probability of every tag (softmax over the model's logits)."""
        import numpy as np

        n = max(len(w.ids) for w in windows)
        ids = np.full((len(windows), n), self._pad if self._pad is not None else 1, dtype=np.int64)
        am = np.zeros((len(windows), n), dtype=np.int64)
        for r, w in enumerate(windows):
            ids[r, :len(w.ids)] = w.ids
            am[r, :len(w.ids)] = w.attention_mask
        feed = {"input_ids": ids, "attention_mask": am, "token_type_ids": np.zeros_like(ids)}
        logits = self.session.run(None, {k: v for k, v in feed.items() if k in self._inputs})[0].astype(np.float64)
        logits -= logits.max(axis=-1, keepdims=True)
        p = np.exp(logits)
        p /= p.sum(axis=-1, keepdims=True)
        return [p[r, :len(w.ids)].tolist() for r, w in enumerate(windows)]

    def _tokens(self, text: str) -> list[tuple[int, int, str, float, float]]:
        """The tokens of a text as (start, end, kind, p_kind, p_begin), one per distinct token, only those that look like part of a name or address."""
        tok = self.tokenizer
        tok.enable_truncation(max_length=WINDOW, stride=STRIDE)
        enc = tok.encode(text)
        windows = [enc] + list(enc.overflowing)
        best: dict[tuple[int, int], tuple[str, float, float]] = {}
        for i in range(0, len(windows), MICRO_BATCH):
            chunk = windows[i:i + MICRO_BATCH]
            for w, probs in zip(chunk, self._probs(chunk)):
                for (s, e), row in zip(w.offsets, probs):
                    if e <= s:  # special tokens
                        continue
                    pk = {k: row[self._b[k]] + row[self._i[k]] for k in KINDS}
                    kind = max(pk, key=pk.get)
                    cur = best.get((s, e))
                    if cur is None or pk[kind] > cur[1]:
                        best[(s, e)] = (kind, pk[kind], row[self._b[kind]] / max(pk[kind], 1e-9))
        out = [(s, e, k, p, b) for (s, e), (k, p, b) in sorted(best.items())]
        return [t for t in out if t[3] >= self.thresholds[t[2]]]

    def spans(self, text: str) -> list[Span]:
        if not text.strip():
            return []
        pieces: list[list[Any]] = []  # [start, end, kind, scores]
        prev_kind = None
        for s, e, kind, p, b in self._tokens(text):
            same_run = pieces and prev_kind == kind and pieces[-1][1] >= s - 1 and b < 0.5  # touching, same kind, and not the start of a new entity
            if same_run:
                pieces[-1][1] = e
                pieces[-1][3].append(p)
            else:
                pieces.append([s, e, kind, [p]])
            prev_kind = kind
        merged: list[list[Any]] = []
        for pc in pieces:  # join the pieces of one address that the model cut at a comma or a space
            if merged and pc[2] == "STREET_ADDRESS" and merged[-1][2] == "STREET_ADDRESS" and _GAP.match(text[merged[-1][1]:pc[0]] or ""):
                merged[-1][1] = pc[1]
                merged[-1][3] += pc[3]
            else:
                merged.append(pc)
        return [Span(s, e, KINDS[k], round(sum(sc) / len(sc), 4)) for s, e, k, sc in merged if e - s >= 2]

    def classify_many(self, texts: list[str]) -> list[Verdict]:
        out = []
        for t in texts:
            sp = self.spans(t)
            out.append(Verdict("pii", max(s.score for s in sp), sp) if sp else Verdict("none", 0.01))
        return out
