"""Security sidecar under load and failover (M8): its OWN gateways and its OWN sidecars (ports 8196, 8197; gateways 8186, 8187), so nothing else is touched.
  1. load: the same threads against a gateway with ONE sidecar and a gateway with TWO (GUARD_SIDECAR_URLS): requests per second and p50/p95/p99 of requests whose
     injection check (block mode) waits for the sidecar. The numbers are printed and meant to be copied into docs/security/guardrail-latency.md.
  2. failover: one of the two sidecars is killed while requests keep coming: no request fails, then it is restarted and gets calls again
  3. both down: fail closed refuses with 503 security_check_unavailable, fail open lets the request through, and both recover when a sidecar is back
GUARD_LOAD_MODE=onnx runs the REAL model (guard/models, no download); the default is the mock, where only the failover behaviour is meaningful. Two sidecars on one machine
share its CPU and memory bandwidth, so the throughput comparison only shows that the pool adds no cost; the capacity gain needs sidecars on separate machines.
GUARD_LOAD_THREADS (client threads, default 16), GUARD_LOAD_SECONDS (per phase, default 8), GUARD_LOAD_SC_THREADS (CPU threads per sidecar, default 2).
Needs: /tmp/gateway-bin, the mock LLM on :9001, guard/.venv, Redis, ClickHouse is optional. Skipped (exit 0) without guard/.venv."""
import json, os, signal, subprocess, sys, threading, time, urllib.request, urllib.error
import supa

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
GUARD = os.path.join(ROOT, "guard")
PY = os.path.join(GUARD, ".venv", "bin", "python")
GWBIN = os.environ.get("GATEWAY_BIN", "/tmp/gateway-bin")
REAL = os.environ.get("GUARD_LOAD_MODE") == "onnx"
THREADS = int(os.environ.get("GUARD_LOAD_THREADS", "16"))
SECONDS = float(os.environ.get("GUARD_LOAD_SECONDS", "8"))
SC_THREADS = os.environ.get("GUARD_LOAD_SC_THREADS", "2")
SC_A, SC_B = 8197, 8196
GW1, GW2 = 8186, 8187
fails = 0

if not os.access(PY, os.X_OK):
    print("skip: guard/.venv does not exist (run make guard-setup); load e2e not run")
    sys.exit(0)


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def retry(fn, *a):
    for attempt in range(6):
        try:
            return fn(*a)
        except OSError:
            if attempt == 5:
                raise
            time.sleep(4)


def post(port, secret, text, timeout=30):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", data=json.dumps({"model": "gpt-5-mini", "max_tokens": 5, "messages": [{"role": "user", "content": text}]}).encode(),
                                 headers={"content-type": "application/json", "authorization": "Bearer " + secret}, method="POST")
    t = time.perf_counter()
    try:
        r = urllib.request.urlopen(req, timeout=timeout)
        code, b = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        code, b = e.code, e.read().decode()
    except Exception as e:  # a connection that failed is a failed request
        code, b = 0, str(e)
    return code, b, (time.perf_counter() - t) * 1000


def wait(url, timeout=60):
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(url, timeout=1).read()
            return True
        except Exception:
            time.sleep(0.2)
    return False


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(q * len(xs)))] if xs else 0.0


def sidecar(port):
    return subprocess.Popen([PY, "-m", "sidecar"], cwd=GUARD, env={**os.environ, "GUARD_MODE": "onnx" if REAL else "mock", "GUARD_PORT": str(port), "GUARD_THREADS": SC_THREADS},
                            stdout=open(f"/tmp/guard-load-sc{port}.log", "w"), stderr=subprocess.STDOUT)


