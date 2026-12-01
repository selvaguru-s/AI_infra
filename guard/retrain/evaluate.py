"""Phase 4 G19: measure a detector on labelled examples, and decide whether a retrained model may replace the current one.

    python3 -m retrain.evaluate --guardrail injection --data examples.jsonl [--benchmark ../tests/security/injection_en.jsonl] \\
        --current http://127.0.0.1:8095 [--candidate http://127.0.0.1:8096] [--report report.md]

It asks the sidecar (POST /v1/classify) for a score for every example, so it measures exactly what the gateway would see. It never trains anything.

Two uses:
  * only --current: how the CURRENT model does on this organization's labels, and a SUGGESTED threshold calibrated on the train part (checked on the held-out part).
    This needs no training and no agreement about data use beyond the organization's own labels.
  * --candidate too: a retrained model served by a second sidecar. The gate says whether it may replace the current one (see `gate`).

The report holds counts and numbers, never text.
"""
import argparse
import json
import sys
import urllib.request

MIN_PER_CLASS = 50  # held-out examples of each class before a decision is taken
MIN_GAIN = 0.02  # the candidate's F1 must beat the current one by at least this much
MAX_PRECISION_LOSS = 0.01  # and not lose more precision than this
DEFAULT_THRESHOLD = {"injection": 0.89, "harm": 0.5}  # what the gateway uses in "Watch only" mode (gateway/internal/guard/*.go must say the same)


