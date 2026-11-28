"""The Python examples on the public docs page 'Python SDK (qantuslab)' are RUN, not just read: they are cut out of the page's source and executed
against a gateway on the mock LLM, with the objects they name (agent support-bot, stored prompt reply with a production label and a version 3) created
first. So an example on a public page cannot drift from what the package really does.
GATEWAY_URL: a gateway on the MOCK LLM. Run with the e2e venv."""
import os, re, sys, time, subprocess, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
import supa

GW = os.environ.get("GATEWAY_URL", "http://localhost:8086").rstrip("/")
WAIT = float(os.environ.get("KEY_CACHE_WAIT", "2.2"))
PAGE = os.path.join(ROOT, "dashboard", "src", "docs", "developers", "python-sdk.tsx")
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


blocks = dict(re.findall(r"const (\w+) = `(.*?)`;", open(PAGE).read(), re.S))
check(set(blocks) == {"quick", "agent", "prompt", "tags", "feedback", "stream", "errors", "plain"}, f"the page has the eight examples ({sorted(blocks)})")

jwt, org, proj = supa.owner_setup("sdk-docs-e2e@gateway.local", "sdk-docs-e2e")
secret, kid = supa.new_key(jwt, org, proj, "docs-sdk")
svc = supa.service


def rest(method, path, body=None):
    st, d = supa.as_user(jwt, method, "/rest/v1/" + path, body, {"Prefer": "return=representation"})
    assert st in (200, 201, 204), (st, d)
    return d


made = {}
try:
    svc("DELETE", f"/rest/v1/model_profiles?org_id=eq.{org}&name=eq.support-bot")
    svc("DELETE", f"/rest/v1/prompts?project_id=eq.{proj}&slug=eq.reply")
    made["agent"] = rest("POST", "model_profiles", {"org_id": org, "name": "support-bot", "mode": "specific", "fixed_model": "gpt-5-mini"})[0]["id"]
    p = rest("POST", "prompts", {"org_id": org, "project_id": proj, "slug": "reply"})[0]
    made["prompt"] = p["id"]
    versions = [rest("POST", "prompt_versions", {"org_id": org, "prompt_id": p["id"], "default_model": "gpt-5-mini", "messages": [{"role": "system", "content": f"v{i}: help {{{{customer}}}} in a {{{{tone}}}} tone."}]})[0] for i in (1, 2, 3)]
    rest("POST", "prompt_labels", {"org_id": org, "prompt_id": p["id"], "label": "production", "version_id": versions[0]["id"]})
    # a goal (automatic choice) needs quality scores to choose from
    tasks = ["qa", "other", "summarization", "extraction", "classification", "code", "reasoning", "creative", "rewriting", "translation"]
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")
    svc("POST", "/rest/v1/model_task_scores", [{"org_id": org, "model": m, "task": t, "quality": q, "tenant_quality": q, "samples": 60, "sources": {"evals": 60}}
                                               for t in tasks for m, q in {"gpt-5": 0.93, "gpt-5-mini": 0.92, "gpt-5-nano": 0.90}.items()])
    time.sleep(WAIT)
    env = {**os.environ, "GATEWAY_API_KEY": secret, "PYTHONPATH": os.path.join(ROOT, "sdk", "python", "src")}
    tmp = tempfile.mkdtemp(prefix="docs-sdk-")

    def run(name, extra=""):
        code = blocks[name].replace("${GATEWAY}", GW) + extra
        path = os.path.join(tmp, name + ".py")
        open(path, "w").write(code)
        return subprocess.run([sys.executable, path], capture_output=True, text=True, env=env, timeout=90, cwd=tmp)

    r = run("quick")
    check(r.returncode == 0 and "Mock reply to: Hello" in r.stdout and "gpt-5-mini" in r.stdout, f"quick: the first call prints the answer and the details ({r.stdout.strip()[:80]!r} {r.stderr.strip()[-150:]})")
    pre = "from qantuslab import Gateway\ngw = Gateway(base_url=%r)\n" % GW      # the recipes after the first one build on the `gw` of "Connect once, then call"
    r = subprocess.run([sys.executable, "-c", pre + blocks["agent"].replace("${GATEWAY}", GW) + "\nprint(answer.text, answer.gateway.model_used)"], capture_output=True, text=True, env=env, timeout=90)
    check(r.returncode == 0 and "Mock reply to: Where is my order?" in r.stdout and "gpt-5-mini" in r.stdout, f"agent: support-bot answers ({r.stderr.strip()[-150:]})")
    r = subprocess.run([sys.executable, "-c", pre + blocks["prompt"].replace("${GATEWAY}", GW) + "\nprint(answer.text)"], capture_output=True, text=True, env=env, timeout=90)
    check(r.returncode == 0 and "v3: help Ana in a formal tone." in r.stdout, f"prompt: label and version forms both work; the second call used version 3 and kept the user's message ({r.stdout.strip()[:100]!r} {r.stderr.strip()[-150:]})")
    r = run("tags", "\nprint(answer.text, answer.gateway.model_used)\n")
    check(r.returncode == 0 and "Mock reply" in r.stdout, f"tags: default tags + a goal ({r.stdout.strip()[:60]!r} {r.stderr.strip()[-150:]})")
    svc("DELETE", f"/rest/v1/feedback?project_id=eq.{proj}")
    r = subprocess.run([sys.executable, "-c", pre + blocks["feedback"]], capture_output=True, text=True, env=env, timeout=90)
    st, rows = svc("GET", f"/rest/v1/feedback?project_id=eq.{proj}&select=rating,comment")
    check(r.returncode == 0 and any(x["rating"] == -1 and x["comment"] == "wrong category" for x in rows), f"feedback: the thumbs-down is stored ({r.stderr.strip()[-150:]} {rows})")
    r = subprocess.run([sys.executable, "-c", pre + blocks["stream"]], capture_output=True, text=True, env=env, timeout=90)
    check(r.returncode == 0 and "Mock reply" in r.stdout and "req_" in r.stdout, f"stream: pieces, then the request id ({r.stdout.strip()[:60]!r} {r.stderr.strip()[-150:]})")
    r = subprocess.run([sys.executable, "-c", pre + blocks["errors"]], capture_output=True, text=True, env=env, timeout=90)
    check(r.returncode == 0, f"errors: the example runs (no error is raised for a normal key) ({r.stderr.strip()[-150:]})")
    r = run("plain", "\nprint(resp.choices[0].message.content)\n")
    check(r.returncode == 0 and "Mock reply to: Where is my order?" in r.stdout, f"plain: the same agent call with the official OpenAI SDK and model '@support-bot' ({r.stdout.strip()[:70]!r} {r.stderr.strip()[-150:]})")
finally:
    if made.get("agent"):
        svc("DELETE", f"/rest/v1/model_profiles?id=eq.{made['agent']}")
    if made.get("prompt"):
        svc("DELETE", f"/rest/v1/prompts?id=eq.{made['prompt']}")
    svc("DELETE", f"/rest/v1/feedback?project_id=eq.{proj}")
    svc("DELETE", f"/rest/v1/model_task_scores?org_id=eq.{org}")

print("docs sdk examples e2e: " + ("ALL PASSED" if fails == 0 else f"{fails} FAILED"))
sys.exit(1 if fails else 0)
