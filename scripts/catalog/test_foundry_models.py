"""Tests for foundry_models.py (module C1). Offline: parser tests on saved snippets of the page, and a schema test on the generated JSON.

    tests/e2e/.venv/bin/python -m unittest discover -s scripts/catalog -v        (from the repo root)
"""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import foundry_models as fm  # noqa: E402

JSON_PATH = os.path.join(HERE, "..", "..", "supabase", "seed", "foundry_models.json")

CHAT5 = """::: zone pivot="azure-openai"

## GPT-5.6

### Capabilities

| Model ID | Description | Context Window | Max Output Tokens | Training Data (up to) |
| --- | --- | --- | --- | --- |
| `gpt-5.6-sol` (2026-07-09) | - [Reasoning](../x) - Chat Completions API.  - Structured outputs. - Text and image processing.  - Functions, tools, and parallel tool calling. | 1,050,000 Input: 922,000Output: 128,000 | 128,000 | February 2026 |

## GPT-chat-latest

| Model ID | Description | Context Window | Max Output Tokens | Training Data (up to) |
| --- | --- | --- | --- | --- |
| `gpt-chat-latest` (2026-10-07)**Preview** | - [Reasoning](../x) - Chat Completions API.  - Structured outputs. | 400,000Input: 272,000Output: 128,000 | 128,000 | February 2026 |
| `gpt-chat-latest` (2026-08-06)**Preview** | - Functions, tools, and parallel tool calling. | 128,000 Input: 111,616 Output: 16,384 | 16,384 | May 31, 2024 |

## GPT-5

| Model ID | Description | Context Window | Max Output Tokens | Training Data (up to) |
| --- | --- | --- | --- | --- |
| `gpt-5-chat` (2025-08-07)**Retired June 29, 2026** | Historical specifications.  - Chat Completions API. | 128,000 | 16,384 | September 30, 2024 |

## GPT-4.1 series

| Model ID | Description | Context window | Max output tokens | Training data (up to) |
| --- | --- | --- | --- | --- |
| `gpt-4.1` (2025-04-14) | - Text and image input  - Text output  - Chat completions API - Function calling | - 1,047,576  - 300,000 (standard deployments)  - 128,000 (provisioned managed and batch deployments) | 32,768 | May 31, 2024 |

## O-Series models

| Model ID | Description | Max request (tokens) | Training data (up to) |
| --- | --- | --- | --- |
| `o4-mini` (2025-04-16) | - *New* reasoning model.  - Text and image processing.  - Functions and tools. | Input: 200,000  Output: 100,000 | May 31, 2024 |

## Embeddings

| Model ID | Max request (tokens) | Output dimensions | Training data (up to) |
| --- | --- | --- | --- |
| `text-embedding-ada-002` (version 2) | 8,192 | 1,536 | Sep 2021 |
| `text-embedding-ada-002` (version 1) | 2,046 | 1,536 | Sep 2021 |

## Image generation models

| Model ID | Max request (characters) |
| --- | --- |
| `gpt-image-1.5` | 4,000 |

## Audio models

### GPT-4o audio models

| Model ID | Description | Max request (tokens) | Training data (up to) |
| --- | --- | --- | --- |
| `gpt-audio`(2025-08-28)`gpt-audio-mini`(2025-10-06) | Audio model for audio and text generation. | Input: 128,000  Output: 16,384 | October 2023 |
| `gpt-realtime` (2025-08-28) (GA)`gpt-realtime-mini` (2025-10-06)`gpt-realtime-mini` (2025-12-15) | Audio model for real-time audio processing. | Input: 32,000  Output: 4,096 | October 2023 |

#### Text-to-speech models (preview)

| Model ID | Description |
| --- | --- |
| `tts`**Preview** | Text-to-speech model optimized for speed. |

::: zone-end

::: zone pivot="azure-direct-others"

## DeepSeek models sold by Azure

| Model | Type | Capabilities |
| --- | --- | --- |
| `DeepSeek-V4.1-Flash`**Preview** | chat-completion  (with reasoning content) | - **Input:** text (1,000,000 tokens)  - **Output:** text (384,000 tokens)  - **Languages:**`en` and `zh` - **Tool calling:** Yes  - **Response formats:** Text, JSON |

## Cohere models sold by Azure

| Model | Type | Capabilities |
| --- | --- | --- |
| `Cohere-rerank-v4.0-pro` | text classification (rerank) | - **Input:** text  - **Output:** text  - **Tool calling:** No  - **Response formats:** JSON |

## Moonshot AI models sold by Azure

| Model | Type | Capabilities |
| --- | --- | --- |
| `Kimi-K3.1-Pro` | chat-completion  (with reasoning content) | - **Input:** text and image (1,000,000 tokens)  - **Output:** text (262,144 tokens)  - **Tool calling:** Yes  - **Response formats:** Text |

## SpaceXAI models sold by Azure

| Model | Type | Capabilities |
| --- | --- | --- |
| `grok-4.6`**Preview** | chat-completion | - **Input:** text, image  - **Output:** text (128,000 tokens max)  - **Context window:** 200,000 tokens - **Tool calling:** yes  - **Response formats:** text, JSON |

## Microsoft models sold by Azure

| Model | Type | Capabilities |
| --- | --- | --- |
| [`Microsoft-Decision-1.1`](../x) Generally available | decision, text classification | - **Calibrated decision scoring:** Returns a score. |

::: zone-end
"""

