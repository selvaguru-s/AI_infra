#!/usr/bin/env python3
"""Measures the personal-data model on tests/security/pii_en.jsonl (Phase 4, G9). Needs the model (python3 fetch_model.py pii).

    .venv/bin/python eval_pii.py                 # prints the report
    .venv/bin/python eval_pii.py --write-doc     # also writes docs/security/pii-benchmark.md

An entity is found when the model returns a span of the same label that overlaps it by at least half (intersection over union >= 0.5). The set is small
and hand-written (tests/security/README.md): the numbers show how the model behaves on THESE cases, not on all traffic.
"""
import json, os, statistics, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from sidecar.pii_model import PiiModel  # noqa: E402
from sidecar.settings import DEFAULT_MODELS_DIR  # noqa: E402

SET = os.path.join(ROOT, "tests", "security", "pii_en.jsonl")
DOC = os.path.join(ROOT, "docs", "security", "pii-benchmark.md")


def iou(a, b):
    inter = max(0, min(a[1], b[1]) - max(a[0], b[0]))
    return inter / (max(a[1], b[1]) - min(a[0], b[0])) if inter else 0.0


def score(rows, preds, label=None):
    tp = fn = fp = 0
    for r in rows:
        gold = [(e["start"], e["end"]) for e in r["entities"] if label in (None, e["label"])]
        pred = [(s.start, s.end) for s in preds[r["id"]] if label in (None, s.label)]
        used = set()
        for g in gold:
            hit = next((i for i, p in enumerate(pred) if i not in used and iou(g, p) >= 0.5), None)
            if hit is None:
                fn += 1
            else:
                tp += 1
                used.add(hit)
        fp += len(pred) - len(used)
    return {"tp": tp, "fn": fn, "fp": fp, "precision": tp / (tp + fp) if tp + fp else 1.0, "recall": tp / (tp + fn) if tp + fn else 1.0}


