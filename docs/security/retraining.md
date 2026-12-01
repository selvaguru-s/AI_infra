# Retraining the detectors from review labels

G19 delivers the **pipeline around** retraining, not a trained model. The tools are in `guard/retrain/` (see its README for the commands): export one organization's review labels
as labelled examples, measure a detector on them, and decide with a fixed gate whether a retrained model may replace the current one. `make retrain-test` runs the tests (no network,
no model, standard library only).

## Why there is no training yet

- **No labels exist.** Review labels (G16) are written by owners on the Review findings page. Until there are a few hundred per guardrail, with at least 50 of each class held out,
  any model trained on them would be measured on noise.
- **Labels carry no text** on purpose (a decision of G16: a second place with customers' text would be a second place to protect). The export reads the text back from the request log,
  so it only works for organizations that store prompts and only while retention keeps them. The export says how many examples it had to skip and why.
- **The detectors are shared.** Training a shared model on one organization's text needs that organization's agreement in the data-use terms. Calibrating that organization's own
  thresholds from its own labels does not (the `evaluate` step with `--current` only).
- **Training needs downloads** (PyTorch, Transformers: several GB) that need the owner's approval, and a CPU fine-tune is realistic only for the 22M-parameter toxicity model.

## What it protects

- A candidate model is judged on examples it was not trained on (a hash of the request id decides, about one in five held out).
- The decision rule is written down and tested: at least 50 held-out examples per class; F1 at least 0.02 better; precision at most 0.01 worse; each model at the threshold that is best on the
  train part. Anything else is `keep_current` or `not_enough_data`.
- The suggested threshold is never below 0.5 (a "flag everything" threshold can score best on a set with many positives) or above 0.99, and is a suggestion: nothing applies it.
- The exported file is written readable by its owner only, holds masked text (best effort, names and addresses are not masked), and the tools print counts, never text.

## How a first real run would go

1. An owner reviews findings for a while (Review findings page), including reporting misses.
2. `export.py --org ...` for that organization; read the counts and skip reasons.
3. `evaluate.py --current ...`: how the current model does on their labels, and a suggested threshold to review (and set on the Security page if they agree).
4. Only with the owner's agreement on data use and the download: fine-tune a candidate, serve it from a second sidecar, run `evaluate.py --candidate ...`, and replace the model only on `candidate_ok`.
