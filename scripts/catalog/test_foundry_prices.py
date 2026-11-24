"""Tests for foundry_prices.py (module C2). Offline. The meter names below are real strings from the Azure Retail Prices API (2026-11-24).

    tests/e2e/.venv/bin/python -m unittest discover -s scripts/catalog -v        (from the repo root)
"""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import foundry_prices as fp  # noqa: E402

JSON_PATH = os.path.join(HERE, "..", "..", "supabase", "seed", "foundry_models.json")


def item(product, sku, unit, price, region="eastus2"):
    return {"productName": product, "skuName": sku, "unitOfMeasure": unit, "retailPrice": price, "armRegionName": region, "meterId": "m-" + sku, "effectiveStartDate": "2026-01-01T00:00:00Z", "type": "Consumption"}


def model(mid, kind="chat", version=None):
    return {"id": mid, "kind": kind, "version": version}


GPT5 = "Azure OpenAI GPT5"
OAI = "Azure OpenAI"


class Classify(unittest.TestCase):
    def test_real_meter_names(self):
        c = fp.classify("5.6 sol ShortCo Inp Std DZ")
        self.assertEqual((c["model"], c["component"], c["tier"], c["context"], c["deployment"]), (["5.6", "sol"], "input", "standard", "short", "datazone"))
        c = fp.classify("6-astra LongCo Cd Wr Std Gl")
        self.assertEqual((c["model"], c["component"], c["context"], c["deployment"]), (["6", "astra"], "cache_write", "long", "global"))
        c = fp.classify("GPT 5 Chat cchd Inpt Glbl")
        self.assertEqual((c["model"], c["component"]), (["gpt", "5", "chat"], "cached"))
        c = fp.classify("gpt 4o 1120 Batch Outp glbl")
        self.assertEqual((c["model"], c["component"], c["tier"]), (["gpt", "4o", "1120"], "output", "batch"))
        c = fp.classify("6.2-sol ShCo Inp Std Gl")
        self.assertEqual((c["model"], c["context"]), (["6.2", "sol"], "short"))
        c = fp.classify("5 pp inp Gl")
        self.assertEqual((c["model"], c["tier"]), (["5"], "priority"))  # pp = priority tier (2x the standard price), never the standard price
        self.assertEqual(fp.classify("4.7 Outp glbl L")["context"], "long")

    def test_model_part_matching(self):
        m = fp.model_part_matches
        self.assertTrue(m(["gpt", "5", "mini"], ["gpt", "5", "mini"], ()))
        self.assertTrue(m(["5.6", "sol"], ["gpt", "5.6", "sol"], ()))  # 'gpt' missing in the meter name
        self.assertTrue(m(["61", "terra"], ["gpt", "6.1", "terra"], ()))  # no dot in the meter name
        self.assertFalse(m(["gpt", "5"], ["gpt", "5", "mini"], ()))
        self.assertFalse(m(["gpt", "5", "mini", "ft"], ["gpt", "5", "mini"], ()))  # leftover token: not a plain token price
        self.assertTrue(m(["gpt", "4o", "1120"], ["gpt", "4o"], ("1120", "11202024")))  # the model's own version date
        self.assertFalse(m(["gpt", "4o", "0806"], ["gpt", "4o"], ("1120", "11202024")))  # another version of the same model
        self.assertTrue(m(["chat", "latest", "10072026"], ["gpt", "chat", "latest"], ("1007", "10072026")))


