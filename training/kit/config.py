"""The training settings: defaults chosen from the size of the dataset, overrides from the command line, and the checks."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field, replace

from .data import Stats

# the name vLLM serves the adapter under, and the name typed in the operator's Deliver dialog; also a folder name. Narrower than the gateway's rule on purpose:
# vLLM's --lora-modules splits on "=" and the name becomes a path, so no ":" "/" "@" "+".
ADAPTER_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
HF_REPO = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")
# the LoRA ranks vLLM accepts for --max-lora-rank
VLLM_RANKS = (8, 16, 32, 64, 128, 256)


@dataclass(frozen=True)
class TrainConfig:
    base_model: str
    name: str
    out_dir: str
    epochs: int = 3
    learning_rate: float = 2e-4
    rank: int = 16
    alpha: int = 32
    dropout: float = 0.05
    batch_size: int = 4
    grad_accum: int = 4
    max_seq_len: int = 2048
    load_in_4bit: bool = False
    seed: int = 42
    warmup_ratio: float = 0.05


def round_up(n: int, to: int) -> int:
    return int(math.ceil(n / to) * to)


def defaults_for(base_model: str, name: str, out_dir: str, train: Stats) -> TrainConfig:
    """Small datasets get more passes and a smaller adapter; big ones fewer passes and a bigger adapter. The sequence length covers the 95th-percentile example."""
    n = train.examples
    epochs = 4 if n < 100 else 3 if n < 1000 else 2 if n < 5000 else 1
    rank = 16 if n < 1000 else 32
    seq = min(8192, max(512, round_up(int(train.tokens_p95 * 1.1), 256)))
    return TrainConfig(base_model=base_model, name=name, out_dir=out_dir, epochs=epochs, rank=rank, alpha=2 * rank, max_seq_len=seq)


def with_overrides(cfg: TrainConfig, **given: object) -> TrainConfig:
    """Applies the options the person typed (None = not given). The alpha follows the rank unless it was given too."""
    over = {k: v for k, v in given.items() if v is not None}
    if "rank" in over and "alpha" not in over:
        over["alpha"] = 2 * int(over["rank"])  # type: ignore[arg-type]
    return replace(cfg, **over)  # type: ignore[arg-type]


def problems_of(cfg: TrainConfig) -> list[str]:
    """Everything wrong with the settings, in plain words (empty = fine)."""
    out: list[str] = []
    if not HF_REPO.match(cfg.base_model):
        out.append("the base model is the Hugging Face name shown on the request page, like owner/model-name")
    if not ADAPTER_NAME.match(cfg.name):
        out.append("the adapter name uses letters, digits, . _ and - only (up to 100 characters, starting with a letter or digit); it is what you type in the Deliver dialog")
    if not 1 <= cfg.epochs <= 20:
        out.append("epochs: from 1 to 20")
    if not 1e-6 <= cfg.learning_rate <= 1e-2:
        out.append("learning rate: between 0.000001 and 0.01 (LoRA usually uses about 0.0002)")
    if not 1 <= cfg.rank <= VLLM_RANKS[-1]:
        out.append(f"rank: from 1 to {VLLM_RANKS[-1]} (vLLM cannot serve a bigger adapter)")
    if not 1 <= cfg.alpha <= 512:
        out.append("alpha: from 1 to 512")
    if not 0 <= cfg.dropout <= 0.5:
        out.append("dropout: from 0 to 0.5")
    if cfg.batch_size < 1 or cfg.grad_accum < 1:
        out.append("batch size and gradient accumulation must be at least 1")
    if not 128 <= cfg.max_seq_len <= 32768:
        out.append("max sequence length: from 128 to 32768 tokens")
    return out


def steps_estimate(n_examples: int, cfg: TrainConfig) -> int:
    return math.ceil(n_examples / (cfg.batch_size * cfg.grad_accum)) * cfg.epochs


def params_billions(base_model: str) -> float | None:
    """The model size from its name when it says one ("Qwen2.5-7B-Instruct" -> 7, "SmolLM2-360M" -> 0.36); None when the name does not say."""
    m = re.search(r"(?<![0-9.])(\d+(?:\.\d+)?)\s*([BbMm])(?![a-zA-Z])", base_model.split("/")[-1])
    if not m:
        return None
    v = float(m.group(1))
    return v if m.group(2) in "Bb" else v / 1000


def gpu_memory_hint(cfg: TrainConfig) -> str:
    """A rough memory need, honestly labelled. Weights (2 bytes per parameter, or about half a byte in 4-bit) + a third for activations, the adapter and optimizer."""
    b = params_billions(cfg.base_model)
    if b is None:
        return "The model size is not in its name, so no memory estimate: check the model card."
    gb = b * (0.55 if cfg.load_in_4bit else 2.0) * 1.35 + 1.5
    mode = "4-bit" if cfg.load_in_4bit else "16-bit"
    tip = "" if cfg.load_in_4bit or gb < 20 else " If it does not fit, add --load-in-4bit."
    return f"Roughly {gb:.0f} GB of GPU memory in {mode} mode (an estimate: long examples need more).{tip}"
