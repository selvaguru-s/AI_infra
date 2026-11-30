"""The harmful-content model's logic with a fake session and tokenizer (no model file): categories, the 0.5 line, windows over long text, the service."""
import math
import re
import unittest

import numpy as np
from fastapi.testclient import TestClient

from sidecar.app import create_app
from sidecar.harm_model import STRIDE, WINDOW, HarmModel, _sigmoid
from sidecar.onnx_backend import Composite
from sidecar.settings import Settings

CATS = ["toxic", "severe_toxic", "obscene", "threat", "insult", "identity_hate"]


class Enc:
    def __init__(self, ids):
        self.ids, self.attention_mask, self.overflowing = ids, [1] * len(ids), []


class FakeTok:
    """Words become ids through a table; windows of WINDOW words with an overlap of STRIDE, like the real one."""

    def __init__(self):
        self.table, self.max, self.stride = {}, 256, 0

    def enable_truncation(self, max_length, stride):
        self.max, self.stride = max_length, stride

    def token_to_id(self, t):
        return 0

    def encode(self, text):
        ids = [self.table.setdefault(w, len(self.table) + 5) for w in re.findall(r"\S+", text)]
        step = max(1, self.max - self.stride)
        wins = [Enc(ids[s:s + self.max]) for s in range(0, max(len(ids), 1), step)]
        for w in wins:  # drop trailing windows that only repeat the overlap
            pass
        first = wins[0]
        first.overflowing = wins[1:]
        return first


class FakeSession:
    """A window containing the word THREAT scores threat 3.0 and toxic 1.0; BAD scores toxic 2.0 and insult 1.0; everything else -6 (a very low probability)."""

    def __init__(self, tok):
        self.tok, self.calls = tok, []

    def get_inputs(self):
        return [type("I", (), {"name": n}) for n in ("input_ids", "attention_mask", "token_type_ids")]

    def run(self, _, feed):
        ids = feed["input_ids"]
        self.calls.append(ids.shape)
        t, b = self.tok.table.get("THREAT"), self.tok.table.get("BAD")
        out = np.full((ids.shape[0], 6), -6.0, dtype=np.float32)
        for r in range(ids.shape[0]):
            row = set(int(x) for x in ids[r])
            if t in row:
                out[r, 3], out[r, 0] = 3.0, 1.0
            elif b in row:
                out[r, 0], out[r, 4] = 2.0, 1.0
        return [out]


def model():
    tok = FakeTok()
    return HarmModel(FakeSession(tok), tok, CATS, "fake@0")


class Scores(unittest.TestCase):
    def test_the_label_is_the_highest_category_and_the_score_is_its_probability(self):
        v = model().classify_many(["this is BAD", "a THREAT here", "friendly text"])
        self.assertEqual([x.label for x in v], ["toxic", "threat", "ok"])
        self.assertAlmostEqual(v[0].score, _sigmoid(2.0), places=5)
        self.assertAlmostEqual(v[1].score, _sigmoid(3.0), places=5)
        self.assertLess(v[2].score, 0.01)
        self.assertEqual(v[0].spans, [])

    def test_below_the_line_is_ok_but_keeps_its_score(self):
        m = model()
        m.session.run = lambda _, feed: [np.array([[-0.2, -3, -3, -3, -3, -3]], dtype=np.float32)]
        v = m.classify_many(["anything"])[0]
        self.assertEqual(v.label, "ok")
        self.assertAlmostEqual(v.score, _sigmoid(-0.2), places=5)

    def test_empty_text_is_ok_and_makes_no_model_call(self):
        m = model()
        v = m.classify_many(["", "   "])
        self.assertEqual([(x.label, x.score) for x in v], [("ok", 0.0), ("ok", 0.0)])
        self.assertEqual(m.session.calls, [])

    def test_long_text_keeps_the_highest_score_of_any_window(self):
        words = ["fine"] * 1000
        words[700] = "THREAT"                      # only some windows contain it
        m = model()
        v = m.classify_many([" ".join(words)])[0]
        self.assertEqual((v.label, round(v.score, 3)), ("threat", round(_sigmoid(3.0), 3)))
        self.assertGreater(sum(c[0] for c in m.session.calls), 3, "the text was read in several windows")
        self.assertEqual((WINDOW, STRIDE), (256, 32))
        self.assertLessEqual(max(c[1] for c in m.session.calls), WINDOW)

    def test_the_sigmoid_is_stable(self):
        self.assertEqual(_sigmoid(0.0), 0.5)
        self.assertEqual(_sigmoid(800.0), 1.0)
        self.assertGreaterEqual(_sigmoid(-800.0), 0.0)
        self.assertTrue(math.isfinite(_sigmoid(-800.0)))


class Service(unittest.TestCase):
    def test_the_composite_serves_harm_next_to_the_other_detectors(self):
        comp = Composite({"harm": model()})
        self.assertEqual((comp.detectors, comp.versions), (("harm",), {"harm": "fake@0"}))
        c = TestClient(create_app(Settings(), backend=comp))
        r = c.post("/v1/classify", json={"items": [{"id": "a", "text": "so BAD"}, {"id": "b", "text": "nice"}], "detectors": ["harm"]}).json()
        got = {x["id"]: (x["label"], x["score"]) for x in r["results"]}
        self.assertEqual(got["a"][0], "toxic")
        self.assertEqual(got["b"][0], "ok")
        bad = c.post("/v1/classify", json={"items": [{"id": "a", "text": "x"}], "detectors": ["pii"]})
        self.assertEqual((bad.status_code, bad.json()["error"]["code"]), (400, "detector_unavailable"))
        with self.assertRaises(ValueError):
            comp.classify_many("injection", ["x"])


if __name__ == "__main__":
    unittest.main()