class PriceModel(unittest.TestCase):
    def price(self, mdl, items):
        return fp.price_model(mdl, items, "eastus2", "t")

    def test_unit_comes_from_the_unit_field(self):
        p, _ = self.price(model("gpt-4.1"), [item(OAI, "gpt 4.1 Inp glbl", "1K", 0.002), item(OAI, "gpt 4.1 Outp glbl", "1K", 0.008), item(OAI, "gpt 4.1 cached Inp glbl", "1K", 0.0005)])
        self.assertEqual((p["input"], p["output"], p["cached_input"]), (2.0, 8.0, 0.5))
        p, _ = self.price(model("gpt-5"), [item(GPT5, "GPT 5 Inpt Glbl", "1M", 1.25), item(GPT5, "GPT 5 outpt Glbl", "1M", 10.0)])
        self.assertEqual((p["input"], p["output"], p["cached_input"]), (1.25, 10.0, None))

    def test_only_the_global_standard_short_context_meter_counts(self):
        items = [item(GPT5, "GPT 5 Inpt Glbl", "1M", 1.25), item(GPT5, "GPT 5 outpt Glbl", "1M", 10.0),
                 item(GPT5, "GPT 5 Inpt DZone", "1M", 1.375),            # data zone
                 item(GPT5, "GPT 5 Batch Inpt Glbl", "1M", 0.625),        # batch
                 item(GPT5, "5 pp inp Gl", "1M", 2.5),                     # priority
                 item(GPT5, "GPT 5 Inpt Glbl ft", "1M", 9.0)]             # fine-tune leftover
        p, note = self.price(model("gpt-5"), items)
        self.assertEqual((p["input"], p["output"]), (1.25, 10.0))
        self.assertIsNone(note)

    def test_two_candidates_mean_no_price_and_say_so(self):
        items = [item(GPT5, "GPT 5 Inpt Glbl", "1M", 1.25), item(GPT5, "GPT 5 Inp Glbl", "1M", 1.30), item(GPT5, "GPT 5 outpt Glbl", "1M", 10.0)]
        p, note = self.price(model("gpt-5"), items)
        self.assertIsNone(p)
        self.assertIn("2 candidate meters", note)
        self.assertIn("GPT 5 Inpt Glbl", note)

    def test_missing_output_meter_means_no_price(self):
        p, note = self.price(model("gpt-5"), [item(GPT5, "GPT 5 Inpt Glbl", "1M", 1.25)])
        self.assertIsNone(p)
        self.assertIn("output: no meter found", note)

    def test_versioned_meters_use_the_models_own_version(self):
        items = [item(OAI, "gpt 4o 1120 Inp glbl", "1K", 0.0025), item(OAI, "gpt 4o 1120 Outp glbl", "1K", 0.01),
                 item(OAI, "gpt-4o-0806-Inp-glbl", "1K", 0.0025), item(OAI, "gpt-4o-0806-Outp-glbl", "1K", 0.01), item(OAI, "gpt 4o 0513 Input global", "1K", 0.005), item(OAI, "gpt 4o 0513 Output global", "1K", 0.015)]
        p, _ = self.price(model("gpt-4o", version="2024-11-20"), items)
        self.assertEqual((p["input"], p["output"]), (2.5, 10.0))
        self.assertEqual(p["sources"]["input"]["skuName"], "gpt 4o 1120 Inp glbl")

    def test_long_context_and_cache_write_are_kept_apart(self):
        items = [item("Azure OpenAI GPT6", s, "1M", v) for s, v in (("6-sol ShortCo Inp Std Gl", 2.0), ("6-sol ShortCo Opt Std Gl", 10.0), ("6-sol ShortCo Cd Inp Std Gl", 0.2),
                                                                      ("6-sol ShortCo Cd Wr Std Gl", 2.5), ("6-sol LongCo Inp Std Gl", 4.0), ("6-sol LongCo Opt Std Gl", 15.0),
                                                                      ("6-sol ShortCo Inp Flex Gl", 1.0))]
        p, _ = self.price(model("gpt-6-sol"), items)
        self.assertEqual((p["input"], p["output"], p["cached_input"], p["cache_write"]), (2.0, 10.0, 0.2, 2.5))
        self.assertEqual(p["long_context"], {"input": 4.0, "output": 15.0})

    def test_embeddings_have_no_input_word(self):
        p, _ = self.price(model("text-embedding-3-small", "embeddings"), [item(OAI, "text-embedding-3-small-glbl", "1K", 2e-05), item("Azure OpenAI Embedding", "text embedding 3 small DZ", "1K", 2.2e-05)])
        self.assertEqual((p["input"], p["output"]), (0.02, None))

    def test_partner_models_need_their_product_and_stem(self):
        items = [item("Azure Deepseek Models", "V4 Flash Inp glbl", "1K", 0.00019), item("Azure Deepseek Models", "V4 Flash Outp glbl", "1K", 0.00051), item("Azure Deepseek Models", "V4 Flash cached glbl", "1K", 2.8e-05),
                 item("Azure Deepseek Models", "V4 Flash 0731 Inp glbl", "1K", 0.00044),
                 item("Azure Fireworks Models", "FW Deepseek-v4-Flash Cd In DZ", "1K", 3e-05)]
        p, _ = self.price(model("deepseek-v4-flash"), items)
        self.assertEqual((p["input"], p["output"], p["cached_input"]), (0.19, 0.51, 0.028))

    def test_non_token_kinds_stay_unpriced_with_the_reason(self):
        p, note = self.price(model("gpt-image-1.5", "image"), [item(OAI, "gpt-image-1.5-inp-txt-glbl", "1K", 0.005)])
        self.assertIsNone(p)
        self.assertIn("image models are billed per image", note)

    def test_unit_that_is_not_tokens_is_ignored(self):
        p, _ = self.price(model("gpt-5"), [item(GPT5, "GPT 5 Inpt Glbl", "1 Hour", 1.25), item(GPT5, "GPT 5 outpt Glbl", "1M", 10.0)])
        self.assertIsNone(p)


