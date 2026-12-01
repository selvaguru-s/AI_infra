# Retraining the security detectors from review labels (Phase 4, G19)

This folder holds the **tools around** retraining. It trains nothing and downloads nothing. Python standard library only: `make retrain-test`.

```
review labels (G16, Postgres)  ──export.py──►  examples.jsonl  ──evaluate.py──►  report.md
request log (ClickHouse)  ─────────┘ (the text)                  ▲
tests/security/*.jsonl (hand-written sets) ───────────────────────┘
current model (sidecar)  /  candidate model (a second sidecar)
```

| Step | Command | What it does |
|---|---|---|
| 1. Export | `python3 -m retrain.export --org <org uuid> --out /safe/place/examples.jsonl` | Reads one organization's labels for `injection` and `harm`, reads each request's text back from the request log (only where the body is still stored), masks it, cuts it to one chunk and writes JSONL (mode 600). Prints counts and why examples were skipped, never text. |
| 2. Measure | `python3 -m retrain.evaluate --guardrail injection --data examples.jsonl --benchmark ../tests/security/injection_en.jsonl --current http://127.0.0.1:8095` | Asks the sidecar for a score for every example and reports precision, recall and F1 at the gateway's default threshold, plus a **suggested threshold** (best F1 on the train part, never below 0.5 or above 0.99) checked on the held-out part. |
| 3. Compare (later) | the same with `--candidate http://127.0.0.1:8096` | A retrained model served by a second sidecar. The **gate** says `candidate_ok`, `keep_current` or `not_enough_data` (exit code 0, 2, 2). |

## Rules the tools keep

- **About one example in five is held out**, chosen by a hash of the request id, so the same request is always on the same side. Thresholds are chosen on the train part and reported on the held-out part. A retrained model must never be trained on the held-out part.
- **The gate**: at least 50 held-out examples of each class; the candidate's F1 must beat the current one by at least 0.02 and its precision must not drop by more than 0.01. Both models use the threshold that is best on the train part.
- **Labels become targets**: confirmed and false negative (a miss) mean "it is a real finding" (1); a false alarm means "it is fine" (0). Second-opinion rows (G18) and guardrails without a model are skipped.
- **Masking is best effort** (emails, keys, card numbers that pass the Luhn check, phone numbers, IP addresses). Names and street addresses are not masked. Read `export.py`'s header before sharing a file.

## What is NOT here, and what it needs before it exists

There is no fine-tuning code. It needs, from the owner:

1. **Real labels.** At the time of writing there are none. A first useful run needs a few hundred per guardrail, with at least 50 of each class in the held-out part.
2. **Text.** Labels hold none (G16). Only organizations that store prompts have text to read back, and only while retention keeps it.
3. **Agreement about whose data trains what.** The detectors are shared by every organization. Using ONE organization's text to train them needs that organization's agreement in the data-use terms. Measuring and calibrating that organization's own thresholds (step 2) does not.
4. **Approval to download** PyTorch and Transformers (several GB) and to run a CPU fine-tune of the small toxicity model (22M parameters). The injection model (184M) is heavy for a CPU; a GPU run follows the Phase 5 plan.
5. A retrained model has to pass the gate in step 3 before it replaces anything, and goes in through `guard/fetch_model.py` and the sidecar's model directory like the current ones.
