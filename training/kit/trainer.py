"""The real training run: a LoRA adapter with TRL's SFTTrainer + PEFT. Imported ONLY for a real run, so nothing else in the kit needs these libraries.

UNVERIFIED until the first real GPU run (F19): this machine has no GPU and the libraries were not installed here, so it is checked by reading only. The data
conversion, the settings and the commands around it are tested (training/tests). Library names and options move between TRL versions: requirements.txt pins a
minimum, and the README says what to do if a version complains.
"""
from __future__ import annotations

import json
import os
import time

from .config import TrainConfig
from .data import to_prompt_completion
from .plan import serve_script, adapter_path


def run_training(cfg: TrainConfig, train_examples: list[list[dict]], held_examples: list[list[dict]] | None) -> dict:
    import torch
    import transformers
    import trl
    from datasets import Dataset
    from peft import LoraConfig
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from trl import SFTConfig, SFTTrainer

    started = time.time()
    os.makedirs(cfg.out_dir, exist_ok=True)
    tok = AutoTokenizer.from_pretrained(cfg.base_model)
    if not getattr(tok, "chat_template", None):
        raise SystemExit(f"{cfg.base_model} has no chat template, so its chat format is unknown. Use an instruct/chat version of the model.")
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token

    kwargs: dict = {"torch_dtype": torch.bfloat16 if torch.cuda.is_available() and torch.cuda.is_bf16_supported() else torch.float16}
    if cfg.load_in_4bit:
        from transformers import BitsAndBytesConfig
        kwargs["quantization_config"] = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=kwargs["torch_dtype"])
    model = AutoModelForCausalLM.from_pretrained(cfg.base_model, **kwargs)

    train_ds = Dataset.from_list([to_prompt_completion(m) for m in train_examples])
    held_ds = Dataset.from_list([to_prompt_completion(m) for m in held_examples]) if held_examples else None
    lora = LoraConfig(r=cfg.rank, lora_alpha=cfg.alpha, lora_dropout=cfg.dropout, target_modules="all-linear", task_type="CAUSAL_LM")
    sft = SFTConfig(
        output_dir=os.path.join(cfg.out_dir, "checkpoints"), num_train_epochs=cfg.epochs, learning_rate=cfg.learning_rate, lr_scheduler_type="cosine", warmup_ratio=cfg.warmup_ratio,
        per_device_train_batch_size=cfg.batch_size, gradient_accumulation_steps=cfg.grad_accum, logging_steps=10, seed=cfg.seed, save_strategy="no", report_to="none",
        eval_strategy="epoch" if held_ds is not None else "no", per_device_eval_batch_size=cfg.batch_size, bf16=kwargs["torch_dtype"] == torch.bfloat16,
        fp16=kwargs["torch_dtype"] == torch.float16, gradient_checkpointing=True,
        **({"max_length": cfg.max_seq_len} if "max_length" in SFTConfig.__dataclass_fields__ else {"max_seq_length": cfg.max_seq_len}),  # the option was renamed between TRL versions
    )
    trainer = SFTTrainer(model=model, args=sft, train_dataset=train_ds, eval_dataset=held_ds, processing_class=tok, peft_config=lora)
    trainer.train()
    path = adapter_path(cfg)
    trainer.save_model(path)  # the adapter only (adapter_config.json + adapter_model.safetensors): vLLM loads it on top of the base model

    log = trainer.state.log_history
    report = {
        "base_model": cfg.base_model, "adapter_name": cfg.name, "adapter_path": path, "config": cfg.__dict__, "train_examples": len(train_examples),
        "held_out_examples": len(held_examples or []), "seconds": round(time.time() - started),
        "final_train_loss": next((e["train_loss"] for e in reversed(log) if "train_loss" in e), None),
        "eval_loss_by_epoch": [e["eval_loss"] for e in log if "eval_loss" in e],
        "versions": {"torch": torch.__version__, "transformers": transformers.__version__, "trl": trl.__version__},
    }
    with open(os.path.join(cfg.out_dir, "training_report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    serve = os.path.join(cfg.out_dir, "serve.sh")
    with open(serve, "w", encoding="utf-8") as fh:
        fh.write(serve_script(cfg))
    os.chmod(serve, 0o755)
    return report
