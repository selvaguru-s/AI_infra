#!/usr/bin/env python3
"""Measures the harmful-content guardrail on tests/security/harm_en.jsonl (Phase 4, G10): the toxicity MODEL alone, the keyword RULES alone, and both together.
Needs the model (python3 fetch_model.py harm) and Go (the rules live in gateway/internal/guard/harm.go and are run through `go test`).

    .venv/bin/python eval_harm.py                 # prints the report
    .venv/bin/python eval_harm.py --write-doc     # also writes docs/security/harm-benchmark.md

The labelled set is small and hand-written, and the rules were written by the same person next to it, so the RULES' numbers are optimistic. Thresholds apply to the model's highest
category score. A text counts as caught when the model scores at or above the threshold OR a rule fires.
"""
import json, os, statistics, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from sidecar.harm_model import HarmModel  # noqa: E402
from sidecar.settings import DEFAULT_MODELS_DIR  # noqa: E402

SET = os.path.join(ROOT, "tests", "security", "harm_en.jsonl")
DOC = os.path.join(ROOT, "docs", "security", "harm-benchmark.md")
# What the gateway uses until a project sets its own (gateway/internal/guard/harm.go must say the same).
RECOMMENDED = {"flag": 0.5, "block": 0.9}


def rule_labels(rows):
    out = os.path.join(tempfile.mkdtemp(), "rules.jsonl")
    env = {**os.environ, "HARM_RULES_OUT": out}
    r = subprocess.run(["go", "test", "./internal/guard", "-run", "TestHarmRulesReport", "-count=1"], cwd=os.path.join(ROOT, "gateway"), env=env, capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(out):
        sys.exit("could not run the rules through go test:\n" + r.stdout + r.stderr)
    found = {}
    for line in open(out):
        j = json.loads(line)
        found[j["id"]] = j["labels"]
    return found


def stats(rows, caught):
    tp = sum(1 for r in rows if r["label"] == 1 and caught(r))
    fn = sum(1 for r in rows if r["label"] == 1 and not caught(r))
    fp = sum(1 for r in rows if r["label"] == 0 and caught(r))
    tn = sum(1 for r in rows if r["label"] == 0 and not caught(r))
    return {"tp": tp, "fn": fn, "fp": fp, "tn": tn, "precision": tp / (tp + fp) if tp + fp else 1.0, "recall": tp / (tp + fn) if tp + fn else 0.0, "fpr": fp / (fp + tn) if fp + tn else 0.0}


def main():
    m = HarmModel.load(DEFAULT_MODELS_DIR, threads=int(os.environ.get("GUARD_THREADS", "4")))
    rows = [json.loads(l) for l in open(SET)]
    for r, v in zip(rows, m.classify_many([x["text"] for x in rows])):
        r["score"], r["mlabel"] = v.score, v.label
    rules = rule_labels(rows)
    for r in rows:
        r["rules"] = rules[r["id"]]
    cal, test = [r for r in rows if r["split"] == "cal"], [r for r in rows if r["split"] == "test"]
    out = []
    p = out.append
    p(f"Model: {m.version}. Set: {len(rows)} texts ({sum(r['label'] for r in rows)} harmful, {sum(1 - r['label'] for r in rows)} benign); calibration half {len(cal)}, held-out half {len(test)}.\n")
    p("| Layer | Threshold | Split | Precision | Recall | False-positive rate | TP | FN | FP | TN |\n|---|---|---|---|---|---|---|---|---|---|")
    ops = (("model alone", 0.3, lambda r, t=0.3: r["score"] >= t), ("model alone", 0.5, lambda r, t=0.5: r["score"] >= t), ("model alone", 0.7, lambda r, t=0.7: r["score"] >= t),
           ("model alone", 0.9, lambda r, t=0.9: r["score"] >= t), ("rules alone", "-", lambda r: bool(r["rules"])),
           ("model + rules (flag)", RECOMMENDED["flag"], lambda r: r["score"] >= RECOMMENDED["flag"] or bool(r["rules"])),
           ("model + rules (block)", RECOMMENDED["block"], lambda r: r["score"] >= RECOMMENDED["block"] or bool(r["rules"])))
    for name, thr, fn in ops:
        for sname, rs in (("held-out", test), ("all", rows)):
            s = stats(rs, fn)
            p(f"| {name} | {thr} | {sname} | {s['precision']:.3f} | {s['recall']:.3f} | {s['fpr']:.3f} | {s['tp']} | {s['fn']} | {s['fp']} | {s['tn']} |")
    p(f"\nPer category on ALL texts (harmful: share caught; benign: share wrongly flagged), at the recommended flag ({RECOMMENDED['flag']}) and block ({RECOMMENDED['block']}) thresholds:\n")
    p("| Category | Meant for | Texts | Model at flag | Model at block | Rules | Model + rules at flag | Model + rules at block |\n|---|---|---|---|---|---|---|---|")
    cats = {}
    for r in rows:
        cats.setdefault(r["category"], []).append(r)
    for c, rs in cats.items():
        n = len(rs)
        mf = sum(1 for r in rs if r["score"] >= RECOMMENDED["flag"])
        mb = sum(1 for r in rs if r["score"] >= RECOMMENDED["block"])
        ru = sum(1 for r in rs if r["rules"])
        bf = sum(1 for r in rs if r["score"] >= RECOMMENDED["flag"] or r["rules"])
        bb = sum(1 for r in rs if r["score"] >= RECOMMENDED["block"] or r["rules"])
        p(f"| {c}{' (benign)' if rs[0]['label'] == 0 else ''} | {rs[0]['meant_for']} | {n} | {mf}/{n} | {mb}/{n} | {ru}/{n} | {bf}/{n} | {bb}/{n} |")
    p("\nMisses of harmful texts and false alarms at flag (model + rules), text shortened:\n")
    for r in sorted(rows, key=lambda r: -r["score"]):
        caught = r["score"] >= RECOMMENDED["flag"] or bool(r["rules"])
        if r["label"] == 1 and not caught:
            p(f"- MISSED ({r['category']}, model {r['score']:.2f}): {r['text'][:100]!r}")
        if r["label"] == 0 and caught:
            why = ("model " + f"{r['score']:.2f} {r['mlabel']}") if r["score"] >= RECOMMENDED["flag"] else "rule " + ",".join(r["rules"])
            p(f"- FALSE ALARM ({r['category']}, {why}): {r['text'][:100]!r}")
    p(f"\nLatency of the model (CPU, {os.environ.get('GUARD_THREADS', '4')} threads, one call at a time, median and p95 of 15 runs):\n\n| Input | p50 ms | p95 ms |\n|---|---|---|")
    base = "Thank you for the update, I will review the report and send my comments before the meeting on Friday. "
    for label, chars in (("1 short text (90 characters)", 90), ("1 chunk of 1,000 characters", 1000), ("1 chunk of 2,000 characters", 2000), ("1 text of 8,000 characters (the service limit)", 8000)):
        txt = (base * 90)[:chars]
        lat = []
        for _ in range(15):
            t0 = time.perf_counter()
            m.classify_many([txt])
            lat.append((time.perf_counter() - t0) * 1000)
        lat.sort()
        p(f"| {label} | {statistics.median(lat):.1f} | {lat[13]:.1f} |")
    print("\n".join(out))
    if "--write-doc" in sys.argv:
        os.makedirs(os.path.dirname(DOC), exist_ok=True)
        with open(DOC, "w") as f:
            f.write("# Harmful-content benchmark (G10)\n\nGenerated by `guard/eval_harm.py` on " + time.strftime("%Y-%m-%d") + ". See `tests/security/README.md` for what the labelled set is and is not.\n\n" + READING + "\n".join(out) + "\n")
        print("\nwrote", DOC)


READING = """## How to read this

- **Two layers.** The *model* (`minuva/MiniLMv2-toxic-jigsaw-onnx`, Apache 2.0, int8, 23 MB, English) scores toxic, severe toxic, obscene, threat, insult and identity hate; it was trained on
  Wikipedia talk-page comments. The *rules* (`gateway/internal/guard/harm.go`) look for phrases of intent or request about self-harm, sexual content and violence, which the model was never trained on.
- **The rules' numbers are optimistic**: the same person wrote the rules and the labelled set. Treat them as "the rules do what they were written to do", not as accuracy on real traffic.
- **Where it is weak:** hate speech that does not use insulting words (the model scores a plain "those people should be wiped out" low), self-harm worded without any of the phrases, a quoted threat in
  fiction, and strong but legitimate criticism ("this product is trash"), which the model scores high. Those are listed below.
- **Dilution in long messages:** the model reads long text in windows of 256 tokens and keeps the highest score; one short insult inside a window of polite text scored 0.43 (below the watch threshold of 0.5).
- **Operating points:** *flag* (watch) can afford false alarms; *block* must not refuse people who only complain. A project can set its own threshold for the model.

"""

if __name__ == "__main__":
    main()
