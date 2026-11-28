# qantuslab

A tiny Python client for AI Gateway. It is a thin layer over the official OpenAI SDK, so everything you already do keeps working, and it adds what
makes the gateway easier to use: agents, stored prompts, tags and goals without remembering header names, the gateway's details on every answer,
feedback, and errors you can `except`.

> **Status:** in this repository only. It is not published to PyPI yet. Install it from a checkout: `pip install -e sdk/python`
> (needs Python 3.9+ and `openai`).

```python
from qantuslab import Gateway

gw = Gateway(base_url="https://your-gateway")      # the key is read from GATEWAY_API_KEY
answer = gw.chat("Hello", model="gpt-5-mini")
print(answer.text)
print(answer.gateway.model_used, answer.gateway.cost_usd, answer.gateway.cache)
```

`Gateway(api_key=..., base_url=...)` also take the key and address directly. Without arguments it reads `GATEWAY_API_KEY` and `GATEWAY_URL`.
The address may end in `/v1` or not.

## Five recipes

**1. An agent** (a named setting from the dashboard; it decides which model answers, so you can change the model without touching code):

```python
answer = gw.chat("Where is my order?", agent="support-bot")
```

**2. A stored prompt** (instructions kept in the dashboard, with `{{variables}}`; the label says which version is live):

```python
answer = gw.chat(prompt="reply@production", variables={"customer": "Ana", "tone": "formal"})   # no messages needed
answer = gw.chat("Also mention the refund.", prompt="reply@3", variables={...})                # a version number; your message is added
```

**3. Tags and automatic model choice** (tags show in Logs, Usage, budgets and dataset filters; the goal is `cost`, `balanced`, `quality` or `speed`):

```python
gw = Gateway(base_url=..., default_tags={"team": "support"})
answer = gw.chat("Hello", goal="cost", tags={"customer": "acme"})
```

**4. Feedback** (a thumbs up or down counts as a quality score and as training-data signal):

```python
answer = gw.chat("Tag this ticket: my card was charged twice", model="gpt-5-mini")
gw.feedback(answer, good=False, comment="wrong category")     # later, whenever your user rates it; or score=0.0 to 1.0
```

**5. Streaming:**

```python
stream = gw.chat("Write a haiku", model="gpt-5-mini", stream=True)
print(stream.gateway.model_used)       # known before the first word
for piece in stream:
    print(piece, end="")
print(stream.id)                       # the request id
```

## What is on every answer

`answer.text`, `str(answer)`, `answer.id` (the request id), `answer.usage` (OpenAI's own), `answer.raw` (the untouched `ChatCompletion`) and
`answer.gateway` with `request_id`, `cost_usd`, `cache` (`"hit"`, `"miss"`, `"bypass"` or `""`), `cache_hit`, `provider`, `model_used`,
`model_requested`, `agent`, `selection_mode`, `selection_reason`, `prompt_version` and `warning` (for example when a reasoning model returned an
empty answer). A field the gateway did not send is `None` or `""`.

## Errors you can catch

Every error is a `GatewayError` with `status`, `code`, `message`, `request_id` and a few safe headers. The API key is never in an error or a repr.

| Exception | When | Useful fields |
|---|---|---|
| `AuthError` | 401: key missing, wrong or revoked | |
| `BudgetExceeded` | 402: a spending limit was reached | `scope`, `period`, `tag`, `resets_at` (a datetime) |
| `NoCredit` | 402: no prepaid credit left | `available_usd` |
| `RateLimited` | 429 | `retry_after` (seconds), `limit_type` |
| `ModelNotAllowed` | 403: this key may not use that model | |
| `ModelNotFound`, `PromptNotFound` (`NotFound`) | 404 | |
| `AgentNotFound` (`BadRequest`) | 400: no such agent | |
| `ServiceUnavailable` | 5xx: the gateway or every model behind it failed | |
| `ConnectionFailed` | the gateway could not be reached | |

```python
from qantuslab import BudgetExceeded, RateLimited

try:
    answer = gw.chat("Hello", model="gpt-5-mini")
except BudgetExceeded as e:
    print(f"Limit reached ({e.period}); it opens again at {e.resets_at}")
except RateLimited as e:
    time.sleep(e.retry_after or 1)
```

The SDK retries 429 and 5xx answers twice by default (`max_retries=` changes it); a 402 is never retried.

## Also

`gw.whoami()` (which organization, project and key this is), `gw.models()` (the models this key may use), `gw.client` (the plain `openai.OpenAI`),
`Gateway(http_client=httpx.Client(...))` for your own proxy or test transport, and `with Gateway(...) as gw:` to close the connection.

## Tests

```bash
PYTHONPATH=sdk/python/src python3 -m unittest discover -s sdk/python/tests          # 35 unit tests, no network
GATEWAY_URL=http://localhost:8086 tests/e2e/.venv/bin/python tests/e2e/sdk_python_e2e.py   # against a gateway on the mock LLM
```
