import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

import train_lora
from tests.helpers import ex, write

KIT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = train_lora.main(argv)
    return code, out.getvalue(), err.getvalue()


class DryRun(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp(prefix="trainkit-")
        self.train = write([ex(f"question {i}", f"answer {i}") for i in range(30)], "train.jsonl", d)
        self.held = write([ex(f"held question {i}", f"held answer {i}") for i in range(4)], "held.jsonl", d)
        self.base = ["--train", self.train, "--held-out", self.held, "--base-model", "Qwen/Qwen2.5-1.5B-Instruct", "--name", "support-bot-v1", "--dry-run"]

    def test_a_good_dry_run_prints_the_plan_and_exits_0(self):
        code, out, err = run(self.base)
        self.assertEqual((code, err), (0, ""))
        self.assertIn("TRAINING PLAN", out)
        self.assertIn("30 examples", out)
        self.assertIn("--lora-modules support-bot-v1=out/support-bot-v1/adapter", out)

    def test_overrides_reach_the_plan(self):
        code, out, _ = run(self.base + ["--epochs", "6", "--rank", "32", "--out", "elsewhere", "--load-in-4bit"])
        self.assertEqual(code, 0)
        self.assertIn("6 epochs", out)
        self.assertIn("LoRA rank 32 (alpha 64", out)
        self.assertIn("elsewhere/adapter", out)
        self.assertIn("(4-bit)", out)

    def test_a_bad_line_exits_2_with_the_line_number_and_nothing_is_trained(self):
        bad = write([ex(), "{broken", ex()], "bad.jsonl")
        code, out, err = run(["--train", bad, "--base-model", "a/b", "--name", "x", "--dry-run"])
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn("training file line 2: not valid JSON", err)
        self.assertIn("Nothing was downloaded or trained", err)

    def test_a_bad_held_out_file_is_named_as_such(self):
        bad = write([{"messages": []}], "heldbad.jsonl")
        code, _, err = run(["--train", self.train, "--held-out", bad, "--base-model", "a/b", "--name", "x", "--dry-run"])
        self.assertEqual(code, 2)
        self.assertIn("held-out file line 1", err)

    def test_a_bad_setting_exits_2(self):
        code, out, err = run(self.base[:-1] + ["--dry-run", "--rank", "999"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("rank", err)
        code, _, err = run(["--train", self.train, "--base-model", "not-a-repo", "--name", "has space", "--dry-run"])
        self.assertEqual(code, 2)
        self.assertIn("Hugging Face name", err)
        self.assertIn("adapter name", err)

    def test_a_dry_run_in_a_fresh_process_loads_no_heavy_library(self):
        code = ("import sys, train_lora\n"
                f"rc = train_lora.main({self.base!r})\n"
                "heavy = [m for m in ('torch', 'transformers', 'peft', 'trl', 'datasets', 'kit.trainer') if m in sys.modules]\n"
                "print(json_dump := repr(heavy)); sys.exit(rc)\n")
        p = subprocess.run([sys.executable, "-c", code], cwd=KIT_DIR, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(p.stdout.rstrip().endswith("[]"), p.stdout[-200:])

    def test_the_script_runs_as_a_command(self):
        p = subprocess.run([sys.executable, "train_lora.py"] + self.base, cwd=KIT_DIR, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("TRAINING PLAN", p.stdout)
        p = subprocess.run([sys.executable, "train_lora.py", "--train", "/no/file.jsonl", "--base-model", "a/b", "--name", "x", "--dry-run"], cwd=KIT_DIR, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 2)
        self.assertIn("cannot read", p.stderr)


if __name__ == "__main__":
    unittest.main()
