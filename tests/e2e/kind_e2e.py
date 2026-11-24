"""Model kinds (module C3a): an image model is listed with its kind but cannot be called; the right kind on the right endpoint works.
Needs the a1_fixture.py catalog rows (a1-image has kind image). GATEWAY_URL and GATEWAY_KEY as in the other suites."""
import os, json, urllib.request, urllib.error

GW = os.environ.get("GATEWAY_URL", "http://localhost:8080")
KEY = os.environ["GATEWAY_KEY"]
fails = 0


def check(ok, msg):
    global fails
    print(("ok:   " if ok else "FAIL: ") + msg)
    fails += 0 if ok else 1


def call(path, body=None):
    req = urllib.request.Request(GW + path, data=None if body is None else json.dumps(body).encode(), method="GET" if body is None else "POST",
                                 headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


st, b = call("/v1/models")
by = {m["id"]: m for m in b.get("data", [])}
check(st == 200 and by.get("a1-image", {}).get("kind") == "image" and by["a1-image"].get("callable") is False, f"/v1/models lists the image model with kind image and callable false [{st}]")
check(by.get("gpt-5-mini", {}).get("kind") == "chat" and by["gpt-5-mini"].get("callable") is True, "a chat model is listed as kind chat, callable")
check(by.get("text-embedding-3-small", {}).get("kind") == "embeddings" and by["text-embedding-3-small"].get("callable") is True, "the embedding model is listed as kind embeddings, callable")

chat = {"messages": [{"role": "user", "content": "hi"}], "max_tokens": 16}
for path, body, want in [
    ("/v1/chat/completions", dict(chat, model="a1-image"), "Image models are not available yet"),
    ("/v1/responses", {"model": "a1-image", "input": "hi"}, "Image models are not available yet"),
    ("/v1/embeddings", {"model": "a1-image", "input": "hi"}, "Image models are not available yet"),
    ("/v1/chat/completions", dict(chat, model="text-embedding-3-small"), "Use /v1/embeddings"),
    ("/v1/embeddings", {"model": "gpt-5-mini", "input": "hi"}, "Use /v1/chat/completions"),
]:
    st, b = call(path, body)
    e = b.get("error", {})
    check(st == 400 and e.get("code") == "model_not_supported" and want in e.get("message", ""), f"{path} with {body['model']}: 400 model_not_supported, '{want}' [{st} {e.get('code')}]")

st, b = call("/v1/chat/completions", dict(chat, model="gpt-5-mini"))
check(st == 200, f"a chat model on chat still works [{st}]")
st, b = call("/v1/embeddings", {"model": "text-embedding-3-small", "input": "hi"})
check(st == 200, f"the embedding model on embeddings still works [{st}]")

print("\nkind e2e:", "ALL PASSED" if fails == 0 else f"{fails} FAILED")
raise SystemExit(1 if fails else 0)
