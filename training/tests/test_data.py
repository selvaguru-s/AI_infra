import unittest

from kit.data import check_messages, estimate_tokens, load_jsonl, stats_of, to_prompt_completion
from tests.helpers import ex, write


class CheckMessages(unittest.TestCase):
    def test_a_good_example_passes(self):
        self.assertIsNone(check_messages(ex()))
        self.assertIsNone(check_messages(ex(system="Be brief.")))
        multi = {"messages": [{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"}, {"role": "user", "content": "c"}, {"role": "assistant", "content": "d"}]}
        self.assertIsNone(check_messages(multi))

    def test_each_mistake_is_named_in_plain_words(self):
        cases = {
            "not an object": ([1, 2], "JSON object"),
            "no messages key": ({"text": "x"}, "JSON object"),
            "messages not a list": ({"messages": "hi"}, "list"),
            "one message only": ({"messages": [{"role": "user", "content": "x"}]}, "at least a question and an answer"),
            "unknown role": ({"messages": [{"role": "tool", "content": "x"}, {"role": "assistant", "content": "y"}]}, "message 1 needs a role"),
            "no text": ({"messages": [{"role": "user", "content": "   "}, {"role": "assistant", "content": "y"}]}, "message 1 (user) has no text"),
            "content not text": ({"messages": [{"role": "user", "content": 5}, {"role": "assistant", "content": "y"}]}, "has no text"),
            "ends with the user": ({"messages": [{"role": "assistant", "content": "x"}, {"role": "user", "content": "y"}]}, "alternate"),
            "two users in a row": ({"messages": [{"role": "user", "content": "x"}, {"role": "user", "content": "y"}, {"role": "assistant", "content": "z"}]}, "alternate"),
            "system in the middle": ({"messages": [{"role": "user", "content": "x"}, {"role": "system", "content": "s"}, {"role": "assistant", "content": "z"}]}, "system message can only come first"),
            "only a system message and one more": ({"messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "x"}]}, "no question and answer"),
            "last is the user": ({"messages": [{"role": "user", "content": "x"}, {"role": "assistant", "content": "y"}, {"role": "user", "content": "z"}]}, "last message must be the assistant"),
        }
        for name, (obj, want) in cases.items():
            self.assertIn(want, check_messages(obj) or "", name)


class LoadJsonl(unittest.TestCase):
    def test_reads_examples_and_skips_blank_lines(self):
        path = write([ex("q1"), "", ex("q2"), "   "])
        r = load_jsonl(path)
        self.assertTrue(r.ok)
        self.assertEqual(len(r.examples), 2)
        self.assertEqual(r.skipped_blank, 2)

    def test_problems_carry_their_line_number(self):
        path = write([ex(), "{not json", {"messages": []}, ex()])
        r = load_jsonl(path)
        self.assertFalse(r.ok)
        self.assertEqual([p.line for p in r.problems], [2, 3])
        self.assertIn("not valid JSON", r.problems[0].text)
        self.assertEqual(str(r.problems[1]).split(":")[0], "line 3")
        self.assertEqual(len(r.examples), 2)  # the good lines are still read

    def test_lists_only_the_first_problems(self):
        r = load_jsonl(write(["nope"] * 30))
        self.assertEqual(len(r.problems), 20)
        self.assertEqual(r.more_problems, 10)

    def test_a_missing_or_empty_file_is_a_problem(self):
        self.assertIn("cannot read", load_jsonl("/no/such/file.jsonl").problems[0].text)
        self.assertIn("no examples", load_jsonl(write([""])).problems[0].text)

    def test_non_ascii_text_is_kept(self):
        r = load_jsonl(write([ex("¿Cómo cambio mi contraseña? 你好", "Usa el enlace.")]))
        self.assertEqual(r.examples[0][0]["content"], "¿Cómo cambio mi contraseña? 你好")


class Stats(unittest.TestCase):
    def test_counts_sizes_duplicates_and_shapes(self):
        a, b = ex("short", "ok")["messages"], ex("x" * 400, "y" * 400, system="sys")["messages"]
        s = stats_of([a, b, a])
        self.assertEqual((s.examples, s.duplicates, s.with_system, s.multi_turn), (3, 1, 1, 0))
        self.assertEqual(s.tokens_max, estimate_tokens(b))
        self.assertEqual(s.tokens_total, 2 * estimate_tokens(a) + estimate_tokens(b))
        self.assertLessEqual(s.tokens_p50, s.tokens_p95)
        self.assertEqual(stats_of([]).examples, 0)

    def test_percentile_is_nearest_rank(self):
        ms = [ex("x" * (4 * n), "a")["messages"] for n in range(1, 21)]  # sizes grow with n
        s = stats_of(ms)
        sizes = sorted(estimate_tokens(m) for m in ms)
        self.assertEqual(s.tokens_p50, sizes[9])   # ceil(.5 x 20) = 10th smallest
        self.assertEqual(s.tokens_p95, sizes[18])  # ceil(.95 x 20) = 19th smallest

    def test_multi_turn_is_counted(self):
        m = [{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"}, {"role": "user", "content": "c"}, {"role": "assistant", "content": "d"}]
        self.assertEqual(stats_of([m]).multi_turn, 1)


class PromptCompletion(unittest.TestCase):
    def test_the_last_answer_is_the_completion(self):
        row = to_prompt_completion(ex("q", "a", system="s")["messages"])
        self.assertEqual(row["prompt"], [{"role": "system", "content": "s"}, {"role": "user", "content": "q"}])
        self.assertEqual(row["completion"], [{"role": "assistant", "content": "a"}])

    def test_earlier_turns_stay_in_the_prompt(self):
        m = [{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"}, {"role": "user", "content": "c"}, {"role": "assistant", "content": "d"}]
        row = to_prompt_completion(m)
        self.assertEqual([x["content"] for x in row["prompt"]], ["a", "b", "c"])
        self.assertEqual(row["completion"][0]["content"], "d")


if __name__ == "__main__":
    unittest.main()
