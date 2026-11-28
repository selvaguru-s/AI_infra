"""Sends 10 customer-support questions to gpt-6-sol through YOUR gateway, so the gateway can collect them as training data
(masked copies of each question and answer) and you can build a dataset from them on the Training data page.

Before you run it:
  1. scripts/dev-real.sh                       # the gateway on :8086 talks to your real Azure resource
  2. In the dashboard (http://localhost:3000), pick YOUR project, then Settings -> Training data -> turn collection ON
     (an owner or admin must read and accept the data-use note). Wait about one minute: gateways pick the switch up from a cache.
  3. Dashboard -> API keys -> create a key for THAT project, then:   export GATEWAY_KEY=<the key>   (do not paste it in a chat)
  4. python3 tests/real/collect_training_data.py

Then open Training data: the samples appear within a few seconds. The use case shows "not labelled" in real mode (labelling is off to save
cost). Click "Build training dataset"; with 10 examples about 1 is held back for testing.

Cost: 10 short requests. Optional: GATEWAY_URL (default http://localhost:8086), MODEL (default gpt-6-sol), PAUSE seconds (default 1).
Standard library only.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

URL = os.environ.get("GATEWAY_URL", "http://localhost:8086").rstrip("/")
KEY = os.environ.get("GATEWAY_KEY", "")
MODEL = os.environ.get("MODEL", "gpt-6-sol")
PAUSE = float(os.environ.get("PAUSE", "1"))

# One consistent task (a shop's support desk) makes a better training set than ten unrelated topics.
SYSTEM = ("You are the support assistant of Northwind Outdoor, an online shop for camping gear. "
          "Answer in at most three short sentences, in a friendly and clear tone. Never invent order numbers.")

QUESTIONS = [
    "How long do I have to return a tent I bought last week?",
    "My order arrived with a broken zipper on the sleeping bag. What should I do?",
    "Do you ship to Canada, and how long does it take?",
    "Can I change the delivery address after I placed the order?",
    "What is the difference between your 2-person and 3-person tents?",
    "How do I wash a down jacket without ruining it?",
    "I was charged twice for the same order. Can you help?",
    "Do you sell gift cards, and do they expire?",
    "Please send my invoice to jane.doe@example.com, my phone is +1 555 010 0199.",
    "Which of your backpacks is best for a 3-day hike?",
]


def ask(question):
    body = {"model": MODEL, "max_completion_tokens": 500,
            "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": question}]}
    req = urllib.request.Request(URL + "/v1/chat/completions", data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {KEY}"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            j = json.loads(r.read())
            return r.status, (j["choices"][0]["message"]["content"] or "").strip(), r.headers.get("x-gateway-warning", "")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:200], ""
    except Exception as e:  # network trouble: report it, keep going
        return 0, f"{type(e).__name__}: {e}", ""


if __name__ == "__main__":
    if not KEY:
        sys.exit("Set GATEWAY_KEY first (dashboard -> API keys, for the project where collection is ON).")
    ok = 0
    for i, q in enumerate(QUESTIONS, 1):
        status, answer, warn = ask(q)
        good = status == 200 and answer != ""
        ok += good
        print(f"{i:2}. [{'ok' if good else 'FAILED'} {status}] {q}\n    -> {answer[:110]!r}" + (f"  (warning: {warn})" if warn else ""))
        time.sleep(PAUSE)
    print(f"\n{ok} of {len(QUESTIONS)} answered. " + ("Open http://localhost:3000/training to see the samples." if ok else "Nothing was collected."))
    sys.exit(0 if ok == len(QUESTIONS) else 1)
