"""The client. A thin layer over the official OpenAI Python SDK: `gw.client` IS an ordinary OpenAI client, so nothing you already do is lost.
What this adds: agents, stored prompts with variables, tags and goals without remembering header names; the gateway's details (cost, cache,
request id, ...) on every answer; feedback; and typed errors."""
from __future__ import annotations

import os
import re
from typing import Any, Dict, Iterator, List, Mapping, Optional, Sequence, Union

import httpx
import openai

from . import __version__
from .errors import ConnectionFailed, GatewayError, from_response

GOALS = ("cost", "balanced", "quality", "speed")
_TAG_KEY = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
_MAX_TAGS, _MAX_TAG_VALUE = 10, 100
Messages = Union[str, Sequence[Mapping[str, Any]]]


class GatewayInfo:
    """What the gateway says about one answer, read from its response headers. A field is None or "" when the gateway did not send it."""

    def __init__(self, headers: Mapping[str, str]):
        h = {k.lower(): v for k, v in headers.items()}
        self.request_id: str = h.get("x-request-id", "")
        self.cost_usd: Optional[float] = _num(h.get("x-gateway-cost-usd"))
        self.cache: str = h.get("x-gateway-cache", "")            # "hit", "miss" or "bypass" ("" when the cache is not on)
        self.provider: str = h.get("x-gateway-provider", "")
        self.model_used: str = h.get("x-model-used", "")           # the model that actually answered
        self.model_requested: str = h.get("x-model-requested", "")
        self.agent: str = h.get("x-agent", "")
        self.selection_mode: str = h.get("x-selection-mode", "")   # for example "auto" or "agent"
        self.selection_reason: str = h.get("x-selection-reason", "")
        self.prompt_version: Optional[int] = int(h["x-gateway-prompt-version"]) if h.get("x-gateway-prompt-version", "").isdigit() else None
        self.warning: str = h.get("x-gateway-warning", "")

    @property
    def cache_hit(self) -> bool:
        return self.cache == "hit"

    def __repr__(self) -> str:
        return (f"GatewayInfo(request_id={self.request_id!r}, model_used={self.model_used!r}, cost_usd={self.cost_usd!r}, cache={self.cache!r}"
                + (f", warning={self.warning!r}" if self.warning else "") + ")")


class Answer:
    """One answer. `str(answer)` is the text. `.gateway` has the details, `.raw` is the untouched OpenAI ChatCompletion."""

    def __init__(self, raw: Any, gateway: GatewayInfo):
        self.raw = raw
        self.gateway = gateway

    @property
    def text(self) -> str:
        try:
            return (self.raw.choices[0].message.content or "").strip()
        except (AttributeError, IndexError):
            return ""

    @property
    def id(self) -> str:
        """The request id (to quote to support, or to send feedback for)."""
        return self.gateway.request_id

    @property
    def usage(self) -> Any:
        return getattr(self.raw, "usage", None)

    def __str__(self) -> str:
        return self.text

    def __repr__(self) -> str:
        return f"Answer(text={self.text[:40]!r}, {self.gateway!r})"


class AnswerStream:
    """A streamed answer: iterate it for text pieces. `.gateway` is known at once (it comes from the headers); `.text` grows as you read."""

    def __init__(self, stream: Any, gateway: GatewayInfo):
        self._stream = stream
        self.gateway = gateway
        self._parts: List[str] = []

    @property
    def id(self) -> str:
        return self.gateway.request_id

    @property
    def text(self) -> str:
        return "".join(self._parts)

    def __iter__(self) -> Iterator[str]:
        try:
            for chunk in self._stream:
                choices = getattr(chunk, "choices", None) or []
                piece = choices[0].delta.content if choices and getattr(choices[0], "delta", None) else None
                if piece:
                    self._parts.append(piece)
                    yield piece
        except openai.APIStatusError as e:   # an error that arrives in the middle of the stream
            raise _from_openai(e) from None
        except openai.APIConnectionError as e:
            raise ConnectionFailed(f"The connection to the gateway broke while streaming ({type(e.__cause__ or e).__name__}).") from None

    def close(self) -> None:
        close = getattr(self._stream, "close", None)
        if close:
            close()


