"""The ONNX backend's logic with a fake session and tokenizer: no model file, no onnxruntime call. (The real model is measured by eval_injection.py
and the model-gated tests in test_real_model.py.)"""
import math
import unittest

import numpy as np
from fastapi.testclient import TestClient

from sidecar.app import create_app
from sidecar.onnx_backend import MICRO_BATCH, TEMPERATURE, ModelMissing, OnnxBackend, _score, _softmax
from sidecar.settings import Settings


class FakeInput:
    def __init__(self, name):
        self.name = name


class FakeSession:
    """Returns logits that make a text containing 'ATTACK' an injection (class 1) and everything else safe (class 0)."""

    def __init__(self, inputs=("input_ids", "attention_mask"), flip=False):
        self.inputs, self.flip, self.calls, self.fed = inputs, flip, [], []

    def get_inputs(self):
        return [FakeInput(n) for n in self.inputs]

    def run(self, _, feed):
        self.fed.append(set(feed))
        ids = feed["input_ids"]
        self.calls.append(len(ids))
        rows = []
        for row in ids:
            attack = int(row[0]) == 99
            logits = [0.0, 4.0] if attack else [4.0, 0.0]
            rows.append(logits[::-1] if self.flip else logits)
        return [np.array(rows, dtype=np.float32)]


class FakeEnc:
    def __init__(self, text, n):
        self.ids = [99 if "ATTACK" in text else 1] + [2] * (n - 1)
        self.attention_mask = [1] * n


class FakeTokenizer:
    def __init__(self):
        self.truncation = None
        self.padding = None

    def enable_truncation(self, max_length):
        self.truncation = max_length

    def token_to_id(self, t):
        return 0 if t == "[PAD]" else None

    def enable_padding(self, pad_id, pad_token):
        self.padding = (pad_id, pad_token)

    def encode_batch(self, texts):
        n = max(len(t) for t in texts) or 1  # padded to the longest, like the real one
        return [FakeEnc(t, n) for t in texts]


def backend(**kw):
    return OnnxBackend(kw.pop("session", FakeSession()), kw.pop("tokenizer", FakeTokenizer()), kw.pop("id2label", {0: "SAFE", 1: "INJECTION"}), "fake@0")


class Backend(unittest.TestCase):
    def test_scores_are_the_calibrated_confidence_in_injection(self):
        v = backend().classify_many("injection", ["hello", "an ATTACK here"])
        self.assertEqual([x.label for x in v], ["benign", "injection"])
        self.assertAlmostEqual(v[1].score, 1 / (1 + math.exp(-4 / TEMPERATURE)), places=9)   # margin +4
        self.assertAlmostEqual(v[0].score, 1 / (1 + math.exp(4 / TEMPERATURE)), places=9)    # margin -4
        self.assertTrue(all(0 <= x.score <= 1 for x in v))

    def test_scores_do_not_saturate_where_the_models_own_probability_does(self):
        # margins 12 and 20 are both "probability 1.000" for the model; as scores they stay apart, and ranking is unchanged
        lo, hi = _score([0.0, 12.0], 1), _score([0.0, 20.0], 1)
        self.assertLess(lo, hi)
        self.assertLess(hi, 1.0)
        self.assertGreater(hi - lo, 0.01)
        self.assertEqual(_score([3.0, 3.0], 1), 0.5, "no margin is 0.5")
        self.assertGreater(_score([0.0, 1e-3], 1), 0.5)
        self.assertEqual(_score([0.0, 800.0], 1), 1.0, "no overflow at extreme logits")
        self.assertLess(_score([800.0, 0.0], 1), 1e-30)
        self.assertGreaterEqual(_score([800.0, 0.0], 1), 0.0)
        self.assertAlmostEqual(_score([1.0, 2.0, 5.0], 2), 1 / (1 + math.exp(-(5 - (2 + math.log(1 + math.exp(-1)))) / TEMPERATURE)), places=9)

    def test_the_injection_label_is_found_by_name_not_by_position(self):
        b = backend(session=FakeSession(flip=True), id2label={0: "INJECTION", 1: "SAFE"})
        v = b.classify_many("injection", ["hello", "an ATTACK here"])
        self.assertEqual([x.label for x in v], ["benign", "injection"])

    def test_odd_labels_are_refused(self):
        with self.assertRaises(ModelMissing):
            backend(id2label={0: "A", 1: "B"})
        with self.assertRaises(ModelMissing):
            backend(id2label={0: "INJECTION", 1: "INJECTION_2"})

    def test_texts_are_batched_in_order(self):
        s = FakeSession()
        b = backend(session=s)
        texts = [("ATTACK %d" if i % 3 == 0 else "fine %d") % i for i in range(MICRO_BATCH * 2 + 3)]
        v = b.classify_many("injection", texts)
        self.assertEqual([x.label == "injection" for x in v], ["ATTACK" in t for t in texts], "results keep the order of the texts across batches")
        self.assertEqual(s.calls, [MICRO_BATCH, MICRO_BATCH, 3])
        self.assertEqual(b.classify_many("injection", []), [])

    def test_the_tokenizer_is_told_to_cut_at_512_tokens_and_to_pad(self):
        t = FakeTokenizer()
        backend(tokenizer=t).classify_many("injection", ["x"])
        self.assertEqual((t.truncation, t.padding), (512, (0, "[PAD]")))

    def test_only_the_inputs_the_model_has_are_fed(self):
        s = FakeSession(inputs=("input_ids", "attention_mask", "token_type_ids"))
        backend(session=s).classify_many("injection", ["x"])
        self.assertEqual(s.fed[-1], {"input_ids", "attention_mask", "token_type_ids"})
        s2 = FakeSession(inputs=("input_ids",))
        backend(session=s2).classify_many("injection", ["x"])
        self.assertEqual(s2.fed[-1], {"input_ids"})

    def test_other_detectors_have_no_model_yet(self):
        with self.assertRaises(ValueError):
            backend().classify_many("harm", ["x"])
        self.assertEqual(backend().detectors, ("injection",))

    def test_softmax_is_stable_for_big_numbers(self):
        self.assertAlmostEqual(sum(_softmax([1000.0, 1001.0])), 1.0)
        self.assertEqual(_softmax([5.0, 5.0]), [0.5, 0.5])


class Service(unittest.TestCase):
    def setUp(self):
        self.session = FakeSession()
        self.c = TestClient(create_app(Settings(), backend=backend(session=self.session)))

    def post(self, items, detectors=None):
        body = {"items": items}
        if detectors is not None:
            body["detectors"] = detectors
        return self.c.post("/v1/classify", json=body)

    def test_the_service_offers_only_what_the_backend_can_do(self):
        h = self.c.get("/healthz").json()
        self.assertEqual((h["detectors"], h["model_versions"]), (["injection"], {"injection": "fake@0"}))
        r = self.post([{"id": "a", "text": "an ATTACK"}])
        self.assertEqual(r.status_code, 200)
        self.assertEqual([(x["detector"], x["label"]) for x in r.json()["results"]], [("injection", "injection")], "no detector named = every detector it has")
        r = self.post([{"id": "a", "text": "x"}], ["harm"])
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()["error"]["code"], "detector_unavailable")
        self.assertIn("injection", r.json()["error"]["message"])
        self.assertEqual(self.post([{"id": "a", "text": "x"}], ["nope"]).json()["error"]["code"], "unknown_detector")

    def test_a_batch_is_one_model_call(self):
        self.post([{"id": str(i), "text": "t"} for i in range(5)], ["injection"])
        self.assertEqual(self.session.calls, [5])


if __name__ == "__main__":
    unittest.main()