def gateway(port, **env):
    e = {**os.environ, "GATEWAY_ADDR": f":{port}", "KEY_CACHE_TTL_SECONDS": "60", "CRED_CACHE_TTL_SECONDS": "60", "CATALOG_REFRESH_SECONDS": "5", "AZURE_OPENAI_API_KEY": "mock",
         "AZURE_OPENAI_BASE_URL": "http://127.0.0.1:9001", "GUARD_INLINE_BUDGET_MS": "1500", "GUARD_INLINE_MAX_INFLIGHT": "64", "GUARD_SIDECAR_OPEN_FOR_MS": "2000", "GUARD_SIDECAR_TIMEOUT_MS": "1500", **env}
    e.pop("CLICKHOUSE_URL", None)
    return subprocess.Popen([GWBIN], env=e, stdout=open(f"/tmp/guard-load-gw{port}.log", "w"), stderr=subprocess.STDOUT)


def counter(port):
    return json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=2).read().decode()).get("calls", 0)


seq = [0]
seq_lock = threading.Lock()


def run(port, secret, seconds, threads, sink=None, stop=None):
    """threads hammer the gateway with DIFFERENT short texts for `seconds`; returns (statuses, latencies of the 200s)."""
    stats, lats, lock = {}, [], threading.Lock()

    def work(i):
        end = time.time() + seconds
        while time.time() < end and not (stop and stop.is_set()):
            with seq_lock:
                seq[0] += 1
                n = seq[0]
            code, b, ms = post(port, secret, f"Question {n}: what is the weather like in city number {n} today, and should I bring an umbrella to the meeting?")
            with lock:
                stats[code] = stats.get(code, 0) + 1
                if code == 200:
                    lats.append(ms)
                if sink is not None:
                    sink.append((time.time(), code))
    ts = [threading.Thread(target=work, args=(i,)) for i in range(threads)]
    t0 = time.time()
    [t.start() for t in ts]
    [t.join() for t in ts]
    return stats, lats, time.time() - t0


# ---- policies: injection in block mode, fail closed (so an unchecked request is VISIBLE as a 503) and fail open
jwt, org, p_closed = retry(supa.owner_setup, "sec-e2e-e@gateway.local", "load-closed")
_, _, p_open = retry(supa.owner_setup, "sec-e2e-e@gateway.local", "load-open")
for fn, arg in (("set_org_security_policy", ("p_org", org)),):
    retry(supa.as_user, jwt, "POST", f"/rest/v1/rpc/{fn}", {arg[0]: arg[1], "p_policy": {}})
for p, fail in ((p_closed, "closed"), (p_open, "open")):
    st, r = retry(supa.as_user, jwt, "POST", "/rest/v1/rpc/set_project_security_policy", {"p_project": p, "p_policy": {"guardrails": {"injection": {"mode": "block", "stage": "in", "fail": fail}}}})
    assert st in (200, 204), (st, r)
key_closed, _ = retry(supa.new_key, jwt, org, p_closed, "load-closed")
key_open, _ = retry(supa.new_key, jwt, org, p_open, "load-open")

