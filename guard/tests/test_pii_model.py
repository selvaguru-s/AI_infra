"""The personal-data model's logic with a fake session and tokenizer (no model file): windows, tags to spans, merging, thresholds, offsets.
Words that start with 'Nm' are person tokens, 'Ad' address tokens, 'NmB'/'AdB' force the start of a new entity, 'Lo' is a weak person signal."""
import json
import re
import unittest

import numpy as np
from fastapi.testclient import TestClient

from sidecar.app import create_app
from sidecar.onnx_backend import Composite
from sidecar.pii_model import STRIDE, WINDOW, PiiModel
from sidecar.settings import Settings

LABELS = ["O", "B-CREDIT_CARD", "I-CREDIT_CARD", "B-DRIVING_LICENCE", "I-DRIVING_LICENCE", "B-EMAIL_ADDRESS", "I-EMAIL_ADDRESS", "B-IBAN_CODE", "I-IBAN_CODE", "B-IP_ADDRESS",
          "I-IP_ADDRESS", "B-NATIONAL_ID", "I-NATIONAL_ID", "B-PASSPORT_NUMBER", "I-PASSPORT_NUMBER", "B-PERSON", "I-PERSON", "B-PHONE_NUMBER", "I-PHONE_NUMBER",
          "B-STREET_ADDRESS", "I-STREET_ADDRESS", "B-TAX_ID", "I-TAX_ID", "B-VAT_NUMBER", "I-VAT_NUMBER"]
L = {n: i for i, n in enumerate(LABELS)}


class Enc:
    def __init__(self, words, offsets, overflowing=()):
        self.words, self.offsets, self.overflowing = words, offsets, list(overflowing)
        self.ids = list(range(len(words)))
        self.attention_mask = [1] * len(words)


class FakeTokenizer:
    def __init__(self):
        self.max, self.stride, self.table = 256, 32, {}

    def enable_truncation(self, max_length, stride):
        self.max, self.stride = max_length, stride

    def token_to_id(self, t):
        return 1

    def encode(self, text):
        found = [(m.group(), m.start(), m.end()) for m in re.finditer(r"\S+", text)]
        step = self.max - self.stride
        wins = []
        for s in range(0, max(len(found), 1), step):
            part = found[s:s + self.max]
            wins.append(part)
            if s + self.max >= len(found):
                break
        encs = []
        for part in wins:
            e = Enc([w for w, _, _ in part], [(a, b) for _, a, b in part])
            for k, w in enumerate(e.words):  # ids index a table shared with the session
                e.ids[k] = self._id(w)
            encs.append(e)
        first = encs[0]
        first.overflowing = encs[1:]
        return first

    def _id(self, w):
        self.table.setdefault(w, len(self.table) + 10)
        return self.table[w]


class FakeSession:
    def __init__(self, tok):
        self.tok, self.calls = tok, []

    def get_inputs(self):
        return [type("I", (), {"name": n}) for n in ("input_ids", "attention_mask", "token_type_ids")]

    def run(self, _, feed):
        inv = {v: k for k, v in self.tok.table.items()}
        ids = feed["input_ids"]
        self.calls.append(ids.shape)
        out = np.zeros((ids.shape[0], ids.shape[1], len(LABELS)), dtype=np.float32)
        for r in range(ids.shape[0]):
            prev = None
            for c in range(ids.shape[1]):
                w = inv.get(int(ids[r, c]), "")
                kind = "PERSON" if w.startswith(("Nm", "Lo")) else "STREET_ADDRESS" if w.startswith("Ad") else None
                strength = 3.0 if w.startswith("Lo") else 9.0  # 3.0 against 24 other tags is a probability of about 0.46: weak, below the 0.5 default
                if kind is None:
                    out[r, c, 0] = 9.0
                else:
                    begin = w.startswith(("NmB", "AdB")) or prev != kind
                    out[r, c, L[("B-" if begin else "I-") + kind]] = strength
                    if w.startswith("Lo"):
                        out[r, c, 0] = 0.0
                prev = kind
        return [out]


def model(**thr):
    tok = FakeTokenizer()
    return PiiModel(FakeSession(tok), tok, LABELS, thr, "fake@0")