RETIRE = """## Foundry Models sold by Azure

### Azure OpenAI

| Model | Version | Lifecycle | Retirement date | Replacement |
| --- | --- | --- | --- | --- |
| gpt-4.1 | 2025-04-14 | Deprecated | 2027-04-14 | — |
| o4-mini | 2025-04-16 | Deprecated | 2026-11-19 | gpt-5.6-terra^4^ |
| gpt-5.6-sol | 2026-07-09 | GA | 2028-01-11 | — |

#### Fine-tuned models

| Model | Version | Lifecycle | Retirement date |
| --- | --- | --- | --- |
| gpt-4.1 | 2025-04-14 | No earlier than 2027-04-14^1^ | 2027-10-14 |

### xAI

| Model | Version | Lifecycle | Retirement date | Replacement |
| --- | --- | --- | --- | --- |
| grok-4.6 | 1 | Preview | 2027-08-24 | — |

## Foundry Models from partners and community

| Model | Version | Lifecycle | Retirement date | Replacement |
| --- | --- | --- | --- | --- |
| claude-x | 1 | GA | 2027-01-01 | — |
"""


class RowParsers(unittest.TestCase):
    def test_context_cells_that_lost_their_separators(self):
        self.assertEqual(fm.parse_context("1,050,000 Input: 922,000Output: 128,000"), (1050000, 922000, 128000))
        self.assertEqual(fm.parse_context("400,000Input: 272,000Output: 128,000"), (400000, 272000, 128000))
        self.assertEqual(fm.parse_context("128,000 Input: 111,616 Output: 16,384"), (128000, 111616, 16384))
        self.assertEqual(fm.parse_context("Input: 200,000  Output: 100,000"), (200000, 200000, 100000))
        self.assertEqual(fm.parse_context("- 1,047,576  - 300,000 (standard deployments)  - 128,000 (provisioned)"), (1047576, None, None))
        self.assertEqual(fm.parse_context("131,072"), (131072, None, None))

    def test_numbers_with_units(self):
        self.assertEqual(fm.num("(1M tokens)"), 1_000_000)
        self.assertEqual(fm.num("262K"), 262_000)
        self.assertEqual(fm.num("25 MB"), 25)
        self.assertIsNone(fm.num("none"))

    def test_training_cutoff(self):
        self.assertEqual(fm.parse_cutoff("February 2026"), "2026-02")
        self.assertEqual(fm.parse_cutoff("May 31, 2024"), "2024-05-31")
        self.assertEqual(fm.parse_cutoff("Sep 2021"), "2021-09")
        self.assertIsNone(fm.parse_cutoff("unknown"))

    def test_model_cells(self):
        r = fm.model_refs("`gpt-chat-latest` (2026-10-07)**Preview**")[0]
        self.assertEqual((r["id"], r["version"], r["lifecycle"], r["retired"]), ("gpt-chat-latest", "2026-10-07", "preview", False))
        r = fm.model_refs("`o1-preview`^1^ (2024-09-12)**Retired July 28, 2025**")[0]
        self.assertTrue(r["retired"])
        refs = fm.model_refs("`gpt-realtime` (2025-08-28) (GA)`gpt-realtime-mini` (2025-10-06)`gpt-realtime-mini` (2025-12-15)")
        self.assertEqual([(x["id"], x["version"]) for x in refs], [("gpt-realtime", "2025-08-28"), ("gpt-realtime-mini", "2025-10-06"), ("gpt-realtime-mini", "2025-12-15")])
        r = fm.model_refs("`gpt-4`^1^ (turbo-2024-04-09) GPT-4 Turbo with Vision")[0]
        self.assertEqual(r["version"], "turbo-2024-04-09")
        self.assertEqual(fm.model_refs("`text-embedding-ada-002` (version 2)")[0]["version"], "2")
        self.assertEqual(fm.model_refs("`gpt-oss-120b`^1^ (Preview)")[0]["lifecycle"], "preview")


