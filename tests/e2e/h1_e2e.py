"""H1: two gateway processes behind one front door (module H1, gateway availability readiness).

Starts TWO gateways (:8111, :8112, graceful drain 2 s) and a small health-aware round-robin proxy in front of them (:8113, the
"one port-forward"): it asks each gateway's /readyz every 150 ms and retries a connection that was refused on the other one.
Needs the mock LLM on :9001 and the gateway binary (GATEWAY_BIN, default /tmp/gateway-bin; scripts/e2e.sh builds it).

1. both gateways are ready (/readyz lists redis and catalog as ok)
2. no sticky state: both serve one key's traffic, and its requests-per-minute limit is shared through Redis
3. graceful drain: SIGTERM on one gateway mid-traffic: /readyz says draining, requests in flight finish, NOT ONE request fails, it exits 0
4. hard kill: SIGKILL on one gateway mid-traffic: every request started after the kill succeeds through the other one"""
import http.client, json, os, signal, subprocess, sys, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import supa

BIN = os.environ.get("GATEWAY_BIN", "/tmp/gateway-bin")
PORTS = {"A": 8111, "B": 8112}
PROXY_PORT = 8113
fails = 0

def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg, flush=True)
    fails += 0 if ok else 1

def start(name):
    env = {**os.environ, "GATEWAY_ADDR": f":{PORTS[name]}", "GATEWAY_DRAIN_SECONDS": "2", "GATEWAY_SHUTDOWN_SECONDS": "20",
           "AZURE_OPENAI_API_KEY": "mock", "AZURE_OPENAI_BASE_URL": "http://127.0.0.1:9001"}
    return subprocess.Popen([BIN], env=env, stdout=open(f"/tmp/gateway-h1-{name}.log", "w"), stderr=subprocess.STDOUT)

def get(url, timeout=2):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}
    except Exception:
        return 0, {}

def wait_ready(name, secs=60):
    end = time.time() + secs
    while time.time() < end:
        if get(f"http://127.0.0.1:{PORTS[name]}/readyz")[0] == 200:
            return True
        time.sleep(0.3)
    return False

# ---------------------------------------------------------------- the front door
class Door:
    """Health-aware round robin. Only a REFUSED connection is retried on the other gateway (nothing was sent); a request that was sent and broke is a 502."""
    def __init__(self):
        self.healthy = {n: False for n in PORTS}
        self.rr = 0
        self.lock = threading.Lock()
        self.stop = threading.Event()
        threading.Thread(target=self.poll, daemon=True).start()
        door = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            def log_message(self, *a): pass
            def do_POST(self): door.forward(self)
            def do_GET(self): door.forward(self)
        self.server = ThreadingHTTPServer(("127.0.0.1", PROXY_PORT), H)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def poll(self):
        while not self.stop.is_set():
            for n, p in PORTS.items():
                ok = get(f"http://127.0.0.1:{p}/readyz", timeout=1)[0] == 200
                with self.lock:
                    self.healthy[n] = ok
            time.sleep(0.15)

    def order(self):
        with self.lock:
            names = [n for n in PORTS if self.healthy[n]] or list(PORTS)
            self.rr += 1
            k = self.rr % len(names)
            return names[k:] + names[:k]

    def forward(self, h):
        n = int(h.headers.get("Content-Length") or 0)
        body = h.rfile.read(n) if n else None
        headers = {k: v for k, v in h.headers.items() if k.lower() not in ("host", "connection", "content-length")}
        for name in self.order():
            c = http.client.HTTPConnection("127.0.0.1", PORTS[name], timeout=30)
            try:
                c.connect()  # refused = nothing was sent, so trying the other gateway is safe
            except OSError:
                with self.lock:
                    self.healthy[name] = False
                continue
            try:
                c.request(h.command, h.path, body=body, headers=headers)
                r = c.getresponse()
                data = r.read()
            except (OSError, http.client.HTTPException):
                # the request was sent and the answer broke: a real load balancer does NOT replay a POST, so neither do we
                h.send_response(502); h.send_header("Content-Length", "0"); h.end_headers()
                return
            h.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                    h.send_header(k, v)
            h.send_header("X-Test-Backend", name)
            h.send_header("Content-Length", str(len(data)))
            h.end_headers()
            h.wfile.write(data)
            return
        h.send_response(502); h.send_header("Content-Length", "0"); h.end_headers()

DOOR = f"http://127.0.0.1:{PROXY_PORT}"

def chat(key, text="hi", timeout=40):
    """One chat request through the front door -> (started_at, status, backend)."""
    t0 = time.time()
    req = urllib.request.Request(DOOR + "/v1/chat/completions", method="POST", headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
                                 data=json.dumps({"model": "gpt-5-mini", "messages": [{"role": "user", "content": text}], "max_completion_tokens": 20}).encode())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            r.read()
            return t0, r.status, r.headers.get("X-Test-Backend")
    except urllib.error.HTTPError as e:
        e.read()
        return t0, e.code, e.headers.get("X-Test-Backend")
    except Exception:
        return t0, 0, None

