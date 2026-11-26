"""Training-data collection must not slow requests (Phase 5, F3 accept check). Two keys, two projects: collection ON for one, OFF for the
other. The two are used ALTERNATELY in one tight loop (so drift hits both equally), N requests each, for plain and streamed chat. Prints
p50/p95 of each. Only the setup needs the hosted database; the measurement itself talks to the gateway only.
Run by hand with the dev stack up (KEY_CACHE_TTL_SECONDS=1 for the setup wait): tests/e2e/.venv/bin/python tests/e2e/collect_latency.py
Fails only if the ON median is more than 25% AND 2 ms above the OFF median."""
import os, sys, time, json, statistics, urllib.request
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086")
N = int(os.environ.get("N", "150"))
N_STREAM = int(os.environ.get("N_STREAM", "60"))  # the mock streams a word per 30 ms, so a streamed request takes about a second
PROMPT = "please write to alice.lat@example.com about card 4111 1111 1111 1111 " + "lorem ipsum dolor sit amet " * 40


def send(secret, stream):
    text = ("[[mock:words=20]] " if stream else "") + PROMPT  # a streamed answer is a short one (20 words)
    body = {"model": "gpt-5-mini", "stream": stream, "messages": [{"role": "system", "content": "You are terse."}, {"role": "user", "content": text}]}
    req = urllib.request.Request(GW + "/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "Authorization": f"Bearer {secret}"}, method="POST")
    t = time.perf_counter()
    with urllib.request.urlopen(req, timeout=30) as r:
        r.read()
    return (time.perf_counter() - t) * 1000


def retry(fn, *a):
    for attempt in range(6):  # the hosted database is reached over the internet: a DNS blip must not end the run
        try:
            return fn(*a)
        except OSError:
            if attempt == 5:
                raise
            time.sleep(4)


def setup(project, on):
    jwt, org, proj = retry(supa.owner_setup, "collect-e2e@gateway.local", project)
    secret, _ = retry(supa.new_key, jwt, org, proj, "latency")
    st, _ = retry(supa.as_user, jwt, "POST", "/rest/v1/rpc/set_training_collection", {"p_project": proj, "p_on": on, "p_terms": 1})
    assert st in (200, 204), st
    return secret, jwt, proj


on_key, on_jwt, on_proj = setup("collect-latency-on", True)
off_key, _, _ = setup("collect-latency-off", False)
time.sleep(2.5)
res = {}
try:
    for stream in (False, True):
        for _ in range(5):
            send(on_key, stream); send(off_key, stream)  # warm up connections and both key caches
        t_on, t_off = [], []
        n = N_STREAM if stream else N
        for i in range(n):
            first_on = i % 2 == 0
            for on in ((True, False) if first_on else (False, True)):
                (t_on if on else t_off).append(send(on_key if on else off_key, stream))
        pct = lambda xs, p: sorted(xs)[min(len(xs) - 1, int(len(xs) * p))]
        res[stream] = {True: (statistics.median(t_on), pct(t_on, 0.95)), False: (statistics.median(t_off), pct(t_off, 0.95))}
        for on in (False, True):
            med, p95 = res[stream][on]
            print(f"{'stream' if stream else 'plain '} collection {'ON ' if on else 'OFF'}: n={n} p50={med:.1f} ms p95={p95:.1f} ms", flush=True)
finally:
    try:
        retry(supa.as_user, on_jwt, "POST", "/rest/v1/rpc/set_training_collection", {"p_project": on_proj, "p_on": False, "p_terms": 1})
    except OSError:
        print("warning: could not switch collection off again; do it in Settings > Training data (project collect-latency-on)")
bad = [s for s in res if res[s][True][0] > res[s][False][0] * 1.25 and res[s][True][0] - res[s][False][0] > 2]
print("latency check:", "OK (no measurable slowdown)" if not bad else "SLOWER with collection on", flush=True)
sys.exit(1 if bad else 0)
