"""Reading and checking the training files the operator downloads from the request page (F10a).

One example per line, the OpenAI chat fine-tuning format: {"messages": [{"role": "system"|"user"|"assistant", "content": "..."}, ...]}.
After an optional system message the roles alternate user, assistant, ... and the LAST message is the assistant's answer to learn.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field

ROLES = ("system", "user", "assistant")
MAX_PROBLEMS = 20  # a bad file lists the first problems, not thousands of lines


@dataclass
class Problem:
    line: int
    text: str

    def __str__(self) -> str:
        return f"line {self.line}: {self.text}"


@dataclass
class Stats:
    examples: int = 0
    tokens_total: int = 0
    tokens_p50: int = 0
    tokens_p95: int = 0
    tokens_max: int = 0
    duplicates: int = 0
    with_system: int = 0
    multi_turn: int = 0


@dataclass
class Loaded:
    examples: list[list[dict]] = field(default_factory=list)  # each: the messages of one example
    problems: list[Problem] = field(default_factory=list)
    skipped_blank: int = 0
    more_problems: int = 0  # problems found after MAX_PROBLEMS (counted, not listed)

    @property
    def ok(self) -> bool:
        return not self.problems and bool(self.examples)


def estimate_tokens(messages: list[dict]) -> int:
    """A rough count without a tokenizer: about 4 characters per token plus a few tokens of chat framing per message. Good enough to size a run."""
    return sum(math.ceil(len(m["content"]) / 4) + 4 for m in messages) + 2


def check_messages(obj: object) -> str | None:
    """None when this decoded line is a usable example, else the problem in plain words."""
    if not isinstance(obj, dict) or "messages" not in obj:
        return 'each line must be a JSON object with a "messages" list'
    msgs = obj["messages"]
    if not isinstance(msgs, list) or len(msgs) < 2:
        return '"messages" must be a list with at least a question and an answer'
    for i, m in enumerate(msgs, 1):
        if not isinstance(m, dict) or m.get("role") not in ROLES:
            return f"message {i} needs a role of system, user or assistant"
        if not isinstance(m.get("content"), str) or not m["content"].strip():
            return f"message {i} ({m['role']}) has no text"
    body = msgs[1:] if msgs[0]["role"] == "system" else msgs
    if any(m["role"] == "system" for m in body):
        return "a system message can only come first"
    if len(body) < 2:
        return "there is no question and answer after the system message"
    for i, m in enumerate(body):
        want = "user" if i % 2 == 0 else "assistant"
        if m["role"] != want:
            return f"after the system message the roles must alternate user, assistant (found {m['role']} where {want} belongs)"
    if body[-1]["role"] != "assistant":
        return "the last message must be the assistant's answer"
    return None


def load_jsonl(path: str) -> Loaded:
    out = Loaded()
    try:
        fh = open(path, encoding="utf-8")
    except OSError as e:
        out.problems.append(Problem(0, f"cannot read {path}: {e.strerror or e}"))
        return out
    with fh:
        for n, raw in enumerate(fh, 1):
            if not raw.strip():
                out.skipped_blank += 1
                continue
            try:
                obj = json.loads(raw)
                problem = check_messages(obj)
            except json.JSONDecodeError as e:
                problem = f"not valid JSON ({e.msg})"
            if problem:
                if len(out.problems) < MAX_PROBLEMS:
                    out.problems.append(Problem(n, problem))
                else:
                    out.more_problems += 1
                continue
            out.examples.append(obj["messages"])
    if not out.examples and not out.problems:
        out.problems.append(Problem(0, "the file has no examples"))
    return out


def _percentile(sorted_vals: list[int], p: float) -> int:
    """Nearest-rank percentile (the ceil(p x n)-th smallest), like the eval report's latency percentiles."""
    if not sorted_vals:
        return 0
    return sorted_vals[max(0, math.ceil(p * len(sorted_vals)) - 1)]


def stats_of(examples: list[list[dict]]) -> Stats:
    sizes = sorted(estimate_tokens(m) for m in examples)
    seen: set[str] = set()
    dup = 0
    for m in examples:
        key = json.dumps(m, sort_keys=True, ensure_ascii=False)
        if key in seen:
            dup += 1
        seen.add(key)
    return Stats(
        examples=len(examples), tokens_total=sum(sizes), tokens_p50=_percentile(sizes, 0.5), tokens_p95=_percentile(sizes, 0.95), tokens_max=sizes[-1] if sizes else 0,
        duplicates=dup, with_system=sum(1 for m in examples if m[0]["role"] == "system"),
        multi_turn=sum(1 for m in examples if sum(1 for x in m if x["role"] == "assistant") > 1),
    )


def to_prompt_completion(messages: list[dict]) -> dict:
    """The row TRL trains on: everything up to the last answer is the prompt, the last answer is the completion (the loss is on the completion only)."""
    return {"prompt": [dict(role=m["role"], content=m["content"]) for m in messages[:-1]], "completion": [dict(role="assistant", content=messages[-1]["content"])]}