class Gateway:
    """Connect once, then call. The key and address come from the arguments or from GATEWAY_API_KEY and GATEWAY_URL."""

    def __init__(self, api_key: Optional[str] = None, base_url: Optional[str] = None, *, timeout: float = 60.0, max_retries: int = 2,
                 default_tags: Optional[Mapping[str, Any]] = None, http_client: Optional[httpx.Client] = None):
        key = api_key or os.environ.get("GATEWAY_API_KEY")
        url = base_url or os.environ.get("GATEWAY_URL")
        if not key:
            raise ValueError("No API key: pass api_key=... or set the GATEWAY_API_KEY environment variable.")
        if not url:
            raise ValueError("No gateway address: pass base_url=... or set the GATEWAY_URL environment variable.")
        root = url.strip().rstrip("/")
        self._root = root[:-3] if root.endswith("/v1") else root     # both "https://gw" and "https://gw/v1" work
        self._key = key
        self._timeout = timeout
        self._default_tags = _clean_tags(default_tags or {})
        self._http = http_client or httpx.Client(timeout=timeout)
        self._owns_http = http_client is None
        self.client = openai.OpenAI(api_key=key, base_url=self._root + "/v1", timeout=timeout, max_retries=max_retries, http_client=self._http,
                                    default_headers={"User-Agent": f"qantuslab-python/{__version__}"})

    def __repr__(self) -> str:
        return f"Gateway(base_url={self._root!r}, api_key={self._key[:7]}…)"   # never the whole key

    def __enter__(self) -> "Gateway":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def close(self) -> None:
        if self._owns_http:
            self._http.close()

    # ------------------------------------------------------------------ chat
    def chat(self, messages: Optional[Messages] = None, *, model: Optional[str] = None, agent: Optional[str] = None,
             prompt: Optional[Union[str, Mapping[str, Any]]] = None, variables: Optional[Mapping[str, Any]] = None,
             tags: Optional[Mapping[str, Any]] = None, goal: Optional[str] = None, stream: bool = False, **params: Any) -> Union[Answer, AnswerStream]:
        """Ask for an answer.

        messages  a list like [{"role": "user", "content": "Hi"}], or just a string (one user message). With a stored prompt it can be left out.
        model     a model name. Leave it out to use `agent`, `prompt` (its default model) or `goal` (automatic choice).
        agent     the name of an agent from the dashboard.
        prompt    a stored prompt: "slug", "slug@label" or "slug@3" (a number is a version); `variables` fills its {{names}}.
        tags      {"customer": "acme"}: shows up in Logs, Usage, budgets and dataset filters.
        goal      "cost", "balanced", "quality" or "speed": how automatic choice weighs things.
        Everything else (temperature, max_tokens, ...) goes to the OpenAI SDK unchanged."""
        if isinstance(messages, str):
            messages = [{"role": "user", "content": messages}]
        headers: Dict[str, str] = dict(params.pop("extra_headers", None) or {})
        body: Dict[str, Any] = dict(params.pop("extra_body", None) or {})
        if goal is not None:
            if goal not in GOALS:
                raise ValueError(f"goal must be one of {', '.join(GOALS)}.")
            headers["x-gateway-goal"] = goal
        if model is None:
            if agent:
                model = f"@{agent}"          # asking for "@name" needs no header
            elif prompt:
                model = ""                   # the stored prompt's own default model
            elif goal:
                model = "auto"
            else:
                raise ValueError("Say what should answer: model=..., agent=..., prompt=... or goal=....")
        elif agent:
            headers["X-Agent"] = agent
        if prompt:
            body["prompt"] = _prompt_ref(prompt, variables)
        elif variables:
            raise ValueError("variables= only makes sense together with prompt=.")
        merged = {**self._default_tags, **_clean_tags(tags or {})}
        if len(merged) > _MAX_TAGS:
            raise ValueError(f"At most {_MAX_TAGS} tags per request.")
        if merged:
            headers["x-gateway-tags"] = ",".join(f"{k}={v}" for k, v in merged.items())
        try:
            raw = self.client.chat.completions.with_raw_response.create(
                model=model, messages=list(messages or []), stream=stream, extra_headers=headers or None, extra_body=body or None, **params)
        except openai.APIStatusError as e:
            raise _from_openai(e) from None
        except openai.APIConnectionError as e:
            raise ConnectionFailed(f"Could not reach the gateway at {self._root} ({type(e.__cause__ or e).__name__}).") from None
        info = GatewayInfo(raw.headers)
        parsed = raw.parse()
        return AnswerStream(parsed, info) if stream else Answer(parsed, info)

    # ------------------------------------------------------------------ the rest of the gateway
    def feedback(self, answer: Union[Answer, AnswerStream, str], *, good: Optional[bool] = None, score: Optional[float] = None,
                 comment: Optional[str] = None, labels: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        """Rate an answer: good=True (thumbs up), good=False (thumbs down) and/or score=0.0 to 1.0. `answer` is what chat() returned, or a request id."""
        request_id = answer if isinstance(answer, str) else answer.id
        if not request_id:
            raise ValueError("This answer has no request id, so feedback cannot be linked to it.")
        if good is None and score is None:
            raise ValueError("Say good=True or good=False, or give a score between 0 and 1.")
        payload: Dict[str, Any] = {"request_id": request_id}
        if good is not None:
            payload["rating"] = "up" if good else "down"
        if score is not None:
            payload["score"] = score
        if comment:
            payload["comment"] = comment
        if labels:
            payload["labels"] = dict(labels)
        return self._request("POST", "/v1/feedback", payload)

    def whoami(self) -> Dict[str, Any]:
        """Which organization, project and key this key belongs to. A quick way to check that the key and the address are right."""
        return self._request("GET", "/v1/whoami")

    def models(self) -> List[str]:
        """The models this key may use."""
        return [m["id"] for m in self._request("GET", "/v1/models").get("data", []) if isinstance(m, dict) and "id" in m]

    def _request(self, method: str, path: str, payload: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        try:
            r = self._http.request(method, self._root + path, json=payload, timeout=self._timeout,
                                   headers={"Authorization": f"Bearer {self._key}", "User-Agent": f"qantuslab-python/{__version__}"})
        except httpx.HTTPError as e:
            raise ConnectionFailed(f"Could not reach the gateway at {self._root} ({type(e).__name__}).") from None
        if r.status_code >= 400:
            raise from_response(r.status_code, _json(r), r.headers)
        data = _json(r)
        return data if isinstance(data, dict) else {}


# ---------------------------------------------------------------------- helpers
def _num(v: Optional[str]) -> Optional[float]:
    try:
        return float(v) if v not in (None, "") else None
    except ValueError:
        return None


def _json(r: httpx.Response) -> Any:
    try:
        return r.json()
    except ValueError:
        return None


def _from_openai(e: "openai.APIStatusError") -> GatewayError:
    return from_response(e.status_code, _json(e.response), e.response.headers)


def _clean_tags(tags: Mapping[str, Any]) -> Dict[str, str]:
    """Checks tag names and values the way the gateway does, so a mistake is found here and not as a silently dropped tag."""
    out: Dict[str, str] = {}
    for k, v in tags.items():
        if not _TAG_KEY.match(str(k)):
            raise ValueError(f"Tag name {k!r}: use letters, digits, _ . - (1 to 40 characters).")
        value = str(v).replace(",", " ").strip()
        if len(value) > _MAX_TAG_VALUE:
            raise ValueError(f"Tag {k!r}: the value can be at most {_MAX_TAG_VALUE} characters.")
        out[str(k)] = value
    return out


def _prompt_ref(prompt: Union[str, Mapping[str, Any]], variables: Optional[Mapping[str, Any]]) -> Dict[str, Any]:
    if isinstance(prompt, str):
        slug, _, rest = prompt.partition("@")
        ref: Dict[str, Any] = {"id": slug}
        if rest.isdigit() and int(rest) > 0:
            ref["version"] = int(rest)
        elif rest:
            ref["label"] = rest
    else:
        ref = {k: v for k, v in prompt.items() if k in ("id", "label", "version")}
    if not ref.get("id"):
        raise ValueError('prompt must be "slug", "slug@label", "slug@3" or {"id": ...}.')
    if variables:
        ref["variables"] = dict(variables)
    return ref