def load(paths, guardrail):
    """Examples from review exports and from the hand-written benchmark sets (tests/security/*.jsonl): {id, text, label, split}. The benchmark's 'cal'/'test' map to train/test."""
    rows = []
    for p in paths:
        with open(p, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                j = json.loads(line)
                if j.get("guardrail", guardrail) != guardrail or "text" not in j or "label" not in j:
                    continue
                sp = {"cal": "train", "test": "test", "train": "train"}.get(j.get("split"), "train")
                rows.append({"id": j.get("id", ""), "text": j["text"], "label": int(j["label"]), "split": sp})
    return rows


def classify(url, detector, texts, batch=32, timeout=120):
    """One score per text from the sidecar. For harm, a text the model calls 'ok' scores 0 (the gateway ignores it), otherwise the category's score."""
    out = []
    for i in range(0, len(texts), batch):
        items = [{"id": str(n), "text": t} for n, t in enumerate(texts[i:i + batch])]
        req = urllib.request.Request(url.rstrip("/") + "/v1/classify", data=json.dumps({"items": items, "detectors": [detector]}).encode(), headers={"content-type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            res = json.loads(r.read().decode())["results"]
        by = {x["id"]: x for x in res if x["detector"] == detector}
        for it in items:
            x = by[it["id"]]
            out.append(0.0 if detector == "harm" and x.get("label") in ("ok", "", None) else float(x["score"]))
    return out


def metrics(labels, scores, t):
    tp = sum(1 for y, s in zip(labels, scores) if y == 1 and s >= t)
    fn = sum(1 for y, s in zip(labels, scores) if y == 1 and s < t)
    fp = sum(1 for y, s in zip(labels, scores) if y == 0 and s >= t)
    tn = sum(1 for y, s in zip(labels, scores) if y == 0 and s < t)
    p = tp / (tp + fp) if tp + fp else 1.0
    r = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * p * r / (p + r) if p + r else 0.0
    return {"tp": tp, "fn": fn, "fp": fp, "tn": tn, "precision": p, "recall": r, "f1": f1}


FLOOR = 0.5  # below this a model's score says little (and "flag everything" would win on a set with many positives): never suggested
CEILING = 0.99  # the highest threshold a project may set


def best_threshold(labels, scores):
    """The threshold with the best F1 on these examples (ties: the higher one, fewer false alarms), searched over the scores that occur between FLOOR and CEILING."""
    best_t, best = FLOOR, -1.0
    for t in sorted({round(s, 4) for s in scores if FLOOR <= s <= CEILING} | {FLOOR}):
        f = metrics(labels, scores, t)["f1"]
        if f > best or (f == best and t > best_t):
            best_t, best = t, f
    return best_t


def counts(rows):
    return {sp: (sum(1 for r in rows if r["split"] == sp and r["label"] == 1), sum(1 for r in rows if r["split"] == sp and r["label"] == 0)) for sp in ("train", "test")}


def gate(rows, cur_scores, cand_scores):
    """May the candidate replace the current model? Each model gets the threshold that is best on the TRAIN part; both are judged on the held-out TEST part.
    Needs MIN_PER_CLASS test examples of each class; the candidate must gain at least MIN_GAIN in F1 and lose at most MAX_PRECISION_LOSS in precision."""
    test = [i for i, r in enumerate(rows) if r["split"] == "test"]
    train = [i for i, r in enumerate(rows) if r["split"] == "train"]
    pos = sum(1 for i in test if rows[i]["label"] == 1)
    neg = len(test) - pos
    if pos < MIN_PER_CLASS or neg < MIN_PER_CLASS:
        return {"decision": "not_enough_data", "reasons": [f"the held-out part has {pos} positive and {neg} negative examples; at least {MIN_PER_CLASS} of each are needed"]}
    y_tr, y_te = [rows[i]["label"] for i in train], [rows[i]["label"] for i in test]
    out = {}
    for name, sc in (("current", cur_scores), ("candidate", cand_scores)):
        t = best_threshold(y_tr, [sc[i] for i in train]) if train else 0.5
        out[name] = {"threshold": t, **metrics(y_te, [sc[i] for i in test], t)}
    c, k = out["current"], out["candidate"]
    reasons = []
    if k["f1"] < c["f1"] + MIN_GAIN:
        reasons.append(f"F1 {k['f1']:.3f} does not beat the current {c['f1']:.3f} by {MIN_GAIN}")
    if k["precision"] < c["precision"] - MAX_PRECISION_LOSS:
        reasons.append(f"precision {k['precision']:.3f} is lower than the current {c['precision']:.3f} by more than {MAX_PRECISION_LOSS}")
    out.update({"decision": "keep_current" if reasons else "candidate_ok", "reasons": reasons or [f"F1 {k['f1']:.3f} vs {c['f1']:.3f}, precision {k['precision']:.3f} vs {c['precision']:.3f} on {len(test)} held-out examples"]})
    return out


def calibrate(rows, scores, default):
    """Without a candidate: how the current model does at the gateway's default threshold, and the threshold that would be best on the train part, checked on the held-out part."""
    train = [i for i, r in enumerate(rows) if r["split"] == "train"]
    test = [i for i, r in enumerate(rows) if r["split"] == "test"]
    out = {"default_threshold": default, "default_train": metrics([rows[i]["label"] for i in train], [scores[i] for i in train], default), "default_test": metrics([rows[i]["label"] for i in test], [scores[i] for i in test], default)}
    if train:
        t = best_threshold([rows[i]["label"] for i in train], [scores[i] for i in train])
        out["suggested_threshold"] = t
        out["suggested_test"] = metrics([rows[i]["label"] for i in test], [scores[i] for i in test], t)
    return out


def fmt(m):
    return f"precision {m['precision']:.3f}, recall {m['recall']:.3f}, F1 {m['f1']:.3f} (tp {m['tp']}, fp {m['fp']}, fn {m['fn']}, tn {m['tn']})"


def report(guardrail, rows, cal=None, g=None):
    c = counts(rows)
    L = [f"# Detector evaluation: {guardrail}", "", f"Examples: train {c['train'][0]} positive / {c['train'][1]} negative; held-out test {c['test'][0]} positive / {c['test'][1]} negative.", ""]
    if cal:
        L += ["## The current model", "", f"- at the gateway's default threshold {cal['default_threshold']}: held-out {fmt(cal['default_test'])}"]
        if "suggested_threshold" in cal:
            L += [f"- best threshold on the train part: {cal['suggested_threshold']}; held-out at that threshold: {fmt(cal['suggested_test'])}",
                  "  A threshold is a SUGGESTION to review, never applied by itself."]
        L.append("")
    if g:
        L += ["## May the candidate replace the current model?", "", f"**{g['decision']}**", ""] + [f"- {r}" for r in g["reasons"]]
        for n in ("current", "candidate"):
            if n in g:
                L.append(f"- {n}: threshold {g[n]['threshold']}, held-out {fmt(g[n])}")
        L.append("")
    L += ["The numbers say how a model behaves on THESE examples, not on all traffic.", ""]
    return "\n".join(L)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--guardrail", required=True, choices=("injection", "harm"))
    ap.add_argument("--data", action="append", default=[], help="examples JSONL (from export.py); repeatable")
    ap.add_argument("--benchmark", action="append", default=[], help="a hand-written set from tests/security; repeatable")
    ap.add_argument("--current", required=True, help="sidecar URL of the current model")
    ap.add_argument("--candidate", help="sidecar URL of a retrained model")
    ap.add_argument("--report", help="write the markdown report here")
    a = ap.parse_args(argv)
    rows = load(a.data + a.benchmark, a.guardrail)
    if not rows:
        sys.exit("no examples for that guardrail in the given files")
    texts = [r["text"] for r in rows]
    cur = classify(a.current, a.guardrail, texts)
    cal = calibrate(rows, cur, DEFAULT_THRESHOLD[a.guardrail])
    g = gate(rows, cur, classify(a.candidate, a.guardrail, texts)) if a.candidate else None
    text = report(a.guardrail, rows, cal, g)
    print(text)
    if a.report:
        with open(a.report, "w") as f:
            f.write(text)
    return 0 if not g or g["decision"] == "candidate_ok" else 2


if __name__ == "__main__":
    sys.exit(main())