def traffic(key, seconds, workers=4, text="hi [[mock:slow=0.7s]]"):
    """Runs `workers` loops of requests for `seconds`; returns the list of results."""
    out, end = [], time.time() + seconds
    lock = threading.Lock()
    def loop():
        while time.time() < end:
            r = chat(key, text)
            with lock:
                out.append(r)
    ts = [threading.Thread(target=loop) for _ in range(workers)]
    for t in ts: t.start()
    return out, ts

# ---------------------------------------------------------------- setup
procs = {n: start(n) for n in PORTS}
door = None
try:
    check(wait_ready("A") and wait_ready("B"), "both gateways start and become ready")
    st, body = get(f"http://127.0.0.1:{PORTS['A']}/readyz")
    check(st == 200 and body.get("status") == "ready" and body.get("checks", {}).get("redis") == "ok" and body.get("checks", {}).get("catalog") == "ok",
          f"/readyz lists redis and catalog as ok [{st} {body}]")
    st, _ = get(f"http://127.0.0.1:{PORTS['A']}/healthz")
    check(st == 200, "/healthz answers 200")
    door = Door()
    time.sleep(0.5)

    jwt, org, proj = supa.owner_setup("h1-e2e@gateway.local", "h1-e2e")
    key, _ = supa.new_key(jwt, org, proj, "h1-traffic", {})
    limited, _ = supa.new_key(jwt, org, proj, "h1-limited", {"rpm": 12})

    # ------------------------------------------------------------ 2. no sticky state
    res = [chat(key, "hi") for _ in range(20)]
    served = {b for _, s, b in res if s == 200}
    check(all(s == 200 for _, s, _ in res) and served == {"A", "B"}, f"one key's requests are served by both gateways, all 200 [{sorted(served)}]")
    res = [chat(limited, "hi") for _ in range(30)]
    ok = sum(1 for _, s, _ in res if s == 200)
    limited_n = sum(1 for _, s, _ in res if s == 429)
    by = {b for _, s, b in res if s == 200}
    check(by == {"A", "B"} and 10 <= ok <= 13 and ok + limited_n == 30,
          f"rpm=12 is shared through Redis: {ok} of 30 allowed across both gateways (per-process counters would allow about 24) [{limited_n} limited, served by {sorted(by)}]")

    # ------------------------------------------------------------ 3. graceful drain
    out, ts = traffic(key, 9)
    time.sleep(3)
    t_term = time.time()
    procs["A"].send_signal(signal.SIGTERM)
    saw_draining = False
    for _ in range(20):
        st, body = get(f"http://127.0.0.1:{PORTS['A']}/readyz", timeout=1)
        if st == 503 and body.get("status") == "draining":
            saw_draining = True
            break
        time.sleep(0.1)
    for t in ts: t.join()
    code = None
    try:
        code = procs["A"].wait(timeout=25)
    except subprocess.TimeoutExpired:
        procs["A"].kill()
    bad = [r for r in out if r[1] != 200]
    after = [r for r in out if r[0] > t_term + 3]
    check(saw_draining, "after SIGTERM the gateway answers /readyz 503 draining while it is still up")
    check(len(out) > 20 and not bad, f"graceful drain: {len(out)} requests during the SIGTERM, {len(bad)} failed (requests in flight finished)")
    check(after and all(b == "B" for _, _, b in after), f"after the drain delay every request is served by the other gateway ({len(after)} requests)")
    check(code == 0, f"the drained gateway exits cleanly [exit code {code}]")

    # ------------------------------------------------------------ 4. hard kill
    procs["A"] = start("A")
    check(wait_ready("A"), "the stopped gateway starts again and is ready")
    time.sleep(0.6)
    out, ts = traffic(key, 8)
    time.sleep(2.5)
    t_kill = time.time()
    procs["B"].kill()
    for t in ts: t.join()
    procs["B"].wait()
    later = [r for r in out if r[0] > t_kill + 0.5]
    in_flight_lost = [r for r in out if r[1] != 200 and r[0] <= t_kill + 0.5]
    late_bad = [r for r in later if r[1] != 200]
    check(len(later) > 10 and not late_bad, f"hard kill: every request started after the kill succeeds through the other gateway ({len(later)} requests, {len(late_bad)} failed)")
    check(len(in_flight_lost) <= 4, f"hard kill: only requests in flight at that moment may fail ({len(in_flight_lost)} of {len(out)}, at most one per worker)")
finally:
    if door:
        door.stop.set()
        door.server.shutdown()
    for p in procs.values():
        if p.poll() is None:
            p.kill()
print("\nh1 e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
sys.exit(1 if fails else 0)