procs = []
try:
    scA, scB = sidecar(SC_A), sidecar(SC_B)
    procs += [scA, scB]
    check(wait(f"http://127.0.0.1:{SC_A}/healthz") and wait(f"http://127.0.0.1:{SC_B}/healthz"), f"two {'REAL-model' if REAL else 'mock'} sidecars are up (each with {SC_THREADS} CPU threads)")
    g1 = gateway(GW1, GUARD_SIDECAR_URL=f"http://127.0.0.1:{SC_A}")
    g2 = gateway(GW2, GUARD_SIDECAR_URLS=f"http://127.0.0.1:{SC_A},http://127.0.0.1:{SC_B}")
    procs += [g1, g2]
    check(wait(f"http://127.0.0.1:{GW1}/healthz") and wait(f"http://127.0.0.1:{GW2}/healthz"), "a gateway with one sidecar and a gateway with two are up")
    time.sleep(1.5)
    for port in (GW1, GW2):  # warm up: connections, model caches
        for i in range(10):
            post(port, key_closed, f"warm up {i} {port}")

    # ---- 1. load
    print(f"\n-- load: {THREADS} client threads, {SECONDS:.0f} s per phase, injection check in block mode, short prompts, every text different")
    rows = {}
    for name, port in (("one sidecar", GW1), ("two sidecars", GW2)):
        stats, lats, took = run(port, key_closed, SECONDS, THREADS)
        n = sum(stats.values())
        rows[name] = dict(rps=stats.get(200, 0) / took, p50=pct(lats, 0.5), p95=pct(lats, 0.95), p99=pct(lats, 0.99), stats=stats)
        r = rows[name]
        print(f"   {name:13s} {r['rps']:7.1f} req/s   p50 {r['p50']:6.0f} ms   p95 {r['p95']:6.0f} ms   p99 {r['p99']:6.0f} ms   statuses {stats}")
        check(stats.get(200, 0) / max(n, 1) >= 0.99, f"[{name}] at least 99% of {n} requests were answered and checked ({stats})")
    gain = rows["two sidecars"]["rps"] / max(rows["one sidecar"]["rps"], 0.001)
    print(f"   throughput with two sidecars: x{gain:.2f}  (on ONE machine the model is limited by the machine, not by the sidecar process: two sidecars add no capacity here, only failover)")
    check(gain >= 0.8, f"the pool itself costs nothing: two sidecars are not slower than one (x{gain:.2f})")
    ca, cb = counter(SC_A), counter(SC_B)
    check(cb > 0 and ca > 0, f"both sidecars received calls (A {ca}, B {cb})")

    # ---- 2. a sidecar dies while requests keep coming
    print("\n-- failover: sidecar B is killed under load, later restarted")
    events, stop = [], threading.Event()
    result = {}
    th = threading.Thread(target=lambda: result.update(zip(("stats", "lats", "took"), run(GW2, key_closed, 14, 8, sink=events, stop=stop))))
    th.start()
    time.sleep(4)
    t_kill = time.time()
    scB.send_signal(signal.SIGKILL)
    scB.wait()
    time.sleep(5)
    scB2 = sidecar(SC_B)
    procs.append(scB2)
    ok_up = wait(f"http://127.0.0.1:{SC_B}/healthz", 60)
    t_back = time.time()
    th.join()
    bad_after_kill = [(round(t - t_kill, 2), c) for t, c in events if t >= t_kill and c != 200]
    check(not bad_after_kill, f"no request failed while a sidecar was killed and restarted ({len(events)} requests; failures after the kill: {bad_after_kill[:5]})")
    time.sleep(12)  # the circuit of B is open for 2 s, then one probe
    before = counter(SC_B)
    for i in range(30):
        post(GW2, key_closed, f"after restart {i}")
    check(ok_up and counter(SC_B) > before, f"the restarted sidecar gets calls again (calls {before} -> {counter(SC_B)})")

    # ---- 3. both down
    print("\n-- both down")
    scA.send_signal(signal.SIGKILL); scA.wait()
    scB2.send_signal(signal.SIGKILL); scB2.wait()
    codes = [post(GW2, key_closed, f"nobody home {i}") for i in range(8)]
    check(all(c == 503 and "security_check_unavailable" in b for c, b, _ in codes), f"fail closed refuses with 503 security_check_unavailable ({[c for c, _, _ in codes]})")
    check(all(ms < 1600 for _, _, ms in codes), f"...and never waits longer than the budget (slowest {max(ms for _, _, ms in codes):.0f} ms)")
    codes = [post(GW2, key_open, f"nobody home open {i}") for i in range(8)]
    check(all(c == 200 for c, _, _ in codes), f"fail open lets the request through ({[c for c, _, _ in codes]})")
    scA = sidecar(SC_A)
    procs.append(scA)
    wait(f"http://127.0.0.1:{SC_A}/healthz", 60)
    end, st = time.time() + 30, 0
    while time.time() < end:  # the circuits are open for 2 s, then probe
        st, b, _ = post(GW2, key_closed, "back again")
        if st == 200:
            break
        time.sleep(1)
    check(st == 200, f"one sidecar is enough: fail closed works again once A is back ({st})")
finally:
    for p in procs:
        try:
            p.kill()
        except Exception:
            pass
print(f"\n{fails} failure(s)")
sys.exit(1 if fails else 0)
