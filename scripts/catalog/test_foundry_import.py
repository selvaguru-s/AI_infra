"""Tests for foundry_import.py (module C3b). Offline.

    tests/e2e/.venv/bin/python -m unittest discover -s scripts/catalog -v        (from the repo root)
"""
import json
import os
import re
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import foundry_import as fi  # noqa: E402

ROOT = os.path.join(HERE, "..", "..")
JSON_PATH = os.path.join(ROOT, "supabase", "seed", "foundry_models.json")
MIGRATION = os.path.join(ROOT, "supabase", "migrations", "20261125000001_foundry_catalog_import.sql")


def model(mid, kind="chat", **kw):
    m = {"id": mid, "page_id": mid, "vendor": "openai", "family": "f", "kind": kind, "version": None, "lifecycle": "ga", "retires_at": None, "retirement_status": None,
         "context": 1000, "max_input": None, "max_output": None, "input_modalities": ["text"], "output_modalities": ["text"], "tools": None, "reasoning": None,
         "vision": None, "training_cutoff": None, "price": None}
    m.update(kw)
    return m


DOC = {"source": {"page_updated_at": "t", "page_git_commit": "abcdef123456"}, "price_source": {"fetched_at": "t"},
       "models": [model("zz-chat", price={"input": 1.0, "output": 2.0, "cached_input": None}), model("zz-embed", "embeddings"), model("gpt-image-9", "image", vendor="SpaceXAI"),
                  model("llama-4-maverick-17b-128e-instruct-fp8")]}


class Generator(unittest.TestCase):
    def test_the_literal_is_valid_json_with_every_model(self):
        sql = fi.build(DOC)
        lit = re.search(r"\$foundry\$(.*?)\$foundry\$", sql, re.S).group(1)
        rows = json.loads(lit)
        self.assertEqual(sorted(r["id"] for r in rows), ["gpt-image-9", "llama-4-maverick-17b-128e-instruct-fp8", "zz-chat", "zz-embed"])
        by = {r["id"]: r for r in rows}
        self.assertEqual(by["zz-chat"]["price"], {"input": 1.0, "output": 2.0, "cached_input": None})
        self.assertIsNone(by["zz-embed"]["price"])
        self.assertEqual(by["gpt-image-9"]["vendor"], "xAI")  # our catalog's spelling
        self.assertEqual(by["zz-chat"]["vendor"], "OpenAI")

    def test_it_is_deterministic(self):
        self.assertEqual(fi.build(DOC), fi.build(json.loads(json.dumps(DOC))))

    def test_routes_are_imported_disabled_and_undeployed(self):
        sql = fi.build(DOC)
        route = sql[sql.index("insert into public.model_routes"):sql.index("-- 4.")]
        self.assertIn("false, false, null,", route)  # trains_on_data false, enabled false, verified_at null
        self.assertIn("null, null\n", route)  # unit_price null, deployed_at null
        self.assertNotIn("true, null", route)

    def test_the_existing_catalog_is_not_touched_beyond_the_retirement_date(self):
        sql = fi.build(DOC)
        step1 = sql[sql.index("-- 1."):sql.index("-- 2.")]
        self.assertIn("set retires_at", step1)
        self.assertNotIn("enabled", step1)
        self.assertNotIn("price", step1)
        self.assertIn("('llama-4-maverick-17b-128e-instruct-fp8', 'llama-4-maverick')", sql)

    def test_nothing_is_deleted_or_switched_off(self):
        sql = fi.build(DOC)
        body = re.sub(r"--.*", "", sql)
        for word in ("delete from", "drop table public", "truncate", "update public.model_routes", "set enabled"):
            self.assertNotIn(word, body.lower())

    def test_tiers_are_a_rough_guess_by_name(self):
        self.assertEqual(fi.tier("gpt-5.4-nano"), 4)
        self.assertEqual(fi.tier("gpt-6.2-sol"), 1)
        self.assertEqual(fi.tier("deepseek-v4-pro"), 1)
        self.assertEqual(fi.tier("grok-4.3"), 2)
        self.assertEqual(fi.tier("something-else"), 3)


@unittest.skipUnless(os.path.exists(JSON_PATH) and os.path.exists(MIGRATION), "generate the migration first")
class Committed(unittest.TestCase):
    def test_the_migration_lists_the_models_of_the_json(self):
        """The migration is a snapshot (it only ever inserts what the catalog lacks). A later price refresh of the JSON does not need a new migration;
        a changed list of models does."""
        with open(JSON_PATH, encoding="utf-8") as f:
            doc = json.load(f)
        with open(MIGRATION, encoding="utf-8") as f:
            sql = f.read()
        rows = json.loads(re.search(r"\$foundry\$(.*?)\$foundry\$", sql, re.S).group(1))
        self.assertEqual(sorted(r["id"] for r in rows), sorted(m["id"] for m in doc["models"]),
                         "the list of models changed: generate a new import migration with scripts/catalog/foundry_import.py --out <new file>")


if __name__ == "__main__":
    unittest.main()
