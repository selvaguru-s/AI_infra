import shlex
import unittest

from kit.config import TrainConfig
from kit.data import Stats
from kit.plan import adapter_path, render_plan, serve_script, vllm_command, vllm_rank, warnings_for


class Vllm(unittest.TestCase):
    cfg = TrainConfig(base_model="Qwen/Qwen2.5-1.5B-Instruct", name="support-bot-v1", out_dir="out/support-bot-v1", rank=16)

    def test_the_command_serves_the_adapter_under_its_name(self):
        cmd = shlex.split(vllm_command(self.cfg))
        self.assertEqual(cmd[:3], ["vllm", "serve", "Qwen/Qwen2.5-1.5B-Instruct"])
        self.assertIn("--enable-lora", cmd)
        self.assertEqual(cmd[cmd.index("--lora-modules") + 1], "support-bot-v1=out/support-bot-v1/adapter")
        self.assertEqual(cmd[cmd.index("--max-lora-rank") + 1], "16")
        self.assertEqual(cmd[cmd.index("--api-key") + 1], "$VLLM_API_KEY")   # left for the shell to fill: the key is never written into a file here
        self.assertEqual(cmd[cmd.index("--port") + 1], "8000")

    def test_the_rank_is_rounded_up_to_one_vllm_accepts(self):
        self.assertEqual([vllm_rank(r) for r in (1, 8, 9, 16, 17, 32, 33, 64, 100, 256)], [8, 8, 16, 16, 32, 32, 64, 64, 128, 256])
        self.assertEqual(shlex.split(vllm_command(TrainConfig(base_model="a/b", name="x", out_dir="o", rank=20)))[-5], "32")

    def test_a_path_with_spaces_stays_one_argument(self):
        cfg = TrainConfig(base_model="a/b", name="x", out_dir="my out/x")
        cmd = shlex.split(vllm_command(cfg))
        self.assertEqual(cmd[cmd.index("--lora-modules") + 1], "x=my out/x/adapter")

    def test_the_script_needs_the_key_and_runs_the_same_command(self):
        s = serve_script(self.cfg)
        self.assertTrue(s.startswith("#!/usr/bin/env bash\n"))
        self.assertIn('${VLLM_API_KEY:?set VLLM_API_KEY first}', s)
        self.assertIn(vllm_command(self.cfg), s)
        self.assertEqual(adapter_path(TrainConfig(base_model="a/b", name="x", out_dir="o/")), "o/adapter")


class Plan(unittest.TestCase):
    cfg = TrainConfig(base_model="Qwen/Qwen2.5-1.5B-Instruct", name="support-bot-v1", out_dir="out/support-bot-v1", max_seq_len=512)
    train = Stats(examples=120, tokens_total=24_000, tokens_p50=180, tokens_p95=400, tokens_max=900)
    held = Stats(examples=14, tokens_total=2_800, tokens_p50=190, tokens_p95=410, tokens_max=600)

    def test_the_plan_says_what_will_happen_and_how_to_serve_it(self):
        text = render_plan(self.cfg, self.train, self.held, "train.jsonl", "held.jsonl")
        for want in ("dry run", "Qwen/Qwen2.5-1.5B-Instruct", "support-bot-v1", "120 examples", "14 examples", "train.jsonl", "held.jsonl", "optimizer steps", vllm_command(self.cfg),
                     "SELFHOST_<NAME>_BASE_URL", "Deliver"):
            self.assertIn(want, text)

    def test_warnings(self):
        w = warnings_for(self.cfg, Stats(examples=10, duplicates=2, tokens_max=900), None)
        self.assertEqual(len(w), 4)
        self.assertTrue(any("only 10" in x for x in w) and any("2 training examples appear more than once" in x for x in w))
        self.assertTrue(any("will be cut" in x for x in w) and any("no held-out file" in x for x in w))
        self.assertEqual(warnings_for(self.cfg, self.train, self.held)[:1], ["the longest example (about 900 tokens) is longer than the sequence length (512) and will be cut; raise --max-seq-len if that matters"])

    def test_no_warning_section_when_all_is_fine(self):
        ok = Stats(examples=500, tokens_max=300)
        self.assertNotIn("Things to know", render_plan(self.cfg, ok, ok, "t", "h"))


if __name__ == "__main__":
    unittest.main()