class Spans(unittest.TestCase):
    def found(self, text, **thr):
        m = model(**thr)
        return [(text[s.start:s.end], s.label) for s in m.spans(text)]

    def test_names_and_addresses_with_character_offsets(self):
        t = "Mail NmAna NmLopez at AdMain AdStreet Ad12 today in Madrid"
        self.assertEqual(self.found(t), [("NmAna NmLopez", "NAME"), ("AdMain AdStreet Ad12", "ADDRESS")])

    def test_offsets_are_characters_not_bytes(self):
        t = "Ünïcödé café ☕ NmJosé lives at AdCalle Ad4"
        m = model()
        sp = m.spans(t)
        self.assertEqual([t[s.start:s.end] for s in sp], ["NmJosé", "AdCalle Ad4"])
        self.assertNotEqual(sp[0].start, len(t[:sp[0].start].encode()), "this text has multi-byte characters before the name")

    def test_an_entity_that_restarts_is_a_new_span_and_a_run_is_one(self):
        self.assertEqual(self.found("NmAna NmBBen"), [("NmAna", "NAME"), ("NmBBen", "NAME")])
        self.assertEqual(self.found("NmAna NmLee NmKim"), [("NmAna NmLee NmKim", "NAME")])

    def test_an_address_cut_at_a_comma_or_space_is_joined_but_not_across_words(self):
        # pieces of one address separated by a comma and a space become one ADDRESS ...
        self.assertEqual(self.found("Visit AdMain Ad4, AdB28014 today"), [("AdMain Ad4, AdB28014", "ADDRESS")])
        self.assertEqual(self.found("Visit AdMain Ad4 AdB28014 today"), [("AdMain Ad4 AdB28014", "ADDRESS")])
        # ... but a word between two addresses keeps them apart
        self.assertEqual(self.found("AdMain Ad4 and AdBElm Ad9"), [("AdMain Ad4", "ADDRESS"), ("AdBElm Ad9", "ADDRESS")])

    def test_nothing_found_in_ordinary_text(self):
        for t in ("", "   ", "A perfectly ordinary sentence about Paris and Acme Corp."):
            self.assertEqual(self.found(t), [])

    def test_weak_signals_are_below_the_threshold(self):
        self.assertEqual(self.found("LoMaybe"), [])
        self.assertEqual(self.found("LoMaybe", PERSON=0.4), [("LoMaybe", "NAME")], "a lower threshold lets the weak signal through")

    def test_long_texts_are_read_in_overlapping_windows_and_found_once(self):
        words = ["word"] * 700
        words[10], words[11] = "NmAnna", "NmCole"          # the first window only
        words[100], words[101] = "NmIn", "NmOverlap"       # inside the overlap of two windows (with 64 and 16: words 96 to 111)
        words[600] = "AdFar"                                # a much later window
        t = " ".join(words)
        m = model()
        sp = m.spans(t)
        got = [(t[s.start:s.end], s.label) for s in sp]
        self.assertEqual(got, [("NmAnna NmCole", "NAME"), ("NmIn NmOverlap", "NAME"), ("AdFar", "ADDRESS")])
        self.assertTrue(len(m.session.calls) >= 1 and sum(c[0] for c in m.session.calls) >= 3, "several windows went through the model")
        self.assertLessEqual(max(c[1] for c in m.session.calls), WINDOW)
        self.assertGreater(sum(c[0] for c in m.session.calls), 10, "700 words are many windows of 64")
        self.assertEqual((WINDOW, STRIDE), (64, 16))

    def test_classify_many_gives_a_verdict_per_text(self):
        v = model().classify_many(["hello NmAna", "nothing here"])
        self.assertEqual((v[0].label, [s.label for s in v[0].spans]), ("pii", ["NAME"]))
        self.assertGreater(v[0].score, 0.9)
        self.assertEqual((v[1].label, v[1].spans), ("none", []))
        self.assertLess(v[1].score, 0.1)


class Service(unittest.TestCase):
    def test_the_composite_serves_the_detectors_it_has(self):
        comp = Composite({"pii": model()})
        self.assertEqual((comp.detectors, comp.versions), (("pii",), {"pii": "fake@0"}))
        c = TestClient(create_app(Settings(), backend=comp))
        self.assertEqual(c.get("/healthz").json()["detectors"], ["pii"])
        r = c.post("/v1/classify", json={"items": [{"id": "a", "text": "send to NmAna at AdBay Ad9"}]}).json()
        res = r["results"][0]
        self.assertEqual((res["detector"], res["label"]), ("pii", "pii"))
        t = "send to NmAna at AdBay Ad9"
        self.assertEqual([(t[s["start"]:s["end"]], s["label"]) for s in res["spans"]], [("NmAna", "NAME"), ("AdBay Ad9", "ADDRESS")])
        bad = c.post("/v1/classify", json={"items": [{"id": "a", "text": "x"}], "detectors": ["injection"]})
        self.assertEqual((bad.status_code, bad.json()["error"]["code"]), (400, "detector_unavailable"))
        with self.assertRaises(ValueError):
            comp.classify_many("injection", ["x"])
        self.assertEqual(set(res["spans"][0]), {"start", "end", "label", "score"})


if __name__ == "__main__":
    unittest.main()