@unittest.skipUnless(os.path.exists(JSON_PATH) and "price_source" in json.load(open(JSON_PATH)), "run scripts/catalog/foundry_prices.py first")
class GeneratedPrices(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(JSON_PATH, encoding="utf-8") as f:
            cls.doc = json.load(f)
        cls.by = {m["id"]: m for m in cls.doc["models"]}

    def test_every_model_has_a_price_or_a_reason(self):
        for m in self.doc["models"]:
            self.assertIn("price", m)
            if m["price"] is None:
                self.assertTrue(m["price_note"], m["id"])
            else:
                p = m["price"]
                self.assertEqual(m["kind"] in ("chat", "embeddings"), True, m["id"])
                self.assertGreater(p["input"], 0, m["id"])
                for k in ("input", "output", "cached_input"):
                    self.assertTrue(p[k] is None or p[k] >= 0, (m["id"], k))
                for k, src in p["sources"].items():
                    for f in ("skuName", "meterId", "unitOfMeasure", "effectiveStartDate", "region", "fetched_at"):
                        self.assertIn(f, src, (m["id"], k))
                if p.get("cached_input") is not None and p["output"] is not None:
                    self.assertLessEqual(p["cached_input"], p["input"], m["id"])
                    self.assertGreater(p["output"], 0, m["id"])

    def test_known_prices_are_reproduced(self):
        # the seeded list prices of the catalog (supabase/seed/catalog.sql) and gpt-4.1: a 2x error points at the priority tier, a 1000x error at units
        for mid, exp in {"gpt-5": (1.25, 10.0, 0.125), "gpt-5-mini": (0.25, 2.0, 0.025), "gpt-5-nano": (0.05, 0.4, 0.005), "gpt-4.1": (2.0, 8.0, 0.5)}.items():
            p = self.by[mid]["price"]
            self.assertEqual((p["input"], p["output"], p["cached_input"]), exp, mid)
        self.assertEqual(self.by["text-embedding-3-small"]["price"]["input"], 0.02)

    def test_global_prices_do_not_depend_on_the_region(self):
        self.assertEqual(self.doc["price_region_differences"], [])

    def test_counts_add_up(self):
        c = self.doc["price_counts"]
        self.assertEqual(c["priced"] + c["unpriced"], len(self.doc["models"]))
        self.assertEqual(c["priced"], sum(1 for m in self.doc["models"] if m["price"]))
        self.assertEqual(self.doc["price_source"]["currency"], "USD")


if __name__ == "__main__":
    unittest.main()