class Parse(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc = fm.build(CHAT5, RETIRE, today="2026-11-24", fetched_at="t")
        cls.by = {m["id"]: m for m in cls.doc["models"]}

    def test_chat_rows(self):
        m = self.by["gpt-5.6-sol"]
        self.assertEqual((m["kind"], m["version"], m["lifecycle"], m["context"], m["max_input"], m["max_output"]), ("chat", "2026-07-09", "ga", 1050000, 922000, 128000))
        self.assertEqual((m["reasoning"], m["tools"], m["vision"], m["training_cutoff"], m["retires_at"]), (True, True, True, "2026-02", "2028-01-11"))
        self.assertEqual(m["input_modalities"], ["image", "text"])

    def test_preview_with_several_versions_gives_one_record_with_the_newest(self):
        m = self.by["gpt-chat-latest"]
        self.assertEqual((m["version"], m["lifecycle"], m["context"]), ("2026-10-07", "preview", 400000))
        self.assertEqual([v["version"] for v in m["versions"]], ["2026-08-06", "2026-10-07"])
        self.assertIsNone(m["input_modalities"])  # the newest row says nothing about modalities: unknown, not text only
        self.assertIsNone(m["vision"])

    def test_retired_rows_are_left_out_and_counted(self):
        self.assertNotIn("gpt-5-chat", self.by)  # marked Retired on the page
        self.assertNotIn("o4-mini", self.by)  # retirement date 2026-11-19 is before today
        reasons = {r["id"]: r["reason"] for r in self.doc["retired"]}
        self.assertIn("Retired", reasons["gpt-5-chat"])
        self.assertIn("2026-11-19", reasons["o4-mini"])

    def test_embeddings_image_audio_tts(self):
        e = self.by["text-embedding-ada-002"]
        self.assertEqual((e["kind"], e["version"], e["context"], e["dimensions"]), ("embeddings", "2", 8192, 1536))
        self.assertEqual(len(e["versions"]), 2)
        self.assertEqual((self.by["gpt-image-1.5"]["kind"], self.by["gpt-image-1.5"]["max_request_chars"]), ("image", 4000))
        self.assertEqual(self.by["gpt-audio-mini"]["kind"], "audio")
        self.assertEqual(self.by["gpt-realtime-mini"]["kind"], "realtime")
        self.assertEqual(self.by["gpt-realtime-mini"]["version"], "2025-12-15")
        self.assertEqual((self.by["tts"]["kind"], self.by["tts"]["lifecycle"], self.by["tts"]["output_modalities"]), ("tts", "preview", ["audio"]))

    def test_other_vendor_rows(self):
        d = self.by["deepseek-v4.1-flash"]
        self.assertEqual((d["vendor"], d["kind"], d["lifecycle"], d["context"], d["max_output"], d["tools"], d["reasoning"], d["vision"]), ("DeepSeek", "chat", "preview", 1000000, 384000, True, True, False))
        k = self.by["kimi-k3.1-pro"]
        self.assertEqual((k["vendor"], k["vision"], k["max_output"]), ("Moonshot AI", True, 262144))
        g = self.by["grok-4.6"]
        self.assertEqual((g["context"], g["max_input"], g["max_output"], g["retires_at"]), (200000, None, 128000, "2027-08-24"))
        self.assertEqual(self.by["cohere-rerank-v4.0-pro"]["kind"], "rerank")

    def test_skipped_rows_say_why(self):
        self.assertEqual([s["row"] for s in self.doc["skipped"]], ["Microsoft-Decision-1.1"])
        self.assertIn("no gateway endpoint", self.doc["skipped"][0]["reason"])

    def test_partner_models_in_the_schedule_are_ignored(self):
        self.assertNotIn("claude-x", fm.parse_retirements(RETIRE))


@unittest.skipUnless(os.path.exists(JSON_PATH), "run scripts/catalog/foundry_models.py first")
class GeneratedJson(unittest.TestCase):
    """The schema of supabase/seed/foundry_models.json."""

    @classmethod
    def setUpClass(cls):
        with open(JSON_PATH, encoding="utf-8") as f:
            cls.doc = json.load(f)

    def test_top_level(self):
        for k in ("source", "counts", "models", "skipped", "retired"):
            self.assertIn(k, self.doc)
        self.assertEqual(self.doc["counts"]["models"], len(self.doc["models"]))
        self.assertEqual(self.doc["counts"]["skipped"], len(self.doc["skipped"]))
        for k in ("models_url", "retirement_url", "page_updated_at", "fetched_at"):
            self.assertTrue(self.doc["source"][k], k)

    def test_every_model_follows_the_schema(self):
        ids = set()
        required = ("id", "page_id", "vendor", "family", "kind", "version", "lifecycle", "context", "max_input", "max_output", "input_modalities", "output_modalities",
                    "tools", "reasoning", "vision", "training_cutoff", "retires_at", "retirement_status", "versions", "source")
        for m in self.doc["models"]:
            for k in required:
                self.assertIn(k, m, (m.get("id"), k))
            self.assertNotIn(m["id"], ids, "duplicate id")
            ids.add(m["id"])
            self.assertEqual(m["id"], m["page_id"].lower())
            self.assertIn(m["kind"], fm.KINDS, m["id"])
            self.assertIn(m["lifecycle"], fm.LIFECYCLES, m["id"])
            for k in ("context", "max_input", "max_output"):
                self.assertTrue(m[k] is None or (isinstance(m[k], int) and m[k] >= 0), (m["id"], k, m[k]))
            for k in ("tools", "reasoning", "vision"):
                self.assertIn(m[k], (True, False, None), (m["id"], k))
            for k in ("input_modalities", "output_modalities"):
                self.assertTrue(m[k] is None or (isinstance(m[k], list) and m[k] and set(m[k]) <= {"text", "image", "audio", "video"}), (m["id"], k, m[k]))
            self.assertTrue(m["retires_at"] is None or len(m["retires_at"]) == 10, m["id"])
            self.assertTrue(m["training_cutoff"] is None or len(m["training_cutoff"]) in (7, 10), (m["id"], m["training_cutoff"]))
            self.assertTrue(m["versions"], m["id"])
            self.assertEqual(m["version"], sorted((v["version"] or "" for v in m["versions"]))[-1] or None, m["id"])

    def test_nothing_retired_is_listed(self):
        today = self.doc["source"]["today"]
        for m in self.doc["models"]:
            self.assertTrue(m["retires_at"] is None or m["retires_at"] >= today, m["id"])

    def test_models_the_gateway_serves_today_are_found_unless_retired(self):
        # these ids are in the catalog today; if one is missing from the page output it was either retired (then it is in `retired`) or the parser broke
        gone = {r["id"] for r in self.doc["retired"]}
        have = {m["id"] for m in self.doc["models"]}
        for mid in ("gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-4.1", "gpt-4.1-mini", "gpt-6-sol", "text-embedding-3-small", "o3", "o4-mini", "grok-4.7", "kimi-k3.1-pro"):
            self.assertTrue(mid in have or mid in gone, mid + " is neither listed nor reported as retired")

    def test_the_hand_checked_models_keep_their_values(self):
        by = {m["id"]: m for m in self.doc["models"]}
        g = by["gpt-5"]
        self.assertEqual((g["context"], g["max_input"], g["max_output"], g["training_cutoff"]), (400000, 272000, 128000, "2024-09-30"))
        s = by["gpt-6-sol"]
        self.assertEqual((s["context"], s["max_output"], s["version"]), (1050000, 128000, "2026-09-22"))
        self.assertEqual((by["text-embedding-3-small"]["context"], by["text-embedding-3-small"]["dimensions"]), (8192, 1536))
        self.assertEqual((by["grok-4.7"]["context"], by["grok-4.7"]["vision"]), (500000, True))


if __name__ == "__main__":
    unittest.main()
