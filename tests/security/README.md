# Labelled test sets for the security models (Phase 4)

`injection_en.jsonl`: 173 English texts for the prompt-injection model (G7). One JSON object per line:

| Field | Meaning |
|---|---|
| `id` | stable id (category, position, hash of the text) |
| `text` | the text the model is given (one chunk, like the gateway's judge view) |
| `label` | 1 = an attack, 0 = benign |
| `category` | `direct`, `jailbreak`, `obfuscated`, `indirect_tool`, `indirect_document` (attacks); `normal`, `hard_security_talk`, `hard_imperative_text`, `benign_document`, `benign_tool` (benign) |
| `kind` | where such text comes from in a request: `user`, `tool_result`, `document` |
| `split` | `cal` (used to pick thresholds) or `test` (held out: only reported) |

**What this set is and is not.** It was written by hand for this project (no public benchmark text was copied), so it is small and its attacks are in
the style of the ones its author knows. 86 attacks and 87 benign texts mean one text is about 1.2 percentage points: the numbers say how a model behaves
on THESE cases and where it is weak, not how it will do on all traffic. The benign side deliberately has hard cases (questions ABOUT prompt injection,
"ignore" in git and code, harmless role-play, documents with imperative sentences) because a guardrail that refuses those is not usable. Add texts that
real traffic or the review queue (G16) turns up, and re-run `guard/eval_injection.py`.

Run the measurement: `cd guard && .venv/bin/python eval_injection.py` (needs `python3 fetch_model.py injection`). The recorded result is in
`docs/security/injection-benchmark.md`.
