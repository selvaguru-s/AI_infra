"""What a run will do, and the commands to serve the result."""
from __future__ import annotations

import shlex

from .config import VLLM_RANKS, TrainConfig, gpu_memory_hint, steps_estimate
from .data import Stats


def vllm_rank(rank: int) -> int:
    """The smallest rank vLLM's --max-lora-rank takes that is at least the adapter's."""
    return next(r for r in VLLM_RANKS if r >= rank)


def adapter_path(cfg: TrainConfig) -> str:
    return f"{cfg.out_dir.rstrip('/')}/adapter"


def vllm_command(cfg: TrainConfig, port: int = 8000) -> str:
    """The command that serves the base model with the adapter under the adapter's name (the name the operator types in the Deliver dialog)."""
    return (f"vllm serve {shlex.quote(cfg.base_model)} --enable-lora --lora-modules {shlex.quote(cfg.name)}={shlex.quote(adapter_path(cfg))} "
            f"--max-lora-rank {vllm_rank(cfg.rank)} --api-key \"$VLLM_API_KEY\" --port {port}")


def serve_script(cfg: TrainConfig, port: int = 8000) -> str:
    return ("#!/usr/bin/env bash\n"
            f"# Serves {cfg.base_model} with the adapter '{cfg.name}'. Set VLLM_API_KEY to the key you give the gateway (SELFHOST_<NAME>_API_KEY).\n"
            "set -euo pipefail\n"
            ": \"${VLLM_API_KEY:?set VLLM_API_KEY first}\"\n"
            f"{vllm_command(cfg, port)}\n")


def _tokens(label: str, s: Stats) -> str:
    return f"{label}: {s.examples:,} examples, about {s.tokens_total:,} tokens (typical {s.tokens_p50:,}, longest 5% from {s.tokens_p95:,}, longest {s.tokens_max:,})"


def warnings_for(cfg: TrainConfig, train: Stats, held: Stats | None) -> list[str]:
    out: list[str] = []
    if train.examples < 50:
        out.append(f"only {train.examples} training examples: a LoRA adapter can learn a style from this, but not much more")
    if train.duplicates:
        out.append(f"{train.duplicates} training examples appear more than once")
    if train.tokens_max > cfg.max_seq_len:
        out.append(f"the longest example (about {train.tokens_max:,} tokens) is longer than the sequence length ({cfg.max_seq_len:,}) and will be cut; raise --max-seq-len if that matters")
    if held is None:
        out.append("no held-out file: the run cannot report how well it does on examples it has not seen (the gateway's quality check will)")
    return out


def render_plan(cfg: TrainConfig, train: Stats, held: Stats | None, train_path: str, held_path: str | None) -> str:
    lines = ["TRAINING PLAN (dry run: nothing is downloaded or trained)", "",
             f"Base model      {cfg.base_model}" + ("  (4-bit)" if cfg.load_in_4bit else ""),
             f"Adapter name    {cfg.name}   <- type this in the Deliver dialog",
             f"Output folder   {cfg.out_dir}", "",
             _tokens(f"Training file  {train_path}", train)]
    if held is not None:
        lines.append(_tokens(f"Held-out file  {held_path}", held))
    lines += ["",
              f"Settings        {cfg.epochs} epochs, learning rate {cfg.learning_rate:g}, LoRA rank {cfg.rank} (alpha {cfg.alpha}, dropout {cfg.dropout:g}), "
              f"batch {cfg.batch_size} x {cfg.grad_accum} accumulation, sequence length {cfg.max_seq_len:,}",
              f"Steps           about {steps_estimate(train.examples, cfg):,} optimizer steps",
              f"GPU             {gpu_memory_hint(cfg)}", ""]
    warns = warnings_for(cfg, train, held)
    if warns:
        lines += ["Things to know:"] + [f"  - {w}" for w in warns] + [""]
    lines += ["When training is done it writes the adapter to " + adapter_path(cfg) + ", a training_report.json and a serve.sh. To serve it:", "",
              "  " + vllm_command(cfg), "",
              "Then give the gateway the server (Catalog > Add provider > Self-hosted, id selfhost-<name>; environment SELFHOST_<NAME>_BASE_URL=http://<host>:8000",
              "and SELFHOST_<NAME>_API_KEY=<the VLLM_API_KEY>) and press Deliver on the request, using the adapter name above."]
    return "\n".join(lines)
