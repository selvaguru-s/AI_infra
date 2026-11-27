#!/usr/bin/env python3
"""Train a LoRA adapter for a customer's own model and print how to serve it. See README.md.

  python3 train_lora.py --train train.jsonl --held-out held-out.jsonl --base-model Qwen/Qwen2.5-1.5B-Instruct --name support-bot-v1 --dry-run
  python3 train_lora.py --train train.jsonl --held-out held-out.jsonl --base-model Qwen/Qwen2.5-1.5B-Instruct --name support-bot-v1

Exit codes: 0 fine, 2 a file or a setting is wrong (nothing was downloaded or trained).
"""
from __future__ import annotations

import argparse
import os
import sys

from kit.config import defaults_for, problems_of, with_overrides
from kit.data import load_jsonl, stats_of
from kit.plan import render_plan


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Train a LoRA adapter from the two files you downloaded on the request page.")
    p.add_argument("--train", required=True, help="the training file (JSONL)")
    p.add_argument("--held-out", help="the held-out file (JSONL): used to report the loss on examples the model has not seen")
    p.add_argument("--base-model", required=True, help="the Hugging Face name on the request page, like Qwen/Qwen2.5-1.5B-Instruct")
    p.add_argument("--name", required=True, help="the adapter name: what vLLM serves it as and what you type in the Deliver dialog, like support-bot-v1")
    p.add_argument("--out", help="output folder (default ./out/<name>)")
    p.add_argument("--dry-run", action="store_true", help="check the files and print the plan; download and train nothing")
    for flag, typ, help_ in (("--epochs", int, "passes over the data"), ("--learning-rate", float, "default 0.0002"), ("--rank", int, "LoRA rank (alpha follows: 2 x rank)"),
                             ("--alpha", int, "LoRA alpha"), ("--dropout", float, "LoRA dropout"), ("--batch-size", int, "per-step batch"),
                             ("--grad-accum", int, "steps to accumulate"), ("--max-seq-len", int, "longest example in tokens"), ("--seed", int, "random seed")):
        p.add_argument(flag, type=typ, help=help_)
    p.add_argument("--load-in-4bit", action="store_true", default=None, help="load the base model in 4-bit (QLoRA): fits a bigger model on a smaller GPU")
    return p


def main(argv: list[str] | None = None) -> int:
    a = parser().parse_args(argv)
    train = load_jsonl(a.train)
    held = load_jsonl(a.held_out) if a.held_out else None
    bad = False
    for label, loaded in (("training file", train), ("held-out file", held)):
        if loaded is None:
            continue
        for p in loaded.problems:
            print(f"{label} {p}", file=sys.stderr)
            bad = True
        if loaded.more_problems:
            print(f"{label}: and {loaded.more_problems} more problems", file=sys.stderr)
    if bad:
        print("\nNothing was downloaded or trained. Fix the file and run again.", file=sys.stderr)
        return 2
    ts = stats_of(train.examples)
    hs = stats_of(held.examples) if held else None
    out = a.out or os.path.join("out", a.name)
    cfg = with_overrides(defaults_for(a.base_model, a.name, out, ts), epochs=a.epochs, learning_rate=a.learning_rate, rank=a.rank, alpha=a.alpha, dropout=a.dropout,
                         batch_size=a.batch_size, grad_accum=a.grad_accum, max_seq_len=a.max_seq_len, load_in_4bit=a.load_in_4bit, seed=a.seed)
    issues = problems_of(cfg)
    if issues:
        for i in issues:
            print(f"setting: {i}", file=sys.stderr)
        return 2
    print(render_plan(cfg, ts, hs, a.train, a.held_out))
    if a.dry_run:
        return 0
    from kit.trainer import run_training  # the heavy libraries load here and only here
    report = run_training(cfg, train.examples, held.examples if held else None)
    print(f"\nDone in {report['seconds']} s. Final training loss {report['final_train_loss']}. Eval loss by epoch: {report['eval_loss_by_epoch']}")
    print(f"Adapter: {report['adapter_path']}\nServe it with: bash {os.path.join(cfg.out_dir, 'serve.sh')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