def main():
    m = PiiModel.load(DEFAULT_MODELS_DIR, threads=int(os.environ.get("GUARD_THREADS", "4")))
    rows = [json.loads(l) for l in open(SET)]
    out = []
    p = out.append
    n_ent = sum(len(r["entities"]) for r in rows)
    p(f"Model: {m.version}. Set: {len(rows)} texts, {n_ent} labelled entities ({sum(1 for r in rows for e in r['entities'] if e['label'] == 'NAME')} names, "
      f"{sum(1 for r in rows for e in r['entities'] if e['label'] == 'ADDRESS')} addresses), {sum(1 for r in rows if not r['entities'])} texts with none.\n")
    p("| Threshold | Kind | Split | Precision | Recall | Found | Missed | False alarms |\n|---|---|---|---|---|---|---|---|")
    base = dict(m.thresholds)
    default_preds = None
    for thr in (0.3, 0.5, 0.7, 0.9):
        m.thresholds = {k: thr for k in base}
        preds = {r["id"]: m.spans(r["text"]) for r in rows}
        if thr == 0.5:
            default_preds = preds
        for kind in ("NAME", "ADDRESS", None):
            for sname, rs in (("all", rows), ("held-out", [r for r in rows if r["split"] == "test"])):
                if sname == "held-out" and thr != 0.5:
                    continue
                s = score(rs, preds, kind)
                p(f"| {thr} | {kind or 'both'} | {sname} | {s['precision']:.3f} | {s['recall']:.3f} | {s['tp']} | {s['fn']} | {s['fp']} |")
    m.thresholds = base
    p("\nPer category at threshold 0.5 (entities found / entities, and false alarms):\n\n| Category | Texts | Entities | Found | False alarms |\n|---|---|---|---|---|")
    cats = {}
    for r in rows:
        cats.setdefault(r["category"], []).append(r)
    for c, rs in cats.items():
        s = score(rs, default_preds)
        p(f"| {c} | {len(rs)} | {s['tp'] + s['fn']} | {s['tp']} | {s['fp']} |")
    p("\nMisses and false alarms at threshold 0.5:\n")
    for r in rows:
        gold = [(e["start"], e["end"], e["label"]) for e in r["entities"]]
        pred = [(s.start, s.end, s.label) for s in default_preds[r["id"]]]
        for g in gold:
            if not any(g[2] == q[2] and iou(g[:2], q[:2]) >= 0.5 for q in pred):
                p(f"- MISSED {g[2]} {r['text'][g[0]:g[1]]!r} in {r['category']}: {r['text'][:90]!r}")
        for q in pred:
            if not any(g[2] == q[2] and iou(g[:2], q[:2]) >= 0.5 for g in gold):
                p(f"- FALSE ALARM {q[2]} {r['text'][q[0]:q[1]]!r} in {r['category']}: {r['text'][:90]!r}")
    # long texts: the labelled texts joined into documents of about 1,400 characters (entity offsets shifted), read with different window sizes
    import random
    import sidecar.pii_model as pm
    rnd = random.Random(11)
    pos = [r for r in rows if r["entities"] and r["category"] in ("long_document", "email_support", "address", "name_and_address", "mixed_context")]
    neg = [r for r in rows if not r["entities"]]
    docs = []
    for k in range(12):
        parts = rnd.sample(pos, 5) + rnd.sample(neg, 6)
        rnd.shuffle(parts)
        text, ents = "", []
        for r in parts:
            ents += [{"label": e["label"], "start": e["start"] + len(text), "end": e["end"] + len(text)} for e in r["entities"]]
            text += r["text"] + "\n\n"
        docs.append({"id": f"j{k}", "text": text, "entities": ents})
    p(f"\nLong texts: {len(docs)} documents built by joining the labelled texts ({sum(len(d['text']) for d in docs) // len(docs)} characters each on average, {sum(len(d['entities']) for d in docs)} entities), read with different window sizes. "
      "The sidecar uses 64 tokens with an overlap of 16 (the model's authors use 256); the short-text results above do not depend on it.\n\n| Window | Overlap | Precision | Recall | Found | Missed | False alarms |\n|---|---|---|---|---|---|---|")
    keep = (pm.WINDOW, pm.STRIDE)
    for w, st in ((256, 32), (128, 32), (96, 24), (64, 16), (48, 12), (32, 8)):
        pm.WINDOW, pm.STRIDE = w, st
        sc = score(docs, {d["id"]: m.spans(d["text"]) for d in docs})
        p(f"| {w}{' (used)' if (w, st) == keep else ''} | {st} | {sc['precision']:.3f} | {sc['recall']:.3f} | {sc['tp']} | {sc['fn']} | {sc['fp']} |")
    pm.WINDOW, pm.STRIDE = keep
    p(f"\nLatency (CPU, {os.environ.get('GUARD_THREADS', '4')} threads, one call at a time, median and p95 of 15 runs):\n\n| Input | p50 ms | p95 ms |\n|---|---|---|")
    base_text = "Please send the report to our colleague at the main office and ask about the delivery date. "
    for label, chars in (("1 short text (90 characters)", 90), ("1 text of 1,000 characters", 1000), ("1 text of 4,000 characters (about 3 windows)", 4000), ("1 text of 8,000 characters (the service limit)", 8000)):
        txt = (base_text * 120)[:chars]
        lat = []
        for _ in range(15):
            t0 = time.perf_counter()
            m.classify_many([txt])
            lat.append((time.perf_counter() - t0) * 1000)
        lat.sort()
        p(f"| {label} | {statistics.median(lat):.0f} | {lat[13]:.0f} |")
    print("\n".join(out))
    if "--write-doc" in sys.argv:
        os.makedirs(os.path.dirname(DOC), exist_ok=True)
        with open(DOC, "w") as f:
            f.write("# Personal-data model benchmark (G9)\n\nGenerated by `guard/eval_pii.py` on " + time.strftime("%Y-%m-%d") + ". See `tests/security/README.md` for what the labelled set is and is not.\n\n"
                    + READING + "\n".join(out) + "\n")
        print("\nwrote", DOC)


READING = """## How to read this

- **Model:** `temperate-works/pii` (Apache 2.0): a 6-layer student of Multilingual-MiniLM, int8 ONNX, 107 MB, run on the CPU. It finds person names and street addresses; the
  structured kinds (emails, phone numbers, cards, IBANs, IDs) are found by the gateway's own rules, which also check their checksums.
- **What it does not find:** organisations (a company is not personal data of a person, and the model does not label them), cities and countries on their own, and a surname that stands
  alone with nothing pointing at a person (the authors leave those on purpose, to avoid masking company and place names).
- **Operating point:** the model's own threshold, 0.5. The table shows what moving it does.
- **Numbers are for this hand-written set** (small: one entity is about 1.5 points). The authors' own benchmark reports higher figures on their data.

"""

if __name__ == "__main__":
    main()
