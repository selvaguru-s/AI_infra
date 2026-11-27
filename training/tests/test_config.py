import unittest

from kit.config import ADAPTER_NAME, TrainConfig, defaults_for, gpu_memory_hint, params_billions, problems_of, steps_estimate, with_overrides
from kit.data import Stats


def stats(n, p95=300):
    return Stats(examples=n, tokens_p95=p95)


class Defaults(unittest.TestCase):
    def test_epochs_and_rank_follow_the_dataset_size(self):
        got = {n: defaults_for("a/b", "x", "out", stats(n)) for n in (10, 99, 100, 999, 1000, 4999, 5000)}
        self.assertEqual([got[n].epochs for n in (10, 99, 100, 999, 1000, 4999, 5000)], [4, 4, 3, 3, 2, 2, 1])
        self.assertEqual([got[n].rank for n in (999, 1000)], [16, 32])
        self.assertEqual(got[1000].alpha, 64)

    def test_the_sequence_length_covers_the_95th_percentile_within_bounds(self):
        self.assertEqual(defaults_for("a/b", "x", "o", stats(50, 100)).max_seq_len, 512)       # never below 512
        self.assertEqual(defaults_for("a/b", "x", "o", stats(50, 1000)).max_seq_len, 1280)      # 1100 rounded up to a multiple of 256
        self.assertEqual(defaults_for("a/b", "x", "o", stats(50, 50_000)).max_seq_len, 8192)    # capped

    def test_defaults_are_valid(self):
        for n in (1, 50, 500, 50_000):
            self.assertEqual(problems_of(defaults_for("owner/model-7B", "bot-v1", "out", stats(n))), [])


class Overrides(unittest.TestCase):
    base = TrainConfig(base_model="a/b", name="x", out_dir="o")

    def test_only_given_options_change_and_alpha_follows_the_rank(self):
        c = with_overrides(self.base, epochs=7, rank=64, learning_rate=None)
        self.assertEqual((c.epochs, c.rank, c.alpha, c.learning_rate), (7, 64, 128, self.base.learning_rate))

    def test_an_explicit_alpha_wins(self):
        self.assertEqual(with_overrides(self.base, rank=64, alpha=16).alpha, 16)

    def test_a_false_flag_is_not_ignored_but_none_is(self):
        self.assertTrue(with_overrides(self.base, load_in_4bit=True).load_in_4bit)
        self.assertFalse(with_overrides(self.base, load_in_4bit=None).load_in_4bit)


class Problems(unittest.TestCase):
    ok = TrainConfig(base_model="Qwen/Qwen2.5-1.5B-Instruct", name="support-bot-v1", out_dir="o")

    def test_a_good_config_has_none(self):
        self.assertEqual(problems_of(self.ok), [])

    def test_each_bad_setting_is_named(self):
        bad = {"base_model": "no-owner", "name": "has space", "epochs": 0, "learning_rate": 0.5, "rank": 300, "alpha": 0, "dropout": 0.9, "batch_size": 0, "max_seq_len": 64}
        for field, value in bad.items():
            from dataclasses import replace
            self.assertEqual(len(problems_of(replace(self.ok, **{field: value}))), 1, field)

    def test_the_adapter_name_is_safe_for_vllm_and_paths(self):
        for good in ("bot-v1", "A1", "support.bot_v2"):
            self.assertTrue(ADAPTER_NAME.match(good), good)
        for bad in ("", "-lead", "a=b", "a/b", "a b", "a:b", "a@b", "x" * 101):
            self.assertFalse(ADAPTER_NAME.match(bad), bad)


class Estimates(unittest.TestCase):
    def test_steps(self):
        c = TrainConfig(base_model="a/b", name="x", out_dir="o", epochs=3, batch_size=4, grad_accum=4)
        self.assertEqual(steps_estimate(100, c), 7 * 3)   # ceil(100 / 16) = 7 per epoch
        self.assertEqual(steps_estimate(16, c), 3)

    def test_the_size_in_the_name(self):
        self.assertEqual(params_billions("Qwen/Qwen2.5-7B-Instruct"), 7)
        self.assertEqual(params_billions("HuggingFaceTB/SmolLM2-360M-Instruct"), 0.36)
        self.assertEqual(params_billions("meta-llama/Llama-3.2-1.5B"), 1.5)
        self.assertIsNone(params_billions("owner/mystery-model"))
        self.assertIsNone(params_billions("owner/model-v2"))   # "v2" is a version, not a size

    def test_the_memory_hint_is_honest_and_suggests_4bit_for_big_models(self):
        big = TrainConfig(base_model="a/Model-13B", name="x", out_dir="o")
        self.assertIn("--load-in-4bit", gpu_memory_hint(big))
        self.assertNotIn("--load-in-4bit", gpu_memory_hint(TrainConfig(base_model="a/Model-13B", name="x", out_dir="o", load_in_4bit=True)))
        self.assertIn("estimate", gpu_memory_hint(big))
        self.assertIn("no memory estimate", gpu_memory_hint(TrainConfig(base_model="a/mystery", name="x", out_dir="o")))


if __name__ == "__main__":
    unittest.main()
